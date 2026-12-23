import { z } from 'zod';
import { TemplateChart } from './charts';
import { PdfOptions, TemplateAttachment } from './pdf-options';
import { TemplateEditingBy } from './edit-lock';
import { RunSignature, SignMethod } from './signature';
import { Locale, zodReportLocale } from './i18n';
import { checkReadOnlySql } from './sql-readonly';
import { ChatTurn } from './assistant';
import { SheetSnapshot } from './sheet';

export * from './charts';
export * from './sheet';
export * from './pdf-options';
export * from './signature';
export * from './edit-lock';
export * from './sql-scan';
export * from './sql-readonly';
export * from './assistant';

export const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const notReserved = (s: string) => !RESERVED_NAMES.has(s);
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const Role = z.enum(['admin', 'editor', 'access_manager', 'user']);
export type Role = z.infer<typeof Role>;

export const TemplateExt = z.enum(['docx', 'xlsx', 'odt', 'ods', 'pptx']);
export type TemplateExt = z.infer<typeof TemplateExt>;

export const OutputFormat = z.enum(['pdf', 'docx', 'xlsx', 'odt', 'ods', 'pptx']);
export type OutputFormat = z.infer<typeof OutputFormat>;

const FORMATS_BY_EXT: Record<TemplateExt, OutputFormat[]> = {
  docx: ['pdf', 'docx', 'odt'],
  odt: ['pdf', 'docx', 'odt'],
  xlsx: ['pdf', 'xlsx', 'ods'],
  ods: ['pdf', 'xlsx', 'ods'],
  pptx: ['pdf', 'pptx'],
};

export function outputFormatsFor(ext: TemplateExt): OutputFormat[] {
  return FORMATS_BY_EXT[ext];
}

export const ParamType = z.enum(['string', 'number', 'date', 'boolean', 'select', 'query']);
export type ParamType = z.infer<typeof ParamType>;

export const SelectOption = z.object({ value: z.string().min(1), label: z.string().min(1) });
export type SelectOption = z.infer<typeof SelectOption>;

export const ScalarValue = z.union([z.string(), z.number()]);
export const ParamValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(ScalarValue),
]);
export type ParamValue = z.infer<typeof ParamValue>;

export const MAX_PARAM_OPTIONS = 1000;

/** Issue «только чтение» (§47.1) у поля SQL; пустой SQL отклоняют свои правила (min(1), sqlRequired). */
function readOnlyIssue(
  sql: string | null | undefined,
): { message: string; params: { found: string } } | null {
  if (!sql || !sql.trim()) return null;
  const r = checkReadOnlySql(sql, 'generic');
  return r.ok ? null : { message: 'v:sql.readOnlyOnly', params: { found: r.found } };
}

export const TemplateParamFields = z.object({
  name: z.string().regex(IDENT_RE, 'v:identName').refine(notReserved, 'v:reservedName'),
  label: z.string().min(1),
  type: ParamType,
  required: z.boolean(),
  defaultValue: ParamValue,
  options: z.array(SelectOption).min(1).nullable(),
  /** Только для type=query: запрос вариантов к выбранному подключению; :name — ссылки на другие параметры. */
  sql: z.string().nullable().default(null),
  /** Только для type=query: подключение, в котором выполняется sql. */
  datasourceId: z.uuid().optional(),
  multiple: z.boolean().default(false),
});

export const refineTemplateParam = (
  p: z.infer<typeof TemplateParamFields>,
  ctx: z.RefinementCtx,
): void => {
  const issue = (path: string, message: string, params?: Record<string, string>) =>
    ctx.addIssue({ code: 'custom', path: [path], message, params });
  if (p.type === 'select' && !(p.options && p.options.length > 0))
    issue('options', 'v:param.selectNeedsOption');
  if (p.type === 'query') {
    if (!p.sql || !p.sql.trim()) issue('sql', 'v:param.sqlRequired');
    const ro = readOnlyIssue(p.sql);
    if (ro) issue('sql', ro.message, ro.params);
    if (p.options !== null) issue('options', 'v:param.sqlNoOptions');
    if (!p.datasourceId) issue('datasourceId', 'v:param.datasourceRequired');
    if (Array.isArray(p.defaultValue) && !p.multiple)
      issue('defaultValue', 'v:param.multipleDefaults');
  } else {
    if (p.sql !== null) issue('sql', 'v:param.sqlOnlyQuery');
    if (p.datasourceId) issue('datasourceId', 'v:param.datasourceForbidden');
    if (p.multiple) issue('multiple', 'v:param.multipleOnlyQuery');
    if (Array.isArray(p.defaultValue)) issue('defaultValue', 'v:param.invalidValue');
  }
};
export const TemplateParam = TemplateParamFields.superRefine(refineTemplateParam);
export type TemplateParam = z.infer<typeof TemplateParam>;

