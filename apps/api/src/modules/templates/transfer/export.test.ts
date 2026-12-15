import { createHash } from 'node:crypto';
import cookie from '@fastify/cookie';
import { TransferManifest, type TransferTemplate } from '@carbone-reports/shared/template-transfer';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import { createFastify, type App, type AppDeps } from '../../../app';
import { datasources, templates, templateParams, templateQueries, users } from '../../../db/schema';
import { registerErrorHandler } from '../../../lib/errors';
import { makeGuards } from '../../auth/guards';
import { sessionCookieName, signSession } from '../../auth/session';
import { registerTemplateRoutes } from '../routes';
import {
  buildArchive,
  buildExport,
  exportFileName,
  localDate,
  MAX_CONCURRENT_EXPORTS,
  withExportSlot,
  type ArchiveItem,
} from './export';

const meta = (name: string): ArchiveItem['meta'] => ({
  name,
  description: 'd',
  fileExt: 'docx',
  defaultOutput: 'pdf',
  public: true,
  category: 'Финансы',
  groups: ['Бухгалтерия'],
  datasource: {
    name: 'src',
    host: 'db',
    port: 5432,
    database: 'app',
    username: 'ro',
    sslMode: 'verify',
  },
  queries: [{ key: 'rows', sql: 'select 1', mode: 'list', sortOrder: 0, datasource: null }],
  params: [],
  charts: [],
});

describe('exportFileName', () => {
  it('имя шаблона + .crt.zip, кириллица сохраняется', () => {
    expect(exportFileName('Счёт на оплату')).toBe('Счёт_на_оплату.crt.zip');
  });
  it('недопустимые символы и пути заменяются, точки по краям убираются', () => {
    expect(exportFileName('../a/b:c*?"<>|\\d')).toBe('a_b_c_d.crt.zip');
    expect(exportFileName('..hidden.')).toBe('hidden.crt.zip');
  });
  it('пустое после очистки — template, длина ограничена', () => {
    expect(exportFileName('///')).toBe('template.crt.zip');
    expect(exportFileName('x'.repeat(300)).length).toBe(100 + '.crt.zip'.length);
  });
});

describe('exportFileName: зарезервированные имена', () => {
  it('CON, nul.txt, COM1 получают префикс', () => {
    expect(exportFileName('CON')).toBe('_CON.crt.zip');
    expect(exportFileName('nul')).toBe('_nul.crt.zip');
    expect(exportFileName('Console')).toBe('Console.crt.zip');
  });
});

describe('withExportSlot', () => {
  it('одновременно выполняется не больше MAX_CONCURRENT_EXPORTS, остальные ждут', async () => {
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const task = () =>
      withExportSlot(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => gates.push(r));
        active--;
      });
    const all = Promise.all([task(), task(), task(), task()]);
    await new Promise((r) => setTimeout(r, 10));
    expect(active).toBe(MAX_CONCURRENT_EXPORTS);
    while (gates.length) {
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 5));
    }
    await all;
    expect(peak).toBe(MAX_CONCURRENT_EXPORTS);
    expect(active).toBe(0);
  });

  it('слот освобождается и после ошибки', async () => {
    await expect(withExportSlot(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(withExportSlot(async () => 1)).resolves.toBe(1);
  });
});

describe('localDate', () => {
  it('дата в часовом поясе приложения', () => {
    const now = new Date('2026-10-10T22:30:00Z');
    expect(localDate(now, 'UTC')).toBe('2026-10-10');
    expect(localDate(now, 'Europe/Moscow')).toBe('2026-10-11');
  });
});

describe('buildArchive: сжатие', () => {
  it('файлы шаблонов хранятся без сжатия, манифест сжимается', async () => {
    const data = Buffer.alloc(1_000_000, 0x41);
    const buf = await buildArchive([{ meta: meta('T'), data }], {
      appVersion: 'dev',
      now: new Date(),
    });
    expect(buf.length).toBeGreaterThan(data.length);
  });
});

