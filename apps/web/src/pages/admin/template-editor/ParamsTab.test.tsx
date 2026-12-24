import type { TemplateAdminDetails } from '@carbone-reports/shared';
import { useEffect, useState } from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { changeLocale } from '../../../i18n';
import { mockApi, pickOption, renderWithProviders } from '../../../test/utils';
import { anyHints, ParamsTab } from './ParamsTab';
import { AssistantBridgeProvider, useAssistantBridge } from '../../../features/assistant/bridge';
import { adminTemplate } from '../../../test/fixtures';

const t = {
  ...adminTemplate,
  params: [
    {
      name: 'from',
      label: 'С даты',
      type: 'date',
      required: true,
      defaultValue: null,
      options: null,
    },
    {
      name: 'status',
      label: 'Статус',
      type: 'select',
      required: false,
      defaultValue: null,
      options: [{ value: 'new', label: 'Новый' }],
    },
  ],
} as TemplateAdminDetails;

const newer = {
  ...t,
  updatedAt: '2026-02-01T00:00:00Z',
  params: [{ ...t.params[0]!, name: 'other' }],
} as TemplateAdminDetails;

const datasources = [
  { id: 'd1', name: 'Основная БД', kind: 'postgresql' as const },
  { id: 'd2', name: 'Склад', kind: 'postgresql' as const },
];

function Harness({ initial, next }: { initial: TemplateAdminDetails; next: TemplateAdminDetails }) {
  const [tpl, setTpl] = useState(initial);
  return (
    <>
      <button onClick={() => setTpl(next)}>refresh</button>
      <ParamsTab datasources={datasources} template={tpl} />
    </>
  );
}

