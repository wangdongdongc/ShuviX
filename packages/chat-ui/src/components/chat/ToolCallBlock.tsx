import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DiffViewer } from './DiffViewer'
import { StepRow } from './StepRow'
import { TerminalView } from './TerminalView'
import {
  Terminal,
  FileText,
  FilePen,
  FileOutput,
  Wrench,
  Check,
  CheckCircle2,
  X,
  Loader2,
  CirclePause,
  ShieldAlert,
  MessageCircleQuestion,
  BookOpen,
  FolderTree,
  Search,
  FileSearch2,
  Monitor,
  Container,
  Copy,
  Package,
  Clock,
  Database,
  Palette,
  GitBranch,
  Globe,
  Code,
  SquareTerminal,
  Eye,
  Archive,
  Lightbulb,
  Puzzle,
  SlidersHorizontal,
  ListChecks,
  Image,
  Bot,
  FolderInput,
  Trash2,
  type LucideIcon
} from 'lucide-react'
import {
  useChatStore,
  type ToolResultDetails,
  type ToolPresentation,
  type FormItemRenderer
} from '../../stores/chatStore'
import { buildToolSummary } from '@shuvix/chat-protocol/toolSummaries'
import {
  fallbackToolPresentation,
  parseBuiltinMcpToolName
} from '@shuvix/chat-protocol/builtinMcpPresentations'
import {
  isBackgroundCall,
  isShellCommandDetails,
  toolResultImage
} from '@shuvix/chat-protocol/types/chatMessage'
import type { NestedToolRunView } from '@shuvix/chat-protocol/types/sessionView'
import { ToolImageThumb } from './ToolImageThumb'
import { CodeView } from '../code/CodeView'
import { copyToClipboard } from '../../utils/clipboard'
import { CODE_MAX_H, DETAIL_PRE_CLASS, STREAM_PRE_CLASS } from './detailViewport'
import { AnsweredByParentBadge, BackgroundBadge, BgTaskRowState } from './BgTaskTag'
import { ReviewedMark, ReviewingIcon } from './ReviewTag'
import { UnattendedMark } from './UnattendedMark'
import { isUnattendedResult } from '@shuvix/chat-protocol/unattended'
import { InvocationView } from './SandboxTag'
import { toolReviewOf } from '@shuvix/chat-protocol/types/toolReview'
import { toolAnswersOf } from '@shuvix/chat-protocol/types/toolAnswer'
import { AskRecord, ToolAnswerInline, ToolAnswerLines } from './AnswerRecords'
import { BackgroundNoticeRow } from './BackgroundNoticeRow'
import { BACKGROUND_NOTICE_TOOL_NAME, backgroundNoticeOfArgs } from './conversationItems'
import { clipLine } from '../../utils/clipLine'
import { RedactedText } from './RedactedText'
import { useRestoreForCopy } from '../../hooks/useRedaction'
import { trimPartialPlaceholder } from '@shuvix/chat-protocol/utils/redactionPlaceholders'

/** lucide 图标名 → 组件映射（按需扩展） */
const ICON_MAP: Record<string, LucideIcon> = {
  Terminal,
  FileText,
  FilePen,
  FileOutput,
  Wrench,
  Check,
  CheckCircle2,
  X,
  MessageCircleQuestion,
  BookOpen,
  FolderTree,
  Search,
  FileSearch2,
  Monitor,
  Container,
  Copy,
  Package,
  Clock,
  Database,
  Palette,
  GitBranch,
  Globe,
  Code,
  SquareTerminal,
  Eye,
  Archive,
  Lightbulb,
  Puzzle,
  SlidersHorizontal,
  ListChecks,
  Image,
  Bot,
  FolderInput,
  Trash2
}

/** 根据图标名查找 lucide 组件，找不到时返回 Wrench */
function resolveLucideIcon(name?: string): LucideIcon {
  if (!name) return Wrench
  return ICON_MAP[name] ?? Wrench
}

/** 按 presentation 配置渲染工具图标（模块级普通函数：图标组件不在 render 内构造）—— 步骤合并行也用它 */
export function renderToolIcon(pres?: ToolPresentation): React.ReactNode {
  const Icon = resolveLucideIcon(pres?.icon)
  return (
    <Icon
      size={12}
      className="flex-shrink-0"
      style={pres?.iconColor ? { color: pres.iconColor } : undefined}
    />
  )
}

