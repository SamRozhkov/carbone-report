import type { TemplateAdminDetails } from '@carbone-reports/shared';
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

const workspaceTemplate = {
  ...adminTemplate,
  params: [
    {
      name: 'customer',
      label: 'Клиент',
      type: 'string',
      required: false,
      defaultValue: null,
      options: null,
    },
  ],
  queries: [
    { key: 'company', mode: 'single', sql: 'select 1 as name', datasourceId: 'd1' },
    { key: 'orders', mode: 'list', sql: 'select id from orders', datasourceId: 'd1' },
  ],
} as TemplateAdminDetails;

const checkTemplate = {
  ...workspaceTemplate,
  params: [
    ...workspaceTemplate.params,
    {
      name: 'city',
      label: 'Город',
      type: 'query',
      required: false,
      defaultValue: null,
      options: null,
      sql: 'select name from cities where customer = :customer',
      datasourceId: 'd1',
      multiple: false,
      dependsOn: ['customer'],
    },
  ],
} as TemplateAdminDetails;

async function clickAct(element: HTMLElement) {
  await act(async () => {
    await userEvent.click(element);
  });
}

async function replaceAct(element: HTMLElement, value: string) {
  await act(async () => {
    await userEvent.clear(element);
    await userEvent.type(element, value);
  });
}

