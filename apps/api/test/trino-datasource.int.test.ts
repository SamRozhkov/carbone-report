import type { TemplateParam, TemplateQuery } from '@carbone-reports/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CarboneRenderer } from '../src/deps';
import { fakeLlm } from './fake-llm';
import { createTemplate, createTestApp, loginAs, trinoPayload, type TestApp } from './helpers';

let t: TestApp;
let admin: string;
let user: string;
let datasourceId: string;
let templateId: string;

const carbone: CarboneRenderer = {
  async render(_template, data) {
    return Buffer.from(JSON.stringify(data));
  },
};

async function createDatasource(app: TestApp, cookie: string, name = 'trino-main') {
  const response = await app.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie },
    payload: trinoPayload(name),
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().id as string;
}

function runQuery(sqlText: string, params: Record<string, unknown> = {}, id = templateId) {
  return t.app.inject({
    method: 'POST',
    url: `/api/templates/${id}/queries/run`,
    headers: { cookie: admin },
    payload: { sql: sqlText, params },
  });
}

function preview(id: string, params: Record<string, unknown>) {
  return t.app.inject({
    method: 'POST',
    url: `/api/templates/${id}/preview`,
    headers: { cookie: admin },
    payload: { params, mode: 'data' },
  });
}

const GROUPED_SQL = `SELECT
  r.name AS region,
  array_agg(
    CAST(ROW(n.nationkey, n.name, n.regionkey) AS ROW(id BIGINT, name VARCHAR, region_id BIGINT))
    ORDER BY n.nationkey
  ) AS rows
FROM tpch.tiny.nation AS n
JOIN tpch.tiny.region AS r ON r.regionkey = n.regionkey
WHERE n.nationkey IN (0, 1)
GROUP BY r.name
ORDER BY r.name`;

