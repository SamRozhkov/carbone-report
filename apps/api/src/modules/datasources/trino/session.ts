import type { QueryResult } from '@trinodb/trino-js-client';
import { text } from '../../../lib/errors';
import type { SourceSession } from '../adapter';
import { createTrinoClient, type TrinoClientFactory, type TrinoConnection } from './connection';
import { runTrinoStatement, trinoSecrets, type TrinoClient } from './protocol';

export const TRINO_START_TRANSACTION =
  'START TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY';
const CLEANUP_TIMEOUT_MS = 1000;

export interface TrinoSession extends SourceSession {
  run(statement: string): Promise<QueryResult[]>;
}

export interface TrinoLifecycleOptions {
  cleanupTimeoutMs?: number;
  createClient?: TrinoClientFactory;
}

function createTrinoSession(
  client: TrinoClient,
  connection: TrinoConnection,
  sourceName: string,
  timeoutMs: number,
): TrinoSession {
  const run = (statement: string) =>
    runTrinoStatement(
      client,
      { query: statement, user: connection.username },
      {
        timeoutMs,
        sourceName,
        secrets: trinoSecrets(connection),
        what: text('sql.check'),
      },
    );
  const pending = () => Promise.reject(new Error('Trino session method is not implemented'));
  return {
    run,
    execute: pending,
    check: pending,
    probe: pending,
    listTables: pending,
    describeTable: pending,
  };
}

export async function withTrinoReadOnly<T>(
  connection: TrinoConnection,
  sourceName: string,
  timeoutMs: number,
  fn: (session: TrinoSession) => Promise<T>,
  options: TrinoLifecycleOptions = {},
): Promise<T> {
  const createClient = options.createClient ?? createTrinoClient;
  const client = createClient(connection);
  const secrets = trinoSecrets(connection);
  try {
    await runTrinoStatement(
      client,
      { query: TRINO_START_TRANSACTION, user: connection.username },
      { timeoutMs, sourceName, secrets, what: text('sql.check') },
    );
    return await fn(createTrinoSession(client, connection, sourceName, timeoutMs));
  } finally {
    await runTrinoStatement(
      client,
      { query: 'ROLLBACK', user: connection.username },
      {
        timeoutMs: options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS,
        sourceName,
        secrets,
        what: text('sql.check'),
      },
    ).catch(() => {});
    try {
      client.close();
    } catch (error) {
      void error;
    }
  }
}
