/**
 * 侧栏「资料库 → 环境」面板（RuntimeEnvPanel）：
 *
 * 统一承载所有运行环境（本机 `host`、外部 `shuvix-execd`、自定义 `unkernel` 及后续扩展环境）：
 * - 每个环境为可折叠分组：展示连接/运行状态、默认徽标、启停/准备/新建/配置/删除操作；
 * - 展开环境直接浏览并管理该环境自己的自定义技能（默认 `~/.shuvix/skills`、共用 `~/.claude/skills`
 *   / `~/.agents/skills`、外部目录），点击任意技能直接打开对应环境的 `SKILL.md` 笔记本会话；
 * - 离线/未启动环境绝不隐式冷启动，明确展示状态提示与快捷启动按钮，并允许清理已登记的外部目录。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  BookOpen,
  Box,
  Cpu,
  FolderClosed,
  FolderOpen,
  Laptop,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  X
} from 'lucide-react'
import {
  AnimatedCollapse,
  RowMenuButton,
  SessionGroup,
  useContextMenu,
  useFocusDim,
  type LibraryDrill
} from '@shuvix/app-shell'
import { getChatApi, useAppEvent, useChatStore, useDialogClose } from '@shuvix/chat-ui'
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
import {
  skillDefaultProjectId,
  skillExternalProjectId,
  skillNotebookPath
} from '@shuvix/chat-protocol/skillNotes'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'
import type { EnvSkillsResult, Skill, SkillGroup } from '../../../../main/types/skill'
import { useRuntimeEnvStore } from '../../stores/runtimeEnvStore'
import { ConfirmDialog } from '../common/ConfirmDialog'
import { InlineInput, SettingsRow, Toggle } from '../settings/SettingsPrimitives'
import { SkillDirDialog } from './SkillDirDialog'

export interface RuntimeEnvPanelProps {
  active?: boolean
  onSelectSession: (sessionId: string) => void
  /** 手机资料库两层导航（顶层画导航行，钻入后画完整运行环境面板） */
  drill?: LibraryDrill
}

type ConfirmAction =
  | { kind: 'env'; env: RuntimeEnvironment }
  | { kind: 'skill'; envId: string; name: string }
  | { kind: 'dir'; envId: string; dirName: string }

function dirEntryOf(skill: Skill): string {
  return skill.basePath.split(/[\\/]/).filter(Boolean).pop() ?? skill.name
}

function displayNameOf(skill: Skill): string {
  return skill.name.includes(':') ? skill.name.slice(skill.name.indexOf(':') + 1) : skill.name
}

