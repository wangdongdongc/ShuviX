import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Laptop,
  Loader2,
  Play,
  Plus,
  Square,
  Trash2,
  X
} from 'lucide-react'
import { ExperimentalTag } from '@shuvix/app-shell'
import { useDialogClose } from '@shuvix/chat-ui'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  UNKERNEL_MEMORY_PRESETS,
  type EnvironmentCapabilities,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus,
  type UnkernelEnvConfig,
  type UnkernelMountMode,
  type UnkernelNetworkMode
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { InlineInput, SettingsRow, SettingsSection, Toggle } from './SettingsPrimitives'

/**
 * 实验性运行环境管理面板（设置 → 运行环境）：
 * - 展示内置宿主机（`host`）与用户创建的自定义运行环境（当前支持 Unkernel · Wasm Linux）；
 * - 支持一键切换“新会话默认运行环境”；
 * - 支持创建、展开编辑、删除 Unkernel 环境（资源配额、项目目录 9p 挂载策略、外网策略与宿主机受保护通道能力）。
 */
export function RuntimeEnvSettings(): React.JSX.Element {
  const { t } = useTranslation()
  const [environments, setEnvironments] = useState<RuntimeEnvironment[]>([])
  const [defaultEnvId, setDefaultEnvId] = useState<string>(HOST_ENVIRONMENT_ID)
  const [statuses, setStatuses] = useState<Record<string, RuntimeEnvironmentStatus>>({})
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await window.api.runtimeEnv.list()
      setEnvironments(res.environments)
      setDefaultEnvId(res.defaultEnvironmentId)
      setStatuses(res.statuses ?? {})
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.loadError'))
    }
  }, [t])

  useEffect(() => {
    void load() // eslint-disable-line react-hooks/set-state-in-effect
    const offStatus = window.api.runtimeEnv.onStatus((status) => {
      setStatuses((prev) => ({ ...prev, [status.envId]: status }))
    })
    const offChanged = window.api.runtimeEnv.onChanged?.(() => {
      void load()
    })
    return () => {
      offStatus()
      offChanged?.()
    }
  }, [load])

  const handlePrepare = async (id: string): Promise<void> => {
    setError(null)
    try {
      const st = await window.api.runtimeEnv.prepare(id)
      setStatuses((prev) => ({ ...prev, [id]: st }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleImportImage = async (env: RuntimeEnvironment): Promise<void> => {
    setError(null)
    try {
      const res = await window.api.runtimeEnv.importImage(env.config?.distro)
      if (res.imported) {
        await handlePrepare(env.id)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleStart = async (id: string): Promise<void> => {
    setError(null)
    try {
      const st = await window.api.runtimeEnv.start(id)
      setStatuses((prev) => ({ ...prev, [id]: st }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleStop = async (id: string): Promise<void> => {
    setError(null)
    try {
      const st = await window.api.runtimeEnv.stop(id)
      setStatuses((prev) => ({ ...prev, [id]: st }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleSetDefault = async (id: string): Promise<void> => {
    try {
      const res = await window.api.runtimeEnv.setDefault(id)
      setDefaultEnvId(res.defaultEnvironmentId)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleDelete = async (id: string): Promise<void> => {
    try {
      await window.api.runtimeEnv.delete(id)
      if (expandedId === id) setExpandedId(null)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const hasRemoteBuiltin = environments.some((env) => env.builtin && env.kind === 'remote')
  const canCreate = !hasRemoteBuiltin && typeof window.api?.runtimeEnv?.create === 'function'
  const canUpdate = typeof window.api?.runtimeEnv?.update === 'function'
  const canImportImage =
    !hasRemoteBuiltin && typeof window.api?.runtimeEnv?.importImage === 'function'

  return (
    <div className="h-full overflow-y-auto" data-runtime-env-settings>
      <div className="px-5 py-5 space-y-5">
        {/* 顶部实验说明（无边框浅底） */}
        <div className="rounded-xl bg-bg-tertiary/35 px-4 py-3 text-[12px] leading-relaxed text-text-secondary space-y-1">
          <div className="flex items-center gap-1.5 text-text-primary font-medium">
            <Box size={14} className="text-text-secondary shrink-0" />
            <span>{t('runtimeEnv.title')}</span>
            <ExperimentalTag feature="runtimeEnvironments" />
          </div>
          <p className="text-[11px] text-text-tertiary">{t('runtimeEnv.previewNotice')}</p>
        </div>

        {error && (
          <div className="rounded-xl bg-error/10 px-4 py-2.5 text-[12px] text-error">{error}</div>
        )}

        {/* 运行环境列表 */}
        <SettingsSection
          bare
          title={t('runtimeEnv.listSection')}
          description={t('runtimeEnv.defaultHint')}
          headerAction={
            canCreate ? (
              <button
                type="button"
                onClick={() => setShowCreateDialog(true)}
                data-runtime-env-add
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-accent text-white hover:bg-accent-hover transition-colors"
              >
                <Plus size={12} />
                {t('runtimeEnv.addEnv')}
              </button>
            ) : undefined
          }
        >
          <div className="space-y-2">
            {environments.map((env) => (
              <EnvironmentCard
                key={env.id}
                env={env}
                status={statuses[env.id]}
                isDefault={defaultEnvId === env.id}
                expanded={expandedId === env.id}
                canEdit={!env.builtin && canUpdate}
                canImportImage={canImportImage}
                onToggleExpand={() => setExpandedId(expandedId === env.id ? null : env.id)}
                onSetDefault={() => void handleSetDefault(env.id)}
                onPrepare={() => void handlePrepare(env.id)}
                onImportImage={() => void handleImportImage(env)}
                onStart={() => void handleStart(env.id)}
                onStop={() => void handleStop(env.id)}
                onDelete={() => void handleDelete(env.id)}
                onUpdated={load}
              />
            ))}
          </div>
        </SettingsSection>
      </div>

      {canCreate && showCreateDialog && (
        <CreateRuntimeEnvDialog
          onCreated={async (created) => {
            setShowCreateDialog(false)
            await load()
            setExpandedId(created.id)
          }}
          onClose={() => setShowCreateDialog(false)}
        />
      )}
    </div>
  )
}

function formatEnvSummary(
  env: RuntimeEnvironment,
  t: (key: string, opts?: Record<string, unknown>) => string
): string | undefined {
  if (env.kind === 'remote' && env.remoteConfig) {
    return t('runtimeEnv.remoteDesc', { endpoint: env.remoteConfig.endpoint })
  }
  if (env.kind !== 'unkernel' || !env.config) return undefined
  const mountLabel =
    env.config.mountMode === 'ro' ? t('runtimeEnv.summaryMountRo') : t('runtimeEnv.summaryMountRw')
  const netLabel =
    env.config.networkMode === 'host-proxy'
      ? t('runtimeEnv.summaryNetProxy')
      : t('runtimeEnv.summaryNetNone')
  return `Alpine · ${env.config.memoryMiB} MiB · ${mountLabel} · ${netLabel}`
}

function EnvironmentCard({
  env,
  status,
  isDefault,
  expanded,
  canEdit,
  canImportImage,
  onToggleExpand,
  onSetDefault,
  onPrepare,
  onImportImage,
  onStart,
  onStop,
  onDelete,
  onUpdated
}: {
  env: RuntimeEnvironment
  status?: RuntimeEnvironmentStatus
  isDefault: boolean
  expanded: boolean
  canEdit: boolean
  canImportImage: boolean
  onToggleExpand: () => void
  onSetDefault: () => void
  onPrepare: () => void
  onImportImage: () => void
  onStart: () => void
  onStop: () => void
  onDelete: () => void
  onUpdated: () => Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation()
  const isHost = env.builtin && env.kind === 'host'
  const isRemoteBuiltin = env.builtin && env.kind === 'remote'
  const isBuiltinDefault = isHost || isRemoteBuiltin
  const summary = formatEnvSummary(env, t)
  const readiness = isBuiltinDefault ? 'ready' : (status?.readiness ?? 'ready')
  const isReady = readiness === 'ready'
  const isPreparing = readiness === 'preparing'
  const phase = status?.phase ?? (isHost ? 'running' : 'stopped')
  const isBusy = isPreparing || phase === 'downloading' || phase === 'booting'
  const statusLabel = !isReady
    ? readiness === 'preparing'
      ? t('runtimeEnv.readinessPreparing')
      : readiness === 'error'
        ? t('runtimeEnv.readinessError')
        : t('runtimeEnv.readinessUnprepared')
    : phase === 'running'
      ? t('runtimeEnv.statusRunning')
      : phase === 'downloading'
        ? t('runtimeEnv.statusDownloading')
        : phase === 'booting'
          ? t('runtimeEnv.statusBooting')
          : phase === 'error'
            ? t('runtimeEnv.statusError')
            : t('runtimeEnv.statusStopped')
  const isErrorBadge = readiness === 'error' || (isReady && phase === 'error')

  return (
    <div
      data-runtime-env-card={env.id}
      className={`rounded-xl transition-colors ${
        isDefault ? 'bg-accent/[0.08]' : 'bg-bg-tertiary/35 hover:bg-bg-tertiary/55'
      }`}
    >
      <div
        onClick={canEdit ? onToggleExpand : undefined}
        className={`flex items-center gap-3 px-4 py-3 ${canEdit ? 'cursor-pointer' : ''}`}
      >
        {/* 展开箭头（仅可编辑的自定义环境可展开编辑） */}
        <span className="text-text-tertiary shrink-0 w-4 flex items-center justify-center">
          {isHost ? (
            <Laptop size={14} className="text-text-secondary" />
          ) : !canEdit ? (
            <Box size={14} className="text-text-secondary" />
          ) : expanded ? (
            <ChevronDown size={14} />
          ) : (
            <ChevronRight size={14} />
          )}
        </span>

        {/* 名称与摘要 */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[13px] font-medium text-text-primary truncate">
              {isHost ? t('runtimeEnv.hostName') : env.name}
            </span>
            <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-bg-tertiary/70 text-text-secondary">
              {env.kind === 'host'
                ? t('runtimeEnv.kindHost')
                : env.kind === 'remote'
                  ? t('runtimeEnv.kindRemote')
                  : t('runtimeEnv.kindUnkernel')}
            </span>
            {env.builtin && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-bg-tertiary/60 text-text-tertiary">
                {t('runtimeEnv.builtinBadge')}
              </span>
            )}
            {!isHost && (
              <span
                data-runtime-env-phase={isReady ? phase : readiness}
                className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-md ${
                  isErrorBadge
                    ? 'bg-error/15 text-error'
                    : isReady && phase === 'running'
                      ? 'bg-bg-tertiary/80 text-text-primary'
                      : 'bg-bg-tertiary/50 text-text-tertiary'
                }`}
              >
                {isBusy && <Loader2 size={10} className="animate-spin" />}
                {statusLabel}
              </span>
            )}
            {isDefault && (
              <span
                data-runtime-env-default-badge={env.id}
                className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-accent/15 text-accent"
              >
                <Check size={10} />
                {t('runtimeEnv.defaultBadge')}
              </span>
            )}
          </div>
          <p
            className={`text-[11px] mt-0.5 truncate ${
              isErrorBadge ? 'text-error' : 'text-text-tertiary'
            }`}
          >
            {status?.prepareError
              ? status.prepareError
              : status?.prepareDetail
                ? status.prepareDetail
                : status?.error
                  ? status.error
                  : status?.detail
                    ? status.detail
                    : isHost
                      ? t('runtimeEnv.hostDesc')
                      : summary}
          </p>
        </div>

        {/* 右侧准备/启停与默认切换按钮 */}
        <div className="shrink-0 flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          {!isBuiltinDefault &&
            (!isReady ? (
              readiness === 'error' ? (
                <>
                  <button
                    type="button"
                    data-runtime-env-retry={env.id}
                    onClick={onPrepare}
                    className="px-2.5 py-1 rounded-lg text-[11px] bg-bg-tertiary/60 text-text-secondary hover:bg-bg-tertiary hover:text-text-primary transition-colors"
                  >
                    {t('runtimeEnv.retryPrepare')}
                  </button>
                  {canImportImage && (
                    <button
                      type="button"
                      data-runtime-env-import={env.id}
                      onClick={onImportImage}
                      className="px-2.5 py-1 rounded-lg text-[11px] bg-bg-tertiary/60 text-text-secondary hover:bg-bg-tertiary hover:text-text-primary transition-colors"
                    >
                      {t('runtimeEnv.importImage')}
                    </button>
                  )}
                </>
              ) : readiness === 'unprepared' ? (
                <button
                  type="button"
                  data-runtime-env-prepare={env.id}
                  onClick={onPrepare}
                  className="px-2.5 py-1 rounded-lg text-[11px] bg-bg-tertiary/60 text-text-secondary hover:bg-bg-tertiary hover:text-text-primary transition-colors"
                >
                  {t('runtimeEnv.prepare')}
                </button>
              ) : null
            ) : phase === 'running' || isBusy ? (
              <button
                type="button"
                data-runtime-env-stop={env.id}
                onClick={onStop}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] bg-bg-tertiary/60 text-text-secondary hover:bg-bg-tertiary hover:text-text-primary transition-colors"
              >
                <Square size={10} />
                {t('runtimeEnv.stop')}
              </button>
            ) : (
              <button
                type="button"
                data-runtime-env-start={env.id}
                onClick={onStart}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] bg-bg-tertiary/60 text-text-secondary hover:bg-bg-tertiary hover:text-text-primary transition-colors"
              >
                <Play size={10} />
                {t('runtimeEnv.start')}
              </button>
            ))}
          {!isDefault && isReady && (
            <button
              type="button"
              data-runtime-env-set-default={env.id}
              onClick={onSetDefault}
              className="px-2.5 py-1 rounded-lg text-[11px] bg-bg-tertiary/60 text-text-secondary hover:bg-bg-tertiary hover:text-text-primary transition-colors"
            >
              {t('runtimeEnv.setDefault')}
            </button>
          )}
        </div>
      </div>

      {canEdit && expanded && (
        <EnvironmentEditor env={env} status={status} onDelete={onDelete} onUpdated={onUpdated} />
      )}
    </div>
  )
}

function SegmentedPicker<T extends string | number>({
  options,
  value,
  onChange
}: {
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (next: T) => void
}): React.JSX.Element {
  return (
    <div className="inline-flex flex-wrap items-center rounded-lg bg-bg-tertiary/45 p-0.5 gap-0.5">
      {options.map((opt) => {
        const active = opt.value === value
        return (
          <button
            key={String(opt.value)}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`px-2.5 py-1 rounded-md text-[11px] transition-all ${
              active
                ? 'bg-bg-primary/95 text-text-primary font-medium shadow-xs'
                : 'text-text-secondary hover:text-text-primary'
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

function EnvironmentEditor({
  env,
  status,
  onDelete,
  onUpdated
}: {
  env: RuntimeEnvironment
  status?: RuntimeEnvironmentStatus
  onDelete: () => void
  onUpdated: () => Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation()
  const [name, setName] = useState(env.name)
  const [config, setConfig] = useState<UnkernelEnvConfig>(
    env.config ?? { ...DEFAULT_UNKERNEL_CONFIG }
  )
  const [capabilities, setCapabilities] = useState<EnvironmentCapabilities>({
    ...env.capabilities
  })
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [savedFlag, setSavedFlag] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const prevConfig = env.config ?? DEFAULT_UNKERNEL_CONFIG
  const dirty =
    name.trim() !== env.name ||
    JSON.stringify(config) !== JSON.stringify(prevConfig) ||
    JSON.stringify(capabilities) !== JSON.stringify(env.capabilities)

  const bootConfigChanged =
    config.memoryMiB !== prevConfig.memoryMiB ||
    config.networkMode !== prevConfig.networkMode ||
    config.mountMode !== prevConfig.mountMode ||
    config.distro !== prevConfig.distro
  const willRestart =
    bootConfigChanged &&
    (status?.phase === 'running' || status?.phase === 'booting' || status?.phase === 'downloading')

  const handleSave = async (): Promise<void> => {
    if (!name.trim()) return
    setSaving(true)
    setRestarting(willRestart)
    setError(null)
    try {
      await window.api.runtimeEnv.update({
        id: env.id,
        name: name.trim(),
        config,
        capabilities
      })
      await onUpdated()
      setSavedFlag(true)
      setTimeout(() => setSavedFlag(false), 1800)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    } finally {
      setSaving(false)
      setRestarting(false)
    }
  }

  return (
    <div className="px-4 pb-4 pt-2 space-y-4 border-t border-border-secondary/20">
      {/* 名称 */}
      <div className="space-y-1.5">
        <label className="block text-[11px] font-medium text-text-secondary">
          {t('runtimeEnv.nameLabel')}
        </label>
        <InlineInput
          value={name}
          onChange={setName}
          placeholder={t('runtimeEnv.namePlaceholder')}
        />
      </div>

      {/* 基础镜像与资源配额 */}
      <UnkernelConfigFields config={config} onChange={setConfig} />

      {/* 宿主机受保护通道能力 */}
      <CapabilitiesFields capabilities={capabilities} onChange={setCapabilities} />

      {error && <p className="text-[11px] text-error">{error}</p>}

      {/* 底部操作栏 */}
      <div className="flex items-center justify-between pt-2">
        <div>
          {confirmDelete ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-runtime-env-confirm-delete={env.id}
                onClick={onDelete}
                className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-error text-white hover:bg-error/90 transition-colors"
              >
                {t('runtimeEnv.confirmDelete')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="px-2.5 py-1 rounded-lg text-[11px] bg-bg-tertiary/60 text-text-secondary hover:bg-bg-tertiary transition-colors"
              >
                {t('runtimeEnv.cancel')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-runtime-env-delete={env.id}
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] text-text-tertiary hover:text-error hover:bg-error/10 transition-colors"
            >
              <Trash2 size={12} />
              {t('runtimeEnv.delete')}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {savedFlag && (
            <span className="text-[11px] text-text-tertiary inline-flex items-center gap-1">
              <Check size={12} />
              {t('runtimeEnv.saved')}
            </span>
          )}
          <button
            type="button"
            disabled={!dirty || saving || !name.trim()}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[12px] font-medium bg-accent text-white hover:bg-accent-hover disabled:opacity-40 disabled:pointer-events-none transition-colors"
          >
            {saving && <Loader2 size={12} className="animate-spin" />}
            {saving
              ? restarting
                ? t('runtimeEnv.restarting')
                : t('runtimeEnv.saving')
              : t('runtimeEnv.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

function UnkernelConfigFields({
  config,
  onChange
}: {
  config: UnkernelEnvConfig
  onChange: (next: UnkernelEnvConfig) => void
}): React.JSX.Element {
  const { t } = useTranslation()

  const mountOptions: { value: UnkernelMountMode; label: string }[] = [
    { value: 'rw', label: t('runtimeEnv.mountRw') },
    { value: 'ro', label: t('runtimeEnv.mountRo') }
  ]

  const networkOptions: { value: UnkernelNetworkMode; label: string }[] = [
    { value: 'none', label: t('runtimeEnv.networkNone') },
    { value: 'host-proxy', label: t('runtimeEnv.networkHostProxy') }
  ]

  return (
    <div className="space-y-3">
      {/* 基础镜像 */}
      <div className="rounded-xl bg-bg-primary/50 px-3.5 py-2.5 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[12px] text-text-primary">{t('runtimeEnv.distroLabel')}</div>
          <div className="text-[11px] text-text-tertiary">
            {t('runtimeEnv.distroAutoDownloadHint')}
          </div>
        </div>
        <span className="shrink-0 text-[11px] font-mono px-2 py-0.5 rounded-md bg-bg-tertiary/60 text-text-secondary">
          {t('runtimeEnv.distroAlpine')}
        </span>
      </div>

      {/* 内存上限 */}
      <div className="rounded-xl bg-bg-primary/50 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] text-text-primary">
          <Cpu size={13} className="text-text-tertiary" />
          <span>{t('runtimeEnv.memoryLabel')}</span>
        </div>
        <SegmentedPicker
          options={UNKERNEL_MEMORY_PRESETS.map((mb) => ({
            value: mb,
            label: mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`
          }))}
          value={config.memoryMiB}
          onChange={(memoryMiB) => onChange({ ...config, memoryMiB })}
        />
      </div>

      {/* 项目目录挂载 & 外网策略 */}
      <div className="rounded-xl bg-bg-primary/50 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[12px] text-text-primary">{t('runtimeEnv.mountLabel')}</div>
          <div className="text-[11px] text-text-tertiary">{t('runtimeEnv.mountHint')}</div>
        </div>
        <SegmentedPicker
          options={mountOptions}
          value={config.mountMode}
          onChange={(mountMode) => onChange({ ...config, mountMode })}
        />
      </div>

      <div className="rounded-xl bg-bg-primary/50 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[12px] text-text-primary">{t('runtimeEnv.networkLabel')}</div>
          <div className="text-[11px] text-text-tertiary">{t('runtimeEnv.networkHint')}</div>
        </div>
        <SegmentedPicker
          options={networkOptions}
          value={config.networkMode}
          onChange={(networkMode) => onChange({ ...config, networkMode })}
        />
      </div>
    </div>
  )
}

function CapabilitiesFields({
  capabilities,
  onChange
}: {
  capabilities: EnvironmentCapabilities
  onChange: (next: EnvironmentCapabilities) => void
}): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <div className="space-y-1.5">
      <div className="text-[11px] font-medium text-text-secondary">
        {t('runtimeEnv.capabilitiesLabel')}
      </div>
      <div className="rounded-xl bg-bg-primary/50">
        <SettingsRow
          title={t('runtimeEnv.capMcpViaHost')}
          description={t('runtimeEnv.capMcpViaHostHint')}
          control={
            <Toggle
              on={capabilities.mcpViaHost}
              onClick={() => onChange({ mcpViaHost: !capabilities.mcpViaHost })}
            />
          }
        />
      </div>
    </div>
  )
}

function CreateRuntimeEnvDialog({
  onCreated,
  onClose
}: {
  onCreated: (env: RuntimeEnvironment) => Promise<void>
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { closing, handleClose } = useDialogClose(onClose)
  const [name, setName] = useState('')
  const [config, setConfig] = useState<UnkernelEnvConfig>({ ...DEFAULT_UNKERNEL_CONFIG })
  const [capabilities, setCapabilities] = useState<EnvironmentCapabilities>({
    ...DEFAULT_ENVIRONMENT_CAPABILITIES
  })
  const [setAsDefault, setSetAsDefault] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!name.trim()) return
    setSubmitting(true)
    setError(null)
    try {
      const created = await window.api.runtimeEnv.create({
        name: name.trim(),
        kind: 'unkernel',
        config,
        capabilities,
        setAsDefault
      })
      await onCreated(created)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
      setSubmitting(false)
    }
  }

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-xs p-4 transition-opacity ${
        closing ? 'opacity-0' : 'opacity-100'
      }`}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        data-runtime-env-create-dialog
        className="picker-panel w-full max-w-lg max-h-[85vh] flex flex-col rounded-2xl border border-border-secondary/25 bg-bg-primary/90 backdrop-blur-2xl backdrop-saturate-150 shadow-[0_12px_36px_-10px_rgba(0,0,0,0.2)] overflow-hidden"
      >
        {/* 标题栏 */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border-secondary/20">
          <div className="flex items-center gap-2">
            <span className="text-[14px] font-semibold text-text-primary">
              {t('runtimeEnv.dialogTitle')}
            </span>
            <ExperimentalTag feature="runtimeEnvironments" />
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-tertiary/60 transition-colors"
          >
            <X size={15} />
          </button>
        </div>

        {/* 表单内容 */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* 环境类型（当前选中 Unkernel，预留扩展位） */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-text-secondary">
              {t('runtimeEnv.kindLabel')}
            </div>
            <div className="rounded-xl bg-accent/[0.08] px-3.5 py-2.5 flex items-start gap-2.5">
              <Box size={15} className="text-accent mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-text-primary">
                  {t('runtimeEnv.kindUnkernel')}
                </div>
                <div className="text-[11px] text-text-tertiary mt-0.5">
                  {t('runtimeEnv.kindUnkernelHint')}
                </div>
              </div>
            </div>
          </div>

          {/* 名称 */}
          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-text-secondary">
              {t('runtimeEnv.nameLabel')}
            </label>
            <InlineInput
              autoFocus
              value={name}
              onChange={setName}
              placeholder={t('runtimeEnv.namePlaceholder')}
            />
          </div>

          <UnkernelConfigFields config={config} onChange={setConfig} />
          <CapabilitiesFields capabilities={capabilities} onChange={setCapabilities} />

          {/* 创建后设为默认 */}
          <label className="flex items-center justify-between gap-3 rounded-xl bg-bg-tertiary/35 px-3.5 py-2.5 cursor-pointer">
            <span className="text-[12px] text-text-primary">
              {t('runtimeEnv.setAsDefaultOnCreate')}
            </span>
            <Toggle on={setAsDefault} onClick={() => setSetAsDefault(!setAsDefault)} />
          </label>

          {error && <p className="text-[11px] text-error">{error}</p>}
        </div>

        {/* 底部按钮 */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-border-secondary/20">
          <button
            type="button"
            onClick={handleClose}
            className="px-3.5 py-1.5 rounded-xl text-[12px] bg-bg-tertiary/55 text-text-secondary hover:bg-bg-tertiary/90 transition-colors"
          >
            {t('runtimeEnv.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting || !name.trim()}
            data-runtime-env-submit
            className="px-3.5 py-1.5 rounded-xl text-[12px] font-medium bg-accent text-white hover:bg-accent-hover disabled:opacity-40 disabled:pointer-events-none transition-colors"
          >
            {submitting ? t('runtimeEnv.creating') : t('runtimeEnv.create')}
          </button>
        </div>
      </form>
    </div>
  )
}
