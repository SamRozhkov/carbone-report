import { EventEmitter } from 'node:events';
import {
  checkReadOnlySql,
  scanSql,
  type QueryCheck,
  type QueryProbe,
  type QueryProbeColumn,
  type QueryProbeColumnType,
} from '@carbone-reports/shared';
import type { Locale } from '@carbone-reports/shared/i18n';
import sql from 'mssql';
import { reportTimeout, type Deadline } from '../../../lib/deadline';
import { AppError, text, translateMsg, type Msg } from '../../../lib/errors';
import { parseSqlParams, SqlParamError } from '../../queries/sql-params';
import type { SourceSession } from '../adapter';
import { redactMssqlSecrets } from './connection';
import { describeTable, listTables } from './introspect';
import {
  findMssqlJsonColumns,
  isMssqlDirectJson,
  materializeMssqlJson,
  MSSQL_JSON_RECORDSET_COLUMN,
} from './json';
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
  if (error instanceof SqlParamError)
    return new AppError('SQL_ERROR', 400, {
      key: 'sql.error',
      params: { what, message: text(error.key) },
    });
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
        throw mapMssqlError(what, error, secrets);
      }
      const request = tx.request({
        requestTimeout: Math.floor(deadline ? deadline.cap(timeoutMs) : timeoutMs),
      });
      for (const input of compiled.inputs) request.input(input.name, input.value);
      return readQuery(
        request,
        compiled.text,
        limit,
        deadline,
        findMssqlJsonColumns(statement),
      ).catch((error) => {
        throw mapMssqlError(what, error, secrets);
      });
    },
    check: ({ sql: statement, locale }) => checkQuery(tx, timeoutMs, secrets, statement, locale),
    probe: ({ sql: statement, locale }) => probeQuery(tx, timeoutMs, secrets, statement, locale),
    listTables: (search) =>
      listTables(tx, timeoutMs, search).catch((error) => {
        throw mapMssqlError(text('sql.check'), error, secrets);
      }),
    describeTable: (ref) =>
      describeTable(tx, timeoutMs, ref).catch((error) => {
        throw mapMssqlError(text('sql.check'), error, secrets);
      }),
  };
}