/** Параметр в карточке шаблона: + имена параметров, на которые ссылается его SQL (у пользователя sql = null). */
export const TemplateParamDto = TemplateParamFields.extend({
  dependsOn: z.array(z.string()),
  /** Подключение вариантов SQL-списка; у пользователей скрыто (null), как sql. */
  datasourceId: z.uuid().nullable().optional(),
});
export type TemplateParamDto = z.infer<typeof TemplateParamDto>;

export const QueryMode = z.enum(['list', 'single']);
export type QueryMode = z.infer<typeof QueryMode>;

/** Область документа в снимке (§52.3). */
export const DocArea = z.enum(['body', 'header', 'footer']);
export type DocArea = z.infer<typeof DocArea>;

/** Лимиты снимка документа (§52.3) — общие для схемы и команды снимка в браузере. Пустой абзац
 *  и пустая ячейка считаются за 1 символ: иначе документ из пустых строк не тратит бюджет, и тело
 *  запроса чата превышает лимит сервера. */
export const DOC_SNAPSHOT_LIMITS = {
  chars: 30_000,
  cell: 500,
  tables: 30,
  blocks: 2000,
  rows: 500,
} as const;

export const DocSnapshotBlock = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('p'),
    text: z.string().max(DOC_SNAPSHOT_LIMITS.chars),
    area: DocArea,
  }),
  z.object({
    type: z.literal('table'),
    rows: z.array(z.array(z.string().max(DOC_SNAPSHOT_LIMITS.cell))).max(DOC_SNAPSHOT_LIMITS.rows),
    area: DocArea,
  }),
]);
export type DocSnapshotBlock = z.infer<typeof DocSnapshotBlock>;

/** Снимок текста документа, открытого в редакторе (§52.3): блоков ≤ 2000, строк таблицы ≤ 500,
 *  сумма символов ≤ 30 000 (абзац и ячейка — не меньше 1), таблиц ≤ 30. */
export const DocSnapshot = z
  .object({
    blocks: z.array(DocSnapshotBlock).max(DOC_SNAPSHOT_LIMITS.blocks),
    truncated: z.boolean(),
  })
  .superRefine((d, ctx) => {
    let chars = 0;
    let tables = 0;
    for (const b of d.blocks) {
      if (b.type === 'p') chars += Math.max(1, b.text.length);
      else {
        tables += 1;
        for (const row of b.rows) for (const cell of row) chars += Math.max(1, cell.length);
      }
    }
    if (chars > DOC_SNAPSHOT_LIMITS.chars)
      ctx.addIssue({ code: 'custom', path: ['blocks'], message: 'too many characters' });
    if (tables > DOC_SNAPSHOT_LIMITS.tables)
      ctx.addIssue({ code: 'custom', path: ['blocks'], message: 'too many tables' });
  });
export type DocSnapshot = z.infer<typeof DocSnapshot>;

/** Черновик редактора шаблона, который панель ассистента передаёт в запросе (§51.3). */
export const EditorDraft = z
  .object({
    /** Подключение по умолчанию для новых запросов и SQL-параметров. */
    datasourceId: z.uuid(),
    queries: z
      .array(
        z.object({
          key: z.string().max(100),
          mode: QueryMode,
          sql: z.string().max(20_000),
          datasourceId: z.uuid(),
        }),
      )
      .max(30),
    params: z.array(TemplateParam).max(50),
    /** Снимок документа (§52.3): только если редактор умеет формировать документ. */
    document: DocSnapshot.optional(),
    /** Браузер умеет менять документ (createConnector) — включает инструменты этапа 3. */
    documentAutomation: z.literal(true).optional(),
    /** Снимок листа (§53.2): редактор открыт на xlsx/ods; вместе с document не передаётся. */
    sheet: SheetSnapshot.optional(),
  })
  .refine((d) => !(d.sheet && d.document), { message: 'sheet and document are exclusive' });
