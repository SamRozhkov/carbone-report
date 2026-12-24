import { ArrowDownToLine } from '@gravity-ui/icons';
import {
  Alert,
  Button,
  Icon,
  Label,
  Loader,
  SegmentedRadioGroup,
  Tab,
  TabList,
  TabProvider,
  Text,
} from '@gravity-ui/uikit';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { ApiRequestError } from '../../../api/client';
import { api, templateDownloadUrl } from '../../../api/endpoints';
import { ErrorAlert } from '../../../components/ErrorAlert';
import { useOptionalAssistantBridge } from '../../../features/assistant/bridge';
import { ExportTemplatesButton } from '../ExportTemplatesButton';
import { ChartsTab } from './ChartsTab';
import { DataWorkspace, type DataView } from './DataWorkspace';
import { PdfTab } from './PdfTab';
import { DocumentTab } from './DocumentTab';
import { templateKey, usePreviewData, useTestParams } from './editorState';
import { PreviewTab } from './PreviewTab';
import { useEditLock } from './useEditLock';
import { SettingsTab } from './SettingsTab';

const TABS = ['document', 'data', 'result', 'settings'] as const;
type TabId = (typeof TABS)[number];
type ResultView = 'charts' | 'pdf' | 'preview';

function editorDestination(raw: string | null): {
  tab: TabId;
  dataView?: DataView;
  resultView?: ResultView;
} {
  switch (raw) {
    case 'data':
    case 'document':
    case 'result':
    case 'settings':
      return { tab: raw as TabId };
    case 'params':
      return { tab: 'data', dataView: 'params' };
    case 'charts':
    case 'pdf':
    case 'preview':
      return { tab: 'result', resultView: raw };
    default:
      return { tab: 'document' };
  }
}

