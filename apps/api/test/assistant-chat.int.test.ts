import type { TemplateParam } from '@carbone-reports/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CarboneRenderer } from '../src/deps';
import { fakeLlm } from './fake-llm';
import {
  createSourceDatabase,
  createTestApp,
  loginAs,
  openTemplate,
  type TestApp,
} from './helpers';

// POST /api/assistant/chat (§50.3) против поддельного OpenAI: цикл, инструменты от имени
// пользователя, граница данных (§50.1), ошибки провайдера и лимиты.

let t: TestApp;
let admin: string;
let user: string;
let tplA: string;
let tplB: string;
let dsId: string;

const carbone: CarboneRenderer = {
  async render(_tpl, data) {
    return Buffer.from(JSON.stringify(data));
  },
};

const COMPANY_SQL = 'select id as value, name as label from company order by id';

const param = (over: Partial<TemplateParam> & Pick<TemplateParam, 'name'>): TemplateParam => ({
  label: over.name,
  type: 'query',
  required: false,
  defaultValue: null,
  options: null,
  sql: null,
  datasourceId: (over.type ?? 'query') === 'query' ? dsId : undefined,
  multiple: false,
  ...over,
});

/** Шаблон с заданным названием и параметрами; open — доступен всем пользователям. */
async function createTpl(
  name: string,
  dsId: string,
  params: TemplateParam[],
  open: boolean,
): Promise<string> {
  const r = await t.app.inject({
    method: 'POST',
    url: '/api/templates',
    headers: { cookie: admin },
    payload: { name, datasourceId: dsId, blank: 'docx' },
  });
  expect(r.statusCode, r.body).toBe(201);
  const id = r.json().id as string;
  if (open) await openTemplate(t, id);
  const p = await t.app.inject({
    method: 'PUT',
    url: `/api/templates/${id}/params`,
    headers: { cookie: admin },
    payload: params,
  });
  expect(p.statusCode, p.body).toBe(200);
  return id;
}

const chat = (cookie: string, messages = [{ role: 'user', content: 'счёт для Лютика' }]) =>
  t.app.inject({
    method: 'POST',
    url: '/api/assistant/chat',
    headers: { cookie },
    payload: { messages, page: { path: '/reports' } },
  });

async function enable(url: string) {
  const r = await t.app.inject({
    method: 'PUT',
    url: '/api/admin/assistant',
    headers: { cookie: admin },
    payload: { enabled: true, baseUrl: url, model: 'm', apiKey: 'k', extraInstructions: '' },
  });
  expect(r.statusCode, r.body).toBe(204);
}

const toolCall = (name: string, args: object) => ({
  content: null,
  tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

/** Последнее сообщение запроса к модели — результат последнего инструмента. */
const lastMessage = (body: { messages: unknown[] }) => JSON.stringify(body.messages.at(-1));

beforeAll(async () => {
  t = await createTestApp({ carbone });
  admin = (await loginAs(t, 'admin')).cookie;
  user = (await loginAs(t, 'user')).cookie;
  const src = await createSourceDatabase(`
    create table company(id int, name text);
    insert into company values (1, 'ООО Ромашка'), (2, 'АО Лютик');
  `);
  const ds = await t.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie: admin },
    payload: { name: 'firms', ...src, sslMode: 'disable' },
  });
  expect(ds.statusCode, ds.body).toBe(201);
  dsId = ds.json().id as string;
  tplA = await createTpl(
    'Счёт',
    dsId,
    [
      param({ name: 'company', required: true, sql: COMPANY_SQL }),
      param({ name: 'paid', type: 'boolean' }),
    ],
    true,
  );
  tplB = await createTpl('Зарплаты', dsId, [param({ name: 'company', sql: COMPANY_SQL })], false);
  // Шаблон B действительно закрыт для пользователя — иначе сценарии ниже ничего не проверяют.
  const b = await t.app.inject({
    method: 'GET',
    url: `/api/templates/${tplB}`,
    headers: { cookie: user },
  });
  expect([403, 404]).toContain(b.statusCode);
});
afterAll(() => t.close());

