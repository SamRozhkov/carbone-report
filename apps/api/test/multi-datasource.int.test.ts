import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { ImportPreview, ImportResult } from '@carbone-reports/shared/template-transfer';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { templateParams, templateQueries, templates } from '../src/db/schema';
import type { CarboneRenderer } from '../src/deps';
import { makePdf, pageTexts } from '../src/modules/pdf/test-pdf';
import { fakeLlm } from './fake-llm';
import {
  createMssqlDatabase,
  createSourceDatabase,
  createTemplate,
  createTestApp,
  loginAs,
  multipart,
  trinoPayload,
  type SourceConn,
  type TestApp,
} from './helpers';

let t: TestApp;
let admin: string;
let pg2: StartedPostgreSqlContainer;
let mssql: SourceConn;
let mssqlPool: sql.ConnectionPool;
let ds1: string;
let ds2: string;
let ds3: string;
let ds4: string;

const carbone: CarboneRenderer = {
  async render(_tpl, data) {
    const values = data as {
      q1: { value: string };
      q2: { value: string };
      q3?: { value: string };
    };
    const label = [values.q1.value, values.q2.value, values.q3?.value].filter(Boolean).join(' ');
    return Buffer.from(await makePdf([{ label }]));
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

async function createDatasource(
  name: string,
  source: SourceConn,
  kind: 'postgresql' | 'mssql' | 'trino' = 'postgresql',
): Promise<string> {
  const r = await t.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie: admin },
    payload: kind === 'trino' ? trinoPayload(name) : { kind, name, ...source, sslMode: 'disable' },
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}

beforeAll(async () => {
  pg2 = await new PostgreSqlContainer('postgres:17-alpine').start();
  mssql = await createMssqlDatabase();
  const pg2Client = new pg.Client({ connectionString: pg2.getConnectionUri() });
  await pg2Client.connect();
  try {
    await pg2Client.query(`
      create table report_values(value text);
      insert into report_values values ('FROM_PG2');
      create table child_options(id int primary key, label text);
      insert into child_options values (2, 'CHILD_FROM_PG2');
      create function fail_if_called() returns int language plpgsql as $$
      begin raise exception 'LATE_GROUP_RAN'; end $$;
    `);
  } finally {
    await pg2Client.end();
  }
  mssqlPool = new sql.ConnectionPool({
    server: mssql.host,
    port: mssql.port,
    database: mssql.database,
    user: mssql.username,
    password: mssql.password,
    options: { encrypt: false },
  });
  await mssqlPool.connect();
  await mssqlPool.request().query(`
    CREATE TABLE report_values(value NVARCHAR(40));
    INSERT INTO report_values VALUES (N'FROM_MSSQL');
  `);

  t = await createTestApp({ carbone }, { queryTimeoutMs: 5000 });
  admin = (await loginAs(t, 'admin')).cookie;
  const src1 = await createSourceDatabase(`
    create table report_values(value text);
    insert into report_values values ('FROM_PG1');
    create table parents(id int primary key, name text);
    insert into parents values (1, 'PARENT_ONE'), (2, 'PARENT_TWO');
  `);
  ds1 = await createDatasource('pg1', src1);
  ds2 = await createDatasource('pg2', sourceConn(pg2.getConnectionUri()));
  ds3 = await createDatasource('mssql', mssql, 'mssql');
  ds4 = await createDatasource('trino', mssql, 'trino');
});

afterAll(async () => {
  try {
    await t?.close();
  } finally {
    await mssqlPool?.close();
    await pg2?.stop();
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

  it('один отчёт PostgreSQL + MSSQL + Trino сохраняет значения и порядок запросов', async () => {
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
          datasourceId: ds3,
        },
        {
          key: 'q3',
          mode: 'single',
          sql: "SELECT 'FROM_TRINO' AS value",
          datasourceId: ds4,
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
    expect((await pageTexts(file.rawPayload)).join('\n')).toContain(
      'FROM_PG1 FROM_MSSQL FROM_TRINO',
    );
  });

  it('ошибка промежуточной MSSQL-группы останавливает следующую PostgreSQL-группу', async () => {
    const id = await createTemplate(t, admin, ds1, {
      queries: [
        { key: 'first', mode: 'single', sql: 'select 1 as value', datasourceId: ds1 },
        { key: 'middle', mode: 'single', sql: 'select 1 / 0 as value', datasourceId: ds3 },
        {
          key: 'late',
          mode: 'single',
          sql: 'select fail_if_called() as value',
          datasourceId: ds2,
        },
      ],
    });
    const response = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${id}/preview`,
      headers: { cookie: admin },
      payload: { params: {}, mode: 'data' },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.code).toBe('SQL_ERROR');
    expect(response.body).toMatch(/divide by zero/i);
    expect(response.body).not.toContain('LATE_GROUP_RAN');
  });

  it('mixed AI prompt различает PostgreSQL, MSSQL и Trino на одном xlsx', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'Mixed Trino sheet', datasourceId: ds1, blank: 'xlsx' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const queries = [
      { key: 'q_pg', mode: 'single', sql: 'SELECT 1 AS value', datasourceId: ds1 },
      { key: 'q_ms', mode: 'single', sql: 'SELECT 2 AS value', datasourceId: ds3 },
      {
        key: 'q_trino',
        mode: 'single',
        sql: "SELECT 'FROM_TRINO' AS value",
        datasourceId: ds4,
      },
    ] as const;
    const sent: string[] = [];
    const llm = await fakeLlm((body) => {
      sent.push(JSON.stringify(body));
      return { message: { content: 'Готово' } };
    });
    const originalAutomation = t.deps.documentAutomation;
    t.deps.documentAutomation = async () => true;
    try {
      const enabled = await t.app.inject({
        method: 'PUT',
        url: '/api/admin/assistant',
        headers: { cookie: admin },
        payload: {
          enabled: true,
          baseUrl: llm.url,
          model: 'm',
          apiKey: 'k',
          extraInstructions: '',
        },
      });
      expect(enabled.statusCode, enabled.body).toBe(204);
      const response = await t.app.inject({
        method: 'POST',
        url: '/api/assistant/chat',
        headers: { cookie: admin },
        payload: {
          messages: [{ role: 'user', content: 'Проверь dialect' }],
          page: {
            path: `/admin/templates/${id}`,
            templateId: id,
            editor: {
              datasourceId: ds1,
              queries,
              params: [],
              documentAutomation: true,
              sheet: {
                name: 'Лист1',
                cells: [{ ref: 'A1', text: 'Смешанный реестр' }],
                usedRange: 'A1',
                active: 'A1',
                truncated: false,
              },
            },
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const prompt = sent.join('\n');
      expect(prompt).toContain('q_pg = PostgreSQL');
      expect(prompt).toContain('q_ms = Transact-SQL');
      expect(prompt).toContain('q_trino = Trino SQL');
      expect(prompt).toContain('array_agg(CAST(ROW(');
      expect(prompt).toContain('json_agg for PostgreSQL, FOR JSON PATH for MSSQL');
      expect(prompt).toContain('= any(:name) by default');
    } finally {
      t.deps.documentAutomation = originalAutomation;
      await llm.close();
    }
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
