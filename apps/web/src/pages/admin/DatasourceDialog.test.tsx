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
});
