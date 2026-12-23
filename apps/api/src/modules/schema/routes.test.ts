import { describe, expect, it, vi } from 'vitest';
import type { App } from '../../app';
import type { AppDeps } from '../../deps';
import { AppError } from '../../lib/errors';
import type { Guards } from '../auth/guards';
import type { SourceAdapter, SourceSession } from '../datasources/adapter';
import { registerSchemaRoutes } from './routes';

type Request = {
  params: { id: string; name?: string };
  query: { search?: string; datasourceId?: string };
  body: { sql: string; datasourceId?: string };
  locale: 'ru';
};
type Handler = (req: Request) => Promise<unknown>;

const TEMPLATE_ID = '11111111-1111-1111-1111-111111111111';
const DATASOURCE_ID = '22222222-2222-2222-2222-222222222222';

function fixture(kind: SourceAdapter['kind'] = 'postgresql') {
  const handlers = new Map<string, Handler>();
  const app = {
    get: (path: string, _options: unknown, handler: Handler) => handlers.set(path, handler),
    post: (path: string, _options: unknown, handler: Handler) => handlers.set(path, handler),
  } as unknown as App;
  const session: SourceSession = {
    execute: vi.fn(),
    check: vi.fn(async () => ({ ok: true as const, columns: [] })),
    probe: vi.fn(async () => ({ ok: true as const, sampled: false, nested: [] })),
    listTables: vi.fn(async () => ({ total: 0, tables: [] })),
    describeTable: vi.fn(async () => ({
      schema: 'public',
      name: 'items',
      kind: 'table' as const,
      comment: null,
      columns: [],
      primaryKey: [],
      foreignKeys: [],
    })),
  };
  const withReadOnly = vi.fn(
    async (
      _sourceName: string,
      _timeoutMs: number,
      fn: (session: SourceSession) => Promise<unknown>,
    ) => fn(session),
  );
  const adapter: SourceAdapter = {
    kind,
    testConnection: vi.fn(),
    withReadOnly: (sourceName, timeoutMs, fn) =>
      withReadOnly(sourceName, timeoutMs, fn) as ReturnType<typeof fn>,
    close: vi.fn(),
  };
  const sources = {
    get: vi.fn(async () => ({ adapter, name: 'Основной' })),
    invalidate: vi.fn(),
    closeAll: vi.fn(),
  };
  const deps = { sources, config: { queryTimeoutMs: 1234 } } as unknown as AppDeps;
  registerSchemaRoutes(app, deps, {} as Guards);
  return { handlers, session, sources, withReadOnly };
}

const request = (over: Partial<Request>): Request => ({
  params: { id: TEMPLATE_ID },
  query: { datasourceId: DATASOURCE_ID },
  body: { sql: 'select 1', datasourceId: DATASOURCE_ID },
  locale: 'ru',
  ...over,
});

describe('schema routes используют SourceSession', () => {
  it('listTables и describeTable выполняются в read-only сессии выбранного адаптера', async () => {
    const { handlers, session, sources, withReadOnly } = fixture();
    const list = handlers.get('/api/templates/:id/schema/tables')!;
    await expect(
      list(request({ query: { datasourceId: DATASOURCE_ID, search: 'item' } })),
    ).resolves.toEqual({
      total: 0,
      tables: [],
    });
    expect(sources.get).toHaveBeenCalledWith(DATASOURCE_ID);
    expect(withReadOnly).toHaveBeenCalledWith('Основной', 1234, expect.any(Function));
    expect(session.listTables).toHaveBeenCalledWith('item');

    const describe = handlers.get('/api/templates/:id/schema/tables/:name')!;
    const result = await describe(request({ params: { id: TEMPLATE_ID, name: 'public.items' } }));
    expect(result).toMatchObject({ schema: 'public', name: 'items' });
    expect(session.describeTable).toHaveBeenCalledWith('public.items');
  });

  it('check и probe делегируются той же read-only сессии', async () => {
    const { handlers, session } = fixture();
    await handlers.get('/api/templates/:id/queries/check')!(
      request({ body: { sql: 'select id from items', datasourceId: DATASOURCE_ID } }),
    );
    expect(session.check).toHaveBeenCalledWith({ sql: 'select id from items', locale: 'ru' });

    await handlers.get('/api/templates/:id/queries/probe')!(
      request({ body: { sql: 'select id from items', datasourceId: DATASOURCE_ID } }),
    );
    expect(session.probe).toHaveBeenCalledWith({ sql: 'select id from items', locale: 'ru' });
  });

  it.each(['check', 'probe'] as const)(
    '%s: non-read-only SQL отклоняется до подключения',
    async (method) => {
      const { handlers, session, withReadOnly } = fixture();
      const result = await handlers.get(`/api/templates/:id/queries/${method}`)!(
        request({ body: { sql: 'delete from items', datasourceId: DATASOURCE_ID } }),
      );

      expect(result).toEqual({
        ok: false,
        error: 'запрос: разрешены только запросы на чтение (SELECT); найдено: DELETE',
      });
      expect(withReadOnly).not.toHaveBeenCalled();
      expect(session[method]).not.toHaveBeenCalled();
    },
  );

  it.each(['check', 'probe'] as const)(
    '%s: MSSQL-specific forbidden SQL отклоняется до подключения',
    async (method) => {
      const { handlers, session, withReadOnly } = fixture('mssql');
      const result = await handlers.get(`/api/templates/:id/queries/${method}`)!(
        request({
          body: { sql: "select * from openquery(linked, 'select 1')", datasourceId: DATASOURCE_ID },
        }),
      );

      expect(result).toMatchObject({ ok: false });
      expect(withReadOnly).not.toHaveBeenCalled();
      expect(session[method]).not.toHaveBeenCalled();
    },
  );

  it.each(['check', 'probe'] as const)(
    '%s: Trino-specific forbidden SQL отклоняется до подключения',
    async (method) => {
      const { handlers, session, withReadOnly } = fixture('trino');
      const result = await handlers.get(`/api/templates/:id/queries/${method}`)!(
        request({
          body: {
            sql: "SELECT * FROM TABLE(tpch.system.query('SELECT 1'))",
            datasourceId: DATASOURCE_ID,
          },
        }),
      );

      expect(result).toMatchObject({ ok: false });
      expect(withReadOnly).not.toHaveBeenCalled();
      expect(session[method]).not.toHaveBeenCalled();
    },
  );

  it.each(['check', 'probe'] as const)(
    '%s: malformed parameter syntax отклоняется до подключения',
    async (method) => {
      const { handlers, session, withReadOnly } = fixture();
      const result = await handlers.get(`/api/templates/:id/queries/${method}`)!(
        request({ body: { sql: 'select $1', datasourceId: DATASOURCE_ID } }),
      );

      expect(result).toEqual({
        ok: false,
        error: 'используйте именованные параметры :name вместо $1',
      });
      expect(withReadOnly).not.toHaveBeenCalled();
      expect(session[method]).not.toHaveBeenCalled();
    },
  );

  it.each(['check', 'probe'] as const)(
    '%s: SQL error сохраняет приоритет над unavailable datasource',
    async (method) => {
      const { handlers, withReadOnly } = fixture();
      withReadOnly.mockRejectedValueOnce(
        new AppError('DATASOURCE_UNAVAILABLE', 502, { key: 'datasource.unavailable' }),
      );

      const result = await handlers.get(`/api/templates/:id/queries/${method}`)!(
        request({ body: { sql: 'delete from items', datasourceId: DATASOURCE_ID } }),
      );

      expect(result).toMatchObject({ ok: false });
      expect(withReadOnly).not.toHaveBeenCalled();
    },
  );
});
