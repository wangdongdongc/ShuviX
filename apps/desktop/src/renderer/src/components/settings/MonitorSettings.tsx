/**
 * 监视器（设置页）—— 运行时观测在设置侧的去处：智能体、LLM 请求日志、分类器日志、应用日志。
 *
 * 子分类走**横向标签条**（PanelTabBar，与右侧面板外观一致）—— 桌面与移动端设置页共用。
 */
import { useTranslation } from 'react-i18next'
import { Bot, FileText, ScanSearch, ScrollText } from 'lucide-react'
import { PanelTabBar } from '@shuvix/app-shell'
import { AgentMonitorPanel } from './AgentMonitorPanel'
import { HttpLogSettings } from './HttpLogSettings'
import { ClassifierLogSettings } from './ClassifierLogSettings'
import { AppLogSettings } from './AppLogSettings'

export type MonitorSubTab = 'agents' | 'httpLogs' | 'classifierLogs' | 'appLog'

/** 合法子 tab（供 hash 路由 `#settings/monitor/<sub>` 校验） */
export const MONITOR_SUB_TABS = new Set<string>(['agents', 'httpLogs', 'classifierLogs', 'appLog'])

export function MonitorSettings({
  subTab,
  onSubTabChange,
  active = true
}: {
  subTab: MonitorSubTab
  onSubTabChange: (sub: MonitorSubTab) => void
  /** 设置页本身是否可见（移动端设置页常驻 DOM，切去别的顶层页时传 false 停掉智能体轮询） */
  active?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <div className="flex flex-col h-full min-h-0">
      <PanelTabBar
        tabs={[
          { key: 'agents', label: t('panel.agents'), Icon: Bot },
          { key: 'httpLogs', label: t('settings.monitorSubTabLlm'), Icon: FileText },
          { key: 'classifierLogs', label: t('settings.monitorSubTabClassifier'), Icon: ScanSearch },
          { key: 'appLog', label: t('settings.monitorSubTabAppLog'), Icon: ScrollText }
        ]}
        activeKey={subTab}
        onSelect={(key) => onSubTabChange(key as MonitorSubTab)}
        className="px-1 bg-bg-primary"
      />

      <div className="flex-1 min-h-0 flex flex-col">
        {subTab === 'agents' ? (
          <AgentMonitorPanel active={active} />
        ) : subTab === 'classifierLogs' ? (
          <ClassifierLogSettings />
        ) : subTab === 'appLog' ? (
          <AppLogSettings />
        ) : (
          <HttpLogSettings />
        )}
      </div>
    </div>
  )
}
