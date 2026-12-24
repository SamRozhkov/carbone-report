import cookie from '@fastify/cookie';
import { afterEach, describe, expect, it } from 'vitest';
import { PdfOptions } from '@carbone-reports/shared';
import { createTranslator } from '@carbone-reports/shared/i18n/server';
import { createFastify, type App, type AppDeps } from '../../app';
import type { Db } from '../../db/client';
import {
  datasources,
  templateAttachments,
  templateCharts,
  templateParams,
  templateQueries,
  templates,
  users,
} from '../../db/schema';
import { registerErrorHandler } from '../../lib/errors';
import { makeGuards } from '../auth/guards';
import { sessionCookieName, signSession } from '../auth/session';
import type { TemplateFull } from './service';
import { toAdminDetails, toDetails } from './service';
import { registerTemplateRoutes } from './routes';

const SECRET = new TextEncoder().encode('test-secret-test-secret-test-secret');
const ADMIN = { id: 'u1', login: 'admin', role: 'admin' as const };
const ADMIN_ROW = { ...ADMIN, blocked: false, sessionVersion: 1 };
const TPL = '11111111-1111-4111-8111-111111111111';
const DS_A = '22222222-2222-4222-8222-222222222221';
const DS_B = '22222222-2222-4222-8222-222222222222';
/** Синтаксически валидный UUID, которого нет в datasources. */
const DS_MISSING = '22222222-2222-4222-8222-2222222222ee';

type TableRows = Partial<
  Record<
    | 'users'
    | 'templates'
    | 'templateQueries'
    | 'templateParams'
    | 'templateCharts'
    | 'templateAttachments'
    | 'datasources',
    unknown[]
  >
>;

/** Условия eq() из drizzle: SQL { queryChunks } — колонка (name+table) и Param { value }. */
function condsOf(cond: unknown): Array<[string, unknown]> {
  const chunks = (cond as { queryChunks?: unknown[] } | null)?.queryChunks;
  if (!chunks) return [];
  const pairs: Array<[string, unknown]> = [];
  let col: string | undefined;
  for (const ch of chunks) {
    const c = ch as Record<string, unknown> | null;
    if (c && typeof c === 'object' && typeof c.name === 'string' && 'table' in c) {
      col = c.name;
      continue;
    }
    if (c && typeof c === 'object' && 'encoder' in c && 'value' in c && col) {
      pairs.push([col, c.value]);
      col = undefined;
      continue;
    }
    pairs.push(...condsOf(ch));
  }
  return pairs;
}

/** Цепочка select().from(table)…: from фиксирует таблицу, where — условия eq, await отдаёт строки. */
function fakeDb(rows: TableRows, onDatasourceRead: () => void = () => undefined): Db {
  const byTable = new Map<unknown, unknown[]>([
    [users, rows.users ?? []],
    [templates, rows.templates ?? []],
    [templateQueries, rows.templateQueries ?? []],
    [templateParams, rows.templateParams ?? []],
    [templateCharts, rows.templateCharts ?? []],
    [templateAttachments, rows.templateAttachments ?? []],
    [datasources, rows.datasources ?? []],
  ]);
  const chain = (table: unknown, conds: Array<[string, unknown]>): unknown => {
    const q: Record<string, unknown> = {};
    q.from = (t: unknown) => {
      if (t === datasources) onDatasourceRead();
      return chain(t, []);
    };
    for (const m of ['orderBy', 'limit', 'offset', 'for', 'innerJoin', 'leftJoin']) q[m] = () => q;
    q.where = (...cs: unknown[]) => chain(table, [...conds, ...cs.flatMap(condsOf)]);
    q.then = (onF: (v: unknown) => unknown, onR: (e: unknown) => unknown) => {
      const all = byTable.get(table) ?? [];
      const grouped = new Map<string, unknown[]>();
      for (const [c, v] of conds) grouped.set(c, [...(grouped.get(c) ?? []), v]);
      const filtered = conds.length
        ? all.filter((r) =>
            [...grouped].every(([c, values]) =>
              values.some((v) => (r as Record<string, unknown>)[c] === v),
            ),
          )
        : all;
      return Promise.resolve(filtered).then(onF, onR);
    };
    return q;
  };
  return { select: () => chain(undefined, []) } as unknown as Db;
}

const templateRow = {
  id: TPL,
  name: 'Шаблон',
  description: '',
  fileExt: 'docx',
  version: 1,
  categoryId: null,
  datasourceId: DS_A,
  ownerId: ADMIN.id,
  pdfOptions: {},
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  defaultOutput: null,
};

async function build(
  datasourcesRows: unknown[] = [{ id: DS_A, kind: 'postgresql' }],
  onDatasourceRead: () => void = () => undefined,
) {
  const db = fakeDb(
    { users: [ADMIN_ROW], templates: [templateRow], datasources: datasourcesRows },
    onDatasourceRead,
  );
  const deps = {
    config: { appSecret: SECRET, cookieSecure: false },
    db,
    storage: {},
  } as unknown as AppDeps;
  const app: App = createFastify();
  registerErrorHandler(app);
  await app.register(cookie);
  registerTemplateRoutes(app, deps, makeGuards(deps));
  await app.ready();
  return app;
}