/** renderer.language → 文件扩展名（CodeView 的语言懒加载注册表以 ext 为键） */
const LANG_TO_EXT: Record<string, string> = {
  bash: '.sh',
  shell: '.sh',
  sh: '.sh',
  zsh: '.sh',
  powershell: '.ps1',
  python: '.py',
  sql: '.sql',
  typescript: '.ts',
  tsx: '.tsx',
  javascript: '.js',
  jsx: '.jsx',
  json: '.json',
  yaml: '.yaml',
  html: '.html',
  css: '.css',
  xml: '.xml',
  go: '.go',
  rust: '.rs',
  java: '.java',
  c: '.c',
  cpp: '.cpp',
  php: '.php',
  ruby: '.rb'
}

/** 从文件路径取扩展名（含点，小写）；非字符串或无扩展名返回 '' */
function extOfPath(p: unknown): string {
  if (typeof p !== 'string') return ''
  const base = p.split(/[\\/]/).pop() ?? ''
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i).toLowerCase() : ''
}

interface ToolCallBlockProps {
  toolName: string
  toolCallId?: string
  args?: Record<string, unknown>
  result?: string
  /** 工具特定的结构化详情（持久化消息传入） */
  details?: ToolResultDetails
  /** 流式生成中的原始参数文本（generating 状态下使用） */
  streamingArgsText?: string
  status: 'generating' | 'pending' | 'running' | 'done' | 'error' | 'skipped'
}

/**
 * 工具调用块 — 在对话流中内联展示工具调用过程
 * 折叠/展开显示参数和结果；需询问模式下 bash 询问内联卡片
 */
