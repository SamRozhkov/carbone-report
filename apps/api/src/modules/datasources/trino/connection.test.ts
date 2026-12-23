import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Trino } from '@trinodb/trino-js-client';
import { reportTimeout } from '../../../lib/deadline';
import type { TrinoConnection } from './connection';
import { testTrinoConnection, trinoConnectionOptions } from './connection';

type RequestRecord = {
  method?: string;
  headers: IncomingMessage['headers'];
  body: string;
};

type MockServer = {
  host: string;
  port: number;
  requests: RequestRecord[];
};

const servers: (http.Server | https.Server)[] = [];

async function mockTrino(
  tls: boolean,
  respond: (request: RequestRecord, res: ServerResponse) => void,
): Promise<MockServer> {
  const requests: RequestRecord[] = [];
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(request);
      respond(request, res);
    });
  };
  let server: http.Server | https.Server;
  if (tls) {
    const [cert, key] = await Promise.all([
      readFile(new URL('../../../../test/fixtures/oidc/localhost-test-cert.pem', import.meta.url)),
      readFile(new URL('../../../../test/fixtures/oidc/localhost-test-key.pem', import.meta.url)),
    ]);
    server = https.createServer({ cert, key }, handler);
  } else {
    server = http.createServer(handler);
  }
  servers.push(server);
  server.listen(0);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing mock server address');
  return { host: 'localhost', port: address.port, requests };
}

function success(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'query-1',
      columns: [{ name: 'one', type: 'integer' }],
      data: [[1]],
    }),
  );
}

function connection(server: MockServer, sslMode: 'disable' | 'require' | 'verify') {
  return {
    host: server.host,
    port: server.port,
    username: 'reader',
    catalog: 'tpch',
    schema: 'tiny',
    sslMode,
    sslCa: null,
  } satisfies TrinoConnection;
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

describe('Trino connection', () => {
  it('omits Basic auth when password is absent and sends catalog/schema with SELECT 1', async () => {
    const server = await mockTrino(false, (_req, res) => success(res));
    const close = vi.spyOn(Trino.prototype, 'close');

    await expect(testTrinoConnection(connection(server, 'disable'))).resolves.toEqual({ ok: true });

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.body).toBe('SELECT 1');
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.requests[0]?.headers).toMatchObject({
      'x-trino-user': 'reader',
      'x-trino-catalog': 'tpch',
      'x-trino-schema': 'tiny',
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it('sends HTTP Basic auth when password is present', async () => {
    const server = await mockTrino(false, (_req, res) => success(res));

    await expect(
      testTrinoConnection({ ...connection(server, 'disable'), password: 'secret' }),
    ).resolves.toEqual({ ok: true });

    expect(server.requests[0]?.headers.authorization).toBe('Basic cmVhZGVyOnNlY3JldA==');
  });

  it.each(['require', 'verify'] as const)(
    'supports TLS %s with a mock HTTPS coordinator',
    async (sslMode) => {
      const server = await mockTrino(true, (_req, res) => success(res));
      const sslCa =
        sslMode === 'verify'
          ? await readFile(
              new URL('../../../../test/fixtures/oidc/localhost-test-cert.pem', import.meta.url),
              'utf8',
            )
          : null;

      await expect(testTrinoConnection({ ...connection(server, sslMode), sslCa })).resolves.toEqual(
        { ok: true },
      );
    },
  );

  it('maps TLS modes to coordinator URL and certificate verification options', () => {
    const base = {
      host: 'trino.internal',
      port: 8443,
      username: 'reader',
      catalog: 'tpch',
      sslCa: null,
    };

    expect(trinoConnectionOptions({ ...base, sslMode: 'disable' })).toMatchObject({
      server: 'http://trino.internal:8443',
      auth: undefined,
      ssl: { rejectUnauthorized: true },
    });
    expect(trinoConnectionOptions({ ...base, sslMode: 'require' }).ssl).toMatchObject({
      rejectUnauthorized: false,
    });
    expect(trinoConnectionOptions({ ...base, sslMode: 'verify', sslCa: 'PEM' }).ssl).toMatchObject({
      rejectUnauthorized: true,
      ca: 'PEM',
    });
  });

  it('preserves certificate error codes for localized connection failures', async () => {
    const certificateError = Object.assign(new Error('self-signed certificate'), {
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    });
    const client = {
      query: vi.fn().mockRejectedValue(certificateError),
      cancelUri: vi.fn(),
      close: vi.fn(),
    };
    const config = {
      host: 'trino.internal',
      port: 8443,
      username: 'reader',
      catalog: 'tpch',
      sslMode: 'verify',
      sslCa: null,
    } satisfies TrinoConnection;

    const result = await testTrinoConnection(config, 'ru', () => client);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('сертификат не прошёл проверку');
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('returns a localized timeout message when AppError has no internal cause', async () => {
    const client = {
      query: vi.fn().mockRejectedValue(reportTimeout()),
      cancelUri: vi.fn(),
      close: vi.fn(),
    };
    const config = {
      host: 'trino.internal',
      port: 8080,
      username: 'reader',
      catalog: 'tpch',
      sslMode: 'disable',
      sslCa: null,
    } satisfies TrinoConnection;

    const result = await testTrinoConnection(config, 'ru', () => client);

    expect(result).toEqual({ ok: false, message: 'превышено время формирования отчёта' });
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('redacts password and Authorization material from connection failures', async () => {
    const server = await mockTrino(false, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'query-1',
          error: {
            message: 'denied super-secret Basic cmVhZGVyOnN1cGVyLXNlY3JldA==',
            errorCode: 1,
            errorName: 'USER_ERROR',
            errorType: 'USER_ERROR',
            failureInfo: { type: 'Error', message: 'denied', suppressed: [], stack: [] },
          },
        }),
      );
    });

    const result = await testTrinoConnection({
      ...connection(server, 'disable'),
      password: 'super-secret',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain('super-secret');
      expect(result.message).not.toContain('cmVhZGVyOnN1cGVyLXNlY3JldA==');
      expect(result.message).toContain('[redacted]');
    }
  });
});