describe('POST /api/assistant/chat', () => {
  it('выключен — 404', async () => {
    expect((await chat(user)).statusCode).toBe(404);
  });

  it('полный сценарий: список → форма → значения → карточка с подписями', async () => {
    const seen: string[] = [];
    let step = 0;
    const llm = await fakeLlm((body) => {
      seen.push(lastMessage(body));
      const steps = [
        // Без поиска: шаблон B отсекается правами, а не фильтром.
        toolCall('list_reports', {}),
        toolCall('get_report_form', { reportId: tplA }),
        toolCall('find_param_values', { reportId: tplA, param: 'company', search: 'лютик' }),
        toolCall('propose_run', { reportId: tplA, params: { company: 2, paid: true } }),
        { content: 'Готово' },
      ];
      return { message: steps[step++] ?? { content: 'конец' } };
    });
    await enable(llm.url);
    const r = await chat(user);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().cards[0]).toMatchObject({
      type: 'run',
      reportId: tplA,
      reportName: 'Счёт',
      params: { company: 2, paid: true },
      display: [
        { label: 'company', value: 'АО Лютик' },
        { label: 'paid', value: 'да' },
      ],
    });
    // Модель получила список, форму и найденное значение…
    expect(seen[1]).toContain('Счёт');
    expect(seen[2]).toContain('find_param_values');
    expect(seen[3]).toContain('АО Лютик');
    expect(seen[3]).not.toContain('Ромашка');
    // …но не SQL и не шаблон B.
    const all = seen.join('\n');
    expect(all).not.toContain('select id as value');
    expect(all).not.toContain('Зарплаты');
    expect(llm.auth.every((a) => a === 'Bearer k')).toBe(true);
    await llm.close();
  });

  it('шаблон без доступа: форма и карточка — ошибка, а не данные', async () => {
    let step = 0;
    const toolResults: string[] = [];
    const llm = await fakeLlm((body) => {
      toolResults.push(lastMessage(body));
      const steps = [
        toolCall('get_report_form', { reportId: tplB }),
        toolCall('propose_run', { reportId: tplB, params: {} }),
      ];
      return { message: steps[step++] ?? { content: 'нет доступа' } };
    });
    await enable(llm.url);
    const r = await chat(user);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ reply: 'нет доступа', cards: [] });
    expect(toolResults[1]).toContain('error');
    expect(toolResults[2]).toContain('error');
    expect(toolResults.join('\n')).not.toContain('Зарплаты');
    await llm.close();
  });

  it('ошибка SQL списка значений: модель получает общий текст без имён столбцов', async () => {
    const tplC = await createTpl(
      'Сломанный',
      dsId,
      [
        param({
          name: 'company',
          sql: 'select secret_col_xyz as value, name as label from company',
        }),
      ],
      true,
    );
    let step = 0;
    const toolResults: string[] = [];
    const llm = await fakeLlm((body) => {
      toolResults.push(lastMessage(body));
      const steps = [toolCall('find_param_values', { reportId: tplC, param: 'company' })];
      return { message: steps[step++] ?? { content: 'не получилось' } };
    });
    await enable(llm.url);
    const r = await chat(user);
    expect(r.statusCode, r.body).toBe(200);
    expect(toolResults[1]).toContain('error');
    expect(toolResults[1]).toContain('parameter values unavailable');
    expect(toolResults.join('\n')).not.toContain('secret_col_xyz');
    await llm.close();
  });

  it('неверные параметры, объект в значении, неизвестный инструмент — ошибка модели, затем вопрос', async () => {
    let step = 0;
    const toolResults: string[] = [];
    const llm = await fakeLlm((body) => {
      toolResults.push(lastMessage(body));
      const steps = [
        toolCall('propose_run', { reportId: tplA, params: { company: 999 } }),
        toolCall('propose_run', { reportId: tplA, params: { company: { x: 1 } } }),
        toolCall('nonexistent_tool', {}),
        toolCall('toString', {}),
      ];
      return { message: steps[step++] ?? { content: 'Какая компания?' } };
    });
    await enable(llm.url);
    const r = await chat(user);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ reply: 'Какая компания?', cards: [] });
    expect(toolResults).toHaveLength(5);
    for (const res of toolResults.slice(1)) expect(res).toContain('error');
    expect(toolResults[2]).toContain('invalid params');
    expect(toolResults[3]).toContain('unknown tool: nonexistent_tool');
    expect(toolResults[4]).toContain('unknown tool: toString');
    await llm.close();
  });

  it('ошибка провайдера: 502 с кодом и текстом, без ключа в ответе', async () => {
    const llm = await fakeLlm(() => ({ status: 401 }));
    await enable(llm.url);
    const r = await chat(user);
    expect(r.statusCode).toBe(502);
    expect(r.json().error.code).toBe('ASSISTANT_AUTH');
    expect(r.json().error.message).toBeTruthy();
    expect(r.body).not.toContain('Bearer');
    await llm.close();
  });

  it('модель зациклилась — 422 ASSISTANT_LIMIT', async () => {
    const llm = await fakeLlm(() => ({ message: toolCall('list_reports', {}) }));
    await enable(llm.url);
    const r = await chat(user);
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('ASSISTANT_LIMIT');
    await llm.close();
  });

  it('не больше 20 запросов в минуту на пользователя', async () => {
    const r0 = await t.app.inject({
      method: 'PUT',
      url: '/api/admin/assistant',
      headers: { cookie: admin },
      payload: {
        enabled: false,
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'm',
        extraInstructions: '',
      },
    });
    expect(r0.statusCode, r0.body).toBe(204);
    const fresh = (await loginAs(t, 'user')).cookie;
    for (let i = 0; i < 20; i++) expect((await chat(fresh)).statusCode).toBe(404);
    const over = await chat(fresh);
    expect(over.statusCode, over.body).toBe(429);
    expect(over.json().error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(over.json().error.message).toContain('ассистент');
    // Счётчик — свой у каждого пользователя.
    expect((await chat((await loginAs(t, 'user')).cookie)).statusCode).toBe(404);
  });

  it('без входа — 401', async () => {
    expect((await chat('')).statusCode).toBe(401);
  });
});

