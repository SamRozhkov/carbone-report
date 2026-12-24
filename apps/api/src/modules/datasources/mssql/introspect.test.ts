import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { SourceSession } from '../adapter';
import { withMssqlReadOnly } from './session';

type Row = Record<string, unknown>;
type Result = Row[] & { columns?: Record<string, unknown> };
type Respond = (sql: string, inputs: Record<string, unknown>) => Result | Promise<Result>;

class FakeRequest extends EventEmitter {
  stream = true;
  sql = '';
  inputs: Record<string, unknown> = {};
  cancel = vi.fn();

  constructor(private readonly respond: Respond) {
    super();
  }

  input(name: string, value: unknown): this {
    this.inputs[name] = value;
    return this;
  }

  async query(command: string): Promise<{ recordset?: Result }> {
    this.sql = command;
    return { recordset: this.stream ? undefined : await this.respond(command, this.inputs) };
  }
}

class FakeTransaction {
  requests: FakeRequest[] = [];
  requestTimeouts: Array<number | undefined> = [];
  begin = vi.fn(async () => this);
  rollback = vi.fn(async () => {});

  constructor(private readonly respond: Respond) {}

  request(config?: { requestTimeout?: number }): FakeRequest {
    this.requestTimeouts.push(config?.requestTimeout);
    const request = new FakeRequest(this.respond);
    this.requests.push(request);
    return request;
  }
}

async function run<T>(tx: FakeTransaction, fn: (session: SourceSession) => Promise<T>): Promise<T> {
  const pool = { connect: vi.fn(async () => {}), transaction: () => tx };
  return withMssqlReadOnly(pool as never, 'Reports', 5000, fn);
}

const rows = <T extends Row>(values: T[]): T[] & { columns?: Record<string, unknown> } => values;
const table = (id: number, name: string, schema = 'dbo') => ({ id, schema, name });

const catalogRespond =
  (
    options: { tableCount?: number; commentsFail?: boolean; foreignKeysFail?: boolean } = {},
  ): Respond =>
  (command, inputs) => {
    const sql = command.toLowerCase();
    if (sql.includes('from sys.tables') && sql.includes('top (1)')) {
      return rows([{ id: 10, schema: 'sales', name: 'orders' }]);
    }
    if (sql.includes('from sys.tables')) {
      return rows(
        Array.from({ length: options.tableCount ?? 3 }, (_, i) =>
          table(i + 1, ['companies', 'invoices', 'order_items'][i] ?? `table_${i + 1}`),
        ),
      );
    }
    if (sql.includes('from sys.extended_properties')) {
      if (options.commentsFail)
        throw Object.assign(new Error('metadata permission denied'), { number: 229 });
      return rows(
        [
          { id: 1, minorId: 0, name: null, comment: 'Покупатели' },
          { id: 10, minorId: 0, name: null, comment: 'Заказы' },
          { id: 10, minorId: 2, name: 'total', comment: 'Сумма' },
        ].filter((comment) => inputs.objectId === undefined || comment.id === inputs.objectId),
      );
    }
    if (sql.includes('from sys.columns') && sql.includes('top (300)')) {
      return rows([
        { name: 'id', type: 'int', notNull: true },
        { name: 'total', type: 'decimal(12,2)', notNull: false },
      ]);
    }
    if (sql.includes('from sys.indexes')) return rows([{ name: 'id' }]);
    if (sql.includes('from sys.foreign_keys')) {
      if (options.foreignKeysFail)
        throw Object.assign(new Error('foreign key permission denied'), { number: 229 });
      return rows([
        {
          id: 20,
          name: 'FK_orders_company',
          columnName: 'company_id',
          refSchema: 'sales',
          refTable: 'companies',
          refColumn: 'id',
          ordinal: 1,
        },
      ]);
    }
    throw new Error(`Unexpected catalog query: ${command}`);
  };

