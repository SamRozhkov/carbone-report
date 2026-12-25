import type { ParamsInput, TemplateParamDto } from '@carbone-reports/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findOption,
  mockApi,
  pickOption,
  popupOf,
  renderWithProviders,
  type MockResponse,
  type MockRoute,
} from '../test/utils';
import { ParamField, ParamForm } from './ParamForm';

const params: TemplateParamDto[] = [
  {
    name: 'company',
    label: 'Компания',
    type: 'string',
    required: true,
    defaultValue: null,
    options: null,
    sql: null,
    multiple: false,
    dependsOn: [],
  },
  {
    name: 'limit',
    label: 'Лимит',
    type: 'number',
    required: false,
    defaultValue: 10,
    options: null,
    sql: null,
    multiple: false,
    dependsOn: [],
  },
  {
    name: 'withVat',
    label: 'С НДС',
    type: 'boolean',
    required: false,
    defaultValue: false,
    options: null,
    sql: null,
    multiple: false,
    dependsOn: [],
  },
  {
    name: 'status',
    label: 'Статус',
    type: 'select',
    required: false,
    defaultValue: null,
    options: [
      { value: 'new', label: 'Новый' },
      { value: 'done', label: 'Готов' },
    ],
    sql: null,
    multiple: false,
    dependsOn: [],
  },
];

function Harness({
  onChange,
  errors,
  params: ps = params,
  collapseOptional = false,
}: {
  onChange: (v: ParamsInput) => void;
  errors?: Record<string, string>;
  params?: TemplateParamDto[];
  collapseOptional?: boolean;
}) {
  const [values, setValues] = useState<ParamsInput>({
    company: null,
    limit: 10,
    withVat: false,
    status: null,
  });
  return (
    <ParamForm
      templateId="t1"
      params={ps}
      values={values}
      errors={errors}
      collapseOptional={collapseOptional}
      onChange={(v) => {
        setValues(v);
        onChange(v);
      }}
    />
  );
}

describe('ParamForm', () => {
  it('поля по типам, обязательные помечены *', async () => {
    renderWithProviders(<Harness onChange={() => {}} />);
    expect(await screen.findByText('Компания *')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Компания *' }).closest('.cr-form')).toHaveClass(
      'cr-form-layout',
    );
    expect(screen.getByText('Лимит')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'С НДС' })).toBeInTheDocument();
    expect(screen.getByText('Статус')).toBeInTheDocument();
  });

  it('required-first: обязательные видимы, optional свернуты со счётчиком заполненных', async () => {
    renderWithProviders(
      <Harness
        onChange={() => {}}
        params={[params[1]!, params[2]!, params[0]!, params[3]!]}
        collapseOptional
      />,
    );
    const required = await screen.findByRole('textbox', { name: 'Компания *' });
    const summary = screen.getByText('Дополнительные параметры (2)');
    const advanced = summary.closest('details');
    expect(advanced).not.toBeNull();
    expect(advanced).not.toHaveAttribute('open');
    expect(required.closest('details')).toBeNull();
    expect(required.compareDocumentPosition(advanced!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole('spinbutton', { name: 'Лимит', hidden: true }).closest('details')).toBe(
      advanced,
    );
    await userEvent.click(summary);
    expect(advanced).toHaveAttribute('open');
    expect(screen.getByRole('spinbutton', { name: 'Лимит' })).toBeVisible();
  });

  it('ввод строки и флага меняет значения; пустая строка → null', async () => {
    const onChange = vi.fn();
    renderWithProviders(<Harness onChange={onChange} />);
    const input = await screen.findByRole('textbox', { name: 'Компания *' });
    await userEvent.type(input, 'ООО');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ company: 'ООО' }));
    await userEvent.clear(input);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ company: null }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'С НДС' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ withVat: true }));
  });

  it('ошибка boolean связана с флажком через стабильный id и aria-атрибуты', async () => {
    renderWithProviders(
      <Harness onChange={() => {}} errors={{ withVat: 'недопустимое значение флага' }} />,
    );
    const checkbox = await screen.findByRole('checkbox', { name: 'С НДС' });
    const message = screen.getByText('недопустимое значение флага');
    expect(message).toHaveAttribute('id', expect.any(String));
    expect(message.id).not.toBe('');
    expect(checkbox).toHaveAttribute('aria-invalid', 'true');
    expect(checkbox).toHaveAttribute('aria-describedby', message.id);
    expect(checkbox).toHaveAccessibleDescription('недопустимое значение флага');
  });

  it('ошибки показываются у полей', async () => {
    renderWithProviders(
      <Harness onChange={() => {}} errors={{ company: 'обязательный параметр' }} />,
    );
    expect(await screen.findByText('обязательный параметр')).toBeInTheDocument();
    expect(screen.getAllByText('обязательный параметр')).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'Компания *' })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });
});

