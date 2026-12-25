import { RUNS_PAGE_SIZE } from '@carbone-reports/shared';
import { desc, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { AppError } from '../src/lib/errors';
import { reportRuns, templates, users } from '../src/db/schema';
import type { CarboneRenderer, RenderOptions } from '../src/deps';
import { MIME } from '../src/lib/http';
import { createEmbeddedRenderer } from '../src/modules/render/renderer';
import { TemplateRenderError } from '../src/modules/render/pool';
import {
  createSourceDatabase,
  createTemplate,
  createTestApp,
  loginAs,
  type TestApp,
} from './helpers';

let t: TestApp;
let admin: string;
let userA: string;
let userB: string;
let dsId: string;
let tplId: string;
let carboneFails = false;
let carboneCommunity = false;
/** Поток встроенного рендерера отвечает ошибкой метки с Source (R1 плана 2.4.0). */
let carboneTemplate = false;
/** Встроенный рендерер с поддельным пулом для отдельного теста (читает файл шаблона из хранилища сам). */
let liveCarbone: CarboneRenderer | null = null;

const COMMUNITY_MESSAGE =
  'в шаблоне используется html — недоступно в бесплатной версии Carbone, см. «Справка по шаблонам»';

const noConvert = async (): Promise<Buffer> => {
  throw new Error('конвертация не ожидается');
};

/** Встроенный рендерер, поток которого отвечает ошибкой Carbone (как в матрице). */
const failingCarbone = (message: string) =>
  createEmbeddedRenderer({
    pool: {
      run: async () => {
        throw new TemplateRenderError(message);
      },
    },
    handoff: t.deps.renderFiles,
    convert: noConvert,
    selfUrl: 'http://api:3000',
    imageUrlAllowlist: [],
    imageUrlTimeoutMs: 5000,
  });
const communityCarbone = () =>
  failingCarbone(
    'Formatter "html" is disabled in the Community Edition. Source: "{d.orders[].note:html}"',
  );
const TEMPLATE_CARBONE_ERROR =
  'загрузка изображений по адресу выключена (IMAGE_URL_ALLOWLIST) Source: "{d.logo}"';
const TEMPLATE_MESSAGE = `ошибка шаблона: ${TEMPLATE_CARBONE_ERROR}`;

/** Опции каждого вызова Carbone — язык и регион отчёта (§45.3). */
const seenOpts: RenderOptions[] = [];

// Поддельный Carbone возвращает JSON того, что ему передали.
const carbone: CarboneRenderer = {
  async render(tpl, data, opts) {
    seenOpts.push(opts);
    if (carboneFails)
      throw new AppError('CARBONE_ERROR', 502, {
        key: 'render.generationError',
        params: { message: 'boom' },
      });
    if (carboneCommunity) return communityCarbone().render(tpl, data, opts);
    if (carboneTemplate) return failingCarbone(TEMPLATE_CARBONE_ERROR).render(tpl, data, opts);
    if (liveCarbone) return liveCarbone.render(tpl, data, opts);
    return Buffer.from(
      JSON.stringify({
        version: tpl.version,
        data,
        convertTo: opts.convertTo,
        lang: opts.lang,
        tz: opts.timezone,
      }),
    );
  },
};

const render = (cookie: string, id: string, payload: object) =>
  t.app.inject({ method: 'POST', url: `/api/reports/${id}/render`, headers: { cookie }, payload });

beforeAll(async () => {
  t = await createTestApp({ carbone });
  admin = (await loginAs(t, 'admin')).cookie;
  userA = (await loginAs(t, 'user')).cookie;
  userB = (await loginAs(t, 'user')).cookie;
  const src = await createSourceDatabase(`
    create table orders(id int, total numeric, created date);
    insert into orders values (1, 100, '2026-01-10'), (2, 250.5, '2026-02-10');
    create table company(name text); insert into company values ('ООО Ромашка');
  `);
  const ds = await t.app.inject({
    method: 'POST',
    url: '/api/datasources',
    headers: { cookie: admin },
    payload: { name: 'src', ...src, sslMode: 'disable' },
  });
  dsId = ds.json().id;
  tplId = await createTemplate(t, admin, dsId, {
    public: true,
    queries: [
      {
        key: 'orders',
        mode: 'list',
        sql: 'select id, total from orders where created >= :from order by id',
        datasourceId: dsId,
      },
      { key: 'company', mode: 'single', sql: 'select name from company', datasourceId: dsId },
    ],
    params: [
      {
        name: 'from',
        label: 'С даты',
        type: 'date',
        required: true,
        defaultValue: null,
        options: null,
        sql: null,
        multiple: false,
      },
    ],
  });
});
afterAll(() => t.close());

describe('генерация', () => {
  it('user генерирует отчёт; данные собраны из SQL и параметров; файл скачивается', async () => {
    const r = await render(userA, tplId, { params: { from: '2026-02-01' }, format: 'pdf' });
    expect(r.statusCode).toBe(201);
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${r.json().runId}/file`,
      headers: { cookie: userA },
    });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(JSON.parse(file.body)).toEqual({
      version: 1,
      data: {
        orders: [{ id: 2, total: 250.5 }],
        company: { name: 'ООО Ромашка' },
        params: { from: '2026-02-01' },
      },
      convertTo: 'pdf',
      lang: 'ru',
      tz: 'Europe/Moscow',
    });
  });

  it('inline=1 отдаёт inline для предпросмотра PDF', async () => {
    const r = await render(userA, tplId, { params: { from: '2026-01-01' }, format: 'pdf' });
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${r.json().runId}/file?inline=1`,
      headers: { cookie: userA },
    });
    expect(file.headers['content-disposition']).toMatch(/^inline;/);
  });

  it('неверные параметры → 400 с полями и без записи в историю', async () => {
    const before = await t.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { cookie: admin },
    });
    const r = await render(userA, tplId, { params: {}, format: 'pdf' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.fields).toEqual({ from: 'обязательный параметр' });
    const after = await t.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { cookie: admin },
    });
    expect(after.json().total).toBe(before.json().total);
  });

  it('format в теле игнорируется: 201, файл по умолчанию — PDF', async () => {
    const r = await render(userA, tplId, { params: { from: '2026-01-01' }, format: 'xlsx' });
    expect(r.statusCode).toBe(201);
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${r.json().runId}/file`,
      headers: { cookie: userA },
    });
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(JSON.parse(file.body).convertTo).toBe('pdf');
  });

  it('ошибка Carbone → 502 и запись со status=error', async () => {
    carboneFails = true;
    const r = await render(userA, tplId, { params: { from: '2026-01-01' }, format: 'pdf' });
    carboneFails = false;
    expect(r.statusCode).toBe(502);
    const runs = await t.app.inject({
      method: 'GET',
      url: '/api/runs?status=error',
      headers: { cookie: userA },
    });
    expect(runs.json().items[0]).toMatchObject({
      status: 'error',
      error: 'ошибка генерации: boom',
      fileAvailable: false,
    });
  });

  it('форматтер недоступен в Community → 400 CARBONE_COMMUNITY и запись со status=error', async () => {
    carboneCommunity = true;
    const r = await render(userA, tplId, { params: { from: '2026-01-01' }, format: 'pdf' }).finally(
      () => {
        carboneCommunity = false;
      },
    );
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toEqual({ code: 'CARBONE_COMMUNITY', message: COMMUNITY_MESSAGE });
    const runs = await t.app.inject({
      method: 'GET',
      url: '/api/runs?status=error',
      headers: { cookie: userA },
    });
    expect(runs.json().items[0]).toMatchObject({
      status: 'error',
      error: COMMUNITY_MESSAGE,
      fileAvailable: false,
    });
  });

  it('ошибка метки (Source) → 400 CARBONE_TEMPLATE и запись со status=error (R1)', async () => {
    carboneTemplate = true;
    const r = await render(userA, tplId, { params: { from: '2026-01-01' }, format: 'pdf' }).finally(
      () => {
        carboneTemplate = false;
      },
    );
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toEqual({ code: 'CARBONE_TEMPLATE', message: TEMPLATE_MESSAGE });
    const runs = await t.app.inject({
      method: 'GET',
      url: '/api/runs?status=error',
      headers: { cookie: userA },
    });
    expect(runs.json().items[0]).toMatchObject({
      status: 'error',
      error: TEMPLATE_MESSAGE,
      fileAvailable: false,
    });
  });

  it('ошибка SQL → 400 и запись со status=error', async () => {
    const bad = await createTemplate(t, admin, dsId, {
      public: true,
      queries: [{ key: 'x', mode: 'list', sql: 'select nope from orders', datasourceId: dsId }],
    });
    const r = await render(userA, bad, { params: {}, format: 'pdf' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toMatch(/^запрос "x": /);
    const runs = await t.app.inject({
      method: 'GET',
      url: '/api/runs?status=error',
      headers: { cookie: userA },
    });
    const row = runs
      .json()
      .items.find((x: { error: string }) => x.error.startsWith('запрос "x": '));
    expect(row).toBeDefined();
    expect(row.error).not.toMatch(/\n/);
  });

  it('шаблон без запросов генерируется только с params', async () => {
    const empty = await createTemplate(t, admin, dsId, { public: true });
    const r = await render(userA, empty, { params: {}, format: 'pdf' });
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${r.json().runId}/file`,
      headers: { cookie: userA },
    });
    expect(JSON.parse(file.body).data).toEqual({ params: {} });
  });
});

