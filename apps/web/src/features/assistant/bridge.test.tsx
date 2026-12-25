import type { DocSnapshot, SheetSnapshot, TemplateParam } from '@carbone-reports/shared';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentAdapter } from './documentAdapter';
import type { SheetAdapter } from './sheetAdapter';
import {
  applyParam,
  applyQuery,
  AssistantBridgeProvider,
  limitDraft,
  useAssistantBridge,
} from './bridge';

const DS = '11111111-1111-4111-8111-111111111111';
const DS_QUERY = '22222222-2222-4222-8222-222222222222';

describe('applyQuery / applyParam', () => {
  const make = (q: {
    key: string;
    mode: 'list' | 'single';
    sql: string;
    datasourceId: string;
  }) => ({
    id: 9,
    ...q,
  });
  const card = (key: string) => ({
    type: 'query' as const,
    templateId: 't',
    templateName: 'T',
    key,
    mode: 'list' as const,
    sql: 'select 2',
    datasourceId: DS_QUERY,
    check: { ok: true as const, columns: [] },
  });
  it('ключ есть — замена SQL, режима и подключения на месте', () => {
    const d = [{ id: 1, key: 'items', mode: 'single' as const, sql: 'select 1', datasourceId: DS }];
    expect(applyQuery(d, card('items'), make)).toEqual([
      { id: 1, key: 'items', mode: 'list', sql: 'select 2', datasourceId: DS_QUERY },
    ]);
  });
  it('ключа нет (автор переименовал) — добавление с подключением из карточки', () => {
    const d = [{ id: 1, key: 'rows', mode: 'list' as const, sql: 'select 1', datasourceId: DS }];
    expect(applyQuery(d, card('items'), make)).toEqual([
      ...d,
      { id: 9, key: 'items', mode: 'list', sql: 'select 2', datasourceId: DS_QUERY },
    ]);
  });
  it('параметр: по имени — замена, иначе добавление', () => {
    const p = (name: string, label: string): TemplateParam => ({
      name,
      label,
      type: 'string' as const,
      required: false,
      defaultValue: null,
      options: null,
      sql: null,
      multiple: false,
    });
    const pc = (param: ReturnType<typeof p>) => ({
      type: 'param' as const,
      templateId: 't',
      templateName: 'T',
      param,
    });
    const makeP = (x: ReturnType<typeof p>) => ({ id: 9, ...x });
    const d = [{ id: 1, ...p('from', 'С') }];
    expect(applyParam(d, pc(p('from', 'С даты')), makeP)).toEqual([
      { id: 1, ...p('from', 'С даты') },
    ]);
    expect(applyParam(d, pc(p('to', 'По')), makeP)).toEqual([...d, { id: 9, ...p('to', 'По') }]);
  });
});

describe('limitDraft', () => {
  it('отбрасывает лишнее и невалидное, чтобы сервер не отклонил весь запрос чата', () => {
    const q = (i: number) => ({
      key: `q${i}`,
      mode: 'list' as const,
      sql: 'select 1',
      datasourceId: DS,
    });
    const good = (name: string) => ({
      name,
      label: 'L',
      type: 'string' as const,
      required: false,
      defaultValue: null,
      options: null,
      sql: null,
      multiple: false,
    });
    const out = limitDraft({
      datasourceId: DS,
      queries: [
        { key: 'big', mode: 'list', sql: 'x'.repeat(20_001), datasourceId: DS },
        { key: 'k'.repeat(101), mode: 'list', sql: 'select 1', datasourceId: DS },
        ...Array.from({ length: 40 }, (_, i) => q(i)),
      ],
      params: [
        { ...good('bad'), label: '' },
        ...Array.from({ length: 60 }, (_, i) => good(`p${i}`)),
      ],
    });
    expect(out.datasourceId).toBe(DS);
    expect(out.queries).toHaveLength(30);
    expect(out.queries[0]!.key).toBe('q0');
    expect(out.queries[0]!.datasourceId).toBe(DS);
    expect(out.params).toHaveLength(50);
    expect(out.params[0]!.name).toBe('p0');
  });
});

