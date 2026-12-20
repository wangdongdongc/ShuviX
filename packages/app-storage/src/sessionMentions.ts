/**
 * Shared `@` session mention candidate list (chat-protocol `SessionMentionEntry`).
 *
 * Excludes the current session, orders by `lastActiveAt DESC`, resolves working project
 * (including bot sessions via `projectContextIdOf`) and parent session title.
 */
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import type { SessionMentionEntry } from '@shuvix/chat-protocol/sessionMention'

export interface SessionMentionSource {
  id: string
  title: string
  projectId: string | null
  parentId?: string | null
  lastActiveAt: number
  settings?: { workProject?: string }
}

export function buildSessionMentions(
  sessions: readonly SessionMentionSource[],
  currentSessionId: string,
  lookupProjectName: (projectId: string) => string | undefined
): SessionMentionEntry[] {
  const titles = new Map(sessions.map((s) => [s.id, s.title]))
  const projectNames = new Map<string, string | undefined>()
  const projectName = (id: string | null): string | undefined => {
    if (!id) return undefined
    if (!projectNames.has(id)) projectNames.set(id, lookupProjectName(id))
    return projectNames.get(id)
  }
  return sessions
    .filter((s) => s.id !== currentSessionId)
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    .map((s) => {
      const project = projectName(projectContextIdOf(s))
      const parentTitle = s.parentId ? titles.get(s.parentId) : undefined
      return {
        id: s.id,
        title: s.title,
        ...(project ? { projectName: project } : {}),
        ...(parentTitle ? { parentTitle } : {}),
        lastActiveAt: s.lastActiveAt
      }
    })
}
