import { describe, expect, it, vi } from 'vitest';
import { AgentLimitError, runAgent } from './agent';
import type { LlmClient, LlmResponse } from './llm';
import { systemPrompt } from './prompt';
import type { AgentTools } from './tools';

const call = (name: string, args: string, id = name): LlmResponse => ({
  content: null,
  toolCalls: [{ id, type: 'function', function: { name, arguments: args } }],
});
const text = (content: string): LlmResponse => ({ content, toolCalls: [] });
const script = (...steps: LlmResponse[]) => {
  const llm = vi.fn<LlmClient>(async () => steps.shift() ?? text('конец'));
  return llm;
};
const card = {
  reportId: 'r',
  reportName: 'Счёт',
  params: {},
  display: [],
  outputFormats: ['pdf' as const],
  defaultOutput: 'pdf' as const,
};
const tools = (impl?: AgentTools['run']): AgentTools => ({
  specs: [],
  run: vi.fn(
    impl ??
      (async (name) =>
        name === 'propose_run'
          ? { card: { type: 'run' as const, ...card } }
          : { result: { ok: name } }),
  ),
});
const base = { system: 'sys', history: [{ role: 'user' as const, content: 'счёт' }] };

describe('runAgent', () => {
  it('инструменты по цепочке, результат уходит модели, текст — ответ', async () => {
    const llm = script(call('list_reports', '{}'), text('Нашёл'));
    const t = tools();
    expect(await runAgent({ llm, tools: t, ...base })).toEqual({ reply: 'Нашёл', cards: [] });
    const second = llm.mock.calls[1]![0].messages;
    expect(second[0]).toEqual({ role: 'system', content: 'sys' });
    expect(second.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'list_reports',
      content: JSON.stringify({ ok: 'list_reports' }),
    });
  });

  it('propose_* не завершают ответ: карточки копятся, ответ — текстом', async () => {
    const llm = script(
      {
        content: null,
        toolCalls: [
          { id: 'a', type: 'function', function: { name: 'propose_run', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'propose_run', arguments: '{}' } },
        ],
      },
      text('Вот два варианта'),
    );
    const r = await runAgent({ llm, tools: tools(), ...base });
    expect(r.reply).toBe('Вот два варианта');
    expect(r.cards).toHaveLength(2);
    expect(llm.mock.calls[1]![0].messages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'b',
      content: '{"ok":true}',
    });
  });

  it('шестая карточка — ошибка модели', async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      type: 'function' as const,
      function: { name: 'propose_run', arguments: '{}' },
    }));
    const llm = script({ content: null, toolCalls: six }, text('ok'));
    const r = await runAgent({ llm, tools: tools(), ...base });
    expect(r.cards).toHaveLength(5);
    expect(String(llm.mock.calls[1]![0].messages.at(-1)!.content)).toContain('too many cards');
  });

  it('пустой текст при карточках — допустим', async () => {
    const llm = script(call('propose_run', '{}'), text(''));
    expect((await runAgent({ llm, tools: tools(), ...base })).cards).toHaveLength(1);
  });

  it('неверный JSON аргументов — ошибка модели, цикл продолжается', async () => {
    const llm = script(call('get_report_form', '{oops'), text('Уточните'));
    const t = tools();
    expect((await runAgent({ llm, tools: t, ...base })).reply).toBe('Уточните');
    expect(t.run).not.toHaveBeenCalled();
    expect(String(llm.mock.calls[1]![0].messages.at(-1)!.content)).toContain('invalid JSON');
  });

  it('исключение инструмента — общая ошибка модели (без текста исключения), а не 500', async () => {
    const llm = script(call('list_reports', '{}'), text('ok'));
    const t = tools(async () => {
      throw new Error('db down');
    });
    const onToolError = vi.fn();
    expect((await runAgent({ llm, tools: t, ...base, onToolError })).reply).toBe('ok');
    const content = String(llm.mock.calls[1]![0].messages.at(-1)!.content);
    expect(content).toContain('tool failed');
    // Граница данных: текст исключения (таблицы, хосты) в модель не уходит.
    expect(content).not.toContain('db down');
    expect(onToolError).toHaveBeenCalledWith('list_reports', expect.any(Error));
  });

  it('больше maxToolCalls вызовов — AgentLimitError', async () => {
    const llm = vi.fn<LlmClient>(async () => call('list_reports', '{}'));
    await expect(
      runAgent({ llm, tools: tools(), ...base, maxToolCalls: 3 }),
    ).rejects.toBeInstanceOf(AgentLimitError);
    expect(llm).toHaveBeenCalledTimes(4);
  });

  it('лимит шагов после карточек — карточки без текста, причина в журнал', async () => {
    const llm = vi
      .fn<LlmClient>(async () => call('list_reports', '{}'))
      .mockResolvedValueOnce(call('propose_run', '{}'));
    const onLimit = vi.fn();
    const r = await runAgent({ llm, tools: tools(), ...base, maxToolCalls: 3, onLimit });
    expect(r).toEqual({ reply: '', cards: [expect.objectContaining({ type: 'run' })] });
    expect(onLimit).toHaveBeenCalledWith('шаги');
  });

  it('срок истёк после карточек — карточки без текста', async () => {
    const llm = vi
      .fn<LlmClient>(
        (_r, signal) =>
          new Promise((_res, rej) =>
            signal!.addEventListener('abort', () => rej(new Error('aborted'))),
          ),
      )
      .mockResolvedValueOnce(call('propose_run', '{}'));
    const onLimit = vi.fn();
    const r = await runAgent({ llm, tools: tools(), ...base, deadlineMs: 30, onLimit });
    expect(r.cards).toHaveLength(1);
    expect(r.reply).toBe('');
    expect(onLimit).toHaveBeenCalledWith('срок');
  });

  it('карточка с result — модели уходит result', async () => {
    const llm = script(call('propose_query', '{}'), text('ok'));
    const t = tools(async () => ({
      card: { type: 'run' as const, ...card },
      result: { ok: true, check: { ok: false, error: 'e' } },
    }));
    await runAgent({ llm, tools: t, ...base });
    expect(llm.mock.calls[1]![0].messages.at(-1)!.content).toBe(
      JSON.stringify({ ok: true, check: { ok: false, error: 'e' } }),
    );
  });

  it('пустой финальный ответ — AgentLimitError', async () => {
    await expect(
      runAgent({ llm: script(text('  ')), tools: tools(), ...base }),
    ).rejects.toBeInstanceOf(AgentLimitError);
  });

  it('срок истёк — AgentLimitError', async () => {
    const llm = vi.fn<LlmClient>(
      (_r, signal) =>
        new Promise((_res, rej) =>
          signal!.addEventListener('abort', () => rej(new Error('aborted'))),
        ),
    );
    await expect(runAgent({ llm, tools: tools(), ...base, deadlineMs: 30 })).rejects.toBeInstanceOf(
      AgentLimitError,
    );
  });
});

