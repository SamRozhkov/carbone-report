import { z } from 'zod';
import {
  ChartKey,
  MAX_PDF_ATTACHMENTS,
  MAX_TEMPLATE_CHARTS,
  PDF_PROTECTION_PDFA_MESSAGE,
  PDF_SIGNATURE_PROTECTION_MESSAGE,
  PdfOptions,
  PdfPlacement,
  TemplateChartConfig,
  outputFormatsFor,
  OutputFormat,
  QueryMode,
  SslMode,
  TemplateExt,
  refineTemplateParam,
  TemplateParamFields,
  TemplateQuery,
  hasPdfProtection,
} from './index';
import { zodReportLocale } from './i18n';

// ---- Перенос шаблонов между средами (§33) ----

export const TRANSFER_FORMAT = 'carbone-reports/templates';
export const TRANSFER_FORMAT_VERSION = 2;
export const TRANSFER_MANIFEST_FILE = 'manifest.json';
export const TRANSFER_FILE_EXT = '.crt.zip';

/** Лимиты архива (§33.2); лимит manifest.json проверяется и при выгрузке, и при загрузке. */
export const MAX_TRANSFER_MANIFEST_BYTES = 20 * 1024 * 1024;
export const MAX_TRANSFER_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const MAX_TRANSFER_UNPACKED_BYTES = 200 * 1024 * 1024;
export const MAX_TRANSFER_ENTRIES = 1000;
/** Шаблонов в одном архиве и идентификаторов в запросе выгрузки. */
export const MAX_TRANSFER_TEMPLATES = 200;

/** Путь файла шаблона в архиве: нумерация с 1 по порядку в манифесте. */
export const transferFilePath = (index: number, ext: TemplateExt) =>
  `templates/${index + 1}/template.${ext}`;

/** Путь приложенного PDF в архиве: templates/<n>/attachments/<m>.pdf, нумерация с 1 (§36.6). */
export const transferAttachmentPath = (index: number, n: number) =>
  `templates/${index + 1}/attachments/${n + 1}.pdf`;

export const ExportTemplatesBody = z.object({
  ids: z
    .array(z.uuid('v:invalidId').transform((id) => id.toLowerCase()))
    .min(1)
    .max(MAX_TRANSFER_TEMPLATES),
});
export type ExportTemplatesBody = z.infer<typeof ExportTemplatesBody>;

/**
 * Источник данных — только для сведения и сопоставления по имени; пароль и CA не выгружаются.
 * Настройки подключения выгружает только `admin`: в архиве редактора — одно имя (§43.2).
 */
export const TransferDatasource = z.strictObject({
  name: z.string().min(1),
  host: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().min(1).optional(),
  username: z.string().optional(),
  sslMode: SslMode.optional(),
});
export type TransferDatasource = z.infer<typeof TransferDatasource>;

/**
 * Подключение шаблона сверх подключения по умолчания: запросы и параметры ссылаются по имени.
 * Настройки подключения — только в архиве администратора; у редактора — одно имя (§43.2).
 */
export const TransferExtraDatasource = z.strictObject({
  name: z.string().min(1).max(200),
  host: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().min(1).optional(),
  username: z.string().optional(),
  sslMode: SslMode.optional(),
});
export type TransferExtraDatasource = z.infer<typeof TransferExtraDatasource>;

const SortOrder = z.number().int().min(0);

/** Запрос шаблона: поля TemplateQuery (ключ, SQL, режим) + порядок и подключение. */
export const TransferQuery = z.strictObject({
  key: TemplateQuery.shape.key,
  sql: TemplateQuery.shape.sql,
  mode: QueryMode,
  sortOrder: SortOrder,
  /** Имя подключения запроса; null — подключение шаблона. */
  datasource: z.string().min(1).max(200).nullable(),
});
export type TransferQuery = z.infer<typeof TransferQuery>;
const TransferQueryLoose = TransferQuery.extend({
  datasource: TransferQuery.shape.datasource.optional(),
});

