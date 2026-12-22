import { EventEmitter } from 'node:events';
import { checkReadOnlySql } from '@carbone-reports/shared';
import sql from 'mssql';
import { reportTimeout, type Deadline } from '../../../lib/deadline';
import { AppError, type Msg } from '../../../lib/errors';
import type { SourceSession } from '../adapter';
import { redactMssqlSecrets } from './connection';
import { compileMssqlParams } from './sql-params';
import { normalizeMssqlValue } from './values';

export interface MssqlRequestLike extends EventEmitter {
  stream: boolean;
  input(name: string, value: unknown): unknown;
  query(command: string): Promise<unknown>;
  cancel(): void;
}

interface PoolConnection {
  hasError: boolean;
}

export interface MssqlTransactionLike {
  _acquiredConnection?: PoolConnection | null;
  begin(isolationLevel?: number): Promise<unknown>;
  rollback(): Promise<void>;
  request(config?: { requestTimeout?: number }): MssqlRequestLike;
}

export interface MssqlPoolLike {
  connect(): Promise<unknown>;
  transaction(): MssqlTransactionLike;
  release?(connection: PoolConnection): Promise<unknown> | unknown;
}

type Row = Record<string, unknown>;
type Column = { name: string; type: unknown };
type Columns = Record<string, Column>;

function errorMessage(error: unknown, secrets: readonly string[]): string {
  return redactMssqlSecrets(error instanceof Error ? error.message : String(error), secrets);
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function isCancel(error: unknown): boolean {
  return errorCode(error) === 'ECANCEL';
}

function connectionLost(sourceName: string, error: unknown, secrets: readonly string[]): AppError {
  const message = errorMessage(error, secrets);
  return new AppError(
    'DATASOURCE_UNAVAILABLE',
    502,
    { key: 'datasource.connectionLost', params: { name: sourceName } },
    undefined,
    message,
  );
}

function mapMssqlError(what: Msg, error: unknown, secrets: readonly string[]): unknown {
  if (error instanceof AppError) return error;
  if (errorCode(error) === 'ETIMEOUT') return new AppError('TIMEOUT', 504, { key: 'timeout' });
  if (['ESOCKET', 'ECONNCLOSED', 'ENOTOPEN', 'ENOCONN'].includes(errorCode(error) ?? ''))
    return error;
  const message = errorMessage(error, secrets);
  return new AppError(
    'SQL_ERROR',
    400,
    { key: 'sql.error', params: { what, message } },
    undefined,
    message,
  );
}

function assertMssqlReadOnly(what: Msg, statement: string): void {
  const result = checkReadOnlySql(statement, 'mssql');
  if (!result.ok)
    throw new AppError('SQL_ERROR', 400, {
      key: 'sql.notReadOnly',
      params: { what, found: result.found },
    });
}

function unavailableMethod(): Promise<never> {
  return Promise.reject(new Error('MSSQL schema methods are not implemented'));
}

function createMssqlSession(
  tx: MssqlTransactionLike,
  timeoutMs: number,
  secrets: readonly string[],
): SourceSession {
  return {
    execute: ({ what, sql: statement, params, limit, deadline }) => {
      deadline?.check();
      assertMssqlReadOnly(what, statement);
      let compiled;
      try {
        compiled = compileMssqlParams(statement, params);
      } catch (error) {
        const message = errorMessage(error, secrets);
        throw new AppError(
          'SQL_ERROR',
          400,
          { key: 'sql.error', params: { what, message } },
          undefined,
          message,
        );
      }
      const request = tx.request({
        requestTimeout: Math.floor(deadline ? deadline.cap(timeoutMs) : timeoutMs),
      });
      for (const input of compiled.inputs) request.input(input.name, input.value);
      return readQuery(request, compiled.text, limit, deadline).catch((error) => {
        throw mapMssqlError(what, error, secrets);
      });
    },
    check: unavailableMethod,
    probe: unavailableMethod,
    listTables: unavailableMethod,
    describeTable: unavailableMethod,
  };
}

async function readQuery(
  request: MssqlRequestLike,
  statement: string,
  limit: number,
  deadline: Deadline | undefined,
): Promise<{ columns: string[]; rows: Row[]; truncated: boolean }> {
  const rows: Row[] = [];
  const errors: unknown[] = [];
  let columns: Columns = {};
  let truncated = false;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;

  request.stream = true;
  request.on('recordset', (metadata: Columns) => {
    columns = metadata;
  });
  request.on('row', (row: Row) => {
    if (truncated) return;
    if (rows.length === limit) {
      truncated = true;
      request.cancel();
      return;
    }
    rows.push(
      Object.fromEntries(
        Object.entries(row).map(([name, value]) => [
          name,
          normalizeMssqlValue(value, columns[name]?.type),
        ]),
      ),
    );
  });
  request.on('error', (error: unknown) => {
    errors.push(error);
  });
  if (deadline) {
    timer = setTimeout(
      () => {
        timedOut = true;
        request.cancel();
      },
      Math.max(1, deadline.remaining()),
    );
  }

  try {
    await request.query(statement);
  } catch (error) {
    errors.push(error);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const failure = errors.find((error) => !isCancel(error));
  if (failure) {
    if (timedOut && errorCode(failure) === 'ETIMEOUT') throw reportTimeout();
    throw failure;
  }
  if (timedOut) throw reportTimeout();
  if (errors.length > 0 && !truncated) throw errors[0];
  return {
    columns: Object.values(columns).map((column) => column.name),
    rows,
    truncated,
  };
}

async function discardBrokenTransaction(
  pool: MssqlPoolLike,
  tx: MssqlTransactionLike,
): Promise<void> {
  const connection = tx._acquiredConnection;
  if (!connection) return;
  connection.hasError = true;
  await pool.release?.(connection);
}

export async function withMssqlReadOnly<T>(
  pool: MssqlPoolLike,
  sourceName: string,
  timeoutMs: number,
  fn: (session: SourceSession) => Promise<T>,
  secrets: readonly string[] = [],
): Promise<T> {
  try {
    await pool.connect();
  } catch (error) {
    throw new AppError(
      'DATASOURCE_UNAVAILABLE',
      502,
      { key: 'datasource.connectFailed', params: { name: sourceName } },
      undefined,
      errorMessage(error, secrets),
    );
  }

  const tx = pool.transaction();
  let began = false;
  let failure: unknown;
  try {
    await tx.begin(sql.ISOLATION_LEVEL.REPEATABLE_READ);
    began = true;
    return await fn(createMssqlSession(tx, timeoutMs, secrets));
  } catch (error) {
    failure = error;
    if (error instanceof AppError) throw error;
    throw connectionLost(sourceName, error, secrets);
  } finally {
    if (began) {
      try {
        await tx.rollback();
      } catch (error) {
        await discardBrokenTransaction(pool, tx).catch(() => {});
        if (failure === undefined) throw connectionLost(sourceName, error, secrets);
      }
    }
  }
}
