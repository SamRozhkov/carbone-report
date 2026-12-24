import { DatePicker } from '@gravity-ui/date-components';
import { Button, NumberInput, Select, TextArea, TextInput, ThemeProvider } from '@gravity-ui/uikit';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Field } from './Field';
import { PageHeader } from './PageHeader';

describe('Field', () => {
  it('связывает label и стабильную подсказку с контролом', () => {
    const { rerender } = render(
      <Field label="Компания" hint="Короткое название">
        <input name="company" />
      </Field>,
    );

    const input = screen.getByRole('textbox', { name: 'Компания' });
    const hint = screen.getByTestId('field-hint');
    expect(hint).toHaveAttribute('id', expect.any(String));
    expect(hint.id).not.toBe('');
    expect(input).toHaveAttribute('aria-describedby', hint.id);

    rerender(
      <Field label="Компания" hint="Короткое название">
        <input name="company" />
      </Field>,
    );
    expect(screen.getByTestId('field-hint')).toHaveAttribute('id', hint.id);
    expect(input).toHaveAttribute('aria-describedby', hint.id);
  });

  it('связывает inline-ошибку с контролом', () => {
    render(
      <Field label="Компания" error="Обязательное поле">
        <input name="company" />
      </Field>,
    );

    const error = screen.getByTestId('field-error');
    expect(error).toHaveAttribute('id', expect.any(String));
    expect(error.id).not.toBe('');
    expect(screen.getByRole('textbox', { name: 'Компания' })).toHaveAttribute(
      'aria-describedby',
      error.id,
    );
  });

  it('сохраняет существующий aria-describedby у контрола', () => {
    render(
      <ThemeProvider theme="light" scoped>
        <span id="external-description">Внешнее пояснение</span>
        <Field label="Компания" hint="Короткое название">
          <TextInput controlProps={{ 'aria-describedby': 'external-description' }} />
        </Field>
      </ThemeProvider>,
    );

    expect(screen.getByRole('textbox', { name: 'Компания' })).toHaveAttribute(
      'aria-describedby',
      'external-description',
    );
    expect(screen.getByTestId('field-hint')).toHaveAttribute('id', expect.any(String));
  });

  it('передаёт пояснение TextArea через controlProps', () => {
    render(
      <ThemeProvider theme="light" scoped>
        <Field label="Комментарий" hint="Необязательное пояснение">
          <TextArea />
        </Field>
      </ThemeProvider>,
    );

    expect(screen.getByRole('textbox', { name: 'Комментарий' })).toHaveAccessibleDescription(
      'Необязательное пояснение',
    );
  });

  it.each([
    { label: 'Количество', role: 'spinbutton', control: <NumberInput /> },
    { label: 'Дата', role: 'combobox', control: <DatePicker /> },
  ] as const)(
    'передаёт hint/error как accessible description: $label',
    ({ label, role, control }) => {
      const { rerender } = render(
        <ThemeProvider theme="light" scoped>
          <Field label={label} hint="Подсказка поля">
            {control}
          </Field>
        </ThemeProvider>,
      );
      expect(screen.getByRole(role, { name: label })).toHaveAccessibleDescription('Подсказка поля');

      rerender(
        <ThemeProvider theme="light" scoped>
          <Field label={label} hint="Подсказка поля" error="Ошибка поля">
            {control}
          </Field>
        </ThemeProvider>,
      );
      expect(screen.getByRole(role, { name: label })).toHaveAccessibleDescription('Ошибка поля');
    },
  );

  it('сохраняет пояснение у required, loading и disabled контролов', () => {
    const { rerender } = render(
      <ThemeProvider theme="light" scoped>
        <Field label="Компания" hint="Короткое название">
          <input required disabled />
        </Field>
      </ThemeProvider>,
    );
    expect(screen.getByRole('textbox', { name: 'Компания' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Компания' })).toBeRequired();
    expect(screen.getByRole('textbox', { name: 'Компания' })).toHaveAccessibleDescription(
      'Короткое название',
    );

    rerender(
      <ThemeProvider theme="light" scoped>
        <Field label="Компания" hint="Короткое название">
          <Select loading options={[]} />
        </Field>
      </ThemeProvider>,
    );
    expect(screen.getByRole('combobox', { name: 'Компания' })).toHaveAccessibleDescription(
      'Короткое название',
    );
  });

  it.each(['light', 'dark'] as const)('сохраняет scoped classes в теме %s', (theme) => {
    const { container } = render(
      <ThemeProvider theme={theme} scoped>
        <Field label="Компания" hint="Короткое название">
          <input />
        </Field>
      </ThemeProvider>,
    );

    expect(container.querySelector('.g-root')).toHaveClass(`g-root_theme_${theme}`);
    expect(screen.getByRole('textbox', { name: 'Компания' }).closest('.cr-field')).toHaveClass(
      'cr-field',
    );
    expect(screen.getByTestId('field-hint')).toHaveClass('cr-field-description');
  });
});

describe('PageHeader', () => {
  it('использует shared action area и сохраняет primary действие справа', () => {
    render(
      <PageHeader
        title="Отчёт"
        actions={
          <>
            <Button>Назад</Button>
            <Button view="action">Сформировать</Button>
          </>
        }
      />,
    );

    const primary = screen.getByRole('button', { name: 'Сформировать' });
    expect(primary.parentElement).toHaveClass('cr-form-actions');
    expect(primary.parentElement?.lastElementChild).toBe(primary);
  });
});