/**
 * Параметр шаблона: все поля `template_params` без id/templateId — схема TemplateParam + порядок.
 * Подключение в манифесте — имя (`datasource`), не id; refineTemplateParam проверяет id,
 * поэтому для type='query' подставляем заглушку: «подключение задано» сверяется по datasource.
 */
const MANIFEST_DS_PLACEHOLDER = '00000000-0000-4000-8000-000000000000';
const TransferParamBase = TemplateParamFields.omit({ datasourceId: true })
  .extend({
    sortOrder: SortOrder,
    /** Имя подключения вариантов SQL-списка; null — подключение шаблона. */
    datasource: z.string().min(1).max(200).nullable(),
  })
  .strict();
type TransferParamBase = z.infer<typeof TransferParamBase>;
const checkTransferParam = (
  p: Omit<TransferParamBase, 'datasource'> & { datasource?: string | null },
  ctx: z.RefinementCtx,
) =>
  refineTemplateParam(
    {
      ...p,
      datasourceId:
        p.type === 'query' || p.datasource != null ? MANIFEST_DS_PLACEHOLDER : undefined,
    },
    ctx,
  );
export const TransferParam = TransferParamBase.superRefine(checkTransferParam);
export type TransferParam = z.infer<typeof TransferParam>;
const TransferParamLoose = TransferParamBase.extend({
  datasource: TransferParamBase.shape.datasource.optional(),
}).superRefine(checkTransferParam);

/** График шаблона (§35.6): ключ, порядок и настройки конструктора без ключа. */
export const TransferChart = z.strictObject({
  key: ChartKey,
  sortOrder: SortOrder,
  config: TemplateChartConfig,
});
export type TransferChart = z.infer<typeof TransferChart>;

/** Приложенный PDF шаблона (§36.6): файл в архиве, порядок и заявленный PDF/A. */
export const TransferAttachment = z.strictObject({
  file: z.string().min(1).max(200),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'v:transfer.sha256'),
  name: z.string().min(1).max(200),
  placement: PdfPlacement,
  sortOrder: SortOrder,
  pdfa: z.boolean(),
});
export type TransferAttachment = z.infer<typeof TransferAttachment>;

const uniqueBy = <T>(items: T[], pick: (t: T) => string): string | null => {
  const seen = new Set<string>();
  for (const it of items) {
    const k = pick(it);
    if (seen.has(k)) return k;
    seen.add(k);
  }
  return null;
};

/** Поля шаблона, которые использует проверка манифеста; строгая и loose-схемы ей совместимы. */
interface TemplateChecks {
  name: string;
  fileExt: TemplateExt;
  defaultOutput: OutputFormat;
  file: string;
  groups: string[];
  queries: { key: string; mode: 'list' | 'single' }[];
  params: { name: string }[];
  charts?: { key: string; config: { query: string } }[];
  pdfOptions?: z.infer<typeof PdfOptions>;
  pdfPasswordSet?: boolean;
  attachments?: { name: string; file: string; pdfa: boolean }[];
}