export function TemplateEditorPage() {
  const { t } = useTranslation();
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('tab');
  const destination = editorDestination(raw);
  const tab = destination.tab;
  const full = tab === 'document' && sp.get('full') === '1';
  const [dataView, setDataView] = useState<DataView>(destination.dataView ?? 'queries');
  const [resultView, setResultView] = useState<ResultView>(destination.resultView ?? 'charts');
  const [documentVisited, setDocumentVisited] = useState(tab === 'document');
  const [dataVisited, setDataVisited] = useState(tab === 'data');
  const [resultVisited, setResultVisited] = useState(tab === 'result');
  const [settingsVisited, setSettingsVisited] = useState(tab === 'settings');
  if (tab === 'document' && !documentVisited) setDocumentVisited(true);
  if (tab === 'data' && !dataVisited) setDataVisited(true);
  if (tab === 'result' && !resultVisited) setResultVisited(true);
  if (tab === 'settings' && !settingsVisited) setSettingsVisited(true);

  useEffect(() => {
    if (destination.dataView) setDataView(destination.dataView);
    if (destination.resultView) setResultView(destination.resultView);
  }, [destination.dataView, destination.resultView]);

  useEffect(() => {
    if (raw === null || raw === tab) return;
    const next = new URLSearchParams(sp);
    next.set('tab', tab);
    next.delete('full');
    setSp(next, { replace: true });
  }, [raw, sp, setSp, tab]);

  // После display:none iframe OnlyOffice не знает свой размер: просим пересчитать раскладку, когда вкладка снова видна.
  useEffect(() => {
    if (tab === 'document') window.dispatchEvent(new Event('resize'));
  }, [tab, full]);

  const template = useQuery({
    queryKey: templateKey(id),
    queryFn: () => api.templates.getAdmin(id),
  });
  // Шаблон видим по §19, но не редактируем: API отдаёт DTO пользователя без запросов (§43.3).
  const forbidden =
    (!!template.data && !('queries' in template.data)) ||
    (template.error instanceof ApiRequestError && template.error.status === 403);
  const tpl = forbidden ? undefined : template.data;
  const datasources = useQuery({
    queryKey: ['datasources', 'options'],
    queryFn: api.datasources.options,
    enabled: !!tpl,
  });
  const [testParams, setTestParams] = useTestParams(id, tpl?.params ?? []);
  const [previewData, setPreviewData] = usePreviewData(id);

  // Блокировка живёт на уровне страницы: переключение вкладок её не снимает, уход со страницы снимает.
  // Берём только после первого захода на «Документ» и когда шаблон загружен.
  const lock = useEditLock(id, documentVisited && !!tpl);

  // Предупреждение перечитывается с новой версией файла (загрузка, замена, сохранение из OnlyOffice).
  // Ошибка запроса не показывается: подсказка необязательна.
  const tagWarnings = useQuery({
    queryKey: ['template-tag-warnings', id, tpl?.version],
    queryFn: () => api.templates.tagWarnings(id),
    enabled: !!tpl,
    retry: false,
  });
  const warned = tagWarnings.data;

  // Мост ассистента (§51.5): открытый редактор виден панели; переключение вкладки — через ref,
  // чтобы регистрация не менялась при каждой смене параметров адреса.
  const bridge = useOptionalAssistantBridge();
  const registerEditor = bridge?.registerEditor;
  // Уход из редактора сбрасывает очередь карточек: иначе она применится при следующем заходе.
  const clearPending = bridge?.clearPending;
  useEffect(() => () => clearPending?.(), [clearPending]);
  const openTabRef = useRef<(tab: 'data' | 'params' | 'document', view?: 'queries') => void>(
    () => {},
  );
  useEffect(() => {
    if (!registerEditor || !tpl) return;
    return registerEditor({
      templateId: tpl.id,
      templateName: tpl.name,
      fileExt: tpl.fileExt,
      saved: () => ({
        datasourceId: tpl.datasourceId,
        queries: tpl.queries.map(({ key, mode, sql, datasourceId }) => ({
          key,
          mode,
          sql,
          datasourceId,
        })),
        params: tpl.params.map((p) => ({ ...p, datasourceId: p.datasourceId ?? undefined })),
      }),
      openTab: (t, view) => openTabRef.current(t, view),
    });
  }, [registerEditor, tpl]);

  if (template.isPending) return <Loader />;
  if (forbidden) {
    return (
      <Alert
        theme="danger"
        title={t('editor:page.openFailed')}
        message={t('editor:page.noEditRight')}
        actions={
          <Button view="outlined" onClick={() => navigate('/admin/templates')}>
            {t('editor:page.toList')}
          </Button>
        }
      />
    );
  }
  if (!tpl) return <ErrorAlert error={template.error} title={t('editor:page.openFailed')} />;

  const selectTab = (value: string) => {
    const next = new URLSearchParams(sp);
    next.set('tab', value);
    next.delete('full');
    setSp(next, { replace: true });
  };
  openTabRef.current = (value, view) => {
    const next = editorDestination(value);
    if (next.dataView) setDataView(next.dataView);
    if (view === 'queries') setDataView(view);
    selectTab(next.tab);
  };
  const setFull = (v: boolean) => {
    const next = new URLSearchParams(sp);
    if (v) next.set('full', '1');
    else next.delete('full');
    setSp(next, { replace: true });
  };
  const tabProps = {
    template: tpl,
    datasources: datasources.data ?? [],
    testParams,
    onTestParams: setTestParams,
    previewData,
    onPreviewData: setPreviewData,
  };

  return (
    <>
      <div className="cr-editor-head">
        <Button view="flat" onClick={() => navigate('/admin/templates')}>
          {t('editor:page.back')}
        </Button>
        <Text variant="header-1" as="h1">
          {tpl.name}
        </Text>
        <Label size="s">{tpl.fileExt.toUpperCase()}</Label>
        <Text color="secondary">{t('editor:page.version', { version: tpl.version })}</Text>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <ExportTemplatesButton ids={[tpl.id]} />
          <Button view="outlined" href={templateDownloadUrl(tpl.id)}>
            <Icon data={ArrowDownToLine} />
            {t('editor:page.downloadFile')}
          </Button>
        </div>
      </div>
      {tpl.lastSaveError && (
        <div style={{ marginBottom: 12 }}>
          <Alert
            theme="danger"
            title={t('editor:page.lastSaveFailed')}
            message={tpl.lastSaveError}
          />
        </div>
      )}
      {warned && warned.total > 0 && (
        <div style={{ marginBottom: 12 }}>
          <Alert
            theme="warning"
            title={t('editor:page.cyrillicTitle')}
            message={
              <div>
                <div>{t('editor:page.cyrillicText')}</div>
                <ul style={{ margin: '8px 0 0', paddingLeft: 20 }}>
                  {warned.warnings.map((w) => (
                    <li key={w.tag}>
                      <code>{w.tag}</code> —{' '}
                      {w.word === w.letters[0] && w.letters.length === 1
                        ? t('editor:page.cyrillicStart', { word: w.word })
                        : t('editor:page.cyrillicLetters', {
                            word: w.word,
                            letters: w.letters.join(t('editor:page.cyrillicLettersSeparator')),
                          })}
                    </li>
                  ))}
                </ul>
                {warned.total > warned.warnings.length && (
                  <div>
                    {t('editor:page.andMore', { n: warned.total - warned.warnings.length })}
                  </div>
                )}
              </div>
            }
          />
        </div>
      )}
      {tab === 'data' && datasources.error && (
        <div style={{ marginBottom: 12 }}>
          <ErrorAlert
            error={datasources.error}
            title={t('editor:settings.datasourcesLoadFailed')}
          />
        </div>
      )}
      <TabProvider value={tab} onUpdate={selectTab}>
        <TabList>
          {TABS.map((id) => (
            <Tab key={id} value={id}>
              {t(`editor:tab.${id}`)}
            </Tab>
          ))}
        </TabList>
      </TabProvider>
      <div className="cr-editor-content">
        {/* Документ не размонтируется при переключении вкладок: сессия OnlyOffice не прерывается. */}
        {documentVisited && (
          <div hidden={tab !== 'document'}>
            <DocumentTab {...tabProps} full={full} onFull={setFull} lock={lock} />
          </div>
        )}
        {dataVisited && (
          <div hidden={tab !== 'data'}>
            <DataWorkspace
              {...tabProps}
              active={tab === 'data'}
              view={dataView}
              onView={setDataView}
            />
          </div>
        )}
        {resultVisited && (
          <div hidden={tab !== 'result'}>
            <div className="cr-editor-workspace">
              <SegmentedRadioGroup
                aria-label={t('editor:tab.result')}
                value={resultView}
                onUpdate={(value) => setResultView(value as ResultView)}
                options={[
                  { value: 'charts', content: t('editor:tab.charts') },
                  { value: 'pdf', content: t('editor:tab.pdf') },
                  { value: 'preview', content: t('editor:tab.preview') },
                ]}
              />
              <div hidden={resultView !== 'charts'}>
                <ChartsTab {...tabProps} active={tab === 'result' && resultView === 'charts'} />
              </div>
              <div hidden={resultView !== 'pdf'}>
                <PdfTab template={tpl} active={tab === 'result' && resultView === 'pdf'} />
              </div>
              <div hidden={resultView !== 'preview'}>
                <PreviewTab {...tabProps} />
              </div>
            </div>
          </div>
        )}
        {settingsVisited && (
          <div hidden={tab !== 'settings'}>
            <SettingsTab
              template={tpl}
              datasources={tabProps.datasources}
              datasourcesError={datasources.error}
              holder={documentVisited ? lock.holder : undefined}
              active={tab === 'settings'}
            />
          </div>
        )}
      </div>
    </>
  );
}
