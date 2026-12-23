import {
  checkReadOnlySql,
  type DatasourceKind,
  outputFormatsFor,
  PdfOptions,
  type TemplateAdminDetails,
  type TemplateAttachment,
  type TemplateCategoryRef,
  type TemplateChart,
  type TemplateDetails,
  type TemplateEditingBy,
  type TemplateExt,
  type TemplateParam,
  type TemplateParamDto,
  type TemplateQuery,
  type TemplateSummary,
} from '@carbone-reports/shared';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import {
  categories,
  datasources,
  templateAttachments,
  templateCharts,
  templateParams,
  templateQueries,
  templates,
  type TemplateAttachmentRow,
  type TemplateRow,
} from '../../db/schema';
import type { AppDeps, TemplateFileRef } from '../../deps';
import { badRequest, notFound, text, type Msg } from '../../lib/errors';
import { paramRefs } from '../queries/param-deps';
import type { Storage } from '../../lib/storage';
import { STORAGE_REMOVE_LOCK_KEY } from '../../lib/storage-gate';

export interface TemplateFull {
  row: TemplateRow;
  category: TemplateCategoryRef | null;
  queries: TemplateQuery[];
  params: TemplateParam[];
  charts: TemplateChart[];
  pdfOptions: PdfOptions;
  attachments: TemplateAttachmentRow[];
}

export const templateDir = (id: string) => `templates/${id}`;
/** Каждая версия — отдельный файл: строка переключается на него атомарно в транзакции. */
export const templateFilePath = (id: string, ext: TemplateExt, version: number) =>
  `${templateDir(id)}/v${version}.${ext}`;

/** Приложенный PDF-файл шаблона (§36.3): удаляется вместе с каталогом шаблона. */
export const templateAttachmentPath = (id: string, attachmentId: string) =>
  `${templateDir(id)}/attachments/${attachmentId}.pdf`;

/**
 * Убирает файл версии, которую не удалось зафиксировать. Под блокировкой строки и только если строка
 * на него не ссылается: коммит мог пройти, несмотря на ошибку (обрыв соединения), или тот же путь
 * успел записать и зафиксировать следующий писатель.
 */
export async function discardUncommittedFile(
  deps: { db: Db; storage: Storage },
  id: string,
  path: string,
  log?: { warn: (msg: string) => void },
): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ filePath: templates.filePath })
      .from(templates)
      .where(eq(templates.id, id))
      .for('update');
    if (row?.filePath === path) return;
    // Под блокировкой строки не ждём бэкап: сирота безвреден, блокировка строки — нет.
    // Блокировка берётся на соединении самой транзакции (без пула шлюза) и снимается при её конце.
    const { rows } = await tx.execute(
      sql`select pg_try_advisory_xact_lock_shared(${STORAGE_REMOVE_LOCK_KEY}) as ok`,
    );
    if ((rows[0] as { ok: boolean }).ok !== true) {
      log?.warn(`идёт бэкап — файл-сирота оставлен: ${path}`);
      return;
    }
    await deps.storage.removeUngated(path);
  });
}

export async function loadTemplate(db: Db, id: string): Promise<TemplateRow> {
  const [row] = await db.select().from(templates).where(eq(templates.id, id));
  if (!row) throw notFound('template');
  return row;
}

export type DbTx = Parameters<Parameters<Db['transaction']>[0]>[0];

export function assertDatasourceSqlReadOnly(
  sqlText: string,
  kind: DatasourceKind,
  what: Msg,
): void {
  const result = checkReadOnlySql(sqlText, kind === 'trino' ? 'generic' : kind);
  if (!result.ok) throw badRequest('sql.notReadOnly', { what, found: result.found });
}

export async function assertTemplateSqlReadOnly(
  db: Db,
  input: {
    datasourceId?: string;
    queries?: TemplateQuery[];
    params?: TemplateParam[];
  },
): Promise<void> {
  const statements: { datasourceId: string; sql: string; what: Msg }[] = [];
  for (const q of input.queries ?? []) {
    statements.push({
      datasourceId: q.datasourceId,
      sql: q.sql,
      what: text('sql.query', { key: q.key }),
    });
  }
  for (const p of input.params ?? []) {
    if (p.type === 'query') {
      statements.push({
        datasourceId: p.datasourceId!,
        sql: p.sql!,
        what: text('sql.param', { label: p.label }),
      });
    }
  }
  const ids = [...new Set([input.datasourceId, ...statements.map((s) => s.datasourceId)])].filter(
    (id): id is string => id !== undefined,
  );
  if (!ids.length) return;
  const rows = await db
    .select({ id: datasources.id, kind: datasources.kind })
    .from(datasources)
    .where(inArray(datasources.id, ids));
  const kinds = new Map(rows.map((r) => [r.id, r.kind]));
  for (const id of ids) if (!kinds.has(id)) throw badRequest('notFound.datasource');
  for (const s of statements) {
    assertDatasourceSqlReadOnly(s.sql, kinds.get(s.datasourceId)!, s.what);
  }
}

/** Блокирует строку шаблона до конца транзакции: сохранения запросов и графиков идут по очереди. */
export async function lockTemplate(tx: DbTx, id: string): Promise<void> {
  const [row] = await tx
    .select({ id: templates.id })
    .from(templates)
    .where(eq(templates.id, id))
    .for('update');
  if (!row) throw notFound('template');
}