export function ToolCallBlock({
  toolName,
  toolCallId,
  args,
  result,
  details: propDetails,
  streamingArgsText,
  status: propStatus
}: ToolCallBlockProps): React.JSX.Element {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const hostPresentation = useChatStore((s) => s.toolPresentations[toolName])
  // 宿主下发的表里没有的（内置 MCP 工具、退役的旧工具）走 chat-protocol 的兜底呈现
  const presentation = hostPresentation ?? fallbackToolPresentation(toolName, t)

  // 从 store 读取实时工具执行状态，确保状态变更时组件能独立重渲染（从未执行的 skipped 块不匹配同 id 的实时态）
  const liveExec = useChatStore((s) => {
    if (propStatus === 'skipped' || !toolCallId || !s.activeSessionId) return undefined
    const execs = s.sessionToolExecutions[s.activeSessionId]
    return execs?.find((te) => te.toolCallId === toolCallId)
  })
  // 该工具是否有挂起的用户输入请求(命令询问 / SSH 凭证 / ...)
  const hasPendingInput = useChatStore((s) => {
    if (propStatus === 'skipped' || !toolCallId || !s.activeSessionId) return false
    return (s.sessionPendingInputs[s.activeSessionId] || []).some((r) => r.id === toolCallId)
  })
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const status = liveExec?.status || propStatus
  const details = liveExec?.details || propDetails
  // shell 命令真的起了进程才有 sandbox 标记，宿主也才留了「实际执行的命令」
  const shellSandbox = isShellCommandDetails(details) ? details.sandbox : undefined
  // 自动审查：进行中顶替状态图标；放行过的在行尾留一枚盾牌（标记随 details 落盘，重开照样在）
  const reviewing = !!liveExec?.reviewing && status === 'running'
  const reviewNote = status === 'done' ? toolReviewOf(details) : undefined

  // 模型收到的那张图（read 到图片时）——details 走的是磁盘路径，不是 base64
  const modelImage = toolResultImage(details)

  // 写入/编辑成功且有 diff（write 的 diff 与 edit 同款，新建文件即全增行）
  const editDiff =
    status === 'done' && (details?.type === 'edit' || details?.type === 'write')
      ? details.diff
      : undefined
  const hasEditDiff = !!editDiff

  // 根据工具 presentation 配置生成摘要（内置工具和插件工具统一走此路径）
  const { icon, detail } = (() => {
    const ic = 'text-text-tertiary flex-shrink-0'

    // 通用路径：使用 presentation 配置（内置 + 插件工具均一走此路径）
    if (presentation) {
      return buildPresentationSummary(toolName, presentation, args)
    }
    const raw = buildToolSummary(toolName, args)
    return {
      icon: <Wrench size={12} className={ic} />,
      detail: raw ? clipLine(raw.split('\n')[0], 60) : ''
    }
  })()

  // done 不出图标：成功是常态，一列绿勾只会盖过真正需要注意的行（运行中 / 出错 / 待询问）
  const statusConfig: Record<string, React.ReactNode> = {
    generating: <Loader2 size={10} className="animate-spin text-text-tertiary" />,
    pending: null,
    running: <Loader2 size={10} className="animate-spin text-accent" />,
    done: null,
    error: <X size={11} className="text-error" />,
    skipped: <CirclePause size={11} className="text-text-tertiary" data-tool-skipped="" />
  }

  // 当存在挂起的用户输入时,覆盖状态展示为"等待用户响应"(优先级高于 running)；
  // 审查员正在看这次调用时显示「审查中」（它答完才轮到询问卡片或执行）
  // 人自己拒绝的调用：下面那行回答已经带着红叉，工具行不再报一次错（别的失败照旧）
  const answers = toolAnswersOf(details)
  const declinedByYou =
    status === 'error' && answers.some((a) => a.outcome === 'denied' || a.outcome === 'feedback')
  const statusIcon = hasPendingInput ? (
    <ShieldAlert size={11} className="text-warning" />
  ) : reviewing ? (
    <ReviewingIcon />
  ) : declinedByYou ? null : (
    statusConfig[status]
  )

  const codemodeCalls = extractCodemodeCalls(liveExec?.nestedCalls, details)
  const canExpand = !!(
    args ||
    result ||
    hasEditDiff ||
    streamingArgsText ||
    modelImage ||
    codemodeCalls.length > 0
  )
  // 终端形态：presentation 声明 + 确有命令可渲染，否则降级回通用表单形态
  const isTerminalView =
    presentation?.detailView === 'terminal' && typeof args?.command === 'string'

  // 后台形态（bash 的 run_in_background、子会话的后台/超时降级）：标签紧跟图标
  // （那是这次调用的性质，该和工具名挨在一起）。对用户而言两者是同一件事 ——
  // 「这次调用没有等结果，活还在跑」，所以共用同一枚标签，判别收在 isBackgroundCall。
  const isBackground = isBackgroundCall(details)
  // 行尾的实时状态：**凡是这次调用起了后台任务就显示**，不按工具名分类 —— 后台任务枢纽
  // 才是那份实时态的事实源（bash 命令、派生 agent 都在里面），取不到就整块不渲染
  // （同步 bash 不进面板、重启后内存态也没了）。子会话的实时状态在会话列表上
  // （那一行会流式脉冲），不重复搬到这里。
  //
  // 派生 agent 的卡**不再内联转写**：那份转写在后台任务面板里（它在界面上唯一的家），
  // 这里退化成普通工具卡 —— 参数 + 结果文本，结果就是派生 agent 的最终答复。
  // 退化本身不损失什么：内联转写一直是内存态，刷新一次就已经是这个形态了。

  // 无人值守的运行里没人能批 / 没人能答的那一步：行尾一个图标（没人答的 ask 也照普通一行显示，不画成答完的记录）
  const unattended = isUnattendedResult(result)

  // 摘要行内容：图标槽为状态（无状态时落回工具图标），其后名称 + 摘要
  const rowProps = {
    lead: statusIcon ?? undefined,
    icon,
    label: presentation?.label || toolName,
    detail: detail ? <span className="font-mono">{detail}</span> : undefined,
    inlineNote:
      answers.length > 0 ? (
        <ToolAnswerInline notes={answers} />
      ) : status === 'skipped' ? (
        <span
          data-tool-skipped-label=""
          className="text-[10px] text-text-tertiary/70 flex-shrink-0"
        >
          {t('toolCall.skipped')}
        </span>
      ) : undefined,
    badge: isBackground ? (
      <BackgroundBadge />
    ) : details?.type === 'ask' && details.answeredBy ? (
      // 别的会话（父会话或被授权的会话）代答的 ask（§19.5）：一眼看得出这不是用户自己选的
      <AnsweredByParentBadge title={details.answeredBy.title} kind={details.answeredBy.kind} />
    ) : undefined,
    trailing:
      reviewNote || toolCallId || unattended ? (
        <>
          {unattended && <UnattendedMark />}
          {reviewNote && <ReviewedMark note={reviewNote} />}
          {toolCallId && <BgTaskRowState toolCallId={toolCallId} />}
        </>
      ) : undefined
  }

  // `data-tool-name` / `data-tool-status`：工具行在 DOM 上唯一的语义锚点
  // （折叠态只有图标 + i18n 标签，按图标/类名认会随主题与图标表腐化），e2e 据此断言
  const rowData = { 'data-tool-name': toolName, 'data-tool-status': status }

  // 人在审批卡片上的决定：工具行下面一行，折叠与展开都留着
  const answerLines = <ToolAnswerLines notes={answers} />

  // 并入过程区的后台任务完成通知（单条未成组时）：以无图标极简步骤行呈现
  if (toolName === BACKGROUND_NOTICE_TOOL_NAME) {
    const origin = backgroundNoticeOfArgs(args)
    if (origin) return <BackgroundNoticeRow msg={origin} inline />
  }

  // 答完的选择题：问题与答案留在对话里，不再是一行工具调用
  if (status === 'done' && details?.type === 'ask' && !unattended) {
    return (
      <div {...rowData}>
        <AskRecord details={details} args={args} result={result} />
        {answerLines}
      </div>
    )
  }

  if (!expanded) {
    // 单行摘要 — hover 高亮，点击展开；不带外边距，块间距由消息流统一控制
    return (
      <div {...rowData}>
        <StepRow
          {...rowProps}
          expandable={canExpand}
          onClick={() => canExpand && setExpanded(true)}
        />
      </div>
    )
  }

  return (
    <div {...rowData}>
      {/* 展开态 — 摘要行原位不动，详情从下方长出（与思考 / 分组同一形态，避免展开时跳版） */}
      <StepRow {...rowProps} expandable onClick={() => setExpanded(false)} />
      <div data-tool-detail="" className="mt-1 mb-1.5 rounded-xl bg-bg-tertiary/30 px-3 py-2">
        {/* 外层不限高：diff / 代码 / 裸文本各自是自己那块的唯一滚动主（见 detailViewport.ts） */}
        <div className="py-1 space-y-1.5">
          {/* 流式生成中的参数文本 */}
          {streamingArgsText && (
            <pre className={STREAM_PRE_CLASS}>
              <RedactedText text={trimPartialPlaceholder(streamingArgsText)} />
            </pre>
          )}

          {/* 写入/编辑成功时展示 DiffViewer */}
          {editDiff && <DiffViewer diff={editDiff} />}

          {/* 展开详情 */}
          {!hasEditDiff &&
            !hasPendingInput &&
            (isTerminalView ? (
              /* shell 类工具：命令 + 输出融成一段终端会话，不拆「参数 / 结果」两块 */
              <>
                <TerminalView
                  command={String(args?.command ?? '')}
                  output={result}
                  cwd={isShellCommandDetails(details) ? details.cwd : undefined}
                  host={
                    details?.type === 'ssh'
                      ? details.host
                      : // 内置 ssh server 的 exec：按工具名认，运行中（结果与 details 还没到）也有主机名
                        parseBuiltinMcpToolName(toolName)?.server === 'ssh' &&
                          typeof args?.host === 'string'
                        ? args.host
                        : undefined
                  }
                  exitCode={
                    isShellCommandDetails(details) || details?.type === 'ssh'
                      ? details.exitCode
                      : undefined
                  }
                  sandbox={shellSandbox}
                  running={status === 'running'}
                />
                {shellSandbox && toolCallId && activeSessionId && (
                  <InvocationView sessionId={activeSessionId} toolCallId={toolCallId} />
                )}
              </>
            ) : presentation && args ? (
              <ToolFormDetail presentation={presentation} args={args} result={result} />
            ) : (
              <>
                {args && Object.keys(args).length > 0 && (
                  <div>
                    <div className="text-[10px] text-text-tertiary mb-0.5">
                      {t('toolCall.params')}
                    </div>
                    <pre className={DETAIL_PRE_CLASS}>
                      <RedactedText
                        text={typeof args === 'string' ? args : JSON.stringify(args, null, 2)}
                      />
                    </pre>
                  </div>
                )}
                {result && (
                  <div>
                    <div className="text-[10px] text-text-tertiary mb-0.5">
                      {t('toolCall.result')}
                    </div>
                    <pre className={DETAIL_PRE_CLASS}>
                      <RedactedText text={result} />
                    </pre>
                  </div>
                )}
              </>
            ))}

          {/* 嵌套调用列表（codemode 运行中来自 liveExec.nestedCalls，落盘后来自 details.calls） */}
          {codemodeCalls.length > 0 && <CodemodeCallsList items={codemodeCalls} />}

          {/* 模型收到的那张图：跟在结果之后。只在展开态挂载 —— 见 ToolImageThumb 注释 */}
          {modelImage && <ToolImageThumb image={modelImage} />}
        </div>
      </div>
    </div>
  )
}

