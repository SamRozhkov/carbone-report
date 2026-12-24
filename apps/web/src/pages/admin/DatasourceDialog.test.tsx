import type { DatasourceDto } from '@carbone-reports/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { mockApi, pickOption, renderWithProviders } from '../../test/utils';
import { DatasourceDialog } from './DatasourceDialog';

const mssql: DatasourceDto = {
  id: 'd1',
  kind: 'mssql',
  name: 'Склад',
  host: 'db',
  port: 1433,
  database: 'wh',
  username: 'ro',
  sslMode: 'disable',
  sslCa: null,
  createdAt: '2026-01-01T00:00:00Z',
};

const trino: DatasourceDto = {
  id: 'd1',
  kind: 'trino',
  name: 'Аналитика',
  host: 'coordinator',
  port: 8080,
  database: null,
  catalog: 'tpch',
  schema: 'tiny',
  username: 'reader',
  sslMode: 'disable',
  sslCa: null,
  createdAt: '2026-01-01T00:00:00Z',
};

function renderDialog(datasource: DatasourceDto | null = null) {
  return renderWithProviders(<DatasourceDialog open datasource={datasource} onClose={() => {}} />);
}

describe('DatasourceDialog', () => {
  it('создаёт MSSQL с портом 1433, SQL Server auth и TLS, сохраняя введённые поля при смене типа', async () => {
    const { calls } = mockApi([
      { method: 'POST', path: '/api/datasources', status: 201, body: mssql },
    ]);
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    const kind = within(dialog).getByRole('combobox', { name: 'Тип источника' });
    expect(kind).toHaveTextContent('PostgreSQL');
    expect(within(dialog).getByLabelText('Порт')).toHaveValue('5432');

    await userEvent.type(within(dialog).getByLabelText('Название'), 'Склад');
    await userEvent.type(within(dialog).getByLabelText('Хост'), 'db');
    await userEvent.type(within(dialog).getByLabelText('База данных'), 'wh');
    await userEvent.type(within(dialog).getByLabelText('Пользователь БД'), 'ro');
    await userEvent.type(within(dialog).getByLabelText('Пароль'), 'secret');
    await userEvent.click(
      within(dialog).getByRole('radio', { name: 'SSL с проверкой сертификата' }),
    );
    await userEvent.type(
      within(dialog).getByLabelText('CA-сертификат (PEM)'),
      '-----BEGIN CERTIFICATE-----',
    );
    await pickOption(kind, 'Microsoft SQL Server');

    expect(within(dialog).getByLabelText('Порт')).toHaveValue('1433');
    expect(within(dialog).getByLabelText('Название')).toHaveValue('Склад');
    expect(within(dialog).getByLabelText('Хост')).toHaveValue('db');
    expect(within(dialog).getByLabelText('База данных')).toHaveValue('wh');
    expect(within(dialog).getByLabelText('Пользователь БД')).toHaveValue('ro');
    expect(within(dialog).getByLabelText('Пароль')).toHaveValue('secret');
    expect(
      within(dialog).getByRole('radio', { name: 'SSL с проверкой сертификата' }),
    ).toBeChecked();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual({
      kind: 'mssql',
      name: 'Склад',
      host: 'db',
      port: 1433,
      database: 'wh',
      username: 'ro',
      password: 'secret',
      sslMode: 'verify',
      sslCa: '-----BEGIN CERTIFICATE-----',
    });
  });

  it('при смене типа сохраняет нестандартный порт', async () => {
    mockApi([]);
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    const port = within(dialog).getByLabelText('Порт');
    await userEvent.clear(port);
    await userEvent.type(port, '5544');
    const kind = within(dialog).getByRole('combobox', { name: 'Тип источника' });
    await pickOption(kind, 'Microsoft SQL Server');
    expect(port).toHaveValue('5544');
    await pickOption(kind, 'PostgreSQL');
    expect(port).toHaveValue('5544');
  });

  it('редактирование MSSQL не показывает сохранённый пароль и отправляет kind', async () => {
    const { calls } = mockApi([{ method: 'PATCH', path: '/api/datasources/d1', body: mssql }]);
    renderDialog(mssql);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('combobox', { name: 'Тип источника' })).toHaveTextContent(
      'Microsoft SQL Server',
    );
    expect(within(dialog).getByLabelText('Порт')).toHaveValue('1433');
    expect(within(dialog).getByLabelText('Пароль')).toHaveValue('');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toMatchObject({ kind: 'mssql', port: 1433 });
    expect(calls[0]!.body).not.toHaveProperty('password');
  });

  it('создаёт и проверяет Trino на порту 8080 без пароля и database', async () => {
    const { calls } = mockApi([
      { method: 'POST', path: '/api/datasources/test', body: { ok: true } },
      { method: 'POST', path: '/api/datasources', status: 201, body: trino },
    ]);
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    await pickOption(within(dialog).getByRole('combobox', { name: 'Тип источника' }), 'Trino');
    expect(within(dialog).getByLabelText('Порт')).toHaveValue('8080');
    expect(within(dialog).queryByLabelText('База данных')).not.toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Название'), 'Аналитика');
    await userEvent.type(within(dialog).getByLabelText('Хост'), 'coordinator');
    await userEvent.type(within(dialog).getByLabelText('Каталог'), 'tpch');
    await userEvent.type(within(dialog).getByLabelText('Схема (необязательно)'), 'tiny');
    await userEvent.type(within(dialog).getByLabelText('Пользователь БД'), 'reader');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Проверить соединение' }));
    expect(await within(dialog).findByText('Соединение установлено')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/api/datasources')).toBe(true),
    );
    const expected = {
      kind: 'trino',
      name: 'Аналитика',
      host: 'coordinator',
      port: 8080,
      catalog: 'tpch',
      schema: 'tiny',
      username: 'reader',
      sslMode: 'disable',
      sslCa: null,
    };
    expect(calls.find((c) => c.path === '/api/datasources/test')?.body).toEqual(expected);
    const created = calls.find((c) => c.path === '/api/datasources')?.body as Record<
      string,
      unknown
    >;
    expect(created).toEqual(expected);
    expect(created).not.toHaveProperty('password');
    expect(created).not.toHaveProperty('database');
  });

  it('Trino: пустой пароль сохраняет текущий и при проверке, и при PATCH', async () => {
    const { calls } = mockApi([
      { method: 'POST', path: '/api/datasources/d1/test', body: { ok: true } },
      { method: 'PATCH', path: '/api/datasources/d1', body: trino },
    ]);
    renderDialog(trino);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Каталог')).toHaveValue('tpch');
    expect(within(dialog).getByLabelText('Схема (необязательно)')).toHaveValue('tiny');
    expect(within(dialog).getByLabelText('Пароль')).toHaveValue('');
    await userEvent.type(within(dialog).getByLabelText('Хост'), '2');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Проверить соединение' }));
    expect(await within(dialog).findByText('Соединение установлено')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    for (const call of calls.filter((c) => c.method === 'POST' || c.method === 'PATCH')) {
      expect(call.body).toMatchObject({ kind: 'trino', host: 'coordinator2', catalog: 'tpch' });
      expect(call.body).not.toHaveProperty('password');
    }
  });

  it('Trino: явный флажок удаляет сохранённый пароль через null при проверке и PATCH', async () => {
    const { calls } = mockApi([
      { method: 'POST', path: '/api/datasources/d1/test', body: { ok: true } },
      { method: 'PATCH', path: '/api/datasources/d1', body: trino },
    ]);
    renderDialog(trino);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'Удалить сохранённый пароль' }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Проверить соединение' }));
    expect(await within(dialog).findByText('Соединение установлено')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toHaveProperty('password', null);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toHaveProperty('password', null);
  });

  it('Trino: непустой пароль заменяет сохранённый при проверке и PATCH', async () => {
    const { calls } = mockApi([
      { method: 'POST', path: '/api/datasources/d1/test', body: { ok: true } },
      { method: 'PATCH', path: '/api/datasources/d1', body: trino },
    ]);
    renderDialog(trino);
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Пароль'), 'new-secret');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Проверить соединение' }));
    expect(await within(dialog).findByText('Соединение установлено')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toHaveProperty('password', 'new-secret');
    expect(calls.find((c) => c.method === 'PATCH')?.body).toHaveProperty('password', 'new-secret');
  });

  it('смена типа сохраняет пароль, database, catalog и schema до явной очистки', async () => {
    mockApi([]);
    renderDialog();
    const dialog = await screen.findByRole('dialog');
    const kind = within(dialog).getByRole('combobox', { name: 'Тип источника' });
    await userEvent.type(within(dialog).getByLabelText('База данных'), 'wh');
    await userEvent.type(within(dialog).getByLabelText('Пароль'), 'secret');
    await pickOption(kind, 'Trino');
    expect(within(dialog).getByLabelText('Пароль')).toHaveValue('secret');
    await userEvent.type(within(dialog).getByLabelText('Каталог'), 'tpch');
    await userEvent.type(within(dialog).getByLabelText('Схема (необязательно)'), 'tiny');
    await pickOption(kind, 'Microsoft SQL Server');
    expect(within(dialog).getByLabelText('База данных')).toHaveValue('wh');
    expect(within(dialog).getByLabelText('Пароль')).toHaveValue('secret');
    await pickOption(kind, 'Trino');
    expect(within(dialog).getByLabelText('Каталог')).toHaveValue('tpch');
    expect(within(dialog).getByLabelText('Схема (необязательно)')).toHaveValue('tiny');
    expect(within(dialog).getByLabelText('Пароль')).toHaveValue('secret');
  });
});
