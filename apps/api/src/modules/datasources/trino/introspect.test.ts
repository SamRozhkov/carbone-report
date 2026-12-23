import type { Query, QueryResult } from '@trinodb/trino-js-client';
import { describe, expect, it, vi } from 'vitest';
import type { SourceSession, TrinoDatasourceConnection } from '../adapter';
import type { TrinoClient } from './protocol';
import { withTrinoReadOnly } from './session';

type Respond = (statement: string, query: Query) => QueryResult[] | 'hang';

const connection: TrinoDatasourceConnection = {
  kind: 'trino',
  host: 'trino.local',
  port: 8080,
  username: 'reader',
  catalog: 'tpch',
  schema: 'tiny',
  sslMode: 'disable',
  sslCa: null,
};

function iterator(pages: QueryResult[]) {
  let index = 0;
  return {
    next: async () => {
      const value = pages[index++]!;
      return { done: index === pages.length, value };
    },
  };
}

function assertTrino484TableMetadata(statement: string): void {
  if (!statement.includes('information_schema.tables')) return;
  const projection = /^EXECUTE IMMEDIATE 'SELECT ([\s\S]*?) FROM /.exec(statement)?.[1];
  if (projection?.split(',').some((column) => column.trim() === 'comment')) {
    throw new Error('Trino 484 information_schema.tables has no comment column');
  }
}

