import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import type {
  HttpCredentialSafe,
  HttpCredentialUpdateParams
} from '@shuvix/chat-protocol/types/httpCredential'
import { SettingsRow, SettingsSection, Toggle } from './SettingsPrimitives'
import { HttpCredentialDialog, type HttpCredentialDialogSaveData } from './HttpCredentialDialog'

/** HTTP 凭据列表（设置 → 远程资源 → 凭据 上半区） */
export function HttpCredentialsSettings(): React.JSX.Element {
  const { t } = useTranslation()
  const [items, setItems] = useState<HttpCredentialSafe[]>([])
  const [dialogInitial, setDialogInitial] = useState<HttpCredentialSafe | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const list = await window.api.httpCredential.list()
    setItems(list)
  }, [])

  useEffect(() => {
    void load() // eslint-disable-line react-hooks/set-state-in-effect
  }, [load])

  const openAddDialog = (): void => {
    setDialogInitial(null)
    setDialogOpen(true)
  }

  const openEditDialog = (item: HttpCredentialSafe): void => {
    setDialogInitial(item)
    setDialogOpen(true)
  }

  const handleSave = async (data: HttpCredentialDialogSaveData): Promise<void> => {
    if (data.mode === 'edit') {
      await window.api.httpCredential.update(data.params)
    } else {
      await window.api.httpCredential.add(data.params)
    }
    await load()
  }

  const handleToggleEnabled = async (item: HttpCredentialSafe): Promise<void> => {
    const params: HttpCredentialUpdateParams = { id: item.id, enabled: !item.enabled }
    await window.api.httpCredential.update(params)
    await load()
  }

  const handleDelete = async (id: string): Promise<void> => {
    await window.api.httpCredential.delete(id)
    await load()
    setDeletingId(null)
  }

  const kindBadge = (kind: HttpCredentialSafe['kind']): string =>
    kind === 'basic'
      ? t('settings.httpCredKindBasicShort')
      : kind === 'header'
        ? t('settings.httpCredKindHeaderShort')
        : 'Bearer'

  return (
    <div className="px-5 py-5 space-y-5" data-http-credentials-settings="">
      <SettingsSection
        title={t('settings.httpCredTitle')}
        description={t('settings.httpCredDesc')}
        headerAction={
          <button
            onClick={openAddDialog}
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] text-accent hover:bg-accent/10 transition-colors"
            data-http-credential-add-button=""
          >
            <Plus size={12} />
            {t('settings.httpCredAdd')}
          </button>
        }
      >
        {items.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-text-tertiary">
            {t('settings.httpCredEmpty')}
          </div>
        ) : (
          items.map((item) => (
            <SettingsRow
              key={item.id}
              title={
                <span className="flex items-center gap-2 flex-wrap">
                  <span>{item.name}</span>
                  <span className="px-1.5 py-0.5 text-[9px] rounded-md font-normal bg-blue-500/15 text-blue-400 shrink-0">
                    {kindBadge(item.kind)}
                  </span>
                  {!item.enabled && (
                    <span className="px-1.5 py-0.5 text-[9px] rounded-md font-normal bg-bg-hover text-text-tertiary shrink-0">
                      {t('settings.httpCredDisabledBadge')}
                    </span>
                  )}
                </span>
              }
              subtitle={
                <span className="font-mono break-all">
                  {item.host}
                  {item.pathPrefix}
                  {item.kind === 'basic' && item.username ? ` · ${item.username}` : ''}
                  {item.kind === 'header' && item.headerName ? ` · ${item.headerName}` : ''}
                  <span className="text-text-tertiary"> · {t('settings.httpCredSecretSaved')}</span>
                  {item.description ? ` · ${item.description}` : ''}
                </span>
              }
              control={
                <div className="flex items-center gap-1.5 shrink-0">
                  <Toggle on={item.enabled} onClick={() => void handleToggleEnabled(item)} />
                  <button
                    onClick={() => openEditDialog(item)}
                    className="p-1 text-text-tertiary hover:text-text-primary transition-colors"
                    title={t('settings.httpCredEdit')}
                  >
                    <Pencil size={12} />
                  </button>
                  {deletingId === item.id ? (
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => void handleDelete(item.id)}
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
          ))
        )}
      </SettingsSection>

      {dialogOpen && (
        <HttpCredentialDialog
          initial={dialogInitial}
          onSave={handleSave}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </div>
  )
}
