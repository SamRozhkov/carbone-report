import {
  DatasourceBody,
  IdParams,
  type DatasourceDto,
  type DatasourceOption,
} from '@carbone-reports/shared';
import { asc, eq } from 'drizzle-orm';
import type { App } from '../../app';
import {
  datasources,
  templates,
  templateParams,
  templateQueries,
  type DatasourceRow,
} from '../../db/schema';
import type { AppDeps } from '../../deps';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { AUTHOR_ROLES } from '../access/permissions';
import type { Guards } from '../auth/guards';
import type { DatasourceConnection } from './adapter';
import { connParamsFromRow, createSourceAdapter } from './pools';

export const toDatasourceDto = (r: DatasourceRow): DatasourceDto => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  host: r.host,
  port: r.port,
  database: r.database,
  catalog: r.catalog,
  schema: r.schema,
  username: r.username,
  sslMode: r.sslMode,
  sslCa: r.sslCa,
  createdAt: r.createdAt.toISOString(),
});

export function registerDatasourceRoutes(app: App, deps: AppDeps, guards: Guards): void {
  const pre = { preHandler: guards.requireAdmin };
  const key = deps.config.encryptionKey;

  app.get('/api/datasources', pre, async () => {
    const rows = await deps.db.select().from(datasources).orderBy(asc(datasources.name));
    return rows.map(toDatasourceDto);
  });

  // Редактору — id, имя и тип для выбора источника в конструкторе (§43.3).
  app.get(
    '/api/datasources/options',
    { preHandler: guards.requireRole(...AUTHOR_ROLES) },
    async (): Promise<DatasourceOption[]> =>
      deps.db
        .select({ id: datasources.id, name: datasources.name, kind: datasources.kind })
        .from(datasources)
        .orderBy(asc(datasources.name)),
  );

  app.post('/api/datasources', { ...pre, schema: { body: DatasourceBody } }, async (req, reply) => {
    const { password, ...rest } = req.body;
    if (req.body.kind !== 'trino' && !password) throw badRequest('datasource.passwordRequired');
    const [row] = await deps.db
      .insert(datasources)
      .values({ ...rest, passwordEnc: password ? encryptSecret(password, key) : null })
      .returning();
    return reply.status(201).send(toDatasourceDto(row!));
  });

  app.patch(
    '/api/datasources/:id',
    { ...pre, schema: { params: IdParams, body: DatasourceBody } },
    async (req) => {
      const { password, ...rest } = req.body;
      if (req.body.kind !== 'trino' && password === undefined) {
        const [existing] = await deps.db
          .select({ passwordEnc: datasources.passwordEnc })
          .from(datasources)
          .where(eq(datasources.id, req.params.id));
        if (!existing) throw notFound('datasource');
        if (!existing.passwordEnc) throw badRequest('datasource.passwordRequired');
      }
      const patch: Partial<DatasourceRow> = {
        ...rest,
        ...(req.body.kind === 'trino'
          ? { database: null, schema: req.body.schema ?? null }
          : { catalog: null, schema: null }),
      };
      if (password !== undefined)
        patch.passwordEnc = password === null ? null : encryptSecret(password, key);
      const [row] = await deps.db
        .update(datasources)
        .set(patch)
        .where(eq(datasources.id, req.params.id))
        .returning();
      if (!row) throw notFound('datasource');
      await deps.sources.invalidate(row.id);
      return toDatasourceDto(row);
    },
  );

  app.delete(
    '/api/datasources/:id',
    { ...pre, schema: { params: IdParams } },
    async (req, reply) => {
      const used = await deps.db
        .select({ id: templates.id })
        .from(templates)
        .where(eq(templates.datasourceId, req.params.id))
        .limit(1);
      if (used.length > 0) throw conflict('datasource.inUse');
      const usedByQuery = await deps.db
        .select({ id: templateQueries.id })
        .from(templateQueries)
        .where(eq(templateQueries.datasourceId, req.params.id))
        .limit(1);
      if (usedByQuery.length > 0) throw conflict('datasource.inUse');
      // eq не совпадает с NULL: здесь только SQL-параметры с подключением.
      const usedByParam = await deps.db
        .select({ id: templateParams.id })
        .from(templateParams)
        .where(eq(templateParams.datasourceId, req.params.id))
        .limit(1);
      if (usedByParam.length > 0) throw conflict('datasource.inUse');
      const [row] = await deps.db
        .delete(datasources)
        .where(eq(datasources.id, req.params.id))
        .returning();
      if (!row) throw notFound('datasource');
      await deps.sources.invalidate(row.id);
      return reply.status(204).send();
    },
  );

  app.post('/api/datasources/test', { ...pre, schema: { body: DatasourceBody } }, async (req) => {
    let connection: DatasourceConnection;
    if (req.body.kind === 'trino') {
      connection = { ...req.body, password: req.body.password ?? undefined };
    } else {
      if (!req.body.password) throw badRequest('datasource.passwordRequired');
      connection = { ...req.body, password: req.body.password };
    }
    const adapter = createSourceAdapter(connection);
    try {
      return await adapter.testConnection(req.locale);
    } finally {
      await adapter.close();
    }
  });

  app.post(
    '/api/datasources/:id/test',
    { ...pre, schema: { params: IdParams, body: DatasourceBody.nullish() } },
    async (req) => {
      const [row] = await deps.db
        .select()
        .from(datasources)
        .where(eq(datasources.id, req.params.id));
      if (!row) throw notFound('datasource');
      let connection: DatasourceConnection;
      if (!req.body) {
        connection = connParamsFromRow(row, key);
      } else {
        const password =
          req.body.password === undefined
            ? row.passwordEnc
              ? decryptSecret(row.passwordEnc, key)
              : undefined
            : (req.body.password ?? undefined);
        if (req.body.kind === 'trino') {
          connection = { ...req.body, password };
        } else {
          if (!password) throw badRequest('datasource.passwordRequired');
          connection = { ...req.body, password };
        }
      }
      const adapter = createSourceAdapter(connection);
      try {
        return await adapter.testConnection(req.locale);
      } finally {
        await adapter.close();
      }
    },
  );
}
