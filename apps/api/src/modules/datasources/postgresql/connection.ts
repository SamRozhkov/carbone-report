import type { SslMode } from '@carbone-reports/shared';
import type { Locale } from '@carbone-reports/shared/i18n';
import pg from 'pg';
import { translateMsg } from '../../../lib/errors';
import type { PostgresqlDatasourceConnection } from '../adapter';

export type PostgresqlConnection = Omit<PostgresqlDatasourceConnection, 'kind'>;

const OID = { INT8: 20, NUMERIC: 1700, DATE: 1082 } as const;

/** Число, если оно представимо без потери целой части; иначе исходная строка. */
export function toSafeNumber(v: string): number | string {
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : v;
}

/** Числа приходят в Carbone числами, даты без времени — строками ГГГГ-ММ-ДД. */
export const SOURCE_TYPES: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: string) => {
    if (oid === OID.INT8 || oid === OID.NUMERIC) return toSafeNumber;
    if (oid === OID.DATE) return (v: string) => v;
    return pg.types.getTypeParser(oid, format as 'text');
  }) as pg.CustomTypesConfig['getTypeParser'],
};

export function sslOptions(mode: SslMode, ca: string | null): pg.PoolConfig['ssl'] {
  if (mode === 'disable') return false;
  // require: шифрование без проверки (источники во внутренней сети с самоподписанными сертификатами).
  if (mode === 'require') return { rejectUnauthorized: false };
  return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
}

const CERT_ERRORS = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
]);

/** Текст ошибки подключения на языке locale; текст драйвера — как есть. */
export function certErrorMessage(e: Error, locale: Locale = 'ru'): string {
  const code = (e as NodeJS.ErrnoException).code;
  return code && CERT_ERRORS.has(code)
    ? translateMsg(locale, {
        key: 'datasource.certFailed',
        params: { message: e.message },
      })
    : e.message;
}

export function poolConfig(c: PostgresqlConnection): pg.PoolConfig {
  return {
    host: c.host,
    port: c.port,
    database: c.database,
    user: c.username,
    password: c.password,
    ssl: sslOptions(c.sslMode, c.sslCa),
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 60_000,
    types: SOURCE_TYPES,
  };
}

export async function testConnection(
  c: PostgresqlConnection,
  locale: Locale = 'ru',
): Promise<{ ok: true } | { ok: false; message: string }> {
  const { max: _max, idleTimeoutMillis: _idle, ...cfg } = poolConfig(c);
  const client = new pg.Client(cfg);
  try {
    await client.connect();
    await client.query('select 1');
    return { ok: true };
  } catch (e) {
    return { ok: false, message: certErrorMessage(e as Error, locale) };
  } finally {
    await client.end().catch(() => {});
  }
}
