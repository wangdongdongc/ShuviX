/**
 * 桌面端自动审查接线 —— 业务规则（payload 投影、reasoning-blind 人写输入、防递归、结论交回）全部在
 * `@shuvix/agent-runtime` 的 `createPermissionReviewService`（与 iOS 共用同一份实现，不维护第二套）。
 *
 * 这里只提供桌面宿主事实与通道：
 *   - 生效 hook 名单：`hookService.agentsBoundTo('permission.request')`；
 *   - 转写读取：`readSessionTranscript`（旧格式冻结投影 + durable 摘要分流，只 peek 从不创建）；
 *   - 父会话查询：`sessionRecords.pick(...).parentId`；
 *   - 判定派发：`hookTriggers.decide('permission.request', …)`；
 *   - 「审查中」卡片提示：`chatFrontendRegistry.broadcast({ type: 'tool_review', … })`。
 *
 * 由 main 启动时经 `setPermissionReviewer` 注入 toolContext（直接 import 会经 hookService →
 * AgentManager → agentHost 绕回 toolContext）。
 */
import { createPermissionReviewService, type PermissionReviewService } from '@shuvix/agent-runtime'
import { chatFrontendRegistry } from '../frontend/core'
import { hookService, hookTriggers } from './hookService'
import { sessionRecords } from './sessionRecords'
import { readSessionTranscript } from './transcriptSource'
import { createLogger } from '../logger'

const log = createLogger('PermissionReview')

const service: PermissionReviewService = createPermissionReviewService({
  reviewerAgentNames: () => hookService.agentsBoundTo('permission.request'),
  readTranscript: (sessionId) => readSessionTranscript(sessionId),
  parentSessionIdOf: (sessionId) => sessionRecords.pick(sessionId, ['parentId'])?.parentId,
  decide: (payload, opts) => hookTriggers.decide('permission.request', payload, opts),
  onReviewingChange: ({ sessionId, toolCallId, taskId, reviewing }) =>
    chatFrontendRegistry.broadcast({
      type: 'tool_review',
      sessionId,
      toolCallId,
      ...(taskId === undefined ? {} : { taskId }),
      reviewing
    }),
  logger: { warn: (message) => log.warn(message) }
})

export const isReviewerAgent = service.isReviewerAgent
export const isReviewerIdentity = service.isReviewerIdentity
export const buildPermissionRequestPayload = service.buildPermissionRequestPayload
export const reviewPermissionRequest = service.reviewPermissionRequest