export type EditorDraft = z.infer<typeof EditorDraft>;

export const AssistantChatBody = z.object({
  messages: z.array(ChatTurn).min(1).max(20),
  page: z.object({
    path: z.string().max(500),
    reportId: z.string().max(100).optional(),
    templateId: z.string().max(100).optional(),
    editor: EditorDraft.optional(),
  }),
});
export type AssistantChatBody = z.infer<typeof AssistantChatBody>;

export const TemplateQuery = z.object({
  key: z
    .string()
    .regex(IDENT_RE, 'v:identKey')
    .refine((k) => k !== 'params', 'v:query.paramsReserved')
    .refine(notReserved, 'v:reservedName'),
  sql: z
    .string()
    .trim()
    .min(1)
    .superRefine((sql, ctx) => {
      const ro = readOnlyIssue(sql);
      if (ro) ctx.addIssue({ code: 'custom', message: ro.message, params: ro.params });
    }),
  mode: QueryMode,
  /** Подключение, в котором выполняется запрос. */
  datasourceId: z.uuid(),
});
export type TemplateQuery = z.infer<typeof TemplateQuery>;

// ---- DTO ----

export const LoginBody = z.object({
  login: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(1024),
});
export type LoginBody = z.infer<typeof LoginBody>;

export const UserDto = z.object({
  id: z.string(),
  login: z.string(),
  role: Role,
  blocked: z.boolean(),
  groupIds: z.array(z.string()),
  createdAt: z.string(),
  /** Срок сертификата подписи (§39.1); null — не загружен. */
  certificateNotAfter: z.string().nullable(),
});
export type UserDto = z.infer<typeof UserDto>;

export const CreateUserBody = z.object({
  login: z.string().trim().min(3).max(64),
  password: z.string().min(8).max(1024),
  role: Role,
});
export type CreateUserBody = z.infer<typeof CreateUserBody>;

export const UpdateUserBody = z.object({
  password: z.string().min(8).max(1024).optional(),
  role: Role.optional(),
  blocked: z.boolean().optional(),
});
export type UpdateUserBody = z.infer<typeof UpdateUserBody>;

/** Пользователь в списке для выбора (`GET /api/users/directory`, §43.3). */
export const UserDirectoryEntry = z.object({ id: z.string(), login: z.string(), role: Role });
export type UserDirectoryEntry = z.infer<typeof UserDirectoryEntry>;

export const GroupDto = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  memberIds: z.array(z.string()),
  createdAt: z.string(),
});
export type GroupDto = z.infer<typeof GroupDto>;

export const GroupBody = z.object({
  name: z.string().trim().min(1, 'v:nameRequired').max(100),
  description: z.string().trim().max(1000).default(''),
});
export type GroupBody = z.infer<typeof GroupBody>;

/** PATCH: только переданные поля, без значений по умолчанию. */
export const GroupPatch = z.object({
  name: GroupBody.shape.name.optional(),
  description: z.string().trim().max(1000).optional(),
});
export type GroupPatch = z.infer<typeof GroupPatch>;

export const CategoryDto = z.object({
  id: z.string(),
  name: z.string(),
  sortOrder: z.number().int(),
  public: z.boolean(),
  groupIds: z.array(z.string()),
  templateCount: z.number().int(),
});
export type CategoryDto = z.infer<typeof CategoryDto>;

export const CategoryBody = z.object({
  name: z.string().trim().min(1, 'v:nameRequired').max(100),
  sortOrder: z.number().int().min(-1_000_000).max(1_000_000).default(0),
  public: z.boolean().default(false),
});
export type CategoryBody = z.infer<typeof CategoryBody>;

