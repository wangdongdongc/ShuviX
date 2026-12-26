/**
 * 项目、会话、消息、文件库、提议采纳、后台任务、斜杠命令、脱敏查询、@引用、产物与日历处理器。
 */
import {
  discoverCommandsFromPort,
  egressDecisionOf,
  gatherSlashCommandsCore,
  inspectRedactionsCore,
  listCompactedMessages,
  listCompactedUserIndex,
  listSessionMessages,
  resolveRedactionsCore,
  rollbackSessionMessage
} from '@shuvix/agent-runtime'
import {
  buildLibraryTimelineEntries,
  buildLibraryTimelineView,
  buildSessionMentions,
  ProjectMembershipBlockedError,
  SessionProjectConflictError,
  SessionProjectMembershipNotAllowedError,
  type SessionSettings
} from '@shuvix/app-storage'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import { createExecFileSystemPort } from '@shuvix/exec-client'
import { listIosSessionArtifacts, readIosSessionArtifact } from '../../iosArtifacts'
import { addIosLibraryItem } from '../../iosLibrary'
import type { MobileHostContext } from '../hostContext'
import { makeId, normalizeIosEnabledTools, translateIosKey, type TypedIosHandlers } from '../types'

type SessionDomainHandlers = Pick<
  TypedIosHandlers,
  | 'project'
  | 'session'
  | 'message'
  | 'library'
  | 'suggestion'
  | 'bgTask'
  | 'command'
  | 'redaction'
  | 'mentions'
  | 'artifact'
  | 'calendar'
>

