import type { Locale } from '@carbone-reports/shared/i18n';
import { BasicAuth, Trino, type ConnectionOptions } from '@trinodb/trino-js-client';
import { AppError } from '../../../lib/errors';
import type { TrinoDatasourceConnection } from '../adapter';
import { certErrorMessage } from '../postgresql/connection';
import { redactTrinoSecrets, runTrinoStatement, trinoSecrets, type TrinoClient } from './protocol';
import { trinoJsonReviver } from './values';

export type TrinoConnection = Omit<TrinoDatasourceConnection, 'kind' | 'database'>;
export type TrinoClientFactory = (connection: TrinoConnection) => TrinoClient;

export function trinoConnectionOptions(connection: TrinoConnection): ConnectionOptions {
  const scheme = connection.sslMode === 'disable' ? 'http' : 'https';
  return {
    server: `${scheme}://${connection.host}:${connection.port}`,
    source: 'carbone-reports',
    parseReviver: trinoJsonReviver,
    catalog: connection.catalog,
    schema: connection.schema,
    auth:
      connection.password === undefined
        ? undefined
        : new BasicAuth(connection.username, connection.password),
    ssl:
      connection.sslMode === 'require'
        ? { rejectUnauthorized: false }
        : {
            rejectUnauthorized: true,
            ...(connection.sslMode === 'verify' && connection.sslCa
              ? { ca: connection.sslCa }
              : {}),
          },
  };
}

export const createTrinoClient: TrinoClientFactory = (connection) =>
  Trino.create(trinoConnectionOptions(connection));

export async function testTrinoConnection(
  connection: TrinoConnection,
  locale: Locale = 'ru',
  createClient: TrinoClientFactory = createTrinoClient,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const client = createClient(connection);
  const secrets = trinoSecrets(connection);
  try {
    await runTrinoStatement(
      client,
      { query: 'SELECT 1', user: connection.username },
      { sourceName: connection.host, secrets },
    );
    return { ok: true };
  } catch (error) {
    if (error instanceof AppError && error.code === 'SQL_ERROR') {
      return { ok: false, message: error.textIn(locale) };
    }
    if (error instanceof AppError && error.internal === undefined) {
      return { ok: false, message: redactTrinoSecrets(error.textIn(locale), secrets) };
    }
    const internal = error instanceof AppError ? error.internal : error;
    const message = redactTrinoSecrets(
      internal instanceof Error ? internal.message : String(internal),
      secrets,
    );
    const code = (internal as { code?: unknown } | null)?.code;
    const safeError = Object.assign(new Error(message), {
      ...(typeof code === 'string' ? { code } : {}),
    });
    return { ok: false, message: certErrorMessage(safeError, locale) };
  } finally {
    client.close();
  }
}
