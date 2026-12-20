// ИИ-ассистент (§50): настройки подключения к модели, чат, карточка запуска.
import { z } from 'zod';
import type { OutputFormat, ParamValue, QueryMode, TemplateParam } from './index';
import type { SheetLayout } from './sheet';

const httpUrl = (v: string) => {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

/** PUT /api/admin/assistant. apiKey: строка — заменить, null — удалить, нет поля — не менять. */
export const AssistantSettingsBody = z
  .object({
    enabled: z.boolean(),
    baseUrl: z.string().trim().max(500),
    model: z.string().trim().max(200),
    apiKey: z.string().max(4000).nullable().optional(),
    extraInstructions: z.string().max(2000),
  })
  .superRefine((b, ctx) => {
    if (b.baseUrl !== '' && !httpUrl(b.baseUrl))
      ctx.addIssue({ code: 'custom', path: ['baseUrl'], message: 'v:assistantUrl' });
    if (b.enabled && b.baseUrl === '')
      ctx.addIssue({ code: 'custom', path: ['baseUrl'], message: 'v:assistantUrl' });
    if (b.enabled && b.model === '')
      ctx.addIssue({ code: 'custom', path: ['model'], message: 'v:assistantModel' });
  });
export type AssistantSettingsBody = z.infer<typeof AssistantSettingsBody>;

export interface AssistantSettingsDto {
  enabled: boolean;
  baseUrl: string;
  model: string;
  /** Ключ задан; сам ключ не возвращается никогда. */
  hasApiKey: boolean;
  extraInstructions: string;
}

/** POST /api/admin/assistant/test: несохранённые значения формы; без apiKey — сохранённый ключ. */
export const AssistantTestBody = z.object({
  baseUrl: z.string().trim().min(1, 'v:assistantUrl').max(500).refine(httpUrl, 'v:assistantUrl'),
  model: z.string().trim().min(1, 'v:assistantModel').max(200),
  apiKey: z.string().max(4000).nullable().optional(),
});
export type AssistantTestBody = z.infer<typeof AssistantTestBody>;

export type AssistantErrorCode = 'auth' | 'model' | 'unavailable' | 'limit';
export type AssistantTestResult =
  { ok: true } | { ok: false; code: AssistantErrorCode; message: string };

export const ChatTurn = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(4000),
});
export type ChatTurn = z.infer<typeof ChatTurn>;

// AssistantChatBody и EditorDraft объявлены в index.ts рядом с TemplateParam: значение-импорт
// из './index' здесь дал бы цикл загрузки (index реэкспортирует этот файл).
export const MAX_CARDS = 5;

export interface RunCardItem {
  label: string;
  value: string;
}

/** Предложенный ассистентом запуск (§50.3): запускает пользователь кнопкой. */
export interface RunCard {
  reportId: string;
  reportName: string;
  params: Record<string, ParamValue>;
  display: RunCardItem[];
  outputFormats: OutputFormat[];
  defaultOutput: OutputFormat;
}

export interface QueryCheckColumn {
  name: string;
  type: string;
}
/** Проба запроса с реальными данными (§53.4): вложенные колонки по полям-массивам; sampled — были ли строки. */
export type QueryProbeColumnType = 'number' | 'date' | 'text' | 'boolean';
export interface QueryProbeColumn {
  name: string;
  type: QueryProbeColumnType;
}
export type QueryProbe =
  | { ok: true; sampled: boolean; nested: { column: string; columns: QueryProbeColumn[] }[] }
  | { ok: false; error: string };

export type QueryCheck = { ok: true; columns: QueryCheckColumn[] } | { ok: false; error: string };

/** POST /api/templates/:id/queries/check и queries/probe — SQL в источнике запроса или default шаблона. */
export const CheckQueryBody = z.object({
  sql: z.string().trim().min(1).max(20_000),
  /** Источник существующего запроса; для нового можно не передавать — используется default шаблона. */
  datasourceId: z.uuid().optional(),
});
export type CheckQueryBody = z.infer<typeof CheckQueryBody>;

/** Схема источника для авторов (§51.2): только системный каталог. */
export type RelationKind = 'table' | 'view' | 'matview' | 'foreign';
export interface SchemaTable {
  schema: string;
  name: string;
  kind: RelationKind;
  comment: string | null;
}
export interface SchemaTableList {
  total: number;
  tables: SchemaTable[];
}
export interface SchemaColumn {
  name: string;
  type: string;
  notNull: boolean;
  comment: string | null;
}
export interface SchemaForeignKey {
  columns: string[];
  references: { schema: string; table: string; columns: string[] };
}
export interface SchemaTableDetails extends SchemaTable {
  columns: SchemaColumn[];
  primaryKey: string[];
  foreignKeys: SchemaForeignKey[];
}

