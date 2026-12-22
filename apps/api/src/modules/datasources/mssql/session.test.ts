import { EventEmitter } from 'node:events';
import sql from 'mssql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCALES } from '@carbone-reports/shared/i18n';
import { Deadline } from '../../../lib/deadline';
import { AppError, text, translateMsg } from '../../../lib/errors';
import type { SourceSession } from '../adapter';
import { withMssqlReadOnly } from './session';

const what = text('sql.check');

type Run = (request: FakeRequest) => void;

class FakeRequest extends EventEmitter {
  stream = false;
  inputs: Array<{ name: string; value: unknown }> = [];
  sql = '';
  run: Run = () => {};
  cancel = vi.fn(() => {
    this.emit('error', Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }));
    this.emit('done');
  });

  input(name: string, value: unknown): this {
    this.inputs.push({ name, value });
    return this;
  }

  query(command: string): Promise<unknown> {
    this.sql = command;
    this.run(this);
    return Promise.resolve({});
  }
}

class FakeTransaction {
  requests: FakeRequest[] = [];
  overrides: Array<number | undefined> = [];
  begin = vi.fn(async (_level?: number) => this);
  rollback = vi.fn(async () => {});
  connection: { hasError: boolean } | null = null;

  get _acquiredConnection(): { hasError: boolean } | null {
    return this.connection;
  }

  request(config?: { requestTimeout?: number }): FakeRequest {
    this.overrides.push(config?.requestTimeout);
    const request = new FakeRequest();
    this.requests.push(request);
    return request;
  }
}

class FakePool {
  connected = false;
  connect = vi.fn(async () => {
    this.connected = true;
    return this;
  });
  release = vi.fn(async (_connection: unknown) => {});

  constructor(readonly tx: FakeTransaction) {}

  transaction(): FakeTransaction {
    return this.tx;
  }
}