// ---- SQL-списки (type=query) ----

const q = (
  name: string,
  label: string,
  dependsOn: string[],
  extra: Partial<TemplateParamDto> = {},
): TemplateParamDto => ({
  name,
  label,
  type: 'query',
  required: false,
  defaultValue: null,
  options: null,
  sql: null,
  multiple: false,
  dependsOn,
  ...extra,
});

const qParams: TemplateParamDto[] = [
  q('region', 'Регион', [], { required: true }),
  q('city', 'Город', ['region']),
];

const optionsRoute = (
  byParam: Record<string, (params: ParamsInput) => MockResponse>,
): MockRoute => ({
  method: 'POST',
  path: '/api/templates/t1/params/:name/options',
  handler: ({ url, body }) => {
    const name = url.pathname.split('/').at(-2)!;
    return byParam[name]!((body as { params: ParamsInput }).params);
  },
});

const regions = () => ({
  body: {
    options: [
      { value: 1, label: 'Север' },
      { value: 2, label: 'Юг' },
    ],
  },
});
const citiesOf = (p: ParamsInput) => ({
  body: {
    options:
      p.region === 1
        ? [
            { value: 10, label: 'Мурманск' },
            { value: 11, label: 'Архангельск' },
          ]
        : [{ value: 20, label: 'Сочи' }],
  },
});

function QHarness({
  params: ps,
  initial,
  onChange,
  collapseOptional = false,
}: {
  params: TemplateParamDto[];
  initial: ParamsInput;
  onChange: (v: ParamsInput) => void;
  collapseOptional?: boolean;
}) {
  const [values, setValues] = useState<ParamsInput>(initial);
  return (
    <ParamForm
      templateId="t1"
      params={ps}
      values={values}
      collapseOptional={collapseOptional}
      onChange={(v) => {
        setValues(v);
        onChange(v);
      }}
    />
  );
}

async function pick(controlName: string, optionText: string) {
  await pickOption(screen.getByRole('combobox', { name: controlName }), optionText);
}

