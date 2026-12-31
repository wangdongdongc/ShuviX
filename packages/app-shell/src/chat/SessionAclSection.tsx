/**
 * 会话权限表卡（「文件访问」）—— 这条会话的智能体免询问读写哪些路径，一条一行（形状与规则见
 * chat-protocol 的 sessionAcl.ts）。桌面与手机共用同一个组件。会话种类的行（它免询问查看 / 对话的别的会话）
 * 另起一卡「会话访问」，有行才出现 —— 那些行只来自询问卡片上的「允许并记住」，可以在查看与对话之间切换、删掉。
 * 组件种类的行（它免询问只读 / 读写的组件）同样另起一卡「组件访问」：来自「允许并记住」或会话自己建了那个组件；
 * 读写行派生出的组件源码资源行（widgetDir，target 为 shuvix://widget/<id>）摆在「文件访问」里。
 *
 * 行的排法：工作目录、笔记本文档、bot 文件、你授予的、widget 目录在前，总是摆出来；知识库、技能目录与会话自己的目录
 * （临时目录、产物、工具结果）来自会话设置、用户不用管，收在「显示另外 N 项」后面。
 *
 * 能做的事跟着行的来源走（canChangeAclAccess / canRemoveAclEntry）：工作目录、笔记本文档、bot 文件、授予的行能在
 * 只读 / 读写之间切换；授予的行能删；其余派生行只读地摆着，悬停说它跟着会话设置走。底部「添加路径」手动
 * 授予一条（来源 user），桌面上还能用文件夹选择框。
 *
 * 数据现取（`session.listAcl` —— 主进程先按此刻的设置对账再回），`session.configChanged` 时重取。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Bot,
  FileText,
  FolderOpen,
  HardDrive,
  KeyRound,
  LayoutGrid,
  Library,
  MessagesSquare,
  Plus,
  Sparkles,
  Wrench,
  X
} from 'lucide-react'
import { getChatApi, getHostApi, useAppEvent } from '@shuvix/chat-ui'
import { KNOWLEDGE_BUILTIN_BASE } from '@shuvix/chat-protocol/knowledge'
import {
  canChangeAclAccess,
  canRemoveAclEntry,
  type AclEntry,
  type AclSource,
  type PathAccess
} from '@shuvix/chat-protocol/sessionAcl'
import { SegmentedControl, SettingsSection } from '../settings/SettingsPrimitives'

/** 摆在前面、总是可见的来源 */
const PROMINENT: readonly AclSource[] = [
  'workdir',
  'document',
  'bot',
  'user',
  'widget',
  'widgetDir'
]

/** 界面上的顺序 */
const SOURCE_ORDER: readonly AclSource[] = [
  'workdir',
  'document',
  'bot',
  'user',
  'widget',
  'widgetDir',
  'knowledge',
  'skill',
  'system'
]

const SOURCE_ICONS: Record<AclSource, typeof FolderOpen> = {
  workdir: FolderOpen,
  document: FileText,
  bot: Bot,
  user: KeyRound,
  widget: LayoutGrid,
  widgetDir: LayoutGrid,
  knowledge: Library,
  skill: Sparkles,
  system: HardDrive
}

/** 按来源排序（同一来源内保持主进程给的顺序 —— Array.prototype.sort 是稳定排序） */
export function sortAclEntries(entries: readonly AclEntry[]): AclEntry[] {
  return [...entries].sort(
    (a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source)
  )
}

