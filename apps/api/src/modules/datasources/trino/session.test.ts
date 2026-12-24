import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Trino, type QueryResult } from '@trinodb/trino-js-client';
import { AppError, text } from '../../../lib/errors';
import type { TrinoDatasourceConnection } from '../adapter';
import { createTrinoAdapter } from './index';
import { withTrinoReadOnly } from './session';

type RequestRecord = {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: string;
};

type MockServer = {
  connection: TrinoDatasourceConnection;
  requests: RequestRecord[];
};

const servers: http.Server[] = [];

function json(
  res: ServerResponse,
  body: QueryResult | Record<string, unknown>,
  headers: Record<string, string> = {},
): void {
  res.writeHead(200, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function sqlError(message: string): QueryResult {
  return {
    id: 'query-error',
    error: {
      message,
      errorCode: 1,
      errorName: 'USER_ERROR',
      errorType: 'USER_ERROR',
      failureInfo: { type: 'Error', message, suppressed: [], stack: [] },
    },
  };
}

async function mockTrino(
  respond: (request: RequestRecord, res: ServerResponse) => void,
): Promise<MockServer> {
  const requests: RequestRecord[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(request);
      respond(request, res);
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing mock server address');
  return {
    requests,
    connection: {
      kind: 'trino',
      host: '127.0.0.1',
      port: address.port,
      username: 'reader',
      catalog: 'tpch',
      schema: 'tiny',
      sslMode: 'disable',
      sslCa: null,
    },
  };
}

async function transactionServer(
  failStart = false,
  failStatement = false,
  hangRollback = false,
): Promise<MockServer> {
  let base = '';
  let transactionSequence = 0;
  let querySequence = 0;
  const pages = new Map<string, { clear: boolean }>();
  const server = await mockTrino((req, res) => {
    if (req.method === 'GET') {
      const page = pages.get(req.url!);
      json(
        res,
        { id: 'page-complete' },
        page?.clear ? { 'x-trino-clear-transaction-id': 'true' } : {},
      );
      return;
    }
    const statement = req.body;
    const id = `query-${++querySequence}`;
    if (statement.startsWith('START TRANSACTION')) {
      if (failStart) {
        json(res, sqlError('Current catalog does not support transactions'));
        return;
      }
      const transaction = `tx-${++transactionSequence}`;
      pages.set(`/next/${id}`, { clear: false });
      json(
        res,
        { id, nextUri: `${base}/next/${id}` },
        { 'x-trino-started-transaction-id': transaction },
      );
      return;
    }
    if (statement === 'ROLLBACK') {
      if (hangRollback) return;
      pages.set(`/next/${id}`, { clear: true });
      json(res, { id, nextUri: `${base}/next/${id}` });
      return;
    }
    if (failStatement) {
      json(res, sqlError('Catalog schema is unavailable'));
      return;
    }
    json(res, {
      id,
      columns: [{ name: 'one', type: 'integer' }],
      data: [[1]],
    });
  });
  base = `http://${server.connection.host}:${server.connection.port}`;
  return server;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      server.close();
      return once(server, 'close');
    }),
  );
});

