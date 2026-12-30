/**
 * 薄 page-object 层 —— DOM 断言集中在此，选择器坏了只修一处。
 * 约定：断言优先走 IPC（window.api.*）；只有「确实在验证 UI 呈现」时才用这里。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { CdpClient } from './cdp'
import { sleep, until } from './cdp'

// ─────────────────────────────────────────────────────────────────────────
// 主窗对话区 + 侧栏会话列表
//
// 断言优先走 IPC（`window.api.message.list` / 事件收集器）；这里只放「确实在验证
// 呈现」的部分。两条锚点原则：
//   - 消息条目按 `data-msg-*` 认（MessageRenderer 根节点），工具行按 `data-tool-*` 认；
//     它们是对话区唯一与配色/图标/文案无关的钩子。
//   - 其余（气泡正文、思考块、用量、待处理面板）按**结构**认，绝不认 i18n 文案。

/** 对话流里的一个可见条目（含流式合成占位项 `streaming-live`） */
export interface ChatItem {
  /** 投影契约里的消息 id —— 一条 entry 一条消息，id 就是 entry id */
  id: string
  role: string
  type: string
  /** 该条目屏幕上的主文本（助手正文 / 用户气泡正文 / 错误行文案） */
  text: string
}

/**
 * 乐观占位气泡（还没落库的那条用户消息）的快照。
 *
 * id 固定是 `pending-prompt`（chat-ui 的 `PENDING_PROMPT_ID`）—— 它**不是** entry id，
 * 树上还没有这条消息，所以气泡上不给回退，且压淡一档（`data-msg-pending`）。
 */
/** 对话流末尾的一条排队气泡（MessageRenderer 的 `data-queue-row`，P3-11） */
export interface QueueRowShot {
  submissionId: number
  /** steer = 立即，followUp = 追加 */
  mode: string
  text: string
}

export interface PendingPromptShot extends ChatItem {
  /** 压淡标记（UserBubble 的 `data-msg-pending`）：还没落库的可见信号 */
  pendingLook: boolean
  /** 气泡里有没有回退按钮 —— 占位不该有：回退的目标 entry 还不存在 */
  rollback: boolean
}

/** 工具行快照（ToolCallBlock 的 data-tool-*） */
/** 步骤合并行（StepGroup）的快照 */
export interface ChatStepGroup {
  state: 'collapsed' | 'expanded'
  /** 合并进这一行的步骤数（思考 / 已完成的工具调用） */
  size: number
  /** 折叠行上可见的错误徽章计数；没有徽章时为 0 */
  errorCount: number
  /** 合并行头一行的文本（标签 / 步骤序列 + 摘要 + 计数） */
  text: string
}

/** 系统通知行（SystemNoticeRow）的快照 */
export interface ChatSystemNotice {
  kind: 'compaction' | 'background' | 'instruction'
  state: 'collapsed' | 'expanded'
  /** 整行（含展开正文）的文本 */
  text: string
}

export interface ChatToolRow {
  name: string
  status: string
}

/**
 * 工具行的完整快照（ToolCallBlock → StepRow）—— 「这一行画成了什么样」：
 * 呈现（图标 / 标签 / 摘要）是内置 MCP 工具那张兜底呈现表的出口，状态图标会顶替类型图标。
 */
export interface ChatToolRowShot extends ChatToolRow {
  /** 标签位文本（工具显示名；随界面语言变） */
  label: string
  /**
   * 图标槽里那枚 lucide 图标的类名（如 `lucide-globe`）。状态图标（运行中 / 出错 / 待询问）
   * 会顶替类型图标 —— 这里读到的就是屏幕上那一枚；没有图标槽时为空串。
   */
  icon: string
  /** 摘要位文本（`buildToolSummary` 的首行，限长 60） */
  detail: string
  /** 图标槽是待询问的盾牌（`lucide-shield-alert`）：这一行有一条挂着的询问，按 toolCallId 认领 */
  awaiting: boolean
  /** 这一行在一个展开的步骤合并行里（StepGroup 展开后逐条列出的原始行） */
  inGroup: boolean
  /**
   * 展开之后的终端形态详情（chat-ui TerminalView，`data-terminal-view`）的全文 —— 提示符行
   * （主机 / 目录 + 命令）连同输出；没展开、或这一行的详情不是终端形态时为 null。
   */
  terminal: string | null
  /**
   * 「父会话代答」标签（ask 卡，`[data-answered-by-parent]`）的悬停提示（`title`，带父会话标题；随界面语言变）——
   * 这一行没有那枚标签时为 null。只认属于这一行自己的标签（不认嵌套在它详情里的别的工具行）
   */
  answeredByParent: string | null
}

/** 步骤合并行（StepGroup）的完整快照 */
export interface ChatStepGroupShot extends ChatStepGroup {
  /** 头行图标（全是同一个工具时有；混合段不出图标 → 空串） */
  icon: string
  /** 标签位：同一工具时是工具显示名；混合段是「每种工具各几次」（`浏览器 ×3`） */
  label: string
  /** 摘要位：各次调用摘要去重后以 ` · ` 拼接，限长 60 */
  detail: string
  /** 计数徽章（`data-group-count`）上的数字 */
  count: number
}

/** 输入卡片顶上那张询问卡片（AskForm）的快照 */
export interface PendingAskShot {
  /** 标题：路径类是「读取 / 写入文件」一类的动作名，其余是工具显示名（随界面语言变） */
  title: string
  /** 标题前那枚图标的 lucide 类名 */
  icon: string
  /** 工具自己给的一句话说明（`request.description`） */
  description: string
  /** 预览块的文字：路径类是那条路径，其余是命令原文 */
  preview: string
}

/**
 * 询问卡片上的审查意见（chat-ui ReviewOpinion，`data-ask-review`）的快照 —— 审查员看过这次操作、
 * 决定交给人时附在命令上方的那一块：风险小标签 + 一句话 summary + 「理由」一行。
 */
export interface AskReviewShot {
  /** 容器上的风险等级（`data-ask-review` 的值：low / medium / high / critical） */
  risk: string
  /** 风险小标签的文字（随界面语言变） */
  riskLabel: string
  /** 审查员写给人看的那句话 */
  summary: string
  /** 理由一行去掉前面那个标签之后的正文；没写理由时为空串 */
  reason: string
  /** 整块的文字 */
  text: string
}

/**
 * 工具行上的自动审查标记（chat-ui ReviewTag）：状态槽里的「审查中」（`data-tool-reviewing`，
 * 由 ChatEvent `tool_review` 维护），与行尾的「已审查」盾牌（`data-tool-reviewed="<risk>"`，
 * 来自工具结果 details 上的保留键 —— 实时与重开会话读的是同一份）。
 */
export interface ToolReviewMarkShot {
  name: string
  status: string
  /** 摘要位文本（同名的几行靠它分开） */
  detail: string
  /** 状态槽此刻是「审查中」 */
  reviewing: boolean
  /** 行尾「已审查」盾牌的风险；没有这枚盾牌时为 null */
  reviewed: string | null
}

/** 视口坐标里的一个矩形（CDP `Page.captureScreenshot` 的 clip 用） */
export interface ViewportRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * 屏幕上一张图的快照 —— 「它显示的是哪一份文件」是这组断言的核心。
 *
 * 工具卡片里的模型图走 `shuvix-preview://`（主进程流式读盘，零 base64 进渲染进程），
 * 路径在 URL 的 query 里；右侧预览面板的图片走 data: URL（另一条既有实现），路径只能
 * 从 `alt` 取 —— 故 `path` 两种来源都认。`src` 只留头部：data: URL 可能有几 MB，
 * 整串搬过 CDP 没有意义，够看出协议即可。
 */
export interface ToolImageShot {
  /** src 的前 120 字符（够辨认协议） */
  src: string
  path: string
  naturalWidth: number
  naturalHeight: number
  complete: boolean
}

/**
 * 末条助手气泡里**真正落进 DOM 的标记**的快照 —— markdown 白名单闸的 e2e 判据。
 *
 * 单测断的是 hast 树，证不了「树过了 React 之后 DOM 里是什么」；这份快照就是那一半。
 * 两条认法上的坑，写在类型上免得再踩：
 *   - `.markdown-body` 里**合法地**有 lucide 的 `<svg>`（代码块的复制按钮），所以永远
 *     不要断言「气泡里没有 svg」—— 要么数 `svg script`，要么数可执行标签本身；
 *   - 文本一律取 `textContent`：`innerText` 在这里实测回空串。
 */
export interface BubbleMarkup {
  /** 气泡正文（textContent） */
  text: string
  /** 气泡里出现过的元素名（去重、字典序） */
  tags: string[]
  /** 气泡内 script / style / link / iframe / object / embed / form 的总个数 */
  executable: number
  /** 气泡内 `svg script` 的个数（`<svg>` 本身不算 —— 见上） */
  svgScripts: number
  /** 气泡内计算样式为 position: fixed 的元素个数（整屏遮罩的判据） */
  fixed: number
  /** 气泡里每个 `<a>` 的 href（拿不到 href 的记空串） */
  hrefs: string[]
}

/** 「气泡有没有影响到整个窗口」的判据 —— 全局样式表、body 计算样式、输入框可点性 */
export interface WindowMarkup {
  /** `document.styleSheets.length`（气泡里的 `<style>` 活下来就会 +1） */
  styleSheets: number
  /** `getComputedStyle(document.body).outlineWidth` —— 全局 CSS 注入的可见信号 */
  bodyOutlineStyle: string
  /** 输入框正中 `elementFromPoint` 命中的元素名（遮罩存在时命中的是遮罩） */
  composerHitTag: string
  /** 那一击是不是落在输入框自己身上 */
  composerReachable: boolean
}

/** 页内被「执行」过的痕迹 —— 非空证与它同取一次 eval，见 `pwnMarks` */
export interface PwnMarks {
  /** `window.__PWNED__` 里记下的 id（未被写过时为空数组） */
  hits: string[]
  /**
   * `typeof window.api.terminal` —— **必须**和 hits 同一次 eval 取。
   * 没有它，「hits 是空的」也可能只是因为跑在一个根本没有特权面的页面上。
   */
  apiTerminal: string
}

/** 「被中断」横幅的快照 */
export interface InterruptedBannerShot {
  text: string
  hint: string
  continueDisabled: boolean
}

/** 旧格式会话横幅（P4-01，`data-legacy-banner`）的快照 */
export interface LegacyBannerShot {
  /** 横幅文案（`data-legacy-text`） */
  text: string
  /** 横幅里的按钮个数（横幅只是一行说明，没有任何操作 → 0） */
  buttons: number
  /**
   * 输入卡片里横幅之外还有几个直接子元素（对话抽屉插槽不计 —— 主聊天区没有它）。旧格式会话的卡片里
   * 只剩横幅：没有输入框、选择器、发送，所以是 0
   */
  cardSiblings: number
}

/** 输入框本身的状态（textarea 的 disabled / placeholder） */
export interface ComposerShot {
  /** 有没有 textarea（会话没选中时没有；旧格式会话的卡片里只有只读横幅，也没有） */
  present: boolean
  disabled: boolean
  placeholder: string
}

export interface ChatPane {
  /**
   * 输入卡片就绪（会话已选中、ChatView 已挂载）：输入框在，或者是旧格式会话 —— 它的卡片里只有只读横幅
   * （P4-01），没有输入框可等
   */
  ready(): Promise<void>

  /** 往输入框填字（native value setter + input 事件，走 React 的 onChange） */
  type(text: string): Promise<void>
  /**
   * 像人那样打字：先把焦点与光标放到输入框文末，再经 CDP `Input.insertText` 打进去（可信输入）—— 输入框里的光标是
   * 浏览器自己维护的那一个（`type` 在失焦的输入框上改值，之前聚焦过的话 Chromium 记着的光标会在下一次右键时归零）
   */
  typeTrusted(text: string): Promise<void>
  /** 把光标（选区折叠）设到指定字符位置 —— 退格整体删引用等用例需要光标紧贴引用尾部 */
  setCaret(pos: number): Promise<void>
  /** 输入框镜像层（MentionHighlighter）画出的胶囊明文（含前导 @，与底层 textarea 逐字一致） */
  composerChips(): Promise<string[]>
  /** 焦点在不在输入框（第一个 textarea）上 */
  composerFocused(): Promise<boolean>
  /** 敲回车（走 React 的 onKeyDown → handleSend / handleSteer） */
  pressEnter(): Promise<void>
  /** 往输入框派发任意按键（弹层方向键导航等；只走 keydown，不改 value） */
  pressKey(key: string): Promise<void>
  /** type + pressEnter */
  typeAndSend(text: string): Promise<void>
  /** 点发送按钮（禁用态下浏览器本就不派发 onClick，用于验证「点不动」） */
  clickSend(): Promise<void>
  /** 输入卡片里那行发送失败的文字（`[data-send-error]`；没有 = null） */
  sendError(): Promise<string | null>
  /** 运行中点某个档位按钮（`data-queue-tier`：steer = 立即，followUp = 追加） */
  clickQueueTier(tier: 'steer' | 'followUp'): Promise<void>
  /** 对话流末尾的排队气泡（没有 = 空数组） */
  queueRows(): Promise<QueueRowShot[]>
  /** 点某条排队气泡的撤回按钮 */
  withdrawQueued(submissionId: number): Promise<void>
  inputValue(): Promise<string>
  /** 发送按钮（lucide-send）是否禁用 */
  sendDisabled(): Promise<boolean>
  /** 流式态：`streaming-live` 合成占位项存在 ⟺ isStreaming */
  isBusy(): Promise<boolean>
  /**
   * 输入卡片上有没有停止键（aria-label = `input.stopGen`，三种语言都认）。它只跟这一轮：后台任务还在跑、这一轮已经
   * 结束时没有它
   */
  stopButtonShown(): Promise<boolean>
  /** 等到流式结束（上界内不落定即抛）；判据是连续两次都不在流式态，见实现处说明 */
  waitIdle(timeoutMs?: number): Promise<void>
  /** 等到条目数达到 n */
  waitItems(n: number, timeoutMs?: number): Promise<void>
  /** StreamingFooter 的 loading dots 是否在屏 */
  loadingDots(): Promise<boolean>

  items(): Promise<ChatItem[]>
  /**
   * 落定条目（剔除两个合成占位项，便于与 message.list 对齐）：流式占位卡
   * `streaming-live`，以及还没落库的乐观占位 `pending-prompt`。
   */
  settledItems(): Promise<ChatItem[]>
  /** 乐观占位气泡（不在屏时为 null）—— 「发出去了但还没落库」的唯一判据 */
  pendingItem(): Promise<PendingPromptShot | null>
  /**
   * 屏幕上压淡（`data-msg-pending`）的用户气泡个数。
   * 与 `pendingItem` 是两条独立判据：id 换成真实 entry 之后，这个标记也必须一起消失。
   */
  pendingLookCount(): Promise<number>
  /** 某条消息的气泡里有没有回退按钮（占位没有；落库之后有） */
  rollbackVisible(msgId: string): Promise<boolean>
  /**
   * 对话区里的「正在连接 MCP」那一行（AssistantBubble 的 `data-mcp-connecting`）的文本；
   * 不在屏时为 null。**只在对话区内找** —— 工具选择器触发钮上另有一个同名锚点。
   */
  mcpConnectingRow(): Promise<string | null>
  /** 用户气泡内的内联 Token 胶囊文本（TokenChip 的 span[role=button]，读 data-token-display 锚点） */
  tokenBadges(msgId: string): Promise<string[]>
  /** 用户气泡内的附图解码状态 */
  images(): Promise<Array<{ naturalWidth: number; complete: boolean }>>
  /** 思考块数量（ThinkingBlock 的 `data-thinking-block`：role="button" 的 div，只在对话滚动区里数） */
  thinkingBlocks(): Promise<number>
  /** 错误行数量（error_event 条目） */
  errorRows(): Promise<number>
  /**
   * 输入卡片顶上的「被中断」横幅（P3-12，`data-interrupted-banner`）：文案、提示行、[继续] 是否禁用；
   * 不在屏时为 null
   */
  interruptedBanner(): Promise<InterruptedBannerShot | null>
  /** 点横幅上的 [继续]；横幅不在返回 false */
  clickContinue(): Promise<boolean>
  /** 输入卡片顶上的旧格式横幅（P4-01，`data-legacy-banner`）；不在屏时为 null */
  legacyBanner(): Promise<LegacyBannerShot | null>
  /** 输入框（textarea）的 disabled / placeholder；旧格式会话根本没有输入框（`present: false`） */
  composer(): Promise<ComposerShot>
  /**
   * 对话区里还剩的「改写历史」控件：回退（lucide-rotate-ccw）、重新生成（lucide-refresh-cw）、
   * 编辑（lucide-pencil / lucide-square-pen）各几颗。只在对话滚动区里数 —— 侧栏、顶栏另有同名图标
   */
  historyControls(): Promise<{ rollback: number; regenerate: number; edit: number }>
  /**
   * 对话区里「从这里分支」按钮（AssistantBubble 的 `data-fork-reply`）的个数。悬停才浮现（opacity），但在 DOM
   * 里 —— 给不给入口就看它在不在。只在对话滚动区里数
   */
  forkReplyCount(): Promise<number>
  /**
   * 点某张助手卡（`data-msg-id` = 卡的最后一条消息）上的「从这里分支」；卡或按钮不在返回 false。
   * 程序化点击，opacity-0 不碍事
   */
  clickForkReply(msgId: string): Promise<boolean>
  /** StreamingFooter 里的重试倒计时行（`data-run-retry`）的文本；不在屏时为 null */
  retryRow(): Promise<string | null>
  /** 对话区里各张卡的「重试 ×N」提示（`data-retried-hint`）文本，DOM 序 */
  retriedHints(): Promise<string[]>
  toolRows(): Promise<ChatToolRow[]>
  /** 工具行的完整快照（DOM 序，含展开的合并行里逐条列出的那些） */
  toolRowShots(): Promise<ChatToolRowShot[]>
  /** 步骤合并行的完整快照（DOM 序） */
  stepGroupShots(): Promise<ChatStepGroupShot[]>
  /** 点击第 index 个步骤合并行（展开/收起） */
  toggleStepGroup(index: number): Promise<boolean>
  /** 输入卡片顶上的询问卡片；没有挂着的询问时为 null */
  pendingAskShot(): Promise<PendingAskShot | null>
  /**
   * 询问卡片上有没有「完全访问」标签（FullAccessBadge 的 `data-full-access`）——
   * 模型为这条命令申请了不受限运行（`dangerouslyDisableSandbox`）。没有挂着的询问时为 false
   */
  pendingAskFullAccess(): Promise<boolean>
  /**
   * 点询问卡片上的「允许这一次」/「拒绝」那一行（`[data-ask-option="allow" | "deny"]`，与 markdownWindowPane
   * 同一种认法）。没有挂着的询问时抛
   */
  answerPendingAsk(which: 'allow' | 'deny'): Promise<void>
  /**
   * 询问卡片上的审查意见（见 AskReviewShot）；没有挂着的询问、或这张卡没附审查意见（审查关着、
   * 答不出、force-ask 只问人）时为 null
   */
  pendingAskReview(): Promise<AskReviewShot | null>
  /**
   * 询问卡片所在的待处理面板在视口里的矩形（截图取证用，见 `screenshotPendingAsk`）；没有时为 null
   */
  pendingAskRect(): Promise<ViewportRect | null>
  /**
   * 把询问卡片那一块截成 PNG 写到 `filePath`（CDP `Page.captureScreenshot` 带 clip，外扩 `pad` 像素）。
   * 给人看的证据，不是断言；没有挂着的询问时抛
   */
  screenshotPendingAsk(filePath: string, pad?: number): Promise<void>
  /** 每个工具行上的自动审查标记（DOM 序，与 toolRows 一一对应；见 ToolReviewMarkShot） */
  toolReviewMarks(): Promise<ToolReviewMarkShot[]>
  /** 展开第 i 个工具行并回其详情区文本（**切换**语义 —— 已展开时会折叠回去） */
  expandToolRow(index: number): Promise<string>
  /** 第 i 个工具行是否展开（展开态在摘要行下方多长出一个详情容器） */
  toolRowExpanded(index: number): Promise<boolean>
  /** 把第 i 个工具行设成指定展开态（幂等，供不关心当前状态的用例用） */
  setToolRowExpanded(index: number, expanded: boolean): Promise<void>
  /**
   * 第 i 个工具行终端视图提示符行上的沙箱标记（SandboxBadge 的 `data-sandbox` 值：confined / escalated /
   * disabled / unsupported / unavailable）。只在展开的 shell 命令卡里有；折叠、命令没跑起来、非 shell → null
   */
  toolRowSandbox(index: number): Promise<string | null>
  /** 第 i 个工具行里有没有「实际执行的命令」开关（InvocationView 的 `data-invocation-view`） */
  toolRowHasInvocationToggle(index: number): Promise<boolean>
  /**
   * 点开第 i 个工具行的「实际执行的命令」（已展开则不再点），等到宿主的原文（`data-invocation-text`）
   * 或「没有执行记录」那句出现，回其文本。行本身须已展开
   */
  openToolRowInvocation(index: number, timeoutMs?: number): Promise<string>
  /** 工具子树内的模型图快照（未展开时为空 —— 缩略图只在展开态挂载） */
  toolImages(): Promise<ToolImageShot[]>
  /** 等工具子树内出现 n 张**已解码**的模型图（挂载与解码都是异步的） */
  waitToolImages(count: number, timeoutMs?: number): Promise<ToolImageShot[]>
  /** 工具子树内的图片降级文案（文件没了时 ToolImageThumb 不留破图，改说一句） */
  toolImageFallbacks(): Promise<string[]>
  /**
   * 点第 i 张工具内联图（走 requestFilePreview，与 Files 面板点文件同一条信号 → 独立预览窗口；web 客户端里是
   * 一个新标签页）。点击带用户手势
   */
  clickToolImage(index: number): Promise<void>
  /** 相邻同名调用合并行的计数徽章文本 */
  groupBadges(): Promise<string[]>
  /** 展开所有合并行 */
  expandGroups(): Promise<void>
  /** 步骤合并行快照（展开态 + 步骤数 + 头行文本），按对话流顺序 */
  stepGroups(): Promise<ChatStepGroup[]>
  /** 系统通知行快照（压缩摘要 / 后台完成 / 指令注入） */
  systemNotices(): Promise<ChatSystemNotice[]>
  /** 切换第 i 个系统通知行的展开态，回其整体文本（**切换**语义） */
  toggleSystemNotice(index: number): Promise<string>

  /** 待处理输入面板（PendingInputsPanel）是否在屏 + 是否在对话流末尾的卡片里（列表 Footer，不在输入卡片内） */
  pendingPanel(): Promise<{ open: boolean; inConversation: boolean }>

  /** 上下文用量环在屏（输入卡工具行内的 circle[r="6"]，轨道圈即可认） */
  ctxRingPresent(): Promise<boolean>
  /** 模型选择器在屏（输入卡工具行选择器簇内 ModelSelect inline 触发器的 chevron） */
  modelPickerPresent(): Promise<boolean>
  /**
   * 选择器簇（工具行里的 `data-composer-pickers`；它前面可能还有附图的「+」）的直接子节点数 —— 「少了哪个选择器」的判据。
   *
   * 普通会话是两个（模型 / 工具；曾经居首的档案选择器随「会话内切换档案」一并下线）。
   * **不按图标认工具选择器**：它的触发钮在没有 MCP 工具时连图标都不渲染，
   * 隔离实例里恰好就是那个空钮；数子节点是这里唯一不靠运气的判据。
   */
  pickerCount(): Promise<number>

  /** 悬浮某条用户气泡点回退（图标按钮，opacity-0 不影响程序化点击） */
  clickRollback(msgId: string): Promise<void>
  /** 末条助手卡片的「重新生成」 */
  clickRegenerate(msgId: string): Promise<void>
  /** ConfirmDialog 是否在屏 */
  confirmOpen(): Promise<boolean>
  /** 点 ConfirmDialog 的确认（页脚第二个按钮） */
  confirmAccept(): Promise<void>

  /** 末条助手气泡的标记快照（见 BubbleMarkup） */
  bubbleMarkup(): Promise<BubbleMarkup>
  /**
   * 等到末条助手气泡的正文含 marker 后再取快照。
   * `waitIdle()` 只保证流结束，实测它返回时气泡还没画上去 —— 中间这一手不能省。
   */
  waitBubbleMarkup(marker: string, timeoutMs?: number): Promise<BubbleMarkup>
  /** 窗口级快照（见 WindowMarkup） */
  windowMarkup(): Promise<WindowMarkup>
  /** `window.__PWNED__` + 特权面的非空证（见 PwnMarks） */
  pwnMarks(): Promise<PwnMarks>
  /** 程序化点击气泡里正文等于 label 的 `<a>`，回它当时的 href（没有 href 时回空串） */
  clickBubbleLink(label: string): Promise<string>
  /** 展开气泡里第一个 `<details>`（真的触发 toggle，好让 ontoggle 那条不至于假绿） */
  openBubbleDetails(): Promise<void>
}

/** '#rrggbb' → 'rgb(r, g, b)'（getComputedStyle 的归一形态；颜色断言做精确比较用） */
export function hexToRgb(hex: string): string {
  const n = parseInt(hex.slice(1), 16)
  return `rgb(${(n >> 16) & 0xff}, ${(n >> 8) & 0xff}, ${n & 0xff})`
}

/** 空闲确认间隔：取实测起流延迟（6~33ms）的十倍量级，满载也留得住余量 */
const IDLE_CONFIRM_MS = 300
/** `input.stopGen` 的三种语言（en / zh / ja） */
const STOP_GEN_LABELS = ['Stop generation', '停止生成', '生成を停止']

/**
 * 乐观占位气泡的固定 id（chat-ui 的 `PENDING_PROMPT_ID`）。
 * e2e 不引渲染包，与 `streaming-live` 同样按**值**钉在这里：它是跨进程的呈现契约。
 */
const PENDING_PROMPT_ID = 'pending-prompt'

/** 主窗对话区（会话已选中后调用） */
export function chatPane(main: CdpClient): ChatPane {
  const TEXTAREA = `document.querySelector('textarea:not([data-other-input])')`
  const ITEMS = `[...document.querySelectorAll('[data-msg-id]')]`
  const TOOLS = `[...document.querySelectorAll('[data-tool-name]')]`
  const toolRowExpandedExpr = (index: number): string =>
    `[...(${TOOLS}[${index}]?.children ?? [])].filter((c) => !c.querySelector(':scope > [data-tool-answer]')).length > 1`
  const SCROLLER = `document.querySelector('.conversation-scroller')`
  // 合并行的计数徽章：StepGroup 给它打了 data-group-count。不按 tabular-nums 样式类认 ——
  // 折叠头的步数、合并通知的条数也是同款徽章，按类认会把它们一并数进来
  const GROUP_BADGES = `[...(${SCROLLER}?.querySelectorAll('[data-group-count]') ?? [])]`
  // 步骤合并行（StepGroup 根节点）与系统通知行（SystemNoticeRow 根节点）
  const GROUPS = `[...(${SCROLLER}?.querySelectorAll('[data-step-group]') ?? [])]`
  const NOTICES = `[...(${SCROLLER}?.querySelectorAll('[data-system-notice]') ?? [])]`
  const SEND_BTN = `[...document.querySelectorAll('button')].find((b) => b.querySelector('.lucide-send'))`
  // 工具卡片里的模型图：**必须**是 shuvix-preview://（桌面）或网络服务的 /files/preview?（浏览器里的
  // web 客户端，server mode phase D）—— 若哪天退回 data: URL（base64 又灌进渲染进程），这里会认不到，
  // 用例即红，这正是想要的
  const TOOL_IMGS = `[...document.querySelectorAll('[data-tool-name] img')]
    .filter((i) => {
      const src = i.getAttribute('src') || ''
      return src.startsWith('shuvix-preview://') || src.startsWith('/files/preview?')
    })`
  // path 用正则解而非 new URL：自定义 scheme 不是 special scheme，各引擎对其
  // searchParams 的支持不必赌
  const IMG_SHOT = (list: string): string =>
    `${list}.map((i) => {
      const src = i.getAttribute('src') || ''
      const m = /[?&]path=([^&]*)/.exec(src)
      return {
        src: src.slice(0, 120),
        path: m ? decodeURIComponent(m[1]) : (i.getAttribute('alt') || ''),
        naturalWidth: i.naturalWidth,
        naturalHeight: i.naturalHeight,
        complete: i.complete
      }
    })`
  const DIALOG = `document.querySelector('.dialog-panel')`
  const MSG = (id: string): string =>
    `document.querySelector('[data-msg-id=${JSON.stringify(id)}]')`
  // 输入卡工具行 = textarea 容器（div.relative）的下一个兄弟（InputArea 固定结构）。
  // 档案选择器/上下文环/模型选择器的存在性判断**必须**锚定在这里 —— `.lucide-bot`
  // 一图三用（分组头入口 / 会话行图标 / 档案选择器），裸查 document 必然误命中
  const TOOL_ROW = `(${TEXTAREA}?.closest('.rounded-2xl')?.querySelector('[data-composer-toolbar]') ?? ${TEXTAREA}?.parentElement?.nextElementSibling ?? ${TEXTAREA}?.parentElement?.parentElement?.nextElementSibling ?? null)`

  // 条目主文本：助手正文的 .markdown-body 是 .min-w-0 的**直接子节点**，
  // 过程区里的中间文本块也用 .markdown-body，靠这一层父子关系区分
  const ITEM_SNAPSHOT = `${ITEMS}.map((el) => {
    const role = el.dataset.msgRole ?? ''
    const type = el.dataset.msgType ?? ''
    let text = ''
    if (role === 'assistant' && type === 'message') {
      text = [...el.querySelectorAll('.markdown-body')]
        .filter((m) => (m.parentElement?.className ?? '').includes('min-w-0'))
        .map((m) => m.textContent ?? '')
        .join('')
    } else {
      text = el.querySelector('.whitespace-pre-wrap')?.textContent ?? ''
    }
    return { id: el.dataset.msgId ?? '', role, type, text: text.trim() }
  })`

  // 末条助手正文的 .markdown-body —— 认法同 ITEM_SNAPSHOT（`.min-w-0` 的直接子节点），
  // 过程区里的中间文本块也用 .markdown-body，靠这一层父子关系区分
  const BUBBLE = `[...document.querySelectorAll(
    '[data-msg-role="assistant"][data-msg-type="message"] .markdown-body'
  )].filter((m) => (m.parentElement?.className ?? '').includes('min-w-0')).pop()`

  /**
   * StepRow（工具行 / 合并行共用的单行骨架）的三段：图标槽 / 标签 / 摘要。
   * 图标槽是按钮的第一个子节点、且它的直接子节点是 svg（没有图标时整槽不渲染，第一个子节点
   * 就成了标签）；标签是 `span.font-medium`，摘要是占满剩余宽度的 `span.flex-1`。
   * 不认 Tailwind 的宽度类（`w-3.5` 带点号，拼选择器要转义两层）。
   */
  const STEP_ROW_PARTS = `(btn) => {
    const first = btn?.firstElementChild
    const svg = first && first.tagName === 'SPAN' ? first.querySelector(':scope > svg') : null
    const detailBox = btn?.querySelector(':scope > span.flex-1')
    const detailText = detailBox
      ? (detailBox.querySelector(':scope > span.min-w-0.truncate')?.textContent ?? '')
      : ''
    return {
      icon: svg ? ([...svg.classList].find((c) => c.startsWith('lucide-')) ?? '') : '',
      label: (btn?.querySelector(':scope > span.font-medium')?.textContent ?? '').trim(),
      detail: detailText.trim()
    }
  }`

  const isBusy = (): Promise<boolean> =>
    main.eval<boolean>(`document.querySelector('[data-msg-id="streaming-live"]') !== null`)

  const bubbleMarkup = (): Promise<BubbleMarkup> =>
    main.eval<BubbleMarkup>(`(() => {
      const body = ${BUBBLE}
      if (!body) throw new Error('no assistant .markdown-body on screen')
      const all = [...body.querySelectorAll('*')]
      return {
        text: body.textContent ?? '',
        tags: [...new Set(all.map((el) => el.tagName.toLowerCase()))].sort(),
        executable: body.querySelectorAll(
          'script, style, link, iframe, object, embed, form'
        ).length,
        svgScripts: body.querySelectorAll('svg script').length,
        fixed: all.filter((el) => getComputedStyle(el).position === 'fixed').length,
        hrefs: [...body.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '')
      }
    })()`)

  const type = async (text: string): Promise<void> => {
    await main.eval(
      `(() => {
        const ta = ${TEXTAREA}
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype, 'value'
        ).set
        setter.call(ta, ${JSON.stringify(text)})
        ta.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`
    )
    await new Promise((r) => setTimeout(r, 120))
  }

  const pressEnter = async (): Promise<void> => {
    await main.eval(
      `${TEXTAREA}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`
    )
  }

  const pressKey = async (key: string): Promise<void> => {
    await main.eval(
      `${TEXTAREA}.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }))`
    )
  }

  return {
    ready: async () => {
      await until(
        () =>
          main.eval<boolean>(
            `${TEXTAREA} !== null || document.querySelector('[data-legacy-banner]') !== null`
          ),
        'chat input (or the legacy read-only banner) mounted'
      )
    },

    type: type,
    typeTrusted: async (text) => {
      const focused = await main.eval<boolean>(`(() => {
        const ta = ${TEXTAREA}
        if (!ta) return false
        ta.focus()
        ta.selectionStart = ta.selectionEnd = ta.value.length
        return document.activeElement === ta
      })()`)
      if (!focused) throw new Error('no composer textarea to type into')
      await main.send('Input.insertText', { text })
      await new Promise((r) => setTimeout(r, 120))
    },
    setCaret: async (pos) => {
      await main.eval(
        `(() => {
          const ta = ${TEXTAREA}
          ta.focus()
          ta.selectionStart = ta.selectionEnd = ${pos}
          return true
        })()`
      )
    },
    // 镜像层 = textarea 容器里那个 aria-hidden 的覆层（MentionHighlighter），胶囊是它里面的
    // span[role=button]；斜杠命令芯片也在同一容器但**不在**镜像层内，故必须锚进镜像层取
    composerChips: () =>
      main.eval<string[]>(
        `(() => {
          const mirror = ${TEXTAREA}?.parentElement?.querySelector('[aria-hidden="true"]')
          return [...(mirror?.querySelectorAll('span[role="button"]') ?? [])]
            .map((s) => (s.textContent ?? '').trim())
        })()`
      ),
    composerFocused: () =>
      main.eval<boolean>(`(() => {
        const ta = ${TEXTAREA}
        return !!ta && document.activeElement === ta
      })()`),
    pressEnter: pressEnter,
    pressKey: pressKey,
    typeAndSend: async (text) => {
      await type(text)
      await pressEnter()
    },
    clickSend: async () => {
      await main.eval(`${SEND_BTN}?.click()`)
      await new Promise((r) => setTimeout(r, 200))
    },
    sendError: () =>
      main.eval<string | null>(`document.querySelector('[data-send-error]')?.textContent ?? null`),
    clickQueueTier: async (tier) => {
      const clicked = await main.eval<boolean>(`(() => {
        const button = document.querySelector('[data-queue-tier=${JSON.stringify(tier)}]')
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error(`queue tier ${tier} is not clickable`)
      await sleep(200)
    },
    queueRows: () =>
      main.eval<QueueRowShot[]>(`[...document.querySelectorAll('[data-queue-row]')].map((row) => ({
        submissionId: Number(row.getAttribute('data-queue-row')),
        mode: row.getAttribute('data-queue-mode') || '',
        text: (row.querySelector('[data-user-bubble]')?.textContent || '').trim()
      }))`),
    withdrawQueued: async (submissionId) => {
      const clicked = await main.eval<boolean>(`(() => {
        const button = document.querySelector('[data-queue-withdraw="${submissionId}"]')
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error(`no withdraw button for queued submission ${submissionId}`)
    },
    inputValue: () => main.eval<string>(`${TEXTAREA}?.value ?? ''`),
    sendDisabled: () => main.eval<boolean>(`${SEND_BTN}?.disabled ?? true`),
    isBusy,
    stopButtonShown: () =>
      main.eval<boolean>(
        `${JSON.stringify(STOP_GEN_LABELS)}.some((label) => document.querySelector('button[aria-label="' + label + '"]') !== null)`
      ),
    /**
     * 「不在流式态」的单次快照会在**刚发出去、还没起流**的空窗期里假空闲：实测从
     * 回车到 `streaming-live` 上屏是 6~33ms（满载更长），而 CDP 一个来回也就几毫秒
     * —— 两者同量级，于是 waitIdle 有时空转返回，紧随其后的断言就跑在了本轮任何
     * 消息落库之前。判据因此改成**连续两次、隔一个确认间隔**都空闲。
     */
    waitIdle: async (timeoutMs = 30_000) => {
      await until(
        async () => {
          if (await isBusy()) return false
          await sleep(IDLE_CONFIRM_MS)
          return !(await isBusy())
        },
        'streaming settled',
        timeoutMs
      )
    },
    waitItems: async (n, timeoutMs = 30_000) => {
      await until(
        () => main.eval<boolean>(`${ITEMS}.length >= ${n}`),
        `>=${n} chat items`,
        timeoutMs
      )
    },
    loadingDots: () =>
      main.eval<boolean>(`(${SCROLLER}?.querySelectorAll('.animate-bounce').length ?? 0) > 0`),

    items: () => main.eval<ChatItem[]>(ITEM_SNAPSHOT),
    settledItems: () =>
      main.eval<ChatItem[]>(
        `${ITEM_SNAPSHOT}.filter((i) => i.id !== 'streaming-live' && i.id !== '${PENDING_PROMPT_ID}')`
      ),
    pendingItem: () =>
      main.eval<PendingPromptShot | null>(`(() => {
        const el = ${MSG(PENDING_PROMPT_ID)}
        if (!el) return null
        return {
          id: el.dataset.msgId ?? '',
          role: el.dataset.msgRole ?? '',
          type: el.dataset.msgType ?? '',
          text: (el.querySelector('.whitespace-pre-wrap')?.textContent ?? '').trim(),
          pendingLook: !!el.querySelector('[data-msg-pending]'),
          rollback: !!el.querySelector('.lucide-rotate-ccw')
        }
      })()`),
    pendingLookCount: () =>
      main.eval<number>(`document.querySelectorAll('[data-msg-pending]').length`),
    rollbackVisible: (msgId) =>
      main.eval<boolean>(`!!${MSG(msgId)}?.querySelector('.lucide-rotate-ccw')`),
    mcpConnectingRow: () =>
      main.eval<string | null>(
        `(() => {
          const row = ${SCROLLER}?.querySelector('[data-mcp-connecting]')
          return row ? (row.textContent ?? '').trim() : null
        })()`
      ),
    tokenBadges: (msgId) =>
      main.eval<string[]>(
        `[...(${MSG(msgId)}?.querySelectorAll('span[role="button"]') ?? [])]
          .map((s) => ((s instanceof HTMLElement && s.dataset.tokenDisplay) || (s.textContent ?? '')).trim())`
      ),
    images: () =>
      main.eval(
        `[...document.querySelectorAll('[data-msg-role="user"] img')]
          .map((img) => ({ naturalWidth: img.naturalWidth, complete: img.complete }))`
      ),
    thinkingBlocks: () =>
      main.eval<number>(`${SCROLLER}?.querySelectorAll('[data-thinking-block]').length ?? 0`),
    errorRows: () =>
      main.eval<number>(`document.querySelectorAll('[data-msg-type="error_event"]').length`),

    interruptedBanner: () =>
      main.eval<InterruptedBannerShot | null>(`(() => {
        const el = document.querySelector('[data-interrupted-banner]')
        if (!el) return null
        return {
          text: (el.querySelector('[data-interrupted-text]')?.textContent ?? '').trim(),
          hint: (el.querySelector('[data-interrupted-hint]')?.textContent ?? '').trim(),
          continueDisabled: !!el.querySelector('[data-interrupted-continue]')?.disabled
        }
      })()`),
    clickContinue: () =>
      main.eval<boolean>(`(() => {
        const btn = document.querySelector('[data-interrupted-continue]')
        if (!btn) return false
        btn.click()
        return true
      })()`),
    legacyBanner: () =>
      main.eval<LegacyBannerShot | null>(`(() => {
        const el = document.querySelector('[data-legacy-banner]')
        if (!el) return null
        return {
          text: (el.querySelector('[data-legacy-text]')?.textContent ?? '').trim(),
          buttons: el.querySelectorAll('button').length,
          cardSiblings: el.parentElement ? el.parentElement.children.length - 1 : 0
        }
      })()`),
    composer: () =>
      main.eval<ComposerShot>(`(() => {
        const ta = ${TEXTAREA}
        return {
          present: !!ta,
          disabled: !!ta?.disabled,
          placeholder: ta?.getAttribute('placeholder') ?? ''
        }
      })()`),
    historyControls: () =>
      main.eval<{ rollback: number; regenerate: number; edit: number }>(`(() => {
        const root = ${SCROLLER}
        const count = (sel) => root ? root.querySelectorAll(sel).length : 0
        return {
          rollback: count('.lucide-rotate-ccw'),
          regenerate: count('.lucide-refresh-cw'),
          edit: count('.lucide-pencil, .lucide-square-pen, .lucide-pen')
        }
      })()`),
    forkReplyCount: () =>
      main.eval<number>(`${SCROLLER}?.querySelectorAll('[data-fork-reply]').length ?? 0`),
    clickForkReply: (msgId) =>
      main.eval<boolean>(`(() => {
        const btn = ${MSG(msgId)}?.querySelector('[data-fork-reply]')
        if (!btn) return false
        btn.click()
        return true
      })()`),
    retryRow: () =>
      main.eval<string | null>(
        `document.querySelector('[data-run-retry]')?.textContent?.trim() ?? null`
      ),
    retriedHints: () =>
      main.eval<string[]>(
        `[...document.querySelectorAll('[data-retried-hint]')].map((e) => (e.textContent ?? '').trim())`
      ),

    toolRows: () =>
      main.eval<ChatToolRow[]>(
        `${TOOLS}.map((el) => ({
          name: el.dataset.toolName ?? '',
          status: el.dataset.toolStatus ?? ''
        }))`
      ),
    toolRowShots: () =>
      main.eval<ChatToolRowShot[]>(
        `(() => {
          const parts = ${STEP_ROW_PARTS}
          return ${TOOLS}.map((el) => {
            const p = parts(el.querySelector(':scope > button'))
            return {
              name: el.dataset.toolName ?? '',
              status: el.dataset.toolStatus ?? '',
              ...p,
              awaiting: p.icon === 'lucide-shield-alert',
              inGroup: el.closest('[data-step-group]') !== null,
              terminal: (() => {
                const term = el.querySelector('[data-terminal-view]')
                return term ? (term.textContent ?? '').trim() : null
              })(),
              answeredByParent: (() => {
                const tag = [...el.querySelectorAll('[data-answered-by-parent]')].find(
                  (t) => t.closest('[data-tool-name]') === el
                )
                return tag ? (tag.getAttribute('title') ?? '') : null
              })()
            }
          })
        })()`
      ),
    stepGroupShots: () =>
      main.eval<ChatStepGroupShot[]>(
        `(() => {
          const parts = ${STEP_ROW_PARTS}
          return ${GROUPS}.map((el) => {
            const btn = el.querySelector(':scope > button')
            return {
              state: el.dataset.groupState ?? '',
              size: Number(el.dataset.groupSize ?? 0),
              errorCount: Number(el.querySelector('[data-group-errors]')?.dataset.groupErrors ?? 0),
              text: (btn?.textContent ?? '').trim(),
              ...parts(btn),
              count: Number((btn?.querySelector('[data-group-count]')?.textContent ?? '').trim() || 0)
            }
          })
        })()`
      ),
    toggleStepGroup: (index) =>
      main.eval<boolean>(
        `(() => {
          const btn = ${GROUPS}[${index}]?.querySelector(':scope > button')
          if (!btn) return false
          btn.click()
          return true
        })()`
      ),
    // 询问卡片 = 待处理面板（`[data-pending-inputs]`，普通会话在对话流末尾，笔记本在输入卡片顶格）里的 AskForm（`[data-ask-card]`）：
    // 顶行的动作名是 `[data-ask-title]`、它那一行的第一枚 svg 是图标；工具自己的说明 `[data-ask-description]`
    // （有审查意见时不摆）；预览块 `[data-ask-preview]`
    pendingAskShot: () =>
      main.eval<PendingAskShot | null>(`(() => {
        const card = document.querySelector('[data-pending-inputs] [data-ask-card]')
        const title = card?.querySelector('[data-ask-title]')
        if (!card || !title) return null
        const svg = title.parentElement?.querySelector('svg')
        return {
          title: (title.textContent ?? '').trim(),
          icon: svg ? ([...svg.classList].find((c) => c.startsWith('lucide-')) ?? '') : '',
          description: (card.querySelector('[data-ask-description]')?.textContent ?? '').trim(),
          preview: (card.querySelector('[data-ask-preview]')?.textContent ?? '').trim()
        }
      })()`),
    answerPendingAsk: async (which) => {
      const outcome = await main.eval<string>(`(() => {
        const card = document.querySelector('[data-pending-inputs] [data-ask-card]')
        if (!card) return 'no ask card'
        const row = card.querySelector('[data-ask-option="' + ${JSON.stringify(which)} + '"]')
        if (!row) return 'no ' + ${JSON.stringify(which)} + ' row'
        row.click()
        return 'ok'
      })()`)
      if (outcome !== 'ok') throw new Error(`ask card ${which}: ${outcome}`)
    },
    // 标签在询问卡片的顶行里（与后台标签同一个槽）
    pendingAskFullAccess: () =>
      main.eval<boolean>(`!!document.querySelector('[data-pending-inputs] [data-full-access]')`),
    // 审查意见（ReviewOpinion，`[data-ask-review]`）：summary 是卡片标题 `[data-ask-review-summary]`，
    // 理由那一句 `[data-ask-review-reason]` 前面有一个只给读屏用的标签（.sr-only）—— 正文取它之外的部分；
    // 风险标签在卡片顶行右端（`[data-ask-review-risk]`）
    pendingAskReview: () =>
      main.eval<AskReviewShot | null>(`(() => {
        const card = document.querySelector('[data-pending-inputs] [data-ask-card]')
        const box = card?.querySelector('[data-ask-review]')
        if (!box) return null
        const reasonEl = box.querySelector('[data-ask-review-reason]')
        const reason = reasonEl
          ? [...reasonEl.childNodes]
              .filter((n) => !(n.nodeType === 1 && n.classList.contains('sr-only')))
              .map((n) => n.textContent ?? '')
              .join('')
          : ''
        return {
          risk: box.getAttribute('data-ask-review') ?? '',
          riskLabel: (card.querySelector('[data-ask-review-risk]')?.textContent ?? '').trim(),
          summary: (box.querySelector('[data-ask-review-summary]')?.textContent ?? '').trim(),
          reason: reason.trim(),
          text: (box.textContent ?? '').trim()
        }
      })()`),
    pendingAskRect: () =>
      main.eval<ViewportRect | null>(`(() => {
        const panel = document.querySelector('[data-pending-inputs]')
        if (!panel) return null
        const r = panel.getBoundingClientRect()
        return { x: r.left, y: r.top, width: r.width, height: r.height }
      })()`),
    screenshotPendingAsk: async (filePath, pad = 12) => {
      const rect = await main.eval<ViewportRect | null>(`(() => {
        const panel = document.querySelector('[data-pending-inputs]')
        if (!panel) return null
        panel.scrollIntoView({ block: 'nearest' })
        const r = panel.getBoundingClientRect()
        return { x: r.left, y: r.top, width: r.width, height: r.height }
      })()`)
      if (!rect) throw new Error('no pending ask card on screen to screenshot')
      const x = Math.max(0, rect.x - pad)
      const y = Math.max(0, rect.y - pad)
      const shot = await main.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        clip: {
          x,
          y,
          width: rect.width + (rect.x - x) + pad,
          height: rect.height + (rect.y - y) + pad,
          scale: 1
        }
      })
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, Buffer.from(shot.data, 'base64'))
    },
    toolReviewMarks: () =>
      main.eval<ToolReviewMarkShot[]>(
        `(() => {
          const parts = ${STEP_ROW_PARTS}
          return ${TOOLS}.map((el) => {
            const btn = el.querySelector(':scope > button')
            const mark = btn?.querySelector('[data-tool-reviewed]') ?? null
            return {
              name: el.dataset.toolName ?? '',
              status: el.dataset.toolStatus ?? '',
              detail: parts(btn).detail,
              reviewing: !!btn?.querySelector('[data-tool-reviewing]'),
              reviewed: mark ? mark.getAttribute('data-tool-reviewed') : null
            }
          })
        })()`
      ),
    expandToolRow: async (index) => {
      await main.eval(`${TOOLS}[${index}]?.querySelector('button')?.click()`)
      await new Promise((r) => setTimeout(r, 250))
      return main.eval<string>(`(${TOOLS}[${index}]?.textContent ?? '').trim()`)
    },
    // 展开态 = 摘要行原位不动 + 下方长出详情容器（见 ToolCallBlock 的两个返回分支）；
    // 审批留下的那行（data-tool-answer）折叠时也在，不算详情
    toolRowExpanded: (index) => main.eval<boolean>(toolRowExpandedExpr(index)),
    setToolRowExpanded: async (index, expanded) => {
      const now = await main.eval<boolean>(toolRowExpandedExpr(index))
      if (now === expanded) return
      await main.eval(`${TOOLS}[${index}]?.querySelector('button')?.click()`)
      await new Promise((r) => setTimeout(r, 250))
    },
    toolRowSandbox: (index) =>
      main.eval<string | null>(
        `${TOOLS}[${index}]?.querySelector('[data-sandbox]')?.getAttribute('data-sandbox') ?? null`
      ),
    toolRowHasInvocationToggle: (index) =>
      main.eval<boolean>(`!!${TOOLS}[${index}]?.querySelector('[data-invocation-view] button')`),
    openToolRowInvocation: async (index, timeoutMs = 10_000) => {
      const view = `${TOOLS}[${index}]?.querySelector('[data-invocation-view]')`
      const opened = await main.eval<boolean>(`(() => {
        const btn = ${view}?.querySelector('button')
        if (!btn) return false
        if (btn.getAttribute('aria-expanded') !== 'true') btn.click()
        return true
      })()`)
      if (!opened) throw new Error(`tool row ${index} has no invocation toggle`)
      // 「没有执行记录」随渲染端语言变，按三语兜底认（同 toolImageFallbacks）
      return until(
        () =>
          main.eval<string | null>(`(() => {
            const v = ${view}
            const pre = v?.querySelector('[data-invocation-text]')
            if (pre) return pre.textContent ?? ''
            const note = [...(v?.querySelectorAll('div') ?? [])]
              .filter((d) => d.childElementCount === 0)
              .map((d) => (d.textContent ?? '').trim())
              .find((t) => /No record of how|没有这条命令的执行记录|実行記録はありません/.test(t))
            return note ?? null
          })()`),
        `invocation text of tool row ${index}`,
        timeoutMs
      )
    },
    toolImages: () => main.eval<ToolImageShot[]>(IMG_SHOT(TOOL_IMGS)),
    waitToolImages: (count, timeoutMs = 20_000) =>
      until(
        async () => {
          const shots = await main.eval<ToolImageShot[]>(IMG_SHOT(TOOL_IMGS))
          const ready =
            shots.length === count && shots.every((s) => s.complete && s.naturalWidth > 0)
          return ready ? shots : null
        },
        `${count} decoded tool image(s)`,
        timeoutMs
      ),
    // 降级文案随渲染端语言（navigator.language）变，故按三语兜底认 —— 与列表页
    // 「已覆盖」徽标同款做法；返回原文，spec 只断言「有没有」不钉具体一句
    toolImageFallbacks: () =>
      main.eval<string[]>(
        `${TOOLS}
          .flatMap((el) => [...el.querySelectorAll('div')])
          .filter((d) => d.childElementCount === 0)
          .map((d) => (d.textContent ?? '').trim())
          .filter((s) => /no longer available|已不可用|利用できません/.test(s))`
      ),
    clickToolImage: async (index) => {
      // 带用户手势（与真的点一下等价）：浏览器里的 web 客户端由它 `window.open` 一个预览标签页，没有手势会被拦
      await main.send('Runtime.evaluate', {
        expression: `${TOOL_IMGS}[${index}]?.click()`,
        userGesture: true,
        returnByValue: true
      })
      await new Promise((r) => setTimeout(r, 300))
    },
    groupBadges: () =>
      main.eval<string[]>(`${GROUP_BADGES}.map((s) => (s.textContent ?? '').trim())`),
    expandGroups: async () => {
      await main.eval(`${GROUP_BADGES}.forEach((s) => s.closest('button')?.click())`)
      await new Promise((r) => setTimeout(r, 250))
    },
    stepGroups: () =>
      main.eval<ChatStepGroup[]>(
        `${GROUPS}.map((el) => ({
          state: el.dataset.groupState ?? '',
          size: Number(el.dataset.groupSize ?? 0),
          errorCount: Number(el.querySelector('[data-group-errors]')?.dataset.groupErrors ?? 0),
          text: (el.querySelector('button')?.textContent ?? '').trim()
        }))`
      ),
    systemNotices: () =>
      main.eval<ChatSystemNotice[]>(
        `${NOTICES}.map((el) => ({
          kind: el.dataset.systemNotice ?? '',
          state: el.dataset.noticeState ?? '',
          text: (el.textContent ?? '').trim()
        }))`
      ),
    toggleSystemNotice: async (index) => {
      await main.eval(`${NOTICES}[${index}]?.querySelector('button')?.click()`)
      await new Promise((r) => setTimeout(r, 250))
      return main.eval<string>(`(${NOTICES}[${index}]?.textContent ?? '').trim()`)
    },

    pendingPanel: () =>
      main.eval(`(() => {
        const panel = document.querySelector('[data-pending-inputs]')
        if (!panel) return { open: false, inConversation: false }
        return {
          open: true,
          inConversation: !!panel.closest('[data-virtuoso-scroller] [data-pending-card]')
        }
      })()`),

    ctxRingPresent: () => main.eval<boolean>(`!!${TOOL_ROW}?.querySelector('svg circle[r="6"]')`),
    modelPickerPresent: () =>
      main.eval<boolean>(
        `!!${TOOL_ROW}?.querySelector('[data-composer-pickers]')?.querySelector('.lucide-chevron-down')`
      ),
    pickerCount: () =>
      main.eval<number>(
        `${TOOL_ROW}?.querySelector('[data-composer-pickers]')?.childElementCount ?? 0`
      ),

    clickRollback: async (msgId) => {
      await main.eval(
        `[...(${MSG(msgId)}?.querySelectorAll('button') ?? [])]
          .find((b) => b.querySelector('.lucide-rotate-ccw'))?.click()`
      )
      await new Promise((r) => setTimeout(r, 300))
    },
    clickRegenerate: async (msgId) => {
      await main.eval(
        `[...(${MSG(msgId)}?.querySelectorAll('button') ?? [])]
          .find((b) => b.querySelector('.lucide-refresh-cw'))?.click()`
      )
      await new Promise((r) => setTimeout(r, 300))
    },
    confirmOpen: () => main.eval<boolean>(`${DIALOG} !== null`),
    confirmAccept: async () => {
      await main.eval(`[...${DIALOG}.querySelectorAll('button')][1].click()`)
      await new Promise((r) => setTimeout(r, 400))
    },

    bubbleMarkup,
    waitBubbleMarkup: async (marker, timeoutMs = 25_000) =>
      until(
        async () => {
          const shot = await bubbleMarkup()
          return shot.text.includes(marker) ? shot : null
        },
        `bubble painted with ${JSON.stringify(marker)}`,
        timeoutMs
      ),
    windowMarkup: () =>
      main.eval<WindowMarkup>(`(() => {
        const ta = ${TEXTAREA}
        const box = ta?.getBoundingClientRect()
        const hit = box
          ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          : null
        return {
          styleSheets: document.styleSheets.length,
                     bodyOutlineStyle: getComputedStyle(document.body).outlineStyle,
          composerHitTag: (hit?.tagName ?? 'none').toLowerCase(),
          composerReachable: !!hit && !!ta && (hit === ta || ta.contains(hit) || hit.contains(ta))
        }
      })()`),
    // CDP 把 undefined 按 null 回传，页内就先映射成哨兵字符串
    pwnMarks: () =>
      main.eval<PwnMarks>(`(() => ({
        hits: Array.isArray(window.__PWNED__) ? window.__PWNED__.map(String) : [],
        apiTerminal: typeof window.api?.terminal === 'undefined'
          ? 'unset'
          : typeof window.api.terminal
      }))()`),
    clickBubbleLink: (label) =>
      main.eval<string>(`(() => {
        const body = ${BUBBLE}
        const a = [...(body?.querySelectorAll('a') ?? [])]
          .find((el) => (el.textContent ?? '').trim() === ${JSON.stringify(label)})
        if (!a) throw new Error('no bubble link: ' + ${JSON.stringify(label)})
        const href = a.getAttribute('href') ?? ''
        a.click()
        return href
      })()`),
    openBubbleDetails: async () => {
      await main.eval(`${BUBBLE}?.querySelector('details > summary')?.click()`)
      await sleep(250)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// A2 · 用户气泡观察器（乐观占位 → 真实 entry 的换手过程）
//
// 「发出去的那句话一次都没有从屏幕上消失过」是**时段**断言，轮询证不了：CDP 一个来回
// 几毫秒到几十毫秒，而占位撤下与真实气泡上屏之间若真有空窗，也就是几十毫秒 —— 采样
// 正好落进去纯属运气。于是把观察装在页内：MutationObserver 每次对话区变动就记一帧，
// 连续相同的帧合并。空窗只要出现过一次，就必然留下一帧 `total: 0`。

/** 某一刻屏幕上「文本等于原文」的用户气泡构成 */
export interface BubbleFrame {
  /** 占位（id 为 `pending-prompt`）几个 */
  pending: number
  /** 真实 entry（其它 id）几个 */
  real: number
  /** 合计 —— 这一帧屏幕上那句话在不在（0 = 空窗） */
  total: number
  /** 这一帧对话列表在不在（`messages` 为空且不在流式态时，整列换成空态） */
  scroller: boolean
  /** 这一帧流式占位卡在不在 */
  live: boolean
  /**
   * 这一帧的时刻（`Date.now()`）。断言不看它，排查时靠它读出每两帧之间隔了多久 ——
   * 「首次挂载那段空档」与「真的把消息撤了」在帧序列上长得一样，只有时刻分得开。
   */
  t: number
}

export interface BubbleWatch {
  /** 开始观察「正文等于 text」的用户气泡（幂等：重复调用重新开始） */
  start(text: string): Promise<void>
  /** 迄今记录到的帧（首帧是 start 那一刻的快照） */
  frames(): Promise<BubbleFrame[]>
  /** 停止观察（不清空已记录的帧） */
  stop(): Promise<void>
}

/** 对话区用户气泡的变动观察器（DOM 锚点同 chatPane：`data-msg-*` + `.whitespace-pre-wrap`） */
export function bubbleWatch(main: CdpClient): BubbleWatch {
  const KEY = '__e2eBubbleWatch'
  return {
    start: async (text) => {
      await main.eval(`(() => {
        const prev = window.${KEY}
        if (prev && prev.obs) prev.obs.disconnect()
        const want = ${JSON.stringify(text)}
        const state = { frames: [], obs: null }
        const snap = () => {
          const bubbles = [...document.querySelectorAll('[data-msg-role="user"][data-msg-id]')]
            .filter(
              (el) => (el.querySelector('.whitespace-pre-wrap')?.textContent ?? '').trim() === want
            )
          const pending = bubbles.filter(
            (el) => el.dataset.msgId === ${JSON.stringify(PENDING_PROMPT_ID)}
          ).length
          const frame = {
            pending,
            real: bubbles.length - pending,
            total: bubbles.length,
            scroller: !!document.querySelector('.conversation-scroller'),
            live: !!document.querySelector('[data-msg-id="streaming-live"]'),
            t: Date.now()
          }
          const last = state.frames[state.frames.length - 1]
          // 连续相同的帧合并：流式正文每来一片就是一次 mutation，不合并的话几千帧全是重复
          if (
            last &&
            last.pending === frame.pending &&
            last.real === frame.real &&
            last.scroller === frame.scroller &&
            last.live === frame.live
          )
            return
          state.frames.push(frame)
        }
        snap()
        state.obs = new MutationObserver(snap)
        state.obs.observe(document.body, { childList: true, subtree: true, characterData: true })
        window.${KEY} = state
        return true
      })()`)
    },
    frames: () => main.eval<BubbleFrame[]>(`(window.${KEY}?.frames ?? []).map((f) => f)`),
    stop: async () => {
      await main.eval(`(() => {
        if (window.${KEY}?.obs) window.${KEY}.obs.disconnect()
        return true
      })()`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 对话里的 ```mermaid 图（chat-ui 的 MermaidBlock）
//
// 锚点全是组件自己打的 data 属性：`data-mermaid-figure`（放图那一格，值是布局 fit / clip /
// natural；展开着时另挂 `data-mermaid-unfolded`）、`data-mermaid-pending`（占位行）、`data-mermaid-error`
// （错误卡）、`data-mermaid-unfold`（工具栏上的「展开 / 收起」，`aria-expanded` 是它的状态）、
// `data-mermaid-unfold-bar`（图底下那一条「展开 / 收起」：截断时、展开后才有，也带 `aria-expanded`）、
// `data-mermaid-expand`（「Full size」弹窗按钮：只在展开了也还被栏宽缩着时有）、`data-mermaid-dialog`
// （弹窗的面板；遮罩是它的父节点，面板本身不是遮罩）。
// 图里面是 pele 的产物：节点 `g.pele-node`（形状是它的 rect / path / polygon / circle，标签
// `text.pele-label`），边上的标签 `g.pele-edge-label`（一块衬底 rect + 一段 text）。图块外壳是
// `[data-figure-block="mermaid"]`（chat-ui 的 FigureBlock），挂 `data-figure-surface="page"`：图直接画在
// 页面上，走 themes.css 的缺省（衬底 = bg-primary、节点 = bg-tertiary）。图 / 源码切换按钮
// `[data-mermaid-source-toggle]`。
// 卡片上的东西一律在**正文里含本轮标记的那条**助手消息里找（见 assistantBodyWith）—— 同一会话
// 前几轮的图还在上面；弹窗 portal 到 body 上，全局只会有一个。弹窗里的图认「不是 `.lucide` 的
// 那个 svg」：关闭按钮的 X 也是 svg。

/**
 * 正文里含 `marker` 的最后一条助手正文的 .markdown-body（认法同 chatPane 的 BUBBLE：`.min-w-0` 的
 * 直接子节点）。按标记认而不是直接取最后一条：新一轮刚发出、流式卡还没上屏时，「最后一条」是
 * 上一轮的那条 —— 它的图早就在了，等图的断言会在旧 DOM 上直接通过。
 */
const assistantBodyWith = (marker: string): string => `[...document.querySelectorAll(
  '[data-msg-role="assistant"][data-msg-type="message"] .markdown-body'
)].filter(
  (m) =>
    (m.parentElement?.className ?? '').includes('min-w-0') &&
    (m.textContent ?? '').includes(${JSON.stringify(marker)})
).pop()`

/** 那条助手正文里 mermaid 卡的此刻 */
export interface MermaidShot {
  /** 放图那一格的布局（`data-mermaid-figure` 的值：fit / clip / natural）；没有图 = null */
  figure: string | null
  /** 占位行的文字；没有 = null（流式中带行数，写完后是「渲染中」） */
  pending: string | null
  /** 错误卡里的源码；没有错误卡 = null */
  error: string | null
  /** 正文里 `<pre>` 的个数（卡片切到源码时会多一个） */
  pres: number
  /** 「Full size」弹窗按钮（`data-mermaid-expand`）在不在 */
  fullSize: boolean
  /** 工具栏上的「展开 / 收起」：文字 + `aria-expanded`；没有这颗 = null */
  unfold: MermaidUnfoldButton | null
  /** 图底下那一条「展开 / 收起」；没有 = null */
  bar: MermaidUnfoldButton | null
  /** 放图那一格挂着 `data-mermaid-unfolded`（展开着） */
  unfolded: boolean
}

/** 一颗「展开 / 收起」按钮的此刻 */
export interface MermaidUnfoldButton {
  /** 按钮上的字（图标是 svg，没有文字） */
  text: string
  /** `aria-expanded === 'true'` */
  expanded: boolean
}

/** 颜色取样 —— 图里读的与令牌解析出来的，**同一次 eval** 里取（中间切了主题也不会错位） */
export interface MermaidColors {
  /** 第一个节点形状（`.pele-node` 里 fill 不是 none 的那个）的 computed fill */
  nodeFill: string
  /** 第一个节点标签（`.pele-node .pele-label`，一段 `<text>`）的 computed fill */
  labelColor: string
  /** 第一个边标签衬底（`.pele-edge-label rect`）的 computed fill；图里没有边标签 = '' */
  edgeLabelFill: string
  /** 此刻 `var(--theme-bg-primary)` 的解析值 */
  bgPrimary: string
  /** 此刻 `var(--theme-text-primary)` 的解析值 */
  textPrimary: string
  /** 此刻 `var(--theme-bg-tertiary)` 的解析值 */
  bgTertiary: string
  /** 外壳（`[data-figure-surface]`）里面解析出来的图坐着的那层底：`--figure-surface`，没设就是页面底 bg-primary */
  figureSurface: string
  /** 放图那一格的 computed background-color（透明 = 图直接坐在卡片底色上） */
  figureBackground: string
}

/** 放图那一格与图本身的几何（CSS px） */
export interface MermaidGeometry {
  mode: string
  /** 图的原始尺寸（根 `<svg>` 的 viewBox 宽高） */
  viewBox: { width: number; height: number }
  /** `<svg>` 的渲染矩形（`bottom` 是视口坐标） */
  svg: { width: number; height: number; bottom: number }
  /** 放图那一格的外框（border-box；`bottom` 是视口坐标） */
  box: { width: number; height: number; bottom: number }
  /** 放图那一格的 computed mask-image（或 -webkit-mask-image）不是 none —— 截断时的底部渐隐 */
  masked: boolean
  /** 放图那一格挂着 `data-mermaid-unfolded` */
  unfolded: boolean
  /** 放图那一格的内容宽（去掉左右内边距）—— 图能占的最宽处 */
  contentWidth: number
  /** 截断时外框的上限：480 + 上下内边距 1.5rem（按根字号换算） */
  capHeight: number
}

export interface MermaidDialogShot {
  open: boolean
  /** 遮罩进入了关闭动效（`dialog-closing`） */
  closing: boolean
  /** 弹窗里那张图的渲染宽度 */
  svgWidth: number
  /** 它的 viewBox 宽（原宽） */
  viewBoxWidth: number
  /** 弹窗滚动区（图外面那层 overflow-auto） */
  scrollHeight: number
  clientHeight: number
  scrollWidth: number
  clientWidth: number
  /** 窗口的 innerWidth（面板最宽 92vw） */
  innerWidth: number
}

/** 视口坐标下的上下沿（CSS px） */
export interface MermaidVSpan {
  top: number
  bottom: number
  height: number
}

/** 卡片在对话滚动区里的位置（`.conversation-scroller`；视口坐标，CSS px） */
export interface MermaidViewport {
  /** 图块外壳（`[data-figure-block="mermaid"]`） */
  card: MermaidVSpan
  /** 图底下那一条；没有 = null */
  bar: MermaidVSpan | null
  /**
   * 看得见的那一段：上沿 = 滚动区上沿，下沿 = 滚动区下沿与悬浮输入卡片（`textarea.closest('.rounded-2xl')`）
   * 上沿取小 —— 输入卡片浮在列表上面，被它盖住的不算看得见
   */
  view: { top: number; bottom: number }
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** 卡片底下还有多少内容（滚动内容的末尾 − 卡片下沿） */
  belowCard: number
}

/**
 * 这张卡在某一个动画帧里的样子（`watchPaint` 采的；只留与上一帧不同的，第一帧总留）。在 rAF 回调里采 ——
 * 它就跑在那一帧画之前，所以采到的是马上要画出来的 DOM
 */
export interface MermaidPaintFrame {
  /** watchPaint() 之后的第几次 rAF（从 1 数） */
  frame: number
  /**
   * 图块外壳（`[data-figure-block="mermaid"]`）的页内编号（与 svgTag 同一套 `__e2eSvgTags` 发号）；
   * 0 = 卡片不在 DOM 里。认卡片经卡片里的 mermaid 锚点（图 / 占位行），所以占位阶段也认得出
   */
  card: number
  /** 放图那一格里根 `<svg>` 的编号；0 = 没有图 */
  svg: number
  /** `data-mermaid-figure` 的值；没有图 = null */
  mode: string | null
  /** 放图那一格挂着 `data-mermaid-unfolded` */
  unfolded: boolean
  /** 根 `<svg>` 的 viewBox 宽 = pele 排出来的布局宽 */
  viewBoxWidth: number
  /** 放图那一格的内容宽（clientWidth − 左右内边距，同 geometry().contentWidth） */
  contentWidth: number
  /** `<svg>` 的渲染宽 */
  svgWidth: number
  /** 放图那一格的外框高（border-box） */
  boxHeight: number
}

/** `watchPaint` 的句柄 */
export interface MermaidPaintWatch {
  /** 停止采样，回总的 rAF 次数与留下的帧 */
  stop(): Promise<{ ticks: number; frames: MermaidPaintFrame[] }>
}

/** 绑在「正文里含某个标记」的那条助手消息上（见 assistantBodyWith）；弹窗与主题是全局的 */
export interface MermaidPane {
  /** 那条正文里的 mermaid 卡；正文还没上屏、或里面没有 mermaid 卡 = null */
  shot(): Promise<MermaidShot | null>
  /** 等图画出来（`[data-mermaid-figure] > svg`） */
  waitFigure(timeoutMs?: number): Promise<void>
  colors(): Promise<MermaidColors>
  geometry(): Promise<MermaidGeometry>
  /**
   * 屏幕上那张根 `<svg>` 的身份编号（页内 WeakMap 发号，不给节点挂东西）：同一个元素 = 同一个号，
   * 换了新元素（重渲）= 新号；没有图 = 0。pele 的根没有 id，不能拿 id 认
   */
  svgTag(): Promise<number>
  /** 根上的 data-theme */
  theme(): Promise<string>
  /** 直接改根上的 data-theme（MermaidBlock 观察的就是这个属性；不经设置，不落盘） */
  setTheme(id: string): Promise<void>
  /**
   * 点「展开」（底条或工具栏那颗，`el.click()`，不必在视野里）并等放图那一格挂上 `data-mermaid-unfolded`
   */
  unfold(via: 'bar' | 'toolbar'): Promise<void>
  /** 点「收起」，等 `data-mermaid-unfolded` 撤掉，再等两帧（组件在下一帧把卡片滚回视野） */
  fold(via: 'bar' | 'toolbar'): Promise<void>
  /** 把图底下那一条滚到滚动区中间（`scrollIntoView({ block: 'center' })`），等一帧 */
  revealBar(): Promise<void>
  /** 把卡片上沿滚到滚动区顶上（`scrollIntoView({ block: 'start' })`），等一帧 */
  revealCard(): Promise<void>
  viewport(): Promise<MermaidViewport>
  /** 点「Full size」并等弹窗出现 */
  openDialog(): Promise<void>
  dialog(): Promise<MermaidDialogShot>
  /** 三种关法之一，并等弹窗卸下（关闭动效 120ms） */
  closeDialog(via: 'escape' | 'backdrop' | 'button'): Promise<void>
  /**
   * 每个动画帧采一次这张卡，直到 stop()（见 MermaidPaintFrame）—— 「重挂的第一帧画成什么样」是逐帧的
   * 断言，轮询与 MutationObserver 都看不到哪一版 DOM 真的被画了出来。一个标记一个观察器（页内按标记
   * 存），同一标记再调一次就停掉旧的、重新开始
   */
  watchPaint(): Promise<MermaidPaintWatch>
}

export function mermaidPane(main: CdpClient, marker: string): MermaidPane {
  const BODY = assistantBodyWith(marker)
  const FIGURE = `(${BODY})?.querySelector('[data-mermaid-figure]')`
  const PANEL = `document.querySelector('[data-mermaid-dialog]')`
  /** 本标记的 watchPaint 状态（页内） */
  const PAINT = `(window.__e2eMermaidPaint ??= {})[${JSON.stringify(marker)}]`

  const dialog = (): Promise<MermaidDialogShot> =>
    main.eval<MermaidDialogShot>(`(() => {
      const panel = ${PANEL}
      if (!panel) {
        return {
          open: false, closing: false, svgWidth: 0, viewBoxWidth: 0, scrollHeight: 0, clientHeight: 0,
          scrollWidth: 0, clientWidth: 0, innerWidth
        }
      }
      const svg = [...panel.querySelectorAll('svg')].find((s) => !s.classList.contains('lucide'))
      const scroller = svg?.closest('.overflow-auto')
      const vb = (svg?.getAttribute('viewBox') ?? '').trim().split(/[\\s,]+/).map(Number)
      return {
        open: true,
        closing: panel.parentElement?.classList.contains('dialog-closing') ?? false,
        svgWidth: svg ? svg.getBoundingClientRect().width : 0,
        viewBoxWidth: vb[2] ?? 0,
        scrollHeight: scroller?.scrollHeight ?? 0,
        clientHeight: scroller?.clientHeight ?? 0,
        scrollWidth: scroller?.scrollWidth ?? 0,
        clientWidth: scroller?.clientWidth ?? 0,
        innerWidth
      }
    })()`)

  /** 两颗「展开 / 收起」的选择器 */
  const UNFOLD_BTN = {
    bar: '[data-mermaid-unfold-bar]',
    toolbar: '[data-mermaid-unfold]'
  } as const
  const clickUnfold = async (via: 'bar' | 'toolbar'): Promise<void> => {
    await main.eval(`(() => {
      const btn = (${BODY})?.querySelector(${JSON.stringify(UNFOLD_BTN[via])})
      if (!btn) throw new Error('no mermaid unfold ${via} on screen')
      btn.click()
      return true
    })()`)
  }
  const isUnfolded = (): Promise<boolean> =>
    main.eval<boolean>(`!!(${FIGURE})?.hasAttribute('data-mermaid-unfolded')`)
  const frames = (n: number): Promise<unknown> =>
    main.eval(`new Promise((resolve) => {
      let left = ${n}
      const step = () => (--left <= 0 ? resolve(true) : requestAnimationFrame(step))
      requestAnimationFrame(step)
    })`)

  return {
    shot: () =>
      main.eval<MermaidShot | null>(`(() => {
        const body = ${BODY}
        if (!body) return null
        const figure = body.querySelector('[data-mermaid-figure]')
        const pending = body.querySelector('[data-mermaid-pending]')
        const error = body.querySelector('[data-mermaid-error]')
        const button = (sel) => {
          const btn = body.querySelector(sel)
          return btn
            ? {
                text: (btn.textContent ?? '').trim(),
                expanded: btn.getAttribute('aria-expanded') === 'true'
              }
            : null
        }
        if (!figure && !pending && !error && !body.querySelector('[data-mermaid-expand]')) {
          // 切到源码的图块没有上面任何一个锚点，只剩 <pre> —— 靠外壳自己认
          if (!body.querySelector('[data-figure-block="mermaid"]')) return null
        }
        return {
          figure: figure ? figure.getAttribute('data-mermaid-figure') : null,
          pending: pending ? (pending.textContent ?? '').trim() : null,
          error: error ? (error.querySelector('pre')?.textContent ?? '') : null,
          pres: body.querySelectorAll('pre').length,
          fullSize: !!body.querySelector('[data-mermaid-expand]'),
          unfold: button('[data-mermaid-unfold]'),
          bar: button('[data-mermaid-unfold-bar]'),
          unfolded: !!figure?.hasAttribute('data-mermaid-unfolded')
        }
      })()`),
    waitFigure: async (timeoutMs = 25_000) => {
      await until(
        () => main.eval<boolean>(`!!(${BODY})?.querySelector('[data-mermaid-figure] > svg')`),
        `mermaid figure painted in the bubble with ${JSON.stringify(marker)}`,
        timeoutMs
      )
    },
    colors: () =>
      main.eval<MermaidColors>(`(() => {
        const figure = ${FIGURE}
        const svg = figure?.querySelector(':scope > svg')
        if (!svg) throw new Error('no mermaid figure on screen')
        const shape = [
          ...svg.querySelectorAll(
            '.pele-node rect, .pele-node path, .pele-node polygon, .pele-node circle'
          )
        ].find((el) => {
          const fill = getComputedStyle(el).fill
          return !!fill && fill !== 'none'
        })
        const label = svg.querySelector('.pele-node .pele-label')
        const edgeBg = svg.querySelector('.pele-edge-label rect')
        const resolveIn = (parent, css) => {
          const probe = document.createElement('span')
          probe.style.color = css
          parent.appendChild(probe)
          const color = getComputedStyle(probe).color
          probe.remove()
          return color
        }
        const card = figure.closest('[data-figure-surface]')
        return {
          nodeFill: shape ? getComputedStyle(shape).fill : '',
          labelColor: label ? getComputedStyle(label).fill : '',
          edgeLabelFill: edgeBg ? getComputedStyle(edgeBg).fill : '',
          bgPrimary: resolveIn(document.body, 'var(--theme-bg-primary)'),
          bgTertiary: resolveIn(document.body, 'var(--theme-bg-tertiary)'),
          textPrimary: resolveIn(document.body, 'var(--theme-text-primary)'),
          figureSurface: card
            ? resolveIn(card, 'var(--figure-surface, var(--theme-bg-primary))')
            : '',
          figureBackground: getComputedStyle(figure).backgroundColor
        }
      })()`),
    geometry: () =>
      main.eval<MermaidGeometry>(`(() => {
        const figure = ${FIGURE}
        const svg = figure?.querySelector(':scope > svg')
        if (!svg) throw new Error('no mermaid figure on screen')
        const vb = (svg.getAttribute('viewBox') ?? '').trim().split(/[\\s,]+/).map(Number)
        const sr = svg.getBoundingClientRect()
        const fr = figure.getBoundingClientRect()
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
        const fs = getComputedStyle(figure)
        const mask = [fs.maskImage, fs.webkitMaskImage].find((m) => m && m !== 'none')
        return {
          mode: figure.getAttribute('data-mermaid-figure') ?? '',
          viewBox: { width: vb[2] ?? 0, height: vb[3] ?? 0 },
          svg: { width: sr.width, height: sr.height, bottom: sr.bottom },
          box: { width: fr.width, height: fr.height, bottom: fr.bottom },
          masked: !!mask,
          unfolded: figure.hasAttribute('data-mermaid-unfolded'),
          contentWidth:
            figure.clientWidth -
            parseFloat(getComputedStyle(figure).paddingLeft) -
            parseFloat(getComputedStyle(figure).paddingRight),
          capHeight: 480 + 1.5 * rem
        }
      })()`),
    svgTag: () =>
      main.eval<number>(`(() => {
        const svg = (${FIGURE})?.querySelector(':scope > svg')
        if (!svg) return 0
        const tags = (window.__e2eSvgTags ??= { map: new WeakMap(), next: 1 })
        if (!tags.map.has(svg)) tags.map.set(svg, tags.next++)
        return tags.map.get(svg)
      })()`),
    theme: () => main.eval<string>(`document.documentElement.getAttribute('data-theme') ?? ''`),
    setTheme: async (id) => {
      await main.eval(
        `document.documentElement.setAttribute('data-theme', ${JSON.stringify(id)}); true`
      )
    },
    unfold: async (via) => {
      await clickUnfold(via)
      await until(isUnfolded, `mermaid figure unfolded via the ${via}`)
    },
    fold: async (via) => {
      await clickUnfold(via)
      await until(async () => !(await isUnfolded()), `mermaid figure folded via the ${via}`)
      await frames(2)
    },
    revealBar: async () => {
      await main.eval(`(() => {
        const bar = (${BODY})?.querySelector('[data-mermaid-unfold-bar]')
        if (!bar) throw new Error('no mermaid unfold bar on screen')
        bar.scrollIntoView({ block: 'center' })
        return true
      })()`)
      await frames(1)
    },
    revealCard: async () => {
      await main.eval(`(() => {
        const card = (${FIGURE})?.closest('[data-figure-block="mermaid"]')
        if (!card) throw new Error('no mermaid card on screen')
        card.scrollIntoView({ block: 'start' })
        return true
      })()`)
      await frames(1)
    },
    viewport: () =>
      main.eval<MermaidViewport>(`(() => {
        const figure = ${FIGURE}
        const card = figure?.closest('[data-figure-block="mermaid"]')
        const scroller = document.querySelector('.conversation-scroller')
        if (!card || !scroller) throw new Error('no mermaid card in the conversation')
        const span = (el) => {
          const r = el.getBoundingClientRect()
          return { top: r.top, bottom: r.bottom, height: r.height }
        }
        const bar = card.querySelector('[data-mermaid-unfold-bar]')
        const sr = scroller.getBoundingClientRect()
        const input = document.querySelector('textarea:not([data-other-input])')?.closest('.rounded-2xl')
        const cr = card.getBoundingClientRect()
        return {
          card: span(card),
          bar: bar ? span(bar) : null,
          view: {
            top: sr.top,
            bottom: input ? Math.min(sr.bottom, input.getBoundingClientRect().top) : sr.bottom
          },
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          belowCard: scroller.scrollHeight - (scroller.scrollTop + (cr.bottom - sr.top))
        }
      })()`),
    openDialog: async () => {
      await main.eval(`(() => {
        const btn = (${BODY})?.querySelector('[data-mermaid-expand]')
        if (!btn) throw new Error('no mermaid full-size button on screen')
        btn.click()
        return true
      })()`)
      await until(() => main.eval<boolean>(`${PANEL} !== null`), 'mermaid dialog opened')
      // 等入场动效（.dialog-panel 从 scale(0.96) 放大，120ms）走完 —— 动效期间量到的矩形
      // 是缩小过的，「原宽」会差出 4%
      await main.eval(`(async () => {
        const panel = ${PANEL}
        await Promise.all(
          [panel, panel.parentElement].flatMap((el) => el.getAnimations()).map((a) => a.finished)
        )
        return true
      })()`)
    },
    dialog,
    closeDialog: async (via) => {
      const act =
        via === 'escape'
          ? `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
          : via === 'backdrop'
            ? // 点的是遮罩本身（面板的父节点）：点在面板里面不该关
              `${PANEL}.parentElement.dispatchEvent(new MouseEvent('click', { bubbles: true }))`
            : `${PANEL}.querySelector('button[aria-label="Close"]').click()`
      await main.eval(`(() => { ${act}; return true })()`)
      await until(() => main.eval<boolean>(`${PANEL} === null`), `mermaid dialog closed via ${via}`)
    },
    watchPaint: async () => {
      await main.eval(`(() => {
        const prev = ${PAINT}
        if (prev) prev.running = false
        const tags = (window.__e2eSvgTags ??= { map: new WeakMap(), next: 1 })
        const idOf = (el) => {
          if (!el) return 0
          if (!tags.map.has(el)) tags.map.set(el, tags.next++)
          return tags.map.get(el)
        }
        const state = { running: true, ticks: 0, frames: [], last: '' }
        const sample = () => {
          const body = ${BODY}
          // 经卡片里的 mermaid 锚点认卡片：占位阶段（还没有图）也认得出
          const anchor = body?.querySelector('[data-mermaid-figure],[data-mermaid-pending]')
          const card = anchor?.closest('[data-figure-block="mermaid"]') ?? null
          const figure = card?.querySelector('[data-mermaid-figure]') ?? null
          const svg = figure?.querySelector(':scope > svg') ?? null
          const vb = (svg?.getAttribute('viewBox') ?? '').trim().split(/[\\s,]+/).map(Number)
          const fs = figure ? getComputedStyle(figure) : null
          return {
            card: idOf(card),
            svg: idOf(svg),
            mode: figure ? figure.getAttribute('data-mermaid-figure') : null,
            unfolded: !!figure?.hasAttribute('data-mermaid-unfolded'),
            viewBoxWidth: svg ? (vb[2] ?? 0) : 0,
            contentWidth: figure
              ? figure.clientWidth - parseFloat(fs.paddingLeft) - parseFloat(fs.paddingRight)
              : 0,
            svgWidth: svg ? svg.getBoundingClientRect().width : 0,
            boxHeight: figure ? figure.getBoundingClientRect().height : 0
          }
        }
        const tick = () => {
          if (!state.running) return
          state.ticks++
          const snap = sample()
          const key = JSON.stringify(snap)
          if (state.frames.length === 0 || key !== state.last) {
            state.last = key
            state.frames.push({ frame: state.ticks, ...snap })
          }
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
        window.__e2eMermaidPaint ??= {}
        window.__e2eMermaidPaint[${JSON.stringify(marker)}] = state
        return true
      })()`)
      return {
        stop: () =>
          main.eval<{ ticks: number; frames: MermaidPaintFrame[] }>(`(() => {
            const state = ${PAINT}
            if (!state) return { ticks: 0, frames: [] }
            state.running = false
            delete window.__e2eMermaidPaint[${JSON.stringify(marker)}]
            return { ticks: state.ticks, frames: state.frames }
          })()`)
      }
    }
  }
}

/** 流式过程中 mermaid 卡的一帧（页内 MutationObserver 记录，连续相同的帧合并） */
export interface MermaidFrame {
  /** `Date.now()`（渲染进程的墙钟，与 spec 进程是同一台机器） */
  t: number
  /** 占位行的文字；没有 = null */
  pending: string | null
  /** 图在不在 */
  figure: boolean
  /** 错误卡在不在 */
  error: boolean
  /** 流式占位卡（`streaming-live`）在不在 = 这一轮还没结束 */
  busy: boolean
  /** 正文里是否已出现尾部标记（= 最后一片已经上屏） */
  tail: boolean
  /** 图里的节点数（`[data-mermaid-figure] .pele-node`）；没有图 = 0 */
  nodes: number
  /** 卡片工具栏上有没有导出按钮（`[data-figure-export]`） */
  exportable: boolean
}

export interface MermaidWatch {
  /**
   * 开始观察正文里含 `headMarker` 的那条助手消息（幂等：重复调用重新开始）；那条消息还没上屏时
   * 记的是全空的帧。`tailMarker` 用来认「最后一片到了」
   */
  start(headMarker: string, tailMarker: string): Promise<void>
  frames(): Promise<MermaidFrame[]>
  /** 停止观察（不清空已记录的帧） */
  stop(): Promise<void>
}

/**
 * mermaid 卡的变动观察器 —— 「写围栏期间一直只有占位」「最后一片之后多久出图」都是**时段**断言，
 * 轮询（400ms 一次）会漏掉中间态；装在页内，每次 DOM 变动记一帧（同 bubbleWatch）。
 */
export function mermaidWatch(main: CdpClient): MermaidWatch {
  const KEY = '__e2eMermaidWatch'
  return {
    start: async (headMarker, tailMarker) => {
      await main.eval(`(() => {
        const prev = window.${KEY}
        if (prev && prev.obs) prev.obs.disconnect()
        const marker = ${JSON.stringify(tailMarker)}
        const state = { frames: [], obs: null }
        const snap = () => {
          const body = ${assistantBodyWith(headMarker)}
          const pending = body?.querySelector('[data-mermaid-pending]')
          // 卡片 = 放图那一格 / 占位行的父节点（两者都是卡片的直接孩子）；错误卡没有导出
          const card = body?.querySelector('[data-mermaid-figure],[data-mermaid-pending]')?.parentElement
          const frame = {
            t: Date.now(),
            pending: pending ? (pending.textContent ?? '').trim() : null,
            figure: !!body?.querySelector('[data-mermaid-figure] > svg'),
            error: !!body?.querySelector('[data-mermaid-error]'),
            busy: !!document.querySelector('[data-msg-id="streaming-live"]'),
            tail: (body?.textContent ?? '').includes(marker),
            nodes: body?.querySelectorAll('[data-mermaid-figure] .pele-node').length ?? 0,
            exportable: !!card?.querySelector('[data-figure-export]')
          }
          const last = state.frames[state.frames.length - 1]
          if (
            last &&
            last.pending === frame.pending &&
            last.figure === frame.figure &&
            last.error === frame.error &&
            last.busy === frame.busy &&
            last.tail === frame.tail &&
            last.nodes === frame.nodes &&
            last.exportable === frame.exportable
          )
            return
          state.frames.push(frame)
        }
        snap()
        state.obs = new MutationObserver(snap)
        state.obs.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true
        })
        window.${KEY} = state
        return true
      })()`)
    },
    frames: () => main.eval<MermaidFrame[]>(`(window.${KEY}?.frames ?? []).map((f) => f)`),
    stop: async () => {
      await main.eval(`(() => {
        if (window.${KEY}?.obs) window.${KEY}.obs.disconnect()
        return true
      })()`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 对话里的 ```interactive 交互图（chat-ui 的 InteractiveBlock；`.html` 的 ```artifact 引用也走它）
//
// 锚点全是组件自己打的 data 属性：`data-interactive-figure`（整张卡）、`data-interactive-pending`
// （围栏还没闭合时的占位行）、`data-interactive-unsupported`（宿主跑不了交互图时的源码卡）、
// `data-interactive-rerun` / `data-interactive-toggle`（工具栏上的两个按钮）。沙箱就是卡里唯一的
// iframe。卡片一律在**正文里含本轮标记的那条**助手消息里找（assistantBodyWith，理由同 mermaid）。
//
// iframe 是不透明源（`sandbox="allow-scripts"`），主页面读不进它的 DOM —— 块里的结果由块自己经
// `shuvix.sendPrompt(…)` 填进输入框，spec 用 `chatPane.inputValue()` 读回来；这里只读宿主这一侧
// 看得见的东西（属性、高度、工具栏）。「还是不是同一个 iframe 节点」靠页内给节点挂的 expando 判：
// 重挂载换的是节点，expando 跟着旧节点一起走。

/** 那条助手正文里交互图卡的此刻 */
export interface InteractiveShot {
  /** 占位行在不在（围栏还没闭合） */
  pending: boolean
  /** 占位行的文字（带源码行数）；没有 = null */
  pendingText: string | null
  /** 卡里 iframe 的个数（看源码时为 0） */
  frames: number
  /** iframe 的 `sandbox` 属性原文（getAttribute，不经 DOMTokenList）；没有 iframe = null */
  sandbox: string | null
  /** iframe 的 `referrerpolicy` 属性；没有 iframe = null */
  referrerPolicy: string | null
  /** iframe 有没有 `src` 属性（只该有 srcdoc） */
  hasSrc: boolean
  /** srcdoc 的前 600 字符（CSP meta 在最前面，够看） */
  srcdocHead: string
  srcdocLength: number
  /** 图底下说明行里的名字（`[data-figure-label]`：artifact 引用的标题；围栏图没有名字 = ''） */
  toolbarTitle: string
  /** iframe 的 `title` 属性；没有 iframe = null */
  frameTitle: string | null
  /** iframe 的内联高度（`120px` 这种）；没有 iframe = '' */
  height: string
  /** 看源码时卡里 `<pre>` 的文字；没在看源码 = null */
  source: string | null
  /** 工具栏的「重新运行」在不在 */
  rerun: boolean
  /** 工具栏的「源码 / 交互」切换钮在不在 */
  toggle: boolean
  /** 宿主跑不了交互图时的源码卡（`data-interactive-unsupported`）在不在 —— 与上面的卡互斥 */
  unsupported: boolean
}

/** 绑在「正文里含某个标记」的那条助手消息上（见 assistantBodyWith） */
export interface InteractivePane {
  /** 那条正文里的第一张交互图卡；正文还没上屏、或里面没有交互图卡 = null */
  shot(): Promise<InteractiveShot | null>
  /** 等沙箱 iframe 挂上，回那一刻的快照 */
  waitFrame(timeoutMs?: number): Promise<InteractiveShot>
  /** 此刻 iframe 的整份 `srcdoc`（shot 只留前 600 字符）；没有 iframe = null */
  srcdoc(): Promise<string | null>
  /** 给此刻的 iframe 节点挂一个页内 expando；没有 iframe 回 false */
  markFrame(tag: string): Promise<boolean>
  /** 此刻 iframe 节点上的 expando（换了节点就没了 → null）；没有 iframe 也是 null */
  frameMark(): Promise<string | null>
  /** 点工具栏的「源码 / 交互」切换钮 */
  toggleSource(): Promise<void>
  /** 点工具栏的「重新运行」 */
  rerun(): Promise<void>
  /**
   * 页内每 `everyMs`（缺省 10ms）取一次 iframe 的内联高度，持续 `durationMs`，只记变化 —— 第一条是
   * 开始那一刻的值（那一刻还没有 iframe = `''`）。「高度来回跳」是时段断言，而一个来回只有几十毫秒，
   * 从 spec 进程逐次 CDP 轮询会漏掉，所以采样整段跑在页内、一次带回
   */
  heightTrace(durationMs: number, everyMs?: number): Promise<InteractiveHeightSample[]>
  /**
   * 宿主主文档里 `var(name)` 此刻解析成的颜色（探针 span 挂在主文档上取 computed color）——
   * 与块里 `shuvix.color(name)` / `getComputedStyle` 读到的比对：两边同一套 token 原串、同一个
   * color-scheme，解析值应当逐字相等
   */
  hostTokenColor(name: string): Promise<string>
  /**
   * 在 iframe 露出来的那一截中间滚一下**真滚轮**（CDP `Input.dispatchMouseEvent` 的 `mouseWheel`，可信
   * 输入，坐标是主窗口视口的 CSS px）：那一截 = iframe 落在对话滚动区以内、浮动输入卡之上的部分。
   * 回落点；一点都没露出来就抛。脚本里改 `scrollTop` 证明不了「用户滚得动」—— `overflow: hidden`
   * 的根元素照样能被脚本滚，只有滚轮分得清
   */
  wheelOverFrame(deltaY: number): Promise<{ x: number; y: number }>
}

/** heightTrace 的一条记录：高度在这一刻变成了 `height` */
export interface InteractiveHeightSample {
  /** 距采样开始的毫秒数（渲染进程的 performance.now，取整） */
  t: number
  /** iframe 的内联高度（`401px` 这种）；没有 iframe = '' */
  height: string
}

export function interactivePane(main: CdpClient, marker: string): InteractivePane {
  const BODY = assistantBodyWith(marker)
  const CARD = `(${BODY})?.querySelector('[data-interactive-figure], [data-interactive-unsupported]')`
  const FRAME = `(${BODY})?.querySelector('[data-interactive-figure] iframe')`
  const EXPANDO = '__e2eInteractiveMark'

  const shot = (): Promise<InteractiveShot | null> =>
    main.eval<InteractiveShot | null>(`(() => {
      const card = ${CARD}
      if (!card) return null
      const unsupported = card.hasAttribute('data-interactive-unsupported')
      const frames = [...card.querySelectorAll('iframe')]
      const frame = frames[0] ?? null
      const pending = card.querySelector('[data-interactive-pending]')
      const pre = card.querySelector('pre')
      const srcdoc = frame?.getAttribute('srcdoc') ?? ''
      return {
        pending: !!pending,
        pendingText: pending ? (pending.textContent ?? '').trim() : null,
        frames: frames.length,
        sandbox: frame ? frame.getAttribute('sandbox') : null,
        referrerPolicy: frame ? frame.getAttribute('referrerpolicy') : null,
        hasSrc: !!frame && frame.hasAttribute('src'),
        srcdocHead: srcdoc.slice(0, 600),
        srcdocLength: srcdoc.length,
        toolbarTitle: unsupported
          ? ''
          : (card.querySelector('[data-figure-label]')?.textContent ?? '').trim(),
        frameTitle: frame ? frame.getAttribute('title') : null,
        height: frame ? frame.style.height : '',
        source: !unsupported && pre ? (pre.textContent ?? '') : null,
        rerun: !!card.querySelector('[data-interactive-rerun]'),
        toggle: !!card.querySelector('[data-interactive-toggle]'),
        unsupported
      }
    })()`)

  const click = async (attr: string): Promise<void> => {
    await main.eval(`(() => {
      const btn = (${BODY})?.querySelector('[${attr}]')
      if (!btn) throw new Error('no ${attr} button on screen')
      btn.click()
      return true
    })()`)
    await sleep(150)
  }

  return {
    shot,
    waitFrame: (timeoutMs = 25_000) =>
      until(
        async () => {
          const s = await shot()
          return s && s.frames > 0 ? s : null
        },
        `interactive iframe mounted in the bubble with ${JSON.stringify(marker)}`,
        timeoutMs
      ),
    srcdoc: () => main.eval<string | null>(`(${FRAME})?.getAttribute('srcdoc') ?? null`),
    markFrame: (tag) =>
      main.eval<boolean>(`(() => {
        const frame = ${FRAME}
        if (!frame) return false
        frame.${EXPANDO} = ${JSON.stringify(tag)}
        return true
      })()`),
    frameMark: async () =>
      (await main.eval<string | null>(`(${FRAME})?.${EXPANDO} ?? null`)) ?? null,
    toggleSource: () => click('data-interactive-toggle'),
    rerun: () => click('data-interactive-rerun'),
    heightTrace: (durationMs, everyMs = 10) =>
      main.eval<InteractiveHeightSample[]>(`new Promise((resolve) => {
        const t0 = performance.now()
        const out = []
        let timer = 0
        const tick = () => {
          const frame = ${FRAME}
          const height = frame ? frame.style.height : ''
          const t = performance.now() - t0
          if (!out.length || out[out.length - 1].height !== height) {
            out.push({ t: Math.round(t), height })
          }
          if (t >= ${durationMs}) {
            clearInterval(timer)
            resolve(out)
          }
        }
        tick()
        timer = setInterval(tick, ${everyMs})
      })`),
    hostTokenColor: (name) =>
      main.eval<string>(`(() => {
        const probe = document.createElement('span')
        probe.style.display = 'none'
        document.body.appendChild(probe)
        probe.style.color = 'var(' + ${JSON.stringify(name)} + ')'
        const color = getComputedStyle(probe).color
        probe.remove()
        return color
      })()`),
    wheelOverFrame: async (deltaY) => {
      const point = await main.eval<{ x: number; y: number } | null>(`(() => {
        const frame = ${FRAME}
        const scroller = document.querySelector('.conversation-scroller')
        if (!frame || !scroller) return null
        const f = frame.getBoundingClientRect()
        const s = scroller.getBoundingClientRect()
        const card = document.querySelector('textarea:not([data-other-input])')?.closest('.rounded-2xl') ?? null
        const top = Math.max(f.top, s.top)
        const bottom = Math.min(f.bottom, s.bottom, card ? card.getBoundingClientRect().top : Infinity)
        const left = Math.max(f.left, s.left)
        const right = Math.min(f.right, s.right)
        if (bottom - top < 20 || right - left < 20) return null
        return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) }
      })()`)
      if (!point) {
        throw new Error(`the interactive iframe with ${JSON.stringify(marker)} is not on screen`)
      }
      await main.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      await main.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        ...point,
        deltaX: 0,
        deltaY
      })
      return point
    }
  }
}

/** 流式过程中交互图卡的一帧（页内 MutationObserver 记录，连续相同的帧合并） */
export interface InteractiveFrame {
  /** `Date.now()`（渲染进程的墙钟） */
  t: number
  /** 占位行在不在 */
  pending: boolean
  /** 占位行的文字；没有 = null（行数跟着源码长） */
  pendingText: string | null
  /**
   * 此刻卡里那个 iframe **节点**的编号：页内按节点身份给号，第一个见到的是 1，每换一个新节点 +1；
   * 没有 iframe = 0。一段录像里出现过的非零编号只有一个 = 从挂上到最后都没重挂载过
   */
  frame: number
  /** 流式占位卡（`streaming-live`）在不在 = 这一轮还没结束 */
  busy: boolean
  /** 正文里是否已出现尾部标记（= 围栏之后那一片已经上屏） */
  tail: boolean
}

export interface InteractiveWatch {
  /** 开始观察正文里含 `headMarker` 的那条助手消息（幂等：重复调用重新开始）；`tailMarker` 认最后一片 */
  start(headMarker: string, tailMarker: string): Promise<void>
  frames(): Promise<InteractiveFrame[]>
  /** 停止观察（不清空已记录的帧） */
  stop(): Promise<void>
}

/**
 * 交互图卡的变动观察器 —— 「围栏闭合之前一直只有占位」「挂上之后到落定都没换过节点」都是**时段**
 * 断言，轮询会漏掉中间态（同 mermaidWatch）。节点身份用页内的 WeakMap 编号，不给节点挂东西。
 */
export function interactiveWatch(main: CdpClient): InteractiveWatch {
  const KEY = '__e2eInteractiveWatch'
  return {
    start: async (headMarker, tailMarker) => {
      await main.eval(`(() => {
        const prev = window.${KEY}
        if (prev && prev.obs) prev.obs.disconnect()
        const marker = ${JSON.stringify(tailMarker)}
        const ids = new WeakMap()
        const state = { frames: [], obs: null, next: 1 }
        const idOf = (node) => {
          if (!node) return 0
          if (!ids.has(node)) ids.set(node, state.next++)
          return ids.get(node)
        }
        const snap = () => {
          const body = ${assistantBodyWith(headMarker)}
          const card = body?.querySelector('[data-interactive-figure]')
          const pending = card?.querySelector('[data-interactive-pending]')
          const frame = {
            t: Date.now(),
            pending: !!pending,
            pendingText: pending ? (pending.textContent ?? '').trim() : null,
            frame: idOf(card?.querySelector('iframe') ?? null),
            busy: !!document.querySelector('[data-msg-id="streaming-live"]'),
            tail: (body?.textContent ?? '').includes(marker)
          }
          const last = state.frames[state.frames.length - 1]
          if (
            last &&
            last.pending === frame.pending &&
            last.pendingText === frame.pendingText &&
            last.frame === frame.frame &&
            last.busy === frame.busy &&
            last.tail === frame.tail
          )
            return
          state.frames.push(frame)
        }
        snap()
        state.obs = new MutationObserver(snap)
        state.obs.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true
        })
        window.${KEY} = state
        return true
      })()`)
    },
    frames: () => main.eval<InteractiveFrame[]>(`(window.${KEY}?.frames ?? []).map((f) => f)`),
    stop: async () => {
      await main.eval(`(() => {
        if (window.${KEY}?.obs) window.${KEY}.obs.disconnect()
        return true
      })()`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// A3 · 输入框 `@` 提及弹层（AtMentionPopover）—— 多源
//
// 裸 `@` 合并分区（文件 / 知识库两段，每源 ≤5，方向键跨段扁平循环）；`@源:query` 显式
// 路由单源（此时只一段、不出段头）。行锚点是组件自带的 data-at-suggestion：
//   - 文件     = 工作区相对路径（如 `docs/alpha-guide.md`）
//   - 知识条目 = `knowledge:` + 条目 id（如 `knowledge:knowledge/kb-a/notes/x.md`）
// 段头按 data-at-section 认（仅多源并出时渲染）；选中态按**结构类**认（键盘选中 =
// bg-accent/15），不认 i18n 文案。
// 候选表是异步拉的（files.scan / mentions.listKnowledgeEntries），行何时出现由 spec 用 until 等。

/** @ 弹层里的一行 */
export interface AtSuggestionRow {
  /** data-at-suggestion 属性值：文件=工作区相对路径；知识条目=`knowledge:`+条目 id */
  key: string
  /** 主文案（文件名 / 条目标题） */
  label: string
  /** 次文案（文件=所在目录；知识条目=所属库显示名）；无则空串 */
  detail: string
  /** 键盘选中态（bg-accent/15） */
  selected: boolean
}

export interface AtPopoverPane {
  /** 弹层是否在屏（有至少一行） */
  open(): Promise<boolean>
  /** 行快照（document 序 = 扁平循环序；段头不在其中） */
  rows(): Promise<AtSuggestionRow[]>
  /** 段头序列（data-at-section 值，DOM 序）；单源不出段头时为空 */
  sections(): Promise<string[]>
  /**
   * 选中某行 —— 派发 **bubbling mousedown**：行按钮监听的是 onMouseDown
   * （抢在 textarea blur 之前），element.click() 只发 click，选不中。
   */
  select(key: string): Promise<boolean>
}

export function atPopoverPane(main: CdpClient): AtPopoverPane {
  const ROWS = `[...document.querySelectorAll('[data-at-suggestion]')]`
  return {
    open: () => main.eval<boolean>(`${ROWS}.length > 0`),
    rows: () =>
      main.eval<AtSuggestionRow[]>(
        `${ROWS}.map((b) => ({
          key: b.getAttribute('data-at-suggestion') ?? '',
          label: (b.querySelector('span.text-accent')?.textContent ?? '').trim(),
          detail: (b.querySelector('span.text-text-tertiary')?.textContent ?? '').trim(),
          selected: b.className.includes('bg-accent/15')
        }))`
      ),
    sections: () =>
      main.eval<string[]>(
        `[...document.querySelectorAll('[data-at-section]')]
          .map((d) => d.getAttribute('data-at-section') ?? '')`
      ),
    select: async (key) => {
      const hit = await main.eval<boolean>(`(() => {
        const row = ${ROWS}.find(
          (b) => b.getAttribute('data-at-suggestion') === ${JSON.stringify(key)}
        )
        if (!row) return false
        row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
        return true
      })()`)
      await sleep(150)
      return hit
    }
  }
}

// ─── 提议卡片（`suggest` 工具，chat-ui SuggestionCards，2026-10-25） ───
// 认的全是 data 属性：`[data-suggestions]`（一组，`data-suggestion-state` = open / accepted / closed）、
// `[data-suggestion-index]`（一张卡，带参数里的下标）、`[data-suggestion-accept]`（可点击采纳的卡片本身）、
// `[data-suggestion-accepted]`（采纳的那张）、`[data-suggestion-message]`（采纳后发出的那句话），
// 用户气泡上的 `[data-origin-suggestion]`（「采纳的提议」标签）。压淡没有 data 属性，只能认 `opacity-50`。
// 带图的那张（2026-11-01）：以文字为主、每条一行，文字右边一个固定大小的缩略图位 `[data-suggestion-thumb-slot]`
// （一组里有图就每行都留，没图的空着），带图的那格里是 `[data-suggestion-image]` → `figure[data-shown-image=<快照文件名>]`
// （与 show_image 同一个 ShownImageView），点图的按钮就是 figure 里那颗 button。文字列没有 data 属性：它是缩略图位
// 前面那个兄弟节点，按结构认。

/** 视口里的一个框 */
export interface BoxShot {
  top: number
  left: number
  width: number
  height: number
}

/** 提议卡右边那张图 */
export interface SuggestionCardImageShot {
  /** 快照文件名（`data-shown-image`） */
  file: string
  naturalWidth: number
  complete: boolean
  /** `<img>` 元素的框（图本身在框里 object-contain） */
  box: BoxShot | null
}

/** 一张提议卡 */
export interface SuggestionCardShot {
  /** 参数里的下标（坏项不画，所以不一定连续） */
  index: number
  /** 采纳后发出的那句话（全文） */
  message: string
  /** 这张是被采纳的那张 */
  accepted: boolean
  /** 压淡：组关了，或采纳的是别的那张 */
  dimmed: boolean
  /** 有采纳按钮且可点 */
  acceptable: boolean
  /** 卡片右边的图；没带图 / 宿主画不了 → null */
  image: SuggestionCardImageShot | null
  /** 缩略图位的框（没图的那行也有，空着）；整组都没图 → null */
  slot: BoxShot | null
  /** 文字列的框（标题、理由、要发的话） */
  text: BoxShot
  /** 卡片的视口坐标 */
  rect: BoxShot
}

/** 一组提议（一次 suggest 调用） */
export interface SuggestionGroupShot {
  state: string
  cards: SuggestionCardShot[]
  /** 采纳失败时卡片底下那句错误；没有 = null */
  error: string | null
}

export interface SuggestionsPane {
  /** 屏上的每一组（DOM 序） */
  groups(): Promise<SuggestionGroupShot[]>
  /** 点第 `group` 组里下标为 `index` 的那张卡的采纳按钮；按钮不在 / 禁用 → false */
  accept(index: number, group?: number): Promise<boolean>
  /** 点第 `group` 组里下标为 `index` 的那张卡右边的图；卡或图不在 → false */
  clickImage(index: number, group?: number): Promise<boolean>
  /** 带「采纳的提议」标签的用户气泡：消息 id + 正文 */
  acceptedBubbles(): Promise<Array<{ id: string; text: string }>>
  /** 最后一张助手卡的正文（一条回复一段，不含过程区的中间文本） */
  answerParts(): Promise<string[]>
  /** 点最后一张助手卡的「显示源码」（`titleOfShowSource` 是当前语言的按钮标题），交回源码文字；按钮不在 → null */
  showAnswerSource(titleOfShowSource: string): Promise<string | null>
}

export function suggestionsPane(main: CdpClient): SuggestionsPane {
  const GROUPS = `[...document.querySelectorAll('[data-suggestions]')]`
  const CARD_OF = (index: number, group: number): string =>
    `(() => {
      const g = ${GROUPS}[${group}]
      return g ? [...g.querySelectorAll('[data-suggestion-index]')].find(
        (c) => c.getAttribute('data-suggestion-index') === ${JSON.stringify(String(index))}
      ) ?? null : null
    })()`
  return {
    groups: () =>
      main.eval<SuggestionGroupShot[]>(
        `${GROUPS}.map((g) => {
          const cards = [...g.querySelectorAll('[data-suggestion-index]')]
          const box = (el) => {
            const r = el.getBoundingClientRect()
            return { top: r.top, left: r.left, width: r.width, height: r.height }
          }
          return {
            state: g.getAttribute('data-suggestion-state') ?? '',
            cards: cards.map((c) => {
              const slot = c.querySelector('[data-suggestion-thumb-slot]')
              const figure = c.querySelector('[data-suggestion-image] [data-shown-image]')
              const img = figure?.querySelector('img') ?? null
              const message = c.querySelector('[data-suggestion-message]')
              // 文字列：要发的话所在的那一列（缩略图位前面的兄弟节点）
              let text = message
              while (text && text.parentElement && !text.parentElement.contains(slot ?? c)) {
                text = text.parentElement
              }
              return {
                index: Number(c.getAttribute('data-suggestion-index')),
                message: c.querySelector('[data-suggestion-message]')?.textContent ?? '',
                accepted: c.hasAttribute('data-suggestion-accepted'),
                dimmed: c.className.split(/\\s+/).includes('opacity-50'),
                acceptable:
                  c.hasAttribute('data-suggestion-accept') &&
                  c.getAttribute('aria-disabled') !== 'true',
                image: figure
                  ? {
                      file: figure.getAttribute('data-shown-image') ?? '',
                      naturalWidth: img?.naturalWidth ?? 0,
                      complete: !!img?.complete,
                      box: img ? box(img) : null
                    }
                  : null,
                slot: slot ? box(slot) : null,
                text: box(text ?? c),
                rect: box(c)
              }
            }),
            error: g.querySelector('[data-suggestion-error]')?.textContent ?? null
          }
        })`
      ),
    clickImage: (index, group = 0) =>
      main.eval<boolean>(`(() => {
        const card = ${CARD_OF(index, group)}
        const button = card?.querySelector('[data-suggestion-image] [data-shown-image] button')
        if (!button) return false
        button.click()
        return true
      })()`),
    accept: (index, group = 0) =>
      main.eval<boolean>(`(() => {
        const g = ${GROUPS}[${group}]
        const card = g && [...g.querySelectorAll('[data-suggestion-index]')].find(
          (c) => c.getAttribute('data-suggestion-index') === ${JSON.stringify(String(index))}
        )
        if (
          !card ||
          !card.hasAttribute('data-suggestion-accept') ||
          card.getAttribute('aria-disabled') === 'true'
        ) {
          return false
        }
        card.click()
        return true
      })()`),
    acceptedBubbles: () =>
      main.eval<Array<{ id: string; text: string }>>(
        `[...document.querySelectorAll('[data-msg-role="user"]')]
          .filter((el) => el.querySelector('[data-origin-suggestion]'))
          .map((el) => ({
            id: el.getAttribute('data-msg-id') ?? '',
            text: (el.querySelector('.whitespace-pre-wrap')?.textContent ?? '').trim()
          }))`
      ),
    answerParts: () =>
      main.eval<string[]>(`(() => {
        const card = [...document.querySelectorAll('[data-msg-role="assistant"]')].pop()
        return [...(card?.querySelectorAll('.min-w-0 > .markdown-body') ?? [])].map((el) =>
          (el.textContent ?? '').trim()
        )
      })()`),
    showAnswerSource: (titleOfShowSource) =>
      main.eval<string | null>(`(() => {
        const card = [...document.querySelectorAll('[data-msg-role="assistant"]')].pop()
        const button = [...(card?.querySelectorAll('[data-message-actions] button') ?? [])].find(
          (b) => b.getAttribute('title') === ${JSON.stringify(titleOfShowSource)}
        )
        if (!button) return null
        button.click()
        return new Promise((resolve) =>
          requestAnimationFrame(() => resolve(card.querySelector('pre.code-surface')?.textContent ?? null))
        )
      })()`)
  }
}

// ─── 摆给用户看的图（`show_image` 工具与带图提议，chat-ui ShownImagesBlock，2026-11-01） ───
// 认的全是 data 属性：`[data-shown-images]`（一次 show_image 调用的图片块，是助手卡片过程区的一行，与
// `[data-step-group]` / `[data-tool-name]` 并列）、`figure[data-shown-image=<快照文件名>]`（一张图；提议卡顶上的
// 那张也是它，在 `[data-suggestions]` 里）、`[data-shown-image-missing]`（快照没了的那句话）。点图的按钮是 figure
// 里那颗 button，说明是 figcaption。图的地址是 `shuvix-preview://load/?session=<id>&path=shown%3A<文件名>`。
// 终答正文是卡片里的 `.markdown-body`（AssistantBubble 的结构，过程区在它之前）。

/** 对话里的一张图 */
export interface ShownFigureShot {
  /** 快照文件名（`data-shown-image`） */
  file: string
  /** 所在助手卡片的 `data-msg-id`（卡片的锚点 = 这一轮最后那条消息） */
  msgId: string
  /** img 的完整 src；还没取到地址 → 空串 */
  src: string
  /** src 里解码后的 `session` 参数；没有 → null */
  session: string | null
  naturalWidth: number
  naturalHeight: number
  complete: boolean
  /** figcaption 的文字；没有说明 → null */
  caption: string | null
  /** 「这张图不在了」那句话在不在 */
  missing: boolean
  inStepGroup: boolean
  /** 在提议卡里（不是 show_image 的图片块） */
  inSuggestion: boolean
  /** 它的 `[data-shown-images]` 在卡片过程区里排第几行（0 起）；提议卡里的图 → -1 */
  blockIndex: number
  rect: { top: number; left: number; width: number; height: number }
}

/** 一张助手卡片过程区的行（DOM 序），以及终答正文是不是排在过程区之后 */
export interface ShownCardRows {
  /** 每行的种类：'stepGroup' | 'shownImages' | 'tool' | 'other' */
  rows: string[]
  /** 卡片里有 `.markdown-body`，且它在过程区之后 */
  answerAfter: boolean
}

export interface ShownImagesPane {
  /** 对话滚动区里的每一张图（DOM 序，含提议卡里的） */
  figures(): Promise<ShownFigureShot[]>
  /** 等到（`which` 选出的）图里至少 n 张解码完成（complete 且 naturalWidth > 0），交回那时的全部快照 */
  waitLoaded(n: number, which?: (f: ShownFigureShot) => boolean): Promise<ShownFigureShot[]>
  /** 点 `figures()` 里第 index 张图的按钮；不在 / 没有按钮 → false */
  click(index: number): Promise<boolean>
  /** 锚点为 `msgId` 的助手卡片的过程区；卡片不在 / 没有过程区 → null */
  cardRows(msgId: string): Promise<ShownCardRows | null>
  /** 把对话滚动区滚到顶 / 底（虚拟列表只挂视口附近的条目） */
  scrollConversation(to: 'top' | 'bottom'): Promise<void>
}

export function shownImagesPane(main: CdpClient): ShownImagesPane {
  const SCROLLER = `document.querySelector('.conversation-scroller')`
  const FIGURES = `[...(${SCROLLER}?.querySelectorAll('[data-shown-image]') ?? [])]`
  const ROW_KIND = `(el) => el.hasAttribute('data-step-group')
    ? 'stepGroup'
    : el.hasAttribute('data-shown-images')
      ? 'shownImages'
      : el.hasAttribute('data-tool-name')
        ? 'tool'
        : 'other'`
  const figures = (): Promise<ShownFigureShot[]> =>
    main.eval<ShownFigureShot[]>(
      `${FIGURES}.map((f) => {
        const img = f.querySelector('img')
        const src = img?.getAttribute('src') ?? ''
        const m = /[?&]session=([^&]*)/.exec(src)
        const block = f.closest('[data-shown-images]')
        const inSuggestion = f.closest('[data-suggestions]') !== null
        const r = f.getBoundingClientRect()
        return {
          file: f.getAttribute('data-shown-image') ?? '',
          msgId: f.closest('[data-msg-id]')?.getAttribute('data-msg-id') ?? '',
          src,
          session: m ? decodeURIComponent(m[1]) : null,
          naturalWidth: img?.naturalWidth ?? 0,
          naturalHeight: img?.naturalHeight ?? 0,
          complete: !!img?.complete,
          caption: f.querySelector('figcaption')?.textContent ?? null,
          missing: f.querySelector('[data-shown-image-missing]') !== null,
          inStepGroup: f.closest('[data-step-group]') !== null,
          inSuggestion,
          blockIndex:
            !inSuggestion && block?.parentElement
              ? [...block.parentElement.children].indexOf(block)
              : -1,
          rect: { top: r.top, left: r.left, width: r.width, height: r.height }
        }
      })`
    )
  return {
    figures,
    waitLoaded: (n, which = () => true) =>
      until(async () => {
        const all = await figures()
        const loaded = all.filter((f) => which(f) && f.complete && f.naturalWidth > 0)
        return loaded.length >= n ? all : null
      }, `${n} shown image(s) decoded`),
    click: (index) =>
      main.eval<boolean>(`(() => {
        const button = ${FIGURES}[${index}]?.querySelector('button')
        if (!button) return false
        button.click()
        return true
      })()`),
    cardRows: (msgId) =>
      main.eval<ShownCardRows | null>(`(() => {
        const card = ${SCROLLER}?.querySelector('[data-msg-id="' + CSS.escape(${JSON.stringify(msgId)}) + '"]')
        const first = card?.querySelector('[data-step-group], [data-shown-images], [data-tool-name]')
        const area = first?.parentElement
        if (!card || !area) return null
        // 中间文本也是 .markdown-body，但它在过程区里面：只认过程区之外的那段
        const answer = [...card.querySelectorAll('.markdown-body')].find((el) => !area.contains(el))
        return {
          rows: [...area.children].map(${ROW_KIND}),
          answerAfter:
            !!answer && !!(area.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING)
        }
      })()`),
    scrollConversation: async (to) => {
      await main.eval(`(() => {
        const s = ${SCROLLER}
        if (s) s.scrollTop = ${to === 'top' ? '0' : 's.scrollHeight'}
      })()`)
      await sleep(300)
    }
  }
}

// ─── 任务列表（内置工具 `update_plan`，chat-ui TaskListPanel，2026-10-31；2026-11-14 前是实验的内置 server `plan`） ───
// 对话流末尾、询问卡片之上的那一块（笔记本在输入框卡片里，`data-task-list-placement` 分两处）。只有步骤行：
// 没有标题行，也不折叠（2026-11-10）。认的全是 data 属性：`[data-task-list]`（根，`data-task-list-phase` =
// running / done / stopped）、`[data-task-step]`（一行步骤，值是 1 起的步骤号，`data-status` = pending /
// in_progress / completed）。

/** 任务列表里的一行步骤 */
export interface TaskListStepShot {
  /** 步骤号（1 起） */
  n: number
  status: string
  text: string
  /** 行首那枚 lucide 图标的类名（已停止时进行中那一步是 `lucide-circle-pause`；空串 = 没有图标） */
  icon: string
}

export interface TaskListPane {
  /** 列表在不在屏 */
  present(): Promise<boolean>
  /** `data-task-list-phase`；不在屏 → null */
  phase(): Promise<string | null>
  /**
   * 列表在哪：在对话的滚动区里 → `conversation`，在输入框卡片（`textarea:not([data-other-input])` 所在的卡片）
   * 里 → `composer`；都不是（或不在屏）→ null。量的是 DOM 位置，不是 `data-task-list-placement`
   */
  where(): Promise<'conversation' | 'composer' | null>
  /** 逐行的步骤（DOM 序）；不在屏 → 空数组 */
  steps(): Promise<TaskListStepShot[]>
}

export function taskListPane(main: CdpClient): TaskListPane {
  const ROOT = `document.querySelector('[data-task-list]')`
  return {
    present: () => main.eval<boolean>(`!!${ROOT}`),
    phase: () => main.eval<string | null>(`${ROOT}?.getAttribute('data-task-list-phase') ?? null`),
    where: () =>
      main.eval<'conversation' | 'composer' | null>(`(() => {
        const root = ${ROOT}
        if (!root) return null
        if (root.closest('[data-virtuoso-scroller]')) return 'conversation'
        const input = document.querySelector('textarea:not([data-other-input])')
        const card = input?.closest('.rounded-2xl')
        return card && card.contains(root) ? 'composer' : null
      })()`),
    steps: () =>
      main.eval<TaskListStepShot[]>(
        `[...(${ROOT}?.querySelectorAll('[data-task-step]') ?? [])].map((row) => ({
          n: Number(row.getAttribute('data-task-step')),
          status: row.getAttribute('data-status') ?? '',
          text: (row.querySelector('span')?.textContent ?? '').trim(),
          icon: [...(row.querySelector('svg')?.classList ?? [])].find(
            (c) => c.startsWith('lucide-') && c !== 'lucide-icon'
          ) ?? ''
        }))`
      )
  }
}

/**
 * 分组头定位目标：项目组按**种子项目名**认（组头 toggle 按钮里的 span.truncate，
 * CSS uppercase 不改 textContent），bot 组按 bot 名认（外层 `data-bot-group=<name>`，不含「找不到
 * bot 文件」的那几组 `data-bot-missing-group`），临时组 / 知识库组按 `data-group` 锚点认 ——
 * 临时组是摊开的纯分节（无图标无 toggle 按钮），知识库组的标签是本地化文案，只剩这个属性可认。
 *
 * 「项目」与「Bots」两个分节标题都是 `data-group="section"`（2026-10-31 起 Bots 分节排在项目之前）：
 * `'section'` 恒指**项目**分节，`'bots-section'` 指 Bots 分节 —— Bots 分节的正文第一层是
 * `[data-sidebar-section="bots"]`，两者只靠它分开。Bots 分节里的组与行另有自己的 page object
 * （`botsPane`），这里的 target 只用于组头层面的菜单 / 按钮 / 折叠 / 行断言。
 */
export type GroupTarget =
  | { project: string }
  | { bot: string }
  | 'temp'
  | 'knowledge'
  | 'section'
  | 'bots-section'

/**
 * 菜单项原样快照（对齐 `ContextMenuItem`；侧栏不用 role/submenu，故只留这四个键）。
 *
 * 断「⋮ 与右键是同一份菜单」时比的是**整个对象**而不只是 id：真要分叉，多半分叉在
 * label 或 separator 上（两边各自组装一次 items 的写法一冒头就是这个形状）。
 */
export interface MenuItemShot {
  id?: string
  label?: string
  type?: 'normal' | 'separator'
  enabled?: boolean
}

/** 菜单的触发方式 —— 行/组头的 ⋮ 与右键走的是同一个回调，这里是「从哪一头进去」 */
export type MenuVia = 'menu-button' | 'contextmenu'

/** 行 / 分组头上「还剩哪些可点的东西」 */
export interface RowAffordances {
  /**
   * 该行（组头）内每个 `<button>` 的可读标识，DOM 序：
   *   'menu'         行尾那颗 ⋮（RowMenuButton）
   *   'subs-toggle'  有子会话的父行行首那枚折叠钮（`data-subs-toggle`；钮里包着行的身份图标）
   *   'toggle'       分组头的折叠钮（含分组标签 span.truncate 的那颗）
   *   'add'          bot 组头 ⋮ 旁边那颗「+」（`data-group-add`：新对话 → 位置选择）
   *   'other'        其余（出现即说明有人往行里塞了新按钮 —— 正是要断死的东西）
   */
  buttons: string[]
  /** ⋮ 的**静止态** opacity（应为 '0'：悬停才浮现）；没有 ⋮ 时为空串 */
  menuOpacity: string
  /** 行内命中的「旧的一排小图标」类名（收进 ⋮ 之后应当一个不剩） */
  legacyActionIcons: string[]
}

/** 会话行行首身份图标的可读标识（见 SidebarPane.rowIcon） */
export type SessionRowIcon = 'bot' | 'notebook' | 'pinned' | 'multi' | 'chat' | 'other'

/** 分组正文里的一行会话 */
export interface GroupRowShot {
  title: string
  /** 活动行（SessionItem 的 active 分支给行本身加的 bg-bg-active） */
  active: boolean
  /** 行首身份图标（同 rowIcon） */
  icon: SessionRowIcon | ''
}

export interface SidebarPane {
  titles(): Promise<string[]>
  /**
   * 子会话行的标题（`data-sub` 锚点）。父子关系在侧栏只有一种可见形式：
   * 子行缩进渲染在父行下面，且**不再**出现在分组的平铺列表里。
   */
  subTitles(): Promise<string[]>
  /** 某个父行显示的子会话数徽标（`data-sub-count`）；没有徽标返回 0 */
  subCountOf(title: string): Promise<number>
  /**
   * 某个父行的子会话折叠态（`data-subs`）。**不能靠「子行在不在 DOM 里」判**——
   * 折叠只是把 AnimatedCollapse 的高度收成 0，行仍然在。
   */
  subsStateOf(title: string): Promise<string>
  /**
   * 点父行行首的子会话折叠钮（`data-subs-toggle`）。行不存在、或该行没有子会话（行首只是
   * 一枚图标，没有折叠钮）返回 false —— 绝不退而去点行里别的按钮。
   */
  toggleSubs(title: string): Promise<boolean>
  /**
   * 行首那枚身份图标说的「这是哪种会话」，不论它外面有没有包一层子会话折叠钮：
   *   'bot'      bot 会话（md 删了也是 —— 形态由 settings.bot 定）
   *   'notebook' 笔记本会话        'pinned' 悬浮会话
   *   'multi'    有子会话的普通会话（MessagesSquare；选中 / 在跑时是它的实心版）
   *   'chat'     普通会话（MessageSquare）
   *   'other'    认不出的图标；行不存在返回空串
   * 只在行内找：`.lucide-bot` 在别处也有（组头菜单、设置窗口……），裸查 document 必然误命中。
   */
  rowIcon(title: string): Promise<SessionRowIcon | ''>
  /** 这一行有没有「被中断」圆点（P3-12，`data-interrupted`）；行不存在返回 false */
  interruptedOf(title: string): Promise<boolean>
  /**
   * 点侧栏某个会话（按标题）并**等它真的成为活动会话**；行都找不到返回 false。
   *
   * 「点完睡 600ms 就往下走」曾经是这里的做法：机器一慢，切换还没落定就开始断言，
   * 读到的全是上一个会话的对话区（多半是空列表），失败点离真因十几行远。活动态判据
   * 取 SessionItem 的 active 分支给**行本身**加的 `bg-bg-active`（非活动行是
   * `bg-bg-hover`，不会误命中）—— 它直接映射 `activeSessionId === s.id`。
   */
  openSession(title: string): Promise<boolean>
  /**
   * 过 `delayMs` 之后由页面自己点这一行，这里立刻返回（不等激活）：点的那一刻测试这边要做别的事
   * （比如停住主进程 —— 主进程停着时 CDP 也不通）。没有这一行 → false
   */
  clickSessionAfter(title: string, delayMs: number): Promise<boolean>
  /** 这一行上的询问徽标（`[data-pending-asks]`）的数；没有徽标或没有这一行 → null（行不在折起来的组里才查得到） */
  pendingAsks(title: string): Promise<number | null>
  /** 这一行在跑吗（`[data-running]`：这一轮在跑，或者还有没结束的后台任务）；没有这一行 → false */
  rowRunning(title: string): Promise<boolean>
  /**
   * 这一行的目标记号（`[data-goal-mark]`）：这条会话是某个目标的管理员（`settings.goalManagerOf`）→ `manager`；
   * 别的会话 → null
   */
  goalMarkOf(title: string): Promise<string | null>
  /**
   * 走分组头菜单的「新建对话」并等列表落定（第一个非知识库组头的 ⋮ → new-chat）。
   *
   * 会让渲染端重新拉全量会话列表（`setSessions(await session.list())`）。经 IPC 建的会话
   * 如今也有 `session.listChanged` 广播兜底（sessions-changed.e2e.ts 钉住），这一下不再是
   * 唯一入口，但仍是「确定已落定」的同步等待点；`location.reload()` 被主进程的
   * will-navigate 守卫挡掉，不可用。分组头须已存在（至少有一个项目或一条会话）。
   */
  clickNewChat(): Promise<void>
  /**
   * 分组头菜单里的动作 id。组头不再有一排小图标 —— 新建对话 / 项目配置都在 ⋮ 与右键的同一份菜单里，
   * 故断言的是**菜单项**而非按钮（bot 会话不再从项目 / 临时组里开，入口在 Bots 分节的 bot 组上）。
   * 打开一次菜单（不选任何项 = 取消）后读 e2e 桩记下的 items；组头或 ⋮ 找不到返回 null。
   */
  groupMenuItems(target: GroupTarget): Promise<string[] | null>

  // ── 菜单：⋮ 与右键的**同一份** items（打开即取消，不选任何项） ──
  /**
   * 会话行菜单的**原始 items**（桩记下的那一份）。`via` 是触发方式：缺省点行尾的 ⋮，
   * 'contextmenu' 则往整行派发一个冒泡的 contextmenu 事件。行或 ⋮ 找不到返回 null。
   */
  rowMenuShots(title: string, via?: MenuVia): Promise<MenuItemShot[] | null>
  /** 分组头菜单的**原始 items**；`via` 同上（组头的右键监听在标题行上）。找不到返回 null */
  groupMenuShots(target: GroupTarget, via?: MenuVia): Promise<MenuItemShot[] | null>
  /**
   * 某个分组头是否在屏。「组头消失」只能用它断：groupMenuShots 内部会先等组头**出现**，
   * 拿它断「不在」会把用例挂死而不是返回 null。
   */
  groupHeaderPresent(target: GroupTarget): Promise<boolean>
  /** 开会话行的 ⋮ 并选中一项（自带「该项真的在菜单里」的核对） */
  pickRowMenu(title: string, actionId: string): Promise<void>
  /** 开分组头的 ⋮ 并选中一项（同上） */
  pickGroupMenu(target: GroupTarget, actionId: string): Promise<void>
  /**
   * 只点分组头的 ⋮（等组头与 ⋮ 出现；**不**钉桩）—— 浏览器里的 web 客户端没有原生菜单，弹出的是页面里的
   * DOM 菜单，接着用 `webClientPane.domMenu()` / `pickDomMenu(label)` 读、选
   */
  clickGroupMenuButton(target: GroupTarget): Promise<void>

  // ── 行 / 组头上还剩什么可点的 ──
  /** 会话行的按钮集合与 ⋮ 静止态；行不存在返回 null */
  rowAffordances(title: string): Promise<RowAffordances | null>
  /** 分组头的按钮集合与 ⋮ 静止态；组头不存在返回 null */
  groupAffordances(target: GroupTarget): Promise<RowAffordances | null>
  /**
   * 分组正文是否展开 —— 读组头下一个兄弟（AnimatedCollapse 的 grid 层）的内联
   * `gridTemplateRows`（折叠只收高度，行都还在 DOM 里，数行判不出来）。摊开的纯分节
   * （temp / section）没有折叠容器，恒为 true；组头不存在返回 false。
   */
  groupExpanded(target: GroupTarget): Promise<boolean>
  /**
   * 把分组设成指定展开态并等它落定（幂等）。折叠钮 = 组头里包着标签 span.truncate 的那颗；
   * 纯分节没有折叠钮，要它变态时抛错。
   */
  setGroupExpanded(target: GroupTarget, open: boolean): Promise<void>
  /**
   * 某组正文里的会话行（DOM 序，含子会话行）。经 picker 新建的会话共用本地化的默认标题 ——
   * 按标题全局定位会串到别的组，故「新会话落在哪组、是不是活动行」按组取。组头不存在返回 []。
   */
  groupRows(target: GroupTarget): Promise<GroupRowShot[]>
  /**
   * 某组正文里「项目知识库」文件夹行挂的项目 id（`data-project-knowledge`，DOM 序）。项目组恰有
   * 自己那一行，临时组一行都没有；组头不存在返回 []。文件夹本身的读写走 projectKnowledgePane。
   */
  projectKnowledgeFolders(target: GroupTarget): Promise<string[]>
  /** 当前活动会话行（bg-bg-active）的标题；没有活动行返回空串 */
  activeTitle(): Promise<string>
}

// ── 侧栏菜单桩（bootstrap.cjs 顶掉了 `contextMenu:popup`）——会话行 / 分组头 / Bots 组共用 ──
//
// 菜单本身是原生的，e2e 驱动不了；桩把 items 写进渲染端的 `window.__E2E_MENU_ITEMS`，
// 返回值取自 `window.__E2E_MENU_PICK`。下面这组助手是「钉好要选哪一项 → 点 ⋮ / 右键 →
// 顺带核对该项在不在菜单里」的唯一实现，sidebarPane 与 botsPane 都只是换了 scope 来调。

/**
 * 主窗侧栏的视图（2026-11-22 起四种：会话 / 收件箱 / 日历 / 资料库）。资料库那几组（智能体 / 安全策略 / Hooks /
 * 技能 / 知识库）只长在「资料库」视图里（头一次切过去才挂上），会话、项目、Bots 只长在「会话」视图里 —— 两边的
 * page object 都先经这里切到自己那一种。没有切换（侧栏收起、手机布局）就什么都不做。
 */
export type MainSidebarView = 'sessions' | 'inbox' | 'calendar' | 'library'

const SIDEBAR_VIEW_SWITCH = `document.querySelector('[data-sidebar-view-switch]')`

/** 此刻是哪种视图；没有切换 → null */
export function currentSidebarView(main: CdpClient): Promise<MainSidebarView | null> {
  return main.eval<MainSidebarView | null>(
    `${SIDEBAR_VIEW_SWITCH}?.getAttribute('data-sidebar-view-switch') ?? null`
  )
}

/** 切到某种视图并等它上屏（会话视图 = 列表露出来；另几种 = 那一格露出来） */
export async function showSidebarView(main: CdpClient, view: MainSidebarView): Promise<void> {
  let now = await currentSidebarView(main)
  // 刚启动时侧栏可能还没画出来：等它一会儿（侧栏收起 / 手机布局时本来就没有，等满就算了）
  for (let i = 0; now === null && i < 25; i++) {
    await sleep(200)
    now = await currentSidebarView(main)
  }
  if (now === null) return
  if (now !== view) {
    // 手机的视图切换只有三格（资料库是底栏的一页）：没有这一格就没有可切的，交给调用方在自己的页面里找
    const clicked = await main.eval<boolean>(
      `(() => { const b = ${SIDEBAR_VIEW_SWITCH}?.querySelector('[data-sidebar-view=${JSON.stringify(view)}]'); if (!b) return false; b.click(); return true })()`
    )
    if (!clicked) return
    const shown =
      view === 'sessions'
        ? `document.querySelector('[data-sidebar-list]')`
        : `document.querySelector('[data-sidebar-view-pane=${JSON.stringify(view)}]')`
    await until(
      () =>
        main.eval<boolean>(
          `(() => { const el = ${shown}; return !!el && el.style.display !== 'none' && el.getClientRects().length > 0 })()`
        ),
      `sidebar ${view} view shown`
    )
  }
  // 资料库视图里默认子标签是「配置」；若之前停在「环境 / 文件 / 小组件」，切回「配置」以保证注册表分组可见
  if (view === 'library') {
    await main.eval(
      `document.querySelector('[data-sidebar-view-pane="library"] [data-library-tab="config"]')?.click()`
    )
    await until(
      () =>
        main.eval<boolean>(
          `(() => { const el = document.querySelector('[data-sidebar-library]'); return !!el && el.style.display !== 'none' })()`
        ),
      'sidebar library config tab shown'
    )
  }
}

/** 资料库那几组的组键（`data-group`）：经 sidebarPane 拿它们的组时要先在资料库视图里 */
const LIBRARY_GROUP_KEYS = new Set(['agents', 'policies', 'hooks', 'skills', 'knowledge'])

/**
 * 给一个 page object 的每个方法前面垫一步「切到某种视图」。`view` 可以按这次调用的参数挑（sidebarPane 的
 * setGroupExpanded('agents') 要资料库，别的要会话）；挑出 `null` = 不动。
 */
/** 资料库 page object 里返回子 page object 的同步方法：inSidebarView 不包它们 */
const SYNC_FACTORY_KEYS = new Set(['skillDirDialog'])

function inSidebarView<T extends object>(
  main: CdpClient,
  pane: T,
  view: (args: unknown[]) => MainSidebarView | null
): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(pane)) {
    out[key] =
      // 返回子 page object 的同步方法原样留着：包成 async 就成了 Promise，调用方的 `dialog.waitOpen()` 找不到方法
      typeof value === 'function' && !SYNC_FACTORY_KEYS.has(key)
        ? async (...args: unknown[]) => {
            const target = view(args)
            if (target) await showSidebarView(main, target)
            return (value as (...a: unknown[]) => unknown)(...args)
          }
        : value
  }
  return out as T
}

/** 会话视图的 page object：只在资料库视图开着时切回会话（收件箱 / 日历视图开着的用例照旧，不去打扰） */
async function leaveLibraryView(main: CdpClient): Promise<void> {
  if ((await currentSidebarView(main)) === 'library') await showSidebarView(main, 'sessions')
}

function inSessionsView<T extends object>(main: CdpClient, pane: T): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(pane)) {
    out[key] =
      typeof value === 'function'
        ? async (...args: unknown[]) => {
            const first = args[0]
            if (typeof first === 'string' && LIBRARY_GROUP_KEYS.has(first)) {
              await showSidebarView(main, 'library')
            } else {
              await leaveLibraryView(main)
            }
            return (value as (...a: unknown[]) => unknown)(...args)
          }
        : value
  }
  return out as T
}

/** 行/组头尾部那颗 ⋮（RowMenuButton）—— 侧栏一切动作如今的唯一入口 */
const MENU_BTN = (scope: string): string =>
  `${scope}?.querySelector('.lucide-ellipsis-vertical')?.closest('button')`

/**
 * 「Bots」分节里一个 bot 的组外层（`data-bot-group=<name>`，扫描回来之前的 pending 组也算；找不到 bot 文件的那几组
 * 是 `data-bot-missing-group`，不在这里）；不在 → undefined。只在第一个 Bots 分节里找（侧栏那份 —— 右侧面板的
 * 日历按天也画一份，DOM 里在它后面）
 */
const BOT_GROUP = (name: string): string =>
  `[...(document.querySelector('[data-sidebar-section="bots"]')?.querySelectorAll('[data-bot-group]') ?? [])].find((g) => g.getAttribute('data-bot-group') === ${JSON.stringify(name)})`

/** 同上那一组的组头（SessionGroup `bot` 形态的 group/header 层）；不在 → undefined */
const BOT_GROUP_HEADER = (name: string): string =>
  `(${BOT_GROUP(name)}?.querySelector('div[class*="group/header"][data-group="bot"]') ?? undefined)`

/**
 * 钉下一次弹出要选中的项，并清掉上一次记下的 items。钉 null = 取消（只看菜单内容时用）。
 */
const armMenu = (main: CdpClient, actionId: string | null): Promise<unknown> =>
  main.eval(`(() => {
    window.__E2E_MENU_PICK = ${JSON.stringify(actionId)}
    window.__E2E_MENU_ITEMS = null
    return true
  })()`)

/** 桩记下的最近一次菜单项（弹出是异步的，等它到） */
async function lastMenuItems(main: CdpClient): Promise<MenuItemShot[]> {
  await until(
    () => main.eval<boolean>(`Array.isArray(window.__E2E_MENU_ITEMS)`),
    'context menu popped'
  )
  return main.eval<MenuItemShot[]>(`window.__E2E_MENU_ITEMS`)
}

/** 同上，但只取自定义项的 id（分隔符被滤掉）—— 既有用例的口径，别动 */
async function lastMenuIds(main: CdpClient): Promise<string[]> {
  return (await lastMenuItems(main)).filter((it) => it.id).map((it) => it.id as string)
}

/**
 * 打开某处的菜单（不选任何项 = 取消）并回原始 items。
 *
 * `via` 是**触发方式**而非目标：'menu-button' 点该处的 ⋮，'contextmenu' 合成一个冒泡的
 * contextmenu 事件派发到该元素本身（会话行监听在整行上，分组头监听在标题行上）。
 * 元素/⋮ 不在返回 null。
 */
async function openMenu(
  main: CdpClient,
  scope: string,
  via: MenuVia
): Promise<MenuItemShot[] | null> {
  await armMenu(main, null)
  const target = via === 'menu-button' ? MENU_BTN(scope) : scope
  const opened = await main.eval<boolean>(`(() => {
    const el = ${target}
    if (!el) return false
    ${
      via === 'menu-button'
        ? 'el.click()'
        : "el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))"
    }
    return true
  })()`)
  if (!opened) return null
  return lastMenuItems(main)
}

/**
 * 打开某处的 ⋮ 并选中一项：先钉选择再点按钮，随后核对该项**真的在**菜单里 ——
 * 桩是照钉的 id 回的，菜单里没有这一项也不会报错，只是什么都不会发生（失败点会离真因很远）。
 */
async function pickFromMenu(
  main: CdpClient,
  scope: string,
  actionId: string,
  what: string
): Promise<void> {
  await until(() => main.eval<boolean>(`!!${MENU_BTN(scope)}`), `${what} menu button`)
  await armMenu(main, actionId)
  await main.eval(`${MENU_BTN(scope)}.click()`)
  const ids = await lastMenuIds(main)
  if (!ids.includes(actionId)) {
    throw new Error(
      `menu item "${actionId}" not offered by ${what} (got: ${ids.join(', ') || '-'})`
    )
  }
}

/**
 * 主窗侧栏会话列表（SessionItem 无 data-*，按「含 span.truncate 的可点击行」认）。
 *
 * 行与组头的动作只剩一个入口：悬停浮现的 ⋮（点它与右键弹的是同一份菜单）。菜单本身是
 * 原生的，e2e 驱动不了 —— bootstrap.cjs 把 `contextMenu:popup` 顶成了可脚本化的桩，
 * 这里只需「钉好要选哪一项 → 点 ⋮ → 顺带核对该项在不在菜单里」（见上方 pickFromMenu）。
 */
export function sidebarPane(main: CdpClient): SidebarPane {
  return inSessionsView(main, rawSidebarPane(main))
}

function rawSidebarPane(main: CdpClient): SidebarPane {
  // 「项目知识库」/「Bot 知识库」文件夹行（`data-project-knowledge` / `data-bot-knowledge`）同样是「div > div > span.truncate」的形状，
  // 但它不是会话 —— 每个项目组都有一行，不滤掉就会混进 titles() / openSession 里
  // 每组先只放 8 条，更早的折在「查看更多」（`data-view-more`）后面：按标题找行之前先把它们都点开 ——
  // 点开是下一帧的事，这一次查不到的行由调用方的 until 在下一轮拿到
  const ROWS = `(() => {
    for (const more of document.querySelectorAll('[data-view-more]')) more.click()
    return [...document.querySelectorAll('div[class*="cursor-pointer"]')]
      .filter((d) => d.querySelector(':scope > div > span.truncate') && !d.hasAttribute('data-project-knowledge') && !d.hasAttribute('data-bot-knowledge') && !d.hasAttribute('data-bot-file'))
  })()`
  /** 按标题定位会话行（标题在行内那层 span.truncate，与顶栏标题区分） */
  const ROW = (title: string): string =>
    `${ROWS}.find(
      (d) =>
        (d.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim() ===
        ${JSON.stringify(title)}
    )`
  /** 活动会话行（SessionItem 的 active 分支给行本身加的 bg-bg-active） */
  const ACTIVE_ROW = `${ROWS}.find((d) => d.className.includes('bg-bg-active'))`
  /** 分组头行（SessionGroup 的 group/header 那层）—— 见 GroupTarget 的定位说明 */
  const HEADERS = `[...document.querySelectorAll('div[class*="group/header"]')]`
  const HEADER = (target: GroupTarget): string => {
    if (target === 'section' || target === 'bots-section') {
      // 两个分节标题同为 data-group="section"：Bots 分节的正文第一层是 [data-sidebar-section="bots"]
      return `${HEADERS}.find(
        (h) =>
          h.getAttribute('data-group') === 'section' &&
          ${target === 'bots-section' ? '' : '!'}h.nextElementSibling?.querySelector(':scope > [data-sidebar-section="bots"]')
      )`
    }
    if (typeof target === 'string')
      return `${HEADERS}.find((h) => h.getAttribute('data-group') === ${JSON.stringify(target)})`
    if ('bot' in target) return BOT_GROUP_HEADER(target.bot)
    return `${HEADERS}.find(
      (h) =>
        h.getAttribute('data-group') === 'project' &&
        (h.querySelector('button span.truncate')?.textContent ?? '').trim() ===
          ${JSON.stringify(target.project)}
    )`
  }
  /**
   * 第一个「能建会话」的组头 —— 按 data-group **正向**点名（项目组 / 临时组）：知识库组的
   * 菜单里只有打开目录 / 刷新，而「项目」分节标题（`section`）压根没有菜单，两者都不是这里要的。
   */
  const ACTION_HEADER = `${HEADERS}.find((h) =>
    ['project', 'temp'].includes(h.getAttribute('data-group'))
  )`
  /**
   * 「旧的一排小图标」候选集：动作收进 ⋮ 之前，行是齿轮 + 垃圾桶，组头是 + / Bot / 齿轮 /
   * 刷新。改动之后行与组头里**一个都不该剩**，故按类名逐个点名（bot 图标不在名单里 ——
   * bot 会话行的身份图标一直是它）。
   */
  const LEGACY_ICONS = [
    'lucide-settings',
    'lucide-trash-2',
    'lucide-plus',
    'lucide-refresh-cw',
    'lucide-pencil',
    'lucide-download'
  ]
  const AFFORDANCES = (scope: string): string => `(() => {
    const el = ${scope}
    if (!el) return null
    const btns = [...el.querySelectorAll('button')]
    const kind = (b) => {
      if (b.querySelector('.lucide-ellipsis-vertical')) return 'menu'
      // 折叠钮里包的是行的身份图标（bot / 悬浮 / MessagesSquare 随会话变），故只认锚点
      if (b.hasAttribute('data-subs-toggle')) return 'subs-toggle'
      if (b.hasAttribute('data-group-add')) return 'add'
      // 分组头的折叠钮 = 包着分组标签的那颗（按结构认，免得跟各分组的图标差异纠缠）
      if (b.querySelector('span.truncate')) return 'toggle'
      return 'other'
    }
    const menu = btns.find((b) => b.querySelector('.lucide-ellipsis-vertical')) ?? null
    return {
      buttons: btns.map(kind),
      menuOpacity: menu ? getComputedStyle(menu).opacity : '',
      legacyActionIcons: ${JSON.stringify(LEGACY_ICONS)}.filter((c) => el.querySelector('.' + c))
    }
  })()`

  /**
   * 行首身份图标（页内函数的源码，调用处接一个行元素）：有子会话的行，图标包在
   * `button[data-subs-toggle]` 里；否则它就是行的第一个子节点。lucide 图标都带 `lucide-<name>` 类。
   */
  const ROW_ICON_OF = `((row) => {
    const first = row ? row.firstElementChild : null
    const svg = first && first.matches('button[data-subs-toggle]') ? first.querySelector('svg') : first
    if (!svg || svg.tagName.toLowerCase() !== 'svg') return ''
    const has = (c) => svg.classList.contains(c)
    if (has('lucide-bot')) return 'bot'
    if (has('lucide-file-text')) return 'notebook'
    if (has('lucide-picture-in-picture-2')) return 'pinned'
    if (has('lucide-messages-square') || has('lucide-messages-square-solid')) return 'multi'
    if (has('lucide-message-square')) return 'chat'
    return 'other'
  })`
  /** 分组正文容器 = 组头的下一个兄弟（项目组是 AnimatedCollapse 的 grid 层，纯分节是一层普通 div） */
  const GROUP_BODY = (target: GroupTarget): string => `${HEADER(target)}?.nextElementSibling`
  const groupExpanded = (target: GroupTarget): Promise<boolean> =>
    main.eval<boolean>(`(() => {
      const body = ${GROUP_BODY(target)}
      if (!body) return false
      // 纯分节（temp / section）没有折叠容器，也就没有这条内联样式：恒展开
      const rows = body.style.gridTemplateRows
      return rows ? rows === '1fr' : true
    })()`)

  const pickGroupMenu = async (target: GroupTarget, actionId: string): Promise<void> => {
    await until(() => main.eval<boolean>(`${HEADER(target)} !== undefined`), 'group header')
    await pickFromMenu(main, HEADER(target), actionId, 'group header')
  }

  return {
    clickGroupMenuButton: async (target) => {
      await until(() => main.eval<boolean>(`!!${MENU_BTN(HEADER(target))}`), 'group header ⋮')
      await main.eval(`${MENU_BTN(HEADER(target))}.click()`)
    },
    clickNewChat: async () => {
      await pickFromMenu(main, ACTION_HEADER, 'new-chat', 'session group header')
      await new Promise((r) => setTimeout(r, 800))
    },
    titles: () =>
      main.eval<string[]>(
        `${ROWS}.map((d) => (d.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim())`
      ),
    subTitles: () =>
      main.eval<string[]>(
        `${ROWS}.filter((d) => d.hasAttribute('data-sub'))` +
          `.map((d) => (d.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim())`
      ),
    subCountOf: (title) =>
      main.eval<number>(`Number(${ROW(title)}?.getAttribute('data-sub-count') ?? 0)`),
    subsStateOf: (title) => main.eval<string>(`${ROW(title)}?.getAttribute('data-subs') ?? ''`),
    toggleSubs: async (title) => {
      const clicked = await main.eval<boolean>(
        `(() => {
          // 只认折叠钮锚点：没有子会话的行里，:scope > button 只剩行尾那颗 ⋮
          const btn = ${ROW(title)}?.querySelector(':scope > button[data-subs-toggle]')
          if (!btn) return false
          btn.click()
          return true
        })()`
      )
      // 折叠动画 150ms（AnimatedCollapse 缺省）——等它落定再断言
      if (clicked) await new Promise((r) => setTimeout(r, 250))
      return clicked
    },
    rowIcon: (title) => main.eval<SessionRowIcon | ''>(`${ROW_ICON_OF}(${ROW(title)})`),
    interruptedOf: (title) =>
      main.eval<boolean>(`!!${ROW(title)}?.querySelector('[data-interrupted]')`),
    pendingAsks: (title) =>
      main.eval<number | null>(`(() => {
        const badge = (${ROW(title)})?.querySelector('[data-pending-asks]')
        return badge ? Number(badge.getAttribute('data-pending-asks')) : null
      })()`),
    rowRunning: (title) => main.eval<boolean>(`!!${ROW(title)}?.hasAttribute('data-running')`),
    goalMarkOf: (title) =>
      main.eval<string | null>(
        `(${ROW(title)})?.querySelector('[data-goal-mark]')?.getAttribute('data-goal-mark') ?? null`
      ),
    openSession: async (title) => {
      const clicked = await main.eval<boolean>(
        `(() => {
          const row = ${ROW(title)}
          if (!row) return false
          row.click()
          return true
        })()`
      )
      if (!clicked) return false
      await until(
        () => main.eval<boolean>(`(${ROW(title)}?.className ?? '').includes('bg-bg-active')`),
        `session "${title}" activated`
      )
      return true
    },

    clickSessionAfter: (title, delayMs) =>
      main.eval<boolean>(
        `(() => {
          const row = ${ROW(title)}
          if (!row) return false
          setTimeout(() => row.click(), ${delayMs})
          return true
        })()`
      ),

    groupMenuItems: async (target) => {
      await until(() => main.eval<boolean>(`${HEADER(target)} !== undefined`), 'group header')
      await armMenu(main, null)
      const clicked = await main.eval<boolean>(`(() => {
        const btn = ${MENU_BTN(HEADER(target))}
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!clicked) return null
      return lastMenuIds(main)
    },
    rowMenuShots: async (title, via = 'menu-button') => {
      await until(() => main.eval<boolean>(`${ROW(title)} !== undefined`), `session row "${title}"`)
      return openMenu(main, ROW(title), via)
    },
    groupMenuShots: async (target, via = 'menu-button') => {
      await until(() => main.eval<boolean>(`${HEADER(target)} !== undefined`), 'group header')
      return openMenu(main, HEADER(target), via)
    },
    groupHeaderPresent: (target) => main.eval<boolean>(`${HEADER(target)} !== undefined`),
    pickRowMenu: async (title, actionId) => {
      await until(() => main.eval<boolean>(`${ROW(title)} !== undefined`), `session row "${title}"`)
      await pickFromMenu(main, ROW(title), actionId, `session row "${title}"`)
    },
    pickGroupMenu,

    rowAffordances: (title) => main.eval<RowAffordances | null>(AFFORDANCES(ROW(title))),
    groupAffordances: (target) => main.eval<RowAffordances | null>(AFFORDANCES(HEADER(target))),
    groupExpanded,
    setGroupExpanded: async (target, open) => {
      await until(() => main.eval<boolean>(`${HEADER(target)} !== undefined`), 'group header')
      if ((await groupExpanded(target)) === open) return
      const clicked = await main.eval<boolean>(`(() => {
        const btn = [...(${HEADER(target)}?.querySelectorAll(':scope > button') ?? [])].find(
          (b) => b.querySelector('span.truncate')
        )
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!clicked) {
        throw new Error(`group ${JSON.stringify(target)} has no fold toggle (a flat section?)`)
      }
      await until(
        async () => (await groupExpanded(target)) === open,
        `group ${JSON.stringify(target)} ${open ? 'expanded' : 'collapsed'}`
      )
      // 内联样式已落定，高度过渡（150ms）还在走 —— 等它走完再往下
      await sleep(200)
    },
    groupRows: (target) =>
      main.eval<GroupRowShot[]>(`(() => {
        const body = ${GROUP_BODY(target)}
        if (!body) return []
        const iconOf = ${ROW_ICON_OF}
        return [...body.querySelectorAll('div[class*="cursor-pointer"]')]
          .filter(
            (d) =>
              d.querySelector(':scope > div > span.truncate') &&
              !d.hasAttribute('data-project-knowledge') &&
              !d.hasAttribute('data-bot-knowledge') &&
              !d.hasAttribute('data-bot-file')
          )
          .map((d) => ({
            title: (d.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim(),
            active: d.className.includes('bg-bg-active'),
            icon: iconOf(d)
          }))
      })()`),
    projectKnowledgeFolders: (target) =>
      main.eval<string[]>(
        `[...(${GROUP_BODY(target)}?.querySelectorAll('[data-project-knowledge]') ?? [])].map(
          (el) => el.getAttribute('data-project-knowledge') ?? ''
        )`
      ),
    activeTitle: () =>
      main.eval<string>(
        `(${ACTIVE_ROW}?.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim()`
      )
  }
}

/**
 * 侧栏某一种视图自上而下的骨架（DOM 序）：每个分组头 / 分节标题一项 —— 两个 `data-group="section"` 按正文分成
 * `bots-section`（正文第一层是 `[data-sidebar-section="bots"]`）与 `projects-section`，其余记它自己的 `data-group`
 * （bot 组是 `bot`）。`sessions`（缺省）读会话列表，`library` 读资料库视图（先切过去）。
 * 「Bots 分节排在项目之前」「资料库各组的顺序」这类顺序断言用它，不必在用例里写选择器。
 */
export async function sidebarOutline(
  main: CdpClient,
  view: 'sessions' | 'library' = 'sessions'
): Promise<string[]> {
  await showSidebarView(main, view)
  const root =
    view === 'library'
      ? `document.querySelector('[data-sidebar-library]')`
      : `document.querySelector('[data-sidebar-list]')`
  return main.eval<string[]>(
    `[...((${root})?.querySelectorAll('div[class*="group/header"]') ?? [])].map((el) => {
      const g = el.getAttribute('data-group') ?? ''
      if (g !== 'section') return g
      return el.nextElementSibling?.querySelector(':scope > [data-sidebar-section="bots"]')
        ? 'bots-section'
        : 'projects-section'
    })`
  )
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗里由侧栏菜单拉起的三个弹窗（会话配置 / 删除确认 / 项目编辑）
//
// 三者都长在同一个 `.dialog-panel` 类上，故锚点必须**互相排他**，否则会读到隔壁那一个：
//   - ConfirmDialog 只有标题 + 描述 + 两个页脚按钮，**没有任何 <input>** —— 这是它与
//     另外两个的天然分界，也是唯一 load-bearing 的一条（会话配置弹窗自带一个删除
//     ConfirmDialog，两块 .dialog-panel 会同时在屏）。
//   - 会话配置与项目编辑都「有 input」，但产品上不可能同时在屏（分别由行菜单与组头菜单
//     拉起）—— 两个 pane 因此共用同一个形状锚点，用例各自负责别把它们混在一屏里。

/** 扩展能力卡（ExtensionsSection：会话设置与项目编辑弹窗共用）里的一个条目 */
export interface ExtItemShot {
  /** 勾选用的工具名（`mcp:<server>`；技能不在卡上，2026-10-28），即 `data-ext-item` */
  key: string
  checked: boolean
  /**
   * 勾选框被禁用。会话设置卡上恒为 false：有 Agent 运行时也能改（2026-10-26 起当场重配那个 agent）；
   * ExtensionsSection 还留着一个通用的 `readonly`，会话卡与项目弹窗都不用它
   */
  disabled: boolean
  /** 这一条是不是被画成了禁用态（`aria-disabled`，ExtensionsSection 的通用只读）—— 同上，恒为 false */
  lockedLook: boolean
  /**
   * 这一条是不是被画成了「离线」（`data-offline`）—— 只有**连接失败**才该这么画。
   * 通用只读同样压暗，所以两种压暗不能按透明度分辨：离线只认这个标记。
   */
  offline: boolean
  /**
   * 这一条由会话的 agent 档案声明（`data-declared`）：缺省勾上、可以取消 —— 取消写的是勾选里的
   * 取消记号 `-<name>`（只作用于这条会话 / 这个项目的新会话），没取消时它不在勾选里。它不禁用、
   * 不挂锁。
   */
  declared: boolean
  /** 悬停提示（`title`）：条目自己的说明，声明项说是哪个档案带的 —— 有没有运行时都一样 */
  title: string
}

/** scope 内扩展能力条目的快照（页内表达式；scope 为空时回 []） */
const EXT_ITEMS = (scope: string): string =>
  `[...(${scope}?.querySelectorAll('label[data-ext-item]') ?? [])].map((label) => {
    const box = label.querySelector('input[type="checkbox"]')
    return {
      key: label.getAttribute('data-ext-item') ?? '',
      checked: !!box?.checked,
      disabled: !!box?.disabled,
      lockedLook: label.getAttribute('aria-disabled') === 'true',
      offline: label.hasAttribute('data-offline'),
      declared: label.hasAttribute('data-declared'),
      title: label.getAttribute('title') ?? ''
    }
  })`

/**
 * 分节说明气泡里的文案：从分节里的某个锚点元素出发，找到标题旁那个问号（`data-info-hint`），
 * 悬上去让它展开，读气泡（`data-info-tip`，portal 到 body 上）的文字，再移开收起。没有这张卡、
 * 或这一节没有说明时回空串。给了 `part`（气泡里某一段的选择器）就只读那一段，那一段不在也回空串。
 *
 * 2026-09-17 之前这些说明是铺在页面上的文字（SettingsSection 的 description / footer），
 * 拿「分节的最后一个子节点」就能读到；现在它们只在悬浮 / 聚焦时才存在，所以只能这样读。
 * 气泡是异步上屏的（事件 → setState → 重渲染），这里自带一小段轮询。
 */
const SECTION_HINT = (anchor: string, part?: string): string =>
  `(async () => {
    const section = (${anchor})?.closest('section')
    // 有标题行时只认标题那一行的问号；无标题（hideTitle，如会话设置独立 Tab）时认卡片外部的问号
    const header = section?.querySelector('h3')?.parentElement
    const btn =
      header?.querySelector('[data-info-hint]') ??
      (section
        ? [...section.children]
            .filter((el) => !el.hasAttribute('data-settings-card'))
            .map((el) => el.querySelector('[data-info-hint]'))
            .find(Boolean)
        : null)
    if (!btn) return ''
    // 走**悬浮**那条路，不走聚焦：气泡失焦即收起，而这一刻别处（弹窗挂载时的自动聚焦、异步数据
    // 到货后的重渲染）随时可能把焦点抢走 —— 抢走就等于当场收起，先前按 focus() 读的版本因此每隔
    // 几次就空手而归。悬浮态只由我们自己的 mouseout 结束，抢不走。
    // React 的 onMouseEnter 是从 mouseover/mouseout 合成的（relatedTarget 在子树外才算「进入」），
    // 所以派 mouseover 而不是 mouseenter —— 后者 React 根本不监听。
    const fire = (type) =>
      btn.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget: document.body })
      )
    // 认**这个按钮**的那一个气泡（aria-describedby → id），不认 document 里的第一个：
    // 两个气泡可以同时开着（鼠标停在 A 上、键盘 Tab 到 B），那时 querySelector 会悄悄
    // 读到另一节的文案 —— 失败起来极难懂，而按 id 取是精确的
    const tipText = () => {
      const id = btn.getAttribute('aria-describedby')
      const tip = id ? document.getElementById(id) : null
      const el = ${part ? `tip?.querySelector(${JSON.stringify(part)})` : 'tip'}
      return (el?.textContent ?? '').trim()
    }
    let text = ''
    for (let attempt = 0; attempt < 5 && !text; attempt++) {
      fire('mouseover')
      for (let i = 0; i < 20 && !text; i++) {
        text = tipText()
        if (!text) await new Promise((r) => setTimeout(r, 10))
      }
    }
    fire('mouseout')
    return text
  })()`

/**
 * scope 内扩展能力卡的说明文案（标题旁的问号气泡）。没有这张卡、或没有说明时回空串。
 * 有知识库一行时气泡里还叠着它那一段（见 KNOWLEDGE_HINT），这里读的是整个气泡。
 */
const EXT_HINT = (scope: string): string =>
  SECTION_HINT(`${scope}?.querySelector('label[data-ext-item]')`)

/**
 * 等 scope 内某个扩展能力条目上屏（条目随 `tools.list` 异步到），再点它的勾选框。
 * 按属性值比对而不是拼属性选择器 —— key 里带冒号。会话有 Agent 时这一下可能先弹缓存确认框
 * （cacheBreakPane），落不落库要等用户答。
 */
async function toggleExtIn(
  main: CdpClient,
  scope: string,
  key: string,
  what: string
): Promise<void> {
  const box = `[...(${scope}?.querySelectorAll('label[data-ext-item]') ?? [])]
    .find((label) => label.getAttribute('data-ext-item') === ${JSON.stringify(key)})
    ?.querySelector('input[type="checkbox"]')`
  await until(() => main.eval<boolean>(`!!(${box})`), `${what}: extension item "${key}"`)
  await main.eval(`(() => {
    ${box}.click()
    return true
  })()`)
}

/**
 * 知识库的一个候选库：扩展能力卡（ExtensionsSection：会话设置与项目编辑弹窗共用）里知识库一行的 chip，
 * 或输入框工具选择器里知识库一组的行 —— 两处同一个锚点 `label[data-knowledge-base]`。
 *
 * 与扩展能力条目**同形但语义相反**：知识库不进 Agent 的工具表，所以这一行没有「已锁定」
 * 这回事 —— `disabled` 照样读出来，正是为了断「有运行时时它仍然可点」。
 */
export interface KnowledgeItemShot {
  /**
   * 选择里存的名字（用户库的目录名），即 `data-knowledge-base`。项目库 `project` 与内置说明书 `shuvix`
   * 都隐式启用（后者 2026-11-14 起），不是候选项，所以卡上与选择器里都没有它们的 chip
   */
  name: string
  /** 名字那一段（`data-chip-name`）：用户库的目录名 */
  label: string
  /**
   * 名字旁并排的标识名（`data-chip-identifier`）。只有内置库才有，而内置库已不是候选项 ——
   * 照样读出来，好断「没有任何 chip 带它」（空串）
   */
  identifier: string
  /** 带内置记号（`data-builtin-badge`）。同上：今天恒为假，读出来是为了断这一点 */
  builtin: boolean
  /**
   * 那行说明：配置卡在悬停提示（`title`）里，选择器在名字后面的说明列（`data-chip-hint`）。
   * 用户库在配置卡上是它自己的名字、在选择器里没有
   */
  hint: string
  checked: boolean
  disabled: boolean
}

/** scope 内知识库候选项的快照（页内表达式；scope 为空时回 []） */
const KNOWLEDGE_ITEMS = (scope: string): string =>
  `[...(${scope}?.querySelectorAll('label[data-knowledge-base]') ?? [])].map((label) => {
    const box = label.querySelector('input[type="checkbox"]')
    return {
      name: label.getAttribute('data-knowledge-base') ?? '',
      label: (label.querySelector('[data-chip-name]')?.textContent ?? '').trim(),
      identifier: (label.querySelector('[data-chip-identifier]')?.textContent ?? '').trim(),
      builtin: !!label.querySelector('[data-builtin-badge]'),
      hint: (label.getAttribute('title') || label.querySelector('[data-chip-hint]')?.textContent || '').trim(),
      checked: !!box?.checked,
      disabled: !!box?.disabled
    }
  })`

/** 等 scope 内某个知识库候选项上屏（候选随 `knowledge.baseOptions` 异步到），再点它的勾选框 */
async function toggleKnowledgeIn(
  main: CdpClient,
  scope: string,
  name: string,
  what: string
): Promise<void> {
  const box = `[...(${scope}?.querySelectorAll('label[data-knowledge-base]') ?? [])]
    .find((label) => label.getAttribute('data-knowledge-base') === ${JSON.stringify(name)})
    ?.querySelector('input[type="checkbox"]')`
  await until(() => main.eval<boolean>(`!!(${box})`), `${what}: knowledge base "${name}"`)
  await main.eval(`(() => {
    ${box}.click()
    return true
  })()`)
}

/**
 * scope 内知识库那一段说明：扩展能力卡标题旁的问号气泡里，排在卡片说明之后的那一段
 * （`data-knowledge-hint`）。没有这张卡、没有知识库一行、或没有这段说明时回空串。
 *
 * 「还没选过（一个用户库都没勾）」与「这条会话自己选过」正是靠它区分的 —— 断言方比对的是文案本身
 * （三语取自 chat-protocol 的语言包），不是这里的结构。
 */
const KNOWLEDGE_HINT = (scope: string): string =>
  SECTION_HINT(`${scope}?.querySelector('label[data-knowledge-base]')`, '[data-knowledge-hint]')

export interface SessionConfigPane {
  /** 等弹窗上屏 */
  waitOpen(): Promise<void>
  isOpen(): Promise<boolean>
  /** 等它真的卸载（关闭动画 120ms 之后才离开 DOM） */
  waitClosed(): Promise<void>
  /** 标题输入框的当前值 —— 「这个弹窗开的是哪条会话」的判据 */
  titleValue(): Promise<string>
  /** Escape 关闭并等卸载（弹窗在 window 上听 keydown） */
  close(): Promise<void>
  /**
   * 弹窗里扩展能力卡的条目（DOM 序）。**只在弹窗面板内找**：空会话的聊天区（EmptySessionHint）
   * 会内联渲染同一个会话设置面板，裸查 document 会读到那一张。条目随 `tools.list` 异步上屏，
   * 刚打开时可能为空 —— 断言方自己 `until`。
   */
  extItems(): Promise<ExtItemShot[]>
  /** 点弹窗里某个扩展能力条目的勾选框（等条目上屏再点；同样只在弹窗面板内找） */
  toggleExt(key: string): Promise<void>
  /**
   * 扩展能力卡里组名旁那把锁（`data-ext-lock`，ExtensionsSection 通用只读的标记）的个数 —— 会话卡
   * 不再有只读态（2026-10-26），恒为 0
   */
  lockIndicatorCount(): Promise<number>
  /** 扩展能力卡的说明文字（标题旁的问号气泡，含知识库那一段）：有没有运行时都一样 */
  hintText(): Promise<string>
  /** 弹窗里扩展能力卡知识库一行的候选项（DOM 序；同样只在弹窗面板内找，口径同 extItems） */
  knowledgeItems(): Promise<KnowledgeItemShot[]>
  /** 点弹窗里某个知识库候选项的勾选框（这一行不随 Agent 上锁，任何时候都点得动） */
  toggleKnowledgeBase(name: string): Promise<void>
  /** 气泡里知识库那一段说明（「还没选过」与「已明确设过」两句的判据） */
  knowledgeHint(): Promise<string>
  /** 弹窗遮罩的 z-index —— 说明气泡（portal 到 body）必须压在它上面才看得见 */
  overlayZ(): Promise<number>
  /**
   * 点页脚的「删除」（垃圾桶那颗）。没有消息的会话直接删、弹窗随之关上；有消息的先弹确认框
   * （confirmPane 接着点）。弹窗不在 → 抛
   */
  clickDelete(): Promise<void>
  /** 切换顶部 Tab（`extensions` / `permissions`） */
  selectTab(key: 'extensions' | 'permissions'): Promise<void>
}

/** 幂等切换配置弹窗里的顶部 Tab（已在目标 Tab 或该 Tab 不存在时不重复点击） */
async function ensureConfigTab(main: CdpClient, panelExpr: string, key: string): Promise<void> {
  const clicked = await main.eval<boolean>(`(() => {
    const tab = ${panelExpr}?.querySelector(${JSON.stringify(`[data-config-tab="${key}"]`)})
    if (!tab || tab.getAttribute('aria-selected') === 'true') return false
    tab.click()
    return true
  })()`)
  if (clicked) {
    await until(
      () =>
        main.eval<boolean>(
          `${panelExpr}?.querySelector(${JSON.stringify(`[data-config-tab="${key}"]`)})?.getAttribute('aria-selected') === 'true'`
        ),
      `config dialog tab ${key} active`
    )
  }
}

/** 会话配置弹窗（SessionConfigDialog；由行菜单的 session-config 拉起） */
export function sessionConfigPane(main: CdpClient): SessionConfigPane {
  const PANEL = `document.querySelector('[data-session-config-dialog]')`
  const isOpen = (): Promise<boolean> => main.eval<boolean>(`${PANEL} !== null`)
  const ensureTab = (key: 'extensions' | 'permissions'): Promise<void> =>
    ensureConfigTab(main, PANEL, key)
  return {
    waitOpen: async () => {
      await until(isOpen, 'session config dialog open')
    },
    isOpen,
    waitClosed: async () => {
      await until(async () => !(await isOpen()), 'session config dialog closed')
    },
    // 标题输入框位于顶栏，始终是这个弹窗里的第一个 input
    titleValue: () => main.eval<string>(`${PANEL}?.querySelector('input')?.value ?? ''`),
    close: async () => {
      await main.eval(
        `(() => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          return true
        })()`
      )
      await until(async () => !(await isOpen()), 'session config dialog closed')
    },
    extItems: async () => {
      await ensureTab('extensions')
      return main.eval<ExtItemShot[]>(EXT_ITEMS(PANEL))
    },
    toggleExt: async (key) => {
      await ensureTab('extensions')
      await toggleExtIn(main, PANEL, key, 'session config dialog')
    },
    lockIndicatorCount: async () => {
      await ensureTab('extensions')
      return main.eval<number>(`${PANEL}?.querySelectorAll('[data-ext-lock]').length ?? 0`)
    },
    hintText: async () => {
      await ensureTab('extensions')
      return main.eval<string>(EXT_HINT(PANEL))
    },
    knowledgeItems: async () => {
      await ensureTab('extensions')
      return main.eval<KnowledgeItemShot[]>(KNOWLEDGE_ITEMS(PANEL))
    },
    toggleKnowledgeBase: async (name) => {
      await ensureTab('extensions')
      await toggleKnowledgeIn(main, PANEL, name, 'session config dialog')
    },
    knowledgeHint: async () => {
      await ensureTab('extensions')
      return main.eval<string>(KNOWLEDGE_HINT(PANEL))
    },

    overlayZ: () =>
      main.eval<number>(`(() => {
        const overlay = document.querySelector('.dialog-overlay')
        return overlay ? Number(getComputedStyle(overlay).zIndex) || 0 : -1
      })()`),
    clickDelete: async () => {
      const ok = await main.eval<boolean>(`(() => {
        const button = [...(${PANEL}?.querySelectorAll('button') ?? [])].find((b) =>
          b.querySelector('.lucide-trash-2')
        )
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!ok) throw new Error('session config dialog: no delete button')
    },
    selectTab: ensureTab
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 会话访问（session 工具与一条不是自己子会话的会话交互，2026-10-20）的两块界面：
//   - 询问卡片上的会话块（chat-ui AskForm 的 SessionPreview，`[data-ask-session=<目标 id>]`）与
//     「允许，并记住这条会话」那一行（`[data-remember-session]`）—— 卡片在输入卡片顶上的待处理面板
//     （`[data-pending-inputs]`）里；
//   - 会话设置弹窗里的「会话访问」卡（app-shell SessionAclSection，`[data-session-acl-sessions=<会话 id>]`，
//     一行一个 `[data-acl-kind="session"][data-acl-target=<目标 id>]`，访问方式读 `data-acl-access`）。
//     只在弹窗面板里找：空会话的聊天区会内联渲染同一张面板。

/** 询问卡片上会话块的快照 */
export interface SessionAskShot {
  /** 卡片标题（「查看 / 对话另一条会话」，随界面语言变） */
  title: string
  /** `data-ask-session` 的值（目标会话 id） */
  sessionId: string
  /** 会话块第一行：目标会话的标题（没有标题时是「未命名会话」） */
  targetTitle: string
  /** 会话块第二行：目标会话的 id */
  targetId: string
  /** 「将发送的消息」标签与 `<pre>` 里的原文；查看类询问没有这一块 → null */
  message: { label: string; text: string } | null
  /** 预览下面命中策略的角标文字（策略显示名；没有角标 → ''） */
  policy: string
  /** 选项行的文字（DOM 序，自上而下；不含行首的序号） */
  buttons: string[]
  /** 有没有会话类的「允许并记住」（`data-remember-session`） */
  rememberSession: boolean
  /** 有没有路径类的记住选项（`data-ask-option="remember-path"` / `data-remember-folder`）—— 会话卡上不该有 */
  pathRemember: boolean
}

export interface SessionAskPane {
  /** 待处理面板里那张会话询问卡；没有挂着的会话询问时为 null */
  shot(): Promise<SessionAskShot | null>
  /** 点「允许，并记住这条会话」那一行；卡片不在或没有这一行 → 抛 */
  rememberSession(): Promise<void>
}

export function sessionAskPane(main: CdpClient): SessionAskPane {
  const BOX = `document.querySelector('[data-pending-inputs] [data-ask-session]')`
  return {
    shot: () =>
      main.eval<SessionAskShot | null>(`(() => {
        const box = ${BOX}
        if (!box) return null
        const card = box.closest('[data-ask-card]')
        const head = box.firstElementChild
        const pre = box.querySelector('pre')
        const label = pre?.previousElementSibling
        return {
          title: (card?.querySelector('[data-ask-title]')?.textContent ?? '').trim(),
          sessionId: box.getAttribute('data-ask-session') ?? '',
          targetTitle: (head?.children[0]?.textContent ?? '').trim(),
          targetId: (head?.children[1]?.textContent ?? '').trim(),
          message: pre ? { label: (label?.textContent ?? '').trim(), text: pre.textContent ?? '' } : null,
          policy: (card?.querySelector('[data-ask-policy]')?.textContent ?? '').trim(),
          buttons: [...(card?.querySelectorAll('[data-ask-option]') ?? [])].map((row) =>
            (row.querySelector('[data-option-label]')?.textContent ?? '').trim()
          ),
          rememberSession: !!card?.querySelector('[data-remember-session]'),
          pathRemember: !!card?.querySelector('[data-ask-option="remember-path"], [data-remember-folder]')
        }
      })()`),
    rememberSession: async () => {
      const ok = await main.eval<boolean>(`(() => {
        const btn = ${BOX}?.closest('[data-ask-card]')?.querySelector('[data-remember-session]')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error('session ask card: no "Allow and remember" button')
    }
  }
}

/** 「会话访问」卡里的一行 */
export interface SessionAccessRowShot {
  /** 行 id（`data-acl-entry`） */
  entryId: string
  /** 目标会话 id（`data-acl-target`） */
  target: string
  /** 第一行文字：目标会话此刻的标题（没有 → 「未命名会话」） */
  title: string
  /** 第二行文字：目标会话 id */
  idText: string
  /** `data-acl-access`：read = 查看，write = 对话 */
  access: string
  /** 分段控件里选中的那一颗的文字（「查看」/「对话」，随界面语言变） */
  selectedLabel: string
}

export interface SessionAccessPane {
  /** 弹窗里有没有「会话访问」卡（没有会话种类的行就不出现） */
  present(sessionId: string): Promise<boolean>
  /** 那张卡的标题（SettingsSection 的标题，随界面语言变）；卡不在 → '' */
  sectionTitle(sessionId: string): Promise<string>
  /** 卡里的行（DOM 序）；卡不在 → [] */
  rows(sessionId: string): Promise<SessionAccessRowShot[]>
  /** 点某一行分段控件的「查看」（read）/「对话」（write）—— 按位置点（第一颗 = read），不认文案 */
  setAccess(sessionId: string, target: string, access: 'read' | 'write'): Promise<void>
  /** 点某一行的删除 */
  remove(sessionId: string, target: string): Promise<void>
}

export function sessionAccessPane(main: CdpClient): SessionAccessPane {
  const PANEL = `document.querySelector('[data-session-config-dialog]')`
  const ensurePermissions = (): Promise<void> => ensureConfigTab(main, PANEL, 'permissions')
  // 属性值带引号：uuid 可以数字打头，不带引号的属性选择器会抛
  const CARD = (sid: string): string =>
    `${PANEL}?.querySelector(${JSON.stringify(`[data-session-acl-sessions="${sid}"]`)})`
  const ROW = (sid: string, target: string): string =>
    `[...(${CARD(sid)}?.querySelectorAll('[data-acl-kind="session"]') ?? [])].find(
      (r) => r.getAttribute('data-acl-target') === ${JSON.stringify(target)})`
  const clickIn = async (
    sid: string,
    target: string,
    pick: string,
    what: string
  ): Promise<void> => {
    await ensurePermissions()
    const ok = await main.eval<boolean>(`(() => {
      const row = ${ROW(sid, target)}
      const btn = row ? ${pick} : null
      if (!btn) return false
      btn.click()
      return true
    })()`)
    if (!ok) throw new Error(`session access row ${target}: no ${what}`)
  }
  return {
    present: async (sid) => {
      await ensurePermissions()
      return main.eval<boolean>(`!!${CARD(sid)}`)
    },
    // SettingsSection：<section> 里标题行的 <h3>
    sectionTitle: async (sid) => {
      await ensurePermissions()
      return main.eval<string>(
        `(${CARD(sid)}?.closest('section')?.querySelector('h3')?.textContent ?? '').trim()`
      )
    },
    rows: async (sid) => {
      await ensurePermissions()
      return main.eval<SessionAccessRowShot[]>(
        `[...(${CARD(sid)}?.querySelectorAll('[data-acl-kind="session"]') ?? [])].map((r) => {
          // 行首一块 = 图标 + 两行文字（标题 / id）的那个 div
          const text = r.firstElementChild?.querySelector(':scope > div')
          return {
            entryId: r.getAttribute('data-acl-entry') ?? '',
            target: r.getAttribute('data-acl-target') ?? '',
            title: (text?.children[0]?.textContent ?? '').trim(),
            idText: (text?.children[1]?.textContent ?? '').trim(),
            access: r.getAttribute('data-acl-access') ?? '',
            selectedLabel: (
              [...r.querySelectorAll('.inline-flex button')].find((b) =>
                b.className.includes('bg-bg-primary')
              )?.textContent ?? ''
            ).trim()
          }
        })`
      )
    },
    setAccess: (sid, target, access) =>
      clickIn(
        sid,
        target,
        `row.querySelectorAll('.inline-flex button')[${access === 'read' ? 0 : 1}]`,
        `${access} segment`
      ),
    remove: (sid, target) =>
      clickIn(sid, target, `row.querySelector('[data-acl-remove]')`, 'remove button')
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 组件访问（`widget` 工具用一个本会话没有授权的组件，2026-10-27）的两块界面，形状同上面的会话访问：
//   - 询问卡片上的组件块（chat-ui AskForm 的 WidgetPreview，`[data-ask-widget=<组件 id>]`：名字 / id 两行，
//     `[data-ask-widget-op]` 是这次的操作）；选项行 `[data-ask-option]` 的值是 `allow` / `remember-widget` /
//     `remember-widget-write` / `deny`，「记住」的两行另带 `data-remember-widget=<read|write>`（记下的访问方式）；
//   - 会话设置弹窗里的「组件访问」卡（`[data-session-acl-widgets=<会话 id>]`，一行一个
//     `[data-acl-kind="widget"][data-acl-target=<组件 id>]`，访问方式读 `data-acl-access`）。只在弹窗面板里找。

/** 询问卡片上组件块的快照 */
export interface WidgetAskShot {
  /** 卡片标题（「读取 / 更改组件」，随界面语言变） */
  title: string
  /** `data-ask-widget` 的值（组件 id） */
  widgetId: string
  /** 组件块第一行：组件的名字 */
  name: string
  /** 组件块第二行：组件 id */
  idText: string
  /** 这次的操作（`[data-ask-widget-op]`）；没有 → '' */
  operation: string
  /** 命中策略的角标文字（策略显示名；没有角标 → ''） */
  policy: string
  /** 选项行（DOM 序，自上而下）：`data-ask-option`、文字（不含行首序号）、`data-remember-widget`（没有 → null） */
  options: Array<{ id: string; label: string; remember: string | null }>
}

export interface WidgetAskPane {
  /** 待处理面板里那张组件询问卡；没有挂着的组件询问时为 null */
  shot(): Promise<WidgetAskShot | null>
  /** 点那张卡上的某一行（按 `data-ask-option` 认）；卡片不在或没有这一行 → 抛 */
  pick(option: 'allow' | 'remember-widget' | 'remember-widget-write' | 'deny'): Promise<void>
}

export function widgetAskPane(main: CdpClient): WidgetAskPane {
  const BOX = `document.querySelector('[data-pending-inputs] [data-ask-widget]')`
  return {
    shot: () =>
      main.eval<WidgetAskShot | null>(`(() => {
        const box = ${BOX}
        if (!box) return null
        const card = box.closest('[data-ask-card]')
        const lines = box.firstElementChild
        return {
          title: (card?.querySelector('[data-ask-title]')?.textContent ?? '').trim(),
          widgetId: box.getAttribute('data-ask-widget') ?? '',
          name: (lines?.children[0]?.textContent ?? '').trim(),
          idText: (lines?.children[1]?.textContent ?? '').trim(),
          operation: (box.querySelector('[data-ask-widget-op]')?.textContent ?? '').trim(),
          policy: (card?.querySelector('[data-ask-policy]')?.textContent ?? '').trim(),
          options: [...(card?.querySelectorAll('[data-ask-option]') ?? [])].map((row) => ({
            id: row.getAttribute('data-ask-option') ?? '',
            label: (row.querySelector('[data-option-label]')?.textContent ?? '').trim(),
            remember: row.getAttribute('data-remember-widget')
          }))
        }
      })()`),
    pick: async (option) => {
      const ok = await main.eval<boolean>(`(() => {
        const row = ${BOX}?.closest('[data-ask-card]')?.querySelector(${JSON.stringify(`[data-ask-option="${option}"]`)})
        if (!row) return false
        row.click()
        return true
      })()`)
      if (!ok) throw new Error(`widget ask card: no "${option}" row`)
    }
  }
}

/** `tool_search` 那张「开启扩展」卡（chat-ui ExtensionPreview）的快照 */
export interface ExtensionAskShot {
  /** 服务器名（`data-ask-extension`） */
  server: string
  /** 整块的文字 */
  text: string
  /** 组件才有的那一句（「能读，要改还会再问」）；别的来源是 null */
  widgetLine: string | null
  /** 第三方的来源那一行（命令行 / 主机）；组件和内置是 null */
  sourceLine: string | null
  /** 缓存那一句；没有 cacheLoss 是 null */
  cacheLine: string | null
  /** 策略角标 */
  policy: string
}

export interface ExtensionAskPane {
  shot(): Promise<ExtensionAskShot | null>
}

export function extensionAskPane(main: CdpClient): ExtensionAskPane {
  const BOX = `document.querySelector('[data-pending-inputs] [data-ask-extension]')`
  const text = (selector: string): string =>
    `(box.querySelector(${JSON.stringify(selector)})?.textContent ?? '').trim() || null`
  return {
    shot: () =>
      main.eval<ExtensionAskShot | null>(`(() => {
        const box = ${BOX}
        if (!box) return null
        const card = box.closest('[data-ask-card]')
        return {
          server: box.getAttribute('data-ask-extension') ?? '',
          text: (box.textContent ?? '').trim(),
          widgetLine: ${text('[data-ask-extension-widget]')},
          sourceLine: ${text('[data-ask-extension-source]')},
          cacheLine: ${text('[data-ask-extension-cache]')},
          policy: (card?.querySelector('[data-ask-policy]')?.textContent ?? '').trim()
        }
      })()`)
  }
}

/** `shuvix` 工具那张「改设置」卡（chat-ui SettingsPreview + 卡上要填的值）的快照 */
export interface SettingsAskShot {
  /** 通道名（`data-ask-settings` 的值，如 `mcp:add`） */
  channel: string
  /** 宿主写的那一句（「Add MCP server “x” to your settings」） */
  title: string
  /** 逐行的标签与值 */
  rows: Array<{ label: string; value: string }>
  /** 要填的项：键（`data-ask-field`）、标签、输入框的 type（打码时是 password）、是不是可选 */
  fields: Array<{ key: string; label: string; type: string; optional: boolean }>
  /** 「允许这一次」那一行是不是灰着（按钮的 disabled） */
  allowDisabled: boolean
  /** 那一行下面的小字（灰着时说为什么）；没有是空串 */
  allowDetail: string
  /** 策略角标 */
  policy: string
}

export interface SettingsAskPane {
  /** 挂着的「改设置」卡；没有时为 null */
  shot(): Promise<SettingsAskShot | null>
  /**
   * 像人那样往卡上的一项里打字：先聚焦那个输入框，再经 CDP `Input.insertText` 打进去（可信输入，走 React 的
   * onChange —— 输入框是不受控的，直接改 value 不触发它）。没有这一项时抛
   */
  typeField(key: string, text: string): Promise<void>
  /** 整个页面里有没有这段文字：DOM 序列化（含属性）+ 每个输入框此刻的 value（不受控输入框的值不在序列化里） */
  pageContains(needle: string): Promise<boolean>
}

export function settingsAskPane(main: CdpClient): SettingsAskPane {
  const BOX = `document.querySelector('[data-pending-inputs] [data-ask-settings]')`
  return {
    // 卡 = 待处理面板里的 AskForm（`[data-ask-card]`）；预览块 `[data-ask-settings]` 里一句标题 + dl 的 dt / dd；
    // 要填的项在 `[data-ask-fields]` 里，每项 `[data-ask-field=<键>]`；允许那一行是 `[data-ask-option="allow"]`
    shot: () =>
      main.eval<SettingsAskShot | null>(`(() => {
        const box = ${BOX}
        if (!box) return null
        const card = box.closest('[data-ask-card]')
        const labels = [...box.querySelectorAll('[data-ask-settings-label]')]
        const values = [...box.querySelectorAll('[data-ask-settings-value]')]
        const allow = card?.querySelector('[data-ask-option="allow"]')
        return {
          channel: box.getAttribute('data-ask-settings') ?? '',
          title: (box.querySelector('[data-ask-settings-title]')?.textContent ?? '').trim(),
          rows: labels.map((label, i) => ({
            label: (label.textContent ?? '').trim(),
            value: (values[i]?.textContent ?? '').trim()
          })),
          fields: [...(card?.querySelectorAll('[data-ask-field]') ?? [])].map((row) => {
            const input = row.querySelector('[data-ask-field-input]')
            return {
              key: row.getAttribute('data-ask-field') ?? '',
              label: (row.querySelector('label > span')?.textContent ?? '').trim(),
              type: input?.getAttribute('type') ?? '',
              optional: !!row.querySelector('[data-ask-field-optional]')
            }
          }),
          allowDisabled: !!allow && allow.disabled === true,
          allowDetail: (allow?.querySelector('[data-option-detail]')?.textContent ?? '').trim(),
          policy: (card?.querySelector('[data-ask-policy]')?.textContent ?? '').trim()
        }
      })()`),
    typeField: async (key, text) => {
      const focused = await main.eval<boolean>(`(() => {
        const input = document.querySelector(
          '[data-pending-inputs] [data-ask-field=' + ${JSON.stringify(JSON.stringify(key))} + '] [data-ask-field-input]'
        )
        if (!input) return false
        input.focus()
        return document.activeElement === input
      })()`)
      if (!focused) throw new Error(`settings card: no field ${key}`)
      await main.send('Input.insertText', { text })
    },
    pageContains: (needle) =>
      main.eval<boolean>(`(() => {
        const needle = ${JSON.stringify(needle)}
        if (document.documentElement.outerHTML.includes(needle)) return true
        return [...document.querySelectorAll('input, textarea')].some((el) => (el.value ?? '').includes(needle))
      })()`)
  }
}

/** 「组件访问」卡里的一行 */
export interface WidgetAccessRowShot {
  /** 行 id（`data-acl-entry`） */
  entryId: string
  /** 组件 id（`data-acl-target`） */
  target: string
  /** 第一行文字：组件此刻的名字（组件删了 → 「已删除的组件」） */
  title: string
  /** 第二行文字：组件 id */
  idText: string
  /** `data-acl-access`：read = 只读，write = 读写 */
  access: string
  /** 分段控件里选中的那一颗的文字（「只读」/「读写」，随界面语言变） */
  selectedLabel: string
}

export interface WidgetAccessPane {
  /** 弹窗里有没有「组件访问」卡（没有组件种类的行就不出现） */
  present(sessionId: string): Promise<boolean>
  /** 那张卡的标题；卡不在 → '' */
  sectionTitle(sessionId: string): Promise<string>
  /** 卡里的行（DOM 序）；卡不在 → [] */
  rows(sessionId: string): Promise<WidgetAccessRowShot[]>
  /** 点某一行分段控件的「只读」（read）/「读写」（write）—— 按位置点（第一颗 = read），不认文案 */
  setAccess(sessionId: string, target: string, access: 'read' | 'write'): Promise<void>
}

export function widgetAccessPane(main: CdpClient): WidgetAccessPane {
  const PANEL = `document.querySelector('[data-session-config-dialog]')`
  const ensurePermissions = (): Promise<void> => ensureConfigTab(main, PANEL, 'permissions')
  const CARD = (sid: string): string =>
    `${PANEL}?.querySelector(${JSON.stringify(`[data-session-acl-widgets="${sid}"]`)})`
  return {
    present: async (sid) => {
      await ensurePermissions()
      return main.eval<boolean>(`!!${CARD(sid)}`)
    },
    sectionTitle: async (sid) => {
      await ensurePermissions()
      return main.eval<string>(
        `(${CARD(sid)}?.closest('section')?.querySelector('h3')?.textContent ?? '').trim()`
      )
    },
    rows: async (sid) => {
      await ensurePermissions()
      return main.eval<WidgetAccessRowShot[]>(
        `[...(${CARD(sid)}?.querySelectorAll('[data-acl-kind="widget"]') ?? [])].map((r) => {
          const text = r.firstElementChild?.querySelector(':scope > div')
          return {
            entryId: r.getAttribute('data-acl-entry') ?? '',
            target: r.getAttribute('data-acl-target') ?? '',
            title: (text?.children[0]?.textContent ?? '').trim(),
            idText: (text?.children[1]?.textContent ?? '').trim(),
            access: r.getAttribute('data-acl-access') ?? '',
            selectedLabel: (
              [...r.querySelectorAll('.inline-flex button')].find((b) =>
                b.className.includes('bg-bg-primary')
              )?.textContent ?? ''
            ).trim()
          }
        })`
      )
    },
    setAccess: async (sid, target, access) => {
      await ensurePermissions()
      const ok = await main.eval<boolean>(`(() => {
        const row = [...(${CARD(sid)}?.querySelectorAll('[data-acl-kind="widget"]') ?? [])].find(
          (r) => r.getAttribute('data-acl-target') === ${JSON.stringify(target)})
        const btn = row?.querySelectorAll('.inline-flex button')[${access === 'read' ? 0 : 1}]
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`widget access row ${target}: no ${access} segment`)
    }
  }
}

export interface ConfirmSnapshot {
  open: boolean
  title: string
  /** 描述整段文本（含 count 插值出来的数字）—— 断数字，不断本地化文案 */
  description: string
}

export interface ConfirmPane {
  snapshot(): Promise<ConfirmSnapshot>
  waitOpen(): Promise<void>
  waitClosed(): Promise<void>
  /** 页脚第二个按钮 = 确认 */
  confirm(): Promise<void>
  /** 页脚第一个按钮 = 取消 */
  cancel(): Promise<void>
}

/** 通用确认弹窗（ConfirmDialog）—— 认「有 h3 且没有 input」的那块面板，见本节开头 */
export function confirmPane(main: CdpClient): ConfirmPane {
  const PANEL = `[...document.querySelectorAll('.dialog-panel')].find(
    (p) => p.querySelector('h3') && !p.querySelector('input')
  )`
  const isOpen = (): Promise<boolean> => main.eval<boolean>(`${PANEL} !== undefined`)
  const clickFooter = async (index: number): Promise<void> => {
    // 页脚 = 两个按钮那一层（[0] 取消，[1] 确认）
    await main.eval(`[...${PANEL}.querySelectorAll('button')][${index}].click()`)
    await sleep(200)
  }
  return {
    snapshot: () =>
      main.eval<ConfirmSnapshot>(`(() => {
        const panel = ${PANEL}
        if (!panel) return { open: false, title: '', description: '' }
        return {
          open: true,
          title: (panel.querySelector('h3')?.textContent ?? '').trim(),
          description: (panel.querySelector('h3 + div')?.textContent ?? '').trim()
        }
      })()`),
    waitOpen: async () => {
      await until(isOpen, 'confirm dialog open')
    },
    waitClosed: async () => {
      await until(async () => !(await isOpen()), 'confirm dialog closed')
    },
    confirm: () => clickFooter(1),
    cancel: () => clickFooter(0)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 提示词缓存的确认框（chat-ui CacheBreakConfirm，2026-10-26）—— 会话有 Agent 时换模型 / 改扩展能力，
// 主进程预判（`agent.previewChange`）说缓存保不住就先问一句。它是一个 ConfirmDialog（没有 input），外面
// 包着 `[data-cache-break-confirm]`，portal 到 body；由最后挂上的那个宿主画（输入框一个、会话设置弹窗的
// 扩展能力卡一个），所以同一时刻至多一个。页脚两颗按钮：[0] 取消，[1] 仍然更改。

export interface CacheBreakShot {
  title: string
  /** 说明整段（原因 + 「约 N tokens」那句）—— 断数字，不断本地化文案 */
  description: string
}

export interface CacheBreakPane {
  /** 屏上有几个缓存确认框（两个宿主同时挂着也只该有一个） */
  count(): Promise<number>
  isOpen(): Promise<boolean>
  waitOpen(): Promise<void>
  /** 等它离开 DOM（取消走 ConfirmDialog 的 120ms 关闭动画；确认当场卸载） */
  waitClosed(): Promise<void>
  /** 标题与说明；不在屏 → null */
  text(): Promise<CacheBreakShot | null>
  /** 点「仍然更改」并等它卸载 */
  confirm(): Promise<void>
  /** 点「取消」并等它卸载 */
  cancel(): Promise<void>
  /**
   * 两颗页脚按钮的中心点上，最上层的元素都在这个确认框里 —— 它没被压在会话设置弹窗（同样 z-50、
   * 同样 portal 在 body 上）下面，真点得到。不在屏 → false
   */
  topmost(): Promise<boolean>
}

export function cacheBreakPane(main: CdpClient): CacheBreakPane {
  const ROOT = `document.querySelector('[data-cache-break-confirm]')`
  const BUTTONS = `[...(${ROOT}?.querySelector('.dialog-panel')?.querySelectorAll('button') ?? [])]`
  const count = (): Promise<number> =>
    main.eval<number>(`document.querySelectorAll('[data-cache-break-confirm]').length`)
  const isOpen = async (): Promise<boolean> => (await count()) > 0
  const waitClosed = async (): Promise<void> => {
    await until(async () => (await count()) === 0, 'cache-break confirm closed')
  }
  const clickFooter = async (index: number, what: string): Promise<void> => {
    await until(isOpen, `cache-break confirm open (to ${what})`)
    const ok = await main.eval<boolean>(`(() => {
      const btn = ${BUTTONS}[${index}]
      if (!btn) return false
      btn.click()
      return true
    })()`)
    if (!ok) throw new Error(`cache-break confirm: no ${what} button`)
    await waitClosed()
  }
  return {
    count,
    isOpen,
    waitOpen: async () => {
      await until(isOpen, 'cache-break confirm open')
    },
    waitClosed,
    text: () =>
      main.eval<CacheBreakShot | null>(`(() => {
        const panel = ${ROOT}?.querySelector('.dialog-panel')
        if (!panel) return null
        return {
          title: (panel.querySelector('h3')?.textContent ?? '').trim(),
          description: (panel.querySelector('h3 + div')?.textContent ?? '').trim()
        }
      })()`),
    confirm: () => clickFooter(1, 'confirm'),
    cancel: () => clickFooter(0, 'cancel'),
    topmost: () =>
      main.eval<boolean>(`(() => {
        const root = ${ROOT}
        const buttons = ${BUTTONS}
        if (!root || buttons.length < 2) return false
        return buttons.every((btn) => {
          const r = btn.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return !!hit && root.contains(hit)
        })
      })()`)
  }
}

export interface ProjectEditPane {
  waitOpen(): Promise<void>
  isOpen(): Promise<boolean>
  waitClosed(): Promise<void>
  /** 名称字段的当前值（ProjectInfoForm 的第一个 InlineInput） */
  nameValue(): Promise<string>
  close(): Promise<void>
  /** 扩展能力卡的条目（DOM 序；与会话设置同一个 ExtensionsSection，口径同 sessionConfigPane.extItems） */
  extItems(): Promise<ExtItemShot[]>
  /** 点某个扩展能力条目的勾选框 —— 只改弹窗里的草稿，保存才落库 */
  toggleExt(key: string): Promise<void>
  /** 扩展能力卡知识库一行的候选项（与会话设置同一个 ExtensionsSection） */
  knowledgeItems(): Promise<KnowledgeItemShot[]>
  /** 点某个知识库候选项 —— 同样只改草稿；「动过没有」决定保存时写不写这个键 */
  toggleKnowledgeBase(name: string): Promise<void>
  /** 点页脚的「保存」并等弹窗卸载（保存成功后弹窗自己关） */
  save(): Promise<void>
  /** 文件夹那一行：显示的文件夹名与悬停标题里的完整路径；还没有文件夹 → null */
  folder(): Promise<{ name: string; path: string } | null>
  /**
   * 点文件夹那一行的「更换」。**只在浏览器里的 web 客户端上点**（那里弹的是页面里的目录浏览器）——
   * 桌面上它走原生目录面板（见下面的警告）
   */
  clickChangeFolder(): Promise<void>
}

/**
 * 项目编辑弹窗（ProjectEditDialog → ProjectConfigDialog 外壳；由组头菜单的 edit-project 拉起）。
 *
 * ⚠️ 「选择/更换文件夹」按钮**只许做存在性断言，绝不点击**：它走 `dialog:openDirectory`，
 * 弹的是 OS 级目录面板，e2e 关不掉，整条 spec 会挂死。
 */
export function projectEditPane(main: CdpClient): ProjectEditPane {
  const PANEL = `document.querySelector('[data-project-config-dialog]')`
  // 弹窗在项目数据到手之前渲染 null，故 isOpen 天然要靠 until 等
  const isOpen = (): Promise<boolean> => main.eval<boolean>(`${PANEL} !== null`)
  const ensureTab = (key: 'basic' | 'extensions' | 'env'): Promise<void> =>
    ensureConfigTab(main, PANEL, key)
  return {
    waitOpen: async () => {
      await until(isOpen, 'project edit dialog open')
    },
    isOpen,
    waitClosed: async () => {
      await until(async () => !(await isOpen()), 'project edit dialog closed')
    },
    nameValue: async () => {
      await ensureTab('basic')
      return main.eval<string>(`${PANEL}?.querySelector('input')?.value ?? ''`)
    },
    close: async () => {
      await main.eval(
        `(() => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          return true
        })()`
      )
      await until(async () => !(await isOpen()), 'project edit dialog closed')
    },
    extItems: async () => {
      await ensureTab('extensions')
      return main.eval<ExtItemShot[]>(EXT_ITEMS(PANEL))
    },
    toggleExt: async (key) => {
      await ensureTab('extensions')
      await toggleExtIn(main, PANEL, key, 'project edit dialog')
    },
    knowledgeItems: async () => {
      await ensureTab('extensions')
      return main.eval<KnowledgeItemShot[]>(KNOWLEDGE_ITEMS(PANEL))
    },
    toggleKnowledgeBase: async (name) => {
      await ensureTab('extensions')
      await toggleKnowledgeIn(main, PANEL, name, 'project edit dialog')
    },
    save: async () => {
      // 面板的子节点依次是头部 / 内容 / 页脚；页脚里左边是归档，右边「取消 · 保存」—— 保存是最后一颗
      const clicked = await main.eval<boolean>(`(() => {
        const buttons = [...(${PANEL}?.lastElementChild?.querySelectorAll('button') ?? [])]
        const save = buttons[buttons.length - 1]
        if (!save) return false
        save.click()
        return true
      })()`)
      if (!clicked) throw new Error('project edit dialog: footer save button not found')
      await until(async () => !(await isOpen()), 'project edit dialog closed after save')
    },
    // 文件夹行：统一的 280px 按钮，button[title = 完整路径]，内含 Folder 图标 + 文件夹名 span + 「更换」
    folder: async () => {
      await ensureTab('basic')
      return main.eval<{ name: string; path: string } | null>(`(() => {
        const btn = [...(${PANEL}?.querySelectorAll('button[title]') ?? [])].find((b) =>
          b.querySelector('.lucide-folder-open')
        )
        if (!btn) return null
        const nameSpan = btn.querySelector('span.truncate')
        return { name: (nameSpan?.textContent ?? '').trim(), path: btn.getAttribute('title') ?? '' }
      })()`)
    },
    clickChangeFolder: async () => {
      await ensureTab('basic')
      const clicked = await main.eval<boolean>(`(() => {
        const button = [...(${PANEL}?.querySelectorAll('button[title]') ?? [])].find((b) =>
          b.querySelector('.lucide-folder-open')
        )
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error('project edit dialog: change-folder button not found')
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 输入框的工具选择器（ToolPicker）—— 会话的扩展能力勾选（MCP / 知识库；技能不按会话勾选，2026-10-28），
// 与会话设置里的扩展能力卡同一份数据。MCP 行是 `label[data-tool-item]`；知识库行与配置卡同一个锚点
// `label[data-knowledge-base]`，触发钮上的知识库计数是 `[data-knowledge-count]`。没有只读态
// （2026-10-26）：会话有 Agent 时勾一下当场重配它，会打穿提示词缓存的先弹确认框（cacheBreakPane）

/** 工具选择器面板里的一行 */
export interface ToolPickerItem {
  /** 工具名（`mcp:<server>`），即 `data-tool-item` */
  name: string
  checked: boolean
  /** 勾选框被禁用 —— 选择器没有只读态了，恒为 false（「有运行时也点得动」靠它断） */
  disabled: boolean
  /**
   * 这一行是不是被画成了「离线」：行上的 `data-offline` 标记，或挂着 WifiOff 徽标。
   *
   * 惰性启动之后只有**连接失败**（serverStatus === 'error'）才该这么画 —— 「还没连」是常态。
   * 两个信号由同一个判断驱动，这里取「任一成立」：少画一个也算没画成离线，
   * 于是 `offline === false` 这条否定断言最严。
   */
  offline: boolean
  /**
   * 这一行由会话的 agent 档案声明（`data-declared`）：缺省勾上、可以取消（取消写勾选里的
   * `-<name>` 记号）。它不禁用、不挂锁。
   */
  declared: boolean
  /** 悬停提示（`title`）：声明项是「哪个档案带的」，其余没有 —— 有没有运行时都一样 */
  title: string
  /** 这一行上的「实验」小标签（`data-experimental` 的值，即实验功能 id）；没有 → null。目前没有哪一台内置 server 带 */
  experimental: string | null
}

export interface ToolPickerPane {
  /** 选择器在不在（MCP / 知识库一个都没有时不渲染；欢迎页也渲染，勾的是新会话的草稿） */
  present(): Promise<boolean>
  /** 面板是否展开（按条目在不在 DOM 里判 —— 选择器只在有条目时才渲染，展开必有条目） */
  isOpen(): Promise<boolean>
  /** 展开面板并等条目上屏（幂等） */
  open(): Promise<void>
  /** 收起面板并等条目离开 DOM（幂等） */
  close(): Promise<void>
  /** 面板里的 MCP 条目（DOM 序）；面板没展开时为空 */
  items(): Promise<ToolPickerItem[]>
  /** 面板里知识库一组的行（DOM 序，口径同 sessionConfigPane.knowledgeItems）；面板没展开时为空 */
  knowledgeItems(): Promise<KnowledgeItemShot[]>
  /** 点知识库一组里某个库（先展开面板；等那一行上屏再点）。任何时候都点得动，从不弹缓存确认框 */
  toggleKnowledgeBase(name: string): Promise<void>
  /** 触发钮上的知识库计数（勾了几个候选库）；没有知识库一组时为 null */
  knowledgeCount(): Promise<number | null>
  /**
   * 点某条目的勾选框（先展开面板）；条目不在返回 false。会话有 Agent 时这一下可能先弹缓存确认框
   * （cacheBreakPane），落不落库要等用户答。
   */
  toggle(name: string): Promise<boolean>
  /**
   * 触发钮上的「正在连接 MCP」转圈（`data-mcp-connecting`）在不在。
   * 只在选择器内找 —— 助手占位卡上另有一个同名锚点（见 chatPane.mcpConnectingRow）。
   */
  connectingVisible(): Promise<boolean>
}

/** 输入框卡片里的工具选择器（`[data-tool-picker]`；主窗里只有当前会话那一个输入区） */
export function toolPickerPane(main: CdpClient): ToolPickerPane {
  const PANEL = `document.querySelector('[data-session-config-dialog]')`
  const TRIGGER = `document.querySelector('[data-session-config-trigger]')`
  const ROWS = `[...(${PANEL}?.querySelectorAll('label[data-ext-item]') ?? [])]`
  const isOpen = (): Promise<boolean> =>
    main.eval<boolean>(
      `!!${PANEL}?.querySelector('label[data-ext-item], label[data-knowledge-base]')`
    )
  const open = async (): Promise<void> => {
    const dialogOpen = await main.eval<boolean>(`!!${PANEL}`)
    if (!dialogOpen) {
      await until(() => main.eval<boolean>(`!!${TRIGGER}`), 'session config trigger present')
      await main.eval(`(() => { ${TRIGGER}.click(); return true })()`)
      await until(() => main.eval<boolean>(`!!${PANEL}`), 'session config dialog open')
    }
    await ensureConfigTab(main, PANEL, 'extensions')
    await until(isOpen, 'extensions section open')
  }
  const close = async (): Promise<void> => {
    const dialogOpen = await main.eval<boolean>(`!!${PANEL}`)
    if (!dialogOpen) return
    await main.eval(
      `(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true })()`
    )
    await until(() => main.eval<boolean>(`!${PANEL}`), 'session config dialog closed')
  }
  return {
    present: () => main.eval<boolean>(`!!${TRIGGER} || !!${PANEL}`),
    isOpen,
    open,
    close,
    items: () =>
      main.eval<ToolPickerItem[]>(`${ROWS}.map((label) => {
        const box = label.querySelector('input[type="checkbox"]')
        return {
          name: label.getAttribute('data-ext-item') ?? '',
          checked: !!box?.checked,
          disabled: !!box?.disabled,
          offline:
            label.hasAttribute('data-offline') ||
            !!label.querySelector('span.text-red-400 svg') ||
            !!label.querySelector('.text-error'),
          declared: label.hasAttribute('data-declared'),
          title: label.getAttribute('title') ?? '',
          experimental:
            label.querySelector('[data-experimental]')?.getAttribute('data-experimental') ?? null
        }
      })`),
    toggle: async (name) => {
      await open()
      return main.eval<boolean>(`(() => {
        const box = ${ROWS}
          .find((label) => label.getAttribute('data-ext-item') === ${JSON.stringify(name)})
          ?.querySelector('input[type="checkbox"]')
        if (!box) return false
        box.click()
        return true
      })()`)
    },
    knowledgeItems: () => main.eval<KnowledgeItemShot[]>(KNOWLEDGE_ITEMS(PANEL)),
    toggleKnowledgeBase: async (name) => {
      await open()
      await toggleKnowledgeIn(main, PANEL, name, 'session config extensions')
    },
    knowledgeCount: async () => {
      const openNow = await main.eval<boolean>(`!!${PANEL}`)
      if (!openNow) return null
      const items = await main.eval<KnowledgeItemShot[]>(KNOWLEDGE_ITEMS(PANEL))
      return items.filter((it) => it.checked).length
    },
    connectingVisible: () => main.eval<boolean>(`!!document.querySelector('[data-mcp-connecting]')`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 输入框的模型选择器（ModelPicker → ModelSelect inline）—— 会话模型与扩展能力同一条规矩：会话有
// Agent 时改了当场重配它（2026-10-26），换模型一定打穿提示词缓存，对话里已有模型回复时先弹确认框
// （cacheBreakPane）。没有只读态；思考档位照常可调。
//
// 锚点：
//   - 根 = 输入卡工具行选择器簇的第一个子节点（与 chatPane.modelPickerPresent 同一锚定：textarea
//     容器的下一个兄弟 → 第一个子节点 → 第一个子节点）。ModelSelect 的根上没有 data 锚点，只能这样锚；
//   - 触发钮 = 根下的直接子 button（没有提供商时这里是「去配置」按钮，没有 chevron —— 不算在屏）；
//   - 面板 = `[data-model-panel]`（portal 到 body，同一时刻只有一个）；模型行 =
//     `[data-model-item="<providerId>/<modelId>"]`；档位按钮 = `[data-thinking-level="<level>"]`
//     （选中那一档的类里有 `font-medium`，其余没有 —— 组件不另挂选中态的 data 锚点）；
//     搜索框 = 面板里的 `input[type="text"]`（打字会把所有命中的提供商组展开）。

/** 模型面板里的一行 */
export interface ModelPickerItem {
  /** `data-model-item` 的值（`<providerId>/<modelId>`） */
  key: string
  modelId: string
  /** 按钮被禁用 —— 模型没有只读态了，恒为 false（「有运行时也能选」靠它断） */
  disabled: boolean
}

/** 模型面板里思考档位一行的一个按钮 */
export interface ModelPickerThinkingLevel {
  /** `data-thinking-level` 的值 */
  level: string
  /** 按钮文案（界面语言的译文） */
  label: string
  /** 是当前档位（类里有 `font-medium`） */
  selected: boolean
}

export interface ModelPickerPane {
  /** 选择器在屏（有提供商、渲染出带 chevron 的触发钮） */
  present(): Promise<boolean>
  /** 触发钮上显示的模型名（没选时是「选择模型」那句） */
  currentModel(): Promise<string>
  /** 面板是否展开 */
  isOpen(): Promise<boolean>
  /** 展开面板并等它上屏（幂等） */
  open(): Promise<void>
  /** 收起面板并等它离开 DOM（幂等） */
  close(): Promise<void>
  /** 面板里此刻可见的模型行（DOM 序）；面板没展开时为空 */
  items(): Promise<ModelPickerItem[]>
  /**
   * 选一个模型（先展开面板；行不可见就在搜索框里打它的 id 展开所在组）；行不在返回 false。
   * 会话有 Agent 且对话里已有模型回复时，这一下先弹缓存确认框（cacheBreakPane），换不换要等用户答。
   */
  pick(modelId: string): Promise<boolean>
  /** 点一个思考档位（先展开面板；面板不会因此收起） */
  pickThinking(level: string): Promise<void>
  /** 面板里思考档位一行的按钮（DOM 序）；面板没展开时为空 */
  thinkingLevels(): Promise<ModelPickerThinkingLevel[]>
}

export function modelPickerPane(main: CdpClient): ModelPickerPane {
  // 选择器簇（`data-composer-pickers`）里的第一格是模型选择器；簇前面可能还有附图的「+」，所以不按位置认
  const ROOT = `((document.querySelector('[data-composer-toolbar]') ?? document.querySelector('textarea:not([data-other-input])')?.parentElement?.nextElementSibling)?.querySelector('[data-composer-pickers]')?.firstElementChild ?? null)`
  const TRIGGER = `(${ROOT}?.querySelector(':scope > button') ?? null)`
  const PANEL = `document.querySelector('[data-model-panel]')`
  const ITEMS = `[...(${PANEL}?.querySelectorAll('[data-model-item]') ?? [])]`
  const isOpen = (): Promise<boolean> => main.eval<boolean>(`${PANEL} !== null`)
  const present = (): Promise<boolean> =>
    main.eval<boolean>(`!!${TRIGGER}?.querySelector('.lucide-chevron-down')`)
  const clickTrigger = (): Promise<unknown> => main.eval(`(${TRIGGER}?.click(), true)`)
  const open = async (): Promise<void> => {
    await until(present, 'model picker present')
    if (!(await isOpen())) await clickTrigger()
    await until(isOpen, 'model picker panel open')
  }
  /** 找到并点某一行；找不到回 false */
  const clickItem = (modelId: string): Promise<boolean> =>
    main.eval<boolean>(`(() => {
      const btn = ${ITEMS}.find((b) =>
        (b.getAttribute('data-model-item') ?? '').endsWith('/' + ${JSON.stringify(modelId)})
      )
      if (!btn) return false
      btn.click()
      return true
    })()`)
  return {
    present,
    currentModel: () =>
      main.eval<string>(
        `(${TRIGGER}?.querySelector('[data-model-name]')?.textContent ?? ${TRIGGER}?.textContent ?? '').trim()`
      ),
    isOpen,
    open,
    close: async () => {
      if (!(await isOpen())) return
      await clickTrigger()
      await until(async () => !(await isOpen()), 'model picker panel closed')
    },
    items: () =>
      main.eval<ModelPickerItem[]>(`${ITEMS}.map((b) => {
        const key = b.getAttribute('data-model-item') ?? ''
        return {
          key,
          modelId: key.slice(key.indexOf('/') + 1),
          disabled: !!b.disabled
        }
      })`),
    pick: async (modelId) => {
      await open()
      if (await clickItem(modelId)) return true
      // 行所在的提供商组没展开（欢迎页还没选过模型时一组都不展开）：搜它的 id，命中的组全展开
      await main.eval(`(() => {
        const input = ${PANEL}?.querySelector('input[type="text"]')
        if (!input) return false
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(modelId)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await until(
        () =>
          main.eval<boolean>(
            `${ITEMS}.some((b) => (b.getAttribute('data-model-item') ?? '').endsWith('/' + ${JSON.stringify(modelId)}))`
          ),
        `model row ${modelId}`
      ).catch(() => false)
      return clickItem(modelId)
    },
    pickThinking: async (level) => {
      await open()
      const ok = await main.eval<boolean>(`(() => {
        const btn = ${PANEL}?.querySelector('[data-thinking-level=' + ${JSON.stringify(JSON.stringify(level))} + ']')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`thinking level ${level} not in the model panel`)
    },
    thinkingLevels: () =>
      main.eval<ModelPickerThinkingLevel[]>(
        `[...(${PANEL}?.querySelectorAll('[data-thinking-level]') ?? [])].map((b) => ({
          level: b.getAttribute('data-thinking-level') ?? '',
          label: (b.textContent ?? '').trim(),
          selected: b.className.split(/\\s+/).includes('font-medium')
        }))`
      )
  }
}

export interface HttpLogPane {
  /** 记录开关当前是否打开（读 Toggle 的 on 态背景类） */
  recordOn(): Promise<boolean>
  /** 点击记录开关 */
  toggleRecord(): Promise<void>
  /** 记录状态行文案（关闭态说明为什么没数据，开启态提醒库在涨） */
  statusText(): Promise<string>
  /**
   * 「已暂停」横幅文案（`[data-monitor-paused]`，pi-durable 迁移期常显，P3-13 PIN-10）；不在屏回空串。
   * 不等就绪 —— 横幅不依赖任何异步读取，挂载即在
   */
  pausedText(): Promise<string>
}

/** 设置窗口「监视器 / LLM 请求」子页（openSettings('monitor/httpLogs') 后调用） */
export async function httpLogPane(settings: CdpClient): Promise<HttpLogPane> {
  // 记录开关是工具栏里唯一的圆角胶囊按钮（工具栏带 data-monitor-toolbar 标记）
  const SWITCH = `document.querySelector('[data-monitor-toolbar] button.rounded-full')`
  await until(() => settings.eval<boolean>(`${SWITCH} !== null`), 'http log tab ready')

  return {
    recordOn: () => settings.eval<boolean>(`${SWITCH}.className.includes('bg-accent')`),
    toggleRecord: async () => {
      await settings.eval(`${SWITCH}.click()`)
      await new Promise((r) => setTimeout(r, 300))
    },
    // 状态行只在读到设置后才渲染，未就绪时选不中 —— until 把空串视为未就绪，正好
    statusText: () =>
      until(
        () =>
          settings.eval<string>(
            `(document.querySelector('[data-monitor-status]')?.textContent ?? '').trim()`
          ),
        'http log status settled'
      ),
    pausedText: () =>
      settings.eval<string>(
        `(document.querySelector('[data-monitor-paused]')?.textContent ?? '').trim()`
      )
  }
}

export interface SettingsTabsPane {
  /** 左栏 tab 导航的按钮文案（DOM 序 = 宿主注入的 tab 序） */
  labels(): Promise<string[]>
  /** 当前高亮 tab 的文案（TabButton 的 active 分支：bg-accent/10） */
  activeLabel(): Promise<string>
  /** 设置窗口当前 hash（`#settings/<tab>`） */
  hash(): Promise<string>
}

/**
 * 设置窗口的 tab 导航（SettingsContainer 左栏 `[data-settings-nav]` 里的 TabButton）。
 * 「某个 tab 还在不在」这类否定断言的唯一入口 —— 按文案认（精确匹配，别 includes：
 * 「Telegram Bots」是另一个 tab）。文案取 `[data-tab-label]`，不取整颗按钮的 textContent ——
 * 实验功能的 tab 后面还跟着一枚「实验」小标签。
 */
export async function settingsTabsPane(settings: CdpClient): Promise<SettingsTabsPane> {
  const NAV = `document.querySelector('[data-settings-nav]')`
  const TABS = `[...(${NAV}?.querySelectorAll(':scope > button') ?? [])]`
  const LABEL = (b: string): string =>
    `(${b}.querySelector('[data-tab-label]')?.textContent ?? '').trim()`
  await until(() => settings.eval<boolean>(`${TABS}.length > 0`), 'settings tab nav ready')
  return {
    labels: () => settings.eval<string[]>(`${TABS}.map((b) => ${LABEL('b')})`),
    activeLabel: () =>
      settings.eval<string>(
        `((b) => (b ? ${LABEL('b')} : ''))(${TABS}.find((b) => b.className.includes('bg-accent/10')))`
      ),
    hash: () => settings.eval<string>('location.hash')
  }
}

/** 默认思考等级一行里的一段 */
export interface DefaultThinkingOption {
  /** 按钮文案（界面语言的译文） */
  label: string
  /** 选中态（SegmentedControl 的选中分支带 `shadow-sm`） */
  selected: boolean
}

export interface DefaultThinkingPane {
  /** 等这一行上屏（至少一段按钮） */
  ready(): Promise<void>
  /** 各段（DOM 序 = SELECTABLE_THINKING_LEVELS 的序） */
  options(): Promise<DefaultThinkingOption[]>
  /** 点第 index 段（越界抛） */
  pick(index: number): Promise<void>
  /** 选中段的下标；没有选中段 → -1 */
  selectedIndex(): Promise<number>
}

/**
 * 设置窗口「通用 → 默认模型」里的默认思考等级一行（ModelDefaultsSettings）：包在
 * `[data-default-thinking]` 里的 SegmentedControl，一个档位一个 button。选中态只有类可认
 * （`shadow-sm`，组件不另挂 aria / data 锚点）。档位与下标的对应用 SELECTABLE_THINKING_LEVELS.indexOf，
 * 文案按界面语言，断言别认字面。
 */
export function defaultThinkingPane(settings: CdpClient): DefaultThinkingPane {
  const BUTTONS = `[...(document.querySelector('[data-default-thinking]')?.querySelectorAll('button') ?? [])]`
  return {
    ready: async () => {
      await until(
        () => settings.eval<boolean>(`${BUTTONS}.length > 0`),
        'default thinking level row ready'
      )
    },
    options: () =>
      settings.eval<DefaultThinkingOption[]>(
        `${BUTTONS}.map((b) => ({
          label: (b.textContent ?? '').trim(),
          selected: b.className.split(/\\s+/).includes('shadow-sm')
        }))`
      ),
    pick: async (index) => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${BUTTONS}[${index}]
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`default thinking level segment #${index} not rendered`)
    },
    selectedIndex: () =>
      settings.eval<number>(
        `${BUTTONS}.findIndex((b) => b.className.split(/\\s+/).includes('shadow-sm'))`
      )
  }
}

export interface ClassifierModelPane {
  /** 等这一行上屏（触发钮在） */
  ready(): Promise<void>
  /** 触发钮上的字（没选时是「不分类」的译文，选了是 `<提供商名> · <模型 id>`） */
  triggerText(): Promise<string>
  /** 有没有清除钮（只在有选中时出现） */
  hasClear(): Promise<boolean>
  /** 清除钮的悬停提示（就是「不分类」的译文）；没有清除钮时为空串 */
  clearTitle(): Promise<string>
  /** 点清除钮（没有就抛） */
  clear(): Promise<void>
  /** 展开面板并等它上屏（幂等） */
  open(): Promise<void>
  /** 收起面板（幂等） */
  close(): Promise<void>
  /** 面板里此刻可见的模型行（`data-model-item` 的值 `<providerId>/<modelId>`，DOM 序） */
  items(): Promise<string[]>
  /** 选一行：展开面板，行不可见就在搜索框里打模型 id 展开所在组，再点它；行不在返回 false */
  pick(providerId: string, modelId: string): Promise<boolean>
}

/**
 * 设置窗口「通用 → 默认模型」里的命令分类模型一行（ModelDefaultsSettings 的 `classifier`）：包在
 * `[data-classifier-model]` 里的 boxed ModelSelect —— 第一个 button 是触发钮，有选中时第二个 button
 * 是清除钮（title = 「不分类」）。面板 portal 到 body（`[data-model-panel]`，同一时刻只有一个），
 * 模型行是 `[data-model-item="<providerId>/<modelId>"]`。清单只在页面挂载时取一次：改了提供商要
 * 毁窗重开（openSettings 对已存在的窗口只聚焦）。
 */
export function classifierModelPane(settings: CdpClient): ClassifierModelPane {
  const ROW = `document.querySelector('[data-classifier-model]')`
  const BUTTONS = `[...(${ROW}?.querySelectorAll('button') ?? [])]`
  const PANEL = `document.querySelector('[data-model-panel]')`
  const ITEMS = `[...(${PANEL}?.querySelectorAll('[data-model-item]') ?? [])]`
  const isOpen = (): Promise<boolean> => settings.eval<boolean>(`${PANEL} !== null`)
  const clickTrigger = (): Promise<unknown> => settings.eval(`(${BUTTONS}[0]?.click(), true)`)
  const open = async (): Promise<void> => {
    if (!(await isOpen())) await clickTrigger()
    await until(isOpen, 'classifier model panel open')
  }
  const clickItem = (key: string): Promise<boolean> =>
    settings.eval<boolean>(`(() => {
      const btn = ${ITEMS}.find((b) => b.getAttribute('data-model-item') === ${JSON.stringify(key)})
      if (!btn) return false
      btn.click()
      return true
    })()`)
  return {
    ready: async () => {
      await until(
        () => settings.eval<boolean>(`${BUTTONS}.length > 0`),
        'classifier model row ready'
      )
    },
    triggerText: () => settings.eval<string>(`(${BUTTONS}[0]?.textContent ?? '').trim()`),
    hasClear: () => settings.eval<boolean>(`${BUTTONS}.length > 1`),
    clearTitle: () => settings.eval<string>(`${BUTTONS}[1]?.getAttribute('title') ?? ''`),
    clear: async () => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${BUTTONS}[1]
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error('classifier model row has no clear button')
    },
    open,
    close: async () => {
      if (!(await isOpen())) return
      await clickTrigger()
      await until(async () => !(await isOpen()), 'classifier model panel closed')
    },
    items: () =>
      settings.eval<string[]>(`${ITEMS}.map((b) => b.getAttribute('data-model-item') ?? '')`),
    pick: async (providerId, modelId) => {
      await open()
      const key = `${providerId}/${modelId}`
      if (await clickItem(key)) return true
      // 没有选中时提供商组都收着：搜模型 id，命中的组全展开
      await settings.eval(`(() => {
        const input = ${PANEL}?.querySelector('input[type="text"]')
        if (!input) return false
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(modelId)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await until(
        () =>
          settings.eval<boolean>(
            `${ITEMS}.some((b) => b.getAttribute('data-model-item') === ${JSON.stringify(key)})`
          ),
        `classifier model row ${key}`
      ).catch(() => false)
      return clickItem(key)
    }
  }
}

/** 设置 → 提供商：选中那一家的详情此刻的样子 */
export interface ProviderDetailState {
  /** 详情标题（第一个 h3）的字；详情没上屏为 null */
  title: string | null
  /** 标题那一栏里「分类器」标签的个数 */
  headerTags: number
  /** 只提供分类模型的提示（`[data-classifier-only-hint]`）的字；没有为 null */
  hint: string | null
  /** 详情里每个按钮的字（trim，DOM 序；纯图标按钮是空串） */
  buttons: string[]
  /** 详情里每个 input 的 type 与 placeholder（DOM 序） */
  inputs: Array<{ type: string; placeholder: string }>
}

export interface ProviderSettingsPane {
  /** 等列表里那一行出现，点它 */
  select(id: string): Promise<void>
  /** 那一行里「分类器」标签的个数（行不在时抛） */
  rowTags(id: string): Promise<number>
  /** 那一行里第一个「分类器」标签的字与悬停提示（没有为 null） */
  rowTag(id: string): Promise<{ text: string; title: string } | null>
  /** 选中那一家的详情此刻的样子 */
  detail(): Promise<ProviderDetailState>
  /** 等详情满足条件（回最后一次读到的） */
  waitDetail(
    pred: (s: ProviderDetailState) => boolean,
    what: string,
    timeoutMs?: number
  ): Promise<ProviderDetailState>
}

/**
 * 设置窗口「提供商」页（app-shell ProviderTab）：左栏是 `[data-provider-row=<id>]` 的行，右栏是选中
 * 那一家的详情。右栏没有自己的锚点，按结构取：行的滚动列 → 左栏（220px 那一列）→ 它的下一个兄弟。
 * 详情的第一个 h3 是标题（各节的标题 h3 都排在它之后）。只提供分类模型的内置提供商（TypeSafe）在行与
 * 标题旁挂 `[data-provider-classifier-tag]`，模型管理换成 `[data-classifier-only-hint]`。
 */
export function providerSettingsPane(settings: CdpClient): ProviderSettingsPane {
  const TAG = '[data-provider-classifier-tag]'
  const rowSel = (id: string): string => `[data-provider-row=${JSON.stringify(id)}]`
  const DETAIL = `document.querySelector('[data-provider-row]')?.parentElement?.parentElement?.nextElementSibling`
  const detail = (): Promise<ProviderDetailState> =>
    settings.eval<ProviderDetailState>(`(() => {
      const root = ${DETAIL}
      const h3 = root?.querySelector('h3') ?? null
      const hint = root?.querySelector('[data-classifier-only-hint]') ?? null
      return {
        title: h3 ? (h3.textContent || '').trim() : null,
        headerTags: h3?.parentElement ? h3.parentElement.querySelectorAll(${JSON.stringify(TAG)}).length : 0,
        hint: hint ? (hint.textContent || '').trim() : null,
        buttons: [...(root?.querySelectorAll('button') ?? [])].map((b) => (b.textContent || '').trim()),
        inputs: [...(root?.querySelectorAll('input') ?? [])].map((i) => ({ type: i.type, placeholder: i.placeholder }))
      }
    })()`)
  const row = async (id: string): Promise<void> => {
    await until(
      () => settings.eval<boolean>(`!!document.querySelector(${JSON.stringify(rowSel(id))})`),
      `provider row ${id}`
    )
  }
  return {
    async select(id) {
      await row(id)
      await settings.eval(`document.querySelector(${JSON.stringify(rowSel(id))}).click()`)
    },
    async rowTags(id) {
      await row(id)
      return settings.eval<number>(
        `document.querySelector(${JSON.stringify(rowSel(id))}).querySelectorAll(${JSON.stringify(TAG)}).length`
      )
    },
    async rowTag(id) {
      await row(id)
      return settings.eval<{ text: string; title: string } | null>(`(() => {
        const tag = document.querySelector(${JSON.stringify(rowSel(id))}).querySelector(${JSON.stringify(TAG)})
        return tag ? { text: (tag.textContent || '').trim(), title: tag.getAttribute('title') || '' } : null
      })()`)
    },
    detail,
    async waitDetail(pred, what, timeoutMs = 25_000) {
      let last: ProviderDetailState | undefined
      await until(
        async () => {
          last = await detail()
          return pred(last)
        },
        `${what} (last: ${JSON.stringify(last)})`,
        timeoutMs
      )
      return last!
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 注册表笔记（bot / agent / 策略 / hook md 的笔记本会话）的正文与属性卡 —— 两个窗口共用。
//
// 作用域：点 Bots / 智能体 / 策略 / Hooks 分组的一行，主区就是那份文件的笔记本（同一时刻
// 只有它一个 .cm-content），作用域是整个 document。注册表笔记不再出现在设置窗
// （RegistryNoteView 随设置页注册表 tab 一并拆除）。
//
// 写入只走两条路，**绝不往 CodeMirror 里打字**：属性卡字段 `commitField`（真实编辑路径：失焦
// 提交 → 行级 scoped edit → 200ms 防抖自动保存落盘），或 seed.ts 的 `noteWrite`（写路径 IPC）。
//
// 「改名 / 合法性翻面时笔记没被卸载重开」请按会话 id 断（registryNoteSessions）：CM6 编辑器
// 本就按设计随外部写入重挂载（NotebookView 的 reloadNonce），DOM 侧钉不住。

/** 属性卡校验徽章的语义类（'' = 未上屏，或该类型没有校验器） */
export type FmCardStatus = 'ok' | 'warn' | 'err' | ''

/**
 * 「这条笔记本是只读的吗」的两个读数 —— 内置知识库条目与随包发布的内置档案 md 共用同一套
 * 只读笔记本，所以这两个读数也只该有一份（`knowledgePane` 与 `registryNotePane` 都摊开它）。
 *
 * ⚠️ 这里刻意不提供「模拟敲键」：本仓的 CDP 客户端只有 Runtime.evaluate（没有 Input 域），
 * 而 CodeMirror 6 不认合成的 `beforeinput` / `keydown`（实测两者都不会改文档，**可写**的
 * 笔记本也一样），所以那种助手只会造出一条两边都绿的假通道。要断「改不动」，断的是
 * `contenteditable` 这个开关本身 —— 同一个读数在可写笔记本上必须回 true（用例自带对照组），
 * 外加落盘字节不变。
 */
export interface NotebookReadOnlyProbes {
  /**
   * 笔记本编辑器可编辑吗 —— 读 `.cm-content` 的 `contenteditable`（只读时 CodeMirror 置成
   * `'false'`，此后**浏览器自己**就不把按键送进来了）。编辑器不在返回 null。
   */
  editorEditable(): Promise<boolean | null>
  /**
   * 当前笔记本有没有那张悬浮输入卡（只读笔记本没有）。判据是**编辑器之外**的 textarea ——
   * 属性卡的文本字段也是 textarea，而它是 CodeMirror 的 widget，住在 `.cm-editor` 里面，
   * 裸查 `document.querySelector('textarea')` 必然误命中。
   */
  hasInputCard(): Promise<boolean>
}

/** 上面那两个读数的实现（`scope` 是一段求值出容器元素或 document 的表达式） */
function notebookReadOnlyProbes(client: CdpClient, scope = 'document'): NotebookReadOnlyProbes {
  return {
    editorEditable: () =>
      client.eval<boolean | null>(`(() => {
        const el = ${scope}?.querySelector('.cm-content')
        return el ? el.getAttribute('contenteditable') !== 'false' : null
      })()`),

    hasInputCard: () =>
      client.eval<boolean>(
        `[...(${scope}?.querySelectorAll('textarea:not([data-other-input])') ?? [])].some((t) => !t.closest('.cm-editor'))`
      )
  }
}

export interface RegistryNotePane extends NotebookReadOnlyProbes {
  /** 等正文（.cm-content）里出现特征串 */
  waitBody(marker: string): Promise<void>
  /** 正文文本（没有笔记为空串） */
  bodyText(): Promise<string>
  /** 等属性卡上屏（只等卡片本身；校验态是异步回来的，要等它用 waitStatus） */
  waitCard(): Promise<void>
  cardBadge(): Promise<string>
  cardStatus(): Promise<FmCardStatus>
  /** 等校验徽章落到指定语义类 */
  waitStatus(status: Exclude<FmCardStatus, ''>): Promise<void>
  /** 校验横幅文本（解析器原文，逐行以换行连接）；横幅隐藏时为空串 */
  bannerText(): Promise<string>
  /** 卡片文本字段（textarea）的当前值；字段不在返回 null */
  fieldValue(key: string): Promise<string | null>
  /** 改一个文本字段：写 value + 派发 blur（卡片失焦即提交）；字段不存在或只读则抛 */
  commitField(key: string, value: string): Promise<void>
}

export function registryNotePane(client: CdpClient): RegistryNotePane {
  const ROOT = 'document'
  const FIELD = (key: string): string =>
    `${ROOT}?.querySelector('.cm-shuvix-fmcard-input[data-key=${JSON.stringify(key)}]')`

  const bodyText = (): Promise<string> =>
    client.eval<string>(`${ROOT}?.querySelector('.cm-content')?.textContent ?? ''`)
  const cardStatus = (): Promise<FmCardStatus> =>
    client.eval<FmCardStatus>(`(() => {
      const cls = ${ROOT}?.querySelector('.cm-shuvix-fmcard-status')?.className ?? ''
      return /is-(ok|warn|err)/.exec(cls)?.[1] ?? ''
    })()`)

  return {
    ...notebookReadOnlyProbes(client, ROOT),
    waitBody: async (marker) => {
      await until(
        async () => (await bodyText()).includes(marker),
        `note body shows ${JSON.stringify(marker)}`
      )
    },
    bodyText,
    waitCard: async () => {
      await until(
        () => client.eval<boolean>(`!!${ROOT}?.querySelector('.cm-shuvix-fmcard')`),
        'frontmatter card mounted'
      )
    },
    cardBadge: () =>
      client.eval<string>(
        `(${ROOT}?.querySelector('.cm-shuvix-fmcard-badge')?.textContent ?? '').trim()`
      ),
    cardStatus,
    waitStatus: async (status) => {
      await until(async () => (await cardStatus()) === status, `card status is-${status}`)
    },
    bannerText: () =>
      client.eval<string>(`(() => {
        const banner = ${ROOT}?.querySelector('.cm-shuvix-fmcard-banner')
        if (!banner || banner.hidden) return ''
        return [...banner.querySelectorAll('.cm-shuvix-fmcard-banner-line')]
          .map((n) => n.textContent ?? '')
          .join('\\n')
      })()`),
    fieldValue: (key) => client.eval<string | null>(`${FIELD(key)}?.value ?? null`),
    commitField: async (key, value) => {
      await until(() => client.eval<boolean>(`!!${FIELD(key)}`), `card field "${key}"`)
      const outcome = await client.eval<string>(`(() => {
        const input = ${FIELD(key)}
        if (!input) return 'missing'
        if (input.disabled) return 'read-only'
        input.value = ${JSON.stringify(value)}
        // 卡片在 blur 上提交（行级 scoped edit），不经 React —— 直接派发即走真实提交路径
        input.dispatchEvent(new Event('blur'))
        return 'ok'
      })()`)
      if (outcome !== 'ok') throw new Error(`card field "${key}" is ${outcome}`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// frontmatter 属性卡的**字段槽位**（可编辑宿主：笔记本注入 mountField）
//
// 卡片自有的 `.cm-shuvix-fmcard*` 钩子稳定，spec 里可直接内联；但槽位里挂的是
// 仓库既有的成熟组件（csv → ToolSelectList，select → ModelSelect），它们的 DOM
// 是**外部结构**（紧凑列表的 label/checkbox、模型面板的分组头/型号按钮、portal
// 出去的 `.picker-panel`）—— 那部分选择器一律收在这里，组件重构只修一处。
//
// 两个实测差异写进方法名/实现，spec 不必再记：
//   - 工具触发器监听 **mousedown**（卡内交互一律阻止默认以免夺走光标），
//     模型触发器监听 **click**；
//   - ToolSelectList 的勾选走 `input.click()`（React onChange 走 click 通道），
//     而这条路径**不发 mousedown**，故不会误触发弹层的「点外部关闭」
//     （那个监听是 document 捕获阶段的 mousedown）。

export interface FmCardPanelGeometry {
  /** portal 直挂 body —— 卡片盒子 overflow-hidden，absolute 弹层会被裁掉 */
  inBody: boolean
  /** 是否仍在卡片子树内（应为 false） */
  insideCard: boolean
  /** 面板矩形完整落在视口内 */
  withinViewport: boolean
  /** 面板中心点的命中元素落在面板内部（被遮挡/被裁切时为 false） */
  centerHitsPanel: boolean
  width: number
  height: number
}

export interface FmCardToolItem {
  /** 列表展示名（mcp: 条目在此显示短名） */
  name: string
  checked: boolean
}

export interface FmCardPane {
  /**
   * 等属性卡**整张就绪**（读任何槽位内容之前都先过这一关）。
   *
   * 卡片进 DOM 只是第一步：`.cm-shuvix-fmcard` 与空的 `.cm-shuvix-fmcard-slot` 是
   * CM6 widget 同步建的，槽位**里面**的选择器则由宿主用独立 React root 异步挂载
   * （`createRoot().render()` 是调度执行的，实测滞后 5~6ms）。只等卡片/槽位存在就读
   * 触发器文案，会踩进这段空窗期读到空串。`slots` 给定时顺带把槽位数当就绪条件。
   */
  waitReady(opts?: { slots?: number }): Promise<void>
  /** 字段行的触发器文案（工具：归一后的逗号串 / 模型：提供商 · 型号 或占位） */
  triggerText(key: string): Promise<string>
  /** 槽位内按钮数（模型字段：1 = 仅触发器，2 = 触发器 + 清除入口） */
  slotButtons(key: string): Promise<number>
  /** 槽位里原生下拉的候选值，按 DOM 顺序（「未设置」那一项是 ''）；槽位里没有下拉为 [] */
  selectOptions(key: string): Promise<string[]>

  /** 工具弹层：开（触发器 mousedown）并等列表拉回 */
  openTools(): Promise<void>
  toolsOpen(): Promise<boolean>
  toolsGeometry(): Promise<FmCardPanelGeometry | null>
  /** 弹层里的候选项（展示名 + 勾选态） */
  toolItems(): Promise<FmCardToolItem[]>
  /** 勾选/取消勾选一项；候选项不存在返回 false */
  clickTool(name: string): Promise<boolean>
  /** 在弹层内部按下鼠标（「点内部不关」的探针） */
  mousedownInsideTools(): Promise<void>

  /** 模型面板：开（触发器 click）并等 portal 上屏 */
  openModel(): Promise<void>
  modelOpen(): Promise<boolean>
  /** 面板里的提供商分组名（型号按钮带 pl-5，据此与分组头区分） */
  modelGroups(): Promise<string[]>
  /** 展开一个分组（默认全折叠，只有当前选中的提供商展开） */
  expandModelGroup(label: string): Promise<boolean>
  /** 点选型号；未展开/不存在返回 false */
  pickModel(modelId: string): Promise<boolean>
  /** 点槽位里的清除入口（未选态没有该按钮） */
  clearModel(): Promise<void>

  /** 全局关闭手势（弹层监听的是 document 捕获阶段） */
  pressEscape(): Promise<void>
  clickOutside(): Promise<void>
}

/** 主窗笔记本里的属性卡字段槽位（可编辑宿主） */
export function fmCardPane(main: CdpClient): FmCardPane {
  // 字段行一律按 data-key 定位 —— 标签文案是 i18n 产物，描述符顺序会随字段增删漂移
  const SLOT = (key: string): string =>
    `document.querySelector('.cm-shuvix-fmcard-row[data-key=${JSON.stringify(key)}] .cm-shuvix-fmcard-slot')`
  const TOOLS_PANEL = `document.querySelector('.cm-shuvix-fmcard-tools-panel')`
  const TOOL_LABELS = `[...document.querySelectorAll('.cm-shuvix-fmcard-tools-panel label')]`
  const MODEL_PANEL = `document.querySelector('.picker-panel')`
  const MODEL_BUTTONS = `[...document.querySelectorAll('.picker-panel button')]`

  const toolsOpen = (): Promise<boolean> => main.eval<boolean>(`${TOOLS_PANEL} !== null`)
  const modelOpen = (): Promise<boolean> => main.eval<boolean>(`${MODEL_PANEL} !== null`)

  return {
    waitReady: async ({ slots } = {}) => {
      await until(
        () =>
          main.eval<boolean>(`(() => {
            if (!document.querySelector('.cm-shuvix-fmcard')) return false
            const els = [...document.querySelectorAll('.cm-shuvix-fmcard-slot')]
            ${slots === undefined ? '' : `if (els.length !== ${slots}) return false`}
            // 槽位里有子节点 = 宿主的 React root 已挂完（空槽位读文案只会读到空串）
            return els.every((el) => el.childElementCount > 0)
          })()`),
        `frontmatter card ready${slots === undefined ? '' : ` (${slots} slots)`}`
      )
    },
    triggerText: (key) =>
      main.eval<string>(`(${SLOT(key)}?.querySelector('button')?.textContent ?? '').trim()`),
    slotButtons: (key) => main.eval<number>(`${SLOT(key)}?.querySelectorAll('button').length ?? 0`),
    selectOptions: (key) =>
      main.eval<string[]>(
        `[...(${SLOT(key)}?.querySelectorAll('select option') ?? [])].map((o) => o.value)`
      ),

    openTools: async () => {
      await main.eval(
        `${SLOT('shuvix-tools')}.querySelector('button')` +
          `.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`
      )
      // 候选项是打开后才拉的（tools.list()）——等列表落定，否则勾选会扑空
      await until(() => main.eval<number>(`${TOOL_LABELS}.length`), 'tools panel populated')
    },
    toolsOpen,
    toolsGeometry: () =>
      main.eval(`(() => {
        const p = ${TOOLS_PANEL}
        if (!p) return null
        const r = p.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return {
          inBody: p.parentElement === document.body,
          insideCard: p.closest('.cm-shuvix-fmcard') !== null,
          withinViewport:
            r.left >= 0 && r.top >= 0 &&
            r.right <= window.innerWidth && r.bottom <= window.innerHeight,
          centerHitsPanel: !!hit && p.contains(hit),
          width: r.width,
          height: r.height
        }
      })()`),
    toolItems: () =>
      main.eval(`${TOOL_LABELS}.map((l) => ({
        name: (l.querySelector('span')?.textContent ?? '').trim(),
        checked: !!l.querySelector('input')?.checked
      }))`),
    clickTool: (name) =>
      main.eval<boolean>(`(() => {
        const label = ${TOOL_LABELS}.find(
          (l) => (l.querySelector('span')?.textContent ?? '').trim() === ${JSON.stringify(name)}
        )
        if (!label) return false
        label.querySelector('input').click()
        return true
      })()`),
    mousedownInsideTools: async () => {
      await main.eval(
        `${TOOLS_PANEL}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`
      )
      await new Promise((r) => setTimeout(r, 200))
    },

    openModel: async () => {
      await main.eval(`${SLOT('shuvix-model')}.querySelector('button').click()`)
      await until(modelOpen, 'model picker panel mounted')
    },
    modelOpen,
    modelGroups: () =>
      main.eval(
        `${MODEL_BUTTONS}.filter((b) => !b.hasAttribute('data-model-item')).map((b) => b.textContent.trim())`
      ),
    expandModelGroup: (label) =>
      main.eval<boolean>(`(() => {
        const head = ${MODEL_BUTTONS}.find(
          (b) => !b.hasAttribute('data-model-item') && b.textContent.trim() === ${JSON.stringify(label)}
        )
        if (!head) return false
        head.click()
        return true
      })()`),
    pickModel: (modelId) =>
      main.eval<boolean>(`(() => {
        const item = ${MODEL_BUTTONS}.find(
          (b) => b.hasAttribute('data-model-item') && b.textContent.trim() === ${JSON.stringify(modelId)}
        )
        if (!item) return false
        item.click()
        return true
      })()`),
    clearModel: async () => {
      await main.eval(`[...${SLOT('shuvix-model')}.querySelectorAll('button')][1].click()`)
      await new Promise((r) => setTimeout(r, 200))
    },

    pressEscape: async () => {
      await main.eval(
        `document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
      )
      await new Promise((r) => setTimeout(r, 200))
    },
    clickOutside: async () => {
      await main.eval(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 属性卡上的 md 扩展元数据（md extension metadata，设计 docs/md-metadata-design.md）—— 两处界面：
//
//   1. **补缺字段行**（app-shell FrontmatterFillField）：agent 的 `shuvix-model` / `shuvix-thinking` 就在卡片
//      自己那一行上改（用户裁决 2026-10-10，没有单独的条）。只挂在**笔记本自己那份文件**的卡片上（NotebookView
//      传 ownsSessionFile；Files 面板 / [[双链]] 预览不挂）且宿主有 ChatApi.mdMeta。只读的内置档案里这一行可改、
//      写的是 ShuviX 里的补缺值；用户文件里照旧写文件。锚点：
//        - 行 = `.cm-shuvix-fmcard-row[data-key]`，控件在卡片的 `.cm-shuvix-fmcard-slot` 里；
//        - 补缺行的包裹 = 槽位里的 `.cm-shuvix-fmcard-fill`（没挂就是普通的 FrontmatterFieldPicker）；
//        - 「改的是 ShuviX 里的值」= 包裹带 title（来源说明的悬停提示；不再挂文字小标），值真来自 ShuviX
//          时包裹再带 `data-source="shuvix"`、值的文字换成 `.cm-shuvix-fmcard-sourced` 样式；「没保存上」=
//          `.cm-shuvix-fmcard-fill-error`、「未生效」= `.cm-shuvix-fmcard-fill-warning`。
//   2. **「ShuviX 设置」条**（app-shell FrontmatterMetaStrip）：现在只放内置 hook / 安全策略的停用开关。
//        - 整条 = `.cm-shuvix-fmcard-meta-strip`；开关 = `.cm-shuvix-fmcard-meta-toggle`（role=switch、
//          data-state on|off）；停用说明 = `.cm-shuvix-fmcard-meta-disabled`；告警 = `.cm-shuvix-fmcard-meta-warning`。
//
// 作用域是 document 里**第一张**卡（主区笔记本那一张；预览里的卡片排在它后面）。档位改选走原生 setter +
// 冒泡的 change（React 对 select 只听 change）；CDP 不能打字，也不能 ⌘Z。

/** 卡片上一行字段的快照（任何字段都能读；补缺相关的几项只有补缺行才可能为真） */
export interface FmFillRow {
  key: string
  /** 下拉的值（'' = 未设置）；没有下拉时取槽位里第一个按钮的文案（模型行：ModelSelect 触发器） */
  value: string
  /** 控件禁用 */
  disabled: boolean
  /** 槽位里挂的是补缺行（`.cm-shuvix-fmcard-fill`） */
  wrapped: boolean
  /** 这一行改的 / 显示的是 ShuviX 里的值（补缺行包裹带来源说明的 title —— 原先那枚文字小标的口径） */
  tagged: boolean
  /** 「没保存上」在 */
  error: boolean
  /** 「未生效」在 */
  warning: boolean
}

/** 页面上一张属性卡的概况（区分主区笔记与预览里的卡） */
export interface FmCardMetaShot {
  /** 卡片 name 字段的值（文本框）；没有为 null */
  name: string | null
  /** 卡里有「ShuviX 设置」条 */
  strip: boolean
  /** 卡里补缺行包裹（`.cm-shuvix-fmcard-fill`）的个数 */
  fillWrappers: number
  /** 卡里带来源说明（title）的补缺行个数 —— 原先「ShuviX 设置」小标的口径 */
  fillTags: number
  /** 卡里 `.cm-shuvix-fmcard-slot`（卡片字段槽位）的个数 */
  fieldSlots: number
  /** 卡片的文本 */
  text: string
}

export interface FmFillPane {
  /** 主区那张卡上这一行的快照；卡或行不在为 null */
  row(key: string): Promise<FmFillRow | null>
  /** 等这一行满足条件，回满足时的快照 */
  waitRow(key: string, pred: (row: FmFillRow) => boolean, what: string): Promise<FmFillRow>
  /** 改选主区那张卡的档位（'' = 未设置）；下拉不在或禁用则抛 */
  chooseThinking(level: string): Promise<void>
  /** 页面上全部属性卡的概况（DOM 序） */
  cards(): Promise<FmCardMetaShot[]>
}

export function fmFillPane(main: CdpClient): FmFillPane {
  const CARD = `document.querySelector('.cm-shuvix-fmcard')`
  const ROW = (key: string): string =>
    `${CARD}?.querySelector('.cm-shuvix-fmcard-row[data-key=${JSON.stringify(key)}]')`
  const row = (key: string): Promise<FmFillRow | null> =>
    main.eval<FmFillRow | null>(`(() => {
      const row = ${ROW(key)}
      const slot = row?.querySelector('.cm-shuvix-fmcard-slot')
      if (!slot) return null
      const select = slot.querySelector('select')
      const button = slot.querySelector('button')
      const control = select ?? button ?? slot.querySelector('input')
      return {
        key: ${JSON.stringify(key)},
        value: select ? select.value : (button?.textContent ?? '').trim(),
        disabled: !!control?.disabled,
        wrapped: !!slot.querySelector('.cm-shuvix-fmcard-fill'),
        tagged: !!slot.querySelector('.cm-shuvix-fmcard-fill[title]'),
        error: !!slot.querySelector('.cm-shuvix-fmcard-fill-error'),
        warning: !!slot.querySelector('.cm-shuvix-fmcard-fill-warning')
      }
    })()`)
  return {
    row,
    waitRow: async (key, pred, what) => {
      let last: FmFillRow | null = null
      await until(async () => {
        last = await row(key)
        return !!last && pred(last)
      }, `card row ${key}: ${what}`)
      return last!
    },
    chooseThinking: async (level) => {
      await until(
        () => main.eval<boolean>(`!!${ROW('shuvix-thinking')}?.querySelector('select')`),
        'thinking select mounted'
      )
      const outcome = await main.eval<string>(`(() => {
        const select = ${ROW('shuvix-thinking')}?.querySelector('select')
        if (!select) return 'missing'
        if (select.disabled) return 'disabled'
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
        setter.call(select, ${JSON.stringify(level)})
        select.dispatchEvent(new Event('change', { bubbles: true }))
        return 'ok'
      })()`)
      if (outcome !== 'ok') throw new Error(`card thinking select is ${outcome}`)
    },
    cards: () =>
      main.eval<FmCardMetaShot[]>(`[...document.querySelectorAll('.cm-shuvix-fmcard')].map((c) => ({
        name: c.querySelector('.cm-shuvix-fmcard-input[data-key="name"]')?.value ?? null,
        strip: !!c.querySelector('.cm-shuvix-fmcard-meta-strip'),
        fillWrappers: c.querySelectorAll('.cm-shuvix-fmcard-fill').length,
        fillTags: c.querySelectorAll('.cm-shuvix-fmcard-fill[title]').length,
        fieldSlots: c.querySelectorAll('.cm-shuvix-fmcard-slot').length,
        text: c.textContent ?? ''
      }))`)
  }
}

export interface MetaStripState {
  /** 开关的 data-state */
  state: 'on' | 'off'
  /** 停用说明（只在停用时有）；没有为 null */
  disabledNote: string | null
  warnings: string[]
  /** 条里的设置行（data-key，DOM 序）—— 今天恒是 ['enabled'] */
  rows: string[]
}

export interface MetaStripPane {
  /** 主区那张卡上有没有这一条 */
  present(): Promise<boolean>
  /** 等这一条上屏（get 回来之前它不渲染） */
  waitStrip(): Promise<void>
  /** 快照；不在屏为 null */
  state(): Promise<MetaStripState | null>
  /** 等开关落到某一态 */
  waitState(state: 'on' | 'off'): Promise<void>
  /** 点开关 */
  toggle(): Promise<void>
}

export function metaStripPane(main: CdpClient): MetaStripPane {
  const STRIP = `document.querySelector('.cm-shuvix-fmcard')?.querySelector('.cm-shuvix-fmcard-meta-strip')`
  const state = (): Promise<MetaStripState | null> =>
    main.eval<MetaStripState | null>(`(() => {
      const strip = ${STRIP}
      if (!strip) return null
      return {
        state: strip.querySelector('.cm-shuvix-fmcard-meta-toggle')?.getAttribute('data-state') ?? '',
        disabledNote: strip.querySelector('.cm-shuvix-fmcard-meta-disabled')?.textContent?.trim() ?? null,
        warnings: [...strip.querySelectorAll('.cm-shuvix-fmcard-meta-warning')].map((w) =>
          (w.textContent ?? '').trim()
        ),
        rows: [...strip.querySelectorAll('.cm-shuvix-fmcard-meta-row')].map((r) => r.getAttribute('data-key'))
      }
    })()`)
  return {
    present: () => main.eval<boolean>(`!!${STRIP}`),
    waitStrip: async () => {
      await until(() => main.eval<boolean>(`!!${STRIP}`), 'meta strip mounted')
    },
    state,
    waitState: async (want) => {
      await until(async () => (await state())?.state === want, `meta strip switch ${want}`)
    },
    toggle: async () => {
      await until(
        () => main.eval<boolean>(`!!${STRIP}?.querySelector('.cm-shuvix-fmcard-meta-toggle')`),
        'meta strip switch'
      )
      await main.eval(`${STRIP}.querySelector('.cm-shuvix-fmcard-meta-toggle').click()`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗侧栏「Bots」分节（ProjectSessionGroups 的 renderBotsSection，2026-10-31：bot 会话只归属 bot）。
//
// 锚点：分节标题是 `data-group="section"` 的那一行（与「项目」分节同一个 data-group），它的正文第一层是
// `[data-sidebar-section="bots"]` —— 两个分节只靠这一层分开。生效的 bot 一组 `[data-bot-group=<name>]`（组头
// `data-group="bot"`，**缺省折叠**；清单还没扫回来时先按会话里的 bot 名列出来的那几组另带
// `data-bot-group-pending`，它们没有菜单也没有「+」），组头 ⋮ 旁一颗「+」`[data-group-add]`（新对话 → 位置选择）。
// 组里的会话行是 SessionItem（`data-session-row`；行尾工作位置 `[data-session-location]`：项目名 /「项目已删除」/
// 「临时」），还没有会话时只有一行 `[data-bot-new-chat]`；触发器开的运行会话（`settings.triggerRun`）是同一列表里
// 带 `data-trigger-run` 的行（行首定时器图标）。所有组之后是同名里输掉的
// 文件行 `[data-bot-shadowed-row=<fileName>]`（划线 + 覆盖徽标）与解析不过的琥珀行
// `[data-bot-invalid-row=<fileName>]`，最后是找不到 bot 文件的那几组 `[data-bot-missing-group=<name>]`（淡显，
// 菜单只有「删除这些会话」）。归档了的 bot 连同它的会话整组不画。
//
// 「编辑 bot」= 组头菜单 `edit-bot`：打开那份文件的**笔记本会话**（隐藏项目 `__bots__`）—— 主区就是普通笔记本，
// 正文与属性卡经 `registryNotePane` 读写。生效 bot 的组头**不**随它的笔记本高亮（笔记本会话不属于这一组）；只有
// 文件行（输掉的 / 解析不过的）开着时是活动行（`bg-bg-active`）。分节一挂上就扫，之后窗口聚焦 / 分节菜单
// 「刷新」/ `bot.changed`（笔记本写入 / 新建 / 归档 / 恢复 …）重扫 —— 磁盘外写入不广播，种完 md 要 refresh。
// 菜单走与会话行同一套桩（pickFromMenu / openMenu）；位置选择也是那一份原生菜单（`where` 标题项、`project:<id>`、
// `more-projects` 子菜单、分隔、`open-folder`、`temp`）。
//
// 只认**第一个** `[data-sidebar-section="bots"]`：右侧面板的日历按天也画一份 Bots 分节，它在 DOM 里排在侧栏后面。

/** 侧栏里那份「Bots」分节的正文（第一个；日历里的那份在它后面） */
const BOTS_SECTION = `document.querySelector('[data-sidebar-section="bots"]')`
/** Bots 分节的标题行（正文的父节点的上一个兄弟 = SessionGroup section 形态的 group/header 层） */
const BOTS_SECTION_HEADER = `(${BOTS_SECTION}?.parentElement?.previousElementSibling ?? null)`

/** 同名里输掉的一行（`data-bot-shadowed-row`） */
export interface BotsShadowedRow {
  fileName: string
  /** 显示名划线 */
  struck: boolean
  /** 「已被覆盖」徽标（按三语认，同设置页的 overriddenBadge） */
  badge: boolean
  /** 行的 title 提示（说清被哪份文件压过） */
  title: string
  /**
   * 紧挨着的上一个兄弟：`group:<name>`（一个 bot 组）/ `shadowed:<fileName>`（另一份输掉的）/
   * `invalid:<fileName>`；认不出为 `other`，没有为空串 —— 文件行排在所有组之后
   */
  after: string
}

/** 文件行里的活动行（输掉的给文件名、解析不过的给文件名） */
export interface BotsActiveRow {
  shadowedRow?: string
  invalidRow?: string
}

/** bot 组里的一行会话（SessionItem） */
export interface BotSessionRowShot {
  title: string
  /** 行尾的工作位置（`data-session-location` 的文字：项目名 / 本地化的「项目已删除」「临时」）；子会话行没有 → '' */
  location: string
  /** 活动行（bg-bg-active） */
  active: boolean
  /** 子会话行（`data-sub`） */
  sub: boolean
}

export interface BotsPane {
  /** 分节标题的标签（不含「实验」小标签） */
  sectionLabel(): Promise<string>
  /** 「实验」小标签相对标签的位置（px）：竖直中心差、左缘距标签右缘的间距；不在 → null */
  sectionTagLayout(): Promise<{ centerDelta: number; gap: number } | null>
  /** 侧栏里 Bots 分节的个数（只该有一个；日历那份不在主窗侧栏的 DOM 前面，但这里数的是全部） */
  sectionCount(): Promise<number>
  /**
   * 等分节扫描回来：有一个生效的组 / 一行文件行 / 空态 / 一个找不到文件的组（扫描之前按会话列出的 pending 组不算）
   */
  waitScanned(): Promise<void>
  /** 生效 bot 的组（DOM 序 = 按显示名排序；不含 pending 与找不到文件的组） */
  groups(): Promise<string[]>
  /** 等某个组出现（清单重扫是异步的） */
  waitGroup(name: string): Promise<void>
  /** 等某个组消失（调用前该组须已在屏，否则秒过） */
  waitGroupGone(name: string): Promise<void>
  /** 组头上的显示名；组不在 → '' */
  groupLabel(name: string): Promise<string>
  /** 组展开着（AnimatedCollapse 的 gridTemplateRows）；组不在 → false */
  groupExpanded(name: string): Promise<boolean>
  /** 把组设成指定展开态并等它落定（幂等） */
  setGroupExpanded(name: string, open: boolean): Promise<void>
  /** 组里的会话行（DOM 序，含子会话行与定时运行的会话）。组不在 → [] */
  groupSessions(name: string): Promise<BotSessionRowShot[]>
  /** 组里触发器开的运行会话的标题（`data-trigger-run`，行首定时器图标；DOM 序）。组不在 → [] */
  triggerRunTitles(name: string): Promise<string[]>
  /** 组里那一行「新对话」（还没有会话的 bot 才有）在不在 */
  newChatRow(name: string): Promise<boolean>
  /** 找不到 bot 文件的那几组（DOM 序） */
  missingGroups(): Promise<string[]>
  /** 找不到 bot 文件的那一组里的会话行（同 groupSessions 的口径） */
  missingGroupSessions(name: string): Promise<BotSessionRowShot[]>
  /**
   * 开位置选择并选中一项（`pick` = null 即取消，只看菜单内容）：**先钉选择再点**组头的「+」（`via: 'add'`，缺省）或
   * 组里那一行「新对话」（`via: 'new-chat-row'`）。回桩记下的原始 items（含分隔与子菜单）—— 选中项在不在菜单里由
   * 调用方断（位置选择里的项目 id 是会话之外的数据，这里不替调用方核对）
   */
  openPicker(
    name: string,
    pick: string | null,
    via?: 'add' | 'new-chat-row'
  ): Promise<MenuItemShot[]>
  /**
   * 走组头 ⋮ →「新对话」（`new-bot-chat`）→ 第二层弹出的位置选择里选 `pick`（null = 取消）。一次点击弹两层菜单，
   * 单个 `__E2E_MENU_PICK` 只够第一层，这里用桩的 `__E2E_MENU_PICKS` 队列（见 bootstrap.cjs）。回两层各自的 items
   */
  pickerViaMenu(
    name: string,
    pick: string | null
  ): Promise<{ menu: MenuItemShot[]; picker: MenuItemShot[] }>
  /** 组头菜单的动作 id（开一次 ⋮、不选任何项，分隔符滤掉）；组或 ⋮ 不在 → null */
  groupMenuIds(name: string): Promise<string[] | null>
  /** 组头 ⋮ 与右键组头弹的原始 items（`via` 同 sidebarPane）；组不在 → null */
  groupMenuShots(name: string, via?: MenuVia): Promise<MenuItemShot[] | null>
  /** 开组头 ⋮ 并选中一项（自带「该项真的在菜单里」的核对）。`new-bot-chat` 会再弹一层，走 pickerViaMenu */
  pickGroupMenu(name: string, actionId: 'archive-bot'): Promise<void>
  /** 展开 bot 组（若收起）并点组内的 bot 文件条目打开它的笔记本 */
  openBotFile(name: string): Promise<void>
  /** 找不到文件那一组的组头菜单动作 id；不在 → null */
  missingGroupMenuIds(name: string): Promise<string[] | null>
  /** 开找不到文件那一组的组头 ⋮ 并选中一项（确认框由宿主弹，调用方用 confirmPane 答） */
  pickMissingGroupMenu(name: string, actionId: 'delete-sessions'): Promise<void>
  /** 同名里输掉的行（DOM 序） */
  shadowedRows(): Promise<BotsShadowedRow[]>
  /** 非法文件行（琥珀）的文件名 */
  invalidRows(): Promise<string[]>
  /** 点一行输掉的文件并等它成为活动行 */
  selectShadowedRow(fileName: string): Promise<void>
  /** 点一行解析不过的文件并等它成为活动行 */
  selectInvalidRow(fileName: string): Promise<void>
  /** 文件行里的活动行；活动会话不是它们任何一份的笔记本时为 null */
  activeFileRow(): Promise<BotsActiveRow | null>
  /** 开同名里输掉那一行的 ⋮ 并选中一项（它只能按文件名删） */
  pickShadowedRowMenu(fileName: string, actionId: 'delete-bot-file'): Promise<void>
  /** 开非法文件行的 ⋮ 并选中一项（同上） */
  pickInvalidRowMenu(fileName: string, actionId: 'delete-bot-file'): Promise<void>
  /** 同名里输掉那一行的菜单动作 id */
  shadowedRowMenuIds(fileName: string): Promise<string[] | null>
  /** 分节标题菜单的动作 id；不在 → null */
  sectionMenuIds(): Promise<string[] | null>
  /** 分节菜单「新建 bot」—— 只触发；新文件落盘与笔记打开由调用方 until */
  newBot(): Promise<void>
  /** 分节菜单「刷新」—— 磁盘外改动不广播 bot.changed，需手动重扫 */
  refresh(): Promise<void>
}

export function botsPane(main: CdpClient): BotsPane {
  return inSessionsView(main, rawBotsPane(main))
}

function rawBotsPane(main: CdpClient): BotsPane {
  const HEADER = (name: string): string => BOT_GROUP_HEADER(name)
  const MISSING = (name: string): string =>
    `[...(${BOTS_SECTION}?.querySelectorAll('[data-bot-missing-group]') ?? [])].find((g) => g.getAttribute('data-bot-missing-group') === ${JSON.stringify(name)})`
  const MISSING_HEADER = (name: string): string =>
    `(${MISSING(name)}?.querySelector('div[class*="group/header"][data-group="bot"]') ?? undefined)`
  /** 组正文 = 组头的下一个兄弟（AnimatedCollapse 的 grid 层） */
  const BODY = (header: string): string => `${header}?.nextElementSibling`
  const TOGGLE = (header: string): string =>
    `[...(${header}?.querySelectorAll(':scope > button') ?? [])].find((b) => b.querySelector(':scope > span.truncate'))`
  const SHADOWED_ROWS = `[...(${BOTS_SECTION}?.querySelectorAll('[data-bot-shadowed-row]') ?? [])]`
  const INVALID_ROWS = `[...(${BOTS_SECTION}?.querySelectorAll('[data-bot-invalid-row]') ?? [])]`
  const SHADOWED_ROW = (fileName: string): string =>
    `${SHADOWED_ROWS}.find((r) => r.getAttribute('data-bot-shadowed-row') === ${JSON.stringify(fileName)})`
  const INVALID_ROW = (fileName: string): string =>
    `${INVALID_ROWS}.find((r) => r.getAttribute('data-bot-invalid-row') === ${JSON.stringify(fileName)})`
  const ACTIVE = (list: string): string =>
    `${list}.find((r) => r.className.includes('bg-bg-active'))`
  /** 一行会话的快照（页内函数源码） */
  const ROW_SHOT = `((r) => ({
    title: (r.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim(),
    location: (r.querySelector('[data-session-location]')?.textContent ?? '').trim(),
    active: r.className.includes('bg-bg-active'),
    sub: r.hasAttribute('data-sub')
  }))`
  /** 组正文里的会话行（先把「查看更多」都点开） */
  const ROWS_IN = (header: string): string => `(() => {
    const body = ${BODY(header)}
    if (!body) return []
    for (const more of body.querySelectorAll('[data-view-more]')) more.click()
    return [...body.querySelectorAll('[data-session-row]')].map(${ROW_SHOT})
  })()`

  const groupExpanded = (name: string): Promise<boolean> =>
    main.eval<boolean>(`(${BODY(HEADER(name))})?.style.gridTemplateRows === '1fr'`)

  /** 点一行并等它成为活动行（打开笔记是异步的：openNote → 重拉会话列表 → 选中） */
  const clickUntilActive = async (scope: string, what: string): Promise<void> => {
    await until(() => main.eval<boolean>(`!!(${scope})`), what)
    await main.eval(`(${scope}).click()`)
    await until(
      () => main.eval<boolean>(`((${scope})?.className ?? '').includes('bg-bg-active')`),
      `${what} active`
    )
  }

  /** 开某处的 ⋮（不选任何项 = 取消）并回菜单里的动作 id */
  const menuIds = async (scope: string, what: string): Promise<string[] | null> => {
    await until(() => main.eval<boolean>(`!!(${scope})`), what)
    const items = await openMenu(main, scope, 'menu-button')
    return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
  }

  const waitGroupHeader = (name: string): Promise<unknown> =>
    until(() => main.eval<boolean>(`!!${HEADER(name)}`), `bot group "${name}"`)

  return {
    sectionLabel: () =>
      main.eval<string>(
        `(${BOTS_SECTION_HEADER}?.querySelector('span.truncate')?.firstChild?.textContent ?? '').trim()`
      ),

    sectionTagLayout: () =>
      main.eval<{ centerDelta: number; gap: number } | null>(`(() => {
        const header = ${BOTS_SECTION_HEADER}
        const tag = header?.querySelector('[data-experimental]')
        const label = header?.querySelector('span.truncate')
        if (!tag || !label) return null
        const t = tag.getBoundingClientRect()
        const l = label.getBoundingClientRect()
        return { centerDelta: t.top + t.height / 2 - (l.top + l.height / 2), gap: t.left - l.right }
      })()`),

    sectionCount: () =>
      main.eval<number>(`document.querySelectorAll('[data-sidebar-section="bots"]').length`),

    waitScanned: async () => {
      await until(
        () =>
          main.eval<boolean>(
            `!!${BOTS_SECTION}?.querySelector('[data-bot-group]:not([data-bot-group-pending]), [data-bot-invalid-row], [data-bots-empty], [data-bot-missing-group]')`
          ),
        'bots section scanned'
      )
    },

    groups: () =>
      main.eval<string[]>(
        `[...(${BOTS_SECTION}?.querySelectorAll('[data-bot-group]:not([data-bot-group-pending])') ?? [])].map((g) => g.getAttribute('data-bot-group') ?? '')`
      ),

    waitGroup: async (name) => {
      await waitGroupHeader(name)
    },

    waitGroupGone: async (name) => {
      await until(() => main.eval<boolean>(`!${HEADER(name)}`), `bot group "${name}" gone`)
    },

    groupLabel: (name) =>
      main.eval<string>(
        `((${TOGGLE(HEADER(name))})?.querySelector(':scope > span.truncate')?.textContent ?? '').trim()`
      ),

    groupExpanded,

    setGroupExpanded: async (name, open) => {
      await waitGroupHeader(name)
      if ((await groupExpanded(name)) === open) return
      await main.eval(`(${TOGGLE(HEADER(name))}).click()`)
      await until(
        async () => (await groupExpanded(name)) === open,
        `bot group "${name}" ${open ? 'expanded' : 'collapsed'}`
      )
      // 内联样式已落定，高度过渡（150ms）还在走 —— 等它走完再往下
      await sleep(200)
    },

    groupSessions: (name) => main.eval<BotSessionRowShot[]>(ROWS_IN(HEADER(name))),

    triggerRunTitles: (name) =>
      main.eval<string[]>(
        `[...(${BODY(HEADER(name))}?.querySelectorAll('[data-session-row][data-trigger-run]') ?? [])].map(
          (r) => (r.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim()
        )`
      ),

    newChatRow: (name) =>
      main.eval<boolean>(`!!${BODY(HEADER(name))}?.querySelector('[data-bot-new-chat]')`),

    missingGroups: () =>
      main.eval<string[]>(
        `[...(${BOTS_SECTION}?.querySelectorAll('[data-bot-missing-group]') ?? [])].map((g) => g.getAttribute('data-bot-missing-group') ?? '')`
      ),

    missingGroupSessions: (name) => main.eval<BotSessionRowShot[]>(ROWS_IN(MISSING_HEADER(name))),

    openPicker: async (name, pick, via = 'add') => {
      await waitGroupHeader(name)
      const target =
        via === 'add'
          ? `${HEADER(name)}?.querySelector('[data-group-add]')`
          : `${BODY(HEADER(name))}?.querySelector('[data-bot-new-chat]')`
      await until(() => main.eval<boolean>(`!!${target}`), `"${name}" ${via} button`)
      await armMenu(main, pick)
      await main.eval(`${target}.click()`)
      return lastMenuItems(main)
    },

    pickerViaMenu: async (name, pick) => {
      await waitGroupHeader(name)
      await until(() => main.eval<boolean>(`!!${MENU_BTN(HEADER(name))}`), `"${name}" group ⋮`)
      await main.eval(`(() => {
        window.__E2E_MENU_PICK = null
        window.__E2E_MENU_ITEMS = null
        window.__E2E_MENU_LOG = []
        window.__E2E_MENU_PICKS = ['new-bot-chat', ${JSON.stringify(pick)}]
        return true
      })()`)
      try {
        await main.eval(`${MENU_BTN(HEADER(name))}.click()`)
        const log = await until(async () => {
          const got = await main.eval<MenuItemShot[][] | null>(`window.__E2E_MENU_LOG ?? null`)
          return got && got.length >= 2 ? got : null
        }, `"${name}" group menu and then the location picker`)
        return { menu: log[0], picker: log[1] }
      } finally {
        await main.eval(`(() => {
          window.__E2E_MENU_PICKS = null
          window.__E2E_MENU_LOG = null
          return true
        })()`)
      }
    },

    groupMenuIds: (name) => menuIds(HEADER(name), `bot group "${name}"`),

    groupMenuShots: async (name, via = 'menu-button') => {
      await waitGroupHeader(name)
      return openMenu(main, HEADER(name), via)
    },

    pickGroupMenu: async (name, actionId) => {
      await waitGroupHeader(name)
      await pickFromMenu(main, HEADER(name), actionId, `bot group "${name}"`)
    },

    openBotFile: async (name) => {
      await waitGroupHeader(name)
      if (!(await groupExpanded(name))) {
        await main.eval(`(${TOGGLE(HEADER(name))}).click()`)
        await until(() => groupExpanded(name), `bot group "${name}" expanded`)
        await sleep(200)
      }
      const target = `${BODY(HEADER(name))}?.querySelector('[data-bot-file]')`
      await until(() => main.eval<boolean>(`!!${target}`), `"${name}" bot file row`)
      await main.eval(`${target}.click()`)
    },

    missingGroupMenuIds: (name) => menuIds(MISSING_HEADER(name), `missing bot group "${name}"`),

    pickMissingGroupMenu: async (name, actionId) => {
      await until(
        () => main.eval<boolean>(`!!${MISSING_HEADER(name)}`),
        `missing bot group "${name}"`
      )
      await pickFromMenu(main, MISSING_HEADER(name), actionId, `missing bot group "${name}"`)
    },

    shadowedRows: () =>
      main.eval<BotsShadowedRow[]>(`${SHADOWED_ROWS}.map((r) => {
        const prev = r.previousElementSibling
        const after = !prev
          ? ''
          : prev.hasAttribute('data-bot-group')
            ? 'group:' + prev.getAttribute('data-bot-group')
            : prev.hasAttribute('data-bot-shadowed-row')
              ? 'shadowed:' + prev.getAttribute('data-bot-shadowed-row')
              : prev.hasAttribute('data-bot-invalid-row')
                ? 'invalid:' + prev.getAttribute('data-bot-invalid-row')
                : 'other'
        return {
          fileName: r.getAttribute('data-bot-shadowed-row') ?? '',
          struck: !!r.querySelector('.line-through'),
          badge: [...r.querySelectorAll('span')].some((s) => /覆盖|Overridden|上書き/.test(s.textContent ?? '')),
          title: r.getAttribute('title') ?? '',
          after
        }
      })`),

    invalidRows: () =>
      main.eval<string[]>(`${INVALID_ROWS}.map((r) => r.getAttribute('data-bot-invalid-row'))`),

    selectShadowedRow: (fileName) =>
      clickUntilActive(SHADOWED_ROW(fileName), `shadowed bot row "${fileName}"`),

    selectInvalidRow: (fileName) =>
      clickUntilActive(INVALID_ROW(fileName), `invalid bot row "${fileName}"`),

    activeFileRow: () =>
      main.eval<BotsActiveRow | null>(`(() => {
        const shadowed = ${ACTIVE(SHADOWED_ROWS)}
        if (shadowed) return { shadowedRow: shadowed.getAttribute('data-bot-shadowed-row') }
        const invalid = ${ACTIVE(INVALID_ROWS)}
        if (invalid) return { invalidRow: invalid.getAttribute('data-bot-invalid-row') }
        return null
      })()`),

    pickShadowedRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`!!(${SHADOWED_ROW(fileName)})`),
        `shadowed bot row "${fileName}"`
      )
      await pickFromMenu(main, SHADOWED_ROW(fileName), actionId, `shadowed bot row "${fileName}"`)
    },

    pickInvalidRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`!!(${INVALID_ROW(fileName)})`),
        `invalid bot row "${fileName}"`
      )
      await pickFromMenu(main, INVALID_ROW(fileName), actionId, `invalid bot row "${fileName}"`)
    },

    shadowedRowMenuIds: (fileName) =>
      menuIds(SHADOWED_ROW(fileName), `shadowed bot row "${fileName}"`),

    sectionMenuIds: () => menuIds(BOTS_SECTION_HEADER, 'bots section header'),

    newBot: () => pickFromMenu(main, BOTS_SECTION_HEADER, 'new-bot', 'bots section header'),

    refresh: async () => {
      await pickFromMenu(main, BOTS_SECTION_HEADER, 'refresh', 'bots section header')
      await sleep(200)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗侧栏「智能体」分组（AgentGroup）—— 原设置页那个「智能体」tab 搬到前台之后的面。
//
// 锚点：分组头按 `data-group="agents"`（SessionGroup 的 group/header 层）认；内置行按
// `data-agent-builtin-row=<name>`（它没有文件，身份只能是 name），用户档案行按
// `data-agent-row=<fileName>`（名字随编辑在变、文件名不变），解析不过的琥珀行按
// `data-agent-invalid-row=<fileName>`；同名里不生效的那份（被覆盖的内置 / 输掉的用户文件）
// 另带 `data-agent-overridden`（划线 + 「已覆盖」徽标）。
//
// 点用户行 / 非法行打开的是那份文件的**笔记本会话**（隐藏项目 `__agents__`）—— 主区就是普通
// 笔记本，正文与属性卡经 `registryNotePane(main)` 读写，活动行 = 活动会话正是这份文件的笔记本。
// 内置行走的是**同一条路**：它的 md 随包发布在应用包里（运行时读的就是它），点行开的是那份文件的
// **只读**笔记本（载体项目 `__agents_builtin__`）。所以这里没有任何「预览框」的读数 —— 正文与
// 属性卡照样经 `registryNotePane(main)`，只读那一半经它的 `hasInputCard()` / `editorEditable()`。
// 分组是**懒扫**的：首次展开才扫，之后展开 / 窗口聚焦 /
// 组头菜单「刷新」/ `agent.changed` 事件（经宿主落盘的写入）重扫 —— 磁盘外写入不广播，
// 种完 md 要 refresh。菜单走与会话行同一套桩（pickFromMenu / openMenu）。
//
// ⚠️ 组头菜单的 `open-folder` **只许做存在性断言，绝不点**：它开的是 OS 文件管理器，e2e 关不掉。

/** 内置档案的一行（随包发布、没有文件） */
export interface AgentsBuiltinRow {
  name: string
  /** 显示名（本地化） */
  label: string
  /** 被同名用户档案压过：划线 */
  struck: boolean
  /** 「已覆盖」徽标（按三语认，同 Bots 组的口径） */
  badge: boolean
  /** 行首的锁 —— 内置恒有（生效与否都只能看），用户档案行首是空格 */
  locked: boolean
  /** 行的 title 提示（未被覆盖时是档案描述，被覆盖时说清「有个同名的自定义档案」） */
  title: string
}

/** 用户档案的一行 */
export interface AgentsUserRow {
  fileName: string
  label: string
  /** 同名里输掉了：划线 */
  struck: boolean
  badge: boolean
  /** 行首的锁（用户档案**不该**有：它可编辑，锁是内置的标记） */
  locked: boolean
  /** 行的 title 提示（输掉的那份说清被谁压过） */
  title: string
}

/** 分组里的活动行：用户档案与琥珀行给文件名，内置行给 name（它的身份就是 name） */
export interface AgentsActiveRow {
  row?: string
  invalidRow?: string
  builtinRow?: string
}

export interface AgentsSidebarPane {
  /** 组头显示的分组标签 */
  label(): Promise<string>
  /** 侧栏里 `data-group="agents"` 的组头个数（分组只该有一个） */
  headerCount(): Promise<number>
  /** 展开分组并等首次扫描落定 */
  expand(): Promise<void>
  builtinRows(): Promise<AgentsBuiltinRow[]>
  userRows(): Promise<AgentsUserRow[]>
  /** 非法文件行（琥珀）的文件名 */
  invalidRows(): Promise<string[]>
  /** 点一行用户档案并等它成为活动行（= 这份文件的笔记本成了活动会话） */
  selectUserRow(fileName: string): Promise<void>
  /** 点一行解析不过的文件并等它成为活动行 */
  selectInvalidRow(fileName: string): Promise<void>
  /** 当前活动行；活动会话不是任何档案文件的笔记本时为 null */
  activeRow(): Promise<AgentsActiveRow | null>
  /** 内置行的菜单项（开一次 ⋮、不选任何项）—— 要断 enabled，故回完整 items */
  builtinRowMenu(name: string): Promise<MenuItemShot[] | null>
  /** 开内置行的 ⋮ 并选中一项（自带「该项真的在菜单里」的核对） */
  pickBuiltinRowMenu(name: string, actionId: 'create-override'): Promise<void>
  /** 用户档案行菜单里的动作 id（生效的那份按名删、输掉的那份按文件名删） */
  userRowMenuIds(fileName: string): Promise<string[] | null>
  pickUserRowMenu(fileName: string, actionId: 'delete-agent' | 'delete-agent-file'): Promise<void>
  pickInvalidRowMenu(fileName: string, actionId: 'delete-agent-file'): Promise<void>
  /** 组头菜单里的动作 id（开一次 ⋮、不选任何项） */
  groupMenuIds(): Promise<string[] | null>
  /** 组头菜单「新建智能体」—— 只触发；新文件落盘与笔记打开由调用方 until */
  newAgent(): Promise<void>
  /** 组头菜单「刷新」—— 磁盘外改动不广播 agent.changed，需手动重扫 */
  refresh(): Promise<void>
  /** 点一行内置档案并等它成为活动行（= 随包那份 md 的只读笔记本成了活动会话） */
  openBuiltin(name: string): Promise<void>
}

export function agentsSidebarPane(main: CdpClient): AgentsSidebarPane {
  return inSidebarView(main, rawAgentsSidebarPane(main), () => 'library')
}

function rawAgentsSidebarPane(main: CdpClient): AgentsSidebarPane {
  const HEADER_SEL = `div[class*="group/header"][data-group="agents"]`
  const HEADER = `document.querySelector('${HEADER_SEL}')`
  const TOGGLE = `[...(${HEADER}?.querySelectorAll(':scope > button') ?? [])].find((b) => b.querySelector('span.truncate'))`
  const COLLAPSE = `${HEADER}?.nextElementSibling`
  const BODY = `${COLLAPSE}?.firstElementChild?.firstElementChild`
  const BUILTIN_ROWS = `[...document.querySelectorAll('[data-agent-builtin-row]')]`
  const USER_ROWS = `[...document.querySelectorAll('[data-agent-row]')]`
  const INVALID_ROWS = `[...document.querySelectorAll('[data-agent-invalid-row]')]`
  const BUILTIN_ROW = (name: string): string =>
    `document.querySelector('[data-agent-builtin-row=${JSON.stringify(name)}]')`
  const USER_ROW = (fileName: string): string =>
    `document.querySelector('[data-agent-row=${JSON.stringify(fileName)}]')`
  const INVALID_ROW = (fileName: string): string =>
    `document.querySelector('[data-agent-invalid-row=${JSON.stringify(fileName)}]')`
  const ACTIVE = (list: string): string =>
    `${list}.find((r) => r.className.includes('bg-bg-active'))`
  /** 行的标签与徽标读法（三种行同构：span.truncate 是标签，划线在它身上） */
  const rowShot = (extra: string): string => `({
    label: (r.querySelector('span.truncate')?.textContent ?? '').trim(),
    struck: !!r.querySelector('.line-through'),
    badge: [...r.querySelectorAll('span')].some((s) => /覆盖|Overridden|上書き/.test(s.textContent ?? '')),
    ${extra}
  })`

  /** 点一行并等它成为活动行（打开笔记是异步的：openNote → 重拉会话列表 → 选中） */
  const clickUntilActive = async (scope: string, what: string): Promise<void> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    await main.eval(`${scope}.click()`)
    await until(
      () => main.eval<boolean>(`(${scope}?.className ?? '').includes('bg-bg-active')`),
      `${what} active`
    )
  }

  /** 开某一行的 ⋮（不选任何项 = 取消）并回菜单里的动作 id */
  const menuIds = async (scope: string, what: string): Promise<string[] | null> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    const items = await openMenu(main, scope, 'menu-button')
    return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
  }

  return {
    label: () =>
      main.eval<string>(`(${HEADER}?.querySelector('span.truncate')?.textContent ?? '').trim()`),

    headerCount: () => main.eval<number>(`document.querySelectorAll('${HEADER_SEL}').length`),

    expand: async () => {
      await until(() => main.eval<boolean>(`${HEADER} !== null`), 'agents group header')
      const open = await main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '1fr'`)
      if (!open) await main.eval(`(${TOGGLE})?.click()`)
      // 扫描是懒的：展开才发第一次请求，正文有内容才算落定（内置档案恒非空）
      await until(
        () => main.eval<boolean>(`(${BODY}?.childElementCount ?? 0) > 0`),
        'agents group scanned'
      )
    },

    builtinRows: () =>
      main.eval<AgentsBuiltinRow[]>(
        `${BUILTIN_ROWS}.map((r) => ${rowShot(`name: r.getAttribute('data-agent-builtin-row') ?? '',
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    userRows: () =>
      main.eval<AgentsUserRow[]>(
        `${USER_ROWS}.map((r) => ${rowShot(`fileName: r.getAttribute('data-agent-row') ?? '',
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    invalidRows: () =>
      main.eval<string[]>(`${INVALID_ROWS}.map((r) => r.getAttribute('data-agent-invalid-row'))`),

    selectUserRow: (fileName) => clickUntilActive(USER_ROW(fileName), `agent row "${fileName}"`),

    selectInvalidRow: (fileName) =>
      clickUntilActive(INVALID_ROW(fileName), `invalid agent row "${fileName}"`),

    activeRow: () =>
      main.eval<AgentsActiveRow | null>(`(() => {
        const row = ${ACTIVE(USER_ROWS)}
        if (row) return { row: row.getAttribute('data-agent-row') }
        const invalid = ${ACTIVE(INVALID_ROWS)}
        if (invalid) return { invalidRow: invalid.getAttribute('data-agent-invalid-row') }
        // 内置行也会成为活动行（它的 md 同样开笔记本，只是只读）—— 少了这一段，
        // 「开着内置笔记时活动行是谁」只能答 null，与「谁都没选中」分不开
        const builtin = ${ACTIVE(BUILTIN_ROWS)}
        if (builtin) return { builtinRow: builtin.getAttribute('data-agent-builtin-row') }
        return null
      })()`),

    builtinRowMenu: async (name) => {
      await until(
        () => main.eval<boolean>(`${BUILTIN_ROW(name)} !== null`),
        `builtin row "${name}"`
      )
      return openMenu(main, BUILTIN_ROW(name), 'menu-button')
    },

    pickBuiltinRowMenu: async (name, actionId) => {
      await until(
        () => main.eval<boolean>(`${BUILTIN_ROW(name)} !== null`),
        `builtin row "${name}"`
      )
      await pickFromMenu(main, BUILTIN_ROW(name), actionId, `builtin agent row "${name}"`)
    },

    userRowMenuIds: (fileName) => menuIds(USER_ROW(fileName), `agent row "${fileName}"`),

    pickUserRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`${USER_ROW(fileName)} !== null`),
        `agent row "${fileName}"`
      )
      await pickFromMenu(main, USER_ROW(fileName), actionId, `agent row "${fileName}"`)
    },

    pickInvalidRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`${INVALID_ROW(fileName)} !== null`),
        `invalid agent row "${fileName}"`
      )
      await pickFromMenu(main, INVALID_ROW(fileName), actionId, `invalid agent row "${fileName}"`)
    },

    groupMenuIds: async () => {
      const items = await openMenu(main, HEADER, 'menu-button')
      return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
    },

    newAgent: () => pickFromMenu(main, HEADER, 'new-agent', 'agents group header'),

    refresh: async () => {
      await pickFromMenu(main, HEADER, 'refresh', 'agents group header')
      await sleep(200)
    },

    // 与点用户行同一条路（openBuiltinNote → 重拉会话列表 → 选中），只是开出来的笔记是只读的。
    // **不等正文**：切换后先 note.waitBody(...)
    openBuiltin: (name) => clickUntilActive(BUILTIN_ROW(name), `builtin agent row "${name}"`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗侧栏「安全策略」分组（PolicyGroup）—— 与 agentsSidebarPane 同形面。
//
// 锚点：分组头按 `data-group="policies"`（SessionGroup 的 group/header 层）认；内置行按
// `data-policy-builtin-row=<name>`（身份是 name），用户策略行按 `data-policy-row=<fileName>`
// （名字随编辑在变、文件名不变），解析不过的琥珀行按 `data-policy-invalid-row=<fileName>`；
// 同名里不生效的那份（被覆盖的内置 / 输掉的用户文件）另带 `data-policy-overridden`
// （划线 + 「已覆盖」徽标）。
//
// 点用户行 / 非法行打开的是那份文件的**笔记本会话**（隐藏项目 `__policies__`）—— 主区就是普通
// 笔记本，正文与属性卡经 `registryNotePane(main)` 读写，活动行 = 活动会话正是这份文件的笔记本。
// 内置行走的是同一条路：它的 md 随包发布在应用包里（运行时读的就是它），点行开的是那份文件的
// **只读**笔记本（载体项目 `__policies_builtin__`）—— 只读那一半经 `registryNotePane(main)`
// 的 `hasInputCard()` / `editorEditable()` 断言。
// 分组是**懒扫**的：首次展开才扫，之后展开 / 窗口聚焦 / 组头菜单「刷新」/ `policy.changed`
// 事件（经宿主落盘的写入，300ms 合并广播）重扫 —— 磁盘外写入不广播，种完 md 要 refresh。
// 菜单走与会话行同一套桩（pickFromMenu / openMenu）。
//
// ⚠️ 组头菜单的 `open-folder` **只许做存在性断言，绝不点**：它开的是 OS 文件管理器，e2e 关不掉。

/** 内置策略的一行（随包发布、运行时按语言挑中的那份 md） */
export interface PoliciesBuiltinRow {
  name: string
  /** 显示名（本地化） */
  label: string
  /** 被同名用户策略压过：划线 */
  struck: boolean
  /** 「已覆盖」徽标（按三语认，同 Bots / 智能体组的口径） */
  badge: boolean
  /** 停用了（内置的停用开关；沿用内置 id 的覆盖副本一并算）：行上的 data 属性 */
  disabled: boolean
  /** 「已停用」徽标（停用且没被覆盖才挂 —— 被覆盖的那份已经划线、挂着「已覆盖」） */
  disabledBadge: boolean
  /** 行首的锁 —— 内置恒有（生效与否都只能看）；用户策略行首留空 */
  locked: boolean
  /** 行的 title 提示（未被覆盖时是策略描述，被覆盖时说清「有个同名的自定义策略」） */
  title: string
}

/** 用户策略的一行 */
export interface PoliciesUserRow {
  fileName: string
  label: string
  /** 同名里输掉了：划线 */
  struck: boolean
  badge: boolean
  /** 停用了（内置的停用开关；沿用内置 id 的覆盖副本一并算）：行上的 data 属性 */
  disabled: boolean
  /** 「已停用」徽标（停用且没被覆盖才挂 —— 被覆盖的那份已经划线、挂着「已覆盖」） */
  disabledBadge: boolean
  /** 行首的锁（用户策略**不该**有：它可编辑，锁是内置的标记） */
  locked: boolean
  /** 行的 title 提示（输掉的那份说清被谁压过） */
  title: string
}

/** 解析不过的琥珀行（身份是文件名 —— 它解析不出 name） */
export interface PoliciesInvalidRow {
  fileName: string
  /** 行上显示的字 = 文件名（font-mono） */
  label: string
  /** 文件名是 font-mono 排的（与用户策略行的正文字体区分开） */
  mono: boolean
  /** 行的 title 提示 = 解析器的人读拒绝理由 */
  title: string
  /** 琥珀行没有锁 / 划线 / 徽标 —— 留这三个读数是为了能断「没有」 */
  locked: boolean
  struck: boolean
  badge: boolean
}

/** 分组里的活动行：用户策略与琥珀行给文件名，内置行给 name（它的身份就是 name） */
export interface PoliciesActiveRow {
  row?: string
  invalidRow?: string
  builtinRow?: string
}

export interface PoliciesSidebarPane {
  /** 组头显示的分组标签 */
  label(): Promise<string>
  /** 侧栏里 `data-group="policies"` 的组头个数（分组只该有一个） */
  headerCount(): Promise<number>
  /**
   * 分组正文的子节点数 —— **懒扫**的判据：首次展开前 scanned 为 null，正文一个子节点都不渲染。
   * 扫过之后折叠只是收高度（AnimatedCollapse），行仍在 DOM 里，此读数不再归零。
   */
  bodyChildCount(): Promise<number>
  /** 组头高亮（活动会话是某份策略 md 的笔记本时 SessionGroup 的 active 分支） */
  headerActive(): Promise<boolean>
  /** 展开分组并等首次扫描落定（内置策略恒非空，正文有内容即落定） */
  expand(): Promise<void>
  /** 折叠分组（幂等）—— 再展开会触发一次重扫 */
  collapse(): Promise<void>
  builtinRows(): Promise<PoliciesBuiltinRow[]>
  userRows(): Promise<PoliciesUserRow[]>
  /** 非法文件行（琥珀）的快照（DOM 序） */
  invalidRows(): Promise<PoliciesInvalidRow[]>
  /** 点一行用户策略并等它成为活动行（= 这份文件的笔记本成了活动会话） */
  selectUserRow(fileName: string): Promise<void>
  /** 点一行解析不过的文件并等它成为活动行 */
  selectInvalidRow(fileName: string): Promise<void>
  /** 点一行内置策略并等它成为活动行（= 随包那份 md 的只读笔记本成了活动会话） */
  openBuiltin(name: string): Promise<void>
  /** 当前活动行；活动会话不是任何策略文件的笔记本时为 null */
  activeRow(): Promise<PoliciesActiveRow | null>
  /** 内置行的菜单项（开一次 ⋮、不选任何项）—— 要断 enabled，故回完整 items */
  builtinRowMenu(name: string): Promise<MenuItemShot[] | null>
  /** 开内置行的 ⋮ 并选中一项（自带「该项真的在菜单里」的核对） */
  pickBuiltinRowMenu(name: string, actionId: 'create-override' | 'toggle-enabled'): Promise<void>
  /** 用户策略行菜单里的动作 id（生效的那份按名删、输掉的那份按文件名删） */
  userRowMenuIds(fileName: string): Promise<string[] | null>
  pickUserRowMenu(
    fileName: string,
    actionId: 'delete-policy' | 'delete-policy-file' | 'toggle-enabled'
  ): Promise<void>
  pickInvalidRowMenu(fileName: string, actionId: 'delete-policy-file'): Promise<void>
  /** 组头菜单的**原始 items**（开一次 ⋮、不选任何项；含分隔符 —— PS-C1 断的是形状） */
  groupMenuItems(): Promise<MenuItemShot[] | null>
  /** 组头菜单「新建策略」—— 只触发；新文件落盘与笔记打开由调用方 until */
  newPolicy(): Promise<void>
  /** 组头菜单「刷新」—— 磁盘外改动不广播 policy.changed，需手动重扫 */
  refresh(): Promise<void>
}

export function policiesSidebarPane(main: CdpClient): PoliciesSidebarPane {
  return inSidebarView(main, rawPoliciesSidebarPane(main), () => 'library')
}

function rawPoliciesSidebarPane(main: CdpClient): PoliciesSidebarPane {
  const HEADER_SEL = `div[class*="group/header"][data-group="policies"]`
  const HEADER = `document.querySelector('${HEADER_SEL}')`
  const TOGGLE = `[...(${HEADER}?.querySelectorAll(':scope > button') ?? [])].find((b) => b.querySelector('span.truncate'))`
  const COLLAPSE = `${HEADER}?.nextElementSibling`
  const BODY = `${COLLAPSE}?.firstElementChild?.firstElementChild`
  const BUILTIN_ROWS = `[...document.querySelectorAll('[data-policy-builtin-row]')]`
  const USER_ROWS = `[...document.querySelectorAll('[data-policy-row]')]`
  const INVALID_ROWS = `[...document.querySelectorAll('[data-policy-invalid-row]')]`
  const BUILTIN_ROW = (name: string): string =>
    `document.querySelector('[data-policy-builtin-row=${JSON.stringify(name)}]')`
  const USER_ROW = (fileName: string): string =>
    `document.querySelector('[data-policy-row=${JSON.stringify(fileName)}]')`
  const INVALID_ROW = (fileName: string): string =>
    `document.querySelector('[data-policy-invalid-row=${JSON.stringify(fileName)}]')`
  const ACTIVE = (list: string): string =>
    `${list}.find((r) => r.className.includes('bg-bg-active'))`
  /**
   * 行的标签与徽标读法（三种行同构：span.truncate 是标签，划线在它身上）。停用（内置的停用开关）=
   * 行上的 `data-policy-disabled` + 一枚「已停用」徽标（按三语的 sidebar.disabledBadge 全等认）
   */
  const rowShot = (extra: string): string => `({
    label: (r.querySelector('span.truncate')?.textContent ?? '').trim(),
    struck: !!r.querySelector('.line-through'),
    badge: [...r.querySelectorAll('span')].some((s) => /覆盖|Overridden|上書き/.test(s.textContent ?? '')),
    disabled: r.hasAttribute('data-policy-disabled'),
    disabledBadge: [...r.querySelectorAll('span')].some((s) => ['已禁用', 'Disabled', '無効'].includes((s.textContent ?? '').trim())),
    ${extra}
  })`

  /** 点一行并等它成为活动行（打开笔记是异步的：openNote → 重拉会话列表 → 选中） */
  const clickUntilActive = async (scope: string, what: string): Promise<void> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    await main.eval(`${scope}.click()`)
    await until(
      () => main.eval<boolean>(`(${scope}?.className ?? '').includes('bg-bg-active')`),
      `${what} active`
    )
  }

  /** 开某一行的 ⋮（不选任何项 = 取消）并回菜单里的动作 id */
  const menuIds = async (scope: string, what: string): Promise<string[] | null> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    const items = await openMenu(main, scope, 'menu-button')
    return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
  }

  return {
    label: () =>
      main.eval<string>(`(${HEADER}?.querySelector('span.truncate')?.textContent ?? '').trim()`),

    headerCount: () => main.eval<number>(`document.querySelectorAll('${HEADER_SEL}').length`),

    bodyChildCount: () => main.eval<number>(`${BODY}?.childElementCount ?? 0`),

    // 组头高亮在 SessionGroup 的包裹层（active 分支给 data-group 那层的父级加 bg-bg-primary/30）
    headerActive: () =>
      main.eval<boolean>(
        `(${HEADER}?.parentElement?.className ?? '').includes('bg-bg-primary/30')`
      ),

    expand: async () => {
      await until(() => main.eval<boolean>(`${HEADER} !== null`), 'policies group header')
      const open = await main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '1fr'`)
      if (!open) await main.eval(`(${TOGGLE})?.click()`)
      // 扫描是懒的：展开才发第一次请求，正文有内容才算落定（内置策略恒非空）
      await until(
        () => main.eval<boolean>(`(${BODY}?.childElementCount ?? 0) > 0`),
        'policies group scanned'
      )
    },

    collapse: async () => {
      await until(() => main.eval<boolean>(`${HEADER} !== null`), 'policies group header')
      const open = await main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '1fr'`)
      if (open) await main.eval(`(${TOGGLE})?.click()`)
      await until(
        () => main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '0fr'`),
        'policies group collapsed'
      )
    },

    builtinRows: () =>
      main.eval<PoliciesBuiltinRow[]>(
        `${BUILTIN_ROWS}.map((r) => ${rowShot(`name: r.getAttribute('data-policy-builtin-row') ?? '',
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    userRows: () =>
      main.eval<PoliciesUserRow[]>(
        `${USER_ROWS}.map((r) => ${rowShot(`fileName: r.getAttribute('data-policy-row') ?? '',
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    invalidRows: () =>
      main.eval<PoliciesInvalidRow[]>(
        `${INVALID_ROWS}.map((r) => ${rowShot(`fileName: r.getAttribute('data-policy-invalid-row') ?? '',
    mono: !!r.querySelector('.font-mono'),
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    selectUserRow: (fileName) => clickUntilActive(USER_ROW(fileName), `policy row "${fileName}"`),

    selectInvalidRow: (fileName) =>
      clickUntilActive(INVALID_ROW(fileName), `invalid policy row "${fileName}"`),

    // 与点用户行同一条路（openBuiltinNote → 重拉会话列表 → 选中），只是开出来的笔记是只读的。
    // **不等正文**：切换后先 note.waitCard() / waitBody(...)
    openBuiltin: (name) => clickUntilActive(BUILTIN_ROW(name), `builtin policy row "${name}"`),

    activeRow: () =>
      main.eval<PoliciesActiveRow | null>(`(() => {
        const row = ${ACTIVE(USER_ROWS)}
        if (row) return { row: row.getAttribute('data-policy-row') }
        const invalid = ${ACTIVE(INVALID_ROWS)}
        if (invalid) return { invalidRow: invalid.getAttribute('data-policy-invalid-row') }
        // 内置行也会成为活动行（它的 md 同样开笔记本，只是只读）—— 少了这一段，
        // 「开着内置笔记时活动行是谁」只能答 null，与「谁都没选中」分不开
        const builtin = ${ACTIVE(BUILTIN_ROWS)}
        if (builtin) return { builtinRow: builtin.getAttribute('data-policy-builtin-row') }
        return null
      })()`),

    builtinRowMenu: async (name) => {
      await until(
        () => main.eval<boolean>(`${BUILTIN_ROW(name)} !== null`),
        `builtin policy row "${name}"`
      )
      return openMenu(main, BUILTIN_ROW(name), 'menu-button')
    },

    pickBuiltinRowMenu: async (name, actionId) => {
      await until(
        () => main.eval<boolean>(`${BUILTIN_ROW(name)} !== null`),
        `builtin policy row "${name}"`
      )
      await pickFromMenu(main, BUILTIN_ROW(name), actionId, `builtin policy row "${name}"`)
    },

    userRowMenuIds: (fileName) => menuIds(USER_ROW(fileName), `policy row "${fileName}"`),

    pickUserRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`${USER_ROW(fileName)} !== null`),
        `policy row "${fileName}"`
      )
      await pickFromMenu(main, USER_ROW(fileName), actionId, `policy row "${fileName}"`)
    },

    pickInvalidRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`${INVALID_ROW(fileName)} !== null`),
        `invalid policy row "${fileName}"`
      )
      await pickFromMenu(main, INVALID_ROW(fileName), actionId, `invalid policy row "${fileName}"`)
    },

    groupMenuItems: () => openMenu(main, HEADER, 'menu-button'),

    newPolicy: () => pickFromMenu(main, HEADER, 'new-policy', 'policies group header'),

    refresh: async () => {
      await pickFromMenu(main, HEADER, 'refresh', 'policies group header')
      await sleep(200)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗侧栏「Hooks」分组（HookGroup）—— 与 policiesSidebarPane 同形面。
//
// 锚点：分组头按 `data-group="hooks"`（SessionGroup 的 group/header 层）认；内置行按
// `data-hook-builtin-row=<name>`（身份是 name），用户 hook 行按 `data-hook-row=<fileName>`
// （名字随编辑在变、文件名不变），解析不过的琥珀行按 `data-hook-invalid-row=<fileName>`；
// 同名里不生效的那份（被覆盖的内置 / 输掉的用户文件）另带 `data-hook-overridden`
// （划线 + 「已覆盖」徽标 —— 徽标带 `group-hover:invisible`，悬停隐去不挡 ⋮，DOM 里恒在）。
// 行标签是行的**直接子** span.truncate（不包一层 div —— 侧栏 e2e 按「div > span.truncate」
// 认会话行，hook 行刻意避开那个形状）。
//
// 点用户行 / 非法行打开的是那份文件的**笔记本会话**（隐藏项目 `__hooks__`）—— 主区就是普通
// 笔记本，正文与属性卡经 `registryNotePane(main)` 读写，活动行 = 活动会话正是这份文件的笔记本。
// 内置行走同一条路：它的 md 随包发布（运行时读的就是它），点行开的是那份文件的**只读**笔记本
// （载体项目 `__hooks_builtin__`）—— 只读那一半经 `registryNotePane(main)` 的
// `hasInputCard()` / `editorEditable()` 断言。
// 分组是**懒扫**的：首次展开才扫，之后展开 / 窗口聚焦 / 组头菜单「刷新」/ `hook.changed`
// 事件（经宿主落盘的写入，300ms 合并广播）重扫 —— 磁盘外写入不广播，种完 md 要 refresh。
// 菜单走与会话行同一套桩（pickFromMenu / openMenu）。
//
// ⚠️ 组头菜单的 `open-folder` **只许做存在性断言，绝不点**：它开的是 OS 文件管理器，e2e 关不掉。

/** 内置 hook 的一行（随包发布、运行时按语言挑中的那份 md） */
export interface HooksBuiltinRow {
  name: string
  /** 显示名（本地化） */
  label: string
  /** 被同名用户 hook 压过：划线 */
  struck: boolean
  /** 「已覆盖」徽标（按三语认，同策略组的口径） */
  badge: boolean
  /** 停用了（内置的停用开关；沿用内置 id 的覆盖副本一并算）：行上的 data 属性 */
  disabled: boolean
  /** 「已停用」徽标（停用且没被覆盖才挂 —— 被覆盖的那份已经划线、挂着「已覆盖」） */
  disabledBadge: boolean
  /** 行首的锁 —— 内置恒有（生效与否都只能看）；用户 hook 行首留空 */
  locked: boolean
  /** 行的 title 提示（未被覆盖时是 hook 描述，被覆盖时说清「有个同名的自定义 hook」） */
  title: string
}

/** 用户 hook 的一行 */
export interface HooksUserRow {
  fileName: string
  label: string
  /** 同名里输掉了：划线 */
  struck: boolean
  badge: boolean
  /** 停用了（内置的停用开关；沿用内置 id 的覆盖副本一并算）：行上的 data 属性 */
  disabled: boolean
  /** 「已停用」徽标（停用且没被覆盖才挂 —— 被覆盖的那份已经划线、挂着「已覆盖」） */
  disabledBadge: boolean
  /** 行首的锁（用户 hook **不该**有：它可编辑，锁是内置的标记） */
  locked: boolean
  /** 行的 title 提示（输掉的那份说清被谁压过） */
  title: string
}

/** 解析不过的琥珀行（身份是文件名 —— 它解析不出 name） */
export interface HooksInvalidRow {
  fileName: string
  /** 行上显示的字 = 文件名（font-mono） */
  label: string
  /** 文件名是 font-mono 排的（与用户 hook 行的正文字体区分开） */
  mono: boolean
  /** 行的 title 提示 = 解析器的人读拒绝理由 */
  title: string
  /** 琥珀行没有锁 / 划线 / 徽标 —— 留这三个读数是为了能断「没有」 */
  locked: boolean
  struck: boolean
  badge: boolean
}

/** 分组里的活动行：用户 hook 与琥珀行给文件名，内置行给 name（它的身份就是 name） */
export interface HooksActiveRow {
  row?: string
  invalidRow?: string
  builtinRow?: string
}

export interface HooksSidebarPane {
  /** 组头显示的分组标签 */
  label(): Promise<string>
  /** 侧栏里 `data-group="hooks"` 的组头个数（分组只该有一个） */
  headerCount(): Promise<number>
  /**
   * 分组正文的子节点数 —— **懒扫**的判据：首次展开前 scanned 为 null，正文一个子节点都不渲染。
   * 扫过之后折叠只是收高度（AnimatedCollapse），行仍在 DOM 里，此读数不再归零。
   */
  bodyChildCount(): Promise<number>
  /** 组头高亮（活动会话是某份 hook md 的笔记本时 SessionGroup 的 active 分支） */
  headerActive(): Promise<boolean>
  /** 展开分组并等首次扫描落定（内置 hook 恒非空，正文有内容即落定） */
  expand(): Promise<void>
  /** 折叠分组（幂等）—— 再展开会触发一次重扫 */
  collapse(): Promise<void>
  builtinRows(): Promise<HooksBuiltinRow[]>
  userRows(): Promise<HooksUserRow[]>
  /** 非法文件行（琥珀）的快照（DOM 序） */
  invalidRows(): Promise<HooksInvalidRow[]>
  /** 点一行用户 hook 并等它成为活动行（= 这份文件的笔记本成了活动会话） */
  selectUserRow(fileName: string): Promise<void>
  /** 点一行解析不过的文件并等它成为活动行 */
  selectInvalidRow(fileName: string): Promise<void>
  /** 点一行内置 hook 并等它成为活动行（= 随包那份 md 的只读笔记本成了活动会话） */
  openBuiltin(name: string): Promise<void>
  /** 当前活动行；活动会话不是任何 hook 文件的笔记本时为 null */
  activeRow(): Promise<HooksActiveRow | null>
  /** 内置行的菜单项（开一次 ⋮、不选任何项）—— 要断 enabled，故回完整 items */
  builtinRowMenu(name: string): Promise<MenuItemShot[] | null>
  /** 开内置行的 ⋮ 并选中一项（自带「该项真的在菜单里」的核对） */
  pickBuiltinRowMenu(name: string, actionId: 'create-override' | 'toggle-enabled'): Promise<void>
  /** 用户 hook 行菜单里的动作 id（生效的那份按名删、输掉的那份按文件名删） */
  userRowMenuIds(fileName: string): Promise<string[] | null>
  pickUserRowMenu(
    fileName: string,
    actionId: 'delete-hook' | 'delete-hook-file' | 'toggle-enabled'
  ): Promise<void>
  pickInvalidRowMenu(fileName: string, actionId: 'delete-hook-file'): Promise<void>
  /** 组头菜单的**原始 items**（开一次 ⋮、不选任何项；含分隔符 —— HS-C1 断的是形状） */
  groupMenuItems(): Promise<MenuItemShot[] | null>
  /** 组头菜单「新建 Hook」—— 只触发；新文件落盘与笔记打开由调用方 until */
  newHook(): Promise<void>
  /** 组头菜单「刷新」—— 磁盘外改动不广播 hook.changed，需手动重扫 */
  refresh(): Promise<void>
}

export function hooksSidebarPane(main: CdpClient): HooksSidebarPane {
  return inSidebarView(main, rawHooksSidebarPane(main), () => 'library')
}

function rawHooksSidebarPane(main: CdpClient): HooksSidebarPane {
  const HEADER_SEL = `div[class*="group/header"][data-group="hooks"]`
  const HEADER = `document.querySelector('${HEADER_SEL}')`
  const TOGGLE = `[...(${HEADER}?.querySelectorAll(':scope > button') ?? [])].find((b) => b.querySelector('span.truncate'))`
  const COLLAPSE = `${HEADER}?.nextElementSibling`
  const BODY = `${COLLAPSE}?.firstElementChild?.firstElementChild`
  const BUILTIN_ROWS = `[...document.querySelectorAll('[data-hook-builtin-row]')]`
  const USER_ROWS = `[...document.querySelectorAll('[data-hook-row]')]`
  const INVALID_ROWS = `[...document.querySelectorAll('[data-hook-invalid-row]')]`
  const BUILTIN_ROW = (name: string): string =>
    `document.querySelector('[data-hook-builtin-row=${JSON.stringify(name)}]')`
  const USER_ROW = (fileName: string): string =>
    `document.querySelector('[data-hook-row=${JSON.stringify(fileName)}]')`
  const INVALID_ROW = (fileName: string): string =>
    `document.querySelector('[data-hook-invalid-row=${JSON.stringify(fileName)}]')`
  const ACTIVE = (list: string): string =>
    `${list}.find((r) => r.className.includes('bg-bg-active'))`
  /**
   * 行的标签与徽标读法（三种行同构：span.truncate 是标签，划线在它身上）。停用（内置的停用开关）=
   * 行上的 `data-hook-disabled` + 一枚「已停用」徽标（按三语的 sidebar.disabledBadge 全等认）
   */
  const rowShot = (extra: string): string => `({
    label: (r.querySelector('span.truncate')?.textContent ?? '').trim(),
    struck: !!r.querySelector('.line-through'),
    badge: [...r.querySelectorAll('span')].some((s) => /覆盖|Overridden|上書き/.test(s.textContent ?? '')),
    disabled: r.hasAttribute('data-hook-disabled'),
    disabledBadge: [...r.querySelectorAll('span')].some((s) => ['已禁用', 'Disabled', '無効'].includes((s.textContent ?? '').trim())),
    ${extra}
  })`

  /** 点一行并等它成为活动行（打开笔记是异步的：openNote → 重拉会话列表 → 选中） */
  const clickUntilActive = async (scope: string, what: string): Promise<void> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    await main.eval(`${scope}.click()`)
    await until(
      () => main.eval<boolean>(`(${scope}?.className ?? '').includes('bg-bg-active')`),
      `${what} active`
    )
  }

  /** 开某一行的 ⋮（不选任何项 = 取消）并回菜单里的动作 id */
  const menuIds = async (scope: string, what: string): Promise<string[] | null> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    const items = await openMenu(main, scope, 'menu-button')
    return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
  }

  return {
    label: () =>
      main.eval<string>(`(${HEADER}?.querySelector('span.truncate')?.textContent ?? '').trim()`),

    headerCount: () => main.eval<number>(`document.querySelectorAll('${HEADER_SEL}').length`),

    bodyChildCount: () => main.eval<number>(`${BODY}?.childElementCount ?? 0`),

    // 组头高亮在 SessionGroup 的包裹层（active 分支给 data-group 那层的父级加 bg-bg-primary/30）
    headerActive: () =>
      main.eval<boolean>(
        `(${HEADER}?.parentElement?.className ?? '').includes('bg-bg-primary/30')`
      ),

    expand: async () => {
      await until(() => main.eval<boolean>(`${HEADER} !== null`), 'hooks group header')
      const open = await main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '1fr'`)
      if (!open) await main.eval(`(${TOGGLE})?.click()`)
      // 扫描是懒的：展开才发第一次请求，正文有内容才算落定（内置 hook 恒非空）
      await until(
        () => main.eval<boolean>(`(${BODY}?.childElementCount ?? 0) > 0`),
        'hooks group scanned'
      )
    },

    collapse: async () => {
      await until(() => main.eval<boolean>(`${HEADER} !== null`), 'hooks group header')
      const open = await main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '1fr'`)
      if (open) await main.eval(`(${TOGGLE})?.click()`)
      await until(
        () => main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '0fr'`),
        'hooks group collapsed'
      )
    },

    builtinRows: () =>
      main.eval<HooksBuiltinRow[]>(
        `${BUILTIN_ROWS}.map((r) => ${rowShot(`name: r.getAttribute('data-hook-builtin-row') ?? '',
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    userRows: () =>
      main.eval<HooksUserRow[]>(
        `${USER_ROWS}.map((r) => ${rowShot(`fileName: r.getAttribute('data-hook-row') ?? '',
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    invalidRows: () =>
      main.eval<HooksInvalidRow[]>(
        `${INVALID_ROWS}.map((r) => ${rowShot(`fileName: r.getAttribute('data-hook-invalid-row') ?? '',
    mono: !!r.querySelector('.font-mono'),
    locked: !!r.querySelector('.lucide-lock'),
    title: r.getAttribute('title') ?? ''`)})`
      ),

    selectUserRow: (fileName) => clickUntilActive(USER_ROW(fileName), `hook row "${fileName}"`),

    selectInvalidRow: (fileName) =>
      clickUntilActive(INVALID_ROW(fileName), `invalid hook row "${fileName}"`),

    // 与点用户行同一条路（openBuiltinNote → 重拉会话列表 → 选中），只是开出来的笔记是只读的。
    // **不等正文**：切换后先 note.waitCard() / waitBody(...)
    openBuiltin: (name) => clickUntilActive(BUILTIN_ROW(name), `builtin hook row "${name}"`),

    activeRow: () =>
      main.eval<HooksActiveRow | null>(`(() => {
        const row = ${ACTIVE(USER_ROWS)}
        if (row) return { row: row.getAttribute('data-hook-row') }
        const invalid = ${ACTIVE(INVALID_ROWS)}
        if (invalid) return { invalidRow: invalid.getAttribute('data-hook-invalid-row') }
        // 内置行也会成为活动行（它的 md 同样开笔记本，只是只读）—— 少了这一段，
        // 「开着内置笔记时活动行是谁」只能答 null，与「谁都没选中」分不开
        const builtin = ${ACTIVE(BUILTIN_ROWS)}
        if (builtin) return { builtinRow: builtin.getAttribute('data-hook-builtin-row') }
        return null
      })()`),

    builtinRowMenu: async (name) => {
      await until(
        () => main.eval<boolean>(`${BUILTIN_ROW(name)} !== null`),
        `builtin hook row "${name}"`
      )
      return openMenu(main, BUILTIN_ROW(name), 'menu-button')
    },

    pickBuiltinRowMenu: async (name, actionId) => {
      await until(
        () => main.eval<boolean>(`${BUILTIN_ROW(name)} !== null`),
        `builtin hook row "${name}"`
      )
      await pickFromMenu(main, BUILTIN_ROW(name), actionId, `builtin hook row "${name}"`)
    },

    userRowMenuIds: (fileName) => menuIds(USER_ROW(fileName), `hook row "${fileName}"`),

    pickUserRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`${USER_ROW(fileName)} !== null`),
        `hook row "${fileName}"`
      )
      await pickFromMenu(main, USER_ROW(fileName), actionId, `hook row "${fileName}"`)
    },

    pickInvalidRowMenu: async (fileName, actionId) => {
      await until(
        () => main.eval<boolean>(`${INVALID_ROW(fileName)} !== null`),
        `invalid hook row "${fileName}"`
      )
      await pickFromMenu(main, INVALID_ROW(fileName), actionId, `invalid hook row "${fileName}"`)
    },

    groupMenuItems: () => openMenu(main, HEADER, 'menu-button'),

    newHook: () => pickFromMenu(main, HEADER, 'new-hook', 'hooks group header'),

    refresh: async () => {
      await pickFromMenu(main, HEADER, 'refresh', 'hooks group header')
      await sleep(200)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 侧栏「技能」分组（SkillGroup）+ 「添加外部技能目录」取名框（SkillDirDialog）
//
// 这一组比智能体那组**多一层**：技能是目录，所以目录成行、可折叠（`[data-skill-folder]`），
// 而内置技能（行首一把锁，平铺在最前面）与默认目录（`~/.shuvix/skills/`，平铺在最后）刻意**不画文件夹行**
// （不带 `sb-depth-1`，不再进一级）。于是「这一行归谁」不能靠全局选择器回答 —— 平铺行与某个目录下的行长得一样，只差
// 缩进。`rowsUnder(dirName)` 从那行文件夹的 `nextElementSibling`（AnimatedCollapse 那层）里取，
// `builtinRows()` / `flatRows()` 取分组正文的**直接子元素**里带 `data-skill-row` 的那些（有锁 / 没锁），三者合起来才是全集。
//
// 锚点：组头 `[data-group="skills"]`、目录行 `[data-skill-folder=<dirName>]`、技能行
// `[data-skill-row=<skill.name>]`（是**技能标识**，外部技能带 `<dirName>:` 前缀，与行上显示的
// 短名不同）、两级禁用都用同一个 `data-skill-off`、取名框 `[data-skill-dir-dialog]`。
// 折叠状态没有属性，只能看文件夹图标的字形类（`.lucide-folder-open` = 展开）——
// 这是本组唯一按字形认的东西，动画本身不测。

export interface SkillFolderShot {
  /** 目录键：共用目录是 `claude` / `agents`，外部是用户取的名字（内置与默认目录不画行，不会出现在这里） */
  dirName: string
  /** 行上显示的字（共用目录是路径写法，外部就是目录名） */
  label: string
  /** 整组开关关掉（`data-skill-off`） */
  off: boolean
  /** 展开态（文件夹图标为打开形） */
  open: boolean
}

export interface SkillRowShot {
  /** 技能标识（外部技能带 `<dirName>:` 前缀）—— 宿主按它认 */
  name: string
  /** 行上显示的短名 */
  label: string
  /** 变淡：技能自己关了**或**整组关了（两者共用 `data-skill-off`） */
  off: boolean
  /** 缩进（`sb-depth-1`：再进一级）= 属于某个目录行；默认目录的平铺行不缩进 */
  indented: boolean
  active: boolean
}

export interface SkillDirDialogPane {
  waitOpen(): Promise<void>
  waitClosed(): Promise<void>
  isOpen(): Promise<boolean>
  /** 框头上那行只读路径（OS 选择器选中的目录） */
  path(): Promise<string>
  /** 输入框当前值（缺省预填目录名）；框不在返回 null */
  name(): Promise<string | null>
  /** 改名（native setter + input 事件 —— React 受控输入只认这一条路） */
  setName(value: string): Promise<void>
  /** 点「添加」；成功会自己关，失败停留并显示原因 */
  submit(): Promise<void>
  /** 宿主给的失败原因（原样显示）；没有为空串 */
  error(): Promise<string>
  cancel(): Promise<void>
}

export interface SkillsSidebarPane {
  /** 组头显示的分组标签 */
  label(): Promise<string>
  /** 展开分组并等首次扫描落定 */
  expand(): Promise<void>
  /** 目录行（DOM 序 = 展示序：共用 → 外部按添加顺序） */
  folders(): Promise<SkillFolderShot[]>
  /** 点一行目录并等折叠态翻面 */
  toggleFolder(dirName: string): Promise<void>
  /** 全部技能行（DOM 序） */
  rows(): Promise<SkillRowShot[]>
  /** 某个目录行下面的技能行（全局选择器分不出归属，见本节开头） */
  rowsUnder(dirName: string): Promise<SkillRowShot[]>
  /** 内置技能的平铺行（分组正文的直接子元素，行首有锁） */
  builtinRows(): Promise<SkillRowShot[]>
  /** 默认目录那一摞平铺行（分组正文的直接子元素，行首没有锁） */
  flatRows(): Promise<SkillRowShot[]>
  /** 点一行技能并等它成为活动行（= 这份 SKILL.md 的笔记本成了活动会话） */
  openSkill(name: string): Promise<void>
  /** 当前活动行的技能标识；活动会话不是任何技能笔记时为 null */
  activeRow(): Promise<string | null>
  /** 组头菜单里的动作 id（开一次 ⋮、不选任何项） */
  groupMenuIds(): Promise<string[] | null>
  pickGroupMenu(actionId: string): Promise<void>
  /** 目录行菜单里的动作 id */
  folderMenuIds(dirName: string): Promise<string[] | null>
  pickFolderMenu(dirName: string, actionId: string): Promise<void>
  /** 技能行菜单里的动作 id */
  skillMenuIds(name: string): Promise<string[] | null>
  pickSkillMenu(name: string, actionId: string): Promise<void>
  /** 组头菜单「刷新」—— 绕过宿主直接写盘不广播 `skill.changed`，需手动重扫 */
  refresh(): Promise<void>
  /** 空态文案（一个技能都没有时）；有内容返回空串 */
  emptyText(): Promise<string>
  /** 「添加外部技能目录」取名框 */
  skillDirDialog(): SkillDirDialogPane
}

export function skillsSidebarPane(main: CdpClient): SkillsSidebarPane {
  return inSidebarView(main, rawSkillsSidebarPane(main), () => 'library')
}

export interface EnvSkillsSidebarPane {
  /** 切到「资料库 → 环境」并等该环境卡片与技能列表加载完成 */
  open(): Promise<void>
  folders(): Promise<SkillFolderShot[]>
  toggleFolder(dirName: string): Promise<void>
  rows(): Promise<SkillRowShot[]>
  rowsUnder(dirName: string): Promise<SkillRowShot[]>
  flatRows(): Promise<SkillRowShot[]>
  openSkill(name: string): Promise<void>
  activeRow(): Promise<string | null>
  envMenuIds(): Promise<string[] | null>
  pickEnvMenu(actionId: string): Promise<void>
  folderMenuIds(dirName: string): Promise<string[] | null>
  pickFolderMenu(dirName: string, actionId: string): Promise<void>
  skillMenuIds(name: string): Promise<string[] | null>
  pickSkillMenu(name: string, actionId: string): Promise<void>
  refresh(): Promise<void>
  skillDirDialog(): SkillDirDialogPane
}

/** 切到侧栏「资料库 → 环境」二级 Tab 并等待面板可见 */
async function ensureLibraryEnvironmentsTab(main: CdpClient): Promise<void> {
  if ((await currentSidebarView(main)) !== 'library') {
    await showSidebarView(main, 'library')
  }
  await main.eval(
    `document.querySelector('[data-sidebar-view-pane="library"] [data-library-tab="environments"]')?.click()`
  )
  await until(
    () =>
      main.eval<boolean>(
        `(() => { const el = document.querySelector('[data-sidebar-library-environments]'); return !!el && el.style.display !== 'none' && !!document.querySelector('[data-runtime-env-panel]') })()`
      ),
    'sidebar library environments tab shown'
  )
}

export function envSkillsSidebarPane(main: CdpClient, envId = 'host'): EnvSkillsSidebarPane {
  const CARD = `document.querySelector('[data-runtime-env-card=${JSON.stringify(envId)}]')`
  const ENV_ROW = `document.querySelector('[data-runtime-env-row=${JSON.stringify(envId)}]')`
  const SKILLS_GROUP = `document.querySelector('[data-env-skills-group=${JSON.stringify(envId)}]')`
  const SKILLS_BODY = `${SKILLS_GROUP}?.nextElementSibling?.firstElementChild`
  const prefix = `${envId}:`
  const ALL_ROWS = `[...(${CARD}?.querySelectorAll('[data-env-skill-row]') ?? [])]`
  const ALL_FOLDERS = `[...(${CARD}?.querySelectorAll('[data-env-skill-folder]') ?? [])]`
  const ROW = (name: string): string =>
    `document.querySelector('[data-env-skill-row=${JSON.stringify(`${prefix}${name}`)}]')`
  const FOLDER = (dirName: string): string =>
    `document.querySelector('[data-env-skill-folder=${JSON.stringify(`${prefix}${dirName}`)}]')`

  const ROW_SHOT = `((r) => ({
    name: (r.getAttribute('data-env-skill-row') ?? '').slice(${prefix.length}),
    label: (r.querySelector('span.truncate')?.textContent ?? '').trim(),
    off: r.hasAttribute('data-skill-off'),
    indented: r.className.includes('sb-depth-2'),
    active: r.className.includes('bg-bg-active')
  }))`
  const FOLDER_SHOT = `((f) => ({
    dirName: (f.getAttribute('data-env-skill-folder') ?? '').slice(${prefix.length}),
    label: (f.querySelector('span.truncate')?.textContent ?? '').trim(),
    off: f.hasAttribute('data-skill-off'),
    open: !!f.querySelector('.lucide-folder-open')
  }))`

  const shotsOf = (list: string): Promise<SkillRowShot[]> =>
    main.eval<SkillRowShot[]>(`${list}.map(${ROW_SHOT})`)

  const menuIds = async (scope: string, what: string): Promise<string[] | null> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    const items = await openMenu(main, scope, 'menu-button')
    return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
  }

  const DIALOG = `document.querySelector('[data-skill-dir-dialog]')`
  const DIALOG_INPUT = `${DIALOG}?.querySelector('input[type="text"]:last-of-type, input')`
  const dialogOpen = (): Promise<boolean> => main.eval<boolean>(`${DIALOG} !== null`)
  const clickDialogButton = async (fromEnd: number): Promise<void> => {
    await main.eval(`(() => {
      const buttons = [...(${DIALOG}?.querySelectorAll('button') ?? [])]
      buttons[buttons.length - ${fromEnd}]?.click()
      return true
    })()`)
    await sleep(200)
  }

  const raw: EnvSkillsSidebarPane = {
    open: async () => {
      await ensureLibraryEnvironmentsTab(main)
      await until(() => main.eval<boolean>(`${ENV_ROW} !== null`), `runtime env "${envId}" row`)
      const envOpen = await main.eval<boolean>(
        `${ENV_ROW}?.nextElementSibling?.style.gridTemplateRows === '1fr'`
      )
      if (!envOpen) await main.eval(`${ENV_ROW}.click()`)
      await until(
        () => main.eval<boolean>(`${SKILLS_GROUP} !== null`),
        `runtime env "${envId}" skills group`
      )
      const skillsOpen = await main.eval<boolean>(
        `${SKILLS_GROUP}?.nextElementSibling?.style.gridTemplateRows === '1fr'`
      )
      if (!skillsOpen) await main.eval(`${SKILLS_GROUP}.click()`)
      await until(
        () =>
          main.eval<boolean>(
            `(${SKILLS_BODY}?.childElementCount ?? 0) > 0 && !${SKILLS_BODY}?.querySelector('.animate-spin')`
          ),
        `runtime env "${envId}" skills scanned`
      )
    },

    folders: async () => {
      await ensureLibraryEnvironmentsTab(main)
      return main.eval<SkillFolderShot[]>(`${ALL_FOLDERS}.map(${FOLDER_SHOT})`)
    },

    toggleFolder: async (dirName) => {
      await ensureLibraryEnvironmentsTab(main)
      await until(
        () => main.eval<boolean>(`${FOLDER(dirName)} !== null`),
        `env skill folder "${dirName}"`
      )
      const before = await main.eval<boolean>(
        `!!${FOLDER(dirName)}?.querySelector('.lucide-folder-open')`
      )
      await main.eval(`${FOLDER(dirName)}.click()`)
      await until(
        async () =>
          (await main.eval<boolean>(
            `!!${FOLDER(dirName)}?.querySelector('.lucide-folder-open')`
          )) !== before,
        `env skill folder "${dirName}" toggled`
      )
    },

    rows: async () => {
      await ensureLibraryEnvironmentsTab(main)
      return shotsOf(ALL_ROWS)
    },

    rowsUnder: async (dirName) => {
      await ensureLibraryEnvironmentsTab(main)
      return shotsOf(
        `[...(${FOLDER(dirName)}?.nextElementSibling?.querySelectorAll('[data-env-skill-row]') ?? [])]`
      )
    },

    flatRows: async () => {
      await ensureLibraryEnvironmentsTab(main)
      return shotsOf(`${ALL_ROWS}.filter((el) => !el.className.includes('sb-depth-2'))`)
    },

    openSkill: async (name) => {
      await ensureLibraryEnvironmentsTab(main)
      await until(() => main.eval<boolean>(`${ROW(name)} !== null`), `env skill row "${name}"`)
      await main.eval(`${ROW(name)}.click()`)
      await until(
        () => main.eval<boolean>(`(${ROW(name)}?.className ?? '').includes('bg-bg-active')`),
        `env skill row "${name}" active`
      )
    },

    activeRow: async () => {
      await ensureLibraryEnvironmentsTab(main)
      return main.eval<string | null>(
        `(() => {
          const hit = ${ALL_ROWS}.find((r) => r.className.includes('bg-bg-active'))
          return hit ? (hit.getAttribute('data-env-skill-row') ?? '').slice(${prefix.length}) : null
        })()`
      )
    },

    envMenuIds: async () => {
      await ensureLibraryEnvironmentsTab(main)
      return menuIds(SKILLS_GROUP, `runtime env "${envId}" skills group header`)
    },

    pickEnvMenu: async (actionId) => {
      await ensureLibraryEnvironmentsTab(main)
      await pickFromMenu(main, SKILLS_GROUP, actionId, `runtime env "${envId}" skills group header`)
    },

    folderMenuIds: async (dirName) => {
      await ensureLibraryEnvironmentsTab(main)
      return menuIds(FOLDER(dirName), `env skill folder "${dirName}"`)
    },

    pickFolderMenu: async (dirName, actionId) => {
      await ensureLibraryEnvironmentsTab(main)
      await until(
        () => main.eval<boolean>(`${FOLDER(dirName)} !== null`),
        `env skill folder "${dirName}"`
      )
      await pickFromMenu(main, FOLDER(dirName), actionId, `env skill folder "${dirName}"`)
    },

    skillMenuIds: async (name) => {
      await ensureLibraryEnvironmentsTab(main)
      return menuIds(ROW(name), `env skill row "${name}"`)
    },

    pickSkillMenu: async (name, actionId) => {
      await ensureLibraryEnvironmentsTab(main)
      await until(() => main.eval<boolean>(`${ROW(name)} !== null`), `env skill row "${name}"`)
      await pickFromMenu(main, ROW(name), actionId, `env skill row "${name}"`)
    },

    refresh: async () => {
      await ensureLibraryEnvironmentsTab(main)
      await pickFromMenu(
        main,
        SKILLS_GROUP,
        'refresh-skills',
        `runtime env "${envId}" skills group header`
      )
      await sleep(200)
    },

    skillDirDialog: () => ({
      waitOpen: async () => {
        await until(dialogOpen, 'skill dir dialog open')
      },
      waitClosed: async () => {
        await until(async () => !(await dialogOpen()), 'skill dir dialog closed')
      },
      isOpen: dialogOpen,
      path: () =>
        main.eval<string>(
          `(${DIALOG}?.querySelector('p[class*="font-mono"]')?.textContent ?? '').trim()`
        ),
      name: () => main.eval<string | null>(`${DIALOG_INPUT}?.value ?? null`),
      setName: async (value) => {
        await main.eval(`(() => {
          const el = ${DIALOG_INPUT}
          if (!el) return false
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype, 'value'
          ).set
          setter.call(el, ${JSON.stringify(value)})
          el.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
      },
      submit: () => clickDialogButton(1),
      error: () =>
        main.eval<string>(
          `(${DIALOG}?.querySelector('p[class*="text-red"]')?.textContent ?? '').trim()`
        ),
      cancel: () => clickDialogButton(2)
    })
  }

  return raw
}

function rawSkillsSidebarPane(main: CdpClient): SkillsSidebarPane {
  const HEADER = `document.querySelector('div[class*="group/header"][data-group="skills"]')`
  const TOGGLE = `[...(${HEADER}?.querySelectorAll(':scope > button') ?? [])].find((b) => b.querySelector('span.truncate'))`
  const COLLAPSE = `${HEADER}?.nextElementSibling`
  // 分组正文 = 组头的下一个兄弟（AnimatedCollapse 的 grid 层）→ overflow 层 → SessionGroup 的内缩层
  const BODY = `${COLLAPSE}?.firstElementChild?.firstElementChild`
  const ALL_ROWS = `[...document.querySelectorAll('[data-skill-row]')]`
  const ALL_FOLDERS = `[...document.querySelectorAll('[data-skill-folder]')]`
  const ROW = (name: string): string =>
    `document.querySelector('[data-skill-row=${JSON.stringify(name)}]')`
  const FOLDER = (dirName: string): string =>
    `document.querySelector('[data-skill-folder=${JSON.stringify(dirName)}]')`

  const ROW_SHOT = `((r) => ({
    name: r.getAttribute('data-skill-row') ?? '',
    label: (r.querySelector('span.truncate')?.textContent ?? '').trim(),
    off: r.hasAttribute('data-skill-off'),
    indented: r.className.includes('sb-depth-1'),
    active: r.className.includes('bg-bg-active')
  }))`
  const FOLDER_SHOT = `((f) => ({
    dirName: f.getAttribute('data-skill-folder') ?? '',
    label: (f.querySelector('span.truncate')?.textContent ?? '').trim(),
    off: f.hasAttribute('data-skill-off'),
    open: !!f.querySelector('.lucide-folder-open')
  }))`

  const shotsOf = (list: string): Promise<SkillRowShot[]> =>
    main.eval<SkillRowShot[]>(`${list}.map(${ROW_SHOT})`)

  /** 开某一处的 ⋮（不选任何项 = 取消）并回菜单里的动作 id */
  const menuIds = async (scope: string, what: string): Promise<string[] | null> => {
    await until(() => main.eval<boolean>(`${scope} !== null`), what)
    const items = await openMenu(main, scope, 'menu-button')
    return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
  }

  const DIALOG = `document.querySelector('[data-skill-dir-dialog]')`
  const DIALOG_INPUT = `${DIALOG}?.querySelector('input')`
  const dialogOpen = (): Promise<boolean> => main.eval<boolean>(`${DIALOG} !== null`)
  /** 页脚两颗按钮：倒数第二是取消、最后一颗是「添加」（头上那颗 X 不算） */
  const clickDialogButton = async (fromEnd: number): Promise<void> => {
    await main.eval(`(() => {
      const buttons = [...(${DIALOG}?.querySelectorAll('button') ?? [])]
      buttons[buttons.length - ${fromEnd}]?.click()
      return true
    })()`)
    await sleep(200)
  }

  return {
    label: () =>
      main.eval<string>(`(${HEADER}?.querySelector('span.truncate')?.textContent ?? '').trim()`),

    expand: async () => {
      await until(() => main.eval<boolean>(`${HEADER} !== null`), 'skills group header')
      const open = await main.eval<boolean>(`${COLLAPSE}?.style.gridTemplateRows === '1fr'`)
      if (!open) await main.eval(`(${TOGGLE})?.click()`)
      // 扫描是懒的：展开才发第一次请求。正文有内容才算落定 —— 空态也渲染一个元素，
      // 所以这一条对「一个技能都没有」的实例同样成立
      await until(
        () => main.eval<boolean>(`(${BODY}?.childElementCount ?? 0) > 0`),
        'skills group scanned'
      )
    },

    folders: () => main.eval<SkillFolderShot[]>(`${ALL_FOLDERS}.map(${FOLDER_SHOT})`),

    toggleFolder: async (dirName) => {
      await until(
        () => main.eval<boolean>(`${FOLDER(dirName)} !== null`),
        `skill folder "${dirName}"`
      )
      const before = await main.eval<boolean>(
        `!!${FOLDER(dirName)}?.querySelector('.lucide-folder-open')`
      )
      await main.eval(`${FOLDER(dirName)}.click()`)
      await until(
        async () =>
          (await main.eval<boolean>(
            `!!${FOLDER(dirName)}?.querySelector('.lucide-folder-open')`
          )) !== before,
        `skill folder "${dirName}" toggled`
      )
    },

    rows: () => shotsOf(ALL_ROWS),

    // 目录行的下一个兄弟就是它那层 AnimatedCollapse（折叠时子元素仍在 DOM 里，只是高度 0）
    rowsUnder: (dirName) =>
      shotsOf(
        `[...(${FOLDER(dirName)}?.nextElementSibling?.querySelectorAll('[data-skill-row]') ?? [])]`
      ),

    builtinRows: () =>
      shotsOf(
        `[...(${BODY}?.children ?? [])].filter((el) => el.hasAttribute('data-skill-row') && el.querySelector('.lucide-lock'))`
      ),

    flatRows: () =>
      shotsOf(
        `[...(${BODY}?.children ?? [])].filter((el) => el.hasAttribute('data-skill-row') && !el.querySelector('.lucide-lock'))`
      ),

    openSkill: async (name) => {
      await until(() => main.eval<boolean>(`${ROW(name)} !== null`), `skill row "${name}"`)
      await main.eval(`${ROW(name)}.click()`)
      // 打开笔记是异步的（openNote → 重拉会话列表 → 选中）
      await until(
        () => main.eval<boolean>(`(${ROW(name)}?.className ?? '').includes('bg-bg-active')`),
        `skill row "${name}" active`
      )
    },

    activeRow: () =>
      main.eval<string | null>(
        `${ALL_ROWS}.find((r) => r.className.includes('bg-bg-active'))?.getAttribute('data-skill-row') ?? null`
      ),

    groupMenuIds: () => menuIds(HEADER, 'skills group header'),

    pickGroupMenu: (actionId) => pickFromMenu(main, HEADER, actionId, 'skills group header'),

    folderMenuIds: (dirName) => menuIds(FOLDER(dirName), `skill folder "${dirName}"`),

    pickFolderMenu: async (dirName, actionId) => {
      await until(
        () => main.eval<boolean>(`${FOLDER(dirName)} !== null`),
        `skill folder "${dirName}"`
      )
      await pickFromMenu(main, FOLDER(dirName), actionId, `skill folder "${dirName}"`)
    },

    skillMenuIds: (name) => menuIds(ROW(name), `skill row "${name}"`),

    pickSkillMenu: async (name, actionId) => {
      await until(() => main.eval<boolean>(`${ROW(name)} !== null`), `skill row "${name}"`)
      await pickFromMenu(main, ROW(name), actionId, `skill row "${name}"`)
    },

    refresh: async () => {
      await pickFromMenu(main, HEADER, 'refresh', 'skills group header')
      await sleep(200)
    },

    emptyText: () =>
      main.eval<string>(`(() => {
        const kids = [...(${BODY}?.children ?? [])]
        // 空态与有内容是同一个三元的两支：空态时正文只有那一个提示 div
        if (kids.length !== 1) return ''
        const only = kids[0]
        if (only.hasAttribute('data-skill-row') || only.querySelector('[data-skill-folder]')) return ''
        return (only.textContent ?? '').trim()
      })()`),

    skillDirDialog: () => ({
      waitOpen: async () => {
        await until(dialogOpen, 'skill dir dialog open')
      },
      waitClosed: async () => {
        // 关闭走 120ms 动画后才卸载
        await until(async () => !(await dialogOpen()), 'skill dir dialog closed')
      },
      isOpen: dialogOpen,
      path: () =>
        main.eval<string>(
          `(${DIALOG}?.querySelector('p[class*="font-mono"]')?.textContent ?? '').trim()`
        ),
      name: () => main.eval<string | null>(`${DIALOG_INPUT}?.value ?? null`),
      setName: async (value) => {
        await main.eval(`(() => {
          const el = ${DIALOG_INPUT}
          if (!el) return false
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype, 'value'
          ).set
          setter.call(el, ${JSON.stringify(value)})
          el.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
      },
      submit: () => clickDialogButton(1),
      error: () =>
        main.eval<string>(
          `(${DIALOG}?.querySelector('p[class*="text-red"]')?.textContent ?? '').trim()`
        ),
      cancel: () => clickDialogButton(2)
    })
  }
}

// ─────────────────────────────────────────────────────────────────────────
// bot 会话头部的工作位置胶囊（BotBindingChip）+ 空 bot 会话的自我介绍（WelcomeView 的 BotEmptyState）
//
// 锚点：胶囊外层 `data-bot-binding=<bot>`、工作位置胶囊 `data-bot-location` = project（引用的项目在，含归档的）/
// gone（引用的项目已删除）/ temp（临时工作区）—— 点它会在访达里开文件夹，e2e 绝不点；空态根 `data-bot-empty`、
// 自我介绍卡 `data-bot-empty-member=<bot>`。

export interface BotChipSnapshot {
  /** `[data-bot-binding]` 的个数（头部只该有一枚；普通会话为 0） */
  count: number
  /** 胶囊绑定的 bot（`data-bot-binding`）；没有胶囊为空串 */
  bot: string
  /** 工作位置胶囊的 `data-bot-location`（project / gone / temp）；没有胶囊为空串 */
  location: string
  /** 工作位置胶囊上的文字（项目名，或本地化的「项目已删除 · <文件夹名>」/「临时」）；没有为空串 */
  locationText: string
}

export interface BotChipPane {
  snapshot(): Promise<BotChipSnapshot>
}

/** bot 会话头部的工作位置胶囊（BotBindingChip） */
export function botChip(main: CdpClient): BotChipPane {
  return {
    snapshot: () =>
      main.eval<BotChipSnapshot>(`(() => {
        const all = [...document.querySelectorAll('[data-bot-binding]')]
        return {
          count: all.length,
          bot: all[0]?.getAttribute('data-bot-binding') ?? '',
          location: all[0]?.querySelector('[data-bot-location]')?.getAttribute('data-bot-location') ?? '',
          locationText: (all[0]?.querySelector('[data-bot-location]')?.textContent ?? '').trim()
        }
      })()`)
  }
}

export interface BotIntroSnapshot {
  /** bot 会话空态根（`data-bot-empty`）在屏 —— 只要是空的 bot 会话就在，与 md 在不在无关 */
  present: boolean
  /** 自我介绍卡绑定的 bot（`data-bot-empty-member`）；加载中与 md 已删时没有卡片，为空串 */
  member: string
  /** 卡片的整段文本（名字 + 描述）；不含卡片外那行本地化提示，没有卡片为空串 */
  text: string
}

export interface BotIntroPane {
  snapshot(): Promise<BotIntroSnapshot>
}

/** 空 bot 会话里 bot 的自我介绍（桌面 WelcomeView 的 BotEmptyState） */
export function botIntro(main: CdpClient): BotIntroPane {
  return {
    snapshot: () =>
      main.eval<BotIntroSnapshot>(`(() => {
        const root = document.querySelector('[data-bot-empty]')
        const card = root?.querySelector('[data-bot-empty-member]') ?? null
        return {
          present: root !== null,
          member: card?.getAttribute('data-bot-empty-member') ?? '',
          text: (card?.textContent ?? '').trim()
        }
      })()`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗侧栏「知识库」分组（KnowledgeGroup）+ 从它打开的知识库笔记本
//
// 锚点：组头 `data-group="knowledge"`（SessionGroup 的 group/header 层）；目录行
// `data-knowledge-dir=<目录 id>`、条目行 `data-knowledge-row=<条目 id>`。id 与清单同一个名字空间
// （`knowledge/<库名>/…` 相对用户根，`builtin/<库名>/…` 是内置库）；行名是行内唯一的 span.truncate。
// **项目库不在这一组里**（2026-10-10）：它挂在各项目组的「项目知识库」文件夹里（projectKnowledgePane），
// 锚点同名 —— 所以这里的行与目录一律只在本组正文里找。
//
// 层级只能从行的内联 `padding-left` 读（最外层 10px —— 内置库与每个用户库平级 —— 每深一层 +12px）。
// 目录行与它的正文（AnimatedCollapse 根）是兄弟节点，折叠只收高度、行都还在 DOM 里：展开态读正文的内联
// `gridTemplateRows`，不数行。路径可能含中文：定位一律 getAttribute 逐个比对，不拼属性选择器。
//
// 清单是懒扫的：首次展开分组才拉，之后展开 / 窗口聚焦 / `knowledge.changed` / 组头菜单「刷新」重扫 ——
// 磁盘外写入不广播，种子要在首次展开之前写好，事后写的要 `refresh()`。点行打开的是那份文件的笔记本会话
// （隐藏承载项目），主区就是普通笔记本：同一时刻只有它一个 `.cm-content` / 属性卡，作用域取整个 document。
//
// ⚠️ 组头菜单的 `open-folder` 与行菜单的 `reveal` **只许读，绝不选**：隔离实例没有替换 `shell`，
// 选中会在运行 e2e 的真实桌面上弹出文件管理器 —— pickRowMenu 遇到它们直接抛错。
//
// ⚠️ 内联新建行（`data-knowledge-draft`）**失焦即取消**：草稿开着的时候任何 `click()` 都会顺手把它
// 杀掉，所以读断言一律走 main.eval（draftKind / draftValue / draftError），别点任何东西。输入走
// native value setter（React 受控输入不认直接赋值），Enter / Escape 是派发到输入框上的冒泡 keydown。

/** 知识库分组里的一行目录 */
export interface KnowledgeDirShot {
  /** `data-knowledge-dir`：`knowledge/<库名>` / `builtin/<库名>` / 项目库里的子目录 / 更深的子目录 */
  path: string
  /** 行上的名字（内置库是本地化的人读名，其余是目录名） */
  label: string
  /**
   * 行的层级：内联的 `--sb-depth`（0 = 顶层，每深一层 +1）。缩进本身由 base.css 的 .sb-row 按它算，
   * 所以读层级而不读像素 —— 桌面 / 触屏两档密度的像素不同，层级相同
   */
  depth: number
  /** `data-knowledge-readonly`（随应用发布的内置库及其每一层）；普通目录该属性不在 → false */
  readonly: boolean
  /**
   * 行首那枚图标的 class 串（lucide 的组件名落在类名里）。**只比不解**：图标名会随
   * 设计改，用例断的是「这两行的图标不一样」「身份行的图标不随展开变」，不是某个具体名字。
   */
  icon: string
  /** 行尾那把锁（只读的内置库、只挂在库那一行；`span[aria-label]` 里的图标） */
  lock: boolean
}

/** 知识库分组里的一行条目 */
export interface KnowledgeRowShot {
  /** `data-knowledge-row`：条目 id */
  path: string
  /** 行上的名字（合规条目取 title，其余取文件名 stem） */
  label: string
}

/** 内联新建行的三种落点（`data-knowledge-draft` 的属性值） */
export type KnowledgeDraftKind = 'base' | 'folder' | 'entry'

/** 知识库笔记本里属性卡的读数 */
export interface KnowledgeCardShot {
  /** 类型徽章（兜底出的卡没有版本段：'OKF entry'；带自述行的是 'OKF entry · v0.2' 之类） */
  badge: string
  /** 卡上的下拉字段（行的 data-key + 当前值），卡片行序 */
  selects: Array<{ key: string; value: string }>
  /** 校验徽章节点（没有校验器的类型恒隐藏、无 is-* 类）；节点不在为 null */
  status: { hidden: boolean; className: string } | null
}

/**
 * 属性卡的**可编辑性**读数 —— 只读笔记本（内置知识库）里下拉与文本字段一律 disabled。
 * 与 `KnowledgeCardShot.selects` 分开两个读数：那一份被既有用例整体 `toEqual` 比对，
 * 往里加字段会把它们全弄红。
 */
export interface KnowledgeCardFieldsShot {
  /** 每个下拉字段的 data-key 与 disabled，卡片行序 */
  selects: Array<{ key: string; disabled: boolean }>
  /** 卡上文本类输入框的总数 / 其中 disabled 的个数（只读时两者相等且 > 0） */
  inputs: number
  inputsDisabled: number
}

export interface KnowledgePane extends NotebookReadOnlyProbes {
  /** 展开分组并等首次清单落定（正文里出现行或空态文案） */
  expand(): Promise<void>
  /** 全部目录行（任意层级），DOM 序 */
  dirs(): Promise<KnowledgeDirShot[]>
  /** 顶层目录行（层级 0：内置库与每个用户库），DOM 序 */
  topDirs(): Promise<KnowledgeDirShot[]>
  /** 目录是否展开；目录行不存在返回 false */
  dirOpen(path: string): Promise<boolean>
  /** 把目录设成指定展开态并等它落定（幂等） */
  setDirOpen(path: string, open: boolean): Promise<void>
  /** 全部条目行（含折叠目录里的 —— 折叠只收高度），DOM 序 */
  rows(): Promise<KnowledgeRowShot[]>
  /**
   * 点一行并等它成为活动行（行的 bg-bg-active）= 这份文件的笔记本成了活动会话
   * （openNote → 重拉会话列表 → 选中，全是异步的）。**不等正文**：切换后先 waitBody。
   */
  openRow(path: string): Promise<void>
  /** 活动行的条目 id；没有为空串 */
  activeRow(): Promise<string>
  /** 组头菜单的动作 id（开一次 ⋮、不选任何项，分隔符滤掉）；组头或 ⋮ 不在返回 null */
  groupMenuIds(): Promise<string[] | null>
  /** 组头菜单「刷新」—— 只触发；重扫的结果由调用方 until */
  refresh(): Promise<void>
  /** 组头菜单「新建知识库」—— 只触发；草稿行由调用方 until draftKind() */
  newBase(): Promise<void>
  /** 条目行菜单的原始 items（开一次 ⋮、不选任何项）；⋮ 不在返回 null */
  rowMenuShots(path: string): Promise<MenuItemShot[] | null>
  /** 开条目行的 ⋮ 并选中一项（自带「该项真的在菜单里」的核对；`reveal` 拒绝，见本节开头） */
  pickRowMenu(path: string, actionId: string): Promise<void>
  /** 目录行菜单的原始 items（开一次 ⋮、不选任何项）；固定文案的容器没有 ⋮ → null */
  dirMenuShots(path: string): Promise<MenuItemShot[] | null>
  /** 开目录行的 ⋮ 并选中一项（自带「该项真的在菜单里」的核对） */
  pickDirMenu(path: string, actionId: string): Promise<void>
  /** 当前那行内联新建行的落点类型；没有草稿行返回 null */
  draftKind(): Promise<KnowledgeDraftKind | null>
  /** 草稿输入框里的值；没有草稿行返回 null */
  draftValue(): Promise<string | null>
  /** 往草稿输入框里输入（native setter + input 事件 —— React 受控输入只认这一条路） */
  typeDraft(text: string): Promise<void>
  /** 草稿行 Enter（落地）；结果由调用方 until */
  submitDraft(): Promise<void>
  /** 草稿行 Escape（取消） */
  cancelDraft(): Promise<void>
  /** 草稿行失焦（同样取消）—— 见本节开头的「失焦即取消」 */
  blurDraft(): Promise<void>
  /** 草稿行里那条失败原因（宿主给的、已本地化）；没有草稿行或没出错返回 null */
  draftError(): Promise<string | null>
  /** 笔记本正文（.cm-content）文本；没有笔记为空串 */
  bodyText(): Promise<string>
  /** 等正文里出现特征串 —— 切换笔记之后先过这一关，免得读到上一份笔记的 DOM */
  waitBody(marker: string): Promise<void>
  /** 属性卡读数；当前笔记没有卡片为 null（槽位类字段要读先 fmCardPane.waitReady） */
  card(): Promise<KnowledgeCardShot | null>
  /** 属性卡的可编辑性读数；当前笔记没有卡片为 null */
  cardFields(): Promise<KnowledgeCardFieldsShot | null>
}

/** 这两个动作开的是 OS 文件管理器（隔离实例没有替换 shell）—— e2e 只读不选 */
const KNOWLEDGE_NEVER_PICK: readonly string[] = ['open-folder', 'reveal']

/**
 * 知识库树的读写探针 —— 「知识库」分组与项目组里的「项目知识库」文件夹画的是同一棵树
 * （app-shell KnowledgeTreeView，同一套 data-knowledge-* 锚点），区别只在挂在哪一块 DOM 下。
 * `scope` 是那一块容器的页内表达式（可能为 null/undefined —— 那就什么都读不到）。
 */
type KnowledgeTreeProbes = Pick<
  KnowledgePane,
  | 'dirs'
  | 'dirOpen'
  | 'setDirOpen'
  | 'rows'
  | 'openRow'
  | 'activeRow'
  | 'rowMenuShots'
  | 'pickRowMenu'
  | 'dirMenuShots'
  | 'pickDirMenu'
>

function knowledgeTreeProbes(main: CdpClient, scope: string, what: string): KnowledgeTreeProbes {
  const DIRS = `[...((${scope})?.querySelectorAll('[data-knowledge-dir]') ?? [])]`
  const ROWS = `[...((${scope})?.querySelectorAll('[data-knowledge-row]') ?? [])]`
  const DIR = (path: string): string =>
    `${DIRS}.find((el) => el.getAttribute('data-knowledge-dir') === ${JSON.stringify(path)})`
  const ROW = (path: string): string =>
    `${ROWS}.find((el) => el.getAttribute('data-knowledge-row') === ${JSON.stringify(path)})`
  const LABEL_OF = `((el) => (el.querySelector('span.truncate')?.textContent ?? '').trim())`

  const dirs = (): Promise<KnowledgeDirShot[]> =>
    main.eval<KnowledgeDirShot[]>(`${DIRS}.map((el) => ({
      path: el.getAttribute('data-knowledge-dir') ?? '',
      label: ${LABEL_OF}(el),
      depth: Number(el.style.getPropertyValue('--sb-depth') || 0),
      readonly: el.hasAttribute('data-knowledge-readonly'),
      // 行首图标 = 行里第一枚 svg（名字落在 class 上）；行尾的锁在 span[aria-label] 里，不算它
      icon: (el.querySelector('svg')?.getAttribute('class') ?? '').trim(),
      lock: !!el.querySelector('span[aria-label] svg')
    }))`)

  const dirOpen = (path: string): Promise<boolean> =>
    main.eval<boolean>(`(() => {
      const row = ${DIR(path)}
      // 目录行的下一个兄弟就是它的正文（AnimatedCollapse 根），展开态在那层的内联样式上
      return !!row && row.nextElementSibling?.style.gridTemplateRows === '1fr'
    })()`)

  const waitRow = async (path: string): Promise<void> => {
    await until(() => main.eval<boolean>(`!!${ROW(path)}`), `${what}: knowledge row "${path}"`)
  }

  const waitDir = async (path: string): Promise<void> => {
    await until(() => main.eval<boolean>(`!!${DIR(path)}`), `${what}: knowledge dir "${path}"`)
  }

  return {
    dirs,
    dirOpen,

    setDirOpen: async (path, open) => {
      await waitDir(path)
      if ((await dirOpen(path)) === open) return
      await main.eval(`${DIR(path)}.click()`)
      await until(
        async () => (await dirOpen(path)) === open,
        `${what}: knowledge dir "${path}" ${open ? 'expanded' : 'collapsed'}`
      )
      // 内联样式已落定，高度过渡（150ms）还在走 —— 等它走完再往下
      await sleep(200)
    },

    rows: () =>
      main.eval<KnowledgeRowShot[]>(`${ROWS}.map((el) => ({
        path: el.getAttribute('data-knowledge-row') ?? '',
        label: ${LABEL_OF}(el)
      }))`),

    openRow: async (path) => {
      await waitRow(path)
      await main.eval(`${ROW(path)}.click()`)
      await until(
        () => main.eval<boolean>(`(${ROW(path)}?.className ?? '').includes('bg-bg-active')`),
        `${what}: knowledge row "${path}" active`
      )
    },

    activeRow: () =>
      main.eval<string>(
        `${ROWS}.find((el) => el.className.includes('bg-bg-active'))?.getAttribute('data-knowledge-row') ?? ''`
      ),

    rowMenuShots: async (path) => {
      await waitRow(path)
      return openMenu(main, ROW(path), 'menu-button')
    },

    pickRowMenu: async (path, actionId) => {
      if (KNOWLEDGE_NEVER_PICK.includes(actionId)) {
        throw new Error(
          `refusing to pick "${actionId}" on knowledge row "${path}": it opens the real OS file manager`
        )
      }
      await waitRow(path)
      await pickFromMenu(main, ROW(path), actionId, `${what}: knowledge row "${path}"`)
    },

    dirMenuShots: async (path) => {
      await waitDir(path)
      return openMenu(main, DIR(path), 'menu-button')
    },

    pickDirMenu: async (path, actionId) => {
      await waitDir(path)
      await pickFromMenu(main, DIR(path), actionId, `${what}: knowledge dir "${path}"`)
    }
  }
}

/** 内联新建行（同一时刻整个侧栏至多一行 —— 分组与项目文件夹共用这一组探针） */
type KnowledgeDraftProbes = Pick<
  KnowledgePane,
  | 'draftKind'
  | 'draftValue'
  | 'typeDraft'
  | 'submitDraft'
  | 'cancelDraft'
  | 'blurDraft'
  | 'draftError'
>

function knowledgeDraftProbes(main: CdpClient): KnowledgeDraftProbes {
  const DRAFT = `document.querySelector('[data-knowledge-draft]')`
  const DRAFT_INPUT = `${DRAFT}?.querySelector('input')`

  /** 往草稿输入框上做点什么（草稿行不在就抛 —— 失焦即取消，失败点离真因近一点） */
  const onDraftInput = (body: string): Promise<unknown> =>
    main.eval(`(() => {
      const el = ${DRAFT_INPUT}
      if (!el) throw new Error('no knowledge draft row')
      ${body}
      return true
    })()`)

  const pressDraft = (key: string): Promise<unknown> =>
    onDraftInput(
      `el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }))`
    )

  return {
    draftKind: () =>
      main.eval<KnowledgeDraftKind | null>(
        `${DRAFT}?.getAttribute('data-knowledge-draft') ?? null`
      ),

    draftValue: () => main.eval<string | null>(`${DRAFT_INPUT}?.value ?? null`),

    typeDraft: async (text) => {
      // React 受控输入：直接赋 value 不会触发 onChange，得走原型上的 setter 再补一个 input 事件
      await onDraftInput(`
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, 'value'
        ).set
        setter.call(el, ${JSON.stringify(text)})
        el.dispatchEvent(new Event('input', { bubbles: true }))`)
    },

    submitDraft: async () => {
      await pressDraft('Enter')
    },
    cancelDraft: async () => {
      await pressDraft('Escape')
    },
    blurDraft: async () => {
      // 真失焦一下；但窗口没有 OS 焦点时 blur() 可能什么都不派发（元素并非 document.activeElement），
      // 而 React 19 的 onBlur 听的是根容器上的 focusout —— 补一个冒泡的，保证「点走一下」是确定性的
      await onDraftInput(`
        el.blur()
        el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))`)
    },

    draftError: () =>
      main.eval<string | null>(`(() => {
        const draft = ${DRAFT}
        if (!draft) return null
        // 草稿行 = 输入那层 +（失败时）下面那条红字；红字那层里没有 input
        const err = [...draft.children].find((c) => !c.querySelector('input'))
        return err ? (err.textContent ?? '').trim() : null
      })()`)
  }
}

export function knowledgePane(main: CdpClient): KnowledgePane {
  return inSidebarView(main, rawKnowledgePane(main), () => 'library')
}

function rawKnowledgePane(main: CdpClient): KnowledgePane {
  const sidebar = rawSidebarPane(main)
  const HEADER = `document.querySelector('div[class*="group/header"][data-group="knowledge"]')`
  // 分组正文 = 组头的下一个兄弟（AnimatedCollapse 的 grid 层）→ overflow 层 → SessionGroup 的内缩层
  const BODY = `${HEADER}?.nextElementSibling?.firstElementChild?.firstElementChild`
  // 行与目录只认**这一组**里的：项目库的行长在各项目组的文件夹里（projectKnowledgePane），锚点同名
  const GROUP = `${HEADER}?.nextElementSibling`
  const tree = knowledgeTreeProbes(main, GROUP, 'knowledge group')

  const bodyText = (): Promise<string> =>
    main.eval<string>(`document.querySelector('.cm-content')?.textContent ?? ''`)

  return {
    expand: async () => {
      await sidebar.setGroupExpanded('knowledge', true)
      // 清单是展开才拉的：正文有内容（行或空态文案）才算落定
      await until(
        () => main.eval<boolean>(`(${BODY}?.childElementCount ?? 0) > 0`),
        'knowledge group listed'
      )
    },

    ...tree,
    topDirs: async () => (await tree.dirs()).filter((d) => d.depth === 0),

    groupMenuIds: () => sidebar.groupMenuItems('knowledge'),
    refresh: () => sidebar.pickGroupMenu('knowledge', 'refresh'),
    newBase: () => sidebar.pickGroupMenu('knowledge', 'new-base'),

    ...knowledgeDraftProbes(main),

    bodyText,
    waitBody: async (marker) => {
      await until(
        async () => (await bodyText()).includes(marker),
        `knowledge note body shows ${JSON.stringify(marker)}`
      )
    },

    card: () =>
      main.eval<KnowledgeCardShot | null>(`(() => {
        const card = document.querySelector('.cm-shuvix-fmcard')
        if (!card) return null
        const status = card.querySelector('.cm-shuvix-fmcard-status')
        return {
          badge: (card.querySelector('.cm-shuvix-fmcard-badge')?.textContent ?? '').trim(),
          selects: [...card.querySelectorAll('.cm-shuvix-fmcard-row')]
            .map((r) => ({ key: r.dataset.key ?? '', sel: r.querySelector('.cm-shuvix-fmcard-enum select') }))
            .filter((x) => x.sel)
            .map((x) => ({ key: x.key, value: x.sel.value })),
          status: status ? { hidden: status.hidden, className: status.className } : null
        }
      })()`),

    cardFields: () =>
      main.eval<KnowledgeCardFieldsShot | null>(`(() => {
        const card = document.querySelector('.cm-shuvix-fmcard')
        if (!card) return null
        // 文本字段是 textarea（描述这类长文本在单行框里会被裁掉），槽位类字段是 input ——
        // 两者共用 .cm-shuvix-fmcard-input 这个类，也都有 .disabled
        const inputs = [...card.querySelectorAll('.cm-shuvix-fmcard-input')]
        return {
          selects: [...card.querySelectorAll('.cm-shuvix-fmcard-row')]
            .map((r) => ({ key: r.dataset.key ?? '', sel: r.querySelector('.cm-shuvix-fmcard-enum select') }))
            .filter((x) => x.sel)
            .map((x) => ({ key: x.key, disabled: x.sel.disabled })),
          inputs: inputs.length,
          inputsDisabled: inputs.filter((i) => i.disabled).length
        }
      })()`),

    // 只读笔记本的两个读数与注册表笔记共用一份实现（见 notebookReadOnlyProbes）
    ...notebookReadOnlyProbes(main)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 项目组里的「项目知识库」文件夹（app-shell ProjectKnowledgeFolder）
//
// 锚点：文件夹行 `[data-project-knowledge=<projectId>]`（标签是本地化文案 `sidebar.projectKnowledge`，
// 条目数 > 0 时标签旁一个数字，悬停提示 `sidebar.projectKnowledgeHint`）。它长在项目组的正文里、
// 会话行之前；临时组没有它。文件夹行的下一个兄弟是它的正文（AnimatedCollapse 根），里面是与「知识库」
// 分组同一棵树（同名的 data-knowledge-* 锚点），所以树的读写探针与 knowledgePane 共用一份，只换作用域。
//
// 扫描：项目组展开时扫一次；之后窗口聚焦 / `knowledge.changed` / 文件夹每次展开重扫 —— 磁盘外写入
// 不广播，事后写的要 `reopen()`（收起再展开）才看得到。

/** 文件夹行的读数 */
export interface ProjectKnowledgeFolderShot {
  /** 行上的标签（本地化的 `sidebar.projectKnowledge`） */
  label: string
  /** 标签旁的条目数；为 0 时那个数字不画 → null */
  count: number | null
  /** 悬停提示（行的 title） */
  title: string
  /** 文件夹是否展开 */
  open: boolean
}

export interface ProjectKnowledgePane extends KnowledgeTreeProbes, KnowledgeDraftProbes {
  /** 展开那个项目组（文件夹的清单只在组展开时才扫） */
  expandGroup(): Promise<void>
  /** 这个项目的文件夹行在不在 DOM 里 */
  present(): Promise<boolean>
  /** 文件夹行读数；不在为 null */
  folder(): Promise<ProjectKnowledgeFolderShot | null>
  /** 把文件夹设成指定展开态并等它落定（幂等；展开即重扫） */
  setOpen(open: boolean): Promise<void>
  /** 收起再展开一次 —— 磁盘外写入之后让它重扫 */
  reopen(): Promise<void>
  /** 文件夹正文的文字（空库时是 `sidebar.projectKnowledgeEmpty`）；正文不在为空串 */
  bodyText(): Promise<string>
  /** 文件夹行菜单的原始 items（开一次 ⋮、不选任何项）；⋮ 不在返回 null */
  menuShots(via?: MenuVia): Promise<MenuItemShot[] | null>
  /** 开文件夹行的 ⋮ 并选中一项（自带「该项真的在菜单里」的核对） */
  pickMenu(actionId: string): Promise<void>
}

/** 侧栏里全部「项目知识库」文件夹行挂的项目 id（DOM 序） */
export function projectKnowledgeFolderIds(main: CdpClient): Promise<string[]> {
  return main.eval<string[]>(
    `[...document.querySelectorAll('[data-project-knowledge]')].map((el) => el.getAttribute('data-project-knowledge') ?? '')`
  )
}

export function projectKnowledgePane(
  main: CdpClient,
  project: { id: string; name: string }
): ProjectKnowledgePane {
  return inSessionsView(main, rawProjectKnowledgePane(main, project))
}

function rawProjectKnowledgePane(
  main: CdpClient,
  project: { id: string; name: string }
): ProjectKnowledgePane {
  const sidebar = rawSidebarPane(main)
  const FOLDER = `[...document.querySelectorAll('[data-project-knowledge]')].find(
    (el) => el.getAttribute('data-project-knowledge') === ${JSON.stringify(project.id)}
  )`
  /** 文件夹正文 = 文件夹行的下一个兄弟（AnimatedCollapse 根） */
  const BODY = `${FOLDER}?.nextElementSibling`
  const what = `project knowledge "${project.name}"`
  const tree = knowledgeTreeProbes(main, BODY, what)

  const folder = (): Promise<ProjectKnowledgeFolderShot | null> =>
    main.eval<ProjectKnowledgeFolderShot | null>(`(() => {
      const el = ${FOLDER}
      if (!el) return null
      const label = (el.querySelector('span.truncate')?.textContent ?? '').trim()
      const num = el.querySelector('span.tabular-nums')
      return {
        label,
        count: num ? Number((num.textContent ?? '').trim()) : null,
        title: el.getAttribute('title') ?? '',
        open: el.nextElementSibling?.style.gridTemplateRows === '1fr'
      }
    })()`)

  const waitFolder = async (): Promise<void> => {
    await until(() => main.eval<boolean>(`!!${FOLDER}`), `${what} folder row`)
  }

  const setOpen = async (open: boolean): Promise<void> => {
    await waitFolder()
    if ((await folder())?.open === open) return
    await main.eval(`${FOLDER}.click()`)
    await until(
      async () => (await folder())?.open === open,
      `${what} folder ${open ? 'expanded' : 'collapsed'}`
    )
    await sleep(200)
  }

  return {
    ...tree,
    ...knowledgeDraftProbes(main),

    expandGroup: () => sidebar.setGroupExpanded({ project: project.name }, true),
    present: () => main.eval<boolean>(`!!${FOLDER}`),
    folder,
    setOpen,
    reopen: async () => {
      await setOpen(false)
      await setOpen(true)
    },
    bodyText: () => main.eval<string>(`(${BODY}?.textContent ?? '').trim()`),
    menuShots: async (via = 'menu-button') => {
      await waitFolder()
      return openMenu(main, FOLDER, via)
    },
    pickMenu: async (actionId) => {
      await waitFolder()
      await pickFromMenu(main, FOLDER, actionId, `${what} folder`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 说明气泡（InfoHint）与设置窗的 tab 导航
//
// 2026-09-17 起设置页的说明不再铺成正文，而是标题旁一个问号 + 悬浮/聚焦才展开的气泡
// （SettingsPrimitives 的 `InfoHint`）。屏幕上的判据因此从「这段字在不在」变成三件事：
// 收起时它**不在 DOM 里**、展开后它挂在 `document.body` 上（portal，逃出卡片的
// `overflow-hidden`）、按 `aria-describedby` 认得出它属于哪个问号。
//
// 定位一律从**标题文本**出发：SettingsSection 的 `<h3>` 与 SettingsRow 的标题行都把标题写成
// 直接文本子节点，认它比认 class 稳（那些 class 是 Tailwind 原子类，改个内边距就变）。标题
// 本身是本地化的，所以调用方传三语候选，命中任一即可。

/** 展开态下一个说明气泡的快照 */
export interface InfoHintShot {
  /** 气泡里的文字 */
  text: string
  /** 气泡挂在哪个元素下 —— portal 的判据（'BODY' = 直接挂在 document.body 上） */
  parentTag: string
  /** 视口坐标下的矩形 */
  rect: { top: number; left: number; right: number; bottom: number; width: number; height: number }
  /** 计算样式的 visibility：锚点整个滚出视野时实现把它置 hidden，元素本身仍挂着 */
  visibility: string
  /** 计算样式的 z-index —— 「有没有掉到弹窗遮罩之下」的判据（气泡是 pointer-events-none，遮挡看不出来） */
  zIndex: number
  /** 触发钮的 `aria-describedby` 是不是正好指向这个气泡 */
  describedBy: boolean
}

/** 触发钮的无障碍接线（只读属性，不触发任何事件） */
export interface InfoHintA11y {
  /** 读屏念出来的名字 —— 空串或裸键（`common.info`）都算坏了 */
  ariaLabel: string
  /** 收起时该没有这个属性（读作 ''）；展开时是气泡的 id */
  describedBy: string
  /** tooltip 不是展开/收起某块内容的控件，不该有这个属性 */
  hasAriaExpanded: boolean
  /** 焦点此刻在不在这个按钮上 */
  focused: boolean
}

/** 所在滚动容器的滚动余量 */
export interface HintScrollRoom {
  scrollTop: number
  /** 还能往下滚多少（0 = 已经到底或根本滚不动） */
  down: number
  /** 还能往上滚多少 */
  up: number
}

export interface InfoHintPane {
  /** 窗口里此刻**看得见**的文字（`innerText`）—— 「说明有没有铺在页面上」的判据 */
  visibleText(): Promise<string>
  /** 整个文档里展开着的气泡个数（收起的气泡不在 DOM 里，所以 0 = 一个都没展开） */
  openTips(): Promise<number>
  /** 这一行 / 这一节标题里问号的个数（0 = 这里没有说明）；找不到这个标题时抛 */
  count(titles: string[]): Promise<number>
  /** 等这个标题上屏（设置窗刚开出来时 React 还没挂完） */
  waitRow(titles: string[]): Promise<void>
  /**
   * 这一行 `subtitle` 的文字（没有就是 ''）—— 与 `count` 正好是一对：
   * 「这一行自己的内容」照旧铺在标题下方，「这一行是干嘛的」才收进问号。
   */
  subtitleOf(titles: string[]): Promise<string>
  /** 悬浮展开并等气泡上屏 —— **不**收起（后续还要读几何） */
  hoverOpen(titles: string[]): Promise<InfoHintShot>
  /** 移开鼠标（收起悬浮打开的那一个） */
  hoverOut(titles: string[]): Promise<void>
  /** 真 `focus()` 展开并等气泡上屏；一直没上屏时回 null */
  focus(titles: string[]): Promise<InfoHintShot | null>
  /** `blur()` 触发钮 */
  blur(titles: string[]): Promise<void>
  /** 此刻的快照，不触发任何事件；气泡不在 DOM 里时 null */
  peek(titles: string[]): Promise<InfoHintShot | null>
  /** 等这个问号的气泡从 DOM 里消失 */
  waitClosed(titles: string[]): Promise<void>
  a11y(titles: string[]): Promise<InfoHintA11y>
  /** 往触发钮上派一个真 keydown（冒泡到 document —— Escape 的监听挂在那儿） */
  pressKey(titles: string[], key: string): Promise<void>
  /** 触发钮（= 气泡的锚点）此刻的视口矩形 —— 位移与「贴不贴着锚点」的判据 */
  anchorRect(
    titles: string[]
  ): Promise<{ top: number; bottom: number; left: number; width: number }>
  /** 触发钮所在滚动容器的余量 —— 「这条用例在这个窗口里跑不跑得动」的前置判据 */
  scrollRoom(titles: string[]): Promise<HintScrollRoom>
  /** 滚动触发钮所在的滚动容器，回**实际**滚动的量（滚不动就是 0） */
  scrollBy(titles: string[], dy: number): Promise<number>
  /** 视口尺寸（气泡守不守得住 8px 边距要拿它比） */
  viewport(): Promise<{ width: number; height: number }>
}

/**
 * 说明气泡读取器。`scope` 是一个求值为 Element / Document 的**页内表达式**，用来把查找
 * 限制在某个容器里 —— 会话设置面板同时存在两份（弹窗里一份、空会话聊天区内联一份），
 * 裸查 document 会读到先出现的那一张。
 */
export function infoHintPane(client: CdpClient, scope = 'document'): InfoHintPane {
  /**
   * 标题命中的那一行（找不到为 null）：SettingsSection 的标题写在 `<h3>` 里、问号是它的**兄弟**，
   * 所以那一支往上取一层；SettingsRow / SettingsBlock 的标题行自己就装着问号。
   */
  const titleLine = (titles: string[]): string => `(() => {
    const want = ${JSON.stringify(titles)}
    const root = ${scope}
    const host = root && [...root.querySelectorAll('h3, div')].find((el) =>
      [...el.childNodes].some((n) => n.nodeType === 3 && want.includes((n.textContent ?? '').trim()))
    )
    if (!host) return null
    return host.tagName === 'H3' ? host.parentElement : host
  })()`

  /** 这一行里的那个问号（找不到行、或这一行没有说明时为 null；无标题 Tab 面板回落到对应选中 Tab 下的卡片外问号） */
  const btn = (titles: string[]): string => `(() => {
    const line = ${titleLine(titles)}
    if (line) return line.querySelector('[data-info-hint]')
    const want = ${JSON.stringify(titles)}
    const root = ${scope}
    const activeTab = root && [...root.querySelectorAll('[role="tab"][aria-selected="true"]')].find((el) =>
      want.includes((el.textContent ?? '').trim())
    )
    if (!activeTab) return null
    for (const sec of root.querySelectorAll('section')) {
      for (const child of sec.children) {
        if (child.hasAttribute('data-settings-card')) continue
        const found = child.querySelector('[data-info-hint]')
        if (found) return found
      }
    }
    return null
  })()`

  /** 该问号此刻的气泡快照（按 aria-describedby 精确取，不认 document 里的第一个） */
  const shotOf = (titles: string[]): string => `(() => {
    const b = ${btn(titles)}
    if (!b) return null
    const id = b.getAttribute('aria-describedby')
    const tip = id ? document.getElementById(id) : null
    if (!tip) return null
    const r = tip.getBoundingClientRect()
    return {
      text: (tip.textContent ?? '').trim(),
      parentTag: tip.parentElement ? tip.parentElement.tagName : '',
      rect: { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      visibility: getComputedStyle(tip).visibility,
      zIndex: Number(getComputedStyle(tip).zIndex) || 0,
      describedBy: true
    }
  })()`

  /** 问号所在的滚动容器（往上找第一个真能滚的祖先） */
  const scroller = (titles: string[]): string => `(() => {
    const b = ${btn(titles)}
    for (let p = b && b.parentElement; p; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY
      if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p
    }
    return null
  })()`

  const peek = (titles: string[]): Promise<InfoHintShot | null> =>
    client.eval<InfoHintShot | null>(shotOf(titles))

  /** 反复触发 open 直到气泡上屏（事件 → setState → 重渲染 → useLayoutEffect 定位，都是异步的） */
  const openWith = async (
    titles: string[],
    fire: string,
    what: string
  ): Promise<InfoHintShot | null> =>
    client.eval<InfoHintShot | null>(`(async () => {
      const b = ${btn(titles)}
      if (!b) throw new Error('info hint not found: ' + ${JSON.stringify(what)})
      let shot = null
      for (let attempt = 0; attempt < 5 && !shot; attempt++) {
        ${fire}
        for (let i = 0; i < 20 && !shot; i++) {
          shot = ${shotOf(titles)}
          if (!shot) await new Promise((r) => setTimeout(r, 10))
        }
      }
      return shot
    })()`)

  // React 的 onMouseEnter / onMouseLeave 是从 mouseover / mouseout 合成的（relatedTarget 在
  // 子树外才算进出），所以派 mouseover / mouseout —— mouseenter React 根本不监听
  const MOUSE = (type: string): string =>
    `b.dispatchEvent(new MouseEvent(${JSON.stringify(type)}, { bubbles: true, cancelable: true, relatedTarget: document.body }))`

  const count = (titles: string[]): Promise<number> =>
    client.eval<number>(`(() => {
      const line = ${titleLine(titles)}
      if (line) return line.querySelectorAll('[data-info-hint]').length
      const b = ${btn(titles)}
      if (b) return 1
      throw new Error('settings title not on screen: ' + ${JSON.stringify(titles.join(' / '))})
    })()`)

  return {
    visibleText: () => client.eval<string>('document.body.innerText'),
    openTips: () => client.eval<number>(`document.querySelectorAll('[data-info-tip]').length`),

    count,
    waitRow: async (titles) => {
      await until(
        async () => {
          await count(titles)
          return true
        },
        `settings title on screen: ${titles.join(' / ')}`
      )
    },

    // 标题行的下一个兄弟就是 subtitle 那一层（SettingsRow / SettingsBlock 同一形状；
    // 分节标题没有 subtitle 这回事，也就不会有人拿 `<h3>` 的标题来问）
    subtitleOf: (titles) =>
      client.eval<string>(`(() => {
        const line = ${titleLine(titles)}
        const sub = line && line.nextElementSibling
        return sub ? (sub.textContent ?? '').trim() : ''
      })()`),

    hoverOpen: async (titles) => {
      const shot = await openWith(titles, MOUSE('mouseover'), titles.join(' / '))
      if (!shot) throw new Error(`info hint never opened on hover: ${titles.join(' / ')}`)
      return shot
    },
    hoverOut: async (titles) => {
      await client.eval(`(() => {
        const b = ${btn(titles)}
        if (b) ${MOUSE('mouseout')}
        return true
      })()`)
    },

    focus: async (titles) => {
      // 设置窗口不一定是系统里有焦点的那个：没有焦点的页面里 focus() 只挪 activeElement、不派发 focus 事件，
      // 气泡就不会开。焦点仿真让页面认为自己有焦点（只在这条 CDP 连接上生效，与 notebookEditorPane.typeAtEnd 同理）
      await client.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      return openWith(titles, 'b.focus()', titles.join(' / '))
    },
    blur: async (titles) => {
      await client.eval(`(() => {
        const b = ${btn(titles)}
        if (b) b.blur()
        return true
      })()`)
    },

    peek,
    waitClosed: async (titles) => {
      await until(
        async () => ((await peek(titles)) === null ? true : null),
        `info hint closed: ${titles.join(' / ')}`
      )
    },

    a11y: (titles) =>
      client.eval<InfoHintA11y>(`(() => {
        const b = ${btn(titles)}
        if (!b) throw new Error('info hint not found')
        return {
          ariaLabel: b.getAttribute('aria-label') ?? '',
          describedBy: b.getAttribute('aria-describedby') ?? '',
          hasAriaExpanded: b.hasAttribute('aria-expanded'),
          focused: document.activeElement === b
        }
      })()`),

    pressKey: async (titles, key) => {
      await client.eval(`(() => {
        const b = ${btn(titles)}
        if (!b) throw new Error('info hint not found')
        b.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))
        return true
      })()`)
    },

    anchorRect: (titles) =>
      client.eval<{ top: number; bottom: number; left: number; width: number }>(`(() => {
        const b = ${btn(titles)}
        if (!b) throw new Error('info hint not found')
        const r = b.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom, left: r.left, width: r.width }
      })()`),

    scrollRoom: (titles) =>
      client.eval<HintScrollRoom>(`(() => {
        const s = ${scroller(titles)}
        if (!s) return { scrollTop: 0, down: 0, up: 0 }
        return {
          scrollTop: s.scrollTop,
          down: s.scrollHeight - s.clientHeight - s.scrollTop,
          up: s.scrollTop
        }
      })()`),

    scrollBy: (titles, dy) =>
      client.eval<number>(`(() => {
        const s = ${scroller(titles)}
        if (!s) return 0
        const before = s.scrollTop
        s.scrollTop = before + ${dy}
        return s.scrollTop - before
      })()`),

    viewport: () =>
      client.eval<{ width: number; height: number }>(
        '({ width: window.innerWidth, height: window.innerHeight })'
      )
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 笔记本 live preview 里的 ```svg 图（atomic-editor 的 svg-blocks）
//
// 锚点：widget 自己的两个类名 `.cm-atomic-svg`（外壳）/ `.cm-atomic-svg-figure`（外框）。
// 这里只放两样单测够不着的东西 —— **级联**（happy-dom 不做级联，`var(--viz-1)` 在那里
// 永远解析不出颜色）与**布局**（happy-dom 的 getBoundingClientRect 全是 0）。

/** 一张已上屏的图的取样：颜色 + 两个盒子的几何 */
export interface SvgFigureShot {
  /** 图里第一个 `<rect>` 的 computed fill（Chromium 归一成 `rgb(r, g, b)`） */
  rectFill: string
  /** `<svg>` 自己的渲染矩形 */
  svg: { width: number; height: number; left: number; right: number; top: number; bottom: number }
  /** 外框的**内容盒**（border + padding 之内）—— 图整个落在里面才没被 overflow:hidden 切掉 */
  frame: { width: number; height: number; left: number; right: number; top: number; bottom: number }
  /** 根字号：CSS 上限写成 rem，换算成 px 才能比 */
  rootFontSize: number
}

export interface SvgFigurePane {
  /** 等图真正画出来（`.cm-atomic-svg-figure` 里有 `<svg>`；错误卡里没有） */
  waitFigure(): Promise<void>
  shot(): Promise<SvgFigureShot>
  /**
   * 当前生效的设计令牌值 —— 拿一个探针元素把 `var(--viz-1)` 交给浏览器解析再读 computed
   * color。不直接读 `--viz-1`：自定义属性回的是原始 token 串（`light-dark(#…, #…)`），
   * 而明暗哪一档生效取决于元素实际的 color-scheme。
   */
  tokenColor(token: string): Promise<string>
}

export function svgFigurePane(main: CdpClient): SvgFigurePane {
  const FIGURE = `document.querySelector('.cm-atomic-svg-figure')`
  const SVG = `document.querySelector('.cm-atomic-svg-figure svg')`

  return {
    waitFigure: async () => {
      await until(() => main.eval<boolean>(`${SVG} !== null`), 'svg figure rendered in notebook')
    },
    shot: () =>
      main.eval<SvgFigureShot>(`(() => {
        const fig = ${FIGURE}
        const svg = ${SVG}
        const rect = svg.querySelector('rect')
        const px = (v) => parseFloat(v) || 0
        const fr = fig.getBoundingClientRect()
        const cs = getComputedStyle(fig)
        const left = fr.left + px(cs.borderLeftWidth) + px(cs.paddingLeft)
        const right = fr.right - px(cs.borderRightWidth) - px(cs.paddingRight)
        const top = fr.top + px(cs.borderTopWidth) + px(cs.paddingTop)
        const bottom = fr.bottom - px(cs.borderBottomWidth) - px(cs.paddingBottom)
        const sr = svg.getBoundingClientRect()
        return {
          rectFill: rect ? getComputedStyle(rect).fill : '',
          svg: {
            width: sr.width, height: sr.height,
            left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom
          },
          frame: {
            width: right - left, height: bottom - top,
            left, right, top, bottom
          },
          rootFontSize: px(getComputedStyle(document.documentElement).fontSize)
        }
      })()`),
    tokenColor: (token) =>
      main.eval<string>(`(() => {
        const probe = document.createElement('span')
        probe.style.color = 'var(${token})'
        document.body.appendChild(probe)
        const color = getComputedStyle(probe).color
        probe.remove()
        return color
      })()`)
  }
}

/** 设置窗口的导航（左侧 tab 栏 + 「LLM 工具」页自己的工具子页栏） */
export interface SettingsNavPane {
  /** 切到某个 tab（按本地化标签认，三语候选命中任一） */
  selectTab(labels: string[]): Promise<void>
  /** 切到「LLM 工具」页左侧的某个工具子页（标签取自 `tools.definitions()` 的 label/name） */
  selectToolSubTab(label: string): Promise<void>
  /**
   * 「LLM 工具」页左侧子页列的全部标签（DOM 序）—— 等到列表非空才回。
   * 列是这一页的 `w-[220px]` 导航列；调用前先切到这一页（selectTab）。
   */
  toolSubTabLabels(): Promise<string[]>
}

/**
 * `openSettings(tab)` 对**已存在**的窗口只聚焦、不切 tab，所以同一个实例里换 tab 只能点。
 * 按标签文本认按钮：tab 的 id 在 DOM 上没有留痕，而 class 全是 Tailwind 原子类。
 */
export function settingsNavPane(settings: CdpClient): SettingsNavPane {
  const clickButton = async (labels: string[], what: string): Promise<void> => {
    const expr = `[...document.querySelectorAll('button')].find((b) =>
      ${JSON.stringify(labels)}.includes((b.textContent ?? '').trim()))`
    await until(() => settings.eval<boolean>(`!!(${expr})`), `${what} button`)
    await settings.eval(`(() => { ${expr}.click(); return true })()`)
  }
  return {
    selectTab: (labels) => clickButton(labels, `settings tab ${labels.join(' / ')}`),
    selectToolSubTab: (label) => clickButton([label], `tool sub-tab ${label}`),
    toolSubTabLabels: () =>
      until(async () => {
        const labels = await settings.eval<string[]>(
          `[...(document.querySelector('div[class*="w-[220px]"]')?.querySelectorAll('button') ?? [])]
            .map((b) => (b.querySelector('.font-medium')?.textContent ?? b.textContent ?? '').trim())`
        )
        return labels.length > 0 ? labels : null
      }, 'LLM tools sub-tab column')
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 设置窗口「MCP」页（McpClientPanel；openSettings('mcp') 后调用）
//
// 锚点：行根 `[data-mcp-server=<name>]`，展开区里宿主附加的设置 `[data-mcp-server-extra=<name>]`
// （桌面：内置 browser 那一行挂着 BrowserSettingsLink —— 打开浏览器窗口设置页的入口）。行内按钮按**图标**认（重连
// refresh-cw / 编辑 pencil / 删除 trash-2），启用开关是行尾 `span[title]` 里的 Toggle，开的判据是
// 它的 `bg-accent` 背景（关是 bg-bg-hover）。文案是 i18n 产物，一律不钉。
//
// 列表每 3 秒轮询一次 `mcp.list()`，所以状态类断言一律 `until`。只能同时展开一行。

/** MCP 设置页里一台服务器那一行的快照 */
export interface McpRowShot {
  name: string
  /** 「内置」徽章（琥珀色那枚）在不在 */
  builtinBadge: boolean
  /** 头行里的「实验」小标签（`data-experimental` 的值，即实验功能 id）；没有 → null。目前没有哪一台内置 server 带 */
  experimental: string | null
  /** 类型徽章上的字（stdio / http / inproc） */
  typeBadge: string
  /** 名字下面那行状态文字（「未启动」/「已连接 · 22 个工具」…，随界面语言变） */
  statusText: string
  hasReconnect: boolean
  hasEdit: boolean
  deleteDisabled: boolean
  /** 删除按钮的 title（内置行是「不能删」的说明） */
  deleteTitle: string
  /** 启用开关是开着的 */
  enabledOn: boolean
  expanded: boolean
}

/**
 * 展开区里宿主附加设置（`data-mcp-server-extra`）的快照；这一行没有附加设置时 `present: false`。
 * 除 `present` 外的字段按旧的浏览器面板（行为一节 + 已保存站点一节）的结构读 —— 那块面板 2026-10-16 已搬进
 * 浏览器窗口的设置页，`browser` 行如今只剩入口，用 `browserSettingsLink()` 读它。
 */
export interface McpExtraShot {
  present: boolean
  /** 附加设置里各分节的标题（h3，DOM 序） */
  sectionTitles: string[]
  /** 第一节里第一颗开关（浏览器：忽略证书错误）的开合；没有开关时为 null */
  firstToggleOn: boolean | null
  /** 三角警告（`lucide-triangle-alert`）在不在 —— 忽略证书错误打开后才出现 */
  warning: boolean
  /** 「已保存站点」一节里的站点（等宽的 host 文字，DOM 序） */
  sites: string[]
  /** 那一节的空态文字（有站点时为空串） */
  sitesEmptyText: string
}

export interface McpSettingsPane {
  /** 全部行（DOM 序 = 显示顺序：内置置顶） */
  rows(): Promise<McpRowShot[]>
  /** 某一行（不在为 null） */
  row(name: string): Promise<McpRowShot | null>
  /** 等某一行上屏 */
  waitRow(name: string): Promise<McpRowShot>
  /** 展开 / 收起某一行（幂等） */
  setExpanded(name: string, expanded: boolean): Promise<void>
  /** 展开区里列出的工具名（去掉 `mcp__<server>__` 前缀的那一截；没展开时为空） */
  expandedToolNames(name: string): Promise<string[]>
  /** 展开区里宿主附加设置的快照 */
  extra(name: string): Promise<McpExtraShot>
  /** 内置 `browser` 行展开区里那块「浏览器设置」入口（BrowserSettingsLink）的快照 */
  browserSettingsLink(): Promise<McpBrowserLinkShot>
  /** 点那块入口里的「打开浏览器设置」（开浏览器窗口并打开 shuvix://settings） */
  openBrowserSettings(): Promise<void>
  /** 点某一行的启用开关 */
  clickEnabled(name: string): Promise<void>
}

/**
 * 内置 `browser` 行展开区（2026-10-16 起只剩一个入口，浏览器自己的设置在浏览器窗口的 shuvix://settings）：
 * 锚点 = `[data-mcp-server-extra="browser"]` 里的 `[data-browser-settings-link]`，按钮 =
 * `[data-open-browser-settings]`。开关 / 站点列表 / 输入框按数量报，好断「一个都没有」。
 */
export interface McpBrowserLinkShot {
  /** 展开区里有这块入口 */
  present: boolean
  /** 入口里有「打开浏览器设置」按钮 */
  openButton: boolean
  /** 展开区里的开关（Toggle：`button.rounded-full`）个数 */
  toggles: number
  /** 展开区里的站点行（`[data-site-row]` 或旧面板的等宽 host 文字）个数 */
  siteRows: number
  /** 展开区里的输入框 / 下拉框个数 */
  inputs: number
}

export function mcpSettingsPane(settings: CdpClient): McpSettingsPane {
  const ROW = (name: string): string =>
    `[...document.querySelectorAll('[data-mcp-server]')]
      .find((el) => el.getAttribute('data-mcp-server') === ${JSON.stringify(name)})`
  const EXTRA = (name: string): string =>
    `[...document.querySelectorAll('[data-mcp-server-extra]')]
      .find((el) => el.getAttribute('data-mcp-server-extra') === ${JSON.stringify(name)})`
  // 展开区 = 行根里头行之后那块 py-3 的容器（头行自己也是 px-4 py-3，所以跳过第一个子节点；
  // 两者之间可能夹着一条 py-2 的错误行）
  const BODY = (rowExpr: string): string =>
    `[...((${rowExpr})?.children ?? [])].slice(1).find((c) => c.classList.contains('py-3'))`
  const ROW_SHOT = `(el) => {
    const head = el.firstElementChild
    const btns = [...(head?.querySelectorAll('button') ?? [])]
    const byIcon = (cls) => btns.find((b) => b.querySelector('.' + cls))
    const del = byIcon('lucide-trash-2')
    const toggle = head?.querySelector('span[title] > button')
    const badges = [...(head?.querySelectorAll('span.rounded-md') ?? [])]
    return {
      name: el.getAttribute('data-mcp-server') ?? '',
      builtinBadge: badges.some((b) => b.className.includes('text-amber-500')),
      experimental: head?.querySelector('[data-experimental]')?.getAttribute('data-experimental') ?? null,
      typeBadge: (badges.find((b) => b.className.includes('bg-bg-tertiary'))?.textContent ?? '').trim(),
      statusText: (head?.querySelector('div.min-w-0.flex-1')?.lastElementChild?.textContent ?? '').trim(),
      hasReconnect: !!byIcon('lucide-refresh-cw'),
      hasEdit: !!byIcon('lucide-pencil'),
      deleteDisabled: !!del?.disabled,
      deleteTitle: del?.getAttribute('title') ?? '',
      enabledOn: !!toggle && toggle.className.includes('bg-accent'),
      expanded: !!(${BODY('el')})
    }
  }`
  const rows = (): Promise<McpRowShot[]> =>
    settings.eval<McpRowShot[]>(
      `[...document.querySelectorAll('[data-mcp-server]')].map(${ROW_SHOT})`
    )
  const row = async (name: string): Promise<McpRowShot | null> =>
    (await rows()).find((r) => r.name === name) ?? null
  const clickInRow = async (name: string, expr: string, what: string): Promise<void> => {
    const ok = await settings.eval<boolean>(`(() => {
      const el = ${ROW(name)}
      const target = el ? (${expr}) : null
      if (!target) return false
      target.click()
      return true
    })()`)
    if (!ok) throw new Error(`mcp settings: ${what} of "${name}" not found`)
    await sleep(200)
  }
  return {
    rows,
    row,
    waitRow: (name) => until(() => row(name), `mcp settings row "${name}"`),
    setExpanded: async (name, expanded) => {
      const now = await until(() => row(name), `mcp settings row "${name}"`)
      if (now.expanded === expanded) return
      // 行首那颗 chevron 按钮开合展开区
      await clickInRow(name, `el.firstElementChild?.querySelector('button')`, 'expand chevron')
      await until(
        async () => (await row(name))?.expanded === expanded,
        `mcp row "${name}" ${expanded ? 'expanded' : 'collapsed'}`
      )
    },
    expandedToolNames: (name) =>
      settings.eval<string[]>(
        `[...((${BODY(ROW(name))})?.querySelectorAll('span.text-purple-300') ?? [])]
          .map((s) => (s.textContent ?? '').trim())`
      ),
    extra: (name) =>
      settings.eval<McpExtraShot>(`(() => {
        const extra = ${EXTRA(name)}
        if (!extra) {
          return { present: false, sectionTitles: [], firstToggleOn: null, warning: false, sites: [], sitesEmptyText: '' }
        }
        const sections = [...extra.querySelectorAll('section')]
        const toggle = sections[0]?.querySelector('button.rounded-full')
        const sites = sections[1]
        return {
          present: true,
          sectionTitles: sections.map((s) => (s.querySelector('h3')?.textContent ?? '').trim()),
          firstToggleOn: toggle ? toggle.className.includes('bg-accent') : null,
          warning: !!extra.querySelector('.lucide-triangle-alert'),
          sites: [...(sites?.querySelectorAll('span.font-mono') ?? [])].map((s) => (s.textContent ?? '').trim()),
          sitesEmptyText: (sites?.querySelector('div.text-center')?.textContent ?? '').trim()
        }
      })()`),
    browserSettingsLink: () =>
      settings.eval<McpBrowserLinkShot>(`(() => {
        const extra = ${EXTRA('browser')}
        const link = extra?.querySelector('[data-browser-settings-link]')
        return {
          present: !!link,
          openButton: !!link?.querySelector('[data-open-browser-settings]'),
          toggles: extra?.querySelectorAll('button.rounded-full').length ?? 0,
          siteRows:
            (extra?.querySelectorAll('[data-site-row]').length ?? 0) +
            (extra?.querySelectorAll('span.font-mono').length ?? 0),
          inputs: extra?.querySelectorAll('input, select').length ?? 0
        }
      })()`),
    openBrowserSettings: async () => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = (${EXTRA('browser')})?.querySelector('[data-open-browser-settings]')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error('mcp settings: "Open browser settings" not in the browser row')
      await sleep(200)
    },
    clickEnabled: (name) =>
      clickInRow(
        name,
        `el.firstElementChild?.querySelector('span[title] > button')`,
        'enable toggle'
      )
  }
}

// ─────────────────────────────────────────────────────────────────────────
// MCP 页内置 `database` 那一行展开区里的「已保存的连接」（DatabaseConnectionsSettings）与它的
// 添加 / 编辑弹窗（DbCredentialDialog）。先 `mcpSettingsPane(...).setExpanded('database', true)`。
//
// **不要拿 `mcpSettingsPane.extra()` 读它**：那个快照按浏览器面板的两节结构写死（第二节 = 已保存
// 站点），它的 `warning` 找的是 `lucide-triangle-alert`，而这一块的安全警告是**一直在**的。
//
// 锚点：块根 = `[data-mcp-server-extra="database"]`；节 = 其中唯一的 `section`（标题 h3、问号、
// 右上角「添加」、preamble 里的三角警告、圆角卡片）；卡片里每个直接子节点是一行 SettingsRow
// （标题行 = 名字 `span.truncate` + 徽章 `span.rounded-md`，库类型徽章蓝、只读徽章绿；subtitle 里
// 等宽的 `user@host:port/db`；行尾是 pencil / trash-2 两颗图标，点了删除垃圾桶原地换成「确认 /
// 取消」两颗文字按钮，确认在前，编辑图标留着）。空态是卡片里 `div.text-center` 的两段 `p`。
//
// 弹窗 = 块里的 `.dialog-panel`（固定定位的遮罩就渲染在这一块里）：头部 h3；表单里恰好六个
// `input`，DOM 序 = 名称、主机、端口、用户名、密码、库名；库类型是 MySQL / PostgreSQL 两段的
// SegmentedControl（选中那段带 `shadow-sm`）；只读开关是弹窗里唯一的 `button.rounded-full`；
// 表单区直接子节点里的 `p` 是「测试连接」的结果行与保存失败的报错行；页脚三颗按钮 = 测试、取消、
// 保存。文案是 i18n 产物 —— 需要比对文字的地方由调用方按三语候选认。

/** 已保存的连接里的一行 */
export interface DbConnRowShot {
  name: string
  /** 库类型徽章上的字（`PostgreSQL` / `MySQL`） */
  engine: string
  /** 只读徽章上的字；没有这枚徽章时为 '' */
  readonlyBadge: string
  /** 这一行自己的内容（subtitle）：`user@host:port/db` */
  target: string
  /** 行尾此刻是「确认 / 取消」（点过删除）而不是两颗图标 */
  confirming: boolean
}

/** 「已保存的连接」这一块的快照；块不在屏时 `present: false` */
export interface DbConnectionsShot {
  present: boolean
  /** 节标题（h3） */
  title: string
  /** 节标题旁的问号个数（说明收在气泡里） */
  hints: number
  /** preamble 里的安全警告（三角图标旁那句）；不在为 '' */
  warning: string
  /** 空态的两段文字；有连接时为 [] */
  empty: string[]
  rows: DbConnRowShot[]
}

/** 添加 / 编辑连接弹窗的快照 */
export interface DbDialogShot {
  open: boolean
  /** 头部标题（添加 / 编辑，随界面语言变） */
  title: string
  fields: {
    name: string
    host: string
    port: string
    username: string
    password: string
    database: string
  }
  /** 库类型分段控件选中那段的字 */
  engine: string
  /** 只读开关开着 */
  readonlyOn: boolean
  /** 表单区里的提示行（测试结果 / 保存报错），`ok` = 绿色那一种 */
  messages: Array<{ text: string; ok: boolean }>
  /** 保存按钮禁用 */
  saveDisabled: boolean
}

export type DbDialogField = keyof DbDialogShot['fields']

export interface DbConnectionsPane {
  shot(): Promise<DbConnectionsShot>
  /** 等列表读出来（有行或有空态 —— 连接列表是挂载之后异步读的） */
  loaded(): Promise<DbConnectionsShot>
  clickAdd(): Promise<void>
  clickEdit(name: string): Promise<void>
  /** 点某一行的删除（垃圾桶），等行尾换成确认 / 取消 */
  clickDelete(name: string): Promise<void>
  /** 删除之后的确认 / 取消 */
  answerDelete(name: string, confirm: boolean): Promise<void>
  dialog(): Promise<DbDialogShot>
  /** 往弹窗的输入框里填字（native setter + input 事件，走 React 的 onChange） */
  fill(values: Partial<DbDialogShot['fields']>): Promise<void>
  pickEngine(label: 'MySQL' | 'PostgreSQL'): Promise<void>
  clickReadonly(): Promise<void>
  clickTest(): Promise<void>
  clickSave(): Promise<void>
  clickCancel(): Promise<void>
  /** 等弹窗离开 DOM（关闭有一段收起动画） */
  waitDialogClosed(): Promise<void>
}

export function dbConnectionsPane(settings: CdpClient): DbConnectionsPane {
  const ROOT = `document.querySelector('[data-remote-resources-settings]') ?? document.querySelector('[data-mcp-server-extra="database"]')`
  const SECTION = `(${ROOT})?.querySelector('section')`
  const CARD = `(${SECTION})?.lastElementChild`
  const PANEL = `(${ROOT})?.querySelector('.dialog-panel')`
  /** 名字恰好等于 name 的那一行（SettingsRow 根） */
  const ROW = (name: string): string =>
    `[...((${CARD})?.children ?? [])].find((r) =>
      (r.querySelector('span.truncate')?.textContent ?? '').trim() === ${JSON.stringify(name)})`
  const FIELD_ORDER: DbDialogField[] = ['name', 'host', 'port', 'username', 'password', 'database']

  const shot = (): Promise<DbConnectionsShot> =>
    settings.eval<DbConnectionsShot>(`(() => {
      const section = ${SECTION}
      if (!section) return { present: false, title: '', hints: 0, warning: '', empty: [], rows: [] }
      const card = section.lastElementChild
      const emptyBox = card?.querySelector(':scope > div.text-center')
      const warnIcon = section.querySelector('.lucide-triangle-alert')
      const rows = emptyBox ? [] : [...(card?.children ?? [])].map((r) => {
        const badges = [...r.querySelectorAll('span.rounded-md')]
        const control = r.lastElementChild
        return {
          name: (r.querySelector('span.truncate')?.textContent ?? '').trim(),
          engine: (badges.find((b) => b.className.includes('bg-blue-500'))?.textContent ?? '').trim(),
          readonlyBadge: (badges.find((b) => b.className.includes('bg-green-500'))?.textContent ?? '').trim(),
          target: (r.querySelector('span.font-mono')?.textContent ?? '').trim(),
          // 编辑那颗图标一直在；点过删除之后，垃圾桶原地换成两颗文字按钮
          confirming: !!control && !control.querySelector('.lucide-trash-2')
        }
      })
      return {
        present: true,
        title: (section.querySelector('h3')?.textContent ?? '').trim(),
        hints: section.firstElementChild?.querySelectorAll('[data-info-hint]').length ?? 0,
        warning: (warnIcon?.parentElement?.querySelector('p')?.textContent ?? '').trim(),
        empty: emptyBox ? [...emptyBox.querySelectorAll('p')].map((p) => (p.textContent ?? '').trim()) : [],
        rows
      }
    })()`)

  /** 在块里找到 expr 指向的按钮并点它；找不到就抛 */
  const click = async (expr: string, what: string): Promise<void> => {
    await until(
      () =>
        settings.eval<boolean>(`(() => {
          const b = ${expr}
          if (!b) return false
          b.click()
          return true
        })()`),
      `database connections: ${what}`
    )
    await sleep(200)
  }

  return {
    shot,
    loaded: () =>
      until(async () => {
        const s = await shot()
        return s.present && (s.rows.length > 0 || s.empty.length > 0) ? s : null
      }, 'saved database connections loaded'),
    clickAdd: () =>
      click(
        `(${SECTION})?.firstElementChild?.querySelector(':scope > div.shrink-0 button')`,
        'add'
      ),
    clickEdit: (name) =>
      click(
        `[...((${ROW(name)})?.querySelectorAll('button') ?? [])].find((b) => b.querySelector('.lucide-pencil'))`,
        `edit ${name}`
      ),
    clickDelete: async (name) => {
      await click(
        `[...((${ROW(name)})?.querySelectorAll('button') ?? [])].find((b) => b.querySelector('.lucide-trash-2'))`,
        `delete ${name}`
      )
      await until(
        async () => (await shot()).rows.find((r) => r.name === name)?.confirming === true,
        `delete of ${name} awaiting confirmation`
      )
    },
    answerDelete: (name, confirm) =>
      click(
        `(() => {
          const row = ${ROW(name)}
          // 行尾：编辑图标 + 「确认 / 取消」两颗文字按钮（没有图标的那两颗）
          const btns = row ? [...row.lastElementChild.querySelectorAll('button')].filter((b) => !b.querySelector('svg')) : []
          return btns.length === 2 ? btns[${confirm ? 0 : 1}] : null
        })()`,
        `${confirm ? 'confirm' : 'cancel'} delete of ${name}`
      ),
    dialog: () =>
      settings.eval<DbDialogShot>(`(() => {
        const panel = ${PANEL}
        const empty = { name: '', host: '', port: '', username: '', password: '', database: '' }
        if (!panel) {
          return { open: false, title: '', fields: empty, engine: '', readonlyOn: false, messages: [], saveDisabled: true }
        }
        const inputs = [...panel.querySelectorAll('input')]
        const order = ${JSON.stringify(FIELD_ORDER)}
        const fields = Object.fromEntries(order.map((k, i) => [k, inputs[i] ? inputs[i].value : '']))
        const seg = [...panel.querySelectorAll('button')].find((b) =>
          ['MySQL', 'PostgreSQL'].includes((b.textContent ?? '').trim()) && b.className.includes('shadow-sm'))
        const toggle = panel.querySelector('button.rounded-full')
        const form = panel.children[1]
        const footer = panel.lastElementChild
        const footBtns = [...(footer?.querySelectorAll('button') ?? [])]
        return {
          open: true,
          title: (panel.querySelector('h3')?.textContent ?? '').trim(),
          fields,
          engine: (seg?.textContent ?? '').trim(),
          readonlyOn: !!toggle && toggle.className.includes('bg-accent'),
          messages: [...(form?.children ?? [])]
            .filter((c) => c.tagName === 'P')
            .map((p) => ({ text: (p.textContent ?? '').trim(), ok: p.className.includes('text-green-400') })),
          saveDisabled: !!footBtns[footBtns.length - 1]?.disabled
        }
      })()`),
    fill: async (values) => {
      const pairs = FIELD_ORDER.flatMap((k, i) =>
        values[k] === undefined ? [] : [[i, values[k] as string] as const]
      )
      const ok = await settings.eval<boolean>(`(() => {
        const panel = ${PANEL}
        if (!panel) return false
        const inputs = [...panel.querySelectorAll('input')]
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        for (const [i, v] of ${JSON.stringify(pairs)}) {
          const input = inputs[i]
          if (!input) return false
          setter.call(input, v)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        return true
      })()`)
      if (!ok) throw new Error('database connection dialog: inputs not found')
      await sleep(100)
    },
    pickEngine: (label) =>
      click(
        `[...((${PANEL})?.querySelectorAll('button') ?? [])].find((b) => (b.textContent ?? '').trim() === ${JSON.stringify(label)})`,
        `engine ${label}`
      ),
    clickReadonly: () =>
      click(`(${PANEL})?.querySelector('button.rounded-full')`, 'read-only toggle'),
    clickTest: () => click(`(${PANEL})?.lastElementChild?.querySelectorAll('button')[0]`, 'test'),
    clickCancel: () =>
      click(
        `(() => {
          const btns = [...((${PANEL})?.lastElementChild?.querySelectorAll('button') ?? [])]
          return btns.length === 3 ? btns[1] : null
        })()`,
        'cancel'
      ),
    clickSave: () =>
      click(
        `(() => {
          const btns = [...((${PANEL})?.lastElementChild?.querySelectorAll('button') ?? [])]
          const save = btns[btns.length - 1]
          return save && !save.disabled ? save : null
        })()`,
        'save'
      ),
    waitDialogClosed: async () => {
      await until(() => settings.eval<boolean>(`!(${PANEL})`), 'database connection dialog closed')
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 设置窗口「已归档」页（openSettings('archived') 后调用）
//
// 「项目」一级入口改名「已归档」（Archive 图标）后，页内由「左侧 220px 子导航列 + 唯一子项」
// 改为「顶部 PanelTabBar 横向标签条（唯一子 tab『项目』）+ 内容区」。这里钉的是那次整改的
// 结构契约：左栏只剩「已归档」一个入口（不再有第二个「项目」）、页内只有一条横向标签条、
// 归档列表 / 空态 / 行按钮挂在内容区里。
// 作用域坑：旧一级入口与页内子 tab 同叫「项目」，一切断言必须限定作用域 —— 一级导航的
// 断言走 nav*（限左栏 [data-settings-nav]），页内断言限内容区（左栏的下一个兄弟），裸查 document
// 必然误命中另一头。

/** 左栏一级导航按钮的快照 */
export interface ArchivedNavButtonShot {
  text: string
  /** 活动态（TabButton 的 active 分支：bg-accent/10 text-accent） */
  active: boolean
  /** Archive 图标（svg.lucide-archive） */
  archiveIcon: boolean
}

/** 内容区顶部 PanelTabBar 的快照 */
export interface ArchivedTabBarShot {
  /** 标签条容器类名（横向 flex / h-8 / border-b 的结构断言用） */
  className: string
  tabs: Array<{
    text: string
    /** FolderClosed 图标（svg.lucide-folder-closed） */
    folderIcon: boolean
    /** 选中 tab 内的下划线 span（absolute bottom-0 bg-accent） */
    underline: boolean
  }>
}

/** 归档项目列表里的一行 */
export interface ArchivedRowShot {
  name: string
  /** 行尾按钮的 title（DOM 序：恢复 / 删除） */
  buttonTitles: string[]
  /** 行尾按钮容器的类名（opacity-0 group-hover:opacity-100 的结构断言用） */
  actionsClass: string
}

export interface ArchivedSettingsPane {
  /** 左栏一级导航内文本 ∈ labels 的按钮；没有返回 null */
  navButton(labels: string[]): Promise<ArchivedNavButtonShot | null>
  /** 左栏一级导航内是否存在文本 ∈ labels 的按钮 */
  navHasButton(labels: string[]): Promise<boolean>
  /** 内容区顶部的 PanelTabBar；没有返回 null */
  tabBar(): Promise<ArchivedTabBarShot | null>
  /** 内容区里竖向子导航列的条数（w-[220px] / border-r 列；整改后应为 0） */
  verticalSubNavs(): Promise<number>
  /** 归档项目行（DOM 序） */
  rows(): Promise<ArchivedRowShot[]>
  /** 等到指定名字的行全部出现 */
  waitRows(names: string[]): Promise<void>
  /** 等到指定名字的行消失（调用前该行须已在屏，否则秒过） */
  waitRowGone(name: string): Promise<void>
  /** 点指定行上 title ∈ titles 的按钮；行或按钮找不到即抛 */
  clickRowButton(name: string, titles: string[]): Promise<void>
  /** 空态文案；列表非空（空态未渲染）时为 null */
  emptyText(): Promise<string | null>
  /** 等到空态文案出现并返回它 */
  waitEmpty(): Promise<string>
  /** 点内容区顶部标签条里文本 ∈ labels 的子 tab（如「小组件」）；找不到抛 */
  selectSubTab(labels: string[]): Promise<void>
  /** 「小组件」子 tab 里已归档的小组件行（`data-archived-widget`，DOM 序） */
  archivedWidgetIds(): Promise<string[]>
  /** 点某个已归档小组件行上 title ∈ titles 的按钮（恢复 / 删除）；行或按钮找不到抛 */
  clickArchivedWidget(id: string, titles: string[]): Promise<void>
  /**
   * 一条已归档小组件行：行首那颗 svg 的 lucide-* 类、行里有没有 v0.2.16 的图标（`[data-widget-icon]`）、
   * 行尾按钮那一组的计算 opacity（桌面上悬停才显示；没有悬停的设备上一直是 1）；行不在 → null
   */
  archivedWidgetRow(
    id: string
  ): Promise<{ glyph: string; legacyIcon: boolean; actionsOpacity: number } | null>
  /**
   * 「Bots」子 tab（ArchivedBots，`[data-archived-bots]`）里归档了的 bot 行（`data-archived-bot=<fileName>`，DOM 序）：
   * 显示名，与第二行的整段文字（「N 个对话 · <fileName>」—— 断数字与文件名，不断本地化文案）
   */
  archivedBots(): Promise<Array<{ fileName: string; displayName: string; detail: string }>>
  /** 点某个归档 bot 行上的恢复 / 删除（`data-archived-bot-restore` / `-delete`）；行或按钮找不到抛 */
  clickArchivedBot(fileName: string, action: 'restore' | 'delete'): Promise<void>
  /**
   * 「跟踪项」子 tab（ArchivedTracking，`[data-archived-tracking]`，2026-11-14 起已归档的跟踪项在这里而不在收件箱）里的行
   * （`data-archived-tracking-item=<fileName>`，DOM 序）：标题，与第二行整段（「结论 · 文件名」，没有结论只有文件名）
   */
  archivedTracking(): Promise<Array<{ fileName: string; title: string; detail: string }>>
  /**
   * 点某个已归档跟踪项行上的恢复 / 删除（`data-archived-tracking-restore` / `-delete`；按钮悬停才显示，点它不用悬停）；
   * 删除随后弹确认框（`confirmPane(settings)`）。行或按钮找不到抛
   */
  trackingAction(fileName: string, action: 'restore' | 'delete'): Promise<void>
}

/** 「已归档」设置页（ArchivedSettings；openSettings('archived') 后调用） */
export function archivedSettingsPane(settings: CdpClient): ArchivedSettingsPane {
  // 一级导航列 = SettingsContainer 的 [data-settings-nav] 列；内容区 = 它的下一个兄弟
  const NAV = `document.querySelector('[data-settings-nav]')`
  const CONTENT = `((${NAV})?.nextElementSibling ?? null)`
  const NAV_BTN = (labels: string[]): string =>
    `[...((${NAV})?.querySelectorAll('button') ?? [])].find((b) =>
      ${JSON.stringify(labels)}.includes((b.textContent ?? '').trim()))`
  // 内容区顶部的 PanelTabBar：h-8 + border-b 的横向条。设置窗头部是 pb-4 不是 h-8，
  // PanelTabBar 自己的隐形测量节点是 absolute 定位的 span 列表 —— 两者都不会误命中
  const TAB_BAR = `((${CONTENT})?.querySelector('div.h-8.border-b') ?? null)`
  // 归档项目行 = 内容区里的 div.group.relative（行尾按钮靠 group-hover 浮现）
  const ROWS = `[...((${CONTENT})?.querySelectorAll('div.group.relative') ?? [])]`
  const ROW = (name: string): string =>
    `${ROWS}.find((r) =>
      (r.querySelector('span.truncate')?.textContent ?? '').trim() === ${JSON.stringify(name)})`

  const rows = (): Promise<ArchivedRowShot[]> =>
    settings.eval<ArchivedRowShot[]>(`${ROWS}.map((r) => ({
      name: (r.querySelector('span.truncate')?.textContent ?? '').trim(),
      buttonTitles: [...r.querySelectorAll('button')].map((b) => b.getAttribute('title') ?? ''),
      actionsClass: r.querySelector('button')?.parentElement?.className ?? ''
    }))`)

  const emptyText = (): Promise<string | null> =>
    settings.eval<string | null>(`(() => {
      const el = (${CONTENT})?.querySelector('div.text-center')
      return el ? (el.textContent ?? '').trim() : null
    })()`)

  return {
    navButton: (labels) =>
      settings.eval<ArchivedNavButtonShot | null>(`(() => {
        const b = ${NAV_BTN(labels)}
        if (!b) return null
        return {
          text: (b.textContent ?? '').trim(),
          active: b.className.includes('bg-accent/10') && b.className.includes('text-accent'),
          archiveIcon: !!b.querySelector('svg.lucide-archive')
        }
      })()`),
    navHasButton: (labels) => settings.eval<boolean>(`!!(${NAV_BTN(labels)})`),
    tabBar: () =>
      settings.eval<ArchivedTabBarShot | null>(`(() => {
        const bar = ${TAB_BAR}
        if (!bar) return null
        return {
          className: bar.className,
          tabs: [...bar.querySelectorAll('button')].map((b) => ({
            text: (b.textContent ?? '').trim(),
            folderIcon: !!b.querySelector('svg.lucide-folder-closed'),
            underline: !!b.querySelector('span.absolute.bottom-0.bg-accent')
          }))
        }
      })()`),
    verticalSubNavs: () =>
      settings.eval<number>(`[...((${CONTENT})?.querySelectorAll('*') ?? [])].filter((el) => {
        const cls = typeof el.className === 'string' ? el.className : ''
        return cls.split(/\\s+/).includes('border-r') || cls.includes('w-[220px]')
      }).length`),
    rows,
    waitRows: async (names) => {
      await until(
        async () => {
          const have = (await rows()).map((r) => r.name)
          return names.every((n) => have.includes(n)) || null
        },
        `archived rows ${names.join(', ')}`
      )
    },
    waitRowGone: async (name) => {
      await until(
        async () => !(await rows()).some((r) => r.name === name) || null,
        `archived row "${name}" gone`
      )
    },
    clickRowButton: async (name, titles) => {
      const clicked = await settings.eval<boolean>(`(() => {
        const row = ${ROW(name)}
        const btn = [...(row?.querySelectorAll('button') ?? [])].find((b) =>
          ${JSON.stringify(titles)}.includes(b.getAttribute('title') ?? ''))
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!clicked) {
        throw new Error(`archived row "${name}" button (${titles.join(' / ')}) not found`)
      }
      await sleep(200)
    },
    emptyText,
    waitEmpty: () => until(async () => (await emptyText()) || null, 'archived empty state'),
    selectSubTab: async (labels) => {
      const ok = await settings.eval<boolean>(`(() => {
        const b = [...((${TAB_BAR})?.querySelectorAll('button') ?? [])].find((x) =>
          ${JSON.stringify(labels)}.includes((x.textContent ?? '').trim()))
        if (!b) return false
        b.click()
        return true
      })()`)
      if (!ok) throw new Error(`archived sub tab (${labels.join(' / ')}) not found`)
      await sleep(100)
    },
    archivedWidgetIds: () =>
      settings.eval<string[]>(
        `[...((${CONTENT})?.querySelectorAll('[data-archived-widget]') ?? [])].map((r) => r.getAttribute('data-archived-widget') ?? '')`
      ),
    clickArchivedWidget: async (id, titles) => {
      const ok = await settings.eval<boolean>(`(() => {
        const row = (${CONTENT})?.querySelector('[data-archived-widget="' + ${JSON.stringify(id)} + '"]')
        const btn = [...(row?.querySelectorAll('button') ?? [])].find((b) =>
          ${JSON.stringify(titles)}.includes(b.getAttribute('title') ?? ''))
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`archived widget "${id}" button (${titles.join(' / ')}) not found`)
      await sleep(200)
    },
    archivedBots: () =>
      settings.eval<Array<{ fileName: string; displayName: string; detail: string }>>(
        `[...((${CONTENT})?.querySelectorAll('[data-archived-bot]') ?? [])].map((r) => {
          const lines = [...(r.querySelector('.truncate')?.parentElement?.children ?? [])]
          return {
            fileName: r.getAttribute('data-archived-bot') ?? '',
            displayName: (lines[0]?.textContent ?? '').trim(),
            detail: (lines[1]?.textContent ?? '').trim()
          }
        })`
      ),
    clickArchivedBot: async (fileName, action) => {
      const ok = await settings.eval<boolean>(`(() => {
        const row = [...((${CONTENT})?.querySelectorAll('[data-archived-bot]') ?? [])].find(
          (r) => r.getAttribute('data-archived-bot') === ${JSON.stringify(fileName)})
        const btn = row?.querySelector('[data-archived-bot-${action}]')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`archived bot "${fileName}" ${action} button not found`)
      await sleep(200)
    },
    archivedTracking: () =>
      settings.eval<Array<{ fileName: string; title: string; detail: string }>>(
        `[...((${CONTENT})?.querySelectorAll('[data-archived-tracking-item]') ?? [])].map((r) => {
          const lines = [...(r.querySelector('.truncate')?.parentElement?.children ?? [])]
          return {
            fileName: r.getAttribute('data-archived-tracking-item') ?? '',
            title: (lines[0]?.textContent ?? '').trim(),
            detail: (lines[1]?.textContent ?? '').trim()
          }
        })`
      ),
    trackingAction: async (fileName, action) => {
      const ok = await settings.eval<boolean>(`(() => {
        const row = [...((${CONTENT})?.querySelectorAll('[data-archived-tracking-item]') ?? [])].find(
          (r) => r.getAttribute('data-archived-tracking-item') === ${JSON.stringify(fileName)})
        const btn = row?.querySelector('[data-archived-tracking-${action}]')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`archived tracking item "${fileName}" ${action} button not found`)
      await sleep(200)
    },
    archivedWidgetRow: (id) =>
      settings.eval<{ glyph: string; legacyIcon: boolean; actionsOpacity: number } | null>(`(() => {
        const row = (${CONTENT})?.querySelector('[data-archived-widget="' + ${JSON.stringify(id)} + '"]')
        if (!row) return null
        const actions = row.querySelector('button')?.parentElement
        return {
          glyph: [...(row.querySelector('svg')?.classList ?? [])].find((k) => k.startsWith('lucide-')) ?? '',
          legacyIcon: !!row.querySelector('[data-widget-icon]'),
          actionsOpacity: actions ? Number(getComputedStyle(actions).opacity) : NaN
        }
      })()`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗右侧面板（RightPanel：小组件 / 文件时间线；智能体监视已迁入设置 → 监视器）。
//
// 锚点（全部按结构 / 图标认，空态与徽章文案是 i18n 产物，一律不钉）：
//   - 面板开关 = 顶栏 `button[data-side="right"]`（PanelToggleButton）；面板关上时
//     RightPanel 整体不在 DOM 里，`[data-right-panel-pane="widget"]` 的存在性即「面板开着」的判据；
//   - RightPanel 根 = `[data-right-panel-pane="widget"]` 的祖父；标签栏 = 根的第一个子节点
//     （PanelTabBar，按钮是直接子节点；屏外测量节点是 span，不会混进来）。

export interface RightPanelPane {
  /** 打开右侧面板并等面板上屏（幂等：已开则不动） */
  open(): Promise<void>
  /** 关闭右侧面板（幂等：已关则不动） */
  close(): Promise<void>
  /** 面板是否开着 */
  isOpen(): Promise<boolean>
  /** 切到 widget tab 并等 widget 内容区可见 */
  activateWidgetTab(): Promise<void>
  /** widget tab 里的卡片（按 `data-widget-card` 认，DOM 序 = 列表顺序） */
  widgetCardIds(): Promise<string[]>
  /** 往某张卡片上派发一次冒泡的右键（contextmenu）事件；没有这张卡片 → false */
  contextMenuWidgetCard(widgetId: string): Promise<boolean>
  /** 标签栏可见 tab 的 lucide 图标类（DOM 序）—— tab 集合与顺序的判据，不认文案 */
  tabIcons(): Promise<string[]>
  /**
   * 当前激活 tab 的 lucide 图标类（PanelTabBar 的选中下划线所在那颗按钮）；面板关着时为空串。
   * widget tab 是 `lucide-wrench`（浏览器已搬进独立窗口，面板里没有它）。
   */
  activeTabIcon(): Promise<string>
  /**
   * 把 RightPanel 根的宽度直接写成 `px`（inline style），并等布局量到这个宽度。
   * 不走拖拽：只要面板宽度 state 不变，React 就不会重写这条 inline style。
   */
  setPanelWidth(px: number): Promise<void>
  /**
   * 切到日历（左侧栏顶上视图切换里的那一段，`data-sidebar-view="calendar"`）并等它上屏。名字是历史遗留：
   * 日历原先是右侧面板的一个标签，2026-11-16 起是侧栏的一种视图
   */
  activateCalendarTab(): Promise<void>
  /**
   * 点日历当天列表里的某个会话行（按标题；行骨架与侧栏的 SessionItem 同一个，只在日历内容区里找）。
   * 行没出现就等它出现（当天列表随 IPC 异步上屏）；等不到抛错
   */
  clickCalendarSession(title: string): Promise<void>
}

/**
 * 历史遗留名：右侧面板已退役（小组件、文件时间线、收件箱、日历均已迁入左侧栏）。
 * 这里的 open / activateWidgetTab / widgetCardIds / contextMenuWidgetCard 统一指向左侧栏「资料库 → 小组件」。
 */
export function rightPanelPane(main: CdpClient): RightPanelPane {
  const WIDGET_PANE = `document.querySelector('[data-sidebar-library-widgets]')`
  const WIDGET_TAB = `document.querySelector('[data-sidebar-view-pane="library"] [data-library-tab="widgets"]')`
  // widget tab 里的卡片（WidgetPanel 的 `data-widget-card` = widget id，DOM 序 = 列表顺序）
  const WIDGET_CARDS = `[...(${WIDGET_PANE}?.querySelector('[data-widget-panel]')?.querySelectorAll('[data-widget-card]') ?? [])]`
  // 日历是左侧栏的一种视图（2026-11-16 起；原先是右侧面板的一个标签）
  const CALENDAR = `document.querySelector('[data-sidebar-view-pane="calendar"]')`

  const widgetActive = (): Promise<boolean> =>
    main.eval<boolean>(
      `(() => {
        const view = document.querySelector('[data-sidebar-view-pane="library"]')
        const p = ${WIDGET_PANE}
        return !!view && view.style.display !== 'none' && !!p && p.style.display !== 'none'
      })()`
    )

  const openWidgets = async (): Promise<void> => {
    await showSidebarView(main, 'library')
    await until(() => main.eval<boolean>(`!!${WIDGET_TAB}`), 'widgets sub-tab mounted')
    await main.eval(`${WIDGET_TAB}.click()`)
    await until(widgetActive, 'widgets sub-tab active')
  }

  return {
    open: openWidgets,
    close: async () => {
      await showSidebarView(main, 'sessions')
    },
    isOpen: widgetActive,
    activateWidgetTab: openWidgets,
    widgetCardIds: () =>
      main.eval<string[]>(`${WIDGET_CARDS}.map((c) => c.getAttribute('data-widget-card') ?? '')`),
    contextMenuWidgetCard: (widgetId) =>
      main.eval<boolean>(`(() => {
        const card = ${WIDGET_CARDS}.find(
          (c) => c.getAttribute('data-widget-card') === ${JSON.stringify(widgetId)}
        )
        if (!card) return false
        const r = card.getBoundingClientRect()
        card.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: r.left + 10,
          clientY: r.top + 10
        }))
        return true
      })()`),
    tabIcons: () => Promise.resolve([]),
    activeTabIcon: () => Promise.resolve(''),
    setPanelWidth: async (px) => {
      const SIDEBAR = `document.querySelector('[data-sidebar-density]')?.parentElement`
      await main.eval(`(() => {
        const panel = ${SIDEBAR}
        if (!panel) throw new Error('sidebar not mounted')
        panel.style.width = '${px}px'
        return true
      })()`)
      await until(
        () =>
          main.eval<boolean>(
            `Math.abs((${SIDEBAR}?.getBoundingClientRect().width ?? 0) - ${px}) < 1`
          ),
        `sidebar laid out at ${px}px`
      )
    },
    activateCalendarTab: async () => {
      const TAB = `document.querySelector('[data-sidebar-view-switch] [data-sidebar-view="calendar"]')`
      await until(() => main.eval<boolean>(`!!${TAB}`), 'the sidebar view switch')
      await main.eval(`${TAB}.click()`)
      await until(
        () =>
          main.eval<boolean>(
            `(() => { const c = ${CALENDAR}; return !!c && c.getClientRects().length > 0 })()`
          ),
        'the calendar view shown in the sidebar'
      )
    },
    clickCalendarSession: async (title) => {
      const ROW = `[...(${CALENDAR}?.querySelectorAll('div[class*="cursor-pointer"]') ?? [])].find(
        (d) =>
          (d.querySelector(':scope > div > span.truncate')?.textContent ?? '').trim() ===
          ${JSON.stringify(title)}
      )`
      await until(() => main.eval<boolean>(`!!${ROW}`), `calendar row "${title}"`)
      await main.eval(`${ROW}.click()`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 设置窗口「监视器 → 智能体」子页（AgentMonitorPanel）。
//
// 锚点：工具栏 `[data-agent-monitor-toolbar]` 的父容器即 AgentMonitorPanel 根；
//   - 行 = 列表区 `.divide-y > div > button.w-full`；相位灯 = 行内 `span.rounded-full`；
//     血缘箭头 = `.lucide-corner-down-right`；详情容器 = 行按钮父 div 的第二子节点；
//   - 行内缓存命中率格 = `svg.lucide-database-zap` 的父 span；详情里的两格 = `[data-cache-hit="total" | "last"]`。

/** 监视列表一行的快照 */
export interface AgentMonitorRowShot {
  /** 整行文本（标题 + 模型 id + 相对时间…），只用于「标题在不在」这类包含断言 */
  text: string
  /** 相位灯的 className（相位色与 animate-pulse 都在这串里） */
  phaseClass: string
  /** 相位灯在闪（animate-pulse）= 非 idle 相位 */
  pulsing: boolean
  /** 血缘箭头在屏（spawned 行） */
  arrow: boolean
  /**
   * 缓存命中率格：`text` 是 `—`（未上报）或 `NN%`，`title` 是悬停说明（i18n 产物，只比非空 /
   * 相等）；还没有计入的调用时格子是空占位（不画图标），此时为 null
   */
  cache: { text: string; title: string } | null
  /** 旧的花费格（`[data-agent-cost]`）在不在屏 —— 2026-11-09 删了，应恒为 false */
  costCell: boolean
}

export interface AgentMonitorPane {
  /** 监视列表的行快照（DOM 序 = monitorList 序） */
  rows(): Promise<AgentMonitorRowShot[]>
  /** 空态文案块文本；空态未上屏（含 loading 期）回空串 */
  emptyText(): Promise<string>
  /** 点第 i 行（手风琴：展开 / 收起 / 换一条都由它驱动） */
  clickRow(index: number): Promise<void>
  /** 第 i 行是否展开（行按钮的父 div 长出了第二子节点 = 详情容器） */
  detailOpen(index: number): Promise<boolean>
  /** 第 a 行与第 b 行在 DOM 上相邻（a 的行容器紧贴 b 的之前） */
  rowsAdjacent(a: number, b: number): Promise<boolean>
  /**
   * 第 i 行展开后的两格缓存命中率（累计 / 最近一次）的数值文本；该行未展开回 null。
   * 文案类取值（尚无调用 / 未上报）是 i18n 产物，spec 只比相等 / 不等 / 含不含 `%`
   */
  detailCacheFields(index: number): Promise<{ total: string; last: string } | null>
  /** 列表滚动区是否横向溢出（scrollWidth > clientWidth）—— 窄容器里行 / 详情撑破了宽度 */
  listOverflowsX(): Promise<boolean>
  /** 把 AgentMonitorPanel 根容器宽度设为 `px`，用于窄容器溢出断言 */
  setWidth(px: number): Promise<void>
}

export function agentMonitorPane(settings: CdpClient): AgentMonitorPane {
  const ROOT = `document.querySelector('[data-agent-monitor-toolbar]')?.parentElement`
  const ROWS = `[...(${ROOT}?.querySelectorAll('.divide-y > div > button.w-full') ?? [])]`
  return {
    rows: () =>
      settings.eval<AgentMonitorRowShot[]>(`${ROWS}.map((row) => {
        const dot = row.querySelector('span.rounded-full')
        return {
          text: (row.textContent ?? '').trim(),
          phaseClass: dot?.className ?? '',
          pulsing: (dot?.className ?? '').includes('animate-pulse'),
          arrow: !!row.querySelector('.lucide-corner-down-right'),
          cache: (() => {
            const cell = row.querySelector('svg.lucide-database-zap')?.parentElement
            return cell
              ? { text: (cell.textContent ?? '').trim(), title: cell.getAttribute('title') ?? '' }
              : null
          })(),
          costCell: !!row.querySelector('[data-agent-cost]')
        }
      })`),
    emptyText: () =>
      settings.eval<string>(
        `(${ROOT}?.querySelector('.text-center.py-10')?.textContent ?? '').trim()`
      ),
    clickRow: async (index) => {
      await settings.eval(`${ROWS}[${index}]?.click()`)
      await sleep(300)
    },
    detailOpen: (index) =>
      settings.eval<boolean>(`(${ROWS}[${index}]?.parentElement?.childElementCount ?? 0) > 1`),
    rowsAdjacent: (a, b) =>
      settings.eval<boolean>(`(() => {
        const rows = ${ROWS}
        return !!rows[${a}] && !!rows[${b}] &&
          rows[${a}].parentElement?.nextElementSibling === rows[${b}].parentElement
      })()`),
    detailCacheFields: (index) =>
      settings.eval<{ total: string; last: string } | null>(`(() => {
        const detail = ${ROWS}[${index}]?.parentElement?.children[1]
        if (!detail) return null
        const read = (key) =>
          (detail.querySelector('[data-cache-hit="' + key + '"]')?.textContent ?? '').trim()
        return { total: read('total'), last: read('last') }
      })()`),
    listOverflowsX: () =>
      settings.eval<boolean>(`(() => {
        const list = ${ROOT}?.querySelector('.overflow-y-auto')
        if (!list) throw new Error('agent monitor list not mounted')
        return list.scrollWidth > list.clientWidth
      })()`),
    setWidth: async (px) => {
      await settings.eval(`(() => {
        const el = ${ROOT}
        if (!el) throw new Error('agent monitor panel not mounted')
        el.style.width = '${px}px'
        return true
      })()`)
      await until(
        () =>
          settings.eval<boolean>(
            `Math.abs((${ROOT}?.getBoundingClientRect().width ?? 0) - ${px}) < 1`
          ),
        `agent monitor panel laid out at ${px}px`
      )
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗对话区顶部的运行时状态横幅（StatusBanner）与最前面的 agent 标记
// （AgentProfileChip）。
//
// 锚点（按结构认，与右侧面板同一套纪律）：
//   - 横幅 = `div[class*="bg-bg-secondary/60"][class*="border-b"]`（属性子串写法避开类名
//     里的 `/`）；无标记且无运行时连接时整条返回 null —— 「banner 元素缺席」本身就是
//     判据，不接受「banner 在但空」；
//   - 标记 = `[data-agent-chip]`（值 = 档案名）：两个并排按钮 —— 主体（相位灯 + 显示名，
//     点开 agents tab）与 `[data-agent-chip-destroy]`（销毁运行时）；
//   - 显示名 = `[data-agent-chip-name]`（档案 md 的 shuvix-displayName）；
//   - 相位灯 = `[data-agent-chip-phase]`（与 AgentMonitorPanel 的 PHASE_DOT 同一套语义：
//     idle 灰、其余绿脉冲）。

/** agent 标记的快照 */
export interface StatusBannerChipShot {
  present: boolean
  /** 显示名标签文本（档案 md 的 shuvix-displayName，如 Chat / Work） */
  text: string
  /** 档案名（`data-agent-chip` 的值，如 chat / work） */
  profile: string
  /** 相位灯的 className（相位色与 animate-pulse 都在这串里） */
  phaseClass: string
  /** 相位灯在闪（animate-pulse）= 非 idle 相位 */
  pulsing: boolean
  /** X（`[data-agent-chip-destroy]`）的悬停说明（`panel.agentChipDestroy` 的译文） */
  destroyTitle: string
}

/** 当前智能体详情对话框（AgentDetailDialog）快照 */
export interface AgentDetailDialogShot {
  profile: string
  phaseClass: string
  pulsing: boolean
  text: string
  cache: { total: string; last: string } | null
}

export interface StatusBannerPane {
  /** 横幅整条在屏（无内容时组件返回 null，这里即 false） */
  bannerPresent(): Promise<boolean>
  /** agent 标记快照；不在屏回 null */
  chip(): Promise<StatusBannerChipShot | null>
  /** 点标记主体（= 打开当前智能体详情对话框） */
  clickChip(): Promise<void>
  /** 点标记上的 X（`[data-agent-chip-destroy]`，= 销毁这条会话的运行时）；标记不在屏回 false */
  clickChipDestroy(): Promise<boolean>
  /** 当前智能体详情对话框快照；未打开回 null */
  detailDialog(): Promise<AgentDetailDialogShot | null>
  /** 关闭当前智能体详情对话框并等其卸载 */
  closeDetailDialog(): Promise<void>
}

/** 主窗状态横幅（对话区顶部、顶栏之下） */
export function statusBannerPane(main: CdpClient): StatusBannerPane {
  const BANNER = `document.querySelector('div[class*="bg-bg-secondary/60"][class*="border-b"]')`
  const CHIP = `document.querySelector('[data-agent-chip]')`
  const DIALOG = `document.querySelector('[data-agent-detail-dialog]')`
  return {
    bannerPresent: () => main.eval<boolean>(`${BANNER} !== null`),
    chip: () =>
      main.eval<StatusBannerChipShot | null>(`(() => {
        const chip = ${CHIP}
        if (!chip) return null
        const dot = chip.querySelector('[data-agent-chip-phase]')
        return {
          present: true,
          text: (chip.querySelector('[data-agent-chip-name]')?.textContent ?? '').trim(),
          profile: chip.getAttribute('data-agent-chip') ?? '',
          phaseClass: dot?.className ?? '',
          pulsing: (dot?.className ?? '').includes('animate-pulse'),
          destroyTitle: chip.querySelector('[data-agent-chip-destroy]')?.getAttribute('title') ?? ''
        }
      })()`),
    clickChip: async () => {
      await main.eval(`${CHIP}?.querySelector('button:not([data-agent-chip-destroy])')?.click()`)
      await sleep(300)
    },
    clickChipDestroy: () =>
      main.eval<boolean>(`(() => {
        const x = ${CHIP}?.querySelector('[data-agent-chip-destroy]')
        if (!x) return false
        x.click()
        return true
      })()`),
    detailDialog: () =>
      main.eval<AgentDetailDialogShot | null>(`(() => {
        const dlg = ${DIALOG}
        if (!dlg) return null
        const dot = dlg.querySelector('[data-agent-detail-phase]')
        const total = dlg.querySelector('[data-cache-hit="total"]')?.textContent?.trim()
        const last = dlg.querySelector('[data-cache-hit="last"]')?.textContent?.trim()
        return {
          profile: dlg.getAttribute('data-agent-detail-dialog') ?? '',
          phaseClass: dot?.className ?? '',
          pulsing: (dot?.className ?? '').includes('animate-pulse'),
          text: (dlg.textContent ?? '').trim(),
          cache: total !== undefined && last !== undefined ? { total, last } : null
        }
      })()`),
    closeDetailDialog: async () => {
      await main.eval(`${DIALOG}?.querySelector('[data-agent-detail-close]')?.click()`)
      await until(() => main.eval<boolean>(`${DIALOG} === null`), 'agent detail dialog closed')
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 设置窗口「监视器」页（MonitorSettings）—— 运行时观测迁去 RightPanel 之后，这里是三个子页：
// 「LLM 请求」（HttpLogSettings，缺省）、「分类器」（ClassifierLogSettings）与「应用日志」（AppLogSettings，
// main.log 的尾部）；旧的 `monitor/agents` hash 自然回落到缺省的第一个。
//
// 锚点：当前子页的工具栏 —— `[data-monitor-toolbar]`（请求日志）、`[data-classifier-log-toolbar]`
// （分类器日志）或 `[data-app-log-toolbar]`（应用日志），只有当前子页那一个在 DOM 里。子标签条 = 工具栏最近的子页根（.flex.flex-col
// .h-full.min-h-0）的祖父（MonitorSettings 根）的第一个子节点（PanelTabBar，按钮是直接子节点）；
// 激活态认按钮里的选中下划线 `span.bg-accent`，哪个 tab 认按钮里的 lucide 图标类（文案是 i18n 产物，
// 不认）：lucide-file-text = 请求日志，lucide-scan-search = 分类器，lucide-scroll-text = 应用日志。顶层 tab 导航沿用
// `[data-settings-nav]` 那列（settingsTabsPane 同一锚点），「智能体」tab 已拆除的判据是导航里不再出现
// 它的图标（lucide-bot）。

export interface MonitorSettingsPane {
  /** 监视器子标签条的 tab 按钮数（智能体 + 请求日志 + 分类器 + 应用日志 = 4） */
  subTabCount(): Promise<number>
  /** 子标签条上有一个 tab 呈激活态（选中下划线在） */
  subTabActive(): Promise<boolean>
  /** 激活的子 tab 的序号（DOM 序，从 0 数；没有激活的 → -1） */
  activeSubTab(): Promise<number>
  /** 子 tab 的图标类（DOM 序）—— 认是哪一页用，不认文案 */
  subTabIcons(): Promise<string[]>
  /** 此刻画着的是哪个子页（按工具栏认） */
  page(): Promise<'agents' | 'httpLogs' | 'classifierLogs' | 'appLog' | null>
  /** 应用日志页说明行里的路径（`[data-app-log-path]`；不在这一页 → ''） */
  appLogPath(): Promise<string>
  /** 应用日志页此刻显示的条数（`[data-app-log-entry]`） */
  appLogEntryCount(): Promise<number>
  /** 点第 index 个子 tab（DOM 序） */
  clickSubTab(index: number): Promise<void>
  /** 顶层 tab 导航的图标类（DOM 序）—— 「没有独立智能体 tab」按没有 lucide-bot 断 */
  navIcons(): Promise<string[]>
  /** 设置窗口当前 hash（`#settings/<tab>[/<sub>]`） */
  hash(): Promise<string>
}

/** 监视器四个子页的工具栏（只在当前子页那一个在 DOM 里） */
const MONITOR_PAGE_TOOLBAR = `(document.querySelector('[data-agent-monitor-toolbar]') ?? document.querySelector('[data-monitor-toolbar]') ?? document.querySelector('[data-classifier-log-toolbar]') ?? document.querySelector('[data-app-log-toolbar]'))`

/**
 * 设置窗口监视器页（`openSettings('monitor/...')` 之后调用；自带就绪等待：四个子页的工具栏
 * `[data-agent-monitor-toolbar]` / `[data-monitor-toolbar]` / `[data-classifier-log-toolbar]` / `[data-app-log-toolbar]` 任一上屏）
 */
export async function monitorSettingsPane(settings: CdpClient): Promise<MonitorSettingsPane> {
  const SUB_BAR = `${MONITOR_PAGE_TOOLBAR}?.closest('.flex.flex-col.h-full.min-h-0')?.parentElement?.parentElement?.firstElementChild`
  const SUB_BUTTONS = `[...(${SUB_BAR}?.querySelectorAll(':scope > button') ?? [])]`
  // 与 settingsTabsPane 同一根导航列
  const NAV = `document.querySelector('[data-settings-nav]')`
  await until(
    () => settings.eval<boolean>(`${MONITOR_PAGE_TOOLBAR} !== null`),
    'monitor settings ready'
  )
  return {
    subTabCount: () => settings.eval<number>(`${SUB_BUTTONS}.length`),
    subTabActive: () =>
      settings.eval<boolean>(`!!${SUB_BAR}?.querySelector(':scope > button > span.bg-accent')`),
    activeSubTab: () =>
      settings.eval<number>(
        `${SUB_BUTTONS}.findIndex((b) => b.querySelector(':scope > span.bg-accent') !== null)`
      ),
    subTabIcons: () =>
      settings.eval<string[]>(`${SUB_BUTTONS}
        .map((b) => [...(b.querySelector('svg')?.classList ?? [])].find((c) => c.startsWith('lucide-') && c !== 'lucide') ?? '')`),
    page: () =>
      settings.eval<'agents' | 'httpLogs' | 'classifierLogs' | 'appLog' | null>(`(() => {
        if (document.querySelector('[data-agent-monitor-toolbar]')) return 'agents'
        if (document.querySelector('[data-monitor-toolbar]')) return 'httpLogs'
        if (document.querySelector('[data-classifier-log-toolbar]')) return 'classifierLogs'
        if (document.querySelector('[data-app-log-toolbar]')) return 'appLog'
        return null
      })()`),
    appLogPath: () =>
      settings.eval<string>(
        `(document.querySelector('[data-app-log-path]')?.textContent ?? '').trim()`
      ),
    appLogEntryCount: () =>
      settings.eval<number>(`document.querySelectorAll('[data-app-log-entry]').length`),
    clickSubTab: async (index) => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${SUB_BUTTONS}[${index}]
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`monitor sub tab #${index} not found`)
      await sleep(150)
    },
    navIcons: () =>
      settings.eval<string[]>(`[...(${NAV}?.querySelectorAll(':scope > button') ?? [])]
        .map((b) => [...(b.querySelector('svg')?.classList ?? [])].find((c) => c.startsWith('lucide-')) ?? '')`),
    hash: () => settings.eval<string>('location.hash')
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 设置窗口「监视器 → 分类器」子页（ClassifierLogSettings）—— 每次调用分类模型一行。
//
// 锚点（产品代码专门留的 data 属性）：
//   - 页根 = `[data-classifier-log-toolbar]` 的父节点；提示行 `[data-classifier-log-hint]`，它的下一个
//     兄弟是列表滚动区（空态时里面只有一句文案）；
//   - 行 = `[data-classifier-log-id="<id>"]`（带 `data-status`），行内第一个 button 是行头：
//     spans 依次为 时间 / 场景标签 / 对象摘要（font-mono）/ 结果（`[data-classifier-log-result]`）/ 耗时；
//   - 展开的详情里：状态 `[data-classifier-log-status]`（它的父节点是元信息行），错误框是元信息行的下一个
//     兄弟（带 border-amber），每道题 `[data-classifier-question="<键>"]`，选项
//     `[data-classifier-option="<名>"]`（选中的带 `data-chosen="true"`）；各节标题是 uppercase 的那个 div，
//     节内容是它的下一个兄弟 —— 节按标题文案认，文案由 spec 从语言包交进来；
//   - 工具栏：会话下拉 / 场景下拉 / 状态下拉各占一格（顺序固定），右端两颗图标钮：刷新（lucide-refresh-cw）
//     与清空（lucide-trash-2 / lucide-trash2）。下拉是 ZenSelect / SessionPicker：第一个 button 是触发钮，
//     打开后选项是面板里的 button，按选项文字点。
// id 是 uuid（十六进制与连字符），直接进属性选择器无需转义。

export interface ClassifierLogRowShot {
  id: string
  status: string
  /** 行头上的场景标签（已译；不认识的场景是原名） */
  scene: string
  subject: string
  /** 结果格：ok 是答案摘要（如 `read_only 93%`），否则是状态标签 */
  result: string
  /** 耗时格的字（`412 ms`） */
  ms: string
}

export interface ClassifierLogDetailShot {
  /** 状态标签的字与配色（emerald = ok，amber = 其余） */
  status: string
  statusTone: 'ok' | 'warn' | ''
  /** 元信息行全文（模型、耗时、用量、会话、工具调用、状态） */
  meta: string
  /** 错误框的字（没有就是 ''） */
  error: string
  /** 题目：键 → 选项（DOM 序） */
  questions: Record<string, Array<{ label: string; chosen: boolean; text: string }>>
  /** 按节标题取节内容的全文（标题由 spec 交进来，见 `section`） */
  sections: Record<string, string>
}

export interface ClassifierLogPane {
  /** 等工具栏上屏 */
  ready(): Promise<void>
  /** 列表此刻的行（DOM 序 = 新的在前） */
  rows(): Promise<ClassifierLogRowShot[]>
  /** 等行数变成 n */
  waitRowCount(n: number): Promise<ClassifierLogRowShot[]>
  /** 列表区的全文（空态时就是那一句） */
  listText(): Promise<string>
  /** 提示行的字 */
  hint(): Promise<string>
  /** 清空钮禁用着没有 */
  clearDisabled(): Promise<boolean>
  /** 点刷新 */
  refresh(): Promise<void>
  /** 点清空（弹确认框；确认 / 取消用 confirmPane） */
  clickClear(): Promise<void>
  /** 点某一行的行头（展开 / 收起） */
  toggle(id: string): Promise<void>
  /** 展开着的行 id（同时至多一条） */
  expandedIds(): Promise<string[]>
  /** 等某一行的详情上屏并取下来；`sectionTitles` 是要取的节标题（语言包里的文案） */
  detail(id: string, sectionTitles: string[]): Promise<ClassifierLogDetailShot>
  /** 工具栏第 slot 个下拉（0 = 会话，1 = 场景，2 = 状态）：打开它、点文字为 label 的选项 */
  pickFilter(slot: 0 | 1 | 2, label: string): Promise<void>
  /** 工具栏第 slot 个下拉打开后列出的选项文字（再收起） */
  filterOptions(slot: 0 | 1 | 2): Promise<string[]>
}

export function classifierLogPane(settings: CdpClient): ClassifierLogPane {
  const TOOLBAR = `document.querySelector('[data-classifier-log-toolbar]')`
  const HINT = `document.querySelector('[data-classifier-log-hint]')`
  const LIST = `${HINT}?.nextElementSibling`
  const ROW = (id: string): string => `document.querySelector('[data-classifier-log-id="${id}"]')`
  const ICON_BUTTON = (icons: string[]): string =>
    `[...(${TOOLBAR}?.querySelectorAll('button') ?? [])].find((b) => ${JSON.stringify(icons)}.some((c) => b.querySelector('svg')?.classList.contains(c)))`
  const SLOT = (slot: number): string => `${TOOLBAR}?.children[${slot}]`
  const rows = (): Promise<ClassifierLogRowShot[]> =>
    settings.eval<
      ClassifierLogRowShot[]
    >(`[...document.querySelectorAll('[data-classifier-log-id]')].map((row) => {
      const spans = [...(row.querySelector('button')?.querySelectorAll(':scope > span') ?? [])]
      return {
        id: row.getAttribute('data-classifier-log-id') ?? '',
        status: row.getAttribute('data-status') ?? '',
        scene: (spans[1]?.textContent ?? '').trim(),
        subject: (spans[2]?.textContent ?? '').trim(),
        result: (row.querySelector('[data-classifier-log-result]')?.textContent ?? '').trim(),
        ms: (spans[4]?.textContent ?? '').trim()
      }
    })`)
  const openSlot = async (slot: number): Promise<void> => {
    await settings.eval(`(${SLOT(slot)}?.querySelector('button')?.click(), true)`)
    await sleep(150)
  }
  /** 打开着的下拉面板里的选项按钮（SessionPicker 的分组标题钮除外：它带 lucide 图标） */
  const SLOT_OPTIONS = (slot: number): string =>
    `[...(${SLOT(slot)}?.querySelectorAll('.absolute button') ?? [])].filter((b) => !b.querySelector('svg'))`
  return {
    ready: async () => {
      await until(() => settings.eval<boolean>(`${TOOLBAR} !== null`), 'classifier log page ready')
    },
    rows,
    waitRowCount: (n) =>
      until(async () => {
        const list = await rows()
        return list.length === n ? list : null
      }, `classifier log rows = ${n}`),
    listText: () => settings.eval<string>(`(${LIST}?.textContent ?? '').trim()`),
    hint: () => settings.eval<string>(`(${HINT}?.textContent ?? '').trim()`),
    clearDisabled: () =>
      settings.eval<boolean>(
        `${ICON_BUTTON(['lucide-trash-2', 'lucide-trash2'])}?.disabled === true`
      ),
    refresh: async () => {
      await settings.eval(`(${ICON_BUTTON(['lucide-refresh-cw'])}?.click(), true)`)
      await sleep(200)
    },
    clickClear: async () => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${ICON_BUTTON(['lucide-trash-2', 'lucide-trash2'])}
        if (!btn || btn.disabled) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error('classifier log clear button missing or disabled')
      await sleep(150)
    },
    toggle: async (id) => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${ROW(id)}?.querySelector('button')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`classifier log row ${id} not found`)
      await sleep(150)
    },
    expandedIds: () =>
      settings.eval<string[]>(`[...document.querySelectorAll('[data-classifier-log-id]')]
        .filter((row) => row.querySelector('[data-classifier-log-status]'))
        .map((row) => row.getAttribute('data-classifier-log-id') ?? '')`),
    detail: async (id, sectionTitles) => {
      await until(
        () =>
          settings.eval<boolean>(
            `${ROW(id)}?.querySelector('[data-classifier-log-status]') != null`
          ),
        `classifier log detail ${id}`
      )
      return settings.eval<ClassifierLogDetailShot>(`(() => {
        const row = ${ROW(id)}
        const status = row.querySelector('[data-classifier-log-status]')
        const meta = status.parentElement
        const next = meta.nextElementSibling
        const error = next && next.className.includes('border-amber') ? (next.textContent ?? '').trim() : ''
        const questions = {}
        for (const q of row.querySelectorAll('[data-classifier-question]')) {
          questions[q.getAttribute('data-classifier-question')] = [...q.querySelectorAll('[data-classifier-option]')].map((o) => ({
            label: o.getAttribute('data-classifier-option') ?? '',
            chosen: o.getAttribute('data-chosen') === 'true',
            text: (o.textContent ?? '').trim()
          }))
        }
        const sections = {}
        const titles = ${JSON.stringify(sectionTitles)}
        for (const el of row.querySelectorAll('div')) {
          if (el.children.length !== 0) continue
          const text = (el.textContent ?? '').trim()
          if (!titles.includes(text) || !el.className.includes('uppercase')) continue
          sections[text] = (el.nextElementSibling?.textContent ?? '').trim()
        }
        return {
          status: (status.textContent ?? '').trim(),
          statusTone: status.className.includes('emerald') ? 'ok' : status.className.includes('amber') ? 'warn' : '',
          meta: (meta.textContent ?? '').trim(),
          error,
          questions,
          sections
        }
      })()`)
    },
    pickFilter: async (slot, label) => {
      await openSlot(slot)
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${SLOT_OPTIONS(slot)}.find((b) => (b.textContent ?? '').trim() === ${JSON.stringify(label)})
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`filter #${slot} has no option ${label}`)
      await sleep(250)
    },
    filterOptions: async (slot) => {
      await openSlot(slot)
      const labels = await settings.eval<string[]>(
        `${SLOT_OPTIONS(slot)}.map((b) => (b.textContent ?? '').trim())`
      )
      await openSlot(slot)
      return labels
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 浏览器独立窗口（#browser-window）：BrowserWindowShell = 标签条 + 工具条 + 提示条 + 页面区，页面区
// 是单页视图（缺省，BrowserSinglePage）或平铺墙（BrowserWall 卡片墙）；以及主窗顶栏右侧打开它的那颗按钮。
//
// 锚点（全是产品代码专门留的 data 属性，不认文案 / 类名）：
//   - 窗口根 = `[data-browser-window]`，当前视图在它的 `data-view-mode`（single | wall）；
//   - 标签条上的标签 = `[data-browser-tab="<tabId>"]`，选中的那个带 `data-selected="true"`（两种视图都有）；
//   - 工具条上的视图切换 = `[data-browser-view-toggle]`（值是当前视图）；
//   - 单页视图的页面区 = `[data-browser-page="<tabId>"]`（只给选中的那页；空白 / 出错时没有）；
//   - 墙格 = `[data-wall-cell="<tabId>"]`，滚动容器 = 墙格的父节点（BrowserWall 的 grid，
//     墙空时它不在 DOM 里）；
//   - 卡片 = `[data-browser-card="<tabId>"]`，选中的那张带 `data-active="true"`；
//   - 页面区 = 卡片里的 `[data-page-area]`（主进程把 WebContentsView 叠在它的矩形上）；
//   - 主窗开窗按钮 = `[data-open-browser-window]`。
// 墙上的那几样（cardIds / cellRect / pageAreaRect / wallRect …）只在平铺视图里有：测墙的用例先 useView('wall')。
// tab id 是 UUID（十六进制与连字符），直接进属性选择器无需转义。
//
// 窗口「开没开」不从这里读：e2e 带着 `--disable-renderer-backgrounding` /
// `--disable-backgrounding-occluded-windows` 启动，`document.visibilityState` 不反映窗口是否隐藏
// —— 用 IPC `window.api.browserView.isWindowOpen()`。

/** 一个元素的视口矩形（CSS px） */
export interface WallRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface BrowserWallPane {
  /** 窗口根 `[data-browser-window]` 已挂载 */
  mounted(): Promise<boolean>
  /** 当前视图；窗口根没挂载时回 null */
  viewMode(): Promise<'single' | 'wall' | null>
  /** 切到某个视图（点工具条上的切换按钮；已经是就不点），等外壳换好 */
  useView(mode: 'single' | 'wall'): Promise<void>
  /** 标签条上的标签 tab id（顺序 = 标签条顺序）—— 两种视图都有 */
  tabIds(): Promise<string[]>
  /** 标签条上选中的标签（正常恰好一个；没有 tab 时为空） */
  selectedTabIds(): Promise<string[]>
  /** 单页视图里显示着的那页（`[data-browser-page]`）；没有页面区（平铺视图、空白页、错误页）回 null */
  singlePageTabId(): Promise<string | null>
  /** 单页视图页面区的矩形；没有回 null */
  singlePageRect(): Promise<WallRect | null>
  /** 墙上卡片的 tab id（DOM 序 = tab 顺序） */
  cardIds(): Promise<string[]>
  /** 带 `data-active="true"` 的卡片的 tab id（正常恰好一个；墙空时为空） */
  activeCardIds(): Promise<string[]>
  /** 某张卡片的矩形；不在 DOM 里回 null */
  cardRect(tabId: string): Promise<WallRect | null>
  /** 某张卡片所在墙格的矩形；不在 DOM 里回 null */
  cellRect(tabId: string): Promise<WallRect | null>
  /** 某张卡片页面区（WebContentsView 叠上去的那块）的矩形；卡片不挂页面时回 null */
  pageAreaRect(tabId: string): Promise<WallRect | null>
  /** 墙的滚动容器的矩形；墙空时回 null */
  wallRect(): Promise<WallRect | null>
  /** 滚动容器的 scrollTop（墙空时 0） */
  scrollTop(): Promise<number>
  /** 把墙滚回顶上并等它停在 0 */
  scrollToTop(): Promise<void>
}

/** 浏览器窗口（`app.browserWindow()` 连上的那个页面）：标签条、视图切换、单页视图与卡片墙 */
export function browserWallPane(bw: CdpClient): BrowserWallPane {
  const SCROLLER = `document.querySelector('[data-wall-cell]')?.parentElement`
  const rectOf = (expr: string): Promise<WallRect | null> =>
    bw.eval<WallRect | null>(`(() => {
      const el = ${expr}
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
    })()`)
  const scrollTop = (): Promise<number> => bw.eval<number>(`${SCROLLER}?.scrollTop ?? 0`)
  const viewMode = (): Promise<'single' | 'wall' | null> =>
    bw.eval<'single' | 'wall' | null>(
      `document.querySelector('[data-browser-window]')?.dataset.viewMode ?? null`
    )
  return {
    mounted: () => bw.eval<boolean>(`!!document.querySelector('[data-browser-window]')`),
    viewMode,
    useView: async (mode) => {
      await until(async () => (await viewMode()) !== null, 'browser window shell mounted')
      if ((await viewMode()) === mode) return
      await bw.eval(`document.querySelector('[data-browser-view-toggle]').click()`)
      await until(async () => (await viewMode()) === mode, `browser window in ${mode} view`)
    },
    tabIds: () =>
      bw.eval<string[]>(
        `[...document.querySelectorAll('[data-browser-tab]')].map((el) => el.dataset.browserTab)`
      ),
    selectedTabIds: () =>
      bw.eval<string[]>(
        `[...document.querySelectorAll('[data-browser-tab][data-selected="true"]')].map((el) => el.dataset.browserTab)`
      ),
    singlePageTabId: () =>
      bw.eval<string | null>(
        `document.querySelector('[data-browser-page]')?.dataset.browserPage ?? null`
      ),
    singlePageRect: () => rectOf(`document.querySelector('[data-browser-page]')`),
    cardIds: () =>
      bw.eval<string[]>(
        `[...document.querySelectorAll('[data-browser-card]')].map((el) => el.dataset.browserCard)`
      ),
    activeCardIds: () =>
      bw.eval<string[]>(
        `[...document.querySelectorAll('[data-browser-card][data-active="true"]')].map((el) => el.dataset.browserCard)`
      ),
    cardRect: (tabId) => rectOf(`document.querySelector('[data-browser-card="${tabId}"]')`),
    cellRect: (tabId) => rectOf(`document.querySelector('[data-wall-cell="${tabId}"]')`),
    pageAreaRect: (tabId) =>
      rectOf(`document.querySelector('[data-browser-card="${tabId}"] [data-page-area]')`),
    wallRect: () => rectOf(SCROLLER),
    scrollTop,
    scrollToTop: async () => {
      await bw.eval(`(() => { const s = ${SCROLLER}; if (s) s.scrollTop = 0 })()`)
      await until(async () => (await scrollTop()) === 0, 'browser wall scrolled to top')
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 浏览器窗口的外壳（Chrome 的样子）：标签条、工具条（地址栏 / 缩放标识 / ⋮）、提示条、新标签页。
// 锚点同样只认产品留的 data 属性：
//   - 标签 = `[data-browser-tab="<tabId>"]`（mousedown 选中、右键出菜单），标签上的 agent 圆点 =
//     `[data-agent-dot="<sessionId>"]`；标签条的 + = `[data-browser-new-tab]`，右端「搜索标签页」=
//     `[data-browser-tab-search]`；
//   - 地址栏未聚焦 = `[data-omnibox-display="<完整地址>"]`（mousedown 进编辑），编辑中 = `[data-omnibox-input]`；
//     缩放标识 = `[data-browser-zoom="<百分比>"]`；⋮ = `[data-browser-more]`；
//   - 提示条 = `[data-agent-infobar="<sessionId>"]`，「查看对话」= `[data-agent-infobar-open]`；
//   - 新标签页 = `[data-new-tab-page]`。
// 菜单是原生的（`contextMenu:popup`）：bootstrap.cjs 的桩在**发起调用的窗口**里读 `__E2E_MENU_PICK`、写
// `__E2E_MENU_ITEMS`，所以这里的菜单助手把钉选与读项都做在浏览器窗口这个客户端上（armMenu / lastMenuItems）。

export interface BrowserOmniboxInput {
  value: string
  /** 是 document.activeElement */
  focused: boolean
  selectionStart: number | null
  selectionEnd: number | null
}

/**
 * 浏览器窗口弹层（站点信息气泡、地址栏下拉）所在的文档（在外壳页面里求值）：页面上方那块透明 view，外壳 `window.open`
 * 出来的。按名字开，已经开着就是原来那个。
 */
const BROWSER_POPOVER_DOC = `window.open('', 'shuvix-browser-popover').document`

/** 地址栏下拉建议的一行（`[data-omnibox-match]`） */
export interface BrowserOmniboxRow {
  /** url / search / history / tab */
  kind: string
  /** 列表里的唯一键（`url:<地址>`、`search:<词>`、`history:<地址>`、`tab:<id>`） */
  key: string
  selected: boolean
}

export interface BrowserShellPane {
  /** 左键 mousedown 一个标签（标签条在 mousedown 时选中）；标签不在抛错 */
  clickTab(tabId: string): Promise<void>
  /** 点标签条上的 + */
  clickNewTab(): Promise<void>
  /** 标签上 agent 圆点的会话 id（`data-agent-dot`，不知道会话时是空串）；没有圆点回 null */
  agentDot(tabId: string): Promise<string | null>
  /** 提示条：会话 id 与文字；没有提示条回 null */
  infobar(): Promise<{ sessionId: string; text: string } | null>
  /** 点提示条上的「查看对话」；按钮不在抛错 */
  clickInfobarOpen(): Promise<void>
  /** 地址栏未聚焦时显示的完整地址（空白页为空串）；正在编辑时回 null */
  omniboxDisplay(): Promise<string | null>
  /** mousedown 地址栏进编辑，等 input 挂上并拿到焦点 */
  beginOmniboxEdit(): Promise<void>
  /** 地址栏 input 的状态；不在编辑回 null */
  omniboxInput(): Promise<BrowserOmniboxInput | null>
  /** 往地址栏 input 里打一段字（整段替换：原生 value setter + input 事件） */
  typeInOmnibox(text: string): Promise<void>
  /**
   * 经 CDP `Input.insertText` 往**已聚焦**的地址栏里打一段字（可信输入：真的 InputEvent、inputType
   * insertText、光标在末尾；进编辑时整段地址是选中的，打进去的字替换它）。**不等** value === text ——
   * 内联补全会把它补长 —— 等 value 停住不变（settleMs 内没再变）之后回此刻的值与选区。
   */
  typeInOmniboxTrusted(
    text: string,
    opts?: { settleMs?: number }
  ): Promise<{ value: string; selectionStart: number | null; selectionEnd: number | null }>
  /** 地址栏下拉建议的行（DOM 序）：种类（`data-omnibox-match`）、键（`data-omnibox-key`）、是否选中；没开为空 */
  omniboxPopupRows(): Promise<BrowserOmniboxRow[]>
  /** 在地址栏 input 上按一个键 */
  pressInOmnibox(key: 'Enter' | 'Escape'): Promise<void>
  /** 地址栏右端缩放标识的百分比；没有标识回 null */
  zoomIndicator(): Promise<number | null>
  /** 点缩放标识（重置到 100%）；标识不在抛错 */
  clickZoomIndicator(): Promise<void>
  /** 页面区是新标签页 */
  newTabPageShown(): Promise<boolean>
  /** 新标签页搜索框的占位文字（写着搜索引擎名）；没有新标签页回 null */
  newTabPagePlaceholder(): Promise<string | null>
  /** 标签条上某个标签的文字（标题 / 内部页面的名字）；标签不在回 null */
  tabLabel(tabId: string): Promise<string | null>
  /** 右键一个标签：钉好要选的项（null = 取消）、等菜单弹出，回菜单项 */
  tabMenu(tabId: string, pick: string | null): Promise<MenuItemShot[]>
  /** 工具条上的 ⋮ */
  moreMenu(pick: string | null): Promise<MenuItemShot[]>
  /** 标签条右端的「搜索标签页」 */
  tabSearchMenu(pick: string | null): Promise<MenuItemShot[]>
}

/** 浏览器窗口的外壳（`app.browserWindow()` 连上的那个页面） */
export function browserShellPane(bw: CdpClient): BrowserShellPane {
  const TAB = (id: string): string => `document.querySelector('[data-browser-tab="${id}"]')`
  const INPUT = `document.querySelector('[data-omnibox-input]')`
  const clickSel = async (sel: string, what: string): Promise<void> => {
    const ok = await bw.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)})
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`${what} (${sel}) not in the browser window`)
  }
  const omniboxInput = (): Promise<BrowserOmniboxInput | null> =>
    bw.eval<BrowserOmniboxInput | null>(`(() => {
      const el = ${INPUT}
      if (!el) return null
      return {
        value: el.value,
        focused: document.activeElement === el,
        selectionStart: el.selectionStart,
        selectionEnd: el.selectionEnd
      }
    })()`)
  /** 钉好选择 → 触发 → 等菜单弹出、回项（项里没有钉的那一项就抛：桩照钉的回，什么也不会发生） */
  const menu = async (
    trigger: string,
    pick: string | null,
    what: string
  ): Promise<MenuItemShot[]> => {
    await armMenu(bw, pick)
    const fired = await bw.eval<boolean>(`(() => { ${trigger} })()`)
    if (!fired) throw new Error(`${what}: trigger not in the browser window`)
    const items = await lastMenuItems(bw)
    if (pick !== null && !items.some((it) => it.id === pick)) {
      throw new Error(
        `${what}: item "${pick}" not offered (got: ${items.map((it) => it.id ?? '-').join(', ')})`
      )
    }
    return items
  }
  return {
    clickTab: async (tabId) => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = ${TAB(tabId)}
        if (!el) return false
        el.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
        el.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true, cancelable: true }))
        el.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true, cancelable: true }))
        return true
      })()`)
      if (!ok) throw new Error(`tab ${tabId} not in the browser window's tab strip`)
    },
    clickNewTab: () => clickSel('[data-browser-new-tab]', 'new-tab button'),
    agentDot: (tabId) =>
      bw.eval<string | null>(
        `${TAB(tabId)}?.querySelector('[data-agent-dot]')?.getAttribute('data-agent-dot') ?? null`
      ),
    infobar: () =>
      bw.eval<{ sessionId: string; text: string } | null>(`(() => {
        const el = document.querySelector('[data-agent-infobar]')
        if (!el) return null
        return { sessionId: el.getAttribute('data-agent-infobar') ?? '', text: el.textContent ?? '' }
      })()`),
    clickInfobarOpen: () => clickSel('[data-agent-infobar-open]', 'infobar "View conversation"'),
    omniboxDisplay: () =>
      bw.eval<string | null>(
        `document.querySelector('[data-omnibox-display]')?.getAttribute('data-omnibox-display') ?? null`
      ),
    beginOmniboxEdit: async () => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = document.querySelector('[data-omnibox-display]')
        if (!el) return false
        el.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }))
        return true
      })()`)
      if (!ok) throw new Error('omnibox display not in the browser window')
      await until(
        async () => (await omniboxInput())?.focused === true,
        'omnibox input mounted and focused'
      )
    },
    omniboxInput,
    typeInOmnibox: async (text) => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = ${INPUT}
        if (!el) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, ${JSON.stringify(text)})
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      if (!ok) throw new Error('omnibox is not in edit mode')
      await until(async () => (await omniboxInput())?.value === text, `omnibox reads "${text}"`)
    },
    typeInOmniboxTrusted: async (text, opts = {}) => {
      const settleMs = opts.settleMs ?? 600
      const before = await omniboxInput()
      if (!before?.focused) throw new Error('omnibox input is not in edit mode / not focused')
      await bw.send('Input.insertText', { text })
      // 先等打进去的字落进 value（以它开头；内联补全会接着补长），再等 value 与选区停住 settleMs 不变
      let last = await until(async () => {
        const now = await omniboxInput()
        return now && now.value.toLowerCase().startsWith(text.toLowerCase()) ? now : null
      }, `omnibox took the typed "${text}"`)
      let stableSince = Date.now()
      for (;;) {
        await sleep(100)
        const now = await omniboxInput()
        if (!now) throw new Error('omnibox left edit mode while settling')
        if (
          now.value !== last.value ||
          now.selectionStart !== last.selectionStart ||
          now.selectionEnd !== last.selectionEnd
        ) {
          last = now
          stableSince = Date.now()
        } else if (Date.now() - stableSince >= settleMs) {
          return {
            value: now.value,
            selectionStart: now.selectionStart,
            selectionEnd: now.selectionEnd
          }
        }
      }
    },
    omniboxPopupRows: () =>
      bw.eval<BrowserOmniboxRow[]>(
        `[...${BROWSER_POPOVER_DOC}.querySelectorAll('[data-omnibox-match]')].map((el) => ({
          kind: el.getAttribute('data-omnibox-match') ?? '',
          key: el.getAttribute('data-omnibox-key') ?? '',
          selected: el.getAttribute('data-selected') === 'true'
        }))`
      ),
    pressInOmnibox: async (key) => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = ${INPUT}
        if (!el) return false
        el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))
        return true
      })()`)
      if (!ok) throw new Error('omnibox is not in edit mode')
    },
    zoomIndicator: () =>
      bw.eval<number | null>(`(() => {
        const el = document.querySelector('[data-browser-zoom]')
        return el ? Number(el.getAttribute('data-browser-zoom')) : null
      })()`),
    clickZoomIndicator: () => clickSel('[data-browser-zoom]', 'zoom indicator'),
    newTabPageShown: () => bw.eval<boolean>(`!!document.querySelector('[data-new-tab-page]')`),
    newTabPagePlaceholder: () =>
      bw.eval<string | null>(
        `document.querySelector('[data-new-tab-page] input')?.getAttribute('placeholder') ?? null`
      ),
    tabLabel: (tabId) =>
      bw.eval<string | null>(`(() => {
        const el = ${TAB(tabId)}
        return el ? (el.textContent ?? '').trim() : null
      })()`),
    tabMenu: (tabId, pick) =>
      menu(
        `const el = ${TAB(tabId)}
        if (!el) return false
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        return true`,
        pick,
        `tab ${tabId} context menu`
      ),
    moreMenu: (pick) =>
      menu(
        `const el = document.querySelector('[data-browser-more]')
        if (!el) return false
        el.click()
        return true`,
        pick,
        'toolbar ⋮ menu'
      ),
    tabSearchMenu: (pick) =>
      menu(
        `const el = document.querySelector('[data-browser-tab-search]')
        if (!el) return false
        el.click()
        return true`,
        pick,
        'search-tabs menu'
      )
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 浏览器窗口里的历史记录页（内部页面 shuvix://history，BrowserHistoryPage，2026-10-29）。在浏览器窗口这个客户端上读。
//
// 锚点：
//   - 页面根 = `[data-browser-history-page]`；一天一个 `section[data-history-day="<YYYY-MM-DD>"]`（本地日期）；
//   - 一行 = `[data-history-item="<天>|<网址 id>|<会话 id>"]`，带 `data-history-url`（完整地址）与
//     `data-history-session`（agent 打开的那行才有）；行里的标题链接 = `[data-history-open]`，删除 = `[data-history-remove]`；
//   - agent 那行的会话标签 = `[data-history-agent="<会话 id>"]`（文字 = 会话标题），点它回到那段对话；
//   - 搜索框 = `[data-history-search]`，过滤 = `[data-history-filter="all|user|agent"]`，清除 = `[data-history-clear]`
//     → `[data-history-clear-confirm]`，空态 = `[data-history-empty]`。

export interface HistoryPageItemShot {
  key: string
  url: string
  /** agent 打开的那行的会话 id；用户自己的为 null */
  sessionId: string | null
  /** 所在那一天（`data-history-day`） */
  day: string | null
  /** 会话标签的文字；没有标签为 null */
  agentChip: string | null
}

export interface HistoryPagePane {
  /** 历史记录页挂着 */
  present(): Promise<boolean>
  /** 各天的分组（DOM 序） */
  days(): Promise<string[]>
  /** 全部行（DOM 序） */
  items(): Promise<HistoryPageItemShot[]>
  /** 点某个会话的标签；不在抛错 */
  clickAgentChip(sessionId: string): Promise<void>
}

/** 浏览器窗口里的历史记录页（shuvix://history） */
export function historyPagePane(bw: CdpClient): HistoryPagePane {
  const ROOT = `document.querySelector('[data-browser-history-page]')`
  return {
    present: () => bw.eval<boolean>(`!!${ROOT}`),
    days: () =>
      bw.eval<string[]>(
        `[...(${ROOT}?.querySelectorAll('[data-history-day]') ?? [])].map((el) => el.getAttribute('data-history-day') ?? '')`
      ),
    items: () =>
      bw.eval<HistoryPageItemShot[]>(
        `[...(${ROOT}?.querySelectorAll('[data-history-item]') ?? [])].map((el) => ({
          key: el.getAttribute('data-history-item') ?? '',
          url: el.getAttribute('data-history-url') ?? '',
          sessionId: el.getAttribute('data-history-session'),
          day: el.closest('[data-history-day]')?.getAttribute('data-history-day') ?? null,
          agentChip: (() => {
            const chip = el.querySelector('[data-history-agent]')
            return chip ? (chip.textContent ?? '').trim() : null
          })()
        }))`
      ),
    clickAgentChip: async (sessionId) => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = ${ROOT}?.querySelector('[data-history-agent="${sessionId}"]')
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!ok) throw new Error(`history page: no agent chip for session ${sessionId}`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 浏览器窗口里的三样 DOM（2026-10-16）：内部设置页 shuvix://settings（BrowserSettingsPage）、地址栏的站点信息
// 气泡（SiteInfoBubble）、证书错误的整页警告（PageFaces 的 CertInterstitial）。都在浏览器窗口这个客户端上读。
//
// 锚点：
//   - 设置页根 = `[data-browser-settings-page]`（**一律以它为范围**：主设置窗口的导航也叫 `data-settings-nav`）；
//     左侧导航 = 其中的 `[data-settings-nav="<节>"]`，三节 = `[data-settings-section="search|privacy|certificates"]`；
//     搜索引擎 = search 节里唯一的 `select`；「忽略证书错误」= certificates 节里的 Toggle（`button.rounded-full`，
//     开 = `bg-accent`），开着时的警告 = 该节里的 `lucide-triangle-alert`；「放行过的网站」= certificates 节卡片的
//     最后一行，subtitle 是标题块的第二个子节点；站点行 = `[data-site-row="<网站>"]`（网站 = 可注册域名 / IP /
//     localhost；删除 `[data-clear-site]` → 确认 `[data-clear-site-confirm]`；网站名按钮 `[data-site-open="<网站>"]`
//     进详情；subtitle = 行里的 `.mt-0.5`），搜索框 = `[data-site-search]`，排序 = privacy 节里唯一的 `select`，
//     合计一行 = `[data-site-data-total]`，空态 = privacy 节里的 `div.text-center p`；
//     删除浏览数据 = `[data-clear-all]` → `[data-clear-all-confirm]`；
//   - 站点详情（BrowserSiteDetails，设置页里点进一个网站）= `[data-site-details="<网站>"]`，返回 = `[data-site-details-back]`，
//     网站名下的一行 = `h2 + p`，空态 = `[data-site-details-empty]`；存储类别 = `[data-site-category="<类别>"]`（值 =
//     `.tabular-nums`），来源 = `[data-site-origin="<origin>"]`（subtitle `.mt-0.5`）；删除 = `[data-site-data-delete="<key>"]`
//     → 确认 `[data-site-data-confirm="<key>"]`（key = site / 类别 / `origin:<origin>` / cookies）；Cookie 行 =
//     `[data-site-cookie="<名字>"]`，唯一键 `data-site-cookie-key="<域>|<路径>|<名字>"`，展开 = `[data-site-cookie-toggle]`，
//     值 = `[data-site-cookie-value]`，删这一条（不确认）= `[data-site-cookie-delete]`；
//   - 站点信息按钮 = `[data-site-info-button]`（地址栏左端，只有网页 / 本地文件有）；气泡 = `[data-site-info="<host>"]`，
//     连接一行 = `[data-site-connection="secure|insecure|local"]`，cookie 数 = `[data-site-cookies="<n>"]`，删除 =
//     `[data-site-clear]` → `[data-site-clear-confirm]`，网站设置 = `[data-site-settings]`。气泡与地址栏下拉都渲染在
//     页面上方那块透明 view 的文档里（`BROWSER_POPOVER_DOC`），不在外壳的 document 里。Esc 是 document 上的 keydown；
//   - 证书警告 = `[data-cert-interstitial="<host:port>"]`（也是 `[data-page-error="cert"]`），高级 = `[data-cert-advanced]`，
//     继续前往 = `[data-cert-proceed]`（高级展开后才有），返回 = `[data-cert-back]`。

export interface BrowserSettingsPageShot {
  /** 设置页挂着 */
  present: boolean
  /** 左侧导航的节（紧凑版没有） */
  navIds: string[]
  /** 搜索引擎下拉框的值 */
  engine: string | null
  /** 「忽略证书错误」开着；找不到开关为 null */
  ignoreCertOn: boolean | null
  /** 开着时的那条警告在 */
  warning: boolean
  /** 「放行过的网站」那一行写的字（没有时是「None / 没有 / なし」） */
  certExceptionsText: string
  /** 网站数据的行（DOM 序）：网站（`data-site-row`）、整行文字、标题下那行字（大小 · cookies[ · 本地存储]） */
  sites: Array<{ site: string; text: string; subtitle: string }>
  /** 网站数据搜索框的值；不在为 null */
  siteSearch: string | null
  /** 网站数据的排序下拉框的值（name / size）；不在为 null */
  siteSort: string | null
  /** 合计一行的文字；没有为 null */
  siteTotal: string | null
  /** 网站数据的空态文字（有行时为空串） */
  sitesEmptyText: string
}

export interface BrowserSettingsPagePane {
  shot(): Promise<BrowserSettingsPageShot>
  /** 选一个搜索引擎（原生 value setter + change 事件） */
  chooseEngine(value: string): Promise<void>
  /** 拨一下「忽略证书错误」 */
  toggleIgnoreCert(): Promise<void>
  /** 往网站数据搜索框里打一段字（整段替换） */
  typeSiteSearch(text: string): Promise<void>
  /** 某个站点行：删除 → 确认 */
  clearSite(site: string): Promise<void>
  /** 删除浏览数据 → 确认 */
  clearAll(): Promise<void>
  /** 网站数据的排序（原生 value setter + change 事件） */
  chooseSiteSort(value: 'name' | 'size'): Promise<void>
  /** 点某一行的网站名，进它的详情 */
  openSite(site: string): Promise<void>
}

/** 浏览器窗口里的设置页（shuvix://settings） */
export function browserSettingsPagePane(bw: CdpClient): BrowserSettingsPagePane {
  const ROOT = `document.querySelector('[data-browser-settings-page]')`
  const SECTION = (id: string): string =>
    `${ROOT}?.querySelector('[data-settings-section="${id}"]')`
  const clickIn = async (expr: string, what: string): Promise<void> => {
    await until(
      () =>
        bw.eval<boolean>(`(() => {
          const el = ${expr}
          if (!el) return false
          el.click()
          return true
        })()`),
      `browser settings page: ${what}`
    )
    await sleep(150)
  }
  return {
    shot: () =>
      bw.eval<BrowserSettingsPageShot>(`(() => {
        const root = ${ROOT}
        if (!root) {
          return { present: false, navIds: [], engine: null, ignoreCertOn: null, warning: false,
            certExceptionsText: '', sites: [], siteSearch: null, siteSort: null, siteTotal: null,
            sitesEmptyText: '' }
        }
        const certs = ${SECTION('certificates')}
        const toggle = certs?.querySelector('button.rounded-full')
        const card = certs?.querySelector('div.rounded-xl')
        const lastRow = card?.lastElementChild
        const subtitle = lastRow?.firstElementChild?.children?.[1]
        const search = root.querySelector('[data-site-search]')
        return {
          present: true,
          navIds: [...root.querySelectorAll('[data-settings-nav]')].map((b) => b.getAttribute('data-settings-nav')),
          engine: ${SECTION('search')}?.querySelector('select')?.value ?? null,
          ignoreCertOn: toggle ? toggle.className.includes('bg-accent') : null,
          warning: !!certs?.querySelector('.lucide-triangle-alert'),
          certExceptionsText: (subtitle?.textContent ?? '').trim(),
          sites: [...root.querySelectorAll('[data-site-row]')].map((r) => ({
            site: r.getAttribute('data-site-row') ?? '',
            text: (r.textContent ?? '').trim(),
            subtitle: (r.querySelector('.mt-0\\\\.5')?.textContent ?? '').trim()
          })),
          siteSearch: search ? search.value : null,
          siteSort: ${SECTION('privacy')}?.querySelector('select')?.value ?? null,
          siteTotal: root.querySelector('[data-site-data-total]')?.textContent?.trim() ?? null,
          sitesEmptyText: (${SECTION('privacy')}?.querySelector('div.text-center p')?.textContent ?? '').trim()
        }
      })()`),
    chooseEngine: async (value) => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = ${SECTION('search')}?.querySelector('select')
        if (!el) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
        setter.call(el, ${JSON.stringify(value)})
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()`)
      if (!ok) throw new Error('browser settings page: search-engine select not found')
      await sleep(150)
    },
    toggleIgnoreCert: () =>
      clickIn(
        `${SECTION('certificates')}?.querySelector('button.rounded-full')`,
        'ignore-cert toggle'
      ),
    typeSiteSearch: async (text) => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = ${ROOT}?.querySelector('[data-site-search]')
        if (!el) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, ${JSON.stringify(text)})
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      if (!ok) throw new Error('browser settings page: site search box not found')
      await sleep(100)
    },
    clearSite: async (site) => {
      const ROW = `${ROOT}?.querySelector('[data-site-row="${site}"]')`
      await clickIn(`${ROW}?.querySelector('[data-clear-site]')`, `delete site ${site}`)
      await clickIn(`${ROW}?.querySelector('[data-clear-site-confirm]')`, `confirm delete ${site}`)
    },
    clearAll: async () => {
      await clickIn(`${ROOT}?.querySelector('[data-clear-all]')`, 'delete browsing data')
      await clickIn(
        `${ROOT}?.querySelector('[data-clear-all-confirm]')`,
        'confirm delete browsing data'
      )
    },
    chooseSiteSort: async (value) => {
      const ok = await bw.eval<boolean>(`(() => {
        const el = ${SECTION('privacy')}?.querySelector('select')
        if (!el) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
        setter.call(el, ${JSON.stringify(value)})
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()`)
      if (!ok) throw new Error('browser settings page: site sort select not found')
      await sleep(100)
    },
    openSite: (site) =>
      clickIn(
        `${ROOT}?.querySelector('[data-site-open=${JSON.stringify(site)}]')`,
        `open site ${site}`
      )
  }
}

export interface BrowserSiteDetailsShot {
  /** `data-site-details` 的网站；不在详情里为 null */
  site: string | null
  /** 还在读（Loading…） */
  loading: boolean
  /** 空态（`[data-site-details-empty]`：这个网站没有数据） */
  empty: boolean
  /** 网站名下那一行（大小 · N cookies · N origins；空态时是空态那句） */
  header: string
  /** 存储类别：类别 → 右侧的值（大小，或本地存储的「有数据」） */
  categories: Array<{ category: string; value: string }>
  /** 来源行：origin 与标题下那行字 */
  origins: Array<{ origin: string; subtitle: string }>
  /** Cookie 行（DOM 序）：名字、唯一键、整行文字、展开着的值（收着为 null） */
  cookies: Array<{ name: string; key: string; text: string; value: string | null }>
  /** 待确认的删除（`data-site-data-confirm` 的 key）；没有为 null */
  pendingConfirm: string | null
}

export interface BrowserSiteDetailsPane {
  shot(): Promise<BrowserSiteDetailsShot>
  /** 返回网站列表 */
  back(): Promise<void>
  /** 一个要确认的删除：点垃圾桶 → 确认（key = site / 类别 / `origin:<origin>` / cookies） */
  deleteConfirmed(key: string): Promise<void>
  /** 展开 / 收起一条 Cookie 的值（key = `<域>|<路径>|<名字>`） */
  toggleCookie(key: string): Promise<void>
  /** 删一条 Cookie（不确认） */
  deleteCookie(key: string): Promise<void>
}

/** 设置页里的站点详情（BrowserSiteDetails） */
export function browserSiteDetailsPane(bw: CdpClient): BrowserSiteDetailsPane {
  const ROOT = `document.querySelector('[data-browser-settings-page] [data-site-details]')`
  const clickIn = async (expr: string, what: string): Promise<void> => {
    await until(
      () =>
        bw.eval<boolean>(`(() => {
          const el = ${expr}
          if (!el || el.disabled) return false
          el.click()
          return true
        })()`),
      `site details: ${what}`
    )
    await sleep(150)
  }
  const cookieRow = (key: string): string =>
    `${ROOT}?.querySelector('[data-site-cookie-key=${JSON.stringify(key)}]')`
  return {
    shot: () =>
      bw.eval<BrowserSiteDetailsShot>(`(() => {
        const root = ${ROOT}
        if (!root) {
          return { site: null, loading: false, empty: false, header: '', categories: [], origins: [],
            cookies: [], pendingConfirm: null }
        }
        return {
          site: root.getAttribute('data-site-details'),
          loading: !!root.querySelector('.animate-spin') && !root.querySelector('h2'),
          empty: !!root.querySelector('[data-site-details-empty]'),
          header: (root.querySelector('h2 + p')?.textContent ?? '').trim(),
          categories: [...root.querySelectorAll('[data-site-category]')].map((r) => ({
            category: r.getAttribute('data-site-category') ?? '',
            value: (r.querySelector('.tabular-nums')?.textContent ?? '').trim()
          })),
          origins: [...root.querySelectorAll('[data-site-origin]')].map((r) => ({
            origin: r.getAttribute('data-site-origin') ?? '',
            subtitle: (r.querySelector('.mt-0\\\\.5')?.textContent ?? '').trim()
          })),
          cookies: [...root.querySelectorAll('[data-site-cookie]')].map((r) => ({
            name: r.getAttribute('data-site-cookie') ?? '',
            key: r.getAttribute('data-site-cookie-key') ?? '',
            text: (r.textContent ?? '').trim(),
            value: r.querySelector('[data-site-cookie-value]')?.textContent ?? null
          })),
          pendingConfirm: root.querySelector('[data-site-data-confirm]')?.getAttribute('data-site-data-confirm') ?? null
        }
      })()`),
    back: () => clickIn(`${ROOT}?.querySelector('[data-site-details-back]')`, 'back'),
    deleteConfirmed: async (key) => {
      await clickIn(
        `${ROOT}?.querySelector('[data-site-data-delete=${JSON.stringify(key)}]')`,
        `delete ${key}`
      )
      await clickIn(
        `${ROOT}?.querySelector('[data-site-data-confirm=${JSON.stringify(key)}]')`,
        `confirm delete ${key}`
      )
    },
    toggleCookie: (key) =>
      clickIn(`${cookieRow(key)}?.querySelector('[data-site-cookie-toggle]')`, `toggle ${key}`),
    deleteCookie: (key) =>
      clickIn(`${cookieRow(key)}?.querySelector('[data-site-cookie-delete]')`, `delete ${key}`)
  }
}

export interface BrowserSiteInfoShot {
  /** 气泡的 `data-site-info`（主机名） */
  host: string
  /** `data-site-connection`：secure / insecure / local */
  connection: string
  /** 连接那一行的文字 */
  connectionText: string
  /** `data-site-cookies` 的值（还没回答时为空串）；本地文件没有这一节为 null */
  cookies: string | null
}

export interface BrowserSiteInfoPane {
  /** 地址栏左端有站点信息按钮 */
  buttonPresent(): Promise<boolean>
  /** 点站点信息按钮（开 / 关气泡） */
  clickButton(): Promise<void>
  /** 气泡的快照；没开回 null */
  bubble(): Promise<BrowserSiteInfoShot | null>
  /** 在 document 上按 Esc */
  pressEscape(): Promise<void>
  /** 删除此网站的数据 → 确认 */
  clearData(): Promise<void>
  /** 点「网站设置」 */
  openSiteSettings(): Promise<void>
}

/** 地址栏的站点信息气泡 */
export function browserSiteInfoPane(bw: CdpClient): BrowserSiteInfoPane {
  const BUBBLE = `${BROWSER_POPOVER_DOC}.querySelector('[data-site-info]')`
  const clickIn = async (expr: string, what: string): Promise<void> => {
    await until(
      () =>
        bw.eval<boolean>(`(() => {
          const el = ${expr}
          if (!el || el.disabled) return false
          el.click()
          return true
        })()`),
      `site info: ${what}`
    )
    await sleep(150)
  }
  return {
    buttonPresent: () => bw.eval<boolean>(`!!document.querySelector('[data-site-info-button]')`),
    clickButton: () => clickIn(`document.querySelector('[data-site-info-button]')`, 'button'),
    bubble: () =>
      bw.eval<BrowserSiteInfoShot | null>(`(() => {
        const el = ${BUBBLE}
        if (!el) return null
        const conn = el.querySelector('[data-site-connection]')
        const cookies = el.querySelector('[data-site-cookies]')
        return {
          host: el.getAttribute('data-site-info') ?? '',
          connection: conn?.getAttribute('data-site-connection') ?? '',
          connectionText: (conn?.textContent ?? '').trim(),
          cookies: cookies ? cookies.getAttribute('data-site-cookies') : null
        }
      })()`),
    pressEscape: async () => {
      await bw.eval(
        `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`
      )
      await sleep(100)
    },
    clearData: async () => {
      await clickIn(`${BUBBLE}?.querySelector('[data-site-clear]')`, 'delete data for this site')
      await clickIn(`${BUBBLE}?.querySelector('[data-site-clear-confirm]')`, 'confirm delete')
    },
    openSiteSettings: () =>
      clickIn(`${BUBBLE}?.querySelector('[data-site-settings]')`, 'site settings')
  }
}

export interface BrowserCertInterstitialPane {
  /** 页面区显示着的证书警告的 host（`data-cert-interstitial`）；没有回 null */
  host(): Promise<string | null>
  /** 「继续前往（不安全）」在（高级展开后才有） */
  proceedVisible(): Promise<boolean>
  clickAdvanced(): Promise<void>
  clickProceed(): Promise<void>
  clickBack(): Promise<void>
}

/** 证书错误的整页警告 */
export function browserCertInterstitialPane(bw: CdpClient): BrowserCertInterstitialPane {
  const ROOT = `document.querySelector('[data-cert-interstitial]')`
  const clickSel = async (sel: string, what: string): Promise<void> => {
    await until(
      () =>
        bw.eval<boolean>(`(() => {
          const el = ${ROOT}?.querySelector(${JSON.stringify(sel)})
          if (!el) return false
          el.click()
          return true
        })()`),
      `certificate warning: ${what}`
    )
    await sleep(150)
  }
  return {
    host: () => bw.eval<string | null>(`${ROOT}?.getAttribute('data-cert-interstitial') ?? null`),
    proceedVisible: () => bw.eval<boolean>(`!!${ROOT}?.querySelector('[data-cert-proceed]')`),
    clickAdvanced: () => clickSel('[data-cert-advanced]', 'Advanced'),
    clickProceed: () => clickSel('[data-cert-proceed]', 'Proceed (unsafe)'),
    clickBack: () => clickSel('[data-cert-back]', 'Back to safety')
  }
}

export interface OpenBrowserWindowButton {
  /** 按钮在主窗顶栏里 */
  present(): Promise<boolean>
  /** 点它（等它挂载后再点） */
  click(): Promise<void>
  /**
   * 按钮上的 tab 计数徽标（`[data-browser-tab-count]` 的值）；没有徽标（0 个 tab）时回 null。
   * 这是用户知道「agent 开了页面」的唯一地方 —— agent 开 tab 不会把浏览器窗口弄出来。
   */
  count(): Promise<number | null>
  /** 按钮的 title（带计数时写着 tab 数）；按钮不在时回空串 */
  title(): Promise<string>
}

/** 主窗顶栏右侧「打开浏览器窗口」按钮 */
export function openBrowserWindowButton(main: CdpClient): OpenBrowserWindowButton {
  const BTN = `document.querySelector('[data-open-browser-window]')`
  const present = (): Promise<boolean> => main.eval<boolean>(`!!${BTN}`)
  return {
    present,
    click: async () => {
      await until(present, 'open-browser-window button mounted')
      await main.eval(`${BTN}.click()`)
    },
    count: () =>
      main.eval<number | null>(`(() => {
        const badge = ${BTN}?.querySelector('[data-browser-tab-count]')
        return badge ? Number(badge.getAttribute('data-browser-tab-count')) : null
      })()`),
    title: () => main.eval<string>(`${BTN}?.getAttribute('title') ?? ''`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗口里的笔记本编辑器（当前打开的那一个）—— 外部写盘后是「重读 + 重挂载」还是「原地并入」，
// 看的是 `.cm-editor` 这个节点还是不是原来那个（打一个标记属性，重挂载后它就没了）。

export interface NotebookEditorPane {
  /** 编辑器正文（逐行 textContent 以换行连接；没有编辑器为 null） */
  text(): Promise<string | null>
  /** 给 `.cm-editor` 打标记，回标记值 */
  tagEditor(): Promise<string>
  /** `.cm-editor` 上的标记（没有 / 重挂载过为 null） */
  editorTag(): Promise<string | null>
  /** 协作编辑的改动痕迹数（`.cm-coedit-change`，含外部写盘并进来的 external 痕迹） */
  coEditMarks(): Promise<number>
  /**
   * 协作编辑的改动痕迹（按文档顺序；跨行的痕迹每行一段）—— 与 markdownWindowPane.changeMarks 同形：
   * `external` = 外部写盘并进来的（不是 agent 的），`fading` = 用户已看见、正在淡出
   */
  changeMarks(): Promise<CoEditMarkShot[]>
  /**
   * 把光标放到文末，经 CDP `Input.insertText` 打进一段文字（可信输入，与 markdownWindowPane.typeAtEnd
   * 同一条路：DOM 变更 → CM6 的观察器 → 事务 → 防抖自动保存）
   */
  typeAtEnd(text: string): Promise<void>
  /**
   * 正文里 `[[target]]` 双链的解析态（atomic-editor wiki-links：`cm-atomic-wiki-link-resolved` /
   * `-missing`）；这条链接不在屏为 null。文件表是异步扫的 —— 点之前先等它 resolved。
   */
  wikiLinkStatus(target: string): Promise<'resolved' | 'missing' | null>
  /**
   * 点正文里的 `[[target]]`（左键 click，经编辑器的 domEventHandlers → requestFilePreview → 主进程在独立窗口里
   * 打开那份文件：md 进 md 窗口（`app.connectMarkdownWindow`），其余可预览的进文件预览窗口
   * （`app.connectFilePreviewWindow`），不支持预览的不开窗、发起的窗口给一句轻提示 —— `fileOpenNotice`）。
   * 链接不在屏则抛错。
   */
  clickWikiLink(target: string): Promise<void>
  /** 把光标放到文首（光标所在行显示源码 —— 要看渲染后的行，先把光标挪开） */
  caretToStart(): Promise<void>
  /** 编辑器里的图片（live preview 的图片挂件），与 markdownWindowPane.images 同形 */
  images(): Promise<EditorImageShot[]>
  /**
   * 真鼠标点渲染后的 `[label](url)`（CDP `Input.dispatchMouseEvent`，可信输入）。
   * 链接不在屏或被盖住则抛错。
   */
  clickLink(label: string): Promise<void>
  /** 编辑器里的真实文本（CM6 的 doc，含 live preview 藏起来的语法标记与没存盘的输入）；没有编辑器为空串 */
  docText(): Promise<string>
  /**
   * 把光标放到文末（经 CM6 视图放选区 + 焦点仿真）—— 之后的粘贴、`insertAtCaret` 都落在这里。
   * 光标所在行显示源码：要看渲染后的图片 / 链接，之后再 `caretToStart`
   */
  caretToEnd(): Promise<void>
  /** 在光标处经 CDP `Input.insertText` 打进一段文字（可信输入；先 `caretToEnd` 之类把光标放好） */
  insertAtCaret(text: string): Promise<void>
  /**
   * 往编辑器里粘贴文件：页面里建一个 `DataTransfer`，每项 `items.add(new File(...))`，`text` 非空时再放一份
   * `text/plain`，对 `.cm-content` 派发 `ClipboardEvent('paste')`（与系统粘贴同一个事件，编辑器的处理器按
   * 剪贴板内容判定是附件还是文本）。回编辑器有没有拦下它（`defaultPrevented`）；没有编辑器则抛错。
   * 合成的 File 没有本机路径（`webUtils.getPathForFile` 回空串），走的是截图 / web 客户端那条「交字节」的路
   */
  pasteFiles(files: PasteFileSeed[], text?: string): Promise<boolean>
  /** 进库中的占位与失败提示（`.cm-attach-pending` 的文字，按文档顺序；只是装饰，不在 doc 里） */
  attachPlaceholders(): Promise<string[]>
}

/** `notebookEditorPane.pasteFiles` 的一项：页面里按它建一个 File */
export interface PasteFileSeed {
  name: string
  /** MIME（`image/png`、`application/pdf` …） */
  type: string
  /** 文件字节的 base64 */
  base64: string
}

export function notebookEditorPane(main: CdpClient): NotebookEditorPane {
  const EDITOR = `document.querySelector('.cm-editor')`
  // CM6 视图：内部字段（与 markdownWindowPane 的 CM_VIEW 同一条，升级 CM6 时一起改）
  const CM_VIEW = `(${EDITOR}?.querySelector('.cm-content')?.cmTile?.root?.view ?? null)`
  return {
    text: () =>
      main.eval<string | null>(`(() => {
        const content = ${EDITOR}?.querySelector('.cm-content')
        if (!content) return null
        return [...content.querySelectorAll('.cm-line')].map((l) => l.textContent ?? '').join('\\n')
      })()`),
    tagEditor: async () => {
      const tag = `mount-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ok = await main.eval<boolean>(`(() => {
        const ed = ${EDITOR}
        if (!ed) return false
        ed.setAttribute('data-e2e-mount', ${JSON.stringify(tag)})
        return true
      })()`)
      if (!ok) throw new Error('notebook: no .cm-editor to tag')
      return tag
    },
    editorTag: () => main.eval<string | null>(`${EDITOR}?.getAttribute('data-e2e-mount') ?? null`),
    coEditMarks: () => main.eval<number>(`document.querySelectorAll('.cm-coedit-change').length`),
    changeMarks: () =>
      main.eval<CoEditMarkShot[]>(
        `[...(${EDITOR}?.querySelectorAll('.cm-content .cm-coedit-change') ?? [])].map((el) => ({
          text: el.textContent ?? '',
          fading: el.classList.contains('cm-coedit-fading'),
          external: el.classList.contains('cm-coedit-external')
        }))`
      ),
    typeAtEnd: async (text) => {
      // 主窗口不一定是系统里有焦点的那个：焦点仿真让页面认为自己有焦点（只在这条 CDP 连接上生效）——
      // 没有焦点时 CM6 不理 DOM 选区的变化，字会落在它自己记着的光标处（文首）
      await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      const placed = await main.eval<boolean>(`(() => {
        const content = ${EDITOR}?.querySelector('.cm-content')
        if (!content) return false
        content.focus()
        const lines = content.querySelectorAll('.cm-line')
        const last = lines[lines.length - 1]
        if (!last) return false
        const range = document.createRange()
        range.selectNodeContents(last)
        range.collapse(false)
        const sel = getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        return true
      })()`)
      if (!placed) throw new Error('notebook: no editor to type into')
      // 让 CM6 先把 selectionchange 读进自己的状态，再落字
      await sleep(150)
      await main.send('Input.insertText', { text })
    },
    wikiLinkStatus: (target) =>
      main.eval<'resolved' | 'missing' | null>(`(() => {
        const link = ${EDITOR}?.querySelector(
          '.cm-content [data-wiki-link-target=' + JSON.stringify(${JSON.stringify(target)}) + ']'
        )
        if (!link) return null
        if (link.classList.contains('cm-atomic-wiki-link-resolved')) return 'resolved'
        if (link.classList.contains('cm-atomic-wiki-link-missing')) return 'missing'
        return null
      })()`),
    clickWikiLink: async (target) => {
      const ok = await main.eval<boolean>(`(() => {
        const link = ${EDITOR}?.querySelector(
          '.cm-content [data-wiki-link-target=' + JSON.stringify(${JSON.stringify(target)}) + ']'
        )
        if (!link) return false
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        return true
      })()`)
      if (!ok) throw new Error(`notebook: no [[${target}]] link on screen`)
    },
    caretToStart: async () => {
      const ok = await main.eval<boolean>(`(() => {
        const view = ${CM_VIEW}
        if (!view) return false
        view.dispatch({ selection: { anchor: 0 } })
        return true
      })()`)
      if (!ok) throw new Error('notebook: no editor view to place the caret in')
    },
    images: () =>
      main.eval<EditorImageShot[]>(`[...(${EDITOR}?.querySelectorAll('img') ?? [])]
        .filter((i) => !i.classList.contains('cm-widgetBuffer'))
        .map((i) => {
          const src = i.getAttribute('src') || ''
          const m = /[?&]path=([^&]*)/.exec(src)
          return {
            src: src.slice(0, 200),
            path: src.startsWith('shuvix-preview://') && m ? decodeURIComponent(m[1]) : '',
            naturalWidth: i.naturalWidth,
            complete: i.complete
          }
        })`),
    clickLink: async (label) => {
      const point = await main.eval<{ x: number; y: number } | null>(`(() => {
        const links = [...(${EDITOR}?.querySelectorAll('.cm-content .cm-atomic-link') ?? [])]
        const link = links.find((el) => (el.textContent ?? '').includes(${JSON.stringify(label)}))
        if (!link) return null
        const rect = [...link.getClientRects()].find((r) => r.width > 0 && r.height > 0)
        if (!rect) return null
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        return document.elementFromPoint(x, y)?.closest('.cm-atomic-link') === link ? { x, y } : null
      })()`)
      if (!point) throw new Error(`notebook: link "${label}" is not clickable on screen`)
      const { x, y } = point
      await main.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await main.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1
      })
      await main.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1
      })
    },
    docText: () => main.eval<string>(`${CM_VIEW}?.state.doc.toString() ?? ''`),
    caretToEnd: async () => {
      // 焦点仿真：主窗口不一定是系统里有焦点的那个，没有焦点时 CM6 不理选区（同 typeAtEnd）
      await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      const ok = await main.eval<boolean>(`(() => {
        const view = ${CM_VIEW}
        if (!view) return false
        view.focus()
        view.dispatch({ selection: { anchor: view.state.doc.length } })
        return true
      })()`)
      if (!ok) throw new Error('notebook: no editor view to place the caret in')
      // 让 CM6 把选区同步进 DOM，可信输入才落在这里
      await sleep(60)
    },
    insertAtCaret: async (text) => {
      await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      await main.send('Input.insertText', { text })
    },
    pasteFiles: async (files, text = '') => {
      const handled = await main.eval<boolean | null>(`(() => {
        const content = ${EDITOR}?.querySelector('.cm-content')
        if (!content) return null
        const data = new DataTransfer()
        for (const f of ${JSON.stringify(files)}) {
          const bin = atob(f.base64)
          const bytes = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
          data.items.add(new File([bytes], f.name, { type: f.type }))
        }
        const text = ${JSON.stringify(text)}
        if (text) data.setData('text/plain', text)
        const event = new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true
        })
        content.dispatchEvent(event)
        return event.defaultPrevented
      })()`)
      if (handled === null) throw new Error('notebook: no editor to paste into')
      return handled
    },
    attachPlaceholders: () =>
      main.eval<string[]>(
        `[...(${EDITOR}?.querySelectorAll('.cm-content .cm-attach-pending') ?? [])].map(
          (el) => el.textContent ?? ''
        )`
      )
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 从系统打开的 md 窗口（#markdown-window）—— 笔记本会话本身：live preview 编辑器 + 底部输入卡片，
// 对话在卡片顶上的抽屉里（ThreadDrawer），询问卡片在抽屉与输入框之间（PendingInputsDrawer）。
//
// 作用域是整窗（`[data-markdown-window]`，窗口里只有这一个笔记本）。两条与 notebook 区同样的约束：
//   - 输入卡片的 textarea 按「不在 .cm-editor 里」认 —— 属性卡的文本字段也是 textarea；
//   - 往编辑器里打字**不能**靠合成事件（CodeMirror 6 不认合成的 keydown / beforeinput，见
//     NotebookReadOnlyProbes 的说明）：`typeAtEnd` 走 CDP `Input.insertText`，是浏览器自己的
//     可信输入，与用户敲键盘同一条路（DOM 变更 → CM6 的观察器 → 事务 → 200ms 防抖自动保存）。
//
// 协作编辑（md 窗口里 agent 与用户同时改一份活文档）的探针也在这里：真实文本、放光标 / 选区、在某处打字
// （含「一直在打」）、⌘Z / ⌘⇧Z（CDP `Input.dispatchKeyEvent`，同样是可信输入）、虚影块 / 目标段 /
// 改动痕迹 / 删除竖线、指路条、滚动。编辑器里的**真实文本**（live preview 会藏语法标记）与放光标
// 都得经 CM6 视图 —— 从 `.cm-content` 摸到视图用的是 CM6 的内部字段（`cmTile.root.view`，
// 即 `EditorView.findFromDOM` 的实现），只收在 `CM_VIEW` 这一处：升级 CM6 时只改这里。

/** 对话抽屉里的一个条目（MessageRenderer 根节点的 data-msg-* + 正文） */
export interface DrawerItemShot {
  id: string
  role: string
  type: string
  text: string
}

/** 编辑器里的一张图（live preview 的图片挂件） */
export interface EditorImageShot {
  src: string
  /** `shuvix-preview://load/?session=…&path=…` 里的 path（解码后）；不是这种地址时为空串 */
  path: string
  naturalWidth: number
  complete: boolean
}

/** 协作编辑的虚影块（`.cm-coedit-ghost`） */
export interface CoEditGhostShot {
  /** rewriting（doc_edit）/ writing（doc_insert）/ waiting（等用户停手） */
  mode: string
  label: string
  /** 虚影里目前写出来的新内容（还没有时为空串） */
  text: string
  /** 紧挨在虚影块之前 / 之后的那一行编辑器行的文字（没有为 null）—— 证「挂在哪一行之下 / 之上」 */
  prevLine: string | null
  nextLine: string | null
}

/** 一段改动痕迹（`.cm-coedit-change`；跨行的痕迹每行一段） */
export interface CoEditMarkShot {
  text: string
  /** 用户已看见、正在淡出 */
  fading: boolean
  /** 外部写盘并进来的（不是 agent 的） */
  external: boolean
}

/** 协作编辑的指路条（`[data-coedit-indicator]`） */
export interface CoEditIndicatorShot {
  /** up / down（可点的按钮）或 reading（一闪而过的「正在读」） */
  direction: string
  text: string
}

/** 在文档里放光标的位置：某段原文之后 / 之前（须唯一）、某一行的行尾、文末 */
export type CaretTarget = { after: string } | { before: string } | { line: number } | 'end'

export interface MarkdownWindowPane {
  /** 编辑器与输入卡片都挂上了 */
  ready(): Promise<void>
  /** 编辑器正文（逐行 textContent，以换行连接 —— live preview 会藏掉语法标记，别拿它比源码） */
  editorText(): Promise<string>
  /** 等正文里出现 marker */
  waitEditorText(marker: string, timeoutMs?: number): Promise<void>
  /** 把光标放到文末，经 CDP Input.insertText 打进一段文字（可信输入） */
  typeAtEnd(text: string): Promise<void>
  /** 输入卡片：填字（native setter + input 事件）后回车发送 */
  send(text: string): Promise<void>
  /** 输入卡片的当前文字 */
  inputValue(): Promise<string>
  /** 输入卡片的发送钮可点吗（选了模型、有字、不在跑） */
  sendEnabled(): Promise<boolean>
  /** 抽屉细条在屏吗（没有对话且不在跑时整条隐藏） */
  drawerPresent(): Promise<boolean>
  /** 抽屉细条上的文字（跑着时是「运行中」，否则是末条助手消息的首行）；不在屏为 null */
  drawerSummary(): Promise<string | null>
  /** 抽屉里的条目（折叠着就先展开 —— 一轮结束时抽屉会自己折起来） */
  drawerItems(): Promise<DrawerItemShot[]>
  /** 等抽屉里某条助手消息的正文含 marker */
  waitDrawerText(marker: string, timeoutMs?: number): Promise<void>
  /** 询问卡片（没有挂着的询问时为 null） */
  pendingAsk(): Promise<PendingAskShot | null>
  /** 等询问卡片上屏 */
  waitAsk(timeoutMs?: number): Promise<PendingAskShot>
  /** 点询问卡片的「允许」（单次放行） */
  allow(): Promise<void>
  /** 点询问卡片的「拒绝」 */
  deny(): Promise<void>
  /** 编辑器里的图片 */
  images(): Promise<EditorImageShot[]>

  // ─── 协作编辑 ───
  /** 编辑器里的真实文本（CM6 的 doc，含没存盘的输入；不是 DOM 上被 live preview 处理过的样子） */
  docText(): Promise<string>
  /** 以用户的身份把全文换成 text（一个进撤销栈的事务，像全选后粘贴）—— 用例之间复位文档用 */
  setDoc(text: string): Promise<void>
  /** 聚焦编辑器并放光标（不滚动）；回光标位置 */
  placeCaret(at: CaretTarget): Promise<number>
  /** 选中 text 的唯一一处（光标在选区末端）；回 [from, to] */
  select(text: string): Promise<[number, number]>
  /** 在光标处打一段字（可信输入） */
  insertText(text: string): Promise<void>
  /** 光标放到 anchor（唯一）之后，打一段字 */
  typeAt(anchor: string, text: string): Promise<void>
  /**
   * 光标放到 anchor 之后，每 every ms 打一个 ch，打满 ms。回打进去的全部字与最后一个键落下的时刻
   * （本进程的 Date.now()，与页面同一台机器的时钟）
   */
  keepTyping(
    anchor: string,
    ms: number,
    every?: number,
    ch?: string
  ): Promise<{ typed: string; lastAt: number }>
  /** ⌘Z / ⌘⇧Z（CDP 可信按键） */
  undo(): Promise<void>
  redo(): Promise<void>
  /** 开始一段输入法组字（CDP Input.imeSetComposition）；`insertText` 提交 */
  compose(text: string): Promise<void>
  /** 虚影块 */
  ghosts(): Promise<CoEditGhostShot[]>
  /** 被虚线标出、正在被改写的原文（`.cm-coedit-target`，多段按文档顺序连起来） */
  targetText(): Promise<string>
  /** 改动痕迹（按文档顺序） */
  changeMarks(): Promise<CoEditMarkShot[]>
  /** 纯删除留下的细竖线条数 */
  deletionBars(): Promise<number>
  /** 指路条；不在屏为 null */
  indicator(): Promise<CoEditIndicatorShot | null>
  /** 点指路条（它是按钮时） */
  clickIndicator(): Promise<void>
  /** 编辑器滚动区的 scrollTop */
  scrollTop(): Promise<number>
  /** 把第 n 行滚到视口顶上 */
  scrollToLine(n: number): Promise<void>
  /** 给 `.cm-editor` 打一个标记属性，回标记值 —— 之后还读得到同一个值 = 编辑器没被重挂载 */
  tagEditor(): Promise<string>
  /** `.cm-editor` 上的标记（没有 / 被重挂载了为 null） */
  editorTag(): Promise<string | null>
}

export function markdownWindowPane(client: CdpClient): MarkdownWindowPane {
  const ROOT = `document.querySelector('[data-markdown-window]')`
  const EDITOR = `${ROOT}?.querySelector('.cm-content')`
  // CM6 视图：内部字段，只在这一处（见本段文件头的说明）
  const CM_VIEW = `((${EDITOR})?.cmTile?.root?.view ?? null)`
  const INPUT = `[...(${ROOT}?.querySelectorAll('textarea:not([data-other-input])') ?? [])].find((t) => !t.closest('.cm-editor'))`
  // 抽屉细条：带 MessagesSquare 图标的那颗按钮；它的父节点是抽屉根（展开时条目列表是它的兄弟）
  const DRAWER_BTN = `[...(${ROOT}?.querySelectorAll('button') ?? [])].find((b) => b.querySelector('.lucide-messages-square'))`
  // 询问卡片 = AskForm 根（`[data-ask-card]`）；允许 / 拒绝 = `[data-ask-option="allow" | "deny"]` 那一行
  const ASK_ROOT = `(${ROOT}?.querySelector('[data-ask-card]') ?? null)`

  const editorText = (): Promise<string> =>
    client.eval<string>(
      `[...(${EDITOR}?.querySelectorAll('.cm-line') ?? [])].map((l) => l.textContent ?? '').join('\\n')`
    )

  const drawerItems = async (): Promise<DrawerItemShot[]> => {
    const open = await client.eval<boolean | null>(`(() => {
      const btn = ${DRAWER_BTN}
      if (!btn) return null
      return btn.nextElementSibling !== null
    })()`)
    if (open === null) return []
    if (!open) {
      await client.eval(`${DRAWER_BTN}?.click()`)
      await until(
        () => client.eval<boolean>(`!!(${DRAWER_BTN})?.nextElementSibling`),
        'thread drawer expanded'
      )
    }
    // 助手正文：.markdown-body 是 .min-w-0 的直接子节点（过程区里的中间文本块也用 .markdown-body，
    // 靠这一层父子关系区分 —— 与 chatPane 的 ITEM_SNAPSHOT 同一认法）
    return client.eval<DrawerItemShot[]>(`(() => {
      const list = (${DRAWER_BTN})?.nextElementSibling
      return [...(list?.querySelectorAll('[data-msg-id]') ?? [])].map((el) => {
        const role = el.dataset.msgRole ?? ''
        const type = el.dataset.msgType ?? ''
        let text = ''
        if (role === 'assistant' && type === 'message') {
          text = [...el.querySelectorAll('.markdown-body')]
            .filter((m) => (m.parentElement?.className ?? '').includes('min-w-0'))
            .map((m) => m.textContent ?? '')
            .join('')
        } else {
          text = el.querySelector('.whitespace-pre-wrap')?.textContent ?? ''
        }
        return { id: el.dataset.msgId ?? '', role, type, text: text.trim() }
      })
    })()`)
  }

  const pendingAsk = (): Promise<PendingAskShot | null> =>
    client.eval<PendingAskShot | null>(`(() => {
      const root = ${ASK_ROOT}
      const title = root?.querySelector('[data-ask-title]')
      if (!root || !title) return null
      const svg = title.parentElement?.querySelector('svg')
      return {
        title: (title.textContent ?? '').trim(),
        icon: svg ? ([...svg.classList].find((c) => c.startsWith('lucide-')) ?? '') : '',
        description: (root.querySelector('[data-ask-description]')?.textContent ?? '').trim(),
        preview: (root.querySelector('[data-ask-preview]')?.textContent ?? '').trim()
      }
    })()`)

  const clickAsk = async (which: 'allow' | 'deny'): Promise<void> => {
    const outcome = await client.eval<string>(`(() => {
      const root = ${ASK_ROOT}
      if (!root) return 'no ask card'
      const row = root.querySelector('[data-ask-option="' + ${JSON.stringify(which)} + '"]')
      if (!row) return 'no ' + ${JSON.stringify(which)} + ' row'
      row.click()
      return 'ok'
    })()`)
    if (outcome !== 'ok') throw new Error(`ask card ${which}: ${outcome}`)
  }

  const docText = (): Promise<string> =>
    client.eval<string>(`${CM_VIEW}?.state.doc.toString() ?? ''`)

  // 窗口不一定是系统里有焦点的那个（同时开着好几个 md 窗口）：焦点仿真让页面认为自己有焦点 ——
  // 只在这条 CDP 连接上生效，不把窗口拽到前面（与 typeAtEnd 同一条理由）
  let focusEmulated = false
  const focusEditor = async (): Promise<void> => {
    if (!focusEmulated) {
      await client.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      focusEmulated = true
    }
  }

  const placeCaret = async (at: CaretTarget): Promise<number> => {
    await focusEditor()
    const pos = await client.eval<number | string>(`(() => {
      const view = ${CM_VIEW}
      if (!view) return 'no editor view'
      const at = ${JSON.stringify(at)}
      const doc = view.state.doc.toString()
      const unique = (needle) => {
        const i = doc.indexOf(needle)
        if (i < 0) return 'not found: ' + needle
        if (doc.indexOf(needle, i + 1) >= 0) return 'not unique: ' + needle
        return i
      }
      let pos
      if (at === 'end') pos = doc.length
      else if ('line' in at) pos = view.state.doc.line(at.line).to
      else if ('after' in at) {
        const i = unique(at.after)
        if (typeof i === 'string') return i
        pos = i + at.after.length
      } else {
        const i = unique(at.before)
        if (typeof i === 'string') return i
        pos = i
      }
      view.focus()
      view.dispatch({ selection: { anchor: pos } })
      return pos
    })()`)
    if (typeof pos === 'string') throw new Error(`placeCaret ${JSON.stringify(at)}: ${pos}`)
    // 让 CM6 把选区同步进 DOM，可信输入才落在这里
    await sleep(60)
    return pos
  }

  const insertText = async (text: string): Promise<void> => {
    await focusEditor()
    await client.send('Input.insertText', { text })
  }

  /** ⌘Z（modifiers 4 = Meta）/ ⌘⇧Z（12 = Meta + Shift） */
  const pressZ = async (modifiers: number): Promise<void> => {
    await focusEditor()
    await client.eval(`(${CM_VIEW})?.focus()`)
    const key = modifiers & 8 ? 'Z' : 'z'
    const base = {
      modifiers,
      key,
      code: 'KeyZ',
      windowsVirtualKeyCode: 90,
      nativeVirtualKeyCode: 90
    }
    await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    await sleep(80)
  }

  return {
    ready: async () => {
      await until(
        () => client.eval<boolean>(`!!${EDITOR} && !!(${INPUT})`),
        'markdown window: editor + input card mounted'
      )
    },
    editorText,
    waitEditorText: async (marker, timeoutMs) => {
      await until(
        async () => (await editorText()).includes(marker),
        `markdown window editor shows ${JSON.stringify(marker)}`,
        timeoutMs
      )
    },
    typeAtEnd: async (text) => {
      // 窗口不一定是系统里有焦点的那个（同时开着好几个 md 窗口）；没有焦点时 CM6 不理 DOM 选区的变化，
      // 字会落在它自己记着的光标处（文首）。焦点仿真让页面认为自己有焦点 —— 只在这条 CDP 连接上生效，
      // 不把窗口拽到前面
      await client.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      const placed = await client.eval<boolean>(`(() => {
        const content = ${EDITOR}
        if (!content) return false
        content.focus()
        const lines = content.querySelectorAll('.cm-line')
        const last = lines[lines.length - 1]
        if (!last) return false
        const range = document.createRange()
        range.selectNodeContents(last)
        range.collapse(false)
        const sel = getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        return true
      })()`)
      if (!placed) throw new Error('markdown window: no editor to type into')
      // 让 CM6 先把 selectionchange 读进自己的状态，再落字
      await sleep(150)
      await client.send('Input.insertText', { text })
    },
    send: async (text) => {
      await client.eval(`(() => {
        const ta = ${INPUT}
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
        setter.call(ta, ${JSON.stringify(text)})
        ta.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await sleep(120)
      await client.eval(
        `(${INPUT}).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`
      )
    },
    inputValue: () => client.eval<string>(`(${INPUT})?.value ?? ''`),
    sendEnabled: () =>
      client.eval<boolean>(`(() => {
        const btn = [...(${ROOT}?.querySelectorAll('button') ?? [])].find((b) => b.querySelector('.lucide-send'))
        return !!btn && !btn.disabled
      })()`),
    drawerPresent: () => client.eval<boolean>(`!!(${DRAWER_BTN})`),
    drawerSummary: () =>
      client.eval<string | null>(`(() => {
        const btn = ${DRAWER_BTN}
        return btn ? (btn.querySelector('span.flex-1')?.textContent ?? '').trim() : null
      })()`),
    drawerItems,
    waitDrawerText: async (marker, timeoutMs) => {
      await until(
        async () =>
          (await drawerItems()).some((i) => i.role === 'assistant' && i.text.includes(marker)),
        `markdown window drawer shows ${JSON.stringify(marker)}`,
        timeoutMs
      )
    },
    pendingAsk,
    waitAsk: (timeoutMs) =>
      until(
        pendingAsk,
        'markdown window: ask card on screen',
        timeoutMs
      ) as Promise<PendingAskShot>,
    allow: () => clickAsk('allow'),
    deny: () => clickAsk('deny'),
    images: () =>
      client.eval<EditorImageShot[]>(`[...(${EDITOR}?.querySelectorAll('img') ?? [])]
        .filter((i) => !i.classList.contains('cm-widgetBuffer'))
        .map((i) => {
          const src = i.getAttribute('src') || ''
          const m = /[?&]path=([^&]*)/.exec(src)
          return {
            src: src.slice(0, 200),
            path: src.startsWith('shuvix-preview://') && m ? decodeURIComponent(m[1]) : '',
            naturalWidth: i.naturalWidth,
            complete: i.complete
          }
        })`),

    docText,
    setDoc: async (text) => {
      const ok = await client.eval<boolean>(`(() => {
        const view = ${CM_VIEW}
        if (!view) return false
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: ${JSON.stringify(text)} },
          userEvent: 'input.paste'
        })
        return true
      })()`)
      if (!ok) throw new Error('markdown window: no editor view')
    },
    placeCaret,
    select: async (text) => {
      await focusEditor()
      const range = await client.eval<[number, number] | string>(`(() => {
        const view = ${CM_VIEW}
        if (!view) return 'no editor view'
        const doc = view.state.doc.toString()
        const needle = ${JSON.stringify(text)}
        const at = doc.indexOf(needle)
        if (at < 0) return 'not found'
        if (doc.indexOf(needle, at + 1) >= 0) return 'not unique'
        view.focus()
        view.dispatch({ selection: { anchor: at, head: at + needle.length } })
        return [at, at + needle.length]
      })()`)
      if (typeof range === 'string') throw new Error(`select ${JSON.stringify(text)}: ${range}`)
      await sleep(50)
      return range
    },
    insertText,
    typeAt: async (anchor, text) => {
      await placeCaret({ after: anchor })
      await insertText(text)
    },
    keepTyping: async (anchor, ms, every = 150, ch = 'x') => {
      await placeCaret({ after: anchor })
      let typed = ''
      let lastAt = Date.now()
      const end = Date.now() + ms
      while (Date.now() < end) {
        await client.send('Input.insertText', { text: ch })
        lastAt = Date.now()
        typed += ch
        await sleep(every)
      }
      return { typed, lastAt }
    },
    undo: () => pressZ(4),
    redo: () => pressZ(12),
    compose: async (text) => {
      await focusEditor()
      await client.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length
      })
    },
    ghosts: () =>
      client.eval<CoEditGhostShot[]>(`(() => {
        const content = ${EDITOR}
        if (!content) return []
        // 虚影是块挂件：往上找到 .cm-content 的直接子节点，再看它两边最近的编辑器行
        const lineNear = (el, dir) => {
          let top = el
          while (top.parentElement && top.parentElement !== content) top = top.parentElement
          let n = dir < 0 ? top.previousElementSibling : top.nextElementSibling
          while (n && !n.classList.contains('cm-line')) n = dir < 0 ? n.previousElementSibling : n.nextElementSibling
          return n ? (n.textContent ?? '') : null
        }
        return [...content.querySelectorAll('.cm-coedit-ghost')].map((g) => ({
          mode: g.dataset.mode ?? '',
          label: (g.querySelector('.cm-coedit-ghost-label')?.textContent ?? '').trim(),
          text: g.querySelector('.cm-coedit-ghost-text')?.textContent ?? '',
          prevLine: lineNear(g, -1),
          nextLine: lineNear(g, 1)
        }))
      })()`),
    targetText: () =>
      client.eval<string>(
        `[...(${EDITOR}?.querySelectorAll('.cm-coedit-target') ?? [])].map((el) => el.textContent ?? '').join('')`
      ),
    changeMarks: () =>
      client.eval<CoEditMarkShot[]>(
        `[...(${EDITOR}?.querySelectorAll('.cm-coedit-change') ?? [])].map((el) => ({
          text: el.textContent ?? '',
          fading: el.classList.contains('cm-coedit-fading'),
          external: el.classList.contains('cm-coedit-external')
        }))`
      ),
    deletionBars: () =>
      client.eval<number>(`${EDITOR}?.querySelectorAll('.cm-coedit-deletion').length ?? 0`),
    indicator: () =>
      client.eval<CoEditIndicatorShot | null>(`(() => {
        const el = ${ROOT}?.querySelector('[data-coedit-indicator]')
        return el ? { direction: el.getAttribute('data-coedit-indicator') ?? '', text: (el.textContent ?? '').trim() } : null
      })()`),
    clickIndicator: async () => {
      const ok = await client.eval<boolean>(`(() => {
        const el = ${ROOT}?.querySelector('button[data-coedit-indicator]')
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!ok) throw new Error('markdown window: no clickable co-edit indicator')
    },
    scrollTop: () => client.eval<number>(`${CM_VIEW}?.scrollDOM.scrollTop ?? -1`),
    scrollToLine: async (n) => {
      const ok = await client.eval<boolean>(`(() => {
        const view = ${CM_VIEW}
        if (!view) return false
        const line = view.state.doc.line(Math.max(1, Math.min(${n}, view.state.doc.lines)))
        view.dispatch({ effects: view.constructor.scrollIntoView(line.from, { y: 'start' }) })
        return true
      })()`)
      if (!ok) throw new Error('markdown window: no editor view')
      // 滚动在下一帧测量后才落定
      await sleep(150)
    },
    tagEditor: async () => {
      const tag = `mount-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ok = await client.eval<boolean>(`(() => {
        const ed = ${ROOT}?.querySelector('.cm-editor')
        if (!ed) return false
        ed.setAttribute('data-e2e-mount', ${JSON.stringify(tag)})
        return true
      })()`)
      if (!ok) throw new Error('markdown window: no .cm-editor to tag')
      return tag
    },
    editorTag: () =>
      client.eval<string | null>(
        `${ROOT}?.querySelector('.cm-editor')?.getAttribute('data-e2e-mount') ?? null`
      )
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 主窗口笔记本的右侧目录（app-shell NotebookMinimap）—— `.notebook-scroller` 里那个 `<nav aria-label>`：
// 第一个孩子是 `aria-hidden` 的横线列（rail），另一个孩子是目录卡片（card，里面一个标题一颗按钮）。
//
// 读法只认结构与计算样式，不认 Tailwind 类名：
//   - 「加深的横线」= 计算后的 `background-color` 与众不同的那条（调用方按多数 / 已知底色判）；
//   - 「展开」= card 的计算 `opacity` 为 1、rail 为 0（150ms 过渡期间是中间值 —— 调用方一律 until）；
//   - 当前项 = `aria-current="location"` 的按钮。
//
// 悬停 / 点击走 CDP `Input.dispatchMouseEvent`（可信输入，坐标是视口 CSS px）：`:hover` 与 mouseenter
// 只认真指针，合成的 MouseEvent 碰不到它们。按键走 `Input.dispatchKeyEvent`。焦点态（`:focus-visible`、
// CM6 的 hasFocus）要求页面认为自己有焦点 —— 隔离实例的窗口不一定是前台，所以首次动手前开焦点仿真
// （与 markdownWindowPane 同一理由，只作用于这条 CDP 连接）。
//
// 编辑器那一半（行号、把某行摆到离滚动区顶部 N px、滚动、光标）经 CM6 视图，从 `.cm-content` 摸到视图的
// 内部字段与 markdownWindowPane 的 `CM_VIEW` 同一条（升级 CM6 时两处一起改）。

/** 视口坐标下的矩形（CSS px） */
export interface OutlineRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

/** 目录卡片里的一项 */
export interface OutlineEntryShot {
  text: string
  title: string
  /** `aria-current="location"` */
  current: boolean
  /** 计算后的 font-weight */
  weight: number
  /** 内联 padding-left（px） */
  indent: number
}

/** 横线列里的一条 */
export interface OutlineDashShot {
  /** 渲染宽度（px） */
  width: number
  /** 计算后的 background-color */
  background: string
}

/** 目录与编辑器滚动区的几何 + 展开态读数；没有目录时 nav / rail / card 为 null */
export interface OutlineLayout {
  /** 编辑器滚动区（`.cm-scroller`） */
  scroller: OutlineRect
  nav: OutlineRect | null
  rail: OutlineRect | null
  card: OutlineRect | null
  railOpacity: number
  cardOpacity: number
  railScroll: { top: number; height: number; client: number } | null
}

/** 某一点上 `elementFromPoint` 命中的是什么 */
export type OutlineHit = 'rail' | 'entry' | 'card' | 'nav' | 'editor' | 'none' | `other:${string}`

/** 焦点在哪 */
export interface OutlineFocusShot {
  /** editor = `.cm-content`；entry = 目录卡片里的按钮；body = 没有元素握着焦点 */
  active: 'editor' | 'entry' | 'body' | 'other'
  /** active 为 entry 时是那颗按钮的文字 */
  entryText: string | null
  /** CM6 自己的 hasFocus */
  editorHasFocus: boolean
}

export interface NotebookOutlinePane {
  /** 目录在不在 */
  present(): Promise<boolean>
  /** nav 的 aria-label；目录不在为 null */
  label(): Promise<string | null>
  entries(): Promise<OutlineEntryShot[]>
  dashes(): Promise<OutlineDashShot[]>
  /** `aria-current` 的项的下标（DOM 序）；一个都没有为空数组 */
  currentEntries(): Promise<number[]>
  layout(): Promise<OutlineLayout | null>
  /** 第 i 项 / 第 i 条横线的视口矩形；不在为 null */
  entryRect(i: number): Promise<OutlineRect | null>
  dashRect(i: number): Promise<OutlineRect | null>
  /** 某一点命中了什么 */
  hitAt(x: number, y: number): Promise<OutlineHit>

  /** 可信指针：移到某点 */
  moveMouse(x: number, y: number): Promise<void>
  /** 可信指针：移到横线列中心，回那一点 */
  hoverRail(): Promise<{ x: number; y: number }>
  /** 可信指针：移到编辑器左半边的空处（不在目录上） */
  moveAway(): Promise<void>
  /** 可信指针：在某点按下并抬起左键（单击） */
  clickAt(x: number, y: number): Promise<void>
  /** 可信指针：点目录卡片的第 i 项（卡片须已展开 —— 先 hoverRail 并 until 展开） */
  clickEntry(i: number): Promise<void>
  /** 可信按键 */
  pressKey(key: 'Escape' | 'Tab' | 'Enter' | 'ArrowDown'): Promise<void>
  /** 焦点在哪 */
  focus(): Promise<OutlineFocusShot>
  /** 聚焦编辑器（不移光标） */
  focusEditor(): Promise<void>
  /** 让编辑器失焦（光标不动） */
  blurEditor(): Promise<void>

  /** 编辑器文档全文（CM6 doc） */
  docText(): Promise<string>
  /** 文本**恰好等于** text 的那一行的行号（1-based；须唯一，否则抛） */
  lineOf(text: string): Promise<number>
  /** 某行的 [from, to] */
  lineRange(line: number): Promise<{ from: number; to: number }>
  /** 某行所在块的顶边离滚动区顶边多少 px（负数 = 在视口上方） */
  lineOffset(line: number): Promise<number>
  /** 滚动，使某行所在块的顶边落在离滚动区顶边 px 处（容差 1px，等 CM6 量完高度再核一遍） */
  placeLine(line: number, px: number): Promise<void>
  /** 滚动区读数 */
  scroll(): Promise<{ top: number; height: number; client: number }>
  /** 直接设滚动区的 scrollTop，等两帧 */
  setScrollTop(top: number): Promise<void>
  /**
   * 滚到底：视口外的行高是估的，一次设到 scrollHeight 之后 CM6 量出真高度、按锚点改回 scrollTop，
   * 落点并不在底 —— 反复设，直到连着两次都贴底
   */
  scrollToBottom(): Promise<void>
  /** 以程序身份改一段文字（一个事务，不滚动） */
  replace(from: number, to: number, insert: string): Promise<void>
  /** 光标（主选区的 head）与它所在行 */
  caret(): Promise<{ head: number; line: number; lineFrom: number }>
}

export function notebookOutlinePane(main: CdpClient): NotebookOutlinePane {
  const SCOPE = `document.querySelector('.notebook-scroller')`
  const NAV = `${SCOPE}?.querySelector('nav[aria-label]')`
  const RAIL = `([...((${NAV})?.children ?? [])].find((c) => c.getAttribute('aria-hidden') === 'true') ?? null)`
  const CARD = `([...((${NAV})?.children ?? [])].find((c) => c.getAttribute('aria-hidden') !== 'true') ?? null)`
  const ENTRIES = `[...((${CARD})?.querySelectorAll('button') ?? [])]`
  const DASHES = `[...((${RAIL})?.children ?? [])]`
  const CONTENT = `${SCOPE}?.querySelector('.cm-content')`
  // CM6 视图：内部字段（与 markdownWindowPane 的 CM_VIEW 同一条）
  const CM_VIEW = `((${CONTENT})?.cmTile?.root?.view ?? null)`
  const RECT = `((el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } })`
  const TWO_FRAMES = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`

  let focusEmulated = false
  const emulateFocus = async (): Promise<void> => {
    if (focusEmulated) return
    await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    focusEmulated = true
  }

  const layout = (): Promise<OutlineLayout | null> =>
    main.eval<OutlineLayout | null>(`(() => {
      const view = ${CM_VIEW}
      if (!view) return null
      const rect = ${RECT}
      const nav = ${NAV}
      const rail = ${RAIL}
      const card = ${CARD}
      return {
        scroller: rect(view.scrollDOM),
        nav: nav ? rect(nav) : null,
        rail: rail ? rect(rail) : null,
        card: card ? rect(card) : null,
        railOpacity: rail ? Number(getComputedStyle(rail).opacity) : -1,
        cardOpacity: card ? Number(getComputedStyle(card).opacity) : -1,
        railScroll: rail ? { top: rail.scrollTop, height: rail.scrollHeight, client: rail.clientHeight } : null
      }
    })()`)

  const mouse = async (
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
    x: number,
    y: number
  ): Promise<void> => {
    await main.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
    })
  }

  const clickAt = async (x: number, y: number): Promise<void> => {
    await emulateFocus()
    await mouse('mouseMoved', x, y)
    await mouse('mousePressed', x, y)
    await mouse('mouseReleased', x, y)
  }

  const rectOf = (list: string, i: number): Promise<OutlineRect | null> =>
    main.eval<OutlineRect | null>(`(() => {
      const el = ${list}[${i}]
      return el ? ${RECT}(el) : null
    })()`)

  const lineOffset = (line: number): Promise<number> =>
    main.eval<number>(`(() => {
      const view = ${CM_VIEW}
      if (!view) throw new Error('no editor view')
      const block = view.lineBlockAt(view.state.doc.line(${line}).from)
      return view.documentTop + block.top - view.scrollDOM.getBoundingClientRect().top
    })()`)

  const KEYS: Record<string, Record<string, unknown>> = {
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
    // Enter 带 text：它的「按下」要生成 keypress —— 按钮的回车激活挂在那上面
    Enter: {
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      text: '\r',
      unmodifiedText: '\r'
    },
    ArrowDown: {
      key: 'ArrowDown',
      code: 'ArrowDown',
      windowsVirtualKeyCode: 40,
      nativeVirtualKeyCode: 40
    }
  }

  return {
    present: () => main.eval<boolean>(`!!(${NAV})`),
    label: () => main.eval<string | null>(`(${NAV})?.getAttribute('aria-label') ?? null`),
    entries: () =>
      main.eval<OutlineEntryShot[]>(`${ENTRIES}.map((b) => ({
        text: b.textContent ?? '',
        title: b.title,
        current: b.getAttribute('aria-current') === 'location',
        weight: Number(getComputedStyle(b).fontWeight),
        indent: parseFloat(b.style.paddingLeft)
      }))`),
    dashes: () =>
      main.eval<OutlineDashShot[]>(`${DASHES}.map((d) => ({
        width: d.getBoundingClientRect().width,
        background: getComputedStyle(d).backgroundColor
      }))`),
    currentEntries: () =>
      main.eval<number[]>(
        `${ENTRIES}.map((b, i) => (b.getAttribute('aria-current') === 'location' ? i : -1)).filter((i) => i >= 0)`
      ),
    layout,
    entryRect: (i) => rectOf(ENTRIES, i),
    dashRect: (i) => rectOf(DASHES, i),
    hitAt: (x, y) =>
      main.eval<OutlineHit>(`(() => {
        const el = document.elementFromPoint(${x}, ${y})
        if (!el) return 'none'
        const nav = ${NAV}
        if (nav && nav.contains(el)) {
          if ((${RAIL})?.contains(el)) return 'rail'
          if (el.closest('button') && (${CARD})?.contains(el)) return 'entry'
          if ((${CARD})?.contains(el)) return 'card'
          return 'nav'
        }
        if (el.closest('.cm-editor')) return 'editor'
        return 'other:' + el.tagName + '.' + String(el.className).slice(0, 80)
      })()`),

    moveMouse: (x, y) => mouse('mouseMoved', x, y),
    hoverRail: async () => {
      const l = await layout()
      if (!l?.rail) throw new Error('notebook outline: no rail to hover')
      const x = l.rail.left + l.rail.width / 2
      const y = l.rail.top + l.rail.height / 2
      await mouse('mouseMoved', x, y)
      return { x, y }
    },
    moveAway: async () => {
      const l = await layout()
      if (!l) throw new Error('notebook outline: no editor')
      await mouse('mouseMoved', l.scroller.left + 24, l.scroller.top + l.scroller.height / 2)
    },
    clickAt,
    clickEntry: async (i) => {
      const r = await rectOf(ENTRIES, i)
      if (!r) throw new Error(`notebook outline: no entry ${i}`)
      await clickAt(r.left + Math.min(r.width / 2, 40), r.top + r.height / 2)
    },
    pressKey: async (key) => {
      await emulateFocus()
      const base = KEYS[key]
      await main.send('Input.dispatchKeyEvent', {
        type: 'text' in base ? 'keyDown' : 'rawKeyDown',
        ...base
      })
      await main.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    },
    focus: () =>
      main.eval<OutlineFocusShot>(`(() => {
        const a = document.activeElement
        const view = ${CM_VIEW}
        let active = 'other'
        if (!a || a === document.body) active = 'body'
        else if (a === ${CONTENT}) active = 'editor'
        else if (a.tagName === 'BUTTON' && (${CARD})?.contains(a)) active = 'entry'
        return {
          active,
          entryText: active === 'entry' ? (a.textContent ?? '') : null,
          editorHasFocus: !!view?.hasFocus
        }
      })()`),
    focusEditor: async () => {
      await emulateFocus()
      await main.eval(`(${CM_VIEW})?.focus()`)
    },
    blurEditor: async () => {
      await main.eval(`(${CM_VIEW})?.contentDOM.blur()`)
    },

    docText: () => main.eval<string>(`${CM_VIEW}?.state.doc.toString() ?? ''`),
    lineOf: async (text) => {
      const hit = await main.eval<number[]>(`(() => {
        const doc = ${CM_VIEW}?.state.doc
        if (!doc) return []
        const out = []
        for (let n = 1; n <= doc.lines; n++) if (doc.line(n).text === ${JSON.stringify(text)}) out.push(n)
        return out
      })()`)
      if (hit.length !== 1) {
        throw new Error(`notebook outline: line ${JSON.stringify(text)} found ${hit.length} times`)
      }
      return hit[0]
    },
    lineRange: (line) =>
      main.eval<{ from: number; to: number }>(`(() => {
        const l = ${CM_VIEW}.state.doc.line(${line})
        return { from: l.from, to: l.to }
      })()`),
    lineOffset,
    placeLine: async (line, px) => {
      // 视口外的行高是 CM6 估的：滚过去、等它量完、再校正，直到连着两次都落在容差内
      let settled = 0
      for (let round = 0; round < 20 && settled < 2; round++) {
        const off = await lineOffset(line)
        if (Math.abs(off - px) <= 1) {
          settled++
        } else {
          settled = 0
          await main.eval(`(${CM_VIEW}).scrollDOM.scrollTop += ${off - px}`)
        }
        await main.eval(TWO_FRAMES)
      }
      const off = await lineOffset(line)
      if (Math.abs(off - px) > 1) {
        throw new Error(`notebook outline: could not place line ${line} at ${px}px (got ${off})`)
      }
    },
    scroll: () =>
      main.eval<{ top: number; height: number; client: number }>(`(() => {
        const s = (${CM_VIEW}).scrollDOM
        return { top: s.scrollTop, height: s.scrollHeight, client: s.clientHeight }
      })()`),
    setScrollTop: async (top) => {
      await main.eval(`(${CM_VIEW}).scrollDOM.scrollTop = ${top}`)
      await main.eval(TWO_FRAMES)
    },
    scrollToBottom: async () => {
      let settled = 0
      for (let round = 0; round < 30 && settled < 2; round++) {
        const atBottom = await main.eval<boolean>(`(() => {
          const s = (${CM_VIEW}).scrollDOM
          if (s.scrollTop + s.clientHeight >= s.scrollHeight - 1) return true
          s.scrollTop = s.scrollHeight
          return false
        })()`)
        settled = atBottom ? settled + 1 : 0
        await main.eval(TWO_FRAMES)
      }
      if (settled < 2) throw new Error('notebook outline: could not settle at the bottom')
    },
    replace: async (from, to, insert) => {
      await main.eval(
        `(${CM_VIEW}).dispatch({ changes: { from: ${from}, to: ${to}, insert: ${JSON.stringify(insert)} } })`
      )
    },
    caret: () =>
      main.eval<{ head: number; line: number; lineFrom: number }>(`(() => {
        const view = ${CM_VIEW}
        const head = view.state.selection.main.head
        const line = view.state.doc.lineAt(head)
        return { head, line: line.number, lineFrom: line.from }
      })()`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 会话面板 · 任务页（BgTaskPanel，P3-14）
//
// 锚点：工具栏按钮 `[data-session-tool="tasks"]`；每一行 `[data-task-row=<kind>]` + `[data-task-status=<status>]`
// （枢纽的状态，不随语言变）+ `[data-task-id]`，行首状态点 `[data-task-dot]`（running / blocked / ended）；
// 派生 agent 的行另有 `[data-subagent-run=<档案名>]` / `[data-subagent-expanded]`；子会话行的「打开」是 `[data-task-open]`。详情（派生 agent 的转写）是行根节点下
// 标题行之后的那一块；「不在了」的文案是 `[data-subagent-gone]`。

/** 任务页的一行（子会话等非派生 agent 的行按标题认） */
export interface TaskRowShot {
  kind: string
  status: string
  title: string
  /** 行首状态点（`[data-task-dot]`）：`running` / `blocked`（等人回答）/ `ended` */
  dot: string
  /** 任务 id（`data-task-id`，即发起它的那次调用的幂等键） */
  id: string
  /** 标题下面那一行（「类别 · 状态 · 时长」，如「Session · Running · 3s」；随界面语言变） */
  meta: string
}

export interface TasksPanelPane {
  /** 打开当前会话面板的任务页（工具栏出现 tasks 按钮之后点它；已在任务页就不动） */
  open(timeoutMs?: number): Promise<void>
  /**
   * 任务页里**画出来**的行（按显示次序：运行中在前，每组最新的在上）。已完成超过 5 条时更早的折起来、
   * 不在 DOM 里 —— 要找它们先点组尾的 `[data-task-older]`
   */
  rows(): Promise<TaskRowShot[]>
  /** 派生 agent 的行在不在 */
  hasAgentRow(profile: string): Promise<boolean>
  /** 展开某个派生 agent 的行（已展开就不动），等它的详情出来 */
  expand(profile: string): Promise<void>
  /** 某个派生 agent 行的详情文本（没展开 → ''） */
  transcriptText(profile: string): Promise<string>
  /** 在某个派生 agent 的追问框里发一条（输入框不在 → 抛错） */
  reply(profile: string, text: string): Promise<void>
  /** 某个派生 agent 的详情里有没有追问框 */
  hasReply(profile: string): Promise<boolean>
  /** 点某个子会话行的「打开」（按标题认）；没有这一行 → false */
  openSubSession(title: string): Promise<boolean>
}

export function tasksPanelPane(main: CdpClient): TasksPanelPane {
  const TOOL = `document.querySelector('[data-session-tool="tasks"]')`
  const AGENT_ROW = (profile: string): string =>
    `document.querySelector('[data-subagent-run=${JSON.stringify(profile)}]')`
  /** 行根节点下：第一个子节点是标题行，其余是详情 */
  const DETAIL_TEXT = (profile: string): string => `(() => {
    const row = ${AGENT_ROW(profile)}
    if (!row) return ''
    return [...row.children].slice(1).map((c) => c.textContent ?? '').join('\\n')
  })()`

  return {
    open: async (timeoutMs = 15_000) => {
      await until(() => main.eval<boolean>(`!!${TOOL}`), 'tasks toolbar button', timeoutMs)
      await main.eval(`(() => {
        const btn = ${TOOL}
        // 已经在任务页（按钮是激活态）就别再点：再点一次开着的标签是收起面板
        if (btn && !btn.hasAttribute('data-active')) btn.click()
        return true
      })()`)
      await until(
        () => main.eval<boolean>(`!!document.querySelector('[data-task-row]')`),
        'tasks panel rows',
        timeoutMs
      )
    },
    rows: () =>
      main.eval<TaskRowShot[]>(
        `[...document.querySelectorAll('[data-task-row]')].map((r) => ({
          kind: r.getAttribute('data-task-row') ?? '',
          status: r.getAttribute('data-task-status') ?? '',
          title: r.querySelector('.truncate')?.textContent ?? '',
          dot: r.querySelector('[data-task-dot]')?.getAttribute('data-task-dot') ?? '',
          id: r.getAttribute('data-task-id') ?? '',
          meta: (r.querySelector('.truncate')?.nextElementSibling?.textContent ?? '').trim()
        }))`
      ),
    hasAgentRow: (profile) => main.eval<boolean>(`!!${AGENT_ROW(profile)}`),
    expand: async (profile) => {
      await until(() => main.eval<boolean>(`!!${AGENT_ROW(profile)}`), `agent row ${profile}`)
      await main.eval(`(() => {
        const row = ${AGENT_ROW(profile)}
        if (row.getAttribute('data-subagent-expanded') !== 'true') row.firstElementChild.click()
        return true
      })()`)
      await until(
        () =>
          main.eval<boolean>(
            `${AGENT_ROW(profile)}?.getAttribute('data-subagent-expanded') === 'true'`
          ),
        `agent row ${profile} expanded`
      )
    },
    transcriptText: (profile) => main.eval<string>(DETAIL_TEXT(profile)),
    hasReply: (profile) => main.eval<boolean>(`!!${AGENT_ROW(profile)}?.querySelector('textarea')`),
    reply: async (profile, text) => {
      const ok = await main.eval<boolean>(`(() => {
        const box = ${AGENT_ROW(profile)}?.querySelector('textarea')
        if (!box) return false
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
        setter.call(box, ${JSON.stringify(text)})
        box.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      if (!ok) throw new Error(`no reply box in agent row ${profile}`)
      await sleep(30)
      await main.eval(`(() => {
        const box = ${AGENT_ROW(profile)}?.querySelector('textarea')
        box?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        return true
      })()`)
    },
    openSubSession: (title) =>
      main.eval<boolean>(`(() => {
        const row = [...document.querySelectorAll('[data-task-row="sub-session"]')].find(
          (r) => r.querySelector('.truncate')?.textContent === ${JSON.stringify(title)}
        )
        const btn = row?.querySelector('[data-task-open]')
        if (!btn) return false
        btn.click()
        return true
      })()`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 对话列的滚动位置与「回到底部」按钮（chat-ui Conversation 的 MessageList + ScrollToBottomButton）
//
// 锚点：滚动区 = `.conversation-scroller`（Virtuoso 的 scroller，类名由 Conversation 挂上）；按钮 =
// `[data-scroll-to-bottom]`（运行中且显示时另有 `[data-running]`，三个圆点是它 `span[aria-hidden]` 里的
// 子 span）；悬浮输入卡片 = `textarea.closest('.rounded-2xl')`（量**实物**，不读 `--chat-input-h`）；
// 条目 = `[data-msg-id]`（MessageRenderer 根节点）；右侧面板分割线 = `[data-chat-container]` 的下一个兄弟
// （BrowserResizeHandle 的 `.cursor-col-resize`）。空会话的空态（EmptySessionHint）按它的图标认 ——
// 它是对话列里唯一的 `.lucide-sliders-vertical`。
//
// 点击 / 拖拽走 CDP `Input.dispatchMouseEvent`（可信输入，视口 CSS px）：滚动条拖动与命中区只有真指针碰得到。

/** 视口坐标下的矩形（CSS px） */
export interface ScrollRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

/** 对话列滚动区的一次测量 */
export interface ConversationScrollShot {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** `scrollHeight - scrollTop - clientHeight` —— 0 即真底（含 Footer 的留白） */
  distToBottom: number
  /** `offsetWidth - clientWidth`：竖向滚动条实占的宽度 */
  scrollbarWidth: number
  rect: ScrollRect
  /** DOM 里最后一个条目（`[data-msg-id]`）的 id 与视口矩形；一个都没有为 null */
  lastItem: { id: string; rect: ScrollRect } | null
  /** 悬浮输入卡片的视口矩形；没有输入框时为 null */
  inputCard: ScrollRect | null
}

/** 「回到底部」按钮的快照 */
export interface ScrollButtonShot {
  /** 按钮在 DOM 里（不显示时它也在 —— 淡出动画要它） */
  present: boolean
  /** 显示态：`aria-hidden` 不是 "true" */
  shown: boolean
  ariaHidden: string | null
  ariaLabel: string
  tabIndex: number
  /** 计算样式的 opacity（淡入淡出 150ms，过渡期间是中间值 —— 调用方 until） */
  opacity: number
  /** 计算样式的 pointer-events */
  pointerEvents: string
  /** `[data-running]`：本会话在跑、按钮兼作运行指示 */
  running: boolean
  /** 运行指示的圆点个数 */
  dots: number
  rect: ScrollRect | null
  /** 按钮正中 `elementFromPoint` 落在按钮（或其子节点）上 */
  hittable: boolean
}

/** 某一点 `elementFromPoint` 命中的是什么 */
export interface ScrollHitShot {
  /** 命中的**就是**滚动区元素本身（滚动条的命中归滚动区） */
  scroller: boolean
  /** 命中右侧面板分割线（或它的透明命中层） */
  divider: boolean
  /** 命中元素的简述（tag + class 前缀），排错用 */
  desc: string
}

/** 「按钮有没有闪一下」的逐帧记录 */
export interface ScrollButtonWatch {
  /** 停止记录，回采样帧数与其中按钮处于显示态（aria-hidden=false 或 opacity>0.01）的帧数 */
  stop(): Promise<{ frames: number; shownFrames: number }>
}

export interface ConversationScrollPane {
  /** 量一次滚动区；对话列没有列表（空态 / 视图未到）时为 null */
  shot(): Promise<ConversationScrollShot | null>
  /** 按钮快照（不在 DOM 里时 `present: false`） */
  button(): Promise<ScrollButtonShot>
  /** 把滚动区直接设到 `scrollTop = px`（浏览器照常派发 scroll 事件，Virtuoso 照常跟） */
  scrollTo(px: number): Promise<void>
  /** 滚到离真底 `px` 的位置 */
  scrollToDistFromBottom(px: number): Promise<void>
  /**
   * 等列表停在真底：条目已上屏、`distToBottom ≤ tol`，且隔 250ms 再读一次位置、总高、末项都没变（虚拟列表的
   * 初始定位要几帧才落地，中途量到的「在底」—— 包括刚挂上、还没有条目的那一帧 —— 不算数）。回最后一次测量
   */
  waitAtBottom(tol?: number, timeoutMs?: number): Promise<ConversationScrollShot>
  /** 等按钮到指定显示态且淡入淡出走完（opacity 落到 1 / 0） */
  waitButton(shown: boolean, timeoutMs?: number): Promise<ScrollButtonShot>
  /** 以可信鼠标输入点按钮正中（移入 → 按下 → 抬起） */
  clickButton(): Promise<void>
  /** 视口坐标 (x, y) 处 `elementFromPoint` 的归类 */
  hitAt(x: number, y: number): Promise<ScrollHitShot>
  /** 右侧面板分割线的视口矩形；面板没开时为 null */
  dividerRect(): Promise<ScrollRect | null>
  /** 右侧面板根（分割线的下一个兄弟）的宽度；面板没开时为 0 */
  rightPanelWidth(): Promise<number>
  /** 可信鼠标拖拽：在 from 按下，分 `steps` 步移到 to，抬起 */
  drag(from: { x: number; y: number }, to: { x: number; y: number }, steps?: number): Promise<void>
  /** 某条消息条目的视口矩形；不在 DOM 里为 null */
  msgRect(id: string): Promise<ScrollRect | null>
  /** 空会话的空态在屏（且没有列表） */
  emptyState(): Promise<boolean>
  /** 开始逐帧（rAF）记录按钮的显示态，直到 stop() */
  watchButton(): Promise<ScrollButtonWatch>
}

export function conversationScrollPane(main: CdpClient): ConversationScrollPane {
  const SCROLLER = `document.querySelector('.conversation-scroller')`
  const BUTTON = `document.querySelector('[data-scroll-to-bottom]')`
  const CARD = `(document.querySelector('textarea:not([data-other-input])')?.closest('.rounded-2xl') ?? null)`
  const DIVIDER = `(() => {
    const next = document.querySelector('[data-chat-container]')?.nextElementSibling
    return next && next.classList.contains('cursor-col-resize') ? next : null
  })()`
  const RECT = `((el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } })`
  const WATCH_KEY = '__e2eScrollButtonWatch'

  const mouse = async (
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
    x: number,
    y: number,
    pressed = false
  ): Promise<void> => {
    await main.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      ...(type === 'mouseMoved'
        ? pressed
          ? { button: 'left', buttons: 1 }
          : {}
        : { button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
    })
  }

  const shot = (): Promise<ConversationScrollShot | null> =>
    main.eval<ConversationScrollShot | null>(`(() => {
      const el = ${SCROLLER}
      if (!el) return null
      const rect = ${RECT}
      const items = [...el.querySelectorAll('[data-msg-id]')]
      const last = items[items.length - 1]
      const card = ${CARD}
      return {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        distToBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
        scrollbarWidth: el.offsetWidth - el.clientWidth,
        rect: rect(el),
        lastItem: last ? { id: last.getAttribute('data-msg-id') ?? '', rect: rect(last) } : null,
        inputCard: card ? rect(card) : null
      }
    })()`)

  const button = (): Promise<ScrollButtonShot> =>
    main.eval<ScrollButtonShot>(`(() => {
      const btn = ${BUTTON}
      if (!btn) {
        return { present: false, shown: false, ariaHidden: null, ariaLabel: '', tabIndex: 0, opacity: 0,
          pointerEvents: '', running: false, dots: 0, rect: null, hittable: false }
      }
      const r = btn.getBoundingClientRect()
      const style = getComputedStyle(btn)
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      const dotWrap = [...btn.children].find((c) => c.tagName === 'SPAN' && c.getAttribute('aria-hidden') === 'true')
      return {
        present: true,
        shown: btn.getAttribute('aria-hidden') !== 'true',
        ariaHidden: btn.getAttribute('aria-hidden'),
        ariaLabel: btn.getAttribute('aria-label') ?? '',
        tabIndex: btn.tabIndex,
        opacity: Number(style.opacity),
        pointerEvents: style.pointerEvents,
        running: btn.hasAttribute('data-running'),
        dots: dotWrap ? dotWrap.children.length : 0,
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        hittable: !!hit && (hit === btn || btn.contains(hit))
      }
    })()`)

  return {
    shot,
    button,
    scrollTo: async (px) => {
      await main.eval(
        `(() => { const el = ${SCROLLER}; if (el) el.scrollTop = ${px}; return true })()`
      )
      await sleep(60)
    },
    scrollToDistFromBottom: async (px) => {
      await main.eval(`(() => {
        const el = ${SCROLLER}
        if (el) el.scrollTop = el.scrollHeight - el.clientHeight - ${px}
        return true
      })()`)
      await sleep(60)
    },
    waitAtBottom: (tol = 4, timeoutMs = 10_000) =>
      until(
        async () => {
          // 列表刚挂上的第一帧还没有条目（滚动区就一屏高，也算「在底」）—— 那不是落点
          const a = await shot()
          if (!a?.lastItem || a.distToBottom > tol) return null
          await sleep(250)
          const b = await shot()
          const still =
            !!b?.lastItem &&
            b.distToBottom <= tol &&
            b.scrollTop === a.scrollTop &&
            b.scrollHeight === a.scrollHeight &&
            b.lastItem.id === a.lastItem.id
          return still ? b : null
        },
        `conversation list resting at its true bottom (≤${tol}px)`,
        timeoutMs
      ),
    waitButton: async (shown, timeoutMs = 5_000) =>
      until(
        async () => {
          const b = await button()
          if (!b.present || b.shown !== shown) return null
          return (shown ? b.opacity >= 0.99 : b.opacity <= 0.01) ? b : null
        },
        `scroll-to-bottom button ${shown ? 'shown' : 'hidden'}`,
        timeoutMs
      ),
    clickButton: async () => {
      const b = await button()
      if (!b.rect) throw new Error('scroll-to-bottom button not in the DOM')
      const x = b.rect.left + b.rect.width / 2
      const y = b.rect.top + b.rect.height / 2
      await mouse('mouseMoved', x, y)
      await mouse('mousePressed', x, y)
      await mouse('mouseReleased', x, y)
    },
    hitAt: (x, y) =>
      main.eval<ScrollHitShot>(`(() => {
        const hit = document.elementFromPoint(${x}, ${y})
        const scroller = ${SCROLLER}
        const divider = ${DIVIDER}
        const cls = hit && typeof hit.className === 'string' ? hit.className.slice(0, 60) : ''
        return {
          scroller: !!hit && hit === scroller,
          divider: !!hit && !!divider && (hit === divider || divider.contains(hit)),
          desc: hit ? hit.tagName.toLowerCase() + (cls ? '.' + cls : '') : '(none)'
        }
      })()`),
    dividerRect: () =>
      main.eval<ScrollRect | null>(
        `(() => { const d = ${DIVIDER}; return d ? ${RECT}(d) : null })()`
      ),
    rightPanelWidth: () =>
      main.eval<number>(
        `(() => { const p = ${DIVIDER}?.nextElementSibling; return p ? p.getBoundingClientRect().width : 0 })()`
      ),
    drag: async (from, to, steps = 8) => {
      await mouse('mouseMoved', from.x, from.y)
      await mouse('mousePressed', from.x, from.y)
      for (let i = 1; i <= steps; i++) {
        const x = from.x + ((to.x - from.x) * i) / steps
        const y = from.y + ((to.y - from.y) * i) / steps
        await mouse('mouseMoved', x, y, true)
        await sleep(16)
      }
      await mouse('mouseReleased', to.x, to.y)
      await sleep(60)
    },
    msgRect: (id) =>
      main.eval<ScrollRect | null>(`(() => {
        const el = document.querySelector('[data-msg-id=' + ${JSON.stringify(JSON.stringify(id))} + ']')
        return el ? ${RECT}(el) : null
      })()`),
    emptyState: () =>
      main.eval<boolean>(
        `${SCROLLER} === null && !!document.querySelector('[data-chat-container] .lucide-sliders-vertical')`
      ),
    watchButton: async () => {
      await main.eval(`(() => {
        const state = { frames: 0, shownFrames: 0, running: true }
        window.${WATCH_KEY} = state
        const sample = () => {
          const btn = ${BUTTON}
          state.frames++
          if (btn && (btn.getAttribute('aria-hidden') !== 'true' || Number(getComputedStyle(btn).opacity) > 0.01)) {
            state.shownFrames++
          }
        }
        const observer = new MutationObserver(sample)
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-hidden', 'class'] })
        const tick = () => {
          if (!state.running) return
          sample()
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
        state.stop = () => {
          state.running = false
          observer.disconnect()
        }
        return true
      })()`)
      return {
        stop: () =>
          main.eval<{ frames: number; shownFrames: number }>(`(() => {
            const state = window.${WATCH_KEY}
            state.stop()
            return { frames: state.frames, shownFrames: state.shownFrames }
          })()`)
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 图导出（chat-ui 的 FigureExportButton / FigureExportPanel；笔记本里是 atomic-editor 画的悬浮按钮）
//
// 锚点：面板自己打的 data 属性 —— `[data-figure-export-panel]`（portal 到 body，全局只有一个）、
// `[data-figure-preview]`（值 building / ready / error）、`[data-figure-filename]` / `[data-figure-dims]`、
// 每个选项 `[data-figure-option="<组>:<值>"]`（带 aria-checked / disabled）、`[data-figure-copy]` /
// `[data-figure-download]` / `[data-figure-action-error]`；入口按钮一律 `[data-figure-export]`（对话图卡
// 工具栏上的那颗，或笔记本 widget 上 `.cm-atomic-figure-export` 那颗 —— 后者的值是 svg / mermaid）。
//
// 对话里的图块（```svg、```artifact 引用的 svg、```mermaid）共用同一个外壳 `[data-figure-block=<种类>]`
// （chat-ui 的 FigureBlock：图直接画在页面上，图底下一行说明 —— 名字在 `[data-figure-label]`，操作悬停才
// 显形但一直在 DOM 里）。图块都在**正文里含本轮标记的那条**助手消息里找（assistantBodyWith）。
// 笔记本里的图认 widget 的类名：`.cm-atomic-svg` / `.cm-atomic-mermaid`（外壳），
// `.cm-atomic-svg-figure` / `.cm-atomic-mermaid-diagram`（放 <svg> 的那一格）。

export type FigureCardKind = 'svg' | 'artifact' | 'mermaid'

/** 正文里含 marker 的那条助手消息里一共有几颗导出按钮（不分卡片种类 —— 「这里一颗都不该有」用） */
export function figureExportButtonsIn(main: CdpClient, marker: string): Promise<number> {
  return main.eval<number>(
    `(${assistantBodyWith(marker)})?.querySelectorAll('[data-figure-export]').length ?? -1`
  )
}

/** 屏幕上一个 data-k 元素的计算样式（原样的计算值串） */
export interface OnScreenPaint {
  fill: string
  fillOpacity: string
  stroke: string
  strokeOpacity: string
  stopColor: string
  stopOpacity: string
  opacity: string
}

/** 一张对话图卡的此刻 */
export interface FigureCardShot {
  /** 说明行里的名字（产物标题；围栏图没有名字 = ''） */
  label: string
  /** 图画出来了 */
  figure: boolean
  /** 导出按钮在不在 */
  hasExport: boolean
  /** 导出按钮的文字 */
  exportText: string
}

export interface FigureCardPane {
  /** 卡片此刻；还没上屏 = null */
  shot(): Promise<FigureCardShot | null>
  /** 等图画出来 */
  waitFigure(timeoutMs?: number): Promise<void>
  /** 点工具栏上的导出按钮（开 / 合面板） */
  clickExport(): Promise<void>
  /** 点开并等面板第一张图建好 */
  openExport(): Promise<void>
  /** 焦点此刻在这张卡的导出按钮上 */
  exportFocused(): Promise<boolean>
  /** 屏幕上那张图里每个 data-k 元素的计算样式 */
  svgFacts(): Promise<Record<string, OnScreenPaint>>
  /** 屏幕上那张图根 <svg> 的 id */
  figureId(): Promise<string>
  /** 放图那一格往外每一层的 computed background-color（从里到外） */
  surfaceStack(): Promise<string[]>
}

export function figureCardPane(
  main: CdpClient,
  marker: string,
  kind: FigureCardKind,
  index = 0
): FigureCardPane {
  const BODY = assistantBodyWith(marker)
  const CARD = `((() => {
    const body = ${BODY}
    if (!body) return null
    const cards = [...body.querySelectorAll('[data-figure-block=${JSON.stringify(kind)}]')]
    return cards[${index}] ?? null
  })())`
  const SVG =
    kind === 'mermaid'
      ? `(${CARD})?.querySelector('[data-mermaid-figure] > svg')`
      : `(${CARD})?.querySelector(':scope > div > svg')`
  const BTN = `(${CARD})?.querySelector('[data-figure-export]')`
  const panel = figureExportPanel(main)

  const clickExport = async (): Promise<void> => {
    await main.eval(`(() => {
      const btn = ${BTN}
      if (!btn) throw new Error('no export button on the ${kind} card')
      btn.click()
      return true
    })()`)
  }

  return {
    shot: () =>
      main.eval<FigureCardShot | null>(`(() => {
        const card = ${CARD}
        if (!card) return null
        const btn = ${BTN}
        return {
          label: (card.querySelector('[data-figure-label]')?.textContent ?? '').trim(),
          figure: !!(${SVG}),
          hasExport: !!btn,
          exportText: (btn?.textContent ?? '').trim()
        }
      })()`),
    waitFigure: async (timeoutMs = 25_000) => {
      await until(
        () => main.eval<boolean>(`!!(${SVG})`),
        `${kind} figure #${index} painted in the bubble with ${JSON.stringify(marker)}`,
        timeoutMs
      )
    },
    clickExport,
    openExport: async () => {
      await clickExport()
      await panel.waitReady()
    },
    exportFocused: () => main.eval<boolean>(`document.activeElement === (${BTN})`),
    svgFacts: () =>
      main.eval<Record<string, OnScreenPaint>>(`(() => {
        const svg = ${SVG}
        if (!svg) throw new Error('no ${kind} figure on screen')
        const out = {}
        for (const el of svg.querySelectorAll('[data-k]')) {
          const cs = getComputedStyle(el)
          out[el.getAttribute('data-k')] = {
            fill: cs.fill,
            fillOpacity: cs.fillOpacity,
            stroke: cs.stroke,
            strokeOpacity: cs.strokeOpacity,
            stopColor: cs.stopColor,
            stopOpacity: cs.stopOpacity,
            opacity: cs.opacity
          }
        }
        return out
      })()`),
    figureId: () => main.eval<string>(`(${SVG})?.getAttribute('id') ?? ''`),
    surfaceStack: () =>
      main.eval<string[]>(`(() => {
        const svg = ${SVG}
        if (!svg) throw new Error('no ${kind} figure on screen')
        const out = []
        for (let el = svg.parentElement; el; el = el.parentElement) out.push(getComputedStyle(el).backgroundColor)
        return out
      })()`)
  }
}

/** 导出面板此刻 */
export interface FigurePanelShot {
  /** building / ready / error */
  preview: string
  fileName: string
  dims: string
  /** 每组选中的值 */
  checked: { format: string; scheme: string; background: string; scale: string }
  /** 不能点的选项（`组:值`） */
  disabled: string[]
  /** 面板全文（说明、错误） */
  text: string
  actionError: string | null
  copyLabel: string
  downloadLabel: string
  copyDisabled: boolean
  downloadDisabled: boolean
  /** 预览是不是棋盘格（透明底） */
  checkerboard: boolean
}

export type FigureOptionGroup = 'format' | 'scheme' | 'background' | 'scale'

export interface FigureExportPanelPane {
  isOpen(): Promise<boolean>
  shot(): Promise<FigurePanelShot | null>
  /** 等预览不再是 building（ready 或 error），回此刻 */
  waitSettled(timeoutMs?: number): Promise<FigurePanelShot>
  /** 等预览 ready */
  waitReady(timeoutMs?: number): Promise<FigurePanelShot>
  /** 点一个选项并等预览落定 */
  choose(group: FigureOptionGroup, value: string | number): Promise<FigurePanelShot>
  /** 预览 <img> 的 data: URL 解回来的 SVG */
  previewSvg(): Promise<string>
  download(): Promise<void>
  copy(): Promise<void>
  /** CDP 可信按键 Esc（落在此刻的焦点上） */
  pressEscape(): Promise<void>
  /** 在面板与按钮之外按下（对话滚动区 / body） */
  mousedownOutside(): Promise<void>
  waitClosed(timeoutMs?: number): Promise<void>
  /** 焦点此刻在哪：download / copy / option:<组:值> / export-button / 其它元素的标签名 */
  focus(): Promise<string>
  /** 面板记住的选择（localStorage 原样解析；没有 = null） */
  storedPrefs(): Promise<unknown>
  /** 清掉记住的选择（用例之间复位） */
  resetPrefs(): Promise<void>
}

/** 面板偏好在 localStorage 里的键（FigureExportPanel 的 PREFS_KEY；跨进程的呈现契约，按值钉在这里） */
const FIGURE_PREFS_KEY = 'shuvix.figureExport.prefs'

export function figureExportPanel(main: CdpClient): FigureExportPanelPane {
  const PANEL = `document.querySelector('[data-figure-export-panel]')`
  let focusEmulated = false

  const shot = (): Promise<FigurePanelShot | null> =>
    main.eval<FigurePanelShot | null>(`(() => {
      const p = ${PANEL}
      if (!p) return null
      const opts = [...p.querySelectorAll('[data-figure-option]')]
      const checked = {}
      for (const o of opts) {
        const [group, value] = o.getAttribute('data-figure-option').split(':')
        if (o.getAttribute('aria-checked') === 'true') checked[group] = value
      }
      const preview = p.querySelector('[data-figure-preview]')
      const copy = p.querySelector('[data-figure-copy]')
      const download = p.querySelector('[data-figure-download]')
      return {
        preview: preview?.getAttribute('data-figure-preview') ?? '',
        fileName: p.querySelector('[data-figure-filename]')?.textContent ?? '',
        dims: p.querySelector('[data-figure-dims]')?.textContent ?? '',
        checked,
        disabled: opts.filter((o) => o.disabled).map((o) => o.getAttribute('data-figure-option')),
        text: p.textContent ?? '',
        actionError: p.querySelector('[data-figure-action-error]')?.textContent ?? null,
        copyLabel: (copy?.textContent ?? '').trim(),
        downloadLabel: (download?.textContent ?? '').trim(),
        copyDisabled: !!copy?.disabled,
        downloadDisabled: !!download?.disabled,
        checkerboard: (preview?.getAttribute('style') ?? '').includes('conic-gradient')
      }
    })()`)

  const waitFor = (
    pred: (s: FigurePanelShot) => boolean,
    what: string,
    timeoutMs = 25_000
  ): Promise<FigurePanelShot> =>
    until(
      async () => {
        const s = await shot()
        return s && pred(s) ? s : null
      },
      what,
      timeoutMs
    )

  const clickIn = async (selector: string, what: string): Promise<void> => {
    await main.eval(`(() => {
      const el = (${PANEL})?.querySelector(${JSON.stringify(selector)})
      if (!el) throw new Error(${JSON.stringify(`no ${what} in the export panel`)})
      el.click()
      return true
    })()`)
  }

  return {
    isOpen: () => main.eval<boolean>(`${PANEL} !== null`),
    shot,
    waitSettled: (timeoutMs) =>
      waitFor((s) => s.preview !== 'building', 'export preview settled', timeoutMs),
    waitReady: (timeoutMs) =>
      waitFor((s) => s.preview === 'ready', 'export preview ready', timeoutMs),
    choose: async (group, value) => {
      await clickIn(`[data-figure-option="${group}:${value}"]`, `option ${group}:${value}`)
      return waitFor(
        (s) => s.checked[group] === String(value) && s.preview !== 'building',
        `export option ${group}:${value} applied`
      )
    },
    previewSvg: () =>
      main.eval<string>(`(() => {
        const src = (${PANEL})?.querySelector('img')?.getAttribute('src') ?? ''
        return decodeURIComponent(src.replace(/^data:image\\/svg\\+xml;charset=utf-8,/, ''))
      })()`),
    download: () => clickIn('[data-figure-download]', 'download button'),
    copy: () => clickIn('[data-figure-copy]', 'copy button'),
    pressEscape: async () => {
      if (!focusEmulated) {
        await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
        focusEmulated = true
      }
      const key = {
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27
      }
      await main.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key })
      await main.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
    },
    mousedownOutside: async () => {
      await main.eval(`(() => {
        const target = document.querySelector('.conversation-scroller') ?? document.body
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
        return true
      })()`)
    },
    waitClosed: async (timeoutMs = 10_000) => {
      await until(() => main.eval<boolean>(`${PANEL} === null`), 'export panel closed', timeoutMs)
    },
    focus: () =>
      main.eval<string>(`(() => {
        const el = document.activeElement
        if (!el) return ''
        if (el.hasAttribute('data-figure-download')) return 'download'
        if (el.hasAttribute('data-figure-copy')) return 'copy'
        if (el.hasAttribute('data-figure-option')) return 'option:' + el.getAttribute('data-figure-option')
        if (el.hasAttribute('data-figure-export')) return 'export-button'
        return el.tagName.toLowerCase()
      })()`),
    storedPrefs: () =>
      main.eval<unknown>(`(() => {
        const raw = localStorage.getItem(${JSON.stringify(FIGURE_PREFS_KEY)})
        return raw ? JSON.parse(raw) : null
      })()`),
    resetPrefs: async () => {
      await main.eval(
        `(() => { localStorage.removeItem(${JSON.stringify(FIGURE_PREFS_KEY)}); return true })()`
      )
    }
  }
}

/** 笔记本里的一张图（atomic-editor 的 widget） */
export interface NotebookFigurePane {
  /** 等图画出来（放图那一格里有 <svg>） */
  waitFigure(timeoutMs?: number): Promise<void>
  /** 导出按钮在不在（画在外壳上，悬停才显形） */
  hasExport(): Promise<boolean>
  /** 导出按钮此刻的 computed opacity */
  exportOpacity(): Promise<number>
  /** 把这张图滚进视口，真鼠标（CDP）移到图的中间 */
  hover(): Promise<void>
  /** 真鼠标移开（到窗口左上角） */
  mouseAway(): Promise<void>
  /** 真鼠标点导出按钮（moved → pressed → released） */
  clickExport(): Promise<void>
  /** 图还画着（没被换成源码） */
  stillRendered(): Promise<boolean>
  /** CM6 主选区的 head */
  selectionHead(): Promise<number>
  /** 放图那一格里根 <svg> 的 id */
  onScreenId(): Promise<string>
  /** 放图那一格往外每一层的 computed background-color（从里到外，含这一格自己） */
  surfaceStack(): Promise<string[]>
  /** 屏幕上那张图里每个 data-k 元素的计算样式 */
  svgFacts(): Promise<Record<string, OnScreenPaint>>
  /**
   * mermaid（pele）图在屏幕上的颜色：第一个节点形状（`.pele-node` 里 fill 不是 none 的那个）与
   * 第一个边标签衬底（`.pele-edge-label rect`）的 computed fill；没有 = ''
   */
  peleColors(): Promise<{ nodeFill: string; edgeLabelFill: string }>
  /** 焦点进编辑器、光标放到这个围栏的起点（围栏于是揭示成源码） */
  placeCaretInFence(): Promise<void>
}

/**
 * `which`：第几张（按文档顺序数**此刻画着的**那几张 —— 一张被揭示成源码之后，后面的序号会前移），
 * 或图根 `<svg>` 的 aria-label（```svg 用这个认最稳：揭示与否都不串）。
 */
export function notebookFigurePane(
  main: CdpClient,
  kind: 'svg' | 'mermaid',
  which: number | string = 0
): NotebookFigurePane {
  const CELL_SEL = kind === 'svg' ? '.cm-atomic-svg-figure' : '.cm-atomic-mermaid-diagram'
  const WRAPS = `[...document.querySelectorAll(${JSON.stringify(
    kind === 'svg' ? '.cm-atomic-svg' : '.cm-atomic-mermaid'
  )})]`
  const WRAP =
    typeof which === 'number'
      ? `(${WRAPS}[${which}] ?? null)`
      : `(${WRAPS}.find((w) => w.querySelector(${JSON.stringify(`${CELL_SEL} > svg`)})?.getAttribute('aria-label') === ${JSON.stringify(which)}) ?? null)`
  const index = JSON.stringify(which)
  const CELL = `(${WRAP})?.querySelector(${JSON.stringify(CELL_SEL)})`
  const SVG = `(${CELL})?.querySelector(':scope > svg')`
  const BTN = `(${WRAP})?.querySelector('.cm-atomic-figure-export')`
  // CM6 视图：内部字段（与 markdownWindowPane 的 CM_VIEW 同一条）
  const CM_VIEW = `(document.querySelector('.cm-content')?.cmTile?.root?.view ?? null)`
  const TWO_FRAMES = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`
  let focusEmulated = false

  const mouse = async (
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
    x: number,
    y: number
  ): Promise<void> => {
    await main.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
    })
  }

  /** 元素滚进视口后的中心点 */
  const centerOf = (expr: string, what: string): Promise<{ x: number; y: number }> =>
    main.eval<{ x: number; y: number }>(`(async () => {
      const el = ${expr}
      if (!el) throw new Error(${JSON.stringify(`no ${what}`)})
      el.scrollIntoView({ block: 'center' })
      await ${TWO_FRAMES}
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)

  return {
    waitFigure: async (timeoutMs = 25_000) => {
      await until(
        () => main.eval<boolean>(`!!(${SVG})`),
        `notebook ${kind} figure #${index} rendered`,
        timeoutMs
      )
    },
    hasExport: () => main.eval<boolean>(`!!(${BTN})`),
    exportOpacity: () =>
      main.eval<number>(`(() => {
        const btn = ${BTN}
        return btn ? Number(getComputedStyle(btn).opacity) : -1
      })()`),
    hover: async () => {
      const c = await centerOf(CELL, `notebook ${kind} figure #${index}`)
      await mouse('mouseMoved', c.x, c.y)
    },
    mouseAway: async () => {
      await mouse('mouseMoved', 2, 2)
    },
    clickExport: async () => {
      if (!focusEmulated) {
        await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
        focusEmulated = true
      }
      const c = await centerOf(BTN, `export button on notebook ${kind} figure #${index}`)
      await mouse('mouseMoved', c.x, c.y)
      await mouse('mousePressed', c.x, c.y)
      await mouse('mouseReleased', c.x, c.y)
    },
    stillRendered: () => main.eval<boolean>(`!!(${SVG})`),
    selectionHead: () =>
      main.eval<number>(`(() => {
        const view = ${CM_VIEW}
        if (!view) throw new Error('no editor view')
        return view.state.selection.main.head
      })()`),
    onScreenId: () => main.eval<string>(`(${SVG})?.getAttribute('id') ?? ''`),
    surfaceStack: () =>
      main.eval<string[]>(`(() => {
        const cell = ${CELL}
        if (!cell) throw new Error('no notebook ${kind} figure')
        const out = []
        for (let el = cell; el; el = el.parentElement) out.push(getComputedStyle(el).backgroundColor)
        return out
      })()`),
    svgFacts: () =>
      main.eval<Record<string, OnScreenPaint>>(`(() => {
        const svg = ${SVG}
        if (!svg) throw new Error('no notebook ${kind} figure on screen')
        const out = {}
        for (const el of svg.querySelectorAll('[data-k]')) {
          const cs = getComputedStyle(el)
          out[el.getAttribute('data-k')] = {
            fill: cs.fill,
            fillOpacity: cs.fillOpacity,
            stroke: cs.stroke,
            strokeOpacity: cs.strokeOpacity,
            stopColor: cs.stopColor,
            stopOpacity: cs.stopOpacity,
            opacity: cs.opacity
          }
        }
        return out
      })()`),
    peleColors: () =>
      main.eval<{ nodeFill: string; edgeLabelFill: string }>(`(() => {
        const svg = ${SVG}
        if (!svg) throw new Error('no notebook ${kind} figure on screen')
        const shape = [
          ...svg.querySelectorAll(
            '.pele-node rect, .pele-node path, .pele-node polygon, .pele-node circle'
          )
        ].find((el) => {
          const fill = getComputedStyle(el).fill
          return !!fill && fill !== 'none'
        })
        const edgeBg = svg.querySelector('.pele-edge-label rect')
        return {
          nodeFill: shape ? getComputedStyle(shape).fill : '',
          edgeLabelFill: edgeBg ? getComputedStyle(edgeBg).fill : ''
        }
      })()`),
    placeCaretInFence: async () => {
      if (!focusEmulated) {
        await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
        focusEmulated = true
      }
      await main.eval(`(async () => {
        const view = ${CM_VIEW}
        const wrap = ${WRAP}
        if (!view || !wrap) throw new Error('no editor view / figure widget')
        const pos = view.posAtDOM(wrap)
        view.focus()
        view.dispatch({ selection: { anchor: pos } })
        await ${TWO_FRAMES}
        return true
      })()`)
    }
  }
}

// ─── 文件预览窗口（#file-preview）─────────────────────────────────────────────

/**
 * 文件预览窗口里的图片快照（FilePreview 的 image kind：data: URL，path 取自 alt）。
 * `client` 是 `app.connectFilePreviewWindow(...)` 连上的那个窗口。
 */
export function filePreviewWindowImages(client: CdpClient): Promise<ToolImageShot[]> {
  return client.eval<ToolImageShot[]>(
    `[...document.querySelectorAll('[data-file-preview-window] img')].map((i) => ({
      src: (i.getAttribute('src') || '').slice(0, 120),
      path: i.getAttribute('alt') || '',
      naturalWidth: i.naturalWidth,
      naturalHeight: i.naturalHeight,
      complete: i.complete
    }))`
  )
}

/** 文件预览窗口的整体快照（`client` 同上） */
export interface FilePreviewWindowShot {
  /** 窗口根 `[data-file-preview-window]` 已挂上 */
  mounted: boolean
  /** 窗口根的全文（文本预览的正文、来源横幅的文案与路径都在里面） */
  text: string
}

export function filePreviewWindowShot(client: CdpClient): Promise<FilePreviewWindowShot> {
  return client.eval<FilePreviewWindowShot>(`(() => {
    const root = document.querySelector('[data-file-preview-window]')
    return { mounted: !!root, text: root?.textContent ?? '' }
  })()`)
}

/** 「这个文件打不开」的轻提示（`[data-file-open-notice=<reason>]`，挂在 body 上）；没有 → null */
export function fileOpenNotice(
  client: CdpClient
): Promise<{ reason: string; text: string } | null> {
  return client.eval<{ reason: string; text: string } | null>(`(() => {
    const el = document.querySelector('[data-file-open-notice]')
    return el ? { reason: el.getAttribute('data-file-open-notice') ?? '', text: el.textContent ?? '' } : null
  })()`)
}

// ─── 会话面板工具栏（SessionToolbar：`[data-session-tool=<tool>]`）────────────────

/** 主窗顶栏会话工具按钮的 tool 键（DOM 序；Files / 后台任务 …） */
export function sessionToolKeys(main: CdpClient): Promise<string[]> {
  return main.eval<string[]>(
    `[...document.querySelectorAll('[data-session-tool]')].map((b) => b.getAttribute('data-session-tool') ?? '')`
  )
}

// ─── 会话面板 · Files 页（FilesPanel 的文件树：@pierre/trees，行在 shadow DOM 里）──────────────
//
// 锚点：工具栏按钮 `[data-session-tool="files"]`；面板 `[data-session-panel]`；树的行是 pierre 的
// `button[data-type="item"][data-item-path=<树内相对路径>]`（目录带尾斜杠），名字那一格 `[data-item-section="content"]`。
// 条目右键菜单是原生的（桌面）：经 bootstrap.cjs 的 `contextMenu:popup` 桩，钉选 / 读项同侧栏（armMenu / lastMenuItems）。

export interface FilesPanelPane {
  /** 打开当前会话面板的 Files 页（点工具栏的 files 按钮），等文件树里有行 */
  open(timeoutMs?: number): Promise<void>
  /** 文件树一行（目录写不写尾斜杠都认）的高与名字那一格的计算字号；不在 → null */
  rowShot(path: string): Promise<{ height: number; fontSize: string | null } | null>
  /**
   * 真右键文件树的一行（CDP `Input.dispatchMouseEvent`：挪过去、按下、松开右键）—— 先等它在屏、中心点没被盖住
   * 且不再挪动
   */
  rightClick(path: string): Promise<void>
  /** 钉下一次（桩）菜单要选的项（null = 取消），清掉上一次记下的项 */
  armMenu(pick: string | null): Promise<void>
  /** 桩记下的最近一次菜单项（原样，含分隔符）；弹出是异步的，等它到 */
  lastMenuItems(): Promise<MenuItemShot[]>
}

export function filesPanelPane(main: CdpClient): FilesPanelPane {
  const TOOL = `document.querySelector('[data-session-tool="files"]')`
  const CARD = `document.querySelector('[data-session-panel]')`
  const ROW = (path: string): string => FILES_TREE_ROW(CARD, path)

  const centreOf = async (path: string): Promise<{ x: number; y: number }> => {
    let prev = ''
    return until(async () => {
      const p = await main.eval<{ x: number; y: number; hit: boolean } | null>(`(() => {
        const el = ${ROW(path)}
        if (!el) return null
        el.scrollIntoView({ block: 'center', inline: 'nearest' })
        const r = el.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return null
        const x = r.left + r.width / 2
        const y = r.top + r.height / 2
        const root = el.getRootNode()
        const at = (typeof root.elementFromPoint === 'function' ? root : document).elementFromPoint(x, y)
        return { x, y, hit: !!at && (at === el || el.contains(at)) }
      })()`)
      if (!p || !p.hit) {
        prev = ''
        return null
      }
      const key = `${p.x},${p.y}`
      if (key !== prev) {
        prev = key
        return null
      }
      return { x: p.x, y: p.y }
    }, `files tree row ${path} on screen, uncovered and settled`)
  }

  return {
    open: async (timeoutMs = 15_000) => {
      await until(() => main.eval<boolean>(`!!${TOOL}`), 'files toolbar button', timeoutMs)
      await main.eval(`(() => {
        const btn = ${TOOL}
        // 已经在 Files 页（按钮是激活态）就别再点：再点一次开着的标签是收起面板
        if (btn && !btn.hasAttribute('data-active')) btn.click()
        return true
      })()`)
      await until(
        () =>
          main.eval<boolean>(`(() => {
            const card = ${CARD}
            if (!card) return false
            let any = false
            const walk = (root) => {
              for (const el of root.querySelectorAll('*')) {
                if (any) return
                if (el.getAttribute('data-type') === 'item' && el.hasAttribute('data-item-path')) any = true
                if (el.shadowRoot) walk(el.shadowRoot)
              }
            }
            walk(card)
            return any
          })()`),
        'files tree rows in the session panel',
        timeoutMs
      )
    },
    rowShot: (path) =>
      main.eval<{ height: number; fontSize: string | null } | null>(`(() => {
        const row = ${ROW(path)}
        if (!row) return null
        const label = row.querySelector('[data-item-section="content"]')
        return {
          height: row.getBoundingClientRect().height,
          fontSize: label ? getComputedStyle(label).fontSize : null
        }
      })()`),
    rightClick: async (path) => {
      const { x, y } = await centreOf(path)
      await main.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await main.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'right',
        buttons: 2,
        clickCount: 1
      })
      await main.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'right',
        buttons: 0,
        clickCount: 1
      })
    },
    armMenu: async (pick) => {
      await armMenu(main, pick)
    },
    lastMenuItems: () => lastMenuItems(main)
  }
}

// ─── 会话面板 · 产物页（ArtifactsPanel）────────────────────────────────────────
//
// 锚点：工具栏按钮 `[data-session-tool="artifacts"]`（本会话或子会话有产物时才有）；页根 `[data-artifacts-panel]`；
// 每一行 `[data-artifact-row=<文件名>]` + `[data-artifact-expanded=true|false]`。行根节点的第一个子节点是可点的
// 那一行（标题 / 「名字 · v3 · 时刻」两行文字在其中的 `.min-w-0` 里），展开时第二个子节点是预览；
// 预览里的图是一个**不带** `.lucide` 的 `<svg>`（行首图标、导出按钮的图标都是 lucide 的）。

/** 产物页的一行 */
export interface ArtifactRowShot {
  /** 文件名（`data-artifact-row`） */
  name: string
  /** 第一行：标题 */
  title: string
  /** 第二行：「名字 · v3 · 时刻」（时刻随界面语言变） */
  meta: string
  expanded: boolean
  /** 展开的预览里那张图（内联 svg）：aria-label 与其中 `<rect>` 的个数；没展开或不是图 → null */
  previewSvg: { ariaLabel: string | null; rects: number } | null
}

export interface ArtifactsPanelPane {
  /** 打开当前会话面板的产物页（等工具栏出现 artifacts 按钮再点；已在产物页就不动） */
  open(timeoutMs?: number): Promise<void>
  /** 产物页里画出来的行（按显示次序，跨组） */
  rows(): Promise<ArtifactRowShot[]>
  /** 展开某一行（已展开就不动），等它的预览出现 */
  expand(name: string, timeoutMs?: number): Promise<void>
  /** 工具栏按钮簇与面板合起来的矩形（截图用）；面板没开 → null */
  shotRect(): Promise<{ x: number; y: number; width: number; height: number } | null>
  /** 产物页此刻看得见（面板展开、停在产物页） */
  shown(): Promise<boolean>
  /** 收起会话面板（再点一次工具栏里开着的那个标签；本来就收着就不动），等它卸下 */
  close(timeoutMs?: number): Promise<void>
}

export function artifactsPanelPane(main: CdpClient): ArtifactsPanelPane {
  const SHOWN = `(() => {
    const pane = document.querySelector('[data-artifacts-panel]')?.parentElement
    return !!pane && pane.style.visibility !== 'hidden'
  })()`
  const TOOL = `document.querySelector('[data-session-tool="artifacts"]')`
  const ROW = (name: string): string =>
    `document.querySelector(${JSON.stringify(`[data-artifacts-panel] [data-artifact-row=${JSON.stringify(name)}]`)})`
  return {
    open: async (timeoutMs = 15_000) => {
      await until(() => main.eval<boolean>(`!!${TOOL}`), 'artifacts toolbar button', timeoutMs)
      await main.eval(`(() => {
        const btn = ${TOOL}
        // 已经在产物页（按钮是激活态）就别再点：再点一次开着的标签是收起面板
        if (btn && !btn.hasAttribute('data-active')) btn.click()
        return true
      })()`)
      await until(
        () =>
          main.eval<boolean>(`(() => {
            const pane = document.querySelector('[data-artifacts-panel]')?.parentElement
            return !!pane && pane.style.visibility !== 'hidden' && !!pane.querySelector('[data-artifact-row]')
          })()`),
        'artifacts panel rows',
        timeoutMs
      )
    },
    rows: () =>
      main.eval<ArtifactRowShot[]>(
        `[...document.querySelectorAll('[data-artifacts-panel] [data-artifact-row]')].map((r) => {
          const lines = r.firstElementChild?.querySelector('.min-w-0')?.children ?? []
          const preview = r.children[1]
          const svg = preview?.querySelector('svg:not(.lucide)') ?? null
          return {
            name: r.getAttribute('data-artifact-row') ?? '',
            title: (lines[0]?.textContent ?? '').trim(),
            meta: (lines[1]?.textContent ?? '').trim(),
            expanded: r.getAttribute('data-artifact-expanded') === 'true',
            previewSvg: svg
              ? { ariaLabel: svg.getAttribute('aria-label'), rects: svg.querySelectorAll('rect').length }
              : null
          }
        })`
      ),
    expand: async (name, timeoutMs = 15_000) => {
      await until(() => main.eval<boolean>(`!!${ROW(name)}`), `artifact row ${name}`, timeoutMs)
      await main.eval(`(() => {
        const row = ${ROW(name)}
        if (row.getAttribute('data-artifact-expanded') !== 'true') row.firstElementChild.click()
        return true
      })()`)
      await until(
        () =>
          main.eval<boolean>(
            `${ROW(name)}?.getAttribute('data-artifact-expanded') === 'true' && !!${ROW(name)}?.children[1]`
          ),
        `artifact row ${name} expanded`,
        timeoutMs
      )
    },
    shotRect: () =>
      main.eval<{ x: number; y: number; width: number; height: number } | null>(`(() => {
        const card = document.querySelector('[data-session-panel]')
        const tools = document.querySelector('[data-session-tool]')?.parentElement
        if (!card || !tools) return null
        const a = card.getBoundingClientRect()
        const b = tools.getBoundingClientRect()
        const x = Math.min(a.left, b.left) - 8
        const y = Math.min(a.top, b.top) - 8
        const right = Math.max(a.right, b.right) + 8
        const bottom = Math.max(a.bottom, b.bottom) + 8
        return { x: Math.max(0, x), y: Math.max(0, y), width: right - Math.max(0, x), height: bottom - Math.max(0, y) }
      })()`),
    shown: () => main.eval<boolean>(SHOWN),
    close: async (timeoutMs = 10_000) => {
      // 面板没有自己的收起按钮：再点一次工具栏里开着的那个标签（`data-active`）就是收起
      await main.eval(`(() => {
        document.querySelector('[data-session-tool][data-active]')?.click()
        return true
      })()`)
      await until(
        () => main.eval<boolean>(`!document.querySelector('[data-session-panel]')`),
        'session panel closed',
        timeoutMs
      )
    }
  }
}

// ─── 对话里的 ```artifact 引用块（CodeBlock 的 ArtifactPreview，按回复钉版本）────────────────────
//
// 锚点：一张助手卡的根节点 `[data-msg-id=<末条消息 id>]`（终答所在那条）；卡里终答正文 `.markdown-body`
// 里的图是**不带** `.lucide` 的 `<svg>`；标题栏上的版本标记 `[data-artifact-newer]`（按钮「已有新版」）/
// `[data-artifact-unpinned]`（「当前版本」）。引用块本身没有锚点 —— 这里按「一张卡一处引用」读。

/** 一张助手卡里的引用块 */
export interface ArtifactRefShot {
  /** 卡在 DOM 里（Virtuoso 没把它卸掉） */
  present: boolean
  /** 正文里的内联图（aria-label 与 `<rect>` 个数），按出现顺序 */
  svgs: Array<{ ariaLabel: string | null; rects: number }>
  /** 「已有新版」按钮的文字；没有 → null */
  newer: string | null
  /** 「当前版本」的文字；没有 → null */
  unpinned: string | null
}

export interface ArtifactRefsPane {
  /** 某张助手卡（按消息 id）里的引用块 */
  inMessage(msgId: string): Promise<ArtifactRefShot>
  /** 点那张卡里的「已有新版」；没有这个按钮 → false */
  clickNewer(msgId: string): Promise<boolean>
  /**
   * 把那张卡里的引用块滚到对话区顶上（截图用；只动 `.conversation-scroller` 自己的滚动，不用 scrollIntoView
   * —— 那会连带推动窗口布局）。卡或图不在 DOM 里 → false
   */
  scrollTo(msgId: string): Promise<boolean>
}

export function artifactRefsPane(main: CdpClient): ArtifactRefsPane {
  const CARD = (msgId: string): string =>
    `document.querySelector(${JSON.stringify(`[data-msg-id=${JSON.stringify(msgId)}]`)})`
  return {
    inMessage: (msgId) =>
      main.eval<ArtifactRefShot>(`(() => {
        const card = ${CARD(msgId)}
        if (!card) return { present: false, svgs: [], newer: null, unpinned: null }
        const svgs = [...card.querySelectorAll('.markdown-body svg:not(.lucide)')].map((s) => ({
          ariaLabel: s.getAttribute('aria-label'),
          rects: s.querySelectorAll('rect').length
        }))
        const newer = card.querySelector('[data-artifact-newer]')
        const unpinned = card.querySelector('[data-artifact-unpinned]')
        return {
          present: true,
          svgs,
          newer: newer ? (newer.textContent ?? '').trim() : null,
          unpinned: unpinned ? (unpinned.textContent ?? '').trim() : null
        }
      })()`),
    clickNewer: (msgId) =>
      main.eval<boolean>(`(() => {
        const btn = ${CARD(msgId)}?.querySelector('[data-artifact-newer]')
        if (!btn) return false
        btn.click()
        return true
      })()`),
    scrollTo: (msgId) =>
      main.eval<boolean>(`(() => {
        const scroller = document.querySelector('.conversation-scroller')
        const svg = ${CARD(msgId)}?.querySelector('.markdown-body svg:not(.lucide)')
        if (!scroller || !svg) return false
        // 一轮落定后对话区「贴底跟随」：先像用户滚了一下轮子那样解除，不然下一帧又被贴回底部
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        // 引用块是图外面那层外壳（图 + 说明行）；认不出就按图本身
        const block = svg.closest('[data-figure-block]') ?? svg
        scroller.scrollTop +=
          block.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8
        return true
      })()`)
  }
}

// ─── 浏览器里的 web 客户端（server mode phase C）────────────────────────────────

/** web 客户端页面的宿主浮层（`client` = 那个浏览器页面的 CDP 客户端） */
export interface WebClientPane {
  /** 连接横幅的状态（`data-web-connection`：connecting / reconnecting）；没有横幅（连着）→ null */
  connectionBanner(): Promise<string | null>
  /** 连接横幅的文字（随界面语言变）；没有横幅 → null */
  connectionBannerText(): Promise<string | null>
  /** 桌面专属提示（`data-web-notice` = 被拒的通道）；不在屏 → null */
  desktopOnlyNotice(): Promise<string | null>
  /**
   * 服务端路径卡片（phase D：「在文件管理器中打开 / 显示」在浏览器里的样子；`data-web-path-notice` = 被换掉的通道，
   * `data-web-path` = 路径，`text` = 卡片里显示的路径文字）；不在屏 → null
   */
  pathNotice(): Promise<{ channel: string; path: string; text: string } | null>
  /** 关掉服务端路径卡片（没有卡片 → false） */
  closePathNotice(): Promise<boolean>

  // ── 目录浏览器（phase D：浏览器里代替原生的「选择文件夹」框，`[data-web-directory-picker]`）──
  /** 目录浏览器此刻的样子；没开着 → null */
  picker(): Promise<WebDirectoryPickerShot | null>
  /** 等目录浏览器开着、不在加载、且满足 `pred`（缺省：只要开着），回那一刻的样子 */
  waitPicker(
    pred?: (shot: WebDirectoryPickerShot) => boolean,
    what?: string,
    timeoutMs?: number
  ): Promise<WebDirectoryPickerShot>
  /** 往路径输入框里填字（native value setter + input 事件，走 React 的 onChange）；不提交 */
  pickerTypePath(text: string): Promise<void>
  /** 点「Go」（提交路径输入框的表单） */
  pickerGo(): Promise<void>
  /** 点列表里名为 `name` 的子目录（进入它）；没有这一行 → false */
  pickerOpenEntry(name: string): Promise<boolean>
  /** 点「上一层」 */
  pickerUp(): Promise<void>
  /** 点「显示隐藏目录」的勾 */
  pickerToggleHidden(): Promise<void>
  /** 点「选择这个文件夹」 */
  pickerChoose(): Promise<void>
  /** 点「取消」 */
  pickerCancel(): Promise<void>
  /** 在窗口上按一次 Esc（目录浏览器的取消键） */
  pickerEscape(): Promise<void>

  // ── DOM 右键菜单（浏览器里没有原生菜单：ContextMenuProvider 自带的弹层，`[role="menu"]`）──
  /** 开着的 DOM 菜单的项（DOM 序；分隔符不算）；没开着 → null */
  domMenu(): Promise<Array<{ label: string; disabled: boolean }> | null>
  /** 点开着的 DOM 菜单里文字为 `label` 的那一项；菜单没开 / 没有这一项 → 抛（带上此刻有的项） */
  pickDomMenu(label: string): Promise<void>
}

/** web 客户端目录浏览器（WebDirectoryPicker）的一个快照 */
export interface WebDirectoryPickerShot {
  /** 路径输入框的值（`data-web-dir-path`；列表一回来就换成实际列的目录） */
  path: string
  /** 列出的子目录名（`data-web-dir-entry`，DOM 序） */
  entries: string[]
  /** 错误行（`data-web-dir-error` 的值：`ENOENT` … / `request`）；没有 → null */
  error: string | null
  /** 「选择这个文件夹」禁用 */
  chooseDisabled: boolean
  /** 「上一层」禁用 */
  upDisabled: boolean
  /** 「显示隐藏目录」勾着 */
  showHidden: boolean
  /** 正在加载（转圈，或列表压淡） */
  loading: boolean
  /** role=dialog / aria-modal=true（无障碍的模态声明） */
  modal: boolean
}

export function webClientPane(client: CdpClient): WebClientPane {
  const PICKER = '[data-web-directory-picker]'
  const picker = (): Promise<WebDirectoryPickerShot | null> =>
    client.eval<WebDirectoryPickerShot | null>(`(() => {
      const root = document.querySelector('${PICKER}')
      if (!root) return null
      const choose = root.querySelector('[data-web-dir-choose]')
      const up = root.querySelector('[data-web-dir-up]')
      return {
        path: root.querySelector('[data-web-dir-path]')?.value ?? '',
        entries: [...root.querySelectorAll('[data-web-dir-entry]')].map(
          (b) => b.getAttribute('data-web-dir-entry') ?? ''
        ),
        error: root.querySelector('[data-web-dir-error]')?.getAttribute('data-web-dir-error') ?? null,
        chooseDisabled: !choose || choose.disabled === true,
        upDisabled: !up || up.disabled === true,
        showHidden: root.querySelector('[data-web-dir-hidden]')?.checked === true,
        loading: !!root.querySelector('.animate-spin, ul.opacity-60'),
        modal: root.getAttribute('role') === 'dialog' && root.getAttribute('aria-modal') === 'true'
      }
    })()`)
  /** 点目录浏览器里的一颗按钮（按它的 data 锚点）；没有 → 抛 */
  const clickIn = async (anchor: string): Promise<void> => {
    const ok = await client.eval<boolean>(`(() => {
      const el = document.querySelector('${PICKER} ${anchor}')
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`web directory picker: ${anchor} not found`)
  }
  return {
    connectionBanner: () =>
      client.eval<string | null>(
        `document.querySelector('[data-web-connection]')?.getAttribute('data-web-connection') ?? null`
      ),
    connectionBannerText: () =>
      client.eval<string | null>(
        `document.querySelector('[data-web-connection]')?.textContent?.trim() ?? null`
      ),
    desktopOnlyNotice: () =>
      client.eval<string | null>(
        `document.querySelector('[data-web-notice]')?.getAttribute('data-web-notice') ?? null`
      ),
    pathNotice: () =>
      client.eval<{ channel: string; path: string; text: string } | null>(`(() => {
        const el = document.querySelector('[data-web-path-notice]')
        if (!el) return null
        return {
          channel: el.getAttribute('data-web-path-notice') ?? '',
          path: el.getAttribute('data-web-path') ?? '',
          text: (el.querySelector('[data-web-path-text]')?.textContent ?? '').trim()
        }
      })()`),
    closePathNotice: () =>
      client.eval<boolean>(`(() => {
        const button = document.querySelector('[data-web-path-notice] [data-web-path-close]')
        if (!button) return false
        button.click()
        return true
      })()`),
    picker,
    waitPicker: (pred = () => true, what = 'web directory picker', timeoutMs) =>
      until(
        async () => {
          const shot = await picker()
          return shot && !shot.loading && pred(shot) ? shot : null
        },
        what,
        timeoutMs
      ),
    pickerTypePath: async (text) => {
      const typed = await client.eval<boolean>(`(() => {
        const input = document.querySelector('${PICKER} [data-web-dir-path]')
        if (!input) return false
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(text)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      if (!typed) throw new Error('web directory picker: path input not found')
    },
    pickerGo: () => clickIn('[data-web-dir-go]'),
    pickerOpenEntry: (name) =>
      client.eval<boolean>(`(() => {
        const row = [...document.querySelectorAll('${PICKER} [data-web-dir-entry]')].find(
          (b) => b.getAttribute('data-web-dir-entry') === ${JSON.stringify(name)}
        )
        if (!row) return false
        row.click()
        return true
      })()`),
    pickerUp: () => clickIn('[data-web-dir-up]'),
    pickerToggleHidden: () => clickIn('[data-web-dir-hidden]'),
    pickerChoose: () => clickIn('[data-web-dir-choose]'),
    pickerCancel: () => clickIn('[data-web-dir-cancel]'),
    pickerEscape: async () => {
      await client.eval(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
      )
    },
    domMenu: () =>
      client.eval<Array<{ label: string; disabled: boolean }> | null>(`(() => {
        const menu = document.querySelector('[role="menu"]')
        if (!menu) return null
        return [...menu.querySelectorAll('[role="menuitem"]')].map((b) => ({
          label: (b.textContent ?? '').trim(),
          disabled: b.disabled === true
        }))
      })()`),
    pickDomMenu: async (label) => {
      const result = await client.eval<{ ok: boolean; labels: string[] }>(`(() => {
        const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
        const item = items.find((b) => (b.textContent ?? '').trim() === ${JSON.stringify(label)})
        if (!item) return { ok: false, labels: items.map((b) => (b.textContent ?? '').trim()) }
        item.click()
        return { ok: true, labels: [] }
      })()`)
      if (!result.ok) {
        throw new Error(
          `DOM menu item ${JSON.stringify(label)} not on screen (got: ${result.labels.join(', ') || '-'})`
        )
      }
    }
  }
}

/** 设置 → 网络访问一节（NetworkAccessSettings）的快照 */
export interface NetworkSettingsShot {
  /** 这一节在屏 */
  present: boolean
  /** 开关（`data-network-toggle`：on / off） */
  toggle: string | null
  /** 开关的按钮禁用着（没有这个按钮 → null；无头运行时锁住） */
  toggleDisabled: boolean | null
  /** 端口输入框禁用着（没有 → null；无头运行时锁住） */
  portDisabled: boolean | null
  /**
   * 准入策略的引导（`data-network-admission`：builtin / override / disabled；网络访问开着时才有）—— 谁能连由
   * network-admission 定，引导按它此刻的状态说话；没有 → null
   */
  admission: string | null
  /** 引导那句话的文字；没有引导 → null */
  admissionText: string | null
  /** 「让 agent 帮我设置 / 调整」按钮（`data-network-policy-chat`）的文字；没有 → null */
  policyChat: string | null
  /** 「复制提示词」（`data-network-policy-copy`）在屏 */
  policyCopy: boolean
  /** 无头运行的说明（`data-network-headless`）；没有 → null */
  headlessNote: string | null
  /** 无头运行时端口下的说明（`data-network-headless-port`）；没有 → null */
  headlessPortNote: string | null
  /** 风险说明（`data-network-risk`）的文字 */
  risk: string
  /** 风险说明此刻真的看得见（有尺寸，不是收在气泡里） */
  riskVisible: boolean
  /** 列出的地址（`data-network-address`） */
  addresses: string[]
  /** 连着的客户端行（`data-network-client` = 客户端 id） */
  clients: string[]
  /** 那些客户端行的标题文字（= 对端地址），与 `clients` 同序 */
  clientTitles: string[]
  /** 客户端行里的设备 ID（`data-network-client-device` = 完整的设备 ID；没有设备 ID 的行不出现），DOM 序 */
  clientDevices: string[]
  /**
   * 「最近拒绝」的行（`data-network-denial` = 点位，文字 = 摘要，`data-network-denial-scope` = scope；没有 scope 的
   * socket 行为空串），DOM 序（新 → 旧）
   */
  denials: Array<{ stage: string; summary: string; scope: string }>
  /** 监听失败那一行（`data-network-error`）的文字；没有 → null */
  error: string | null
}

export interface NetworkSettingsPane {
  shot(): Promise<NetworkSettingsShot>
  /** 点开关 */
  clickToggle(): Promise<void>
  /**
   * 在端口输入框里填 `text` 并提交（输入框的 onBlur 才提交：native value setter + input 事件，再补一个冒泡的
   * focusout —— 窗口没有 OS 焦点时 blur() 可能什么都不派发，而 React 的 onBlur 听的是 focusout）
   */
  commitPort(text: string): Promise<void>
  /**
   * 点引导里的「让 agent 帮我设置 / 调整」（`data-network-policy-chat`）：新建会话、勾上 shuvix 知识库，把提示词
   * 交给主窗口的输入框。按钮不在（网络访问关着）或禁用着（上一次还没走完）→ 抛
   */
  clickPolicyChat(): Promise<void>
}

export function networkSettingsPane(settings: CdpClient): NetworkSettingsPane {
  return {
    shot: () =>
      settings.eval<NetworkSettingsShot>(`(() => {
        const root = document.querySelector('[data-network-settings]')
        const risk = root?.querySelector('[data-network-risk]')
        const rect = risk?.getBoundingClientRect()
        const text = (sel) => {
          const el = root?.querySelector(sel)
          return el ? (el.textContent ?? '').trim() : null
        }
        const disabled = (sel) => {
          const el = root?.querySelector(sel)
          return el ? el.disabled === true : null
        }
        const guide = root?.querySelector('[data-network-admission]')
        return {
          present: !!root,
          toggle: root?.querySelector('[data-network-toggle]')?.getAttribute('data-network-toggle') ?? null,
          toggleDisabled: disabled('[data-network-toggle] button'),
          portDisabled: disabled('[data-network-port] input'),
          admission: guide?.getAttribute('data-network-admission') ?? null,
          admissionText: guide ? (guide.querySelector('span.select-text')?.textContent ?? '').trim() : null,
          policyChat: text('[data-network-policy-chat]'),
          policyCopy: !!root?.querySelector('[data-network-policy-copy]'),
          headlessNote: text('[data-network-headless]'),
          headlessPortNote: text('[data-network-headless-port]'),
          risk: (risk?.textContent ?? '').trim(),
          riskVisible: !!rect && rect.width > 0 && rect.height > 0,
          addresses: [...(root?.querySelectorAll('[data-network-address]') ?? [])].map(
            (e) => e.getAttribute('data-network-address') ?? ''
          ),
          clients: [...(root?.querySelectorAll('[data-network-client]') ?? [])].map(
            (e) => e.getAttribute('data-network-client') ?? ''
          ),
          clientTitles: [...(root?.querySelectorAll('[data-network-client]') ?? [])].map(
            (e) => (e.textContent ?? '').trim()
          ),
          clientDevices: [...(root?.querySelectorAll('[data-network-client-device]') ?? [])].map(
            (e) => e.getAttribute('data-network-client-device') ?? ''
          ),
          denials: [...(root?.querySelectorAll('[data-network-denial]') ?? [])].map((e) => {
            const scope = e.querySelector('[data-network-denial-scope]')
            const text = (e.textContent ?? '').trim()
            const tail = scope?.textContent ?? ''
            return {
              stage: e.getAttribute('data-network-denial') ?? '',
              summary: (tail && text.endsWith(tail.trim()) ? text.slice(0, text.length - tail.trim().length) : text).trim(),
              scope: scope?.getAttribute('data-network-denial-scope') ?? ''
            }
          }),
          error: root?.querySelector('[data-network-error]')?.textContent?.trim() ?? null
        }
      })()`),
    clickToggle: async () => {
      const ok = await settings.eval<boolean>(`(() => {
        const button = document.querySelector('[data-network-toggle] button')
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!ok) throw new Error('network access toggle not found')
    },
    commitPort: async (text) => {
      // 输入框在状态拉到之前、以及上一次改动（开关 / 端口）还在等主进程回话时是禁用的 —— 机器忙时这一段
      // 会拖长，等它可用再输入（最多 10 秒），别把「还没好」当成「找不到」
      const deadline = Date.now() + 10_000
      let typed = false
      while (!typed) {
        typed = await settings.eval<boolean>(`(() => {
          const input = document.querySelector('[data-network-port] input')
          if (!input || input.disabled) return false
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(input, ${JSON.stringify(text)})
          input.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
        if (typed) break
        if (Date.now() > deadline) throw new Error('network port input not found (or disabled)')
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      // 分两次 eval：草稿的 setState 先落定、重渲染完，onBlur 读到的才是新草稿
      await settings.eval(`(() => {
        const input = document.querySelector('[data-network-port] input')
        input?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      })()`)
    },
    clickPolicyChat: async () => {
      const state = await settings.eval<string>(`(() => {
        const button = document.querySelector('[data-network-policy-chat]')
        if (!button) return 'missing'
        if (button.disabled) return 'disabled'
        button.click()
        return 'clicked'
      })()`)
      if (state !== 'clicked') throw new Error(`network policy chat button ${state}`)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Widget 面板（WidgetPanel）：卡片列表与面板里开着的应用。
//
// 锚点全是产品侧的纯标记，不认文案：
//   - 面板根 `[data-widget-panel]`；卡片列表 `[data-widget-list]`（应用在前台时 visibility: hidden）；
//   - 卡片 `[data-widget-card=<widget id>]`（DOM 序 = 列表顺序；运行中多一个 `data-running`），卡片右上角的悬浮按钮
//     `[data-card-stop]` / `[data-card-archive]` / `[data-card-delete]`（停止只在运行中时有）；
//   - 面板里开着的应用 `[data-panel-app=<id>]`（前台那个带 `data-foreground`），顶栏的返回 / 重新加载 /
//     独立窗口 `[data-app-back]` / `[data-app-reload]` / `[data-app-popout]`，iframe `[data-widget-frame=<id>]`。
// 卡片里的名字 / 描述 / id / 时间没有标记，按结构认（见 card）；变脆了就给产品加 `data-card-name` 之类的标记。

/**
 * 卡片「右上角」那一点离卡片右缘 / 上缘的距离（px）：webMobilePane 的 `widgetCardCorner` 点在这里，
 * widgetPanelPane.cornerButton 说那一点落在哪个悬浮按钮的方块里
 */
const CARD_CORNER_INSET = 12

/** 一张卡片的内容 */
export interface WidgetCardShot {
  name: string
  /** 描述那一段（`p`）；没有描述 → null */
  description: string | null
  /** 描述那一段是不是截到两行（line-clamp-2） */
  descriptionClamped: boolean
  /** 最后一行里的 id */
  idText: string
  /** 最后一行里的相对时间（i18n 产物，spec 按三语候选比） */
  time: string
  /** 卡片里第一个 svg 的 lucide-* 类（app 图标） */
  glyph: string
  running: boolean
  /** 卡片上有哪几个悬浮按钮（DOM 里在不在，不管看不看得见） */
  buttons: Array<'stop' | 'archive' | 'delete'>
}

/** 卡片上的项目标签那一行（用过这个组件的会话所在的项目，`[data-widget-projects]`） */
export interface WidgetCardProjectsShot {
  /** 标签（DOM 序）：`data-widget-project` 与标签里的名字 */
  tags: Array<{ id: string; name: string }>
  /** 「+N」的文字；没有 → null */
  more: string | null
  /** 那一行的悬停提示；没有那一行 → '' */
  title: string
}

/** 面板里一个应用的顶栏 */
export interface WidgetAppTopBarShot {
  /** 返回键里的名字 */
  title: string
  /** 返回键里那颗 svg 的 lucide-* 类 */
  backGlyph: string
  hasReload: boolean
  hasPopout: boolean
}

/** 面板上此刻在跑的动效（只数元素自己身上的，不连子树 —— iframe 的加载转圈 animate-spin 会算进去） */
export interface WidgetPanelMotionShot {
  /** 这个应用那一层自己身上的 */
  appAnimations: number
  /** 卡片列表自己身上的 */
  listAnimations: number
  /** 面板根的内联 pointer-events */
  panelPointerEvents: string
}

export interface WidgetPanelPane {
  /**
   * 让面板重新取一次列表：停一个不存在的 widget（`stopWidget` 总会广播 widget.changed，又什么都不改）。
   * spec 往磁盘种了 / 改了 widget 之后用
   */
  reload(): Promise<void>
  /** 列表里的卡片（DOM 序 = 列表顺序） */
  cardIds(): Promise<string[]>
  /** 一张卡片的内容；没有 → null */
  card(id: string): Promise<WidgetCardShot | null>
  /** 一张卡片上的项目标签（没有标签行 → tags 空、title ''）；没有这张卡片 → null */
  projects(id: string): Promise<WidgetCardProjectsShot | null>
  /** 点一下卡片（合成 click）；没有这张卡片抛 */
  clickCard(id: string): Promise<void>
  /** 点卡片上的一个悬浮按钮（合成 click，不管看不看得见）；按钮不在抛 */
  clickCardButton(id: string, which: 'stop' | 'archive' | 'delete'): Promise<void>
  /** 把鼠标真的挪到卡片中心（CDP 可信输入：`:hover` 只认它）；没有这张卡片抛 */
  hoverCard(id: string): Promise<void>
  /** 把鼠标挪到视口左上角（离开所有卡片） */
  unhover(): Promise<void>
  /** 卡片悬浮按钮那一组的计算 opacity；没有这张卡片 → NaN */
  cardButtonsOpacity(id: string): Promise<number>
  /**
   * 卡片右上角那一点（右缘往左、上缘往下各 CARD_CORNER_INSET）落在哪个悬浮按钮的方块里（只看几何，不管它接不接点击）；
   * 都不在 → null。证明「点右上角」的用例点的确实是按钮所在的地方
   */
  cornerButton(id: string): Promise<'stop' | 'archive' | 'delete' | null>
  /** 卡片列表此刻可见（computed visibility） */
  listVisible(): Promise<boolean>
  /** 没有卡片时列表里显示的那句空态文本；有卡片 / 还没加载完 → null */
  emptyHint(): Promise<string | null>
  /** 文档里还剩几个 v0.2.16 主屏的标记（主屏 / 页 / 格子 / 页码点 / 完成 / 图标） */
  legacyMarkers(): Promise<number>
  /** 有没有「运行中」的点（卡片的 `data-running`） */
  running(id: string): Promise<boolean>
  /** 前台的应用；在卡片列表上为 null */
  foregroundApp(): Promise<string | null>
  /** 面板里开着的应用（含后台的） */
  panelApps(): Promise<string[]>
  /** 这个应用的 iframe 挂上了没有 */
  frameReady(id: string): Promise<boolean>
  /**
   * 这个应用的 iframe 揭开了没有（`data-revealed`：页面发来「画好了」，或兜底的时间到了 —— 之前它是透明的，
   * 见 WidgetFrame）
   */
  frameRevealed(id: string): Promise<boolean>
  /** iframe 元素的身份戳（第一次问时打上）—— 同一个戳 = 同一个 iframe，没有重建 */
  frameStamp(id: string): Promise<number | null>
  /** 点前台应用顶栏的返回 */
  back(): Promise<void>
  /** 这个应用的那一层此刻可见（visibility） */
  appVisible(id: string): Promise<boolean>
  /** 这个应用的顶栏；面板里没有它 → null */
  appTopBar(id: string): Promise<WidgetAppTopBarShot | null>
  /** 点前台应用顶栏的「重新加载」 */
  reloadApp(): Promise<void>
  /** 点前台应用顶栏的「在独立窗口打开」（↗；带用户手势，web 客户端里开新标签页也放行） */
  popout(): Promise<void>
  /** 此刻在跑的动效个数（应用那一层、卡片列表）与面板根的 pointer-events */
  motion(id: string): Promise<WidgetPanelMotionShot>
  /** 这张卡片右键菜单的项 id（含分隔符的 id），菜单取消 */
  menuItemIds(id: string): Promise<string[]>
  /** 右键这张卡片并选中 `actionId` */
  pickMenu(id: string, actionId: string): Promise<void>
  /** 把面板那一块截成 PNG（给人看的证据，不是断言） */
  screenshot(filePath: string): Promise<void>
}

export function widgetPanelPane(main: CdpClient): WidgetPanelPane {
  const PANEL = `document.querySelector('[data-widget-panel]')`
  const LIST = `${PANEL}?.querySelector('[data-widget-list]')`
  const card = (id: string): string =>
    `${PANEL}?.querySelector('[data-widget-card="' + ${JSON.stringify(id)} + '"]')`
  const frame = (id: string): string =>
    `${PANEL}?.querySelector('iframe[data-widget-frame="' + ${JSON.stringify(id)} + '"]')`
  const app = (id: string): string =>
    `${PANEL}?.querySelector('[data-panel-app="' + ${JSON.stringify(id)} + '"]')`
  /** 卡片悬浮按钮那一组 = 归档按钮（总在）的父节点 */
  const buttonsOf = (id: string): string =>
    `${card(id)}?.querySelector('[data-card-archive]')?.parentElement`
  const clickIn = async (selector: string, what: string): Promise<void> => {
    const ok = await main.eval<boolean>(
      `(() => { const b = ${selector}; if (!b) return false; b.click(); return true })()`
    )
    if (!ok) throw new Error(`widget panel: no ${what}`)
  }
  const openMenu = async (id: string, pick: string | null): Promise<void> => {
    await armMenu(main, pick)
    const ok = await rightPanelPane(main).contextMenuWidgetCard(id)
    if (!ok) throw new Error(`no widget card for ${id}`)
  }
  const mouseTo = (x: number, y: number): Promise<unknown> =>
    main.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

  return {
    reload: async () => {
      await main.eval(`window.api.widget.stopWidget('e2e-noop-widget').then(() => true)`)
    },
    cardIds: () =>
      main.eval<string[]>(
        `[...(${LIST}?.querySelectorAll('[data-widget-card]') ?? [])].map((el) => el.getAttribute('data-widget-card') ?? '')`
      ),
    card: (id) =>
      main.eval<WidgetCardShot | null>(`(() => {
        const c = ${card(id)}
        if (!c) return null
        const col = c.querySelector('.flex-1.min-w-0')
        const p = col?.querySelector('p') ?? null
        const spans = [...(col?.lastElementChild?.querySelectorAll('span') ?? [])]
        const svg = c.querySelector('svg')
        return {
          name: (col?.querySelector('.font-semibold')?.textContent ?? '').trim(),
          description: p ? (p.textContent ?? '').trim() : null,
          descriptionClamped: !!p && p.classList.contains('line-clamp-2'),
          idText: (spans[0]?.textContent ?? '').trim(),
          time: (spans[spans.length - 1]?.textContent ?? '').trim(),
          glyph: [...(svg?.classList ?? [])].find((k) => k.startsWith('lucide-')) ?? '',
          running: c.hasAttribute('data-running'),
          buttons: ['stop', 'archive', 'delete'].filter((b) => !!c.querySelector('[data-card-' + b + ']'))
        }
      })()`),
    projects: (id) =>
      main.eval<WidgetCardProjectsShot | null>(`(() => {
        const c = ${card(id)}
        if (!c) return null
        const row = c.querySelector('[data-widget-projects]')
        return {
          tags: [...c.querySelectorAll('[data-widget-project]')].map((t) => ({
            id: t.getAttribute('data-widget-project') ?? '',
            name: (t.textContent ?? '').trim()
          })),
          more: c.querySelector('[data-widget-projects-more]')?.textContent?.trim() ?? null,
          title: row?.getAttribute('title') ?? ''
        }
      })()`),
    clickCard: async (id) => {
      const ok = await main.eval<boolean>(
        `(() => { const c = ${card(id)}; if (!c) return false; c.click(); return true })()`
      )
      if (!ok) throw new Error(`no widget card for ${id}`)
    },
    clickCardButton: (id, which) =>
      clickIn(`${card(id)}?.querySelector('[data-card-${which}]')`, `${which} button on ${id}`),
    hoverCard: async (id) => {
      const c = await main.eval<{ x: number; y: number } | null>(`(() => {
        const c = ${card(id)}
        if (!c) return null
        c.scrollIntoView({ block: 'nearest' })
        const r = c.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`)
      if (!c) throw new Error(`no widget card for ${id}`)
      await mouseTo(c.x, c.y)
    },
    unhover: async () => {
      await mouseTo(1, 1)
    },
    cardButtonsOpacity: (id) =>
      main.eval<number>(`(() => {
        const g = ${buttonsOf(id)}
        return g ? Number(getComputedStyle(g).opacity) : NaN
      })()`),
    cornerButton: (id) =>
      main.eval<'stop' | 'archive' | 'delete' | null>(`(() => {
        const c = ${card(id)}
        if (!c) return null
        const r = c.getBoundingClientRect()
        const x = r.right - ${CARD_CORNER_INSET}
        const y = r.top + ${CARD_CORNER_INSET}
        return ['stop', 'archive', 'delete'].find((b) => {
          const btn = c.querySelector('[data-card-' + b + ']')
          if (!btn) return false
          const br = btn.getBoundingClientRect()
          return x >= br.left && x <= br.right && y >= br.top && y <= br.bottom
        }) ?? null
      })()`),
    listVisible: () =>
      main.eval<boolean>(
        `(() => { const l = ${LIST}; return !!l && getComputedStyle(l).visibility === 'visible' })()`
      ),
    emptyHint: () =>
      main.eval<string | null>(`(() => {
        const l = ${LIST}
        if (!l || l.querySelector('[data-widget-card]')) return null
        const t = (l.querySelector('p')?.textContent ?? '').trim()
        return t || null
      })()`),
    legacyMarkers: () =>
      main.eval<number>(
        `document.querySelectorAll('[data-widget-home], [data-home-page], [data-home-slot], [data-home-dot], [data-home-done], [data-widget-icon]').length`
      ),
    running: (id) => main.eval<boolean>(`!!${card(id)}?.hasAttribute('data-running')`),
    foregroundApp: () =>
      main.eval<string | null>(
        `${PANEL}?.querySelector('[data-panel-app][data-foreground]')?.getAttribute('data-panel-app') ?? null`
      ),
    panelApps: () =>
      main.eval<string[]>(
        `[...(${PANEL}?.querySelectorAll('[data-panel-app]') ?? [])].map((el) => el.getAttribute('data-panel-app') ?? '')`
      ),
    frameReady: (id) => main.eval<boolean>(`!!${frame(id)}`),
    frameRevealed: (id) => main.eval<boolean>(`!!${frame(id)}?.hasAttribute('data-revealed')`),
    frameStamp: (id) =>
      main.eval<number | null>(`(() => {
        const f = ${frame(id)}
        if (!f) return null
        if (f.__e2eStamp === undefined) f.__e2eStamp = Math.random()
        return f.__e2eStamp
      })()`),
    back: async () => {
      const ok = await main.eval<boolean>(
        `(() => { const b = ${PANEL}?.querySelector('[data-panel-app][data-foreground] [data-app-back]'); if (!b) return false; b.click(); return true })()`
      )
      if (!ok) throw new Error('no foreground app to go back from')
    },
    appVisible: (id) =>
      main.eval<boolean>(
        `(() => { const a = ${app(id)}; return !!a && getComputedStyle(a).visibility === 'visible' })()`
      ),
    appTopBar: (id) =>
      main.eval<WidgetAppTopBarShot | null>(`(() => {
        const a = ${app(id)}
        if (!a) return null
        const back = a.querySelector('[data-app-back]')
        return {
          title: (back?.textContent ?? '').trim(),
          backGlyph: [...(back?.querySelector('svg')?.classList ?? [])].find((k) => k.startsWith('lucide-')) ?? '',
          hasReload: !!a.querySelector('[data-app-reload]'),
          hasPopout: !!a.querySelector('[data-app-popout]')
        }
      })()`),
    reloadApp: () =>
      clickIn(
        `${PANEL}?.querySelector('[data-panel-app][data-foreground] [data-app-reload]')`,
        'foreground app reload button'
      ),
    popout: async () => {
      // 带用户手势：浏览器里的 web 客户端靠 window.open 开新标签页，没有手势会被拦
      const r = await main.send<{ result?: { value?: unknown } }>('Runtime.evaluate', {
        expression: `(() => { const b = ${PANEL}?.querySelector('[data-panel-app][data-foreground] [data-app-popout]'); if (!b) return false; b.click(); return true })()`,
        returnByValue: true,
        userGesture: true
      })
      if (r.result?.value !== true)
        throw new Error('widget panel: no foreground app pop-out button')
    },
    motion: (id) =>
      main.eval<WidgetPanelMotionShot>(`(() => {
        const layer = ${app(id)}
        const list = ${LIST}
        return {
          appAnimations: layer ? layer.getAnimations().length : 0,
          listAnimations: list ? list.getAnimations().length : 0,
          panelPointerEvents: ${PANEL}?.style.pointerEvents ?? ''
        }
      })()`),
    menuItemIds: async (id) => {
      await openMenu(id, null)
      return (await lastMenuItems(main)).filter((it) => it.id).map((it) => it.id as string)
    },
    pickMenu: async (id, actionId) => {
      await openMenu(id, actionId)
      const ids = (await lastMenuItems(main)).map((it) => it.id)
      if (!ids.includes(actionId)) {
        throw new Error(`widget menu for ${id} has no "${actionId}" (has ${ids.join(', ')})`)
      }
    },
    screenshot: async (filePath) => {
      const rect = await main.eval<ViewportRect | null>(`(() => {
        const p = ${PANEL}
        if (!p) return null
        const r = p.getBoundingClientRect()
        return { x: r.left, y: r.top, width: r.width, height: r.height }
      })()`)
      if (!rect) throw new Error('no widget panel on screen to screenshot')
      const shot = await main.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        clip: { ...rect, scale: 1 }
      })
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, Buffer.from(shot.data, 'base64'))
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 右侧面板分割线的拖拽（BrowserResizeHandle → app-shell common/panelDrag.ts 的 startPanelDrag）—— 指针拖进 Widget
// 面板里的组件 iframe 时事件不能被 iframe 吞掉（往右拖一卡一卡、在组件上松手后分割线还粘着指针）。
//
// 锚点：分割线 = `[data-chat-container]` 的下一个兄弟（`.cursor-col-resize`，与 conversationScrollPane 同一条），
// 面板根 = 分割线的下一个兄弟；组件 iframe = Widget 面板里的 `iframe[data-widget-frame]`；拖拽遮罩 =
// `[data-panel-drag-overlay]`。鼠标走 CDP `Input.dispatchMouseEvent`（可信输入，视口 CSS px）；第一次动鼠标前在这条
// 连接上打开焦点仿真 —— 拖动在窗口失焦时结束，跑测试时别的窗口抢走焦点不能把拖动收掉。

/** 视口某一点 `elementFromPoint` 落在什么上 */
export type PanelDragHit = 'widget-iframe' | 'drag-overlay' | 'other'

export interface PanelDividerPane {
  /** 右侧面板分割线的视口矩形；面板没开时为 null */
  dividerRect(): Promise<ScrollRect | null>
  /** 右侧面板根（分割线的下一个兄弟）的宽度；面板没开时为 0 */
  panelWidth(): Promise<number>
  /** Widget 面板里这个组件的 iframe 的视口矩形；没有为 null */
  widgetFrameRect(widgetId: string): Promise<ScrollRect | null>
  /** (x, y) 处 `elementFromPoint` 的归类 */
  hitAt(x: number, y: number): Promise<PanelDragHit>
  /** 可信 mouseMoved：`held` = 左键按着（`buttons: 1`），否则 `buttons: 0` */
  move(x: number, y: number, held: boolean): Promise<void>
  /** 可信左键按下（`button: 'left'`、`buttons: 1`、`clickCount: 1`） */
  press(x: number, y: number): Promise<void>
  /** 可信左键抬起（`button: 'left'`、`buttons: 0`、`clickCount: 1`） */
  release(x: number, y: number): Promise<void>
  /** 文档里拖拽遮罩的个数 */
  overlayCount(): Promise<number>
  /** body 的内联 cursor / user-select */
  bodyStyle(): Promise<{ cursor: string; userSelect: string }>
  /** 固定地等 n 个动画帧（不轮询） */
  frames(n: number): Promise<void>
}

export function panelDividerPane(main: CdpClient): PanelDividerPane {
  const DIVIDER = `(() => {
    const next = document.querySelector('[data-chat-container]')?.nextElementSibling
    return next && next.classList.contains('cursor-col-resize') ? next : null
  })()`
  const RECT = `((el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } })`

  let focusEmulated = false
  const emulateFocus = async (): Promise<void> => {
    if (focusEmulated) return
    await main.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    focusEmulated = true
  }
  const dispatch = async (params: Record<string, unknown>): Promise<void> => {
    await emulateFocus()
    await main.send('Input.dispatchMouseEvent', params)
  }

  return {
    dividerRect: () =>
      main.eval<ScrollRect | null>(
        `(() => { const d = ${DIVIDER}; return d ? ${RECT}(d) : null })()`
      ),
    panelWidth: () =>
      main.eval<number>(
        `(() => { const p = ${DIVIDER}?.nextElementSibling; return p ? p.getBoundingClientRect().width : 0 })()`
      ),
    widgetFrameRect: (widgetId) =>
      main.eval<ScrollRect | null>(`(() => {
        const f = document.querySelector('[data-widget-panel] iframe[data-widget-frame="' + ${JSON.stringify(widgetId)} + '"]')
        return f ? ${RECT}(f) : null
      })()`),
    hitAt: (x, y) =>
      main.eval<PanelDragHit>(`(() => {
        const hit = document.elementFromPoint(${x}, ${y})
        if (!hit) return 'other'
        if (hit.closest('[data-panel-drag-overlay]')) return 'drag-overlay'
        if (hit.tagName === 'IFRAME' && hit.hasAttribute('data-widget-frame')) return 'widget-iframe'
        return 'other'
      })()`),
    move: (x, y, held) =>
      dispatch({
        type: 'mouseMoved',
        x,
        y,
        ...(held ? { button: 'left', buttons: 1 } : { button: 'none', buttons: 0 })
      }),
    press: (x, y) =>
      dispatch({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }),
    release: (x, y) =>
      dispatch({ type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }),
    overlayCount: () =>
      main.eval<number>(`document.querySelectorAll('[data-panel-drag-overlay]').length`),
    bodyStyle: () =>
      main.eval<{ cursor: string; userSelect: string }>(
        `({ cursor: document.body.style.cursor, userSelect: document.body.style.userSelect })`
      ),
    frames: async (n) => {
      await main.eval(`new Promise((resolve) => {
        let left = ${n}
        const tick = () => (--left <= 0 ? resolve(true) : requestAnimationFrame(tick))
        requestAnimationFrame(tick)
      })`)
    }
  }
}

// Widget 的独立窗口（WidgetWindowShell，`#widget-window?widgetId=<id>`；桌面的窗口与 web 客户端的标签页同一个外壳）。
// 自绘标题栏 `.titlebar-drag`：第一颗 svg 是 app 图标，`span.truncate` 是名字。

export interface WidgetWindowPane {
  /** 标题栏里第一个 svg 的 lucide-* 类；没有 → '' */
  titleGlyph(): Promise<string>
  /** 标题栏里的名字 */
  titleText(): Promise<string>
  /** 文档里还有没有 v0.2.16 的图标（`[data-widget-icon]`） */
  legacyIcon(): Promise<boolean>
}

export function widgetWindowPane(client: CdpClient): WidgetWindowPane {
  const BAR = `document.querySelector('.titlebar-drag')`
  return {
    titleGlyph: () =>
      client.eval<string>(
        `[...(${BAR}?.querySelector('svg')?.classList ?? [])].find((k) => k.startsWith('lucide-')) ?? ''`
      ),
    titleText: () =>
      client.eval<string>(`(${BAR}?.querySelector('span.truncate')?.textContent ?? '').trim()`),
    legacyIcon: () => client.eval<boolean>(`!!document.querySelector('[data-widget-icon]')`)
  }
}

// ─── web 客户端的手机布局（MobileShell，`[data-mobile-shell]`）────────────────────────────────
//
// 浏览器里的 web 客户端开在窄屏（或触屏的矮屏）上时换成手机布局：底部四个标签（会话 / 小组件 / 资料库 /
// 设置）、对话页整屏推入、底部抽屉、长按 = 右键。锚点：
//   - 标签按钮 `data-mobile-tab=<key>`（当前那颗 `aria-current="page"`），标签页 `data-mobile-page=<key>`，
//     对话页 `data-mobile-page="chat"`；标签栏 `data-mobile-tabbar` 的父节点是整层标签页（对话页推入时
//     `aria-hidden` + `visibility: hidden`）；
//   - 会话页的列表与日历都装在 `data-mobile-list` 里：两个孩子，带 `.calendar-container` 的那个是日历 ——
//     **会话行只在列表那一半里认**（sidebarPane 的行选择器连日历里的行一起认）；
//   - 对话页顶栏 `data-mobile-back`（+ `data-mobile-back-count`）/ `data-mobile-chat-title` / `data-mobile-chat-menu`
//     （下拉菜单 `data-mobile-pulldown`，项 `data-mobile-menu-item`），详情页 `data-mobile-details`，
//     底部抽屉 `data-bottom-sheet`（遮罩 `data-bottom-sheet-backdrop`，面板 role=dialog）；
//   - 设置的叠放布局 `data-settings-stacked`（列表行 `data-settings-tab=<id>`、返回键 `data-settings-back`
//     带 `data-settings-level`（`section` 回设置列表 / `item` 回分区自己的列表）、头部名字 `data-settings-heading`），
//     设置行 `data-settings-row`（document 级：#settings 路由的页面里没有 shell 也认得到）；
//   - 叠放时往下钻的分区（提供商 / LLM 工具）：列表 `data-stacked-list`（行 `data-stacked-row`，另带
//     `data-provider-row=<id>` / `data-tool-row=<工具名或追加页 id>`；提供商行上的开关包在
//     `data-provider-toggle=<id>` 里），点进去是 `data-stacked-detail`。
//
// 触摸是真的：`Input.dispatchTouchEvent`（页面要先开着触屏模拟 —— `Emulation.setTouchEmulationEnabled`），
// 点在元素中心，点之前先滚进视口、并核对中心那一点确实落在这个元素上（落在别处 → 抛，免得悄悄点到邻居）。

export type WebMobileTab = 'sessions' | 'widgets' | 'library' | 'settings'

/** 用真触摸去点 / 按住的东西（选择器只在这里） */
export type WebMobileTouchTarget =
  | { tab: WebMobileTab }
  /** 会话页列表里的会话行（按标题；不含日历） */
  | { sessionRow: string }
  /**
   * 会话页顶层列表里一组的导航行（`data-group-nav=<组 key>`：项目 id / `__no_project__`（聊天）/ `bot:<name>`）——
   * 点它进那一组的会话列表
   */
  | { listGroup: string }
  /** 会话页第二层顶上的返回键（`data-mobile-scope-back`） */
  | { scope: 'back' }
  /** 会话页标题旁视图切换里的一段（`data-sidebar-view`）：分组列表 / 收件箱 / 日历 */
  | { view: 'sessions' | 'inbox' | 'calendar' }
  /** 日历里选中那天的会话行（按标题） */
  | { calendarRow: string }
  /** 日历里的一天（`YYYY-MM-DD`，react-day-picker 的 `data-day`） */
  | { calendarDay: string }
  /** 会话页列表里 Bots 分节的一个 bot 组的组头（bot name；按住它 = 组头菜单） */
  | { botGroup: string }
  /** bot 组里的 bot 文件条目（bot name；点它打开该 bot 文件的笔记本） */
  | { botFile: string }
  /** 资料库智能体组里的内置行（档案名） */
  | { agentBuiltinRow: string }
  /** 资料库顶层某一组的导航行（`data-group-nav=<组 key>`） */
  | { libraryGroup: string }
  /** 资料库某一组那一页：顶上的返回、底部工具栏的新建、顶栏的「⋯」 */
  | { library: 'back' | 'new' | 'menu' }
  /** 资料库某一组那一页里按标题的一行（`data-library-row`） */
  | { libraryRow: string }
  /** 小组件页里的卡片（widget id） */
  | { widgetCard: string }
  /** 同一张卡片，点它右上角往里 CARD_CORNER_INSET 的那一点（桌面上悬浮按钮所在的地方） */
  | { widgetCardCorner: string }
  /** 整屏开着的小组件（前台应用）顶栏上的返回 / 重新加载 / 在独立窗口打开 */
  /** 手机上整屏开着的小组件的顶栏：返回、右边的「⋯」 */
  | { widgetApp: 'back' | 'menu' }
  /** 小组件「⋯」下拉菜单里的一项（`data-mobile-menu-item=<id>`；菜单得先点开） */
  | { widgetAppMenu: 'reload' | 'popout' | 'export' | 'stop' }
  | { chat: 'back' | 'title' | 'menu' }
  /** 对话页「⋯」下拉菜单里的一项（`data-mobile-menu-item=<id>`；菜单得先点开） */
  | { chatMenu: 'files' | 'tasks' | 'artifacts' | 'export' | 'fork' | 'details' }
  /** 详情页：顶上的返回、首页的某一行（`data-mobile-detail-row=<段>`）、删除会话 */
  | { details: 'back' | 'delete' }
  | { detailRow: 'extensions' | 'knowledge' | 'paths' | 'sessions' | 'widgets' }
  /** 空对话页入口卡片里的一行（`data-mobile-empty-row`） */
  | { emptyRow: 'extensions' | 'knowledge' | 'paths' }
  /** 笔记本属性卡的标题行（手机上点它开合） */
  | { propertyCard: 'head' }
  | { sessions: 'newChat' }
  /** 新建会话抽屉里的一项（'' = 临时会话，否则项目 id） */
  | { newChatTarget: string }
  /** 设置分区列表里的一行（tab id） */
  | { settingsTab: string }
  | { settingsBack: true }
  /** 叠放的「提供商」分区列表里的一行（provider id） */
  | { settingsProviderRow: string }
  /** 同一行上的启用开关（provider id） */
  | { settingsProviderToggle: string }
  /** 叠放的「LLM 工具」分区列表里的一行（工具名，或宿主追加页的 id） */
  | { settingsToolRow: string }
  /** 开着的底部抽屉的遮罩 */
  | { sheetBackdrop: true }
  /**
   * 输入卡片工具行里的控件：附图「+」（`data-attach-button`）、模型胶囊（`data-model-trigger`）、扩展胶囊
   * （`data-tool-picker` 的按钮）、发送键（`.lucide-send` 那颗）、运行中卡片上的那颗「立即」（`data-queue-tier="steer"`，
   * 不是长按菜单里的那一行）、用量环（`data-context-ring`）
   */
  | { composer: 'attach' | 'model' | 'extensions' | 'send' | 'steer' | 'ring' }
  /** 触屏密度的选择抽屉（chat-ui TouchSheet，`data-touch-sheet=<name>`）的遮罩 —— 与手机外壳自己的 `sheetBackdrop` 不是一个 */
  | { touchSheetBackdrop: 'model' | 'extensions' }
  /**
   * 开着的选择抽屉里的一行：`data-model-item`（`<providerId>/<modelId>`）/ `data-tool-item`（`mcp:x`）/
   * `data-knowledge-base`（库名）；`checkbox: true` = 点那一行的勾选框本身
   */
  | { touchSheetItem: string; checkbox?: boolean }
  /** 长按「立即」弹出的菜单（`data-queue-menu`）里的一档 */
  | { queueMenuTier: 'steer' | 'followUp' }
  /** 对话流里一条用户消息（按 `data-msg-id`）的气泡 `[data-user-bubble]`：触屏下点它翻出 / 收起复制与回退 */
  | { userBubble: string }
  /**
   * 对话流里一张助手卡（按 `data-msg-id`，卡的最后一条消息）的终答正文（`.min-w-0 > .markdown-body`）——
   * 桌面上悬停它让卡的操作行显形
   */
  | { replyBody: string }
  /** 输入卡片顶格待处理面板里审批卡的一行（`[data-pending-inputs] [data-ask-option=<id>]`：allow / remember-path / …） */
  | { pendingOption: string }
  /** 最上面那张推入页（文件 / 后台任务 / 产物 / 项目设置，`data-mobile-panel`）顶上的返回键 */
  | { panel: 'back' }
  /** 文件页（最上面那一层）里的一行：`data-file-path`（工作目录里的相对路径，文件夹不带尾斜杠） */
  | { filesRow: string }
  /** 文件页右上角的「⋯」，与它拉下来的菜单里的一项 */
  | { filesMenu: true }
  | { filesMenuItem: 'refresh' | 'hidden' }
  /** 文件页的搜索框、框里的清除钮 */
  | { filesSearch: true }
  | { filesSearchClear: true }
  /** 后台任务页里的一行（`data-task-id`） */
  | { taskRow: string }
  /** 任务详情页右上角的停止 / 移除 */
  | { taskAction: 'stop' | 'dismiss' }
  /** 后台任务页「已完成」那一组的清空、查看更早的 */
  | { tasks: 'clear' | 'older' }
  /** 产物页里的一行（文件名） */
  | { artifactRow: string }
  /** 项目设置首页的一行（推入它那一页）、名称那一格、归档 */
  | { projectRow: 'prompt' | 'extensions' | 'knowledge' }
  | { project: 'name' | 'archive' }
  /** 开着的 DOM 右键菜单（`[role="menu"]`）里文字为它的那一项 —— 真点（`pickDomMenu` 是 el.click()，没有按下） */
  | { domMenuItem: string }
  /** 「浏览器」标签页列表里的一行（`data-mobile-browser-tab=<标签页 id>`） */
  | { browserTab: string }
  /** 标签页列表：开新标签页那一行的「打开」、进「浏览器设置」的那一行 */
  | { browserList: 'open' | 'settings' }
  /** 一个标签页那一页上的动作：查看对话 / 刷新 / 关闭 */
  | { browserTabAction: 'open-session' | 'reload' | 'close' }
  /** 浏览器设置里进「网站数据」的那一行 */
  | { browserSettings: 'sites' }
  /** 网站数据列表里的一行（`data-mobile-browser-site=<网站>`） */
  | { browserSite: string }
  /** 一个网站那一页：「删除全部数据」与它的确认 */
  | { browserSiteData: 'delete' | 'confirm' }

/** 手机布局里一个标签按钮 */
export interface WebMobileTabShot {
  key: string
  label: string
  current: boolean
}

/** 视口里的一个矩形（getBoundingClientRect 的几项，CSS px） */
export interface BoxShot {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

/** 输入卡片底部工具行的几何（见 `composerLayout`） */
export interface ComposerLayoutShot {
  card: BoxShot
  /** 工具行本身的宽度（它是 `@container`，队列按钮的字按它显隐） */
  toolbarWidth: number
  /** 发送键（`.lucide-send` 那颗；运行中没有 → null） */
  send: BoxShot | null
  /** 停止键（`.lucide-square` 那颗；空闲时没有 → null） */
  stop: BoxShot | null
  /** 上下文用量环：`[data-context-ring]` 里的 svg 本身，与它所在的那一格（工具行的直接子节点） */
  ring: BoxShot | null
  ringItem: BoxShot | null
  /** 扩展选择器（`data-tool-picker`） */
  toolPicker: BoxShot | null
  /**
   * 扩展选择器的入口按钮：「扩展」那格字（触屏胶囊里不是计数的那格 span）的计算 display（没有那格 → null）、
   * 计数 `data-extension-count` 的文字与盒子（桌面入口没有 → null）
   */
  extensions: {
    box: BoxShot
    labelDisplay: string | null
    count: string | null
    countBox: BoxShot | null
  } | null
  /** 附图「+」（`data-attach-button`；不在 → null）与它背后 `data-attach-input` 的计算 display（不在 → null） */
  attach: BoxShot | null
  attachInputDisplay: string | null
  /** 模型选择器的触发器（显示模型名的那格 span 的父节点：可点时是 button，只读时是 span） */
  modelTrigger: BoxShot | null
  /** 可点的模型触发器（`data-model-trigger`）与它的文字；只读 / 不在 → null */
  modelPill: { box: BoxShot; text: string } | null
  /** 用量环的数字浮层（`data-context-tooltip`）：盒子与计算 display；没有环 → null */
  ringTooltip: { box: BoxShot; display: string } | null
  modelName: { box: BoxShot; scrollWidth: number; clientWidth: number } | null
  /** 运行中的两个队列出口（`data-queue-tier`，DOM 序）；字在按钮里那格 span 上 */
  queue: Array<{
    tier: string
    box: BoxShot
    scrollWidth: number
    clientWidth: number
    ariaLabel: string
    title: string
    /** 字那格 span 的计算 display 与文字；没有那格 → null / '' */
    labelDisplay: string | null
    labelText: string
  }>
  /** 页面级的横向溢出：document 与手机壳（`data-mobile-shell`，不在 → null） */
  page: {
    docScrollWidth: number
    innerWidth: number
    shellScrollWidth: number | null
    shellClientWidth: number | null
  }
}

/** 对话滚动区的横向溢出（见 `conversationOverflow`） */
export interface ConversationOverflowShot {
  /** `.conversation-scroller` 的 scrollWidth / clientWidth（前者大于后者 = 对话能左右滑） */
  scrollWidth: number
  clientWidth: number
  /** 整页：document 的 scrollWidth 与视口宽 */
  docScrollWidth: number
  innerWidth: number
  /**
   * 右缘伸出滚动区内容区的元素（最里层的那些，自己滚 / 自己裁的容器里面的不算），每个写成
   * `tag.class1.class2 [data-*] "文字开头" +多出的像素`，最多 12 个 —— 失败信息用
   */
  offenders: string[]
}

/** 一个思考块的几何（见 `thinkingShots`） */
export interface ThinkingBlockShot {
  /** 同一张卡终答正文的文字（找不到 → ''） */
  reply: string
  expanded: boolean
  /** 计算 visibility 是 visible（Virtuoso 落到初始位置之前整张列表是 hidden 的；innerText 那时是空串） */
  visible: boolean
  height: number
  /** 终答正文顶边 − 思考块底边（没有终答正文 → null） */
  gap: number | null
  /** 里面那一格内容盒（块唯一的孩子）的计算样式与宽度 */
  whiteSpace: string
  textOverflow: string
  scrollWidth: number
  clientWidth: number
  innerText: string
}

/** 叠放分区（提供商 / LLM 工具）此刻的样子（见 `settingsSubView`） */
export interface WebMobileSettingsSubView {
  /** 列表在不在（`data-stacked-list`） */
  list: boolean
  /** 列表里的行（DOM 序）：id = `data-provider-row` 或 `data-tool-row`，高 = getBoundingClientRect */
  rows: Array<{ id: string; height: number }>
  /** 详情在不在（`data-stacked-detail`） */
  detail: boolean
}

/** 叠放分区此刻真正在滚的那一层（见 `settingsSubScroll`） */
export interface WebMobileSettingsScroll {
  scrollTop: number
  /** scrollHeight − clientHeight */
  maxScrollTop: number
}

/** 设置分区列表里的一行 */
export interface WebMobileSettingsTabShot {
  id: string
  label: string
  /** 行里那枚「实验」小标签的文字（没有 → null） */
  experimental: string | null
}

/** 触屏密度的选择抽屉此刻的样子（见 `touchSheet`） */
export interface TouchSheetShot {
  /** 面板本体（`role=dialog`，不含遮罩） */
  dialog: BoxShot
  /** 面板还在升起（它自己的 CSS 动画没播完）—— 这时的几何是动画中间某一帧，不是落定的位置 */
  animating: boolean
  innerWidth: number
  innerHeight: number
  /** 标题（把手与正文之间那一格；没有 → ''） */
  title: string
  /** 抽屉里的搜索框（模型抽屉才有）：计算字号、是不是焦点所在；没有 → null */
  search: { fontSize: string; focused: boolean } | null
  /** 行（DOM 序）：id = `data-model-item` / `data-tool-item` / `data-knowledge-base`，高 = getBoundingClientRect */
  rows: Array<{ id: string; height: number }>
  /** 各行的勾选框（扩展抽屉才有），id 同上 */
  checkboxes: Array<{ id: string; box: BoxShot }>
}

/** 对话流里一条用户消息的几何与操作（见 `userMessageShot`；视口坐标，CSS px） */
export interface UserMessageShot {
  /** 气泡 `[data-user-bubble]` */
  bubble: BoxShot
  /** 气泡上方那一行 `[data-user-meta]`（来源 / 采纳的提议）；没有 → null */
  meta: BoxShot | null
  /** meta 行里最后一枚标签（来源标签排在提议标签之后）：盒子与 `data-origin`（提议标签没有 → null）；没有 → null */
  chip: { box: BoxShot; origin: string | null } | null
  /** `[data-user-actions]` 里带 aria-label 的按钮（复制 / 回退；展开键没有 aria-label），DOM 序，带计算 opacity */
  actions: Array<{ label: string; box: BoxShot; opacity: string }>
}

/** 输入卡片顶格的待处理面板此刻的样子（见 `pendingCard`；视口坐标，CSS px） */
export interface PendingCardShot {
  /** 面板的 `data-pending-inputs`（ask / choice） */
  kind: string
  /** 面板本体 `[data-pending-inputs]` */
  panel: BoxShot
  /**
   * 审批卡的选项行（`[data-ask-option]`，DOM 序）：id、正文（`[data-option-label]` 的文字）、行的盒子、正文的计算字号
   */
  rows: Array<{ id: string; label: string; box: BoxShot; fontSize: string }>
  /** 「记住所在的文件夹」那一行第二行的路径（`[data-option-detail]`）；没有那一行 → null */
  folderDetail: BoxShot | null
  /** 输入框的占位文字（不是卡片那一行） */
  placeholder: string
  /** 卡片最后一行的占位文字与计算字号；没有那一行 → null */
  otherRow: { placeholder: string; fontSize: string } | null
  /** 页面与手机壳（不在 → null）的纵向滚动位置 */
  scroll: { doc: number; shell: number | null }
  viewport: { w: number; h: number }
  /** 横向溢出：document 与手机壳（`data-mobile-shell`，不在 → null）各自的 scrollWidth − clientWidth */
  overflow: { doc: number; shell: number | null }
}

/** 助手卡操作行 `[data-message-actions]` 里的一颗按钮（见 `assistantActionsShot`） */
export interface AssistantActionShot {
  title: string
  box: BoxShot
  /** 计算 opacity（桌面悬浮才显形：不悬停时 '0'） */
  opacity: string
  /** 按钮里那枚图标（svg）的盒子；没有 → null */
  icon: BoxShot | null
}

/** 手机文件页此刻的尺寸（见 `filesPageShot`；CSS px） */
export interface FilesPageShot {
  /** 那一行的高 */
  rowHeight: number
  /** 行里名字那一格的计算字号 */
  nameFontSize: string | null
  /** 搜索框的计算字号 */
  searchFontSize: string | null
  /** 那一页与整页有没有横向溢出 */
  overflowX: boolean
}

/** 手机「浏览器」标签页列表里的一行 */
export interface MobileBrowserTabShot {
  id: string
  title: string
  /** 第二排（网站 · 状态）；没有 → null */
  meta: string | null
  crashed: boolean
  /** `data-tab-agent`：用着它的会话 id；没有 → null */
  agent: string | null
}

/** 手机「浏览器」里一个标签页那一页 */
export interface MobileBrowserTabPageShot {
  /** `data-mobile-browser-tab-detail` 的标签页 id */
  id: string
  /** 截图卡片的状态（`data-mobile-browser-screenshot`）；内部页面没有 → null */
  screenshot: string | null
  /** 截图那张图的 src 是不是 data: 地址 */
  image: boolean
  /** 「谁在用」那一行的字；没有 → null */
  agent: string | null
  /** 有没有「查看对话」 */
  openSession: boolean
}

/** 最上面那张推入页（`data-mobile-panel`）的骨架 */
export interface MobilePanelShot {
  kind: string
  title: string
  subtitle: string | null
  backLabel: string
  toolbar: string | null
}

/**
 * 某处（`scope` 是一段求值为元素的 JS）文件树里 `data-item-path` 为 `path` 的那一行：@pierre/trees 的行都在
 * shadow DOM 里，逐层钻进开着的 shadow root 找；目录写不写尾斜杠都认；吸顶的那份副本（`data-file-tree-sticky-row`）
 * 不算。求值为元素或 null
 */
const FILES_TREE_ROW = (scope: string, path: string): string => `(() => {
  const want = ${JSON.stringify(path.replace(/\/+$/, ''))}
  let found = null
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (found) return
      if (el.getAttribute('data-type') === 'item' && !el.hasAttribute('data-file-tree-sticky-row')) {
        if ((el.getAttribute('data-item-path') ?? '').replace(/\\/+$/, '') === want) {
          found = el
          return
        }
      }
      if (el.shadowRoot) walk(el.shadowRoot)
    }
  }
  const scope = ${scope}
  if (scope) walk(scope)
  return found
})()`

export interface WebMobilePane {
  shellPresent(): Promise<boolean>
  /** 页面里有没有 `<meta name="viewport">`，有就回它的 content */
  viewportMeta(): Promise<string | null>
  tabs(): Promise<WebMobileTabShot[]>
  /** `aria-current="page"` 的那颗标签；没有 → null */
  activeTab(): Promise<string | null>
  /** 此刻挂在 DOM 里的页（`data-mobile-page`，DOM 序；含对话页） */
  mountedPages(): Promise<string[]>
  /** 各页的计算 display（没挂载的不在里面） */
  pageDisplays(): Promise<Record<string, string>>
  /** 整层标签页（标签栏的父节点）的 aria-hidden 与 visibility；不在 → null */
  tabsLayer(): Promise<{ ariaHidden: string | null; visibility: string } | null>
  /** 某个标签页里的分组头（`data-group`，DOM 序；会话页只数列表那一半） */
  groupsIn(page: WebMobileTab): Promise<string[]>
  /** 某个标签页里有没有：设置栏（`data-sidebar-settings`）、拖拽带（`.titlebar-drag`） */
  desktopChromeIn(page: WebMobileTab): Promise<{ settingsRow: boolean; dragStrip: boolean }>
  /** 整页里有没有侧栏底部的设置栏（`data-sidebar-settings`：桌面布局才有） */
  sidebarSettingsRow(): Promise<boolean>
  /** 整页里的分组头（`data-group`，DOM 序）—— 桌面布局里是一整条侧栏 */
  documentGroups(): Promise<string[]>
  /** 会话页列表里的会话行标题（DOM 序；不含日历）—— 顶层没有会话行，进了某一组才有 */
  listRows(): Promise<string[]>
  /** 会话页顶层列表里各导航行的组 key（DOM 序；进了某一组时为空） */
  listNavGroups(): Promise<string[]>
  /**
   * 会话页此刻在第二层的哪一页：某一组的 key（`data-scope-list`）；在顶层 → null
   */
  listScope(): Promise<string | null>
  /** 顶层列表里一组导航行上写的名字；没有那一行 → null */
  listNavLabel(key: string): Promise<string | null>
  /** 顶层一行导航行行尾的会话数（`data-group-count`；没有数字 = 0，行不在 → null） */
  listNavCount(key: string): Promise<number | null>
  /** 第二层顶上的大标题（`data-mobile-scope-title`）；在顶层 → null */
  listScopeTitle(): Promise<string | null>
  /** 顶层是否直接画出了平铺的「聊天」分节（`data-group="temp"` 且带 `sb-section` 分节头类，而不是导航行卡片） */
  tempSectionShown(): Promise<boolean>
  /**
   * 第二层底部的工具栏（`data-scope-toolbar`，画在 `data-mobile-scope-toolbar-slot` 里）：中间那句话、「只看未读」按没按下、
   * 有没有「新对话」、顶栏有没有那一组的「⋯」（`data-scope-menu`）。不在某一组里（槽藏着）→ null
   */
  scopeToolbar(): Promise<{
    count: string
    filter: boolean
    newChat: boolean
    menu: boolean
  } | null>
  /** 第二层列表里一条会话行的时间与摘要（`data-session-time` / `data-session-preview`）；行不在 → null */
  listRowDetail(title: string): Promise<{ time: string; preview: string | null } | null>

  /** 真触摸点一下（按下 `holdMs` 后松开，缺省 60ms） */
  tap(target: WebMobileTouchTarget, opts?: { holdMs?: number }): Promise<void>
  /** 真触摸按住 `ms` 再松开；`moveBy` = 按下 100ms 后挪到（相对按下点）那里再接着按 */
  longPress(
    target: WebMobileTouchTarget,
    ms?: number,
    moveBy?: { dx: number; dy: number }
  ): Promise<void>
  /** 按一下 Escape（可信键盘输入：关 DOM 菜单） */
  pressEscape(): Promise<void>

  chatOpen(): Promise<boolean>
  chatTitle(): Promise<string>
  /**
   * 对话页顶栏：返回键后面的数（`data-mobile-back-count`；没有 → null）、标题下那一行小字（`data-mobile-chat-subtitle`）
   * 与其中的状态（`data-mobile-chat-state`：waiting / replying；停着 → null）。对话页没开 → null
   */
  chatHeader(): Promise<{
    backCount: number | null
    subtitle: string
    state: 'waiting' | 'replying' | null
  } | null>
  /** 开着的「⋯」下拉菜单的各项（DOM 序；`count` = 行尾的小数字，没有 → null）；菜单没开 → null */
  chatMenu(): Promise<Array<{
    id: string
    label: string
    count: number | null
    disabled: boolean
  }> | null>
  /**
   * 开着的详情页（`data-mobile-details=<页>`）：哪一页（index 或某一段）、大标题、首页的名称输入框与位置、首页各行
   * （段 + 行尾的数，没有 → null）、子页里有没有那一段的内容。没开 → null
   */
  details(): Promise<{
    page: string
    title: string
    name: string | null
    location: string | null
    rows: Array<{ section: string; count: number | null }>
    sectionText: string | null
  } | null>
  /** 详情页左上角返回键上的字（没开 → null） */
  detailsBackLabel(): Promise<string | null>
  /**
   * 空对话页（`data-mobile-empty-chat`）：入口卡片各行（段 + 行尾的字）、页里有没有桌面那套会话配置卡片。
   * 不是空对话页 → null
   */
  emptyChat(): Promise<{
    rows: Array<{ section: string; value: string }>
    desktopConfig: boolean
  } | null>
  /**
   * 笔记本的属性卡（手机那一副长相）：是不是那副长相、开着没有、收起时的摘要、看得见的行数。没有卡 → null
   */
  propertyCard(): Promise<{
    compact: boolean
    open: boolean
    summary: string
    visibleRows: number
  } | null>
  /** 对话页里有没有 agent 胶囊（`data-agent-chip`） */
  chatAgentChip(): Promise<boolean>
  /** 整页里有没有 agent 胶囊（桌面布局的横幅里） */
  agentChipAnywhere(): Promise<boolean>
  /** 整页里有没有桌面顶栏的那几颗：开内置浏览器窗口、侧栏 / 面板开关（`button[data-side]`） */
  desktopHeaderControls(): Promise<{ openBrowserWindow: boolean; sideToggles: number }>
  /** 开着的底部抽屉（标题与正文文字 —— 连同 shadow DOM 里的，空白折成一个空格）；没有 → null */
  sheet(): Promise<{ title: string; text: string } | null>
  /** 最上面那张看得见的推入页（文件 / 后台任务 / 产物 / 项目设置；垫在下面、`display: none` 的不算）；没有 → null */
  panel(): Promise<MobilePanelShot | null>
  /** 对话页上面那一摞（`data-mobile-panel-layer` 的值，DOM 序） */
  panelStack(): Promise<string[]>
  /** 此刻这条历史上的记号：对话页、那一摞页面、项目设置 */
  historyMarks(): Promise<{ chat: boolean; panel: string[]; project: boolean; length: number }>
  /** 文件页（最上面那一层）列出的行，DOM 序 */
  filesRows(): Promise<Array<{ kind: 'dir' | 'file'; path: string; meta: string | null }>>
  /** 文件页的空态是哪一种（`data-mobile-files-empty`）；没有 → null */
  filesEmpty(): Promise<'folder' | 'error' | 'search' | null>
  /** 文件页底部那行数量 */
  filesCount(): Promise<string>
  /** 某一层文件页（`data-mobile-panel-layer` 的值，缺省最上面那层）搜索框里的字；没有 → null */
  filesSearchValue(layer?: string): Promise<string | null>
  /** 文件页（最上面那一层）一行与搜索框的尺寸；那一行不在 → null */
  filesPageShot(path: string): Promise<FilesPageShot | null>
  /** 后台任务页的空态文字（`data-mobile-tasks-empty`）；没有 → null */
  tasksEmpty(): Promise<string | null>
  /** 后台任务页的行，DOM 序 */
  taskRows(): Promise<
    Array<{
      group: 'running' | 'finished'
      id: string
      kind: string
      status: string
      dot: string
      title: string
      meta: string
    }>
  >
  /** 任务详情页；没有 → null */
  taskDetail(): Promise<{
    kind: string
    id: string
    state: string
    action: 'stop' | 'dismiss'
    text: string
  } | null>
  /** 产物页的行（`group` = 那一组的会话 id） */
  artifactRows(): Promise<
    Array<{ key: string; name: string; title: string; meta: string; group: string }>
  >
  /** 产物详情页（`svg` = 里面画出了内联 svg）；没有 → null */
  artifactDetail(): Promise<{ name: string; svg: boolean } | null>
  /** 产物页的空态文字；没有 → null */
  artifactsEmpty(): Promise<string | null>
  /** 项目设置页；没有 → null */
  projectSettings(): Promise<{
    page: 'index' | 'prompt' | 'extensions' | 'knowledge'
    name: string | null
    path: string | null
    prompt: string | null
    rows: Array<{ id: string; value: string | null }>
  } | null>
  /**
   * 往推入页的一格里打字（可信输入）：先聚焦、全选，再插入 —— 原来的字被换掉。`filesSearch` 认最上面那一层
   */
  typeInto(
    field: 'filesSearch' | 'projectName' | 'projectPrompt' | 'browserNewTab' | 'browserSitesSearch',
    text: string
  ): Promise<void>
  /**
   * 设置分区列表里一行行尾的词或数（`data-settings-tab-value`）；那一行没有值 → null
   */
  settingsTabValue(id: string): Promise<string | null>
  /** 此刻这条历史上「浏览器」那一摞（`shuvixMobileBrowser`）；没有 → [] */
  browserHistoryStack(): Promise<string[]>
  /** 标签栏正中那一点此刻是不是被「浏览器」那几页（`data-mobile-page="browser"`）盖着 */
  browserCoversTabBar(): Promise<boolean>
  /** 「浏览器」那一摞挂着的层（`data-mobile-browser-layer` 的值，DOM 序）；没开 → [] */
  browserLayers(): Promise<string[]>
  /** 标签页列表（最上面那张推入页）里的行，DOM 序 */
  browserTabs(): Promise<MobileBrowserTabShot[]>
  /** 开新标签页那一格里的字；不在列表页 → null */
  browserNewTabValue(): Promise<string | null>
  /** 一个标签页那一页（最上面那张）；不是它 → null */
  browserTabPage(): Promise<MobileBrowserTabPageShot | null>
  /** agent 用着的页上先问的那一句（`data-browser-tab-agent-confirm` 的值：reload / close / navigate）；没开 → null */
  browserGuard(): Promise<string | null>
  /** 浏览器设置那一页「网站数据」行尾的数；没写 → null */
  browserSiteCount(): Promise<number | null>
  /** 网站数据列表里的行（DOM 序）；`empty` = 空态是哪一种（没有 → null） */
  browserSites(): Promise<{ rows: Array<{ site: string; meta: string }>; empty: string | null }>
  /**
   * 一个网站那一页（`data-mobile-browser-site-detail`）里嵌着的站点详情：它自己的返回键 / 网站名标题画没画、
   * 是不是空态、Cookie 的名字；不在 → null
   */
  browserSiteDetail(): Promise<{
    site: string
    ownBack: boolean
    ownHeading: boolean
    empty: boolean
    cookies: string[]
  } | null>
  /** 让焦点离开此刻聚焦的那一格（失焦即存的那几格） */
  blurActive(): Promise<void>
  /** 新建会话抽屉里的各项（DOM 序；id '' = 临时会话） */
  newChatTargets(): Promise<Array<{ id: string; label: string }>>
  /** 对话页里有没有笔记本编辑器（`.cm-editor`） */
  chatNotebook(): Promise<boolean>

  /** 日历开关的 aria-label */
  /** 会话页顶层此刻是哪种视图（`data-sidebar-view-switch` 的值）：sessions / inbox / calendar；没有切换 → '' */
  sessionsView(): Promise<string>
  /** 日历挂着没有、此刻看不看得见 */
  calendarState(): Promise<{ mounted: boolean; visible: boolean }>
  /** 日历里选中的那天（`data-day`）；日历不在 → null */
  calendarSelectedDay(): Promise<string | null>
  /** 日历当前月里可点的日子（`data-day`，不含相邻月份的） */
  calendarDays(): Promise<string[]>
  /** 日历里列出的会话行标题 */
  calendarRows(): Promise<string[]>

  /** 设置分区列表；不在列表视图 → [] */
  settingsTabs(): Promise<WebMobileSettingsTabShot[]>
  /** 叠放布局在不在 */
  settingsStacked(): Promise<boolean>
  /** 分区视图头部的名字（`data-settings-heading`：分区名，开着一项时是那一项的名字）；不在分区视图 → null */
  settingsHeader(): Promise<string | null>
  /** 返回键的文字、aria-label 与层级（`data-settings-level`：section / item）；没有 → null */
  settingsBackButton(): Promise<{ text: string; ariaLabel: string; level: string } | null>
  /** 叠放分区（提供商 / LLM 工具）的列表 / 详情；不在分区视图 → 列表、详情都 false */
  settingsSubView(): Promise<WebMobileSettingsSubView>
  /**
   * 叠放分区（列表或详情，哪个在就从哪个往上找）此刻真正在滚的那一层 —— 与产品同一条规则：自己或最近的祖先里
   * overflow-y 是 auto / scroll、而且 scrollHeight > clientHeight + 1 的那个。都没超出（没什么可滚）→ null
   */
  settingsSubScroll(): Promise<WebMobileSettingsScroll | null>
  /** 把叠放分区那一层（同上）滚到底，回滚到的位置；没有可滚的 → null */
  settingsSubScrollToBottom(): Promise<WebMobileSettingsScroll | null>
  /** 第一行 `data-settings-row` 的 flex-wrap，与它第一个孩子（标题那一栏）的 min-width / font-size */
  settingsRowStyle(): Promise<{
    flexWrap: string
    titleMinWidth: string
    titleFontSize: string
  } | null>

  /** 对话输入框（第一个 textarea）的计算字号；没有 → null */
  composerFontSize(): Promise<string | null>
  /**
   * 一条会话行（按标题）的高度：'list' 只在手机会话页的列表那一半里找，'document' 整页里第一条看得见的
   * （高 > 0；桌面布局的侧栏）。不在 / 看不见 → null
   */
  sessionRowHeight(title: string, scope: 'list' | 'document'): Promise<number | null>
  /**
   * 手机会话页进了一个项目之后那一页里三样东西的高度：底部工具栏里的「新对话」（`data-scope-new-chat`，`header`）、
   * 它的「项目知识库」文件夹行（`data-project-knowledge=<projectId>`）、按标题的一条会话行。
   * 哪一个不在 / 看不见 → 那一项 null
   */
  listGroupRhythm(
    project: { id: string; name: string },
    rowTitle: string
  ): Promise<{ header: number | null; knowledge: number | null; row: number | null }>
  /**
   * 输入卡片（`textarea.closest('.rounded-2xl')`）与它底部工具行里各控件的几何（视口坐标，CSS px）；
   * 卡片不在 → null。`modelName` = 模型选择器里显示的模型 id（按文字认那一格 span）
   */
  composerLayout(modelName: string): Promise<ComposerLayoutShot | null>
  /** 开着的触屏选择抽屉（`data-touch-sheet=<name>`）；不在 → null */
  touchSheet(name: 'model' | 'extensions'): Promise<TouchSheetShot | null>
  /** 此刻开着的触屏选择抽屉的名字（DOM 序） */
  touchSheetNames(): Promise<string[]>
  /** 开着的模型面板（`data-model-panel`）的计算 position 与它在不在触屏抽屉里；不在 → null */
  modelPanel(): Promise<{ position: string; inTouchSheet: boolean } | null>
  /** 长按「立即」弹出的菜单（`data-queue-menu`）里各档（DOM 序）；菜单不在 → null */
  queueMenu(): Promise<string[] | null>
  /**
   * 程序化点一下输入卡片里的控件（同 `{ composer }` 的认法）—— 给没有触屏模拟的桌面布局用；找不到 → 抛
   */
  composerClick(part: 'attach' | 'model' | 'extensions' | 'send' | 'steer' | 'ring'): Promise<void>
  /** 输入框的值（第一个 textarea；不在 → null） */
  composerValue(): Promise<string | null>
  /** 把焦点与光标放到输入框文末，经 CDP `Input.insertText` 打进一段文字（可信输入） */
  typeTrusted(text: string): Promise<void>
  /**
   * 可信的回车（CDP `Input.dispatchKeyEvent` keyDown 带 text '\r' + keyUp）：页面不拦的话浏览器自己在
   * textarea 里换行 —— chatPane.pressEnter 合成的 keydown 永远插不进换行
   */
  pressEnterTrusted(): Promise<void>
  /**
   * 对话滚动区里每个思考块（`data-thinking-block`，DOM 序）的几何：块高、到同一张卡终答正文（`.min-w-0 >
   * .markdown-body`）顶边的间距、里面那一格内容盒的排版（white-space / text-overflow / 宽度）与文字
   */
  thinkingShots(): Promise<ThinkingBlockShot[]>
  /** 程序化点一下终答正文为 `reply` 的那张卡里的思考块（切换展开）；找不到 → 抛 */
  clickThinking(reply: string): Promise<void>
  /** 对话滚动区此刻有没有横向溢出、是谁伸出去的（滚动区不在 → null） */
  conversationOverflow(): Promise<ConversationOverflowShot | null>
  /**
   * 对话滚动区里第一个步骤合并行（`data-step-group`）的头行：行本身、标签那一格（`data-step-label`）的
   * scrollWidth / clientWidth（前者大 = 截断了）、计数徽章（`data-group-count`）。没有 → null
   */
  stepGroupRow(): Promise<{
    row: BoxShot
    labelScrollWidth: number
    labelClientWidth: number
    count: BoxShot
  } | null>
  /** `.opacity-30`（专注模式压暗）的个数：'shell' 只数手机布局里的，'document' 整页 */
  dimmedCount(scope: 'shell' | 'document'): Promise<number>
  /**
   * 对话流里一条用户消息（`[data-msg-id=<msgId>]`）的气泡、气泡上方的 meta 行与其最后一枚标签、气泡下方操作行里
   * 的按钮（复制 / 回退，带计算 opacity）；消息或气泡不在 → null。桌面窗口与手机布局通用
   */
  userMessageShot(msgId: string): Promise<UserMessageShot | null>
  /** 一张助手卡（`[data-msg-id=<msgId>]`）操作行里的按钮（DOM 序）；卡或操作行不在 → [] */
  assistantActionsShot(msgId: string): Promise<AssistantActionShot[]>
  /** 那张卡的终答正文（`.min-w-0 > .markdown-body`）的盒子；不在 → null */
  replyBody(msgId: string): Promise<BoxShot | null>
  /**
   * 把鼠标挪到一个目标的中心（同 `tap` 的认法与命中检查；CDP `Input.dispatchMouseEvent` mouseMoved —— 真的悬停，
   * `:hover` 跟着变）；`null` = 挪到视口左上角 (1, 1)，离开对话流
   */
  hover(target: WebMobileTouchTarget | null): Promise<void>
  /** 输入卡片顶格的待处理面板（`[data-pending-inputs]`）与审批卡的选项行；面板不在 → null */
  pendingCard(): Promise<PendingCardShot | null>
  /**
   * 让焦点离开一切（`document.activeElement.blur()`，确认落在 body 上 —— 没落上就抛），再按一下可信的数字键
   * （CDP `Input.dispatchKeyEvent` keyDown 带 text + keyUp）
   */
  pressDigitOnBodyTrusted(digit: string): Promise<void>

  /**
   * 把 `navigator.clipboard.writeText` 换成记录器（并清空记录）—— 绝不写跑测试的人的剪贴板；`clipboardWrites`
   * 读记录（按次序）
   */
  stubClipboard(): Promise<void>
  clipboardWrites(): Promise<string[]>

  /**
   * 在 window 上挂一个 contextmenu 计数器（并归零）—— **捕获**阶段：菜单的处理函数（showContextMenu）会
   * stopPropagation，冒泡到 window 的那一程走不到；捕获阶段数得到页面里派发的每一次（我们合成的、浏览器自己的）
   */
  installContextMenuCounter(): Promise<void>
  contextMenuCount(): Promise<number>
  /** 浏览器历史：当前条目带不带手机布局的标记、历史长度 */
  history(): Promise<{ mark: boolean; length: number }>
  /** 同上，打开小组件时压的那条标记（`shuvixMobileWidget`） */
  widgetHistory(): Promise<{ mark: boolean; length: number }>
  /** 小组件页此刻是不是一个应用整屏开着（`data-widget-app-open`：页头与标签栏收起） */
  widgetAppOpen(): Promise<boolean>
  /** 底部标签栏此刻显示着（计算 display 不是 none）；不在 → false */
  tabBarShown(): Promise<boolean>
  /** 资料库顶层各导航行的组 key 与行尾的数（DOM 序；进了某一组时为空） */
  libraryNav(): Promise<Array<{ key: string; count: number | null }>>
  /**
   * 资料库此刻开着的那一页（`data-library-page`：组 key，或 `knowledge:<库的路径>`）：大标题、返回键上的字、各行
   * （标题 / 说明 / 有没有锁 / 行尾标签，DOM 序）、底部工具栏那句话、有没有「新建」与「⋯」。在顶层 → null
   */
  libraryPage(): Promise<{
    key: string
    title: string
    back: string
    rows: Array<{
      title: string
      description: string | null
      locked: boolean
      badge: string | null
    }>
    count: string
    hasNew: boolean
    hasMenu: boolean
  } | null>
}

export function webMobilePane(client: CdpClient): WebMobilePane {
  const SHELL = `document.querySelector('[data-mobile-shell]')`
  const PAGE = (key: string): string =>
    `document.querySelector('[data-mobile-page=${JSON.stringify(key)}]')`
  const MOBILE_LIST = `${PAGE('sessions')}?.querySelector('[data-mobile-list]')`
  const LIST = `[...(${MOBILE_LIST}?.children ?? [])].find((c) => !c.querySelector('.calendar-container'))`
  const CALENDAR = `[...(${MOBILE_LIST}?.children ?? [])].find((c) => c.querySelector('.calendar-container'))`
  // 标题那一格：单层的行在行的第一层 div 里，两层的行（手机会话列表）再深一层
  const ROW_TITLE = `((r) => (r.querySelector(':scope > div > span.truncate, :scope > div > div > span.truncate')?.textContent ?? '').trim())`
  const ROW_IN = (scope: string, title: string): string =>
    `[...((${scope})?.querySelectorAll('[data-session-row]') ?? [])].find((r) => ${ROW_TITLE}(r) === ${JSON.stringify(title)})`
  /** 顶层列表里一组的导航行（按组 key） */
  const NAV_ROW = (key: string): string =>
    `[...((${LIST})?.querySelectorAll('[data-group-nav]') ?? [])].find((h) => h.getAttribute('data-group-nav') === ${JSON.stringify(key)})`
  const SHEET = `document.querySelector('[data-bottom-sheet]')`
  /** 最上面那张看得见的推入页（垫在下面的层是 display: none，没有盒子） */
  const TOP_PANEL = `[...document.querySelectorAll('[data-mobile-panel]')].filter((p) => p.getClientRects().length > 0).at(-1)`
  const PANEL_FIELD = {
    filesSearch: `(${TOP_PANEL})?.querySelector('[data-mobile-files-search]')`,
    projectName: `(${TOP_PANEL})?.querySelector('[data-mobile-project-name]')`,
    projectPrompt: `(${TOP_PANEL})?.querySelector('[data-mobile-project-prompt]')`,
    browserNewTab: `(${TOP_PANEL})?.querySelector('[data-mobile-browser-new-tab-input]')`,
    browserSitesSearch: `(${TOP_PANEL})?.querySelector('[data-mobile-browser-sites-search]')`
  }
  const STACKED = `document.querySelector('[data-settings-stacked]')`
  const STACKED_LIST = `${STACKED}?.querySelector('[data-stacked-list]')`
  /** 叠放分区里真正在滚的那一层（stackedSettings.tsx 的 scrollerOf 同一条规则）；没有 → null */
  const SUB_SCROLLER = `(() => {
    const start = ${STACKED}?.querySelector('[data-stacked-list], [data-stacked-detail]')
    for (let node = start; node; node = node.parentElement) {
      const { overflowY } = getComputedStyle(node)
      if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) return node
    }
    return null
  })()`
  const SCROLL_SHOT = `((n) => (n ? { scrollTop: n.scrollTop, maxScrollTop: n.scrollHeight - n.clientHeight } : null))`
  /**
   * 元素的全部文字，连同开着的 shadow root 里的（文件树是 @pierre/trees，行都在 shadow DOM 里，
   * textContent 读不到）；style / script 不算
   */
  const DEEP_TEXT = `((root) => {
    let text = ''
    const walk = (node) => {
      if (node.nodeType === 3) {
        text += node.textContent
        return
      }
      if (node.nodeName === 'STYLE' || node.nodeName === 'SCRIPT') return
      if (node.shadowRoot) walk(node.shadowRoot)
      for (const child of node.childNodes) walk(child)
    }
    if (root) walk(root)
    return text.replace(/\\s+/g, ' ').trim()
  })`
  /** 输入区容器（移动端单行胶囊+轻浮状态条在 [data-chat-input-wrap] 内，桌面端在 .rounded-2xl 内） */
  const COMPOSER_CARD = `(document.querySelector('textarea:not([data-other-input])')?.closest('[data-chat-input-wrap]') ?? document.querySelector('textarea:not([data-other-input])')?.closest('.rounded-2xl'))`
  /** 输入卡片里的一个控件（见 WebMobileTouchTarget 的 `composer`） */
  const COMPOSER_PART = (
    part: 'attach' | 'model' | 'extensions' | 'send' | 'steer' | 'ring'
  ): string =>
    ({
      attach: `(${COMPOSER_CARD})?.querySelector('[data-attach-button]')`,
      model: `(${COMPOSER_CARD})?.querySelector('[data-model-trigger]')`,
      extensions: `(${COMPOSER_CARD})?.querySelector('[data-tool-picker] > button')`,
      send: `(${COMPOSER_CARD})?.querySelector('.lucide-send')?.closest('button')`,
      steer: `[...((${COMPOSER_CARD})?.querySelectorAll('[data-queue-tier="steer"]') ?? [])].find((b) => !b.closest('[data-queue-menu]'))`,
      ring: `(${COMPOSER_CARD})?.querySelector('[data-context-ring]')`
    })[part]
  /** 开着的触屏选择抽屉里的全部行（模型行 / 扩展行 / 知识库行，DOM 序） */
  const TOUCH_SHEET_ROWS = `[...document.querySelectorAll('[data-touch-sheet] [data-model-item], [data-touch-sheet] label[data-tool-item], [data-touch-sheet] label[data-knowledge-base]')]`
  const TOUCH_ROW_ID = `((r) => r.getAttribute('data-model-item') ?? r.getAttribute('data-tool-item') ?? r.getAttribute('data-knowledge-base') ?? '')`

  const elementOf = (target: WebMobileTouchTarget): string => {
    if ('tab' in target)
      return `document.querySelector('[data-mobile-tab=${JSON.stringify(target.tab)}]')`
    if ('sessionRow' in target) return ROW_IN(LIST, target.sessionRow)
    if ('listGroup' in target)
      return `${NAV_ROW(target.listGroup)}?.querySelector(':scope > button')`
    if ('scope' in target) return `document.querySelector('[data-mobile-scope-back]')`
    if ('view' in target)
      return `${PAGE('sessions')}?.querySelector('[data-sidebar-view=${JSON.stringify(target.view)}]')`
    if ('calendarRow' in target) return ROW_IN(CALENDAR, target.calendarRow)
    if ('calendarDay' in target)
      return `(${CALENDAR})?.querySelector('[data-day=${JSON.stringify(target.calendarDay)}] button')`
    if ('botGroup' in target)
      return `[...((${LIST})?.querySelectorAll('[data-bot-group]') ?? [])].find((g) => g.getAttribute('data-bot-group') === ${JSON.stringify(target.botGroup)})?.querySelector('div[class*="group/header"][data-group="bot"]')`
    if ('botFile' in target)
      return `(${LIST})?.querySelector('[data-bot-file=${JSON.stringify(target.botFile)}]')`
    if ('agentBuiltinRow' in target)
      return `${PAGE('library')}?.querySelector('[data-agent-builtin-row=${JSON.stringify(target.agentBuiltinRow)}]')`
    if ('libraryGroup' in target)
      return `${PAGE('library')}?.querySelector('[data-group-nav=${JSON.stringify(target.libraryGroup)}] > button')`
    if ('library' in target) {
      if (target.library === 'back')
        return `${PAGE('library')}?.querySelector('[data-mobile-library-back]')`
      return target.library === 'new'
        ? `document.querySelector('[data-mobile-library-toolbar-slot] [data-library-new]')`
        : `document.querySelector('[data-mobile-library-menu-slot] [data-library-menu]')`
    }
    if ('libraryRow' in target)
      return `[...(${PAGE('library')}?.querySelectorAll('[data-library-row]') ?? [])].find((r) => (r.querySelector('[data-library-row-title]')?.textContent ?? '').trim() === ${JSON.stringify(target.libraryRow)})`
    if ('widgetCard' in target)
      return `${PAGE('widgets')}?.querySelector('[data-widget-card=${JSON.stringify(target.widgetCard)}]')`
    if ('widgetCardCorner' in target)
      return `${PAGE('widgets')}?.querySelector('[data-widget-card=${JSON.stringify(target.widgetCardCorner)}]')`
    if ('widgetApp' in target) {
      const attr = { back: 'data-app-back', menu: 'data-app-menu' }[target.widgetApp]
      return `${PAGE('widgets')}?.querySelector('[data-panel-app][data-foreground] [${attr}]')`
    }
    if ('widgetAppMenu' in target)
      return `document.querySelector('[data-mobile-pulldown] [data-mobile-menu-item=${JSON.stringify(target.widgetAppMenu)}]')`
    if ('chat' in target) {
      const attr = {
        back: 'data-mobile-back',
        title: 'data-mobile-chat-title',
        menu: 'data-mobile-chat-menu'
      }[target.chat]
      return `${PAGE('chat')}?.querySelector('[${attr}]')`
    }
    if ('chatMenu' in target)
      return `document.querySelector('[data-mobile-pulldown] [data-mobile-menu-item=${JSON.stringify(target.chatMenu)}]')`
    if ('details' in target) {
      const attr =
        target.details === 'back' ? 'data-mobile-details-back' : 'data-mobile-detail-delete'
      return `document.querySelector('[data-mobile-details] [${attr}]')`
    }
    if ('detailRow' in target)
      return `document.querySelector('[data-mobile-details] [data-mobile-detail-row=${JSON.stringify(target.detailRow)}]')`
    if ('emptyRow' in target)
      return `document.querySelector('[data-mobile-empty-chat] [data-mobile-empty-row=${JSON.stringify(target.emptyRow)}]')`
    if ('propertyCard' in target) return `${PAGE('chat')}?.querySelector('.cm-shuvix-fmcard-head')`
    if ('sessions' in target) {
      return `${PAGE('sessions')}?.querySelector('[data-mobile-new-chat]')`
    }
    if ('newChatTarget' in target)
      return `[...document.querySelectorAll('[data-mobile-new-chat-target]')].find((b) => b.getAttribute('data-mobile-new-chat-target') === ${JSON.stringify(target.newChatTarget)})`
    if ('settingsTab' in target)
      return `${STACKED}?.querySelector('[data-settings-tab=${JSON.stringify(target.settingsTab)}]')`
    if ('settingsBack' in target) return `${STACKED}?.querySelector('[data-settings-back]')`
    if ('settingsProviderRow' in target)
      return `${STACKED_LIST}?.querySelector('[data-provider-row=${JSON.stringify(target.settingsProviderRow)}]')`
    if ('settingsProviderToggle' in target)
      return `${STACKED_LIST}?.querySelector('[data-provider-toggle=${JSON.stringify(target.settingsProviderToggle)}]')`
    if ('settingsToolRow' in target)
      return `${STACKED_LIST}?.querySelector('[data-tool-row=${JSON.stringify(target.settingsToolRow)}]')`
    if ('composer' in target) return COMPOSER_PART(target.composer)
    if ('touchSheetBackdrop' in target)
      return `document.querySelector('[data-touch-sheet=${JSON.stringify(target.touchSheetBackdrop)}] [data-touch-sheet-backdrop]')`
    if ('touchSheetItem' in target) {
      const row = `${TOUCH_SHEET_ROWS}.find((r) => ${TOUCH_ROW_ID}(r) === ${JSON.stringify(target.touchSheetItem)})`
      return target.checkbox ? `(${row})?.querySelector('input[type="checkbox"]')` : row
    }
    if ('queueMenuTier' in target)
      return `document.querySelector('[data-queue-menu] [data-queue-tier=${JSON.stringify(target.queueMenuTier)}]')`
    if ('userBubble' in target)
      return `document.querySelector('[data-msg-id=${JSON.stringify(target.userBubble)}] [data-user-bubble]')`
    if ('replyBody' in target)
      return `document.querySelector('[data-msg-id=${JSON.stringify(target.replyBody)}] .min-w-0 > .markdown-body')`
    if ('pendingOption' in target)
      return `document.querySelector('[data-pending-inputs] [data-ask-option=${JSON.stringify(target.pendingOption)}]')`
    if ('panel' in target) return `(${TOP_PANEL})?.querySelector('[data-mobile-panel-back]')`
    if ('filesRow' in target)
      return `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-file-row]') ?? [])].find((r) => r.getAttribute('data-file-path') === ${JSON.stringify(target.filesRow.replace(/\/+$/, ''))})`
    if ('filesMenu' in target) return `(${TOP_PANEL})?.querySelector('[data-mobile-files-menu]')`
    if ('filesMenuItem' in target)
      return `document.querySelector('[data-mobile-pulldown] [data-mobile-menu-item=${JSON.stringify(target.filesMenuItem)}]')`
    if ('filesSearch' in target) return PANEL_FIELD.filesSearch
    if ('filesSearchClear' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-files-search-clear]')`
    if ('taskRow' in target)
      return `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-task-row]') ?? [])].find((r) => r.getAttribute('data-task-id') === ${JSON.stringify(target.taskRow)})`
    if ('taskAction' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-task-${target.taskAction}]')`
    if ('tasks' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-tasks-${target.tasks}]')`
    if ('artifactRow' in target)
      return `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-artifact-row]') ?? [])].find((r) => r.getAttribute('data-mobile-artifact-row') === ${JSON.stringify(target.artifactRow)})`
    if ('projectRow' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-project-row=${JSON.stringify(target.projectRow)}]')`
    if ('project' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-project-${target.project}]')`
    if ('domMenuItem' in target)
      return `[...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((b) => (b.textContent ?? '').trim() === ${JSON.stringify(target.domMenuItem)})`
    if ('browserTab' in target)
      return `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-browser-tab]') ?? [])].find((r) => r.getAttribute('data-mobile-browser-tab') === ${JSON.stringify(target.browserTab)})`
    if ('browserList' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-browser-${target.browserList === 'open' ? 'new-tab-open' : 'open-settings'}]')`
    if ('browserTabAction' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-browser-tab-${target.browserTabAction}]')`
    if ('browserSettings' in target)
      return `(${TOP_PANEL})?.querySelector('[data-mobile-browser-open-sites]')`
    if ('browserSite' in target)
      return `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-browser-site]') ?? [])].find((r) => r.getAttribute('data-mobile-browser-site') === ${JSON.stringify(target.browserSite)})`
    if ('browserSiteData' in target)
      return `(${TOP_PANEL})?.querySelector('[data-site-data-${target.browserSiteData}="site"]')`
    return `${SHEET}?.querySelector('[data-bottom-sheet-backdrop]')`
  }

  /**
   * 滚进视口后元素中心的坐标（CSS 像素）。遮罩点它最上面那一截（下半部分压着抽屉面板），`widgetCardCorner` 点卡片
   * 右上角往里 CARD_CORNER_INSET（命中检查照旧：悬浮按钮在卡片里面，落在它上面也算命中 —— 断的是点下去的结果）。
   * 等到中心那一点确实落在这个元素上、而且不再挪动（被折叠、被遮住、还在动就一直等，超时抛 —— 带上遮住它的
   * 那个元素）
   */
  const pointOf = async (target: WebMobileTouchTarget): Promise<{ x: number; y: number }> => {
    const what = JSON.stringify(target)
    /** 最近一次「中心落在别的元素上」时那个元素（展开 / 滑入动画还没走完时会这样，等它走完） */
    let covered = ''
    /**
     * 上一轮量到的中心：要连着两轮落在同一点才点 —— 列表刚上屏时还会挪（项目到货后项目组一次性收起，
     * 下面的行整体上移），按下与松开之间行挪了位，click 就落到了它们共同的祖先上
     */
    let prev = ''
    try {
      return await until(async () => {
        const point = await client.eval<{
          x: number
          y: number
          hit: boolean
          info: string
        } | null>(`(() => {
          const el = ${elementOf(target)}
          if (!el) return null
          el.scrollIntoView({ block: 'center', inline: 'center' })
          const r = el.getBoundingClientRect()
          if (r.width === 0 || r.height === 0) return null
          const x = ${'widgetCardCorner' in target ? `r.right - ${CARD_CORNER_INSET}` : 'r.left + r.width / 2'}
          const y = ${'sheetBackdrop' in target || 'touchSheetBackdrop' in target ? 'r.top + 40' : 'widgetCardCorner' in target ? `r.top + ${CARD_CORNER_INSET}` : 'r.top + r.height / 2'}
          // 在元素自己的树里命中：shadow DOM 里的元素（文件树的行），document.elementFromPoint 只回到宿主
          const root = el.getRootNode()
          const at = (typeof root.elementFromPoint === 'function' ? root : document).elementFromPoint(x, y)
          return {
            x,
            y,
            hit: !!at && (at === el || el.contains(at)),
            info: at ? at.outerHTML.slice(0, 160) : 'nothing'
          }
        })()`)
        if (!point) return null
        if (!point.hit) {
          covered = point.info
          prev = ''
          return null
        }
        const key = `${point.x},${point.y}`
        if (key !== prev) {
          prev = key
          return null
        }
        return { x: point.x, y: point.y }
      }, `touch target ${what} on screen, uncovered and settled`)
    } catch (e) {
      throw new Error(
        `${(e as Error).message}${covered ? `\ncovered at its centre by ${covered}` : ''}`
      )
    }
  }

  const touch = (type: string, points: Array<{ x: number; y: number }>): Promise<unknown> =>
    client.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: 1 }))
    })

  return {
    shellPresent: () => client.eval<boolean>(`!!${SHELL}`),
    viewportMeta: () =>
      client.eval<string | null>(
        `document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? null`
      ),
    tabs: () =>
      client.eval<WebMobileTabShot[]>(
        `[...document.querySelectorAll('[data-mobile-tab]')].map((b) => ({
          key: b.getAttribute('data-mobile-tab') ?? '',
          label: (b.textContent ?? '').trim(),
          current: b.getAttribute('aria-current') === 'page'
        }))`
      ),
    activeTab: () =>
      client.eval<string | null>(
        `document.querySelector('[data-mobile-tab][aria-current="page"]')?.getAttribute('data-mobile-tab') ?? null`
      ),
    mountedPages: () =>
      client.eval<string[]>(
        `[...document.querySelectorAll('[data-mobile-page]')].map((p) => p.getAttribute('data-mobile-page') ?? '')`
      ),
    pageDisplays: () =>
      client.eval<Record<string, string>>(
        `Object.fromEntries([...document.querySelectorAll('[data-mobile-page]')].map((p) => [
          p.getAttribute('data-mobile-page') ?? '',
          getComputedStyle(p).display
        ]))`
      ),
    tabsLayer: () =>
      client.eval<{ ariaHidden: string | null; visibility: string } | null>(`(() => {
        const layer = document.querySelector('[data-mobile-tabbar]')?.parentElement
        if (!layer) return null
        return { ariaHidden: layer.getAttribute('aria-hidden'), visibility: getComputedStyle(layer).visibility }
      })()`),
    groupsIn: (page) =>
      client.eval<string[]>(
        `[...((${page === 'sessions' ? LIST : PAGE(page)})?.querySelectorAll('[data-group]') ?? [])].map(
          (g) => g.getAttribute('data-group') ?? ''
        )`
      ),
    desktopChromeIn: (page) =>
      client.eval<{ settingsRow: boolean; dragStrip: boolean }>(`(() => {
        const p = ${PAGE(page)}
        return {
          settingsRow: !!p?.querySelector('[data-sidebar-settings]'),
          dragStrip: !!p?.querySelector('.titlebar-drag')
        }
      })()`),
    documentGroups: () =>
      client.eval<string[]>(
        `[...document.querySelectorAll('[data-group]')].map((g) => g.getAttribute('data-group') ?? '')`
      ),
    sidebarSettingsRow: () =>
      client.eval<boolean>(`!!document.querySelector('[data-sidebar-settings]')`),
    listRows: () =>
      client.eval<string[]>(
        `[...((${LIST})?.querySelectorAll('[data-session-row]') ?? [])].map(${ROW_TITLE})`
      ),
    listNavGroups: () =>
      client.eval<string[]>(
        `[...((${LIST})?.querySelectorAll('[data-group-nav]') ?? [])].map((h) => h.getAttribute('data-group-nav') ?? '')`
      ),
    listScope: () =>
      client.eval<string | null>(`(() => {
        return (${LIST})?.querySelector('[data-scope-list]')?.getAttribute('data-scope-list') ?? null
      })()`),
    listNavLabel: (key) =>
      client.eval<string | null>(
        `(${NAV_ROW(key)})?.querySelector(':scope > button > span.truncate')?.textContent?.trim() ?? null`
      ),
    listNavCount: (key) =>
      client.eval<number | null>(`(() => {
        const row = ${NAV_ROW(key)}
        if (!row) return null
        return Number(row.querySelector('[data-group-count]')?.textContent ?? 0)
      })()`),
    scopeToolbar: () =>
      client.eval<{
        count: string
        filter: boolean
        newChat: boolean
        menu: boolean
      } | null>(`(() => {
        const slot = document.querySelector('[data-mobile-scope-toolbar-slot]')
        const bar = slot?.querySelector('[data-scope-toolbar]')
        if (!slot || !bar || getComputedStyle(slot).display === 'none') return null
        return {
          count: (bar.querySelector('[data-scope-count]')?.textContent ?? '').trim(),
          filter: bar.querySelector('[data-scope-filter]')?.getAttribute('aria-pressed') === 'true',
          newChat: !!bar.querySelector('[data-scope-new-chat]'),
          menu: !!document.querySelector('[data-mobile-scope-menu-slot] [data-scope-menu]')
        }
      })()`),
    listScopeTitle: () =>
      client.eval<string | null>(
        `(document.querySelector('[data-mobile-scope-title] h1')?.textContent ?? null)`
      ),
    tempSectionShown: () =>
      client.eval<boolean>(`!!(${LIST})?.querySelector('[data-group="temp"].sb-section')`),
    listRowDetail: (title) =>
      client.eval<{ time: string; preview: string | null } | null>(`(() => {
        const row = ${ROW_IN(LIST, title)}
        if (!row) return null
        return {
          time: (row.querySelector('[data-session-time]')?.textContent ?? '').trim(),
          preview: row.querySelector('[data-session-preview]')?.textContent?.trim() ?? null
        }
      })()`),

    tap: async (target, opts = {}) => {
      const p = await pointOf(target)
      await touch('touchStart', [p])
      await sleep(opts.holdMs ?? 60)
      await touch('touchEnd', [])
    },
    longPress: async (target, ms = 800, moveBy) => {
      const p = await pointOf(target)
      await touch('touchStart', [p])
      if (moveBy) {
        await sleep(100)
        await touch('touchMove', [{ x: p.x + moveBy.dx, y: p.y + moveBy.dy }])
        await sleep(Math.max(0, ms - 100))
      } else {
        await sleep(ms)
      }
      await touch('touchEnd', [])
    },
    pressEscape: async () => {
      const base = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
      await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    },

    chatOpen: () => client.eval<boolean>(`!!${PAGE('chat')}`),
    chatHeader: () =>
      client.eval<{
        backCount: number | null
        subtitle: string
        state: 'waiting' | 'replying' | null
      } | null>(`(() => {
        const header = ${PAGE('chat')}?.querySelector('[data-mobile-chat-header]')
        if (!header) return null
        const count = header.querySelector('[data-mobile-back-count]')
        return {
          backCount: count ? Number((count.textContent ?? '').trim()) : null,
          subtitle: (header.querySelector('[data-mobile-chat-subtitle]')?.textContent ?? '').trim(),
          state: header.querySelector('[data-mobile-chat-state]')?.getAttribute('data-mobile-chat-state') ?? null
        }
      })()`),
    chatMenu: () =>
      client.eval<Array<{
        id: string
        label: string
        count: number | null
        disabled: boolean
      }> | null>(`(() => {
        const menu = document.querySelector('[data-mobile-pulldown]')
        if (!menu) return null
        return [...menu.querySelectorAll('[data-mobile-menu-item]')].map((b) => {
          const count = b.querySelector('[data-mobile-menu-count]')
          return {
            id: b.getAttribute('data-mobile-menu-item') ?? '',
            label: (b.querySelector('span')?.textContent ?? '').trim(),
            count: count ? Number((count.textContent ?? '').trim()) : null,
            disabled: b.disabled === true
          }
        })
      })()`),
    detailsBackLabel: () =>
      client.eval<string | null>(
        `document.querySelector('[data-mobile-details] [data-mobile-details-back]')?.textContent?.trim() ?? null`
      ),
    emptyChat: () =>
      client.eval<{
        rows: Array<{ section: string; value: string }>
        desktopConfig: boolean
      } | null>(`(() => {
        const root = document.querySelector('[data-mobile-empty-chat]')
        if (!root) return null
        return {
          rows: [...root.querySelectorAll('[data-mobile-empty-row]')].map((r) => ({
            section: r.getAttribute('data-mobile-empty-row') ?? '',
            value: (r.querySelector('[data-mobile-empty-value]')?.textContent ?? '').trim()
          })),
          desktopConfig: !!root.querySelector('[data-acl-entry]')
        }
      })()`),
    propertyCard: () =>
      client.eval<{
        compact: boolean
        open: boolean
        summary: string
        visibleRows: number
      } | null>(`(() => {
        const card = ${PAGE('chat')}?.querySelector('.cm-shuvix-fmcard')
        if (!card) return null
        return {
          compact: card.classList.contains('is-compact'),
          open: card.getAttribute('data-open') === 'true',
          summary: (card.querySelector('.cm-shuvix-fmcard-summary')?.textContent ?? '').trim(),
          visibleRows: [...card.querySelectorAll('.cm-shuvix-fmcard-row')].filter(
            (r) => r.getClientRects().length > 0
          ).length
        }
      })()`),
    details: () =>
      client.eval<{
        page: string
        title: string
        name: string | null
        location: string | null
        rows: Array<{ section: string; count: number | null }>
        sectionText: string | null
      } | null>(`(() => {
        const root = document.querySelector('[data-mobile-details]')
        if (!root) return null
        const section = root.querySelector('[data-mobile-detail-section]')
        return {
          page: root.getAttribute('data-mobile-details') ?? '',
          title: (root.querySelector('[data-mobile-details-title]')?.textContent ?? '').trim(),
          name: root.querySelector('[data-mobile-detail-name]')?.value ?? null,
          location: root.querySelector('[data-mobile-detail-location]')?.textContent?.trim() ?? null,
          rows: [...root.querySelectorAll('[data-mobile-detail-row]')].map((r) => {
            const count = r.querySelector('[data-mobile-detail-count]')
            return {
              section: r.getAttribute('data-mobile-detail-row') ?? '',
              count: count ? Number((count.textContent ?? '').trim()) : null
            }
          }),
          sectionText: section ? (section.textContent ?? '').replace(/\\s+/g, ' ').trim() : null
        }
      })()`),
    chatTitle: () =>
      client.eval<string>(
        `(${PAGE('chat')}?.querySelector('[data-mobile-chat-title] > span')?.textContent ?? '').trim()`
      ),
    chatAgentChip: () =>
      client.eval<boolean>(`!!${PAGE('chat')}?.querySelector('[data-agent-chip]')`),
    agentChipAnywhere: () => client.eval<boolean>(`!!document.querySelector('[data-agent-chip]')`),
    desktopHeaderControls: () =>
      client.eval<{ openBrowserWindow: boolean; sideToggles: number }>(`({
        openBrowserWindow: !!document.querySelector('[data-open-browser-window]'),
        sideToggles: document.querySelectorAll('button[data-side]').length
      })`),
    sheet: () =>
      client.eval<{ title: string; text: string } | null>(`(() => {
        const panel = ${SHEET}?.querySelector('[role="dialog"]')
        if (!panel) return null
        // 面板 = 把手 + 标题（有的话）+ 正文：标题是正文之前、把手之后的那一格
        const body = panel.lastElementChild
        const title = body?.previousElementSibling
        return {
          title: title && title !== panel.firstElementChild ? (title.textContent ?? '').trim() : '',
          text: ${DEEP_TEXT}(body)
        }
      })()`),
    panel: () =>
      client.eval<MobilePanelShot | null>(`(() => {
        const p = ${TOP_PANEL}
        if (!p) return null
        const text = (sel) => {
          const el = p.querySelector(':scope > ' + sel)
          return el ? (el.textContent ?? '').trim() : null
        }
        return {
          kind: p.getAttribute('data-mobile-panel') ?? '',
          title: text('[data-mobile-panel-title]') ?? '',
          subtitle: text('[data-mobile-panel-subtitle]'),
          backLabel: (p.querySelector('[data-mobile-panel-back]')?.textContent ?? '').trim(),
          toolbar: text('[data-mobile-panel-toolbar]')
        }
      })()`),
    panelStack: () =>
      client.eval<string[]>(
        `[...document.querySelectorAll('[data-mobile-panel-layer]')].map((l) => l.getAttribute('data-mobile-panel-layer') ?? '')`
      ),
    historyMarks: () =>
      client.eval<{ chat: boolean; panel: string[]; project: boolean; length: number }>(
        `({
          chat: !!history.state?.shuvixMobileChat,
          panel: Array.isArray(history.state?.shuvixMobilePanel) ? history.state.shuvixMobilePanel : [],
          project: !!history.state?.shuvixMobileProject,
          length: history.length
        })`
      ),
    filesRows: () =>
      client.eval<Array<{ kind: 'dir' | 'file'; path: string; meta: string | null }>>(
        `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-file-row]') ?? [])].map((r) => ({
          kind: r.getAttribute('data-mobile-file-row'),
          path: r.getAttribute('data-file-path') ?? '',
          meta: r.querySelector('[data-file-meta]')?.textContent?.trim() ?? null
        }))`
      ),
    filesEmpty: () =>
      client.eval<'folder' | 'error' | 'search' | null>(
        `(${TOP_PANEL})?.querySelector('[data-mobile-files-empty]')?.getAttribute('data-mobile-files-empty') ?? null`
      ),
    filesCount: () =>
      client.eval<string>(
        `((${TOP_PANEL})?.querySelector('[data-mobile-files-count]')?.textContent ?? '').trim()`
      ),
    filesSearchValue: (layer) =>
      client.eval<string | null>(
        layer === undefined
          ? `${PANEL_FIELD.filesSearch}?.value ?? null`
          : `[...document.querySelectorAll('[data-mobile-panel-layer]')].find((l) => l.getAttribute('data-mobile-panel-layer') === ${JSON.stringify(layer)})?.querySelector('[data-mobile-files-search]')?.value ?? null`
      ),
    filesPageShot: (path) =>
      client.eval<FilesPageShot | null>(`(() => {
        const p = ${TOP_PANEL}
        const row = [...(p?.querySelectorAll('[data-mobile-file-row]') ?? [])].find((r) => r.getAttribute('data-file-path') === ${JSON.stringify(path)})
        if (!p || !row) return null
        const name = row.querySelector('span.truncate')
        const input = p.querySelector('[data-mobile-files-search]')
        const doc = document.documentElement
        return {
          rowHeight: row.getBoundingClientRect().height,
          nameFontSize: name ? getComputedStyle(name).fontSize : null,
          searchFontSize: input ? getComputedStyle(input).fontSize : null,
          overflowX: p.scrollWidth > p.clientWidth + 1 || doc.scrollWidth > doc.clientWidth + 1
        }
      })()`),
    tasksEmpty: () =>
      client.eval<string | null>(
        `document.querySelector('[data-mobile-tasks-empty]')?.textContent?.trim() ?? null`
      ),
    taskRows: () =>
      client.eval(
        `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-task-row]') ?? [])].map((r) => ({
          group: r.closest('[data-mobile-task-group]')?.getAttribute('data-mobile-task-group') ?? '',
          id: r.getAttribute('data-task-id') ?? '',
          kind: r.getAttribute('data-mobile-task-row') ?? '',
          status: r.getAttribute('data-task-status') ?? '',
          dot: r.querySelector('[data-task-dot]')?.getAttribute('data-task-dot') ?? '',
          title: (r.querySelector('span > span')?.textContent ?? '').trim(),
          meta: (r.querySelector('[data-task-meta]')?.textContent ?? '').trim()
        }))`
      ),
    taskDetail: () =>
      client.eval(`(() => {
        const p = ${TOP_PANEL}
        const body = p?.querySelector('[data-mobile-task-detail]')
        if (!p || !body) return null
        return {
          kind: body.getAttribute('data-mobile-task-detail') ?? '',
          id: body.getAttribute('data-task-id') ?? '',
          state: p.querySelector('[data-mobile-task-state]')?.getAttribute('data-mobile-task-state') ?? '',
          action: p.querySelector('[data-mobile-task-stop]') ? 'stop' : 'dismiss',
          text: (body.textContent ?? '').replace(/\\s+/g, ' ').trim()
        }
      })()`),
    artifactRows: () =>
      client.eval(
        `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-artifact-row]') ?? [])].map((r) => ({
          key: r.getAttribute('data-artifact-key') ?? '',
          name: r.getAttribute('data-mobile-artifact-row') ?? '',
          title: (r.querySelector('span > span')?.textContent ?? '').trim(),
          meta: (r.querySelector('[data-artifact-meta]')?.textContent ?? '').trim(),
          group: r.closest('[data-mobile-artifact-group]')?.getAttribute('data-mobile-artifact-group') ?? ''
        }))`
      ),
    artifactDetail: () =>
      client.eval<{ name: string; svg: boolean } | null>(`(() => {
        const body = (${TOP_PANEL})?.querySelector('[data-mobile-artifact-detail]')
        if (!body) return null
        return {
          name: body.getAttribute('data-mobile-artifact-detail') ?? '',
          svg: !!body.querySelector('svg[viewBox]:not(.lucide)')
        }
      })()`),
    artifactsEmpty: () =>
      client.eval<string | null>(
        `document.querySelector('[data-mobile-artifacts-empty]')?.textContent?.trim() ?? null`
      ),
    projectSettings: () =>
      client.eval(`(() => {
        const p = ${TOP_PANEL}
        const kind = p?.getAttribute('data-mobile-panel') ?? ''
        if (!p || !kind.startsWith('project-')) return null
        return {
          page: kind.slice('project-'.length),
          name: p.querySelector('[data-mobile-project-name]')?.value ?? null,
          path: p.querySelector('[data-mobile-project-path]')?.textContent?.trim() ?? null,
          prompt: p.querySelector('[data-mobile-project-prompt]')?.value ?? null,
          rows: [...p.querySelectorAll('[data-mobile-project-row]')].map((r) => ({
            id: r.getAttribute('data-mobile-project-row') ?? '',
            value: r.querySelector('[data-mobile-project-value]')?.textContent?.trim() ?? null
          }))
        }
      })()`),
    typeInto: async (field, text) => {
      const focused = await client.eval<boolean>(`(() => {
        const el = ${PANEL_FIELD[field]}
        if (!el) return false
        el.focus()
        el.select()
        return document.activeElement === el
      })()`)
      if (!focused) throw new Error(`no ${field} field to type into`)
      await client.send('Input.insertText', { text })
    },
    blurActive: async () => {
      await client.eval(`(document.activeElement?.blur?.(), true)`)
    },
    settingsTabValue: (id) =>
      client.eval<string | null>(`(() => {
        const value = ${STACKED}?.querySelector('[data-settings-tab=${JSON.stringify(id)}] [data-settings-tab-value]')
        return value ? (value.textContent ?? '').trim() : null
      })()`),
    browserHistoryStack: () =>
      client.eval<string[]>(
        `Array.isArray(history.state?.shuvixMobileBrowser) ? history.state.shuvixMobileBrowser : []`
      ),
    browserCoversTabBar: () =>
      client.eval<boolean>(`(() => {
        const nav = document.querySelector('[data-mobile-tabbar]')
        if (!nav) return false
        const r = nav.getBoundingClientRect()
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return !!at?.closest('[data-mobile-page="browser"]')
      })()`),
    browserLayers: () =>
      client.eval<string[]>(
        `[...document.querySelectorAll('[data-mobile-browser-layer]')].map((l) => l.getAttribute('data-mobile-browser-layer') ?? '')`
      ),
    browserTabs: () =>
      client.eval<MobileBrowserTabShot[]>(
        `[...((${TOP_PANEL})?.querySelectorAll('[data-mobile-browser-tab]') ?? [])].map((r) => {
          const meta = r.querySelector('[data-tab-meta]')
          return {
            id: r.getAttribute('data-mobile-browser-tab') ?? '',
            title: (r.querySelector('span.block')?.textContent ?? '').trim(),
            meta: meta ? (meta.textContent ?? '').trim() : null,
            crashed: r.getAttribute('data-tab-crashed') === 'true',
            agent: r.getAttribute('data-tab-agent')
          }
        })`
      ),
    browserNewTabValue: () =>
      client.eval<string | null>(`(${PANEL_FIELD.browserNewTab})?.value ?? null`),
    browserTabPage: () =>
      client.eval<MobileBrowserTabPageShot | null>(`(() => {
        const detail = (${TOP_PANEL})?.querySelector('[data-mobile-browser-tab-detail]')
        if (!detail) return null
        const shot = detail.querySelector('[data-mobile-browser-screenshot]')
        const agent = detail.querySelector('[data-mobile-browser-tab-agent] span.flex-1')
        return {
          id: detail.getAttribute('data-mobile-browser-tab-detail') ?? '',
          screenshot: shot ? shot.getAttribute('data-mobile-browser-screenshot') : null,
          image: (shot?.querySelector('[data-mobile-browser-screenshot-image]')?.getAttribute('src') ?? '').startsWith('data:'),
          agent: agent ? (agent.textContent ?? '').trim() : null,
          openSession: !!detail.querySelector('[data-mobile-browser-tab-open-session]')
        }
      })()`),
    browserGuard: () =>
      client.eval<string | null>(
        `document.querySelector('[data-browser-tab-agent-confirm]')?.getAttribute('data-browser-tab-agent-confirm') ?? null`
      ),
    browserSiteCount: () =>
      client.eval<number | null>(`(() => {
        const count = (${TOP_PANEL})?.querySelector('[data-mobile-browser-site-count]')
        return count ? Number(count.textContent) : null
      })()`),
    browserSites: () =>
      client.eval<{ rows: Array<{ site: string; meta: string }>; empty: string | null }>(`(() => {
        const p = ${TOP_PANEL}
        return {
          rows: [...(p?.querySelectorAll('[data-mobile-browser-site]') ?? [])].map((r) => ({
            site: r.getAttribute('data-mobile-browser-site') ?? '',
            meta: (r.querySelector('[data-site-meta]')?.textContent ?? '').trim()
          })),
          empty: p?.querySelector('[data-mobile-browser-sites-empty]')?.getAttribute('data-mobile-browser-sites-empty') ?? null
        }
      })()`),
    browserSiteDetail: () =>
      client.eval<{
        site: string
        ownBack: boolean
        ownHeading: boolean
        empty: boolean
        cookies: string[]
      } | null>(`(() => {
        const root = (${TOP_PANEL})?.querySelector('[data-mobile-browser-site-detail] [data-site-details]')
        if (!root) return null
        return {
          site: root.getAttribute('data-site-details') ?? '',
          ownBack: !!root.querySelector('[data-site-details-back]'),
          ownHeading: !!root.querySelector('h2'),
          empty: !!root.querySelector('[data-site-details-empty]'),
          cookies: [...root.querySelectorAll('[data-site-cookie]')].map((c) => c.getAttribute('data-site-cookie') ?? '')
        }
      })()`),
    newChatTargets: () =>
      client.eval<Array<{ id: string; label: string }>>(
        `[...document.querySelectorAll('[data-mobile-new-chat-target]')].map((b) => ({
          id: b.getAttribute('data-mobile-new-chat-target') ?? '',
          label: (b.textContent ?? '').trim()
        }))`
      ),
    chatNotebook: () => client.eval<boolean>(`!!${PAGE('chat')}?.querySelector('.cm-editor')`),

    sessionsView: () =>
      client.eval<string>(
        `${PAGE('sessions')}?.querySelector('[data-sidebar-view-switch]')?.getAttribute('data-sidebar-view-switch') ?? ''`
      ),
    calendarState: () =>
      client.eval<{ mounted: boolean; visible: boolean }>(`(() => {
        const cal = ${CALENDAR}
        return { mounted: !!cal, visible: !!cal && getComputedStyle(cal).display !== 'none' }
      })()`),
    calendarSelectedDay: () =>
      client.eval<string | null>(
        `(${CALENDAR})?.querySelector('[data-day][data-selected="true"]')?.getAttribute('data-day') ?? null`
      ),
    calendarDays: () =>
      client.eval<string[]>(
        `[...((${CALENDAR})?.querySelectorAll('[data-day]:not([data-outside]) button') ?? [])].map(
          (b) => b.closest('[data-day]')?.getAttribute('data-day') ?? ''
        )`
      ),
    calendarRows: () =>
      client.eval<string[]>(
        `[...((${CALENDAR})?.querySelectorAll('[data-session-row]') ?? [])].map(${ROW_TITLE})`
      ),

    settingsTabs: () =>
      client.eval<WebMobileSettingsTabShot[]>(
        `[...(${STACKED}?.querySelectorAll('[data-settings-tab]') ?? [])].map((b) => {
          const tag = b.querySelector('[data-experimental]')
          const label = [...b.querySelectorAll('span')].find((s) => s.className.includes('truncate'))
          return {
            id: b.getAttribute('data-settings-tab') ?? '',
            label: (label?.textContent ?? '').trim(),
            experimental: tag ? (tag.textContent ?? '').trim() : null
          }
        })`
      ),
    settingsStacked: () => client.eval<boolean>(`!!${STACKED}`),
    settingsHeader: () =>
      client.eval<string | null>(`(() => {
        const heading = ${STACKED}?.querySelector('[data-settings-heading]')
        return heading ? (heading.textContent ?? '').trim() : null
      })()`),
    settingsBackButton: () =>
      client.eval<{ text: string; ariaLabel: string; level: string } | null>(`(() => {
        const back = ${STACKED}?.querySelector('[data-settings-back]')
        if (!back) return null
        return {
          text: (back.textContent ?? '').trim(),
          ariaLabel: back.getAttribute('aria-label') ?? '',
          level: back.getAttribute('data-settings-level') ?? ''
        }
      })()`),
    settingsSubView: () =>
      client.eval<WebMobileSettingsSubView>(`(() => {
        const list = ${STACKED_LIST}
        return {
          list: !!list,
          rows: [...(list?.querySelectorAll('[data-stacked-row]') ?? [])].map((r) => ({
            id: r.getAttribute('data-provider-row') ?? r.getAttribute('data-tool-row') ?? '',
            height: r.getBoundingClientRect().height
          })),
          detail: !!${STACKED}?.querySelector('[data-stacked-detail]')
        }
      })()`),
    settingsSubScroll: () =>
      client.eval<WebMobileSettingsScroll | null>(`${SCROLL_SHOT}(${SUB_SCROLLER})`),
    settingsSubScrollToBottom: () =>
      client.eval<WebMobileSettingsScroll | null>(`(() => {
        const n = ${SUB_SCROLLER}
        if (n) n.scrollTop = n.scrollHeight
        return ${SCROLL_SHOT}(n)
      })()`),
    settingsRowStyle: () =>
      client.eval<{
        flexWrap: string
        titleMinWidth: string
        titleFontSize: string
      } | null>(`(() => {
        const row = document.querySelector('[data-settings-row]')
        const title = row?.firstElementChild
        if (!row || !title) return null
        const ts = getComputedStyle(title)
        return {
          flexWrap: getComputedStyle(row).flexWrap,
          titleMinWidth: ts.minWidth,
          titleFontSize: ts.fontSize
        }
      })()`),

    composerFontSize: () =>
      client.eval<string | null>(`(() => {
        const ta = document.querySelector('textarea:not([data-other-input])')
        return ta ? getComputedStyle(ta).fontSize : null
      })()`),
    sessionRowHeight: (title, scope) =>
      client.eval<number | null>(`(() => {
        const rows = [...((${scope === 'list' ? LIST : 'document'})?.querySelectorAll('[data-session-row]') ?? [])]
          .filter((r) => ${ROW_TITLE}(r) === ${JSON.stringify(title)})
          .map((r) => r.getBoundingClientRect().height)
          .filter((h) => h > 0)
        return rows.length > 0 ? rows[0] : null
      })()`),
    listGroupRhythm: (project, rowTitle) =>
      client.eval<{ header: number | null; knowledge: number | null; row: number | null }>(`(() => {
        const h = (el) => {
          const height = el ? el.getBoundingClientRect().height : 0
          return height > 0 ? height : null
        }
        const list = ${LIST}
        const folder = [...(list?.querySelectorAll('[data-project-knowledge]') ?? [])].find(
          (el) => el.getAttribute('data-project-knowledge') === ${JSON.stringify(project.id)}
        )
        return {
          header: h(document.querySelector('[data-mobile-scope-toolbar-slot] [data-scope-new-chat]')),
          knowledge: h(folder),
          row: h(${ROW_IN(LIST, rowTitle)})
        }
      })()`),
    composerLayout: (modelName) =>
      client.eval<ComposerLayoutShot | null>(`(() => {
        const box = (el) => {
          if (!el) return null
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        }
        const ta = document.querySelector('textarea:not([data-other-input])')
        const wrap = ta?.closest('[data-chat-input-wrap]') ?? null
        const card = ta?.closest('.rounded-2xl, [class*="rounded-["]') ?? wrap
        if (!card) return null
        // 底部工具行：优先认语义锚点 data-composer-toolbar，兼容移动端单行胶囊 + 轻浮状态条
        const toolbar =
          card.querySelector('[data-composer-toolbar]') ??
          ta.parentElement?.nextElementSibling ??
          ta.parentElement?.parentElement?.nextElementSibling ??
          null
        const scope = wrap ?? toolbar ?? card
        const ring = scope.querySelector('[data-context-ring] svg')
        let ringItem = ring
        while (ringItem && ringItem.parentElement && ringItem.parentElement !== toolbar) ringItem = ringItem.parentElement
        const name = [...scope.querySelectorAll('span')].find((s) => s.textContent === ${JSON.stringify(modelName)})
        const shell = document.querySelector('[data-mobile-shell]')
        const extButton = scope.querySelector('[data-tool-picker] > button')
        const extLabel = extButton?.querySelector(':scope > span:not([data-extension-count])') ?? null
        const extCount = extButton?.querySelector('[data-extension-count]') ?? null
        const attachInput = scope.querySelector('[data-attach-input]')
        const pill = scope.querySelector('[data-model-trigger]')
        const tooltip = document.querySelector('[data-context-popover]')
        return {
          card: box(card),
          toolbarWidth: toolbar ? toolbar.getBoundingClientRect().width : 0,
          send: box(scope.querySelector('.lucide-send')?.closest('button') ?? null),
          stop: box(scope.querySelector('.lucide-square')?.closest('button') ?? null),
          ring: box(ring),
          ringItem: ring && ringItem?.parentElement === toolbar ? box(ringItem) : null,
          toolPicker: box(scope.querySelector('[data-tool-picker]')),
          extensions: extButton
            ? {
                box: box(extButton),
                labelDisplay: extLabel ? getComputedStyle(extLabel).display : null,
                count: extCount ? (extCount.textContent ?? '').trim() : null,
                countBox: box(extCount)
              }
            : null,
          attach: box(scope.querySelector('[data-attach-button]')),
          attachInputDisplay: attachInput ? getComputedStyle(attachInput).display : null,
          modelPill: pill ? { box: box(pill), text: (pill.textContent ?? '').trim() } : null,
          ringTooltip: tooltip
            ? { box: box(tooltip), display: 'block' }
            : ring
              ? { box: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }, display: 'none' }
              : null,
          modelTrigger: box(name?.parentElement ?? null),
          modelName: name ? { box: box(name), scrollWidth: name.scrollWidth, clientWidth: name.clientWidth } : null,
          queue: [...scope.querySelectorAll('[data-queue-tier]')].map((b) => {
            const label = b.querySelector(':scope > span')
            return {
              tier: b.getAttribute('data-queue-tier') ?? '',
              box: box(b),
              scrollWidth: b.scrollWidth,
              clientWidth: b.clientWidth,
              ariaLabel: b.getAttribute('aria-label') ?? '',
              title: b.getAttribute('title') ?? '',
              labelDisplay: label ? getComputedStyle(label).display : null,
              labelText: (label?.textContent ?? '').trim()
            }
          }),
          page: {
            docScrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            shellScrollWidth: shell ? shell.scrollWidth : null,
            shellClientWidth: shell ? shell.clientWidth : null
          }
        }
      })()`),
    touchSheet: (name) =>
      client.eval<TouchSheetShot | null>(`(() => {
        const box = (el) => {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        }
        const sheet = document.querySelector('[data-touch-sheet=${JSON.stringify(name)}]')
        const dialog = sheet?.querySelector('[role="dialog"]')
        if (!dialog) return null
        // 面板 = 把手 + 标题（有的话）+ 正文
        const kids = [...dialog.children]
        const title = kids.length === 3 ? (kids[1].textContent ?? '').trim() : ''
        const search = dialog.querySelector('input[type="text"]')
        const rows = [...dialog.querySelectorAll('[data-model-item], label[data-tool-item], label[data-knowledge-base]')]
        return {
          dialog: box(dialog),
          animating: dialog.getAnimations().some((a) => a.playState !== 'finished'),
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          title,
          search: search ? { fontSize: getComputedStyle(search).fontSize, focused: document.activeElement === search } : null,
          rows: rows.map((r) => ({ id: ${TOUCH_ROW_ID}(r), height: r.getBoundingClientRect().height })),
          checkboxes: rows
            .map((r) => [r, r.querySelector('input[type="checkbox"]')])
            .filter(([, c]) => !!c)
            .map(([r, c]) => ({ id: ${TOUCH_ROW_ID}(r), box: box(c) }))
        }
      })()`),
    touchSheetNames: () =>
      client.eval<string[]>(
        `[...document.querySelectorAll('[data-touch-sheet]')].map((s) => s.getAttribute('data-touch-sheet') ?? '')`
      ),
    modelPanel: () =>
      client.eval<{ position: string; inTouchSheet: boolean } | null>(`(() => {
        const panel = document.querySelector('[data-model-panel]')
        if (!panel) return null
        return { position: getComputedStyle(panel).position, inTouchSheet: !!panel.closest('[data-touch-sheet]') }
      })()`),
    queueMenu: () =>
      client.eval<string[] | null>(`(() => {
        const menu = document.querySelector('[data-queue-menu]')
        if (!menu) return null
        return [...menu.querySelectorAll('[data-queue-tier]')].map((b) => b.getAttribute('data-queue-tier') ?? '')
      })()`),
    composerClick: async (part) => {
      const clicked = await client.eval<boolean>(`(() => {
        const el = ${COMPOSER_PART(part)}
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!clicked) throw new Error(`no composer ${part} to click`)
    },
    composerValue: () =>
      client.eval<string | null>(
        `document.querySelector('textarea:not([data-other-input])')?.value ?? null`
      ),
    typeTrusted: async (text) => {
      const focused = await client.eval<boolean>(`(() => {
        const ta = document.querySelector('textarea:not([data-other-input])')
        if (!ta) return false
        ta.focus()
        ta.selectionStart = ta.selectionEnd = ta.value.length
        return document.activeElement === ta
      })()`)
      if (!focused) throw new Error('no composer textarea to type into')
      await client.send('Input.insertText', { text })
    },
    pressEnterTrusted: async () => {
      const base = {
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13
      }
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        ...base,
        text: '\r',
        unmodifiedText: '\r'
      })
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    },
    thinkingShots: () =>
      client.eval<ThinkingBlockShot[]>(`(() => {
        const answerOf = (card) =>
          [...(card?.querySelectorAll('.markdown-body') ?? [])].find((m) =>
            (m.parentElement?.className ?? '').includes('min-w-0')
          ) ?? null
        const scroller = document.querySelector('.conversation-scroller')
        return [...(scroller?.querySelectorAll('[data-thinking-block]') ?? [])].map((el) => {
          const r = el.getBoundingClientRect()
          const answer = answerOf(el.closest('[data-msg-id]'))
          const inner = el.firstElementChild
          const cs = inner ? getComputedStyle(inner) : null
          return {
            reply: (answer?.textContent ?? '').trim(),
            expanded: el.getAttribute('aria-expanded') === 'true',
            visible: getComputedStyle(el).visibility === 'visible',
            height: r.height,
            gap: answer ? answer.getBoundingClientRect().top - r.bottom : null,
            whiteSpace: cs?.whiteSpace ?? '',
            textOverflow: cs?.textOverflow ?? '',
            scrollWidth: inner?.scrollWidth ?? 0,
            clientWidth: inner?.clientWidth ?? 0,
            innerText: inner instanceof HTMLElement ? inner.innerText : ''
          }
        })
      })()`),
    clickThinking: async (reply) => {
      const clicked = await client.eval<boolean>(`(() => {
        const scroller = document.querySelector('.conversation-scroller')
        const el = [...(scroller?.querySelectorAll('[data-thinking-block]') ?? [])].find((b) => {
          const answer = [...(b.closest('[data-msg-id]')?.querySelectorAll('.markdown-body') ?? [])].find((m) =>
            (m.parentElement?.className ?? '').includes('min-w-0')
          )
          return (answer?.textContent ?? '').trim() === ${JSON.stringify(reply)}
        })
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!clicked) throw new Error(`no thinking block in the card answering ${reply}`)
    },
    conversationOverflow: () =>
      client.eval<ConversationOverflowShot | null>(`(() => {
        const scroller = document.querySelector('.conversation-scroller')
        if (!scroller) return null
        const edge = scroller.getBoundingClientRect().left + scroller.clientWidth + 0.5
        // 自己滚 / 自己裁的容器（代码视图的 .cm-scroller、截断的一格）里面伸出去的不算：滚动区看不到它们
        const clipped = (el) => {
          for (let a = el.parentElement; a && a !== scroller; a = a.parentElement) {
            if (getComputedStyle(a).overflowX !== 'visible') return true
          }
          return false
        }
        const out = [...scroller.querySelectorAll('*')].filter(
          (el) => el.getBoundingClientRect().right > edge && !clipped(el)
        )
        // 伸出去的也可能只是一段文字（一个折不开的长词撑破了它所在的段落，段落盒子本身没变宽）：按它的父元素记
        const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT)
        const range = document.createRange()
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const parent = n.parentElement
          if (!parent || out.includes(parent) || clipped(n)) continue
          range.selectNodeContents(n)
          if (range.getBoundingClientRect().right > edge) out.push(parent)
        }
        const leaves = out.filter((el) => !out.some((o) => o !== el && el.contains(o)))
        const textRight = (el) => {
          let right = el.getBoundingClientRect().right
          for (const c of el.childNodes) {
            if (c.nodeType !== 3) continue
            range.selectNodeContents(c)
            right = Math.max(right, range.getBoundingClientRect().right)
          }
          return right
        }
        const describe = (el) => {
          const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).slice(0, 3) : []
          const data = [...el.attributes].map((a) => a.name).filter((n) => n.startsWith('data-'))
          const text = (el.textContent ?? '').trim().slice(0, 24)
          const over = Math.round(textRight(el) - edge)
          return [el.tagName.toLowerCase() + cls.map((c) => '.' + c).join(''), data.length ? '[' + data.join(' ') + ']' : '', JSON.stringify(text), '+' + over].filter(Boolean).join(' ')
        }
        return {
          scrollWidth: scroller.scrollWidth,
          clientWidth: scroller.clientWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          offenders: leaves.slice(0, 12).map(describe)
        }
      })()`),
    stepGroupRow: () =>
      client.eval(`(() => {
        const group = document.querySelector('.conversation-scroller [data-step-group]')
        const row = group?.querySelector('button')
        const label = row?.querySelector('[data-step-label]')
        const count = row?.querySelector('[data-group-count]')
        if (!row || !label || !count) return null
        const box = (el) => {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        }
        return {
          row: box(row),
          labelScrollWidth: label.scrollWidth,
          labelClientWidth: label.clientWidth,
          count: box(count)
        }
      })()`),
    dimmedCount: (scope) =>
      client.eval<number>(
        `(${scope === 'shell' ? SHELL : 'document'})?.querySelectorAll('.opacity-30').length ?? 0`
      ),
    userMessageShot: (msgId) =>
      client.eval<UserMessageShot | null>(`(() => {
        const msg = document.querySelector('[data-msg-id=${JSON.stringify(msgId)}]')
        const bubble = msg?.querySelector('[data-user-bubble]')
        if (!msg || !bubble) return null
        const box = (el) => {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        }
        const meta = msg.querySelector('[data-user-meta]')
        const chip = meta?.lastElementChild ?? null
        const actions = msg.querySelector('[data-user-actions]')
        return {
          bubble: box(bubble),
          meta: meta ? box(meta) : null,
          chip: chip ? { box: box(chip), origin: chip.getAttribute('data-origin') } : null,
          actions: [...(actions?.querySelectorAll('button[aria-label]') ?? [])].map((b) => ({
            label: b.getAttribute('aria-label') ?? '',
            box: box(b),
            opacity: getComputedStyle(b).opacity
          }))
        }
      })()`),
    assistantActionsShot: (msgId) =>
      client.eval<AssistantActionShot[]>(`(() => {
        const msg = document.querySelector('[data-msg-id=${JSON.stringify(msgId)}]')
        const box = (el) => {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        }
        return [...(msg?.querySelectorAll('[data-message-actions] button') ?? [])].map((b) => {
          const icon = b.querySelector('svg')
          return {
            title: b.getAttribute('title') ?? '',
            box: box(b),
            opacity: getComputedStyle(b).opacity,
            icon: icon ? box(icon) : null
          }
        })
      })()`),
    replyBody: (msgId) =>
      client.eval<BoxShot | null>(`(() => {
        const body = document.querySelector('[data-msg-id=${JSON.stringify(msgId)}] .min-w-0 > .markdown-body')
        if (!body) return null
        const r = body.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
      })()`),
    hover: async (target) => {
      const p = target ? await pointOf(target) : { x: 1, y: 1 }
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y })
    },
    pendingCard: () =>
      client.eval<PendingCardShot | null>(`(() => {
        const panel = document.querySelector('[data-pending-inputs]')
        if (!panel) return null
        const box = (el) => {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        }
        const folder = panel.querySelector('[data-ask-option="remember-folder"] [data-option-detail]')
        const shell = ${SHELL}
        const doc = document.documentElement
        return {
          kind: panel.getAttribute('data-pending-inputs') ?? '',
          panel: box(panel),
          rows: [...panel.querySelectorAll('[data-ask-option]')].map((r) => {
            const label = r.querySelector('[data-option-label]')
            return {
              id: r.getAttribute('data-ask-option') ?? '',
              label: (label?.textContent ?? '').trim(),
              box: box(r),
              fontSize: label ? getComputedStyle(label).fontSize : ''
            }
          }),
          folderDetail: folder ? box(folder) : null,
          placeholder: document.querySelector('textarea:not([data-other-input])')?.getAttribute('placeholder') ?? '',
          otherRow: (() => {
            const other = panel.querySelector('[data-other-input]')
            return other
              ? { placeholder: other.getAttribute('placeholder') ?? '', fontSize: getComputedStyle(other).fontSize }
              : null
          })(),
          scroll: { doc: doc.scrollTop, shell: shell ? shell.scrollTop : null },
          viewport: { w: window.innerWidth, h: window.innerHeight },
          overflow: {
            doc: doc.scrollWidth - doc.clientWidth,
            shell: shell ? shell.scrollWidth - shell.clientWidth : null
          }
        }
      })()`),
    pressDigitOnBodyTrusted: async (digit) => {
      if (!/^[0-9]$/.test(digit)) throw new Error(`not a digit key: ${JSON.stringify(digit)}`)
      const onBody = await client.eval<boolean>(`(() => {
        document.activeElement?.blur?.()
        return document.activeElement === document.body
      })()`)
      if (!onBody) throw new Error('the focus did not land on body')
      const base = { key: digit, code: `Digit${digit}`, windowsVirtualKeyCode: digit.charCodeAt(0) }
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        ...base,
        text: digit,
        unmodifiedText: digit
      })
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    },

    stubClipboard: async () => {
      await client.eval(`(() => {
        window.__e2eClipboard = []
        const fake = {
          writeText: (text) => {
            window.__e2eClipboard.push(String(text))
            return Promise.resolve()
          }
        }
        Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => fake })
        return true
      })()`)
    },
    clipboardWrites: () => client.eval<string[]>(`window.__e2eClipboard ?? []`),

    installContextMenuCounter: async () => {
      await client.eval(`(() => {
        window.__e2eMobileCtx = 0
        if (!window.__e2eMobileCtxInstalled) {
          window.__e2eMobileCtxInstalled = true
          window.addEventListener('contextmenu', () => { window.__e2eMobileCtx++ }, true)
        }
        return true
      })()`)
    },
    contextMenuCount: () => client.eval<number>(`window.__e2eMobileCtx ?? 0`),
    history: () =>
      client.eval<{ mark: boolean; length: number }>(
        `({ mark: !!history.state?.shuvixMobileChat, length: history.length })`
      ),
    widgetHistory: () =>
      client.eval<{ mark: boolean; length: number }>(
        `({ mark: !!history.state?.shuvixMobileWidget, length: history.length })`
      ),
    widgetAppOpen: () =>
      client.eval<boolean>(`!!${PAGE('widgets')}?.hasAttribute('data-widget-app-open')`),
    libraryNav: () =>
      client.eval<Array<{ key: string; count: number | null }>>(
        `[...(${PAGE('library')}?.querySelectorAll('[data-group-nav]') ?? [])].map((row) => {
          const count = row.querySelector('[data-group-count]')
          return {
            key: row.getAttribute('data-group-nav') ?? '',
            count: count ? Number((count.textContent ?? '').trim()) : null
          }
        })`
      ),
    libraryPage: () =>
      client.eval<{
        key: string
        title: string
        back: string
        rows: Array<{
          title: string
          description: string | null
          locked: boolean
          badge: string | null
        }>
        count: string
        hasNew: boolean
        hasMenu: boolean
      } | null>(`(() => {
        const root = ${PAGE('library')}
        const page = root?.querySelector('[data-library-page]')
        if (!root || !page) return null
        const bar = document.querySelector('[data-mobile-library-toolbar-slot]')
        return {
          key: page.getAttribute('data-library-page') ?? '',
          title: (root.querySelector('[data-mobile-library-title] h1')?.textContent ?? '').trim(),
          back: (root.querySelector('[data-mobile-library-back]')?.textContent ?? '').trim(),
          rows: [...page.querySelectorAll('[data-library-row]')].map((r) => ({
            title: (r.querySelector('[data-library-row-title]')?.textContent ?? '').trim(),
            description: r.querySelector('[data-library-row-description]')?.textContent?.trim() ?? null,
            locked: !!r.querySelector('[data-library-row-lock]'),
            badge: r.querySelector('[data-library-row-badge]')?.textContent?.trim() ?? null
          })),
          count: (bar?.querySelector('[data-library-count]')?.textContent ?? '').trim(),
          hasNew: !!bar?.querySelector('[data-library-new]'),
          hasMenu: !!document.querySelector('[data-mobile-library-menu-slot] [data-library-menu]')
        }
      })()`),
    tabBarShown: () =>
      client.eval<boolean>(`(() => {
        const nav = document.querySelector('[data-mobile-tabbar]')
        return !!nav && getComputedStyle(nav).display !== 'none'
      })()`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 用户气泡下方的来源标签（chat-ui OriginBadge，`[data-origin=<kind>]`）—— 本机窗口打的不标，其余种类各一枚：
// 远程 / Chrome / Telegram / 别的会话 / 父会话 / 触发器。`title` 是悬停说明（界面语言的译文，插值里的 bot 名、
// 埋点 id、会话标题原样）。只在主窗口的对话流里找（`[data-msg-id]` 之内）。

/** 一枚来源标签 */
export interface OriginBadgeShot {
  /** 所在消息的 `data-msg-id` */
  msgId: string
  /** 所在消息的 `data-msg-role` */
  role: string
  /** `data-origin`（来源种类） */
  origin: string
  /** 悬停说明 */
  title: string
  /** 标签文字 */
  text: string
  /** 是不是一颗按钮（别的会话发来的、宿主能切会话时才是） */
  button: boolean
}

/** 对话流里全部来源标签（DOM 序） */
export function chatOriginBadges(main: CdpClient): Promise<OriginBadgeShot[]> {
  return main.eval<OriginBadgeShot[]>(
    `[...document.querySelectorAll('[data-msg-id] [data-origin]')].map((el) => {
      const msg = el.closest('[data-msg-id]')
      return {
        msgId: msg?.getAttribute('data-msg-id') ?? '',
        role: msg?.getAttribute('data-msg-role') ?? '',
        origin: el.getAttribute('data-origin') ?? '',
        title: el.getAttribute('title') ?? '',
        text: (el.textContent ?? '').trim(),
        button: el.tagName === 'BUTTON'
      }
    })`
  )
}

// ───────────────────────────────────────────────────────────
// 触发消息气泡里的事件胶囊（chat-ui TokenChip，`[data-token-kind="trigger"]`）—— 文字是「定时器·触发时间」，
// 悬停约 300 ms 浮出预览卡（portal 到 body 的 `div.fixed.z-40`，没有专门的锚点，按里面的 `pre` 认），点击弹
// `.dialog-panel`（h3 标题 + pre 全文）。悬停派 mouseover / mouseout：React 的 onMouseEnter 从它们合成。

const TRIGGER_CHIP = (msgId: string): string =>
  `document.querySelector('[data-msg-id=${JSON.stringify(msgId)}] [data-token-kind="trigger"]')`
const TOKEN_CARD = `[...document.querySelectorAll('div.fixed.z-40')].find((el) => el.querySelector('pre'))`
const TOKEN_DIALOG = `[...document.querySelectorAll('.dialog-panel')].find((el) => el.querySelector('pre'))`

/** 这条消息里事件胶囊的文字；没有胶囊 = null */
export function triggerChipText(main: CdpClient, msgId: string): Promise<string | null> {
  return main.eval<string | null>(`${TRIGGER_CHIP(msgId)}?.textContent ?? null`)
}

/** 悬停事件胶囊：等预览卡浮出、读下来（标题 / 右侧标签 / 正文预览），再移开、等它收起 */
export async function triggerChipHoverCard(
  main: CdpClient,
  msgId: string
): Promise<{ title: string; label: string; body: string }> {
  const fire = (type: string): Promise<unknown> =>
    main.eval(
      `${TRIGGER_CHIP(msgId)}.dispatchEvent(new MouseEvent(${JSON.stringify(type)}, { bubbles: true, cancelable: true, relatedTarget: document.body }))`
    )
  await fire('mouseover')
  const card = await until(
    () =>
      main.eval<{ title: string; label: string; body: string } | null>(`(() => {
        const card = ${TOKEN_CARD}
        if (!card) return null
        return {
          title: card.querySelector('span.font-semibold')?.textContent ?? '',
          label: card.querySelector('span.ml-auto')?.textContent ?? '',
          body: card.querySelector('pre')?.textContent ?? ''
        }
      })()`),
    'token hover card'
  )
  await fire('mouseout')
  await until(() => main.eval<boolean>(`!(${TOKEN_CARD})`), 'token hover card gone')
  return card
}

/** 点开事件胶囊：读弹窗的标题与全文，点关闭钮、等它收起 */
export async function triggerChipDialog(
  main: CdpClient,
  msgId: string
): Promise<{ title: string; body: string }> {
  await main.eval(`${TRIGGER_CHIP(msgId)}.click()`)
  const shot = await until(
    () =>
      main.eval<{ title: string; body: string } | null>(`(() => {
        const panel = ${TOKEN_DIALOG}
        if (!panel) return null
        return {
          title: panel.querySelector('h3')?.textContent ?? '',
          body: panel.querySelector('pre')?.textContent ?? ''
        }
      })()`),
    'token payload dialog'
  )
  await main.eval(`(${TOKEN_DIALOG}).querySelector('button[aria-label="Close"]').click()`)
  await until(() => main.eval<boolean>(`!(${TOKEN_DIALOG})`), 'token payload dialog gone')
  return shot
}

// ─────────────────────────────────────────────────────────────────────────
// 设置窗口「触发源」页（TriggerSettings，实验；openSettings('triggers') 后调用）
//
// 触发源与 bot 解绑（2026-10-24）：页里**不列订阅者**，给的是触发源自身 + 触发日志。
// 锚点：页根 `[data-trigger-settings]`，一个触发源一块 `[data-trigger-source=<id>]`（今天只有内置 timer
// `timer:builtin:minute`）：块里的 SettingsRow（`[data-settings-row]`）= 标题 + 副标题（上次触发 / 还没触发）+ 行尾
// Toggle（开 = `bg-accent`，关 = `bg-bg-hover`）；触发过之后跟一块可折叠的 `details[data-trigger-last-event]`
// （summary + 一行说明 + `pre` 里的 `JSON.stringify(lastEvent, null, 2)`，缺省收起）。状态 30 秒才重拉一次 ——
// 「上次触发」类断言先走 `window.api.trigger.status()`，DOM 只读打开那一刻拉到的那份。
// 触发日志 `[data-trigger-log]`：一条一行 `[data-trigger-log-row=<id>][data-outcome=<outcome>]`，行头是展开钮
// （时刻 / bot 显示名 / 结果译文三个 span）+ 有会话时的「打开对话」`[data-trigger-log-open]`；展开后行下多一块：
// 绑定一行（文件名、第几条、埋点）、`code`（when 原文或「没有条件」的译文）、有错误时一行错误、`pre`（事件 JSON）。
// 空表是 `[data-trigger-log-empty]`；有行时段头有「清空」`[data-trigger-log-clear]`（点了弹 ConfirmDialog，
// 用 confirmPane(settings) 操作）。日志随 `trigger.logged` 重拉（不用重开页）。
// tab 上的「实验」小标签是 `[data-settings-nav] [data-experimental="triggers"]`。

/** 一个触发源块的快照 */
export interface TriggerSourceShot {
  /** 行尾开关是开着的 */
  enabled: boolean
  /** 副标题（上次触发的时刻，或「还没触发过」的译文） */
  subtitle: string
  /** 块里的全部文字（textContent，含收起着的事件块）—— 断言「不列订阅者」：bot 的显示名 / when 不在这里 */
  text: string
  /** 旧版的订阅者列表（`[data-trigger-subscribers]`）在不在块里 */
  subscriberList: boolean
}

/** 触发源块里「上一次的原始事件」那块 */
export interface TriggerLastEventShot {
  /** details 展开着 */
  open: boolean
  /** summary 的字 */
  summary: string
  /** pre 里的 JSON 文本（收起着也在 DOM 里） */
  json: string
}

/** 触发日志的一行 */
export interface TriggerLogRowShot {
  /** 日志条目 id（`data-trigger-log-row`） */
  id: string
  /** `data-outcome`：started / completed / failed / skipped / condition-error */
  outcome: string
  /** 时刻（本地化的短格式） */
  time: string
  botDisplayName: string
  /** 结果的译文 */
  outcomeLabel: string
  /** 有「打开对话」钮（条目带会话） */
  canOpen: boolean
  /** 展开着时的详情；收起为 null */
  details: {
    /** 绑定那一行（文件名、第几条、埋点） */
    binding: string
    /** code 里的字：when 原文，没写就是「没有条件」的译文 */
    when: string
    /** 错误那一行；没有为 null */
    error: string | null
    /** pre 里的事件 JSON 文本 */
    event: string
  } | null
}

export interface TriggerSettingsPane {
  /** 左栏「触发源」tab 上有没有「实验」小标签 */
  tabExperimental(): Promise<boolean>
  /** 等这个触发源的块上屏（status 回来之前页里是空的） */
  waitSource(id: string): Promise<void>
  /** 快照；块不在为 null */
  source(id: string): Promise<TriggerSourceShot | null>
  /** 点这个触发源的开关 */
  toggle(id: string): Promise<void>
  /** 页里有没有任何旧版订阅者列表（`[data-trigger-subscribers]`，整页查） */
  anySubscriberList(): Promise<boolean>
  /** 页根的全部文字（textContent） */
  pageText(): Promise<string>
  /** 这个触发源的「上一次的原始事件」块；还没触发过（块不在）为 null */
  lastEvent(id: string): Promise<TriggerLastEventShot | null>
  /** 点那块的 summary（展开 / 收起） */
  toggleLastEvent(id: string): Promise<void>
  /** 日志的行（DOM 序）；日志区还没上屏为 null */
  logRows(): Promise<TriggerLogRowShot[] | null>
  /** 空表文案；有行 / 还没拉到为 null */
  logEmpty(): Promise<string | null>
  /** 展开一行并等详情上屏（已展开不动） */
  expandLogRow(id: string): Promise<void>
  /** 点一行的「打开对话」（行或钮不在就抛） */
  openLogSession(id: string): Promise<void>
  /** 段头有没有「清空」 */
  hasClearButton(): Promise<boolean>
  /** 点段头的「清空」（不在就抛）—— 之后用 confirmPane(settings) 确认 / 取消 */
  clickClearLog(): Promise<void>
}

export function triggerSettingsPane(settings: CdpClient): TriggerSettingsPane {
  const ROOT = `document.querySelector('[data-trigger-settings]')`
  const BLOCK = (id: string): string =>
    `document.querySelector('[data-trigger-settings] [data-trigger-source=${JSON.stringify(id)}]')`
  const TOGGLE = (id: string): string =>
    `${BLOCK(id)}?.querySelector('[data-settings-row] > .shrink-0 button')`
  const LAST_EVENT = (id: string): string =>
    `${BLOCK(id)}?.querySelector('details[data-trigger-last-event]')`
  const ROW = (id: string): string =>
    `document.querySelector('[data-trigger-log] [data-trigger-log-row=${JSON.stringify(id)}]')`
  const EXPAND_BTN = (id: string): string =>
    `${ROW(id)}?.firstElementChild?.querySelector(':scope > button:not([data-trigger-log-open])')`
  const CLEAR = `document.querySelector('[data-trigger-settings] [data-trigger-log-clear]')`
  return {
    tabExperimental: () =>
      settings.eval<boolean>(
        `!!document.querySelector('[data-settings-nav] [data-experimental="triggers"]')`
      ),
    waitSource: async (id) => {
      await until(() => settings.eval<boolean>(`!!${BLOCK(id)}`), `trigger source block ${id}`)
    },
    source: (id) =>
      settings.eval<TriggerSourceShot | null>(`(() => {
        const block = ${BLOCK(id)}
        if (!block) return null
        const row = block.querySelector('[data-settings-row]')
        const toggle = row?.querySelector(':scope > .shrink-0 button')
        const subtitle = row?.querySelector(':scope > div.min-w-0 > div:nth-child(2)')
        return {
          enabled: (toggle?.className ?? '').split(/\\s+/).includes('bg-accent'),
          subtitle: (subtitle?.textContent ?? '').trim(),
          text: block.textContent ?? '',
          subscriberList: !!block.querySelector('[data-trigger-subscribers]')
        }
      })()`),
    toggle: async (id) => {
      await until(() => settings.eval<boolean>(`!!${TOGGLE(id)}`), `trigger source ${id} toggle`)
      await settings.eval(`${TOGGLE(id)}.click()`)
    },
    anySubscriberList: () =>
      settings.eval<boolean>(`!!document.querySelector('[data-trigger-subscribers]')`),
    pageText: () => settings.eval<string>(`${ROOT}?.textContent ?? ''`),
    lastEvent: (id) =>
      settings.eval<TriggerLastEventShot | null>(`(() => {
        const details = ${LAST_EVENT(id)}
        if (!details) return null
        return {
          open: details.open,
          summary: (details.querySelector(':scope > summary')?.textContent ?? '').trim(),
          json: details.querySelector('pre')?.textContent ?? ''
        }
      })()`),
    toggleLastEvent: async (id) => {
      const before = await settings.eval<boolean | null>(`${LAST_EVENT(id)}?.open ?? null`)
      if (before === null) throw new Error(`trigger source ${id}: no last-event block`)
      await settings.eval(`${LAST_EVENT(id)}.querySelector(':scope > summary').click()`)
      await until(
        async () =>
          (await settings.eval<boolean | null>(`${LAST_EVENT(id)}?.open ?? null`)) !== before,
        `trigger source ${id}: last-event block toggled`
      )
    },
    logRows: () =>
      settings.eval<TriggerLogRowShot[] | null>(`(() => {
        const log = document.querySelector('[data-trigger-settings] [data-trigger-log]')
        if (!log) return null
        return [...log.querySelectorAll('[data-trigger-log-row]')].map((row) => {
          const head = row.firstElementChild
          const expand = head?.querySelector(':scope > button:not([data-trigger-log-open])')
          const spans = [...(expand?.querySelectorAll(':scope > span') ?? [])]
          const body = row.children[1] ?? null
          let details = null
          if (body) {
            const kids = [...body.children]
            const code = kids.find((k) => k.tagName === 'CODE')
            const pre = kids.find((k) => k.tagName === 'PRE')
            const between = kids.slice(code ? kids.indexOf(code) + 1 : kids.length, pre ? kids.indexOf(pre) : kids.length)
            details = {
              binding: (kids[0]?.textContent ?? '').trim(),
              when: (code?.textContent ?? '').trim(),
              error: between.length > 0 ? (between[0].textContent ?? '').trim() : null,
              event: pre?.textContent ?? ''
            }
          }
          return {
            id: row.getAttribute('data-trigger-log-row') ?? '',
            outcome: row.getAttribute('data-outcome') ?? '',
            time: (spans[0]?.textContent ?? '').trim(),
            botDisplayName: (spans[1]?.textContent ?? '').trim(),
            outcomeLabel: (spans[2]?.textContent ?? '').trim(),
            canOpen: !!head?.querySelector('[data-trigger-log-open]'),
            details
          }
        })
      })()`),
    logEmpty: () =>
      settings.eval<string | null>(`(() => {
        const empty = document.querySelector('[data-trigger-settings] [data-trigger-log-empty]')
        return empty ? (empty.textContent ?? '').trim() : null
      })()`),
    expandLogRow: async (id) => {
      const expanded = (): Promise<boolean> =>
        settings.eval<boolean>(`(${ROW(id)}?.children.length ?? 0) > 1`)
      if (await expanded()) return
      await until(() => settings.eval<boolean>(`!!${EXPAND_BTN(id)}`), `trigger log row ${id}`)
      await settings.eval(`${EXPAND_BTN(id)}.click()`)
      await until(expanded, `trigger log row ${id} expanded`)
    },
    openLogSession: async (id) => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${ROW(id)}?.querySelector('[data-trigger-log-open]')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error(`trigger log row ${id}: no open-chat button`)
    },
    hasClearButton: () => settings.eval<boolean>(`!!${CLEAR}`),
    clickClearLog: async () => {
      const ok = await settings.eval<boolean>(`(() => {
        const btn = ${CLEAR}
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!ok) throw new Error('trigger log: no clear button')
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 收件箱的「跟踪中」一节（InboxTracking，实验；`~/.shuvix/tracking/`）—— 2026-11-10 起跟踪项不在桌面侧栏了。
// 收件箱在右侧面板的第一个标签里（2026-11-12，E1）：点侧栏那一行 = 打开面板并切到它；面板里的各标签常驻挂着、
// 用 visibility 切换，所以「开着」= 面板 `[data-inbox-panel]` 在且看得见。
//
// 锚点：侧栏顶上视图切换里的收件箱那一段 `[data-sidebar-view="inbox"]`（`data-inbox-count` = 等你回答 + 新回复，跟踪项不计），收件箱面板
// `[data-inbox-panel]`，这一节 `[data-inbox-section="tracking"]`；行 `[data-tracking-item=<fileName>]`（`data-tracking-status`），
// 行里 `[data-tracking-archive]` 圆圈、`[data-tracking-open]` 标题区（点它 = 中间打开那份文件的**笔记本会话**，收件箱不动）、
// `[data-tracking-title]` / `[data-tracking-latest]`、`[data-tracking-waiting]`（在等别人：圆圈上的标记）；归档后底部
// `[data-inbox-archived]` 带 `[data-inbox-undo]`。**已归档的不在收件箱里**（2026-11-14）：只列 active / waiting，没有归档开关与恢复 ——
// 恢复 / 删除在设置 → 已归档 → 跟踪项（`archivedSettingsPane` 的 `archivedTracking` / `trackingAction`）。这一节在收件箱打开时扫一次，之后窗口聚焦 / 节头菜单「刷新」/ `tracking.changed` 重扫 ——
// 磁盘外写入不广播，种完文件要 refresh（或重开收件箱）。行菜单只有右键一个入口（没有 ⋮）。
//
// ⚠️ 节头菜单的 `open-folder`、行菜单的 `reveal` **只许做存在性断言，绝不点**：它们开的是 OS 文件管理器，e2e 关不掉；
// `copy-path` 会改写真剪贴板。

/** 「跟踪中」一节的一行 */
export interface InboxTrackingRow {
  fileName: string
  title: string
  /** active / waiting（已归档的不在收件箱里） */
  status: string
  /** 那一句：最新一条进展；没有为 '' */
  latest: string
  /** 圆圈是「等待中」的样子（琥珀虚线） */
  waitingTag: boolean
}

export interface InboxTrackingPane {
  /** 点侧栏的收件箱一行，等右侧面板切到收件箱、这一节扫完（没有任何跟踪项时这一节不在，等面板落定即可） */
  open(): Promise<void>
  /** 收件箱面板此刻看得见 */
  isOpen(): Promise<boolean>
  /** 侧栏收件箱一行的数字（`data-inbox-count`） */
  inboxCount(): Promise<number>
  /** 侧栏里还有没有旧的「跟踪项」分组（桌面上不该有：只有手机资料库页留着它） */
  sidebarGroupPresent(): Promise<boolean>
  /** 这一节在不在 */
  present(): Promise<boolean>
  /** 这一节里的行（DOM 序；只有 active / waiting） */
  rows(): Promise<InboxTrackingRow[]>
  /** 收件箱里还有没有旧的已归档控件（归档开关 `[data-tracking-archived-toggle]` / 恢复 `[data-tracking-restore]`）—— 2026-11-14 起不该有 */
  hasArchivedControls(): Promise<boolean>
  /**
   * 点一行的标题区（打开它的笔记本），等中间的笔记本里出现 `expectText`（缺省是这一行的标题）。没有一级标题的文件
   * 行字是文件名、正文里没有它 —— 传正文里的一句，否则只能碰巧等到前一份笔记本还没换下来
   */
  openRow(fileName: string, expectText?: string): Promise<void>
  /** 点一行的圆圈（归档） */
  archive(fileName: string): Promise<void>
  /** 底部「已归档 · 撤销」那一句的文字；不在为 null */
  archivedToast(): Promise<string | null>
  /** 点那一句里的「撤销」 */
  undo(): Promise<void>
  /** 节头菜单「刷新」 */
  refresh(): Promise<void>
  /** 让这一节重扫（派发一次窗口 focus，与真窗口聚焦同一条路）—— 这一节还不在（目录空）时 refresh 够不着 */
  rescan(): Promise<void>
  /** 节头菜单的动作 id（开一次 ⋮、不选任何项） */
  menuIds(): Promise<string[] | null>
  /** 一行的右键菜单动作 id（不选任何项，分隔符滤掉）；行不在为 null */
  rowMenuIds(fileName: string): Promise<string[] | null>
  /** 右键一行并选中一项（随后核对该项真的在菜单里）。不收 reveal / copy-path（见上） */
  pickRowMenu(
    fileName: string,
    actionId: 'delete' | 'archive' | 'waiting' | 'active'
  ): Promise<void>
}

export function inboxTrackingPane(main: CdpClient): InboxTrackingPane {
  const PANEL = `document.querySelector('[data-inbox-panel]')`
  const SECTION = `document.querySelector('[data-inbox-section="tracking"]')`
  const HEAD = `(${SECTION}?.firstElementChild ?? null)`
  const ROW = (fileName: string): string =>
    `document.querySelector('[data-tracking-item=${JSON.stringify(fileName)}]')`
  const waitRow = (fileName: string): Promise<unknown> =>
    until(() => main.eval<boolean>(`${ROW(fileName)} !== null`), `tracking row ${fileName}`)
  const isOpen = (): Promise<boolean> =>
    main.eval<boolean>(
      `(() => { const el = ${PANEL}; return !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' })()`
    )
  return {
    open: async () => {
      if (!(await isOpen())) {
        await until(
          () => main.eval<boolean>(`!!document.querySelector('[data-sidebar-view="inbox"]')`),
          'the sidebar view switch'
        )
        await main.eval(`document.querySelector('[data-sidebar-view="inbox"]').click()`)
      }
      await until(isOpen, 'inbox panel shown')
      // 扫描回来之前这一节不画：给它一拍，空目录时它本来就不在
      await sleep(300)
    },
    isOpen,
    inboxCount: () =>
      main.eval<number>(
        `Number(document.querySelector('[data-sidebar-view="inbox"]')?.getAttribute('data-inbox-count') ?? -1)`
      ),
    sidebarGroupPresent: () =>
      main.eval<boolean>(
        `document.querySelector('div[class*="group/header"][data-group="tracking"]') !== null`
      ),
    present: () => main.eval<boolean>(`${SECTION} !== null`),
    hasArchivedControls: () =>
      main.eval<boolean>(
        `document.querySelector('[data-tracking-archived-toggle], [data-tracking-restore]') !== null`
      ),
    rows: () =>
      main.eval<InboxTrackingRow[]>(
        `[...(${SECTION}?.querySelectorAll('[data-tracking-item]') ?? [])].map((r) => ({
          fileName: r.getAttribute('data-tracking-item') ?? '',
          title: (r.querySelector('[data-tracking-title]')?.textContent ?? '').trim(),
          status: r.getAttribute('data-tracking-status') ?? '',
          latest: (r.querySelector('[data-tracking-latest]')?.textContent ?? '').trim(),
          waitingTag: !!r.querySelector('[data-tracking-waiting]')
        }))`
      ),
    openRow: async (fileName, expectText) => {
      await waitRow(fileName)
      const title =
        expectText ??
        (await main.eval<string>(
          `(${ROW(fileName)}.querySelector('[data-tracking-title]')?.textContent ?? '').trim()`
        ))
      await main.eval(`${ROW(fileName)}.querySelector('[data-tracking-open]').click()`)
      // 收件箱常驻在右侧面板里，打开不会关上它：等中间的笔记本里出现这一项的标题（一级标题就是它）
      await until(
        () =>
          main.eval<boolean>(
            `[...document.querySelectorAll('.cm-content')].some((el) => (el.textContent ?? '').includes(${JSON.stringify(title)}))`
          ),
        `notebook of ${fileName} open`
      )
    },
    archive: async (fileName) => {
      await waitRow(fileName)
      await main.eval(`${ROW(fileName)}.querySelector('[data-tracking-archive]').click()`)
    },
    archivedToast: () =>
      main.eval<string | null>(
        `(() => { const t = document.querySelector('[data-inbox-archived]'); return t ? (t.querySelector('span')?.textContent ?? '').trim() : null })()`
      ),
    undo: async () => {
      await until(
        () => main.eval<boolean>(`!!document.querySelector('[data-inbox-undo]')`),
        'undo button'
      )
      await main.eval(`document.querySelector('[data-inbox-undo]').click()`)
    },
    refresh: async () => {
      await pickFromMenu(main, HEAD, 'refresh', 'tracking section header')
      await sleep(200)
    },
    rescan: async () => {
      await main.eval(`(() => { window.dispatchEvent(new Event('focus')); return true })()`)
      await sleep(300)
    },
    menuIds: async () => {
      const items = await openMenu(main, HEAD, 'menu-button')
      return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
    },
    rowMenuIds: async (fileName) => {
      await waitRow(fileName)
      const items = await openMenu(main, ROW(fileName), 'contextmenu')
      return items ? items.filter((it) => it.id).map((it) => it.id as string) : null
    },
    pickRowMenu: async (fileName, actionId) => {
      await waitRow(fileName)
      await armMenu(main, actionId)
      await main.eval(
        `${ROW(fileName)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`
      )
      const ids = await lastMenuIds(main)
      if (!ids.includes(actionId)) {
        throw new Error(
          `menu item "${actionId}" not offered by tracking row ${fileName} (got: ${ids.join(', ') || '-'})`
        )
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// 收件箱里会话行下面的任务列表（InboxTaskList，2026-11-14）—— agent 在跑的行（`[data-inbox-item=<sid>]`）订那条会话的
// 视图实时画列表；新回复的行（`[data-inbox-unread=<sid>]`）画摘录那次取回的消息里的列表，替掉那一句摘录。列表本身是
// `[data-inbox-task-list=<sid>]`（`data-task-list-phase` = running / done / stopped），步骤行与对话末尾的同一个组件
// （`[data-task-step]` + `data-status`）。行里点开会话的是第一颗 button；它的第二个子元素是摘录 / 预览（没有就只有一层）。

/** 收件箱里一条会话的行 */
export interface InboxSessionRowShot {
  /** running = 在运行的行（`data-inbox-kind`，等你回答的是 waiting）；unread = 新回复的行 */
  kind: string
  /** 点开按钮里第二层的文字（摘录 / 命令预览）；没有为 '' */
  preview: string
  /** 正开在中间（aria-current） */
  selected: boolean
  /** 行下面的任务列表；没有为 null */
  taskList: {
    phase: string | null
    steps: Array<{ n: number; status: string; text: string }>
  } | null
}

export interface InboxSessionsPane {
  /** 点侧栏的收件箱一行，等右侧面板切到收件箱 */
  open(): Promise<void>
  /** 这条会话在收件箱里的行；不在为 null */
  row(sessionId: string): Promise<InboxSessionRowShot | null>
  /** 点这条会话行下面任务列表的第一步（点它 = 打开会话） */
  clickTaskList(sessionId: string): Promise<void>
  /** 把主窗口整个截成 PNG（给人看的证据，不是断言） */
  screenshot(filePath: string): Promise<void>
}

export function inboxSessionsPane(main: CdpClient): InboxSessionsPane {
  const PANEL = `document.querySelector('[data-inbox-panel]')`
  const ROW = (sid: string): string =>
    `(${PANEL}?.querySelector('[data-inbox-item=' + ${JSON.stringify(JSON.stringify(sid))} + '],[data-inbox-unread=' + ${JSON.stringify(JSON.stringify(sid))} + ']') ?? null)`
  const LIST = (sid: string): string =>
    `(${PANEL}?.querySelector('[data-inbox-task-list=' + ${JSON.stringify(JSON.stringify(sid))} + ']') ?? null)`
  const isOpen = (): Promise<boolean> =>
    main.eval<boolean>(
      `(() => { const el = ${PANEL}; return !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' })()`
    )
  return {
    open: async () => {
      if (!(await isOpen())) {
        await until(
          () => main.eval<boolean>(`!!document.querySelector('[data-sidebar-view="inbox"]')`),
          'the sidebar view switch'
        )
        await main.eval(`document.querySelector('[data-sidebar-view="inbox"]').click()`)
      }
      await until(isOpen, 'inbox panel shown')
    },
    row: (sid) =>
      main.eval<InboxSessionRowShot | null>(`(() => {
        const row = ${ROW(sid)}
        if (!row) return null
        const button = row.querySelector('button')
        const list = ${LIST(sid)}
        return {
          kind: row.hasAttribute('data-inbox-unread') ? 'unread' : (row.getAttribute('data-inbox-kind') ?? ''),
          preview: ((button?.children[1]?.textContent) ?? '').trim(),
          selected: row.getAttribute('aria-current') === 'true',
          taskList: list && row.contains(list)
            ? {
                phase: list.getAttribute('data-task-list-phase'),
                steps: [...list.querySelectorAll('[data-task-step]')].map((li) => ({
                  n: Number(li.getAttribute('data-task-step')),
                  status: li.getAttribute('data-status') ?? '',
                  text: (li.querySelector('span')?.textContent ?? '').trim()
                }))
              }
            : null
        }
      })()`),
    clickTaskList: async (sid) => {
      const ok = await main.eval<boolean>(
        `(() => { const s = ${LIST(sid)}?.querySelector('[data-task-step]'); if (!s) return false; s.click(); return true })()`
      )
      if (!ok) throw new Error(`no task list under the inbox row of ${sid}`)
    },
    screenshot: async (filePath) => {
      const shot = await main.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, Buffer.from(shot.data, 'base64'))
    }
  }
}

/** 主区那张属性卡上的一行：`data-key` + 是不是通用 key/value 行（描述符里没有的键才落通用行） */
export interface FmCardRowKey {
  key: string
  generic: boolean
}

/**
 * 主区那张属性卡（`.cm-shuvix-fmcard`）上渲染出来的全部字段行（DOM 序）—— 描述符里 `hidden` 的键（对象 id）不渲染，
 * 也不落通用行；卡不在为空数组
 */
export function fmCardRowKeys(main: CdpClient): Promise<FmCardRowKey[]> {
  return main.eval<FmCardRowKey[]>(
    `[...(document.querySelector('.cm-shuvix-fmcard')?.querySelectorAll('.cm-shuvix-fmcard-row') ?? [])].map((r) => ({
      key: r.getAttribute('data-key') ?? '',
      generic: r.classList.contains('is-generic')
    }))`
  )
}

// ─────────────────────────────────────────────────────────────────────────
// web 客户端的浏览器管理页（`#browser-manager[?section=settings]`，2026-11-01）—— 别的设备上管理运行 ShuviX 的那台
// 电脑上内置浏览器的标签页与设置。设置那一节是同一个 BrowserSettingsPage：网站列表 / 站点详情照样用
// browserSettingsPagePane / browserSiteDetailsPane（传管理页的 CDP 客户端）。

/** web 客户端顶栏的「浏览器窗口」按钮（web 里点它在新标签页开浏览器管理页） */
export interface WebBrowserButtonPane {
  present(): Promise<boolean>
  /** 带一次用户手势点它（`window.open` 开新标签页要手势） */
  clickWithGesture(): Promise<void>
}

export function webBrowserButtonPane(client: CdpClient): WebBrowserButtonPane {
  const BTN = `document.querySelector('[data-open-browser-window]')`
  const present = (): Promise<boolean> => client.eval<boolean>(`!!${BTN}`)
  return {
    present,
    clickWithGesture: async () => {
      await until(present, 'web client open-browser-window button mounted')
      const r = await client.send<{ exceptionDetails?: unknown }>('Runtime.evaluate', {
        expression: `${BTN}.click()`,
        userGesture: true,
        returnByValue: true
      })
      if (r.exceptionDetails) {
        throw new Error('open-browser-window click: ' + JSON.stringify(r.exceptionDetails))
      }
    }
  }
}

export interface BrowserManagerRow {
  id: string
  /** 行里的标题那一行字 */
  title: string
  /** 地址那一行字（改地址时没有 → ''） */
  url: string
  /** 截图面板的状态（`data-browser-tab-screenshot`：loading / shown / empty / failed）；没开 → null */
  screenshot: string | null
  /** 截图开关的 aria-expanded（'true' / 'false'）；这一行没有开关（内部页面）→ null */
  shotExpanded: string | null
  /** 截图 img 的 src 前 30 个字（没有图 → null） */
  shotSrcPrefix: string | null
  /** 截不到图的那一句（`data-browser-tab-screenshot-failed`）；没有 → null */
  shotFailed: string | null
}

export interface BrowserManagerShot {
  /** `[data-browser-manager]` 挂着 */
  present: boolean
  /** `data-browser-manager-section`：tabs / settings */
  section: string | null
  /** `data-headless` 的值（没有 → null） */
  headless: string | null
  /** 标签页那一节顶上的说明（`data-browser-manager-note`）；不在标签页 → null */
  note: string | null
  /** 标签页的行（DOM 序） */
  rows: BrowserManagerRow[]
  /** 动作失败的那一句（`data-browser-manager-error`）；没有 → null */
  error: string | null
  /** 列不出标签页的那一句（`data-browser-tabs-denied`）；没有 → null */
  denied: string | null
  /** 新建输入框里的字（不在标签页 → null） */
  newTabText: string | null
  /** 设置那一节（`[data-browser-settings-page]`）挂着 */
  settingsPage: boolean
  /** 设置里有「View history」（`[data-open-history]`） */
  openHistory: boolean
  /** 设置里有无头运行的说明（`[data-headless-search-note]`） */
  headlessSearchNote: boolean
}

export interface BrowserManagerPane {
  shot(): Promise<BrowserManagerShot>
  /** 页面上看得见的全部文字（document.body.innerText） */
  text(): Promise<string>
  /** 点顶上的分段切换：标签页 / 设置（按位置，文案随语言变） */
  switchSection(section: 'tabs' | 'settings'): Promise<void>
  /** 往新建标签页的输入框里打字（整段替换） */
  typeNewTab(text: string): Promise<void>
  /** 点 Open */
  clickOpen(): Promise<void>
  /** 点某一行的截图开关（点开 / 收起） */
  toggleScreenshot(tabId: string): Promise<void>
  /** 点某一行截图面板里的「重新截图」（截图中禁用 → 等它可点） */
  retakeScreenshot(tabId: string): Promise<void>
  /** 设置里「Delete browsing history」→ 确认 */
  clearHistory(): Promise<void>
  /** 站点详情里某条 Cookie（key = `<域>|<路径>|<名字>`）展开后：值那一格是「只在那台电脑上显示」的说明 */
  cookieValueHidden(key: string): Promise<boolean>
}

export function browserManagerPane(client: CdpClient): BrowserManagerPane {
  const ROOT = `document.querySelector('[data-browser-manager]')`
  const clickIn = async (expr: string, what: string): Promise<void> => {
    await until(
      () =>
        client.eval<boolean>(`(() => {
          const el = ${expr}
          if (!el || el.disabled) return false
          el.click()
          return true
        })()`),
      `browser manager: ${what}`
    )
    await sleep(150)
  }
  return {
    shot: () =>
      client.eval<BrowserManagerShot>(`(() => {
        const root = ${ROOT}
        if (!root) {
          return { present: false, section: null, headless: null, note: null, rows: [], error: null,
            denied: null, newTabText: null, settingsPage: false, openHistory: false,
            headlessSearchNote: false }
        }
        const input = root.querySelector('[data-browser-new-tab-input]')
        return {
          present: true,
          section: root.getAttribute('data-browser-manager-section'),
          headless: root.getAttribute('data-headless'),
          note: root.querySelector('[data-browser-manager-note]')?.textContent?.trim() ?? null,
          rows: [...root.querySelectorAll('[data-browser-manager-tab]')].map((r) => ({
            id: r.getAttribute('data-browser-manager-tab') ?? '',
            title: (r.querySelector('.min-w-0.flex-1 > div')?.textContent ?? '').trim(),
            url: (r.querySelector('[data-browser-tab-url]')?.textContent ?? '').trim(),
            screenshot:
              r.querySelector('[data-browser-tab-screenshot]')?.getAttribute('data-browser-tab-screenshot') ?? null,
            shotExpanded:
              r.querySelector('[data-browser-tab-screenshot-toggle]')?.getAttribute('aria-expanded') ?? null,
            shotSrcPrefix:
              r.querySelector('[data-browser-tab-screenshot-image]')?.getAttribute('src')?.slice(0, 30) ?? null,
            shotFailed:
              r.querySelector('[data-browser-tab-screenshot-failed]')?.textContent?.trim() ?? null
          })),
          error: root.querySelector('[data-browser-manager-error]')?.textContent?.trim() ?? null,
          denied: root.querySelector('[data-browser-tabs-denied]')?.textContent?.trim() ?? null,
          newTabText: input ? input.value : null,
          settingsPage: !!root.querySelector('[data-browser-settings-page]'),
          openHistory: !!root.querySelector('[data-open-history]'),
          headlessSearchNote: !!root.querySelector('[data-headless-search-note]')
        }
      })()`),
    text: () => client.eval<string>('document.body?.innerText ?? ""'),
    switchSection: (section) =>
      clickIn(
        `${ROOT}?.querySelectorAll('[data-browser-manager-nav] button')[${section === 'tabs' ? 0 : 1}]`,
        `switch to ${section}`
      ),
    typeNewTab: async (text) => {
      const ok = await client.eval<boolean>(`(() => {
        const el = ${ROOT}?.querySelector('[data-browser-new-tab-input]')
        if (!el) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(el, ${JSON.stringify(text)})
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      if (!ok) throw new Error('browser manager: new-tab input not found')
      await sleep(100)
    },
    clickOpen: () => clickIn(`${ROOT}?.querySelector('[data-browser-new-tab-open]')`, 'Open'),
    toggleScreenshot: (tabId) =>
      clickIn(
        `${ROOT}?.querySelector('[data-browser-manager-tab=${JSON.stringify(tabId)}] [data-browser-tab-screenshot-toggle]')`,
        `screenshot toggle of ${tabId}`
      ),
    retakeScreenshot: (tabId) =>
      clickIn(
        `${ROOT}?.querySelector('[data-browser-manager-tab=${JSON.stringify(tabId)}] [data-browser-tab-screenshot-retake]')`,
        `retake screenshot of ${tabId}`
      ),
    clearHistory: async () => {
      await clickIn(`${ROOT}?.querySelector('[data-clear-history]')`, 'delete browsing history')
      await clickIn(
        `${ROOT}?.querySelector('[data-clear-history-confirm]')`,
        'confirm delete browsing history'
      )
    },
    cookieValueHidden: (key) =>
      client.eval<boolean>(`(() => {
        const row = ${ROOT}?.querySelector('[data-site-cookie-key=${JSON.stringify(key)}]')
        return !!row?.querySelector('[data-site-cookie-value-hidden]') &&
          !row.querySelector('[data-site-cookie-value]')
      })()`)
  }
}

// ─── 对话流里的询问卡片与答完留下的记录 ──────────────────────────────
//
// 待处理的询问在列表 Footer 里（`[data-pending-card="ask|choice"]`，里面是面板 `[data-pending-inputs]`）。翻历史时的提示是
// `[data-pending-jump]`：**它在 DOM 里不代表看得见**（淡出动画要它，卡片露着时也在），「露着」一律看 aria-hidden 与计算样式的
// opacity。答完之后：审批卡的决定在工具行下面（`[data-tool-answer="allowed|remembered|denied|feedback"]`），选择题是
// `[data-ask-record]`。数字键与滚轮、点提示走 CDP 可信输入：把关量的是真布局，合成事件测不出来。

/** 询问卡片与它周围那几样东西的真实位置（视口 CSS px） */
export interface AskCardLayoutShot {
  card: ScrollRect
  /** 滚动区 */
  scroller: ScrollRect
  /** 悬浮输入卡片（textarea 所在的 `.rounded-2xl`） */
  composer: ScrollRect
  /** 输入卡片的 class（语义色只该在询问卡片上） */
  composerClass: string
  /** 面板长在输入卡片里了（笔记本才该如此） */
  panelInComposer: boolean
}

/** 「等你批准」提示的快照 */
export interface PendingJumpShot {
  present: boolean
  kind: string | null
  ariaHidden: string | null
  tabIndex: number
  /** 计算样式（淡入淡出 150ms，过渡期间是中间值 —— 调用方 until） */
  opacity: number
  text: string
  rect: ScrollRect | null
}

/** 工具行下面的一行回答 */
export interface ToolAnswerShot {
  outcome: string
  text: string
  /** 所在工具行的 `data-tool-name` */
  tool: string
  /** 记住的目标（等宽字体那一段；没有为 null） */
  target: string | null
  /** 这一行里的占位符标记数 */
  marks: number
}

/** 答完的选择题 */
export interface AskRecordShot {
  text: string
  selections: string[]
  other: string | null
  none: string | null
  answeredBy: string | null
  /** 记录那一行本身就是开关（2026-11-22 起）：展开了没有；没有开关 → null */
  expanded: boolean | null
  toggleHeight: number
  /** 那一行有没有边框（记录不再是卡片） */
  bordered: boolean
  /** 展开了才有：每个选项的文字与有没有对勾 */
  options: Array<{ text: string; checked: boolean }>
}

/** 询问卡片的最后一行（OtherAnswerRow）此刻的样子（视口坐标，CSS px） */
export interface OtherRowShot {
  value: string
  placeholder: string
  fontSize: string
  /** `[data-other-row]` */
  row: { left: number; top: number; right: number; bottom: number; width: number; height: number }
  /** 打字的那个 textarea 的高度与内容高度 */
  inputHeight: number
  inputScrollHeight: number
  /** 发送键在不在 */
  submit: boolean
  error: string | null
  focused: boolean
}

export interface InlineAskPane {
  /** 卡片的最后一行；没有卡片为 null */
  otherRow(): Promise<OtherRowShot | null>
  /** 把焦点放进那一行（`el.focus()`） */
  focusOther(): Promise<void>
  /** 把那一行整个改成这段字（原生 setter + input 事件，不动焦点） */
  setOther(text: string): Promise<void>
  /** 焦点放进那一行，可信地打进一段字（`Input.insertText`，可以有换行） */
  typeOtherTrusted(text: string): Promise<void>
  /** 焦点放进那一行，按一下真回车 */
  pressOtherEnter(): Promise<void>
  /** 焦点放进那一行，按一下真数字键 */
  pressOtherDigit(digit: string): Promise<void>
  /** 卡片的种类；没有卡片为 null */
  cardKind(): Promise<string | null>
  /** 卡片、滚动区、输入卡片的位置；没有卡片为 null */
  layout(): Promise<AskCardLayoutShot | null>
  /** 卡片的下沿没被输入卡片压着、上沿没越过滚动区（容差与把关相同：1px） */
  cardOnScreen(): Promise<boolean>
  jump(): Promise<PendingJumpShot>
  /** 等提示真的露着（aria-hidden=false、opacity 1）或真的藏着（aria-hidden=true、opacity 0） */
  waitJump(shown: boolean, timeoutMs?: number): Promise<PendingJumpShot>
  /** 真点提示（挪过去、按下、松开）；点不着（藏着）→ 抛 */
  clickJump(): Promise<void>
  /** 对话区中央滚一下真滚轮 */
  wheel(deltaY: number): Promise<void>
  /** 先让焦点离开输入框，再按一下真数字键 */
  pressDigit(digit: string): Promise<void>
  /** 不动焦点，按一下真数字键（发给此刻的焦点） */
  pressDigitInPlace(digit: string): Promise<void>
  /** 卡片上的一行（`data-ask-option`），el.click() */
  pickOption(id: string): Promise<void>
  /** 选择题的一个选项（`data-choice-option`） */
  pickChoice(label: string): Promise<void>
  confirmChoice(): Promise<void>
  answers(): Promise<ToolAnswerShot[]>
  records(): Promise<AskRecordShot[]>
  /** 点第 i 张记录的「显示 / 收起选项」 */
  toggleRecord(index: number): Promise<void>
  /** 把真滚动区滚到真底并等一拍（虚拟列表：离得远的条目不在 DOM 里） */
  scrollToEnd(): Promise<void>
  /** 让所有条目都在 DOM 里：读整段对话用（滚动区一路滚过去，取每一屏的并集，按首次出现的次序） */
  allAnswers(): Promise<ToolAnswerShot[]>
  allRecords(): Promise<AskRecordShot[]>
}

export function inlineAskPane(client: CdpClient): InlineAskPane {
  const CARD = `document.querySelector('[data-pending-card]')`
  const JUMP = `document.querySelector('[data-pending-jump]')`
  const SCROLLER = `document.querySelector('.conversation-scroller')`
  const RECT = `((el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } })`

  const layout = (): Promise<AskCardLayoutShot | null> =>
    client.eval<AskCardLayoutShot | null>(`(() => {
      const card = ${CARD}
      const ta = document.querySelector('textarea:not([data-other-input])')
      const composer = ta?.closest('.rounded-2xl, [class*="rounded-["]') ?? ta?.closest('[data-chat-input-wrap]')
      const scroller = ${SCROLLER}
      if (!card || !composer || !scroller) return null
      const rect = ${RECT}
      return {
        card: rect(card),
        scroller: rect(scroller),
        composer: rect(composer),
        composerClass: composer.getAttribute('class') ?? '',
        panelInComposer: !!composer.querySelector('[data-pending-inputs]')
      }
    })()`)

  const jump = (): Promise<PendingJumpShot> =>
    client.eval<PendingJumpShot>(`(() => {
      const el = ${JUMP}
      if (!el) return { present: false, kind: null, ariaHidden: null, tabIndex: 0, opacity: 0, text: '', rect: null }
      return {
        present: true,
        kind: el.getAttribute('data-pending-jump'),
        ariaHidden: el.getAttribute('aria-hidden'),
        tabIndex: el.tabIndex,
        opacity: Number(getComputedStyle(el).opacity),
        text: (el.textContent ?? '').trim(),
        rect: ${RECT}(el)
      }
    })()`)

  const key = async (digit: string): Promise<void> => {
    const base = { key: digit, code: `Digit${digit}`, windowsVirtualKeyCode: digit.charCodeAt(0) }
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      ...base,
      text: digit,
      unmodifiedText: digit
    })
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  const clickIn = async (selector: string, what: string): Promise<void> => {
    const ok = await client.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el || el.disabled) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`${what} is not clickable`)
  }

  const answers = (): Promise<ToolAnswerShot[]> =>
    client.eval<ToolAnswerShot[]>(
      `[...document.querySelectorAll('[data-tool-answer]')].map((el) => ({
        outcome: el.getAttribute('data-tool-answer') ?? '',
        text: (el.textContent ?? '').trim(),
        tool: el.closest('[data-tool-name]')?.getAttribute('data-tool-name') ?? '',
        target: el.querySelector('.font-mono')?.textContent ?? null,
        marks: el.querySelectorAll('[data-redaction-placeholder]').length
      }))`
    )

  const records = (): Promise<AskRecordShot[]> =>
    client.eval<AskRecordShot[]>(
      `[...document.querySelectorAll('[data-ask-record]')].map((el) => {
        const toggle = el.querySelector('[data-ask-record-toggle]')
        return {
          text: (el.textContent ?? '').trim(),
          selections: [...el.querySelectorAll('[data-ask-record-selection]')].map((s) => (s.textContent ?? '').trim()),
          other: el.querySelector('[data-ask-record-other]')?.textContent ?? null,
          none: el.querySelector('[data-ask-record-none]')?.textContent ?? null,
          answeredBy: el.querySelector('[data-ask-record-by] [data-answered-by]')?.getAttribute('data-answered-by') ?? null,
          expanded: toggle ? toggle.getAttribute('aria-expanded') === 'true' : null,
          toggleHeight: toggle ? toggle.getBoundingClientRect().height : 0,
          bordered: [el, toggle].some((n) => n && parseFloat(getComputedStyle(n).borderTopWidth) > 0),
          options: [...el.querySelectorAll('[data-ask-record-options] li')].map((li) => ({
            text: (li.textContent ?? '').trim(),
            checked: !!li.querySelector('svg.lucide-check')
          }))
        }
      })`
    )

  /** 一路滚过整段对话，把每一屏读到的并起来（键 = 文字 + 所在的条目） */
  const sweep = async <T>(read: () => Promise<T[]>, keyOf: (item: T) => string): Promise<T[]> => {
    const seen = new Map<string, T>()
    const collect = async (): Promise<void> => {
      for (const item of await read()) {
        const k = keyOf(item)
        if (!seen.has(k)) seen.set(k, item)
      }
    }
    await client.eval(`(() => { const s = ${SCROLLER}; if (s) s.scrollTop = 0; return true })()`)
    await sleep(150)
    for (;;) {
      await collect()
      const done = await client.eval<boolean>(`(() => {
        const s = ${SCROLLER}
        if (!s) return true
        if (s.scrollTop + s.clientHeight >= s.scrollHeight - 2) return true
        s.scrollTop += Math.max(200, s.clientHeight - 100)
        return false
      })()`)
      await sleep(120)
      if (done) break
    }
    await collect()
    return [...seen.values()]
  }

  const OTHER = `document.querySelector('[data-pending-inputs] [data-other-input]')`
  const focusOther = async (): Promise<void> => {
    const ok = await client.eval<boolean>(`(() => {
      const el = ${OTHER}
      if (!el) return false
      el.focus()
      el.selectionStart = el.selectionEnd = el.value.length
      return document.activeElement === el
    })()`)
    if (!ok) throw new Error('no other-answer row to focus')
  }

  return {
    otherRow: () =>
      client.eval<OtherRowShot | null>(`(() => {
        const input = ${OTHER}
        const row = input?.closest('[data-other-row]')
        if (!input || !row) return null
        const r = row.getBoundingClientRect()
        return {
          value: input.value,
          placeholder: input.getAttribute('placeholder') ?? '',
          fontSize: getComputedStyle(input).fontSize,
          row: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
          inputHeight: input.getBoundingClientRect().height,
          inputScrollHeight: input.scrollHeight,
          submit: !!row.querySelector('[data-other-submit]'),
          error: row.querySelector('[data-other-error]')?.textContent ?? null,
          focused: document.activeElement === input
        }
      })()`),
    focusOther,
    setOther: async (text) => {
      const ok = await client.eval<boolean>(`(() => {
        const el = ${OTHER}
        if (!el) return false
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        set.call(el, ${JSON.stringify(text)})
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      if (!ok) throw new Error('no other-answer row to write in')
    },
    typeOtherTrusted: async (text) => {
      await focusOther()
      await client.send('Input.insertText', { text })
    },
    pressOtherEnter: async () => {
      await focusOther()
      const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        ...base,
        text: '\r',
        unmodifiedText: '\r'
      })
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    },
    pressOtherDigit: async (digit) => {
      await focusOther()
      await key(digit)
    },
    cardKind: () =>
      client.eval<string | null>(`${CARD}?.getAttribute('data-pending-card') ?? null`),
    layout,
    cardOnScreen: async () => {
      const at = await layout()
      if (!at) return false
      return at.card.bottom <= at.composer.top + 1 && at.card.top >= at.scroller.top - 1
    },
    jump,
    waitJump: (shown, timeoutMs = 5_000) =>
      until(
        async () => {
          const j = await jump()
          if (!j.present) return null
          const ok = shown
            ? j.ariaHidden === 'false' && j.opacity >= 0.99
            : j.ariaHidden === 'true' && j.opacity <= 0.01
          return ok ? j : null
        },
        `pending-jump pill ${shown ? 'shown' : 'hidden'}`,
        timeoutMs
      ),
    clickJump: async () => {
      const j = await jump()
      if (!j.rect || j.ariaHidden !== 'false') throw new Error('pending-jump pill is not shown')
      const x = j.rect.left + j.rect.width / 2
      const y = j.rect.top + j.rect.height / 2
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1
      })
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1
      })
    },
    wheel: async (deltaY) => {
      const point = await client.eval<{ x: number; y: number }>(`(() => {
        const r = ${SCROLLER}.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 3 }
      })()`)
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        ...point,
        deltaX: 0,
        deltaY
      })
    },
    pressDigit: async (digit) => {
      await client.eval(`(document.activeElement?.blur?.(), true)`)
      await key(digit)
    },
    pressDigitInPlace: key,
    pickOption: (id) =>
      clickIn(`[data-pending-card] [data-ask-option=${JSON.stringify(id)}]`, `ask option ${id}`),
    pickChoice: (label) =>
      clickIn(
        `[data-pending-card] [data-choice-option=${JSON.stringify(label)}]`,
        `choice option ${label}`
      ),
    confirmChoice: () => clickIn('[data-pending-card] [data-choice-confirm]', 'choice confirm'),
    answers,
    records,
    toggleRecord: async (index) => {
      const ok = await client.eval<boolean>(`(() => {
        const toggle = document.querySelectorAll('[data-ask-record]')[${index}]?.querySelector('[data-ask-record-toggle]')
        if (!toggle) return false
        toggle.click()
        return true
      })()`)
      if (!ok) throw new Error(`ask record ${index} has no toggle`)
    },
    scrollToEnd: async () => {
      await client.eval(
        `(() => { const s = ${SCROLLER}; if (s) s.scrollTop = s.scrollHeight; return true })()`
      )
      await sleep(250)
    },
    allAnswers: () => sweep(answers, (a) => `${a.tool}|${a.outcome}|${a.text}`),
    allRecords: () => sweep(records, (r) => r.text)
  }
}

// ───────────────────────────────────────────────────────────
// 对话里的会话链接（chat-ui SessionLinkChip，`[data-session-link="<会话 id>"]`）：能切会话且会话还在 = 一颗按钮，
// 否则是一段带图标的文字。点击经真实鼠标事件（CDP Input），不是 el.click()。

/** 一枚会话链接 */
export interface SessionLinkShot {
  /** 目标会话 id */
  session: string
  /** 显示的文字 */
  text: string
  /** 悬停说明 */
  title: string
  /** 是不是一颗按钮 */
  button: boolean
  /** 文字前面有没有图标 */
  icon: boolean
  /** 所在消息的 `data-msg-id` */
  msgId: string
}

export interface SessionLinksPane {
  /** 这条消息里的全部会话链接（DOM 序） */
  inMessage(msgId: string): Promise<SessionLinkShot[]>
  /** 把第 index 枚（这条消息内，DOM 序）滚进视野并用真实鼠标点它 */
  click(msgId: string, index: number): Promise<void>
  /** 这条消息的矩形（截图用） */
  messageRect(msgId: string): Promise<{ x: number; y: number; width: number; height: number }>
  /** 这条消息是否有一部分在对话滚动区的可视范围内 */
  messageOnScreen(msgId: string): Promise<boolean>
}

export function sessionLinksPane(main: CdpClient): SessionLinksPane {
  const MSG = (id: string): string =>
    `document.querySelector('[data-msg-id=' + ${JSON.stringify(JSON.stringify(id))} + ']')`
  const CHIPS = (id: string): string =>
    `[...(${MSG(id)}?.querySelectorAll('[data-session-link]') ?? [])]`
  return {
    inMessage: (msgId) =>
      main.eval<SessionLinkShot[]>(
        `${CHIPS(msgId)}.map((el) => ({
          session: el.getAttribute('data-session-link') ?? '',
          text: (el.textContent ?? '').trim(),
          title: el.getAttribute('title') ?? '',
          button: el.tagName === 'BUTTON',
          icon: el.firstElementChild?.tagName.toLowerCase() === 'svg',
          msgId: ${JSON.stringify(msgId)}
        }))`
      ),
    click: async (msgId, index) => {
      const point = await main.eval<{ x: number; y: number }>(`(() => {
        const el = ${CHIPS(msgId)}[${index}]
        el.scrollIntoView({ block: 'center' })
        const r = el.getClientRects()[0]
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`)
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await main.send('Input.dispatchMouseEvent', {
          type,
          x: point.x,
          y: point.y,
          ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
        })
      }
    },
    messageRect: (msgId) =>
      main.eval(`(() => {
        const r = ${MSG(msgId)}.getBoundingClientRect()
        return { x: r.left, y: r.top, width: r.width, height: r.height }
      })()`),
    messageOnScreen: (msgId) =>
      main.eval<boolean>(`(() => {
        const el = ${MSG(msgId)}
        const box = document.querySelector('.conversation-scroller')
        if (!el || !box) return false
        const r = el.getBoundingClientRect()
        const b = box.getBoundingClientRect()
        return r.bottom > b.top && r.top < b.bottom
      })()`)
  }
}

// ───────────────────────────────────────────────────────────
// 「系统提示词的来源改了」的小图标（chat-ui SystemPromptIndicator，`[data-system-prompt-indicator]`）：输入卡片底部
// 工具行里、用量环左边。`data-stale` = 来源变了的段落 key（空格分隔，固定次序）。点开是一个气泡
// （`[data-system-prompt-popover]`，role=dialog）：哪几样改了、提示、[重建]。点击一律经真实鼠标事件（CDP Input），
// 不是 el.click() —— 气泡靠 document 上的 pointerdown 收起，合成的 click 不经过它。

/** 小图标此刻的样子 */
export interface SystemPromptIndicatorShot {
  /** 来源变了的段落 key（`data-stale`，按序） */
  stale: string[]
  /** 图标按钮的 aria-label */
  label: string
  /** 气泡开着（aria-expanded） */
  expanded: boolean
  /** 紧挨着的下一个兄弟是不是用量环（`data-context-ring`） */
  beforeContextRing: boolean
}

/** 气泡此刻的样子 */
export interface SystemPromptPopoverShot {
  /** 说明那一行（列出来源） */
  text: string
  /** 提示行（会话在跑时换成「等它停下」） */
  hint: string
  /** [重建] 是否禁用（重建中 / 会话在跑） */
  rebuildDisabled: boolean
}

export interface SystemPromptIndicatorPane {
  /** 小图标不在屏 → null */
  indicator(): Promise<SystemPromptIndicatorShot | null>
  /** 真实鼠标点小图标，等气泡出现（已经开着就不点） */
  openPopover(): Promise<SystemPromptPopoverShot>
  /** 气泡不在 → null */
  popover(): Promise<SystemPromptPopoverShot | null>
  /** 真实鼠标点气泡里的 [重建]；按钮不在 / 被盖住即抛 */
  clickRebuild(): Promise<void>
  /** 真按一下 Esc（CDP Input，落在此刻有焦点的元素上、冒泡到 document） */
  pressEscape(): Promise<void>
  /** 真实鼠标点一下小图标之外（输入框中心） */
  clickOutside(): Promise<void>
  /** 把输入卡片（连同开着的气泡）截成 PNG 写到 `filePath`（外扩 `pad` 像素）—— 给人看的证据，不是断言 */
  screenshotComposer(filePath: string, pad?: number): Promise<void>
}

export function systemPromptIndicatorPane(main: CdpClient): SystemPromptIndicatorPane {
  const BUTTON = `document.querySelector('[data-context-indicator]')`
  const POPOVER = `document.querySelector('[data-context-popover]')`
  const REBUILD = `${POPOVER}?.querySelector('[data-context-rebuild]')`
  const CARD = `document.querySelector('textarea:not([data-other-input])')?.closest('.rounded-2xl')`

  /** 元素中心点（且那一点命中的就是它）；不在 / 被盖住 → null */
  const centerOf = (expr: string): Promise<{ x: number; y: number } | null> =>
    main.eval<{ x: number; y: number } | null>(`(() => {
      const el = ${expr}
      if (!el) return null
      const r = el.getBoundingClientRect()
      const x = r.left + r.width / 2
      const y = r.top + r.height / 2
      const hit = document.elementFromPoint(x, y)
      return hit && (hit === el || el.contains(hit)) ? { x, y } : null
    })()`)

  const click = async (point: { x: number; y: number }): Promise<void> => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await main.send('Input.dispatchMouseEvent', {
        type,
        x: point.x,
        y: point.y,
        ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
      })
    }
  }

  const popover = (): Promise<SystemPromptPopoverShot | null> =>
    main.eval<SystemPromptPopoverShot | null>(`(() => {
      const el = ${POPOVER}
      if (!el) return null
      const btn = el.querySelector('[data-context-rebuild]')
      const sources = el.querySelector('[data-context-sources]')
      return {
        text: (sources?.textContent ?? el.textContent ?? '').trim(),
        hint: (el.querySelector('[data-context-stale-hint]')?.textContent ?? '').trim(),
        rebuildDisabled: !!btn?.disabled
      }
    })()`)

  return {
    indicator: () =>
      main.eval<SystemPromptIndicatorShot | null>(`(() => {
        const btn = ${BUTTON}
        if (!btn) return null
        const staleAttr = btn.getAttribute('data-context-stale')
        if (!staleAttr) return null
        return {
          stale: staleAttr.split(' ').filter((key) => key !== ''),
          label: btn.getAttribute('title') || btn.getAttribute('aria-label') || '',
          expanded: btn.getAttribute('aria-expanded') === 'true',
          beforeContextRing: true
        }
      })()`),
    openPopover: async () => {
      const already = await popover()
      if (already) return already
      const point = await centerOf(BUTTON)
      if (!point) throw new Error('system prompt indicator is not on screen')
      await click(point)
      return until(popover, 'system prompt popover open')
    },
    popover,
    clickRebuild: async () => {
      const point = await centerOf(REBUILD)
      if (!point) throw new Error('system prompt rebuild button is not on screen')
      await click(point)
    },
    pressEscape: async () => {
      const key = {
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27
      }
      await main.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key })
      await main.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
    },
    clickOutside: async () => {
      const point = await main.eval<{ x: number; y: number } | null>(`(() => {
        const el = document.querySelector('textarea:not([data-other-input])')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.left + 12, y: r.top + 12 }
      })()`)
      if (!point) throw new Error('no composer textarea to click')
      await click(point)
    },
    screenshotComposer: async (filePath, pad = 12) => {
      const rect = await main.eval<ViewportRect | null>(`(() => {
        const card = ${CARD}
        if (!card) return null
        const boxes = [card, ${POPOVER}].filter(Boolean).map((el) => el.getBoundingClientRect())
        const left = Math.min(...boxes.map((b) => b.left))
        const top = Math.min(...boxes.map((b) => b.top))
        const right = Math.max(...boxes.map((b) => b.right))
        const bottom = Math.max(...boxes.map((b) => b.bottom))
        return { x: left, y: top, width: right - left, height: bottom - top }
      })()`)
      if (!rect) throw new Error('no composer card on screen to screenshot')
      const x = Math.max(0, rect.x - pad)
      const y = Math.max(0, rect.y - pad)
      const shot = await main.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        clip: {
          x,
          y,
          width: rect.width + (rect.x - x) + pad,
          height: rect.height + (rect.y - y) + pad,
          scale: 1
        }
      })
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, Buffer.from(shot.data, 'base64'))
    }
  }
}

// ─── 目标（`/goal`，docs/goal-mode-design.md §16）—— 设目标的那条消息（发在管理员会话里）上的「目标」胶囊 ───

export interface GoalPane {
  /** 带「目标」Token 胶囊（`data-token-kind="goal"`）的用户气泡的 `data-msg-id`，DOM 序 */
  goalChipMessages(): Promise<string[]>
}

/** 当前对话里设目标的那条消息。管理员是不是管理员看侧栏那一行的 ◎（`sidebarPane.goalMarkOf`） */
export function goalPane(main: CdpClient): GoalPane {
  return {
    goalChipMessages: () =>
      main.eval<string[]>(
        `[...document.querySelectorAll('[data-msg-role="user"]')]
          .filter((el) => el.querySelector('[data-token-kind="goal"]'))
          .map((el) => el.getAttribute('data-msg-id') ?? '')`
      )
  }
}

// ─── 文件时间线（右侧面板第三个标签，docs/file-library-timeline-tests.md §13）───

export interface LibraryTimelineRowShot {
  /** 所在那一天（`data-timeline-day`，本地 YYYY-MM-DD） */
  day: string
  /** 行上的 `data-session`：会话 id；没有会话（或会话已删）是 '' */
  sessionId: string
  /** 第二行里的会话名；没有会话是空串 */
  sessionTitle: string
  /** 会话名能不能点（`[data-timeline-open-session]`） */
  canOpenSession: boolean
  /** `data-timeline-file` = 库里那一件的 id */
  id: string
  /** `data-relation`：sent / attached / shown / produced；没有会话关联为 '' */
  relation: string
  /** 带 `data-missing`（文件不在了，或小图没解出来） */
  missing: boolean
  /** `[data-timeline-name]` 的文字 */
  name: string
  /** `[data-timeline-meta]` 的文字（大小，或「文件不存在」） */
  meta: string
}

export interface LibraryTimelinePane {
  /** 打开右侧面板并点到文件标签（图标 `lucide-images`），等时间线可见 */
  open(): Promise<void>
  /** 文件标签那一格此刻可见吗 */
  active(): Promise<boolean>
  /** 每一天里的每一行（一件文件在一条会话名下是一行），DOM 序 */
  rows(): Promise<LibraryTimelineRowShot[]>
  /** 点一件文件（开预览窗口）；没有这一件抛错 */
  clickFile(id: string): Promise<void>
  /** 点一行里的会话名（打开那条会话）；会话名不可点 / 没有这条会话的行抛错 */
  clickSession(sessionId: string): Promise<void>
  /** 空态（`[data-timeline-empty]`）在不在 */
  empty(): Promise<boolean>
  /**
   * 在这一件的那一行上右键（合成的 contextmenu），回弹出的菜单项；`pick` = 让原生菜单桩选中的那一项的 id，
   * null = 只看不选。菜单要先向主进程问路径（`library.locate`）才弹，这里等到它弹出。没有这一行抛错。
   * 别选 `reveal`：`app:reveal-path` 没有桩，会在跑测试的机器上打开文件管理器。
   */
  rowMenu(id: string, pick: string | null): Promise<MenuItemShot[]>
  /** 把 `navigator.clipboard.writeText` 换成记录器（并清空记录）—— 绝不写跑测试的人的剪贴板 */
  stubClipboard(): Promise<void>
  /** 记录器记下的文字，按先后 */
  clipboardWrites(): Promise<string[]>
}

export function libraryTimelinePane(main: CdpClient): LibraryTimelinePane {
  const PANE = `document.querySelector('[data-sidebar-library-files]')`
  const ROOT = `${PANE}?.querySelector('[data-library-timeline]')`
  const TAB = `document.querySelector('[data-sidebar-view-pane="library"] [data-library-tab="files"]')`
  const active = (): Promise<boolean> =>
    main.eval<boolean>(
      `(() => {
        const view = document.querySelector('[data-sidebar-view-pane="library"]')
        const p = ${PANE}
        return !!view && view.style.display !== 'none' && !!p && p.style.display !== 'none' && !!${ROOT}
      })()`
    )
  const clickIn = async (target: string, what: string): Promise<void> => {
    const ok = await main.eval<boolean>(
      `(() => { const el = ${target}; if (!el) return false; el.scrollIntoView({ block: 'nearest' }); el.click(); return true })()`
    )
    if (!ok) throw new Error(`no ${what}`)
  }

  return {
    open: async () => {
      await showSidebarView(main, 'library')
      await until(() => main.eval<boolean>(`!!${TAB}`), 'files sub-tab mounted')
      await main.eval(`${TAB}.click()`)
      await until(active, 'file timeline visible')
    },
    active,
    rows: () =>
      main.eval<
        LibraryTimelineRowShot[]
      >(`[...(${ROOT}?.querySelectorAll('[data-timeline-day]') ?? [])]
        .flatMap((day) => [...day.querySelectorAll('[data-timeline-row]')].map((row) => {
          const file = row.querySelector('[data-timeline-file]')
          const open = row.querySelector('[data-timeline-open-session]')
          const session = open ?? row.querySelector('[data-timeline-session-name]')
          return {
            day: day.getAttribute('data-timeline-day') ?? '',
            sessionId: row.getAttribute('data-session') ?? '',
            sessionTitle: (session?.textContent ?? '').trim(),
            canOpenSession: !!open,
            id: file?.getAttribute('data-timeline-file') ?? '',
            relation: file?.getAttribute('data-relation') ?? '',
            missing: !!file?.hasAttribute('data-missing'),
            name: (row.querySelector('[data-timeline-name]')?.textContent ?? '').trim(),
            meta: (row.querySelector('[data-timeline-meta]')?.textContent ?? '').trim()
          }
        }))`),
    clickFile: (id) =>
      clickIn(
        `${ROOT}?.querySelector('[data-timeline-file=${JSON.stringify(id)}]')`,
        `timeline file ${id}`
      ),
    clickSession: (sessionId) =>
      clickIn(
        `${ROOT}?.querySelector('[data-timeline-open-session=${JSON.stringify(sessionId)}]')`,
        `clickable session name on the timeline for session ${sessionId}`
      ),
    empty: () => main.eval<boolean>(`!!${ROOT}?.querySelector('[data-timeline-empty]')`),
    rowMenu: async (id, pick) => {
      await armMenu(main, pick)
      const fired = await main.eval<boolean>(`(() => {
        const row = ${ROOT}?.querySelector('[data-timeline-file=${JSON.stringify(id)}]')?.closest('[data-timeline-row]')
        if (!row) return false
        row.scrollIntoView({ block: 'nearest' })
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        return true
      })()`)
      if (!fired) throw new Error(`no timeline row for file ${id}`)
      return lastMenuItems(main)
    },
    stubClipboard: async () => {
      await main.eval(`(() => {
        window.__e2eClipboard = []
        const fake = {
          writeText: (text) => {
            window.__e2eClipboard.push(String(text))
            return Promise.resolve()
          }
        }
        Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => fake })
        return true
      })()`)
    },
    clipboardWrites: () => main.eval<string[]>(`window.__e2eClipboard ?? []`)
  }
}

// ─── 看图层（chat-ui ImageViewer，2026-11-20）──────────────────────────────────────────────
//
// 点一张图在当前窗口叠一层看：根 `[data-image-viewer=desktop|touch]`（挂在 body 上），图 `[data-image-viewer-image]`，
// 顶栏名字 `[data-image-viewer-name]`（只有桌面样式有）、第几张 `[data-image-viewer-counter]`，按钮
// `[data-image-viewer-action=zoom-out|zoom-in|copy|download|open|close]`，翻页 `[data-image-viewer-nav=prev|next]`，
// 缩略图条 `[data-image-viewer-thumb=<i>]`。

export interface ImageViewerShot {
  variant: string
  /** 顶栏的名字（手机样式没有 → ''） */
  name: string
  /** 「2 / 3」；一组只有一张 → '' */
  counter: string
  src: string
  naturalWidth: number
  naturalHeight: number
  /** 图解码完了 */
  loaded: boolean
  /** 顶栏上有哪些按钮（DOM 序） */
  actions: string[]
  thumbs: number
}

export interface ImageViewerPane {
  /** 看图层此刻的样子；没开 → null */
  shot(): Promise<ImageViewerShot | null>
  /** 等它开着、图解码完（且满足 `ok`），交回那一刻的样子 */
  waitLoaded(ok?: (s: ImageViewerShot) => boolean, what?: string): Promise<ImageViewerShot>
  /** 点顶栏的一个按钮；没有这个按钮抛错 */
  action(name: string): Promise<void>
  /** 等它关掉 */
  waitClosed(): Promise<void>
}

export function imageViewerPane(client: CdpClient): ImageViewerPane {
  const shot = (): Promise<ImageViewerShot | null> =>
    client.eval<ImageViewerShot | null>(`(() => {
      const root = document.querySelector('[data-image-viewer]')
      if (!root) return null
      const img = root.querySelector('[data-image-viewer-image]')
      return {
        variant: root.getAttribute('data-image-viewer') ?? '',
        name: root.querySelector('[data-image-viewer-name]')?.textContent ?? '',
        counter: root.querySelector('[data-image-viewer-counter]')?.textContent ?? '',
        src: img?.getAttribute('src') ?? '',
        naturalWidth: img?.naturalWidth ?? 0,
        naturalHeight: img?.naturalHeight ?? 0,
        loaded: !!img && img.complete && img.naturalWidth > 0,
        actions: [...root.querySelectorAll('[data-image-viewer-action]')].map((b) => b.getAttribute('data-image-viewer-action') ?? ''),
        thumbs: root.querySelectorAll('[data-image-viewer-thumb]').length
      }
    })()`)
  return {
    shot,
    waitLoaded: (ok, what = 'image viewer loaded') =>
      until(async () => {
        const s = await shot()
        return s && s.loaded && (!ok || ok(s)) ? s : null
      }, what),
    action: async (name) => {
      const ok = await client.eval<boolean>(
        `(() => { const b = document.querySelector('[data-image-viewer-action=${JSON.stringify(name)}]'); if (!b) return false; b.click(); return true })()`
      )
      if (!ok) throw new Error(`no image viewer action ${name}`)
    },
    waitClosed: async () => {
      await until(async () => ((await shot()) === null ? true : null), 'image viewer closed')
    }
  }
}

// ─── 压缩前的历史（往上翻接上来的那几段，chat-ui useCompactedHistory） ───

/** 对话列里此刻渲染着的一项（Virtuoso 的项外框 + 里面 MessageRenderer 的 data-msg-id） */
export interface CompactedListItem {
  /** 消息 id（MessageRenderer 根的 data-msg-id；一张卡是它的锚点消息） */
  msgId: string
  /** Virtuoso 的 `data-item-index`（带着 firstItemIndex：接上压缩前的历史之后它不从 1_000_000 起） */
  itemIndex: number
  /** 这一项里有压缩分隔线 `[data-compaction-divider]` */
  divider: boolean
  /** 整项的文本（找 U1 / R1 这类标记用） */
  text: string
  top: number
  bottom: number
}

export interface CompactedHistoryPane {
  /** 此刻渲染着的项，按 DOM 次序 */
  items(): Promise<CompactedListItem[]>
  /** 把滚动区设到最顶（Virtuoso 随即报「在顶部」） */
  scrollToTop(): Promise<void>
  /** 某条分隔线（按它所在压缩摘要的消息 id）的视口 top；不在 DOM 里为 null */
  dividerTop(msgId: string): Promise<number | null>
  /** 逐帧（rAF）读 `ms` 毫秒那条分隔线的 top（读不到的帧记 null） */
  sampleDividerTop(msgId: string, ms: number): Promise<Array<number | null>>
  /** 这一项里有没有「回退到这里」按钮（按无障碍名，en 界面） */
  hasRollback(msgId: string): Promise<boolean>
  /** 这一项里有没有「从这里分支」按钮 */
  hasFork(msgId: string): Promise<boolean>
  /**
   * 从最顶滚到最底（每次九成屏）把整份列表的项都收一遍，按 itemIndex 排好；同一 itemIndex 只记一次。
   * 滚过最顶会让列表去取更早的一段 —— 调用方先把能取的都取完
   */
  scan(): Promise<CompactedListItem[]>
}

export function compactedHistoryPane(main: CdpClient): CompactedHistoryPane {
  const SCROLLER = `document.querySelector('.conversation-scroller')`
  const ITEMS = `(() => {
    const el = ${SCROLLER}
    if (!el) return []
    return [...el.querySelectorAll('[data-item-index]')].flatMap((wrap) => {
      const msg = wrap.querySelector('[data-msg-id]')
      if (!msg) return []
      const r = wrap.getBoundingClientRect()
      return [{
        msgId: msg.getAttribute('data-msg-id') ?? '',
        itemIndex: Number(wrap.getAttribute('data-item-index')),
        divider: !!wrap.querySelector('[data-compaction-divider]'),
        text: wrap.textContent ?? '',
        top: r.top,
        bottom: r.bottom
      }]
    })
  })()`
  const itemSel = (msgId: string): string =>
    `document.querySelector('.conversation-scroller [data-msg-id="' + CSS.escape(${JSON.stringify(msgId)}) + '"]')`
  const items = (): Promise<CompactedListItem[]> => main.eval<CompactedListItem[]>(ITEMS)
  const dividerTopExpr = (msgId: string): string => `(() => {
    const host = ${itemSel(msgId)}
    const line = host?.querySelector('[data-compaction-divider]')
    return line ? line.getBoundingClientRect().top : null
  })()`
  const hasButton = (msgId: string, selector: string): Promise<boolean> =>
    main.eval<boolean>(`(() => {
      const host = ${itemSel(msgId)}
      return !!host?.querySelector(${JSON.stringify(selector)})
    })()`)

  return {
    items,
    scrollToTop: async () => {
      // 先发一个 wheel：像人滚动一样（人一动，列表就不再替接上来的那一段摆位置），再把位置拨到顶
      await main.eval(
        `(() => { const el = ${SCROLLER}; if (el) { el.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 })); el.scrollTop = 0 } return true })()`
      )
      await sleep(60)
    },
    dividerTop: (msgId) => main.eval<number | null>(dividerTopExpr(msgId)),
    sampleDividerTop: (msgId, ms) =>
      main.eval<Array<number | null>>(`new Promise((resolve) => {
        const out = []
        const t0 = performance.now()
        const tick = () => {
          out.push(${dividerTopExpr(msgId)})
          if (performance.now() - t0 >= ${ms}) resolve(out)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })`),
    hasRollback: (msgId) => hasButton(msgId, 'button[aria-label="Rollback to here"]'),
    hasFork: (msgId) => hasButton(msgId, '[data-fork-reply]'),
    scan: async () => {
      const seen = new Map<number, CompactedListItem>()
      await main.eval(`(() => { const el = ${SCROLLER}; if (el) el.scrollTop = 0; return true })()`)
      for (let i = 0; i < 400; i++) {
        await sleep(120)
        for (const item of await items())
          if (!seen.has(item.itemIndex)) seen.set(item.itemIndex, item)
        const atEnd = await main.eval<boolean>(`(() => {
          const el = ${SCROLLER}
          if (!el) return true
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) return true
          el.scrollTop = el.scrollTop + Math.max(100, Math.floor(el.clientHeight * 0.9))
          return false
        })()`)
        if (atEnd) break
      }
      return [...seen.values()].sort((a, b) => a.itemIndex - b.itemIndex)
    }
  }
}