export function createSessionHandlers(ctx: MobileHostContext): SessionDomainHandlers {
  return {
    project: {
      list: () => ctx.projectService.list(),
      listArchived: () => ctx.projectService.listArchived(),
      getById: (id) => ctx.projectService.getById(id) ?? null,
      create: (params) => ctx.projectService.create(params),
      update: async (params) => {
        const result = await ctx.projectService.update(params.id, params)
        return { success: result.success }
      },
      delete: (params) => ctx.projectService.delete(params.id).then(() => ({ success: true })),
      getKnownFields: () => ctx.projectService.knownFields(),
      agentOptions: () => {
        const lang = ctx.getLanguage()
        return ctx.userRegistries
          .listAgents(lang, ctx.mdMeta)
          .filter((a) => !a.overridden)
          .map((a) => ({ name: a.name, label: a.displayName || a.name }))
      }
    },

    session: {
      list: () => ctx.sessionCatalog.list().map((s) => ctx.toSessionInfo(s)),
      getById: (id) => {
        const s = ctx.sessionCatalog.getById(id)
        return s ? ctx.toSessionInfo(s) : null
      },
      create: async (params) => {
        if (params?.notebookPath?.trim()) {
          throw new Error('Notebook sessions are only opened through their note entry')
        }
        const parentId = params?.parentId ?? null
        const botName = params?.bot?.trim() || undefined
        const workProject = params?.workProject?.trim() || undefined
        const projectId = botName ? null : (params?.projectId ?? null)
        const project = projectId ? ctx.projectService.getById(projectId) : undefined
        const workProjPath = workProject ? ctx.projectService.getById(workProject)?.path : undefined
        const rawTitle = typeof params?.title === 'string' ? params.title.trim() : ''
        const inheritedWorkdir =
          workProjPath ??
          (!projectId && parentId ? ctx.workspaceDirForSession(parentId) : undefined)
        const settings: SessionSettings = {
          enabledTools: project?.settings.enabledTools ?? [],
          runtimeEnvId: ctx.resolveRuntimeEnvId(params?.runtimeEnvId),
          ...(botName ? { bot: botName } : {}),
          ...(workProject ? { workProject } : {}),
          ...(inheritedWorkdir ? { workingDirectory: inheritedWorkdir } : {})
        }
        const session = await ctx.sessionCatalog.createSession({
          id: makeId('sess'),
          ...(rawTitle ? { title: rawTitle } : {}),
          defaultTitle: 'New Chat',
          projectId,
          parentId,
          settings
        })
        await ctx.aclService.initializeSession(
          session.id,
          parentId ? { sessionId: parentId, fork: false } : undefined
        )
        await ctx.unreadAndCalendar.dayPrompts.recordSessionCreated(session.id, session.createdAt)
        return ctx.toSessionInfo(session)
      },
      updateTitle: async (params) => {
        const changed = await ctx.sessionCatalog.rename(params.id, params.title, 'user')
        return { success: changed }
      },
      updateProject: async (params) => {
        try {
          const target = params.projectId ?? null
          ctx.projectService.admitMembership([target])()
          const changed = await ctx.sessionCatalog.changeProject(params.id, target)
          if (!changed) return { success: false }
          ctx.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
          return { success: true }
        } catch (error) {
          if (
            !(error instanceof ProjectMembershipBlockedError) &&
            !(error instanceof SessionProjectConflictError) &&
            !(error instanceof SessionProjectMembershipNotAllowedError)
          ) {
            ctx.appLog.append(
              'warn',
              'session',
              `session updateProject failed id=${params.id}: ${
                error instanceof Error ? error.message : String(error)
              }`
            )
          }
          return { success: false }
        }
      },
      updateEnabledTools: async (params) => {
        if (!Array.isArray(params.enabledTools)) return { success: false }
        const normalized = normalizeIosEnabledTools(params.enabledTools)
        const changed = await ctx.sessionCatalog.updateSettings(params.id, {
          enabledTools: normalized
        })
        if (!changed) return { success: false }
        ctx.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
        const ds = ctx.sessionHost.get(params.id)
        if (ds?.lock) {
          await ds.reconfigureAgent().catch((error) => {
            ctx.appLog.append(
              'warn',
              'session',
              `reconfigureAgent after updateEnabledTools failed (${params.id}): ${
                error instanceof Error ? error.message : String(error)
              }`
            )
          })
        }
        return { success: true }
      },
      updateKnowledgeBases: async (params) => {
        if (!Array.isArray(params.knowledgeBases)) return { success: false }
        const names = [...new Set(params.knowledgeBases.map((n) => n.trim()).filter(Boolean))]
        const changed = await ctx.sessionCatalog.updateSettings(params.id, {
          knowledgeBases: names
        })
        if (!changed) return { success: false }
        ctx.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
        return { success: true }
      },
      updateRuntimeEnv: async (params) => {
        const changed = await ctx.sessionCatalog.updateSettings(params.id, {
          runtimeEnvId: ctx.resolveRuntimeEnvId(params.runtimeEnvId)
        })
        if (!changed) return { success: false }
        ctx.emitAppEvent({ type: 'session.configChanged', sessionId: params.id })
        return { success: true }
      },
      fork: (params) => ctx.forkSession(params),
      delete: async (id) => {
        await ctx.deleteSession(id)
        return { success: true }
      },
      unread: () => {
        const all = ctx.unreadAndCalendar.unread.list()
        const out: Record<string, SessionUnread> = {}
        for (const [id, entry] of Object.entries(all)) {
          if (ctx.sessionCatalog.isSealed(id) || !ctx.sessionCatalog.has(id)) continue
          out[id] = entry
        }
        return out
      },
      markRead: async (sessionId) => {
        if (ctx.sessionCatalog.isSealed(sessionId) || !ctx.sessionCatalog.has(sessionId)) {
          return { success: false }
        }
        await ctx.unreadAndCalendar.unread.markRead(sessionId)
        return { success: true }
      },
      markAllRead: async () => {
        await ctx.unreadAndCalendar.unread.markAllRead()
        return { success: true }
      },
      markUnread: async (sessionId) => {
        if (
          !sessionId ||
          ctx.sessionCatalog.isSealed(sessionId) ||
          !ctx.sessionCatalog.has(sessionId)
        ) {
          return { success: false }
        }
        await ctx.unreadAndCalendar.unread.markUnread(sessionId)
        return { success: true }
      },
      listAcl: (sessionId) => ctx.aclFor(sessionId),
      grantAcl: async (params) => {
        if (
          (params.access !== 'read' && params.access !== 'write') ||
          !params.target.startsWith('/') ||
          ctx.sessionCatalog.isSealed(params.id) ||
          !ctx.sessionCatalog.has(params.id)
        ) {
          return { success: false, entry: null }
        }
        let target = params.target
        try {
          target = await ctx.realPath(target)
        } catch (error) {
          ctx.appLog.append(
            'warn',
            'security',
            `Cannot resolve ACL target ${target}; storing the requested path: ${String(error)}`
          )
        }
        const entry = await ctx.grantAclConfirmed(params.id, target, params.access)
        return { success: entry !== null, entry }
      },
      setAclAccess: async (params) => {
        if (
          (params.access !== 'read' && params.access !== 'write') ||
          ctx.sessionCatalog.isSealed(params.id) ||
          !ctx.sessionCatalog.has(params.id)
        ) {
          return { success: false }
        }
        try {
          const changed = await ctx.aclService.setAccess(params.id, params.entryId, params.access)
          return { success: changed }
        } catch {
          return { success: false }
        }
      },
      removeAclEntry: async (params) => {
        if (ctx.sessionCatalog.isSealed(params.id) || !ctx.sessionCatalog.has(params.id)) {
          return { success: false }
        }
        try {
          const changed = await ctx.aclService.remove(params.id, params.entryId)
          return { success: changed }
        } catch {
          return { success: false }
        }
      }
    },

    message: {
      list: (sessionId) => listSessionMessages(ctx.sessionHost, sessionId),
      listCompacted: (params) =>
        listCompactedMessages(ctx.sessionHost, params.sessionId, params.compactionId),
      listCompactedUserIndex: (params) =>
        listCompactedUserIndex(ctx.sessionHost, params.sessionId, params.compactionId),
      clear: async (sessionId) => {
        if (!ctx.sessionCatalog.has(sessionId) || ctx.sessionCatalog.isSealed(sessionId)) {
          return { success: false }
        }
        await ctx.sessionHost
          .get(sessionId)
          ?.destroyAgent()
          .catch(() => undefined)
        ctx.viewServer.deleteSession(sessionId)
        await ctx.sessionHost.delete(sessionId)
        return { success: true }
      },
      rollback: (params) =>
        rollbackSessionMessage(ctx.sessionHost, params.sessionId, params.messageId)
    },

    library: {
      add: (params) => addIosLibraryItem(ctx.fileLibrary, params),
      timeline: async () => {
        const rows = await ctx.fileLibrary.timeline()
        const entries = buildLibraryTimelineEntries(rows, () => true)
        return buildLibraryTimelineView(
          entries,
          (id) => {
            const row = ctx.sessionCatalog.getById(id)
            if (!row) return undefined
            return {
              title: row.title,
              projectId: row.projectId,
              workProject: row.settings.workProject ?? null,
              notebookPath: row.settings.notebookPath ?? null
            }
          },
          (projectId) => ctx.projectService.getById(projectId)?.name
        )
      }
    },

    suggestion: {
      accept: (params) => {
        const { sessionId, ...ref } = params
        return ctx.suggestionAccept.accept(sessionId, ref)
      }
    },

    bgTask: {
      list: ({ sessionId }) => ctx.taskRegistry.list(sessionId),
      listAll: () => ctx.taskRegistry.listAll(),
      stop: ({ toolCallId, force }) => ({
        success: ctx.taskRegistry.stop(toolCallId, { force })
      }),
      dismiss: ({ toolCallId }) => ({ success: ctx.taskRegistry.dismiss(toolCallId) }),
      clearDone: ({ sessionId }) => ({ cleared: ctx.taskRegistry.clearFinished(sessionId) })
    },

    command: {
      list: async (params?: { sessionId?: string | null }) => {
        let projectPath: string | null = null
        if (params?.sessionId) {
          const projectId = projectContextIdOf(ctx.sessionCatalog.getById(params.sessionId))
          if (projectId) projectPath = ctx.projectService.getById(projectId)?.path ?? null
        }
        const projectCommands = projectPath
          ? await discoverCommandsFromPort(
              createExecFileSystemPort(() => ctx.getHostExecClient()),
              projectPath,
              (msg, err) =>
                ctx.appLog.append(
                  'warn',
                  'command',
                  `${msg}: ${err instanceof Error ? err.message : String(err)}`
                )
            ).catch(() => [])
          : []
        const skillCommands = ctx.userRegistries.skills.findEnabledAsCommands()
        return gatherSlashCommandsCore(projectCommands, skillCommands)
      }
    },

    redaction: {
      resolve: (params) =>
        resolveRedactionsCore(params.sessionId, params.placeholders, {
          getSessionRedaction: async (sid) => {
            const session = ctx.sessionHost.get(sid) ?? (await ctx.sessionHost.peek(sid))
            return session?.redaction
          }
        }),
      inspect: (params) => {
        let loadedSession: Awaited<ReturnType<typeof ctx.sessionHost.peek>> | null = null
        const getSession = async (sid: string) => {
          if (loadedSession === null) {
            loadedSession = ctx.sessionHost.get(sid) ?? (await ctx.sessionHost.peek(sid))
          }
          return loadedSession
        }
        return inspectRedactionsCore(params, {
          getSessionRedaction: async (sid) => (await getSession(sid))?.redaction,
          resolveModel: async (sessionId, fallback) => {
            const session = sessionId ? await getSession(sessionId) : undefined
            const row = sessionId ? ctx.sessionCatalog.getById(sessionId) : undefined
            const provider =
              session?.lock?.model.provider ?? row?.settings.model?.provider ?? fallback.provider
            const modelId =
              session?.lock?.model.modelId ?? row?.settings.model?.modelId ?? fallback.model
            return provider && modelId ? { provider, modelId } : undefined
          },
          evaluateEgress: (sessionId, provider, modelId) =>
            egressDecisionOf(
              ctx.securityFor(sessionId ?? ''),
              ctx.policyProviderName(provider),
              modelId
            )
        })
      }
    },

    mentions: {
      listKnowledgeEntries: async ({ sessionId }: { sessionId: string }) => {
        const rt = await ctx.ensureKnowledgeRuntime()
        await rt.refreshDirSnapshot()
        return rt.core.listKnowledgeMentionEntries(sessionId)
      },
      listSessions: ({ sessionId }) =>
        buildSessionMentions(
          ctx.sessionCatalog.list(),
          sessionId,
          (projectId) => ctx.projectService.getById(projectId)?.name
        )
    },

    artifact: {
      list: ({ sessionId }) => {
        const children = ctx.sessionCatalog
          .list()
          .filter((s) => s.parentId === sessionId)
          .map((c) => ({ sessionId: c.id, subSessionTitle: c.title }))
        return listIosSessionArtifacts(ctx.userRegistries.artifacts, ctx.userRegistries.fs, [
          { sessionId },
          ...children
        ])
      },
      read: ({ sessionId, name }) => {
        const childIds = ctx.sessionCatalog
          .list()
          .filter((s) => s.parentId === sessionId)
          .map((c) => c.id)
        return readIosSessionArtifact(ctx.userRegistries.artifacts, [sessionId, ...childIds], name)
      }
    },

    calendar: {
      daysInMonth: (params) =>
        ctx.unreadAndCalendar.dayPrompts.daysInMonth(params.year, params.month),
      sessionsOnDay: async (params) =>
        (await ctx.unreadAndCalendar.dayPrompts.sessionsOnDay(params.day)).map((s) =>
          ctx.toSessionInfo(s)
        ),
      reportDaysInMonth: (params: { year: number; month: number }) =>
        ctx.userRegistries.daily.reportDaysInMonth(params.year, params.month),
      firstEntryOnDay: (params) =>
        ctx.unreadAndCalendar.dayPrompts.firstEntryOnDay(params.sessionId, params.day),
      reportOnDay: (params: { day: string }) => ctx.userRegistries.daily.reportOnDay(params.day),
      openReport: async (params: { day: string }) => {
        const { fileName, created } = await ctx.userRegistries.daily.ensureReportFile(params.day)
        const lang = ctx.getLanguage()
        const session = await ctx.openOrReuseNote(
          fileName,
          translateIosKey(lang, 'daily.title', { day: params.day }),
          DAILY_PROJECT_ID
        )
        if (created) ctx.emitAppEvent({ type: 'daily.changed' })
        return session
      },
      deleteReport: (params: { day: string }) => ctx.userRegistries.daily.deleteReport(params.day)
    }
  }
}
