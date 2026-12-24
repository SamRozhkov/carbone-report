import type { DatasourceBody, DatasourceDto, DatasourceKind } from '@carbone-reports/shared';
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  NumberInput,
  RadioGroup,
  Select,
  TextArea,
  TextInput,
} from '@gravity-ui/uikit';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api/endpoints';
import { fieldErrors } from '../../api/errors';
import { ErrorAlert } from '../../components/ErrorAlert';
import { Field } from '../../components/Field';
import { GeneralError } from '../../components/GeneralError';

type SslMode = DatasourceBody['sslMode'];

const defaultPort = (kind: DatasourceKind) =>
  kind === 'trino' ? 8080 : kind === 'mssql' ? 1433 : 5432;

export function DatasourceDialog({
  open,
  datasource,
  onClose,
}: {
  open: boolean;
  datasource: DatasourceDto | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const editing = !!datasource;
  const [form, setForm] = useState({
    kind: datasource?.kind ?? ('postgresql' as DatasourceKind),
    name: datasource?.name ?? '',
    host: datasource?.host ?? '',
    port: (datasource?.port ?? defaultPort(datasource?.kind ?? 'postgresql')) as number | null,
    database: datasource?.database ?? '',
    catalog: datasource?.catalog ?? '',
    schema: datasource?.schema ?? '',
    username: datasource?.username ?? '',
    password: '',
    sslMode: (datasource?.sslMode ?? 'disable') as SslMode,
    sslCa: datasource?.sslCa ?? '',
  });
  const [clearPassword, setClearPassword] = useState(false);
  // Пустой порт не подменяем значением по умолчанию: при сохранении — ошибка у поля, запрос не уходит (§22.5).
  const [portMissing, setPortMissing] = useState(false);
  const body = (): DatasourceBody => {
    const { password, sslCa, port } = form;
    // withPort не пускает сюда без порта
    if (port === null) throw new Error(t('admin:dsDialog.portRequired'));
    const common = {
      kind: form.kind,
      name: form.name,
      host: form.host,
      port,
      username: form.username,
      sslMode: form.sslMode,
      sslCa: form.sslMode === 'verify' && sslCa.trim() ? sslCa : null,
    };
    if (form.kind === 'trino') {
      const base = {
        ...common,
        kind: 'trino' as const,
        catalog: form.catalog,
        ...(form.schema.trim() ? { schema: form.schema } : {}),
      };
      if (clearPassword) return { ...base, password: null };
      return password ? { ...base, password } : base;
    }
    const base = { ...common, kind: form.kind, database: form.database };
    return password ? { ...base, password } : base;
  };
  const withPort = (action: () => void) => () => {
    if (form.port === null) {
      setPortMissing(true);
      return;
    }
    action();
  };

  const savedOnly = editing && form.kind !== 'trino' && !form.password;
  const connDirty =
    !!datasource &&
    (form.kind !== datasource.kind ||
      form.host !== datasource.host ||
      form.port !== datasource.port ||
      form.database !== (datasource.database ?? '') ||
      form.catalog !== (datasource.catalog ?? '') ||
      form.schema !== (datasource.schema ?? '') ||
      form.username !== datasource.username ||
      form.sslMode !== datasource.sslMode ||
      (form.sslMode === 'verify' ? form.sslCa : '') !== (datasource.sslCa ?? ''));
  const test = useMutation({
    mutationFn: () => {
      if (editing && savedOnly) return api.datasources.testSaved(datasource!.id);
      if (editing && form.kind === 'trino') {
        return api.datasources.testSaved(datasource!.id, body());
      }
      return api.datasources.test(body());
    },
  });
  const save = useMutation({
    mutationFn: () =>
      editing ? api.datasources.update(datasource!.id, body()) : api.datasources.create(body()),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['datasources'] });
      onClose();
    },
  });
  // Результат проверки относится к параметрам на момент запуска: любая правка делает его устаревшим.
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => {
    test.reset();
    save.reset();
    setForm((f) => ({ ...f, [k]: v }));
  };
  const changeKind = (kind: DatasourceKind) => {
    test.reset();
    save.reset();
    setPortMissing(false);
    setForm((f) => ({
      ...f,
      kind,
      port: f.port === defaultPort(f.kind) ? defaultPort(kind) : f.port,
    }));
  };
  const errors = fieldErrors(save.error);
  const text = (
    k: 'name' | 'host' | 'database' | 'catalog' | 'schema' | 'username',
    label: string,
  ) => (
    <Field label={label} error={errors[k]}>
      <TextInput
        value={form[k]}
        onUpdate={(v) => set(k, v)}
        validationState={errors[k] ? 'invalid' : undefined}
        controlProps={{ 'aria-label': label }}
      />
    </Field>
  );

  return (
    <Dialog open={open} onClose={onClose} aria-labelledby="cr-ds-dialog">
      <Dialog.Header
        caption={editing ? t('admin:dsDialog.titleEdit') : t('admin:dsDialog.titleNew')}
        id="cr-ds-dialog"
      />
      <Dialog.Body>
        <div className="cr-form">
          <Field label={t('admin:dsDialog.kind')} error={errors.kind}>
            <Select
              aria-label={t('admin:dsDialog.kind')}
              value={[form.kind]}
              options={[
                { value: 'postgresql', content: 'PostgreSQL' },
                { value: 'mssql', content: 'Microsoft SQL Server' },
                { value: 'trino', content: 'Trino' },
              ]}
              onUpdate={([v]) => v && changeKind(v as DatasourceKind)}
              width="max"
            />
          </Field>
          {text('name', t('admin:field.name'))}
          {text('host', t('admin:dsDialog.host'))}
          <Field
            label={t('admin:dsDialog.port')}
            error={portMissing ? t('admin:dsDialog.portRequired') : errors.port}
          >
            <NumberInput
              value={form.port}
              onUpdate={(v) => {
                setPortMissing(false);
                set('port', v);
              }}
              min={1}
              max={65535}
              validationState={portMissing || errors.port ? 'invalid' : undefined}
              controlProps={{ 'aria-label': t('admin:dsDialog.port') }}
            />
          </Field>
          {form.kind === 'trino' ? (
            <>
              {text('catalog', t('admin:dsDialog.catalog'))}
              {text('schema', t('admin:dsDialog.schema'))}
            </>
          ) : (
            text('database', t('admin:dsDialog.database'))
          )}
          {text('username', t('admin:datasources.dbUser'))}
          <Field
            label={
              form.kind === 'trino'
                ? t('admin:dsDialog.passwordOptional')
                : t('admin:field.password')
            }
            error={errors.password}
          >
            <TextInput
              type="password"
              value={form.password}
              onUpdate={(v) => set('password', v)}
              placeholder={editing ? t('admin:field.keepPassword') : ''}
              disabled={form.kind === 'trino' && clearPassword}
              controlProps={{ 'aria-label': t('admin:field.password') }}
            />
          </Field>
          {editing && form.kind === 'trino' && (
            <Checkbox
              checked={clearPassword}
              onUpdate={(checked) => {
                test.reset();
                save.reset();
                setClearPassword(checked);
              }}
              content={t('admin:dsDialog.clearPassword')}
            />
          )}
          <Field label="SSL" error={errors.sslMode} group>
            <RadioGroup
              direction="vertical"
              value={form.sslMode}
              onUpdate={(v) => set('sslMode', v as SslMode)}
              options={[
                { value: 'disable', content: t('admin:dsDialog.sslNone') },
                { value: 'require', content: t('admin:dsDialog.sslRequire') },
                { value: 'verify', content: t('admin:dsDialog.sslVerify') },
              ]}
            />
          </Field>
          {form.sslMode === 'verify' && (
            <Field
              label={t('admin:dsDialog.ca')}
              error={errors.sslCa}
              hint={t('admin:dsDialog.caHint')}
            >
              <TextArea
                value={form.sslCa}
                onUpdate={(v) => set('sslCa', v)}
                minRows={4}
                placeholder="-----BEGIN CERTIFICATE-----"
                validationState={errors.sslCa ? 'invalid' : undefined}
                controlProps={{ 'aria-label': t('admin:dsDialog.ca') }}
              />
            </Field>
          )}
          <div>
            <Button
              onClick={withPort(() => test.mutate())}
              loading={test.isPending}
              disabled={savedOnly && connDirty}
            >
              {t('admin:dsDialog.test')}
            </Button>
          </div>
          {savedOnly && !connDirty && (
            <Alert theme="info" message={t('admin:dsDialog.testSaved')} />
          )}
          {savedOnly && connDirty && (
            <Alert theme="warning" message={t('admin:dsDialog.testNeedsPassword')} />
          )}
          {test.data?.ok === true && <Alert theme="success" message={t('admin:dsDialog.testOk')} />}
          {test.data?.ok === false && <Alert theme="danger" message={test.data.message} />}
          <ErrorAlert error={test.error} />
          <GeneralError
            error={save.error}
            errors={errors}
            shown={[
              'kind',
              'name',
              'host',
              'port',
              'database',
              'catalog',
              'schema',
              'username',
              'password',
              'sslMode',
              'sslCa',
            ]}
          />
        </div>
      </Dialog.Body>
      <Dialog.Footer
        onClickButtonApply={withPort(() => save.mutate())}
        onClickButtonCancel={onClose}
        textButtonApply={t('common:action.save')}
        textButtonCancel={t('common:action.cancel')}
        loading={save.isPending}
      />
    </Dialog>
  );
}