export const CategoryPatch = z.object({
  name: CategoryBody.shape.name.optional(),
  sortOrder: z.number().int().min(-1_000_000).max(1_000_000).optional(),
  public: z.boolean().optional(),
});
export type CategoryPatch = z.infer<typeof CategoryPatch>;

export const TemplateAccess = z.object({
  public: z.boolean(),
  categoryId: z.uuid('v:invalidId').nullable(),
  groupIds: z.array(z.uuid('v:invalidId')).max(1000),
});
export type TemplateAccess = z.infer<typeof TemplateAccess>;

/** Шаблон на странице «Доступ к отчётам» (§43.3): без содержимого шаблона. */
export const AccessTemplateRow = z.object({
  id: z.string(),
  name: z.string(),
  categoryId: z.string().nullable(),
  groupIds: z.array(z.string()),
  public: z.boolean(),
});
export type AccessTemplateRow = z.infer<typeof AccessTemplateRow>;

export const MembersBody = z.object({
  userIds: z.array(z.uuid('v:invalidId')).max(10000),
});
export type MembersBody = z.infer<typeof MembersBody>;

export const GroupIdsBody = z.object({
  groupIds: z.array(z.uuid('v:invalidId')).max(10000),
});
export type GroupIdsBody = z.infer<typeof GroupIdsBody>;

export const SslMode = z.enum(['disable', 'require', 'verify']);
export type SslMode = z.infer<typeof SslMode>;

export const DatasourceKind = z.enum(['postgresql', 'mssql', 'trino']);
export type DatasourceKind = z.infer<typeof DatasourceKind>;

const PEM_CERT = '-----BEGIN CERTIFICATE-----';

const DatasourceCommonFields = {
  name: z.string().trim().min(1),
  host: z.string().trim().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().trim().min(1),
  /** Обязателен: без значения по умолчанию, чтобы старый клиент с `ssl: true` не откатился на disable. */
  sslMode: SslMode,
  /** CA-сертификат (PEM) для режима verify; null — системные корневые сертификаты. */
  sslCa: z
    .string()
    .trim()
    .nullable()
    .default(null)
    .transform((v) => (v ? v : null)),
};

const RelationalDatasourceFields = z.object({
  ...DatasourceCommonFields,
  kind: z.enum(['postgresql', 'mssql']).default('postgresql'),
  database: z.string().trim().min(1),
  /** При обновлении: undefined — пароль не меняется. */
  password: z.string().min(1).optional(),
});

const TrinoDatasourceFields = z.object({
  ...DatasourceCommonFields,
  kind: z.literal('trino'),
  catalog: z.string().trim().min(1),
  schema: z.string().trim().min(1).optional(),
  /** undefined — сохранить, null — удалить, непустая строка — заменить. */
  password: z.string().min(1).nullable().optional(),
});

export const DatasourceBody = z
  .discriminatedUnion('kind', [RelationalDatasourceFields, TrinoDatasourceFields])
  .superRefine((d, ctx) => {
    if (d.sslCa === null) return;
    if (d.sslMode !== 'verify') {
      ctx.addIssue({
        code: 'custom',
        path: ['sslCa'],
        message: 'v:datasource.caOnlyVerify',
      });
    } else if (!d.sslCa.includes(PEM_CERT)) {
      ctx.addIssue({
        code: 'custom',
        path: ['sslCa'],
        message: 'v:datasource.pemExpected',
      });
    }
  });
export type DatasourceBody = z.input<typeof DatasourceBody>;

export const DatasourceDto = z.object({
  kind: DatasourceKind,
  name: DatasourceCommonFields.name,
  host: DatasourceCommonFields.host,
  port: DatasourceCommonFields.port,
  database: z.string().nullable(),
  catalog: z.string().nullable().optional(),
  schema: z.string().nullable().optional(),
  username: DatasourceCommonFields.username,
  sslMode: SslMode,
  sslCa: z.string().nullable(),
  id: z.string(),
  createdAt: z.string(),
});
export type DatasourceDto = z.infer<typeof DatasourceDto>;