/** Путь файла закреплён только в TransferManifest: разбирать архив нужно им, не одним TransferTemplate. */
const transferTemplate = <QuerySchema extends z.ZodTypeAny, ParamSchema extends z.ZodTypeAny>(
  querySchema: QuerySchema,
  paramSchema: ParamSchema,
) =>
  z
    .strictObject({
      name: z.string().trim().min(1, 'v:nameRequired').max(255),
      description: z.string(),
      fileExt: TemplateExt,
      defaultOutput: OutputFormat,
      public: z.boolean(),
      /** Имя категории; `null` — без категории. */
      category: z.string().trim().min(1).max(100).nullable(),
      /** Имена групп доступа. */
      groups: z.array(z.string().trim().min(1).max(100)).max(1000),
      datasource: TransferDatasource,
      /** Прочие задействованные подключения (кроме подключения шаблона), в порядке первого появления. */
      extraDatasources: z.array(TransferExtraDatasource).optional(),
      queries: z.array(querySchema).max(1000),
      params: z.array(paramSchema).max(1000),
      charts: z.array(TransferChart).max(MAX_TEMPLATE_CHARTS).optional(),
      pdfOptions: PdfOptions.optional(),
      /** В исходной среде был пароль PDF (§37.4); сам пароль не переносится. Без пароля ключа нет. */
      pdfPasswordSet: z.boolean().optional(),
      /** Язык отчёта (§45.1); нет поля (выгрузки до 2.14.0) — при загрузке 'ru'. */
      reportLocale: zodReportLocale.optional(),
      attachments: z.array(TransferAttachment).max(MAX_PDF_ATTACHMENTS).optional(),
      /** Путь файла шаблона в архиве. */
      file: z.string().min(1).max(200),
      /** sha256 файла шаблона, hex в нижнем регистре. */
      sha256: z.string().regex(/^[0-9a-f]{64}$/, 'v:transfer.sha256'),
    })
    .superRefine((raw, ctx) => {
      // Дженерики zod отдают output как unknown; строгая и loose-схемы обе совместимы с TemplateChecks.
      const t = raw as unknown as TemplateChecks;
      const issue = (
        path: (string | number)[],
        message: string,
        params?: Record<string, string | number>,
      ) => ctx.addIssue({ code: 'custom', path, message, params });
      if (!outputFormatsFor(t.fileExt).includes(t.defaultOutput))
        issue(['defaultOutput'], 'v:transfer.formatUnavailable', {
          format: t.defaultOutput,
          ext: t.fileExt,
        });
      if (!t.file.endsWith(`/template.${t.fileExt}`))
        issue(['file'], 'v:transfer.fileExt', { ext: t.fileExt });
      const dupGroup = uniqueBy(t.groups, (g) => g.toLowerCase());
      if (dupGroup !== null) issue(['groups'], 'v:transfer.groupDuplicate', { name: dupGroup });
      const dupKey = uniqueBy(t.queries, (q) => q.key);
      if (dupKey !== null) issue(['queries'], 'v:transfer.queryDuplicate', { key: dupKey });
      const dupParam = uniqueBy(t.params, (p) => p.name);
      if (dupParam !== null) issue(['params'], 'v:transfer.paramDuplicate', { name: dupParam });
      const charts = t.charts ?? [];
      const dupChart = uniqueBy(charts, (c) => c.key);
      if (dupChart !== null) issue(['charts'], 'v:transfer.chartDuplicate', { key: dupChart });
      charts.forEach((c, i) => {
        const q = t.queries.find((x) => x.key === c.config.query);
        if (!q)
          issue(['charts', i, 'config', 'query'], 'v:transfer.chartNoQuery', {
            query: c.config.query,
          });
        else if (q.mode !== 'list')
          issue(['charts', i, 'config', 'query'], 'v:transfer.chartQueryList', {
            query: c.config.query,
          });
      });
      if (charts.length > 0 && t.queries.some((q) => q.key === 'charts'))
        issue(['queries'], 'v:chart.chartsKeyTaken');
      if (t.pdfOptions?.pdfa) {
        (t.attachments ?? []).forEach((a, i) => {
          if (!a.pdfa)
            issue(['attachments', i, 'pdfa'], 'v:pdf.attachmentNotPdfa', { name: a.name });
        });
      }
      if (t.pdfOptions?.pdfa && hasPdfProtection(t.pdfOptions, t.pdfPasswordSet ?? false))
        issue(['pdfOptions', 'pdfa'], PDF_PROTECTION_PDFA_MESSAGE);
      if (t.pdfOptions?.signature && hasPdfProtection(t.pdfOptions, t.pdfPasswordSet ?? false))
        issue(['pdfOptions', 'signature'], PDF_SIGNATURE_PROTECTION_MESSAGE);
    });
