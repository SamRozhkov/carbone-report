import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Trino, type QueryResult } from '@trinodb/trino-js-client';
import { Deadline } from '../../../lib/deadline';
import { AppError, text } from '../../../lib/errors';
import { runTrinoStatement } from './protocol';

const require = createRequire(import.meta.url);
const clientPath = require.resolve('@trinodb/trino-js-client');
const axios = require(require.resolve('axios', { paths: [dirname(clientPath)] }));

type RequestRecord = {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
};

type MockServer = {
  url: string;
  requests: RequestRecord[];
  close: () => Promise<void>;
};

const servers: http.Server[] = [];

async function mockTrino(
  respond: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockServer> {
  const requests: RequestRecord[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    respond(req, res);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing mock server address');

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

function json(
  res: ServerResponse,
  body: string | QueryResult,
  headers: Record<string, string> = {},
): void {
  res.writeHead(200, { 'content-type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function captureAxiosSignals(): unknown[] {
  const signals: unknown[] = [];
  const create = axios.create;
  vi.spyOn(axios, 'create').mockImplementation((config: unknown) => {
    const instance = create(config);
    const request = instance.request;
    instance.request = (requestConfig: { signal?: unknown }) => {
      signals.push(requestConfig.signal);
      return request(requestConfig);
    };
    return instance;
  });
  return signals;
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

describe('patched Trino transport', () => {
  it('passes the identical statement AbortSignal to POST and every nextUri GET', async () => {
    const server = await mockTrino((req, res) => {
      if (req.method === 'POST') {
        json(res, { id: 'query-1', nextUri: `${server.url}/next/1` });
      } else {
        json(res, { id: 'query-1', data: [[1]] });
      }
    });
    const signals = captureAxiosSignals();
    const controller = new AbortController();
    const trino = Trino.create({ server: server.url });

    const results = await trino.query({ query: 'SELECT 1', signal: controller.signal });
    await results.next();

    expect(server.requests.map((request) => request.method)).toEqual(['POST', 'GET']);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBe(controller.signal);
    expect(signals[1]).toBe(controller.signal);
    trino.close();
  });

  it('sends a started transaction on nextUri GET and removes it after clear', async () => {
    const server = await mockTrino((req, res) => {
      if (req.url === '/next/1') {
        json(res, { id: 'query-1', data: [[1]] }, { 'x-trino-clear-transaction-id': 'true' });
      } else if (server.requests.length === 1) {
        json(
          res,
          { id: 'query-1', nextUri: `${server.url}/next/1` },
          { 'x-trino-started-transaction-id': 'transaction-1' },
        );
      } else {
        json(res, { id: 'query-2' });
      }
    });
    const trino = Trino.create({ server: server.url });

    const started = await trino.query('START TRANSACTION');
    await started.next();
    await trino.query('SELECT 1');

    expect(server.requests).toHaveLength(3);
    expect(server.requests[0]?.headers['x-trino-transaction-id']).toBeUndefined();
    expect(server.requests[1]?.headers['x-trino-transaction-id']).toBe('transaction-1');
    expect(server.requests[2]?.headers['x-trino-transaction-id']).toBeUndefined();
    trino.close();
  });

  it('does not share a started transaction with the next client session', async () => {
    const server = await mockTrino((_req, res) => {
      json(res, { id: 'query-1' }, { 'x-trino-started-transaction-id': 'transaction-1' });
    });
    const first = Trino.create({ server: server.url });
    const second = Trino.create({ server: server.url });

    await first.query('START TRANSACTION');
    await second.query('SELECT 1');

    expect(server.requests[0]?.headers['x-trino-transaction-id']).toBeUndefined();
    expect(server.requests[1]?.headers['x-trino-transaction-id']).toBeUndefined();
    first.close();
    second.close();
  });

  it('deletes the supplied cancelUri with the optional AbortSignal', async () => {
    const server = await mockTrino((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    const signals = captureAxiosSignals();
    const controller = new AbortController();
    const trino = Trino.create({ server: server.url });

    await expect(
      trino.cancelUri(`${server.url}/next/cancel`, controller.signal),
    ).resolves.toBeUndefined();

    expect(server.requests[0]).toMatchObject({ method: 'DELETE', url: '/next/cancel' });
    expect(signals[0]).toBe(controller.signal);
    trino.close();
  });

  it('passes parseReviver through Axios so unsafe integer source is preserved', async () => {
    const server = await mockTrino((_req, res) => {
      json(res, '{"id":"query-1","data":[[9007199254740993,42]]}');
    });
    const trino = Trino.create({
      server: server.url,
      parseReviver: (_key, value, context) => {
        if (typeof value === 'number' && !Number.isSafeInteger(value)) return context?.source;
        return value;
      },
    });

    const results = await trino.query('SELECT value');

    await expect(results.next()).resolves.toMatchObject({
      value: { data: [['9007199254740993', 42]] },
      done: true,
    });
    trino.close();
  });

  it('close destroys the HTTPS agent owned by the client', async () => {
    const server = await mockTrino((_req, res) => json(res, { id: 'unused' }));
    const destroy = vi.spyOn(https.Agent.prototype, 'destroy');
    const trino = Trino.create({ server: server.url });

    trino.close();

    expect(destroy).toHaveBeenCalledOnce();
  });
});

describe('Trino statement protocol', () => {
  it.each([429, 502, 503, 504])(
    'retries HTTP %i without repeating a successful statement',
    async (status) => {
      let attempts = 0;
      const server = await mockTrino((_req, res) => {
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(status, status === 429 ? { 'retry-after': '0' } : undefined);
          res.end();
          return;
        }
        json(res, { id: 'query-1', data: [[1]] });
      });
      const trino = Trino.create({ server: server.url });

      const pages = await runTrinoStatement(trino, 'SELECT 1', { timeoutMs: 1000 });

      expect(attempts).toBe(2);
      expect(pages.at(-1)?.data).toEqual([[1]]);
      trino.close();
    },
  );

  it('honors Retry-After before retrying a 429 response', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const server = await mockTrino((_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(429, { 'retry-after': '2' });
        res.end();
        return;
      }
      json(res, { id: 'query-1' });
    });
    const trino = Trino.create({ server: server.url });

    await runTrinoStatement(trino, 'SELECT 1', {
      timeoutMs: 5000,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(delays).toEqual([2000]);
    expect(attempts).toBe(2);
    trino.close();
  });

  it('stops retrying at the existing deadline', async () => {
    let attempts = 0;
    const server = await mockTrino((_req, res) => {
      attempts += 1;
      res.writeHead(503);
      res.end();
    });
    const trino = Trino.create({ server: server.url });

    const error = await runTrinoStatement(trino, 'SELECT 1', {
      timeoutMs: 1000,
      deadline: new Deadline(20),
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('TIMEOUT');
    expect(attempts).toBe(1);
    trino.close();
  });

  it('maps Trino SQL failures and redacts credentials from every error field', async () => {
    const server = await mockTrino((_req, res) =>
      json(res, {
        id: 'query-1',
        error: {
          message: 'denied for super-secret and Basic cmVhZGVyOnN1cGVyLXNlY3JldA==',
          errorCode: 1,
          errorName: 'USER_ERROR',
          errorType: 'USER_ERROR',
          failureInfo: { type: 'Error', message: 'denied', suppressed: [], stack: [] },
        },
      }),
    );
    const trino = Trino.create({ server: server.url });

    const error = await runTrinoStatement(trino, 'SELECT 1', {
      what: text('sql.check'),
      secrets: ['super-secret', 'Basic cmVhZGVyOnN1cGVyLXNlY3JldA=='],
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('SQL_ERROR');
    const appError = error as AppError;
    expect(JSON.stringify([appError.message, appError.details, appError.internal])).not.toContain(
      'super-secret',
    );
    expect(JSON.stringify([appError.message, appError.details, appError.internal])).not.toContain(
      'cmVhZGVyOnN1cGVyLXNlY3JldA==',
    );
    trino.close();
  });

  it('maps other HTTP failures to datasource unavailable without retrying', async () => {
    let attempts = 0;
    const server = await mockTrino((_req, res) => {
      attempts += 1;
      res.writeHead(400);
      res.end();
    });
    const trino = Trino.create({ server: server.url });

    const error = await runTrinoStatement(trino, 'SELECT 1', {
      sourceName: 'Reporting',
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'DATASOURCE_UNAVAILABLE', status: 502 });
    expect(attempts).toBe(1);
    trino.close();
  });

  it('does not issue a request or retry after a local abort', async () => {
    const server = await mockTrino((_req, res) => json(res, { id: 'unused' }));
    const trino = Trino.create({ server: server.url });
    const controller = new AbortController();
    controller.abort();

    const error = await runTrinoStatement(trino, 'SELECT 1', {
      signal: controller.signal,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('TIMEOUT');
    expect(server.requests).toHaveLength(0);
    trino.close();
  });

  it('caps query_max_run_time by the existing deadline', async () => {
    const server = await mockTrino((_req, res) => json(res, { id: 'query-1' }));
    const trino = Trino.create({ server: server.url });

    await runTrinoStatement(trino, 'SELECT 1', {
      timeoutMs: 1000,
      deadline: new Deadline(35, () => 1000),
    });

    expect(server.requests[0]?.headers['x-trino-session']).toBe('query_max_run_time=35ms');
    trino.close();
  });

  it('retries a failed next-page GET without duplicating rows', async () => {
    let pageAttempts = 0;
    const server = await mockTrino((req, res) => {
      if (req.method === 'POST') {
        json(res, { id: 'query-1', nextUri: `${server.url}/next/1` });
        return;
      }
      pageAttempts += 1;
      if (pageAttempts === 1) {
        res.writeHead(503);
        res.end();
        return;
      }
      json(res, { id: 'query-1', data: [[1]] });
    });
    const trino = Trino.create({ server: server.url });

    const pages = await runTrinoStatement(trino, 'SELECT 1', {
      timeoutMs: 1000,
      sleep: async () => {},
    });

    expect(pageAttempts).toBe(2);
    expect(pages.flatMap((page) => page.data ?? [])).toEqual([[1]]);
    trino.close();
  });

  it('honors an HTTP-date Retry-After header', async () => {
    const now = Date.parse('2026-12-23T12:00:00.000Z');
    const delays: number[] = [];
    let attempts = 0;
    const server = await mockTrino((_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(429, { 'retry-after': 'Wed, 23 Dec 2026 12:00:02 GMT' });
        res.end();
        return;
      }
      json(res, { id: 'query-1' });
    });
    const trino = Trino.create({ server: server.url });

    await runTrinoStatement(trino, 'SELECT 1', {
      timeoutMs: 5000,
      now: () => now,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(delays).toEqual([2000]);
    trino.close();
  });

  it('aborts a timed-out page and deletes the latest nextUri with independent cleanup', async () => {
    const controller = new AbortController();
    const server = await mockTrino((req, res) => {
      if (req.method === 'POST') {
        json(res, { id: 'query-1', nextUri: `${server.url}/next/1` });
      } else if (req.url === '/next/1' && req.method === 'GET') {
        json(res, { id: 'query-1', data: [[1]], nextUri: `${server.url}/next/2` });
      } else if (req.url === '/next/2' && req.method === 'GET') {
        controller.abort();
      } else if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
      }
    });
    const trino = Trino.create({ server: server.url });

    const error = await runTrinoStatement(trino, 'SELECT slow', {
      timeoutMs: 1000,
      signal: controller.signal,
      cancelTimeoutMs: 100,
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'TIMEOUT', status: 504 });
    expect(server.requests.map((request) => [request.method, request.url])).toContainEqual([
      'DELETE',
      '/next/2',
    ]);
    trino.close();
  });

  it('tracks the latest nextUri across empty intermediate pages', async () => {
    const controller = new AbortController();
    const server = await mockTrino((req, res) => {
      if (req.method === 'POST') {
        json(res, { id: 'query-1', nextUri: `${server.url}/next/1` });
      } else if (req.method === 'GET' && req.url === '/next/1') {
        json(res, { id: 'query-1', nextUri: `${server.url}/next/2` });
      } else if (req.method === 'GET' && req.url === '/next/2') {
        controller.abort();
      } else if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
      }
    });
    const trino = Trino.create({ server: server.url });

    const error = await runTrinoStatement(trino, 'SELECT slow', {
      timeoutMs: 1000,
      signal: controller.signal,
      cancelTimeoutMs: 100,
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'TIMEOUT', status: 504 });
    expect(server.requests.map((request) => [request.method, request.url])).toContainEqual([
      'DELETE',
      '/next/2',
    ]);
    expect(server.requests.map((request) => [request.method, request.url])).not.toContainEqual([
      'DELETE',
      '/next/1',
    ]);
    trino.close();
  });

  it('does not claim a server-side cancel when the first response never arrives', async () => {
    const controller = new AbortController();
    const server = await mockTrino(() => controller.abort());
    const trino = Trino.create({ server: server.url });

    const error = await runTrinoStatement(trino, 'SELECT slow', {
      timeoutMs: 1000,
      signal: controller.signal,
      cancelTimeoutMs: 20,
    }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'TIMEOUT', status: 504 });
    expect(server.requests.map((request) => request.method)).toEqual(['POST']);
    trino.close();
  });

  it('maps the server EXCEEDED_TIME_LIMIT failure to TIMEOUT', async () => {
    const server = await mockTrino((_req, res) =>
      json(res, {
        id: 'query-1',
        error: {
          message: 'Query exceeded the configured time limit',
          errorCode: 2,
          errorName: 'EXCEEDED_TIME_LIMIT',
          errorType: 'INSUFFICIENT_RESOURCES',
          failureInfo: { type: 'Error', message: 'timeout', suppressed: [], stack: [] },
        },
      }),
    );
    const trino = Trino.create({ server: server.url });

    const error = await runTrinoStatement(trino, 'SELECT slow').catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'TIMEOUT', status: 504 });
    trino.close();
  });
});