describe('buildArchive', () => {
  const now = new Date('2026-10-10T09:00:00.000Z');

  it('архив, который не загрузится, не выгружается: 400 с именем шаблона', async () => {
    const long = 'Д'.repeat(300);
    const err = await buildArchive([{ meta: meta(long), data: Buffer.from('PK') }], {
      appVersion: 'dev',
      now,
    }).then(
      () => null,
      (e: unknown) => e as { status: number; message: string },
    );
    expect(err?.status).toBe(400);
    expect(err?.message).toMatch(new RegExp(`^шаблон «${long}» нельзя выгрузить \\(name\\)`));
  });

  it('manifest.json и файлы templates/<n>/template.<ext> с sha256', async () => {
    const a = Buffer.from('PK-a');
    const b = Buffer.from('PK-bb');
    const buf = await buildArchive(
      [
        { meta: meta('Первый'), data: a },
        { meta: meta('Второй'), data: b },
      ],
      { appVersion: '2.3.0', now },
    );
    const zip = await JSZip.loadAsync(buf);
    expect(Object.keys(zip.files).sort()).toEqual([
      'manifest.json',
      'templates/1/template.docx',
      'templates/2/template.docx',
    ]);
    const m = TransferManifest.parse(JSON.parse(await zip.file('manifest.json')!.async('string')));
    expect(m.appVersion).toBe('2.3.0');
    expect(m.exportedAt).toBe(now.toISOString());
    expect(m.templates.map((t) => t.name)).toEqual(['Первый', 'Второй']);
    expect(m.templates[0]!.sha256).toBe(createHash('sha256').update(a).digest('hex'));
    expect(m.templates[1]!.file).toBe('templates/2/template.docx');
    expect(Buffer.from(await zip.file('templates/2/template.docx')!.async('uint8array'))).toEqual(
      b,
    );
  });

  it('в манифесте только поля §33.1: нет паролей, CA, идентификаторов и дат', async () => {
    const buf = await buildArchive([{ meta: meta('T'), data: Buffer.from('PK') }], {
      appVersion: 'dev',
      now,
    });
    const text = await (await JSZip.loadAsync(buf)).file('manifest.json')!.async('string');
    const t = JSON.parse(text).templates[0] as TransferTemplate;
    expect(Object.keys(t).sort()).toEqual(
      [
        'category',
        'charts',
        'datasource',
        'defaultOutput',
        'description',
        'file',
        'fileExt',
        'groups',
        'name',
        'params',
        'public',
        'queries',
        'sha256',
      ].sort(),
    );
    expect(Object.keys(t.datasource).sort()).toEqual(
      ['database', 'host', 'name', 'port', 'sslMode', 'username'].sort(),
    );
    expect(text).not.toMatch(/password|sslCa|passwordEnc|updatedAt|updatedBy|"id"/i);
  });
});

// ---- buildExport: манифест v2 — подключения запросов и SQL-параметров ----

const DS_A = '3f2b8c1e-0d4a-4b7e-9c55-2a1f6e8d7b90';
const DS_B = '4a3c9d2b-8e1f-4a6b-b5c4-d3e2f1a0b9c8';
const TPL = '9b7e5a2c-4d6f-4e8a-9c0b-1a2b3c4d5e6f';

const templateRow = (over: Record<string, unknown> = {}) => ({
  id: TPL,
  name: 'T',
  description: 'd',
  datasourceId: DS_A,
  fileExt: 'docx',
  filePath: 'templates/t/v1.docx',
  version: 1,
  docKey: 'd',
  defaultOutput: 'pdf',
  lastSaveError: null,
  lastSaveErrorAt: null,
  updatedAt: new Date('2026-10-10T09:00:00.000Z'),
  updatedBy: null,
  categoryId: null,
  public: true,
  pdfOptions: {},
  pdfPasswordEnc: null,
  ownerId: null,
  reportLocale: 'ru',
  ...over,
});