describe('мост', () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AssistantBridgeProvider>{children}</AssistantBridgeProvider>
  );
  const saved = {
    datasourceId: DS,
    queries: [{ key: 'a', mode: 'list' as const, sql: 'select 1', datasourceId: DS }],
    params: [],
  };
  const qcard = {
    type: 'query' as const,
    templateId: 't',
    templateName: 'T',
    key: 'b',
    mode: 'list' as const,
    sql: 'select 2',
    datasourceId: DS_QUERY,
    check: { ok: true as const, columns: [] },
  };

  it('вкладка не смонтирована — применение в очередь и openTab; takePending отдаёт и очищает', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    const openTab = vi.fn();
    act(() => {
      result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab,
      });
    });
    let res: unknown;
    act(() => {
      res = result.current.apply(qcard);
    });
    expect(res).toBe('opened');
    expect(openTab).toHaveBeenCalledWith('data', 'queries');
    expect(result.current.takePending('query')).toEqual([qcard]);
    expect(result.current.takePending('query')).toEqual([]);
  });

  it('вкладка смонтирована — apply сразу; persistent reader отдаёт черновик вместо saved()', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    act(() => {
      result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab: vi.fn(),
      });
    });
    expect(result.current.draft()).toEqual(saved);
    const apply = vi.fn();
    act(() => {
      result.current.registerDraft({
        kind: 'query',
        draft: () => [{ key: 'x', mode: 'single', sql: 'select 3', datasourceId: DS_QUERY }],
      });
      result.current.registerTab({
        kind: 'query',
        apply,
        dirty: () => false,
      });
    });
    expect(result.current.apply(qcard)).toBe('applied');
    expect(apply).toHaveBeenCalledWith(qcard);
    expect(result.current.draft()!.queries).toEqual([
      { key: 'x', mode: 'single', sql: 'select 3', datasourceId: DS_QUERY },
    ]);
  });

  it('persistent draft reader не зависит от active registration; stale cleanup не снимает замену', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    act(() => {
      result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab: vi.fn(),
      });
    });
    const reader = (sql: string) => ({
      kind: 'query' as const,
      draft: () => [{ key: 'draft', mode: 'list' as const, sql, datasourceId: DS }],
    });
    let offFirst = () => {};
    let offSecond = () => {};
    act(() => {
      offFirst = result.current.registerDraft(reader('select first'));
      offSecond = result.current.registerDraft(reader('select second'));
    });
    expect(result.current.draft()?.queries[0]?.sql).toBe('select second');

    act(() => offFirst());
    expect(result.current.draft()?.queries[0]?.sql).toBe('select second');
    act(() => offSecond());
    expect(result.current.draft()).toEqual(saved);
  });

  it('другая вкладка с несохранёнными правками — в очередь без переключения', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    const openTab = vi.fn();
    act(() => {
      result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab,
      });
    });
    act(() => {
      result.current.registerTab({
        kind: 'param',
        apply: vi.fn(),
        dirty: () => true,
      });
    });
    expect(result.current.apply(qcard)).toBe('queued');
    expect(openTab).not.toHaveBeenCalled();
    expect(result.current.takePending('query')).toEqual([qcard]);
  });

  it('вкладка без карточек (диаграммы, PDF, настройки) с правками — в очередь без переключения', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    const openTab = vi.fn();
    act(() => {
      result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab,
      });
    });
    let off = () => {};
    act(() => {
      off = result.current.registerDirty(() => true);
    });
    expect(result.current.apply(qcard)).toBe('queued');
    expect(openTab).not.toHaveBeenCalled();
    // Вкладка ушла — правок нет, переключение снова возможно.
    off();
    expect(result.current.apply(qcard)).toBe('opened');
    expect(openTab).toHaveBeenCalledWith('data', 'queries');
  });

  it('clearPending — очередь пуста', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    act(() => {
      result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab: vi.fn(),
      });
    });
    act(() => {
      result.current.apply(qcard);
    });
    result.current.clearPending();
    expect(result.current.takePending('query')).toEqual([]);
  });

  it('другая вкладка без правок — в очередь и переключение', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    const openTab = vi.fn();
    act(() => {
      result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab,
      });
    });
    act(() => {
      result.current.registerTab({
        kind: 'param',
        apply: vi.fn(),
        dirty: () => false,
      });
    });
    expect(result.current.apply(qcard)).toBe('opened');
    expect(openTab).toHaveBeenCalledWith('data', 'queries');
    expect(result.current.takePending('query')).toEqual([qcard]);
  });

  it('снятие регистрации редактора — draft() null', () => {
    const { result } = renderHook(() => useAssistantBridge(), { wrapper });
    let off = () => {};
    act(() => {
      off = result.current.registerEditor({
        templateId: 't',
        templateName: 'T',
        saved: () => saved,
        openTab: vi.fn(),
      });
    });
    expect(result.current.editor?.templateId).toBe('t');
    act(() => off());
    expect(result.current.editor).toBeNull();
    expect(result.current.draft()).toBeNull();
  });

  describe('документ', () => {
    const snap: DocSnapshot = {
      blocks: [{ type: 'p', text: 'Счёт', area: 'body' }],
      truncated: false,
    };
    const adapter = (over: Partial<DocumentAdapter> = {}): DocumentAdapter => ({
      snapshot: vi.fn(async () => snap),
      insertTags: vi.fn(async () => {}),
      insertTable: vi.fn(async () => {}),
      replaceAll: vi.fn(async () => {}),
      replace: vi.fn(async () => ({ notFound: { items: [], tables: [] } })),
      dispose: vi.fn(),
      ...over,
    });
    const setup = () => {
      const r = renderHook(() => useAssistantBridge(), { wrapper });
      const openTab = vi.fn();
      let offEditor = () => {};
      act(() => {
        offEditor = r.result.current.registerEditor({
          templateId: 't',
          templateName: 'T',
          saved: () => saved,
          openTab,
        });
      });
      return { ...r, openTab, offEditor: () => act(() => offEditor()) };
    };

    it('документ смонтирован — run сразу и его результат', async () => {
      const { result } = setup();
      const a = adapter();
      act(() => {
        result.current.registerDocument({ templateId: 't', adapter: a, editable: () => true });
      });
      expect(result.current.document?.templateId).toBe('t');
      const run = vi.fn(async (x: DocumentAdapter) => (x === a ? 'done' : 'wrong'));
      await expect(result.current.applyDocument('t', run)).resolves.toBe('done');
    });

    it('документа нет — открыть вкладку «Документ», run после регистрации', async () => {
      const { result, openTab } = setup();
      const run = vi.fn(async () => 'done');
      let res: unknown;
      await act(async () => {
        res = await result.current.applyDocument('t', run);
      });
      expect(res).toBe('opened');
      expect(openTab).toHaveBeenCalledWith('document');
      expect(run).not.toHaveBeenCalled();
      const a = adapter();
      await act(async () => {
        result.current.registerDocument({ templateId: 't', adapter: a, editable: () => true });
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(a, expect.any(Function));
      expect(result.current.documentAutomation).toBe('t');
    });

    it('другая вкладка с правками — queued без переключения; run после регистрации документа', async () => {
      const { result, openTab } = setup();
      act(() => {
        result.current.registerDirty(() => true);
      });
      const run = vi.fn(async () => 'done');
      await expect(result.current.applyDocument('t', run)).resolves.toBe('queued');
      expect(openTab).not.toHaveBeenCalled();
      await act(async () => {
        result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('clearPending сбрасывает отложенные run документа', async () => {
      const { result } = setup();
      const run = vi.fn(async () => 'done');
      await act(async () => {
        await result.current.applyDocument('t', run);
      });
      result.current.clearPending();
      await act(async () => {
        result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      expect(run).not.toHaveBeenCalled();
    });

    it('clearPending сообщает отложенному run, что он снят (dropped)', async () => {
      const { result } = setup();
      const run = vi.fn(async () => 'done');
      const dropped = vi.fn();
      await act(async () => {
        await result.current.applyDocument('t', run, dropped);
      });
      expect(dropped).not.toHaveBeenCalled();
      act(() => result.current.clearPending());
      expect(dropped).toHaveBeenCalledTimes(1);
    });

    it('revokeDocument: признак снят, отложенные run шаблона сброшены (dropped), чужой признак цел', async () => {
      const { result } = setup();
      let off = () => {};
      act(() => {
        off = result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      act(() => off());
      expect(result.current.documentAutomation).toBe('t');
      const run = vi.fn(async () => 'done');
      const dropped = vi.fn();
      await act(async () => {
        await result.current.applyDocument('t', run, dropped);
      });
      act(() => result.current.revokeDocument('other'));
      expect(result.current.documentAutomation).toBe('t');
      expect(dropped).not.toHaveBeenCalled();
      act(() => result.current.revokeDocument('t'));
      expect(result.current.documentAutomation).toBeNull();
      expect(dropped).toHaveBeenCalledTimes(1);
      // Документ позже зарегистрирован — снятый run не выполняется.
      await act(async () => {
        result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      expect(run).not.toHaveBeenCalled();
    });

    it('карточка другого шаблона или редактор закрыт — null', async () => {
      const { result, offEditor } = setup();
      await expect(result.current.applyDocument('other', vi.fn())).resolves.toBeNull();
      offEditor();
      await expect(result.current.applyDocument('t', vi.fn())).resolves.toBeNull();
    });

    it('snapshot(): без документа undefined; с документом — снимок; ошибка — undefined', async () => {
      const { result } = setup();
      await expect(result.current.snapshot()).resolves.toBeUndefined();
      let off = () => {};
      act(() => {
        off = result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      await expect(result.current.snapshot()).resolves.toEqual(snap);
      act(() => off());
      act(() => {
        result.current.registerDocument({
          templateId: 't',
          adapter: adapter({ snapshot: vi.fn(async () => Promise.reject(new Error('x'))) }),
          editable: () => true,
        });
      });
      await expect(result.current.snapshot()).resolves.toBeUndefined();
    });

    it('снятие регистрации сбрасывает document; признак возможности держится до закрытия редактора', async () => {
      const { result, offEditor } = setup();
      expect(result.current.documentAutomation).toBeNull();
      let off = () => {};
      act(() => {
        off = result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      act(() => off());
      expect(result.current.document).toBeNull();
      await expect(result.current.snapshot()).resolves.toBeUndefined();
      // Вкладка «Документ» размонтирована, но возможность в этой сессии редактора уже подтверждена.
      expect(result.current.documentAutomation).toBe('t');
      // Редактор закрыт (уход со страницы): TemplateEditorPage вызывает clearPending.
      offEditor();
      act(() => result.current.clearPending());
      expect(result.current.documentAutomation).toBeNull();
    });

    it('перерегистрация редактора без смонтированного документа сохраняет признак; другой шаблон и clearPending — сбрасывают', () => {
      const { result, offEditor } = setup();
      let off = () => {};
      act(() => {
        off = result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      act(() => off());
      // Сохранение на вкладке «Данные»: шаблон обновился, редактор перерегистрировался.
      offEditor();
      const reg = (templateId: string) =>
        act(() => {
          result.current.registerEditor({
            templateId,
            templateName: 'T',
            saved: () => saved,
            openTab: vi.fn(),
          });
        });
      reg('t');
      expect(result.current.documentAutomation).toBe('t');
      act(() => result.current.clearPending());
      expect(result.current.documentAutomation).toBeNull();
      act(() => {
        result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      reg('t2');
      expect(result.current.documentAutomation).toBeNull();
    });

    it('снимок не пришёл за 3 с — snapshot() undefined', async () => {
      vi.useFakeTimers();
      try {
        const { result } = setup();
        act(() => {
          result.current.registerDocument({
            templateId: 't',
            adapter: adapter({ snapshot: vi.fn(() => new Promise<DocSnapshot>(() => {})) }),
            editable: () => true,
          });
        });
        const p = result.current.snapshot();
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(p).resolves.toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('перерегистрация редактора при смонтированном документе сохраняет признак возможности', () => {
      const { result, offEditor } = setup();
      act(() => {
        result.current.registerDocument({
          templateId: 't',
          adapter: adapter(),
          editable: () => true,
        });
      });
      // Шаблон обновился с сервера: редактор снимает регистрацию и регистрируется заново.
      offEditor();
      act(() => {
        result.current.registerEditor({
          templateId: 't',
          templateName: 'T',
          saved: () => saved,
          openTab: vi.fn(),
        });
      });
      expect(result.current.documentAutomation).toBe('t');
    });
  });
  describe('лист (§53.4)', () => {
    const sheetSnap: SheetSnapshot = {
      name: 'Лист1',
      cells: [{ ref: 'A1', text: 'Реестр' }],
      usedRange: 'A1:A1',
      active: 'B3',
      truncated: false,
    };
    const sheet = (over: Partial<SheetAdapter> = {}): SheetAdapter => ({
      snapshot: vi.fn(async () => sheetSnap),
      insertCells: vi.fn(async () => {}),
      applyLayout: vi.fn(async () => {}),
      replace: vi.fn(async () => ({ notFound: { items: [], table: false } })),
      dispose: vi.fn(),
      ...over,
    });
    const doc = (): DocumentAdapter => ({
      snapshot: vi.fn(async () => ({ blocks: [], truncated: false })),
      insertTags: vi.fn(async () => {}),
      insertTable: vi.fn(async () => {}),
      replaceAll: vi.fn(async () => {}),
      replace: vi.fn(async () => ({ notFound: { items: [], tables: [] } })),
      dispose: vi.fn(),
    });
    const setup = () => {
      const r = renderHook(() => useAssistantBridge(), { wrapper });
      const openTab = vi.fn();
      act(() => {
        r.result.current.registerEditor({
          templateId: 't',
          templateName: 'T',
          fileExt: 'xlsx',
          saved: () => saved,
          openTab,
        });
      });
      return { ...r, openTab };
    };

    it('лист смонтирован — run сразу с адаптером листа', async () => {
      const { result } = setup();
      const a = sheet();
      act(() => {
        result.current.registerSheet({ templateId: 't', adapter: a, editable: () => true });
      });
      expect(result.current.sheet?.templateId).toBe('t');
      expect(result.current.documentAutomation).toBe('t');
      const run = vi.fn(async (x: SheetAdapter) => (x === a ? 'done' : 'wrong'));
      await expect(result.current.applySheet('t', run)).resolves.toBe('done');
    });

    it('листа нет — открыть вкладку «Документ», run после registerSheet', async () => {
      const { result, openTab } = setup();
      const run = vi.fn(async () => 'done');
      let res: unknown;
      await act(async () => {
        res = await result.current.applySheet('t', run);
      });
      expect(res).toBe('opened');
      expect(openTab).toHaveBeenCalledWith('document');
      expect(run).not.toHaveBeenCalled();
      const a = sheet();
      await act(async () => {
        result.current.registerSheet({ templateId: 't', adapter: a, editable: () => true });
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(a, expect.any(Function));
    });

    it('регистрация документа того же шаблона отложенный run листа не запускает (и наоборот)', async () => {
      const { result } = setup();
      const sheetRun = vi.fn(async () => 'sheet');
      const docRun = vi.fn(async () => 'doc');
      await act(async () => {
        await result.current.applySheet('t', sheetRun);
        await result.current.applyDocument('t', docRun);
      });
      await act(async () => {
        result.current.registerDocument({ templateId: 't', adapter: doc(), editable: () => true });
      });
      expect(sheetRun).not.toHaveBeenCalled();
      expect(docRun).toHaveBeenCalledTimes(1);
      await act(async () => {
        result.current.registerSheet({ templateId: 't', adapter: sheet(), editable: () => true });
      });
      expect(sheetRun).toHaveBeenCalledTimes(1);
      expect(docRun).toHaveBeenCalledTimes(1);
    });

    it('другая вкладка с правками — queued без переключения', async () => {
      const { result, openTab } = setup();
      act(() => {
        result.current.registerDirty(() => true);
      });
      await expect(
        result.current.applySheet(
          't',
          vi.fn(async () => 1),
        ),
      ).resolves.toBe('queued');
      expect(openTab).not.toHaveBeenCalled();
    });

    it('карточка другого шаблона — null', async () => {
      const { result } = setup();
      await expect(result.current.applySheet('other', vi.fn())).resolves.toBeNull();
    });

    it('sheetSnapshot(): без листа undefined; с листом — снимок; ошибка — undefined', async () => {
      const { result } = setup();
      await expect(result.current.sheetSnapshot()).resolves.toBeUndefined();
      let off = () => {};
      act(() => {
        off = result.current.registerSheet({
          templateId: 't',
          adapter: sheet(),
          editable: () => true,
        });
      });
      await expect(result.current.sheetSnapshot()).resolves.toEqual(sheetSnap);
      // Снимок документа листом не подменяется.
      await expect(result.current.snapshot()).resolves.toBeUndefined();
      act(() => off());
      expect(result.current.sheet).toBeNull();
      await expect(result.current.sheetSnapshot()).resolves.toBeUndefined();
      act(() => {
        result.current.registerSheet({
          templateId: 't',
          adapter: sheet({ snapshot: vi.fn(async () => Promise.reject(new Error('x'))) }),
          editable: () => true,
        });
      });
      await expect(result.current.sheetSnapshot()).resolves.toBeUndefined();
    });

    it('снимок листа не пришёл за 3 с — sheetSnapshot() undefined', async () => {
      vi.useFakeTimers();
      try {
        const { result } = setup();
        act(() => {
          result.current.registerSheet({
            templateId: 't',
            adapter: sheet({ snapshot: vi.fn(() => new Promise<SheetSnapshot>(() => {})) }),
            editable: () => true,
          });
        });
        const p = result.current.sheetSnapshot();
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(p).resolves.toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('revokeDocument сбрасывает отложенные run листа (dropped) и признак', async () => {
      const { result } = setup();
      let off = () => {};
      act(() => {
        off = result.current.registerSheet({
          templateId: 't',
          adapter: sheet(),
          editable: () => true,
        });
      });
      act(() => off());
      expect(result.current.documentAutomation).toBe('t');
      const run = vi.fn(async () => 'done');
      const dropped = vi.fn();
      await act(async () => {
        await result.current.applySheet('t', run, dropped);
      });
      act(() => result.current.revokeDocument('t'));
      expect(result.current.documentAutomation).toBeNull();
      expect(dropped).toHaveBeenCalledTimes(1);
      await act(async () => {
        result.current.registerSheet({ templateId: 't', adapter: sheet(), editable: () => true });
      });
      expect(run).not.toHaveBeenCalled();
    });

    it('clearPending сбрасывает отложенные run листа (dropped)', async () => {
      const { result } = setup();
      const dropped = vi.fn();
      await act(async () => {
        await result.current.applySheet(
          't',
          vi.fn(async () => 1),
          dropped,
        );
      });
      act(() => result.current.clearPending());
      expect(dropped).toHaveBeenCalledTimes(1);
    });
  });
});
