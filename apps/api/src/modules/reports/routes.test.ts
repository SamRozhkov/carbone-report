import type pg from 'pg';
import Cursor from 'pg-cursor';
import cookie from '@fastify/cookie';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { registerErrorHandler, notFound } from '../../lib/errors';
import { makeGuards } from '../auth/guards';
import { sessionCookieName, signSession } from '../auth/session';
import type { SourceResolver } from '../queries/executor';
import { registerReportRoutes } from './routes';

const SECRET = new TextEncoder().encode('test-secret-test-secret-test-secret');
const ADMIN = { id: 'u1', login: 'admin', role: 'admin' as const };
const ADMIN_ROW = { ...ADMIN, blocked: false, sessionVersion: 1 };
const TPL = '11111111-1111-4111-8111-111111111111';
/** Подключение шаблона. */
const DS_A = '22222222-2222-4222-8222-222222222221';
/** Другое подключение — передаётся в теле запроса. */
const DS_B = '22222222-2222-4222-8222-222222222222';
/** Валидный UUID, которого нет в подключениях. */
const DS_UNKNOWN = '22222222-2222-4222-8222-2222222222e0';

type Row = Record<string, unknown>;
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
function fakeDb(rows: TableRows): Db {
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
    q.from = (t: unknown) => chain(t, []);
    for (const m of ['orderBy', 'limit', 'offset', 'for', 'innerJoin', 'leftJoin']) q[m] = () => q;
    q.where = (...cs: unknown[]) => chain(table, [...conds, ...cs.flatMap(condsOf)]);
    q.then = (onF: (v: unknown) => unknown, onR: (e: unknown) => unknown) => {
      const all = byTable.get(table) ?? [];
      const filtered = conds.length
        ? all.filter((r) => conds.every(([c, v]) => (r as Record<string, unknown>)[c] === v))
        : all;
      return Promise.resolve(filtered).then(onF, onR);
    };
    return q;
  };
  return { select: () => chain(undefined, []) } as unknown as Db;
}

/** Фейковый источник: служебные запросы транзакции — шаблонно, курсору — rowsFor(sql). */
function fakeSource(rowsFor: (sql: string) => Row[], name = 'src') {
  const resolverCalls: string[] = [];
  const client = {
    query(sql: unknown): unknown {
      if (sql instanceof Cursor) {
        const c = sql as unknown as { text: string };
        const rows = rowsFor(c.text);
        let read = false;
        return {
          read(
            _n: number,
            cb: (err: Error | undefined, r: Row[], f?: { fields?: unknown[] }) => void,
          ) {
            if (read) return cb(undefined, [], { fields: [] });
            read = true;
            cb(undefined, rows, { fields: rows[0] ? Object.keys(rows[0]) : [] });
          },
          close: () => Promise.resolve(),
        };
      }
      const text = sql as string;
      if (text.includes('transaction_timestamp'))
        return Promise.resolve({ rows: [{ ts: 'ts', st: '1000', ro: 'on' }] });
      return Promise.resolve({ rows: [] });
    },
    on: () => {},
    removeListener: () => {},
    release: vi.fn(),
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const sources: SourceResolver = {
    get: async (id: string) => {
      resolverCalls.push(id);
      return { pool, name };
    },
  };
  return { sources, resolverCalls };
}

const templateRow = {
  id: TPL,
  name: 'Шаблон',
  description: '',
  fileExt: 'docx',
  version: 1,
  categoryId: null,
  datasourceId: DS_A,
  pdfOptions: {},
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  defaultOutput: null,
};

async function build(source: ReturnType<typeof fakeSource>) {
  const deps = {
    config: {
      appSecret: SECRET,
      cookieSecure: false,
      queryTimeoutMs: 1000,
      queryMaxRows: 100,
    },
    db: fakeDb({ users: [ADMIN_ROW], templates: [templateRow] }),
    storage: {},
    sources: source.sources,
  } as unknown as AppDeps;
  const app: App = createFastify();
  registerErrorHandler(app);
  await app.register(cookie);
  registerReportRoutes(app, deps, makeGuards(deps));
  await app.ready();
  return app;
}

async function authorized(app: App, payload: Record<string, unknown>) {
  const token = await signSession(ADMIN, 1, SECRET);
  return app.inject({
    method: 'POST',
    url: `/api/templates/${TPL}/queries/run`,
    cookies: { [sessionCookieName(false)]: token },
    payload,
  });
}

describe('POST /api/templates/:id/queries/run', () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('превью SQL: datasourceId из тела выбирает подключение', async () => {
    const source = fakeSource((sql) => (sql.includes('from b') ? [{ v: 2 }] : []), 'b');
    app = await build(source);
    const r = await authorized(app, {
      sql: 'select 2 as v from b',
      params: {},
      datasourceId: DS_B,
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().rows).toEqual([{ v: 2 }]);
    // Резолвер вызван с id из тела, а не с подключением шаблона.
    expect(source.resolverCalls).toEqual([DS_B]);
  });

  it('превью SQL: без datasourceId — подключение шаблона', async () => {
    const source = fakeSource((sql) => (sql.includes('from a') ? [{ v: 1 }] : []), 'a');
    app = await build(source);
    const r = await authorized(app, { sql: 'select 1 as v from a', params: {} });
    expect(r.statusCode).toBe(200);
    expect(r.json().rows).toEqual([{ v: 1 }]);
    expect(source.resolverCalls).toEqual([DS_A]);
  });

  it('превью SQL: неизвестное подключение — ошибка резолвера, понятная пользователю', async () => {
    const t = createTranslator('ru');
    const source = fakeSource(() => [], 'a');
    // Как deps.sources: неизвестный id — notFound('datasource'), отдельная ensureDatasource не нужна.
    source.sources.get = async () => {
      throw notFound('datasource');
    };
    app = await build(source);
    const r = await authorized(app, {
      sql: 'select 1',
      params: {},
      datasourceId: DS_UNKNOWN,
    });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.message).toBe(t('errors:notFound.datasource'));
  });
});