describe('MSSQL introspection', () => {
  it('lists accessible tables and searches names and comments case-insensitively', async () => {
    const tx = new FakeTransaction(catalogRespond());
    const all = await run(tx, (session) => session.listTables());
    expect(all).toEqual({
      total: 3,
      tables: [
        { schema: 'dbo', name: 'companies', kind: 'table', comment: 'Покупатели' },
        { schema: 'dbo', name: 'invoices', kind: 'table', comment: null },
        { schema: 'dbo', name: 'order_items', kind: 'table', comment: null },
      ],
    });
    await expect(run(tx, (session) => session.listTables('ПОКУП'))).resolves.toMatchObject({
      total: 1,
      tables: [{ name: 'companies' }],
    });
    await expect(run(tx, (session) => session.listTables('ORDER_'))).resolves.toMatchObject({
      total: 1,
      tables: [{ name: 'order_items' }],
    });
    expect(tx.requests[0]!.inputs).toEqual({});
  });

  it('returns the real total but at most 100 tables', async () => {
    const tx = new FakeTransaction(catalogRespond({ tableCount: 105 }));
    const result = await run(tx, (session) => session.listTables('table_'));
    expect(result.total).toBe(102);
    expect(result.tables).toHaveLength(100);
    expect(result.tables[0]).toMatchObject({ name: 'table_4' });
    expect(result.tables.at(-1)).toMatchObject({ name: 'table_103' });
  });

  it('describes bound schema/name, columns, PK/FK and extended-property comments', async () => {
    const tx = new FakeTransaction(catalogRespond());
    const result = await run(tx, (session) => session.describeTable('sales.orders'));
    expect(result).toEqual({
      schema: 'sales',
      name: 'orders',
      kind: 'table',
      comment: 'Заказы',
      columns: [
        { name: 'id', type: 'int', notNull: true, comment: null },
        { name: 'total', type: 'decimal(12,2)', notNull: false, comment: 'Сумма' },
      ],
      primaryKey: ['id'],
      foreignKeys: [
        {
          columns: ['company_id'],
          references: { schema: 'sales', table: 'companies', columns: ['id'] },
        },
      ],
    });
    expect(tx.requests[0]!.inputs).toEqual({ schema: 'sales', name: 'orders' });
    expect(tx.requests[0]!.inputs).not.toHaveProperty('objectId');
    for (const request of tx.requests.slice(1)) expect(request.inputs.objectId).toBe(10);
    expect(tx.requests[0]!.sql).not.toContain('sales.orders');
  });

  it('limits described columns to 300', async () => {
    const base = catalogRespond();
    const tx = new FakeTransaction((command, inputs) => {
      if (command.toLowerCase().includes('from sys.columns') && command.includes('TOP (300)')) {
        return rows(
          Array.from({ length: 301 }, (_, i) => ({
            name: `c${i + 1}`,
            type: 'int',
            notNull: false,
          })),
        );
      }
      return base(command, inputs);
    });
    const result = await run(tx, (session) => session.describeTable('orders'));
    expect(result?.columns).toHaveLength(300);
    expect(tx.requests[0]!.inputs).toEqual({ schema: null, name: 'orders' });
  });

  it('returns null for an unavailable table and empty optional metadata without permission', async () => {
    const missing = new FakeTransaction(() => rows([]));
    await expect(
      run(missing, (session) => session.describeTable('hidden.secret')),
    ).resolves.toBeNull();

    const tx = new FakeTransaction(catalogRespond({ commentsFail: true, foreignKeysFail: true }));
    const result = await run(tx, (session) => session.describeTable('sales.orders'));
    expect(result).toMatchObject({ comment: null, primaryKey: ['id'], foreignKeys: [] });
    expect(result?.columns.every((column) => column.comment === null)).toBe(true);

    const listTx = new FakeTransaction(catalogRespond({ commentsFail: true }));
    const list = await run(listTx, (session) => session.listTables());
    expect(list.tables.every((item) => item.comment === null)).toBe(true);
  });

  it('applies QUERY_TIMEOUT_MS to every listTables and describeTable catalog request', async () => {
    const listTx = new FakeTransaction(catalogRespond());
    await run(listTx, (session) => session.listTables());
    expect(listTx.requestTimeouts).toHaveLength(2);
    expect(listTx.requestTimeouts).toEqual([5000, 5000]);

    const describeTx = new FakeTransaction(catalogRespond());
    await run(describeTx, (session) => session.describeTable('sales.orders'));
    expect(describeTx.requestTimeouts).toHaveLength(5);
    expect(describeTx.requestTimeouts).toEqual([5000, 5000, 5000, 5000, 5000]);
  });

  it('maps a catalog request timeout to TIMEOUT consistently with execute', async () => {
    const tx = new FakeTransaction(() => {
      throw Object.assign(new Error('catalog timeout'), { code: 'ETIMEOUT' });
    });
    await expect(run(tx, (session) => session.listTables())).rejects.toMatchObject({
      code: 'TIMEOUT',
      status: 504,
    });
  });

  it('does not hide connection failures while reading optional metadata', async () => {
    const base = catalogRespond();
    const tx = new FakeTransaction((command, inputs) => {
      if (command.toLowerCase().includes('from sys.extended_properties'))
        throw Object.assign(new Error('socket closed'), { code: 'ESOCKET' });
      return base(command, inputs);
    });
    await expect(run(tx, (session) => session.listTables())).rejects.toMatchObject({
      code: 'DATASOURCE_UNAVAILABLE',
    });
  });
});

