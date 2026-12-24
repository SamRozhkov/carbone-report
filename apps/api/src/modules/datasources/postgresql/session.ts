import {
  checkReadOnlySql,
  scanSql,
  type ParamValue,
  type QueryProbe,
  type QueryProbeColumn,
  type QueryProbeColumnType,
} from '@carbone-reports/shared';
import type { Locale } from '@carbone-reports/shared/i18n';
import type pg from 'pg';
import Cursor from 'pg-cursor';
import type { Deadline } from '../../../lib/deadline';
import { AppError, text, translateMsg, type Msg } from '../../../lib/errors';
import { sqlParamHint } from '../../queries/sql-hints';
import { parseSqlParams, SqlParamError } from '../../queries/sql-params';
import type { SourceSession } from '../adapter';
import {
  describeTable as describePostgresqlTable,
  listTables as listPostgresqlTables,
} from './introspect';

type Row = Record<string, unknown>;

/** Статическая проверка «только чтение» (§47.1) — до соединения с источником. */
export function assertPostgresqlReadOnly(what: Msg, sql: string): void {
  const r = checkReadOnlySql(sql);
  if (!r.ok)
    throw new AppError('SQL_ERROR', 400, {
      key: 'sql.notReadOnly',
      params: { what, found: r.found },
    });
}

// Ошибки уровня соединения (класс 08, остановка сервера) — не вина запроса.
function isConnectionError(e: unknown): boolean {
  const code = (e as { code?: string }).code;
  return !code || code.startsWith('08') || ['57P01', '57P02', '57P03'].includes(code);
}

function mapPgError(what: Msg, e: unknown, hint?: Msg): unknown {
  if (isConnectionError(e)) return e;
  const code = (e as { code?: string }).code;
  if (code === '57014') return new AppError('TIMEOUT', 504, { key: 'timeout' });
  if (code === '25006')
    return new AppError('SQL_ERROR', 400, { key: 'sql.readOnly', params: { what } });
  const message = (e as Error).message;
  return new AppError(
    'SQL_ERROR',
    400,
    hint
      ? { key: 'sql.errorHint', params: { what, message, hint } }
      : { key: 'sql.error', params: { what, message } },
  );
}

interface TxState {
  ts: string;
  st: string;
}

interface Tx {
  client: pg.PoolClient;
  /** Проверяет, что запрос пользователя не вышел из READ ONLY транзакции (COMMIT/ROLLBACK/END [AND CHAIN]). */
  guard(what: Msg): Promise<void>;
  /** Перед запросом урезает statement_timeout до остатка общего срока. */
  beforeQuery(deadline: Deadline | undefined, timeoutMs: number): Promise<void>;
}

function createSession(tx: Tx, timeoutMs: number): SourceSession {
  return {
    execute: async ({ what, sql, params, limit, deadline }) => {
      await tx.beforeQuery(deadline, timeoutMs);
      const result = await readQuery(tx.client, what, sql, params, limit, deadline);
      // Сначала guard: попытка выйти из транзакции или снять таймаут обнаруживается всегда.
      await tx.guard(what);
      return result;
    },
    check: ({ sql, locale }) => checkQuery(tx, sql, locale),
    probe: ({ sql, locale }) => probeQuery(tx, sql, locale),
    listTables: (search) => listPostgresqlTables(tx.client, search),
    describeTable: (ref) => describePostgresqlTable(tx.client, ref),
  };
}

