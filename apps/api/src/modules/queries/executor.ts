import {
  checkReadOnlySql,
  MAX_PARAM_OPTIONS,
  type ParamValue,
  type RunQueryResult,
  type SelectOptionValue,
  type SqlDialect,
  type TemplateParam,
  type TemplateQuery,
} from '@carbone-reports/shared';
import type { Deadline } from '../../lib/deadline';
import { AppError, text, type Msg } from '../../lib/errors';
import type { SourceAdapter } from '../datasources/adapter';
import type { QueryResult } from './build-data';

export interface QueryLimits {
  timeoutMs: number;
  maxRows: number;
  /** Общий срок отчёта; адаптер урезает таймаут каждого запроса до его остатка. */
  deadline?: Deadline;
}

type Row = Record<string, unknown>;

/** Резолвер подключений: id источника → адаптер и имя для ошибок (реализует deps.sources). */
export interface SourceResolver {
  get(id: string): Promise<{ adapter: SourceAdapter; name: string }>;
}

/** Стабильная глобальная группировка по datasourceId: порядок групп — по первому появлению. */
export function groupBySource<T extends { datasourceId: string }>(
  items: T[],
): Array<{ datasourceId: string; items: T[] }> {
  const byId = new Map<string, T[]>();
  for (const item of items) {
    const group = byId.get(item.datasourceId);
    if (group) group.push(item);
    else byId.set(item.datasourceId, [item]);
  }
  return [...byId.entries()].map(([datasourceId, group]) => ({ datasourceId, items: group }));
}

/** Чей SQL — начало текста ошибки: запрос шаблона или параметр со списком из запроса. */
const queryWhat = (key: string) => text('sql.query', { key });

/** Статическая проверка «только чтение» (§47.1) — до соединения с источником. */
function assertReadOnly(what: Msg, sql: string, dialect: SqlDialect = 'generic'): void {
  const r = checkReadOnlySql(sql, dialect);
  if (!r.ok)
    throw new AppError('SQL_ERROR', 400, {
      key: 'sql.notReadOnly',
      params: { what, found: r.found },
    });
}

export async function runQueries(
  sources: SourceResolver,
  queries: TemplateQuery[],
  params: Record<string, ParamValue>,
  limits: QueryLimits,
): Promise<QueryResult[]> {
  for (const q of queries) assertReadOnly(queryWhat(q.key), q.sql);
  // Глобальная группировка: все запросы к одному источнику — в одной транзакции, группы
  // последовательно по первому появлению. Результат собирается по исходному индексу запроса.
  const results: QueryResult[] = new Array<QueryResult>(queries.length);
  const groups = groupBySource(
    queries.map((q, index) => ({ q, index, datasourceId: q.datasourceId })),
  );
  for (const group of groups) {
    const { adapter, name } = await sources.get(group.datasourceId);
    for (const { q } of group.items) assertReadOnly(queryWhat(q.key), q.sql, adapter.kind);
    await adapter.withReadOnly(name, limits.timeoutMs, async (session) => {
      for (const { q, index } of group.items) {
        const limit = q.mode === 'single' ? 1 : limits.maxRows;
        const r = await session.execute({
          what: queryWhat(q.key),
          sql: q.sql,
          params,
          limit,
          deadline: limits.deadline,
        });
        limits.deadline?.check();
        if (q.mode === 'list' && r.truncated) {
          throw new AppError('TOO_MANY_ROWS', 400, {
            key: 'sql.tooManyRows',
            params: { key: q.key, count: limits.maxRows },
          });
        }
        results[index] = { key: q.key, mode: q.mode, columns: r.columns, rows: r.rows };
      }
    });
  }
  return results;
}

export async function previewQuery(
  adapter: SourceAdapter,
  sourceName: string,
  sql: string,
  params: Record<string, ParamValue>,
  limits: QueryLimits & { previewRows: number },
): Promise<RunQueryResult> {
  assertReadOnly(queryWhat('preview'), sql, adapter.kind);
  return adapter.withReadOnly(sourceName, limits.timeoutMs, async (session) => {
    const r = await session.execute({
      what: queryWhat('preview'),
      sql,
      params,
      limit: limits.previewRows,
    });
    return r;
  });
}

/**
 * Строки запроса вариантов → варианты.
 * Значение — колонка `value`, иначе первая колонка, кроме `label`.
 * Подпись — колонка `label`, иначе первая колонка, кроме колонки значения; если такой нет — само значение.
 * Без `value` и `label` это первая и вторая колонки. Date → ISO-строка.
 * Повторы значений (по String(value)) убираются, остаётся первое вхождение.
 */
export function rowsToOptions(columns: string[], rows: Row[]): SelectOptionValue[] {
  const vc = columns.includes('value')
    ? 'value'
    : (columns.find((c) => c !== 'label') ?? columns[0]);
  if (vc === undefined) return [];
  const lc = columns.includes('label') ? 'label' : columns.find((c) => c !== vc);
  const scalar = (x: unknown): string | number =>
    x instanceof Date
      ? x.toISOString()
      : typeof x === 'string' || typeof x === 'number'
        ? x
        : String(x);
  const seen = new Set<string>();
  const out: SelectOptionValue[] = [];
  for (const row of rows) {
    const value = scalar(row[vc]);
    const key = String(value);
    if (seen.has(key)) continue;
    seen.add(key);
    const l = lc === undefined ? null : row[lc];
    out.push({ value, label: l === null || l === undefined ? key : String(scalar(l)) });
  }
  return out;
}

/**
 * Варианты параметров типа query — по одной read-only транзакции на подключение, группы
 * последовательно по первому появлению. stop(index, options) → true: оставшиеся группы не
 * выполняются, результат содержит варианты только выполненных пунктов (по их индексам).
 */
export async function loadParamOptions(
  sources: SourceResolver,
  items: { def: TemplateParam; params: Record<string, ParamValue>; datasourceId: string }[],
  limits: QueryLimits,
  stop?: (index: number, options: SelectOptionValue[]) => boolean,
): Promise<SelectOptionValue[][]> {
  for (const { def } of items) assertReadOnly(text('sql.param', { label: def.label }), def.sql!);
  const out: SelectOptionValue[][] = new Array<SelectOptionValue[]>(items.length);
  const groups = groupBySource(items.map((item, index) => ({ ...item, index })));
  for (const group of groups) {
    const { adapter, name } = await sources.get(group.datasourceId);
    for (const { def } of group.items) {
      assertReadOnly(text('sql.param', { label: def.label }), def.sql!, adapter.kind);
    }
    let stopped = false;
    await adapter.withReadOnly(name, limits.timeoutMs, async (session) => {
      for (const { def, params, index } of group.items) {
        const what = text('sql.param', { label: def.label });
        // execute читает limit + 1 строку: truncated — вариантов больше MAX_PARAM_OPTIONS.
        const r = await session.execute({
          what,
          sql: def.sql!,
          params,
          limit: MAX_PARAM_OPTIONS,
          deadline: limits.deadline,
        });
        limits.deadline?.check();
        if (r.truncated) {
          throw new AppError('TOO_MANY_OPTIONS', 400, {
            key: 'sql.tooManyOptions',
            params: { what, count: MAX_PARAM_OPTIONS },
          });
        }
        const options = rowsToOptions(r.columns, r.rows);
        out[index] = options;
        if (stop?.(index, options)) {
          stopped = true;
          return;
        }
      }
    });
    if (stopped) break;
  }
  return out;
}
