/**
 * 子会话询问 / 后台任务的排版已上移进 `@shuvix/agent-runtime`（`session` 工具与运行器跨桌面、iOS 共用一份）。
 * 本文件只作兼容转出，既有 `services/subSessionText` 引用（含测试 mock 路径）不断。
 */
export {
  approvalSummary,
  attrValue,
  backgroundTasksOf,
  blockedOnApproval,
  renderBackgroundTasks,
  renderPendingAsks,
  type BackgroundTaskInfo,
  type PendingAskInfo
} from '@shuvix/agent-runtime'
