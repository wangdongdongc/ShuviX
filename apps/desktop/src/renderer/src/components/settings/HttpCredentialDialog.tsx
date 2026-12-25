import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, Loader2, X } from 'lucide-react'
import { useDialogClose } from '@shuvix/chat-ui'
import type {
  HttpCredentialAddParams,
  HttpCredentialKind,
  HttpCredentialSafe,
  HttpCredentialTestResult,
  HttpCredentialUpdateParams
} from '@shuvix/chat-protocol/types/httpCredential'
import {
  InlineInput,
  InlineSelect,
  SettingsRow,
  SettingsSection,
  Toggle
} from './SettingsPrimitives'

export type HttpCredentialDialogSaveData =
  | { mode: 'add'; params: HttpCredentialAddParams }
  | { mode: 'edit'; params: HttpCredentialUpdateParams }

interface HttpCredentialDialogProps {
  initial: HttpCredentialSafe | null
  onSave: (data: HttpCredentialDialogSaveData) => Promise<void>
  onClose: () => void
}

/** HTTP 凭据 添加 / 编辑弹窗（秘密字段编辑态留空保持不变，绝不从后端拉取明文） */
export function HttpCredentialDialog({
  initial,
  onSave,
  onClose
}: HttpCredentialDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const { closing, handleClose } = useDialogClose(onClose)
  const isEdit = !!initial

  const [name, setName] = useState(initial?.name ?? '')
  const [kind, setKindState] = useState<HttpCredentialKind>(initial?.kind ?? 'bearer')
  const [kindTouched, setKindTouched] = useState(false)
  const [autoSwitched, setAutoSwitched] = useState(false)
  const setKind = (next: HttpCredentialKind): void => {
    setKindTouched(true)
    setKindState(next)
  }

  const handleSecretChange = (value: string): void => {
    setSecret(value)
    // 新建未手动选过鉴权方式时识别 GitHub Token 前缀：Git 传输需要 Basic 而非 Bearer
    if (
      !isEdit &&
      !kindTouched &&
      kind === 'bearer' &&
      /^(github_pat_|ghp_|gho_|ghs_)/.test(value.trim())
    ) {
      setKindState('basic')
      if (!username.trim()) setUsername('x-access-token')
      setAutoSwitched(true)
    }
  }
  const [host, setHost] = useState(initial?.host ?? '')
  const [pathPrefix, setPathPrefix] = useState(initial?.pathPrefix ?? '')
  const [username, setUsername] = useState(initial?.username ?? '')
  const [headerName, setHeaderName] = useState(initial?.headerName || 'PRIVATE-TOKEN')
  const [secret, setSecret] = useState('')
  const [httpsOnly, setHttpsOnly] = useState(initial?.httpsOnly ?? true)
  const [description, setDescription] = useState(initial?.description ?? '')
  const [scheme, setScheme] = useState<'http' | 'https'>('https')
  const [testRepoPath, setTestRepoPath] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<HttpCredentialTestResult | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') handleClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [handleClose])

  /** 用户粘贴完整 URL 进主机框时自动拆出 host 与可选路径前缀 */
  const handleHostBlur = (): void => {
    const raw = host.trim()
    if (!raw.includes('://')) return
    try {
      const u = new URL(raw)
      if (u.host) {
        setHost(u.host.toLowerCase())
        if (!pathPrefix.trim() && u.pathname && u.pathname !== '/') {
          setPathPrefix(u.pathname.replace(/\/+$/, ''))
        }
      }
    } catch {
      /* leave input as-is for user to fix */
    }
  }

  const hasSecret = secret.trim().length > 0 || (isEdit && initial.hasSecret)
  const basicOk = kind !== 'basic' || username.trim().length > 0
  const headerOk = kind !== 'header' || headerName.trim().length > 0
  const canSave = Boolean(name.trim() && host.trim() && hasSecret && basicOk && headerOk)
  const canTest = Boolean(host.trim() && hasSecret && basicOk && headerOk)

  const handleTest = async (): Promise<void> => {
    if (!canTest) return
    setTesting(true)
    setTestResult(null)
    try {
      const result = await window.api.httpCredential.testConnection({
        ...(initial ? { id: initial.id } : {}),
        scheme,
        kind,
        host: host.trim(),
        pathPrefix: pathPrefix.trim(),
        username: username.trim(),
        headerName: headerName.trim(),
        ...(secret ? { secret } : {}),
        httpsOnly,
        ...(testRepoPath.trim() ? { testRepoPath: testRepoPath.trim() } : {})
      })
      setTestResult(result)
    } catch (err) {
      setTestResult({
        success: false,
        error: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTesting(false)
    }
  }

  const handleSubmit = async (): Promise<void> => {
    if (!canSave) return
    setSaving(true)
    setError('')
    try {
      if (isEdit) {
        await onSave({
          mode: 'edit',
          params: {
            id: initial.id,
            name: name.trim(),
            kind,
            host: host.trim(),
            pathPrefix: pathPrefix.trim(),
            username: username.trim(),
            headerName: headerName.trim(),
            secret,
            httpsOnly,
            description: description.trim()
          }
        })
      } else {
        await onSave({
          mode: 'add',
          params: {
            name: name.trim(),
            kind,
            host: host.trim(),
            pathPrefix: pathPrefix.trim(),
            username: username.trim(),
            headerName: headerName.trim(),
            secret,
            httpsOnly,
            description: description.trim()
          }
        })
      }
      handleClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const testToneClass = testResult?.success
    ? 'border-green-500/30 bg-green-500/10 text-green-400'
    : testResult?.reachable
      ? 'border-amber-500/30 bg-amber-500/10 text-amber-400'
      : 'border-error/30 bg-error/10 text-error'

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-[1px] dialog-overlay${closing ? ' dialog-closing' : ''}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
    >
      <div
        className="w-[460px] max-w-[92vw] max-h-[85vh] rounded-xl bg-bg-secondary border border-border-primary shadow-xl flex flex-col overflow-hidden dialog-panel"
        data-http-credential-dialog=""
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border-secondary">
          <div className="flex items-center gap-2">
            <KeyRound size={14} className="text-accent" />
            <span className="text-xs font-medium text-text-primary">
              {isEdit ? t('settings.httpCredEdit') : t('settings.httpCredAddTitle')}
            </span>
          </div>
          <button
            onClick={handleClose}
            className="p-1 text-text-tertiary hover:text-text-primary transition-colors rounded"
          >
            <X size={14} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3.5 space-y-3.5">
          <SettingsSection>
            <SettingsRow
              title={t('settings.httpCredName')}
              control={
                <InlineInput
                  value={name}
                  onChange={setName}
                  placeholder={t('settings.httpCredNamePlaceholder')}
                  autoFocus={!isEdit}
                />
              }
            />
            <SettingsRow
              title={t('settings.httpCredKind')}
              description={t('settings.httpCredKindDesc')}
              control={
                <InlineSelect
                  value={kind}
                  onChange={(v) => setKind(v as HttpCredentialKind)}
                  width={230}
                >
                  <option value="bearer">{t('settings.httpCredKindBearer')}</option>
                  <option value="basic">{t('settings.httpCredKindBasic')}</option>
                  <option value="header">{t('settings.httpCredKindHeader')}</option>
                </InlineSelect>
              }
            />
            <SettingsRow
              title={t('settings.httpCredHost')}
              control={
                <InlineInput
                  value={host}
                  onChange={setHost}
                  onBlur={handleHostBlur}
                  monospace
                  placeholder={t('settings.httpCredHostPlaceholder')}
                  width={230}
                />
              }
            />
            <SettingsRow
              title={t('settings.httpCredPathPrefix')}
              description={t('settings.httpCredPathPrefixDesc')}
              control={
                <InlineInput
                  value={pathPrefix}
                  onChange={setPathPrefix}
                  monospace
                  placeholder={t('settings.httpCredPathPrefixPlaceholder')}
                  width={230}
                />
              }
            />
            {kind === 'basic' && (
              <SettingsRow
                title={t('settings.httpCredUsername')}
                control={
                  <InlineInput
                    value={username}
                    onChange={setUsername}
                    placeholder={t('settings.httpCredUsernamePlaceholder')}
                    width={230}
                  />
                }
              />
            )}
            {kind === 'header' && (
              <SettingsRow
                title={t('settings.httpCredHeaderName')}
                control={
                  <InlineInput
                    value={headerName}
                    onChange={setHeaderName}
                    monospace
                    placeholder="PRIVATE-TOKEN"
                    width={230}
                  />
                }
              />
            )}
            <SettingsRow
              title={t('settings.httpCredSecret')}
              control={
                <InlineInput
                  value={secret}
                  onChange={handleSecretChange}
                  type="password"
                  placeholder={
                    isEdit && initial.hasSecret
                      ? t('settings.httpCredSecretKeepPlaceholder')
                      : t('settings.httpCredSecretPlaceholder')
                  }
                  width={230}
                />
              }
            />
            <SettingsRow
              title={t('settings.httpCredHttpsOnly')}
              description={t('settings.httpCredHttpsOnlyDesc')}
              control={<Toggle on={httpsOnly} onClick={() => setHttpsOnly(!httpsOnly)} />}
            />
            <SettingsRow
              title={t('settings.httpCredDescLabel')}
              control={
                <InlineInput
                  value={description}
                  onChange={setDescription}
                  placeholder={t('settings.httpCredDescPlaceholder')}
                  width={230}
                />
              }
            />
          </SettingsSection>

          <SettingsSection>
            <SettingsRow
              title={t('settings.httpCredTestScheme')}
              control={
                <InlineSelect
                  value={scheme}
                  onChange={(v) => setScheme(v as 'http' | 'https')}
                  width={230}
                >
                  <option value="https">https://</option>
                  <option value="http">http://</option>
                </InlineSelect>
              }
            />
            <SettingsRow
              title={t('settings.httpCredTestRepo')}
              control={
                <InlineInput
                  value={testRepoPath}
                  onChange={setTestRepoPath}
                  monospace
                  placeholder={t('settings.httpCredTestRepoPlaceholder')}
                  width={230}
                />
              }
            />
          </SettingsSection>

          {autoSwitched && (
            <div className="px-3 py-2 rounded-lg text-[11px] border border-accent/30 bg-accent/10 text-accent">
              {t('settings.httpCredAutoSwitchedNote')}
            </div>
          )}
          {!autoSwitched && host.toLowerCase().includes('github.com') && kind === 'bearer' && (
            <div className="px-3 py-2 rounded-lg text-[11px] border border-amber-500/30 bg-amber-500/10 text-amber-400">
              {t('settings.httpCredGitHubBearerWarn')}
            </div>
          )}

          {testResult && (
            <div
              className={`px-3 py-2 rounded-lg text-[11px] border ${testToneClass}`}
              data-http-credential-test-result={
                testResult.success ? 'ok' : testResult.reachable ? 'reachable' : 'error'
              }
            >
              {testResult.success
                ? t('settings.httpCredTestOk', { ms: testResult.latencyMs ?? 0 })
                : testResult.error
                  ? t('settings.httpCredTestFailed', { error: testResult.error })
                  : t('settings.httpCredTestFailed', { error: `HTTP ${testResult.status ?? '?'}` })}
            </div>
          )}

          {error && (
            <div className="px-3 py-2 rounded-lg text-[11px] border border-error/30 bg-error/10 text-error">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between px-4 py-3 border-t border-border-secondary">
          <button
            type="button"
            disabled={!canTest || testing}
            onClick={handleTest}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs text-text-secondary border border-border-secondary hover:bg-bg-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {testing && <Loader2 size={12} className="animate-spin" />}
            {testing ? t('settings.httpCredTesting') : t('settings.httpCredTestConnection')}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              className="px-3 py-1.5 rounded-lg text-xs text-text-secondary hover:bg-bg-hover transition-colors"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={!canSave || saving}
              onClick={handleSubmit}
              className="px-3 py-1.5 rounded-lg text-xs bg-accent text-white hover:bg-accent/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {t('common.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
