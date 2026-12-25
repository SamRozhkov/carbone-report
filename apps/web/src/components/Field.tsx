import { DatePicker } from '@gravity-ui/date-components';
import { NumberInput, Select, Text, TextArea, TextInput } from '@gravity-ui/uikit';
import { cloneElement, isValidElement, useId, type ReactNode } from 'react';

interface ControlProps {
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  controlProps?: {
    'aria-label'?: string;
    'aria-labelledby'?: string;
    'aria-describedby'?: string;
  };
}

export function Field({
  label,
  error,
  hint,
  group,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  /** Для составных контролов (радио-группа): div role=group вместо label, чтобы клик по подписи не активировал первый контрол. */
  group?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const descriptionId = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  const control = isValidElement<ControlProps>(children) ? children : null;
  const hasControlProps =
    control?.type === TextInput ||
    control?.type === NumberInput ||
    control?.type === TextArea ||
    !!control?.props.controlProps;
  let describedControl = children;
  const isControl =
    control &&
    (control.type === TextInput ||
      control.type === NumberInput ||
      control.type === Select ||
      control.type === DatePicker ||
      control.type === TextArea ||
      (typeof control.type === 'string' &&
        ['input', 'select', 'textarea', 'button'].includes(control.type)));

  if (control && isControl && !group && descriptionId) {
    const directProps: Pick<ControlProps, 'aria-labelledby' | 'aria-describedby'> = {};
    const nestedProps: NonNullable<ControlProps['controlProps']> = {
      ...control.props.controlProps,
    };
    const target = hasControlProps ? nestedProps : directProps;
    if (
      descriptionId &&
      !control.props['aria-describedby'] &&
      !control.props.controlProps?.['aria-describedby']
    ) {
      target['aria-describedby'] = descriptionId;
    }
    if (
      !control.props['aria-label'] &&
      !control.props['aria-labelledby'] &&
      !control.props.controlProps?.['aria-label'] &&
      !control.props.controlProps?.['aria-labelledby']
    ) {
      target['aria-labelledby'] = labelId;
    }
    describedControl = cloneElement(
      control,
      hasControlProps ? { controlProps: nestedProps } : directProps,
    );
  }

  const Root = group ? 'div' : 'label';
  return (
    <Root
      className="cr-field"
      {...(group
        ? { role: 'group', 'aria-labelledby': labelId, 'aria-describedby': descriptionId }
        : {})}
    >
      <Text variant="subheader-1" id={labelId}>
        {label}
      </Text>
      {describedControl}
      {hint && !error && (
        <Text
          color="secondary"
          variant="caption-2"
          id={`${id}-hint`}
          className="cr-field-description"
          data-testid="field-hint"
        >
          {hint}
        </Text>
      )}
      {error && (
        <Text
          color="danger"
          variant="body-short"
          id={`${id}-error`}
          className="cr-field-description"
          data-testid="field-error"
        >
          {error}
        </Text>
      )}
    </Root>
  );
}