async function withSession<T>(
  tx: FakeTransaction,
  fn: (session: SourceSession) => Promise<T>,
  secret = 'super-secret-password',
) {
  const pool = new FakePool(tx);
  return {
    pool,
    result: await withMssqlReadOnly(pool as never, 'Reports', 5000, fn, [secret]),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('MSSQL streaming session', () => {
  it('выполняет scalar/array/null как отдельные typed inputs в REPEATABLE READ транзакции', async () => {
    const tx = new FakeTransaction();
    const { result } = await withSession(tx, (session) =>
      session.execute({
        what,
        sql: 'SELECT :scalar AS value WHERE id IN (:ids) AND :nil IS NULL',
        params: { scalar: 'bound-value', ids: [10, 20], nil: null },
        limit: 10,
      }),
    );

    const request = tx.requests[0]!;
    expect(tx.begin).toHaveBeenCalledWith(sql.ISOLATION_LEVEL.REPEATABLE_READ);
    expect(request.stream).toBe(true);
    expect(request.sql).toBe('SELECT @p1 AS value WHERE id IN (@p2_1, @p2_2) AND @p3 IS NULL');
    expect(request.inputs).toEqual([
      { name: 'p1', value: 'bound-value' },
      { name: 'p2_1', value: 10 },
      { name: 'p2_2', value: 20 },
      { name: 'p3', value: null },
    ]);
    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(result).toEqual({ columns: [], rows: [], truncated: false });
  });

  it('возвращает локализуемую validation error при 2101 input без обращения к SQL Server', async () => {
    const tx = new FakeTransaction();
    await expect(
      withSession(tx, (session) =>
        session.execute({
          what,
          sql: 'SELECT * FROM t WHERE id IN (:ids)',
          params: { ids: Array.from({ length: 2101 }, (_, index) => index) },
          limit: 1,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'SQL_ERROR',
      status: 400,
      msg: {
        key: 'sql.error',
        params: { message: { key: 'sql.tooManyInputs' } },
      },
    });
    expect(tx.requests).toHaveLength(0);
  });

  it.each(LOCALES)('sql.tooManyInputs в %s не содержит unresolved placeholders', (locale) => {
    const rendered = translateMsg(locale, {
      key: 'sql.error',
      params: { what: text('sql.check'), message: text('sql.tooManyInputs') },
    });
    expect(rendered).toContain(translateMsg(locale, { key: 'sql.check' }));
    expect(rendered).toContain('2100');
    expect(rendered).not.toMatch(/\{\{[^}]+\}\}/);
  });

  it('стримит recordset/row и нормализует значения по Tedious column type', async () => {
    const streamingTx = new FakeTransaction();
    const originalRequest = streamingTx.request.bind(streamingTx);
    streamingTx.request = (config) => {
      const request = originalRequest(config);
      request.run = (req) => {
        req.emit('recordset', {
          value: { name: 'value', type: sql.TYPES.BigInt },
        });
        req.emit('row', { value: '9007199254740992' });
      };
      return request;
    };
    const streamed = await withSession(streamingTx, (session) =>
      session.execute({ what, sql: 'SELECT value', params: {}, limit: 10 }),
    );
    expect(streamed.result).toEqual({
      columns: ['value'],
      rows: [{ value: '9007199254740992' }],
      truncated: false,
    });
  });

  it('материализует только SQL-marked FOR JSON PATH columns, не ordinary JSON text', async () => {
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.run = (req) => {
        req.emit('recordset', {
          rows: { name: 'rows', type: sql.TYPES.NVarChar },
          ordinary: { name: 'ordinary', type: sql.TYPES.NVarChar },
        });
        req.emit('row', {
          rows: '[{"sum":10.25}]',
          ordinary: '[{"sum":20}]',
        });
      };
      return request;
    };
    const { result } = await withSession(tx, (session) =>
      session.execute({
        what,
        sql: `SELECT
          (SELECT amount AS [sum] FROM detail FOR JSON PATH) AS rows,
          N'ordinary' AS ordinary
          FROM groups`,
        params: {},
        limit: 10,
      }),
    );
    expect(result.rows).toEqual([{ rows: [{ sum: 10.25 }], ordinary: '[{"sum":20}]' }]);
  });

  it('probe обнаруживает nested columns в FOR JSON PATH', async () => {
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.query = async () => ({
        recordset: Object.assign([{ rows: '[{"date":"2026-01-02","sum":10.25}]' }], {
          columns: { rows: { name: 'rows', type: sql.TYPES.NVarChar } },
        }),
      });
      return request;
    };
    const { result } = await withSession(tx, (session) =>
      session.probe({
        sql: 'SELECT (SELECT amount AS [sum] FROM detail FOR JSON PATH) AS rows FROM groups',
        locale: 'ru',
      }),
    );
    expect(result).toEqual({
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
  });

  it('probe direct FOR JSON PATH использует sentinel и lossless nested metadata', async () => {
    const column = 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B';
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.query = async () => ({
        recordset: Object.assign([{ [column]: '[{"big":9223372036854775807,"safe":42}]' }], {
          columns: { [column]: { name: column, type: sql.TYPES.NVarChar } },
        }),
      });
      return request;
    };
    const { result } = await withSession(tx, (session) =>
      session.probe({
        sql: 'SELECT id FROM items FOR JSON PATH',
        locale: 'ru',
      }),
    );
    expect(result).toEqual({
      ok: true,
      sampled: true,
      nested: [
        {
          column,
          columns: [
            { name: 'big', type: 'text' },
            { name: 'safe', type: 'number' },
          ],
        },
      ],
    });
  });

  it.each([
    ['check', 'SELECT id FROM items FOR JSON PATH', 'SELECT TOP (0) id FROM items FOR JSON PATH'],
    [
      'probe',
      'SELECT DISTINCT id FROM items FOR JSON PATH',
      'SELECT DISTINCT TOP (1) id FROM items FOR JSON PATH',
    ],
    [
      'probe',
      'SELECT TOP (100) id FROM items FOR JSON PATH',
      'SELECT TOP (1) id FROM items FOR JSON PATH',
    ],
    [
      'check',
      'SELECT id FROM items ORDER BY id FOR JSON PATH',
      'SELECT TOP (0) id FROM items ORDER BY id FOR JSON PATH',
    ],
    [
      'probe',
      'SELECT id FROM items ORDER BY id OFFSET 0 ROWS FOR JSON PATH',
      'SELECT TOP (1) * FROM (\nSELECT id FROM items ORDER BY id OFFSET 0 ROWS\n) AS q FOR JSON PATH',
    ],
  ])('direct FOR JSON %s применяет requested limit scanner-aware', async (kind, sql, expected) => {
    const tx = new FakeTransaction();
    await withSession(tx, async (session) => {
      if (kind === 'check') await session.check({ sql, locale: 'ru' });
      else await session.probe({ sql, locale: 'ru' });
    });
    expect(tx.requests[0]!.sql).toBe(expected);
  });

  it('читает maxRows+1, отменяет запрос и возвращает ровно maxRows', async () => {
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.run = (req) => {
        req.emit('recordset', { value: { name: 'value', type: sql.TYPES.Int } });
        for (const value of [1, 2, 3]) req.emit('row', { value });
      };
      return request;
    };

    const { result } = await withSession(tx, (session) =>
      session.execute({ what, sql: 'SELECT value', params: {}, limit: 2 }),
    );
    expect(result).toEqual({
      columns: ['value'],
      rows: [{ value: 1 }, { value: 2 }],
      truncated: true,
    });
    expect(tx.requests[0]!.cancel).toHaveBeenCalledOnce();
    expect(tx.rollback).toHaveBeenCalledOnce();
  });

  it('ограничивает requestTimeout остатком deadline', async () => {
    let now = 1000;
    const deadline = new Deadline(100, () => now);
    const tx = new FakeTransaction();
    await withSession(tx, (session) => {
      now = 1025;
      return session.execute({ what, sql: 'SELECT 1', params: {}, limit: 1, deadline });
    });
    expect(tx.overrides).toEqual([75]);
  });

  it('при истечении deadline вызывает cancel и возвращает TIMEOUT', async () => {
    vi.useFakeTimers();
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.query = () => new Promise<unknown>((resolve) => request.once('done', resolve));
      return request;
    };

    const promise = withMssqlReadOnly(new FakePool(tx) as never, 'Reports', 5000, (session) =>
      session.execute({
        what,
        sql: 'SELECT 1',
        params: {},
        limit: 1,
        deadline: new Deadline(20),
      }),
    );
    const assertion = expect(promise).rejects.toMatchObject({ code: 'TIMEOUT', status: 504 });
    await vi.advanceTimersByTimeAsync(20);
    await assertion;
    expect(tx.requests[0]!.cancel).toHaveBeenCalledOnce();
    expect(tx.rollback).toHaveBeenCalledOnce();
  });

  it('не маскирует ошибку сервера ожидаемой отменой по maxRows', async () => {
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.run = (req) => {
        req.emit('error', Object.assign(new Error('real failure'), { code: 'EREQUEST' }));
        req.emit('error', Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }));
      };
      return request;
    };

    await expect(
      withSession(tx, (session) =>
        session.execute({ what, sql: 'SELECT 1', params: {}, limit: 1 }),
      ),
    ).rejects.toMatchObject({ code: 'SQL_ERROR' });
  });

  it('не принимает неожиданный ECANCEL за успешное завершение', async () => {
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.run = (req) => {
        req.emit('error', Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }));
      };
      return request;
    };

    await expect(
      withSession(tx, (session) =>
        session.execute({ what, sql: 'SELECT 1', params: {}, limit: 1 }),
      ),
    ).rejects.toMatchObject({ code: 'SQL_ERROR' });
  });

  it('при ошибке rollback уничтожает удерживаемое соединение и скрывает секреты', async () => {
    const tx = new FakeTransaction();
    const connection = { hasError: false };
    tx.connection = connection;
    tx.rollback = vi.fn(async () => {
      throw new Error('cleanup failed: super-secret-password');
    });

    const pool = new FakePool(tx);
    await expect(
      withMssqlReadOnly(pool as never, 'Reports', 5000, async () => 'ok', [
        'super-secret-password',
      ]),
    ).rejects.toMatchObject({ code: 'DATASOURCE_UNAVAILABLE' });
    expect(connection.hasError).toBe(true);
    expect(pool.release).toHaveBeenCalledWith(connection);
  });

  it('сохраняет исходный AppError операции и уничтожает соединение, если rollback тоже падает', async () => {
    const tx = new FakeTransaction();
    const connection = { hasError: false };
    tx.connection = connection;
    tx.rollback = vi.fn(async () => {
      throw new Error('rollback failed');
    });
    const sentinel = new AppError('SQL_ERROR', 400, { key: 'sql.txForbidden' });
    const pool = new FakePool(tx);

    await expect(
      withMssqlReadOnly(pool as never, 'Reports', 5000, async () => {
        throw sentinel;
      }),
    ).rejects.toBe(sentinel);
    expect(connection.hasError).toBe(true);
    expect(pool.release).toHaveBeenCalledWith(connection);
  });

  it('ошибка SQL не содержит пароль в message/details/internal', async () => {
    const tx = new FakeTransaction();
    const originalRequest = tx.request.bind(tx);
    tx.request = (config) => {
      const request = originalRequest(config);
      request.run = (req) => {
        req.emit(
          'error',
          Object.assign(new Error('failed with super-secret-password'), { code: 'EREQUEST' }),
        );
      };
      return request;
    };

    const error = await withSession(tx, (session) =>
      session.execute({ what, sql: 'SELECT 1', params: {}, limit: 1 }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(JSON.stringify(error)).not.toContain('super-secret-password');
    expect((error as Error).message).not.toContain('super-secret-password');
    expect((error as AppError).internal).not.toContain('super-secret-password');
  });
});