function stripTrailingSemicolon(statement: string): string {
  const code = scanSql(statement, 'mssql').filter((segment) => segment.kind === 'code');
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

type DraftToken = { text: string; start: number; end: number; depth: number };

function draftTokens(statement: string): DraftToken[] {
  const tokens: DraftToken[] = [];
  let depth = 0;
  for (const segment of scanSql(statement, 'mssql')) {
    if (segment.kind !== 'code') continue;
    const body = statement.slice(segment.start, segment.end);
    for (const match of body.matchAll(/[()]|[A-Za-z_][A-Za-z0-9_]*|[0-9]+(?:\.[0-9]+)?/g)) {
      const text = match[0];
      if (text === ')') depth = Math.max(0, depth - 1);
      tokens.push({
        text,
        start: segment.start + match.index!,
        end: segment.start + match.index! + text.length,
        depth,
      });
      if (text === '(') depth++;
    }
  }
  return tokens;
}

function outerSelectAnchor(tokens: DraftToken[]): DraftToken | undefined {
  const select = tokens.find((token) => token.depth === 0 && token.text.toUpperCase() === 'SELECT');
  const modifier = select ? tokens[tokens.indexOf(select) + 1] : undefined;
  return modifier?.depth === 0 && ['DISTINCT', 'ALL'].includes(modifier.text.toUpperCase())
    ? modifier
    : select;
}

function allowDraftOrderBy(statement: string): string {
  const tokens = draftTokens(statement);
  const hasOuterOrderBy = tokens.some(
    (token, index) =>
      token.depth === 0 &&
      token.text.toUpperCase() === 'ORDER' &&
      tokens[index + 1]?.depth === 0 &&
      tokens[index + 1]!.text.toUpperCase() === 'BY',
  );
  const hasOuterOffset = tokens.some(
    (token) => token.depth === 0 && ['OFFSET', 'FETCH'].includes(token.text.toUpperCase()),
  );
  if (!hasOuterOrderBy || hasOuterOffset) return statement;
  const anchor = outerSelectAnchor(tokens);
  if (!anchor) return statement;
  const next = tokens[tokens.indexOf(anchor) + 1];
  if (next?.depth === 0 && next.text.toUpperCase() === 'TOP') return statement;
  return `${statement.slice(0, anchor.end)} TOP (100) PERCENT${statement.slice(anchor.end)}`;
}

function limitDirectJson(statement: string, limit: 0 | 1): string {
  const tokens = draftTokens(statement);
  const hasOuterOffset = tokens.some(
    (token) => token.depth === 0 && ['OFFSET', 'FETCH'].includes(token.text.toUpperCase()),
  );
  if (hasOuterOffset) {
    const index = tokens.findIndex(
      (token, index) =>
        token.depth === 0 &&
        token.text.toUpperCase() === 'FOR' &&
        tokens[index + 1]?.depth === 0 &&
        tokens[index + 1]!.text.toUpperCase() === 'JSON',
    );
    const forJson = tokens[index];
    if (forJson) {
      const source = statement.slice(0, forJson.start).trimEnd();
      const options = statement.slice(forJson.start).trimStart();
      return `SELECT TOP (${limit}) * FROM (\n${source}\n) AS q ${options}`;
    }
  }
  const anchor = outerSelectAnchor(tokens);
  if (!anchor) return statement;
  const topIndex = tokens.indexOf(anchor) + 1;
  const top = tokens[topIndex];
  if (top?.depth !== 0 || top.text.toUpperCase() !== 'TOP')
    return `${statement.slice(0, anchor.end)} TOP (${limit})${statement.slice(anchor.end)}`;

  let endIndex = topIndex + 1;
  const expression = tokens[endIndex];
  if (!expression) return statement;
  if (expression.text === '(' && expression.depth === 0) {
    do endIndex++;
    while (
      endIndex < tokens.length &&
      (tokens[endIndex]!.text !== ')' || tokens[endIndex]!.depth !== 0)
    );
  }
  let end = tokens[endIndex]?.end ?? expression.end;
  if (tokens[endIndex + 1]?.text.toUpperCase() === 'PERCENT') end = tokens[++endIndex]!.end;
  if (
    tokens[endIndex + 1]?.text.toUpperCase() === 'WITH' &&
    tokens[endIndex + 2]?.text.toUpperCase() === 'TIES'
  ) {
    endIndex += 2;
    end = tokens[endIndex]!.end;
  }
  return `${statement.slice(0, top.start)}TOP (${limit})${statement.slice(end)}`;
}

type DraftRecordset = Row[] & { columns?: Columns };
type DraftFailure = { ok: false; error: string };

function materializeRow(row: Row, columns: Columns, jsonColumns: ReadonlySet<string>): Row {
  if (Object.keys(columns).length === 1 && columns[MSSQL_JSON_RECORDSET_COLUMN]) {
    const value = row[MSSQL_JSON_RECORDSET_COLUMN];
    return {
      [MSSQL_JSON_RECORDSET_COLUMN]:
        value === '' || value === null ? [] : materializeMssqlJson(value),
    };
  }
  return Object.fromEntries(
    Object.entries(row).map(([name, value]) => [
      name,
      jsonColumns.has(name)
        ? materializeMssqlJson(value)
        : normalizeMssqlValue(value, columns[name]?.type),
    ]),
  );
}

async function runDraft<T>(
  tx: MssqlTransactionLike,
  timeoutMs: number,
  secrets: readonly string[],
  statement: string,
  locale: Locale,
  limit: 0 | 1,
  fn: (recordset: DraftRecordset) => T,
): Promise<T | DraftFailure> {
  const what = text('sql.check');
  try {
    assertMssqlReadOnly(what, statement);
    const parsed = parseSqlParams(statement);
    const directJson = isMssqlDirectJson(statement);
    const draft = stripTrailingSemicolon(statement);
    let compiled: ReturnType<typeof compileMssqlParams>;
    try {
      compiled = compileMssqlParams(
        directJson ? limitDirectJson(draft, limit) : allowDraftOrderBy(draft),
        Object.fromEntries(parsed.names.map((name) => [name, null])),
      );
    } catch (error) {
      throw mapMssqlError(what, error, secrets);
    }
    const request = tx.request({ requestTimeout: Math.floor(timeoutMs) });
    request.stream = false;
    for (const input of compiled.inputs) request.input(input.name, input.value);
    let recordset: DraftRecordset;
    try {
      const result = (await request.query(
        directJson ? compiled.text : `SELECT TOP (${limit}) * FROM (\n${compiled.text}\n) AS q`,
      )) as { recordset?: DraftRecordset };
      recordset = result.recordset ?? Object.assign([], { columns: {} });
      const jsonColumns = findMssqlJsonColumns(statement);
      for (const [index, row] of recordset.entries()) {
        recordset[index] = materializeRow(row, recordset.columns ?? {}, jsonColumns);
      }
    } catch (error) {
      throw mapMssqlError(what, error, secrets);
    }
    return fn(recordset);
  } catch (error) {
    if (error instanceof SqlParamError)
      return { ok: false, error: translateMsg(locale, { key: error.key }) };
    if (error instanceof AppError && (error.code === 'SQL_ERROR' || error.code === 'TIMEOUT'))
      return { ok: false, error: error.textIn(locale) };
    throw error;
  }
}

function draftType(column: Column): string {
  const name = (column.type as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' ? name.toLowerCase() : 'unknown';
}

function checkQuery(
  tx: MssqlTransactionLike,
  timeoutMs: number,
  secrets: readonly string[],
  statement: string,
  locale: Locale,
): ReturnType<SourceSession['check']> {
  return runDraft(tx, timeoutMs, secrets, statement, locale, 0, (recordset) => ({
    ok: true as const,
    columns: Object.values(recordset.columns ?? {}).map((column) => ({
      name: column.name,
      type: draftType(column),
    })),
  })) as Promise<QueryCheck>;
}

const PROBE_ITEMS = 50;
const PROBE_KEYS = 50;

function probeType(value: unknown): QueryProbeColumnType {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (value instanceof Date || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)))
    return 'date';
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
      if (types.get(name) === null && value !== null && value !== undefined)
        types.set(name, probeType(value));
    }
  }
  return [...types].map(([name, type]) => ({ name, type: type ?? 'text' }));
}