export const TransferTemplate = transferTemplate(TransferQuery, TransferParam);
export type TransferTemplate = z.infer<typeof TransferTemplate>;
const TransferTemplateLoose = transferTemplate(TransferQueryLoose, TransferParamLoose);

const transferManifest = <VersionSchema extends z.ZodTypeAny, TemplateSchema extends z.ZodTypeAny>(
  versionSchema: VersionSchema,
  templateSchema: TemplateSchema,
) =>
  z
    .strictObject({
      format: z.literal(TRANSFER_FORMAT),
      formatVersion: versionSchema,
      appVersion: z.string(),
      /** ISO-8601, UTC. */
      exportedAt: z.iso.datetime(),
      templates: z.array(templateSchema).min(1).max(MAX_TRANSFER_TEMPLATES),
    })
    .superRefine((raw, ctx) => {
      // См. transferTemplate: дженерики отдают unknown, обе схемы совместимы с TemplateChecks.
      const m = raw as unknown as { templates: TemplateChecks[] };
      const dupName = m.templates.findIndex(
        (t, i) => m.templates.findIndex((o) => o.name.toLowerCase() === t.name.toLowerCase()) !== i,
      );
      if (dupName >= 0)
        ctx.addIssue({
          code: 'custom',
          path: ['templates', dupName, 'name'],
          message: 'v:transfer.nameDuplicate',
          params: { name: m.templates[dupName]!.name },
        });
      m.templates.forEach((t, i) => {
        if (t.file !== transferFilePath(i, t.fileExt))
          ctx.addIssue({
            code: 'custom',
            path: ['templates', i, 'file'],
            message: 'v:transfer.pathExpected',
            params: { path: transferFilePath(i, t.fileExt) },
          });
        (t.attachments ?? []).forEach((a, n) => {
          if (a.file !== transferAttachmentPath(i, n))
            ctx.addIssue({
              code: 'custom',
              path: ['templates', i, 'attachments', n, 'file'],
              message: 'v:transfer.pathExpected',
              params: { path: transferAttachmentPath(i, n) },
            });
        });
      });
    });
export const TransferManifest = transferManifest(
  z.literal(TRANSFER_FORMAT_VERSION),
  TransferTemplate,
);
export type TransferManifest = z.infer<typeof TransferManifest>;

/** Манифест текущего или предыдущего формата; поля подключений v2 при разборе необязательны. */
export const TransferManifestLoose = transferManifest(
  z.union([z.literal(1), z.literal(2)]),
  TransferTemplateLoose,
);
export type TransferManifestLoose = z.infer<typeof TransferManifestLoose>;

/** Приводит архив v1 к текущей модели: отсутствующее имя означает подключение шаблона. */
export function normalizeTransferManifest(loose: TransferManifestLoose): TransferManifest {
  return {
    ...loose,
    formatVersion: TRANSFER_FORMAT_VERSION,
    templates: loose.templates.map((t) => ({
      ...t,
      queries: t.queries.map((q) => ({ ...q, datasource: q.datasource ?? null })),
      params: t.params.map((p) => ({ ...p, datasource: p.datasource ?? null })),
    })),
  };
}

// ---- Загрузка архива (§33.2) ----

export const ImportAction = z.enum(['create', 'update', 'copy', 'skip']);
export type ImportAction = z.infer<typeof ImportAction>;

/**
 * Решение по шаблону архива; `datasourceMap` содержит локальный id для каждого имени подключения
 * из предпросмотра и обязательна для всех действий, кроме `skip`;
 * `targetId` — обновляемый шаблон из `existing` предпросмотра: обязателен для `update`, иначе запрещён.
 */
