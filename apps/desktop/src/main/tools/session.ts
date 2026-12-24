/**
 * 桌面 `session` 工具的宿主装配 —— 工具本体（schema、描述、动作与旧名别名、标题规则、memo 幂等、
 * `<session>` 排版、`replay: 'safe'`）已上移到 `@shuvix/agent-runtime` 的 `SessionTool`，与 iOS 共用同一份。
 *
 * 本文件只把桌面既有服务接进 `SessionToolHost` 端口（`subSessionRunner`、`sessionService` /
 * `sessionRecords`、`sessionMove`、`assertSessionAccess` / `assertSessionMove` / `getDesktopSecurityContext`
 * 的会话 PEP、`redactionCarry`），并照旧注册内置工具。业务规则不在这里、也不在 iOS 另写一份。
 */
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import {
  SESSION_DESCRIPTION,
  SESSION_TOOL_NAME,
  SessionParamsSchema,
  SessionTool as SharedSessionTool,
  type SessionToolHost
} from '@shuvix/agent-runtime'
import { registerBuiltinTool } from '../services/toolRegistry'
import {
  assertSessionAccess,
  assertSessionMove,
  getDesktopSecurityContext,
  sessionObjectFacts,
  type ToolContext
} from '../services/toolContext'
import { applySessionMove, planSessionMove } from '../services/sessionMove'
import { sessionRecords } from '../services/sessionRecords'
import { sessionService } from '../services/sessionService'
import { subSessionRunner } from '../services/subSessionRunner'
import { t } from '../i18n'
import { carryRedactions, carryRedactionsFromAny } from '../services/redactionCarry'

export { SESSION_TOOL_NAME, SessionParamsSchema, SESSION_DESCRIPTION }

function desktopSessionToolHost(ctx: ToolContext): SessionToolHost {
  return {
    label: t(BUILTIN_TOOL_PRESENTATIONS[SESSION_TOOL_NAME].labelKey),
    sessionId: () => ctx.sessionId,
    runner: subSessionRunner,
    setTitleRefusal: (sessionId) => {
      const session = sessionRecords.pick(sessionId, ['title', 'settings'])
      if (!session) {
        return 'This task is not attached to a session — there is nothing to rename.'
      }
      if (session.settings?.notebookPath) {
        return 'This is a notebook session: its title is bound to the notebook file and cannot be set here.'
      }
      return null
    },
    updateTitle: (sessionId, title) => {
      sessionService.updateTitle(sessionId, title, 'auto')
    },
    authorizeAccess: (req) =>
      assertSessionAccess(ctx, req.access, req.object, {
        toolCallId: req.toolCallId,
        toolName: SESSION_TOOL_NAME,
        operation: req.operation,
        owner: req.owner,
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.message !== undefined ? { message: req.message } : {})
      }),
    canReadSession: (target) =>
      getDesktopSecurityContext(ctx).evaluate('read', {
        type: 'session',
        sessionId: target.id,
        title: target.title,
        ownTurn: false,
        ...sessionObjectFacts(target.id)
      }).effect === 'allow',
    carryRedactionsTo: (fromSessionId, targetSessionId, texts) =>
      carryRedactions(fromSessionId, targetSessionId, texts),
    carryRedactionsFrom: (sources, targetSessionId, texts) =>
      carryRedactionsFromAny(sources, targetSessionId, texts),
    move: {
      plan: (ownerId, ids) => planSessionMove(ownerId, ids),
      authorize: (req) =>
        assertSessionMove(
          ctx,
          { project: req.project, sessions: req.sessions },
          {
            toolCallId: req.toolCallId,
            toolName: SESSION_TOOL_NAME,
            operation: req.operation,
            owner: req.owner,
            ...(req.signal ? { signal: req.signal } : {})
          }
        ),
      apply: (ownerId, plan) => applySessionMove(ownerId, plan)
    }
  }
}

export class SessionTool extends SharedSessionTool {
  constructor(ctx: ToolContext) {
    super(desktopSessionToolHost(ctx))
  }
}

registerBuiltinTool({
  name: SESSION_TOOL_NAME,
  group: 'system',
  getLabel: () => t(BUILTIN_TOOL_PRESENTATIONS[SESSION_TOOL_NAME].labelKey),
  getHint: () => t('tool.sessionHint'),
  factory: (ctx: ToolContext) => new SessionTool(ctx),
  presentation: BUILTIN_TOOL_PRESENTATIONS[SESSION_TOOL_NAME].presentation,
  describe: () => ({
    description: SESSION_DESCRIPTION,
    parameters: SessionParamsSchema
  })
})
