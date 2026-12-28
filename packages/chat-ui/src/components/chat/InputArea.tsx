import { getSessionChannelApi, getHostApi, useChatHost } from '@shuvix/chat-ui'
import {
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useMemo,
  useSyncExternalStore
} from 'react'
import { useTranslation } from 'react-i18next'
import { Send, Square, X, Zap, CornerDownLeft, CirclePause, Lock } from 'lucide-react'
import { TokenChip } from './TokenChip'
import { ContextIndicator } from './ContextIndicator'
import {
  expandCommandTemplate,
  buildCommandToken,
  parseSlashCommandInput,
  rebuildDraftFromContent
} from '@shuvix/chat-protocol/utils/inlineTokens'
import type { InlineToken } from '@shuvix/chat-protocol/types/chatMessage'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'
import { connectionFailureOf } from '@shuvix/chat-protocol/connectionErrors'
import { isWidgetSelectionEntry } from '@shuvix/chat-protocol/widgetServers'
import type { ExperimentalFeature } from '@shuvix/chat-protocol/experimentalFeatures'
import {
  useChatStore,
  selectIsStreaming,
  selectIsAgentClosing,
  selectActivePendingInput,
  selectSessionCapabilities,
  selectSessionRun,
  selectSessionSource,
  pendingPromptMessage,
  stashComposerChips,
  takeComposerChips,
  type ComposerSnapshot,
  type SlashChip
} from '../../stores/chatStore'
import { waitForPromptOutcome } from '../../stores/promptOutcome'
import { useImageUpload } from '../../hooks/useImageUpload'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { ModelPicker } from './ModelPicker'
import { RuntimeEnvBadge } from './RuntimeEnvBadge'
import { addSessionTools } from '../../hooks/useSessionTools'
import { SlashCommandPopover } from './SlashCommandPopover'
import { useSlashCommands } from '../../hooks/useSlashCommands'
import { AtMentionPopover } from './AtMentionPopover'
import { CacheBreakConfirmHost } from './CacheBreakConfirm'
import { MentionHighlighter } from './MentionHighlighter'
import { matchMentions, useAtMentions, type AtSuggestion } from '../../hooks/useAtMentions'
import { matchPasteChips, usePasteChips } from '../../hooks/usePasteChips'
import { matchSecretChips, useSecretChips } from '../../hooks/useSecretChips'
import { useRedactionHints, type RedactionHintItem } from '../../hooks/useRedactionHints'
import { ComposerPlusMenu, RedactionHintBar } from './ComposerSecrets'
import { placeholdersIn, type UserSecret } from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import { redactionInfo, resolveRedactionsNow } from '../../stores/redactionCache'
import { isImeComposing } from '../../utils/ime'
import { useClickOutside } from '../../hooks/useClickOutside'
import { useChatDensity } from '../../host/chatHostContext'
import {
  GOAL_COMMAND_ID,
  goalCommandArgs,
  goalEligibleSession,
  withGoalCommand
} from '../../utils/goalCommand'
import {
  COMPACT_COMMAND_ID,
  compactCommandArgs,
  withCompactCommand
} from '../../utils/compactCommand'
import type { AgentCompactReason } from '@shuvix/chat-protocol/chatApi'

/** 输入框里的一条斜杠命令：后端给的（项目命令 / 技能）或输入框自己加的内置命令（带实验标签） */
type ComposerCommand = ReturnType<typeof useChatStore.getState>['slashCommands'][number] & {
  experimental?: ExperimentalFeature
}

/**
 * 运行中的两个发送出口（P3-11 两档），顺序即急迫度从高到低：
 * 立即（pi steer，下个轮次边界插入）/ 追加（followUp，本轮本应结束时续跑）。
 *
 * Enter 绑第一个（运行中回车 = 立即）；追加没有快捷键（PIN-12）。两者落地的消息数据完全相同，
 * 差别只在 pi 把它插进 agent loop 的时机。排着的那些画成对话流末尾的占位气泡，可以在气泡上撤回。
 */
const QUEUE_TIERS = [
  { tier: 'steer' as const, Icon: Zap, primary: true },
  { tier: 'followUp' as const, Icon: CornerDownLeft, primary: false }
]

// 输入框高度：统一紧凑单行（44px，与原笔记本模式一致），内容超出自动增高至上限；不提供拖拽调高
/**
 * 矮宽触控横屏（如 iPhone Duo 外屏横屏 / 手机横屏）：输入卡片收拢为单行宽幅胶囊，释放纵向对话空间。
 * 必须限定 min-width: 560px：手机浏览器竖屏（web.html 带 interactive-widget=resizes-content）弹出软键盘时，
 * 布局视口高度会缩到小于宽度（如 390×320），导致 (orientation: landscape) and (max-height: 480px) 误命中，
 * 若不限最小宽度会把 textarea 挤在左右控件之间竖排换行。
 */
export const COMPACT_LANDSCAPE_QUERY =
  '(pointer: coarse) and (orientation: landscape) and (min-width: 560px) and (max-height: 480px)'

function subscribeCompactLandscape(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => undefined
  }
  const mq = window.matchMedia(COMPACT_LANDSCAPE_QUERY)
  mq.addEventListener('change', onChange)
  return () => mq.removeEventListener('change', onChange)
}

function snapshotCompactLandscape(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(COMPACT_LANDSCAPE_QUERY).matches
}

function useCompactLandscape(): boolean {
  return useSyncExternalStore(subscribeCompactLandscape, snapshotCompactLandscape, () => false)
}

const MIN_H = 44
const COMPACT_SINGLE_ROW_MIN_H = 36
const MAX_H = 480

export interface InputAreaProps {
  /** 常规流内嵌模式（欢迎页）：外观同悬浮卡片，但随文档流布局、不绝对定位贴底 */
  inline?: boolean
  /** 卡片最顶插槽（对话抽屉）：渲染在待处理输入面板之上，卡片首格的顶圆角由插槽内容自己承担 */
  thread?: React.ReactNode
  /** 卡片顶部插槽（待处理输入面板）：渲染进卡片内部第一格，与输入区共用同一张卡片的边框与圆角 */
  accessory?: React.ReactNode
  /** 输入区整体（卡片 + 外边距）高度变化回调，卸载时回调 0；宿主用于给消息列表留出底部空白 */
  onHeightChange?: (height: number) => void
}

/**
 * 输入区域 — 消息输入框 + 发送/停止按钮
 * 支持 Shift+Enter 换行，Enter 发送
 *
 * 这里只发用户消息：有待处理的询问时也一样（运行中按档位进队列，等询问答完才送达）。回答询问在卡片自己那一行
 * （inputs/OtherAnswerRow）。询问面板经 accessory 长在这张卡片里时（笔记本）描边转语义色。
 */
