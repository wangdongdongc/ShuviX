import { useTranslation } from 'react-i18next'
import { getHostCapabilities } from '@shuvix/chat-protocol/hostCapabilities'
import { HttpCredentialsSettings } from './HttpCredentialsSettings'
import { SshConnectionsSettings } from './SshConnectionsSettings'

/**
 * 设置 → 远程资源 → 凭据（形态 A；独立「SSH」子 tab 已并入本页）：
 * - 上半区：HTTP 凭据（`http_credentials` 加密表，git HTTPS 工具执行时自动匹配注入）；
 * - 下半区：直接复用现有 `SshConnectionsSettings`（与 `ssh` MCP / SSH 连接读写同一张 `ssh_credentials` 表与同一个弹窗组件，零第二份密钥）。
 */
export function CredentialsSettings(): React.JSX.Element {
  const { t } = useTranslation()
  const caps = getHostCapabilities(window.api.app.capabilities)
  return (
    <div className="flex flex-col" data-credentials-settings="">
      <HttpCredentialsSettings />
      {caps.sshCredentials && (
        <>
          <div className="px-5">
            <div className="border-t border-border-secondary" />
            <p className="pt-3 text-[11px] text-text-tertiary">
              {t('settings.httpCredSshSharedNote')}
            </p>
          </div>
          <SshConnectionsSettings />
        </>
      )}
    </div>
  )
}
