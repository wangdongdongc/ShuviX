/**
 * 输入框 `@` 会话的候选（chat-protocol `SessionMentionEntry`）：委托给共享 `@shuvix/app-storage` 的
 * `buildSessionMentions`。
 */
import { buildSessionMentions } from '@shuvix/app-storage'
import type { SessionMentionEntry } from '@shuvix/chat-protocol/sessionMention'
import { projectDao } from '../dao/projectDao'
import { sessionService } from './sessionService'

export function listSessionMentions(sessionId: string): SessionMentionEntry[] {
  return buildSessionMentions(
    sessionService.list(),
    sessionId,
    (id) => projectDao.pick(id, ['name'])?.name
  )
}