describe('TemplateEditorPage', () => {
  it('четыре раздела, действия шапки и локальные представления без смены URL', async () => {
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
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Документ',
      'Данные',
      'Результат',
      'Настройки',
    ]);
    expect(screen.getByRole('button', { name: 'Выгрузить' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Скачать файл' })).toHaveAttribute(
      'href',
      '/api/templates/t1/download',
    );

    await clickAct(screen.getByRole('tab', { name: 'Данные' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=data'));
    expect(await screen.findByRole('radio', { name: 'Запросы' })).toBeChecked();
    expect(await screen.findByRole('button', { name: 'Добавить запрос' })).toBeInTheDocument();

    await clickAct(screen.getByRole('tab', { name: 'Результат' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=result'));
    expect(await screen.findByRole('radio', { name: 'Графики' })).toBeChecked();
    expect(await screen.findByRole('button', { name: 'Добавить график' })).toBeInTheDocument();
    await clickAct(screen.getByRole('radio', { name: 'PDF' }));
    expect(router.state.location.search).toBe('?tab=result');
    expect(await screen.findByRole('button', { name: 'Загрузить PDF' })).toBeInTheDocument();
  });

  it.each([
    {
      legacy: 'params',
      tab: 'data',
      local: 'Параметры',
      role: 'textbox',
      content: 'Имя параметра 1',
    },
    {
      legacy: 'charts',
      tab: 'result',
      local: 'Графики',
      role: 'button',
      content: 'Добавить график',
    },
    { legacy: 'pdf', tab: 'result', local: 'PDF', role: 'button', content: 'Загрузить PDF' },
    {
      legacy: 'preview',
      tab: 'result',
      local: 'Предпросмотр',
      role: 'button',
      content: 'Сгенерировать PDF',
    },
  ])('старый ?tab=$legacy открывает $tab/$local и нормализует URL', async (c) => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    const { router } = renderRoute(`/admin/templates/t1?tab=${c.legacy}`);

    expect(await screen.findByRole(c.role, { name: c.content })).toBeVisible();
    expect(screen.getByRole('radio', { name: c.local })).toBeChecked();
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    await waitFor(() => expect(router.state.location.search).toBe(`?tab=${c.tab}`));
  });

  it('локальные Queries/Params и глобальные разделы сохраняют выбранный запрос, черновики и тестовые значения', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: workspaceTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    renderRoute('/admin/templates/t1?tab=data');

    await clickAct(await screen.findByRole('button', { name: /orders/ }));
    const queryKey = screen.getByRole('textbox', { name: 'Ключ запроса' });
    await replaceAct(queryKey, 'ordersDraft');
    const testValue = screen.getByRole('textbox', { name: 'Клиент' });
    await replaceAct(testValue, 'ООО Ромашка');

    await clickAct(screen.getByRole('radio', { name: 'Параметры' }));
    const paramLabel = await screen.findByRole('textbox', { name: 'Подпись параметра 1' });
    await replaceAct(paramLabel, 'Заказчик');
    await clickAct(screen.getByRole('radio', { name: 'Запросы' }));
    expect(screen.getByRole('textbox', { name: 'Ключ запроса' })).toHaveValue('ordersDraft');
    expect(screen.getByRole('textbox', { name: 'Клиент' })).toHaveValue('ООО Ромашка');

    await clickAct(screen.getByRole('tab', { name: 'Результат' }));
    await clickAct(screen.getByRole('tab', { name: 'Данные' }));
    expect(await screen.findByRole('radio', { name: 'Запросы' })).toBeChecked();
    expect(await screen.findByRole('textbox', { name: 'Ключ запроса' })).toHaveValue('ordersDraft');
    await clickAct(screen.getByRole('radio', { name: 'Параметры' }));
    expect(screen.getByRole('textbox', { name: 'Подпись параметра 1' })).toHaveValue('Заказчик');
    expect(screen.getByRole('button', { name: 'Отменить' })).toBeVisible();
  });

  it('Проверить в Params использует тестовые значения, только что изменённые в Queries', async () => {
    localStorage.setItem('cr-test-params-t1', JSON.stringify({ customer: 'Старое значение' }));
    const { calls } = mockApi([
      adminMe,
      { path: '/api/templates/t1', body: checkTemplate },
      { path: '/api/datasources/options', body: [] },
      {
        method: 'POST',
        path: '/api/templates/t1/params/city/options',
        body: { options: [{ value: 'Москва', label: 'Москва' }] },
      },
    ]);
    renderRoute('/admin/templates/t1?tab=data');

    const testValue = await screen.findByRole('textbox', { name: 'Клиент' });
    expect(testValue).toHaveValue('Старое значение');
    await replaceAct(testValue, 'Новое значение');
    await clickAct(screen.getByRole('radio', { name: 'Параметры' }));
    await clickAct(await screen.findByRole('button', { name: 'Проверить: параметр 2' }));

    expect(await screen.findByText('Москва (Москва)')).toBeInTheDocument();
    expect(calls.filter((c) => c.path.endsWith('/params/city/options')).at(-1)?.body).toEqual({
      params: { customer: 'Новое значение', city: null },
    });
  });

  it('черновик Settings сохраняется при переключении глобальных разделов', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    renderRoute('/admin/templates/t1?tab=settings');

    const name = await screen.findByLabelText('Название шаблона');
    await replaceAct(name, 'Черновик настроек');
    await clickAct(screen.getByRole('tab', { name: 'Данные' }));
    await clickAct(screen.getByRole('tab', { name: 'Настройки' }));

    expect(await screen.findByLabelText('Название шаблона')).toHaveValue('Черновик настроек');
    expect(screen.getByText('Есть несохранённые изменения')).toBeVisible();
  });

  it('AI draft сохраняет грязные Queries после переключения на Settings', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    let bridge: AssistantBridge | null = null;
    function Probe() {
      bridge = useAssistantBridge();
      return null;
    }
    renderWithProviders(
      <AssistantBridgeProvider>
        <TemplateEditorPage />
        <Probe />
      </AssistantBridgeProvider>,
      { route: '/admin/templates/t1?tab=data', path: '/admin/templates/:id' },
    );

    const key = await screen.findByRole('textbox', { name: 'Ключ запроса' });
    await replaceAct(key, 'companyDraft');
    await waitFor(() => expect(bridge!.editor?.templateId).toBe('t1'));
    await clickAct(screen.getByRole('tab', { name: 'Настройки' }));

    expect(bridge!.draft()?.queries).toEqual([
      { key: 'companyDraft', mode: 'single', sql: 'select 1 as name', datasourceId: 'd1' },
    ]);
  });

  it('AI draft сохраняет грязные Params после переключения на Queries', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    let bridge: AssistantBridge | null = null;
    function Probe() {
      bridge = useAssistantBridge();
      return null;
    }
    renderWithProviders(
      <AssistantBridgeProvider>
        <TemplateEditorPage />
        <Probe />
      </AssistantBridgeProvider>,
      { route: '/admin/templates/t1?tab=params', path: '/admin/templates/:id' },
    );

    const label = await screen.findByRole('textbox', { name: 'Подпись параметра 1' });
    await replaceAct(label, 'Период с');
    await waitFor(() => expect(bridge!.editor?.templateId).toBe('t1'));
    await clickAct(screen.getByRole('radio', { name: 'Запросы' }));

    expect(bridge!.draft()?.params[0]).toMatchObject({ name: 'from', label: 'Период с' });
  });

  it('предпросмотр данных и PDF сохраняется при смене внутреннего и глобального раздела', async () => {
    const template = { ...adminTemplate, params: [] } as unknown as TemplateAdminDetails;
    const { calls } = mockApi([
      adminMe,
      { path: '/api/templates/t1', body: template },
      { path: '/api/datasources/options', body: [] },
      {
        method: 'POST',
        path: '/api/templates/t1/preview',
        handler: ({ body }) =>
          (body as { mode: string }).mode === 'data'
            ? { body: { company: { name: 'ООО' }, params: {} } }
            : { raw: '%PDF-1.7', headers: { 'content-type': 'application/pdf' } },
      },
    ]);
    const { router } = renderRoute('/admin/templates/t1?tab=preview');

    await clickAct(await screen.findByRole('button', { name: 'Получить данные' }));
    expect(await screen.findByLabelText('Данные отчёта')).toHaveValue(
      JSON.stringify({ company: { name: 'ООО' }, params: {} }, null, 2),
    );
    await clickAct(screen.getByRole('button', { name: 'Сгенерировать PDF' }));
    const frame = await screen.findByTitle('PDF-предпросмотр');

    await clickAct(screen.getByRole('radio', { name: 'Графики' }));
    await clickAct(screen.getByRole('radio', { name: 'Предпросмотр' }));
    expect(screen.getByTitle('PDF-предпросмотр')).toBe(frame);
    expect(screen.getByTitle('PDF-предпросмотр')).toBeVisible();
    await clickAct(screen.getByRole('tab', { name: 'Данные' }));
    await clickAct(screen.getByRole('tab', { name: 'Результат' }));
    expect(await screen.findByRole('radio', { name: 'Предпросмотр' })).toBeChecked();
    expect(screen.getByTitle('PDF-предпросмотр')).toBe(frame);
    expect(router.state.location.search).toBe('?tab=result');
    expect(calls.filter((c) => c.path === '/api/templates/t1/preview')).toHaveLength(2);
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
    await userEvent.click(screen.getByRole('radio', { name: 'Параметры' }));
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
    await userEvent.click(screen.getByRole('tab', { name: 'Данные' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Параметры' }));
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

  it('AI query-карточка при активном чистом Params открывает Queries и применяется из очереди', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    let bridge: AssistantBridge | null = null;
    function Probe() {
      bridge = useAssistantBridge();
      return null;
    }
    const { router } = renderWithProviders(
      <AssistantBridgeProvider>
        <TemplateEditorPage />
        <Probe />
      </AssistantBridgeProvider>,
      { route: '/admin/templates/t1?tab=params', path: '/admin/templates/:id' },
    );
    expect(await screen.findByLabelText('Подпись параметра 1')).toBeVisible();
    await waitFor(() => expect(bridge!.editor?.templateId).toBe('t1'));
    const card = {
      type: 'query' as const,
      templateId: 't1',
      templateName: 'Счёт',
      key: 'items',
      mode: 'list' as const,
      sql: 'select * from items',
      datasourceId: 'd1',
      check: { ok: true as const, columns: [] },
    };

    await act(async () => {
      expect(bridge!.apply(card)).toBe('opened');
    });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Запросы' })).toBeChecked());
    expect(router.state.location.search).toBe('?tab=data');
    expect(await screen.findByRole('textbox', { name: 'Ключ запроса' })).toHaveValue('items');
    expect(screen.getByLabelText('SQL')).toHaveValue('select * from items');
    expect(bridge!.takePending('query')).toEqual([]);
  });

  it('AI открывает data с локальными params, а data сохраняет текущий локальный выбор', async () => {
    mockApi([
      adminMe,
      { path: '/api/templates/t1', body: adminTemplate },
      { path: '/api/datasources/options', body: [] },
    ]);
    let bridge: AssistantBridge | null = null;
    function Probe() {
      bridge = useAssistantBridge();
      return null;
    }
    const { router } = renderWithProviders(
      <AssistantBridgeProvider>
        <TemplateEditorPage />
        <Probe />
      </AssistantBridgeProvider>,
      { route: '/admin/templates/t1?tab=settings', path: '/admin/templates/:id' },
    );
    await waitFor(() => expect(bridge!.editor?.templateId).toBe('t1'));
    const card = (label: string) => ({
      type: 'param' as const,
      templateId: 't1',
      templateName: 'Счёт',
      param: {
        name: 'from',
        label,
        type: 'string' as const,
        required: true,
        defaultValue: null,
        options: null,
        sql: null,
        multiple: false,
      },
    });

    await act(async () => {
      expect(bridge!.apply(card('Начало'))).toBe('opened');
    });
    await waitFor(() => expect(router.state.location.search).toBe('?tab=data'));
    expect(screen.getByRole('radio', { name: 'Параметры' })).toBeChecked();
    expect(await screen.findByLabelText('Подпись параметра 1')).toHaveValue('Начало');

    await clickAct(screen.getByRole('radio', { name: 'Запросы' }));
    await act(async () => {
      expect(bridge!.apply(card('Период с'))).toBe('opened');
    });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Параметры' })).toBeChecked());
    expect(screen.getByLabelText('Подпись параметра 1')).toHaveValue('Период с');
    await act(async () => {
      bridge!.editor!.openTab('data');
    });
    expect(router.state.location.search).toBe('?tab=data');
    expect(screen.getByRole('radio', { name: 'Параметры' })).toBeChecked();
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
