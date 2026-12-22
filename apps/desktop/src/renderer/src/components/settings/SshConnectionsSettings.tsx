/**
 * SSH 托管主机管理（设置 → 远程资源 → SSH）。
 *
 * 与数据库凭据同构：桌面端与 iOS 端共用同一套 UI 与 `@shuvix/app-storage` 加密表（`ssh_credentials`）；
 * 桌面端同时保留对 `~/.ssh/config` 的兼容（无需手动导入）。
 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Info, Pencil, Plus, Trash2 } from 'lucide-react'
import type { SshCredentialSafe } from '@shuvix/chat-protocol/types/sshCredential'
import { SettingsRow, SettingsSection } from './SettingsPrimitives'
import { SshCredentialDialog, type SshCredentialDialogSaveData } from './SshCredentialDialog'

export function SshConnectionsSettings(): React.JSX.Element {
  const { t } = useTranslation()
  const [hosts, setHosts] = useState<SshCredentialSafe[]>([])
  const [dialogInitial, setDialogInitial] = useState<SshCredentialSafe | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const loadHosts = useCallback(async () => {
    const list = await window.api.sshCredential.list()
    setHosts(list)
  }, [])

  useEffect(() => {
    void loadHosts() // eslint-disable-line react-hooks/set-state-in-effect
  }, [loadHosts])

  const hostNameById = new Map(hosts.map((h) => [h.id, h.name]))

  const openAddDialog = (): void => {
    setDialogInitial(null)
    setDialogOpen(true)
  }

  const openEditDialog = (item: SshCredentialSafe): void => {
    setDialogInitial(item)
    setDialogOpen(true)
  }

  const handleSave = async (data: SshCredentialDialogSaveData): Promise<void> => {
    if (data.mode === 'edit') {
      await window.api.sshCredential.update(data.params)
    } else {
      await window.api.sshCredential.add(data.params)
    }
    await loadHosts()
  }

  const handleDelete = async (id: string): Promise<void> => {
    await window.api.sshCredential.delete(id)
    await loadHosts()
    setDeletingId(null)
  }

  return (
    <div className="flex-1 px-5 py-5 space-y-5" data-ssh-connections-settings>
      <SettingsSection
        title={t('settings.sshTitle')}
        description={t('settings.sshDesc')}
        headerAction={
          <button
            onClick={openAddDialog}
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] text-accent hover:bg-accent/10 transition-colors"
            data-ssh-add-button
          >
            <Plus size={12} />
            {t('settings.sshAdd')}
          </button>
        }
        preamble={
          <div className="flex items-start gap-2 px-3 py-2 rounded-lg border border-border-secondary bg-bg-secondary/60">
            <Info size={12} className="text-text-tertiary shrink-0 mt-0.5" />
            <p className="text-[11px] text-text-secondary leading-relaxed">
              {t('settings.sshDesktopCompatNotice')}
            </p>
          </div>
        }
      >
        {hosts.length === 0 ? (
          <div className="px-4 py-6 text-center">
            <p className="text-[11px] text-text-tertiary">{t('settings.sshEmpty')}</p>
            <p className="text-[10px] text-text-tertiary mt-1">{t('settings.sshEmptyHint')}</p>
          </div>
        ) : (
          hosts.map((item) => {
            const jumpName = item.jumpHostId ? hostNameById.get(item.jumpHostId) : undefined
            return (
              <SettingsRow
                key={item.id}
                title={
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="truncate">{item.name}</span>
                    <span className="px-1.5 py-0.5 text-[9px] rounded-md font-normal bg-blue-500/15 text-blue-400 shrink-0">
                      {item.authType === 'key'
                        ? t('settings.sshAuthKeyBadge')
                        : t('settings.sshAuthPasswordBadge')}
                    </span>
                    {jumpName && (
                      <span className="px-1.5 py-0.5 text-[9px] rounded-md font-normal bg-purple-500/15 text-purple-400 shrink-0">
                        {t('settings.sshJumpHostBadge', { name: jumpName })}
                      </span>
                    )}
                  </div>
                }
                subtitle={
                  <span className="font-mono">
                    {item.username}@{item.host}:{item.port}
                    {item.description ? ` · ${item.description}` : ''}
                  </span>
                }
                control={
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => openEditDialog(item)}
                      className="p-1 text-text-tertiary hover:text-text-primary transition-colors"
                      title={t('settings.sshEdit')}
                    >
                      <Pencil size={12} />
                    </button>
                    {deletingId === item.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => handleDelete(item.id)}
                          className="px-1.5 py-0.5 text-[10px] text-error hover:bg-error/10 rounded transition-colors"
                        >
                          {t('common.confirm')}
                        </button>
                        <button
                          onClick={() => setDeletingId(null)}
                          className="px-1.5 py-0.5 text-[10px] text-text-tertiary hover:text-text-secondary rounded transition-colors"
                        >
                          {t('common.cancel')}
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => setDeletingId(item.id)}
                        className="p-1 text-text-tertiary hover:text-error transition-colors"
                        title={t('common.delete')}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                }
              />
            )
          })
        )}
      </SettingsSection>

      {dialogOpen && (
        <SshCredentialDialog
          initial={dialogInitial}
          allHosts={hosts}
          onSave={handleSave}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </div>
  )
}
