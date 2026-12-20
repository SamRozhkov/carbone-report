// Авторские инструменты ассистента (§51.3): схема и проверка SQL — через эндпоинты шаблона
// от имени пользователя; предложения — карточки, шаблон не меняется.
import {
  type EditorDraft,
  ParamType,
  type QueryCheck,
  TemplateParam,
  TemplateQuery,
} from '@carbone-reports/shared';
import { z } from 'zod';
import { issueMessage } from '../../lib/errors';
import type { ToolSpec } from './llm';
import {
  columnKind,
  layoutTexts,
  type SheetColumn,
  sheetLabels,
  tableLayout,
} from './sheet-layout';
import { createColumnLookup, createPathChecker, memoInject } from './tag-paths';
import { type AgentTools, errorOf, type ToolContext, type ToolOutcome } from './tools';

export const AUTHOR_MAX_TOOL_CALLS = 12;
export const MAX_TAGS_TEXT = 2000;
const enc = encodeURIComponent;

export const str = (description: string) => ({ type: 'string', description });
const PARAM_SCHEMA = {
  type: 'object',
  description:
    'Template parameter. Only name, label and type are required; fields that do not apply may be omitted or null.',
  properties: {
    name: str('Identifier (letters, digits, _), not "params"'),
    label: str('Label shown to the user'),
    type: { type: 'string', enum: ParamType.options, description: 'Parameter type' },
    required: { type: 'boolean', description: 'Whether a value is required (default false)' },
    multiple: {
      type: 'boolean',
      description: 'Only for type query: several values may be chosen (default false)',
    },
    sql: str('Only for type query: read-only SQL returning value,label; null otherwise'),
    defaultValue: str(
      'Default value; null for none. Numbers and booleans may be given as strings ("5", "true")',
    ),
    options: {
      type: 'array',
      description: 'Only for type select: the choices; null otherwise',
      items: {
        type: 'object',
        properties: { value: { type: 'string' }, label: { type: 'string' } },
        required: ['value', 'label'],
      },
    },
  },
  required: ['name', 'label', 'type'],
};

/**
 * Схема даёт defaultValue строкой: число и логическое значение приводим по типу параметра,
 * иначе сохранение шаблона отклонит карточку (checkParamDefaults). Неприводимое — как есть.
 */
function typedDefault(type: unknown, v: unknown): unknown {
  if (typeof v !== 'string') return v;
  if (type === 'number') {
    const n = Number(v);
    return v.trim() !== '' && Number.isFinite(n) ? n : v;
  }
  if (type === 'boolean') {
    const b = v.trim().toLowerCase();
    return b === 'true' ? true : b === 'false' ? false : v;
  }
  return v;
}

/** Строгие модели (GigaChat) шлют пустые строки и массивы вместо null — приводим к схеме. */
function normalizeParam(raw: unknown, datasourceId: string): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const p = raw as Record<string, unknown>;
  const empty = (v: unknown) => v === undefined || v === '' || (Array.isArray(v) && !v.length);
  return {
    ...p,
    required: p.required ?? false,
    multiple: p.multiple ?? false,
    defaultValue: empty(p.defaultValue) ? null : typedDefault(p.type, p.defaultValue),
    options: empty(p.options) ? null : p.options,
    sql: p.type !== 'query' || empty(p.sql) ? null : p.sql,
    datasourceId: p.type === 'query' ? datasourceId : undefined,
  };
}

/** Столбцы таблицы запроса-списка (§51.8) — и в propose_table, и в блоке table propose_document. */
export const TableColumnsArg = z
  .array(
    z.object({
      header: z.string().max(200),
      column: z.string().min(1).max(200),
      format: z.string().max(500).nullish(),
    }),
  )
  .min(1)
  .max(20);

/** JSON-схема тех же столбцов для модели. */
export const TABLE_COLUMNS_SCHEMA = {
  type: 'array',
  description: 'Table columns, left to right (1 to 20)',
  items: {
    type: 'object',
    properties: {
      header: str('Column header text'),
      column: str('Result column of the query'),
      format: str(
        "Optional Carbone formatters without braces, e.g. formatC(2) or formatN(2):ifEmpty('-')",
      ),
    },
    required: ['header', 'column'],
  },
};