function probeQuery(
  tx: MssqlTransactionLike,
  timeoutMs: number,
  secrets: readonly string[],
  statement: string,
  locale: Locale,
): ReturnType<SourceSession['probe']> {
  return runDraft(tx, timeoutMs, secrets, statement, locale, 1, (recordset) => {
    const row = recordset[0];
    const nested = row
      ? Object.values(recordset.columns ?? {})
          .filter((column) => Array.isArray(row[column.name]))
          .map((column) => ({
            column: column.name,
            columns: nestedColumns(row[column.name] as unknown[]),
          }))
      : [];
    return { ok: true as const, sampled: row !== undefined, nested };
  }) as Promise<QueryProbe>;
}

async function readQuery(
  request: MssqlRequestLike,
  statement: string,
  limit: number,
  deadline: Deadline | undefined,
  jsonColumns: ReadonlySet<string>,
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
    try {
      rows.push(materializeRow(row, columns, jsonColumns));
    } catch (error) {
      errors.push(error);
      request.cancel();
    }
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
  let result!: T;
  let failed = false;
  let failure: unknown;
  let rollbackFailed = false;
  let rollbackFailure: unknown;
  try {
    await tx.begin(sql.ISOLATION_LEVEL.REPEATABLE_READ);
    began = true;
    result = await fn(createMssqlSession(tx, timeoutMs, secrets));
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    if (began) {
      try {
        await tx.rollback();
      } catch (error) {
        rollbackFailed = true;
        rollbackFailure = error;
        await discardBrokenTransaction(pool, tx).catch(() => {});
      }
    }
  }
  if (failed) {
    if (failure instanceof AppError) throw failure;
    throw connectionLost(sourceName, failure, secrets);
  }
  if (rollbackFailed) throw connectionLost(sourceName, rollbackFailure, secrets);
  return result;
}