function AclRow({
  entry,
  onAccess,
  onRemove
}: {
  entry: AclEntry
  onAccess: (access: PathAccess) => void
  onRemove: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const Icon = SOURCE_ICONS[entry.source]
  const label = (() => {
    switch (entry.source) {
      case 'system':
        return t(`sessionAcl.source.${entry.sourceKey}`, { defaultValue: entry.sourceKey })
      case 'knowledge':
        return t('sessionAcl.source.knowledge', {
          name:
            entry.sourceKey === KNOWLEDGE_BUILTIN_BASE
              ? t('knowledge.builtinBaseName')
              : entry.sourceKey
        })
      case 'widget':
        return t('sessionAcl.source.widget', { name: entry.sourceKey })
      case 'widgetDir':
        return t('sessionAcl.source.widgetDir', { name: entry.sourceKey })
      default:
        return t(`sessionAcl.source.${entry.source}`)
    }
  })()
  const changeable = canChangeAclAccess(entry)
  const removable = canRemoveAclEntry(entry)

  return (
    <div
      data-acl-entry={entry.id}
      data-acl-source={entry.source}
      data-acl-access={entry.access}
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-bg-tertiary/30 px-3.5 py-2.5 transition-colors hover:bg-bg-tertiary/50"
    >
      <div
        className="flex min-w-0 flex-1 basis-48 items-center gap-2.5"
        title={changeable || removable ? undefined : t('sessionAcl.managed')}
      >
        <Icon size={13} className="shrink-0 text-text-tertiary" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] text-text-primary">{label}</div>
          {/* 长路径从左边截：结尾（文件夹名）才是认得出的那一段 */}
          <div
            title={entry.target}
            className="truncate text-left font-mono text-[11px] text-text-tertiary [direction:rtl]"
          >
            <bdi>{entry.target}</bdi>
          </div>
        </div>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {changeable ? (
          <SegmentedControl<PathAccess>
            value={entry.access}
            onChange={(next) => next !== entry.access && onAccess(next)}
            options={[
              { value: 'read', label: t('sessionAcl.read') },
              { value: 'write', label: t('sessionAcl.write') }
            ]}
          />
        ) : (
          <span className="px-1 text-[11px] text-text-tertiary">
            {t(entry.access === 'write' ? 'sessionAcl.write' : 'sessionAcl.read')}
          </span>
        )}
        {removable && (
          <button
            type="button"
            onClick={onRemove}
            title={t('sessionAcl.remove')}
            aria-label={t('sessionAcl.remove')}
            data-acl-remove=""
            className="rounded p-1 text-text-tertiary transition-colors hover:bg-bg-hover hover:text-red-500"
          >
            <X size={12} />
          </button>
        )}
      </div>
    </div>
  )
}

/** 会话 / 组件种类的一行：目标的名字与 id，两档访问方式（查看 / 对话；只读 / 读写），删除 */
function TargetAclRow({
  entry,
  onAccess,
  onRemove
}: {
  entry: AclEntry
  onAccess: (access: PathAccess) => void
  onRemove: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const widget = entry.kind === 'widget'
  const Icon = widget ? Wrench : MessagesSquare
  return (
    <div
      data-acl-entry={entry.id}
      data-acl-kind={entry.kind}
      data-acl-target={entry.target}
      data-acl-access={entry.access}
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl bg-bg-tertiary/30 px-3.5 py-2.5 transition-colors hover:bg-bg-tertiary/50"
    >
      <div className="flex min-w-0 flex-1 basis-48 items-center gap-2.5">
        <Icon size={13} className="shrink-0 text-text-tertiary" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] text-text-primary">
            {entry.targetTitle ||
              t(widget ? 'sessionAcl.widgetUnnamed' : 'sessionAcl.sessionUntitled')}
          </div>
          <div className="truncate font-mono text-[11px] text-text-tertiary">{entry.target}</div>
        </div>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <SegmentedControl<PathAccess>
          value={entry.access}
          onChange={(next) => next !== entry.access && onAccess(next)}
          options={[
            {
              value: 'read',
              label: t(widget ? 'sessionAcl.widgetRead' : 'sessionAcl.sessionRead')
            },
            {
              value: 'write',
              label: t(widget ? 'sessionAcl.widgetWrite' : 'sessionAcl.sessionWrite')
            }
          ]}
        />
        <button
          type="button"
          onClick={onRemove}
          title={t('sessionAcl.remove')}
          aria-label={t('sessionAcl.remove')}
          data-acl-remove=""
          className="rounded p-1 text-text-tertiary transition-colors hover:bg-bg-hover hover:text-red-500"
        >
          <X size={12} />
        </button>
      </div>
    </div>
  )
}