describe('авторский режим (§51.3)', () => {
  const chatAt = (cookie: string, page: object) =>
    t.app.inject({
      method: 'POST',
      url: '/api/assistant/chat',
      headers: { cookie },
      payload: { messages: [{ role: 'user', content: 'добавь компанию' }], page },
    });
  const COMPANY_Q = 'select id, name from company where id = :companyId';

  it('автор: схема → проверка → две карточки; строки данных не уходят в модель', async () => {
    const sent: string[] = [];
    let step = 0;
    const llm = await fakeLlm((body) => {
      sent.push(JSON.stringify(body.messages));
      const steps = [
        toolCall('list_tables', {}),
        toolCall('describe_table', { name: 'company' }),
        toolCall('check_sql', { sql: COMPANY_Q }),
        {
          content: null,
          tool_calls: [
            {
              id: 'q',
              type: 'function',
              function: {
                name: 'propose_query',
                arguments: JSON.stringify({ key: 'company', mode: 'single', sql: COMPANY_Q }),
              },
            },
            {
              id: 'p',
              type: 'function',
              function: {
                name: 'propose_param',
                arguments: JSON.stringify({
                  // Как у строгих моделей: только обязательные поля и пустая строка.
                  param: { name: 'companyId', label: 'Компания', type: 'number', sql: '' },
                }),
              },
            },
          ],
        },
      ];
      return { message: steps[step++] ?? { content: 'Готово' } };
    });
    await enable(llm.url);
    const r = await chatAt(admin, {
      path: `/admin/templates/${tplA}`,
      templateId: tplA,
      editor: { datasourceId: dsId, queries: [], params: [] },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().cards.map((c: { type: string }) => c.type)).toEqual(['query', 'param']);
    expect(r.json().cards[0]).toMatchObject({
      templateId: tplA,
      templateName: 'Счёт',
      key: 'company',
      mode: 'single',
      datasourceId: dsId,
    });
    expect(r.json().cards[1]).toMatchObject({
      templateName: 'Счёт',
      param: { name: 'companyId', required: false, sql: null, defaultValue: null },
    });
    expect(r.json().cards[0].check).toEqual({
      ok: true,
      columns: [
        { name: 'id', type: 'integer' },
        { name: 'name', type: 'text' },
      ],
    });
    const all = sent.join('\n');
    expect(all).toContain('«Счёт»'); // авторский раздел промпта
    expect(all).toContain('company'); // схема дошла до модели
    expect(all).not.toContain('Ромашка'); // строки company не уходят
    expect(all).not.toContain('Лютик');
    await llm.close();
  });

  it('без editor: get_template_design — сохранённые параметры шаблона', async () => {
    const results: string[] = [];
    let step = 0;
    const llm = await fakeLlm((body) => {
      results.push(lastMessage(body));
      const steps = [toolCall('get_template_design', {})];
      return { message: steps[step++] ?? { content: 'ok' } };
    });
    await enable(llm.url);
    const r = await chatAt(admin, { path: `/admin/templates/${tplA}`, templateId: tplA });
    expect(r.statusCode, r.body).toBe(200);
    expect(results[1]).toContain('paid');
    expect(results[1]).toContain('d.params.<name>');
    await llm.close();
  });

  it('без права правки: авторских инструментов нет, editor не в промпте', async () => {
    let tools: string[] = [];
    let system = '';
    const llm = await fakeLlm((body) => {
      tools = ((body.tools ?? []) as { function: { name: string } }[]).map((x) => x.function.name);
      system = JSON.stringify(body.messages[0]);
      return { message: { content: 'ok' } };
    });
    await enable(llm.url);
    const r = await chatAt(user, {
      path: `/admin/templates/${tplA}`,
      templateId: tplA,
      editor: {
        datasourceId: dsId,
        queries: [{ key: 'secret_q', mode: 'list', sql: 'select 1', datasourceId: dsId }],
        params: [],
      },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(tools).toContain('list_reports');
    expect(tools).not.toContain('list_tables');
    expect(tools).not.toContain('get_template_design');
    expect(system).not.toContain('secret_q');
    expect(system).not.toContain('check_sql');
    await llm.close();
  });

  it('несуществующий или неверный templateId — обычный режим без сбоя', async () => {
    let tools: string[] = [];
    const llm = await fakeLlm((body) => {
      tools = ((body.tools ?? []) as { function: { name: string } }[]).map((x) => x.function.name);
      return { message: { content: 'ok' } };
    });
    await enable(llm.url);
    for (const templateId of ['0b6a4c1e-5f2d-4e8a-9c3b-7d1e2f3a4b5c', 'not-a-uuid']) {
      const r = await chatAt(admin, { path: '/admin/templates/x', templateId });
      expect(r.statusCode, r.body).toBe(200);
      expect(tools).not.toContain('list_tables');
    }
    await llm.close();
  });
});

describe('формирование в документе (§52.3)', () => {
  const snapshot = {
    blocks: [{ type: 'p', text: 'Счёт для ООО Ромашка', area: 'body' }],
    truncated: false,
  };
  const editor = () => ({
    datasourceId: dsId,
    queries: [
      { key: 'company', mode: 'single', sql: 'select id, name from company', datasourceId: dsId },
    ],
    params: [],
    document: snapshot,
    documentAutomation: true,
  });
  /** Инструменты и весь запрос к модели; результат get_document — если модель его вызвала. */
  async function ask(templateId: string, ed: object, probe: boolean) {
    let tools: string[] = [];
    const bodies: string[] = [];
    let step = 0;
    const llm = await fakeLlm((body) => {
      tools = ((body.tools ?? []) as { function: { name: string } }[]).map((x) => x.function.name);
      bodies.push(JSON.stringify(body));
      const steps = tools.includes('get_document') ? [toolCall('get_document', {})] : [];
      return { message: steps[step++] ?? { content: 'ok' } };
    });
    await enable(llm.url);
    const orig = t.deps.documentAutomation;
    t.deps.documentAutomation = async () => probe;
    try {
      const r = await t.app.inject({
        method: 'POST',
        url: '/api/assistant/chat',
        headers: { cookie: admin },
        payload: {
          messages: [{ role: 'user', content: 'сделай шаблон' }],
          page: { path: `/admin/templates/${templateId}`, templateId, editor: ed },
        },
      });
      expect(r.statusCode, r.body).toBe(200);
    } finally {
      t.deps.documentAutomation = orig;
      await llm.close();
    }
    return { tools, all: bodies.join('\n') };
  }

  it('docx, флаг браузера и проверка сервера — инструменты и промпт этапа 3, снимок модели', async () => {
    const { tools, all } = await ask(tplA, editor(), true);
    expect(tools).toEqual(
      expect.arrayContaining(['get_document', 'propose_document', 'propose_replacements']),
    );
    expect(all).toContain('get_document returns its text');
    expect(all).toContain('Счёт для ООО Ромашка'); // результат get_document
  });

  it('проверка сервера «нет» или нет флага браузера — этапа 3 нет нигде', async () => {
    const { documentAutomation: _, ...noFlag } = editor();
    for (const [ed, probe] of [
      [editor(), false],
      [noFlag, true],
    ] as const) {
      const { tools, all } = await ask(tplA, ed, probe);
      expect(tools).toContain('propose_tags');
      expect(tools).not.toContain('get_document');
      expect(all).not.toContain('propose_document');
      expect(all).not.toContain('propose_replacements');
    }
  });

  it('xlsx — инструментов этапа 3 нет', async () => {
    const x = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'Таблица', datasourceId: dsId, blank: 'xlsx' },
    });
    expect(x.statusCode, x.body).toBe(201);
    const { tools, all } = await ask(x.json().id as string, editor(), true);
    expect(tools).toContain('propose_tags');
    expect(tools).not.toContain('get_document');
    expect(all).not.toContain('propose_document');
  });
});

