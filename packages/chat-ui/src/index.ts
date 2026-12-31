/**
 * @shuvix/chat-ui — 可复用聊天对话框包。
 *
 * 对外提供 <Conversation> 对话区核心 + 注入口（ChatApi / ChatHost），
 * 以及对话域 stores / hooks / 渲染组件（桌面/扩展宿主复用；外部项目按需使用）。
 */

// ── 注入口 ──
export { getChatApi, setChatApi } from './api/chatApi'
export { getSessionChannelApi, setSessionChannelApi, getHostApi } from './api/chatApi'
export type { ChatApi, SessionChannelApi, HostApi } from './api/chatApi'
export { ChatHostProvider } from './host/ChatHost'
export { useChatHost, useChatDensity } from './host/chatHostContext'
export type {
  ChatHostValue,
  ChatDensity,
  ChatAppearance,
  ChatModelSelection,
  ChatVoiceConfig,
  ChatRuntimeEnvHost,
  ChatRuntimeEnvItem
} from './host/chatHostContext'

// ── 对话区组件 ──
export { Conversation } from './components/chat/Conversation'
export { InputArea } from './components/chat/InputArea'
export { ModelPicker } from './components/chat/ModelPicker'
export { RuntimeEnvBadge } from './components/chat/RuntimeEnvBadge'
export { ModelSelect } from './components/chat/ModelSelect'
export type { ModelSelectProps, ModelSelectThinking } from './components/chat/ModelSelect'
export { ToolPicker } from './components/chat/ToolPicker'
export { CacheBreakConfirmHost, confirmAgentChange } from './components/chat/CacheBreakConfirm'
export { MessageRenderer } from './components/chat/MessageRenderer'
export type { VisibleItem } from './components/chat/MessageRenderer'
export { AssistantBubble } from './components/chat/AssistantBubble'
export { UserBubble } from './components/chat/UserBubble'
export { ThinkingBlock } from './components/chat/ThinkingBlock'
export { RedactedMark, RedactedText } from './components/chat/RedactedText'
export {
  RedactionSessionProvider,
  useRedactionSessionId,
  useRestoreForCopy,
  useRestoredText
} from './hooks/useRedaction'
export { forgetRedactions } from './stores/redactionCache'
export { ToolCallBlock } from './components/chat/ToolCallBlock'
export { StepGroupView } from './components/chat/StepGroupView'
export { groupConsecutiveSteps, makeLiveToolBlock } from './components/chat/stepGrouping'
export { buildVisibleItems } from './components/chat/conversationItems'
export { CodeBlock, ArtifactPreview } from './components/chat/CodeBlock'
export {
  markdownComponents,
  markdownRemarkPlugins,
  markdownRehypePlugins
} from './components/chat/markdownComponents'
export {
  MarkdownSourceContext,
  MarkdownStreamingContext
} from './components/chat/markdownStreaming'
export { DiffViewer } from './components/chat/DiffViewer'
export { TokenBadge, InvalidTokenBadge } from './components/chat/InlineTokenBadge'
export { TokenChip, TokenPayloadDialog } from './components/chat/TokenChip'
export { InstructionNoticeRow } from './components/chat/InstructionNoticeRow'
export { SystemNoticeRow } from './components/chat/SystemNoticeRow'
export { BotAvatar } from './components/common/BotAvatar'
export { StreamingFooter } from './components/chat/StreamingFooter'
export { PendingInputsPanel } from './components/chat/PendingInputsPanel'
export { InputRequestForm } from './components/chat/InputRequestForm'
export {
  OptionHotkeyGuardContext,
  OptionHotkeyScopeContext,
  OPTION_HOTKEY_SCOPE_ATTR,
  focusInOptionHotkeyScope
} from './components/chat/inputs/OptionRows'
export type { InputRequestFormProps } from './components/chat/InputRequestForm'
export { PendingInputsDrawer } from './components/chat/PendingInputsDrawer'
export { ThreadDrawer } from './components/chat/ThreadDrawer'
export { FollowUpQueue } from './components/chat/FollowUpQueue'
export { TaskListPanel, TaskListSteps } from './components/chat/TaskListPanel'
export { SlashCommandPopover } from './components/chat/SlashCommandPopover'

// ── 图导出（对话图卡与笔记本 widget 共用一个面板） ──
export { FigureExportPanel, FigureExportButton } from './components/figure/FigureExportPanel'
export { authoredFigureSource, figureLabelOf } from './components/figure/figureExport'
export type {
  FigureExportSource,
  FigureBuildOptions,
  StandaloneSvg
} from './components/figure/figureExport'
export { mermaidTitleOf } from './components/figure/figureExportPure'

// ── 对话域 stores ──
export * from './stores/chatStore'
export * from './stores/subSessionStore'
export * from './stores/bgTaskStore'
export * from './stores/unreadStore'
export * from './stores/imageViewerStore'
export {
  ImageViewer,
  IMAGE_VIEWER_HISTORY_MARK,
  type ImageViewerProps
} from './components/imageViewer/ImageViewer'

// ── 视图同步（P3-08） ──
export { createSyncClient, syncClientFor } from './sync/syncClient'
export type {
  SyncClient,
  SyncClientOptions,
  ViewBindingState,
  ViewBindingStatus,
  ViewEvent,
  ViewSubscription
} from './sync/syncClient'

// ── 对话域 hooks ──
export { useSessionInit } from './hooks/useSessionInit'
export { useSessionView } from './hooks/useSessionView'
export { useAgentView, type AgentViewBinding } from './hooks/useAgentView'
export { useSessionTools, refreshSessionTools } from './hooks/useSessionTools'
export type { SessionToolsState } from './hooks/useSessionTools'
export { useSessionKnowledgeBases } from './hooks/useSessionKnowledgeBases'
export type { SessionKnowledgeBasesState } from './hooks/useSessionKnowledgeBases'
export { useAgentEvents } from './hooks/useAgentEvents'
export { useAppEvent } from './hooks/useAppEvents'
export { useModelCatalogSync } from './hooks/useModelCatalog'
export { useModelCatalogStore } from './stores/modelCatalogStore'
export { useChatActions } from './hooks/useChatActions'
export { useSessionFork, selectSessionForkable, forkRefusalKey } from './hooks/useSessionFork'
export type { UseSessionForkReturn } from './hooks/useSessionFork'
export { useSessionMeta } from './hooks/useSessionMeta'
export { useSlashCommands } from './hooks/useSlashCommands'
export { useImageUpload } from './hooks/useImageUpload'
export { useTtsPlayback } from './hooks/useTtsPlayback'
// 通用 UI 小工具（app 其它处也复用）
export {
  MediaUrlProvider,
  mediaFileUrl,
  setMediaFileUrlBuilder,
  shuvixPreviewResolver,
  useMediaUrl,
  useResolveMediaUrl
} from './host/mediaUrl'
export type { ResolveMediaUrl, MediaSource } from './host/mediaUrl'

export { useClickOutside } from './hooks/useClickOutside'
export { useDialogClose } from './hooks/useDialogClose'

// ── 代码查看器（CodeMirror 6 只读 viewer；工具卡片内嵌 + app-shell 文件预览共用） ──
export { CodeView } from './components/code/CodeView'
export { TerminalView } from './components/chat/TerminalView'
export {
  BackgroundBadge,
  BgTaskRowState,
  useBgTaskStatus,
  useNowTicker
} from './components/chat/BgTaskTag'

// ── utils ──
export * from './utils/clipboard'
export { isImeComposing } from './utils/ime'