/** 手动授予一条路径（来源 user）：路径输入 + 只读 / 读写 + 添加；宿主有文件夹选择框时多一个「选择文件夹」 */
function AclAddRow({
  sessionId,
  onAdded
}: {
  sessionId: string
  onAdded: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [path, setPath] = useState('')
  const [access, setAccess] = useState<PathAccess>('read')
  const [failed, setFailed] = useState(false)
  const pickFolder = getHostApi()?.app.openDirectoryDialog

  const reset = (): void => {
    setOpen(false)
    setPath('')
    setAccess('read')
    setFailed(false)
  }

  const submit = async (): Promise<void> => {
    const target = path.trim()
    if (!target) return
    const result = await getChatApi().session.grantAcl({ id: sessionId, target, access })
    if (!result.success) {
      setFailed(true)
      return
    }
    reset()
    onAdded()
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-acl-add=""
        className="flex w-full items-center gap-2 rounded-xl bg-bg-tertiary/20 px-3.5 py-2 text-left text-[12px] text-text-secondary transition-colors hover:bg-bg-tertiary/55 hover:text-text-primary"
      >
        <Plus size={13} />
        {t('sessionAcl.add')}
      </button>
    )
  }

  return (
    <div className="space-y-2.5 rounded-xl bg-bg-tertiary/35 p-3" data-acl-add-form="">
      <input
        autoFocus
        value={path}
        onChange={(e) => {
          setPath(e.target.value)
          setFailed(false)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit()
          if (e.key === 'Escape') {
            e.stopPropagation()
            reset()
          }
        }}
        placeholder={t('sessionAcl.addPlaceholder')}
        spellCheck={false}
        className="w-full rounded-xl bg-bg-primary/85 px-3 py-1.5 font-mono text-[12px] text-text-primary outline-none transition-colors focus:bg-bg-primary"
      />
      {failed && <div className="text-[11px] text-red-500">{t('sessionAcl.addFailed')}</div>}
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl<PathAccess>
          value={access}
          onChange={setAccess}
          options={[
            { value: 'read', label: t('sessionAcl.read') },
            { value: 'write', label: t('sessionAcl.write') }
          ]}
        />
        {pickFolder && (
          <button
            type="button"
            onClick={() =>
              void pickFolder().then((dir) => {
                if (dir) {
                  setPath(dir)
                  setFailed(false)
                }
              })
            }
            className="rounded-md px-2 py-1 text-[11px] text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
          >
            {t('sessionAcl.browse')}
          </button>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={reset}
            className="rounded-md px-2.5 py-1 text-[11px] text-text-secondary transition-colors hover:bg-bg-hover"
          >
            {t('sessionAcl.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!path.trim()}
            data-acl-add-confirm=""
            className="rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition-opacity disabled:opacity-40"
          >
            {t('sessionAcl.addConfirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface SessionAclSectionProps {
  sessionId: string
  /** 一开始就把来自会话设置的那些行也摆出来（会话设置弹窗里是；空会话的欢迎页里收着） */
  defaultExpanded?: boolean
  /**
   * 只画其中一种行（手机布局的会话详情页：文件 / 会话 / 小组件访问各是一页）。会话与小组件那两种一行都没有时
   * 画一句空态（整份面板里它们没有行就整节不出现）。缺省 = 三节照旧
   */
  only?: 'paths' | 'sessions' | 'widgets'
}

/** 「文件访问」卡里的行：普通路径行 + 组件源码 / 笔记本文档资源行（逻辑 URI） */
function isFileAccessEntry(e: AclEntry): boolean {
  return (
    e.kind === 'path' ||
    (e.kind === 'resource' && (e.source === 'widgetDir' || e.source === 'document'))
  )
}

/** 权限表里各种行的条数（会话详情页的行尾数字）；还没取回来 → null。跟着 `session.configChanged` 重取 */
export function useSessionAclCounts(
  sessionId: string
): { paths: number; sessions: number; widgets: number } | null {
  const [counts, setCounts] = useState<{ paths: number; sessions: number; widgets: number } | null>(
    null
  )
  // 只认最后发出的那一次：先发后到的旧结果（或换了会话之后才回来的上一条会话的结果）不盖住新的
  const latest = useRef(0)
  const load = useCallback((): void => {
    const request = ++latest.current
    void getChatApi()
      .session.listAcl(sessionId)
      .then((list) => {
        if (request !== latest.current) return
        setCounts({
          paths: list.filter(isFileAccessEntry).length,
          sessions: list.filter((e) => e.kind === 'session').length,
          widgets: list.filter((e) => e.kind === 'widget').length
        })
      })
      .catch(() => undefined)
  }, [sessionId])
  useEffect(load, [load])
  useAppEvent('session.configChanged', (event) => {
    if (event.sessionId === sessionId) load()
  })
  return counts
}

export function SessionAclSection({
  sessionId,
  defaultExpanded = false,
  only
}: SessionAclSectionProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const [entries, setEntries] = useState<AclEntry[] | null>(null)
  const [expanded, setExpanded] = useState(defaultExpanded)

  const load = useCallback((): void => {
    void getChatApi()
      .session.listAcl(sessionId)
      .then((list) => setEntries(sortAclEntries(list)))
  }, [sessionId])

  useEffect(load, [load])
  useAppEvent('session.configChanged', (event) => {
    if (event.sessionId === sessionId) load()
  })

  if (!entries) return null

  const paths = entries.filter(isFileAccessEntry)
  const sessions = entries.filter((e) => e.kind === 'session')
  const widgets = entries.filter((e) => e.kind === 'widget')
  const prominent = paths.filter((e) => PROMINENT.includes(e.source))
  const rest = paths.filter((e) => !PROMINENT.includes(e.source))
  const shown = expanded ? paths : prominent

  const setAccess = (entry: AclEntry, access: PathAccess): void => {
    // 乐观更新；失败（行已不在、来源不许改）由下一次重取纠正
    setEntries((list) => list?.map((e) => (e.id === entry.id ? { ...e, access } : e)) ?? list)
    void getChatApi()
      .session.setAclAccess({ id: sessionId, entryId: entry.id, access })
      .then((r) => {
        if (!r.success) load()
      })
  }

  const remove = (entry: AclEntry): void => {
    setEntries((list) => list?.filter((e) => e.id !== entry.id) ?? list)
    void getChatApi()
      .session.removeAclEntry({ id: sessionId, entryId: entry.id })
      .then((r) => {
        if (!r.success) load()
      })
  }

  return (
    <>
      {(!only || only === 'paths') && (
        <SettingsSection
          bare
          title={t('sessionAcl.title')}
          description={t('sessionAcl.description')}
        >
          <div className="space-y-1.5">
            {shown.length > 0 && (
              <div data-session-acl={sessionId} className="space-y-1.5">
                {shown.map((entry) => (
                  <AclRow
                    key={entry.id}
                    entry={entry}
                    onAccess={(access) => setAccess(entry, access)}
                    onRemove={() => remove(entry)}
                  />
                ))}
              </div>
            )}
            {rest.length > 0 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                data-acl-toggle=""
                className="w-full rounded-xl px-3.5 py-1.5 text-left text-[11px] text-text-tertiary transition-colors hover:bg-bg-tertiary/45 hover:text-text-secondary"
              >
                {expanded
                  ? t('sessionAcl.showLess')
                  : t('sessionAcl.showAll', { count: rest.length })}
              </button>
            )}
            <AclAddRow sessionId={sessionId} onAdded={load} />
          </div>
        </SettingsSection>
      )}
      {only === 'sessions' && sessions.length === 0 && (
        <p data-acl-empty="sessions" className="px-1 text-[12px] text-text-tertiary">
          {t('sessionAcl.sessionsEmpty')}
        </p>
      )}
      {only === 'widgets' && widgets.length === 0 && (
        <p data-acl-empty="widgets" className="px-1 text-[12px] text-text-tertiary">
          {t('sessionAcl.widgetsEmpty')}
        </p>
      )}
      {(!only || only === 'sessions') && sessions.length > 0 && (
        <SettingsSection
          bare
          title={t('sessionAcl.sessionsTitle')}
          description={t('sessionAcl.sessionsDescription')}
        >
          <div data-session-acl-sessions={sessionId} className="space-y-1.5">
            {sessions.map((entry) => (
              <TargetAclRow
                key={entry.id}
                entry={entry}
                onAccess={(access) => setAccess(entry, access)}
                onRemove={() => remove(entry)}
              />
            ))}
          </div>
        </SettingsSection>
      )}
      {(!only || only === 'widgets') && widgets.length > 0 && (
        <SettingsSection
          bare
          title={t('sessionAcl.widgetsTitle')}
          description={t('sessionAcl.widgetsDescription')}
        >
          <div data-session-acl-widgets={sessionId} className="space-y-1.5">
            {widgets.map((entry) => (
              <TargetAclRow
                key={entry.id}
                entry={entry}
                onAccess={(access) => setAccess(entry, access)}
                onRemove={() => remove(entry)}
              />
            ))}
          </div>
        </SettingsSection>
      )}
    </>
  )
}