function fakeTrino(respond: Respond) {
  const queries: Query[] = [];
  const client = {
    query: vi.fn(async (query: Query) => {
      queries.push(query);
      if (query.query.startsWith('START TRANSACTION')) return iterator([{ id: 'start' }]);
      if (query.query === 'ROLLBACK') return iterator([{ id: 'rollback' }]);
      assertTrino484TableMetadata(query.query);
      const result = respond(query.query, query);
      if (result === 'hang') {
        return new Promise<never>((_resolve, reject) => {
          query.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }
      return iterator(result);
    }),
    cancelUri: vi.fn(async () => {}),
    close: vi.fn(),
  };
  return { client: client as unknown as TrinoClient, queries };
}

function page(columns: ReadonlyArray<readonly [string, string]>, data: unknown[][]): QueryResult {
  return {
    id: 'catalog',
    columns: columns.map(([name, type]) => ({ name, type })),
    data,
  };
}

const tableColumns = [
  ['schema', 'varchar'],
  ['name', 'varchar'],
  ['kind', 'varchar'],
  ['comment', 'varchar'],
] as const;
const columnColumns = [
  ['name', 'varchar'],
  ['type', 'varchar'],
  ['is_nullable', 'varchar'],
  ['comment', 'varchar'],
] as const;

async function run<T>(
  fake: ReturnType<typeof fakeTrino>,
  fn: (session: SourceSession) => Promise<T>,
  config: TrinoDatasourceConnection = connection,
  timeoutMs = 5000,
): Promise<T> {
  return withTrinoReadOnly(config, 'Reports', timeoutMs, fn, {
    createClient: () => fake.client,
  });
}

const catalogQueries = (fake: ReturnType<typeof fakeTrino>) =>
  fake.queries.filter((query) => query.query.includes('information_schema'));

describe('Trino introspection', () => {
  it('uses table_comment from the Trino 484 TABLES metadata contract', async () => {
    const fake = fakeTrino(() => [page(tableColumns, [['tiny', 'nation', 'BASE TABLE', 'Нации']])]);

    const result = await run(fake, (session) => session.listTables());

    expect(result.tables[0]).toMatchObject({ name: 'nation', comment: 'Нации' });
    expect(catalogQueries(fake)[0]!.query).toContain('table_comment AS comment');
  });

  it('lists tables and views with the configured schema first and searches names and comments', async () => {
    const fake = fakeTrino((statement) => {
      if (statement.includes('information_schema.tables')) {
        return [
          page(tableColumns, [
            ['tiny', 'nation', 'BASE TABLE', 'Нации'],
            ['tiny', 'nation_view', 'VIEW', null],
            ['other', 'orders', 'BASE TABLE', null],
          ]),
        ];
      }
      throw new Error(`Unexpected statement: ${statement}`);
    });

    const result = await run(fake, async (session) => ({
      all: await session.listTables(),
      byComment: await session.listTables('НАЦИ'),
      byName: await session.listTables('_VIEW'),
      literalPercent: await session.listTables('%'),
    }));

    expect(result.all).toEqual({
      total: 3,
      tables: [
        { schema: 'tiny', name: 'nation', kind: 'table', comment: 'Нации' },
        { schema: 'tiny', name: 'nation_view', kind: 'view', comment: null },
        { schema: 'other', name: 'orders', kind: 'table', comment: null },
      ],
    });
    expect(result.byComment.total).toBe(1);
    expect(result.byComment.tables[0]).toMatchObject({ name: 'nation' });
    expect(result.byName.total).toBe(1);
    expect(result.byName.tables[0]).toMatchObject({ name: 'nation_view' });
    expect(result.literalPercent).toEqual({ total: 0, tables: [] });
    const statement = catalogQueries(fake)[0]!.query;
    expect(statement).toContain('FROM "tpch".information_schema.tables');
    expect(statement).toContain('ORDER BY CASE WHEN table_schema = ? THEN 0 ELSE 1 END');
    expect(statement).toContain("USING 'tpch', 'tiny'");
  });

  it('returns the real total but at most 100 tables', async () => {
    const fake = fakeTrino(() => [
      page(
        tableColumns,
        Array.from({ length: 105 }, (_, index) => [
          'other',
          `table_${index + 1}`,
          'BASE TABLE',
          null,
        ]),
      ),
    ]);

    const result = await run(fake, (session) => session.listTables('table_'));

    expect(result.total).toBe(105);
    expect(result.tables).toHaveLength(100);
    expect(result.tables[0]).toMatchObject({ name: 'table_1' });
    expect(result.tables.at(-1)).toMatchObject({ name: 'table_100' });
  });

  it('describes bound catalog/schema/name, columns and comments with empty PK/FK', async () => {
    const fake = fakeTrino((statement) => {
      if (statement.includes('information_schema.tables')) {
        return [page(tableColumns, [['sales', 'orders', 'BASE TABLE', 'Заказы']])];
      }
      if (statement.includes('information_schema.columns')) {
        return [
          page(columnColumns, [
            ['id', 'bigint', 'NO', 'Идентификатор'],
            ['total', 'decimal(12,2)', 'YES', null],
          ]),
        ];
      }
      throw new Error(`Unexpected statement: ${statement}`);
    });

    const result = await run(fake, (session) => session.describeTable('sales.orders'));

    expect(result).toEqual({
      schema: 'sales',
      name: 'orders',
      kind: 'table',
      comment: 'Заказы',
      columns: [
        { name: 'id', type: 'bigint', notNull: true, comment: 'Идентификатор' },
        { name: 'total', type: 'decimal(12,2)', notNull: false, comment: null },
      ],
      primaryKey: [],
      foreignKeys: [],
    });
    const [tableQuery, columnsQuery] = catalogQueries(fake);
    expect(tableQuery!.query).not.toContain('sales.orders');
    expect(tableQuery!.query).toContain("USING 'tpch', 'sales', 'orders'");
    expect(columnsQuery!.query).toContain('LIMIT 300');
    expect(columnsQuery!.query).toContain("USING 'tpch', 'sales', 'orders'");
  });

  it('limits described columns to 300 and returns null for a missing table', async () => {
    const fake = fakeTrino((statement) => {
      if (statement.includes('information_schema.tables')) {
        return [page(tableColumns, [['tiny', 'wide', 'BASE TABLE', null]])];
      }
      return [
        page(
          columnColumns,
          Array.from({ length: 301 }, (_, index) => [`c${index + 1}`, 'integer', 'YES', null]),
        ),
      ];
    });

    const wide = await run(fake, (session) => session.describeTable('wide'));
    expect(wide?.columns).toHaveLength(300);
    expect(wide?.columns.at(-1)).toMatchObject({ name: 'c300' });

    const missing = fakeTrino(() => [page(tableColumns, [])]);
    await expect(
      run(missing, (session) => session.describeTable('hidden.secret')),
    ).resolves.toBeNull();
  });

  it('quotes the catalog identifier and keeps schema/table values out of the embedded SQL', async () => {
    const unsafe: TrinoDatasourceConnection = {
      ...connection,
      catalog: 'odd"catalog',
      schema: "tiny' OR 1=1 --",
    };
    const fake = fakeTrino(() => [page(tableColumns, [])]);

    await run(fake, (session) => session.describeTable(`${unsafe.schema}.orders`), unsafe);

    const statement = catalogQueries(fake)[0]!.query;
    const [embedded, values] = statement.split("' USING ");
    expect(embedded).toContain('FROM "odd""catalog".information_schema.tables');
    expect(embedded).not.toContain("tiny' OR 1=1 --");
    expect(values).toContain("'tiny'' OR 1=1 --'");
  });

  it('applies queryTimeoutMs to every catalog request', async () => {
    const fake = fakeTrino((statement) => {
      if (statement.includes('information_schema.tables')) {
        return [page(tableColumns, [['tiny', 'nation', 'BASE TABLE', null]])];
      }
      return [page(columnColumns, [])];
    });

    await run(fake, async (session) => {
      await session.listTables();
      await session.describeTable('nation');
    });

    const queries = catalogQueries(fake);
    expect(queries).toHaveLength(3);
    expect(queries.map((query) => query.session?.query_max_run_time)).toEqual([
      '5000ms',
      '5000ms',
      '5000ms',
    ]);
  });

  it('maps a catalog request timeout to TIMEOUT consistently with execute', async () => {
    const fake = fakeTrino(() => 'hang');

    await expect(
      run(fake, (session) => session.listTables(), connection, 20),
    ).rejects.toMatchObject({ code: 'TIMEOUT', status: 504 });
  });
});