export async function loadTemplateQueries(db: Db | DbTx, id: string): Promise<TemplateQuery[]> {
  const qs = await db
    .select()
    .from(templateQueries)
    .where(eq(templateQueries.templateId, id))
    .orderBy(asc(templateQueries.sortOrder));
  return qs.map((q) => ({ key: q.key, sql: q.sql, mode: q.mode, datasourceId: q.datasourceId }));
}

export async function loadTemplateCharts(db: Db | DbTx, id: string): Promise<TemplateChart[]> {
  const cs = await db
    .select()
    .from(templateCharts)
    .where(eq(templateCharts.templateId, id))
    .orderBy(asc(templateCharts.sortOrder));
  return cs.map((c) => ({ ...c.config, key: c.key }));
}

/** Приложения в порядке итогового документа: start по порядку, затем end по порядку. */
export async function loadTemplateAttachments(
  db: Db | DbTx,
  id: string,
): Promise<TemplateAttachmentRow[]> {
  const rows = await db
    .select()
    .from(templateAttachments)
    .where(eq(templateAttachments.templateId, id))
    .orderBy(asc(templateAttachments.sortOrder), asc(templateAttachments.createdAt));
  return [
    ...rows.filter((r) => r.placement === 'start'),
    ...rows.filter((r) => r.placement === 'end'),
  ];
}

export const toAttachmentDto = (r: TemplateAttachmentRow): TemplateAttachment => ({
  id: r.id,
  name: r.name,
  placement: r.placement,
  sortOrder: r.sortOrder,
  size: r.size,
  pages: r.pages,
  pdfa: r.pdfa,
});

export async function loadTemplateFull(db: Db, id: string): Promise<TemplateFull> {
  const row = await loadTemplate(db, id);
  const [queries, ps, charts, cat, attachments] = await Promise.all([
    loadTemplateQueries(db, id),
    db
      .select()
      .from(templateParams)
      .where(eq(templateParams.templateId, id))
      .orderBy(asc(templateParams.sortOrder)),
    loadTemplateCharts(db, id),
    loadCategoryRef(db, row.categoryId),
    loadTemplateAttachments(db, id),
  ]);
  return {
    row,
    category: cat,
    queries,
    params: ps.map((p) => ({
      name: p.name,
      label: p.label,
      type: p.type,
      required: p.required,
      defaultValue: p.defaultValue ?? null,
      options: p.options ?? null,
      sql: p.sql,
      ...(p.datasourceId ? { datasourceId: p.datasourceId } : {}),
      multiple: p.multiple,
    })),
    charts,
    pdfOptions: PdfOptions.parse(row.pdfOptions),
    attachments,
  };
}

export const categoryRefColumns = {
  id: categories.id,
  name: categories.name,
  sortOrder: categories.sortOrder,
};

export async function loadCategoryRef(
  db: Db,
  categoryId: string | null,
): Promise<TemplateCategoryRef | null> {
  if (!categoryId) return null;
  const [cat] = await db
    .select(categoryRefColumns)
    .from(categories)
    .where(eq(categories.id, categoryId));
  return cat ?? null;
}

export const toSummary = (
  r: TemplateRow,
  category: TemplateCategoryRef | null,
  editingBy: TemplateEditingBy | null = null,
): TemplateSummary => ({
  id: r.id,
  name: r.name,
  description: r.description,
  fileExt: r.fileExt,
  defaultOutput: r.defaultOutput,
  updatedAt: r.updatedAt.toISOString(),
  category,
  editingBy,
});

function toParamDto(p: TemplateParam, withSql: boolean): TemplateParamDto {
  return {
    ...p,
    sql: withSql ? p.sql : null,
    datasourceId: withSql ? (p.datasourceId ?? null) : null,
    dependsOn: paramRefs(p),
  };
}

/** Карточка для пользователя: SQL параметров скрыт, зависимости (dependsOn) — нет. */
export const toDetails = (f: TemplateFull, withSql = false): TemplateDetails => ({
  ...toSummary(f.row, f.category),
  params: f.params.map((p) => toParamDto(p, withSql)),
  outputFormats: outputFormatsFor(f.row.fileExt),
  signatureAllowed: Boolean(f.pdfOptions.signature),
  signMethod: f.pdfOptions.signature ? (f.pdfOptions.signature.method ?? 'p12') : null,
});

export const toAdminDetails = (
  f: TemplateFull,
  rights: { canDelete: boolean; canManageEditors: boolean },
): TemplateAdminDetails => ({
  ...toDetails(f, true),
  datasourceId: f.row.datasourceId,
  version: f.row.version,
  queries: f.queries,
  charts: f.charts,
  pdfOptions: f.pdfOptions,
  attachments: f.attachments.map(toAttachmentDto),
  pdfPasswordSet: f.row.pdfPasswordEnc !== null,
  reportLocale: f.row.reportLocale,
  lastSaveError: f.row.lastSaveError,
  lastSaveErrorAt: f.row.lastSaveErrorAt?.toISOString() ?? null,
  ownerId: f.row.ownerId,
  ...rights,
});

export function templateFileRef(deps: AppDeps, row: TemplateRow): TemplateFileRef {
  return {
    id: row.id,
    version: row.version,
    ext: row.fileExt,
    read: async () => {
      try {
        return await deps.storage.read(row.filePath);
      } catch (e) {
        // Пока шли запросы, сохранили новую версию и удалили прежний файл — берём актуальный.
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        return deps.storage.read((await loadTemplate(deps.db, row.id)).filePath);
      }
    },
  };
}