/** Блок документа, предложенный ассистентом (§52.4); строки таблицы построены сервером, как у карточки table. */
export type DocBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'p'; text: string }
  | { type: 'table'; key: string; rows: string[][] };

/** Замена значения на тег; count — число вхождений в снимке документа. */
export interface ReplaceItem {
  find: string;
  tag: string;
  note?: string;
  count: number;
}

/** Замена в таблице документа: block — индекс блока снимка, отпечаток для сверки перед применением
 *  (строки заголовка, число ячеек и тексты строки headerRows — той, что станет строкой [i]). */
export interface ReplaceTable {
  block: number;
  headerRows: number;
  key: string;
  fingerprint: { header: string[][]; columns: number; sample: string[] };
  rowTags: (string | null)[];
  serviceRow: string[];
}

/**
 * Замена значения на тег в листе: ref — ячейка 'A1' снимка, find — текст ячейки или его часть,
 * встречается в ней ровно один раз; несколько пунктов одной ячейки не пересекаются.
 */
export interface SheetReplaceItem {
  ref: string;
  find: string;
  tag: string;
  note?: string;
}

/**
 * Строка таблицы листа: styleFrom — 0-based строка-образец (оформление и текст); cells — по ширине
 * таблицы: тег, '' — очистить, null — оставить текст образца (постоянный текст). Ячейки вне ширины
 * таблицы в новой строке: оформление копируется из styleFrom, значения очищаются.
 */
export interface SheetReplaceRow {
  styleFrom: number;
  cells: (string | null)[];
}

/**
 * Таблица листа для замены (§53.3); все номера 0-based, в координатах снимка (до применения).
 * Строки firstDataRow..lastDataRow (целиком, по всей ширине листа) заменяются строками rows;
 * rowShift = rows.length − (lastDataRow − firstDataRow + 1) — сдвиг всех строк ниже lastDataRow
 * (итог totals.row и адреса items) после применения таблицы. Таблица не применена (снята галочка,
 * отпечаток не совпал) — адреса items используются как есть. Содержимое рядом с таблицей в
 * удалённых строках данных теряется (модель предупреждает автора в explanation).
 * totals.cells[].col — абсолютная колонка листа; tag '' — очистить число примера в строке итога.
 */
export interface SheetReplaceTable {
  key: string;
  grouped: boolean;
  firstCol: number;
  headerRow: number;
  firstDataRow: number;
  lastDataRow: number;
  rowShift: number;
  fingerprint: { header: string[]; columns: number; sample: string[] };
  rows: SheetReplaceRow[];
  totals: { row: number; cells: { col: number; tag: string }[] } | null;
}

/** Карточка в ответе ассистента: запуск (§50.3) или предложение автору шаблона (§51). */
export type Card =
  | ({ type: 'run' } & RunCard)
  | {
      type: 'query';
      templateId: string;
      templateName: string;
      key: string;
      mode: QueryMode;
      sql: string;
      datasourceId: string;
      check: QueryCheck;
    }
  | { type: 'param'; templateId: string; templateName: string; param: TemplateParam }
  | { type: 'tags'; templateId: string; templateName: string; text: string; explanation: string }
  | {
      /** Таблица для документа (§51.8): заголовки, строка [i], служебная строка [i+1]. */
      type: 'table';
      templateId: string;
      templateName: string;
      key: string;
      rows: string[][];
      layout?: SheetLayout;
      explanation: string;
    }
  | {
      /** Таблица для листа (§53.3). */
      type: 'sheet';
      templateId: string;
      templateName: string;
      key: string;
      layout: SheetLayout;
      explanation: string;
    }
  | {
      /** Замены значений на теги и таблица в листе (§53.3). */
      type: 'sheetReplace';
      templateId: string;
      templateName: string;
      items: SheetReplaceItem[];
      table: SheetReplaceTable | null;
      explanation: string;
    }
  | {
      /** Документ целиком (§52.4): вставляется кнопкой автора. */
      type: 'document';
      templateId: string;
      templateName: string;
      blocks: DocBlock[];
      explanation: string;
    }
  | {
      /** Замены значений на теги и таблицы (§52.4). */
      type: 'replace';
      templateId: string;
      templateName: string;
      items: ReplaceItem[];
      tables: ReplaceTable[];
      explanation: string;
    };

export interface AssistantChatReply {
  reply: string;
  cards: Card[];
}
