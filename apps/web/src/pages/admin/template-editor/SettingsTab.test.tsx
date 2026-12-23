import type { TemplateAdminDetails } from '@carbone-reports/shared';
import { LOCALE_NAMES } from '@carbone-reports/shared/i18n';
import { useState } from 'react';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { MockRoute } from '../../../test/utils';
import { mockApi, pickOption, renderWithProviders } from '../../../test/utils';
import { SettingsTab } from './SettingsTab';
import { adminTemplate } from '../../../test/fixtures';

const t = adminTemplate as TemplateAdminDetails;
const datasources = [{ id: 'd1', name: 'Склад', kind: 'postgresql' as const }];

describe('SettingsTab', () => {
  it('SettingsTab: подпись «подключение по умолчанию» с пояснением', async () => {
    mockApi([{ path: '/api/datasources/options', body: [] }]);
    renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
    expect(await screen.findByText('Подключение по умолчанию')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Применяется к новым запросам и SQL-спискам. Существующие запросы и параметры не изменяются.',
      ),
    ).toBeInTheDocument();
  });

  it('выбор Trino сохраняет datasourceId подключения по умолчанию', async () => {
    const { calls } = mockApi([
      { path: '/api/datasources/options', body: [] },
      {
        method: 'PATCH',
        path: '/api/templates/t1',
        handler: ({ body }) => ({ body: { ...t, ...(body as object) } }),
      },
    ]);
    renderWithProviders(
      <SettingsTab
        datasources={[...datasources, { id: 'd3', name: 'Trino TPCH', kind: 'trino' }]}
        template={t}
      />,
    );
    const datasource = await screen.findByRole('combobox', { name: 'Подключение по умолчанию' });
    await pickOption(datasource, 'Trino TPCH');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить настройки' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({ datasourceId: 'd3' });
  });

  it('сохраняет название и описание', async () => {
    const { calls } = mockApi([
      {
        path: '/api/datasources/options',
        body: [
          {
            id: 'd1',
            kind: 'postgresql',
            name: 'Склад',
            host: 'h',
            port: 5432,
            database: 'd',
            username: 'u',
            sslMode: 'disable',
            sslCa: null,
            createdAt: '',
          },
        ],
      },
      {
        method: 'PATCH',
        path: '/api/templates/t1',
        handler: ({ body }) => ({ body: { ...t, ...(body as object) } }),
      },
    ]);
    renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
    const name = await screen.findByLabelText('Название шаблона');
    await userEvent.clear(name);
    await userEvent.type(name, 'Счёт-фактура');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить настройки' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({
      name: 'Счёт-фактура',
      description: 'Счёт на оплату',
      datasourceId: 'd1',
      defaultOutput: 'pdf',
    });
  });

  it('язык отчёта: значение шаблона, 7 языков и «Как у пользователя», сохранение, подсказка', async () => {
    const { calls } = mockApi([
      { path: '/api/datasources/options', body: [] },
      {
        method: 'PATCH',
        path: '/api/templates/t1',
        handler: ({ body }) => ({ body: { ...t, ...(body as object) } }),
      },
    ]);
    renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
    const combo = await screen.findByRole('combobox', { name: 'Язык отчёта' });
    expect(combo).toHaveTextContent(LOCALE_NAMES.ru);
    expect(
      screen.getByText(
        'Язык задаёт формат дат и чисел, валюту formatC по умолчанию, штамп подписи и нумерацию страниц. Текст шаблона не переводится.',
      ),
    ).toBeInTheDocument();
    await userEvent.click(combo);
    const popup = document.getElementById(combo.getAttribute('aria-controls') ?? '')!;
    const names = within(popup)
      .getAllByRole('option', { hidden: true })
      .map((o) => o.textContent);
    expect(names).toEqual([...Object.values(LOCALE_NAMES), 'Как у пользователя']);
    await pickOption(combo, 'Deutsch');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить настройки' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({ reportLocale: 'de' });
  });

  it('замена файла → PUT multipart', async () => {
    const { calls } = mockApi([
      { path: '/api/datasources/options', body: [] },
      { method: 'PUT', path: '/api/templates/t1/file', body: { ...t, version: 4 } },
    ]);
    renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
    await userEvent.upload(
      await screen.findByLabelText('Новый файл шаблона'),
      new File(['PK'], 'new.docx'),
    );
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(
      ((calls.find((c) => c.method === 'PUT')!.body as FormData).get('file') as File).name,
    ).toBe('new.docx');
    expect(await screen.findByText(/версия 4/)).toBeInTheDocument();
  });

  it('замена файла с номером вкладки «Документ» → ?holder=', async () => {
    const holder = '0b6c6f0e-2b4c-4a51-9a39-1f4b2a3c4d5e';
    const { calls } = mockApi([
      { path: '/api/datasources/options', body: [] },
      { method: 'PUT', path: '/api/templates/t1/file', body: { ...t, version: 4 } },
    ]);
    renderWithProviders(<SettingsTab datasources={datasources} template={t} holder={holder} />);
    await userEvent.upload(
      await screen.findByLabelText('Новый файл шаблона'),
      new File(['PK'], 'new.docx'),
    );
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')!.path).toBe(
      `/api/templates/t1/file?holder=${holder}`,
    );
  });

  it('грязное название сохраняется при обновлении шаблона', async () => {
    mockApi([{ path: '/api/datasources/options', body: [] }]);
    const next = { ...t, name: 'Новое', updatedAt: '2026-02-01T00:00:00Z' };
    function Harness() {
      const [tpl, setTpl] = useState(t);
      return (
        <>
          <button onClick={() => setTpl(next)}>refresh</button>
          <SettingsTab datasources={datasources} template={tpl} />
        </>
      );
    }
    renderWithProviders(<Harness />);
    await userEvent.type(await screen.findByLabelText('Название шаблона'), '!');
    await userEvent.click(screen.getByRole('button', { name: 'refresh' }));
    expect(screen.getByLabelText('Название шаблона')).toHaveValue('Счёт!');
    expect(screen.getByText(/Шаблон изменился на сервере/)).toBeInTheDocument();
  });

  it('без изменений сохранить нельзя; «Отменить» возвращает сохранённое состояние', async () => {
    mockApi([{ path: '/api/datasources/options', body: [] }]);
    renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
    const name = await screen.findByLabelText('Название шаблона');
    const save = () => screen.getByRole('button', { name: 'Сохранить настройки' });
    expect(save()).toBeDisabled();
    expect(screen.queryByText('Есть несохранённые изменения')).not.toBeInTheDocument();
    await userEvent.type(name, '!');
    expect(save()).toBeEnabled();
    expect(screen.getByText('Есть несохранённые изменения')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Отменить изменения настроек' }));
    expect(name).toHaveValue('Счёт');
    expect(save()).toBeDisabled();
    expect(screen.queryByText('Есть несохранённые изменения')).not.toBeInTheDocument();
  });

  it('«Отменить» после обновления шаблона на сервере берёт свежую версию', async () => {
    mockApi([{ path: '/api/datasources/options', body: [] }]);
    const next = { ...t, name: 'Новое', updatedAt: '2026-02-01T00:00:00Z' };
    function Harness() {
      const [tpl, setTpl] = useState(t);
      return (
        <>
          <button onClick={() => setTpl(next)}>refresh</button>
          <SettingsTab datasources={datasources} template={tpl} />
        </>
      );
    }
    renderWithProviders(<Harness />);
    await userEvent.type(await screen.findByLabelText('Название шаблона'), '!');
    await userEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await userEvent.click(screen.getByRole('button', { name: 'Отменить изменения настроек' }));
    expect(screen.getByLabelText('Название шаблона')).toHaveValue('Новое');
    expect(screen.queryByText(/Шаблон изменился на сервере/)).not.toBeInTheDocument();
  });

  describe('блок «Редакторы»', () => {
    it('не рендерится без canManageEditors', async () => {
      const { calls } = mockApi([{ path: '/api/datasources/options', body: [] }]);
      renderWithProviders(
        <SettingsTab datasources={datasources} template={{ ...t, canManageEditors: false }} />,
      );
      await screen.findByLabelText('Название шаблона');
      expect(screen.queryByRole('region', { name: 'Редакторы' })).not.toBeInTheDocument();
      expect(calls.some((c) => c.path.includes('/editors'))).toBe(false);
    });

    it('виден при canManageEditors', async () => {
      mockApi([
        { path: '/api/datasources/options', body: [] },
        { path: '/api/auth/me', body: { id: 'e', login: 'e', role: 'editor' } },
        { path: '/api/users/directory', body: [] },
        { path: '/api/templates/t1/editors', body: { ownerId: null, userIds: [] } },
      ]);
      renderWithProviders(
        <SettingsTab datasources={datasources} template={{ ...t, canManageEditors: true }} />,
      );
      const b = within(await screen.findByRole('region', { name: 'Редакторы' }));
      expect(await b.findByText('не назначен')).toBeInTheDocument();
    });
  });

  describe('раздел «Доступ»', () => {
    const groups = [
      { id: 'g1', name: 'Бухгалтерия', description: '', memberIds: [], createdAt: '' },
      { id: 'g2', name: 'Логистика', description: '', memberIds: [], createdAt: '' },
    ];
    const categories = [
      {
        id: 'c1',
        name: 'Финансы',
        sortOrder: 1,
        public: false,
        groupIds: ['g1'],
        templateCount: 1,
      },
      { id: 'c2', name: 'Общие', sortOrder: 2, public: true, groupIds: [], templateCount: 0 },
      { id: 'c3', name: 'Черновики', sortOrder: 3, public: false, groupIds: [], templateCount: 0 },
    ];
    const WARNING = 'Шаблон сейчас доступен только администраторам';
    const DIRTY_WARNING = 'После сохранения шаблон будет доступен только администраторам';
    const routes = (access: object): MockRoute[] => [
      { path: '/api/datasources/options', body: [] },
      { path: '/api/groups', body: groups },
      { path: '/api/categories', body: categories },
      { path: '/api/templates/t1/access', body: access },
      {
        method: 'PUT',
        path: '/api/templates/t1/access',
        handler: ({ body }) => ({ body }),
      },
    ];
    const section = async () => within(await screen.findByRole('region', { name: 'Доступ' }));

    it('закрытый шаблон без групп: предупреждение; выбор группы убирает его и сохраняется', async () => {
      const { calls } = mockApi(routes({ public: false, categoryId: null, groupIds: [] }));
      renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
      const s = await section();
      expect(await s.findByText(WARNING)).toBeInTheDocument();
      expect(s.getByRole('group', { name: 'Группы' })).toBeInTheDocument();
      await pickOption(s.getByRole('combobox', { name: 'Группы' }), 'Логистика');
      expect(s.queryByText(WARNING)).not.toBeInTheDocument();
      await userEvent.click(s.getByRole('button', { name: 'Сохранить доступ' }));
      await waitFor(() =>
        expect(calls.find((c) => c.method === 'PUT')).toEqual({
          method: 'PUT',
          path: '/api/templates/t1/access',
          body: { public: false, categoryId: null, groupIds: ['g2'] },
        }),
      );
    });

    it('флажок «Доступно всем» убирает предупреждение', async () => {
      mockApi(routes({ public: false, categoryId: null, groupIds: [] }));
      renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
      const s = await section();
      await s.findByText(WARNING);
      expect(s.getByRole('group', { name: 'Видимость' })).toBeInTheDocument();
      await userEvent.click(s.getByRole('checkbox', { name: 'Доступно всем' }));
      expect(s.queryByText(WARNING)).not.toBeInTheDocument();
    });

    it('категория с группами или «доступно всем» открывает шаблон, пустая — нет', async () => {
      const { calls } = mockApi(routes({ public: false, categoryId: 'c1', groupIds: [] }));
      renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
      const s = await section();
      const combo = await s.findByRole('combobox', { name: 'Категория' });
      await waitFor(() => expect(combo).toHaveTextContent('Финансы'));
      expect(s.queryByText(WARNING)).not.toBeInTheDocument();

      await pickOption(combo, 'Черновики');
      expect(await s.findByText(DIRTY_WARNING)).toBeInTheDocument();
      expect(s.queryByText(WARNING)).not.toBeInTheDocument();

      await pickOption(combo, 'Общие');
      expect(s.queryByText(WARNING)).not.toBeInTheDocument();

      await pickOption(combo, 'Без категории');
      expect(await s.findByText(DIRTY_WARNING)).toBeInTheDocument();

      await userEvent.click(s.getByRole('button', { name: 'Сохранить доступ' }));
      await waitFor(() =>
        expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
          public: false,
          categoryId: null,
          groupIds: [],
        }),
      );
      // После сохранения форма чиста: предупреждение снова про текущее состояние.
      expect(await s.findByText(WARNING)).toBeInTheDocument();
      expect(s.queryByText(DIRTY_WARNING)).not.toBeInTheDocument();
    });

    it('доступный шаблон: предупреждения нет, поля заполнены', async () => {
      mockApi(routes({ public: true, categoryId: null, groupIds: ['g1'] }));
      renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
      const s = await section();
      await waitFor(() => expect(s.getByRole('checkbox', { name: 'Доступно всем' })).toBeChecked());
      await waitFor(() =>
        expect(s.getByRole('combobox', { name: 'Группы' })).toHaveTextContent('Бухгалтерия'),
      );
      expect(s.queryByText(WARNING)).not.toBeInTheDocument();
    });

    it('«Отменить» возвращает сохранённый доступ; без изменений сохранить нельзя', async () => {
      const { calls } = mockApi(routes({ public: false, categoryId: null, groupIds: [] }));
      renderWithProviders(<SettingsTab datasources={datasources} template={t} />);
      const s = await section();
      await s.findByText(WARNING);
      expect(s.getByRole('button', { name: 'Сохранить доступ' })).toBeDisabled();
      await userEvent.click(s.getByRole('checkbox', { name: 'Доступно всем' }));
      expect(s.getByText('Есть несохранённые изменения')).toBeInTheDocument();
      await userEvent.click(s.getByRole('button', { name: 'Отменить изменения доступа' }));
      expect(s.getByRole('checkbox', { name: 'Доступно всем' })).not.toBeChecked();
      expect(s.getByText(WARNING)).toBeInTheDocument();
      expect(s.queryByText('Есть несохранённые изменения')).not.toBeInTheDocument();
      expect(s.getByRole('button', { name: 'Сохранить доступ' })).toBeDisabled();
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    });
  });
});