export function InputArea({
  inline,
  thread,
  accessory,
  onHeightChange
}: InputAreaProps = {}): React.JSX.Element {
  const { t } = useTranslation()
  const {
    inputText,
    setInputText,
    activeSessionId,
    modelSupportsVision,
    maxContextTokens,
    usedContextTokens,
    pendingImages,
    removePendingImage,
    slashCommands
  } = useChatStore()
  const isStreaming = useChatStore(selectIsStreaming)
  /**
   * 内置命令 `/goal`（目标，实验，docs/goal-mode-design.md §16）：宿主能设目标（有 `agent.goalStart`）、这条会话的形态
   * 也能设（人发起的根会话，不是目标的管理员；欢迎页发出时新建的就是）才出现。它排在命令表第一，同名的项目命令 / 技能让位
   */
  const goalSupported = !!getHostApi()?.agent?.goalStart
  const activeRow = useChatStore((s) =>
    s.activeSessionId ? s.sessions.find((row) => row.id === s.activeSessionId) : undefined
  )
  const goalAvailable = goalSupported && goalEligibleSession(activeRow)
  const compactSupported = !!getHostApi()?.agent?.compact
  /**
   * 运行时正在关停（回退/切档案/清空触发）。一个会话只允许一个 Agent，新的要等旧的
   * 彻底停下才出生 —— 这期间任何发送都无处可去，直接拦在输入框。
   */
  const isAgentClosing = useChatStore(selectIsAgentClosing)
  // 描边只在询问面板长在这张卡片里时（accessory）才换：卡片在对话流里时语义色是那张卡片自己的
  const activePendingInput = useChatStore(selectActivePendingInput)
  const pendingTone: 'warning' | 'accent' | null = !activePendingInput
    ? null
    : activePendingInput.kind === 'ask'
      ? 'warning'
      : 'accent'
  /**
   * 上个进程退出时这条会话正在跑（P3-12，Q-P3-10）：输入卡片顶上一条横幅 +「继续」，下面一行提示「直接发新消息
   * 也行，会先停掉被中断的那一轮」—— 发送照常走 `agent.prompt`，运行时先中止再发（abort-then-send）。
   * 横幅只跟着视图的 `run.state` 走，从不乐观收起（PIN-17）
   */
  const run = useChatStore(selectSessionRun)
  const source = useChatStore(selectSessionSource)
  const isInterrupted = !!activeSessionId && source === 'durable' && run.state === 'interrupted'
  /**
   * 旧格式会话（P4-01，§2A）：输入卡片里只有一条只读横幅。只看视图的
   * `source`，不看能力位 —— 与上面的中断横幅互斥（那条只认 durable），两条永远不会同时出现
   */
  const isLegacy = !!activeSessionId && source === 'legacy'
  /**
   * 绑定的自定义运行环境已被移除：保留正常输入卡片，仅阻断发送，
   * 让用户直接点击输入栏里的「环境已移除 ▾」胶囊切换运行环境。
   */
  const hostRuntimeEnv = useChatHost().runtimeEnv
  const welcomeRuntimeEnvId = useChatStore((s) => s.welcomeRuntimeEnvId)
  const activeSessionRuntimeEnvId = useChatStore((s) =>
    s.activeSessionId
      ? s.sessions.find((item) => item.id === s.activeSessionId)?.settings?.runtimeEnvId
      : undefined
  )
  const effectiveRuntimeEnvId = activeSessionId
    ? activeSessionRuntimeEnvId
    : (welcomeRuntimeEnvId ?? hostRuntimeEnv?.defaultEnvironmentId)
  const isMissingRuntimeEnv =
    !!effectiveRuntimeEnvId &&
    effectiveRuntimeEnvId !== HOST_ENVIRONMENT_ID &&
    !!hostRuntimeEnv &&
    hostRuntimeEnv.environments.length > 0 &&
    !hostRuntimeEnv.environments.some((e) => e.id === effectiveRuntimeEnvId)
  /**
   * 这条会话不能发消息（`capabilities.send:false`，Q-P3-21：旧格式会话即如此；
   * 绑定的运行环境已移除时也先阻断发送，切到可用环境后立即恢复）。
   * 还没收到视图时按新会话的口径（能发）
   */
  const canSendInSession = useChatStore((s) => selectSessionCapabilities(s).send)
  const sendBlocked = (!!activeSessionId && !canSendInSession) || isMissingRuntimeEnv
  /** 内置命令 `/compact`：宿主支持、且当前不是只读/旧格式会话（空会话允许触发以提示无可压缩；运行中由执行入口拦截） */
  const compactAvailable =
    compactSupported && !!activeSessionId && source !== 'legacy' && !sendBlocked
  const commands = useMemo(() => {
    const withGoal = withGoalCommand<ComposerCommand>(
      slashCommands,
      goalAvailable
        ? {
            commandId: GOAL_COMMAND_ID,
            name: GOAL_COMMAND_ID,
            description: t('goal.commandDescription'),
            template: '',
            kind: 'builtin',
            experimental: 'goal'
          }
        : null
    )
    return withCompactCommand<ComposerCommand>(
      withGoal,
      compactAvailable
        ? {
            commandId: COMPACT_COMMAND_ID,
            name: COMPACT_COMMAND_ID,
            description: t('compact.commandDescription'),
            template: '',
            kind: 'builtin'
          }
        : null
    )
  }, [slashCommands, goalAvailable, compactAvailable, t])
  // 渠道端（无 HostApi）只读：禁用一切会话配置编辑（模型/工具等）
  const hasHost = getHostApi() !== null
  const canEdit = hasHost
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // 「+」背后的文件选择（手机上没有拖放，粘贴图片也少见：这是那里唯一的附图入口）
  const fileInputRef = useRef<HTMLInputElement>(null)
  // 文件在本机的路径：只有桌面拿得到。别的宿主那里文件在用户的设备上，运行 agent 的电脑看不到它，只能附图片
  const pathOfFile = getHostApi()?.app?.pathForFile

  // 默认模型
  const chatHost = useChatHost()
  const activeModel = chatHost.models.activeModel
  /**
   * 触屏密度（手机布局）：工具行的控件放大到 36px、发送 / 停止是圆钮；回车换行（手机键盘没有 Shift+回车，
   * 回车就发送的话写不了第二行）、只有发送键发送；运行中只出一个「立即」，长按才选「追加」
   */
  const touch = useChatDensity() === 'touch'
  const compactLandscape = useCompactLandscape()
  // 运行中长按「立即」弹出的两档发法。记下弹出时的那段文字：文字变了（发掉、被别处改掉）菜单就不算数；
  // 一敲键（handleInputChange）、运行起停（下面）都直接关掉 —— 改回同样的字、下一轮恰好同样的字，它都不自己冒出来
  const [queueMenuFor, setQueueMenuFor] = useState<string | null>(null)
  const [menuRunState, setMenuRunState] = useState(isStreaming)
  if (menuRunState !== isStreaming) {
    // 运行起停时收起（渲染期调整状态，React 文档的「prop 变了就调整 state」写法）
    setMenuRunState(isStreaming)
    setQueueMenuFor(null)
  }
  const queueMenuOpen = queueMenuFor !== null && queueMenuFor === inputText && isStreaming
  const queueMenuRef = useRef<HTMLDivElement>(null)
  const closeQueueMenu = useCallback(() => setQueueMenuFor(null), [])
  useClickOutside(queueMenuRef, closeQueueMenu, queueMenuOpen)

  // 斜杠命令自动补全
  const slash = useSlashCommands(commands, inputText)

  // @ 引用自动补全（可在任意位置触发，可多个）：工作区文件
  const at = useAtMentions(activeSessionId)
  const { isDragging, handleDragOver, handleDragLeave, handleDrop, handlePaste, handleImageFiles } =
    useImageUpload(modelSupportsVision, {
      pathOf: pathOfFile,
      onPaths: (files) => attachPaths(files),
      onRejected: (names) =>
        setSendError({
          sessionId: activeSessionId,
          text: t('input.attachNoPath', { names: names.join(', ') }),
          running: isSessionRunning(activeSessionId),
          notice: true
        })
    })
  // 长文粘贴折叠为芯片（占位明文进 textarea，完整内容随 paste 类型 InlineToken 发送）
  const paste = usePasteChips()
  // 要对模型藏起来的值（docs/auto-redaction-design.md §14）：+ 添加的、确认了提示的。发送时随 secrets 交给宿主
  const secrets = useSecretChips()
  // 提示：可能是敏感信息的几处 —— 只提示，点了才藏；不理会的照原样发
  // 各个胶囊在文字里占的区间：提示不认胶囊里的字
  const atMentions = at.mentions
  const pasteChips = paste.chips
  const secretChips = secrets.chips
  const chipSpans = useCallback(
    (text: string) => [
      ...matchMentions(text, atMentions),
      ...matchPasteChips(text, pasteChips),
      ...matchSecretChips(text, secretChips)
    ],
    [atMentions, pasteChips, secretChips]
  )
  const hints = useRedactionHints({
    sessionId: activeSessionId,
    provider: chatHost.models.activeProvider ?? undefined,
    model: activeModel ?? undefined,
    text: inputText,
    pastes: paste.chips.map((chip) => chip.payload),
    isHidden: secrets.isHidden,
    chipSpans,
    enabled: !sendBlocked
  })
  // 背景镜像层（画 @ / 粘贴胶囊）—— 与 textarea 同步 scrollTop
  const backdropRef = useRef<HTMLDivElement>(null)
  // 程序化改写文本后待应用的光标位置（select / 整体退格）
  const pendingCaretRef = useRef<number | null>(null)

  // 斜杠命令芯片：选中命令后以 badge 展示，输入框只显示参数
  const [slashChip, setSlashChip] = useState<SlashChip | null>(null)
  const [chipWidth, setChipWidth] = useState(0)
  const chipRef = useCallback((node: HTMLSpanElement | null) => {
    setChipWidth(node?.offsetWidth ?? 0)
  }, [])

  // 草稿里的胶囊跟着会话走：InputArea 不按会话重挂，正文与图片由 store 按会话存取，胶囊的登记（命令芯片、@ 引用、
  // 粘贴芯片、要藏的值）在这几个 hook 里 —— 离开一条会话（或卸载）时存下，回来（或重新挂上）时取回。不这样做的话，
  // 切走再回来正文还在、胶囊却成了普通文字，粘贴的全文与要藏的真值就丢了；命令芯片则会跟到别的会话上。
  // 用 layout effect：换会话的那一帧不能先画出「B 的正文 + A 的胶囊」
  const slashChipRef = useRef(slashChip)
  useEffect(() => {
    slashChipRef.current = slashChip
  })
  const chipSessionRef = useRef<string | null | undefined>(undefined)
  useLayoutEffect(() => {
    const from = chipSessionRef.current
    chipSessionRef.current = activeSessionId
    const saved = activeSessionId ? takeComposerChips(activeSessionId) : undefined
    if (saved) {
      setSlashChip(saved.slashChip)
      at.restore(saved.at)
      paste.restore(saved.paste)
      secrets.restore(saved.secrets)
    } else if (from !== undefined && from !== null) {
      // 从另一条会话换过来、这里没有存下的：清空。刚挂上（hook 本来就是空的）和从欢迎页建出会话（发送正在路上，
      // 还要用这些胶囊展开真值）都不动
      setSlashChip(null)
      at.reset()
      paste.reset()
      secrets.reset()
    }
    return () => {
      if (!activeSessionId) return
      stashComposerChips(activeSessionId, {
        slashChip: slashChipRef.current,
        at: at.snapshot(),
        paste: paste.snapshot(),
        secrets: secrets.snapshot()
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只跟着会话走；各 hook 的存取函数都是稳定引用
  }, [activeSessionId])

  /**
   * 自动勾上命令依赖的扩展能力（fire-and-forget）。与工具选择器同一个写入口：会话已有 Agent
   * 运行时（勾选只读）/ 渠道端时什么也不做；`sid` 为 null（欢迎页）时并进草稿。
   * 目标会话由调用方给：欢迎页直接发送时命令在新会话建好之后才展开，依赖项要落到新会话上。
   */
  const autoEnableRequiredTools = useCallback(
    (requiredTools: string[] | undefined, sid: string | null): void => {
      // 组件的勾选算读授权，得是用户自己同意的：命令文件（可能来自项目目录）不能替用户点这个头
      const tools = requiredTools?.filter((name) => !isWidgetSelectionEntry(name))
      if (!tools?.length) return
      void addSessionTools(sid, tools)
    },
    []
  )

  /**
   * 发送失败的原因（建会话 / 写配置 / 发出消息任一步抛错）。显示在卡片里，下一次输入或发送时清掉，那条会话跑起来了也清掉
   * （这个窗口发的、别的设备发的、后台通知续上的：那次失败已经过去了）—— 失败时输入框文本与欢迎页草稿都还在
   * （没发出去的话放回输入框，见 composerRestoreRequest），原样重试即可。记着是哪条会话的：InputArea 不按会话重挂。
   * `running`：那条会话此刻在不在跑（失败可能就发生在运行中，所以要从「没在跑」变成「在跑」才算跑起来了）。
   * `notice`：不是发送失败，是一句完整的话（文件加不进来），不套「发送失败」的前缀
   */
  const [sendError, setSendError] = useState<{
    sessionId: string | null
    text: string
    running: boolean
    notice?: boolean
  } | null>(null)
  const shownSendError = sendError?.sessionId === activeSessionId ? sendError?.text : null
  const sendErrorText = (err: unknown): string =>
    connectionFailureOf(err) !== null
      ? t('input.connectionLost')
      : err instanceof Error
        ? err.message
        : String(err)
  const isSessionRunning = (sessionId: string | null): boolean =>
    !!sessionId && !!useChatStore.getState().sessionStreams[sessionId]?.isStreaming
  const showSendError = (sessionId: string | null, text: string): void =>
    setSendError({ sessionId, text, running: isSessionRunning(sessionId) })
  /** 清掉当前会话的失败提示（别的会话的那条等回到那条会话再说） */
  const clearSendError = useCallback((): void => {
    const current = useChatStore.getState().activeSessionId
    setSendError((prev) => (prev?.sessionId === current ? null : prev))
  }, [])
  const errorSessionId = sendError?.sessionId ?? null
  const errorSessionRunning = useChatStore(
    (s) => !!errorSessionId && !!s.sessionStreams[errorSessionId]?.isStreaming
  )
  if (sendError && sendError.running !== errorSessionRunning) {
    // 渲染期调整状态（同上面的 menuRunState）
    setSendError(errorSessionRunning ? null : { ...sendError, running: false })
  }

  /**
   * 「继续」按下之后的那条会话（PIN-17）：按钮保持禁用，直到视图离开 interrupted 或调用失败 —— 调用本身要等
   * 整轮落定才回，界面不靠它的时机改形态。ref 挡连点（同一刻只发一次）
   */
  const [continuingFor, setContinuingFor] = useState<string | null>(null)
  const continuingRef = useRef(false)
  useEffect(() => {
    if (continuingFor !== null && (continuingFor !== activeSessionId || !isInterrupted)) {
      continuingRef.current = false
      setContinuingFor(null)
    }
  }, [continuingFor, activeSessionId, isInterrupted])

  const handleContinue = async (): Promise<void> => {
    const sid = activeSessionId
    if (!sid || continuingRef.current || isAgentClosing) return
    continuingRef.current = true
    setContinuingFor(sid)
    clearSendError()
    try {
      const result = await getSessionChannelApi().agent.continue(sid)
      if (!result.success) throw new Error(result.error ?? 'continue failed')
    } catch (err) {
      if (useChatStore.getState().activeSessionId !== sid) return
      continuingRef.current = false
      setContinuingFor(null)
      // 这条调用要等整轮落定才回：发出去之后断线不算失败，视图连回来之后自己说清楚（还是中断态，按钮也回来了）
      if (connectionFailureOf(err) === 'lost') return
      showSendError(sid, sendErrorText(err))
    }
  }

  /** 输入变化处理：检测 "/commandId " 模式并自动转为芯片；同步 @ 引用触发态与登记表 */
  const handleInputChange = useCallback(
    (value: string, caret: number) => {
      clearSendError()
      setQueueMenuFor(null)
      if (!slashChip && value.startsWith('/') && value.includes(' ')) {
        const spaceIdx = value.indexOf(' ')
        const cmdId = value.slice(1, spaceIdx)
        const cmd = commands.find((c) => c.commandId === cmdId)
        if (cmd) {
          setSlashChip({
            commandId: cmd.commandId,
            name: cmd.name,
            description: cmd.description,
            template: cmd.template,
            kind: cmd.kind
          })
          setInputText(value.slice(spaceIdx + 1))
          // 与从弹层选中同一处理：转成芯片的那一刻就勾上依赖（欢迎页并进草稿）。发送时芯片分支
          // 不再解析命令，错过这一刻依赖就永远不会被勾上
          autoEnableRequiredTools(cmd.requiredTools, useChatStore.getState().activeSessionId)
          return
        }
      }
      setInputText(value)
      at.prune(value)
      paste.prune(value)
      secrets.prune(value)
      at.refresh(value, caret)
    },
    [slashChip, commands, setInputText, at, paste, secrets, autoEnableRequiredTools, clearSendError]
  )

  // 消息回退：把历史消息重建为可编辑草稿——paste/at 重新登记恢复胶囊，cmd 转 /id 明文（发送时重新解析）。
  // 直接回填裸 content 会让 {{shuvixInlineToken}} 标记失去 metadata → token 失效丢信息。
  // 当初藏起来的值在消息里是宿主换上的占位符（`{{REDACTED_…}}`）：换回胶囊，真值取自会话对照表 —— 气泡显示过它，
  // 通常已经在缓存里；不在就先问，问到再回填（问不到的那个占位符原样留着，照发宿主也认得）。
  const draftRestore = useChatStore((s) => s.draftRestoreRequest)
  useEffect(() => {
    if (!draftRestore) return
    useChatStore.getState().clearDraftRestore()
    const { text, atTokens, pasteTokens } = rebuildDraftFromContent(
      draftRestore.content,
      draftRestore.inlineTokens
    )
    const sid = useChatStore.getState().activeSessionId
    const images = draftRestore.images
    // 接在已有草稿后面（撤回一条排着的消息）：已有的正文、胶囊、图片都留着
    const append = draftRestore.append === true
    const fill = (): void => {
      // 只有图片的消息，正文是发送时补的那句占位：不当成用户写的话放回来
      let body = images && images.length > 0 && text === t('input.imageOnly') ? '' : text
      let restoredPastes = pasteTokens
      if (append) {
        // 草稿里已有同名、内容不同的粘贴胶囊（都叫「#1 · 12 行」）：两颗分不开，放回来的这颗直接展开成全文
        const clash = (token: InlineToken): boolean =>
          paste
            .snapshot()
            .chips.some((chip) => chip.text === token.displayText && chip.payload !== token.payload)
        for (const token of pasteTokens.filter(clash)) {
          body = body.split(token.displayText).join(token.payload)
        }
        restoredPastes = pasteTokens.filter((token) => !clash(token))
      }
      if (restoredPastes.length > 0) paste.restoreFromTokens(restoredPastes)
      if (atTokens.length > 0) at.restoreFromTokens(atTokens)
      // 整段换掉了：之前草稿里的胶囊不再作数
      if (!append) secrets.reset()
      const adopted = sid ? secrets.adopt(body, (p) => redactionInfo(sid, p)) : body
      const store = useChatStore.getState()
      const existing = append ? store.inputText.replace(/\s+$/, '') : ''
      setInputText(existing && adopted ? `${existing}\n${adopted}` : existing || adopted)
      // 那条消息带的图片一起回来（整段换掉时之前待发的图片不留）
      if (images) {
        if (!append) store.clearPendingImages()
        for (const image of images) store.addPendingImage(image)
      }
      setTimeout(() => textareaRef.current?.focus(), 0)
    }
    const unknown = sid ? placeholdersIn(text).filter((p) => !redactionInfo(sid, p)) : []
    if (!sid || unknown.length === 0) {
      fill()
      return
    }
    void resolveRedactionsNow(sid, unknown).then(() => {
      // 等的这一下换了会话：那条草稿不是给这里的
      if (useChatStore.getState().activeSessionId === sid) fill()
    })
  }, [draftRestore, at, paste, secrets, setInputText, t])

  // 话没发出去：放回输入框（胶囊原样）、报原因。用户已经写了新内容就只报原因：不盖掉，也不掺在一起
  const composerRestore = useChatStore((s) => s.composerRestoreRequest)
  useEffect(() => {
    if (!composerRestore || composerRestore.sessionId !== activeSessionId) return
    const store = useChatStore.getState()
    store.clearComposerRestore()
    showSendError(composerRestore.sessionId, composerRestore.error)
    const { snapshot } = composerRestore
    // 发送时清掉的图片和命令芯片若还是原来那份，不算新内容
    const newImages = store.pendingImages.length > 0 && store.pendingImages !== snapshot.images
    const newChip = slashChip !== null && slashChip !== snapshot.slashChip
    if (store.inputText.trim() || newImages || newChip) return
    store.setInputText(snapshot.text)
    if (store.pendingImages.length === 0) {
      for (const image of snapshot.images) store.addPendingImage(image)
    }
    setSlashChip(snapshot.slashChip)
    at.restore(snapshot.at)
    paste.restore(snapshot.paste)
    secrets.restore(snapshot.secrets)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只由请求触发；其余都读这一刻的值
  }, [composerRestore, activeSessionId])

  // 登记「这个会话有输入框」（Files 面板据此给「在对话中引用」）。撤的时候只撤自己那条：换会话时
  // React 先跑旧的清理再跑新的登记，但别处的输入框若已登记了别的会话，不能被这里清掉
  useEffect(() => {
    if (!activeSessionId) return
    useChatStore.getState().setComposerSessionId(activeSessionId)
    return () => {
      if (useChatStore.getState().composerSessionId === activeSessionId) {
        useChatStore.getState().setComposerSessionId(null)
      }
    }
  }, [activeSessionId])

  // Files 面板右键「在对话中引用」：插在光标处（失焦的 textarea 仍记着光标），只认本会话的请求
  const mentionInsert = useChatStore((s) => s.mentionInsertRequest)
  useEffect(() => {
    if (!mentionInsert || mentionInsert.sessionId !== activeSessionId) return
    useChatStore.getState().clearMentionInsert()
    const text = useChatStore.getState().inputText
    const caret = textareaRef.current?.selectionStart ?? text.length
    const res = at.insert(mentionInsert.ref, mentionInsert.displayText, text, caret)
    setInputText(res.text)
    pendingCaretRef.current = res.caret
    setTimeout(() => textareaRef.current?.focus(), 0)
  }, [mentionInsert, activeSessionId, at, setInputText])

  /**
   * 添加的文件：在光标处插成 `@文件名` 胶囊（已经在这段文字里的不重复）。同名的两个文件靠所在目录消歧。
   * 读权限在发送时才授予（发送路径里的 attachedPaths）：删掉胶囊、不发，就什么权限都没给
   */
  const attachPaths = (files: { path: string; name: string }[]): void => {
    let text = useChatStore.getState().inputText
    let caret = textareaRef.current?.selectionStart ?? text.length
    for (const { path, name } of files) {
      if (at.attachedPaths(text).includes(path)) continue
      const dir = path.slice(0, Math.max(path.length - name.length - 1, 0))
      const res = at.insert({ kind: 'path', path, base: name }, name, text, caret, dir || undefined)
      text = res.text
      caret = res.caret
    }
    setInputText(text)
    pendingCaretRef.current = caret
    setTimeout(() => textareaRef.current?.focus(), 0)
  }

  /** 粘贴处理：图片交给 useImageUpload；超阈值长文本折叠为粘贴芯片（短文本走默认粘贴） */
  const handleTextareaPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // 图片粘贴不 preventDefault，与文本分支互不影响；磁盘上的文件（Finder 里复制的）已处理完，那段文字只是文件名
      if (handlePaste(e)) return
      const clip = e.clipboardData.getData('text/plain')
      if (!clip) return
      const el = e.currentTarget
      const res = paste.capture(clip, inputText, el.selectionStart, el.selectionEnd)
      if (!res) return
      e.preventDefault()
      setInputText(res.text)
      // 选区替换可能吞掉其他占位/引用 → 同步剪除
      at.prune(res.text)
      paste.prune(res.text)
      secrets.prune(res.text)
      pendingCaretRef.current = res.caret
    },
    [handlePaste, paste, at, secrets, inputText, setInputText]
  )

  /** @ 引用选中：在光标处替换 @query → @token，登记引用，落回文本并置光标 */
  const applyAtSelect = useCallback(
    (s: AtSuggestion) => {
      const el = textareaRef.current
      const caret = el?.selectionStart ?? inputText.length
      const { text, caret: newCaret } = at.select(s, inputText, caret)
      setInputText(text)
      pendingCaretRef.current = newCaret
      setTimeout(() => textareaRef.current?.focus(), 0)
    },
    [at, inputText, setInputText]
  )

  /** 自动调整文本框高度（内容超出时自动扩展） */
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const viewportH =
      typeof window !== 'undefined' ? (window.visualViewport?.height ?? window.innerHeight) : 0
    // 仅在软键盘弹出或极矮视口（< 640px）时按可视高度 42% 封顶，避免桌面正常窗口被提前压矮
    const maxH =
      viewportH > 0 && viewportH < 640
        ? Math.min(MAX_H, Math.max(120, Math.floor(viewportH * 0.42)))
        : MAX_H
    const minH = touch || compactLandscape ? COMPACT_SINGLE_ROW_MIN_H : MIN_H
    el.style.height = Math.min(Math.max(el.scrollHeight, minH), maxH) + 'px'
  }, [inputText, touch, compactLandscape])

  /** 程序化改写文本（@ 选中 / 整体退格）后应用待定光标 */
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (el && pendingCaretRef.current != null) {
      const pos = pendingCaretRef.current
      pendingCaretRef.current = null
      el.selectionStart = el.selectionEnd = pos
    }
  }, [inputText])

  // 输入区整体高度上报（含外边距）：宿主据此给消息列表留出底部空白，避免悬浮卡片遮住末尾消息。
  // 回调应传稳定引用（useCallback）；变更时重建观察器并立即重报当前高度
  const wrapRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = wrapRef.current
    if (!el || !onHeightChange) return
    const ro = new ResizeObserver(() => onHeightChange(el.offsetHeight))
    ro.observe(el)
    return () => {
      ro.disconnect()
      onHeightChange(0)
    }
  }, [onHeightChange])

  /**
   * 构造发送文本 + 内联 Token（slash 命令 / skill 展开 + @ 文件引用 + 粘贴芯片）—— 主会话与笔记本会话共用。
   * - slash 命令：payload 为整条替换，无法与 at token 混用，故先把 @ 引用就地展开为 payload 文本内联进参数；
   *   粘贴芯片保留 {{token}} 标记进参数（resolveTokensForAgent 对 cmd payload 二次替换展开），
   *   聊天记录里命令参数仍显示为胶囊而非全文。
   * - 普通消息：@ 引用 / 粘贴占位逐个替换为 {{token}} 标记 + 构造 at / paste 类型 InlineToken（保留周围文字）。
   */
  const buildSlashOutgoing = useCallback(
    (
      raw: string,
      sid: string | null
    ): { contentText: string; inlineTokens?: Record<string, InlineToken> } => {
      if (slashChip) {
        const pasteOut = paste.buildOutgoing(at.resolveInline(raw))
        const r = buildCommandToken(slashChip, pasteOut.contentText, {
          sessionId: sid ?? undefined
        })
        return {
          contentText: r.contentText,
          inlineTokens: { ...r.inlineTokens, ...pasteOut.inlineTokens }
        }
      }
      if (raw.startsWith('/')) {
        const pasteOut = paste.buildOutgoing(at.resolveInline(raw))
        const parsed = parseSlashCommandInput(pasteOut.contentText, slashCommands, {
          sessionId: sid ?? undefined
        })
        if (parsed) {
          autoEnableRequiredTools(parsed.command.requiredTools, sid)
          return {
            contentText: parsed.contentText,
            inlineTokens: { ...parsed.inlineTokens, ...pasteOut.inlineTokens }
          }
        }
      }
      const atOut = at.buildOutgoing(raw)
      const pasteOut = paste.buildOutgoing(atOut.contentText)
      if (!atOut.inlineTokens && !pasteOut.inlineTokens) {
        return { contentText: pasteOut.contentText }
      }
      return {
        contentText: pasteOut.contentText,
        inlineTokens: { ...atOut.inlineTokens, ...pasteOut.inlineTokens }
      }
    },
    [slashChip, slashCommands, autoEnableRequiredTools, at, paste]
  )

  /**
   * 无会话时自动创建临时会话（欢迎页直接发送时使用）。创建属宿主能力；渠道端总有当前会话，不会触发。
   *
   * 欢迎页上的选择要在 Agent 创建之前落进新会话 —— 模型、思考档位与扩展能力都只在创建那一刻读
   * 一次。模型写选择器**此刻显示的**那个（所见即所得：没动过也是它 —— 欢迎页种的是新会话会用的那个，
   * 基座 md 声明的或设置里的默认，见 useSessionInit —— 而不是让后端回落、再把界面拨回去）。档位同样写
   * 显示的那一档，唯一的例外是它还是种下的默认档（`thinkingLevelIsDefault`）：那不是用户的选择，不写，
   * 由后端按与侧栏新建会话同一条规则回落（基座 md 声明的；没有就看模型：声明了推理 → 设置里的默认档，
   * 否则 off）—— 否则没标推理能力的模型也会被显式写上默认档、原样发给上游。扩展能力与知识库写欢迎页的草稿，写完清空草稿。
   */
  const createSessionForSend = async (): Promise<string | null> => {
    const host = getHostApi()
    if (!host) return null
    const welcome = useChatStore.getState()
    const session = await host.session.create(
      welcome.welcomeRuntimeEnvId ? { runtimeEnvId: welcome.welcomeRuntimeEnvId } : undefined
    )
    const sid = session.id
    const { activeProvider, activeModel: pickedModel } = chatHost.models
    try {
      if (activeProvider && pickedModel) {
        await host.agent.setModel({ sessionId: sid, provider: activeProvider, model: pickedModel })
      }
      if (welcome.thinkingLevel && !welcome.thinkingLevelIsDefault) {
        await host.agent.setThinkingLevel({
          sessionId: sid,
          level: welcome.thinkingLevel as ThinkingLevel
        })
      }
      if (welcome.welcomeEnabledTools.length > 0) {
        await host.session.updateEnabledTools({
          id: sid,
          enabledTools: welcome.welcomeEnabledTools
        })
      }
      // 知识库没有锁，但系统提示词里的 `<knowledge_bases>` 围栏在创建 Agent 那一刻定型 —— 同样要先落下
      if (welcome.welcomeKnowledgeBases !== null) {
        await host.session.updateKnowledgeBases({
          id: sid,
          knowledgeBases: welcome.welcomeKnowledgeBases
        })
      }
    } catch (err) {
      // 配了一半的会话不留：重试会再建一条，留着它只会在侧栏里多出一条没人要的空会话
      await host.session.delete(sid).catch(() => undefined)
      throw err
    }
    welcome.setWelcomeEnabledTools([])
    welcome.setWelcomeKnowledgeBases(null)
    welcome.setWelcomeRuntimeEnvId(null)
    await getSessionChannelApi().agent.init({ sessionId: sid })
    const sessions = await host.session.list()
    const s = useChatStore.getState()
    s.setSessions(sessions)
    s.setActiveSessionId(sid)
    return sid
  }

  /** 此刻的输入态：清空输入框之前记下，话没发出去时放回（渲染这一刻的值，建会话会把 store 里的草稿换掉） */
  const takeComposerSnapshot = (): ComposerSnapshot => ({
    text: inputText,
    images: pendingImages,
    slashChip,
    at: at.snapshot(),
    paste: paste.snapshot(),
    secrets: secrets.snapshot()
  })

  /** 清空输入态（正文 / 图片 / 命令芯片 / @ 引用 / 粘贴芯片） */
  const resetComposer = (): void => {
    const store = useChatStore.getState()
    store.setInputText('')
    store.clearPendingImages()
    setSlashChip(null)
    at.reset()
    paste.reset()
    secrets.reset()
  }

  /** 把一条用户消息发给主会话 Agent：清空输入态 → 乐观占位 + agent.prompt */
  const sendToMainAgent = async (
    sid: string,
    outgoing: { contentText: string; inlineTokens?: Record<string, InlineToken> },
    images: typeof pendingImages,
    hidden: UserSecret[],
    attached: string[],
    snapshot: ComposerSnapshot
  ): Promise<void> => {
    // 乐观占位气泡里不出现要藏的真值（换回胶囊文字）：要在清空胶囊之前算
    const shown = {
      contentText: secrets.maskForDisplay(outgoing.contentText),
      inlineTokens:
        outgoing.inlineTokens && maskTokenPayloads(outgoing.inlineTokens, secrets.maskForDisplay)
    }
    resetComposer()
    await promptWithPlaceholder(sid, outgoing, shown, images, hidden, attached, snapshot)
  }

  /** 乐观占位（同时即流式态）→ agent.prompt → 收尾。失败在这里接住（放回输入框 / 报原因），不往外抛 */
  const promptWithPlaceholder = async (
    sid: string,
    outgoing: { contentText: string; inlineTokens?: Record<string, InlineToken> },
    shown: { contentText: string; inlineTokens?: Record<string, InlineToken> },
    images: typeof pendingImages,
    hidden: UserSecret[],
    attached: string[],
    snapshot: ComposerSnapshot
  ): Promise<void> => {
    const store = useChatStore.getState()
    // 乐观占位（Q-P3-07）：用户消息要等会话受理才出现在视图里，而创建运行时（含 MCP 惰性连接）
    // 可能要几秒 —— 输入框已清空、列表里却没这句话，像是消息丢了。先顶上（它在的时候界面就是
    // 「在跑」的形态），视图里出现这条用户消息即在同一次更新里换成真的
    store.touchSessionActive(sid)
    store.setPendingPrompt(
      sid,
      pendingPromptMessage(sid, shown.contentText, {
        inlineTokens: shown.inlineTokens,
        images: images.map((img) => ({ data: img.data, mimeType: img.mimeType }))
      })
    )
    try {
      // 后端直接使用附带的图片 + 内联 Token，不再重复查询
      await getSessionChannelApi().agent.prompt({
        sessionId: sid,
        text: outgoing.contentText,
        images:
          images.length > 0
            ? images.map((img) => ({
                type: 'image' as const,
                data: img.data,
                mimeType: img.mimeType
              }))
            : undefined,
        inlineTokens: outgoing.inlineTokens,
        // 带上（哪怕是空的）= 输入框处理过：宿主只换这些，其余照原样发
        secrets: hidden,
        attachedPaths: attached.length > 0 ? attached : undefined
      })
    } catch (err) {
      // prompt 要等整轮落定才回，断线多半只是没等到结尾：受理了（占位已被视图换成真的，或连回来之后被换掉）就不是失败，
      // 这一轮照常跑。等结果的这段时间占位留着，界面还是「在跑」的形态
      if (
        connectionFailureOf(err) === 'lost' &&
        (await waitForPromptOutcome(sid, getSessionChannelApi().sync))
      )
        return
      // 视图里还没有这句话 = 没发出去，放回输入框；受理之后才抛的话已经在会话里了，只报原因
      const text = sendErrorText(err)
      if (useChatStore.getState().sessionPendingPrompt[sid]) {
        useChatStore.getState().requestComposerRestore({ sessionId: sid, snapshot, error: text })
      } else {
        showSendError(sid, text)
      }
    } finally {
      // 占位的兜底收尾。正常路径上视图早就把它换成真的了，这里兜两种它到不了的情况：整轮跑完仍没
      // 受理（发送被拒、prompt 以 {error} 落定），以及 prompt 本身抛出（IPC 把主进程的异常原样拒绝
      // 回来，没有 finally 的话占位会一直挂着）。**不能改由 error 事件撤** —— 见 useAgentEvents
      useChatStore.getState().setPendingPrompt(sid, null)
    }
  }

  /**
   * 内置命令 `/goal`（目标）：不当消息发，交给宿主 —— `agent.goalStart` 把这条会话 fork 一份作目标的管理员，替用户把
   * 条件原文发进管理员会话，这条会话接着干活。成功：清空输入框、切到管理员会话（提问与汇报都在那里）；被拒（宿主给
   * 一句说明，如这条会话正在跑）或出错，话留在输入框里、原因写在卡片上。只写了 `/goal`：不发任何东西，提示用法。
   * 欢迎页带条件发出：先照常建会话，再设目标。
   *
   * 条件里的 @ 引用、粘贴芯片就地展开成文字（目标只有文字）；要藏的值同普通发送：展开回真值、随 `secrets`
   * 交给宿主，由宿主在管理员会话的脱敏对照表里换成占位符（fail-closed，真值绝不流向模型）。
   */
  const goalSendingRef = useRef(false)
  const runGoalCommand = async (args: string): Promise<void> => {
    const from = activeSessionId
    if (goalSendingRef.current) return
    clearSendError()
    if (!args) {
      setSendError({
        sessionId: from,
        text: t('goal.usageHint'),
        running: isSessionRunning(from),
        notice: true
      })
      return
    }
    const expanded = secrets.expand(args)
    const objective = paste.resolveInline(at.resolveInline(expanded.text))
    const snapshot = takeComposerSnapshot()
    goalSendingRef.current = true
    let sid = from
    try {
      if (!sid) {
        sid = await createSessionForSend()
        if (!sid) return
      }
      const host = getHostApi()
      const goalStart = host?.agent?.goalStart
      if (!host || !goalStart) return
      const result = await goalStart({ sessionId: sid, objective, secrets: expanded.secrets })
      if (result.ok) {
        const store = useChatStore.getState()
        // 等的时候换到了别的会话：那边的输入框不是这一份，不动它，也不替用户切走
        const stillHere = store.activeSessionId === sid
        if (stillHere) resetComposer()
        // 管理员会话已经建好了：刷新列表失败不算失败（主进程的列表广播随后也会刷新）
        try {
          store.setSessions(await host.session.list())
        } catch {
          /* 列表等广播 */
        }
        if (stillHere) {
          if (chatHost.openSession) chatHost.openSession(result.sessionId)
          else useChatStore.getState().setActiveSessionId(result.sessionId)
        }
        return
      }
      failGoalCommand(sid, from, result.error, snapshot)
    } catch (err) {
      failGoalCommand(sid, from, sendErrorText(err), snapshot)
    } finally {
      goalSendingRef.current = false
    }
  }
  /** 设目标没成：话还在输入框里就只报原因；欢迎页那条路上建会话时换过输入框，放回去 */
  const failGoalCommand = (
    sid: string | null,
    from: string | null,
    error: string,
    snapshot: ComposerSnapshot
  ): void => {
    if (sid && sid !== from) {
      useChatStore.getState().requestComposerRestore({ sessionId: sid, snapshot, error })
      return
    }
    setSendError({ sessionId: sid, text: error, running: isSessionRunning(sid), notice: true })
  }
  /** 输入框里是 `/goal`（且内置命令可用）→ 交给 runGoalCommand，回 true；否则 false，照常发 */
  const tryGoalCommand = (): boolean => {
    if (!goalAvailable || isAgentClosing || sendBlocked) return false
    const args = goalCommandArgs({ chip: slashChip, text: inputText })
    if (args === null) return false
    void runGoalCommand(args)
    return true
  }

  /**
   * 内置命令 `/compact [重点]`：不当普通消息发，交给宿主 `agent.compact`。
   * 仅在空闲态可用；运行时触发（包括流式期间敲 `/compact` 回车）在这里拦截并提示，不作为 steer 发出。
   */
  const compactSendingRef = useRef(false)
  const compactFailureText = (reason: AgentCompactReason, error?: string): string => {
    switch (reason) {
      case 'busy':
        return t('compact.busy')
      case 'interrupted':
        return t('compact.interrupted')
      case 'already_compacting':
        return t('compact.alreadyCompacting')
      case 'nothing_to_compact':
        return t('compact.nothingToCompact')
      case 'no_model':
        return t('compact.noModel')
      case 'unsupported':
        return t('compact.unsupported')
      case 'closed':
        return t('compact.closed')
      case 'error':
        return t('compact.failed', { error: error || '' })
    }
  }
  const runCompactCommand = async (args: string): Promise<void> => {
    const sid = activeSessionId
    if (compactSendingRef.current) return
    clearSendError()
    if (!sid) {
      setSendError({
        sessionId: sid,
        text: t('compact.nothingToCompact'),
        running: false,
        notice: true
      })
      return
    }
    if (isStreaming || run.state === 'busy') {
      setSendError({
        sessionId: sid,
        text: run.compacting ? t('compact.alreadyCompacting') : t('compact.busy'),
        running: true,
        notice: true
      })
      return
    }
    if (isInterrupted) {
      setSendError({
        sessionId: sid,
        text: t('compact.interrupted'),
        running: false,
        notice: true
      })
      return
    }
    const host = getHostApi()
    const compact = host?.agent?.compact
    if (!compact) return
    const instructions = paste.resolveInline(at.resolveInline(args)).trim() || undefined
    compactSendingRef.current = true
    try {
      const result = await compact({ sessionId: sid, instructions })
      if (result.ok) {
        if (useChatStore.getState().activeSessionId === sid) resetComposer()
        return
      }
      setSendError({
        sessionId: sid,
        text: compactFailureText(result.reason, result.error),
        running: isSessionRunning(sid),
        notice: true
      })
    } catch (err) {
      setSendError({
        sessionId: sid,
        text: t('compact.failed', { error: sendErrorText(err) }),
        running: isSessionRunning(sid),
        notice: true
      })
    } finally {
      compactSendingRef.current = false
    }
  }
  /** 输入框里是 `/compact`（且内置命令可用）→ 交给 runCompactCommand，回 true；否则 false，照常发 */
  const tryCompactCommand = (): boolean => {
    if (!compactAvailable || isAgentClosing || sendBlocked) return false
    const args = compactCommandArgs({ chip: slashChip, text: inputText })
    if (args === null) return false
    void runCompactCommand(args)
    return true
  }

  /**
   * 发送消息（支持图片）。回车与发送按钮都走这里，两处都不 await —— 失败必须在这里接住：
   * 否则是一条没人处理的 rejection，用户眼里什么也没发生
   */
  const handleSend = async (): Promise<void> => {
    if (tryGoalCommand()) return
    if (tryCompactCommand()) return
    const from = activeSessionId
    clearSendError()
    try {
      await sendMessage()
    } catch (err) {
      // 走到这里的都还没动输入框（发出消息那一步的失败由 promptWithPlaceholder 接住）
      showSendError(from, sendErrorText(err))
    }
  }

  const sendMessage = async (): Promise<void> => {
    // 没选中模型不发。守卫必须落在这里而不是只挂在按钮的 disabled 上 ——
    // 回车走的是 handleKeyDown → handleSend，根本不经过按钮，
    // 否则会出现「按钮灰着、回车照发」（Agent 被建起来并落下一轮消息）。
    if (!activeModel) return

    const rawText = inputText.trim()
    const images = pendingImages
    // 添加的文件：发送时给会话读权限。此刻算（斜杠命令分支把引用展开进参数之后就没有 token 了）
    const attached = at.attachedPaths(rawText)

    // 有芯片时即使参数为空也允许发送（纯命令）
    if (
      (!rawText && !slashChip && images.length === 0) ||
      isStreaming ||
      isAgentClosing ||
      sendBlocked
    )
      return

    const snapshot = takeComposerSnapshot()

    // 无会话则自动创建临时会话（欢迎页直接发送时走这条路径）。
    let sid = activeSessionId
    if (!sid) {
      sid = await createSessionForSend()
      if (!sid) return
    }

    // ─── 要藏的值的胶囊展开回真值 + 前端斜杠命令展开 + Token 构造 ───
    const expanded = secrets.expand(rawText)
    const outgoing = buildSlashOutgoing(expanded.text, sid)
    await sendToMainAgent(
      sid,
      {
        // 纯图片消息（无文本无命令）回退占位文案
        contentText: outgoing.inlineTokens
          ? outgoing.contentText
          : outgoing.contentText || t('input.imageOnly'),
        inlineTokens: outgoing.inlineTokens
      },
      images,
      expanded.secrets,
      attached,
      snapshot
    )
  }

  /** 中止生成（后端统一处理落库 + Agent 上下文同步） */
  const handleAbort = async (): Promise<void> => {
    if (!activeSessionId) return
    // 已生成的部分内容由运行时自己落成条目（stopReason='aborted'），流式态随视图的运行状态收起
    await getSessionChannelApi().agent.abort(activeSessionId)
  }

  /**
   * 把当前输入投进 pi 的某条用户消息队列（立即 / 追加）。
   *
   * 文字与内联 Token 的构造和空闲时发送同一条路（buildSlashOutgoing）：@ 引用、粘贴芯片、斜杠命令在聊天记录里
   * 照样是芯片，模型照样拿到展开后的全文（显示侧车由运行时按幂等键记下，排队之后落下的那条也认得它）。
   * 待发的图片也随这两档走（排着的那条气泡标张数，落下之后就是带图的用户消息）；只有图片也能发。
   */
  const handleQueueSend = async (tier: 'steer' | 'followUp'): Promise<void> => {
    // 运行中也一样：`/goal`、`/compact` 交给各自入口拦截提示，不当作 steer / followUp 发出
    if (tryGoalCommand()) return
    if (tryCompactCommand()) return
    const raw = inputText.trim()
    const images = pendingImages
    if ((!raw && !slashChip && images.length === 0) || !activeSessionId) return
    // 关停中哪儿也不发（话留在输入框里）
    if (useChatStore.getState().sessionClosing[activeSessionId]) return
    const attached = at.attachedPaths(raw)
    const expanded = secrets.expand(raw)
    const hidden = expanded.secrets
    // 要在清空引用 / 粘贴登记之前算
    const built = buildSlashOutgoing(expanded.text, activeSessionId)
    if (!built.contentText && !built.inlineTokens && images.length === 0) return
    // 只有图片：正文补上与空闲时发送同一句占位
    const outgoing = built.inlineTokens
      ? built
      : { contentText: built.contentText || t('input.imageOnly') }
    const snapshot = takeComposerSnapshot()
    // 乐观占位与队列里都不出现要藏的真值（换回胶囊文字）
    const shown = {
      contentText: secrets.maskForDisplay(outgoing.contentText),
      inlineTokens:
        outgoing.inlineTokens && maskTokenPayloads(outgoing.inlineTokens, secrets.maskForDisplay)
    }
    const store = useChatStore.getState()
    store.setInputText('')
    store.clearPendingImages()
    setSlashChip(null)
    // 引用登记也清：留着的话，之后手打同样的文字会再算一次添加的文件
    at.reset()
    paste.reset()
    secrets.reset()
    clearSendError()
    // 竞态保护：点下去的那一刻 run 可能刚好结束（视图已是 idle / interrupted）—— 两档都退回普通 prompt
    // （中断态的发送由运行时先中止再发）
    if (!store.sessionStreams[activeSessionId]?.isStreaming) {
      await promptWithPlaceholder(
        activeSessionId,
        outgoing,
        shown,
        images,
        hidden,
        attached,
        snapshot
      )
      return
    }
    try {
      await getSessionChannelApi().agent[tier]({
        sessionId: activeSessionId,
        text: outgoing.contentText,
        ...(images.length > 0
          ? {
              images: images.map((img) => ({
                type: 'image' as const,
                data: img.data,
                mimeType: img.mimeType
              }))
            }
          : {}),
        inlineTokens: outgoing.inlineTokens,
        secrets: hidden,
        attachedPaths: attached.length > 0 ? attached : undefined
      })
    } catch (err) {
      // 这两档当场就回：断在这一下才不知道到没到，窗口很窄，放回去让用户看着办（到了的话列表里也看得见）
      useChatStore
        .getState()
        .requestComposerRestore({ sessionId: activeSessionId, snapshot, error: sendErrorText(err) })
    }
  }

  /** 斜杠命令选中回调：设置芯片，输入框只保留参数；自动启用依赖工具 */
  const handleSlashSelect = useCallback(
    (commandId: string) => {
      const cmd = commands.find((c) => c.commandId === commandId)
      setSlashChip({
        commandId,
        name: cmd?.name || commandId,
        description: cmd?.description || '',
        template: cmd?.template || '',
        kind: cmd?.kind
      })
      setInputText('')
      setTimeout(() => textareaRef.current?.focus(), 0)
      autoEnableRequiredTools(cmd?.requiredTools, useChatStore.getState().activeSessionId)
    },
    [commands, setInputText, autoEnableRequiredTools]
  )

  /** 键盘事件处理 */
  const handleKeyDown = (e: React.KeyboardEvent): void => {
    // 输入法组字中：回车是「确认选词」、上下键是候选翻页、退格是删字母，全部交还输入法。
    // 不拦截的话，中文/日文/韩文用户选词的那一下回车会把半成品文本直接发出去
    if (isImeComposing(e)) return

    // @ 引用 popover 可见时优先处理导航（可在任意位置触发，故先于斜杠命令）
    if (at.showPopover) {
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        const s = at.suggestions[at.selectedIndex]
        if (s) {
          e.preventDefault()
          applyAtSelect(s)
          return
        }
      }
      if (at.handleKeyDown(e)) return
    }

    // 斜杠命令 popover 可见时优先处理导航
    if (slash.showPopover) {
      // Enter/Tab 时选中当前项
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        const filtered = commands.filter((cmd) =>
          cmd.commandId.toLowerCase().startsWith(slash.filter.toLowerCase())
        )
        const selected = filtered[slash.selectedIndex]
        if (selected) {
          e.preventDefault()
          handleSlashSelect(selected.commandId)
          return
        }
      }
      if (slash.handleKeyDown(e)) return
    }

    // Backspace 光标紧邻 @ 引用 / 粘贴芯片尾部：整体删除（一次退格删掉整颗胶囊）
    if (e.key === 'Backspace' && !at.showPopover) {
      const el = textareaRef.current
      if (el && el.selectionStart === el.selectionEnd) {
        const res =
          at.backspace(inputText, el.selectionStart) ??
          paste.backspace(inputText, el.selectionStart) ??
          secrets.backspace(inputText, el.selectionStart)
        if (res) {
          e.preventDefault()
          setInputText(res.text)
          at.prune(res.text)
          paste.prune(res.text)
          secrets.prune(res.text)
          pendingCaretRef.current = res.caret
          return
        }
      }
    }

    // Backspace 在光标位置 0 且输入为空时，移除斜杠命令芯片
    if (e.key === 'Backspace' && slashChip && inputText === '') {
      e.preventDefault()
      setSlashChip(null)
      return
    }

    // 触屏（手机外壳或 iPad 粗指针设备）：回车就是换行，交给 textarea（发送只走发送键）；接了实体键盘用 ⌘ / Ctrl + 回车发
    const isCoarse =
      touch ||
      (typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(pointer: coarse)').matches)
    if (e.key === 'Enter' && !e.shiftKey && (!isCoarse || e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      // `/goal`、`/compact`：交给宿主（运行中也是 —— `/compact` 在运行中直接拦截提示，不作为 steer 发出）
      if (tryGoalCommand()) return
      if (tryCompactCommand()) return
      // streaming 时发送 steer 消息
      if (isStreaming) {
        if (inputText.trim() || pendingImages.length > 0) handleQueueSend('steer')
        return
      }
      handleSend()
    }
  }

  const isCompactDraft =
    compactAvailable && compactCommandArgs({ chip: slashChip, text: inputText }) !== null
  const canSend =
    (inputText.trim().length > 0 || pendingImages.length > 0 || !!slashChip) &&
    !isStreaming &&
    !isAgentClosing &&
    !sendBlocked &&
    (!!activeModel || isCompactDraft)

  // ─── 复用片段：模型/工具选择器 + 麦克风 + 发送/停止 ──
  // 统一布局：全部收纳进卡片底部同一行（普通会话另在右侧追加上下文用量 / Agent 信息 / 压缩入口）。
  // 窄卡片（手机）里位置不够时选择器先让：模型名继续截短；右侧的用量环与发送 / 停止从不收缩，
  // 不会被挤出卡片
  const pickers = (
    <div
      data-composer-pickers=""
      className={`min-w-0 flex items-center ${touch ? 'gap-2' : 'gap-1.5'}`}
    >
      <ModelPicker readonly={!canEdit} />
      <RuntimeEnvBadge readonly={isStreaming || isAgentClosing} />
    </div>
  )

  /** + 添加的敏感信息：放进选区（打开时选中了那段就替换它）或光标处，成为一个胶囊 */
  const addSecret = (
    value: string,
    category: string,
    range: { start: number; end: number } | null
  ): void => {
    const el = textareaRef.current
    const caret = el?.selectionStart ?? inputText.length
    const from = range?.start ?? caret
    const to = range?.end ?? caret
    const res = secrets.insert(value, category, inputText, from, to)
    setInputText(res.text)
    at.prune(res.text)
    paste.prune(res.text)
    pendingCaretRef.current = res.caret
    setTimeout(() => textareaRef.current?.focus(), 0)
  }

  /** 确认提示：这些值换成胶囊（文本里没有的 —— 在粘贴芯片里 —— 只记下值） */
  const hideHinted = (items: RedactionHintItem[]): void => {
    let text = inputText
    for (const item of items) text = secrets.hide(item.value, item.category, text)
    setInputText(text)
    at.prune(text)
    paste.prune(text)
  }

  // 「+」：桌面添加文件（图片也从这里加）；别的宿主添加图片（只在模型能看图时出现）。还有添加敏感信息
  const attachButton = !sendBlocked ? (
    <>
      <ComposerPlusMenu
        touch={touch}
        subtle={touch}
        files={!!pathOfFile}
        images={modelSupportsVision}
        onImages={() => fileInputRef.current?.click()}
        onSecret={addSecret}
        selection={() => {
          const el = textareaRef.current
          if (!el) return null
          return {
            start: el.selectionStart,
            end: el.selectionEnd,
            text: inputText.slice(el.selectionStart, el.selectionEnd)
          }
        }}
      />
      {(modelSupportsVision || !!pathOfFile) && (
        <input
          ref={fileInputRef}
          type="file"
          accept={pathOfFile ? undefined : 'image/*'}
          multiple
          hidden
          data-attach-input=""
          onChange={(e) => {
            if (e.target.files?.length) void handleImageFiles(e.target.files)
            // 清空：同一张图再选一次也要触发 change
            e.target.value = ''
          }}
        />
      )}
    </>
  ) : null

  const queueDisabled = !inputText.trim() && pendingImages.length === 0
  /** 统一舒适圆钮（36×36px，桌面与 iPad 共享）；颜色由各个按钮自己给 */
  const roundCls =
    'flex-shrink-0 h-9 w-9 rounded-full flex items-center justify-center transition-colors'
  const stopButton = (
    <button
      onClick={handleAbort}
      className={`${roundCls} bg-error/15 text-error hover:bg-error/25 active:bg-error/30`}
      title={t('input.stopGen')}
      aria-label={t('input.stopGen')}
    >
      <Square size={14} fill="currentColor" />
    </button>
  )
  const touchQueue = (
    // 触屏运行中：一颗「立即」（回车在这里是换行，没有别的快捷出口），长按出两档的说明与「追加」；
    // 没打字时整颗不出，只剩停止 —— 和 Claude 的输入框一样
    <div ref={queueMenuRef} className="relative flex-shrink-0">
      <button
        data-queue-tier="steer"
        onClick={() => handleQueueSend('steer')}
        onContextMenu={(e) => {
          // 长按（手机外壳把按住半秒变成 contextmenu）/ 右键：弹出两档
          e.preventDefault()
          setQueueMenuFor(inputText)
        }}
        title={t('queue.touchSendHint')}
        aria-label={t('queue.steer')}
        style={{ WebkitTouchCallout: 'none' }}
        className={`${roundCls} select-none bg-warning text-white active:bg-warning/80`}
      >
        <Zap size={17} />
      </button>
      {queueMenuOpen && (
        <div
          data-queue-menu=""
          className="absolute bottom-full right-0 mb-2 z-30 w-64 overflow-hidden rounded-xl border border-border-primary bg-bg-secondary py-1 shadow-xl whitespace-normal"
        >
          {QUEUE_TIERS.map(({ tier, Icon }) => (
            <button
              key={tier}
              data-queue-tier={tier}
              onClick={() => {
                setQueueMenuFor(null)
                handleQueueSend(tier)
              }}
              className="w-full flex items-start gap-3 px-4 py-2.5 text-left active:bg-bg-hover"
            >
              <Icon size={16} className="mt-0.5 flex-shrink-0 text-text-secondary" />
              <span className="min-w-0">
                <span className="block text-[15px] text-text-primary">{t(`queue.${tier}`)}</span>
                <span className="block text-[12px] leading-snug text-text-tertiary">
                  {t(`queue.${tier}Hint`)}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
  const sendStopButtons = isStreaming ? (
    <div className={`flex-shrink-0 flex items-center ${touch ? 'gap-2' : 'gap-1'}`}>
      {touch ? (
        !queueDisabled && touchQueue
      ) : (
        // 两个发送出口 = pi 的两条队列。分段成一组：读作「一个发送控件的两个出口」，
        // 而不是两个各自独立的按钮；统一 36px 高度兼顾鼠标与触屏点击
        <div className="flex items-center rounded-full border border-border-secondary/60 overflow-hidden">
          {QUEUE_TIERS.map(({ tier, Icon, primary }, i) => (
            <button
              key={tier}
              data-queue-tier={tier}
              onClick={() => handleQueueSend(tier)}
              disabled={queueDisabled}
              title={t(`queue.${tier}Hint`)}
              aria-label={t(`queue.${tier}`)}
              className={`flex items-center gap-1.5 h-9 px-3 text-[13px] transition-colors ${
                i > 0 ? 'border-l border-border-secondary/60' : ''
              } ${
                queueDisabled
                  ? 'text-text-tertiary cursor-not-allowed'
                  : primary
                    ? 'bg-warning text-white hover:bg-warning/85 active:bg-warning/75'
                    : 'text-text-secondary hover:bg-bg-hover active:bg-bg-active'
              }`}
            >
              <Icon size={14} />
              {/* 窄卡片里只留图标：带字的两个出口加停止键会占掉整行，把选择器挤到它们底下；
                  按工具行自身的宽度判断（容器查询），桌面的对话栏都比这宽 */}
              <span className="hidden @[26rem]:inline">{t(`queue.${tier}`)}</span>
            </button>
          ))}
        </div>
      )}
      {stopButton}
    </div>
  ) : (
    <button
      onClick={handleSend}
      disabled={!canSend}
      className={`${roundCls} ${
        canSend
          ? 'bg-accent text-white hover:bg-accent-hover active:bg-accent/80'
          : 'bg-bg-tertiary/70 text-text-tertiary cursor-not-allowed'
      }`}
      title={t('input.send')}
      aria-label={t('input.send')}
    >
      <Send size={16} />
    </button>
  )

  /** 旧格式会话（P4-01）的整张卡片内容：一行安静的说明（锁 + 次级文字色），没有任何操作 */
  const legacyNotice = (
    <div data-legacy-banner="" className="px-3.5 py-2.5">
      <div className="flex items-center gap-2">
        <Lock size={13} className="flex-shrink-0 text-text-tertiary" />
        <span
          data-legacy-text=""
          className="flex-1 min-w-0 text-xs leading-relaxed text-text-secondary"
        >
          {t('chat.legacySessionReadOnly')}
        </span>
      </div>
    </div>
  )

  /**
   * 移动端（iOS 原生 & 手机远程浏览器，density === 'touch'）统一为极简单行胶囊 + 上方轻浮状态条：
   * - 胶囊内左「+」、中输入框、右发送/停止，横竖屏与弹键盘一套通吃；
   * - 模型与思考、运行环境、上下文用量飘在胶囊正上方一行轻浮状态条里，扫一眼可见、点一下直达切换。
   */
  const touchSingleRow = touch && !isLegacy
  const compactSingleRow =
    !touch &&
    compactLandscape &&
    !inline &&
    !isLegacy &&
    !accessory &&
    !isInterrupted &&
    pendingImages.length === 0 &&
    !shownSendError &&
    hints.items.length === 0
  const singleRow = touchSingleRow || compactSingleRow
  const effectiveMinH = singleRow ? COMPACT_SINGLE_ROW_MIN_H : MIN_H

  return (
    <div
      className={
        inline
          ? // 内嵌（欢迎页）：随文档流布局，仅保留拖拽高亮
            `transition-colors ${isDragging ? 'bg-accent/5' : ''}`
          : // 悬浮：绝对定位贴底，容器透明 + 不拦截指针，仅输入框本体接收事件，背景不遮挡正文
            `absolute bottom-0 left-0 pointer-events-none transition-colors ${
              isDragging ? 'bg-accent/5' : ''
            }`
      }
      // 悬浮时右缘让出下面列表的滚动条（--chat-scrollbar-w，对话列由 Conversation 写入；没写过即 0）：
      // 正文按滚动容器的内容区居中，卡片也得在同一块宽度里居中，否则一出滚动条两者就错开半条
      style={inline ? undefined : { right: 'var(--chat-scrollbar-w, 0px)' }}
      // 只读会话没有附图入口，拖进来的图片无处可去
      onDragOver={isLegacy ? undefined : handleDragOver}
      onDragLeave={isLegacy ? undefined : handleDragLeave}
      onDrop={isLegacy ? undefined : handleDrop}
    >
      {/* 换模型 / 扩展能力会打穿提示词缓存时的确认框（画在 body 上） */}
      <CacheBreakConfirmHost />
      <div
        ref={wrapRef}
        data-chat-input-wrap=""
        data-compact-single-row={compactSingleRow ? '' : undefined}
        data-touch-single-row={touchSingleRow ? '' : undefined}
        className={`relative mx-auto ${
          compactSingleRow
            ? 'max-w-none px-4 py-1.5'
            : touchSingleRow
              ? 'max-w-3xl px-2.5 pb-2 pt-0.5'
              : 'max-w-3xl p-2'
        } ${inline ? '' : 'pointer-events-auto'}`}
      >
        {/* 移动端单行胶囊正上方的轻浮状态条：模型 · 思考、运行环境、上下文用量 */}
        {touchSingleRow && (
          <div
            data-composer-meta-bar=""
            className="flex items-center justify-between gap-2 px-1.5 pb-0.5 text-text-tertiary whitespace-nowrap"
          >
            <div data-composer-pickers="" className="min-w-0 flex items-center gap-0.5">
              <ModelPicker readonly={!canEdit} subtle />
              <RuntimeEnvBadge readonly={isStreaming || isAgentClosing} subtle />
            </div>
            <ContextIndicator
              sessionId={activeSessionId}
              fallbackMaxContextTokens={maxContextTokens}
              fallbackUsedContextTokens={usedContextTokens}
              modelKey={activeModel || undefined}
              subtle
            />
          </div>
        )}

        {/* 卡片本体：磨砂模糊背景（悬浮时透出并虚化正文）+ 柔和阴影。
            询问面板长在这张卡片里时（笔记本）整张换语义描边 + 一圈极淡外环 */}
        <div
          data-composer-card=""
          className={`border ${singleRow ? 'rounded-[24px]' : 'rounded-2xl'} bg-bg-primary/80 backdrop-blur-md shadow-md transition-colors ${
            isLegacy
              ? 'border-border-secondary/40'
              : accessory && pendingTone === 'warning'
                ? 'border-warning/45 ring-[3px] ring-warning/10'
                : accessory && pendingTone === 'accent'
                  ? 'border-accent/45 ring-[3px] ring-accent/10'
                  : 'border-border-secondary/40'
          }`}
        >
          {/* 卡片最顶：对话抽屉（笔记本会话）—— 排在待处理输入之上，让审批紧邻输入区 */}
          {thread}

          {/* 旧格式会话（P4-01）：卡片里只剩这一行只读提示 —— 没有输入框、选择器与发送，看着就不是
              「一个坏掉的输入框」。有宿主时行尾附一个不起眼的 [新建对话]（渠道端没有建会话的能力） */}
          {isLegacy ? (
            legacyNotice
          ) : (
            <>
              {/* 卡片顶格：待处理输入面板（自身无边框/阴影，只用 border-b 与输入区分隔） */}
              {accessory}

              {/* 被中断的运行（P3-12）：横幅 +「继续」，提示行在横幅可见时恒显示（PIN-20） */}
              {isInterrupted && (
                <div
                  data-interrupted-banner=""
                  className="px-3 pt-2.5 pb-2 border-b border-border-secondary/40"
                >
                  <div className="flex items-center gap-2">
                    <CirclePause size={14} className="flex-shrink-0 text-warning" />
                    <span
                      data-interrupted-text=""
                      className="flex-1 min-w-0 text-xs text-text-primary"
                    >
                      {t('run.interruptedBanner')}
                    </span>
                    <button
                      type="button"
                      data-interrupted-continue=""
                      onClick={handleContinue}
                      disabled={continuingFor === activeSessionId || isAgentClosing}
                      className={`flex-shrink-0 px-2.5 py-1 rounded-lg text-[11px] transition-colors ${
                        continuingFor === activeSessionId || isAgentClosing
                          ? 'bg-bg-hover text-text-tertiary cursor-not-allowed'
                          : 'bg-accent text-white hover:bg-accent-hover'
                      }`}
                    >
                      {t('run.interruptedContinue')}
                    </button>
                  </div>
                  <div
                    data-interrupted-hint=""
                    className="mt-1 pl-[22px] text-[11px] text-text-tertiary"
                  >
                    {t('run.interruptedHint')}
                  </div>
                </div>
              )}

              {/* 图片预览条 */}
              {pendingImages.length > 0 && (
                <div className="flex gap-2 px-3 pt-3 pb-1 overflow-x-auto">
                  {pendingImages.map((img, idx) => (
                    <div key={idx} className="relative flex-shrink-0 group/img">
                      <img
                        src={img.preview}
                        alt={`附图 ${idx + 1}`}
                        className="w-16 h-16 object-cover rounded-lg border border-border-primary"
                      />
                      <button
                        onClick={() => removePendingImage(idx)}
                        aria-label={t('common.delete')}
                        // 触屏没有悬浮：常驻且放大
                        className={`absolute -top-1.5 -right-1.5 rounded-full bg-error text-white flex items-center justify-center transition-opacity ${
                          touch ? 'w-6 h-6' : 'w-4 h-4 opacity-0 group-hover/img:opacity-100'
                        }`}
                      >
                        <X size={touch ? 13 : 10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {shownSendError && (
                <div data-send-error className="px-4 pt-2 text-xs text-error break-words">
                  {sendError?.notice
                    ? shownSendError
                    : t('input.sendFailed', { error: shownSendError })}
                </div>
              )}

              <RedactionHintBar
                items={hints.items}
                touch={touch}
                onHide={hideHinted}
                onDismiss={hints.dismiss}
              />

              <div
                data-composer-single-row={touchSingleRow ? '' : undefined}
                className={
                  touchSingleRow
                    ? 'flex items-end gap-1.5 px-1.5 py-1.5'
                    : compactSingleRow
                      ? 'flex items-end gap-1.5 px-2 py-1'
                      : undefined
                }
              >
                {singleRow && attachButton && (
                  <div
                    className={`flex items-center flex-shrink-0 ${
                      compactSingleRow ? 'pb-0.5' : ''
                    }`}
                  >
                    {attachButton}
                  </div>
                )}
                <div className={singleRow ? 'relative flex-1 min-w-0' : 'relative'}>
                  {/* 斜杠命令自动补全浮层 */}
                  {slash.showPopover && (
                    <SlashCommandPopover
                      filter={slash.filter}
                      commands={commands}
                      onSelect={handleSlashSelect}
                      selectedIndex={slash.selectedIndex}
                    />
                  )}

                  {/* @ 工作区文件引用自动补全浮层 */}
                  {at.showPopover && (
                    <AtMentionPopover
                      suggestions={at.suggestions}
                      onSelect={applyAtSelect}
                      selectedIndex={at.selectedIndex}
                    />
                  )}

                  {/* 斜杠命令芯片：绝对定位在 textarea 首行，text-indent 让出空间 */}
                  {slashChip && (
                    <span
                      ref={chipRef}
                      className={`absolute z-10 pointer-events-auto text-sm ${
                        singleRow ? 'left-1.5 top-1.5' : 'left-4 top-2'
                      }`}
                    >
                      <TokenChip
                        token={{
                          type: 'cmd',
                          id: slashChip.commandId,
                          displayText: `/${slashChip.commandId}`,
                          payload: expandCommandTemplate(slashChip.template, inputText.trim()),
                          name: slashChip.name
                        }}
                      />
                    </span>
                  )}

                  {/* @ 引用 / 粘贴芯片镜像层：覆于 textarea 之上，仅把命中画成胶囊（其余文字透明露出下层，逐字对齐） */}
                  <MentionHighlighter
                    ref={backdropRef}
                    text={inputText}
                    mentions={at.mentions}
                    pasteChips={paste.chips}
                    secretChips={secrets.chips}
                    hintSpans={hints.spans}
                    className={`absolute inset-0 z-[2] pointer-events-none select-none overflow-hidden whitespace-pre-wrap break-words text-sm text-transparent ${
                      touchSingleRow
                        ? 'px-1.5 py-1.5 leading-6'
                        : compactSingleRow
                          ? 'px-2 py-1.5'
                          : 'px-4 pt-2 pb-2'
                    }`}
                    style={{
                      minHeight: `${effectiveMinH}px`,
                      textIndent: chipWidth > 0 ? `${chipWidth + 4}px` : undefined
                    }}
                  />

                  <textarea
                    ref={textareaRef}
                    value={inputText}
                    onChange={(e) => handleInputChange(e.target.value, e.target.selectionStart)}
                    onKeyDown={handleKeyDown}
                    onPaste={handleTextareaPaste}
                    onScroll={(e) => {
                      if (backdropRef.current)
                        backdropRef.current.scrollTop = e.currentTarget.scrollTop
                    }}
                    disabled={sendBlocked}
                    placeholder={
                      // 旧格式会话根本不渲染输入框（P4-01），这里的只读提示只给 durable + `send:false`
                      sendBlocked
                        ? t('chat.legacySessionReadOnly')
                        : isAgentClosing
                          ? t('input.placeholderClosing')
                          : isStreaming
                            ? t('input.placeholderSteer')
                            : touch
                              ? // 手机：没有拖放，也没有 Shift+回车（回车本身就是换行）
                                t('input.placeholderTouch')
                              : slashChip
                                ? slashChip.kind === 'builtin' &&
                                  slashChip.commandId === GOAL_COMMAND_ID
                                  ? t('goal.placeholder')
                                  : slashChip.kind === 'builtin' &&
                                      slashChip.commandId === COMPACT_COMMAND_ID
                                    ? t('compact.placeholder')
                                    : t('input.placeholder')
                                : pathOfFile
                                  ? t('input.placeholderFiles')
                                  : modelSupportsVision
                                    ? t('input.placeholderVision')
                                    : t('input.placeholder')
                    }
                    rows={1}
                    style={{
                      minHeight: `${effectiveMinH}px`,
                      textIndent: chipWidth > 0 ? `${chipWidth + 4}px` : undefined
                    }}
                    className={`block relative z-[1] w-full bg-transparent text-sm text-text-primary placeholder:text-text-tertiary resize-none outline-none overflow-y-auto ${
                      touchSingleRow
                        ? 'px-1.5 py-1.5 leading-6'
                        : compactSingleRow
                          ? 'px-2 py-1.5'
                          : 'px-4 pt-2 pb-2'
                    }`}
                  />
                </div>
                {touchSingleRow && (
                  <div className="flex items-center flex-shrink-0">{sendStopButtons}</div>
                )}
                {compactSingleRow && (
                  <div className="flex items-center gap-1 pb-0.5 flex-shrink-0 text-text-tertiary whitespace-nowrap">
                    <div className="max-w-[140px] min-w-0 flex items-center">
                      <ModelPicker readonly={!canEdit} />
                    </div>
                    <RuntimeEnvBadge readonly={isStreaming || isAgentClosing} iconOnly />
                    <ContextIndicator
                      sessionId={activeSessionId}
                      fallbackMaxContextTokens={maxContextTokens}
                      fallbackUsedContextTokens={usedContextTokens}
                      modelKey={activeModel || undefined}
                    />
                    {sendStopButtons}
                  </div>
                )}
              </div>

              {/* 底部工具行（桌面与 iPad 宽屏）：选择器居左；右侧为上下文用量环，最右为发送/停止 */}
              {!singleRow && (
                <div
                  data-composer-toolbar=""
                  className={`@container flex items-center text-text-tertiary whitespace-nowrap ${
                    touch ? 'gap-2 px-2.5 pb-2.5 pt-1' : 'gap-1.5 px-2 pb-1.5 pt-0.5'
                  }`}
                >
                  {attachButton}
                  {pickers}

                  {/* 弹性空白 → 把右侧按钮簇推到最右 */}
                  <span className="flex-1" />

                  {/* 统一上下文入口（用量环 + 百分比 + 变更提示点；点击展开磨砂详情浮窗） */}
                  <ContextIndicator
                    sessionId={activeSessionId}
                    fallbackMaxContextTokens={maxContextTokens}
                    fallbackUsedContextTokens={usedContextTokens}
                    modelKey={activeModel || undefined}
                  />

                  {sendStopButtons}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** 内联 Token 的全文（粘贴芯片）也换一遍：乐观占位气泡里不出现要藏的真值 */
function maskTokenPayloads(
  tokens: Record<string, InlineToken>,
  mask: (text: string) => string
): Record<string, InlineToken> {
  return Object.fromEntries(
    Object.entries(tokens).map(([uid, token]) => [uid, { ...token, payload: mask(token.payload) }])
  )
}