/** Источник в выборе конструктора (`GET /api/datasources/options`, §43.3). */
export const DatasourceOption = z.object({
  id: z.string(),
  name: z.string(),
  kind: DatasourceKind,
});
export type DatasourceOption = z.infer<typeof DatasourceOption>;

/** Категория в карточке и списке шаблонов: достаточно для группировки каталога. */
export const TemplateCategoryRef = z.object({
  id: z.string(),
  name: z.string(),
  sortOrder: z.number().int(),
});
export type TemplateCategoryRef = z.infer<typeof TemplateCategoryRef>;

export const TemplateSummary = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  fileExt: TemplateExt,
  defaultOutput: OutputFormat,
  updatedAt: z.string(),
  category: TemplateCategoryRef.nullable(),
  /** Кто редактирует шаблон (§38.3): только в списке для администратора, иначе null. */
  editingBy: TemplateEditingBy.nullable(),
});
export type TemplateSummary = z.infer<typeof TemplateSummary>;

/** Элемент списка `scope=edit` (§43.3). */
export const TemplateEditSummary = TemplateSummary.extend({
  /** Владелец шаблона (§43.1); null — не назначен. */
  ownerId: z.string().nullable(),
  canDelete: z.boolean(),
});
export type TemplateEditSummary = z.infer<typeof TemplateEditSummary>;

export const TemplateDetails = TemplateSummary.extend({
  params: z.array(TemplateParamDto),
  outputFormats: z.array(OutputFormat),
  /** Шаблон разрешает подпись PDF (§39.2). */
  signatureAllowed: z.boolean(),
  /** Способ подписи шаблона (§42.1); null — подпись не разрешена. */
  signMethod: SignMethod.nullable(),
});
export type TemplateDetails = z.infer<typeof TemplateDetails>;

export const TemplateAdminDetails = TemplateDetails.extend({
  datasourceId: z.string(),
  version: z.number(),
  queries: z.array(TemplateQuery),
  /** Графики конструктора (§35.3), по порядку добавления. */
  charts: z.array(TemplateChart),
  /** Настройки PDF (§36.1). */
  pdfOptions: PdfOptions,
  /** Приложенные PDF-файлы в порядке итогового документа (§36.3). */
  attachments: z.array(TemplateAttachment),
  /** Задан пароль на открытие PDF (§37.1); сам пароль API не возвращает. */
  pdfPasswordSet: z.boolean(),
  /** Язык отчёта (§45.1): язык из LOCALES или 'user'. */
  reportLocale: zodReportLocale,
  lastSaveError: z.string().nullable(),
  /** Момент последней ошибки сохранения OnlyOffice (ISO); новая ошибка — новая метка. */
  lastSaveErrorAt: z.string().nullable(),
  /** Владелец шаблона (§43.1); null — не назначен. */
  ownerId: z.string().nullable(),
  /** Права текущего пользователя: удалить шаблон и вести список редакторов. */
  canDelete: z.boolean(),
  canManageEditors: z.boolean(),
});
export type TemplateAdminDetails = z.infer<typeof TemplateAdminDetails>;

/** Владелец и выданные редакторы шаблона (ответ `GET`/`PUT …/editors`, §43.3). */
export const TemplateEditors = z.object({
  ownerId: z.string().nullable(),
  userIds: z.array(z.string()),
});
export type TemplateEditors = z.infer<typeof TemplateEditors>;

export const TemplateEditorsBody = z.object({
  userIds: z.array(z.uuid('v:invalidId')).max(200),
});
export type TemplateEditorsBody = z.infer<typeof TemplateEditorsBody>;

export const TemplateOwnerBody = z.object({ userId: z.uuid('v:invalidId') });
export type TemplateOwnerBody = z.infer<typeof TemplateOwnerBody>;

/** Тег с русскими буквами среди латинских (или русским корнем `с`/`С`): такой тег не находит данные. */
export const TagWarning = z.object({
  /** Тег целиком, вместе с фигурными скобками. */
  tag: z.string(),
  /** Слово, в котором смешаны алфавиты. */
  word: z.string(),
  /** Русские буквы этого слова. */
  letters: z.array(z.string()),
});
export type TagWarning = z.infer<typeof TagWarning>;

