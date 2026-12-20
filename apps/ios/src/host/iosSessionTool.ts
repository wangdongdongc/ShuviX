/**
 * iOS `session` tool — shares the exact tool name, action contract, and title validation rules
 * with desktop `SessionTool` so builtin hooks (`titler` / `auto-title`) and sub-session
 * orchestration work identically across desktop and iOS.
 */
import { StringEnum } from '@earendil-works/pi-ai'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import { num, obj, opt, str } from '@earendil-works/pi-schema'
import type { IosSessionCatalog } from './iosSessions'

export const IOS_SESSION_TOOL_NAME = 'session'
const TITLE_MAX_CHARS = 60

const ACTIONS = [
  'set-title',
  'create-sub-session',
  'prompt-session',
  'list-sessions',
  'read-session',
  'stop-session',
  'steer-session',
  'inspect-session',
  'move-session'
] as const

const IosSessionToolSchema = obj({
  action: StringEnum(ACTIONS, {
    description: 'Action to perform on sessions.'
  }),
  title: opt(
    str({
      description: `For "set-title": new title (at most ${TITLE_MAX_CHARS} characters). For "create-sub-session": optional title.`
    })
  ),
  session_id: opt(str({ description: 'Target session ID.' })),
  prompt: opt(str({ description: 'Message text for "prompt-session" or "steer-session".' })),
  agent_profile: opt(str({ description: 'Optional agent profile for "create-sub-session".' })),
  project_id: opt(str({ description: 'Target project ID for "move-session".' })),
  limit: opt(num({ description: 'Maximum messages to return for "read-session".' }))
})

export interface IosSessionToolDeps {
  sessionId: string
  sessionCatalog: IosSessionCatalog
  renameSession: (sessionId: string, title: string) => Promise<void>
  createSubSession: (params: {
    parentId: string
    title?: string
    agentProfile?: string
  }) => Promise<{ id: string; title: string }>
  promptSession: (sessionId: string, text: string) => Promise<{ success: boolean; error?: string }>
  steerSession: (sessionId: string, text: string) => Promise<{ success: boolean; error?: string }>
  stopSession: (sessionId: string) => Promise<void>
  readSessionMessages: (
    sessionId: string,
    limit: number
  ) => Promise<Array<{ role: string; text: string }>>
  moveSession: (sessionId: string, projectId: string | null) => Promise<boolean>
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {})
  }
}

export function createIosSessionTool(
  deps: IosSessionToolDeps
): ToolRegistration<typeof IosSessionToolSchema> {
  return {
    name: IOS_SESSION_TOOL_NAME,
    description:
      'Read or change the session this task belongs to, manage sub-sessions, and inspect or move sessions.',
    parameters: IosSessionToolSchema,
    replay: 'unsafe',
    execute: async (params) => {
      const currentSessionId = deps.sessionId
      switch (params.action) {
        case 'set-title': {
          const title = (params.title ?? '').trim()
          if (!title) return textResult('Error: title is required.', true)
          if (title.length > TITLE_MAX_CHARS) {
            return textResult(
              `Error: title is too long (${title.length} chars; max ${TITLE_MAX_CHARS}). Shorten it and try again.`,
              true
            )
          }
          const targetId = params.session_id || currentSessionId
          await deps.renameSession(targetId, title)
          return textResult(`Session title set to "${title}".`)
        }
        case 'list-sessions': {
          const rows = deps.sessionCatalog.list().slice(0, 50)
          const lines = rows.map(
            (s) =>
              `- ${s.id} | ${s.title}${s.parentId ? ` (parent: ${s.parentId})` : ''}${s.projectId ? ` [project: ${s.projectId}]` : ''}`
          )
          return textResult(lines.length > 0 ? lines.join('\n') : 'No sessions found.')
        }
        case 'inspect-session': {
          const targetId = params.session_id || currentSessionId
          const row = deps.sessionCatalog.getById(targetId)
          if (!row) return textResult(`Error: session ${targetId} not found.`, true)
          return textResult(
            JSON.stringify(
              {
                id: row.id,
                title: row.title,
                projectId: row.projectId,
                parentId: row.parentId ?? null,
                bot: row.settings.bot ?? null,
                createdAt: row.createdAt,
                lastActiveAt: row.lastActiveAt
              },
              null,
              2
            )
          )
        }
        case 'create-sub-session': {
          const created = await deps.createSubSession({
            parentId: currentSessionId,
            title: params.title,
            agentProfile: params.agent_profile
          })
          return textResult(JSON.stringify(created))
        }
        case 'prompt-session': {
          if (!params.session_id || !params.prompt?.trim()) {
            return textResult('Error: session_id and prompt are required.', true)
          }
          const res = await deps.promptSession(params.session_id, params.prompt)
          if (!res.success) return textResult(`Error: ${res.error || 'prompt failed'}`, true)
          return textResult(`Prompt sent to ${params.session_id}.`)
        }
        case 'steer-session': {
          if (!params.session_id || !params.prompt?.trim()) {
            return textResult('Error: session_id and prompt are required.', true)
          }
          const res = await deps.steerSession(params.session_id, params.prompt)
          if (!res.success) return textResult(`Error: ${res.error || 'steer failed'}`, true)
          return textResult(`Steered ${params.session_id}.`)
        }
        case 'stop-session': {
          if (!params.session_id) return textResult('Error: session_id is required.', true)
          await deps.stopSession(params.session_id)
          return textResult(`Stopped ${params.session_id}.`)
        }
        case 'read-session': {
          const targetId = params.session_id || currentSessionId
          const msgs = await deps.readSessionMessages(targetId, params.limit ?? 20)
          return textResult(
            msgs.map((m) => `[${m.role}] ${m.text}`).join('\n\n') || '(no messages)'
          )
        }
        case 'move-session': {
          const targetId = params.session_id || currentSessionId
          const ok = await deps.moveSession(targetId, params.project_id ?? null)
          return ok
            ? textResult(`Moved ${targetId} to project ${params.project_id ?? 'none'}.`)
            : textResult(`Error: failed to move session ${targetId}.`, true)
        }
        default:
          return textResult(`Error: unknown action.`, true)
      }
    }
  }
}