const dsRow = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  host: `${name}.db`,
  port: 5432,
  database: `${name}db`,
  username: 'ro',
  passwordEnc: 'enc',
  sslMode: 'require',
  sslCa: null,
  createdAt: new Date('2026-10-10T09:00:00.000Z'),
  ...over,
});

const queryRow = (over: Record<string, unknown> = {}) => ({
  id: 'q1',
  templateId: TPL,
  key: 'rows',
  sql: 'select 1',
  mode: 'list',
  datasourceId: DS_B,
  sortOrder: 0,
  ...over,
});

const paramRow = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  templateId: TPL,
  name: 'p',
  label: 'П',
  type: 'query',
  required: true,
  defaultValue: null,
  options: null,
  sql: 'select 1',
  datasourceId: DS_B,
  multiple: false,
  sortOrder: 0,
  ...over,
});

/** Заглушка БД для runExport: таблица → готовые строки; join/where/orderBy не эмулируются. */
function exportDb(data: {
  templates: ReturnType<typeof templateRow>[];
  datasources: ReturnType<typeof dsRow>[];
  queries?: ReturnType<typeof queryRow>[];
  params?: ReturnType<typeof paramRow>[];
}) {
  const chain = (rows: unknown[]) => {
    const c: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy']) c[m] = () => c;
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(rows).then(res);
    return c;
  };
  return {
    select: () => ({
      from: (t: unknown) =>
        chain(
          t === templates
            ? data.templates.map((row) => ({ row, category: null }))
            : t === templateQueries
              ? (data.queries ?? [])
              : t === templateParams
                ? (data.params ?? [])
                : t === datasources
                  ? data.datasources
                  : [],
        ),
    }),
  };
}

async function exportManifest(
  data: Parameters<typeof exportDb>[0],
  withConnection: boolean,
): Promise<TransferManifest> {
  const deps = {
    db: exportDb(data),
    storage: { read: async () => Buffer.from('PK') },
    config: { appVersion: 'dev', tz: 'UTC' },
  } as unknown as AppDeps;
  const { buffer } = await buildExport(deps, [TPL], {
    withConnection,
    now: new Date('2026-10-10T09:00:00.000Z'),
  });
  const zip = await JSZip.loadAsync(buffer);
  return TransferManifest.parse(JSON.parse(await zip.file('manifest.json')!.async('string')));
}

describe('манифест v2: подключения запросов и параметров', () => {
  it('имя подключения у запроса с нешаблонным источником', async () => {
    const m = await exportManifest(
      {
        templates: [templateRow()],
        datasources: [dsRow(DS_A, 'A'), dsRow(DS_B, 'B')],
        queries: [queryRow()],
      },
      true,
    );
    expect(m.formatVersion).toBe(2);
    const t = m.templates[0]!;
    expect(t.queries[0]!.datasource).toBe('B');
    // Администратору — с настройками подключения.
    expect(t.extraDatasources).toEqual([
      {
        name: 'B',
        host: 'B.db',
        port: 5432,
        database: 'Bdb',
        username: 'ro',
        sslMode: 'require',
      },
    ]);
  });

  it('запрос на подключении шаблона → datasource null и без extraDatasources', async () => {
    const m = await exportManifest(
      {
        templates: [templateRow()],
        datasources: [dsRow(DS_A, 'A'), dsRow(DS_B, 'B')],
        queries: [queryRow({ datasourceId: DS_A })],
      },
      true,
    );
    const t = m.templates[0]!;
    expect(t.queries[0]!.datasource).toBeNull();
    expect(t.extraDatasources).toBeUndefined();
  });

  it('SQL-параметр на другом подключении переносит имя', async () => {
    const m = await exportManifest(
      {
        templates: [templateRow()],
        datasources: [dsRow(DS_A, 'A'), dsRow(DS_B, 'B')],
        params: [paramRow()],
      },
      true,
    );
    const t = m.templates[0]!;
    expect(t.params[0]!.datasource).toBe('B');
    expect(t.extraDatasources).toEqual([
      { name: 'B', host: 'B.db', port: 5432, database: 'Bdb', username: 'ro', sslMode: 'require' },
    ]);
  });

  it('параметр не-query типа не переносит подключение: datasource null, без extraDatasources', async () => {
    const m = await exportManifest(
      {
        templates: [templateRow()],
        datasources: [dsRow(DS_A, 'A'), dsRow(DS_B, 'B')],
        params: [paramRow({ type: 'string', sql: null, datasourceId: DS_B })],
      },
      true,
    );
    const t = m.templates[0]!;
    expect(t.params[0]!.datasource).toBeNull();
    expect(t.extraDatasources).toBeUndefined();
  });

  it('архив редактора: extraDatasources без настроек подключения (только name)', async () => {
    const m = await exportManifest(
      {
        templates: [templateRow()],
        datasources: [dsRow(DS_A, 'A'), dsRow(DS_B, 'B')],
        queries: [queryRow()],
      },
      false,
    );
    const t = m.templates[0]!;
    expect(t.extraDatasources).toEqual([{ name: 'B' }]);
    expect(Object.keys(t.extraDatasources![0]!)).toEqual(['name']);
  });
});