// ─── 折叠态摘要生成（基于 presentation 配置） ─────────

/** 根据 presentation 配置生成折叠态图标 + 摘要文本 */
function buildPresentationSummary(
  toolName: string,
  pres: ToolPresentation,
  args?: Record<string, unknown>
): { icon: React.ReactNode; detail: string } {
  const Icon = resolveLucideIcon(pres.icon)
  const iconColor = pres.iconColor

  // 摘要文本：toolSummaries 注册的摘要函数生成，取首行并限长
  const raw = buildToolSummary(toolName, args)
  const summary = raw ? clipLine(raw.split('\n')[0], 60) : ''

  return {
    icon: (
      <Icon
        size={12}
        className="flex-shrink-0"
        style={iconColor ? { color: iconColor } : undefined}
      />
    ),
    detail: summary
  }
}

// ─── 展开态详情渲染（基于 presentation.formItems） ────

/** 根据 formItems 配置渲染展开态表单详情 */
function ToolFormDetail({
  presentation: pres,
  args,
  result
}: {
  presentation: ToolPresentation
  args: Record<string, unknown>
  result?: string
}): React.JSX.Element {
  const { t } = useTranslation()

  const items = pres.formItems ?? []
  const declaredFields = new Set(items.map((fi) => fi.field))
  const undeclaredFields =
    pres.showUndeclaredFields === false
      ? []
      : Object.keys(args).filter((k) => !declaredFields.has(k))
  // code renderer 未指定 language 时，按 args.path 的扩展名推导语言（write/edit 等文件工具）
  const fallbackExt = extOfPath(args.path)

  return (
    <>
      {/* 声明的表单项，按声明顺序 */}
      {items.map((fi) => {
        const val = args[fi.field]
        if (val == null) return null
        return (
          <FormItem
            key={fi.field}
            label={fi.label}
            renderer={fi.renderer ?? { type: 'text' }}
            value={val}
            fallbackExt={fallbackExt}
          />
        )
      })}

      {/* 未声明的 args 字段，以 text 形式追加 */}
      {undeclaredFields.map((field) => {
        const val = args[field]
        if (val == null) return null
        return <FormItem key={field} label={field} renderer={{ type: 'text' }} value={val} />
      })}

      {/* 执行结果 */}
      {result && (
        <div>
          <div className="text-[10px] text-text-tertiary mb-0.5">{t('toolCall.result')}</div>
          <pre className={DETAIL_PRE_CLASS}>
            <RedactedText text={result} />
          </pre>
        </div>
      )}
    </>
  )
}