export function RuntimeEnvPanel({
  active = true,
  onSelectSession,
  drill
}: RuntimeEnvPanelProps): React.JSX.Element | null {
  const effectiveActive = drill ? drill.scope === 'environments' : active
  const { t } = useTranslation()
  const { dim } = useFocusDim()
  const showContextMenu = useContextMenu()

  const environments = useRuntimeEnvStore((s) => s.environments)
  const defaultEnvId = useRuntimeEnvStore((s) => s.defaultEnvironmentId)
  const statuses = useRuntimeEnvStore((s) => s.statuses)
  const refreshEnvs = useRuntimeEnvStore((s) => s.refresh)
  const applyStatus = useRuntimeEnvStore((s) => s.applyStatus)

  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const sessions = useChatStore((s) => s.sessions)

  const activeNote = useMemo(() => {
    if (!activeSessionId) return null
    const session = sessions.find((s) => s.id === activeSessionId)
    if (!session?.projectId || !session.settings?.notebookPath) return null
    return `${session.projectId}:${session.settings.notebookPath}`
  }, [activeSessionId, sessions])

  const [expandedEnvs, setExpandedEnvs] = useState<Set<string>>(
    () => new Set([defaultEnvId || HOST_ENVIRONMENT_ID])
  )
  const expandedEnvsRef = useRef(expandedEnvs)
  expandedEnvsRef.current = expandedEnvs
  /** 已展开「技能」子分组的环境集合（默认收起，与资料库「配置」页的分组保持一致） */
  const [openSkillGroups, setOpenSkillGroups] = useState<Set<string>>(() => new Set())
  const openSkillGroupsRef = useRef(openSkillGroups)
  openSkillGroupsRef.current = openSkillGroups
  const [openDirs, setOpenDirs] = useState<Set<string>>(() => new Set())
  const [skillsByEnv, setSkillsByEnv] = useState<Record<string, EnvSkillsResult>>({})
  const [loadingEnvs, setLoadingEnvs] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState<string | null>(null)

  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [editingEnv, setEditingEnv] = useState<RuntimeEnvironment | null>(null)
  const [inspectingEnv, setInspectingEnv] = useState<RuntimeEnvironment | null>(null)
  const [addingSkillDir, setAddingSkillDir] = useState<{ envId: string; path?: string } | null>(
    null
  )
  const [confirming, setConfirming] = useState<ConfirmAction | null>(null)

  const loadEnvSkills = useCallback(async (envId: string) => {
    const api = window.api?.skill
    if (!api?.listByEnv) return
    setLoadingEnvs((prev) => new Set(prev).add(envId))
    try {
      const res = await api.listByEnv({ envId })
      setSkillsByEnv((prev) => ({ ...prev, [envId]: res }))
    } catch (err) {
      setSkillsByEnv((prev) => ({
        ...prev,
        [envId]: {
          envId,
          state: 'error',
          groups: [],
          error: err instanceof Error ? err.message : String(err)
        }
      }))
    } finally {
      setLoadingEnvs((prev) => {
        const next = new Set(prev)
        next.delete(envId)
        return next
      })
    }
  }, [])

  const refreshExpandedSkills = useCallback(
    (targets: Iterable<string>) => {
      for (const id of targets) {
        void loadEnvSkills(id)
      }
    },
    [loadEnvSkills]
  )

  useEffect(() => {
    if (!effectiveActive) return
    void refreshEnvs()
    refreshExpandedSkills(openSkillGroupsRef.current)
  }, [effectiveActive, refreshEnvs, refreshExpandedSkills])

  useEffect(() => {
    const api = window.api?.runtimeEnv
    if (!api) return
    const offStatus = api.onStatus?.((status) => {
      applyStatus(status)
      if (status.phase === 'running' || status.phase === 'stopped' || status.phase === 'error') {
        if (openSkillGroupsRef.current.has(status.envId)) {
          void loadEnvSkills(status.envId)
        }
      }
    })
    const offChanged = api.onChanged?.(() => {
      void refreshEnvs()
    })
    return () => {
      offStatus?.()
      offChanged?.()
    }
  }, [applyStatus, loadEnvSkills, refreshEnvs])

  useAppEvent(
    'skill.changed',
    useCallback(() => {
      if (!effectiveActive) return
      refreshExpandedSkills(openSkillGroupsRef.current)
    }, [effectiveActive, refreshExpandedSkills])
  )

  useEffect(() => {
    if (!effectiveActive) return
    const onFocus = (): void => {
      refreshExpandedSkills(openSkillGroupsRef.current)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [effectiveActive, refreshExpandedSkills])

  const toggleEnv = (envId: string): void => {
    setExpandedEnvs((prev) => {
      const next = new Set(prev)
      if (next.has(envId)) next.delete(envId)
      else next.add(envId)
      return next
    })
  }

  const toggleSkillsGroup = (envId: string): void => {
    const willOpen = !openSkillGroupsRef.current.has(envId)
    setOpenSkillGroups((prev) => {
      const next = new Set(prev)
      if (next.has(envId)) next.delete(envId)
      else next.add(envId)
      return next
    })
    if (willOpen) {
      void loadEnvSkills(envId)
    }
  }

  const toggleDir = (key: string): void => {
    setOpenDirs((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handleSetDefault = async (id: string): Promise<void> => {
    setError(null)
    try {
      await window.api.runtimeEnv.setDefault(id)
      await refreshEnvs()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handlePrepare = async (id: string): Promise<void> => {
    setError(null)
    try {
      const st = await window.api.runtimeEnv.prepare(id)
      applyStatus(st)
      await refreshEnvs()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleImportImage = async (env: RuntimeEnvironment): Promise<void> => {
    setError(null)
    try {
      const res = await window.api.runtimeEnv.importImage(env.config?.distro)
      if (res.imported) await handlePrepare(env.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleStart = async (id: string): Promise<void> => {
    setError(null)
    try {
      const st = await window.api.runtimeEnv.start(id)
      applyStatus(st)
      void loadEnvSkills(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleStop = async (id: string): Promise<void> => {
    setError(null)
    try {
      const st = await window.api.runtimeEnv.stop(id)
      applyStatus(st)
      void loadEnvSkills(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const handleAddSkillDir = async (env: RuntimeEnvironment): Promise<void> => {
    if (env.kind === 'host' && typeof window.api?.skill?.pickExternalDir === 'function') {
      const picked = await window.api.skill.pickExternalDir()
      if (picked.success && picked.path) {
        setAddingSkillDir({ envId: env.id, path: picked.path })
        return
      }
      if (picked.reason === 'canceled') return
    }
    setAddingSkillDir({ envId: env.id })
  }

  const handleOpenSkillNote = async (envId: string, skill: Skill): Promise<void> => {
    try {
      const session = await window.api.skill.openNote({
        name: skill.name,
        title: displayNameOf(skill),
        envId
      })
      useChatStore.getState().setSessions(await getChatApi().session.list())
      onSelectSession(session.id)
    } catch {
      void loadEnvSkills(envId)
    }
  }

  const handleOpenOrCopyDir = async (env: RuntimeEnvironment, dirPath: string): Promise<void> => {
    if (env.kind === 'host' && typeof window.api?.app?.openFolder === 'function') {
      await window.api.app.openFolder(dirPath)
      return
    }
    try {
      await navigator.clipboard?.writeText(dirPath)
    } catch {
      // ignore clipboard errors in headless environments
    }
  }

  const handleConfirm = async (action: ConfirmAction): Promise<void> => {
    setConfirming(null)
    setError(null)
    try {
      if (action.kind === 'env') {
        await window.api.runtimeEnv.delete(action.env.id)
        setExpandedEnvs((prev) => {
          const next = new Set(prev)
          next.delete(action.env.id)
          return next
        })
        setOpenSkillGroups((prev) => {
          const next = new Set(prev)
          next.delete(action.env.id)
          return next
        })
        await refreshEnvs()
      } else if (action.kind === 'skill') {
        await window.api.skill.deleteDefault({ name: action.name, envId: action.envId })
        void loadEnvSkills(action.envId)
      } else {
        await window.api.skill.removeExternalDir({ name: action.dirName, envId: action.envId })
        void loadEnvSkills(action.envId)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
    }
  }

  const hasRemoteBuiltin = environments.some((env) => env.builtin && env.kind === 'remote')
  const canCreate = !hasRemoteBuiltin && typeof window.api?.runtimeEnv?.create === 'function'
  const canImportImage =
    !hasRemoteBuiltin && typeof window.api?.runtimeEnv?.importImage === 'function'

  const openEnvMenu = (env: RuntimeEnvironment, e: React.MouseEvent): void => {
    const isHost = env.builtin && env.kind === 'host'
    const isBuiltinDefault = isHost || (env.builtin && env.kind === 'remote')
    const status = statuses[env.id]
    const readiness = isBuiltinDefault ? 'ready' : (status?.readiness ?? 'ready')
    const isReady = readiness === 'ready'
    const phase = status?.phase ?? (isHost ? 'running' : 'stopped')
    const isDefault = defaultEnvId === env.id
    const isBusy = readiness === 'preparing' || phase === 'downloading' || phase === 'booting'

    const items: ContextMenuItem[] = []
    if (!isDefault && isReady) {
      items.push({ id: 'set-default', label: t('runtimeEnv.setDefault') })
    }
    if (!isBuiltinDefault) {
      if (!isReady) {
        items.push({
          id: 'prepare',
          label: readiness === 'error' ? t('runtimeEnv.retryPrepare') : t('runtimeEnv.prepare')
        })
        if (canImportImage && readiness === 'error') {
          items.push({ id: 'import-image', label: t('runtimeEnv.importImage') })
        }
      } else if (phase === 'running' || isBusy) {
        items.push({ id: 'stop', label: t('runtimeEnv.stop') })
      } else {
        items.push({ id: 'start', label: t('runtimeEnv.start') })
      }
    }
    if (items.length > 0) items.push({ type: 'separator' })
    if (!env.builtin) {
      items.push({ id: 'configure', label: t('runtimeEnv.configureEnv') })
      items.push({ id: 'delete', label: t('runtimeEnv.delete') })
    } else {
      items.push({ id: 'details', label: t('runtimeEnv.envInfo') })
    }

    void showContextMenu(e, items, (action) => {
      if (action === 'set-default') void handleSetDefault(env.id)
      if (action === 'prepare') void handlePrepare(env.id)
      if (action === 'import-image') void handleImportImage(env)
      if (action === 'start') void handleStart(env.id)
      if (action === 'stop') void handleStop(env.id)
      if (action === 'configure') setEditingEnv(env)
      if (action === 'details') {
        setInspectingEnv(env)
        if (!skillsByEnv[env.id]) void loadEnvSkills(env.id)
      }
      if (action === 'delete') setConfirming({ kind: 'env', env })
    })
  }

  const openSkillsGroupMenu = (env: RuntimeEnvironment, e: React.MouseEvent): void => {
    const isHost = env.builtin && env.kind === 'host'
    const isBuiltinDefault = isHost || (env.builtin && env.kind === 'remote')
    const status = statuses[env.id]
    const readiness = isBuiltinDefault ? 'ready' : (status?.readiness ?? 'ready')
    const isReady = readiness === 'ready'
    const phase = status?.phase ?? (isHost ? 'running' : 'stopped')
    const envSkills = skillsByEnv[env.id]
    const defaultGroup = envSkills?.groups.find((g) => g.isDefault)
    const isOnline = isReady && (isBuiltinDefault || phase === 'running')

    const items: ContextMenuItem[] = []
    if (isOnline) {
      items.push({ id: 'add-skill-dir', label: t('runtimeEnv.addSkillDir') })
      if (defaultGroup) {
        items.push({
          id: 'open-default-dir',
          label: env.kind === 'host' ? t('settings.skillOpenDir') : t('runtimeEnv.copyPath')
        })
        items.push({
          id: 'toggle-default-skills',
          label: defaultGroup.isEnabled
            ? t('settings.skillDefaultDisable')
            : t('settings.skillDefaultEnable')
        })
      }
      items.push({ type: 'separator' })
    }
    items.push({ id: 'refresh-skills', label: t('panel.filesRefresh') })

    void showContextMenu(e, items, (action) => {
      if (action === 'add-skill-dir') void handleAddSkillDir(env)
      if (action === 'open-default-dir' && defaultGroup)
        void handleOpenOrCopyDir(env, defaultGroup.dirPath)
      if (action === 'toggle-default-skills' && defaultGroup) {
        void window.api.skill.setGroupEnabled({
          dirName: defaultGroup.dirName,
          isEnabled: !defaultGroup.isEnabled,
          envId: env.id
        })
      }
      if (action === 'refresh-skills') void loadEnvSkills(env.id)
    })
  }

  const openFolderMenu = (
    env: RuntimeEnvironment,
    group: SkillGroup,
    e: React.MouseEvent
  ): void => {
    const items: ContextMenuItem[] = [
      { id: 'toggle', label: group.isEnabled ? t('common.disable') : t('common.enable') },
      {
        id: 'open-or-copy',
        label: env.kind === 'host' ? t('settings.skillOpenDir') : t('runtimeEnv.copyPath')
      },
      ...(group.isShared
        ? []
        : [{ type: 'separator' as const }, { id: 'remove', label: t('settings.skillDirRemove') }])
    ]
    void showContextMenu(e, items, (action) => {
      if (action === 'toggle') {
        void window.api.skill.setGroupEnabled({
          dirName: group.dirName,
          isEnabled: !group.isEnabled,
          envId: env.id
        })
      }
      if (action === 'open-or-copy') void handleOpenOrCopyDir(env, group.dirPath)
      if (action === 'remove') {
        setConfirming({ kind: 'dir', envId: env.id, dirName: group.dirName })
      }
    })
  }

  const openSkillMenu = (
    envId: string,
    group: SkillGroup,
    skill: Skill,
    e: React.MouseEvent
  ): void => {
    const items: ContextMenuItem[] = [
      { id: 'toggle', label: skill.isEnabled ? t('common.disable') : t('common.enable') },
      ...(group.isDefault
        ? [{ type: 'separator' as const }, { id: 'delete', label: t('common.delete') }]
        : [])
    ]
    void showContextMenu(e, items, (action) => {
      if (action === 'toggle') {
        void window.api.skill.update({
          name: skill.name,
          isEnabled: !skill.isEnabled,
          envId
        })
      }
      if (action === 'delete') setConfirming({ kind: 'skill', envId, name: skill.name })
    })
  }

  const carrierIdOf = (envId: string, group: SkillGroup): string =>
    group.isDefault ? skillDefaultProjectId(envId) : skillExternalProjectId(group.dirName, envId)

  const renderSkillRow = (
    envId: string,
    group: SkillGroup,
    skill: Skill,
    indented: boolean
  ): React.JSX.Element => {
    const off = !skill.isEnabled || !group.isEnabled
    const entry = dirEntryOf(skill)
    const isActive = activeNote === `${carrierIdOf(envId, group)}:${skillNotebookPath(entry)}`
    return (
      <div
        key={`${envId}:${skill.name}`}
        data-env-skill-row={`${envId}:${skill.name}`}
        {...(off ? { 'data-skill-off': '' } : {})}
        onClick={() => void handleOpenSkillNote(envId, skill)}
        onContextMenu={(e) => openSkillMenu(envId, group, skill, e)}
        title={skill.description || skill.basePath}
        className={`group relative sb-row ${indented ? 'sb-depth-2' : 'sb-depth-1'} cursor-pointer transition-opacity duration-200 ${
          isActive
            ? 'bg-bg-active/80 text-text-primary'
            : `text-text-primary hover:bg-bg-hover/60 ${dim ? 'opacity-40 hover:opacity-100' : ''}`
        }`}
      >
        <BookOpen
          className={`sb-icon ${isActive ? 'text-accent' : 'text-text-tertiary'} ${off ? 'opacity-40' : ''}`}
        />
        <span
          className={`flex-1 min-w-0 truncate group-hover:pr-5 ${off ? 'line-through opacity-60' : ''}`}
        >
          {displayNameOf(skill)}
        </span>
        <RowMenuButton
          className="absolute right-1.5 opacity-0 group-hover:opacity-100"
          onOpen={(e) => openSkillMenu(envId, group, skill, e)}
        />
      </div>
    )
  }

  if (drill) {
    if (drill.scope === null) {
      return (
        <SessionGroup
          variant="environments"
          label={t('runtimeEnv.title')}
          nav={{
            key: 'environments',
            count: environments.length,
            onOpen: () => drill.onOpen('environments', t('runtimeEnv.title'))
          }}
        >
          {null}
        </SessionGroup>
      )
    }
    if (drill.scope !== 'environments') return null
  }

  return (
    <div
      data-runtime-env-panel=""
      className="flex h-full flex-col overflow-y-auto no-scrollbar px-2.5 pb-3"
      style={{ paddingTop: 'var(--sb-section-space)' }}
    >
      {/* 顶部栏：环境标题 + 新建环境按钮 */}
      <div className="flex items-center justify-between px-1.5 pb-1.5">
        <span className="text-[11px] font-medium uppercase tracking-wide text-text-tertiary">
          {t('runtimeEnv.title')}
        </span>
        {canCreate && (
          <button
            type="button"
            data-runtime-env-add=""
            onClick={() => setShowCreateDialog(true)}
            title={t('runtimeEnv.addEnv')}
            aria-label={t('runtimeEnv.addEnv')}
            className="flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-text-tertiary hover:bg-bg-hover hover:text-text-primary transition-colors"
          >
            <Plus size={12} />
            <span>{t('runtimeEnv.addEnv')}</span>
          </button>
        )}
      </div>

      {error && (
        <div className="mb-2 rounded-lg bg-error/10 px-2.5 py-1.5 text-[11px] text-error">
          {error}
        </div>
      )}

      <div className="space-y-1">
        {environments.map((env) => {
          const isHost = env.builtin && env.kind === 'host'
          const isBuiltinDefault = isHost || (env.builtin && env.kind === 'remote')
          const status = statuses[env.id]
          const readiness = isBuiltinDefault ? 'ready' : (status?.readiness ?? 'ready')
          const isReady = readiness === 'ready'
          const phase = status?.phase ?? (isHost ? 'running' : 'stopped')
          const isBusy = readiness === 'preparing' || phase === 'downloading' || phase === 'booting'
          const isError = readiness === 'error' || (isReady && phase === 'error')
          const isRunning = isReady && phase === 'running'
          const isDefault = defaultEnvId === env.id
          const expanded = expandedEnvs.has(env.id)
          const skillsOpen = openSkillGroups.has(env.id)
          const envSkills = skillsByEnv[env.id]
          const isLoading = loadingEnvs.has(env.id)

          const folderGroups = (envSkills?.groups ?? []).filter((g) => !g.isDefault)
          const defaultGroup = envSkills?.groups.find((g) => g.isDefault)
          const hasAnySkillOrDir = folderGroups.length > 0 || (defaultGroup?.skills.length ?? 0) > 0

          return (
            <div key={env.id} data-runtime-env-card={env.id}>
              {/* 环境头行（与「配置」页 SessionGroup 同形：无额外折叠箭头，展开态图标着重点色） */}
              <div
                data-runtime-env-row={env.id}
                onClick={() => toggleEnv(env.id)}
                onContextMenu={(e) => openEnvMenu(env, e)}
                className={`group relative sb-row cursor-pointer transition-colors ${
                  expanded
                    ? 'text-text-primary font-medium'
                    : 'text-text-secondary hover:text-text-primary hover:bg-bg-hover/60'
                }`}
              >
                <span
                  className={`sb-icon transition-colors ${
                    expanded
                      ? 'text-accent'
                      : 'text-text-tertiary/85 group-hover:text-text-secondary'
                  }`}
                >
                  {env.kind === 'host' ? (
                    <Laptop className="sb-icon" />
                  ) : env.kind === 'remote' ? (
                    <Server className="sb-icon" />
                  ) : (
                    <Box className="sb-icon" />
                  )}
                </span>
                <span className="flex-1 min-w-0 truncate">
                  {isHost ? t('runtimeEnv.hostName') : env.name}
                </span>
                <span className="flex items-center gap-1 shrink-0 group-hover:invisible">
                  {isDefault && (
                    <span
                      data-runtime-env-default-badge={env.id}
                      className="rounded px-1 py-0.5 text-[10px] font-medium bg-accent/15 text-accent leading-none"
                    >
                      {t('runtimeEnv.defaultBadge')}
                    </span>
                  )}
                  <span
                    data-runtime-env-phase={isReady ? phase : readiness}
                    title={
                      isRunning
                        ? t('runtimeEnv.statusRunning')
                        : isBusy
                          ? t('runtimeEnv.statusBooting')
                          : isError
                            ? t('runtimeEnv.statusError')
                            : t('runtimeEnv.statusStopped')
                    }
                    className={`h-1.5 w-1.5 rounded-full ${
                      isError
                        ? 'bg-error'
                        : isRunning
                          ? 'bg-emerald-400'
                          : isBusy
                            ? 'bg-amber-400 animate-pulse'
                            : 'bg-text-tertiary/40'
                    }`}
                  />
                </span>
                <RowMenuButton
                  className={`absolute right-1 ${
                    expanded
                      ? 'opacity-45 group-hover:opacity-100'
                      : 'opacity-0 group-hover:opacity-100'
                  }`}
                  onOpen={(e) => openEnvMenu(env, e)}
                />
              </div>

              {/* 展开内容（sb-body 基准内缩 1 级）：环境状态操作 + 「技能」可折叠集合 */}
              <AnimatedCollapse open={expanded}>
                <div className="sb-body pb-1">
                  {(status?.prepareError || status?.error || status?.prepareDetail) && (
                    <div
                      className={`sb-hint truncate ${isError ? 'text-error' : 'text-text-tertiary'}`}
                    >
                      {status.prepareError || status.error || status.prepareDetail}
                    </div>
                  )}

                  {/* 非内置且未运行/未就绪环境：直接呈现离线状态与启停/准备入口，不隐式冷启 */}
                  {!isBuiltinDefault && (!isReady || !isRunning) && (
                    <div className="sb-hint space-y-1.5">
                      <p className="text-[11px] text-text-tertiary">
                        {t('runtimeEnv.skillsOfflineHint')}
                      </p>
                      <div className="flex items-center gap-1.5">
                        {!isReady ? (
                          <button
                            type="button"
                            data-runtime-env-prepare={env.id}
                            onClick={() => void handlePrepare(env.id)}
                            className="inline-flex items-center gap-1 rounded-md bg-bg-tertiary/70 px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
                          >
                            {readiness === 'error'
                              ? t('runtimeEnv.retryPrepare')
                              : t('runtimeEnv.prepare')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-runtime-env-start={env.id}
                            onClick={() => void handleStart(env.id)}
                            className="inline-flex items-center gap-1 rounded-md bg-bg-tertiary/70 px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
                          >
                            <Play size={10} />
                            <span>{t('runtimeEnv.start')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* 「技能」子集合分组（与「配置」页的 SkillGroup 同形） */}
                  <div
                    data-env-skills-group={env.id}
                    onClick={() => toggleSkillsGroup(env.id)}
                    onContextMenu={(e) => openSkillsGroupMenu(env, e)}
                    className={`group relative sb-row cursor-pointer transition-colors ${
                      skillsOpen
                        ? 'text-text-primary font-medium'
                        : 'text-text-secondary hover:text-text-primary hover:bg-bg-hover/60'
                    }`}
                  >
                    <BookOpen
                      className={`sb-icon transition-colors ${
                        skillsOpen
                          ? 'text-accent'
                          : 'text-text-tertiary/85 group-hover:text-text-secondary'
                      }`}
                    />
                    <span className="flex-1 min-w-0 truncate">{t('sidebar.skillsGroup')}</span>
                    <RowMenuButton
                      className={`absolute right-1 ${
                        skillsOpen
                          ? 'opacity-45 group-hover:opacity-100'
                          : 'opacity-0 group-hover:opacity-100'
                      }`}
                      onOpen={(e) => openSkillsGroupMenu(env, e)}
                    />
                  </div>

                  <AnimatedCollapse open={skillsOpen}>
                    {isLoading && !envSkills ? (
                      <div className="sb-hint sb-depth-1 flex items-center gap-1.5">
                        <Loader2 size={11} className="animate-spin" />
                        <span>{t('web.pickFolderLoading')}</span>
                      </div>
                    ) : envSkills?.state === 'offline' ? (
                      <div className="space-y-0.5">
                        {folderGroups.length === 0 ? (
                          <div className="sb-hint sb-depth-1">
                            {t('runtimeEnv.skillsOfflineHint')}
                          </div>
                        ) : (
                          /* 离线时仍列出已登记的外部目录，方便清理 */
                          folderGroups.map((group) => (
                            <div
                              key={`${env.id}:${group.dirName}`}
                              data-env-skill-folder={`${env.id}:${group.dirName}`}
                              onContextMenu={(e) => openFolderMenu(env, group, e)}
                              title={group.dirPath}
                              className="group relative sb-row sb-depth-1 cursor-default text-text-tertiary"
                            >
                              <FolderClosed className="sb-icon opacity-50" />
                              <span className="flex-1 min-w-0 truncate opacity-60">
                                {group.label ?? group.dirName}
                              </span>
                              <RowMenuButton
                                className="absolute right-1.5 opacity-0 group-hover:opacity-100"
                                onOpen={(e) => openFolderMenu(env, group, e)}
                              />
                            </div>
                          ))
                        )}
                      </div>
                    ) : envSkills?.state === 'error' ? (
                      <div className="sb-hint sb-depth-1 space-y-1.5">
                        <p className="text-[11px] text-error">
                          {envSkills.error || t('runtimeEnv.skillsErrorHint')}
                        </p>
                        <button
                          type="button"
                          onClick={() => void loadEnvSkills(env.id)}
                          className="inline-flex items-center gap-1 rounded-md bg-bg-tertiary/70 px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
                        >
                          <RefreshCw size={10} />
                          <span>{t('runtimeEnv.retryPrepare')}</span>
                        </button>
                      </div>
                    ) : envSkills ? (
                      !hasAnySkillOrDir ? (
                        <div className="sb-hint sb-depth-1">{t('runtimeEnv.skillsEmpty')}</div>
                      ) : (
                        <>
                          {folderGroups.map((group) => {
                            const dirKey = `${env.id}:${group.dirName}`
                            const open = openDirs.has(dirKey)
                            return (
                              <div key={dirKey}>
                                <div
                                  data-env-skill-folder={dirKey}
                                  {...(group.isEnabled ? {} : { 'data-skill-off': '' })}
                                  onClick={() => toggleDir(dirKey)}
                                  onContextMenu={(e) => openFolderMenu(env, group, e)}
                                  title={group.dirPath}
                                  className="group relative sb-row sb-depth-1 cursor-pointer text-text-primary hover:bg-bg-hover/60"
                                >
                                  <span
                                    className={`sb-icon text-text-tertiary ${group.isEnabled ? '' : 'opacity-40'}`}
                                  >
                                    {open ? (
                                      <FolderOpen className="sb-icon" />
                                    ) : (
                                      <FolderClosed className="sb-icon" />
                                    )}
                                  </span>
                                  <span
                                    className={`flex-1 min-w-0 truncate group-hover:pr-5 ${group.isEnabled ? '' : 'line-through opacity-60'}`}
                                  >
                                    {group.label ?? group.dirName}
                                  </span>
                                  <RowMenuButton
                                    className="absolute right-1.5 opacity-0 group-hover:opacity-100"
                                    onOpen={(e) => openFolderMenu(env, group, e)}
                                  />
                                </div>
                                <AnimatedCollapse open={open}>
                                  {group.skills.length === 0 ? (
                                    <div className="sb-hint sb-depth-2">
                                      {t('settings.skillEmpty')}
                                    </div>
                                  ) : (
                                    group.skills.map((skill) =>
                                      renderSkillRow(env.id, group, skill, true)
                                    )
                                  )}
                                </AnimatedCollapse>
                              </div>
                            )
                          })}
                          {defaultGroup?.skills.map((skill) =>
                            renderSkillRow(env.id, defaultGroup, skill, false)
                          )}
                        </>
                      )
                    ) : null}
                  </AnimatedCollapse>
                </div>
              </AnimatedCollapse>
            </div>
          )
        })}
      </div>

      {/* 对话框集合 */}
      {canCreate && showCreateDialog && (
        <CreateRuntimeEnvDialog
          onCreated={async (created) => {
            setShowCreateDialog(false)
            await refreshEnvs()
            setExpandedEnvs((prev) => new Set(prev).add(created.id))
          }}
          onClose={() => setShowCreateDialog(false)}
        />
      )}

      {editingEnv && (
        <EditRuntimeEnvDialog
          env={editingEnv}
          status={statuses[editingEnv.id]}
          onSaved={async () => {
            setEditingEnv(null)
            await refreshEnvs()
          }}
          onDelete={() => {
            const target = editingEnv
            setEditingEnv(null)
            setConfirming({ kind: 'env', env: target })
          }}
          onClose={() => setEditingEnv(null)}
        />
      )}

      {inspectingEnv && (
        <EnvDetailsDialog
          env={inspectingEnv}
          defaultSkillsDir={skillsByEnv[inspectingEnv.id]?.defaultDir}
          onClose={() => setInspectingEnv(null)}
        />
      )}

      {addingSkillDir && (
        <SkillDirDialog
          path={addingSkillDir.path}
          onSubmit={async (name, path) => {
            const r = await window.api.skill.addExternalDir({
              name,
              path,
              envId: addingSkillDir.envId
            })
            if (r.success) {
              void loadEnvSkills(addingSkillDir.envId)
              return null
            }
            return r.reason ?? 'Failed to add directory'
          }}
          onClose={() => setAddingSkillDir(null)}
        />
      )}

      {confirming && (
        <ConfirmDialog
          title={
            confirming.kind === 'env'
              ? t('runtimeEnv.delete')
              : confirming.kind === 'skill'
                ? t('settings.skillDeleteConfirm', { name: confirming.name })
                : t('settings.skillDirRemoveConfirm', { name: confirming.dirName })
          }
          description={confirming.kind === 'env' ? t('runtimeEnv.deleteHint') : undefined}
          confirmText={
            confirming.kind === 'dir' ? t('settings.skillDirRemove') : t('common.delete')
          }
          cancelText={t('common.cancel')}
          onConfirm={() => void handleConfirm(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </div>
  )
}

// ─── 环境配置表单与弹窗（无 ExperimentalTag） ──────────────────────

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
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border-secondary/20">
          <span className="text-[14px] font-semibold text-text-primary">
            {t('runtimeEnv.dialogTitle')}
          </span>
          <button
            type="button"
            onClick={handleClose}
            className="p-1 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-tertiary/60 transition-colors"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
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

          <UnkernelConfigFields config={config} onChange={setConfig} />
          <CapabilitiesFields capabilities={capabilities} onChange={setCapabilities} />

          <div className="rounded-xl bg-bg-primary/50">
            <SettingsRow
              title={t('runtimeEnv.setAsDefaultOnCreate')}
              control={<Toggle on={setAsDefault} onClick={() => setSetAsDefault(!setAsDefault)} />}
            />
          </div>

          {error && <p className="text-[11px] text-error">{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-border-secondary/20">
          <button
            type="button"
            onClick={handleClose}
            className="px-3 py-1.5 rounded-xl text-[12px] text-text-secondary hover:bg-bg-tertiary/60 transition-colors"
          >
            {t('runtimeEnv.cancel')}
          </button>
          <button
            type="submit"
            disabled={!name.trim() || submitting}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-[12px] font-medium bg-accent text-white hover:bg-accent-hover disabled:opacity-40 disabled:pointer-events-none transition-colors"
          >
            {submitting && <Loader2 size={12} className="animate-spin" />}
            {submitting ? t('runtimeEnv.creating') : t('runtimeEnv.create')}
          </button>
        </div>
      </form>
    </div>
  )
}

function EditRuntimeEnvDialog({
  env,
  status,
  onSaved,
  onDelete,
  onClose
}: {
  env: RuntimeEnvironment
  status?: RuntimeEnvironmentStatus
  onSaved: () => Promise<void>
  onDelete: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { closing, handleClose } = useDialogClose(onClose)
  const [name, setName] = useState(env.name)
  const [config, setConfig] = useState<UnkernelEnvConfig>(
    env.config ?? { ...DEFAULT_UNKERNEL_CONFIG }
  )
  const [capabilities, setCapabilities] = useState<EnvironmentCapabilities>({ ...env.capabilities })
  const [saving, setSaving] = useState(false)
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
    setError(null)
    try {
      await window.api.runtimeEnv.update({
        id: env.id,
        name: name.trim(),
        config,
        capabilities
      })
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('runtimeEnv.saveError'))
      setSaving(false)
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
      <div
        data-runtime-env-edit-dialog
        className="picker-panel w-full max-w-lg max-h-[85vh] flex flex-col rounded-2xl border border-border-secondary/25 bg-bg-primary/90 backdrop-blur-2xl backdrop-saturate-150 shadow-[0_12px_36px_-10px_rgba(0,0,0,0.2)] overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border-secondary/20">
          <span className="text-[14px] font-semibold text-text-primary">
            {t('runtimeEnv.editDialogTitle')}
          </span>
          <button
            type="button"
            onClick={handleClose}
            className="p-1 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-tertiary/60 transition-colors"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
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
          <UnkernelConfigFields config={config} onChange={setConfig} />
          <CapabilitiesFields capabilities={capabilities} onChange={setCapabilities} />
          {error && <p className="text-[11px] text-error">{error}</p>}
        </div>

        <div className="flex items-center justify-between px-5 py-3 border-t border-border-secondary/20">
          <button
            type="button"
            data-runtime-env-delete={env.id}
            onClick={onDelete}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] text-text-tertiary hover:text-error hover:bg-error/10 transition-colors"
          >
            <Trash2 size={12} />
            {t('runtimeEnv.delete')}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              className="px-3 py-1.5 rounded-xl text-[12px] text-text-secondary hover:bg-bg-tertiary/60 transition-colors"
            >
              {t('runtimeEnv.cancel')}
            </button>
            <button
              type="button"
              disabled={!dirty || saving || !name.trim()}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-[12px] font-medium bg-accent text-white hover:bg-accent-hover disabled:opacity-40 disabled:pointer-events-none transition-colors"
            >
              {saving && <Loader2 size={12} className="animate-spin" />}
              {saving
                ? willRestart
                  ? t('runtimeEnv.restarting')
                  : t('runtimeEnv.saving')
                : t('runtimeEnv.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function EnvDetailsDialog({
  env,
  defaultSkillsDir,
  onClose
}: {
  env: RuntimeEnvironment
  defaultSkillsDir?: string
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { closing, handleClose } = useDialogClose(onClose)
  const isHost = env.kind === 'host'
  const isolated = env.isolated ?? env.remoteConfig?.isolated ?? false

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-xs p-4 transition-opacity ${
        closing ? 'opacity-0' : 'opacity-100'
      }`}
    >
      <div
        data-runtime-env-details-dialog
        className="picker-panel w-full max-w-md rounded-2xl border border-border-secondary/25 bg-bg-primary/95 shadow-xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border-secondary/20">
          <div className="flex items-center gap-2 min-w-0">
            {isHost ? <Laptop size={15} /> : <Server size={15} />}
            <span className="text-[14px] font-semibold text-text-primary truncate">
              {isHost ? t('runtimeEnv.hostName') : env.name}
            </span>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-tertiary/60 transition-colors"
          >
            <X size={15} />
          </button>
        </div>

        <div className="px-5 py-4 space-y-2.5 text-[12px]">
          <div className="flex justify-between gap-3">
            <span className="text-text-tertiary">{t('runtimeEnv.kindLabel')}</span>
            <span className="text-text-primary">
              {isHost ? t('runtimeEnv.kindHost') : t('runtimeEnv.kindRemote')}
            </span>
          </div>
          {env.remoteConfig?.endpoint && (
            <div className="flex justify-between gap-3">
              <span className="text-text-tertiary">{t('runtimeEnv.endpointLabel')}</span>
              <span className="font-mono text-[11px] text-text-primary truncate">
                {env.remoteConfig.endpoint}
              </span>
            </div>
          )}
          {env.remoteConfig?.authMode && (
            <div className="flex justify-between gap-3">
              <span className="text-text-tertiary">{t('runtimeEnv.authModeLabel')}</span>
              <span className="font-mono text-[11px] text-text-primary uppercase">
                {env.remoteConfig.authMode}
              </span>
            </div>
          )}
          <div className="flex justify-between gap-3">
            <span className="text-text-tertiary">{t('runtimeEnv.isolationLabel')}</span>
            <span className="text-text-primary">
              {isolated ? t('runtimeEnv.isolatedYes') : t('runtimeEnv.isolatedNo')}
            </span>
          </div>
          {env.remoteConfig?.workspaceRoot && (
            <div className="flex justify-between gap-3">
              <span className="text-text-tertiary">{t('runtimeEnv.workspaceRootLabel')}</span>
              <span className="font-mono text-[11px] text-text-primary truncate">
                {env.remoteConfig.workspaceRoot}
              </span>
            </div>
          )}
          {defaultSkillsDir && (
            <div className="flex justify-between gap-3">
              <span className="text-text-tertiary">{t('runtimeEnv.skillsSection')}</span>
              <span
                className="font-mono text-[11px] text-text-primary truncate"
                title={defaultSkillsDir}
              >
                {defaultSkillsDir}
              </span>
            </div>
          )}
        </div>

        <div className="flex justify-end px-5 py-3 border-t border-border-secondary/20">
          <button
            type="button"
            onClick={handleClose}
            className="px-3 py-1.5 rounded-xl text-[12px] text-text-secondary hover:bg-bg-tertiary/60 transition-colors"
          >
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>
  )
}
