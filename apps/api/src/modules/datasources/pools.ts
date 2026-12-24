import { eq } from 'drizzle-orm';
import type { Config } from '../../config';
import type { Db } from '../../db/client';
import { datasources, type DatasourceRow } from '../../db/schema';
import type { SourcePools } from '../../deps';
import { decryptSecret } from '../../lib/crypto';
import { notFound } from '../../lib/errors';
import type { DatasourceConnection, SourceAdapter } from './adapter';
import { createMssqlAdapter } from './mssql';
import { createPostgresqlAdapter } from './postgresql';
import { createTrinoAdapter } from './trino';

export function connParamsFromRow(row: DatasourceRow, key: Buffer): DatasourceConnection {
  const base = {
    host: row.host,
    port: row.port,
    username: row.username,
    sslMode: row.sslMode,
    sslCa: row.sslCa,
  };
  const password = row.passwordEnc ? decryptSecret(row.passwordEnc, key) : undefined;
  if (row.kind === 'trino') {
    if (!row.catalog) throw new Error('Trino datasource has no catalog');
    return {
      ...base,
      kind: 'trino',
      catalog: row.catalog,
      schema: row.schema ?? undefined,
      password,
    };
  }
  if (!row.database || !password) throw new Error(`${row.kind} datasource is incomplete`);
  return { ...base, kind: row.kind, database: row.database, password };
}

export function createSourceAdapter(connection: DatasourceConnection): SourceAdapter {
  switch (connection.kind) {
    case 'postgresql':
      return createPostgresqlAdapter(connection);
    case 'mssql':
      return createMssqlAdapter(connection);
    case 'trino':
      return createTrinoAdapter(connection);
    default:
      throw new Error('unsupported datasource kind');
  }
}

export function createSourcePools(deps: { db: Db; config: Config }): SourcePools {
  const cache = new Map<string, Promise<{ adapter: SourceAdapter; name: string }>>();

  async function open(id: string) {
    const [row] = await deps.db.select().from(datasources).where(eq(datasources.id, id));
    if (!row) throw notFound('datasource');
    const adapter = createSourceAdapter(connParamsFromRow(row, deps.config.encryptionKey));
    return { adapter, name: row.name };
  }

  async function invalidate(id: string): Promise<void> {
    const entry = cache.get(id);
    cache.delete(id);
    if (entry) await entry.then((e) => e.adapter.close()).catch(() => {});
  }

  return {
    get(id) {
      let entry = cache.get(id);
      if (!entry) {
        entry = open(id);
        cache.set(id, entry);
        const current = entry;
        current.catch(() => {
          if (cache.get(id) === current) cache.delete(id);
        });
      }
      return entry;
    },
    invalidate,
    async closeAll() {
      await Promise.all([...cache.keys()].map((id) => invalidate(id)));
    },
  };
}