describe('история', () => {
  it('пагинация: страница по RUNS_PAGE_SIZE, total, вторая страница, порядок от новых к старым', async () => {
    const u = await loginAs(t, 'user');
    for (let i = 0; i < RUNS_PAGE_SIZE + 3; i++) {
      const r = await render(u.cookie, tplId, { params: { from: '2026-01-01' }, format: 'pdf' });
      expect(r.statusCode).toBe(201);
    }
    const p1 = (
      await t.app.inject({ method: 'GET', url: '/api/runs?page=1', headers: { cookie: u.cookie } })
    ).json();
    const p2 = (
      await t.app.inject({ method: 'GET', url: '/api/runs?page=2', headers: { cookie: u.cookie } })
    ).json();
    expect(p1.total).toBe(RUNS_PAGE_SIZE + 3);
    expect(p1.items).toHaveLength(RUNS_PAGE_SIZE);
    expect(p2.items).toHaveLength(3);
    const ids = [...p1.items, ...p2.items].map((x: { id: string }) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    const times = [...p1.items, ...p2.items].map((x: { createdAt: string }) =>
      Date.parse(x.createdAt),
    );
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  it('page=0 и нечисловая страница → 400', async () => {
    const u = await loginAs(t, 'user');
    for (const q of ['page=0', 'page=abc']) {
      const r = await t.app.inject({
        method: 'GET',
        url: `/api/runs?${q}`,
        headers: { cookie: u.cookie },
      });
      expect(r.statusCode).toBe(400);
    }
  });

  it('файл отчёта удалён с диска → 410', async () => {
    const r = await render(userA, tplId, { params: { from: '2026-01-01' }, format: 'pdf' });
    const runId = r.json().runId;
    await t.deps.storage.remove(`reports/${runId}`);
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/file`,
      headers: { cookie: userA },
    });
    expect(file.statusCode).toBe(410);
  });

  it('user видит только свои запуски и не может скачать чужой файл', async () => {
    const r = await render(userB, tplId, { params: { from: '2026-01-01' }, format: 'pdf' });
    const runId = r.json().runId;
    const listA = await t.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { cookie: userA },
    });
    expect(listA.json().items.some((x: { id: string }) => x.id === runId)).toBe(false);
    const steal = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/file`,
      headers: { cookie: userA },
    });
    expect(steal.statusCode).toBe(404);
    const asAdmin = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/file`,
      headers: { cookie: admin },
    });
    expect(asAdmin.statusCode).toBe(200);
  });

  it('user не может подсмотреть чужие запуски через ?userId', async () => {
    const rb = await render(userB, tplId, { params: { from: '2026-01-01' }, format: 'pdf' });
    const ra = await render(userA, tplId, { params: { from: '2026-01-01' }, format: 'pdf' });
    const listB = await t.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { cookie: userB },
    });
    const otherUserId = listB.json().items[0].userId;
    const listA = await t.app.inject({
      method: 'GET',
      url: `/api/runs?userId=${otherUserId}`,
      headers: { cookie: userA },
    });
    const ids = listA.json().items.map((x: { id: string }) => x.id);
    expect(ids).toContain(ra.json().runId);
    expect(ids).not.toContain(rb.json().runId);
    expect(listA.json().items.every((x: { userId: string }) => x.userId !== otherUserId)).toBe(
      true,
    );
  });

  it('admin фильтрует по пользователю; в записи есть логин и название шаблона', async () => {
    const listB = await t.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { cookie: userB },
    });
    const uid = listB.json().items[0].userId;
    const r = await t.app.inject({
      method: 'GET',
      url: `/api/runs?userId=${uid}`,
      headers: { cookie: admin },
    });
    expect(r.json().items.every((x: { userId: string }) => x.userId === uid)).toBe(true);
    expect(r.json().items[0]).toMatchObject({
      userLogin: expect.stringMatching(/^user_/),
      templateName: expect.any(String),
    });
  });

  it('после удаления шаблона история остаётся читаемой', async () => {
    const tmp = await createTemplate(t, admin, dsId, { public: true });
    const r = await render(userA, tmp, { params: {}, format: 'pdf' });
    const runId = r.json().runId;
    await t.app.inject({
      method: 'DELETE',
      url: `/api/templates/${tmp}`,
      headers: { cookie: admin },
    });
    const runs = await t.app.inject({
      method: 'GET',
      url: '/api/runs',
      headers: { cookie: userA },
    });
    const run = runs.json().items.find((x: { id: string }) => x.id === runId);
    expect(run).toMatchObject({
      templateId: null,
      templateName: expect.stringMatching(/^Шаблон /),
    });
  });
});

describe('недоступный источник', () => {
  it('502 без details и без сырого текста ошибки сети', async () => {
    const ds = await t.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: admin },
      payload: {
        name: 'dead',
        host: '127.0.0.1',
        port: 1,
        database: 'x',
        username: 'x',
        password: 'x',
        sslMode: 'disable',
      },
    });
    const dead = await createTemplate(t, admin, ds.json().id, {
      public: true,
      queries: [{ key: 'q', mode: 'list', sql: 'select 1 as a', datasourceId: ds.json().id }],
    });
    const r = await render(userA, dead, { params: {}, format: 'pdf' });
    expect(r.statusCode).toBe(502);
    expect(r.json().error.details).toBeUndefined();
    expect(r.body).not.toMatch(/ECONNREFUSED/);
  });
});

describe('инструменты админа', () => {
  it('queries/run выполняет произвольный SQL с параметрами и обрезает до 50 строк', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${tplId}/queries/run`,
      headers: { cookie: admin },
      payload: { sql: 'select g from generate_series(1, :n) g', params: { n: 60 } },
    });
    expect(r.json()).toMatchObject({ columns: ['g'], truncated: true });
    expect(r.json().rows).toHaveLength(50);
  });

  it('queries/run и preview недоступны user', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${tplId}/queries/run`,
      headers: { cookie: userA },
      payload: { sql: 'select 1', params: {} },
    });
    expect(r.statusCode).toBe(403);
  });

  it('preview mode=data возвращает собранный JSON и не пишет историю', async () => {
    const before = (
      await t.app.inject({ method: 'GET', url: '/api/runs', headers: { cookie: admin } })
    ).json().total;
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${tplId}/preview`,
      headers: { cookie: admin },
      payload: { params: { from: '2026-01-01' }, mode: 'data' },
    });
    expect(r.json()).toMatchObject({
      orders: [{ id: 1 }, { id: 2 }],
      company: { name: 'ООО Ромашка' },
    });
    const after = (
      await t.app.inject({ method: 'GET', url: '/api/runs', headers: { cookie: admin } })
    ).json().total;
    expect(after).toBe(before);
  });

  it('preview mode=pdf отдаёт application/pdf inline', async () => {
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/templates/${tplId}/preview`,
      headers: { cookie: admin },
      payload: { params: { from: '2026-01-01' }, mode: 'pdf' },
    });
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['content-disposition']).toMatch(/^inline;/);

    expect(JSON.parse(r.body)).toMatchObject({ convertTo: 'pdf', lang: 'ru' });
  });

  it('preview: форматтер недоступен в Community → 400 CARBONE_COMMUNITY', async () => {
    carboneCommunity = true;
    const r = await t.app
      .inject({
        method: 'POST',
        url: `/api/templates/${tplId}/preview`,
        headers: { cookie: admin },
        payload: { params: { from: '2026-01-01' }, mode: 'pdf' },
      })
      .finally(() => {
        carboneCommunity = false;
      });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toEqual({ code: 'CARBONE_COMMUNITY', message: COMMUNITY_MESSAGE });
  });
});

describe('preview: ошибка метки', () => {
  it('preview: ошибка метки (Source) → 400 CARBONE_TEMPLATE с текстом (R1)', async () => {
    carboneTemplate = true;
    const r = await t.app
      .inject({
        method: 'POST',
        url: `/api/templates/${tplId}/preview`,
        headers: { cookie: admin },
        payload: { params: { from: '2026-01-01' }, mode: 'pdf' },
      })
      .finally(() => {
        carboneTemplate = false;
      });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toEqual({ code: 'CARBONE_TEMPLATE', message: TEMPLATE_MESSAGE });
  });
});

describe('сбой хранилища при чтении шаблона', () => {
  it('preview: не CARBONE_ERROR 502, а 500 INTERNAL с записью в журнал', async () => {
    const run = vi.fn(async () => ({ out: Buffer.from('OUT'), warnings: [] }));
    liveCarbone = createEmbeddedRenderer({
      pool: { run },
      handoff: t.deps.renderFiles,
      convert: noConvert,
      selfUrl: 'http://api:3000',
      imageUrlAllowlist: [],
      imageUrlTimeoutMs: 5000,
    });
    const cause = Object.assign(new Error('S3: socket hang up'), { name: 'TimeoutError' });
    const read = vi.spyOn(t.deps.storage, 'read').mockRejectedValue(cause);
    const logged = vi.spyOn(t.app.log, 'error');
    try {
      const r = await t.app.inject({
        method: 'POST',
        url: `/api/templates/${tplId}/preview`,
        headers: { cookie: admin },
        payload: { params: { from: '2026-01-01' }, mode: 'pdf' },
      });
      expect(r.statusCode).toBe(500);
      expect(r.json().error).toEqual({ code: 'INTERNAL', message: 'внутренняя ошибка сервера' });
      expect(read).toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledWith(cause);
    } finally {
      liveCarbone = null;
      read.mockRestore();
      logged.mockRestore();
    }
  });
});

describe('разовая выдача файла рендера Document Server', () => {
  const get = (url: string) => t.app.inject({ method: 'GET', url });
  const put = () => t.deps.renderFiles.put(Buffer.from('PK-report'), 'docx', Date.now() + 60_000);

  it('отдаёт файл один раз с типом шаблона, повторно — 404', async () => {
    const { id, token } = await put();
    const r = await get(`/internal/render-files/${id}?t=${encodeURIComponent(token)}`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe(MIME.docx);
    expect(r.rawPayload.toString()).toBe('PK-report');
    const again = await get(`/internal/render-files/${id}?t=${encodeURIComponent(token)}`);
    expect(again.statusCode).toBe(404);
    expect(again.json().error.code).toBe('NOT_FOUND');
  });

  it('чужой токен и запрос без токена — 403, файл остаётся', async () => {
    const { id, token } = await put();
    const other = await put();
    const foreign = await get(`/internal/render-files/${id}?t=${encodeURIComponent(other.token)}`);
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.code).toBe('FORBIDDEN');
    const none = await get(`/internal/render-files/${id}`);
    expect(none.statusCode).toBe(403);
    expect(none.json().error.code).toBe('FORBIDDEN');
    const ok = await get(`/internal/render-files/${id}?t=${encodeURIComponent(token)}`);
    expect(ok.statusCode).toBe(200);
    t.deps.renderFiles.remove(other.id);
  });
});

describe('общий срок формирования отчёта', () => {
  const MSG = 'превышено время формирования отчёта';
  let s: TestApp;
  let sAdmin: string;
  let sUser: string;
  let sDs: string;
  let sDbName: string;
  const carboneTimeouts: number[] = [];

  // Поддельный Carbone, который отвечает только через 2 с.
  const slowCarbone: CarboneRenderer = {
    async render(_tpl, _data, opts) {
      carboneTimeouts.push(opts.timeoutMs ?? 0);
      await new Promise((r) => setTimeout(r, 2000));
      return Buffer.from('поздно');
    },
  };

  beforeAll(async () => {
    s = await createTestApp(
      { carbone: slowCarbone },
      { reportTimeoutMs: 800, queryTimeoutMs: 30000 },
    );
    sAdmin = (await loginAs(s, 'admin')).cookie;
    sUser = (await loginAs(s, 'user')).cookie;
    const src = await createSourceDatabase(`
    create table t(id int); insert into t values (1);
    create function sleep_for(s float8) returns void language sql as 'select pg_sleep(s)';
  `);
    sDbName = src.database;
    const ds = await s.app.inject({
      method: 'POST',
      url: '/api/datasources',
      headers: { cookie: sAdmin },
      payload: { name: 'slow', ...src, sslMode: 'disable' },
    });
    sDs = ds.json().id;
  });
  afterAll(() => s.close());

  const renderIn = (id: string) =>
    s.app.inject({
      method: 'POST',
      url: `/api/reports/${id}/render`,
      headers: { cookie: sUser },
      payload: { params: {}, format: 'pdf' },
    });

  const errorRuns = async () =>
    (
      await s.app.inject({
        method: 'GET',
        url: '/api/runs?status=error',
        headers: { cookie: sUser },
      })
    ).json().items as { templateId: string; status: string; error: string }[];

  it('медленный Carbone → 504 до 1,5 с и запуск со status=error', async () => {
    const id = await createTemplate(s, sAdmin, sDs, {
      public: true,
      queries: [{ key: 'q', mode: 'list', sql: 'select id from t', datasourceId: sDs }],
    });
    const started = Date.now();
    const r = await renderIn(id);
    const elapsed = Date.now() - started;
    expect(r.statusCode).toBe(504);
    expect(r.json().error.message).toBe(MSG);
    expect(elapsed).toBeLessThan(1500);
    // Таймаут Carbone ограничен остатком срока.
    expect(carboneTimeouts.at(-1)).toBeGreaterThanOrEqual(1);
    expect(carboneTimeouts.at(-1)).toBeLessThanOrEqual(800);
    const run = (await errorRuns()).find((x) => x.templateId === id);
    expect(run).toMatchObject({ status: 'error', error: MSG });
  });

  it('медленный SQL (sleep_for(2), QUERY_TIMEOUT_MS=30000) → 504 до 1,5 с и запуск со status=error', async () => {
    const id = await createTemplate(s, sAdmin, sDs, {
      public: true,
      queries: [{ key: 'slow', mode: 'list', sql: 'select sleep_for(2)', datasourceId: sDs }],
    });
    const started = Date.now();
    const r = await renderIn(id);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(r.statusCode).toBe(504);
    expect(r.json().error.message).toBe(MSG);
    const run = (await errorRuns()).find((x) => x.templateId === id);
    expect(run).toMatchObject({ status: 'error', error: MSG });
  });

  it('медленный SQL в варианте параметра → 504 до 1,5 с', async () => {
    const id = await createTemplate(s, sAdmin, sDs, {
      public: true,
      params: [
        {
          name: 'p',
          label: 'P',
          type: 'query',
          required: true,
          defaultValue: null,
          options: null,
          sql: 'select 1 as value, sleep_for(2)::text as label',
          multiple: false,
        },
      ],
    });
    const started = Date.now();
    const r = await s.app.inject({
      method: 'POST',
      url: `/api/reports/${id}/render`,
      headers: { cookie: sUser },
      payload: { params: { p: 1 }, format: 'pdf' },
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(r.statusCode).toBe(504);
    expect(r.json().error.message).toBe(MSG);
    const run = (await errorRuns()).find((x) => x.templateId === id);
    expect(run).toMatchObject({ status: 'error', error: MSG });
  });

  it('брошенная по сроку транзакция не выполняет следующие запросы и освобождает соединение', async () => {
    const id = await createTemplate(s, sAdmin, sDs, {
      public: true,
      queries: [
        { key: 'a', mode: 'list', sql: 'select sleep_for(0.6) as abandoned_tx', datasourceId: sDs },
        { key: 'b', mode: 'list', sql: 'select sleep_for(0.6) as abandoned_tx', datasourceId: sDs },
        { key: 'c', mode: 'list', sql: 'select sleep_for(0.6) as abandoned_tx', datasourceId: sDs },
        { key: 'd', mode: 'list', sql: 'select sleep_for(0.6) as abandoned_tx', datasourceId: sDs },
        { key: 'e', mode: 'list', sql: 'select sleep_for(0.6) as abandoned_tx', datasourceId: sDs },
        { key: 'f', mode: 'list', sql: 'select sleep_for(0.6) as abandoned_tx', datasourceId: sDs },
      ],
    });
    const r = await renderIn(id);
    expect(r.statusCode).toBe(504);
    expect(r.json().error.message).toBe(MSG);
    // Без остановки по сроку серия выполняется ещё ~2,8 с после ответа.
    const admin = new pg.Client({ connectionString: inject('pgUri') });
    await admin.connect();
    try {
      await expect
        .poll(
          async () =>
            (
              await admin.query<{ n: number }>(
                `select count(*)::int as n from pg_stat_activity
                 where datname = $1 and state = 'active' and query like '%abandoned_tx%'
                   and pid <> pg_backend_pid()`,
                [sDbName],
              )
            ).rows[0]!.n,
          { timeout: 2000, interval: 50 },
        )
        .toBe(0);
    } finally {
      await admin.end();
    }
  });

  it('preview: медленный SQL → 504 до 1,5 с', async () => {
    const id = await createTemplate(s, sAdmin, sDs, {
      queries: [{ key: 'slow', mode: 'list', sql: 'select sleep_for(2)', datasourceId: sDs }],
    });
    const started = Date.now();
    const r = await s.app.inject({
      method: 'POST',
      url: `/api/templates/${id}/preview`,
      headers: { cookie: sAdmin },
      payload: { params: {}, mode: 'data' },
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(r.statusCode).toBe(504);
    expect(r.json().error.message).toBe(MSG);
  });
});

describe('язык отчёта (§45.2)', () => {
  let tpl: string;
  beforeAll(async () => {
    tpl = await createTemplate(t, admin, dsId, { public: true });
  });
  const setLocale = (reportLocale: 'de' | 'ru' | 'user' | 'fr') =>
    t.deps.db.update(templates).set({ reportLocale }).where(eq(templates.id, tpl));
  const runRow = async (id: string) =>
    (await t.deps.db.select().from(reportRuns).where(eq(reportRuns.id, id)))[0]!;
  const build = async (cookie: string, headers: Record<string, string> = {}) => {
    const r = await t.app.inject({
      method: 'POST',
      url: `/api/reports/${tpl}/render`,
      headers: { cookie, ...headers },
      payload: { params: {} },
    });
    expect(r.statusCode).toBe(201);
    return r.json().runId as string;
  };

  it('шаблон de: Carbone de-de, регион de-DE, запуск помнит de', async () => {
    await setLocale('de');
    seenOpts.length = 0;
    const runId = await build(userA, { 'x-locale': 'fr' });
    expect(seenOpts.at(-1)).toMatchObject({ lang: 'de-de', region: 'de-DE' });
    expect((await runRow(runId)).reportLocale).toBe('de');
  });

  it("'user': язык профиля; без него — язык запроса; без заголовков — DEFAULT_LOCALE", async () => {
    await setLocale('user');
    const en = await loginAs(t, 'user');
    await t.deps.db.update(users).set({ locale: 'en' }).where(eq(users.id, en.user.id));
    expect((await runRow(await build(en.cookie, { 'x-locale': 'fr' }))).reportLocale).toBe('en');
    expect(seenOpts.at(-1)).toMatchObject({ lang: 'en-us', region: 'en-US' });
    const none = await loginAs(t, 'user');
    expect((await runRow(await build(none.cookie, { 'x-locale': 'fr' }))).reportLocale).toBe('fr');
    expect((await runRow(await build(none.cookie))).reportLocale).toBe(t.deps.config.defaultLocale);
  });

  it('ошибка рендера: запуск с ошибкой тоже помнит язык', async () => {
    await setLocale('de');
    carboneFails = true;
    try {
      const r = await t.app.inject({
        method: 'POST',
        url: `/api/reports/${tpl}/render`,
        headers: { cookie: userB },
        payload: { params: {} },
      });
      expect(r.statusCode).toBe(502);
    } finally {
      carboneFails = false;
    }
    const [row] = await t.deps.db
      .select()
      .from(reportRuns)
      .where(eq(reportRuns.templateId, tpl))
      .orderBy(desc(reportRuns.createdAt))
      .limit(1);
    expect(row).toMatchObject({ status: 'error', reportLocale: 'de' });
  });

  it('другой формат из снимка — на языке запуска, а не текущей настройки шаблона', async () => {
    await setLocale('de');
    const runId = await build(userA);
    await setLocale('ru');
    seenOpts.length = 0;
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/file?format=docx`,
      headers: { cookie: userA },
    });
    expect(file.statusCode).toBe(200);
    expect(seenOpts).toHaveLength(1);
    expect(seenOpts[0]).toMatchObject({ convertTo: 'docx', lang: 'de-de', region: 'de-DE' });
  });

  it('запуск до 2.14.0 (report_locale NULL) собирается по-русски', async () => {
    await setLocale('de');
    const runId = await build(userA);
    await t.deps.db.update(reportRuns).set({ reportLocale: null }).where(eq(reportRuns.id, runId));
    seenOpts.length = 0;
    const file = await t.app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/file?format=docx`,
      headers: { cookie: userA },
    });
    expect(file.statusCode).toBe(200);
    expect(seenOpts[0]).toMatchObject({ lang: 'ru', region: 'ru-RU' });
  });

  it("'user' без языка профиля и заголовков — DEFAULT_LOCALE приложения (de); Accept-Language — его язык", async () => {
    // Отдельное приложение с DEFAULT_LOCALE=de: умолчание тестов (ru) не отличить от зашитого 'ru'.
    const d = await createTestApp({ carbone }, { defaultLocale: 'de' });
    try {
      const dAdmin = (await loginAs(d, 'admin')).cookie;
      const ds = await d.app.inject({
        method: 'POST',
        url: '/api/datasources',
        headers: { cookie: dAdmin },
        payload: {
          name: 'src',
          host: 'localhost',
          port: 5432,
          database: 'x',
          username: 'x',
          password: 'x',
          sslMode: 'disable',
        },
      });
      const id = await createTemplate(d, dAdmin, ds.json().id as string, { public: true });
      await d.deps.db.update(templates).set({ reportLocale: 'user' }).where(eq(templates.id, id));
      const u = await loginAs(d, 'user');
      expect(u.user.locale).toBeNull();
      const buildIn = async (headers: Record<string, string>) => {
        const r = await d.app.inject({
          method: 'POST',
          url: `/api/reports/${id}/render`,
          headers: { cookie: u.cookie, ...headers },
          payload: { params: {} },
        });
        expect(r.statusCode).toBe(201);
        const runId = r.json().runId as string;
        return (await d.deps.db.select().from(reportRuns).where(eq(reportRuns.id, runId)))[0]!
          .reportLocale;
      };
      seenOpts.length = 0;
      expect(await buildIn({})).toBe('de');
      expect(seenOpts.at(-1)).toMatchObject({ lang: 'de-de', region: 'de-DE' });
      expect(await buildIn({ 'accept-language': 'fr' })).toBe('fr');
      expect(seenOpts.at(-1)).toMatchObject({ lang: 'fr-fr', region: 'fr-FR' });
    } finally {
      await d.close();
    }
  });

  it('превью — по тому же правилу', async () => {
    await setLocale('user');
    const preview = (headers: Record<string, string>) =>
      t.app.inject({
        method: 'POST',
        url: `/api/templates/${tpl}/preview`,
        headers: { cookie: admin, ...headers },
        payload: { params: {}, mode: 'pdf' },
      });
    seenOpts.length = 0;
    expect((await preview({ 'x-locale': 'zh-CN' })).statusCode).toBe(200);
    expect(seenOpts.at(-1)).toMatchObject({ lang: 'zh-cn', region: 'zh-CN' });
    await setLocale('fr');
    expect((await preview({ 'x-locale': 'zh-CN' })).statusCode).toBe(200);
    expect(seenOpts.at(-1)).toMatchObject({ lang: 'fr-fr', region: 'fr-FR' });
  });
});
