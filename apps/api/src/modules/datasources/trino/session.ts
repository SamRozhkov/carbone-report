import {
  checkReadOnlySql,
  scanSql,
  type QueryCheck,
  type QueryProbe,
  type QueryProbeColumn,
  type QueryProbeColumnType,
} from '@carbone-reports/shared';
import type { Locale } from '@carbone-reports/shared/i18n';
import type { QueryResult } from '@trinodb/trino-js-client';
import { AppError, text, translateMsg, type Msg } from '../../../lib/errors';
import { parseSqlParams, SqlParamError } from '../../queries/sql-params';
import type { SourceSession } from '../adapter';
import { createTrinoClient, type TrinoClientFactory, type TrinoConnection } from './connection';
import { describeTable, listTables } from './introspect';
import { redactTrinoSecrets, runTrinoStatement, trinoSecrets, type TrinoClient } from './protocol';
import { compileTrinoParams } from './sql-params';
import { normalizeTrinoRows } from './values';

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

function assertTrinoReadOnly(what: Msg, statement: string): void {
  const result = checkReadOnlySql(statement, 'trino');
  if (!result.ok) {
    throw new AppError('SQL_ERROR', 400, {
      key: 'sql.notReadOnly',
      params: { what, found: result.found },
    });
  }
}

function queryError(what: Msg, error: unknown, secrets: readonly string[]): AppError {
  if (error instanceof AppError) return error;
  const message =
    error instanceof SqlParamError
      ? text(error.key)
      : redactTrinoSecrets(error instanceof Error ? error.message : String(error), secrets);
  return new AppError(
    'SQL_ERROR',
    400,
    { key: 'sql.error', params: { what, message } },
    undefined,
    typeof message === 'string' ? message : undefined,
  );
}

function createTrinoSession(
  client: TrinoClient,
  connection: TrinoConnection,
  sourceName: string,
  timeoutMs: number,
): TrinoSession {
  const secrets = trinoSecrets(connection);
  const run = (statement: string) =>
    runTrinoStatement(
      client,
      { query: statement, user: connection.username },
      {
        timeoutMs,
        sourceName,
        secrets,
        what: text('sql.check'),
      },
    );
  return {
    run,
    execute: async ({ what, sql, params, limit, deadline }) => {
      deadline?.check();
      assertTrinoReadOnly(what, sql);
      let compiled;
      try {
        compiled = compileTrinoParams(sql, params);
      } catch (error) {
        throw queryError(what, error, secrets);
      }
      const pages = await runTrinoStatement(
        client,
        { query: compiled.text, user: connection.username },
        {
          timeoutMs,
          deadline,
          sourceName,
          secrets,
          what,
          maxRows: limit + 1,
          cancelTimeoutMs: CLEANUP_TIMEOUT_MS,
        },
      );
      const result = normalizeTrinoRows(pages);
      return {
        columns: result.columns,
        rows: result.rows.slice(0, limit),
        truncated: result.rows.length > limit,
      };
    },
    check: ({ sql, locale }) =>
      checkQuery(client, connection, sourceName, timeoutMs, secrets, sql, locale),
    probe: ({ sql, locale }) =>
      probeQuery(client, connection, sourceName, timeoutMs, secrets, sql, locale),
    listTables: (search) => listTables(run, connection, search),
    describeTable: (ref) => describeTable(run, connection, ref),
  };
}

function stripTrailingSemicolon(statement: string): string {
  const code = scanSql(statement, 'trino').filter((segment) => segment.kind === 'code');
  for (let index = code.length - 1; index >= 0; index--) {
    const segment = code[index]!;
    const body = statement.slice(segment.start, segment.end);
    const trimmed = body.trimEnd();
    if (!trimmed) continue;
    if (!trimmed.endsWith(';')) break;
    return (
      statement.slice(0, segment.start + trimmed.length - 1) +
      statement.slice(segment.start + trimmed.length)
    );
  }
  return statement;
}