export async function withPostgresqlReadOnly<T>(
  pool: pg.Pool,
  sourceName: string,
  timeoutMs: number,
  fn: (session: SourceSession) => Promise<T>,
): Promise<T> {
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (e) {
    throw new AppError(
      'DATASOURCE_UNAVAILABLE',
      502,
      { key: 'datasource.connectFailed', params: { name: sourceName } },
      undefined,
      (e as Error).message,
    );
  }
  let broken = false;
  // pg-pool снимает свой обработчик 'error' на время аренды; без своего процесс упадёт при обрыве соединения.
  const onError = () => {
    broken = true;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
    // Строки '…' разбираются как в scanSql (§47.1): \' не экранирует кавычку, даже если у источника off.
    await client.query('SET LOCAL standard_conforming_strings = on');
    const base = (
      await client.query<TxState>(
        "select pg_catalog.transaction_timestamp()::text as ts, pg_catalog.current_setting('statement_timeout') as st",
      )
    ).rows[0]!;
    const tx: Tx = {
      client,
      beforeQuery: async (deadline, timeoutMs) => {
        if (!deadline) return;
        deadline.check();
        const { rows } = await client.query<{ st: string }>(
          "select pg_catalog.set_config('statement_timeout', $1, true) as st",
          [String(Math.floor(deadline.cap(timeoutMs)))],
        );
        base.st = rows[0]!.st;
      },
      guard: async (what) => {
        const { rows } = await client.query<TxState & { ro: string }>(
          "select pg_catalog.transaction_timestamp()::text as ts, pg_catalog.current_setting('transaction_read_only') as ro, pg_catalog.current_setting('statement_timeout') as st",
        );
        const cur = rows[0]!;
        if (cur.ts !== base.ts || cur.ro !== 'on' || cur.st !== base.st) {
          broken = true; // сессия могла быть изменена — в пул не возвращаем
          throw new AppError('SQL_ERROR', 400, { key: 'sql.txForbidden', params: { what } });
        }
      },
    };
    return await fn(createSession(tx, timeoutMs));
  } catch (e) {
    if (e instanceof AppError) throw e;
    broken = true;
    throw new AppError(
      'DATASOURCE_UNAVAILABLE',
      502,
      { key: 'datasource.connectionLost', params: { name: sourceName } },
      undefined,
      (e as Error).message,
    );
  } finally {
    try {
      await client.query('ROLLBACK');
      // Сессионное состояние (advisory-локи, prepared statements, SET) переживает ROLLBACK.
      await client.query('DISCARD ALL');
    } catch {
      broken = true;
    }
    client.removeListener('error', onError);
    client.release(broken);
  }
}

function readBatch(
  cursor: Cursor,
  n: number,
): Promise<{ rows: Row[]; fields?: { name: string }[] }> {
  return new Promise((resolve, reject) => {
    cursor.read(n, (err, rows, result) =>
      err ? reject(err) : resolve({ rows, fields: result?.fields }),
    );
  });
}

async function readQuery(
  client: pg.PoolClient,
  what: Msg,
  sql: string,
  params: Record<string, ParamValue>,
  limit: number,
  deadline?: Deadline,
): Promise<{ columns: string[]; rows: Row[]; truncated: boolean }> {
  deadline?.check();
  let parsed;
  try {
    parsed = parseSqlParams(sql);
  } catch (e) {
    if (e instanceof SqlParamError)
      throw new AppError('SQL_ERROR', 400, {
        key: 'sql.error',
        params: { what, message: text(e.key) },
      });
    throw e;
  }
  const values = parsed.names.map((name) => {
    if (!Object.hasOwn(params, name))
      throw new AppError('CONFIG', 400, {
        key: 'sql.unknownParam',
        params: { what, name },
      });
    return params[name];
  });

  const cursor = client.query(new Cursor(parsed.text, values));
  let result: { columns: string[]; rows: Row[]; truncated: boolean };
  try {
    result = await readAll(cursor, limit, deadline);
  } catch (e) {
    if (e instanceof AppError) {
      // Наша проверка срока между порциями: соединение исправно, портал приостановлен (Execute без
      // Sync). Без Close+Sync ROLLBACK в withReadOnly встанет в очередь за курсором и не отправится
      // никогда — клиент не вернётся в пул.
      await cursor.close().catch(() => {});
      throw e;
    }
    // Ошибка pg: cursor.close() после неё читает ReadyForQuery и на оборванном соединении
    // не завершится никогда — не закрываем.
    throw mapPgError(what, e, sqlParamHint(sql, parsed.names, params, e));
  }
  await cursor.close().catch(() => {});
  return result;
}

async function readAll(
  cursor: Cursor,
  limit: number,
  deadline?: Deadline,
): Promise<{ columns: string[]; rows: Row[]; truncated: boolean }> {
  const rows: Row[] = [];
  let columns: string[] = [];
  for (;;) {
    deadline?.check();
    const size = Math.min(1000, limit + 1 - rows.length);
    const batch = await readBatch(cursor, size);
    if (columns.length === 0 && batch.fields) columns = batch.fields.map((f) => f.name);
    rows.push(...batch.rows);
    if (rows.length > limit) return { columns, rows: rows.slice(0, limit), truncated: true };
    if (batch.rows.length < size) {
      if (columns.length === 0 && rows[0]) columns = Object.keys(rows[0]);
      return { columns, rows, truncated: false };
    }
  }
}