describe('ParamForm: SQL-список', () => {
  it('до выбора родителя поле неактивно и подсказывает, кого выбрать', async () => {
    mockApi([optionsRoute({ region: regions, city: citiesOf })]);
    renderWithProviders(
      <QHarness params={qParams} initial={{ region: null, city: null }} onChange={() => {}} />,
    );
    const hint = await screen.findByText('сначала выберите: Регион');
    const city = screen.getByRole('combobox', { name: 'Город' });
    expect(hint).toHaveAttribute('id', expect.any(String));
    expect(city).toBeDisabled();
    expect(city).toHaveAttribute('aria-describedby', hint.id);
    expect(city).toHaveAccessibleDescription('сначала выберите: Регион');
    expect(screen.getByRole('combobox', { name: 'Регион *' })).toBeEnabled();
  });

  it('загрузка вариантов показана inline и связана с полем', async () => {
    mockApi([optionsRoute({ region: regions })]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchMock = vi.mocked(globalThis.fetch);
    const impl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('/options')) await gate;
      return impl(input, init);
    });
    renderWithProviders(
      <QHarness params={[qParams[0]!]} initial={{ region: null }} onChange={() => {}} />,
    );
    const hint = await screen.findByText('Загружаем варианты…');
    const region = screen.getByRole('combobox', { name: 'Регион *' });
    expect(region).toHaveAccessibleDescription('Загружаем варианты…');
    expect(hint).toHaveAttribute('data-testid', 'field-hint');
    release();
    await waitFor(() => expect(screen.queryByText('Загружаем варианты…')).not.toBeInTheDocument());
  });

  it('после выбора родителя варианты грузятся с его значением', async () => {
    const onChange = vi.fn();
    const { calls } = mockApi([optionsRoute({ region: regions, city: citiesOf })]);
    renderWithProviders(
      <QHarness params={qParams} initial={{ region: null, city: null }} onChange={onChange} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Регион *' })).toBeEnabled());
    await pick('Регион *', 'Север');
    expect(onChange).toHaveBeenLastCalledWith({ region: 1, city: null });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Город' })).toBeEnabled());
    const cityCall = calls.find((c) => c.path.endsWith('/city/options'));
    expect(cityCall?.body).toEqual({ params: { region: 1 } });
    await pick('Город', 'Архангельск');
    expect(onChange).toHaveBeenLastCalledWith({ region: 1, city: 11 });
    expect(screen.queryByText(/сначала выберите/)).not.toBeInTheDocument();
  });

  it('смена родителя сбрасывает недоступное значение в null', async () => {
    const onChange = vi.fn();
    mockApi([optionsRoute({ region: regions, city: citiesOf })]);
    renderWithProviders(
      <QHarness params={qParams} initial={{ region: 1, city: 10 }} onChange={onChange} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Город' })).toBeEnabled());
    await screen.findByText('Мурманск');
    expect(onChange).not.toHaveBeenCalled();
    await pick('Регион *', 'Юг');
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ region: 2, city: null }));
    const calledTimes = onChange.mock.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(onChange.mock.calls.length).toBe(calledTimes);
  });

  it('множественный выбор отдаёт массив исходных значений', async () => {
    const onChange = vi.fn();
    mockApi([optionsRoute({ region: regions, cities: citiesOf })]);
    const ps = [qParams[0]!, q('cities', 'Города', ['region'], { multiple: true })];
    renderWithProviders(
      <QHarness params={ps} initial={{ region: 1, cities: null }} onChange={onChange} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Города' })).toBeEnabled());
    const combo = screen.getByRole('combobox', { name: 'Города' });
    await pickOption(combo, 'Мурманск');
    await pickOption(combo, 'Архангельск');
    expect(onChange).toHaveBeenLastCalledWith({ region: 1, cities: [10, 11] });
  });

  it('«Выбрать все» выделяет все варианты, повторно — снимает выбор', async () => {
    const onChange = vi.fn();
    mockApi([optionsRoute({ region: regions, cities: citiesOf })]);
    const ps = [qParams[0]!, q('cities', 'Города', ['region'], { multiple: true })];
    renderWithProviders(
      <QHarness params={ps} initial={{ region: 1, cities: null }} onChange={onChange} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Города' })).toBeEnabled());
    await findOption(screen.getByRole('combobox', { name: 'Города' }), 'Мурманск');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Выбрать все' }));
    expect(onChange).toHaveBeenLastCalledWith({ region: 1, cities: [10, 11] });
    const all = screen.getByRole('checkbox', { name: 'Снять все' });
    expect(all).toBeChecked();
    await userEvent.click(all);
    expect(onChange).toHaveBeenLastCalledWith({ region: 1, cities: null });
  });

  it('«Выбрать все» отмечает весь список, даже если в поиске что-то набрано', async () => {
    const onChange = vi.fn();
    mockApi([optionsRoute({ region: regions, cities: citiesOf })]);
    const ps = [qParams[0]!, q('cities', 'Города', ['region'], { multiple: true })];
    renderWithProviders(
      <QHarness params={ps} initial={{ region: 1, cities: null }} onChange={onChange} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Города' })).toBeEnabled());
    const combo = screen.getByRole('combobox', { name: 'Города' });
    await findOption(combo, 'Мурманск');
    await userEvent.keyboard('Мур');
    await waitFor(() =>
      expect(
        within(popupOf(combo)!).queryByRole('option', { name: 'Архангельск', hidden: true }),
      ).toBeNull(),
    );
    await userEvent.click(screen.getByRole('checkbox', { name: 'Выбрать все' }));
    expect(onChange).toHaveBeenLastCalledWith({ region: 1, cities: [10, 11] });
  });

  it('без вариантов «Выбрать все» неактивен', async () => {
    mockApi([optionsRoute({ region: regions, cities: () => ({ body: { options: [] } }) })]);
    const ps = [qParams[0]!, q('cities', 'Города', ['region'], { multiple: true })];
    renderWithProviders(
      <QHarness params={ps} initial={{ region: 1, cities: null }} onChange={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Города' })).toBeEnabled());
    const cities = screen.getByRole('combobox', { name: 'Города' });
    expect(await screen.findByText('Варианты не найдены')).toHaveAttribute(
      'data-testid',
      'field-hint',
    );
    expect(cities).toHaveAccessibleDescription('Варианты не найдены');
    await userEvent.click(cities);
    expect(await screen.findByRole('checkbox', { name: 'Выбрать все' })).toBeDisabled();
  });

  it('при частичном выборе «Выбрать все» в промежуточном состоянии', async () => {
    const onChange = vi.fn();
    mockApi([optionsRoute({ region: regions, cities: citiesOf })]);
    const ps = [qParams[0]!, q('cities', 'Города', ['region'], { multiple: true })];
    renderWithProviders(
      <QHarness params={ps} initial={{ region: 1, cities: [10] }} onChange={onChange} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Города' })).toBeEnabled());
    await findOption(screen.getByRole('combobox', { name: 'Города' }), 'Мурманск');
    const all = screen.getByRole('checkbox', { name: 'Выбрать все' });
    expect(all).toHaveProperty('indeterminate', true);
    await userEvent.click(all);
    expect(onChange).toHaveBeenLastCalledWith({ region: 1, cities: [10, 11] });
  });

  it('у одиночного выбора нет «Выбрать все»', async () => {
    mockApi([optionsRoute({ region: regions, city: citiesOf })]);
    renderWithProviders(
      <QHarness params={qParams} initial={{ region: 1, city: null }} onChange={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Город' })).toBeEnabled());
    await findOption(screen.getByRole('combobox', { name: 'Город' }), 'Мурманск');
    expect(screen.queryByRole('checkbox', { name: /Выбрать все|Снять все/ })).toBeNull();
  });

  it('ошибка запроса вариантов показывается у поля', async () => {
    mockApi([
      optionsRoute({
        region: () => ({
          status: 400,
          body: {
            error: { code: 'SQL_ERROR', message: 'ошибка SQL: relation "x" does not exist' },
          },
        }),
      }),
    ]);
    renderWithProviders(
      <QHarness params={[qParams[0]!]} initial={{ region: null }} onChange={() => {}} />,
    );
    const msg = await screen.findByText('ошибка SQL: relation "x" does not exist');
    expect(msg).toHaveAttribute('data-testid', 'field-error');
  });

  it('ошибка вариантов optional query раскрывает секцию и связана с контролом', async () => {
    mockApi([
      optionsRoute({
        city: () => ({
          status: 400,
          body: { error: { code: 'SQL_ERROR', message: 'не удалось загрузить города' } },
        }),
      }),
    ]);
    renderWithProviders(
      <QHarness
        params={[params[0]!, q('city', 'Город', [])]}
        initial={{ company: null, city: null }}
        onChange={() => {}}
        collapseOptional
      />,
    );
    const advanced = screen.getByText('Дополнительные параметры (0)').closest('details');
    expect(advanced).not.toHaveAttribute('open');
    const msg = await screen.findByText('не удалось загрузить города');
    await waitFor(() => expect(advanced).toHaveAttribute('open'));
    expect(msg).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Город' })).toHaveAccessibleDescription(
      'не удалось загрузить города',
    );
  });
});

describe('ParamForm: debounce зависимых вариантов', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const prefixParam: TemplateParamDto = {
    name: 'prefix',
    label: 'Префикс',
    type: 'string',
    required: false,
    defaultValue: null,
    options: null,
    sql: null,
    multiple: false,
    dependsOn: [],
  };
  // Вариант «msk» есть только у пустого префикса и у «abc»: промежуточные «a», «ab» его бы сбросили.
  const cityByPrefix = (p: ParamsInput) => ({
    body: {
      options: p.prefix === null || p.prefix === 'abc' ? [{ value: 'msk', label: 'Москва' }] : [],
    },
  });

  it('текстовый родитель: запрос через 400 мс после ввода, один; значение не сбрасывается', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const onChange = vi.fn();
    const { calls } = mockApi([optionsRoute({ city: cityByPrefix })]);
    renderWithProviders(
      <QHarness
        params={[prefixParam, q('city', 'Город', ['prefix'])]}
        initial={{ prefix: null, city: 'msk' }}
        onChange={onChange}
      />,
    );
    await screen.findByText('Москва');
    const cityCalls = () => calls.filter((c) => c.path.endsWith('/city/options'));
    expect(cityCalls()).toHaveLength(1);

    await user.type(screen.getByRole('textbox', { name: 'Префикс' }), 'abc');
    await vi.advanceTimersByTimeAsync(300);
    expect(cityCalls()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(150);
    await waitFor(() => expect(cityCalls()).toHaveLength(2));
    expect(cityCalls()[1]?.body).toEqual({ params: { prefix: 'abc' } });
    await vi.advanceTimersByTimeAsync(500);
    expect(cityCalls()).toHaveLength(2);
    expect(onChange).toHaveBeenLastCalledWith({ prefix: 'abc', city: 'msk' });
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ city: null }));
  });

  it('onOptionsLoadingChange: true пока варианты грузятся, затем false; без повторов', async () => {
    const onLoading = vi.fn();
    mockApi([optionsRoute({ region: regions })]);
    renderWithProviders(
      <ParamForm
        templateId="t1"
        params={[qParams[0]!]}
        values={{ region: null }}
        onChange={() => {}}
        onOptionsLoadingChange={onLoading}
      />,
    );
    await waitFor(() => expect(onLoading).toHaveBeenLastCalledWith(false));
    expect(onLoading.mock.calls).toEqual([[true], [false]]);
  });
});

describe('ParamField: значение по умолчанию SQL-списка (редактор)', () => {
  function DefaultHarness({
    onChange,
    multiple = false,
  }: {
    onChange: (v: unknown) => void;
    multiple?: boolean;
  }) {
    const [v, setV] = useState<ParamsInput[string]>(null);
    return (
      <ParamField
        param={q('invoice', 'Счёт', [], { multiple })}
        label="По умолчанию"
        value={v}
        onChange={(x) => {
          setV(x);
          onChange(x);
        }}
      />
    );
  }

  it('ввод хранится как набран, с пробелами внутри; одни пробелы → null', async () => {
    const onChange = vi.fn();
    renderWithProviders(<DefaultHarness onChange={onChange} />);
    const input = await screen.findByRole('textbox', { name: 'По умолчанию' });
    // Первый пробел — ввод из одних пробелов → null; дальше текст хранится как набран.
    await userEvent.type(input, ' 4 2 ');
    expect(input).toHaveValue('4 2 ');
    expect(onChange).toHaveBeenLastCalledWith('4 2 ');
    await userEvent.clear(input);
    await userEvent.type(input, '   ');
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('множественный: текст набирается посимвольно, с запятыми и пробелами; разбор — при сохранении', async () => {
    const onChange = vi.fn();
    renderWithProviders(<DefaultHarness onChange={onChange} multiple />);
    const input = await screen.findByRole('textbox', { name: 'По умолчанию' });
    await userEvent.type(input, '1, 2');
    expect(input).toHaveValue('1, 2');
    expect(onChange).toHaveBeenLastCalledWith('1, 2');
  });

  it('множественный: массив показывается через запятую', async () => {
    renderWithProviders(
      <ParamField
        param={q('invoice', 'Счёт', [], { multiple: true })}
        label="По умолчанию"
        value={['3', 4]}
        onChange={() => {}}
      />,
    );
    expect(await screen.findByRole('textbox', { name: 'По умолчанию' })).toHaveValue('3, 4');
  });
});
