import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  AssistantBridgeProvider,
  useAssistantBridge,
  type AssistantBridge,
} from '../../../features/assistant/bridge';
import { adminTemplate } from '../../../test/fixtures';
import { adminMe, mockApi, renderRoute, renderWithProviders } from '../../../test/utils';
import { TemplateEditorPage } from './TemplateEditorPage';

vi.mock('@onlyoffice/document-editor-react', () => ({
  DocumentEditor: () => <div data-testid="oo" />,
}));

describe('TemplateEditorPage', () => {
  it('шапка с версией, ошибка последнего сохранения, вкладки в URL', async () => {
    mockApi([
      adminMe,
      {
        path: '/api/templates/t1',
        body: { ...adminTemplate, lastSaveError: 'OnlyOffice не смог сохранить документ' },
      },
      { path: '/api/datasources/options', body: [] },
    ]);
    const { router } = renderRoute('/admin/templates/t1?tab=settings');
    expect(await screen.findByText('Счёт')).toBeInTheDocument();
    expect(screen.getByText('версия 3')).toBeInTheDocument();
    expect(screen.getByText('OnlyOffice не смог сохранить документ')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Параметры' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=params'));
    await userEvent.click(screen.getByRole('tab', { name: 'Графики' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=charts'));
    expect(await screen.findByRole('button', { name: 'Добавить график' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'PDF' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=pdf'));
    expect(await screen.findByRole('button', { name: 'Загрузить PDF' })).toBeInTheDocument();
  });

  it('показывает ошибку загрузки подключений на вкладках «Данные» и «Параметры»', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      {
        path: '/api/datasources/options',
        status: 503,
        body: { error: { code: 'UNAVAILABLE', message: 'Список подключений недоступен' } },
      },
    ]);
    renderRoute('/admin/templates/t1?tab=data');

    expect(await screen.findByText('Список подключений недоступен')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Параметры' }));
    expect(screen.getByText('Список подключений недоступен')).toBeInTheDocument();
  });

  it('возврат на вкладку «Документ» посылает resize, редактор остаётся смонтированным', async () => {
    const { calls } = mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { method: 'POST', path: '/api/templates/t1/edit-lock', body: { state: 'mine' } },
      { method: 'DELETE', path: '/api/templates/t1/edit-lock', status: 204 },
      {
        path: '/api/templates/t1/editor-config',
        body: {
          document: { fileType: 'docx', key: 'k1', title: 'x.docx', url: 'http://x' },
          documentType: 'word',
          editorConfig: {},
        },
      },
      { path: '/api/datasources/options', body: [] },
    ]);
    renderRoute('/admin/templates/t1?tab=document');
    const editor = await screen.findByTestId('oo');
    await userEvent.click(screen.getByRole('tab', { name: 'Параметры' }));
    expect(editor).toBeInTheDocument();
    const onResize = vi.fn();
    window.addEventListener('resize', onResize);
    await userEvent.click(screen.getByRole('tab', { name: 'Документ' }));
    try {
      await waitFor(() => expect(onResize).toHaveBeenCalled());
    } finally {
      window.removeEventListener('resize', onResize);
    }
    expect(screen.getByTestId('oo')).toBe(editor);
    // Переключение вкладок блокировку не снимает: DocumentTab остаётся смонтированным.
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });

  it('?full=1 открывает развёрнутый режим; смена вкладки убирает full из адреса', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { method: 'POST', path: '/api/templates/t1/edit-lock', body: { state: 'mine' } },
      { method: 'DELETE', path: '/api/templates/t1/edit-lock', status: 204 },
      {
        path: '/api/templates/t1/editor-config',
        body: {
          document: { fileType: 'docx', key: 'k1', title: 'x.docx', url: 'http://x' },
          documentType: 'word',
          editorConfig: {},
        },
      },
      { path: '/api/datasources/options', body: [] },
    ]);
    const { router, container } = renderRoute('/admin/templates/t1?tab=document&full=1');
    await screen.findByTestId('oo');
    expect(container.querySelector('.cr-doc-full')).not.toBeNull();
    const doc = () => container.querySelector('.cr-doc-bar') as HTMLElement;
    await userEvent.click(within(doc()).getByRole('button', { name: 'Свернуть' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=document'));
    await waitFor(() => expect(container.querySelector('.cr-doc-full')).toBeNull());
    await userEvent.click(within(doc()).getByRole('button', { name: 'Развернуть' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=document&full=1'));
    await waitFor(() => expect(container.querySelector('.cr-doc-full')).not.toBeNull());
    await userEvent.click(screen.getByRole('tab', { name: 'Данные' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=data'));
    await waitFor(() => expect(container.querySelector('.cr-doc-full')).toBeNull());
  });

  it('«Документ» → «Настройки» → замена файла: запрос несёт holder вкладки «Документ», редактор перечитывает конфиг', async () => {
    let key = 'k1';
    const { calls } = mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { method: 'POST', path: '/api/templates/t1/edit-lock', body: { state: 'mine' } },
      { method: 'DELETE', path: '/api/templates/t1/edit-lock', status: 204 },
      {
        method: 'PUT',
        path: '/api/templates/t1/file',
        handler: () => {
          key = 'k2';
          return { body: { ...adminTemplate, version: adminTemplate.version + 1 } };
        },
      },
      {
        path: '/api/templates/t1/editor-config',
        handler: () => ({
          body: {
            document: { fileType: 'docx', key, title: 'x.docx', url: 'http://x' },
            documentType: 'word',
            editorConfig: {},
          },
        }),
      },
      { path: '/api/datasources/options', body: [] },
    ]);
    renderRoute('/admin/templates/t1?tab=document');
    await screen.findByTestId('oo');
    await userEvent.click(screen.getByRole('tab', { name: 'Настройки' }));
    await userEvent.upload(
      await screen.findByLabelText('Новый файл шаблона'),
      new File(['PK'], 'new.docx'),
    );
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const lockCall = calls.find((c) => c.path === '/api/templates/t1/edit-lock')!;
    const holder = (lockCall.body as { holder: string }).holder;
    expect(calls.find((c) => c.method === 'PUT')!.path).toBe(
      `/api/templates/t1/file?holder=${holder}`,
    );
    // Версия выросла: DocumentTab перечитывает конфиг, блокировка не снималась.
    await waitFor(() =>
      expect(
        calls.filter((c) => c.path.startsWith('/api/templates/t1/editor-config')),
      ).toHaveLength(2),
    );
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    expect(calls.filter((c) => c.path === '/api/datasources/options')).toHaveLength(1);
  });

  it('страница открыта на «Настройках»: блокировка не берётся, замена файла без holder', async () => {
    const { calls } = mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { method: 'PUT', path: '/api/templates/t1/file', body: adminTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    renderRoute('/admin/templates/t1?tab=settings');
    await userEvent.upload(
      await screen.findByLabelText('Новый файл шаблона'),
      new File(['PK'], 'new.docx'),
    );
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')!.path).toBe('/api/templates/t1/file');
    expect(calls.some((c) => c.path.includes('/edit-lock'))).toBe(false);
  });
  it('предупреждение о русских буквах в тегах: список и «и ещё N»; при total = 0 скрыто', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      {
        path: '/api/templates/t1/tag-warnings',
        body: {
          warnings: [
            { tag: '{d.data[].сnt:aggSum}', word: 'сnt', letters: ['с'] },
            { tag: '{с.g[i].cnt}', word: 'с', letters: ['с'] },
          ],
          total: 5,
        },
      },
      { path: '/api/datasources/options', body: [] },
    ]);
    renderRoute('/admin/templates/t1?tab=settings');
    expect(
      await screen.findByText('В тегах есть русские буквы вместо латинских'),
    ).toBeInTheDocument();
    expect(screen.getByText('{d.data[].сnt:aggSum}')).toBeInTheDocument();
    expect(screen.getByText(/«с» в «сnt» — русская/)).toBeInTheDocument();
    expect(screen.getByText(/«с» в начале тега — русская/)).toBeInTheDocument();
    expect(screen.getByText('и ещё 3')).toBeInTheDocument();
  });

  it('без предупреждений баннера нет', async () => {
    const { calls } = mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { path: '/api/templates/t1/tag-warnings', body: { warnings: [], total: 0 } },
      { path: '/api/datasources/options', body: [] },
    ]);
    renderRoute('/admin/templates/t1?tab=settings');
    await screen.findByText('Счёт');
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/tag-warnings'))).toBe(true));
    expect(screen.queryByText('В тегах есть русские буквы вместо латинских')).toBeNull();
  });

  it('редактор без права правки: DTO пользователя → сообщение вместо вкладок (§43.3)', async () => {
    const {
      queries: _q,
      charts: _c,
      attachments: _a,
      datasourceId: _d,
      ...userDto
    } = adminTemplate;
    mockApi([
      { path: '/api/auth/me', body: { id: 'ed-id', login: 'editor', role: 'editor' } },
      { path: '/api/templates/t1', body: userDto },
    ]);
    const { router } = renderRoute('/admin/templates/t1');
    expect(await screen.findByText('нет права на правку шаблона')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    mockApi([
      { path: '/api/auth/me', body: { id: 'ed-id', login: 'editor', role: 'editor' } },
      { path: '/api/templates', body: [] },
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'К списку шаблонов' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/templates'));
  });

  it('403 от API → «нет права на правку шаблона»', async () => {
    mockApi([
      { path: '/api/auth/me', body: { id: 'ed-id', login: 'editor', role: 'editor' } },
      {
        path: '/api/templates/t1',
        status: 403,
        body: { error: { code: 'FORBIDDEN', message: 'нет права на правку шаблона' } },
      },
    ]);
    renderRoute('/admin/templates/t1');
    expect(await screen.findByText('нет права на правку шаблона')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('уход из редактора сбрасывает очередь карточек ассистента', async () => {
    mockApi([adminMe, { path: '/api/templates/t1', body: adminTemplate }]);
    let bridge: AssistantBridge | null = null;
    function Probe() {
      bridge = useAssistantBridge();
      return null;
    }
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <>
          {open && <TemplateEditorPage />}
          <button onClick={() => setOpen(false)}>close</button>
          <Probe />
        </>
      );
    }
    renderWithProviders(
      <AssistantBridgeProvider>
        <Host />
      </AssistantBridgeProvider>,
      { route: '/admin/templates/t1?tab=charts', path: '/admin/templates/:id' },
    );
    await waitFor(() => expect(bridge!.editor?.templateId).toBe('t1'));
    // Правки на другой вкладке: карточка остаётся в очереди без переключения.
    act(() => {
      bridge!.registerDirty(() => true);
    });
    const card = {
      type: 'query' as const,
      templateId: 't1',
      templateName: 'Счёт',
      key: 'items',
      mode: 'list' as const,
      sql: 'select 1',
      datasourceId: 'd1',
      check: { ok: true as const, columns: [] },
    };
    act(() => {
      expect(bridge!.apply(card)).toBe('queued');
    });
    await userEvent.click(screen.getByRole('button', { name: 'close' }));
    expect(bridge!.takePending('query')).toEqual([]);
  });
});