// ─── 表单项渲染器 ──────────────────────────────────────

/** 单个表单项 — 按 renderer.type 分发渲染 */
function FormItem({
  label,
  renderer,
  value,
  fallbackExt
}: {
  label?: string
  renderer: NonNullable<FormItemRenderer>
  value: unknown
  /** code renderer 未指定 language 时的扩展名兜底（从 args.path 推导） */
  fallbackExt?: string
}): React.JSX.Element | null {
  switch (renderer.type) {
    case 'code': {
      const ext = renderer.language
        ? (LANG_TO_EXT[renderer.language.toLowerCase()] ?? '')
        : (fallbackExt ?? '')
      return (
        <CodeFormItem
          label={label}
          code={String(value)}
          language={renderer.language}
          ext={ext}
          // 对话流里的代码预览是「扫一眼」而非编辑：默认软换行，省掉一条横向滚动条
          wrap={renderer.wrap ?? true}
          lineNumbers={renderer.lineNumbers ?? String(value).includes('\n')}
        />
      )
    }
    case 'text':
    default:
      return <TextFormItem label={label} value={value} />
  }
}

/** code 渲染器 — CodeMirror 只读代码视图（与文件面板预览同款）+ 复制按钮 */
function CodeFormItem({
  label,
  code,
  language,
  ext,
  wrap,
  lineNumbers
}: {
  label?: string
  code: string
  language?: string
  ext: string
  wrap: boolean
  lineNumbers: boolean
}): React.JSX.Element | null {
  const [copied, setCopied] = useState(false)
  const restore = useRestoreForCopy()

  if (!code) return null

  const handleCopy = (): void => {
    copyToClipboard(restore(code))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="relative group/code">
      <div
        className="flex items-center justify-between px-2 py-0.5 text-[10px] text-text-tertiary rounded-t"
        style={{ background: 'color-mix(in srgb, var(--color-bg-tertiary) 60%, transparent)' }}
      >
        <span className="font-medium uppercase tracking-wider">
          {language || ext.replace('.', '') || label || 'code'}
        </span>
        <button
          onClick={handleCopy}
          className="flex items-center gap-1 hover:text-text-secondary transition-colors"
        >
          {copied ? <Check size={9} className="text-success" /> : <Copy size={9} />}
        </button>
      </div>
      {/* thin-scrollbar 一并作用于内部 .cm-scroller —— CodeMirror 自己是这块的唯一滚动主 */}
      <div className="rounded-b overflow-hidden border border-border-secondary/40 border-t-0 thin-scrollbar">
        <CodeView
          content={code}
          ext={ext}
          wrap={wrap}
          lineNumbers={lineNumbers}
          maxHeight={CODE_MAX_H}
        />
      </div>
    </div>
  )
}

