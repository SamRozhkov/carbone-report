import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { changeLocale } from '../i18n';
import { adminMe, mockApi, pickOption, renderRoute, userMe } from '../test/utils';

const templates = [
  {
    id: 't1',
    name: 'Счёт',
    description: 'Счёт на оплату',
    fileExt: 'docx',
    defaultOutput: 'pdf',
    updatedAt: '2026-01-10T10:00:00Z',
    category: null,
  },
  {
    id: 't2',
    name: 'Акт сверки',
    description: '',
    fileExt: 'xlsx',
    defaultOutput: 'xlsx',
    updatedAt: '2026-01-11T10:00:00Z',
    category: null,
  },
];

const tpl = (
  id: string,
  name: string,
  category: { id: string; name: string; sortOrder: number } | null,
) => ({
  id,
  name,
  description: '',
  fileExt: 'docx',
  defaultOutput: 'pdf',
  updatedAt: '2026-01-10T10:00:00Z',
  category,
});
const finance = { id: 'c1', name: 'Финансы', sortOrder: 1 };
const sales = { id: 'c2', name: 'Продажи', sortOrder: 0 };

describe('ReportsPage', () => {
  it('показывает данные строки и открывает отчёт semantic link с клавиатуры', async () => {
    mockApi([userMe, { path: '/api/templates', body: templates }]);
    const { router } = renderRoute('/reports');
    const link = await screen.findByRole('link', { name: 'Счёт' });
    const row = link.closest('li');
    expect(row).not.toBeNull();
    expect(within(row!).getByText('Счёт на оплату')).toBeInTheDocument();
    expect(within(row!).getByText('DOCX')).toBeInTheDocument();
    expect(within(row!).getByText(/^обновлён /)).toBeInTheDocument();
    expect(link).toHaveAttribute('href', '/reports/t1');

    link.focus();
    expect(link).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/reports/t1'));
  });

  it('поиск фильтрует по названию и описанию', async () => {
    mockApi([userMe, { path: '/api/templates', body: templates }]);
    renderRoute('/reports');
    await screen.findByRole('link', { name: 'Счёт' });

    const search = screen.getByLabelText('Поиск отчётов');
    await userEvent.type(search, 'оплат');
    expect(screen.getByRole('link', { name: 'Счёт' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Акт сверки' })).not.toBeInTheDocument();

    await userEvent.clear(search);
    await userEvent.type(search, 'сверк');
    expect(screen.queryByRole('link', { name: 'Счёт' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Акт сверки' })).toBeInTheDocument();
  });

  it('пустой список: админу подсказка про раздел «Шаблоны»', async () => {
    mockApi([adminMe, { path: '/api/templates', body: [] }]);
    renderRoute('/reports');
    expect(await screen.findByText(/создайте первый в разделе «Шаблоны»/)).toBeInTheDocument();
  });

  it('без категорий заголовков разделов нет', async () => {
    mockApi([userMe, { path: '/api/templates', body: templates }]);
    renderRoute('/reports');
    await screen.findByText('Счёт');
    expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
  });

  it('одна категория: заголовков нет', async () => {
    mockApi([
      userMe,
      { path: '/api/templates', body: [tpl('t1', 'Счёт', finance), tpl('t2', 'Акт', finance)] },
    ]);
    renderRoute('/reports');
    await screen.findByText('Счёт');
    expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
  });

  it('шаблоны сгруппированы по категориям: порядок sortOrder, «Без категории» в конце', async () => {
    mockApi([
      userMe,
      {
        path: '/api/templates',
        body: [
          tpl('t1', 'Счёт', finance),
          tpl('t2', 'Сводка', null),
          tpl('t3', 'Акт сверки', finance),
          tpl('t4', 'Продажи за месяц', sales),
        ],
      },
    ]);
    renderRoute('/reports');
    await screen.findByText('Счёт');
    const headings = screen.getAllByRole('heading', { level: 2 });
    expect(headings.map((h) => h.textContent)).toEqual(['Продажи', 'Финансы', 'Без категории']);
    const financeSection = screen.getByRole('region', { name: 'Финансы' });
    expect(within(financeSection).getByText('Счёт')).toBeInTheDocument();
    expect(within(financeSection).getByText('Акт сверки')).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Без категории' })).getByText('Сводка'),
    ).toBeInTheDocument();
  });

  it('равный sortOrder: разделы по имени; поиск скрывает пустой раздел', async () => {
    mockApi([
      userMe,
      {
        path: '/api/templates',
        body: [
          tpl('t1', 'Счёт', { id: 'c1', name: 'Финансы', sortOrder: 0 }),
          tpl('t2', 'Сводка', null),
          tpl('t3', 'Остатки', { id: 'c3', name: 'Склад', sortOrder: 0 }),
        ],
      },
    ]);
    renderRoute('/reports');
    await screen.findByText('Счёт');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Склад',
      'Финансы',
      'Без категории',
    ]);
    await userEvent.type(screen.getByLabelText('Поиск отчётов'), 'сч');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Финансы',
    ]);
    expect(screen.queryByText('Остатки')).not.toBeInTheDocument();
  });

  it('категория «Прочие» — обычный раздел; шаблоны без категории — «Без категории» последним', async () => {
    mockApi([
      userMe,
      {
        path: '/api/templates',
        body: [
          tpl('t1', 'Сводка', null),
          tpl('t2', 'Разное', { id: 'c9', name: 'Прочие', sortOrder: 99 }),
          tpl('t3', 'Счёт', finance),
        ],
      },
    ]);
    renderRoute('/reports');
    await screen.findByText('Счёт');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Финансы',
      'Прочие',
      'Без категории',
    ]);
    expect(
      within(screen.getByRole('region', { name: 'Прочие' })).getByText('Разное'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Без категории' })).getByText('Сводка'),
    ).toBeInTheDocument();
  });

  it('фильтр категории оставляет только выбранный раздел', async () => {
    mockApi([
      userMe,
      {
        path: '/api/templates',
        body: [tpl('t1', 'Счёт', finance), tpl('t2', 'Продажи за месяц', sales)],
      },
    ]);
    renderRoute('/reports');
    await screen.findByRole('link', { name: 'Счёт' });

    const combo = screen.getByRole('combobox', { name: 'Категория' });
    await pickOption(combo, 'Продажи');
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.getByRole('link', { name: 'Продажи за месяц' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Счёт' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Продажи' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Финансы' })).not.toBeInTheDocument();
  });

  it('фильтр выбирает шаблоны без категории отдельно от всех категорий', async () => {
    mockApi([
      userMe,
      {
        path: '/api/templates',
        body: [tpl('t1', 'Счёт', finance), tpl('t2', 'Сводка', null)],
      },
    ]);
    renderRoute('/reports');
    await screen.findByRole('link', { name: 'Счёт' });

    const combo = screen.getByRole('combobox', { name: 'Категория' });
    await pickOption(combo, 'Без категории');
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.getByRole('link', { name: 'Сводка' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Счёт' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Финансы' })).not.toBeInTheDocument();
  });

  it('пустой каталог пользователя отличается от отсутствия результатов', async () => {
    mockApi([userMe, { path: '/api/templates', body: [] }]);
    renderRoute('/reports');
    expect(await screen.findByText('Отчётов пока нет.')).toBeInTheDocument();
    expect(screen.queryByText('Ничего не найдено.')).not.toBeInTheDocument();
  });

  it('поиск без совпадений показывает no results и не оставляет пустых разделов', async () => {
    mockApi([
      userMe,
      {
        path: '/api/templates',
        body: [tpl('t1', 'Счёт', finance), tpl('t2', 'Продажи за месяц', sales)],
      },
    ]);
    renderRoute('/reports');
    await screen.findByRole('link', { name: 'Счёт' });

    await userEvent.type(screen.getByLabelText('Поиск отчётов'), 'отсутствует');
    expect(await screen.findByText('Ничего не найдено.')).toBeInTheDocument();
    expect(screen.queryByText('Отчётов пока нет.')).not.toBeInTheDocument();
    expect(screen.queryAllByRole('region')).toHaveLength(0);
  });

  it('ошибка загрузки отличается от пустого каталога и no results', async () => {
    mockApi([
      userMe,
      {
        path: '/api/templates',
        status: 500,
        body: { error: { code: 'INTERNAL', message: 'сбой сервера' } },
      },
    ]);
    renderRoute('/reports');
    expect(await screen.findByText('сбой сервера')).toBeInTheDocument();
    expect(screen.queryByText('Отчётов пока нет.')).not.toBeInTheDocument();
    expect(screen.queryByText('Ничего не найдено.')).not.toBeInTheDocument();
    expect(screen.queryByText('Загружаем отчёты…')).not.toBeInTheDocument();
  });

  it('пока каталог загружается, показывает loading без empty и error states', async () => {
    mockApi([userMe, { path: '/api/templates', body: templates }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetchMock = vi.mocked(globalThis.fetch);
    const impl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('/api/templates')) await gate;
      return impl(input, init);
    });
    renderRoute('/reports');

    expect(await screen.findByText('Загружаем отчёты…')).toBeInTheDocument();
    expect(screen.queryByText('Отчётов пока нет.')).not.toBeInTheDocument();
    expect(screen.queryByText('Ничего не найдено.')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    release();
    expect(await screen.findByRole('link', { name: 'Счёт' })).toBeInTheDocument();
  });

  // §44.6: моки на латинице — кириллица на странице могла бы прийти только из кода.
  it('на en страница без кириллицы: шапка, меню, разделы, «Без категории», дата', async () => {
    await changeLocale('en', { persist: 'none' });
    mockApi([
      adminMe,
      {
        path: '/api/templates',
        body: [
          tpl('t1', 'Invoice', null),
          tpl('t2', 'Balance', { id: 'c1', name: 'Finance', sortOrder: 0 }),
        ],
      },
    ]);
    renderRoute('/reports');
    await screen.findByText('Invoice');
    expect(screen.getByRole('heading', { level: 1, name: 'Reports' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Uncategorized' })).toBeInTheDocument();
    expect(screen.getByLabelText('Search reports')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Category' })).toBeInTheDocument();
    expect(screen.getAllByText(/^updated /)).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/[Ѐ-ӿ]/);
  });

  it('на en пустой каталог автора — подсказка с разделом “Templates”', async () => {
    await changeLocale('en', { persist: 'none' });
    mockApi([adminMe, { path: '/api/templates', body: [] }]);
    renderRoute('/reports');
    expect(
      await screen.findByText(
        'No templates yet — create the first one in the “Templates” section.',
      ),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/[Ѐ-ӿ]/);
  });

  it('на zh-CN заголовок страницы — из каталога', async () => {
    await changeLocale('zh-CN', { persist: 'none' });
    mockApi([userMe, { path: '/api/templates', body: [tpl('t1', 'Invoice', null)] }]);
    renderRoute('/reports');
    await screen.findByText('Invoice');
    expect(screen.getByRole('heading', { level: 1, name: '报表' })).toBeInTheDocument();
  });
});