describe('Trino read-only transaction lifecycle', () => {
  it('drains START/ROLLBACK, groups statements by transaction, and never reuses a cleared id', async () => {
    const server = await transactionServer();
    const close = vi.spyOn(Trino.prototype, 'close');

    await expect(
      withTrinoReadOnly(server.connection, 'Reporting', 1000, async (session) => {
        await session.run('SELECT 1');
        await session.run('SELECT 2');
        return 'done';
      }),
    ).resolves.toBe('done');
    await withTrinoReadOnly(server.connection, 'Reporting', 1000, async () => 'next');

    const posts = server.requests.filter((request) => request.method === 'POST');
    expect(posts.map((request) => request.body)).toEqual([
      'START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY',
      'SELECT 1',
      'SELECT 2',
      'ROLLBACK',
      'START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY',
      'ROLLBACK',
    ]);
    expect(posts.map((request) => request.headers['x-trino-transaction-id'])).toEqual([
      'NONE',
      'tx-1',
      'tx-1',
      'tx-1',
      'NONE',
      'tx-2',
    ]);
    const controlPages = server.requests.filter((request) => request.method === 'GET');
    expect(controlPages).toHaveLength(4);
    expect(controlPages.map((request) => request.headers['x-trino-transaction-id'])).toEqual([
      'tx-1',
      'tx-1',
      'tx-2',
      'tx-2',
    ]);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('keeps parallel transactions on separate clients', async () => {
    const server = await transactionServer();
    const adapter = createTrinoAdapter(server.connection);

    await Promise.all([
      adapter.withReadOnly('Reporting', 1000, (session) =>
        (session as unknown as { run(sql: string): Promise<unknown> }).run('SELECT 1'),
      ),
      adapter.withReadOnly('Reporting', 1000, (session) =>
        (session as unknown as { run(sql: string): Promise<unknown> }).run('SELECT 2'),
      ),
    ]);

    const selects = server.requests.filter(
      (request) => request.method === 'POST' && request.body.startsWith('SELECT'),
    );
    expect(selects.map((request) => request.body).sort()).toEqual(['SELECT 1', 'SELECT 2']);
    expect(new Set(selects.map((request) => request.headers['x-trino-transaction-id']))).toEqual(
      new Set(['tx-1', 'tx-2']),
    );
    await adapter.close();
  });

  it('surfaces unsupported START, rolls back once, and never retries in autocommit', async () => {
    const server = await transactionServer(true);
    const callback = vi.fn();

    const error = await withTrinoReadOnly(server.connection, 'Reporting', 1000, callback).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'SQL_ERROR', status: 400 });
    expect(JSON.stringify([(error as AppError).message, (error as AppError).internal])).toContain(
      'does not support transactions',
    );
    expect(callback).not.toHaveBeenCalled();
    expect(
      server.requests.filter((request) => request.method === 'POST').map((request) => request.body),
    ).toEqual(['START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY', 'ROLLBACK']);
  });

  it('preserves a first catalog statement error and performs only the transactional rollback', async () => {
    const server = await transactionServer(false, true);

    const error = await withTrinoReadOnly(server.connection, 'Reporting', 1000, async (session) => {
      await session.run('SELECT * FROM tpch.tiny.nation');
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'SQL_ERROR', status: 400 });
    const posts = server.requests.filter((request) => request.method === 'POST');
    expect(posts.map((request) => request.body)).toEqual([
      'START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY',
      'SELECT * FROM tpch.tiny.nation',
      'ROLLBACK',
    ]);
    expect(posts[1]?.headers['x-trino-transaction-id']).toBe('tx-1');
    expect(posts[2]?.headers['x-trino-transaction-id']).toBe('tx-1');
  });

  it('uses the report source name for statement transport failures', async () => {
    const server = await mockTrino((req, res) => {
      if (req.body.startsWith('START TRANSACTION')) {
        json(res, { id: 'start' }, { 'x-trino-started-transaction-id': 'tx-1' });
        return;
      }
      if (req.body === 'ROLLBACK') {
        json(res, { id: 'rollback' }, { 'x-trino-clear-transaction-id': 'true' });
        return;
      }
      res.socket?.destroy();
    });

    const error = await withTrinoReadOnly(server.connection, 'Reporting', 1000, async (session) => {
      await session.run('SELECT 1');
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      code: 'DATASOURCE_UNAVAILABLE',
      msg: { key: 'datasource.connectionLost', params: { name: 'Reporting' } },
    });
  });

  it('bounds a hanging ROLLBACK and preserves the original callback failure', async () => {
    const server = await transactionServer(false, false, true);
    const original = new Error('report failed');
    const close = vi.spyOn(Trino.prototype, 'close');
    const started = Date.now();

    await expect(
      withTrinoReadOnly(
        server.connection,
        'Reporting',
        1000,
        async () => {
          throw original;
        },
        { cleanupTimeoutMs: 20 },
      ),
    ).rejects.toBe(original);

    expect(Date.now() - started).toBeLessThan(500);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('Trino execute and draft session', () => {
  const what = text('sql.check');

  function controlStatement(req: RequestRecord, res: ServerResponse): boolean {
    if (req.body.startsWith('START TRANSACTION')) {
      json(res, { id: 'start' }, { 'x-trino-started-transaction-id': 'tx-1' });
      return true;
    }
    if (req.body === 'ROLLBACK') {
      json(res, { id: 'rollback' }, { 'x-trino-clear-transaction-id': 'true' });
      return true;
    }
    return false;
  }

  it('reads pages in order and returns all rows when the limit is not exceeded', async () => {
    let base = '';
    const server = await mockTrino((req, res) => {
      if (controlStatement(req, res)) return;
      if (req.method === 'POST') {
        json(res, {
          id: 'query-1',
          columns: [{ name: 'n', type: 'integer' }],
          nextUri: `${base}/next/1`,
        });
      } else if (req.url === '/next/1') {
        json(res, { id: 'query-1', data: [[1], [2]], nextUri: `${base}/next/2` });
      } else {
        json(res, { id: 'query-1', data: [[3]] });
      }
    });
    base = `http://${server.connection.host}:${server.connection.port}`;

    const result = await withTrinoReadOnly(server.connection, 'Reporting', 1000, (session) =>
      session.execute({ what, sql: 'SELECT n FROM numbers', params: {}, limit: 10 }),
    );

    expect(result).toEqual({
      columns: ['n'],
      rows: [{ n: 1 }, { n: 2 }, { n: 3 }],
      truncated: false,
    });
    expect(server.requests.some((request) => request.method === 'DELETE')).toBe(false);
  });

  it('stops after limit + 1 rows, truncates, and deletes the latest nextUri', async () => {
    let base = '';
    const server = await mockTrino((req, res) => {
      if (controlStatement(req, res)) return;
      if (req.method === 'POST') {
        json(res, {
          id: 'query-1',
          columns: [{ name: 'n', type: 'integer' }],
          nextUri: `${base}/next/1`,
        });
      } else if (req.url === '/next/1' && req.method === 'GET') {
        json(res, { id: 'query-1', data: [[1], [2], [3]], nextUri: `${base}/next/2` });
      } else if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
      }
    });
    base = `http://${server.connection.host}:${server.connection.port}`;

    const result = await withTrinoReadOnly(server.connection, 'Reporting', 1000, (session) =>
      session.execute({ what, sql: 'SELECT n FROM numbers', params: {}, limit: 2 }),
    );

    expect(result).toEqual({ columns: ['n'], rows: [{ n: 1 }, { n: 2 }], truncated: true });
    expect(
      server.requests
        .map((request) => [request.method, request.url])
        .filter(([method]) => method === 'DELETE'),
    ).toEqual([['DELETE', '/next/2']]);
    expect(
      server.requests.some((request) => request.method === 'GET' && request.url === '/next/2'),
    ).toBe(false);
  });

  it('returns TIMEOUT and allows the next clean session to succeed', async () => {
    let base = '';
    const server = await mockTrino((req, res) => {
      if (controlStatement(req, res)) return;
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
      } else if (req.method === 'POST' && req.body.includes('SELECT slow')) {
        json(res, { id: 'slow', nextUri: `${base}/next/slow` });
      } else if (req.method === 'GET' && req.url === '/next/slow') {
        return;
      } else if (req.method === 'POST') {
        json(res, { id: 'fast', columns: [{ name: 'n', type: 'integer' }], data: [[7]] });
      }
    });
    base = `http://${server.connection.host}:${server.connection.port}`;

    const error = await withTrinoReadOnly(server.connection, 'Reporting', 20, (session) =>
      session.execute({ what, sql: 'SELECT slow', params: {}, limit: 10 }),
    ).catch((e: unknown) => e);
    const next = await withTrinoReadOnly(server.connection, 'Reporting', 1000, (session) =>
      session.execute({ what, sql: 'SELECT 7 AS n', params: {}, limit: 10 }),
    );

    expect(error).toMatchObject({ code: 'TIMEOUT', status: 504 });
    expect(next.rows).toEqual([{ n: 7 }]);
  });

  it('surfaces execution SQL errors without hiding them as cancellation', async () => {
    const server = await mockTrino((req, res) => {
      if (controlStatement(req, res)) return;
      json(res, sqlError('Column is missing'));
    });

    const error = await withTrinoReadOnly(server.connection, 'Reporting', 1000, (session) =>
      session.execute({ what, sql: 'SELECT missing', params: {}, limit: 10 }),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'SQL_ERROR', status: 400 });
    expect(JSON.stringify([(error as AppError).message, (error as AppError).internal])).toContain(
      'Column is missing',
    );
  });

  it('preserves an unsafe BIGINT through the real client JSON parser', async () => {
    const server = await mockTrino((req, res) => {
      if (controlStatement(req, res)) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        '{"id":"query-1","columns":[{"name":"big","type":"bigint","typeSignature":{"rawType":"bigint","arguments":[]}}],"data":[[9007199254740993]]}',
      );
    });

    const result = await withTrinoReadOnly(server.connection, 'Reporting', 1000, (session) =>
      session.execute({ what, sql: 'SELECT big', params: {}, limit: 10 }),
    );

    expect(result.rows).toEqual([{ big: '9007199254740993' }]);
  });

  it('uses LIMIT 0/1 drafts with NULL params and returns only probe shape', async () => {
    const columns = [
      {
        name: 'items',
        type: 'array(row(id varchar,n integer))',
        typeSignature: {
          rawType: 'array',
          arguments: [
            {
              kind: 'TYPE',
              value: {
                rawType: 'row',
                arguments: [
                  {
                    kind: 'NAMED_TYPE',
                    value: {
                      fieldName: { name: 'id' },
                      typeSignature: { rawType: 'varchar', arguments: [] },
                    },
                  },
                  {
                    kind: 'NAMED_TYPE',
                    value: {
                      fieldName: { name: 'n' },
                      typeSignature: { rawType: 'integer', arguments: [] },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    ];
    const server = await mockTrino((req, res) => {
      if (controlStatement(req, res)) return;
      json(
        res,
        req.body.includes('LIMIT 0')
          ? { id: 'check', columns }
          : { id: 'probe', columns, data: [[[['secret-id', 42]]]] },
      );
    });

    const result = await withTrinoReadOnly(
      server.connection,
      'Reporting',
      1000,
      async (session) => ({
        check: await session.check({ sql: 'SELECT ARRAY[ROW(:id, :n)] AS items;', locale: 'en' }),
        probe: await session.probe({ sql: 'SELECT ARRAY[ROW(:id, :n)] AS items;', locale: 'en' }),
      }),
    );

    expect(result.check).toEqual({
      ok: true,
      columns: [{ name: 'items', type: 'array(row(id varchar,n integer))' }],
    });
    expect(result.probe).toEqual({
      ok: true,
      sampled: true,
      nested: [
        {
          column: 'items',
          columns: [
            { name: 'id', type: 'text' },
            { name: 'n', type: 'number' },
          ],
        },
      ],
    });
    expect(JSON.stringify(result.probe)).not.toContain('secret-id');
    expect(JSON.stringify(result.probe)).not.toContain('42');
    const drafts = server.requests.filter((request) => request.body.includes('EXECUTE IMMEDIATE'));
    expect(drafts.map((request) => request.body)).toEqual([
      "EXECUTE IMMEDIATE 'SELECT * FROM (\nSELECT ARRAY[ROW(?, ?)] AS items\n) q LIMIT 0' USING NULL, NULL",
      "EXECUTE IMMEDIATE 'SELECT * FROM (\nSELECT ARRAY[ROW(?, ?)] AS items\n) q LIMIT 1' USING NULL, NULL",
    ]);
  });
});