export const ImportDecision = z
  .strictObject({
    index: z.number().int().min(0),
    action: ImportAction,
    datasourceMap: z
      .record(
        z.string().min(1).max(200),
        z.uuid('v:invalidDatasourceId').transform((id) => id.toLowerCase()),
      )
      .optional(),
    targetId: z
      .uuid('v:invalidTemplateId')
      .transform((id) => id.toLowerCase())
      .nullish(),
    /** `existing[].updatedAt` выбранного шаблона из предпросмотра — как есть, без преобразований. */
    targetUpdatedAt: z.string().max(64).nullish(),
  })
  .superRefine((d, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (d.action === 'update') {
      if (!d.targetId) issue('targetId', 'v:import.targetRequired');
      if (!d.targetUpdatedAt) issue('targetUpdatedAt', 'v:import.targetUpdatedAtRequired');
    } else {
      if (d.targetId) issue('targetId', 'v:import.targetOnlyUpdate');
      if (d.targetUpdatedAt) issue('targetUpdatedAt', 'v:import.targetUpdatedAtOnlyUpdate');
    }
  });
export type ImportDecision = z.infer<typeof ImportDecision>;

/** Поле `decisions` запроса `POST /api/templates/import` (JSON): по решению на каждый шаблон архива. */
export const ImportDecisions = z.array(ImportDecision).min(1).max(MAX_TRANSFER_TEMPLATES);
export type ImportDecisions = z.infer<typeof ImportDecisions>;

/** Шаблон этой среды, совпавший по имени. */
export interface ImportExisting {
  id: string;
  name: string;
  /**
   * Время последнего изменения, ISO-8601 UTC с микросекундами (`…T10:00:00.123456Z`).
   * Для `update` передаётся без изменений в `targetUpdatedAt`: шаблон, изменённый после
   * предпросмотра, не обновляется (409).
   */
  updatedAt: string;
  /** Действующая блокировка редактирования (§38.2): обновление будет отклонено. */
  lockedBy: { login: string } | null;
}

/** Строка предпросмотра: шаблон архива и что с ним будет в этой среде. */
export interface ImportPreviewItem {
  /** Номер шаблона в архиве, с 0 — его же передают в `decisions`. */
  index: number;
  name: string;
  description: string;
  fileExt: TemplateExt;
  /**
   * Шаблоны этой среды с тем же именем (точное совпадение), изменённые последними — первыми;
   * пусто — совпадения нет. Для `update` один из них передаётся в `targetId`.
   */
  existing: ImportExisting[];
  /** Подключения архива и единственные локальные совпадения по имени, в порядке первого появления. */
  datasources: {
    name: string;
    match: string | null;
    /** Настройки из архива администратора; у архива редактора — null. */
    connection: TransferExtraDatasource | null;
  }[];
  category: string | null;
  /** `false` — категории нет: будет создана (или пропущена — см. `categorySkipped`); без категории — `true`. */
  categoryExists: boolean;
  /** `true` — категории нет, а создаёт категории только `admin`: шаблон загрузится без неё (§43.3). */
  categorySkipped: boolean;
  groups: string[];
  /** Группы, которых нет в этой среде: при загрузке пропускаются. */
  missingGroups: string[];
  /** Ошибки проверки шаблона; такой шаблон можно только пропустить. */
  errors: string[];
  /** В архиве у шаблона был пароль PDF: он не переносится (§37.4). */
  pdfPasswordSet: boolean;
}

/** Ответ `POST /api/templates/import/preview`. */
export interface ImportPreview {
  appVersion: string;
  exportedAt: string;
  templates: ImportPreviewItem[];
}

/** Итог по шаблону архива. */
export interface ImportResultItem {
  index: number;
  action: ImportAction;
  /** Имя шаблона после загрузки (у копии — «<имя> (N)»). */
  name: string;
  /** id созданного или обновлённого шаблона; у `skip` — `null`. */
  id: string | null;
}

/** Ответ `POST /api/templates/import`. */
export interface ImportResult {
  templates: ImportResultItem[];
}