describe('ParamsTab', () => {
  it('добавление параметра и варианты списка → PUT массива', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: ({ body }) => ({ body: { ...t, params: body } }),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={t} />);
    const options = await screen.findByLabelText('Варианты параметра 2');
    await userEvent.clear(options);
    await userEvent.type(options, 'new=Новый{enter}done=Готов');
    await userEvent.click(screen.getByRole('button', { name: 'Добавить параметр' }));
    const name3 = screen.getByLabelText('Имя параметра 3');
    await userEvent.clear(name3);
    await userEvent.type(name3, 'company');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить параметры' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const body = calls.find((c) => c.method === 'PUT')!.body as {
      name: string;
      options: unknown;
    }[];
    expect(body.map((p) => p.name)).toEqual(['from', 'status', 'company']);
    expect(body[1]!.options).toEqual([
      { value: 'new', label: 'Новый' },
      { value: 'done', label: 'Готов' },
    ]);
    expect(body[2]).toMatchObject({ type: 'string', options: null, required: false });
  });

  it('ошибки сервера: по индексу строки и по имени параметра (default)', async () => {
    let attempt = 0;
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: () =>
          ++attempt === 1
            ? {
                status: 400,
                body: {
                  error: {
                    code: 'VALIDATION',
                    message: 'неверные данные запроса',
                    details: [{ path: '/1/name', message: 'имя: латиница, цифры и _' }],
                  },
                },
              }
            : {
                status: 400,
                body: {
                  error: {
                    code: 'VALIDATION',
                    message: 'неверные параметры',
                    details: {
                      fields: { from: 'значение по умолчанию: ожидается дата ГГГГ-ММ-ДД' },
                    },
                  },
                },
              },
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={t} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Сохранить параметры' }));
    expect(await screen.findByText('имя: латиница, цифры и _')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить параметры' }));
    expect(
      await screen.findByText('значение по умолчанию: ожидается дата ГГГГ-ММ-ДД'),
    ).toBeInTheDocument();
  });

  it('удаление и перестановка', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: ({ body }) => ({ body: { ...t, params: body } }),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={t} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Выше: параметр 2' }));
    await userEvent.click(screen.getByRole('button', { name: 'Удалить параметр 2' }));
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить параметры' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(
      (calls.find((c) => c.method === 'PUT')!.body as { name: string }[]).map((p) => p.name),
    ).toEqual(['status']);
  });

  const validation = (details: unknown) => ({
    status: 400,
    body: { error: { code: 'VALIDATION', message: 'неверные данные запроса', details } },
  });

  it('ошибка вложенного пути /1/options/0/value показывается у вариантов строки 2', async () => {
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: () =>
          validation([{ path: '/1/options/0/value', message: 'значение не может быть пустым' }]),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={t} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Сохранить параметры' }));
    const msg = await screen.findByText('значение не может быть пустым');
    expect(msg).toHaveAttribute('data-testid', 'field-error');
    expect(screen.getByLabelText('Варианты параметра 2').closest('label')).toContainElement(msg);
  });

  it('ошибка «только чтение» показывается у SQL параметра', async () => {
    const message =
      'Разрешены только запросы на чтение (SELECT); найдено: nextval. Если это имя колонки, возьмите его в двойные кавычки';
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: () => validation([{ path: '/0/sql', message }]),
      },
    ]);
    const withQuery = {
      ...t,
      params: [
        {
          name: 'cust',
          label: 'Клиент',
          type: 'query',
          required: false,
          defaultValue: null,
          options: null,
          sql: "select nextval('s') as value",
          multiple: false,
        },
      ],
    } as unknown as TemplateAdminDetails;
    renderWithProviders(<ParamsTab datasources={datasources} template={withQuery} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Сохранить параметры' }));
    expect(await screen.findByText(message)).toHaveAttribute('data-testid', 'field-error');
  });

  it('ошибка, не относящаяся ни к одному полю, остаётся видимой в общем блоке', async () => {
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: () => validation([{ path: '/7/name', message: 'нет такой строки' }]),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={t} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Сохранить параметры' }));
    const msg = await screen.findByText(/7\.name: нет такой строки/);
    expect(msg).not.toHaveAttribute('data-testid', 'field-error');
  });

  it('после удаления строки DOM-узлы строк не переиспользуются (стабильные ключи)', async () => {
    mockApi([]);
    renderWithProviders(<ParamsTab datasources={datasources} template={t} />);
    const row2Input = await screen.findByLabelText('Имя параметра 2');
    await userEvent.click(screen.getByRole('button', { name: 'Удалить параметр 1' }));
    expect(screen.getByLabelText('Имя параметра 1')).toBe(row2Input);
  });

  it('грязный черновик сохраняется при обновлении шаблона, показывается предупреждение', async () => {
    mockApi([]);
    renderWithProviders(<Harness initial={t} next={newer} />);
    await userEvent.type(await screen.findByLabelText('Имя параметра 1'), 'X');
    await userEvent.click(screen.getByRole('button', { name: 'refresh' }));
    expect(screen.getByLabelText('Имя параметра 1')).toHaveValue('fromX');
    expect(screen.getByText(/Шаблон изменился на сервере/)).toBeInTheDocument();
  });

  it('чистый черновик подхватывает новый шаблон', async () => {
    mockApi([]);
    renderWithProviders(<Harness initial={t} next={newer} />);
    await screen.findByLabelText('Имя параметра 1');
    await userEvent.click(screen.getByRole('button', { name: 'refresh' }));
    expect(screen.getByLabelText('Имя параметра 1')).toHaveValue('other');
    expect(screen.queryByLabelText('Имя параметра 2')).not.toBeInTheDocument();
    expect(screen.queryByText(/Шаблон изменился на сервере/)).not.toBeInTheDocument();
  });

  it('тип «SQL-список»: поле SQL, флажок, «зависит от»; PUT уходит с sql и multiple', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: ({ body }) => ({ body: { ...t, params: body } }),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={t} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Добавить параметр' }));
    await pickOption(screen.getByRole('combobox', { name: 'Тип параметра 3' }), 'SQL-список');
    expect(screen.getByRole('combobox', { name: 'Подключение параметра 3' })).toHaveTextContent(
      'Основная БД',
    );
    const sql = screen.getByLabelText('SQL параметра 3');
    await userEvent.type(sql, 'select id from c where r = :from and x::int = 1');
    expect(screen.getByText('зависит от: from')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'множественный выбор' }));
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить параметры' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const body = calls.find((c) => c.method === 'PUT')!.body as Record<string, unknown>[];
    expect(body[2]).toEqual({
      name: 'param3',
      label: 'Новый параметр',
      type: 'query',
      required: false,
      defaultValue: null,
      options: null,
      sql: 'select id from c where r = :from and x::int = 1',
      datasourceId: 'd1',
      multiple: true,
    });
    expect(body[0]).toMatchObject({ sql: null, multiple: false });
    expect(body[0]).not.toHaveProperty('dependsOn');
  });

  const withQuery = {
    ...t,
    params: [
      { ...t.params[0]!, dependsOn: [] },
      {
        name: 'city',
        label: 'Город',
        type: 'query',
        required: false,
        defaultValue: null,
        options: null,
        sql: 'select id as value, name as label from city where d > :from',
        datasourceId: 'd2',
        multiple: false,
        dependsOn: ['from'],
      },
    ],
  } as TemplateAdminDetails;

  it('ParamsTab: у параметра query селект подключения', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: ({ body }) => ({ body: { ...withQuery, params: body } }),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={withQuery} />);
    const datasource = await screen.findByRole('combobox', { name: 'Подключение параметра 2' });
    expect(datasource).toHaveTextContent('Склад');
    await pickOption(datasource, 'Основная БД');
    expect(screen.getByRole('button', { name: 'Проверить: параметр 2' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить параметры' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const body = calls.find((c) => c.method === 'PUT')!.body as Record<string, unknown>[];
    expect(body[1]).toMatchObject({ name: 'city', datasourceId: 'd1' });
    expect(body[0]).not.toHaveProperty('datasourceId');
  });

  it('ошибка сервера 1.sql показывается у поля SQL второй строки', async () => {
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: () => validation([{ path: '/1/sql', message: 'циклическая зависимость' }]),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={withQuery} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Сохранить параметры' }));
    const msg = await screen.findByText('циклическая зависимость');
    expect(msg).toHaveAttribute('data-testid', 'field-error');
    expect(screen.getByLabelText('SQL параметра 2').closest('.cr-field')).toContainElement(msg);
  });

  it('после сохранения кэш вариантов SQL-списков шаблона сбрасывается', async () => {
    mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: ({ body }) => ({ body: { ...withQuery, params: body } }),
      },
    ]);
    const { queryClient } = renderWithProviders(
      <ParamsTab datasources={datasources} template={withQuery} />,
    );
    const key = ['param-options', 't1', 'city', { from: '2026-01-01' }];
    queryClient.setQueryData(key, { options: [{ value: 1, label: 'Старый' }] });
    queryClient.setQueryData(['param-options', 't2', 'city', {}], { options: [] });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: 'Сохранить параметры' }));
    await waitFor(() => expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true));
    expect(queryClient.getQueryState(['param-options', 't2', 'city', {}])?.isInvalidated).toBe(
      false,
    );
  });

  it('значение по умолчанию SQL-списка: пробелы по краям обрезаются при сохранении', async () => {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: ({ body }) => ({ body: { ...withQuery, params: body } }),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={withQuery} />);
    const input = await screen.findByRole('textbox', { name: 'По умолчанию' });
    await userEvent.type(input, ' 4 2 ');
    expect(input).toHaveValue('4 2 ');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить параметры' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const body = calls.find((c) => c.method === 'PUT')!.body as Record<string, unknown>[];
    expect(body[1]).toMatchObject({ name: 'city', defaultValue: '4 2' });
  });

  const withMulti = {
    ...withQuery,
    params: [withQuery.params[0]!, { ...withQuery.params[1]!, multiple: true }],
  } as TemplateAdminDetails;

  async function saveMultiDefault(typed: string) {
    const { calls } = mockApi([
      {
        method: 'PUT',
        path: '/api/templates/t1/params',
        handler: ({ body }) => ({ body: { ...withMulti, params: body } }),
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={withMulti} />);
    const input = await screen.findByRole('textbox', { name: 'По умолчанию' });
    await userEvent.type(input, typed);
    const shown = (input as HTMLInputElement).value;
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить параметры' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const body = calls.find((c) => c.method === 'PUT')!.body as Record<string, unknown>[];
    return { input, shown, sent: body[1]!.defaultValue };
  }

  it('множественное значение по умолчанию: набирается как текст, при сохранении — массив', async () => {
    const { input, shown, sent } = await saveMultiDefault('1, 2');
    expect(shown).toBe('1, 2');
    expect(sent).toEqual(['1', '2']);
    // После сохранения поле показывает сохранённый массив.
    await waitFor(() => expect(screen.getByText('Параметры сохранены')).toBeInTheDocument());
    expect(input).toHaveValue('1, 2');
  });

  it('множественное значение по умолчанию: пробелы внутри сохраняются, пустые элементы отбрасываются', async () => {
    const { sent } = await saveMultiDefault(' a b , c ,');
    expect(sent).toEqual(['a b', 'c']);
  });

  it('множественное значение по умолчанию из шаблона показывается через запятую', async () => {
    const tpl = {
      ...withMulti,
      params: [withMulti.params[0]!, { ...withMulti.params[1]!, defaultValue: ['3', '4'] }],
    } as TemplateAdminDetails;
    renderWithProviders(<ParamsTab datasources={datasources} template={tpl} />);
    expect(await screen.findByRole('textbox', { name: 'По умолчанию' })).toHaveValue('3, 4');
  });

  it('подсказка: множественный родитель через = → = any(:имя); одиночный в any → = :имя', () => {
    const q = withQuery.params[1]!;
    const tpl = {
      ...t,
      params: [
        {
          ...q,
          name: 'company',
          label: 'Компания',
          sql: 'select 1',
          multiple: true,
          dependsOn: [],
        },
        { ...q, name: 'single', label: 'Один', sql: 'select 1', dependsOn: [] },
        {
          ...q,
          name: 'inv',
          label: 'Счёт',
          sql: 'select 1 where c = :company',
          dependsOn: ['company'],
        },
        {
          ...q,
          name: 'ok',
          label: 'Ок',
          sql: 'select 1 where c = any(:company)',
          dependsOn: ['company'],
        },
        {
          ...q,
          name: 'rev',
          label: 'Обр',
          sql: 'select 1 where c = any(:single)',
          dependsOn: ['single'],
        },
      ],
    } as TemplateAdminDetails;
    renderWithProviders(<ParamsTab datasources={datasources} template={tpl} />);
    expect(
      screen.getAllByText('«Компания» — множественный выбор: сравнивайте через = any(:company)'),
    ).toHaveLength(1);
    expect(
      screen.getByText('«Один» — одно значение: сравнивайте через = :single'),
    ).toBeInTheDocument();
  });

  it('подсказка множественного параметра зависит от типа подключения SQL-списка', () => {
    const q = withQuery.params[1]!;
    const tpl = {
      ...t,
      params: [
        {
          ...q,
          name: 'company',
          label: 'Компания',
          sql: 'select 1',
          multiple: true,
          dependsOn: [],
        },
        {
          ...q,
          name: 'pg_invoice',
          label: 'Счёт PG',
          sql: 'select 1 where c = :company',
          datasourceId: 'd1',
          dependsOn: ['company'],
        },
        {
          ...q,
          name: 'ms_invoice',
          label: 'Счёт MS',
          sql: 'select 1 where c = :company',
          datasourceId: 'd2',
          dependsOn: ['company'],
        },
      ],
    } as TemplateAdminDetails;
    renderWithProviders(
      <ParamsTab
        datasources={[datasources[0]!, { ...datasources[1]!, kind: 'mssql' }]}
        template={tpl}
      />,
    );
    expect(
      screen.getByText('«Компания» — множественный выбор: сравнивайте через = any(:company)'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('«Компания» — множественный выбор: сравнивайте через IN (:company)'),
    ).toBeInTheDocument();
  });

  it.each(['mssql', 'trino'] as const)(
    'anyHints: для %s множественный параметр сравнивается через IN (:имя)',
    (kind) => {
      const d = (name: string) =>
        ({ id: 0, name, label: name, type: 'query', multiple: true, sql: '' }) as never;
      expect(anyHints('where c = :m', [d('m')], kind)).toEqual([
        '«m» — множественный выбор: сравнивайте через IN (:m)',
      ]);
    },
  );

  it('anyHints: комментарии, массивные формы, дубликаты имён и не-query параметры без подсказки', () => {
    const d = (name: string, over: object = {}) =>
      ({ id: 0, name, label: name, type: 'query', multiple: true, sql: '', ...over }) as never;
    expect(anyHints('where c = any(:m) -- = :m', [d('m')])).toEqual([]);
    expect(anyHints('where c <> all(:m)', [d('m')])).toEqual([]);
    expect(anyHints('where c = :m', [d('m'), d('m')])).toEqual([]);
    expect(anyHints('where c = :m', [d('m', { type: 'string' })])).toEqual([]);
    expect(anyHints('where c = :m', [d('m')])).toEqual([
      '«m» — множественный выбор: сравнивайте через = any(:m)',
    ]);
  });

  it('«Проверить» выполняет options с тестовыми параметрами и показывает варианты', async () => {
    localStorage.setItem('cr-test-params-t1', JSON.stringify({ from: '2026-01-01' }));
    const { calls } = mockApi([
      {
        method: 'POST',
        path: '/api/templates/t1/params/city/options',
        body: {
          options: Array.from({ length: 25 }, (_, k) => ({
            value: k + 1,
            label: `Город ${k + 1}`,
          })),
        },
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={withQuery} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Проверить: параметр 2' }));
    expect(await screen.findByText(/всего вариантов: 25/)).toBeInTheDocument();
    expect(screen.getByText('Город 20 (20)')).toBeInTheDocument();
    expect(screen.queryByText('Город 21 (21)')).not.toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      params: { from: '2026-01-01', city: null },
    });
  });

  it('«Проверить»: ошибка сервера; несохранённый SQL — кнопка неактивна', async () => {
    mockApi([
      {
        method: 'POST',
        path: '/api/templates/t1/params/city/options',
        status: 400,
        body: { error: { code: 'SQL_ERROR', message: 'ошибка SQL: syntax error' } },
      },
    ]);
    renderWithProviders(<ParamsTab datasources={datasources} template={withQuery} />);
    const check = await screen.findByRole('button', { name: 'Проверить: параметр 2' });
    await userEvent.click(check);
    expect(await screen.findByText('ошибка SQL: syntax error')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('SQL параметра 2'), ' and 1=1');
    expect(screen.getByRole('button', { name: 'Проверить: параметр 2' })).toBeDisabled();
    expect(screen.getByText('сохраните параметры')).toBeInTheDocument();
  });

  it('карточка параметра из очереди моста: замена по имени и добавление', async () => {
    mockApi([]);
    const param = (name: string, label: string) => ({
      name,
      label,
      type: 'string' as const,
      required: false,
      defaultValue: null,
      options: null,
      sql: null,
      multiple: false,
    });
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
          type: 'param',
          templateId: 't1',
          templateName: 'Счёт',
          param: param('from', 'Начало'),
        });
        bridge.apply({
          type: 'param',
          templateId: 't1',
          templateName: 'Счёт',
          param: param('to', 'Конец'),
        });
        setReady(true);
      }, [bridge, ready]);
      return ready ? <ParamsTab template={t} datasources={datasources} /> : null;
    }
    renderWithProviders(
      <AssistantBridgeProvider>
        <Seed />
      </AssistantBridgeProvider>,
    );
    expect(await screen.findByLabelText('Подпись параметра 1')).toHaveValue('Начало');
    expect(screen.getByLabelText('Имя параметра 3')).toHaveValue('to');
    expect(screen.getByText('Есть несохранённые изменения')).toBeInTheDocument();
  });
});

