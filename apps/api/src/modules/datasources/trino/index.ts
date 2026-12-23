import { AppError } from '../../../lib/errors';
import type { SourceAdapter, TrinoDatasourceConnection } from '../adapter';
import { createTrinoClient, testTrinoConnection, type TrinoConnection } from './connection';
import type { TrinoClient } from './protocol';
import { withTrinoReadOnly } from './session';

export function createTrinoAdapter(connection: TrinoDatasourceConnection): SourceAdapter {
  const active = new Set<TrinoClient>();
  let closed = false;

  const open = () => {
    if (closed) {
      throw new AppError('DATASOURCE_UNAVAILABLE', 502, {
        key: 'datasource.connectFailed',
        params: { name: connection.host },
      });
    }
    return undefined;
  };

  return {
    kind: 'trino',
    async testConnection(locale) {
      open();
      let client: TrinoClient | undefined;
      try {
        return await testTrinoConnection(connection, locale, (config) => {
          client = createTrackedClient(config);
          return client;
        });
      } finally {
        if (client) active.delete(client);
      }
    },
    async withReadOnly(sourceName, timeoutMs, fn) {
      open();
      let client: TrinoClient | undefined;
      try {
        return await withTrinoReadOnly(connection, sourceName, timeoutMs, fn, {
          createClient: (config) => {
            client = createTrackedClient(config);
            return client;
          },
        });
      } finally {
        if (client) active.delete(client);
      }
    },
    async close() {
      closed = true;
      for (const client of active) {
        try {
          client.close();
        } catch (error) {
          void error;
        }
      }
      active.clear();
    },
  };

  function createTrackedClient(config: TrinoConnection) {
    const client = createTrinoClient(config);
    active.add(client);
    return client;
  }
}