async function authorized(
  app: App,
  method: 'PUT',
  url: string,
  payload: Record<string, unknown> | unknown[],
) {
  const token = await signSession(ADMIN, 1, SECRET);
  return app.inject({ method, url, cookies: { [sessionCookieName(false)]: token }, payload });
}

describe('PUT /api/templates/:id/queries', () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('несуществующий datasourceId → 400 notFound.datasource', async () => {
    app = await build();
    const r = await authorized(app, 'PUT', `/api/templates/${TPL}/queries`, [
      { key: 'q1', sql: 'select 1 as v', mode: 'list', datasourceId: DS_MISSING },
    ]);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('BAD_REQUEST');
    expect(r.json().error.message).toBe(createTranslator('ru')('errors:notFound.datasource'));
  });

  it('MSSQL: разрешает kinds одним запросом и применяет T-SQL guard к каждому запросу', async () => {
    let reads = 0;
    app = await build(
      [
        { id: DS_A, kind: 'mssql' },
        { id: DS_B, kind: 'mssql' },
      ],
      () => reads++,
    );
    const r = await authorized(app, 'PUT', `/api/templates/${TPL}/queries`, [
      { key: 'q1', sql: 'select 1 as v', mode: 'list', datasourceId: DS_A },
      {
        key: 'q2',
        sql: "select * from openrowset('SQLNCLI', 'server', 'select 1')",
        mode: 'list',
        datasourceId: DS_B,
      },
    ]);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('openrowset');
    expect(reads).toBe(1);
  });

  it('PostgreSQL: конкретный guard сохраняет запрет pg_sleep после generic schema validation', async () => {
    let reads = 0;
    app = await build([{ id: DS_A, kind: 'postgresql' }], () => reads++);
    const r = await authorized(app, 'PUT', `/api/templates/${TPL}/queries`, [
      { key: 'q1', sql: 'select pg_sleep(1)', mode: 'list', datasourceId: DS_A },
    ]);
    expect(r.statusCode).toBe(400);
    expect(reads).toBe(1);
  });

  it('Trino: сохранение применяет concrete guard после generic schema validation', async () => {
    app = await build([{ id: DS_A, kind: 'trino' }]);
    const r = await authorized(app, 'PUT', `/api/templates/${TPL}/queries`, [
      {
        key: 'q1',
        sql: "SELECT * FROM TABLE(tpch.system.raw_query('SELECT 1'))",
        mode: 'list',
        datasourceId: DS_A,
      },
    ]);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('raw_query');
  });
});

describe('PUT /api/templates/:id/params', () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('параметру query с несуществующим datasourceId → 400', async () => {
    app = await build();
    const r = await authorized(app, 'PUT', `/api/templates/${TPL}/params`, [
      {
        name: 'reg',
        label: 'Регион',
        type: 'query',
        required: true,
        defaultValue: null,
        options: null,
        sql: 'select 1 as value',
        datasourceId: DS_MISSING,
        multiple: false,
      },
    ]);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('BAD_REQUEST');
    expect(r.json().error.message).toBe(createTranslator('ru')('errors:notFound.datasource'));
  });

  it('MSSQL: SQL списка вариантов проверяется T-SQL guard фактического источника', async () => {
    app = await build([{ id: DS_A, kind: 'mssql' }]);
    const r = await authorized(app, 'PUT', `/api/templates/${TPL}/params`, [
      {
        name: 'reg',
        label: 'Регион',
        type: 'query',
        required: true,
        defaultValue: null,
        options: null,
        sql: "select * from openquery(linked, 'select 1')",
        datasourceId: DS_A,
        multiple: false,
      },
    ]);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toContain('openquery');
  });
});

describe('DTO пользователя', () => {
  const full = {
    row: templateRow,
    category: null,
    queries: [],
    params: [
      {
        name: 'reg',
        label: 'Регион',
        type: 'query',
        required: true,
        defaultValue: null,
        options: null,
        sql: 'select 1 as value',
        datasourceId: DS_A,
        multiple: false,
      },
    ],
    charts: [],
    pdfOptions: PdfOptions.parse({}),
    attachments: [],
  } as unknown as TemplateFull;

  it('у параметров нет datasourceId (как и sql)', () => {
    const dto = toDetails(full);
    expect(dto.params[0]!.sql).toBeNull();
    expect(dto.params[0]!.datasourceId).toBeNull();
  });

  it('админская карточка подключение параметра показывает', () => {
    const dto = toAdminDetails(full, { canDelete: true, canManageEditors: true });
    expect(dto.params[0]!).toHaveProperty('datasourceId', DS_A);
  });
});
