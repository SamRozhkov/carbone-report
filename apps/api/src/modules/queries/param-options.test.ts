import type pg from 'pg';
import Cursor from 'pg-cursor';
import type { ParamValue, TemplateParam } from '@carbone-reports/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../deps';
import type { TemplateFull } from '../templates/service';
import type { SourceResolver } from './executor';
import { optionsForParam, validateQueryParams } from './param-options';

type Row = Record<string, unknown>;

const DS_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const DS_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
/** Подключение самого шаблона — варианты параметров уже не должны к нему обращаться. */
const DS_TEMPLATE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

/**
 * Фейковый источник: служебные запросы транзакции отвечают шаблонно (guard сходится),
 * курсору запроса — строки из rowsFor(sql). Пишет порядок пользовательских SQL
 * и считает BEGIN/ROLLBACK, чтобы проверять число транзакций на пул.
 */
function fakeSource(rowsFor: (sql: string) => Row[], name = 'src') {
  const queries: string[] = [];
  const begins: string[] = [];
  const rollbacks: string[] = [];
  const release = vi.fn();
  const client = {
    query(sql: unknown): unknown {
      if (sql instanceof Cursor) {
        const c = sql as unknown as { text: string };
        queries.push(c.text);
        const rows = rowsFor(c.text);
        let read = false;
        // pg возвращает субмиттабл синхронно — readQuery не делает await на query(cursor).
        return {
          read(
            _n: number,
            cb: (
              err: Error | undefined,
              r: Row[],
              result?: { fields?: { name: string }[] },
            ) => void,
          ) {
            if (read) return cb(undefined, [], { fields: [] });
            read = true;
            cb(undefined, rows, {
              fields: rows[0] ? Object.keys(rows[0]).map((n) => ({ name: n })) : [],
            });
          },
          close: () => Promise.resolve(),
        };
      }
      const text = sql as string;
      if (text.startsWith('BEGIN')) begins.push(text);
      if (text === 'ROLLBACK') rollbacks.push(text);
      if (text.includes('transaction_timestamp'))
        return Promise.resolve({ rows: [{ ts: 'ts', st: '1000', ro: 'on' }] });
      return Promise.resolve({ rows: [] });
    },
    on: () => {},
    removeListener: () => {},
    release,
  };
  const connect = vi.fn(() => Promise.resolve(client));
  const pool = { connect } as unknown as pg.Pool;
  const sources: SourceResolver = {
    get: async () => ({ pool, name }),
  };
  return { sources, pool, connect, release, queries, begins, rollbacks };
}

/** Резолвер на несколько фейковых источников; getIds — порядок запрошенных подключений. */
function resolverOf(map: Record<string, ReturnType<typeof fakeSource>>): {
  sources: SourceResolver;
  getIds: string[];
} {
  const getIds: string[] = [];
  const sources: SourceResolver = {
    get: async (id: string) => {
      getIds.push(id);
      return map[id]!.sources.get(id);
    },
  };
  return { sources, getIds };
}

const def = (
  over: Partial<TemplateParam> & Pick<TemplateParam, 'name' | 'datasourceId'>,
): TemplateParam => ({
  label: over.name,
  type: 'query',
  required: false,
  defaultValue: null,
  options: null,
  sql: null,
  multiple: false,
  ...over,
});

const depsOf = (sources: SourceResolver): AppDeps =>
  ({
    config: { queryTimeoutMs: 1000, queryMaxRows: 5 },
    sources,
  }) as unknown as AppDeps;

const fullOf = (params: TemplateParam[]): TemplateFull =>
  ({ row: { datasourceId: DS_TEMPLATE }, params }) as unknown as TemplateFull;

describe('варианты параметров по подключениям', () => {
  it('validateQueryParams: каждый список считается в своём подключении', async () => {
    const a = fakeSource((sql) => (sql.includes('Один') ? [{ value: 1, label: 'Один' }] : []), 'a');
    const b = fakeSource((sql) => (sql.includes('Два') ? [{ value: 2, label: 'Два' }] : []), 'b');
    const { sources, getIds } = resolverOf({ [DS_A]: a, [DS_B]: b });
    const params = [
      def({ name: 'reg', datasourceId: DS_A, sql: "select 1 as value, 'Один' as label" }),
      def({ name: 'city', datasourceId: DS_B, sql: "select 2 as value, 'Два' as label" }),
    ];
    const resolved: Record<string, ParamValue> = { reg: 1, city: 2 };

    await expect(
      validateQueryParams(depsOf(sources), fullOf(params), resolved),
    ).resolves.toBeUndefined();

    // Резолвер получил оба id параметров — и ни разу не обратился к подключению шаблона.
    expect(getIds).toEqual([DS_A, DS_B]);
    // Каждый пул вызван со своим SQL, по транзакции на подключение.
    expect(a.queries).toEqual(["select 1 as value, 'Один' as label"]);
    expect(b.queries).toEqual(["select 2 as value, 'Два' as label"]);
    expect(a.begins).toHaveLength(1);
    expect(a.rollbacks).toHaveLength(1);
    expect(b.begins).toHaveLength(1);
    expect(b.rollbacks).toHaveLength(1);
  });

  it('optionsForParam: варианты ребёнка считаются в его подключении при родителе на другом', async () => {
    const a = fakeSource((sql) => (sql.includes('Один') ? [{ value: 1, label: 'Один' }] : []), 'a');
    const b = fakeSource((sql) => (sql.includes('Два') ? [{ value: 2, label: 'Два' }] : []), 'b');
    const { sources, getIds } = resolverOf({ [DS_A]: a, [DS_B]: b });
    const params = [
      def({ name: 'p', datasourceId: DS_A, sql: "select 1 as value, 'Один' as label" }),
      def({
        name: 'c',
        datasourceId: DS_B,
        sql: "select 2 as value, 'Два' as label where :p = 1",
      }),
    ];

    const r = await optionsForParam(depsOf(sources), fullOf(params), 'c', { p: 1 });

    expect(r).toEqual({ options: [{ value: 2, label: 'Два' }] });
    // Проверка предка — в его подключении, варианты ребёнка — в подключении ребёнка.
    expect(getIds).toEqual([DS_A, DS_B]);
    expect(a.queries).toEqual(["select 1 as value, 'Один' as label"]);
    expect(b.queries).toEqual(["select 2 as value, 'Два' as label where $1 = 1"]);
  });
});
