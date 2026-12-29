/**
 * 全部注册表与知识库处理器：Bots / Knowledge / ShuviX MD / mdMeta / SubAgents / Policies / Hooks / Tracking / Skills。
 */
import {
  buildMdMetaNoteView,
  resolveKnowledgeNoteTarget,
  validateMdMetaFillTarget,
  validateMdMetaSetEnabled,
  validateMdMetaSetFill,
  validateShuvixMdText
} from '@shuvix/agent-runtime'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import { TRACKING_PROJECT_ID } from '@shuvix/chat-protocol/trackingNotes'
import type { MobileHostContext } from '../hostContext'
import { readRegistryNoteText, resolveRegistryNoteForSession } from '../noteRouter'
import type { TypedIosHandlers } from '../types'

type RegistryHandlers = Pick<
  TypedIosHandlers,
  | 'bot'
  | 'knowledge'
  | 'shuvixMd'
  | 'mdMeta'
  | 'subAgent'
  | 'policy'
  | 'hook'
  | 'tracking'
  | 'skill'
>

export function createRegistryHandlers(ctx: MobileHostContext): RegistryHandlers {
  return {
    bot: {
      list: () => ctx.userRegistries.listBots(),
      openNote: (params) => ctx.openUserRegistryNote('bot', params.fileName, params.title),
      createNew: async () => {
        const res = ctx.userRegistries.bots.createNew()
        await ctx.userRegistries.flush()
        return res
      },
      archive: async (params) => {
        const file = ctx.userRegistries.bots.get(params.name)?.basePath
        const res = ctx.userRegistries.bots.archive(params.name)
        await ctx.userRegistries.flush()
        if (res.success && file) {
          const fileName = ctx.userRegistries.fs.basename(file)
          const note = ctx.sessionCatalog
            .list()
            .find(
              (s) =>
                s.projectId === REGISTRY_NOTE_PROJECT_IDS.bot &&
                s.settings.notebookPath === fileName
            )
          if (note) await ctx.deleteSession(note.id)
        }
        return res
      },
      listArchived: () =>
        ctx.userRegistries.bots
          .listArchived()
          .map((b) => ({ ...b, sessionCount: ctx.botSessionIds(b.name).length })),
      restore: async (params) => {
        const res = ctx.userRegistries.bots.restore(params.fileName)
        await ctx.userRegistries.flush()
        return res
      },
      deleteArchived: async (params) => {
        const res = ctx.userRegistries.bots.deleteArchivedFile(params.fileName)
        await ctx.userRegistries.flush()
        if (!res.success || !res.name) return { ...res, deletedSessions: 0 }
        let deletedSessions = 0
        if (!ctx.botNameHeld(res.name)) {
          const ids = ctx.botSessionIds(res.name)
          for (const id of ids) await ctx.deleteSession(id)
          deletedSessions = ids.length
        }
        return { success: true, deletedSessions }
      },
      deleteSessions: async (params) => {
        if (ctx.botNameHeld(params.name)) {
          return {
            success: false,
            deletedSessions: 0,
            error: `Bot "${params.name}" still exists`
          }
        }
        const ids = ctx.botSessionIds(params.name)
        for (const id of ids) await ctx.deleteSession(id)
        return { success: true, deletedSessions: ids.length }
      },
      deleteByFile: async (params) => {
        const res = ctx.userRegistries.bots.deleteByFile(params.fileName)
        await ctx.userRegistries.flush()
        return res
      },
      openFolder: () => ctx.platform.openRegistryFolder('bot:openFolder', 'bots')
    },

    knowledge: {
      list: async () => {
        const rt = await ctx.ensureKnowledgeRuntime()
        await rt.refreshDirSnapshot()
        return rt.core.listKnowledgeEntries()
      },
      listLibrarians: async () => (await ctx.ensureKnowledgeRuntime()).manager.listLibrarians(),
      openOrCreateLibrarian: async (params: { bundle: string }) => {
        const rt = await ctx.ensureKnowledgeRuntime()
        await rt.refreshDirSnapshot()
        const target = rt.core.librarianTargetForBundle(params?.bundle ?? '')
        if (!target) throw new Error('Knowledge base not found or does not support a librarian')
        const sessionId = await rt.manager.openOrCreateLibrarianSession(target)
        return { sessionId }
      },
      openNote: async (params) => {
        const rt = await ctx.ensureKnowledgeRuntime()
        await rt.refreshDirSnapshot()
        const target = resolveKnowledgeNoteTarget(rt.core.paths, params.path, params.title)
        return await ctx.openOrReuseNote(target.notebookPath, target.title, target.carrierProjectId)
      },
      openFolder: () => ctx.platform.openRegistryFolder('knowledge:openFolder', 'knowledge'),
      createBase: async (params) => {
        const rt = await ctx.ensureKnowledgeRuntime()
        const res = await rt.core.createBase(params.name)
        await rt.refreshDirSnapshot()
        return res
      },
      createFolder: async (params) => {
        const rt = await ctx.ensureKnowledgeRuntime()
        const res = await rt.core.createFolder(params.dir, params.name)
        await rt.refreshDirSnapshot()
        return res
      },
      createEntry: async (params) => {
        const rt = await ctx.ensureKnowledgeRuntime()
        const res = await rt.core.createEntry(params.dir, params.title)
        await rt.refreshDirSnapshot()
        return res
      }
    },

    shuvixMd: {
      validate: (params) => validateShuvixMdText(params.type, params.text, params.name)
    },

    mdMeta: {
      get: (params) => {
        const note = resolveRegistryNoteForSession(ctx.sessionCatalog.getById(params.sessionId))
        if (!note) return null
        const rawText = readRegistryNoteText(ctx.userRegistries, note, ctx.getLanguage())
        return buildMdMetaNoteView({
          kind: note.kind,
          builtin: note.builtin,
          rawText,
          fillFor: (id, kind) => ctx.mdMeta.fillFor(id, kind),
          isDisabled: (id) => ctx.mdMeta.isDisabled(id)
        })
      },
      setEnabled: async (params) => {
        const checked = validateMdMetaSetEnabled(params)
        if (!checked.ok) return checked.result
        const changed = await ctx.mdMeta.setEnabled(checked.objectId, checked.enabled)
        if (changed) ctx.emitAppEvent({ type: `${checked.kind}.changed` })
        return { success: true }
      },
      setFill: async (params) => {
        const note = resolveRegistryNoteForSession(ctx.sessionCatalog.getById(params.sessionId))
        if (!note) return { success: false, reason: 'not-registry-note' }
        const rawText = readRegistryNoteText(ctx.userRegistries, note, ctx.getLanguage())
        const checked = validateMdMetaSetFill({
          kind: note.kind,
          rawText,
          objectId: params.objectId,
          key: params.key,
          value: params.value
        })
        if (!checked.ok) return checked.result
        await ctx.mdMeta.setFill(checked.objectId, checked.key, checked.value)
        ctx.emitAppEvent({ type: `${note.kind}.changed` })
        return { success: true }
      },
      unsetFill: async (params) => {
        const note = resolveRegistryNoteForSession(ctx.sessionCatalog.getById(params.sessionId))
        if (!note) return { success: false, reason: 'not-registry-note' }
        const rawText = readRegistryNoteText(ctx.userRegistries, note, ctx.getLanguage())
        const checked = validateMdMetaFillTarget({
          kind: note.kind,
          rawText,
          objectId: params.objectId,
          key: params.key
        })
        if (!checked.ok) return checked.result
        const removed = await ctx.mdMeta.unsetFill(checked.objectId, checked.key)
        if (removed) ctx.emitAppEvent({ type: `${note.kind}.changed` })
        return { success: true }
      }
    },

    subAgent: {
      list: () => ctx.userRegistries.listAgents(),
      save: async (params) => {
        const res = ctx.userRegistries.agents.saveAgent(params.originalName, params.agent)
        await ctx.userRegistries.flush()
        return res
      },
      create: async (params) => {
        const res = ctx.userRegistries.agents.createAgent(params.agent)
        await ctx.userRegistries.flush()
        return res
      },
      delete: async (params) => {
        const res = ctx.userRegistries.agents.deleteAgent(params.name)
        await ctx.userRegistries.flush()
        return res
      },
      listInvalid: () => ctx.userRegistries.agents.listInvalid(),
      deleteByFile: async (params) => {
        const res = ctx.userRegistries.agents.deleteByFile(params.fileName)
        await ctx.userRegistries.flush()
        return res
      },
      getSource: (params) => ctx.userRegistries.agents.getSource(params.name, params.source),
      createSource: async (params) => {
        const res = ctx.userRegistries.agents.createAgentSource(params.text)
        await ctx.userRegistries.flush()
        return res
      },
      openNote: (params) => ctx.openUserRegistryNote('agent', params.fileName, params.title),
      openBuiltinNote: (params) => {
        const fileName = ctx.userRegistries.agents.builtinSourceFile(params.name)
        if (!fileName) throw new Error(`Builtin agent "${params.name}" not found`)
        return ctx.openBuiltinRegistryNote('agentBuiltin', fileName, params.title)
      },
      openFolder: () => ctx.platform.openRegistryFolder('subAgent:openFolder', 'agents')
    },

    policy: {
      list: () => ctx.userRegistries.listPolicies(),
      getSource: (params) => ctx.userRegistries.policies.getSource(params.name, params.source),
      create: async (params) => {
        const res = ctx.userRegistries.policies.createPolicy(params.text)
        await ctx.userRegistries.flush()
        return res
      },
      delete: async (params) => {
        const res = ctx.userRegistries.policies.deletePolicy(params.name)
        await ctx.userRegistries.flush()
        return res
      },
      listInvalid: () => ctx.userRegistries.policies.listInvalid(),
      deleteByFile: async (params) => {
        const res = ctx.userRegistries.policies.deleteByFile(params.fileName)
        await ctx.userRegistries.flush()
        return res
      },
      openNote: (params) => ctx.openUserRegistryNote('policy', params.fileName, params.title),
      openBuiltinNote: (params) => {
        const fileName = ctx.userRegistries.policies.builtinSourceFile(params.name)
        if (!fileName) throw new Error(`Builtin policy "${params.name}" not found`)
        return ctx.openBuiltinRegistryNote('policyBuiltin', fileName, params.title)
      },
      openFolder: () => ctx.platform.openRegistryFolder('policy:openFolder', 'policies')
    },

    hook: {
      list: () => ctx.userRegistries.listHooks(),
      getSource: (params) => ctx.userRegistries.hooks.getSource(params.name, params.source),
      create: async (params) => {
        const res = ctx.userRegistries.hooks.create(params.text)
        await ctx.userRegistries.flush()
        return res
      },
      delete: async (params) => {
        const res = ctx.userRegistries.hooks.delete(params.name)
        await ctx.userRegistries.flush()
        return res
      },
      listInvalid: () => ctx.userRegistries.hooks.listInvalid(),
      deleteByFile: async (params) => {
        const res = ctx.userRegistries.hooks.deleteByFile(params.fileName)
        await ctx.userRegistries.flush()
        return res
      },
      openNote: (params) => ctx.openUserRegistryNote('hook', params.fileName, params.title),
      openBuiltinNote: (params) => {
        const fileName = ctx.userRegistries.hooks.builtinSourceFile(params.name)
        if (!fileName) throw new Error(`Builtin hook "${params.name}" not found`)
        return ctx.openBuiltinRegistryNote('hookBuiltin', fileName, params.title)
      },
      openFolder: () => ctx.platform.openRegistryFolder('hook:openFolder', 'hooks')
    },

    tracking: {
      list: () => ctx.userRegistries.tracking.listItems(),
      openNote: (params) => {
        ctx.userRegistries.tracking.assertOpenableFile(params.fileName)
        return ctx.openOrReuseNote(
          params.fileName,
          params.title?.trim() || params.fileName.replace(/\.md$/i, ''),
          TRACKING_PROJECT_ID
        )
      },
      openFolder: async () => {
        await ctx.platform.openRegistryFolder('tracking:openFolder', 'tracking')
      },
      deleteItem: (params) => ctx.userRegistries.tracking.deleteItem(params.fileName),
      setStatus: (params) => ctx.userRegistries.tracking.setStatus(params.fileName, params.status)
    },

    skill: {
      list: () => ctx.userRegistries.skills.findAll(),
      listGrouped: () => ctx.userRegistries.skills.findAllGrouped(),
      listBuiltin: () =>
        ctx.userRegistries.skills.findAllGrouped().filter((g) => g.dirName === 'builtin'),
      listByEnv: (params) => ({
        envId: params?.envId ?? 'host',
        state: 'ready' as const,
        groups: ctx.userRegistries.skills.findAllGrouped().filter((g) => g.dirName !== 'builtin')
      }),
      update: async (params) => {
        ctx.userRegistries.skills.update(params)
        await ctx.userRegistries.flush()
        return { success: true }
      },
      deleteDefault: async (params) => {
        const name = typeof params === 'string' ? params : params.name
        ctx.userRegistries.skills.deleteDefaultSkill(name)
        await ctx.userRegistries.flush()
        return { success: true }
      },
      parseMarkdown: (text) => ctx.userRegistries.skills.parseSkillMarkdown(text),
      getDefaultDir: () => ctx.userRegistries.skills.getDefaultSkillsDir(),
      listExternalDirs: () => ctx.userRegistries.skills.listExternalDirs(),
      setGroupEnabled: async (params) => {
        ctx.userRegistries.skills.setGroupEnabled(params.dirName, params.isEnabled)
        await ctx.userRegistries.flush()
        return { success: true }
      },
      openNote: (params) => ctx.openSkillNote(params.name, params.title)
    }
  }
}
