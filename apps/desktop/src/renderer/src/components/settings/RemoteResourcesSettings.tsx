/**
 * 远程资源（设置页）—— 集中管理 ShuviX 访问外部远程资源的连接配置：
 * - 数据库（`database`）：已保存的数据库连接凭据（由原 MCP 设置内迁入）
 * - SSH（`ssh`）：ShuviX 加密托管的 SSH 主机凭据（Desktop 与 iOS 共用）
 *
 * 子分类走横向标签条（`PanelTabBar`，与监视器设置页一致），桌面与移动端共用。
 */
import { useTranslation } from 'react-i18next'
import { Database, Terminal } from 'lucide-react'
import { PanelTabBar } from '@shuvix/app-shell'
import { getHostCapabilities } from '@shuvix/chat-protocol/hostCapabilities'
import { DatabaseConnectionsSettings } from './DatabaseConnectionsSettings'
import { SshConnectionsSettings } from './SshConnectionsSettings'

export type RemoteResourcesSubTab = 'database' | 'ssh'

/** 合法子 tab（供 hash 路由 `#settings/remoteResources/<sub>` 校验） */
export const REMOTE_RESOURCES_SUB_TABS = new Set<string>(['database', 'ssh'])

export function RemoteResourcesSettings({
  subTab,
  onSubTabChange
}: {
  subTab: RemoteResourcesSubTab
  onSubTabChange: (sub: RemoteResourcesSubTab) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const caps = getHostCapabilities(window.api.app.capabilities)
  const tabs: Array<{
    key: RemoteResourcesSubTab
    label: string
    Icon: typeof Database
  }> = []
  if (caps.dbCredentials) {
    tabs.push({ key: 'database', label: t('settings.remoteSubTabDatabase'), Icon: Database })
  }
  if (caps.sshCredentials) {
    tabs.push({ key: 'ssh', label: t('settings.remoteSubTabSsh'), Icon: Terminal })
  }

  const effectiveSubTab: RemoteResourcesSubTab = tabs.some((item) => item.key === subTab)
    ? subTab
    : (tabs[0]?.key ?? 'database')

  return (
    <div className="flex flex-col h-full min-h-0" data-remote-resources-settings>
      <PanelTabBar
        tabs={tabs}
        activeKey={effectiveSubTab}
        onSelect={(key) => onSubTabChange(key as RemoteResourcesSubTab)}
        className="px-1 bg-bg-primary"
      />

      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">
        {effectiveSubTab === 'ssh' ? <SshConnectionsSettings /> : <DatabaseConnectionsSettings />}
      </div>
    </div>
  )
}
