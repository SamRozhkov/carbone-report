import type { ParamValue, TemplateParam } from '@carbone-reports/shared';
import type { SourceAdapter, SourceSession } from '../datasources/adapter';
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

/** Фейковый адаптер возвращает строки через SourceSession и считает read-only сессии. */
function fakeSource(rowsFor: (sql: string) => Row[], name = 'src') {
  const queries: string[] = [];
  const session: SourceSession = {
    execute: vi.fn(async ({ sql }) => {
      queries.push(sql);
      const rows = rowsFor(sql);
      return {
        columns: rows[0] ? Object.keys(rows[0]) : [],
        rows,
        truncated: false,
      };
    }),
    check: vi.fn(),
    probe: vi.fn(),
    listTables: vi.fn(),
    describeTable: vi.fn(),
  };
  const withReadOnly = vi.fn(
    async (
      _sourceName: string,
      _timeoutMs: number,
      fn: (session: SourceSession) => Promise<unknown>,
    ) => fn(session),
  );
  const adapter: SourceAdapter = {
    kind: 'postgresql',
    testConnection: vi.fn(),
    withReadOnly: (sourceName, timeoutMs, fn) =>
      withReadOnly(sourceName, timeoutMs, fn) as ReturnType<typeof fn>,
    close: vi.fn(),
  };
  const sources: SourceResolver = {
    get: async () => ({ adapter, name }),
  };
  return { sources, adapter, session, withReadOnly, queries };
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
    // Каждый адаптер вызван со своим SQL, по read-only сессии на подключение.
    expect(a.queries).toEqual(["select 1 as value, 'Один' as label"]);
    expect(b.queries).toEqual(["select 2 as value, 'Два' as label"]);
    expect(a.withReadOnly).toHaveBeenCalledTimes(1);
    expect(b.withReadOnly).toHaveBeenCalledTimes(1);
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
    expect(b.queries).toEqual(["select 2 as value, 'Два' as label where :p = 1"]);
  });
});
