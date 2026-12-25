import type { DatasourceOption } from '@carbone-reports/shared';
import { SegmentedRadioGroup } from '@gravity-ui/uikit';
import { useTranslation } from 'react-i18next';
import { DataTab } from './DataTab';
import type { TabProps } from './editorState';
import { ParamsTab } from './ParamsTab';

export type DataView = 'queries' | 'params';

export function DataWorkspace({
  active,
  view,
  onView,
  datasources,
  ...tabProps
}: TabProps & {
  active: boolean;
  view: DataView;
  onView: (view: DataView) => void;
  datasources: DatasourceOption[];
}) {
  const { t } = useTranslation();
  return (
    <div className="cr-editor-workspace">
      <SegmentedRadioGroup
        aria-label={t('editor:tab.data')}
        value={view}
        onUpdate={(value) => onView(value as DataView)}
        options={[
          { value: 'queries', content: t('editor:data.queries') },
          { value: 'params', content: t('editor:tab.params') },
        ]}
      />
      <div hidden={view !== 'queries'}>
        <DataTab {...tabProps} datasources={datasources} active={active && view === 'queries'} />
      </div>
      <div hidden={view !== 'params'}>
        <ParamsTab
          template={tabProps.template}
          datasources={datasources}
          testParams={tabProps.testParams}
          active={active && view === 'params'}
        />
      </div>
    </div>
  );
}