export const TemplateTagWarnings = z.object({
  /** Не более 20 первых. */
  warnings: z.array(TagWarning),
  /** Сколько всего тегов с предупреждением. */
  total: z.number(),
});
export type TemplateTagWarnings = z.infer<typeof TemplateTagWarnings>;

export const CreateTemplateBody = z.object({
  name: z.string().trim().min(1),
  description: z.string().default(''),
  datasourceId: z.uuid(),
  blank: z.enum(['docx', 'xlsx']),
});
export type CreateTemplateBody = z.infer<typeof CreateTemplateBody>;

export const UpdateTemplateBody = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  datasourceId: z.uuid().optional(),
  defaultOutput: OutputFormat.optional(),
  /** Язык отчёта (§45.1); менять может тот, у кого есть право правки (§43). */
  reportLocale: zodReportLocale.optional(),
});
export type UpdateTemplateBody = z.infer<typeof UpdateTemplateBody>;

export const ParamsInput = z.record(z.string(), ParamValue);
export type ParamsInput = z.infer<typeof ParamsInput>;

export const SelectOptionValue = z.object({ value: ScalarValue, label: z.string() });
export type SelectOptionValue = z.infer<typeof SelectOptionValue>;
export const ParamOptionsBody = z.object({ params: ParamsInput });
export type ParamOptionsBody = z.infer<typeof ParamOptionsBody>;
export type ParamOptionsResult = { options: SelectOptionValue[]; waitingFor?: string[] };

/** Формата при формировании нет (§24.4): лишний `format` zod отбрасывает. */
export const RenderBody = z.object({ params: ParamsInput });
export type RenderBody = z.infer<typeof RenderBody>;

export const PreviewBody = z.object({ params: ParamsInput, mode: z.enum(['data', 'pdf']) });
export type PreviewBody = z.infer<typeof PreviewBody>;

export const RunQueryBody = z.object({
  sql: z.string().trim().min(1),
  params: ParamsInput,
  /** Подключение, в котором выполняется запрос. */
  datasourceId: z.uuid().optional(),
});
export type RunQueryBody = z.infer<typeof RunQueryBody>;

export const RunQueryResult = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  truncated: z.boolean(),
});
export type RunQueryResult = z.infer<typeof RunQueryResult>;

export const RunDto = z.object({
  id: z.string(),
  templateId: z.string().nullable(),
  templateName: z.string().nullable(),
  templateVersion: z.number(),
  userId: z.string(),
  userLogin: z.string(),
  params: ParamsInput,
  /** Формат запуска до Плана 13; у запусков со снимком — null. */
  outputFormat: OutputFormat.nullable(),
  status: z.enum(['ok', 'error']),
  error: z.string().nullable(),
  fileAvailable: z.boolean(),
  /** Форматы, доступные для скачивания (§24.4). */
  formats: z.array(OutputFormat),
  /** Уже собранные форматы. */
  readyFormats: z.array(OutputFormat),
  /** Подпись запуска (§39.3); null — не подписан. */
  signature: RunSignature.nullable(),
  /** Можно подписать: снимок, ok, файл есть, подпись разрешена в снимке, ещё не подписан. */
  signable: z.boolean(),
  /** Способ подписи из снимка запуска (§42.6); null — подписать нельзя. */
  signMethod: SignMethod.nullable(),
  durationMs: z.number(),
  createdAt: z.string(),
});
export type RunDto = z.infer<typeof RunDto>;

export const RunsQuery = z.object({
  templateId: z.uuid().optional(),
  userId: z.uuid().optional(),
  status: z.enum(['ok', 'error']).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
export type RunsQuery = z.infer<typeof RunsQuery>;

export const RUNS_PAGE_SIZE = 50;

export const RunsPage = z.object({
  items: z.array(RunDto),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
});
export type RunsPage = z.infer<typeof RunsPage>;

export const ApiError = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});
export type ApiError = z.infer<typeof ApiError>;

export const IdParams = z.object({ id: z.uuid('v:invalidId') });
export type IdParams = z.infer<typeof IdParams>;

