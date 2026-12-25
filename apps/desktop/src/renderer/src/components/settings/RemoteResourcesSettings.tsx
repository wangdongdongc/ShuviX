/**
 * 远程资源（设置页）—— 集中管理 ShuviX 访问外部远程资源的连接与认证凭据：
 * - 数据库（`database`）：已保存的数据库连接凭据
 * - 凭据（`credentials`）：HTTP 凭据 + SSH 托管主机凭据（原 SSH 子 tab 已并入此处，同一组件同一表）
 *
 * 子分类走横向标签条（`PanelTabBar`），桌面与移动端共用。
 */
import { useTranslation } from 'react-i18next'
import { Database, KeyRound } from 'lucide-react'
import { PanelTabBar } from '@shuvix/app-shell'
import { getHostCapabilities } from '@shuvix/chat-protocol/hostCapabilities'
import { DatabaseConnectionsSettings } from './DatabaseConnectionsSettings'
import { CredentialsSettings } from './CredentialsSettings'

export type RemoteResourcesSubTab = 'database' | 'credentials'

/** 合法子 tab（供 hash 路由 `#settings/remoteResources/<sub>` 校验） */
export const REMOTE_RESOURCES_SUB_TABS = new Set<string>(['database', 'credentials'])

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
  if (caps.httpCredentials) {
    tabs.push({
      key: 'credentials',
      label: t('settings.remoteSubTabCredentials'),
      Icon: KeyRound
    })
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
        {effectiveSubTab === 'credentials' ? (
          <CredentialsSettings />
        ) : (
          <DatabaseConnectionsSettings />
        )}
      </div>
    </div>
  )
}