const toolCall = (name: string, args: object) => ({
  content: null,
  tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

beforeAll(async () => {
  t = await createTestApp({ carbone }, { queryTimeoutMs: 5000 });
  admin = (await loginAs(t, 'admin')).cookie;
  user = (await loginAs(t, 'user')).cookie;
  datasourceId = await createDatasource(t, admin);
  const queries: TemplateQuery[] = [
    {
      key: 'nations',
      mode: 'list',
      sql: `SELECT nationkey AS id, name, regionkey
            FROM tpch.tiny.nation
            WHERE nationkey IN (:ids)
            ORDER BY nationkey`,
      datasourceId,
    },
    {
      key: 'echo',
      mode: 'single',
      sql: 'SELECT :note AS note, :nothing AS nothing',
      datasourceId,
    },
  ];
  const params: TemplateParam[] = [
    {
      name: 'ids',
      label: 'Страны',
      type: 'query',
      required: true,
      defaultValue: null,
      options: null,
      sql: `SELECT nationkey AS value, name AS label
            FROM tpch.tiny.nation
            WHERE nationkey <= 2
            ORDER BY nationkey`,
      datasourceId,
      multiple: true,
    },
    {
      name: 'note',
      label: 'Примечание',
      type: 'string',
      required: false,
      defaultValue: null,
      options: null,
      sql: null,
      multiple: false,
    },
    {
      name: 'nothing',
      label: 'Пусто',
      type: 'string',
      required: false,
      defaultValue: null,
      options: null,
      sql: null,
      multiple: false,
    },
  ];
  templateId = await createTemplate(t, admin, datasourceId, { public: true, queries, params });
});

afterAll(async () => {
  await t?.close();
});

describe('реальный Trino 484 через API', () => {
  it('CRUD, test connection, SELECT 1 и tpch.tiny.nation', async () => {
    const direct = await t.app.inject({
      method: 'POST',
      url: '/api/datasources/test',
      headers: { cookie: admin },
      payload: trinoPayload('direct'),
    });
    expect(direct.statusCode, direct.body).toBe(200);
    expect(direct.json()).toEqual({ ok: true });

    const saved = await t.app.inject({
      method: 'POST',
      url: `/api/datasources/${datasourceId}/test`,
      headers: { cookie: admin },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toEqual({ ok: true });

    const patched = await t.app.inject({
      method: 'PATCH',
      url: `/api/datasources/${datasourceId}`,
      headers: { cookie: admin },
      payload: { ...trinoPayload('trino-renamed'), password: null },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json()).toMatchObject({
      id: datasourceId,
      kind: 'trino',
      name: 'trino-renamed',
      catalog: 'tpch',
      schema: 'tiny',
      database: null,
    });
    expect(patched.json()).not.toHaveProperty('password');

    const listed = await t.app.inject({
      method: 'GET',
      url: '/api/datasources',
      headers: { cookie: admin },
    });
    expect(listed.json()).toContainEqual(
      expect.objectContaining({ id: datasourceId, kind: 'trino', name: 'trino-renamed' }),
    );
    const options = await t.app.inject({
      method: 'GET',
      url: '/api/datasources/options',
      headers: { cookie: admin },
    });
    expect(options.json()).toContainEqual({
      id: datasourceId,
      kind: 'trino',
      name: 'trino-renamed',
    });

    const temporary = await createDatasource(t, admin, 'trino-delete');
    const removed = await t.app.inject({
      method: 'DELETE',
      url: `/api/datasources/${temporary}`,
      headers: { cookie: admin },
    });
    expect(removed.statusCode, removed.body).toBe(204);

    expect((await runQuery('SELECT 1 AS value')).json()).toEqual({
      columns: ['value'],
      rows: [{ value: 1 }],
      truncated: false,
    });
    const nation = await runQuery(
      'SELECT nationkey AS id, name FROM tpch.tiny.nation WHERE nationkey = 0',
    );
    expect(nation.statusCode, nation.body).toBe(200);
    expect(nation.json()).toEqual({
      columns: ['id', 'name'],
      rows: [{ id: 0, name: 'ALGERIA' }],
      truncated: false,
    });
  });

  it('scalar, array, NULL и injection string сохраняются в preview и отчёте', async () => {
    const note = "'; DELETE FROM tpch.tiny.nation; --";
    const params = { ids: [0, 2], note, nothing: null };
    const expected = {
      nations: [
        { id: 0, name: 'ALGERIA', regionkey: 0 },
        { id: 2, name: 'BRAZIL', regionkey: 1 },
      ],
      echo: { note, nothing: null },
      params,
    };

    const previewed = await preview(templateId, params);
    expect(previewed.statusCode, previewed.body).toBe(200);
    expect(previewed.json()).toEqual(expected);

    const rendered = await t.app.inject({
      method: 'POST',
      url: `/api/reports/${templateId}/render`,
      headers: { cookie: user },
      payload: { params, format: 'pdf' },
    });
    expect(rendered.statusCode, rendered.body).toBe(201);
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${rendered.json().runId}/file?format=pdf`,
      headers: { cookie: user },
    });
    expect(file.statusCode, file.body).toBe(200);
    expect(JSON.parse(file.body)).toEqual(expected);
    const count = await runQuery('SELECT count(*) AS n FROM tpch.tiny.nation');
    expect(count.json().rows).toEqual([{ n: 25 }]);
  });

  it('SQL-список параметра и chart preview используют Trino', async () => {
    const options = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/params/ids/options`,
      headers: { cookie: user },
      payload: { params: {} },
    });
    expect(options.statusCode, options.body).toBe(200);
    expect(options.json()).toEqual({
      options: [
        { value: 0, label: 'ALGERIA' },
        { value: 1, label: 'ARGENTINA' },
        { value: 2, label: 'BRAZIL' },
      ],
    });

    const charts = await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${templateId}/charts`,
      headers: { cookie: admin },
      payload: [
        {
          key: 'nation_regions',
          query: 'nations',
          type: 'bar',
          category: 'name',
          series: [{ column: 'regionkey', name: 'Регион' }],
        },
      ],
    });
    expect(charts.statusCode, charts.body).toBe(200);
    const response = await preview(templateId, { ids: [0, 1, 2], note: null, nothing: null });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().charts.nation_regions.option).toMatchObject({
      xAxis: { data: ['ALGERIA', 'ARGENTINA', 'BRAZIL'] },
      series: [{ type: 'bar', name: 'Регион', data: [0, 1, 1] }],
    });
  });

  it('empty array и read-only guard не допускают совпадений и записи', async () => {
    const empty = await runQuery(
      'SELECT nationkey AS id FROM tpch.tiny.nation WHERE nationkey IN (:ids)',
      { ids: [] },
    );
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.json()).toEqual({ columns: ['id'], rows: [], truncated: false });

    for (const statement of [
      'DELETE FROM tpch.tiny.nation',
      'SELECT 1; SELECT 2',
      "EXECUTE IMMEDIATE 'SELECT 1'",
    ]) {
      const response = await runQuery(statement);
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error.code).toBe('SQL_ERROR');
    }
    expect((await runQuery('SELECT count(*) AS n FROM tpch.tiny.nation')).json().rows).toEqual([
      { n: 25 },
    ]);
  });

  it('точные direct и recursive ARRAY/MAP/ROW значения сохраняют типы и NULL', async () => {
    const response = await runQuery(`SELECT
      CAST(9223372036854775807 AS BIGINT) AS unsafe_bigint,
      CAST('12345678901234567890.1234567890' AS DECIMAL(38,10)) AS exact_decimal,
      CAST(123.45 AS DECIMAL(5,2)) AS safe_decimal,
      DATE '2026-01-02' AS day,
      TIME '03:04:05.123' AS wall_time,
      CAST(TIMESTAMP '2026-01-02 03:04:05.123456' AS TIMESTAMP(3)) AS wall_clock,
      ARRAY[CAST(1 AS BIGINT), CAST(9223372036854775807 AS BIGINT), NULL] AS numbers,
      MAP(
        ARRAY['unsafe', 'safe'],
        ARRAY[CAST('12345678901234567890.12' AS DECIMAL(38,2)), CAST(1.25 AS DECIMAL(3,2))]
      ) AS amounts,
      CAST(ROW('Альфа', 10.25) AS ROW(name VARCHAR, amount DECIMAL(4,2))) AS named,
      ROW(CAST(1.25 AS DECIMAL(3,2)), ARRAY[CAST(2.50 AS DECIMAL(3,2))]) AS unnamed,
      CAST(NULL AS VARCHAR) AS nothing`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().rows).toEqual([
      {
        unsafe_bigint: '9223372036854775807',
        exact_decimal: '12345678901234567890.1234567890',
        safe_decimal: 123.45,
        day: '2026-01-02',
        wall_time: '03:04:05.123',
        wall_clock: '2026-01-02 03:04:05.123',
        numbers: [1, '9223372036854775807', null],
        amounts: { unsafe: '12345678901234567890.12', safe: 1.25 },
        named: { name: 'Альфа', amount: 10.25 },
        unnamed: [1.25, [2.5]],
        nothing: null,
      },
    ]);

    const nested = await runQuery(`SELECT ARRAY[
      CAST(ROW(
        CAST(9223372036854775807 AS BIGINT),
        CAST('12345678901234567890.12' AS DECIMAL(38,2)),
        ARRAY[CAST(1.25 AS DECIMAL(3,2))]
      ) AS ROW(id BIGINT, amount DECIMAL(38,2), measures ARRAY(DECIMAL(3,2))))
    ] AS rows`);
    expect(nested.statusCode, nested.body).toBe(200);
    expect(nested.json().rows).toEqual([
      {
        rows: [
          {
            id: '9223372036854775807',
            amount: '12345678901234567890.12',
            measures: [1.25],
          },
        ],
      },
    ]);
  });

  it('named ARRAY<ROW> и grouped query возвращают точные named objects', async () => {
    const response = await runQuery(GROUPED_SQL);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      columns: ['region', 'rows'],
      rows: [
        {
          region: 'AFRICA',
          rows: [{ id: 0, name: 'ALGERIA', region_id: 0 }],
        },
        {
          region: 'AMERICA',
          rows: [{ id: 1, name: 'ARGENTINA', region_id: 1 }],
        },
      ],
      truncated: false,
    });
  });

  it('группа Trino сохраняет порядок результатов и stop-on-middle-error', async () => {
    const id = await createTemplate(t, admin, datasourceId, {
      queries: [
        { key: 'first', mode: 'single', sql: 'SELECT 1 AS value', datasourceId },
        { key: 'second', mode: 'single', sql: 'SELECT 2 AS value', datasourceId },
        { key: 'third', mode: 'single', sql: 'SELECT 3 AS value', datasourceId },
      ],
    });
    const ordered = await preview(id, {});
    expect(ordered.statusCode, ordered.body).toBe(200);
    expect(ordered.json()).toEqual({
      first: { value: 1 },
      second: { value: 2 },
      third: { value: 3 },
      params: {},
    });

    const failedId = await createTemplate(t, admin, datasourceId, {
      queries: [
        { key: 'first', mode: 'single', sql: 'SELECT 1 AS value', datasourceId },
        { key: 'middle', mode: 'single', sql: 'SELECT missing_column', datasourceId },
        {
          key: 'late',
          mode: 'single',
          sql: "SELECT fail(7, 'LATE_GROUP_RAN') AS value",
          datasourceId,
        },
      ],
    });
    const failed = await preview(failedId, {});
    expect(failed.statusCode, failed.body).toBe(400);
    expect(failed.json().error.code).toBe('SQL_ERROR');
    expect(failed.body).toContain('missing_column');
    expect(failed.body).not.toContain('LATE_GROUP_RAN');
  });

  it('maxRows+1 обрезает preview; timeout не портит следующую session', async () => {
    const streamed = await runQuery(
      'SELECT value AS n FROM UNNEST(SEQUENCE(1, 60)) AS numbers(value) ORDER BY value',
    );
    expect(streamed.statusCode, streamed.body).toBe(200);
    expect(streamed.json().truncated).toBe(true);
    expect(streamed.json().rows).toHaveLength(50);
    expect(streamed.json().rows.at(-1)).toEqual({ n: 50 });

    const slow = await runQuery(`
      SELECT count(*) AS n
      FROM tpch.tiny.lineitem AS a
      CROSS JOIN tpch.tiny.lineitem AS b
      WHERE a.comment <> b.comment
    `);
    expect(slow.statusCode, slow.body).toBe(504);
    expect(slow.json().error.code).toBe('TIMEOUT');

    const next = await runQuery('SELECT 42 AS value');
    expect(next.statusCode, next.body).toBe(200);
    expect(next.json().rows).toEqual([{ value: 42 }]);
  });

  it('introspection, check и probe выполняются без утечки sampled values', async () => {
    const tables = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${templateId}/schema/tables?datasourceId=${datasourceId}`,
      headers: { cookie: admin },
    });
    expect(tables.statusCode, tables.body).toBe(200);
    expect(tables.json().tables).toContainEqual({
      schema: 'tiny',
      name: 'nation',
      kind: 'table',
      comment: null,
    });
    const found = (
      await t.app.inject({
        method: 'GET',
        url: `/api/templates/${templateId}/schema/tables?datasourceId=${datasourceId}&search=natio`,
        headers: { cookie: admin },
      })
    ).json().tables;
    expect(found).toEqual(
      ['tiny', 'sf1', 'sf100', 'sf1000', 'sf10000', 'sf100000', 'sf300', 'sf3000', 'sf30000'].map(
        (schema) => ({ schema, name: 'nation', kind: 'table', comment: null }),
      ),
    );

    const described = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${templateId}/schema/tables/tiny.nation?datasourceId=${datasourceId}`,
      headers: { cookie: admin },
    });
    expect(described.statusCode, described.body).toBe(200);
    expect(described.json()).toEqual({
      schema: 'tiny',
      name: 'nation',
      kind: 'table',
      comment: null,
      columns: [
        { name: 'nationkey', type: 'bigint', notNull: true, comment: null },
        { name: 'name', type: 'varchar(25)', notNull: true, comment: null },
        { name: 'regionkey', type: 'bigint', notNull: true, comment: null },
        { name: 'comment', type: 'varchar(152)', notNull: true, comment: null },
      ],
      primaryKey: [],
      foreignKeys: [],
    });

    const checked = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/check`,
      headers: { cookie: admin },
      payload: {
        sql: 'SELECT nationkey, name FROM tpch.tiny.nation WHERE nationkey = :id;',
        datasourceId,
      },
    });
    expect(checked.statusCode, checked.body).toBe(200);
    expect(checked.json()).toEqual({
      ok: true,
      columns: [
        { name: 'nationkey', type: 'bigint' },
        { name: 'name', type: 'varchar(25)' },
      ],
    });
    expect(checked.body).not.toContain('ALGERIA');

    const probed = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/probe`,
      headers: { cookie: admin },
      payload: { sql: GROUPED_SQL, datasourceId },
    });
    expect(probed.statusCode, probed.body).toBe(200);
    expect(probed.json()).toEqual({
      ok: true,
      sampled: true,
      nested: [
        {
          column: 'rows',
          columns: [
            { name: 'id', type: 'number' },
            { name: 'name', type: 'text' },
            { name: 'region_id', type: 'number' },
          ],
        },
      ],
    });
    expect(probed.body).not.toContain('ALGERIA');
    expect(probed.body).not.toContain('AFRICA');
  });

  it('Trino grouped sheet proposal использует реальный probe и nested tags', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'Trino grouped sheet', datasourceId, blank: 'xlsx' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    let step = 0;
    const sent: string[] = [];
    const llm = await fakeLlm((body) => {
      sent.push(JSON.stringify(body));
      return {
        message:
          step++ === 0
            ? toolCall('propose_sheet', {
                title: 'Страны',
                table: {
                  key: 'groups',
                  group: [{ column: 'region', label: 'Регион' }],
                  rows: 'rows',
                  columns: [
                    { column: 'id', label: 'ID', type: 'int' },
                    { column: 'name', label: 'Страна', type: 'text' },
                  ],
                  subtotal: [],
                  total: [],
                },
                explanation: 'Группы стран',
              })
            : { content: 'Готово' },
      };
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
          messages: [{ role: 'user', content: 'Сделай группы' }],
          page: {
            path: `/admin/templates/${id}`,
            templateId: id,
            editor: {
              datasourceId,
              queries: [{ key: 'groups', mode: 'list', sql: GROUPED_SQL, datasourceId }],
              params: [],
              documentAutomation: true,
              sheet: {
                name: 'Лист1',
                cells: [{ ref: 'A1', text: 'Страны' }],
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
      expect(prompt).toContain('read-only Trino SQL by default');
      expect(prompt).toContain('For multiple values use IN (:name) by default');
      expect(prompt).toContain('array_agg(CAST(ROW(');
      expect(response.json().cards).toHaveLength(1);
      expect(response.json().cards[0]).toMatchObject({ type: 'sheet', key: 'groups' });
      expect(response.json().cards[0].layout.cells).toContainEqual(
        expect.objectContaining({ value: '{d.groups[i].rows[i].name}' }),
      );
    } finally {
      t.deps.documentAutomation = originalAutomation;
      await llm.close();
    }
  });
});