/** Где SQL сравнивает параметры — для подсказок `= :имя` против `= any(:имя)`. */
export interface SqlCompareRefs {
  /** Сразу после оператора сравнения: `= :имя` (без приведения к массиву `::type[]`). */
  scalar: string[];
  /** Ровно `any(:имя)`. */
  any: string[];
  /** `any(` без оператора перед ним: `col any(...)`, `col in any(...)`. */
  missingOperator: boolean;
}

/**
 * Разбор регулярками — только для подсказок. Комментарии, строки и идентификаторы в кавычках
 * вырезаются заранее, чтобы `:имя` в них не учитывалось.
 */
export function sqlCompareRefs(sql: string): SqlCompareRefs {
  const s = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, ' ');
  const names = (re: RegExp) => [...new Set([...s.matchAll(re)].map((m) => m[1]!))];
  return {
    // Оператор не должен быть хвостом @>, ->, #> и т.п.; приведение ::type[] — признак массива.
    scalar: names(/(?<![-@#~|&])(?:[=<>]|!=)\s*:([A-Za-z_]\w*)\b(?!\s*::\s*[A-Za-z_][\w ]*\[\])/g),
    any: names(/\bany\s*\(\s*:([A-Za-z_]\w*)\s*\)/gi),
    missingOperator: [...s.matchAll(/(\w+|[)\]])\s+any\s*\(/gi)].some(
      (m) => !/^(?:i?like|similar)$/i.test(m[1]!),
    ),
  };
}

// ---- Бэкапы (§26) ----

/** Имя бэкапа, из которого можно восстановить (§26.1). */
export const BACKUP_NAME_RE = /^(pre-restore-)?\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

export const BackupNameParams = z.object({
  name: z.string().regex(BACKUP_NAME_RE, 'v:backupName'),
});
export type BackupNameParams = z.infer<typeof BackupNameParams>;

export interface BackupDto {
  name: string;
  /** ISO-время UTC. */
  createdAt: string;
  dbSize: number | null;
  storageSize: number | null;
  lastMigration: string | null;
  kind: 'regular' | 'pre-restore';
  status: 'ok' | 'partial';
}

export type BackupPhase =
  | 'backup'
  | 'verify'
  | 'pre-backup'
  | 'maintenance'
  | 'db'
  | 'migrate'
  | 'storage'
  | 'redis'
  | 'done';

/** Цели повтора в состоянии «требуется восстановление» (§26.4). */
export interface RecoveryTargets {
  backup: string;
  preRestore: string | null;
}

export interface BackupOperationDto {
  id: string;
  type: 'backup' | 'restore';
  /** cron | логин | recovery-code */
  requestedBy: string;
  backup: string | null;
  phase: BackupPhase;
  status: 'running' | 'succeeded' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** Хвост журнала операции, до 500 строк. */
  log: string[];
  recovery: RecoveryTargets | null;
}

export type MaintenanceStatus =
  | { active: false }
  | {
      active: true;
      phase: BackupPhase;
      startedAt: string;
      backup: string;
      recovery: RecoveryTargets | null;
    };

export const RecoveryBody = z.object({
  code: z.string().trim().min(1, 'v:recoveryCodeRequired').max(64),
  target: z.enum(['same', 'pre-restore']),
});
export type RecoveryBody = z.infer<typeof RecoveryBody>;

/** Включённые функции — в ответах /api/auth/me и /api/auth/login. */
export interface Features {
  backups: boolean;
  /** ИИ-ассистент включён администратором (§50.2). */
  assistant: boolean;
}

/** Ответ /api/auth/me и /api/auth/login. */
export interface MeDto {
  id: string;
  login: string;
  role: Role;
  features: Features;
  /** Язык, выбранный пользователем (§44.1); null — не выбирал. */
  locale: Locale | null;
}

/** PUT /api/me/locale; null — «Как в браузере». */
export const LocaleBody = z.object({ locale: Locale.nullable() });
export type LocaleBody = z.infer<typeof LocaleBody>;

/** GET /api/i18n — без входа. */
export interface I18nInfo {
  defaultLocale: Locale;
}