const SPECS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'get_template_design',
      description:
        'Current (possibly unsaved) queries and parameters of the open template, and how query results map to Carbone tag paths.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_tables',
      description:
        'Tables and views visible to the database user of the selected query data source (or template default for a new query). search: substring of name or comment.',
      parameters: {
        type: 'object',
        properties: {
          search: str('Substring of table name or comment'),
          key: str('Existing query key to use its data source; omit for a new query'),
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'describe_table',
      description:
        'Columns with types, primary key and foreign keys of a table. name: "table" or "schema.table".',
      parameters: {
        type: 'object',
        properties: {
          name: str('Table name, optionally schema-qualified'),
          key: str('Existing query key to use its data source; omit for a new query'),
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_sql',
      description:
        'Validate a read-only SQL query against the data source without fetching rows: returns result columns with types, or the error. :name placeholders are parameters.',
      parameters: {
        type: 'object',
        properties: {
          sql: str('SQL query'),
          key: str('Existing query key to use its data source; omit for a new query'),
        },
        required: ['sql'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_query',
      description:
        'Propose a template query to the author (a card with an apply button). mode: "list" (rows → d.<key>[i]) or "single" (first row → d.<key>). Check the SQL with check_sql first.',
      parameters: {
        type: 'object',
        properties: {
          key: str('Query key: identifier, not "params"'),
          mode: str('list or single'),
          sql: str('Read-only SQL'),
        },
        required: ['key', 'mode', 'sql'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_param',
      description: 'Propose a template parameter to the author (a card with an apply button).',
      parameters: { type: 'object', properties: { param: PARAM_SCHEMA }, required: ['param'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_tags',
      description:
        'Propose a fragment of Carbone tags for the document, with a short explanation (a card with a copy button). Only Carbone syntax: {d.…} tags, no Handlebars/Mustache blocks.',
      parameters: {
        type: 'object',
        properties: { text: str('Tags fragment'), explanation: str('Short explanation') },
        required: ['text', 'explanation'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_table',
      description:
        'Propose a document table for a list-mode query (a card the author pastes into the document as a real table). The server builds the header row, the {d.<key>[i].<column>} row and the {d.<key>[i+1]…} row; columns must be result columns of the query.',
      parameters: {
        type: 'object',
        properties: {
          key: str('Key of a list-mode query of the template'),
          columns: TABLE_COLUMNS_SCHEMA,
          explanation: str('Short explanation'),
        },
        required: ['key', 'columns', 'explanation'],
      },
    },
  },
];

const ARGS = {
  get_template_design: z.object({}),
  list_tables: z.object({
    search: z.string().max(200).optional(),
    key: z.string().max(100).optional(),
  }),
  describe_table: z.object({
    name: z.string().min(1).max(200),
    key: z.string().max(100).optional(),
  }),
  check_sql: z.object({
    sql: z.string().min(1).max(20_000),
    key: z.string().max(100).optional(),
  }),
  propose_query: z.object({ key: z.string(), mode: z.string(), sql: z.string().max(20_000) }),
  propose_param: z.object({ param: z.unknown() }),
  propose_tags: z.object({
    text: z.string().min(1).max(MAX_TAGS_TEXT),
    explanation: z.string().max(1000),
  }),
  propose_table: z.object({
    key: z.string().min(1).max(200),
    columns: TableColumnsArg,
    explanation: z.string().max(1000),
  }),
};

/** Сообщения схемы для модели — по-английски: в issue ключи каталога `v:…`, а не текст. */
export const issuesText = (issues: z.core.$ZodIssue[]) =>
  issues
    .map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${issueMessage(i, 'en')}`)
    .join('; ');

/** Тег Carbone: данные d., дополнение c., перевод t(…), псевдоним #имя = … или $имя. */
const CARBONE_TAG = /^(?:[dc](?:[.[]|$)|t\(|\$\w|#\w+\s*=)/;
const TAGS_HINT =
  'Carbone has no {#each}/{#if}/{/each} blocks, no {{ }} and no loop variables: every tag starts with d. (data), c., t(, #alias = or $alias. ' +
  'To repeat a table row, put {d.<key>[i].<column>} tags in one row and {d.<key>[i+1].<column>} in the first cell of the next row (other cells empty); that row is not printed. ' +
  "Conditions: {d.x:ifEQ(1):show('yes'):elseShow('no')}.";

/** Теги не из Carbone (Handlebars, Mustache, {item.x}) — текст ошибки для модели; null — фрагмент годится. */
export function tagsError(text: string): string | null {
  const bad = new Set<string>();
  if (/\{\{|\}\}/.test(text)) bad.add('{{ }}');
  for (const m of text.matchAll(/\{([^{}]*)\}/g)) {
    if (!CARBONE_TAG.test(m[1]!.trim())) bad.add(m[0]);
  }
  if (bad.size === 0) return null;
  return `not Carbone syntax: ${[...bad].slice(0, 5).join(', ')}. ${TAGS_HINT}`;
}

/** Цепочка форматтеров без скобок тега: formatC(2) или formatN(2):ifEmpty('-'). */
const FORMATTER = String.raw`[A-Za-z]\w*(?:\((?:'[^']*'|"[^"]*"|[^()'"])*\))?`;
const FORMAT = new RegExp(`^${FORMATTER}(?::${FORMATTER})*$`);
export const formatError = (f: string) =>
  /[{}]/.test(f) || !FORMAT.test(f)
    ? `invalid format "${f}": Carbone formatters without braces, e.g. formatC(2) or formatN(2):ifEmpty('-')`
    : null;

/** Символы, с которыми имя не войдёт в путь тега Carbone; кириллица допустима. */
export const BAD_PATH = /[\s{}[\].:,'"|]/;
export const pathError = (name: string) =>
  `"${name}" cannot be used in a Carbone tag path; alias the column in the query SQL with a simple name (e.g. select x as total_sum) and propose the query again`;

/**
 * Формулы Excel в ячейках листа (§53.1): текст, начинающийся с «=», станет формулой — ошибка
 * для модели; null — формул нет.
 */
export function formulaError(texts: string[]): string | null {
  const bad = texts.filter((t) => t.trimStart().startsWith('='));
  if (!bad.length) return null;
  return `formulas are not allowed: ${bad
    .slice(0, 5)
    .map((t) => JSON.stringify(t))
    .join(
      ', ',
    )} start with "="; write plain text or Carbone tags, totals are built by the server with Carbone aggregators`;
}

export type TableColumn = { header: string; column: string; format?: string | null };

/** Строки таблицы (§51.8): заголовки, строка [i], служебная [i+1] — первая ячейка, прочие пустые. */
function tableRows(key: string, columns: TableColumn[]): string[][] {
  const tag = (c: TableColumn) => `{d.${key}[i].${c.column}${c.format ? `:${c.format}` : ''}}`;
  return [
    columns.map((c) => c.header),
    columns.map(tag),
    columns.map((c, i) => (i === 0 ? `{d.${key}[i+1].${c.column}}` : '')),
  ];
}

const tagPaths = (draft: EditorDraft) => ({
  ...Object.fromEntries(
    draft.queries.map((q) => [
      q.key,
      q.mode === 'single' ? `d.${q.key}.<column>` : `d.${q.key}[i].<column>`,
    ]),
  ),
  params: 'd.params.<name>',
});

/** Контекст сверки с черновиком: эндпоинты шаблона от имени пользователя. */
export type DraftContext = Pick<ToolContext, 'inject' | 'onError'> & {
  templateId: string;
  draft: EditorDraft;
};

/**
 * Ключ запроса-списка черновика и колонки из проверки его SQL (§51.8): текст ошибки для модели
 * или null. Проверка не прошла или эндпоинт ответил ошибкой — «check failed».
 */
export async function listQueryError(
  ctx: DraftContext,
  tool: string,
  key: string,
  columns: string[],
): Promise<string | null> {
  if (BAD_PATH.test(key)) return pathError(key);
  const query = ctx.draft.queries.find((q) => q.key === key && q.mode === 'list');
  if (!query) {
    const keys = ctx.draft.queries.filter((q) => q.mode === 'list').map((q) => q.key);
    return `"${key}" is not a list-mode query of the template; list-mode queries: ${keys.join(', ') || 'none'}`;
  }
  const r = await ctx.inject('POST', `/api/templates/${enc(ctx.templateId)}/queries/check`, {
    sql: query.sql,
    datasourceId: query.datasourceId,
  });
  if (r.status !== 200) {
    ctx.onError?.(tool, r.status, r.body);
    return `check failed: ${errorOf(r).error}`;
  }
  const check = r.body as QueryCheck;
  if (!check.ok) return `check failed: ${check.error}`;
  const names = check.columns.map((c) => c.name);
  const unknown = columns.filter((c) => !names.includes(c));
  if (unknown.length)
    return `unknown columns ${unknown.join(', ')}; columns of "${key}": ${names.join(', ')}`;
  const bad = columns.find((c) => BAD_PATH.test(c));
  return bad ? pathError(bad) : null;
}

/** Строки таблицы запроса-списка (§51.8) после всех проверок — или ошибка для модели. */
export async function buildListTable(
  ctx: DraftContext,
  tool: string,
  key: string,
  columns: TableColumn[],
): Promise<{ rows: string[][] } | { error: string }> {
  // Модели часто шлют формат с ведущим «:» (":formatC(2)") — одно двоеточие отбрасываем.
  const cols = columns.map((c) => ({ ...c, format: c.format?.replace(/^:/, '') }));
  for (const c of cols) {
    const error = c.format ? formatError(c.format) : null;
    if (error) return { error };
  }
  const error = await listQueryError(
    ctx,
    tool,
    key,
    cols.map((c) => c.column),
  );
  if (error) return { error };
  const rows = tableRows(key, cols);
  // Итоговые теги — та же проверка синтаксиса Carbone, что у propose_tags.
  const syntax = tagsError(rows[1]!.join(' '));
  return syntax ? { error: syntax } : { rows };
}

/**
 * Подсказка модели к частым ошибкам PostgreSQL в запросе групп (§53.2): агрегат или оконная
 * функция внутри json_agg. Текст ошибки — на языке сервера базы, поэтому оба варианта.
 */
const GROUP_SQL_ERR =
  /aggregate function calls cannot be nested|вызовы агрегатных функций не могут быть вложенными|OVER specified|указан OVER/i;
function sqlHint(check: Partial<QueryCheck>): string | undefined {
  if (check.ok !== false || !GROUP_SQL_ERR.test(String(check.error ?? ''))) return undefined;
  return 'Nested rows of json_agg hold plain row values: no aggregates and no window functions (OVER) inside json_agg. Compute per-row sums or counts in a subquery or CTE first, then json_agg over it (subtotals and totals come from Carbone aggregators in the sheet).';
}

export function createAuthorTools(
  ctx: ToolContext & {
    templateId: string;
    templateName: string;
    draft: EditorDraft;
    /** Открыт лист xlsx/ods с формированием (§53.2): карточки вставляются в ячейки. */
    sheet?: boolean;
  },
): AgentTools {
  const { inject, templateId, templateName, draft } = ctx;
  const base = `/api/templates/${enc(templateId)}`;
  const sourceOf = (key: unknown) =>
    draft.queries.find((q) => q.key === key)?.datasourceId ?? draft.datasourceId;
  const checkPaths = createPathChecker({ inject, templateId, draft });

  /** Ответ эндпоинта: 200 — как есть (метаданные схемы, итог проверки); иначе — безопасная часть. */
  const call = async (
    tool: string,
    method: 'GET' | 'POST',
    url: string,
    payload?: unknown,
  ): Promise<ToolOutcome> => {
    const r = await (payload === undefined ? inject(method, url) : inject(method, url, payload));
    if (r.status === 200) return { result: r.body };
    ctx.onError?.(tool, r.status, r.body);
    return { result: errorOf(r) };
  };

  /** Таблица для запроса-списка: столбцы — из проверки SQL черновика; модели — только { ok }. */
  async function proposeTable(args: z.infer<typeof ARGS.propose_table>): Promise<ToolOutcome> {
    if (ctx.sheet) return proposeSheetTable(args);
    const t = await buildListTable(ctx, 'propose_table', args.key, args.columns);
    if ('error' in t) return { result: { error: t.error } };
    return {
      card: {
        type: 'table',
        templateId,
        templateName,
        key: args.key,
        rows: t.rows,
        explanation: args.explanation,
      },
      result: { ok: true },
    };
  }

  /**
   * Таблица в листе (§53.3, сценарий 1): типы колонок — из проверки SQL, теги и раскладку
   * строит сервер. Формат модели остаётся только у текстовых колонок: у чисел и дат форматтер
   * типа — последний и единственный.
   */
  async function proposeSheetTable(args: z.infer<typeof ARGS.propose_table>): Promise<ToolOutcome> {
    const formula = formulaError(args.columns.map((c) => c.header));
    if (formula) return { result: { error: formula } };
    // Проверка SQL — один вызов на инструмент: и для сверки колонок, и для типов.
    const c = { ...ctx, inject: memoInject(ctx.inject) };
    const t = await buildListTable(c, 'propose_table', args.key, args.columns);
    if ('error' in t) return { result: { error: t.error } };
    const query = draft.queries.find((q) => q.key === args.key)!;
    const types = (await createColumnLookup(c).queryColumns(query.sql, query.datasourceId)) ?? [];
    const columns: SheetColumn[] = args.columns.map((col) => {
      const kind = columnKind(types.find((x) => x.name === col.column)?.type ?? '');
      const format = col.format?.replace(/^:/, '');
      return {
        column: col.column,
        label: col.header,
        kind,
        ...(kind === 'text' && format ? { format } : {}),
      };
    });
    const layout = tableLayout({ key: args.key, columns, total: [] }, sheetLabels(ctx.locale));
    return {
      card: {
        type: 'table',
        templateId,
        templateName,
        key: args.key,
        rows: layoutTexts(layout),
        layout,
        explanation: args.explanation,
      },
      result: { ok: true },
    };
  }

  async function run(name: string, raw: unknown): Promise<ToolOutcome> {
    // Object.hasOwn: имена из прототипа (constructor, toString) — тоже неизвестные
    if (!Object.hasOwn(ARGS, name)) return { result: { error: `unknown tool: ${name}` } };
    const parsed = ARGS[name as keyof typeof ARGS].safeParse(raw ?? {});
    if (!parsed.success)
      return { result: { error: `invalid arguments: ${issuesText(parsed.error.issues)}` } };
    const a = parsed.data as Record<string, unknown>;
    switch (name) {
      case 'get_template_design':
        return {
          result: { queries: draft.queries, params: draft.params, tagPaths: tagPaths(draft) },
        };
      case 'list_tables': {
        const q = new URLSearchParams();
        if (a.search) q.set('search', a.search as string);
        q.set('datasourceId', sourceOf(a.key));
        return call(name, 'GET', `${base}/schema/tables?${q}`);
      }
      case 'describe_table':
        return call(
          name,
          'GET',
          `${base}/schema/tables/${enc(a.name as string)}?datasourceId=${enc(sourceOf(a.key))}`,
        );
      case 'check_sql': {
        const out = await call(name, 'POST', `${base}/queries/check`, {
          sql: a.sql,
          datasourceId: sourceOf(a.key),
        });
        const hint = sqlHint(out.result as Partial<QueryCheck>);
        return hint ? { result: { ...(out.result as object), hint } } : out;
      }
      case 'propose_query': {
        // Существующий ключ сохраняет своё подключение, новый получает default шаблона.
        const datasourceId = sourceOf(a.key);
        // Схема TemplateQuery: ключ-идентификатор, не params, SQL только на чтение.
        const q = TemplateQuery.safeParse({ key: a.key, mode: a.mode, sql: a.sql, datasourceId });
        if (!q.success)
          return { result: { error: `invalid query: ${issuesText(q.error.issues)}` } };
        const r = await inject('POST', `${base}/queries/check`, {
          sql: q.data.sql,
          datasourceId: q.data.datasourceId,
        });
        if (r.status !== 200) ctx.onError?.(name, r.status, r.body);
        const check: QueryCheck =
          r.status === 200 ? (r.body as QueryCheck) : { ok: false, error: errorOf(r).error };
        const hint = sqlHint(check);
        return {
          card: {
            type: 'query',
            templateId,
            templateName,
            key: q.data.key,
            mode: q.data.mode,
            sql: q.data.sql,
            datasourceId: q.data.datasourceId,
            check,
          },
          // Итог проверки (столбцы или ошибка) — модели, чтобы исправить SQL.
          result: { ok: true, check, ...(hint && { hint }) },
        };
      }
      case 'propose_param': {
        const raw = a.param as { name?: unknown } | null;
        const existing = draft.params.find((p) => p.name === raw?.name && p.type === 'query');
        const p = TemplateParam.safeParse(
          normalizeParam(a.param, existing?.datasourceId ?? draft.datasourceId),
        );
        if (!p.success)
          return { result: { error: `invalid parameter: ${issuesText(p.error.issues)}` } };
        return { card: { type: 'param', templateId, templateName, param: p.data } };
      }
      case 'propose_table':
        return proposeTable(a as z.infer<typeof ARGS.propose_table>);
      default: {
        // В листе строки фрагмента ложатся в ячейки: строка с «=» стала бы формулой.
        const formula = ctx.sheet ? formulaError((a.text as string).split(/\r?\n/)) : null;
        const error =
          formula ?? tagsError(a.text as string) ?? (await checkPaths(a.text as string));
        if (error) return { result: { error } };
        return {
          card: {
            type: 'tags',
            templateId,
            templateName,
            text: a.text as string,
            explanation: a.explanation as string,
          },
        };
      }
    }
  }

  return { specs: SPECS, run };
}
