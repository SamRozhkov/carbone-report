import { describe, expect, it, vi } from 'vitest';
import type { App } from '../../app';
import type { AppDeps } from '../../deps';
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

function fixture() {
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
    kind: 'postgresql',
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
});
