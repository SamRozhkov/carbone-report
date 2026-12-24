import type { TemplateParam, TemplateQuery } from '@carbone-reports/shared';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CarboneRenderer } from '../src/deps';
import { fakeLlm } from './fake-llm';
import {
  createMssqlDatabase,
  createSourceDatabase,
  createTemplate,
  createTestApp,
  loginAs,
  type SourceConn,
  type TestApp,
} from './helpers';

let source: SourceConn;
let sourcePool: sql.ConnectionPool;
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

function mssqlPayload(source: SourceConn, name = 'mssql-main') {
  return { kind: 'mssql', name, ...source, sslMode: 'disable' };
}

async function createDatasource(app: TestApp, cookie: string, name = 'mssql-main') {
  const response = await app.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie },
    payload: mssqlPayload(source, name),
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

const GROUPED_JSON_SQL = `SELECT
  g.name AS contractor,
  (
    SELECT CAST('2026-01-02' AS DATE) AS [date], i.amount AS [sum]
    FROM dbo.items AS i
    WHERE i.name = g.name
    ORDER BY [date]
    FOR JSON PATH
  ) AS rows
FROM dbo.items AS g
GROUP BY g.name
ORDER BY g.name`;

const toolCall = (name: string, args: object) => ({
  content: null,
  tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

beforeAll(async () => {
  source = await createMssqlDatabase();
  sourcePool = new sql.ConnectionPool({
    server: source.host,
    port: source.port,
    database: source.database,
    user: source.username,
    password: source.password,
    options: { encrypt: false },
  });
  await sourcePool.connect();
  await sourcePool.request().query(`
    CREATE TABLE dbo.items (
      id INT NOT NULL PRIMARY KEY,
      name NVARCHAR(40) NOT NULL,
      amount DECIMAL(18,2) NULL
    );
    INSERT INTO dbo.items (id, name, amount) VALUES
      (1, N'Альфа', 10.25),
      (2, N'Бета', NULL),
      (3, N'Гамма', 30.50);
  `);

  t = await createTestApp({ carbone }, { queryTimeoutMs: 1000 });
  admin = (await loginAs(t, 'admin')).cookie;
  user = (await loginAs(t, 'user')).cookie;
  datasourceId = await createDatasource(t, admin);
  const queries: TemplateQuery[] = [
    {
      key: 'filtered',
      mode: 'list',
      sql: 'SELECT id, name, amount FROM dbo.items WHERE id IN (:ids) ORDER BY id',
      datasourceId,
    },
    {
      key: 'echo',
      mode: 'single',
      sql: 'SELECT :note AS note, CAST(:nothing AS NVARCHAR(20)) AS nothing',
      datasourceId,
    },
  ];
  const params: TemplateParam[] = [
    {
      name: 'ids',
      label: 'Записи',
      type: 'query',
      required: true,
      defaultValue: null,
      options: null,
      sql: 'SELECT id AS value, name AS label FROM dbo.items ORDER BY id',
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
  await sourcePool?.close();
});

describe('реальный SQL Server 2022 через API', () => {
  it('CRUD, test connection и SELECT 1', async () => {
    const direct = await t.app.inject({
      method: 'POST',
      url: '/api/datasources/test',
      headers: { cookie: admin },
      payload: mssqlPayload(source, 'direct'),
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
      payload: mssqlPayload(source, 'mssql-renamed'),
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json()).toMatchObject({
      id: datasourceId,
      kind: 'mssql',
      name: 'mssql-renamed',
    });
    expect(patched.body).not.toContain(source.password);

    const listed = await t.app.inject({
      method: 'GET',
      url: '/api/datasources',
      headers: { cookie: admin },
    });
    expect(listed.json()).toContainEqual(
      expect.objectContaining({ id: datasourceId, kind: 'mssql', name: 'mssql-renamed' }),
    );
    const options = await t.app.inject({
      method: 'GET',
      url: '/api/datasources/options',
      headers: { cookie: admin },
    });
    expect(options.json()).toContainEqual({
      id: datasourceId,
      kind: 'mssql',
      name: 'mssql-renamed',
    });

    const temporary = await createDatasource(t, admin, 'mssql-delete');
    const removed = await t.app.inject({
      method: 'DELETE',
      url: `/api/datasources/${temporary}`,
      headers: { cookie: admin },
    });
    expect(removed.statusCode, removed.body).toBe(204);

    const selected = await runQuery('SELECT 1 AS value');
    expect(selected.statusCode, selected.body).toBe(200);
    expect(selected.json()).toEqual({
      columns: ['value'],
      rows: [{ value: 1 }],
      truncated: false,
    });
  });

  it('scalar, array и null передаются как bind в preview и отчёте', async () => {
    const note = "'; DELETE FROM dbo.items; --";
    const params = { ids: [1, 3], note, nothing: null };
    const expected = {
      filtered: [
        { id: 1, name: 'Альфа', amount: 10.25 },
        { id: 3, name: 'Гамма', amount: 30.5 },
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

    const count = await runQuery('SELECT COUNT(*) AS n FROM dbo.items');
    expect(count.json().rows).toEqual([{ n: 3 }]);
  });

  it('bracketed T-SQL проходит report, preview и parameter options', async () => {
    const id = await createTemplate(t, admin, datasourceId, {
      public: true,
      queries: [
        {
          key: 'bracketed',
          mode: 'single',
          sql: 'SELECT [INSERT] AS value FROM (SELECT 7 AS [INSERT]) AS [table]',
          datasourceId,
        },
      ],
      params: [
        {
          name: 'bracketed_option',
          label: 'Bracketed option',
          type: 'query',
          required: false,
          defaultValue: null,
          options: null,
          sql: 'SELECT [INSERT] AS value FROM (SELECT 8 AS [INSERT]) AS [table]',
          datasourceId,
          multiple: false,
        },
      ],
    });

    const previewed = await preview(id, {});
    expect(previewed.statusCode, previewed.body).toBe(200);
    expect(previewed.json().bracketed).toEqual({ value: 7 });

    const rendered = await t.app.inject({
      method: 'POST',
      url: `/api/reports/${id}/render`,
      headers: { cookie: user },
      payload: { params: {}, format: 'pdf' },
    });
    expect(rendered.statusCode, rendered.body).toBe(201);
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${rendered.json().runId}/file?format=pdf`,
      headers: { cookie: user },
    });
    expect(file.statusCode, file.body).toBe(200);
    expect(JSON.parse(file.body).bracketed).toEqual({ value: 7 });

    const options = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${id}/params/bracketed_option/options`,
      headers: { cookie: user },
      payload: { params: {} },
    });
    expect(options.statusCode, options.body).toBe(200);
    expect(options.json()).toEqual({ options: [{ value: 8, label: '8' }] });
  });

  it('SQL-список параметра и chart preview используют MSSQL', async () => {
    const options = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/params/ids/options`,
      headers: { cookie: user },
      payload: { params: {} },
    });
    expect(options.statusCode, options.body).toBe(200);
    expect(options.json()).toEqual({
      options: [
        { value: 1, label: 'Альфа' },
        { value: 2, label: 'Бета' },
        { value: 3, label: 'Гамма' },
      ],
    });

    const charts = await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${templateId}/charts`,
      headers: { cookie: admin },
      payload: [
        {
          key: 'amounts',
          query: 'filtered',
          type: 'bar',
          category: 'name',
          series: [{ column: 'amount', name: 'Сумма' }],
        },
      ],
    });
    expect(charts.statusCode, charts.body).toBe(200);
    const response = await preview(templateId, { ids: [1, 2, 3], note: null, nothing: null });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().charts.amounts.option).toMatchObject({
      xAxis: { data: ['Альфа', 'Бета', 'Гамма'] },
      series: [{ type: 'bar', name: 'Сумма', data: [10.25, null, 30.5] }],
    });
  });

  it('empty arrays не дают совпадений для representative SQL Server column types', async () => {
    const response = await runQuery(
      `SELECT id FROM (
         VALUES (
           1,
           CAST(1 AS INT),
           CAST(N'x' AS NVARCHAR(10)),
           CAST(1.25 AS DECIMAL(9,2)),
           CAST('2026-01-02' AS DATE),
           CAST('2026-01-02 03:04:05 +05:30' AS DATETIMEOFFSET),
           CAST('00112233-4455-6677-8899-aabbccddeeff' AS UNIQUEIDENTIFIER)
         )
       ) AS typed(id, intValue, stringValue, decimalValue, dateValue, offsetValue, guidValue)
       WHERE intValue IN (:ints)
          OR stringValue IN (:strings)
          OR decimalValue IN (:decimals)
          OR dateValue IN (:dates)
          OR offsetValue IN (:offsets)
          OR guidValue IN (:guids)`,
      { ints: [], strings: [], decimals: [], dates: [], offsets: [], guids: [] },
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ columns: ['id'], rows: [], truncated: false });
  });

  it('DECIMAL, DATE, DATETIME2 и DATETIMEOFFSET сохраняют точные значения', async () => {
    const response = await runQuery(`
      SELECT
        CAST('2026-01-02' AS DATE) AS day,
        CAST('2026-01-02 03:04:05.1234567' AS DATETIME2(7)) AS wallClock,
        CAST('2026-01-02 03:04:05.1234567 +05:30' AS DATETIMEOFFSET(7)) AS withOffset,
        CAST('12345678901234567890.1234567890' AS DECIMAL(38,10)) AS exactDecimal,
        CAST('123.45' AS DECIMAL(9,2)) AS safeDecimal,
        CAST(9223372036854775807 AS BIGINT) AS exactBigInt
    `);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().rows).toEqual([
      {
        day: '2026-01-02',
        wallClock: '2026-01-02T03:04:05.1234567',
        withOffset: '2026-01-02T03:04:05.1234567+05:30',
        exactDecimal: '12345678901234567890.1234567890',
        safeDecimal: 123.45,
        exactBigInt: '9223372036854775807',
      },
    ]);
  });

  it('потоковое чтение обрезает preview, а QUERY_MAX_ROWS отклоняет большой отчёт', async () => {
    const response = await runQuery(
      'SELECT TOP (60) object_id AS n FROM sys.all_objects ORDER BY object_id',
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().truncated).toBe(true);
    expect(response.json().rows).toHaveLength(50);

    const limited = await createTestApp({ carbone }, { queryMaxRows: 2 });
    try {
      const cookie = (await loginAs(limited, 'admin')).cookie;
      const ds = await createDatasource(limited, cookie, 'limited-mssql');
      const id = await createTemplate(limited, cookie, ds, {
        queries: [
          {
            key: 'rows',
            mode: 'list',
            sql: 'SELECT id FROM dbo.items ORDER BY id',
            datasourceId: ds,
          },
        ],
      });
      const tooMany = await limited.app.inject({
        method: 'POST',
        url: `/api/templates/${id}/preview`,
        headers: { cookie },
        payload: { params: {}, mode: 'data' },
      });
      expect(tooMany.statusCode, tooMany.body).toBe(400);
      expect(tooMany.json().error.code).toBe('TOO_MANY_ROWS');
    } finally {
      await limited.close();
    }
  });

  it('INSERT, DDL и multi-statement отклоняются без записи', async () => {
    for (const statement of [
      "INSERT INTO dbo.items (id, name) VALUES (99, N'запрещено')",
      'CREATE TABLE dbo.forbidden (id INT)',
      'SELECT 1; SELECT 2',
      'SELECT * FROM tempdb.sys.tables',
      'SELECT * FROM [linked_server].[database].[dbo].[items]',
      'SELECT * FROM dbo.items WITH (NOLOCK, READPAST)',
      'SELECT * FROM dbo.items WITH (UPDLOCK)',
    ]) {
      const response = await runQuery(statement);
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error.code).toBe('SQL_ERROR');
    }
    expect((await runQuery('SELECT COUNT(*) AS n FROM dbo.items')).json().rows).toEqual([{ n: 3 }]);
  });

  it('реальный request timeout отменяет запрос; следующий запрос использует исправный пул', async () => {
    const slow = await runQuery(`
      SELECT COUNT_BIG(*) AS n
      FROM sys.all_objects a
      CROSS JOIN sys.all_objects b
      CROSS JOIN sys.all_objects c
      CROSS JOIN sys.all_objects d
    `);
    expect(slow.statusCode, slow.body).toBe(504);
    expect(slow.json().error.code).toBe('TIMEOUT');

    const next = await runQuery('SELECT 42 AS value');
    expect(next.statusCode, next.body).toBe(200);
    expect(next.json().rows).toEqual([{ value: 42 }]);
  });

  it('introspection, check и probe выполняются на MSSQL', async () => {
    const tables = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${templateId}/schema/tables?datasourceId=${datasourceId}`,
      headers: { cookie: admin },
    });
    expect(tables.statusCode, tables.body).toBe(200);
    expect(tables.json().tables).toContainEqual({
      schema: 'dbo',
      name: 'items',
      kind: 'table',
      comment: null,
    });

    const described = await t.app.inject({
      method: 'GET',
      url: `/api/templates/${templateId}/schema/tables/dbo.items?datasourceId=${datasourceId}`,
      headers: { cookie: admin },
    });
    expect(described.statusCode, described.body).toBe(200);
    expect(described.json()).toMatchObject({
      schema: 'dbo',
      name: 'items',
      primaryKey: ['id'],
      columns: [
        { name: 'id', type: 'int', notNull: true },
        { name: 'name', type: 'nvarchar(40)', notNull: true },
        { name: 'amount', type: 'decimal(18,2)', notNull: false },
      ],
    });

    const checked = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/check`,
      headers: { cookie: admin },
      payload: {
        sql: 'SELECT id, name, amount FROM dbo.items WHERE id = :id;',
        datasourceId,
      },
    });
    expect(checked.statusCode, checked.body).toBe(200);
    expect(checked.json()).toEqual({
      ok: true,
      columns: [
        { name: 'id', type: 'int' },
        { name: 'name', type: 'nvarchar' },
        { name: 'amount', type: 'decimal' },
      ],
    });
    const badOrder = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/check`,
      headers: { cookie: admin },
      payload: {
        sql: 'SELECT id FROM dbo.items ORDER BY missing_column',
        datasourceId,
      },
    });
    expect(badOrder.json().ok).toBe(false);
    expect(badOrder.json().error).toContain('missing_column');

    const pagedSql = 'SELECT id FROM dbo.items ORDER BY id OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY';
    const pagedCheck = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/check`,
      headers: { cookie: admin },
      payload: { sql: pagedSql, datasourceId },
    });
    expect(pagedCheck.statusCode, pagedCheck.body).toBe(200);
    expect(pagedCheck.json()).toEqual({
      ok: true,
      columns: [{ name: 'id', type: 'int' }],
    });
    const pagedProbe = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/probe`,
      headers: { cookie: admin },
      payload: { sql: pagedSql, datasourceId },
    });
    expect(pagedProbe.statusCode, pagedProbe.body).toBe(200);
    expect(pagedProbe.json()).toEqual({ ok: true, sampled: true, nested: [] });

    const probed = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/probe`,
      headers: { cookie: admin },
      payload: { sql: 'SELECT id, amount FROM dbo.items ORDER BY id', datasourceId },
    });
    expect(probed.statusCode, probed.body).toBe(200);
    expect(probed.json()).toEqual({ ok: true, sampled: true, nested: [] });
    expect(probed.body).not.toContain('10.25');
  });

  it('blocked catalog request соблюдает QUERY_TIMEOUT_MS и возвращает TIMEOUT', async () => {
    const blocker = new sql.Transaction(sourcePool);
    await blocker.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
    try {
      await blocker.request().query('ALTER TABLE dbo.items ADD timeout_probe INT NULL');
      const response = await t.app.inject({
        method: 'GET',
        url: `/api/templates/${templateId}/schema/tables?datasourceId=${datasourceId}`,
        headers: { cookie: admin },
      });
      expect(response.statusCode, response.body).toBe(504);
      expect(response.json().error.code).toBe('TIMEOUT');
    } finally {
      await blocker.rollback();
    }
  });

  it('FOR JSON сохраняет unsafe BIGINT/DECIMAL, safe numbers, WITHOUT_ARRAY_WRAPPER и empty results', async () => {
    const values = `SELECT
      CAST(9223372036854775807 AS BIGINT) AS unsafeBigInt,
      CAST('12345678901234567890.1234567890' AS DECIMAL(38,10)) AS unsafeDecimal,
      CAST(42 AS INT) AS safeInt,
      CAST(1.25 AS DECIMAL(3,2)) AS safeDecimal`;
    const expected = {
      unsafeBigInt: '9223372036854775807',
      unsafeDecimal: '12345678901234567890.1234567890',
      safeInt: 42,
      safeDecimal: 1.25,
    };
    const jsonRecordset = 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B';

    const direct = await runQuery(`${values} FOR JSON PATH`);
    expect(direct.statusCode, direct.body).toBe(200);
    expect(direct.json().rows).toEqual([{ [jsonRecordset]: [expected] }]);

    const nested = await runQuery(`SELECT (${values} FOR JSON PATH) AS rows`);
    expect(nested.statusCode, nested.body).toBe(200);
    expect(nested.json().rows).toEqual([{ rows: [expected] }]);

    const object = await runQuery(`${values} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER`);
    expect(object.statusCode, object.body).toBe(200);
    expect(object.json().rows).toEqual([{ [jsonRecordset]: expected }]);

    const nestedObject = await runQuery(
      `SELECT (${values} FOR JSON PATH, WITHOUT_ARRAY_WRAPPER) AS rows`,
    );
    expect(nestedObject.statusCode, nestedObject.body).toBe(200);
    expect(nestedObject.json().rows).toEqual([{ rows: expected }]);

    const emptyDirect = await runQuery('SELECT id FROM dbo.items WHERE 1 = 0 FOR JSON PATH');
    expect(emptyDirect.statusCode, emptyDirect.body).toBe(200);
    expect(emptyDirect.json().rows).toEqual([{ [jsonRecordset]: [] }]);

    const emptyNested = await runQuery(
      'SELECT (SELECT id FROM dbo.items WHERE 1 = 0 FOR JSON PATH) AS rows',
    );
    expect(emptyNested.statusCode, emptyNested.body).toBe(200);
    expect(emptyNested.json().rows).toEqual([{ rows: [] }]);

    const directProbe = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/probe`,
      headers: { cookie: admin },
      payload: { sql: `${values} FOR JSON PATH`, datasourceId },
    });
    expect(directProbe.statusCode, directProbe.body).toBe(200);
    expect(directProbe.json()).toEqual({
      ok: true,
      sampled: true,
      nested: [
        {
          column: jsonRecordset,
          columns: [
            { name: 'unsafeBigInt', type: 'text' },
            { name: 'unsafeDecimal', type: 'text' },
            { name: 'safeInt', type: 'number' },
            { name: 'safeDecimal', type: 'number' },
          ],
        },
      ],
    });

    const emptyProbe = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/probe`,
      headers: { cookie: admin },
      payload: { sql: 'SELECT id FROM dbo.items WHERE 1 = 0 FOR JSON PATH', datasourceId },
    });
    expect(emptyProbe.statusCode, emptyProbe.body).toBe(200);
    expect(emptyProbe.json()).toEqual({
      ok: true,
      sampled: true,
      nested: [{ column: jsonRecordset, columns: [] }],
    });

    const directCheck = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/check`,
      headers: { cookie: admin },
      payload: {
        sql: 'SELECT DISTINCT id AS value FROM dbo.items ORDER BY id FOR JSON PATH',
        datasourceId,
      },
    });
    expect(directCheck.statusCode, directCheck.body).toBe(200);
    expect(directCheck.json()).toEqual({
      ok: true,
      columns: [{ name: jsonRecordset, type: 'nvarchar' }],
    });

    const limitedProbe = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/probe`,
      headers: { cookie: admin },
      payload: {
        sql: 'SELECT id AS value FROM dbo.items ORDER BY id OFFSET 0 ROWS FOR JSON PATH',
        datasourceId,
      },
    });
    expect(limitedProbe.statusCode, limitedProbe.body).toBe(200);
    expect(limitedProbe.json()).toEqual({
      ok: true,
      sampled: true,
      nested: [{ column: jsonRecordset, columns: [{ name: 'value', type: 'number' }] }],
    });
  });

  it('FOR JSON материализуется в execute/probe без разбора ordinary text; streaming maxRows сохраняется', async () => {
    const direct = await runQuery('SELECT id AS value FROM dbo.items WHERE id = 1 FOR JSON PATH');
    expect(direct.statusCode, direct.body).toBe(200);
    const jsonRecordset = 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B';
    expect(direct.json()).toEqual({
      columns: [jsonRecordset],
      rows: [{ [jsonRecordset]: [{ value: 1 }] }],
      truncated: false,
    });

    const ordinary = await runQuery(`SELECT N'[{"ordinary":true}]' AS rows`);
    expect(ordinary.statusCode, ordinary.body).toBe(200);
    expect(ordinary.json().rows).toEqual([{ rows: '[{"ordinary":true}]' }]);

    const nested = await runQuery(GROUPED_JSON_SQL);
    expect(nested.statusCode, nested.body).toBe(200);
    expect(nested.json().rows[0]).toEqual({
      contractor: 'Альфа',
      rows: [{ date: '2026-01-02', sum: 10.25 }],
    });
    expect(nested.json().rows.every((row: { rows: unknown }) => Array.isArray(row.rows))).toBe(
      true,
    );

    const probed = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${templateId}/queries/probe`,
      headers: { cookie: admin },
      payload: { sql: GROUPED_JSON_SQL, datasourceId },
    });
    expect(probed.statusCode, probed.body).toBe(200);
    expect(probed.json()).toEqual({
      ok: true,
      sampled: true,
      nested: [
        {
          column: 'rows',
          columns: [
            { name: 'date', type: 'date' },
            { name: 'sum', type: 'number' },
          ],
        },
      ],
    });

    const streamed = await runQuery(`SELECT TOP (60) a.object_id AS id,
      (SELECT 1 AS value FOR JSON PATH) AS rows
      FROM sys.all_objects a ORDER BY a.object_id`);
    expect(streamed.statusCode, streamed.body).toBe(200);
    expect(streamed.json().truncated).toBe(true);
    expect(streamed.json().rows).toHaveLength(50);
    expect(Array.isArray(streamed.json().rows[0].rows)).toBe(true);
  });

  it('MSSQL grouped sheet proposal использует реальный probe и генерирует nested tags', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'MSSQL grouped sheet', datasourceId, blank: 'xlsx' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    let step = 0;
    const llm = await fakeLlm(() => ({
      message:
        step++ === 0
          ? toolCall('propose_sheet', {
              title: 'Реестр',
              table: {
                key: 'groups',
                group: [{ column: 'contractor', label: 'Контрагент' }],
                rows: 'rows',
                columns: [
                  { column: 'date', label: 'Дата', type: 'date' },
                  { column: 'sum', label: 'Сумма', type: 'decimal' },
                ],
                subtotal: ['sum'],
                total: ['sum'],
              },
              explanation: 'Сгруппированный реестр',
            })
          : { content: 'Готово' },
    }));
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
              queries: [{ key: 'groups', mode: 'list', sql: GROUPED_JSON_SQL, datasourceId }],
              params: [],
              documentAutomation: true,
              sheet: {
                name: 'Лист1',
                cells: [{ ref: 'A1', text: 'Реестр' }],
                usedRange: 'A1',
                active: 'A1',
                truncated: false,
              },
            },
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().cards).toHaveLength(1);
      expect(response.json().cards[0]).toMatchObject({ type: 'sheet', key: 'groups' });
      expect(response.json().cards[0].layout.cells).toContainEqual(
        expect.objectContaining({ value: '{d.groups[i].rows[i].sum:formatN(2)}' }),
      );
    } finally {
      t.deps.documentAutomation = originalAutomation;
      await llm.close();
    }
  });

  it('AI author tools и prompt используют MSSQL dialect без строк данных', async () => {
    const sent: string[] = [];
    let step = 0;
    const llm = await fakeLlm((body) => {
      sent.push(JSON.stringify(body.messages));
      const steps = [
        toolCall('list_tables', { search: 'items' }),
        toolCall('describe_table', { name: 'dbo.items' }),
        toolCall('check_sql', {
          sql: 'SELECT id, name FROM dbo.items ORDER BY id OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY',
        }),
      ];
      return { message: steps[step++] ?? { content: 'Готово' } };
    });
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
          messages: [{ role: 'user', content: 'Добавь запрос' }],
          page: {
            path: `/admin/templates/${templateId}`,
            templateId,
            editor: { datasourceId, queries: [], params: [] },
          },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      const all = sent.join('\n');
      expect(all).toContain('Transact-SQL for Microsoft SQL Server');
      expect(all).toContain('IN (:name)');
      expect(all).toContain('items');
      expect(all).toContain('nvarchar(40)');
      expect(all).toContain('decimal');
      const finalMessages = JSON.parse(sent.at(-1)!) as { content?: string }[];
      expect(finalMessages.at(-1)?.content).toBe(
        JSON.stringify({
          ok: true,
          columns: [
            { name: 'id', type: 'int' },
            { name: 'name', type: 'nvarchar' },
          ],
        }),
      );
      expect(all).not.toContain('Альфа');
      expect(all).not.toContain('Гамма');
    } finally {
      await llm.close();
    }
  });

  it('AI prompt различает неdefault MSSQL query в PostgreSQL-default template', async () => {
    const pg = await createSourceDatabase('SELECT 1');
    const pgDatasource = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: { kind: 'postgresql', name: 'pg-default', ...pg, sslMode: 'disable' },
    });
    expect(pgDatasource.statusCode, pgDatasource.body).toBe(201);
    const pgDatasourceId = pgDatasource.json().id as string;
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'Mixed sheet', datasourceId: pgDatasourceId, blank: 'xlsx' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const saved = await t.app.inject({
      method: 'PUT',
      url: `/api/templates/${id}/queries`,
      headers: { cookie: admin },
      payload: [
        {
          key: 'ms_rows',
          mode: 'list',
          sql: 'SELECT id FROM dbo.items',
          datasourceId,
        },
      ],
    });
    expect(saved.statusCode, saved.body).toBe(200);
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
              datasourceId: pgDatasourceId,
              queries: [
                {
                  key: 'ms_rows',
                  mode: 'list',
                  sql: 'SELECT id FROM dbo.items',
                  datasourceId,
                },
              ],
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
      expect(prompt).toContain('ms_rows = Transact-SQL');
      expect(prompt).toContain(`${pgDatasourceId} = PostgreSQL`);
      expect(prompt).toContain(`${datasourceId} = Transact-SQL`);
      expect(prompt).toContain(
        'json_agg for PostgreSQL, FOR JSON PATH for MSSQL, or array_agg(CAST(ROW(...) AS ROW(named fields))) for Trino, according to the selected query datasource',
      );
    } finally {
      t.deps.documentAutomation = originalAutomation;
      await llm.close();
    }
  });

  it('MSSQL sheet prompt рекомендует FOR JSON PATH без PostgreSQL JSON functions', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'MSSQL sheet', datasourceId, blank: 'xlsx' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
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
          messages: [{ role: 'user', content: 'Сделай реестр' }],
          page: {
            path: `/admin/templates/${id}`,
            templateId: id,
            editor: {
              datasourceId,
              queries: [],
              params: [],
              documentAutomation: true,
              sheet: {
                name: 'Лист1',
                cells: [{ ref: 'A1', text: 'Реестр' }],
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
      expect(prompt).toContain('FOR JSON PATH');
      expect(prompt).not.toContain('json_agg');
      expect(prompt).not.toContain('json_build_object');
    } finally {
      t.deps.documentAutomation = originalAutomation;
      await llm.close();
    }
  });
});
