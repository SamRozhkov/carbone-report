import type pg from 'pg';
import Cursor from 'pg-cursor';
import { describe, expect, it, vi } from 'vitest';
import type { TemplateParam, TemplateQuery } from '@carbone-reports/shared';
import { AppError } from '../../lib/errors';
import {
  groupBySource,
  loadParamOptions,
  previewQuery,
  rowsToOptions,
  runQueries,
  type SourceResolver,
} from './executor';

type Row = Record<string, unknown>;

/**
 * Фейковый источник: служебные запросы транзакции отвечают шаблонно (guard сходится),
 * курсору запроса — строки из rowsFor(sql, values). Пишет порядок пользовательских SQL
 * и считает BEGIN/ROLLBACK, чтобы проверять число транзакций на пул.
 */
function fakeSource(rowsFor: (sql: string, values: unknown[]) => Row[], name = 'src') {
  const queries: string[] = [];
  const begins: string[] = [];
  const rollbacks: string[] = [];
  const release = vi.fn();
  const client = {
    query(sql: unknown, _values?: unknown[]): unknown {
      if (sql instanceof Cursor) {
        const c = sql as unknown as { text: string; values?: unknown[] };
        queries.push(c.text);
        const rows = rowsFor(c.text, c.values ?? []);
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
  const resolverCalls: string[] = [];
  const sources: SourceResolver = {
    get: async (id: string) => {
      resolverCalls.push(id);
      return { pool, name };
    },
  };
  return { sources, pool, client, connect, release, queries, begins, rollbacks, resolverCalls };
}

describe('rowsToOptions', () => {
  it('колонки value/label в любом порядке', () => {
    expect(rowsToOptions(['label', 'x', 'value'], [{ label: 'Один', x: 0, value: 1 }])).toEqual([
      { value: 1, label: 'Один' },
    ]);
  });
  it('иначе первая — значение, вторая — подпись', () => {
    expect(rowsToOptions(['id', 'name'], [{ id: 'a', name: 'А' }])).toEqual([
      { value: 'a', label: 'А' },
    ]);
  });
  it('одна колонка — и значение, и подпись; не строка/число → String', () => {
    expect(rowsToOptions(['g'], [{ g: 7 }, { g: true }])).toEqual([
      { value: 7, label: '7' },
      { value: 'true', label: 'true' },
    ]);
  });
  it('null в подписи → подпись из значения', () => {
    expect(rowsToOptions(['value', 'label'], [{ value: 3, label: null }])).toEqual([
      { value: 3, label: '3' },
    ]);
  });

  describe('выбор колонок', () => {
    it('есть value и label', () => {
      expect(
        rowsToOptions(['name', 'label', 'value'], [{ name: 'n', label: 'L', value: 1 }]),
      ).toEqual([{ value: 1, label: 'L' }]);
    });
    it('только value: подпись — первая другая колонка', () => {
      expect(rowsToOptions(['name', 'value'], [{ name: 'Один', value: 1 }])).toEqual([
        { value: 1, label: 'Один' },
      ]);
    });
    it('только value без других колонок: подпись — значение', () => {
      expect(rowsToOptions(['value'], [{ value: 5 }])).toEqual([{ value: 5, label: '5' }]);
    });
    it('только label: значение — первая другая колонка', () => {
      expect(rowsToOptions(['label', 'id'], [{ label: 'Один', id: 1 }])).toEqual([
        { value: 1, label: 'Один' },
      ]);
    });
    it('нет ни value, ни label: первая — значение, вторая — подпись', () => {
      expect(rowsToOptions(['id', 'name', 'x'], [{ id: 1, name: 'Один', x: 0 }])).toEqual([
        { value: 1, label: 'Один' },
      ]);
    });
  });

  it('Date → ISO-строка в значении и подписи', () => {
    const d = new Date('2026-10-01T12:30:00.000Z');
    expect(rowsToOptions(['value', 'label'], [{ value: d, label: d }])).toEqual([
      { value: '2026-10-01T12:30:00.000Z', label: '2026-10-01T12:30:00.000Z' },
    ]);
  });

  it('повторы значений убираются, остаётся первое (по String(value))', () => {
    expect(
      rowsToOptions(
        ['value', 'label'],
        [
          { value: 1, label: 'Первый' },
          { value: '1', label: 'Строка' },
          { value: 2, label: 'Второй' },
          { value: 1, label: 'Снова' },
        ],
      ),
    ).toEqual([
      { value: 1, label: 'Первый' },
      { value: 2, label: 'Второй' },
    ]);
  });
});

describe('groupBySource', () => {
  it('группы по первому появлению, порядок внутри группы исходный', () => {
    const items = [
      { datasourceId: 'b', k: 1 },
      { datasourceId: 'a', k: 2 },
      { datasourceId: 'b', k: 3 },
      { datasourceId: 'a', k: 4 },
      { datasourceId: 'c', k: 5 },
    ];
    expect(groupBySource(items)).toEqual([
      { datasourceId: 'b', items: [items[0], items[2]] },
      { datasourceId: 'a', items: [items[1], items[3]] },
      { datasourceId: 'c', items: [items[4]] },
    ]);
  });
  it('пустой список → пустой результат', () => {
    expect(groupBySource([])).toEqual([]);
  });
});

describe('глобальная группировка по подключениям', () => {
  const limits = { timeoutMs: 1000, maxRows: 5 };
  const DS = '11111111-1111-1111-1111-111111111111';
  const q = (key: string, datasourceId: string, sql: string): TemplateQuery => ({
    key,
    mode: 'list',
    sql,
    datasourceId,
  });

  it('runQueries: одна транзакция на источник при чередовании A,B,A', async () => {
    const a = fakeSource(
      (sql) => ({ 'select 1 as x': [{ x: 1 }], 'select 3 as z': [{ z: 3 }] })[sql] ?? [],
    );
    const b = fakeSource((sql) => ({ 'select 2 as y': [{ y: 2 }] })[sql] ?? []);
    const byId = { a: a.sources, b: b.sources };
    const sources: SourceResolver = {
      get: async (id: string) => await byId[id as 'a' | 'b']!.get(id),
    };
    const r = await runQueries(
      sources,
      [q('a1', 'a', 'select 1 as x'), q('b1', 'b', 'select 2 as y'), q('a2', 'a', 'select 3 as z')],
      {},
      limits,
    );
    // Результат — в исходном порядке запросов.
    expect(r).toEqual([
      { key: 'a1', mode: 'list', columns: ['x'], rows: [{ x: 1 }] },
      { key: 'b1', mode: 'list', columns: ['y'], rows: [{ y: 2 }] },
      { key: 'a2', mode: 'list', columns: ['z'], rows: [{ z: 3 }] },
    ]);
    // Глобальная группировка: оба запроса a — в одной транзакции, a2 выполнился раньше b1.
    expect(a.connect).toHaveBeenCalledTimes(1);
    expect(a.begins).toHaveLength(1);
    expect(a.rollbacks).toHaveLength(1);
    expect(b.connect).toHaveBeenCalledTimes(1);
    expect(b.begins).toHaveLength(1);
    expect(b.rollbacks).toHaveLength(1);
    expect(a.queries).toEqual(['select 1 as x', 'select 3 as z']);
    expect(b.queries).toEqual(['select 2 as y']);
  });

  it('runQueries: отказ промежуточного источника останавливает цепочку и освобождает предыдущее соединение', async () => {
    const a = fakeSource(() => [{ value: 'a' }]);
    const c = fakeSource(() => [{ value: 'c' }]);
    const sources: SourceResolver = {
      get: vi.fn(async (id: string) => {
        if (id === 'B') {
          throw new AppError('DATASOURCE_UNAVAILABLE', 503, { key: 'datasource.unavailable' });
        }
        return (id === 'A' ? a : c).sources.get(id);
      }),
    };

    await expect(
      runQueries(
        sources,
        [q('a', 'A', 'select 1'), q('b', 'B', 'select 2'), q('c', 'C', 'select 3')],
        {},
        limits,
      ),
    ).rejects.toMatchObject({ code: 'DATASOURCE_UNAVAILABLE' });

    expect(sources.get).not.toHaveBeenCalledWith('C');
    expect(a.rollbacks).toEqual(['ROLLBACK']);
    expect(a.release).toHaveBeenCalledTimes(1);
  });

  it('runQueries: резолвер запрашивается один раз на уникальный источник', async () => {
    const a = fakeSource(() => [{ v: 'a' }]);
    const b = fakeSource(() => [{ v: 'b' }]);
    const byId: Record<string, SourceResolver> = { a: a.sources, b: b.sources };
    const getCalls: string[] = [];
    const sources: SourceResolver = {
      get: async (id: string) => {
        getCalls.push(id);
        return byId[id]!.get(id);
      },
    };
    await runQueries(
      sources,
      [q('a1', 'a', 'select 1'), q('b1', 'b', 'select 2'), q('a2', 'a', 'select 3')],
      {},
      limits,
    );
    expect(getCalls).toEqual(['a', 'b']);
  });

  it('loadParamOptions: стоп после битого предка останавливает поздние группы', async () => {
    const a = fakeSource(() => [{ value: 1, label: 'Один' }]);
    const b = fakeSource(() => [{ value: 2, label: 'Два' }]);
    const byId: Record<string, SourceResolver> = { a: a.sources, b: b.sources };
    const sources: SourceResolver = {
      get: async (id: string) => byId[id]!.get(id),
    };
    const def = (label: string, sql: string): TemplateParam => ({
      name: label,
      label,
      type: 'query',
      required: false,
      defaultValue: null,
      options: null,
      sql,
      multiple: false,
      datasourceId: DS,
    });
    const out = await loadParamOptions(
      sources,
      [
        { def: def('Предок', 'select 1'), params: {}, datasourceId: 'a' },
        { def: def('Ребёнок', 'select 2'), params: {}, datasourceId: 'b' },
      ],
      limits,
      () => true,
    );
    // Массив по индексам items: выполнен только пункт 0, слот ребёнка — пустой.
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual([{ value: 1, label: 'Один' }]);
    expect(out[1]).toBeUndefined();
    expect(b.connect).not.toHaveBeenCalled();
    expect(a.release).toHaveBeenCalledTimes(1);
  });
});

describe('только чтение: отказ до соединения (§47.2)', () => {
  const limits = { timeoutMs: 1000, maxRows: 5 };
  const fakeSources = () => {
    const connect = vi.fn(() => Promise.reject(new Error('не должно подключаться')));
    const pool = { connect } as unknown as pg.Pool;
    const sources: SourceResolver = {
      get: vi.fn(async () => ({ pool, name: 'src' })),
    };
    return { sources, connect };
  };

  it('runQueries: второй запрос нарушает правило — ни одного соединения', async () => {
    const { sources, connect } = fakeSources();
    const e = await runQueries(
      sources,
      [
        {
          key: 'ok',
          mode: 'list',
          sql: 'select 1',
          datasourceId: '00000000-0000-0000-0000-000000000000',
        },
        {
          key: 'w',
          mode: 'list',
          sql: 'drop table t',
          datasourceId: '00000000-0000-0000-0000-000000000000',
        },
      ],
      {},
      limits,
    ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AppError);
    expect([(e as AppError).code, (e as AppError).status, (e as AppError).message]).toEqual([
      'SQL_ERROR',
      400,
      'запрос "w": разрешены только запросы на чтение (SELECT); найдено: DROP',
    ]);
    expect(connect).not.toHaveBeenCalled();
  });

  it('previewQuery', async () => {
    const connect = vi.fn(() => Promise.reject(new Error('не должно подключаться')));
    const pool = { connect } as unknown as pg.Pool;
    const e = await previewQuery(
      pool,
      'src',
      'select pg_sleep(1)',
      {},
      { ...limits, previewRows: 3 },
    ).catch((x: unknown) => x);
    expect((e as AppError).message).toBe(
      'запрос "preview": разрешены только запросы на чтение (SELECT); найдено: pg_sleep',
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it('loadParamOptions', async () => {
    const { sources, connect } = fakeSources();
    const def = {
      name: 'p',
      label: 'Счёт',
      type: 'query' as const,
      required: false,
      defaultValue: null,
      options: null,
      sql: "select nextval('s') as value",
      multiple: false,
      datasourceId: '00000000-0000-0000-0000-000000000000',
    };
    const e = await loadParamOptions(
      sources,
      [{ def, params: {}, datasourceId: '00000000-0000-0000-0000-000000000000' }],
      limits,
    ).catch((x: unknown) => x);
    expect((e as AppError).message).toBe(
      'параметр "Счёт": разрешены только запросы на чтение (SELECT); найдено: nextval',
    );
    expect(connect).not.toHaveBeenCalled();
  });
});