describe('MSSQL check/probe', () => {
  it('checks a derived SELECT TOP (0), binds null parameters and removes a trailing semicolon', async () => {
    const recordset = Object.assign([], {
      columns: { value: { name: 'value', type: { name: 'Int' } } },
    });
    const tx = new FakeTransaction(() => recordset);
    const result = await run(tx, (session) =>
      session.check({ sql: 'SELECT :value AS value; -- final comment', locale: 'ru' }),
    );
    expect(result).toEqual({ ok: true, columns: [{ name: 'value', type: 'int' }] });
    const request = tx.requests[0]!;
    expect(request.sql).toBe(
      'SELECT TOP (0) * FROM (\nSELECT @p1 AS value -- final comment\n) AS q',
    );
    expect(request.inputs).toEqual({ p1: null });
    expect(request.stream).toBe(false);
  });

  it.each([
    [
      'nested ORDER BY',
      'SELECT ROW_NUMBER() OVER (ORDER BY value) AS rn FROM items',
      'SELECT ROW_NUMBER() OVER (ORDER BY value) AS rn FROM items',
    ],
    [
      'OFFSET/FETCH',
      'SELECT value FROM items ORDER BY value OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY',
      'SELECT value FROM items ORDER BY value OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY',
    ],
    [
      'ORDER BY in a comment',
      'SELECT value FROM items /* ORDER BY value */',
      'SELECT value FROM items /* ORDER BY value */',
    ],
  ])('does not inject TOP for %s', async (_name, statement, expected) => {
    const recordset = Object.assign([], {
      columns: { value: { name: 'value', type: { name: 'Int' } } },
    });
    const tx = new FakeTransaction(() => recordset);
    await run(tx, (session) => session.check({ sql: statement, locale: 'ru' }));
    expect(tx.requests[0]!.sql).toBe(`SELECT TOP (0) * FROM (\n${expected}\n) AS q`);
  });

  it('allows outer ORDER BY and preserves nested ORDER BY in a derived probe query', async () => {
    const recordset = Object.assign([{ value: 1 }], {
      columns: { value: { name: 'value', type: { name: 'Int' } } },
    });
    const tx = new FakeTransaction(() => recordset);
    const result = await run(tx, (session) =>
      session.probe({
        sql: 'SELECT value, ROW_NUMBER() OVER (ORDER BY value) AS rn FROM items /* comment */ ORDER BY value -- final comment',
        locale: 'ru',
      }),
    );
    expect(result).toMatchObject({ ok: true, sampled: true });
    expect(tx.requests[0]!.sql).toBe(
      'SELECT TOP (1) * FROM (\nSELECT TOP (100) PERCENT value, ROW_NUMBER() OVER (ORDER BY value) AS rn FROM items /* comment */ ORDER BY value -- final comment\n) AS q',
    );
  });

  it('probes SELECT TOP (1) without exposing row values', async () => {
    const recordset = Object.assign([{ value: 'secret-row-value' }], {
      columns: { value: { name: 'value', type: { name: 'NVarChar' } } },
    });
    let command = '';
    const tx = new FakeTransaction((sql) => {
      command = sql;
      return recordset;
    });
    const result = await run(tx, (session) =>
      session.probe({ sql: 'SELECT value FROM items;', locale: 'ru' }),
    );
    expect(command).toBe('SELECT TOP (1) * FROM (\nSELECT value FROM items\n) AS q');
    expect(result).toEqual({ ok: true, sampled: true, nested: [] });
    expect(JSON.stringify(result)).not.toContain('secret-row-value');
  });
});