/** Снимает ; в конце кода (после него допустимы пробелы и комментарии — они остаются). */
function stripTrailingSemicolon(sql: string): string {
  const code = scanSql(sql).filter((seg) => seg.kind === 'code');
  for (let k = code.length - 1; k >= 0; k--) {
    const seg = code[k]!;
    const body = sql.slice(seg.start, seg.end);
    const trimmed = body.trimEnd();
    if (trimmed === '') continue;
    if (!trimmed.endsWith(';')) break;
    return sql.slice(0, seg.start + trimmed.length - 1) + sql.slice(seg.start + trimmed.length);
  }
  return sql;
}

/** Черновик SQL автора выполняется в текущей read-only транзакции с параметрами null. */
async function runDraft<T>(
  tx: Tx,
  sql: string,
  locale: Locale,
  limit: 0 | 1,
  fn: (r: pg.QueryResult<Row>) => Promise<T>,
): Promise<T | { ok: false; error: string }> {
  const what = text('sql.check');
  try {
    assertPostgresqlReadOnly(what, sql);
    const parsed = parseSqlParams(stripTrailingSemicolon(sql));
    let r: pg.QueryResult<Row>;
    try {
      r = await tx.client.query({
        text: `select * from (\n${parsed.text}\n) q limit ${limit}`,
        values: parsed.names.map(() => null),
        // Расширенный протокол и без параметров: сервер откажет в нескольких операторах в тексте.
        queryMode: 'extended',
      } as pg.QueryConfig);
    } catch (e) {
      throw mapPgError(what, e);
    }
    const out = await fn(r);
    await tx.guard(what);
    return out;
  } catch (e) {
    if (e instanceof SqlParamError)
      return { ok: false, error: translateMsg(locale, { key: e.key }) };
    if (e instanceof AppError && (e.code === 'SQL_ERROR' || e.code === 'TIMEOUT'))
      return { ok: false, error: e.textIn(locale) };
    throw e;
  }
}

/** Проверка SQL автора (§51.2): колонки и типы без строк (limit 0). */
function checkQuery(tx: Tx, sql: string, locale: Locale): ReturnType<SourceSession['check']> {
  return runDraft(tx, sql, locale, 0, async (r) => {
    const oids = [...new Set(r.fields.map((f) => f.dataTypeID))];
    const { rows } = await tx.client.query<{ oid: number; name: string }>(
      'select oid::int as oid, pg_catalog.format_type(oid, null) as name from pg_catalog.pg_type where oid = any($1::oid[])',
      [oids],
    );
    const names = new Map(rows.map((x) => [x.oid, x.name]));
    return {
      ok: true as const,
      columns: r.fields.map((f) => ({ name: f.name, type: names.get(f.dataTypeID) ?? 'unknown' })),
    };
  });
}

const PROBE_ITEMS = 50;
const PROBE_KEYS = 50;

function probeType(v: unknown): QueryProbeColumnType {
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (v instanceof Date || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v))) return 'date';
  return 'text';
}

/** Колонки вложенных строк по значению-массиву: объединение ключей, тип — по первому не-null. */
function nestedColumns(items: unknown[]): QueryProbeColumn[] {
  const types = new Map<string, QueryProbeColumnType | null>();
  for (const item of items.slice(0, PROBE_ITEMS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const [k, v] of Object.entries(item)) {
      if (!types.has(k)) {
        if (types.size >= PROBE_KEYS) continue;
        types.set(k, null);
      }
      if (types.get(k) === null && v !== null && v !== undefined) types.set(k, probeType(v));
    }
  }
  return [...types].map(([name, type]) => ({ name, type: type ?? 'text' }));
}

/** Пробная строка запроса (§53.2): limit 1, значения строки наружу не выходят. */
function probeQuery(tx: Tx, sql: string, locale: Locale): ReturnType<SourceSession['probe']> {
  return runDraft(tx, sql, locale, 1, async (r) => {
    const row = r.rows[0];
    const nested = row
      ? r.fields
          .filter((f) => Array.isArray(row[f.name]))
          .map((f) => ({ column: f.name, columns: nestedColumns(row[f.name] as unknown[]) }))
      : [];
    return { ok: true as const, sampled: row !== undefined, nested };
  }) as Promise<QueryProbe>;
}
