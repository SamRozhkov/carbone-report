import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Trino, type QueryResult } from '@trinodb/trino-js-client';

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