/** text 渲染器 — 带标签的纯文本 */
function TextFormItem({ label, value }: { label?: string; value: unknown }): React.JSX.Element {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return (
    <div>
      {label && <div className="text-[10px] text-text-tertiary mb-0.5">{label}</div>}
      <pre className={DETAIL_PRE_CLASS}>
        <RedactedText text={text} />
      </pre>
    </div>
  )
}

interface CodemodeCallItem {
  key: string
  name: string
  args?: string
  status: 'running' | 'ok' | 'error'
  durationMs?: number
  error?: string
}

/** 统一抽取嵌套调用：运行中优先看 `liveExec.nestedCalls`，落盘后读 `CodemodeToolDetails.calls` */
function extractCodemodeCalls(
  nestedCalls: readonly NestedToolRunView[] | undefined,
  details: ToolResultDetails | undefined
): CodemodeCallItem[] {
  if (nestedCalls && nestedCalls.length > 0) {
    return nestedCalls.map((item) => ({
      key: item.callId,
      name: item.name,
      status: item.status === 'done' ? (item.isError ? 'error' : 'ok') : 'running',
      durationMs: item.durationMs,
      error: item.error
    }))
  }
  const rawCalls = (details as { calls?: unknown } | undefined)?.calls
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return []
  const items: CodemodeCallItem[] = []
  for (let i = 0; i < rawCalls.length; i++) {
    const entry = rawCalls[i]
    if (typeof entry !== 'object' || entry === null) continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.name !== 'string') continue
    const status: CodemodeCallItem['status'] =
      rec.status === 'ok' ? 'ok' : rec.status === 'running' ? 'running' : 'error'
    items.push({
      key: String(rec.id ?? i),
      name: rec.name,
      args: typeof rec.args === 'string' ? rec.args : undefined,
      status,
      durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : undefined,
      error: typeof rec.error === 'string' ? rec.error : undefined
    })
  }
  return items
}

function CodemodeCallsList({ items }: { items: readonly CodemodeCallItem[] }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div>
      <div className="text-[10px] text-text-tertiary mb-0.5">
        {t('toolCall.codemodeCalls', { count: items.length })}
      </div>
      <div className="space-y-0.5 rounded-lg bg-bg-tertiary/35 px-2.5 py-1.5 text-[11px]">
        {items.map((item) => (
          <div key={item.key} className="flex items-start gap-1.5 leading-snug">
            <span className="mt-0.5 flex-shrink-0">
              {item.status === 'running' ? (
                <Loader2 size={10} className="animate-spin text-accent" />
              ) : item.status === 'error' ? (
                <X size={10} className="text-error" />
              ) : (
                <Check size={10} className="text-success" />
              )}
            </span>
            <span className="font-mono text-text-primary flex-shrink-0">{item.name}</span>
            {item.args && (
              <span className="font-mono text-text-tertiary truncate">
                {clipLine(item.args, 80)}
              </span>
            )}
            {item.durationMs !== undefined && (
              <span className="ml-auto text-[10px] text-text-tertiary flex-shrink-0">
                {item.durationMs}ms
              </span>
            )}
            {item.error && (
              <span className="text-error truncate" title={item.error}>
                {clipLine(item.error, 80)}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
