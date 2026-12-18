import { describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../deps';
import { checkParamDefaults } from '../queries/params';
import { createAuthorTools } from './author-tools';
import { mergeTools, type AgentTools, type Inject } from './tools';

const TID = '0b6a4c1e-5f2d-4e8a-9c3b-7d1e2f3a4b5c';
const DS = '11111111-1111-4111-8111-111111111111';
const DS_ITEMS = '22222222-2222-4222-8222-222222222222';
const draft = {
  datasourceId: DS,
  queries: [
    {
      key: 'items',
      mode: 'list' as const,
      sql: 'select name, qty from items where invoice_id = :invoiceId',
      datasourceId: DS_ITEMS,
    },
  ],
  params: [
    {
      name: 'invoiceId',
      label: 'Счёт',
      type: 'number' as const,
      required: true,
      defaultValue: null,
      options: null,
      sql: null,
      multiple: false,
    },
    {
      name: 'city',
      label: 'Город',
      type: 'query' as const,
      required: false,
      defaultValue: null,
      options: null,
      sql: 'select id as value, name as label from cities',
      datasourceId: DS_ITEMS,
      multiple: false,
    },
  ],
};
const okCheck = { ok: true, columns: [{ name: 'id', type: 'integer' }] };
const setup = (responses: Record<string, { status: number; body: unknown }> = {}) => {
  const inject = vi.fn<Inject>(async (_m, url) => responses[url] ?? { status: 200, body: okCheck });
  return {
    inject,
    tools: createAuthorTools({
      inject,
      deps: {} as AppDeps,
      locale: 'ru',
      templateId: TID,
      templateName: 'Счёт',
      draft,
    }),
  };
};

describe('createAuthorTools', () => {
  it('get_template_design: черновики и пути тегов', async () => {
    const r = await setup().tools.run('get_template_design', {});
    expect(r).toEqual({
      result: {
        queries: draft.queries,
        params: draft.params,
        tagPaths: { items: 'd.items[i].<column>', params: 'd.params.<name>' },
      },
    });
  });

  it('list_tables, describe_table, check_sql — подключение запроса или default шаблона', async () => {
    const { inject, tools } = setup();
    await tools.run('list_tables', { search: 'comp' });
    expect(inject).toHaveBeenLastCalledWith(
      'GET',
      `/api/templates/${TID}/schema/tables?search=comp&datasourceId=${DS}`,
    );
    await tools.run('describe_table', { name: 'public.company', key: 'items' });
    expect(inject).toHaveBeenLastCalledWith(
      'GET',
      `/api/templates/${TID}/schema/tables/public.company?datasourceId=${DS_ITEMS}`,
    );
    await tools.run('check_sql', { sql: 'select 1' });
    expect(inject).toHaveBeenLastCalledWith('POST', `/api/templates/${TID}/queries/check`, {
      sql: 'select 1',
      datasourceId: DS,
    });
    await tools.run('check_sql', { sql: draft.queries[0]!.sql, key: 'items' });
    expect(inject).toHaveBeenLastCalledWith('POST', `/api/templates/${TID}/queries/check`, {
      sql: draft.queries[0]!.sql,
      datasourceId: DS_ITEMS,
    });
  });

  it('check_sql: ответ эндпоинта с ошибкой запроса уходит модели как есть', async () => {
    const fail = { ok: false, error: 'столбец "x" не существует' };
    const { tools } = setup({
      [`/api/templates/${TID}/queries/check`]: { status: 200, body: fail },
    });
    expect(await tools.run('check_sql', { sql: 'select x' })).toEqual({ result: fail });
  });

  it('propose_query: проверка SQL в карточке; ключ params и запись — ошибка модели', async () => {
    const { inject, tools } = setup();
    expect(
      await tools.run('propose_query', { key: 'company', mode: 'single', sql: 'select 1 as id' }),
    ).toEqual({
      card: {
        type: 'query',
        templateId: TID,
        templateName: 'Счёт',
        key: 'company',
        mode: 'single',
        sql: 'select 1 as id',
        datasourceId: DS,
        check: okCheck,
      },
      // Итог проверки виден модели.
      result: { ok: true, check: okCheck },
    });
    const bad = await tools.run('propose_query', { key: 'params', mode: 'list', sql: 'select 1' });
    expect('result' in bad && JSON.stringify(bad.result)).toContain('error');
    const write = await tools.run('propose_query', {
      key: 'x',
      mode: 'list',
      sql: 'delete from company',
    });
    expect('result' in write && JSON.stringify(write.result)).toContain('error');
    // Сообщения схемы — текстом для модели, а не ключами каталога.
    expect(JSON.stringify(write)).not.toContain('v:');
    expect(inject).toHaveBeenCalledWith('POST', `/api/templates/${TID}/queries/check`, {
      sql: 'select 1 as id',
      datasourceId: DS,
    });
  });

  it('propose_query: существующий ключ сохраняет его подключение', async () => {
    const { inject, tools } = setup();
    const r = await tools.run('propose_query', {
      key: 'items',
      mode: 'list',
      sql: 'select name from items',
    });
    expect(r).toMatchObject({ card: { datasourceId: DS_ITEMS } });
    expect(inject).toHaveBeenCalledWith('POST', `/api/templates/${TID}/queries/check`, {
      sql: 'select name from items',
      datasourceId: DS_ITEMS,
    });
  });

  it('вложенный агрегат в SQL — подсказка модели в check_sql и propose_query', async () => {
    const fail = { ok: false, error: 'aggregate function calls cannot be nested' };
    const { tools } = setup({
      [`/api/templates/${TID}/queries/check`]: { status: 200, body: fail },
    });
    const sql = "select c, json_agg(json_build_object('s', sum(x))) as rows from t group by c";
    const checked = await tools.run('check_sql', { sql });
    expect(checked).toMatchObject({ result: fail });
    expect(JSON.stringify(checked)).toContain('subquery');
    const r = await tools.run('propose_query', { key: 'g', mode: 'list', sql });
    expect(r).toMatchObject({ card: { check: fail }, result: { ok: true, check: fail } });
    expect(JSON.stringify('result' in r && r.result)).toContain('subquery');
    // Карточка — без подсказки для модели.
    expect(JSON.stringify('card' in r && r.card)).not.toContain('subquery');
  });

  it('оконная функция в json_agg — подсказка модели в check_sql и propose_query', async () => {
    const fail = {
      ok: false,
      error:
        'OVER specified, but json_build_object is not a window function nor an aggregate function',
    };
    const { tools } = setup({
      [`/api/templates/${TID}/queries/check`]: { status: 200, body: fail },
    });
    const sql =
      "select c.name as client, json_agg(json_build_object('sum', sum(x)) over (partition by c.name)) as rows from t group by c.name";
    const checked = await tools.run('check_sql', { sql });
    expect(checked).toMatchObject({ result: fail });
    expect(JSON.stringify(checked)).toContain('window');
    const r = await tools.run('propose_query', { key: 'g', mode: 'list', sql });
    expect(r).toMatchObject({ card: { check: fail }, result: { ok: true, check: fail } });
    expect(JSON.stringify('result' in r && r.result)).toContain('subquery');
    expect(JSON.stringify('card' in r && r.card)).not.toContain('subquery');
  });

  it('propose_query: сбой проверки — безопасный текст в карточке', async () => {
    const { tools } = setup({
      [`/api/templates/${TID}/queries/check`]: {
        status: 502,
        body: { error: { code: 'DATASOURCE_UNAVAILABLE', message: 'host db-secret:5432' } },
      },
    });
    const r = await tools.run('propose_query', { key: 'a', mode: 'list', sql: 'select 1' });
    expect(r).toMatchObject({
      card: { type: 'query', check: { ok: false } },
      result: { ok: true, check: { ok: false } },
    });
    expect(JSON.stringify(r)).not.toContain('db-secret');
  });

  it('propose_param: схема параметра; неверный — ошибка модели', async () => {
    const { tools } = setup();
    const p = {
      name: 'from',
      label: 'С даты',
      type: 'date',
      required: true,
      defaultValue: null,
      options: null,
      sql: null,
      multiple: false,
    };
    expect(await tools.run('propose_param', { param: p })).toEqual({
      card: { type: 'param', templateId: TID, templateName: 'Счёт', param: p },
    });
    const bad = await tools.run('propose_param', { param: { ...p, name: '1x' } });
    expect('result' in bad && JSON.stringify(bad.result)).toContain('error');
    expect(JSON.stringify(bad)).not.toContain('v:');
  });

  it('propose_param: SQL-параметр получает подключение существующего или default шаблона', async () => {
    const { tools } = setup();
    const base = {
      label: 'Город',
      type: 'query',
      sql: 'select id as value, name as label from cities',
    };
    const existing = await tools.run('propose_param', { param: { ...base, name: 'city' } });
    expect(existing).toMatchObject({ card: { param: { datasourceId: DS_ITEMS } } });
    const created = await tools.run('propose_param', { param: { ...base, name: 'region' } });
    expect(created).toMatchObject({ card: { param: { datasourceId: DS } } });
  });

  it('propose_param: строгая модель — пропуски и пустые значения приводятся к null/false', async () => {
    const { tools } = setup();
    const r1 = await tools.run('propose_param', {
      param: { name: 'from', label: 'С даты', type: 'date', required: true },
    });
    expect(r1).toEqual({
      card: {
        type: 'param',
        templateId: TID,
        templateName: 'Счёт',
        param: {
          name: 'from',
          label: 'С даты',
          type: 'date',
          required: true,
          defaultValue: null,
          options: null,
          sql: null,
          multiple: false,
        },
      },
    });
    const r2 = await tools.run('propose_param', {
      param: { name: 'n', label: 'N', type: 'number', sql: '', options: [], defaultValue: '' },
    });
    expect(r2).toMatchObject({
      card: {
        param: { defaultValue: null, options: null, sql: null, multiple: false, required: false },
      },
    });
    // SQL у не-query отбрасывается.
    const r3 = await tools.run('propose_param', {
      param: { name: 's', label: 'S', type: 'string', sql: 'select 1' },
    });
    expect(r3).toMatchObject({ card: { param: { sql: null } } });
  });

  it('propose_param: строковый defaultValue приводится по типу и проходит проверку сохранения', async () => {
    const { tools } = setup();
    const propose = async (type: string, defaultValue: string) => {
      const r = await tools.run('propose_param', {
        param: { name: 'p', label: 'P', type, defaultValue },
      });
      return 'card' in r && r.card.type === 'param' ? r.card.param : null;
    };
    const num = await propose('number', '5');
    expect(num?.defaultValue).toBe(5);
    expect(() => checkParamDefaults([num!])).not.toThrow();
    const bool = await propose('boolean', 'TRUE');
    expect(bool?.defaultValue).toBe(true);
    expect(() => checkParamDefaults([bool!])).not.toThrow();
    expect((await propose('boolean', 'false'))?.defaultValue).toBe(false);
    // Неприводимое значение остаётся как есть: его отклонит проверка при сохранении.
    const bad = await propose('number', 'abc');
    expect(bad?.defaultValue).toBe('abc');
    expect(() => checkParamDefaults([bad!])).toThrow();
    // У строковых типов значение не меняется.
    expect((await propose('string', '5'))?.defaultValue).toBe('5');
  });

  it('неверные аргументы — читаемый текст, без ключей каталога', async () => {
    const r = await setup().tools.run('describe_table', { name: '' });
    expect(JSON.stringify(r)).toContain('invalid arguments: name: ');
    expect(JSON.stringify(r)).not.toContain('v:');
    expect(JSON.stringify(r)).not.toContain('"code"');
  });

  it('propose_tags: текст ≤ 2000', async () => {
    const { tools } = setup();
    expect(
      await tools.run('propose_tags', { text: '{d.params.invoiceId}', explanation: 'Название' }),
    ).toEqual({
      card: {
        type: 'tags',
        templateId: TID,
        templateName: 'Счёт',
        text: '{d.params.invoiceId}',
        explanation: 'Название',
      },
    });
    const long = await tools.run('propose_tags', { text: 'x'.repeat(2001), explanation: '' });
    expect('result' in long).toBe(true);
  });

  it('propose_tags: не Carbone (Handlebars, {{ }}, теги без d.) — ошибка модели с подсказкой', async () => {
    const { tools } = setup();
    const handlebars = [
      '{#each d.company_orders_sum as item}',
      '| Название компании | Сумма заказов |',
      '| {item.name} | {item.total_sum:formatC(2)} |',
      '{/each}',
    ].join('\n');
    for (const text of [handlebars, '{{d.company.name}}', '{#if d.x}да{/if}', '{else}']) {
      const r = await tools.run('propose_tags', { text, explanation: '' });
      expect('card' in r, text).toBe(false);
      expect(JSON.stringify(r)).toContain('not Carbone syntax');
      expect(JSON.stringify(r)).toContain('[i+1]');
    }
  });

  // Черновик с запросами, на которые ссылаются фрагменты: пути сверяются с ним (§52.3).
  const fragmentDraft = {
    datasourceId: DS,
    queries: [
      {
        key: 'orders',
        mode: 'list' as const,
        sql: 'select name, total_sum from orders',
        datasourceId: DS,
      },
      {
        key: 'inv',
        mode: 'single' as const,
        sql: 'select paid, date from invoice',
        datasourceId: DS,
      },
      draft.queries[0]!,
    ],
    params: [{ ...draft.params[0]!, name: 'from', type: 'date' as const }],
  };
  const fragmentColumns: Record<string, string[]> = {
    'select name, total_sum from orders': ['name', 'total_sum'],
    'select paid, date from invoice': ['paid', 'date'],
    [draft.queries[0]!.sql]: ['name', 'qty', 'total'],
  };
  const setupFragments = () => {
    const inject = vi.fn<Inject>(async (_m, _url, payload) => ({
      status: 200,
      body: {
        ok: true,
        columns: (fragmentColumns[(payload as { sql: string }).sql] ?? []).map((name) => ({
          name,
          type: 'text',
        })),
      },
    }));
    return createAuthorTools({
      inject,
      deps: {} as AppDeps,
      locale: 'ru',
      templateId: TID,
      templateName: 'Счёт',
      draft: fragmentDraft,
    });
  };

  it('propose_tags: таблица с [i]/[i+1], условия, форматтеры, псевдонимы — карточка', async () => {
    const tools = setupFragments();
    for (const text of [
      [
        '| Название компании | Сумма заказов |',
        '| {d.orders[i].name} | {d.orders[i].total_sum:formatC(2)} |',
        '| {d.orders[i+1].name} | |',
      ].join('\n'),
      "{d.inv.paid:ifEQ(1):show('да'):elseShow('нет')} {d.items[].total:aggSum}",
      "{d.inv.date:formatD('DD.MM.YYYY')} {d.params.from} {c.now} {t(Итого)}",
      '{#total = d.items[].total:aggSum} {$total}',
    ]) {
      const r = await tools.run('propose_tags', { text, explanation: '' });
      expect('card' in r, text).toBe(true);
    }
  });

  it('propose_tags: путь не из черновика — ошибка модели с допустимыми путями, без карточки', async () => {
    const tools = setupFragments();
    for (const text of ['{d.orders[i].price}', '{d.orders.name}', '{d.params.to}', '{d.nope.x}']) {
      const r = await tools.run('propose_tags', { text, explanation: '' });
      expect('card' in r, text).toBe(false);
      expect(JSON.stringify(r), text).toContain('invalid tag paths');
      expect(JSON.stringify(r), text).toContain('d.orders[i].total_sum');
    }
  });

  describe('propose_table', () => {
    const CHECK = `/api/templates/${TID}/queries/check`;
    const cols = {
      ok: true,
      columns: [
        { name: 'name', type: 'text' },
        { name: 'qty', type: 'integer' },
      ],
    };
    const tableDraft = {
      datasourceId: DS,
      queries: [
        ...draft.queries,
        { key: 'company', mode: 'single' as const, sql: 'select 1 as id', datasourceId: DS },
      ],
      params: draft.params,
    };
    const setupTable = (check: { status: number; body: unknown } = { status: 200, body: cols }) => {
      const inject = vi.fn<Inject>(async (_m, url) =>
        url === CHECK ? check : { status: 404, body: {} },
      );
      return {
        inject,
        tools: createAuthorTools({
          inject,
          deps: {} as AppDeps,
          locale: 'ru',
          templateId: TID,
          templateName: 'Счёт',
          draft: tableDraft,
        }),
      };
    };
    const errorText = (r: unknown) => {
      expect(r).not.toHaveProperty('card');
      return JSON.stringify((r as { result: unknown }).result);
    };

    it('строки таблицы строит сервер: заголовки, [i] с форматом, [i+1] в первой ячейке', async () => {
      const { inject, tools } = setupTable();
      const r = await tools.run('propose_table', {
        key: 'items',
        columns: [
          { header: 'Товар', column: 'name' },
          { header: 'Кол-во', column: 'qty', format: "formatN(2):ifEmpty('-')" },
        ],
        explanation: 'Строки счёта',
      });
      expect(inject).toHaveBeenCalledWith('POST', CHECK, {
        sql: draft.queries[0]!.sql,
        datasourceId: DS_ITEMS,
      });
      expect(r).toEqual({
        card: {
          type: 'table',
          templateId: TID,
          templateName: 'Счёт',
          key: 'items',
          rows: [
            ['Товар', 'Кол-во'],
            ['{d.items[i].name}', "{d.items[i].qty:formatN(2):ifEmpty('-')}"],
            ['{d.items[i+1].name}', ''],
          ],
          explanation: 'Строки счёта',
        },
        // Модели — только признак успеха: ни строк данных, ни столбцов проверки.
        result: { ok: true },
      });
    });

    it('неизвестный ключ или запрос single — ошибка со списком запросов-списков', async () => {
      const { inject, tools } = setupTable();
      for (const key of ['nope', 'company']) {
        const r = await tools.run('propose_table', {
          key,
          columns: [{ header: 'A', column: 'name' }],
          explanation: '',
        });
        const t = errorText(r);
        expect(t).toContain('error');
        expect(t).toContain('items');
      }
      expect(inject).not.toHaveBeenCalled();
    });

    it('неизвестный столбец — ошибка со списком столбцов проверки', async () => {
      const { tools } = setupTable();
      const r = await tools.run('propose_table', {
        key: 'items',
        columns: [{ header: 'A', column: 'price' }],
        explanation: '',
      });
      const t = errorText(r);
      expect(t).toContain('price');
      expect(t).toContain('name, qty');
    });

    it('проверка не прошла или эндпоинт не ответил — ошибка, без карточки', async () => {
      const fail = await setupTable({
        status: 200,
        body: { ok: false, error: 'столбец "x" не существует' },
      }).tools.run('propose_table', {
        key: 'items',
        columns: [{ header: 'A', column: 'name' }],
        explanation: '',
      });
      expect(errorText(fail)).toContain('столбец \\"x\\" не существует');
      const down = await setupTable({
        status: 502,
        body: { error: { code: 'DATASOURCE_UNAVAILABLE', message: 'host db-secret:5432' } },
      }).tools.run('propose_table', {
        key: 'items',
        columns: [{ header: 'A', column: 'name' }],
        explanation: '',
      });
      const t = errorText(down);
      expect(t).toContain('check failed');
      expect(t).not.toContain('db-secret');
    });

    it('формат с фигурными скобками или не цепочка форматтеров — ошибка', async () => {
      const { tools } = setupTable();
      for (const format of [
        '{x}',
        'x}',
        'formatN(2)}{d.secret',
        '1abc',
        'formatN(2) x',
        'a(1) b(2)',
      ]) {
        const r = await tools.run('propose_table', {
          key: 'items',
          columns: [{ header: 'A', column: 'name', format }],
          explanation: '',
        });
        expect(errorText(r), format).toContain('format');
      }
    });

    it('имя колонки не годится для пути Carbone — ошибка с советом про псевдоним', async () => {
      for (const name of ['a}b', 'total sum']) {
        const { tools } = setupTable({
          status: 200,
          body: { ok: true, columns: [{ name, type: 'text' }] },
        });
        const r = await tools.run('propose_table', {
          key: 'items',
          columns: [{ header: 'A', column: name }],
          explanation: '',
        });
        expect(errorText(r), name).toContain('alias');
      }
      // Кириллица в имени допустима.
      const { tools } = setupTable({
        status: 200,
        body: { ok: true, columns: [{ name: 'сумма', type: 'numeric' }] },
      });
      const ok = await tools.run('propose_table', {
        key: 'items',
        columns: [{ header: 'Сумма', column: 'сумма' }],
        explanation: '',
      });
      expect(ok).toMatchObject({
        card: { rows: [['Сумма'], ['{d.items[i].сумма}'], ['{d.items[i+1].сумма}']] },
      });
    });

    it('формат с ведущим двоеточием — одно двоеточие отбрасывается', async () => {
      const { tools } = setupTable();
      const r = await tools.run('propose_table', {
        key: 'items',
        columns: [{ header: 'A', column: 'qty', format: ':formatC(2)' }],
        explanation: '',
      });
      expect(r).toMatchObject({
        card: { rows: [['A'], ['{d.items[i].qty:formatC(2)}'], ['{d.items[i+1].qty}']] },
      });
      const twice = await tools.run('propose_table', {
        key: 'items',
        columns: [{ header: 'A', column: 'qty', format: '::formatC(2)' }],
        explanation: '',
      });
      expect(errorText(twice)).toContain('format');
    });

    it('аргументы: 1..20 столбцов, заголовок ≤ 200', async () => {
      const { tools } = setupTable();
      const run = (columns: unknown) =>
        tools.run('propose_table', { key: 'items', columns, explanation: '' });
      expect(errorText(await run([]))).toContain('invalid arguments');
      expect(
        errorText(await run(Array.from({ length: 21 }, () => ({ header: 'A', column: 'name' })))),
      ).toContain('invalid arguments');
      expect(errorText(await run([{ header: 'x'.repeat(201), column: 'name' }]))).toContain(
        'invalid arguments',
      );
    });
  });

  describe('в листе xlsx/ods (sheet: true, §53.3)', () => {
    const CHECK = `/api/templates/${TID}/queries/check`;
    const sheetDraft = {
      datasourceId: DS,
      queries: [
        {
          key: 'orders',
          mode: 'list' as const,
          sql: 'select date, sum, name from orders',
          datasourceId: DS_ITEMS,
        },
      ],
      params: [],
    };
    const setupSheet = (sheet?: boolean) => {
      const inject = vi.fn<Inject>(async (_m, url) =>
        url === CHECK
          ? {
              status: 200,
              body: {
                ok: true,
                columns: [
                  { name: 'date', type: 'date' },
                  { name: 'sum', type: 'numeric' },
                  { name: 'name', type: 'text' },
                ],
              },
            }
          : { status: 404, body: {} },
      );
      return {
        inject,
        tools: createAuthorTools({
          inject,
          deps: {} as AppDeps,
          locale: 'ru',
          templateId: TID,
          templateName: 'Реестр',
          draft: sheetDraft,
          sheet,
        }),
      };
    };
    const errorText = (r: unknown) => {
      expect(r).not.toHaveProperty('card');
      return JSON.stringify((r as { result: unknown }).result);
    };

    it('propose_table: раскладка, теги по типам из проверки; формат модели — только у текста', async () => {
      const { inject, tools } = setupSheet(true);
      const r = await tools.run('propose_table', {
        key: 'orders',
        columns: [
          { header: 'Дата', column: 'date', format: "formatD('DD.MM.YYYY')" },
          { header: 'Сумма', column: 'sum', format: 'formatC(2)' },
          { header: 'Имя', column: 'name', format: ":ifEmpty('-')" },
        ],
        explanation: '',
      });
      const card = (r as { card: { rows: string[][]; layout: { cells: object[] } } }).card;
      expect(card.rows).toEqual([
        ['Дата', 'Сумма', 'Имя'],
        [
          '{d.orders[i].date:cellDate}',
          '{d.orders[i].sum:formatN(2)}',
          "{d.orders[i].name:ifEmpty('-')}",
        ],
        ['{d.orders[i+1].date}', '', ''],
      ]);
      expect(card.layout.cells).toContainEqual(
        expect.objectContaining({ row: 1, col: 1, kind: 'decimal', style: 'data' }),
      );
      expect(card.layout.cells).toContainEqual(
        expect.objectContaining({ row: 1, col: 2, kind: 'text', format: "ifEmpty('-')" }),
      );
      expect(r).toMatchObject({ result: { ok: true } });
      // Проверка SQL — один вызов на инструмент.
      expect(inject).toHaveBeenCalledTimes(1);
    });

    it('propose_table по orders(date, sum) — rows[1] с cellDate и formatN(2) даже при formatC(2)', async () => {
      const r = await setupSheet(true).tools.run('propose_table', {
        key: 'orders',
        columns: [
          { header: 'Дата', column: 'date' },
          { header: 'Сумма', column: 'sum', format: 'formatC(2)' },
        ],
        explanation: '',
      });
      expect((r as { card: { rows: string[][] } }).card.rows[1]).toEqual([
        '{d.orders[i].date:cellDate}',
        '{d.orders[i].sum:formatN(2)}',
      ]);
      expect(r).toHaveProperty('card.layout');
    });

    it('без sheet — как раньше: формат модели, layout нет', async () => {
      const r = await setupSheet().tools.run('propose_table', {
        key: 'orders',
        columns: [
          { header: 'Дата', column: 'date' },
          { header: 'Сумма', column: 'sum', format: 'formatC(2)' },
        ],
        explanation: '',
      });
      expect(r).not.toHaveProperty('card.layout');
      expect((r as { card: { rows: string[][] } }).card.rows[1]).toEqual([
        '{d.orders[i].date}',
        '{d.orders[i].sum:formatC(2)}',
      ]);
    });

    it('propose_table: заголовок с «=» — formulas are not allowed; формат со скобками — ошибка', async () => {
      const { tools } = setupSheet(true);
      const t = errorText(
        await tools.run('propose_table', {
          key: 'orders',
          columns: [{ header: '=SUM(B2:B9)', column: 'sum' }],
          explanation: '',
        }),
      );
      expect(t).toContain('formulas are not allowed');
      expect(
        errorText(
          await tools.run('propose_table', {
            key: 'orders',
            columns: [{ header: 'Имя', column: 'name', format: 'x}{d.secret' }],
            explanation: '',
          }),
        ),
      ).toContain('invalid format');
      // Без листа «=» в заголовке документа — обычный текст.
      expect(
        await setupSheet().tools.run('propose_table', {
          key: 'orders',
          columns: [{ header: '=SUM(B2:B9)', column: 'sum' }],
          explanation: '',
        }),
      ).toHaveProperty('card');
    });

    it('propose_tags: строка с «=» — formulas are not allowed только в листе', async () => {
      const text = 'Итого:\n=SUM(B2:B9)';
      expect(
        errorText(await setupSheet(true).tools.run('propose_tags', { text, explanation: '' })),
      ).toContain('formulas are not allowed');
      expect(
        await setupSheet().tools.run('propose_tags', { text, explanation: '' }),
      ).toHaveProperty('card');
      expect(
        await setupSheet(true).tools.run('propose_tags', {
          text: 'Дата: {d.orders[i].date}\nа = б',
          explanation: '',
        }),
      ).toHaveProperty('card');
    });
  });

  it('ошибка эндпоинта схемы — безопасный текст (errorOf)', async () => {
    const { tools } = setup({
      [`/api/templates/${TID}/schema/tables`]: {
        status: 502,
        body: { error: { code: 'DATASOURCE_UNAVAILABLE', message: 'host db-secret:5432' } },
      },
    });
    const r = await tools.run('list_tables', {});
    expect(JSON.stringify(r)).not.toContain('db-secret');
  });

  it('неизвестный инструмент — ошибка модели', async () => {
    expect(await setup().tools.run('toString', {})).toEqual({
      result: { error: 'unknown tool: toString' },
    });
  });
});

describe('mergeTools', () => {
  const set = (name: string): AgentTools => ({
    specs: [{ type: 'function', function: { name, description: '', parameters: {} } }],
    run: vi.fn(async () => ({ result: name })),
  });

  it('спецификации подряд, вызов — владельцу инструмента; неизвестный — первому набору', async () => {
    const a = set('a');
    const b = set('b');
    const m = mergeTools(a, b);
    expect(m.specs.map((s) => s.function.name)).toEqual(['a', 'b']);
    expect(await m.run('b', {})).toEqual({ result: 'b' });
    expect(b.run).toHaveBeenCalledWith('b', {});
    await m.run('zzz', {});
    expect(a.run).toHaveBeenCalledWith('zzz', {});
  });
});
