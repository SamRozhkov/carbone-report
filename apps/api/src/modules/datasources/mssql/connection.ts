import type { Locale } from '@carbone-reports/shared/i18n';
import sql from 'mssql';
import { certErrorMessage } from '../postgresql/connection';
import type { MssqlDatasourceConnection } from '../adapter';

export type MssqlConnection = Omit<MssqlDatasourceConnection, 'kind'>;
export type MssqlPoolFactory = (config: sql.config) => sql.ConnectionPool;

export function redactMssqlSecrets(message: string, secrets: readonly string[] = []): string {
  let safe = message;
  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join('[redacted]');
  }
  return safe;
}

export function mssqlPoolConfig(c: MssqlConnection): sql.config {
  return {
    server: c.host,
    port: c.port,
    database: c.database,
    user: c.username,
    password: c.password,
    connectionTimeout: 5000,
    requestTimeout: 15_000,
    stream: true,
    parseJSON: false,
    options: {
      encrypt: c.sslMode !== 'disable',
      trustServerCertificate: c.sslMode === 'require',
      useUTC: true,
      ...(c.sslMode === 'verify' && c.sslCa ? { cryptoCredentialsDetails: { ca: c.sslCa } } : {}),
    },
    pool: { min: 0, max: 5, idleTimeoutMillis: 60_000 },
  };
}

export async function testMssqlConnection(
  c: MssqlConnection,
  locale: Locale = 'ru',
  createPool: MssqlPoolFactory = (config) => new sql.ConnectionPool(config),
): Promise<{ ok: true } | { ok: false; message: string }> {
  const pool = createPool(mssqlPoolConfig(c));
  try {
    await pool.connect();
    await pool.request().query('SELECT 1');
    return { ok: true };
  } catch (e) {
    const message = certErrorMessage(e as Error, locale);
    return { ok: false, message: redactMssqlSecrets(message, [c.password]) };
  } finally {
    await pool.close().catch(() => {});
  }
}
