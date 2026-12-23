import pg from 'pg';
import type { PostgresqlDatasourceConnection, SourceAdapter } from '../adapter';
import { poolConfig, testConnection } from './connection';
import { withPostgresqlReadOnly } from './session';

export function createPostgresqlAdapter(connection: PostgresqlDatasourceConnection): SourceAdapter {
  const pool = new pg.Pool(poolConfig(connection));
  // Ошибки простаивающих соединений не должны ронять процесс.
  pool.on('error', () => {});
  return {
    kind: 'postgresql',
    testConnection: (locale) => testConnection(connection, locale),
    withReadOnly: (sourceName, timeoutMs, fn) =>
      withPostgresqlReadOnly(pool, sourceName, timeoutMs, fn),
    close: () => pool.end(),
  };
}

export { withPostgresqlReadOnly } from './session';
