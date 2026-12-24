import sql from 'mssql';
import type { MssqlDatasourceConnection, SourceAdapter } from '../adapter';
import { mssqlPoolConfig, testMssqlConnection } from './connection';
import { withMssqlReadOnly, type MssqlPoolLike } from './session';

export function createMssqlAdapter(connection: MssqlDatasourceConnection): SourceAdapter {
  const pool = new sql.ConnectionPool(mssqlPoolConfig(connection));
  pool.on('error', () => {});
  const sessions = pool as unknown as MssqlPoolLike;
  return {
    kind: 'mssql',
    testConnection: (locale) => testMssqlConnection(connection, locale),
    withReadOnly: (sourceName, timeoutMs, fn) =>
      withMssqlReadOnly(sessions, sourceName, timeoutMs, fn, [connection.password]),
    close: () => pool.close(),
  };
}

export { withMssqlReadOnly } from './session';
