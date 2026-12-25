import type {
  DatasourceOption,
  QueryMode,
  RunQueryResult,
  TemplateAdminDetails,
  TemplateQuery,
} from '@carbone-reports/shared';
import { CircleExclamation, Play, Plus, TrashBin } from '@gravity-ui/icons';
import type { TableColumnConfig } from '@gravity-ui/uikit';
import {
  Alert,
  Button,
  Card,
  Icon,
  Label,
  SegmentedRadioGroup,
  Select,
  Table,
  Text,
  TextInput,
  useToaster,
} from '@gravity-ui/uikit';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../../api/endpoints';
import { fieldErrors } from '../../../api/errors';
import { CodeEditor } from '../../../components/CodeEditor';
import { ErrorAlert } from '../../../components/ErrorAlert';
import { Field } from '../../../components/Field';
import { GeneralError } from '../../../components/GeneralError';
import { ParamForm } from '../../../components/ParamForm';
import {
  applyQuery,
  useOptionalAssistantBridge,
  type ApplyCard,
} from '../../../features/assistant/bridge';
import { pickParams } from '../../../lib/params';
import type { TabProps } from './editorState';
import { applyTemplate } from './editorState';

type Row = Record<string, unknown> & { __i: number };
interface Draft extends TemplateQuery {
  id: number;
}