describe('формирование в таблице (§53.2)', () => {
  const sheet = {
    name: 'Лист1',
    cells: [{ ref: 'A1', text: 'Реестр заказов' }],
    usedRange: 'A1',
    active: 'A1',
    truncated: false,
  };
  const editor = () => ({
    datasourceId: dsId,
    queries: [
      { key: 'company', mode: 'single', sql: 'select id, name from company', datasourceId: dsId },
    ],
    params: [],
    sheet,
    documentAutomation: true,
  });
  let xlsx: string;
  // Свой администратор: лимит 20 запросов в минуту считается на пользователя.
  let cookie: string;

  beforeAll(async () => {
    cookie = (await loginAs(t, 'admin')).cookie;
    const x = await t.app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: admin },
      payload: { name: 'Реестр', datasourceId: dsId, blank: 'xlsx' },
    });
    expect(x.statusCode, x.body).toBe(201);
    xlsx = x.json().id as string;
  });

  /** Инструменты и весь запрос к модели; результат get_sheet — если модель его вызвала. */
  async function ask(templateId: string, ed: object, probe: boolean) {
    let tools: string[] = [];
    const bodies: string[] = [];
    let step = 0;
    const llm = await fakeLlm((body) => {
      tools = ((body.tools ?? []) as { function: { name: string } }[]).map((x) => x.function.name);
      bodies.push(JSON.stringify(body));
      const steps = tools.includes('get_sheet') ? [toolCall('get_sheet', {})] : [];
      return { message: steps[step++] ?? { content: 'ok' } };
    });
    await enable(llm.url);
    const orig = t.deps.documentAutomation;
    t.deps.documentAutomation = async () => probe;
    try {
      const r = await t.app.inject({
        method: 'POST',
        url: '/api/assistant/chat',
        headers: { cookie },
        payload: {
          messages: [{ role: 'user', content: 'сделай реестр' }],
          page: { path: `/admin/templates/${templateId}`, templateId, editor: ed },
        },
      });
      expect(r.statusCode, r.body).toBe(200);
    } finally {
      t.deps.documentAutomation = orig;
      await llm.close();
    }
    return { tools, all: bodies.join('\n') };
  }

  it('xlsx, флаг браузера, снимок листа и проверка сервера — инструменты и промпт этапа 4', async () => {
    const { tools, all } = await ask(xlsx, editor(), true);
    expect(tools).toEqual(expect.arrayContaining(['get_sheet', 'propose_sheet', 'propose_table']));
    expect(tools).not.toContain('get_document');
    expect(all).toContain('get_sheet returns the text');
    expect(all).toContain('Реестр заказов'); // результат get_sheet
  });

  it('docx с тем же телом — инструментов этапа 4 нет', async () => {
    const { tools, all } = await ask(tplA, editor(), true);
    expect(tools).toContain('propose_tags');
    expect(tools).not.toContain('get_sheet');
    expect(all).not.toContain('propose_sheet');
  });

  it('проверка сервера «нет», нет флага браузера или снимка — этапа 4 нет нигде', async () => {
    const { documentAutomation: _, ...noFlag } = editor();
    const { sheet: __, ...noSheet } = editor();
    for (const [ed, probe] of [
      [editor(), false],
      [noFlag, true],
      [noSheet, true],
    ] as const) {
      const { tools, all } = await ask(xlsx, ed, probe);
      expect(tools).toContain('propose_tags');
      expect(tools).not.toContain('get_sheet');
      expect(all).not.toContain('get_sheet');
      expect(all).not.toContain('propose_sheet');
    }
  });

  it('sheet и document вместе — 400', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: '/api/assistant/chat',
      headers: { cookie },
      payload: {
        messages: [{ role: 'user', content: 'x' }],
        page: {
          path: `/admin/templates/${xlsx}`,
          templateId: xlsx,
          editor: { ...editor(), document: { blocks: [], truncated: false } },
        },
      },
    });
    expect(r.statusCode, r.body).toBe(400);
  });
});
