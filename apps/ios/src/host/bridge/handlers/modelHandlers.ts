/**
 * 工具定义、模型提供商、配置分享与 MCP 服务器管理处理器。
 *
 * 业务逻辑全部委托共享核心：`SharedSkillTool`、`ConfigShareCore`、`McpCrudCore`、`ProviderService`。
 */
import { CODEMODE_TOOL_NAME, describeCodemodeTool, SharedSkillTool } from '@shuvix/agent-runtime'
import {
  BUILTIN_TOOL_PRESENTATIONS,
  resolveBuiltinToolPresentations
} from '@shuvix/chat-protocol/builtinToolPresentations'
import { TASK_LIST_TOOL_NAME } from '@shuvix/chat-protocol/taskList'
import { resolveIosBuiltinAgentProfile } from '../../iosBuiltinRegistries'
import type { MobileHostContext } from '../hostContext'
import { isFixedBuiltinMcpToolEntry, translateIosKey, type TypedIosHandlers } from '../types'

type ModelHandlers = Pick<TypedIosHandlers, 'tools' | 'provider' | 'config' | 'mcp'>

export function createModelHandlers(ctx: MobileHostContext): ModelHandlers {
  return {
    tools: {
      presentations: () => {
        const lang = ctx.getLanguage()
        return resolveBuiltinToolPresentations((key) => translateIosKey(lang, key))
      },
      list: (sessionId?: string, options?: { profile?: string }) => {
        const lang = ctx.getLanguage()
        const session = sessionId ? ctx.sessionCatalog.getById(sessionId) : undefined
        const project = session?.projectId
          ? ctx.projectService.getById(session.projectId)
          : undefined
        const profileName = session
          ? (session.settings.agentProfile ??
            (session.settings.bot ? 'bot' : undefined) ??
            (session.settings.notebookPath ? 'notebook' : undefined) ??
            project?.settings.defaultAgent ??
            'work')
          : options?.profile || 'work'
        const profile =
          ctx.userRegistries.resolveAgentProfile(profileName, lang, ctx.mdMeta) ??
          resolveIosBuiltinAgentProfile(profileName, lang, ctx.mdMeta)
        const declared = new Set(profile?.tools ?? [])
        const declaredBy = (name: string): string | undefined =>
          declared.has(name) ? profile?.displayName || profileName : undefined

        const builtinTools = [
          ...ctx.catalogTools().map((tool) => {
            const def = BUILTIN_TOOL_PRESENTATIONS[tool.name]
            return {
              name: tool.name,
              label: def ? translateIosKey(lang, def.labelKey) : tool.name,
              group: 'general' as const,
              hint:
                tool.name === 'ask'
                  ? translateIosKey(lang, 'tool.askHint')
                  : tool.name === TASK_LIST_TOOL_NAME
                    ? translateIosKey(lang, 'tool.taskListHint')
                    : tool.description,
              defaultEnabled: declared.has(tool.name)
            }
          }),
          {
            name: 'skill',
            label: translateIosKey(lang, BUILTIN_TOOL_PRESENTATIONS.skill.labelKey),
            group: 'general' as const,
            hint: translateIosKey(lang, 'tool.skillHint'),
            defaultEnabled: declared.has('skill')
          }
        ]

        const mcpTools = ctx.mcpRuntime
          .getAllToolInfos()
          .filter((info) => !isFixedBuiltinMcpToolEntry(info.name))
          .map((info) => ({
            name: info.name,
            label: info.label,
            group: info.group,
            serverStatus: info.serverStatus,
            isBuiltin: info.isBuiltin,
            declaredBy: declaredBy(info.name)
          }))

        return [...builtinTools, ...mcpTools]
      },
      definitions: () => {
        const lang = ctx.getLanguage()
        const defs = ctx.catalogTools().map((tool) => {
          const def = BUILTIN_TOOL_PRESENTATIONS[tool.name]
          return {
            name: tool.name,
            label: def ? translateIosKey(lang, def.labelKey) : tool.name,
            group: 'general' as const,
            ...(def?.presentation?.icon ? { icon: def.presentation.icon } : {}),
            ...(def?.presentation?.iconColor ? { iconColor: def.presentation.iconColor } : {}),
            description: tool.description,
            parameters: tool.parameters as Record<string, unknown>
          }
        })
        const skillPresentation = BUILTIN_TOOL_PRESENTATIONS.skill
        const skillSample = new SharedSkillTool(
          {
            label: translateIosKey(lang, skillPresentation.labelKey),
            findModelInvocable: (p) => ctx.userRegistries.skills.findModelInvocable(p),
            findAll: (p) => ctx.userRegistries.skills.findAll(p)
          },
          'enabled'
        )
        defs.push({
          name: skillSample.name,
          label: skillSample.label,
          group: 'general' as const,
          ...(skillPresentation.presentation?.icon
            ? { icon: skillPresentation.presentation.icon }
            : {}),
          ...(skillPresentation.presentation?.iconColor
            ? { iconColor: skillPresentation.presentation.iconColor }
            : {}),
          description: skillSample.description,
          parameters: skillSample.parameters as Record<string, unknown>
        })
        const codemodePresentation = BUILTIN_TOOL_PRESENTATIONS[CODEMODE_TOOL_NAME]
        const codemodeMeta = describeCodemodeTool()
        defs.push({
          name: CODEMODE_TOOL_NAME,
          label: codemodePresentation
            ? translateIosKey(lang, codemodePresentation.labelKey)
            : CODEMODE_TOOL_NAME,
          group: 'general' as const,
          ...(codemodePresentation?.presentation?.icon
            ? { icon: codemodePresentation.presentation.icon }
            : {}),
          ...(codemodePresentation?.presentation?.iconColor
            ? { iconColor: codemodePresentation.presentation.iconColor }
            : {}),
          description: codemodeMeta.description,
          parameters: codemodeMeta.parameters as Record<string, unknown>
        })
        return defs
      }
    },

    provider: {
      listAll: async () => {
        await ctx.settleProviderSideEffects()
        return ctx.providerService.listAll()
      },
      listEnabled: async () => {
        await ctx.settleProviderSideEffects()
        return ctx.providerService.listEnabled()
      },
      getById: async (id) => {
        await ctx.settleProviderSideEffects()
        return ctx.providerService.getById(id)
      },
      updateConfig: async (params) => {
        const result = await ctx.providerService.updateProviderConfig(params.id, {
          name: params.name,
          apiKey: params.apiKey,
          baseUrl: params.baseUrl,
          apiProtocol: params.apiProtocol,
          metadata: params.metadata
        })
        return { success: result.success }
      },
      toggleEnabled: async (params) => {
        const result = await ctx.providerService.setProviderEnabled(params.id, params.isEnabled)
        return { success: result.success }
      },
      listModels: async (providerId) => {
        await ctx.settleProviderSideEffects()
        return ctx.providerService.listModels(providerId)
      },
      listAvailableModels: async () => {
        await ctx.settleProviderSideEffects()
        return ctx.listAvailableModels()
      },
      listClassifierModels: async () => {
        await ctx.settleProviderSideEffects()
        return ctx.listAvailableModels()
      },
      toggleModelEnabled: async (params) => {
        const result = await ctx.providerService.setProviderModelEnabled(
          params.id,
          params.isEnabled
        )
        return { success: result.success }
      },
      syncModels: async (params) => {
        await ctx.settleProviderSideEffects()
        return await ctx.providerService.syncModelsFromProvider(params.providerId)
      },
      add: async (params) =>
        await ctx.providerService.addProvider({
          name: params.name,
          baseUrl: params.baseUrl,
          apiKey: params.apiKey,
          apiProtocol: params.apiProtocol,
          metadata: params.metadata
        }),
      delete: async (params) => {
        const ok = await ctx.providerService.deleteProvider(params.id)
        return { success: ok }
      },
      addModel: async (params) => {
        const result = await ctx.providerService.addProviderModel(params.providerId, params.modelId)
        return { success: result.success }
      },
      deleteModel: async (id) => {
        const ok = await ctx.providerService.deleteProviderModel(id)
        return { success: ok }
      },
      updateModelCapabilities: async (params) => {
        const ok = await ctx.providerService.patchProviderModelCapabilities(
          params.id,
          params.capabilities
        )
        return { success: ok }
      },
      oauthStatus: async (id) => {
        await ctx.settleProviderSideEffects()
        return await ctx.oauthCoordinator.status(id)
      },
      oauthLogin: async (id) =>
        await ctx.oauthCoordinator.login(
          id,
          (payload) => ctx.emit('provider:oauth-event', payload),
          { owner: ctx.oauthOwnerId }
        ),
      oauthCancel: (id) => {
        ctx.oauthCoordinator.cancelLogin(id, ctx.oauthOwnerId)
        return { success: true }
      },
      oauthLogout: async (id) => {
        await ctx.oauthCoordinator.logout(id)
        return { success: true }
      },
      oauthAnswer: (params) => ({
        success: ctx.oauthCoordinator.answerPrompt(
          params.id,
          params.promptId,
          params.value,
          ctx.oauthOwnerId
        )
      })
    },

    config: {
      buildExportSnapshot: () => ctx.configShare.buildExportSnapshot(),
      buildExportPayload: (options) => ctx.configShare.buildExportPayload(options),
      parseImportPayload: (encoded) => ctx.configShare.parseImportPayload(encoded),
      planImport: (payload) => ctx.configShare.planImport(payload),
      applyImport: (params) => ctx.configShare.applyImportPayload(params.payload, params.selection)
    },

    mcp: {
      list: () => ctx.mcpCrud.listInfo(),
      add: async (params) => {
        const res = await ctx.mcpCrud.add(params)
        return res.success ? res : { success: false, id: '', error: res.error }
      },
      update: (params) => ctx.mcpCrud.update(params, { requireExisting: true }),
      delete: (id) => ctx.mcpCrud.delete(id),
      connect: (id) => ctx.mcpRuntime.connect(id),
      disconnect: (id) => ctx.mcpRuntime.disconnect(id),
      getTools: (id) => ctx.mcpRuntime.getTools(id)
    }
  }
}