describe('systemPrompt', () => {
  it('язык, дата, страница, инструкции администратора', () => {
    const s = systemPrompt({
      locale: 'de',
      today: '2026-10-27',
      extra: ' Продажи — «Коммерция» ',
      page: { path: '/reports/r1', reportId: 'r1' },
    });
    expect(s).toContain('in Deutsch');
    expect(s).toContain('Today is 2026-10-27');
    expect(s).toContain('the open report id is r1');
    expect(s.endsWith('Administrator instructions:\nПродажи — «Коммерция»')).toBe(true);
    expect(
      systemPrompt({ locale: 'ru', today: 'x', extra: '', page: { path: '/' } }),
    ).not.toContain('Administrator');
  });

  it('авторский раздел — только в авторском режиме', () => {
    const page = { path: '/admin/templates/t1' };
    const s = systemPrompt({
      locale: 'ru',
      today: 'x',
      extra: 'admin note',
      page,
      author: { templateName: 'Счёт' },
    });
    expect(s).toContain('check_sql');
    expect(s).toContain('d.<key>[i]');
    expect(s).toContain('formatC');
    expect(s).toContain('«Счёт»');
    expect(s).toContain('not Handlebars');
    expect(s).toContain('| {d.<key>[i+1].name} |  |');
    expect(s).toContain('propose_table');
    // Инструкции администратора — по-прежнему в конце.
    expect(s.endsWith('Administrator instructions:\nadmin note')).toBe(true);
    expect(systemPrompt({ locale: 'ru', today: 'x', extra: '', page })).not.toContain('check_sql');
  });

  it.each([
    ['mssql', 'Transact-SQL'],
    ['postgresql', 'PostgreSQL'],
  ] as const)('авторский SQL dialect для %s — %s', (datasourceKind, dialect) => {
    const s = systemPrompt({
      locale: 'ru',
      today: 'x',
      extra: '',
      page: { path: '/admin/templates/t1' },
      author: { templateName: 'Счёт', datasourceKind },
    });
    expect(s).toContain(`read-only ${dialect}`);
  });

  it('Trino использует Trino SQL и IN (:name) для множественных параметров', () => {
    const s = systemPrompt({
      locale: 'ru',
      today: 'x',
      extra: '',
      page: { path: '/admin/templates/t1' },
      author: { templateName: 'Счёт', datasourceKind: 'trino' },
    });
    expect(s).toContain('read-only Trino SQL');
    expect(s).toContain('For multiple values use IN (:name) by default');
    expect(s).not.toContain('= any(:name)');
  });

  it('смешанные источники получают dialect по datasourceId и query key', () => {
    const s = systemPrompt({
      locale: 'ru',
      today: 'x',
      extra: '',
      page: { path: '/admin/templates/t1' },
      author: {
        templateName: 'Смешанный',
        datasourceKind: 'postgresql',
        datasourceKinds: { pg: 'postgresql', ms: 'mssql' },
        queryDialects: [
          { key: 'pg_rows', datasourceKind: 'postgresql' },
          { key: 'ms_rows', datasourceKind: 'mssql' },
        ],
      },
    });
    expect(s).toContain('Datasource dialects by datasourceId: pg = PostgreSQL; ms = Transact-SQL');
    expect(s).toContain('Query dialects by key: pg_rows = PostgreSQL; ms_rows = Transact-SQL');
  });

  it('mixed PostgreSQL/MSSQL/Trino sheet сохраняет SQL конкретного query', () => {
    const s = systemPrompt({
      locale: 'ru',
      today: 'x',
      extra: '',
      page: { path: '/admin/templates/t1' },
      author: {
        templateName: 'Смешанный',
        datasourceKind: 'postgresql',
        datasourceKinds: { pg: 'postgresql', ms: 'mssql', tr: 'trino' },
        queryDialects: [
          { key: 'pg_rows', datasourceKind: 'postgresql' },
          { key: 'ms_rows', datasourceKind: 'mssql' },
          { key: 'trino_rows', datasourceKind: 'trino' },
        ],
        sheet: true,
      },
    });
    expect(s).toContain(
      'pg = PostgreSQL; ms = Transact-SQL for Microsoft SQL Server; tr = Trino SQL',
    );
    expect(s).toContain(
      'Query dialects by key: pg_rows = PostgreSQL; ms_rows = Transact-SQL for Microsoft SQL Server; trino_rows = Trino SQL',
    );
    expect(s).toContain('Query "ms_rows" uses Transact-SQL for Microsoft SQL Server');
    expect(s).toContain('FOR JSON PATH');
    expect(s).toContain('Query "trino_rows" uses Trino SQL');
    expect(s).toContain('array_agg(CAST(ROW(...) AS ROW(named fields)))');
  });

  it('Trino sheet использует named ROW в array_agg без PostgreSQL/MSSQL JSON SQL', () => {
    const s = systemPrompt({
      locale: 'ru',
      today: 'x',
      extra: '',
      page: { path: '/admin/templates/t1' },
      author: { templateName: 'Реестр', datasourceKind: 'trino', sheet: true },
    });
    expect(s).toContain('array_agg(CAST(ROW(date, amount) AS ROW(date date, sum decimal))');
    expect(s).toContain('Trino SQL');
    expect(s).not.toContain('json_agg');
    expect(s).not.toContain('json_build_object');
    expect(s).not.toContain('FOR JSON PATH');
  });

  it('MSSQL sheet использует FOR JSON PATH без PostgreSQL json_agg/json_build_object', () => {
    const s = systemPrompt({
      locale: 'ru',
      today: 'x',
      extra: '',
      page: { path: '/admin/templates/t1' },
      author: { templateName: 'Реестр', datasourceKind: 'mssql', sheet: true },
    });
    expect(s).toContain('FOR JSON PATH');
    expect(s).not.toContain('json_agg');
    expect(s).not.toContain('json_build_object');
  });

  it('формирование в документе — только при author.document (§52.3)', () => {
    const page = { path: '/admin/templates/t1' };
    const base = { locale: 'ru' as const, today: 'x', extra: 'admin note', page };
    const on = systemPrompt({ ...base, author: { templateName: 'Счёт', document: true } });
    for (const s of ['get_document', 'propose_document', 'propose_replacements', 'propose_param'])
      expect(on).toContain(s);
    expect(on).toContain('exact text');
    expect(on).toContain('formatting');
    expect(on.endsWith('Administrator instructions:\nadmin note')).toBe(true);
    for (const off of [
      systemPrompt({ ...base, author: { templateName: 'Счёт' } }),
      systemPrompt({ ...base, author: { templateName: 'Счёт', document: false } }),
    ]) {
      expect(off).not.toContain('get_document');
      expect(off).not.toContain('propose_document');
      expect(off).not.toContain('propose_replacements');
    }
  });

  it('формирование в таблице — только при author.sheet (§53.2)', () => {
    const page = { path: '/admin/templates/t1' };
    const base = { locale: 'ru' as const, today: 'x', extra: 'admin note', page };
    const on = systemPrompt({ ...base, author: { templateName: 'Реестр', sheet: true } });
    for (const s of [
      'get_sheet',
      'A1 addresses',
      'propose_sheet',
      'propose_sheet_replacements',
      'json_agg(json_build_object(',
      'propose_query',
      'Excel formulas',
      // Тег один в ячейке — форматтер типа, без formatC/formatD (final #1).
      'A tag alone in a cell ends with :formatN(0)',
      'never formatC or formatD in a sheet',
      // Типы вложенных колонок для пустой пробы (final #4).
      'type of every nested column',
    ])
      expect(on, s).toContain(s);
    expect(on).not.toContain('get_document');
    expect(on.endsWith('Administrator instructions:\nadmin note')).toBe(true);
    for (const off of [
      systemPrompt({ ...base, author: { templateName: 'Реестр' } }),
      systemPrompt({ ...base, author: { templateName: 'Реестр', sheet: false } }),
      systemPrompt({ ...base, author: { templateName: 'Счёт', document: true } }),
    ]) {
      expect(off).not.toContain('get_sheet');
      expect(off).not.toContain('propose_sheet');
      expect(off).not.toContain('json_agg');
    }
  });
});