// §44.6: моки на латинице — кириллица на вкладке могла бы прийти только из кода.
describe('ParamsTab на en', () => {
  it('подписи полей, типы, подсказки SQL-списка — без кириллицы', async () => {
    await changeLocale('en', { persist: 'none' });
    mockApi([]);
    const latin = {
      ...t,
      name: 'Invoice',
      description: 'Invoice for payment',
      params: [
        { ...t.params[0]!, label: 'From date' },
        {
          name: 'status',
          label: 'Status',
          type: 'select',
          required: false,
          defaultValue: null,
          options: [{ value: 'new', label: 'New' }],
        },
        {
          name: 'city',
          label: 'City',
          type: 'query',
          required: false,
          defaultValue: null,
          options: null,
          sql: 'select id as value, name as label from city where d > :from and r = :region',
          multiple: false,
          dependsOn: ['from'],
        },
        {
          name: 'region',
          label: 'Region',
          type: 'query',
          required: false,
          defaultValue: null,
          options: null,
          sql: 'select 1 as value, 2 as label',
          multiple: true,
          dependsOn: [],
        },
      ],
    } as TemplateAdminDetails;
    renderWithProviders(
      <ParamsTab
        datasources={[
          { id: 'd1', name: 'Main DB', kind: 'postgresql' as const },
          { id: 'd2', name: 'Warehouse', kind: 'postgresql' as const },
        ]}
        template={latin}
      />,
    );
    expect(await screen.findByRole('textbox', { name: 'Name of parameter 1' })).toHaveValue('from');
    expect(screen.getAllByText('Name (in SQL — :name)')).toHaveLength(4);
    expect(screen.getByRole('combobox', { name: 'Type of parameter 2' })).toHaveTextContent('List');
    expect(screen.getByRole('combobox', { name: 'Type of parameter 3' })).toHaveTextContent(
      'SQL list',
    );
    expect(screen.getByText('Options: value=label, one per line')).toBeInTheDocument();
    expect(screen.getAllByText('Options SQL: columns value and label')).toHaveLength(2);
    expect(screen.getByText('depends on: from, region')).toBeInTheDocument();
    expect(
      screen.getByText('“Region” allows multiple values: compare with = any(:region)'),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Check: parameter/ })).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Add parameter' }));
    expect(screen.getByRole('textbox', { name: 'Label of parameter 5' })).toHaveValue(
      'New parameter',
    );
    expect(screen.getByText('You have unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save parameters' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/[Ѐ-ӿ]/);
  });
});
