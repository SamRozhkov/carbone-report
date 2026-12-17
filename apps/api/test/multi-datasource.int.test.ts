import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { ImportPreview, ImportResult } from '@carbone-reports/shared/template-transfer';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { templateParams, templateQueries, templates } from '../src/db/schema';
import type { CarboneRenderer } from '../src/deps';
import { makePdf, pageTexts } from '../src/modules/pdf/test-pdf';
import {
  createSourceDatabase,
  createTemplate,
  createTestApp,
  loginAs,
  multipart,
  type SourceConn,
  type TestApp,
} from './helpers';

let t: TestApp;
let admin: string;
let pg2: StartedPostgreSqlContainer;
let ds1: string;
let ds2: string;

const carbone: CarboneRenderer = {
  async render(_tpl, data) {
    const values = data as { q1: { value: string }; q2: { value: string } };
    return Buffer.from(await makePdf([{ label: `${values.q1.value} ${values.q2.value}` }]));
  },
};

function sourceConn(connectionUri: string): SourceConn {
  const url = new URL(connectionUri);
  return {
    host: url.hostname,
    port: Number(url.port),
    database: url.pathname.slice(1),
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

async function createDatasource(name: string, source: SourceConn): Promise<string> {
  const r = await t.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie: admin },
    payload: { name, ...source, sslMode: 'disable' },
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}

beforeAll(async () => {
  pg2 = await new PostgreSqlContainer('postgres:17-alpine').start();
  const pg2Client = new pg.Client({ connectionString: pg2.getConnectionUri() });
  await pg2Client.connect();
  try {
    await pg2Client.query(`
      create table report_values(value text);
      insert into report_values values ('FROM_PG2');
      create table child_options(id int primary key, label text);
      insert into child_options values (2, 'CHILD_FROM_PG2');
    `);
  } finally {
    await pg2Client.end();
  }

  t = await createTestApp({ carbone });
  admin = (await loginAs(t, 'admin')).cookie;
  const src1 = await createSourceDatabase(`
    create table report_values(value text);
    insert into report_values values ('FROM_PG1');
    create table parents(id int primary key, name text);
    insert into parents values (1, 'PARENT_ONE'), (2, 'PARENT_TWO');
  `);
  ds1 = await createDatasource('pg1', src1);
  ds2 = await createDatasource('pg2', sourceConn(pg2.getConnectionUri()));
});

afterAll(async () => {
  try {
    await t.close();
  } finally {
    await pg2.stop();
  }
});

describe('несколько подключений данных на шаблон', () => {
  it('отчёт с запросами к двум подключениям собирает данные обоих источников', async () => {
    const id = await createTemplate(t, admin, ds1, {
      queries: [
        {
          key: 'q1',
          mode: 'single',
          sql: 'select value from report_values',
          datasourceId: ds1,
        },
        {
          key: 'q2',
          mode: 'single',
          sql: 'select value from report_values',
          datasourceId: ds2,
        },
      ],
    });

    const rendered = await t.app.inject({
      method: 'POST',
      url: `/api/reports/${id}/render`,
      headers: { cookie: admin },
      payload: { params: {}, format: 'pdf' },
    });
    expect(rendered.statusCode, rendered.body).toBe(201);

    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${rendered.json().runId}/file?format=pdf`,
      headers: { cookie: admin },
    });
    expect(file.statusCode, file.body).toBe(200);
    expect(file.headers['content-type']).toBe('application/pdf');
    const text = (await pageTexts(file.rawPayload)).join('\n');
    expect(text).toContain('FROM_PG1');
    expect(text).toContain('FROM_PG2');
  });

  it('SQL-список параметра на другом подключении со ссылкой на родителя', async () => {
    const id = await createTemplate(t, admin, ds1, {
      params: [
        {
          name: 'parent',
          label: 'Родитель',
          type: 'query',
          required: true,
          defaultValue: null,
          options: null,
          sql: 'select id as value, name as label from parents order by id',
          datasourceId: ds1,
          multiple: false,
        },
        {
          name: 'child',
          label: 'Потомок',
          type: 'query',
          required: false,
          defaultValue: null,
          options: null,
          sql: 'select id as value, label from child_options where id = :parent',
          datasourceId: ds2,
          multiple: false,
        },
      ],
    });

    const r = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${id}/params/child/options`,
      headers: { cookie: admin },
      payload: { params: { parent: 2 } },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ options: [{ value: 2, label: 'CHILD_FROM_PG2' }] });
  });

  it('round-trip v2 сохраняет подключения запроса и SQL-параметра при импорте', async () => {
    const sourceId = await createTemplate(t, admin, ds1, {
      queries: [
        { key: 'q1', mode: 'single', sql: 'select 1', datasourceId: ds1 },
        {
          key: 'q2',
          mode: 'single',
          sql: 'select value from report_values',
          datasourceId: ds2,
        },
      ],
      params: [
        {
          name: 'warehouse_param',
          label: 'Склад',
          type: 'query',
          required: false,
          defaultValue: null,
          options: null,
          sql: 'select id as value, label from child_options',
          datasourceId: ds2,
          multiple: false,
        },
      ],
    });

    const exported = await t.app.inject({
      method: 'POST',
      url: '/api/templates/export',
      headers: { cookie: admin },
      payload: { ids: [sourceId] },
    });
    expect(exported.statusCode, exported.body).toBe(200);
    const zip = exported.rawPayload;

    const previewBody = multipart({}, { name: 'round-trip.crt.zip', data: zip });
    const preview = await t.app.inject({
      method: 'POST',
      url: '/api/templates/import/preview',
      headers: { cookie: admin, ...previewBody.headers },
      payload: previewBody.payload,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const previewJson = preview.json() as ImportPreview;
    expect(previewJson.templates[0]!.datasources.map((d) => d.name)).toEqual(['pg1', 'pg2']);

    const importBody = multipart(
      {
        decisions: JSON.stringify([
          { index: 0, action: 'copy', datasourceMap: { pg1: ds1, pg2: ds2 } },
        ]),
      },
      { name: 'round-trip.crt.zip', data: zip },
    );
    const imported = await t.app.inject({
      method: 'POST',
      url: '/api/templates/import',
      headers: { cookie: admin, ...importBody.headers },
      payload: importBody.payload,
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const importedId = (imported.json() as ImportResult).templates[0]!.id!;

    const [template] = await t.deps.db
      .select({ datasourceId: templates.datasourceId })
      .from(templates)
      .where(eq(templates.id, importedId));
    expect(template).toEqual({ datasourceId: ds1 });
    const queryRows = await t.deps.db
      .select({ key: templateQueries.key, datasourceId: templateQueries.datasourceId })
      .from(templateQueries)
      .where(eq(templateQueries.templateId, importedId))
      .orderBy(asc(templateQueries.sortOrder));
    expect(queryRows).toEqual([
      { key: 'q1', datasourceId: ds1 },
      { key: 'q2', datasourceId: ds2 },
    ]);
    const paramRows = await t.deps.db
      .select({ name: templateParams.name, datasourceId: templateParams.datasourceId })
      .from(templateParams)
      .where(eq(templateParams.templateId, importedId));
    expect(paramRows).toEqual([{ name: 'warehouse_param', datasourceId: ds2 }]);
  });

  it('смена подключения шаблона не меняет подключения существующих запросов', async () => {
    const id = await createTemplate(t, admin, ds1, {
      queries: [
        { key: 'q1', mode: 'single', sql: 'select 1', datasourceId: ds1 },
        { key: 'q2', mode: 'single', sql: 'select 2', datasourceId: ds2 },
      ],
    });

    const patched = await t.app.inject({
      method: 'PATCH',
      url: `/api/templates/${id}`,
      headers: { cookie: admin },
      payload: { datasourceId: ds2 },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().datasourceId).toBe(ds2);

    const rows = await t.deps.db
      .select({ key: templateQueries.key, datasourceId: templateQueries.datasourceId })
      .from(templateQueries)
      .where(eq(templateQueries.templateId, id))
      .orderBy(asc(templateQueries.sortOrder));
    expect(rows).toEqual([
      { key: 'q1', datasourceId: ds1 },
      { key: 'q2', datasourceId: ds2 },
    ]);
  });
});