async function runDraft<T>(
  client: TrinoClient,
  connection: TrinoConnection,
  sourceName: string,
  timeoutMs: number,
  secrets: readonly string[],
  statement: string,
  locale: Locale,
  limit: 0 | 1,
  fn: (pages: QueryResult[]) => T,
): Promise<T | { ok: false; error: string }> {
  const what = text('sql.check');
  try {
    assertTrinoReadOnly(what, statement);
    const parsed = parseSqlParams(statement);
    const draft = stripTrailingSemicolon(statement);
    let compiled;
    try {
      compiled = compileTrinoParams(
        `SELECT * FROM (\n${draft}\n) q LIMIT ${limit}`,
        Object.fromEntries(parsed.names.map((name) => [name, null])),
      );
    } catch (error) {
      throw queryError(what, error, secrets);
    }
    const pages = await runTrinoStatement(
      client,
      { query: compiled.text, user: connection.username },
      {
        timeoutMs,
        sourceName,
        secrets,
        what,
        maxRows: 1,
        cancelTimeoutMs: CLEANUP_TIMEOUT_MS,
      },
    );
    return fn(pages);
  } catch (error) {
    if (error instanceof SqlParamError) {
      return { ok: false, error: translateMsg(locale, { key: error.key }) };
    }
    if (error instanceof AppError && (error.code === 'SQL_ERROR' || error.code === 'TIMEOUT')) {
      return { ok: false, error: error.textIn(locale) };
    }
    throw error;
  }
}

function checkQuery(
  client: TrinoClient,
  connection: TrinoConnection,
  sourceName: string,
  timeoutMs: number,
  secrets: readonly string[],
  statement: string,
  locale: Locale,
): ReturnType<SourceSession['check']> {
  return runDraft(
    client,
    connection,
    sourceName,
    timeoutMs,
    secrets,
    statement,
    locale,
    0,
    (pages) => {
      let columns: NonNullable<QueryResult['columns']> = [];
      for (const page of pages) {
        if (page.columns) columns = page.columns;
      }
      return {
        ok: true as const,
        columns: columns.map((column) => ({ name: column.name, type: column.type })),
      };
    },
  ) as Promise<QueryCheck>;
}

const PROBE_ITEMS = 50;
const PROBE_KEYS = 50;

function probeType(value: unknown): QueryProbeColumnType {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return 'date';
  return 'text';
}

function nestedColumns(items: unknown[]): QueryProbeColumn[] {
  const types = new Map<string, QueryProbeColumnType | null>();
  for (const item of items.slice(0, PROBE_ITEMS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const [name, value] of Object.entries(item)) {
      if (!types.has(name)) {
        if (types.size >= PROBE_KEYS) continue;
        types.set(name, null);
      }
      if (types.get(name) === null && value !== null && value !== undefined) {
        types.set(name, probeType(value));
      }
    }
  }
  return [...types].map(([name, type]) => ({ name, type: type ?? 'text' }));
}

function probeQuery(
  client: TrinoClient,
  connection: TrinoConnection,
  sourceName: string,
  timeoutMs: number,
  secrets: readonly string[],
  statement: string,
  locale: Locale,
): ReturnType<SourceSession['probe']> {
  return runDraft(
    client,
    connection,
    sourceName,
    timeoutMs,
    secrets,
    statement,
    locale,
    1,
    (pages) => {
      const result = normalizeTrinoRows(pages);
      const row = result.rows[0];
      const nested = row
        ? result.columns
            .filter((name) => Array.isArray(row[name]))
            .map((name) => ({ column: name, columns: nestedColumns(row[name] as unknown[]) }))
        : [];
      return { ok: true as const, sampled: row !== undefined, nested };
    },
  ) as Promise<QueryProbe>;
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
      {
        query: TRINO_START_TRANSACTION,
        user: connection.username,
        extraHeaders: { 'X-Trino-Transaction-Id': 'NONE' },
      },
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
