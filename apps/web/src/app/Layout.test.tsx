import type { Role } from '@carbone-reports/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearAssistant } from '../features/assistant/storage';
import { changeLocale } from '../i18n';
import { mockApi, pickOption, renderRoute } from '../test/utils';
import { permissionsOf } from './permissions';

const meAs = (role: Role) => ({
  path: '/api/auth/me',
  body: { id: `${role}-id`, login: role, role },
});

const COMMON = ['Отчёты', 'История', 'Моя подпись'];
const ALL = [
  'Шаблоны',
  'Источники данных',
  'Пользователи',
  'Группы',
  'Категории',
  'Доступ к отчётам',
  'Справка по шаблонам',
];

/** Пункты меню раздела администрирования по ролям. */
const MENU: Record<Role, string[]> = {
  admin: [
    'Шаблоны',
    'Источники данных',
    'Пользователи',
    'Группы',
    'Категории',
    'Доступ к отчётам',
    'Справка по шаблонам',
  ],
  editor: ['Шаблоны', 'Справка по шаблонам'],
  access_manager: ['Группы', 'Категории', 'Доступ к отчётам'],
  user: [],
};

function expectButtonOrder(names: string[]) {
  const buttons = names.map((name) => screen.getByRole('button', { name }));
  buttons.reduce((previous, current) => {
    expect(previous.compareDocumentPosition(current)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    return current;
  });
}

describe('permissionsOf', () => {
  it.each([
    ['admin', { isAdmin: true, canAuthor: true, canManageAccess: true }],
    ['editor', { isAdmin: false, canAuthor: true, canManageAccess: false }],
    ['access_manager', { isAdmin: false, canAuthor: false, canManageAccess: true }],
    ['user', { isAdmin: false, canAuthor: false, canManageAccess: false }],
    [undefined, { isAdmin: false, canAuthor: false, canManageAccess: false }],
  ] as const)('%s', (role, expected) => {
    expect(permissionsOf(role)).toEqual(expected);
  });
});

describe('Layout: меню по ролям (§43.5)', () => {
  it.each(Object.keys(MENU) as Role[])('%s', async (role) => {
    mockApi([meAs(role), { path: '/api/templates', body: [] }]);
    renderRoute('/reports');
    expect(await screen.findByText('Моя подпись')).toBeInTheDocument();
    for (const title of COMMON) expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    for (const title of ALL) {
      if (MENU[role].includes(title)) expect(screen.getByText(title)).toBeInTheDocument();
      else expect(screen.queryByText(title)).not.toBeInTheDocument();
    }
  });
});

describe('Layout: сгруппированная навигация', () => {
  afterEach(clearAssistant);

  it('admin видит три группы и все пункты в рабочем порядке', async () => {
    mockApi([
      { path: '/api/auth/me', body: { ...meAs('admin').body, features: { backups: true } } },
      { path: '/api/templates', body: [] },
    ]);
    renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Работа' })).toBeInTheDocument();
    expectButtonOrder([
      'Работа',
      'Отчёты',
      'История',
      'Моя подпись',
      'Конструктор',
      'Шаблоны',
      'Источники данных',
      'Администрирование',
      'Пользователи',
      'Группы',
      'Категории',
      'Доступ к отчётам',
      'Бэкапы',
    ]);
  });

  it('user видит только непустую группу «Работа»', async () => {
    mockApi([meAs('user'), { path: '/api/templates', body: [] }]);
    renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Работа' })).toBeInTheDocument();
    expectButtonOrder(['Работа', 'Отчёты', 'История', 'Моя подпись']);
    expect(screen.queryByRole('button', { name: 'Конструктор' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Администрирование' })).not.toBeInTheDocument();
  });

  it('editor видит доступную часть «Конструктора» без admin-only пунктов', async () => {
    mockApi([meAs('editor'), { path: '/api/templates', body: [] }]);
    renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Конструктор' })).toBeInTheDocument();
    expectButtonOrder(['Работа', 'Конструктор', 'Шаблоны']);
    expect(screen.queryByRole('button', { name: 'Администрирование' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Источники данных' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Пользователи' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Справка по шаблонам' })).toBeInTheDocument();
  });

  it('access_manager видит только свою группу администрирования', async () => {
    mockApi([meAs('access_manager'), { path: '/api/templates', body: [] }]);
    renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Администрирование' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Конструктор' })).not.toBeInTheDocument();
    expectButtonOrder(['Работа', 'Администрирование', 'Группы', 'Категории', 'Доступ к отчётам']);
    expect(screen.queryByRole('button', { name: 'Пользователи' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Бэкапы' })).not.toBeInTheDocument();
  });

  it('active route сохраняется, а «История» и «Отчёты» открываются одним кликом', async () => {
    mockApi([
      meAs('user'),
      { path: '/api/templates', body: [] },
      { path: '/api/runs', body: { items: [], total: 0 } },
    ]);
    const { router } = renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Работа' })).toBeInTheDocument();
    const reports = screen.getByRole('button', { name: 'Отчёты' });
    const history = screen.getByRole('button', { name: 'История' });
    expect(reports).toHaveClass(/current/);
    expect(history).not.toHaveClass(/current/);

    await userEvent.click(history);
    await waitFor(() => expect(router.state.location.pathname).toBe('/history'));
    await waitFor(() => {
      expect(history).toHaveClass(/current/);
      expect(reports).not.toHaveClass(/current/);
    });

    await userEvent.click(reports);
    await waitFor(() => expect(router.state.location.pathname).toBe('/reports'));
    await waitFor(() => expect(reports).toHaveClass(/current/));
  });

  it('scroll и footer сохраняют все действия и маршруты', async () => {
    mockApi([meAs('admin'), { path: '/api/templates', body: [] }]);
    const { router } = renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Администрирование' })).toBeInTheDocument();
    const scroll = document.querySelector('[class*="gn-aside-header__unified-menu-scroll"]');
    const footer = document.querySelector('[class*="gn-aside-header__footer"]');
    expect(scroll).toContainElement(screen.getByRole('button', { name: 'Работа' }));
    expect(footer).not.toBeNull();
    const footerScope = within(footer as HTMLElement);
    for (const name of [
      'Настройки ассистента',
      'Справка по шаблонам',
      'Тёмная тема',
      'Язык',
      'admin',
      'Выйти',
      'Выйти везде',
    ]) {
      expect(footerScope.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(footerScope.getByRole('button', { name: /^Версия / })).toBeInTheDocument();

    await userEvent.click(footerScope.getByRole('button', { name: 'Справка по шаблонам' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/help'));
    await userEvent.click(footerScope.getByRole('button', { name: 'Настройки ассистента' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/assistant'));
  });

  it('theme и About остаются рабочими нижними действиями', async () => {
    mockApi([
      meAs('admin'),
      { path: '/api/templates', body: [] },
      { path: '/api/version', body: { version: 'test', commit: 'test', builtAt: 'test' } },
    ]);
    renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Администрирование' })).toBeInTheDocument();
    const footer = document.querySelector('[class*="gn-aside-header__footer"]');
    const footerScope = within(footer as HTMLElement);
    await userEvent.click(footerScope.getByRole('button', { name: 'Тёмная тема' }));
    expect(await footerScope.findByRole('button', { name: 'Светлая тема' })).toBeInTheDocument();
    await userEvent.click(footerScope.getByRole('button', { name: /^Версия / }));
    expect(await screen.findByRole('dialog', { name: 'О программе' })).toBeInTheDocument();
  });

  it('compact в jsdom переключает shell и сохраняет нижние действия', async () => {
    mockApi([meAs('admin'), { path: '/api/templates', body: [] }]);
    renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Администрирование' })).toBeInTheDocument();
    const collapse = await screen.findByTitle('Свернуть');
    fireEvent.click(collapse);
    expect(await screen.findByTitle('Развернуть')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Выйти везде' })).toBeInTheDocument();
  });

  it('admin с feature Assistant различает открытие панели и настройки', async () => {
    mockApi([
      {
        path: '/api/auth/me',
        body: { ...meAs('admin').body, features: { assistant: true } },
      },
      { path: '/api/templates', body: [] },
      {
        path: '/api/admin/assistant',
        body: { enabled: false, baseUrl: '', model: '', hasApiKey: false, extraInstructions: '' },
      },
    ]);
    const { router } = renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Работа' })).toBeInTheDocument();
    const footer = document.querySelector('[class*="gn-aside-header__footer"]');
    const footerScope = within(footer as HTMLElement);
    const settings = footerScope.getByRole('button', { name: 'Настройки ассистента' });
    const panel = footerScope.getByRole('button', { name: 'Ассистент' });
    expect(panel).toHaveAttribute('data-gn-composite-bar-item-id', 'assistant-panel');
    expect(settings).toHaveAttribute('data-gn-composite-bar-item-id', 'assistant-settings');

    await userEvent.click(panel);
    expect(await screen.findByRole('complementary', { name: 'Ассистент' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/reports');

    await userEvent.click(settings);
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/assistant'));
  });

  it('feature Assistant остаётся в нижней области и открывает панель', async () => {
    mockApi([
      {
        path: '/api/auth/me',
        body: { ...meAs('user').body, features: { assistant: true } },
      },
      { path: '/api/templates', body: [] },
    ]);
    renderRoute('/reports');

    expect(await screen.findByRole('button', { name: 'Работа' })).toBeInTheDocument();
    const footer = document.querySelector('[class*="gn-aside-header__footer"]');
    expect(footer).not.toBeNull();
    await userEvent.click(within(footer as HTMLElement).getByRole('button', { name: 'Ассистент' }));
    expect(await screen.findByRole('complementary', { name: 'Ассистент' })).toBeInTheDocument();
  });
});

describe('Маршруты /admin по ролям', () => {
  it.each([
    ['editor', '/admin', '/admin/templates'],
    ['editor', '/admin/users', '/reports'],
    ['editor', '/admin/datasources', '/reports'],
    ['editor', '/admin/groups', '/reports'],
    ['access_manager', '/admin', '/admin/groups'],
    ['access_manager', '/admin/templates', '/reports'],
    ['access_manager', '/admin/help', '/reports'],
    ['access_manager', '/admin/users', '/reports'],
    ['access_manager', '/admin/categories', '/admin/categories'],
    ['access_manager', '/admin/access', '/admin/access'],
    ['editor', '/admin/access', '/reports'],
    ['user', '/admin/access', '/reports'],
    ['user', '/admin', '/reports'],
    ['user', '/admin/groups', '/reports'],
  ] as const)('%s: %s → %s', async (role, from, to) => {
    mockApi([
      meAs(role),
      { path: '/api/templates', body: [] },
      { path: '/api/groups', body: [] },
      { path: '/api/categories', body: [] },
    ]);
    const { router } = renderRoute(from);
    await waitFor(() => expect(router.state.location.pathname).toBe(to));
  });
});

describe('Layout: язык интерфейса (§44.1)', () => {
  it('выбор в меню меняет подписи, <html lang> и сохраняется у пользователя', async () => {
    const { calls } = mockApi([
      meAs('admin'),
      { path: '/api/templates', body: [] },
      { method: 'PUT', path: '/api/me/locale', status: 204 },
    ]);
    renderRoute('/reports');
    await pickOption(await screen.findByRole('button', { name: 'Язык' }), 'Deutsch');
    // Пункт меню и заголовок страницы (Task 5: страницы тоже переведены).
    expect(await screen.findByRole('heading', { level: 1, name: 'Berichte' })).toBeInTheDocument();
    expect(screen.getAllByText('Berichte')).toHaveLength(2);
    expect(screen.getByText('Datenquellen')).toBeInTheDocument();
    expect(screen.queryByText('Моя подпись')).not.toBeInTheDocument();
    expect(document.documentElement.lang).toBe('de');
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      { method: 'PUT', path: '/api/me/locale', body: { locale: 'de' } },
    ]);

    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-CA']);
    await pickOption(screen.getByRole('button', { name: 'Sprache' }), 'Wie im Browser');
    // Пункт меню и заголовок страницы (Task 5: страницы тоже переведены).
    expect(await screen.findByRole('heading', { level: 1, name: 'Rapports' })).toBeInTheDocument();
    expect(screen.getAllByText('Rapports')).toHaveLength(2);
    expect(calls.filter((c) => c.method === 'PUT').at(-1)).toEqual({
      method: 'PUT',
      path: '/api/me/locale',
      body: { locale: null },
    });
    // Два выбора в списке на полном маршруте — дольше стандартных 5 с на загруженном раннере.
  }, 15_000);

  it('выбор со страницы входа виден в меню; «Как в браузере» сбрасывает его (I1)', async () => {
    localStorage.setItem('cr.locale', 'es');
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['de-AT']);
    // Как после входа: LocaleSync применил выбор со страницы входа (me.locale = null).
    await changeLocale('es', { persist: 'none' });
    const { calls } = mockApi([
      { path: '/api/auth/me', body: { id: 'u', login: 'u', role: 'user', locale: null } },
      { path: '/api/templates', body: [] },
      { method: 'PUT', path: '/api/me/locale', status: 204 },
    ]);
    renderRoute('/reports');
    const item = await screen.findByRole('button', { name: 'Idioma' });
    await userEvent.click(item);
    const popup = await waitFor(() => {
      const el = document.getElementById(item.getAttribute('aria-controls') ?? '');
      if (!el) throw new Error('список не открыт');
      return el;
    });
    expect(within(popup).getByRole('option', { name: 'Español', hidden: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await pickOption(item, 'Según el navegador');
    // Пункт меню и заголовок страницы (Task 5: страницы тоже переведены).
    expect(await screen.findByRole('heading', { level: 1, name: 'Berichte' })).toBeInTheDocument();
    expect(screen.getAllByText('Berichte')).toHaveLength(2);
    expect(localStorage.getItem('cr.locale')).toBeNull();
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      { method: 'PUT', path: '/api/me/locale', body: { locale: null } },
    ]);
  }, 15_000);

  it('пункт «Язык» работает с клавиатуры (I2)', async () => {
    const { calls } = mockApi([
      meAs('user'),
      { path: '/api/templates', body: [] },
      { method: 'PUT', path: '/api/me/locale', status: 204 },
    ]);
    renderRoute('/reports');
    const item = await screen.findByRole('button', { name: 'Язык' });
    item.focus();
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(item).toHaveAttribute('aria-expanded', 'true'));
    // Активен выбранный пункт «Как в браузере»; вниз: Русский, English.
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    // Пункт меню и заголовок страницы (Task 5: страницы тоже переведены).
    expect(await screen.findByRole('heading', { level: 1, name: 'Reports' })).toBeInTheDocument();
    expect(screen.getAllByText('Reports')).toHaveLength(2);
    expect(calls.filter((c) => c.method === 'PUT')).toEqual([
      { method: 'PUT', path: '/api/me/locale', body: { locale: 'en' } },
    ]);
  }, 15_000);
});
