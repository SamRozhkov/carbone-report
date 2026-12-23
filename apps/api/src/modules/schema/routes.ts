// Схема источника, проверка SQL и пробная строка для авторов шаблонов (§51.2, §53.2).
import {
  CheckQueryBody,
  checkReadOnlySql,
  type DatasourceKind,
  IdParams,
} from '@carbone-reports/shared';
import type { Locale } from '@carbone-reports/shared/i18n';
import { z } from 'zod';
import type { App } from '../../app';
import type { AppDeps } from '../../deps';
import { AppError, notFound, text, translateMsg } from '../../lib/errors';
import type { Guards } from '../auth/guards';
import { parseSqlParams, SqlParamError } from '../queries/sql-params';
import { loadTemplate } from '../templates/service';

function preflightDraft(
  sql: string,
  locale: Locale,
  kind: DatasourceKind,
): { ok: false; error: string } | undefined {
  const what = text('sql.check');
  try {
    const result = checkReadOnlySql(sql, kind === 'trino' ? 'generic' : kind);
    if (!result.ok)
      throw new AppError('SQL_ERROR', 400, {
        key: 'sql.notReadOnly',
        params: { what, found: result.found },
      });
    parseSqlParams(sql);
    return undefined;
  } catch (e) {
    if (e instanceof SqlParamError)
      return { ok: false, error: translateMsg(locale, { key: e.key }) };
    if (e instanceof AppError && (e.code === 'SQL_ERROR' || e.code === 'TIMEOUT'))
      return { ok: false, error: e.textIn(locale) };
    throw e;
  }
}

export function registerSchemaRoutes(app: App, deps: AppDeps, guards: Guards): void {
  const pre = { preHandler: guards.requireTemplateEdit };
  const source = async (id: string, datasourceId?: string) =>
    deps.sources.get(datasourceId ?? (await loadTemplate(deps.db, id)).datasourceId);
  const timeout = deps.config.queryTimeoutMs;

  app.get(
    '/api/templates/:id/schema/tables',
    {
      ...pre,
      schema: {
        params: IdParams,
        querystring: z.object({
          search: z.string().max(200).optional(),
          datasourceId: z.uuid().optional(),
        }),
      },
    },
    async (req) => {
      const { adapter, name } = await source(req.params.id, req.query.datasourceId);
      return adapter.withReadOnly(name, timeout, (session) => session.listTables(req.query.search));
    },
  );

  app.get(
    '/api/templates/:id/schema/tables/:name',
    {
      ...pre,
      schema: {
        params: IdParams.extend({ name: z.string().min(1).max(200) }),
        querystring: z.object({ datasourceId: z.uuid().optional() }),
      },
    },
    async (req) => {
      const { adapter, name } = await source(req.params.id, req.query.datasourceId);
      const t = await adapter.withReadOnly(name, timeout, (session) =>
        session.describeTable(req.params.name),
      );
      if (!t) throw notFound('table');
      return t;
    },
  );

  app.post(
    '/api/templates/:id/queries/check',
    { ...pre, schema: { params: IdParams, body: CheckQueryBody } },
    async (req) => {
      const { adapter, name } = await source(req.params.id, req.body.datasourceId);
      const invalid = preflightDraft(req.body.sql, req.locale, adapter.kind);
      if (invalid) return invalid;
      return adapter.withReadOnly(name, timeout, (session) =>
        session.check({ sql: req.body.sql, locale: req.locale }),
      );
    },
  );

  // Пробная строка: только форма вложенных массивов, без значений (§53.2).
  app.post(
    '/api/templates/:id/queries/probe',
    { ...pre, schema: { params: IdParams, body: CheckQueryBody } },
    async (req) => {
      const { adapter, name } = await source(req.params.id, req.body.datasourceId);
      const invalid = preflightDraft(req.body.sql, req.locale, adapter.kind);
      if (invalid) return invalid;
      return adapter.withReadOnly(name, timeout, (session) =>
        session.probe({ sql: req.body.sql, locale: req.locale }),
      );
    },
  );
}