// ---- Маршрут POST /api/templates/export: охрана и проверка тела (данные — в test/templates-export.int.test.ts) ----

const SECRET = new TextEncoder().encode('test-secret-test-secret-test-secret');
const ID = '3f2b8c1e-0d4a-4b7e-9c55-2a1f6e8d7b90';

/** Заглушка БД: пользователь из users, любой другой select — пустой. */
function fakeDb(role: 'admin' | 'user') {
  const chain = (rows: unknown[]) => {
    const c: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy']) c[m] = () => c;
    c.then = (res: (v: unknown) => unknown) => Promise.resolve(rows).then(res);
    return c;
  };
  return {
    select: () => ({
      from: (t: unknown) =>
        chain(
          t === users ? [{ id: 'u1', login: 'a', role, blocked: false, sessionVersion: 1 }] : [],
        ),
    }),
  };
}

describe('POST /api/templates/export', () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function call(
    role: 'admin' | 'user' | null,
    payload: object,
  ): Promise<{ statusCode: number; json(): { error: { code: string } } }> {
    const deps = {
      config: { appSecret: SECRET, appVersion: 'dev', tz: 'UTC' },
      db: fakeDb(role ?? 'user'),
    } as unknown as AppDeps;
    app = createFastify();
    registerErrorHandler(app);
    await app.register(cookie);
    registerTemplateRoutes(app, deps, makeGuards(deps));
    await app.ready();
    const headers: Record<string, string> = {};
    if (role) {
      const token = await signSession({ id: 'u1', login: 'a', role }, 1, SECRET);
      headers.cookie = `${sessionCookieName(false)}=${token}`;
    }
    return await app.inject({ method: 'POST', url: '/api/templates/export', headers, payload });
  }

  it('без сессии — 401, не администратор — 403', async () => {
    expect((await call(null, { ids: [ID] })).statusCode).toBe(401);
    expect((await call('user', { ids: [ID] })).statusCode).toBe(403);
  });

  it('пустой список, не uuid и более 200 идентификаторов — 400', async () => {
    expect((await call('admin', { ids: [] })).statusCode).toBe(400);
    await app?.close();
    expect((await call('admin', { ids: ['x'] })).statusCode).toBe(400);
    await app?.close();
    expect((await call('admin', { ids: Array.from({ length: 201 }, () => ID) })).statusCode).toBe(
      400,
    );
  });

  it('несуществующий id — 404 NOT_FOUND', async () => {
    const r = await call('admin', { ids: [ID] });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe('NOT_FOUND');
  });
});