export function formatCell(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const FIELDS = ['key', 'sql', 'mode', 'datasourceId'] as const;
const strip = (ds: TemplateQuery[]) =>
  JSON.stringify(
    ds.map((q) => ({ key: q.key, mode: q.mode, sql: q.sql, datasourceId: q.datasourceId })),
  );

export function DataTab({
  template,
  datasources,
  testParams,
  onTestParams,
  active = true,
}: TabProps & { datasources: DatasourceOption[]; active?: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { add } = useToaster();
  const nextId = useRef(0);
  const makeDrafts = (tpl: TemplateAdminDetails): Draft[] =>
    tpl.queries.map((q) => ({ id: nextId.current++, ...q }));
  const [baseline, setBaseline] = useState(template);
  const [drafts, setDrafts] = useState<Draft[]>(() => makeDrafts(template));
  const [selectedId, setSelectedId] = useState<number | undefined>(drafts[0]?.id);
  const dirty = strip(drafts) !== strip(baseline.queries);
  const selectedIdx = Math.max(
    0,
    drafts.findIndex((q) => q.id === selectedId),
  );
  const current = drafts[selectedIdx];

  const reseed = (tpl: TemplateAdminDetails) => {
    const next = makeDrafts(tpl);
    setBaseline(tpl);
    setDrafts(next);
    setSelectedId(next[Math.min(selectedIdx, next.length - 1)]?.id);
  };
  // Шаблон обновился на сервере: без несохранённых правок подхватываем, иначе сохраняем черновик.
  const stale = template.updatedAt !== baseline.updatedAt;
  if (stale && !dirty) reseed(template);

  const run = useMutation({
    mutationFn: (v: { key: string; sql: string; datasourceId: string }) =>
      api.templates.runQuery(template.id, {
        sql: v.sql,
        datasourceId: v.datasourceId,
        params: pickParams(template.params, testParams),
      }),
  });
  const save = useMutation({
    mutationFn: () =>
      api.templates.saveQueries(
        template.id,
        drafts.map(({ key, mode, sql, datasourceId }) => ({ key, mode, sql, datasourceId })),
      ),
    onSuccess: (tpl) => {
      applyTemplate(queryClient, tpl);
      reseed(tpl);
      add({ name: `tpl-queries-${Date.now()}`, title: t('editor:data.saved'), theme: 'success' });
    },
  });

  // Мост ассистента (§51.5): черновик уходит в запрос чата, карточки запросов применяются в черновик.
  const bridge = useOptionalAssistantBridge();
  const registerDraft = bridge?.registerDraft;
  const registerTab = bridge?.registerTab;
  const takePending = bridge?.takePending;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const applyCard = (c: ApplyCard) => {
    if (c.type !== 'query' || c.templateId !== template.id) return;
    save.reset();
    run.reset();
    const next = applyQuery(draftsRef.current, c, (q) => ({ id: nextId.current++, ...q }));
    draftsRef.current = next;
    setDrafts(next);
    setSelectedId(next.find((q) => q.key === c.key)?.id);
    add({ name: 'assistant-applied', theme: 'info', title: t('common:assistant.applied') });
  };
  const applyRef = useRef(applyCard);
  applyRef.current = applyCard;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!registerDraft) return;
    return registerDraft({
      kind: 'query',
      draft: () =>
        draftsRef.current.map(({ key, mode, sql, datasourceId }) => ({
          key,
          mode,
          sql,
          datasourceId,
        })),
    });
  }, [registerDraft]);
  useEffect(() => {
    if (!active || !registerTab || !takePending) return;
    const off = registerTab({
      kind: 'query',
      apply: (c) => applyRef.current(c),
      dirty: () => dirtyRef.current,
    });
    takePending('query').forEach((c) => applyRef.current(c));
    return off;
  }, [active, registerTab, takePending]);

  const select = (id: number) => {
    if (id === current?.id) return;
    run.reset();
    setSelectedId(id);
  };
  const update = (patch: Partial<TemplateQuery>) =>
    setDrafts((ds) => ds.map((q, i) => (i === selectedIdx ? { ...q, ...patch } : q)));
  const addQuery = () => {
    save.reset();
    run.reset();
    let n = 1;
    while (drafts.some((q) => q.key === `query${n}`)) n++;
    const id = nextId.current++;
    setDrafts([
      ...drafts,
      { id, key: `query${n}`, mode: 'list', sql: 'select 1', datasourceId: template.datasourceId },
    ]);
    setSelectedId(id);
  };
  const removeQuery = () => {
    save.reset();
    run.reset();
    const next = drafts.filter((_, i) => i !== selectedIdx);
    setDrafts(next);
    setSelectedId(next[Math.max(0, selectedIdx - 1)]?.id);
  };

  const discard = () => {
    save.reset();
    run.reset();
    reseed(template);
  };
  const dirtyNote = dirty && (
    <>
      <Text color="warning">{t('editor:draft.unsaved')}</Text>
      <Button view="flat" onClick={discard}>
        {t('editor:draft.discard')}
      </Button>
    </>
  );

  // Ошибки сервера приходят по позиции запроса ('1.sql'); раскладываем по запросам.
  const errors = fieldErrors(save.error);
  const errorsOf = (i: number): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const f of FIELDS) {
      for (const k of Object.keys(errors)) {
        const p = `${i}.${f}`;
        if (k === p || k.startsWith(`${p}.`)) out[f] ??= errors[k]!;
      }
    }
    return out;
  };
  const queryKeysWithErrors = new Set<string>();
  const shown: string[] = [];
  drafts.forEach((_, i) => {
    for (const f of FIELDS) {
      for (const k of Object.keys(errors)) {
        const p = `${i}.${f}`;
        if (k === p || k.startsWith(`${p}.`)) {
          shown.push(k);
          queryKeysWithErrors.add(String(i));
        }
      }
    }
  });
  const own = errorsOf(selectedIdx);
  const others = drafts.flatMap((q, i) =>
    i === selectedIdx ? [] : Object.values(errorsOf(i)).map((m) => ({ q, m })),
  );

  const result: RunQueryResult | undefined = run.data;
  const runKey = run.variables?.key;
  const columns: TableColumnConfig<Row>[] = (result?.columns ?? []).map((c) => ({
    id: c,
    name: c,
    template: (r) => formatCell(r[c]),
  }));

  return (
    <div className="cr-editor-split">
      <div className="cr-stack">
        {drafts.map((q, i) => (
          <Button
            key={q.id}
            view={q.id === current?.id ? 'normal' : 'flat'}
            width="max"
            onClick={() => select(q.id)}
          >
            {q.key} <Label size="xs">{t(`editor:data.modeShort_${q.mode}`)}</Label>
            {queryKeysWithErrors.has(String(i)) && (
              <Label size="xs" theme="danger" title={t('editor:data.hasErrors')}>
                <Icon data={CircleExclamation} size={12} />
                {t('editor:draft.errorBadge')}
              </Label>
            )}
          </Button>
        ))}
        <Button view="outlined" onClick={addQuery}>
          <Icon data={Plus} />
          {t('editor:data.add')}
        </Button>
        <Card view="outlined" style={{ padding: 12 }}>
          <Text variant="subheader-1" as="div" style={{ marginBottom: 8 }}>
            {t('editor:test.params')}
          </Text>
          {template.params.length === 0 ? (
            <Text color="secondary">{t('editor:test.noParams')}</Text>
          ) : (
            <ParamForm
              templateId={template.id}
              params={template.params}
              values={testParams}
              onChange={onTestParams}
            />
          )}
        </Card>
      </div>
      <div className="cr-stack">
        {current ? (
          <>
            <div style={{ display: 'flex', gap: 12, alignItems: 'end' }}>
              <Field label={t('editor:data.key')} error={own['key']}>
                <TextInput
                  value={current.key}
                  onUpdate={(v) => update({ key: v })}
                  validationState={own['key'] ? 'invalid' : undefined}
                  controlProps={{ 'aria-label': t('editor:data.keyAria') }}
                />
              </Field>
              <Field label={t('editor:data.datasource')} error={own['datasourceId']}>
                <Select
                  aria-label={t('editor:data.datasource')}
                  value={[current.datasourceId]}
                  options={datasources.map((d) => ({
                    value: d.id,
                    content: d.name,
                    kind: d.kind,
                  }))}
                  onUpdate={([v]) => v && update({ datasourceId: v })}
                  width={200}
                />
              </Field>
              <SegmentedRadioGroup
                value={current.mode}
                onUpdate={(v) => update({ mode: v as QueryMode })}
                options={[
                  { value: 'list', content: t('editor:data.mode_list') },
                  { value: 'single', content: t('editor:data.mode_single') },
                ]}
              />
              <Button view="flat-danger" onClick={removeQuery}>
                <Icon data={TrashBin} />
                {t('editor:data.remove')}
              </Button>
            </div>
            {own['mode'] && <Text color="danger">{own['mode']}</Text>}
            <CodeEditor
              key={current.id}
              language="sql"
              value={current.sql}
              onChange={(v) => update({ sql: v })}
              ariaLabel="SQL"
              height={260}
            />
            {own['sql'] && <Text color="danger">{own['sql']}</Text>}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <Button
                onClick={() =>
                  run.mutate({
                    key: current.key,
                    sql: current.sql,
                    datasourceId: current.datasourceId,
                  })
                }
                loading={run.isPending}
              >
                <Icon data={Play} />
                {t('editor:data.run')}
              </Button>
              <Button
                view="action"
                onClick={() => save.mutate()}
                loading={save.isPending}
                disabled={!dirty}
              >
                {t('editor:data.save')}
              </Button>
              {dirty && stale && <Text color="warning">{t('editor:draft.stale')}</Text>}
              {dirtyNote}
            </div>
          </>
        ) : (
          <>
            <Text color="secondary">{t('editor:data.empty')}</Text>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <Button
                view="action"
                onClick={() => save.mutate()}
                loading={save.isPending}
                disabled={!dirty}
              >
                {t('editor:data.save')}
              </Button>
              {dirtyNote}
            </div>
          </>
        )}
        {others.map(({ q, m }, n) => (
          <Alert
            key={n}
            theme="danger"
            message={t('editor:data.otherError', { key: q.key, message: m })}
          />
        ))}
        <GeneralError error={save.error} errors={errors} shown={shown} />
        <ErrorAlert error={run.error} />
        {result && (
          <>
            <Text variant="subheader-1">{t('editor:data.result', { key: runKey })}</Text>
            <Table
              data={result.rows.map((r, i) => ({ ...r, __i: i }))}
              columns={columns}
              getRowDescriptor={(r) => ({ id: String(r.__i) })}
              emptyMessage={t('editor:data.noRows')}
              width="max"
            />
            {result.truncated && (
              <Text color="secondary">{t('editor:data.truncated', { n: 50 })}</Text>
            )}
          </>
        )}
      </div>
    </div>
  );
}
