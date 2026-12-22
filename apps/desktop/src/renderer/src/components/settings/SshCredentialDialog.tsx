import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, Loader2, Terminal, Upload, X } from 'lucide-react'
import { useDialogClose } from '@shuvix/chat-ui'
import type {
  SshAuthType,
  SshCredentialAddParams,
  SshCredentialSafe,
  SshCredentialTestResult,
  SshCredentialUpdateParams
} from '@shuvix/chat-protocol/types/sshCredential'
import {
  InlineInput,
  InlineSelect,
  SegmentedControl,
  SettingsRow,
  SettingsSection
} from './SettingsPrimitives'

export type SshCredentialDialogSaveData =
  | { mode: 'add'; params: SshCredentialAddParams }
  | { mode: 'edit'; params: SshCredentialUpdateParams }

interface SshCredentialDialogProps {
  initial: SshCredentialSafe | null
  /** 可选作跳板机的其它已保存主机列表（内部自动排除自身） */
  allHosts: readonly SshCredentialSafe[]
  onSave: (data: SshCredentialDialogSaveData) => Promise<void>
  onClose: () => void
}

/** SSH 托管主机 添加 / 编辑弹窗 */
export function SshCredentialDialog({
  initial,
  allHosts,
  onSave,
  onClose
}: SshCredentialDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const { closing, handleClose } = useDialogClose(onClose)
  const isEdit = !!initial
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [name, setName] = useState(initial?.name ?? '')
  const [host, setHost] = useState(initial?.host ?? '')
  const [port, setPort] = useState(initial ? String(initial.port) : '22')
  const [username, setUsername] = useState(initial?.username ?? '')
  const [authType, setAuthType] = useState<SshAuthType>(initial?.authType ?? 'key')
  const [privateKey, setPrivateKey] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [clearPassphrase, setClearPassphrase] = useState(false)
  const [password, setPassword] = useState('')
  const [jumpHostId, setJumpHostId] = useState<string>(initial?.jumpHostId ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<SshCredentialTestResult | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') handleClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [handleClose])

  const jumpHostOptions = allHosts.filter((item) => item.id !== initial?.id)

  const parsedPort = parseInt(port, 10)
  const portValid = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535

  const hasRequiredSecret =
    authType === 'key'
      ? privateKey.trim().length > 0 || (isEdit && initial.hasPrivateKey)
      : password.length > 0 || (isEdit && initial.hasPassword)

  const canTest = Boolean(host.trim() && username.trim() && portValid && hasRequiredSecret)
  const canSave = Boolean(name.trim() && canTest)

  const handleLoadKeyFile = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setPrivateKey(reader.result)
      }
    }
    reader.readAsText(file)
    e.target.value = ''
  }

  const handleTest = async (): Promise<void> => {
    if (!canTest) return
    setTesting(true)
    setTestResult(null)
    try {
      const result = await window.api.sshCredential.testConnection({
        ...(initial ? { id: initial.id } : {}),
        host: host.trim(),
        port: parsedPort,
        username: username.trim(),
        authType,
        ...(privateKey.trim() ? { privateKey } : {}),
        ...(clearPassphrase ? { clearPassphrase: true } : passphrase ? { passphrase } : {}),
        ...(password ? { password } : {}),
        jumpHostId: jumpHostId || null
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
            host: host.trim(),
            port: parsedPort,
            username: username.trim(),
            authType,
            privateKey,
            passphrase,
            clearPassphrase,
            password,
            jumpHostId: jumpHostId || null,
            description: description.trim()
          }
        })
      } else {
        await onSave({
          mode: 'add',
          params: {
            name: name.trim(),
            host: host.trim(),
            port: parsedPort,
            username: username.trim(),
            authType,
            ...(authType === 'key' ? { privateKey, passphrase } : { password }),
            jumpHostId: jumpHostId || null,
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

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-[1px] ${closing ? 'animate-backdrop-out' : 'animate-backdrop-in'}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
    >
      <div
        className={`w-[460px] max-w-[92vw] max-h-[85vh] rounded-xl bg-bg-secondary border border-border-primary shadow-xl flex flex-col overflow-hidden ${closing ? 'animate-dialog-out' : 'animate-dialog-in'}`}
        data-ssh-credential-dialog
      >
        {/* 头部 */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-border-secondary">
          <div className="flex items-center gap-2">
            <Terminal size={14} className="text-accent" />
            <span className="text-xs font-medium text-text-primary">
              {isEdit ? t('settings.sshEdit') : t('settings.sshAddTitle')}
            </span>
          </div>
          <button
            onClick={handleClose}
            className="p-1 text-text-tertiary hover:text-text-primary transition-colors rounded"
          >
            <X size={14} />
          </button>
        </div>

        {/* 内容 */}
        <div className="flex-1 overflow-y-auto px-4 py-3.5 space-y-3.5">
          <SettingsSection>
            <SettingsRow
              title={t('settings.sshName')}
              control={
                <InlineInput
                  value={name}
                  onChange={setName}
                  placeholder={t('settings.sshNamePlaceholder')}
                  autoFocus={!isEdit}
                />
              }
            />
            <SettingsRow
              title={t('settings.sshHost')}
              control={
                <InlineInput
                  value={host}
                  onChange={setHost}
                  placeholder={t('settings.sshHostPlaceholder')}
                />
              }
            />
            <SettingsRow
              title={t('settings.sshPort')}
              control={
                <InlineInput type="number" min={1} max={65535} value={port} onChange={setPort} />
              }
            />
            <SettingsRow
              title={t('settings.sshUsername')}
              control={
                <InlineInput
                  value={username}
                  onChange={setUsername}
                  placeholder={t('settings.sshUsernamePlaceholder')}
                />
              }
            />
          </SettingsSection>

          <SettingsSection>
            <SettingsRow
              title={t('settings.sshAuthType')}
              control={
                <SegmentedControl<SshAuthType>
                  value={authType}
                  onChange={(next) => {
                    setAuthType(next)
                    setTestResult(null)
                  }}
                  options={[
                    { value: 'key', label: t('settings.sshAuthKey') },
                    { value: 'password', label: t('settings.sshAuthPassword') }
                  ]}
                />
              }
            />
            {authType === 'key' ? (
              <>
                <div className="px-3.5 py-2.5 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-text-primary flex items-center gap-1.5">
                      <KeyRound size={12} className="text-text-tertiary" />
                      {t('settings.sshPrivateKey')}
                    </span>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-accent hover:bg-accent/10 transition-colors"
                    >
                      <Upload size={11} />
                      {t('settings.sshImportKeyFile')}
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="hidden"
                      onChange={handleLoadKeyFile}
                    />
                  </div>
                  <textarea
                    value={privateKey}
                    onChange={(e) => setPrivateKey(e.target.value)}
                    placeholder={
                      isEdit && initial.hasPrivateKey
                        ? t('settings.sshPrivateKeyEditPlaceholder')
                        : t('settings.sshPrivateKeyPlaceholder')
                    }
                    rows={4}
                    spellCheck={false}
                    className="w-full px-2.5 py-1.5 rounded-lg bg-bg-primary border border-border-secondary text-[11px] font-mono text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-accent resize-y"
                  />
                </div>
                <SettingsRow
                  title={t('settings.sshPassphrase')}
                  control={
                    <InlineInput
                      type="password"
                      value={passphrase}
                      onChange={(value) => {
                        setPassphrase(value)
                        if (value) setClearPassphrase(false)
                      }}
                      placeholder={
                        isEdit && initial.hasPassphrase && !clearPassphrase
                          ? t('settings.sshPassphraseEditPlaceholder')
                          : t('settings.sshPassphrasePlaceholder')
                      }
                    />
                  }
                />
                {isEdit && initial.hasPassphrase && (
                  <div className="px-3.5 pb-2.5 flex items-center justify-end">
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={clearPassphrase}
                        onChange={(e) => {
                          setClearPassphrase(e.target.checked)
                          if (e.target.checked) setPassphrase('')
                        }}
                        className="rounded border-border-secondary"
                      />
                      {t('settings.sshClearPassphrase')}
                    </label>
                  </div>
                )}
              </>
            ) : (
              <SettingsRow
                title={t('settings.sshPassword')}
                control={
                  <InlineInput
                    type="password"
                    value={password}
                    onChange={setPassword}
                    placeholder={
                      isEdit && initial.hasPassword
                        ? t('settings.sshPasswordEditPlaceholder')
                        : t('settings.sshPasswordPlaceholder')
                    }
                  />
                }
              />
            )}
          </SettingsSection>

          <SettingsSection>
            <SettingsRow
              title={t('settings.sshJumpHost')}
              control={
                <InlineSelect
                  value={jumpHostId}
                  onChange={setJumpHostId}
                  ariaLabel={t('settings.sshJumpHost')}
                >
                  <option value="">{t('settings.sshJumpHostNone')}</option>
                  {jumpHostOptions.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} ({item.username}@{item.host}:{item.port})
                    </option>
                  ))}
                </InlineSelect>
              }
            />
            <SettingsRow
              title={t('settings.sshDescription')}
              control={
                <InlineInput
                  value={description}
                  onChange={setDescription}
                  placeholder={t('settings.sshDescriptionPlaceholder')}
                />
              }
            />
          </SettingsSection>

          {testResult && (
            <div
              className={`px-3 py-2 rounded-lg text-[11px] border ${
                testResult.success
                  ? 'border-green-500/30 bg-green-500/10 text-green-400'
                  : 'border-error/30 bg-error/10 text-error'
              }`}
              data-ssh-test-result={testResult.success ? 'ok' : 'error'}
            >
              {testResult.success
                ? testResult.latencyMs !== undefined
                  ? t('settings.sshTestSuccess', { ms: testResult.latencyMs })
                  : t('settings.sshTestSuccessNoMs')
                : t('settings.sshTestFailed', { error: testResult.error ?? 'Unknown error' })}
            </div>
          )}

          {error && (
            <div className="px-3 py-2 rounded-lg text-[11px] border border-error/30 bg-error/10 text-error">
              {error}
            </div>
          )}
        </div>

        {/* 底部按钮 */}
        <div className="flex items-center justify-between px-4 py-3 border-t border-border-secondary">
          <button
            type="button"
            disabled={!canTest || testing}
            onClick={handleTest}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs text-text-secondary border border-border-secondary hover:bg-bg-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {testing && <Loader2 size={12} className="animate-spin" />}
            {testing ? t('settings.sshTesting') : t('settings.sshTestConnection')}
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
