import type { TemplateAdminDetails } from '@carbone-reports/shared';
import { screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { changeLocale } from '../../../i18n';
import { mockApi, pickOption, renderWithProviders } from '../../../test/utils';
import { DataTab } from './DataTab';
import { AssistantBridgeProvider, useAssistantBridge } from '../../../features/assistant/bridge';
import { adminTemplate } from '../../../test/fixtures';

const t = {
  ...adminTemplate,
  params: [
    {
      name: 'limit',
      label: 'Лимит',
      type: 'number',
      required: false,
      defaultValue: 2,
      options: null,
    },
  ],
  queries: [
    { key: 'company', mode: 'single', sql: 'select 1 as name', datasourceId: 'd1' },
    { key: 'orders', mode: 'list', sql: 'select id from orders limit :limit', datasourceId: 'd2' },
  ],
} as TemplateAdminDetails;

const props = {
  template: t,
  testParams: { limit: 2 },
  onTestParams: () => {},
  previewData: null,
  onPreviewData: () => {},
  datasources: [
    { id: 'd1', name: 'Основная БД', kind: 'postgresql' as const },
    { id: 'd2', name: 'Склад', kind: 'postgresql' as const },
  ],
};

describe('DataTab', () => {
  it('DataTab: у запроса выбор подключения', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/queries',
        handler: ({ body }) => ({ body: { ...t, queries: body } }),
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    const datasource = await screen.findByRole('combobox', { name: 'Подключение' });
    expect(datasource).toHaveTextContent('Основная БД');
    await pickOption(datasource, 'Склад');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect((calls[0]!.body as { datasourceId: string }[])[0]!.datasourceId).toBe('d2');
  });

  it('DataTab: выбор Trino сохраняет datasourceId в смешанном списке источников', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/queries',
        handler: ({ body }) => ({ body: { ...t, queries: body } }),
      },
    ]);
    renderWithProviders(
      <DataTab
        {...props}
        datasources={[...props.datasources, { id: 'd3', name: 'Trino TPCH', kind: 'trino' }]}
      />,
    );
    const datasource = await screen.findByRole('combobox', { name: 'Подключение' });
    await pickOption(datasource, 'Trino TPCH');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual([
      { key: 'company', mode: 'single', sql: 'select 1 as name', datasourceId: 'd3' },
      {
        key: 'orders',
        mode: 'list',
        sql: 'select id from orders limit :limit',
        datasourceId: 'd2',
      },
    ]);
  });

  it('DataTab: новый запрос — с подключением шаблона', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/queries',
        handler: ({ body }) => ({ body: { ...t, queries: body } }),
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Добавить запрос' }));
    expect(screen.getByRole('combobox', { name: 'Подключение' })).toHaveTextContent('Основная БД');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual([
      { key: 'company', mode: 'single', sql: 'select 1 as name', datasourceId: 'd1' },
      {
        key: 'orders',
        mode: 'list',
        sql: 'select id from orders limit :limit',
        datasourceId: 'd2',
      },
      { key: 'query1', mode: 'list', sql: 'select 1', datasourceId: 'd1' },
    ]);
  });

  it('выполнение запроса с тестовыми параметрами и показ строк', async () => {
    const { calls } = mockApi([
      {
        method: 'POST',
        path: '/api/templates/t1/queries/run',
        body: {
          columns: ['id', 'meta'],
          rows: [
            { id: 1, meta: { a: 1 } },
            { id: 2, meta: null },
          ],
          truncated: true,
        },
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    await userEvent.click(await screen.findByRole('button', { name: /orders/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Выполнить' }));
    expect(await screen.findByText('{"a":1}')).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.getByText(/первые 50 строк/)).toBeInTheDocument();
    expect(calls[0]!.body).toEqual({
      sql: 'select id from orders limit :limit',
      datasourceId: 'd2',
      params: { limit: 2 },
    });
  });

  it('правка и сохранение запросов; ошибка у поля ключа', async () => {
    let attempt = 0;
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/queries',
        handler: ({ body }) =>
          ++attempt === 1
            ? {
                status: 400,
                body: {
                  error: {
                    code: 'VALIDATION',
                    message: 'неверные данные запроса',
                    details: [{ path: '/0/key', message: 'ключ "params" зарезервирован' }],
                  },
                },
              }
            : { body: { ...t, queries: body } },
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    const key = await screen.findByLabelText('Ключ запроса');
    await userEvent.clear(key);
    await userEvent.type(key, 'params');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    expect(await screen.findByText('ключ "params" зарезервирован')).toBeInTheDocument();

    await userEvent.clear(key);
    await userEvent.type(key, 'firm');
    const sql = screen.getByLabelText('SQL');
    await userEvent.clear(sql);
    await userEvent.type(sql, 'select 2');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    await waitFor(() => expect(attempt).toBe(2));
    expect(calls.at(-1)!.body).toEqual([
      { key: 'firm', mode: 'single', sql: 'select 2', datasourceId: 'd1' },
      {
        key: 'orders',
        mode: 'list',
        sql: 'select id from orders limit :limit',
        datasourceId: 'd2',
      },
    ]);
  });

  it('добавление запроса с уникальным ключом и удаление', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/queries',
        handler: ({ body }) => ({ body: { ...t, queries: body } }),
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Добавить запрос' }));
    expect(screen.getByLabelText('Ключ запроса')).toHaveValue('query1');
    await userEvent.click(screen.getByRole('button', { name: /company/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Удалить запрос' }));
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    await waitFor(() => expect(calls.length).toBe(1));
    expect((calls[0]!.body as { key: string }[]).map((q) => q.key)).toEqual(['orders', 'query1']);
  });

  const validation = (details: unknown) => ({
    status: 400,
    body: { error: { code: 'VALIDATION', message: 'неверные данные запроса', details } },
  });

  it('ошибка у невыбранного запроса видна в списке и под формой', async () => {
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/queries',
        handler: () => validation([{ path: '/1/sql', message: 'sql пустой' }]),
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    await screen.findByLabelText('Ключ запроса');
    await userEvent.type(screen.getByLabelText('SQL'), ' ');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    expect(await screen.findByText(/Запрос «orders»: sql пустой/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /orders.*ошибка/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /company/ })).not.toHaveTextContent('ошибка');
  });

  it('ошибка «только чтение» показывается под SQL выбранного запроса', async () => {
    const message =
      'Разрешены только запросы на чтение (SELECT); найдено: UPDATE. Если это имя колонки, возьмите его в двойные кавычки';
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/queries',
        handler: () => validation([{ path: '/0/sql', message }]),
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    await userEvent.type(await screen.findByLabelText('SQL'), ' ');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить запросы' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('результат выполнения сбрасывается при смене выбранного запроса', async () => {
    mockApi([
      {
        method: 'POST',
        path: '/api/templates/t1/queries/run',
        body: { columns: ['id'], rows: [{ id: 7 }], truncated: false },
      },
    ]);
    renderWithProviders(<DataTab {...props} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Выполнить' }));
    expect(await screen.findByText('Результат запроса «company»')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /orders/ }));
    expect(screen.queryByText(/Результат запроса/)).not.toBeInTheDocument();
    expect(screen.queryByText('7')).not.toBeInTheDocument();
  });

  it('без изменений сохранить нельзя; «Отменить» возвращает сохранённые запросы', async () => {
    mockApi([]);
    renderWithProviders(<DataTab {...props} />);
    const save = () => screen.getByRole('button', { name: 'Сохранить запросы' });
    await screen.findByLabelText('SQL');
    expect(save()).toBeDisabled();
    await userEvent.type(screen.getByLabelText('SQL'), 'X');
    await userEvent.click(screen.getByRole('button', { name: 'Добавить запрос' }));
    expect(save()).toBeEnabled();
    expect(screen.getByText('Есть несохранённые изменения')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Отменить' }));
    expect(screen.queryByRole('button', { name: /query1/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /company/ }));
    expect(screen.getByLabelText('SQL')).toHaveValue('select 1 as name');
    expect(save()).toBeDisabled();
  });

  describe('обновление шаблона', () => {
    const newer = {
      ...t,
      updatedAt: '2026-02-01T00:00:00Z',
      queries: [{ key: 'other', mode: 'list', sql: 'select 9' }],
    } as TemplateAdminDetails;
    function Harness() {
      const [tpl, setTpl] = useState(t);
      return (
        <>
          <button onClick={() => setTpl(newer)}>refresh</button>
          <DataTab {...props} template={tpl} />
        </>
      );
    }

    it('несохранённый черновик сохраняется, показывается предупреждение', async () => {
      mockApi([]);
      renderWithProviders(<Harness />);
      await userEvent.type(await screen.findByLabelText('SQL'), 'X');
      await userEvent.click(screen.getByRole('button', { name: 'refresh' }));
      expect(screen.getByLabelText('SQL')).toHaveValue('select 1 as nameX');
      expect(screen.getByLabelText('Ключ запроса')).toHaveValue('company');
      expect(screen.getByText(/Шаблон изменился на сервере/)).toBeInTheDocument();
    });

    it('чистый черновик подхватывает новый шаблон', async () => {
      mockApi([]);
      renderWithProviders(<Harness />);
      await screen.findByLabelText('SQL');
      await userEvent.click(screen.getByRole('button', { name: 'refresh' }));
      expect(screen.getByLabelText('Ключ запроса')).toHaveValue('other');
      expect(screen.queryByText(/Шаблон изменился на сервере/)).not.toBeInTheDocument();
    });
  });

  it('карточка ассистента из очереди моста применяется при монтировании вкладки', async () => {
    mockApi([]);
    function Seed() {
      const bridge = useAssistantBridge();
      const [ready, setReady] = useState(false);
      useEffect(() => {
        const off = bridge.registerEditor({
          templateId: 't1',
          templateName: 'T',
          saved: () => ({ datasourceId: 'd1', queries: [], params: [] }),
          openTab: () => {},
        });
        return off;
      }, [bridge.registerEditor]);
      useEffect(() => {
        if (!bridge.editor || ready) return;
        bridge.apply({
          type: 'query',
          templateId: 't1',
          templateName: 'T',
          key: 'items',
          mode: 'list',
          sql: 'select 7',
          datasourceId: 'd2',
          check: { ok: true, columns: [] },
        });
        setReady(true);
      }, [bridge, ready]);
      return ready ? <DataTab {...props} /> : null;
    }
    renderWithProviders(
      <AssistantBridgeProvider>
        <Seed />
      </AssistantBridgeProvider>,
    );
    expect(await screen.findByRole('button', { name: /items/ })).toBeInTheDocument();
    expect(screen.getByText('Есть несохранённые изменения')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Ключ запроса' })).toHaveValue('items');
    expect(screen.getByRole('combobox', { name: 'Подключение' })).toHaveTextContent('Склад');
  });
});

// §44.6: моки на латинице — кириллица на вкладке могла бы прийти только из кода.
describe('DataTab на en', () => {
  it('подписи, режимы, результат и несохранённые правки — без кириллицы', async () => {
    await changeLocale('en', { persist: 'none' });
    mockApi([
      {
        method: 'POST',
        path: '/api/templates/t1/queries/run',
        body: { columns: ['id'], rows: [], truncated: true },
      },
    ]);
    const latin = {
      ...t,
      name: 'Invoice',
      description: 'Invoice for payment',
      params: [{ ...t.params[0]!, label: 'Limit' }],
    } as TemplateAdminDetails;
    renderWithProviders(
      <DataTab
        {...props}
        template={latin}
        datasources={[
          { id: 'd1', name: 'Main DB', kind: 'postgresql' as const },
          { id: 'd2', name: 'Warehouse', kind: 'postgresql' as const },
        ]}
      />,
    );
    expect(await screen.findByText('Test parameters')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add query' })).toBeInTheDocument();
    expect(screen.getByText('Key (in the template — d.key)')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'List of rows' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Single row' })).toBeChecked();
    expect(screen.getAllByText('single row').length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('Result of query “company”')).toBeInTheDocument();
    expect(screen.getByText('The query returned no rows')).toBeInTheDocument();
    expect(screen.getByText('Showing the first 50 rows.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'List of rows' }));
    expect(screen.getByText('You have unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save queries' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/[Ѐ-ӿ]/);
  });
});
