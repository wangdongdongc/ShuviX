/**
 * 智能体对话、流控、模型切换、上下文压缩、系统提示词预览、Goal 启动、询问回复与监控处理器。
 */
import {
  AgentCreationError,
  buildMultimodalUserInput,
  getAgentRuntimeDetailCore,
  getSessionContextStatus,
  listAgentRuntimesCore,
  redactComposerResponse,
  redactFormResponse,
  SessionClosedError,
  type DurableSession
} from '@shuvix/agent-runtime'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'
import { cleanUserSecrets } from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type { MobileHostContext } from '../hostContext'
import type { TypedIosHandlers } from '../types'

type AgentHandlers = Pick<TypedIosHandlers, 'agent'>

export function createAgentHandlers(ctx: MobileHostContext): AgentHandlers {
  return {
    agent: {
      newSessionDefaults: () => {
        const def = ctx.resolveDefaultModel()
        const caps = ctx.capabilitiesOf(def.provider, def.model)
        return {
          provider: def.provider,
          model: def.model,
          capabilities: caps,
          modelMetadata: {
            thinkingLevel: ctx.settings.get('general.defaultThinkingLevel') || 'off'
          },
          enabledTools: []
        }
      },

      init: (params) => {
        const s = ctx.sessionCatalog.getById(params.sessionId)
        const def = ctx.resolveDefaultModel()
        const provider = s?.settings.model?.provider || def.provider
        const model = s?.settings.model?.modelId || def.model
        const thinkingLevel =
          s?.settings.thinkingLevel ||
          (ctx.settings.get('general.defaultThinkingLevel') as ThinkingLevel | undefined) ||
          'off'
        const opened = ctx.sessionHost.get(params.sessionId)
        const available = Boolean(s) && !ctx.sessionCatalog.isSealed(params.sessionId)
        return {
          success: available,
          created: available ? Boolean(opened?.lock) : false,
          provider,
          model,
          capabilities: ctx.capabilitiesOf(provider, model),
          modelMetadata: { thinkingLevel },
          workingDirectory: ctx.workspaceDirForSession(params.sessionId),
          enabledTools: s?.settings.enabledTools ?? []
        }
      },

      prompt: async (params) => {
        const text = params.text ?? ''
        const ds = await ctx.sessionHost.open(params.sessionId)
        const secrets = cleanUserSecrets(params.secrets)
        const admittedText =
          secrets !== undefined && secrets.length > 0 && ds.redaction
            ? (await ds.redaction.maskComposerTexts([text], secrets))[0]
            : text
        const activity = ctx.sessionEntryCallbacks(params.sessionId)
        let hookFired = false
        const res = await ds.submitUser(buildMultimodalUserInput(text, params.images), {
          ...(secrets === undefined ? {} : { composer: { secrets } }),
          onAdmitted: (info) => {
            activity.onAdmitted(info)
            if (!hookFired) {
              hookFired = true
              ctx.firePromptAcceptedHook(params.sessionId, admittedText)
            }
          },
          onPlaced: (info) => activity.onPlaced(info)
        })
        void ctx.fireTurnCompletedHook(params.sessionId)
        if ('error' in res && res.error) {
          return { success: false, error: res.error, code: res.code }
        }
        return { success: true }
      },

      subAgentPrompt: (params) => {
        void ctx.subAgentManager
          .continueTask({
            subSessionId: params.subSessionId,
            text: params.text,
            inlineTokens: params.inlineTokens
          })
          .catch((err: unknown) => {
            ctx.appLog.append(
              'warn',
              'agent',
              `subAgentPrompt failed agent=${params.subSessionId}: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          })
        return { success: true }
      },

      subSessionDestroy: async (subSessionId) => {
        await ctx.subAgentManager.destroy(subSessionId).catch((err: unknown) => {
          ctx.appLog.append(
            'warn',
            'agent',
            `subSessionDestroy failed agent=${subSessionId}: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        })
        return { success: true }
      },

      subSessionInterrupt: async (subSessionId) => {
        await ctx.subAgentManager.interrupt(subSessionId).catch((err: unknown) => {
          ctx.appLog.append(
            'warn',
            'agent',
            `subSessionInterrupt failed agent=${subSessionId}: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        })
        return { success: true }
      },

      goalStart: (params) =>
        ctx.goalCore.start(
          params?.sessionId,
          params?.objective,
          { kind: 'local' },
          params?.secrets
        ),

      steer: async (params) => {
        const ds = await ctx.sessionHost.open(params.sessionId)
        const secrets = cleanUserSecrets(params.secrets)
        const activity = ctx.sessionEntryCallbacks(params.sessionId)
        const res = await ds.steer(buildMultimodalUserInput(params.text, params.images), {
          ...(secrets === undefined ? {} : { composer: { secrets } }),
          onAdmitted: activity.onAdmitted,
          onPlaced: activity.onPlaced
        })
        if ('error' in res && res.error) return { success: false, error: res.error }
        return { success: true }
      },

      followUp: async (params) => {
        const ds = await ctx.sessionHost.open(params.sessionId)
        const secrets = cleanUserSecrets(params.secrets)
        const activity = ctx.sessionEntryCallbacks(params.sessionId)
        const res = await ds.followUp(buildMultimodalUserInput(params.text, params.images), {
          ...(secrets === undefined ? {} : { composer: { secrets } }),
          onAdmitted: activity.onAdmitted,
          onPlaced: activity.onPlaced
        })
        if ('error' in res && res.error) return { success: false, error: res.error }
        return { success: true }
      },

      withdrawQueued: async (params) => {
        const ds = ctx.sessionHost.get(params.sessionId)
        if (!ds) return { result: 'not_found' }
        const raw = await ds.withdrawQueued(params.submissionId)
        return { result: raw === 'closed' ? 'not_found' : raw }
      },

      abort: async (sessionId) => {
        ctx.appLog.append('info', 'agent', `abort requested for session ${sessionId}`)
        const ds = ctx.sessionHost.get(sessionId)
        await ds?.abort()
        return { success: true }
      },

      continue: async (sessionId) => {
        const ds = await ctx.sessionHost.open(sessionId)
        const res = await ds.continue()
        return res as Awaited<ReturnType<ShuviXAPI['agent']['continue']>>
      },

      setModel: async (params) => {
        const begun = await ctx.sessionCatalog.beginModelUpdate(params.sessionId, {
          provider: params.provider,
          modelId: params.model
        })
        if (!begun.applied) return { success: false }
        const ds = ctx.sessionHost.get(params.sessionId)
        if (ds?.lock) {
          const outcome = await ds.reconfigureAgent().catch(() => ({ applied: false }))
          if (!outcome.applied) {
            try {
              await ctx.sessionCatalog.revertModelUpdate(params.sessionId, begun.token)
            } catch (error) {
              ctx.appLog.append(
                'error',
                'session-model',
                `model rollback failed session=${params.sessionId}: ${
                  error instanceof Error ? error.message : String(error)
                }`
              )
              throw error
            }
            return { success: false }
          }
        }
        ctx.sessionCatalog.settleModelSuccess(params.sessionId, begun.token)
        ctx.emitAppEvent({ type: 'session.configChanged', sessionId: params.sessionId })
        return {
          success: true,
          capabilities: ctx.capabilitiesOf(params.provider, params.model)
        }
      },

      setThinkingLevel: async (params) => {
        const level = params.level as ThinkingLevel
        const applied = await ctx.sessionCatalog.updateSettings(params.sessionId, {
          thinkingLevel: level
        })
        if (!applied) return { success: false }
        const ds = ctx.sessionHost.get(params.sessionId)
        if (ds?.lock) {
          await ds.setThinkingLevel(level).catch(() => undefined)
        }
        return { success: true }
      },

      destroy: async (sessionId) => {
        const ds = ctx.sessionHost.get(sessionId)
        await ds?.destroyAgent()
        return { success: true }
      },

      compact: async (params) => {
        const ds = await ctx.sessionHost.open(params.sessionId)
        const res = await ds.compact(
          params.instructions ? { instructions: params.instructions } : undefined
        )
        return res as Awaited<ReturnType<ShuviXAPI['agent']['compact']>>
      },

      previewChange: async (params) => {
        const none = {
          locked: false,
          cache: 'none' as const,
          reasons: [],
          promptTokens: 0
        }
        const ds =
          ctx.sessionHost.get(params.sessionId) ?? (await ctx.sessionHost.peek(params.sessionId))
        if (!ds?.lock) return none
        try {
          const config = ctx.resolveAgentConfigFor(params.sessionId, {
            ...(params.enabledTools !== undefined ? { enabledTools: params.enabledTools } : {}),
            ...(params.provider !== undefined ? { provider: params.provider } : {}),
            ...(params.model !== undefined ? { model: params.model } : {})
          })
          return await ds.previewAgentChange(config)
        } catch (error) {
          if (error instanceof SessionClosedError) return none
          throw error
        }
      },

      systemPromptStatus: async (sessionId) => {
        const ds = ctx.sessionHost.get(sessionId) ?? (await ctx.sessionHost.peek(sessionId))
        if (!ds?.lock) return { frozen: false, stale: [] }
        try {
          return await ds.systemPromptStatus()
        } catch (error) {
          if (error instanceof SessionClosedError) return { frozen: false, stale: [] }
          throw error
        }
      },

      systemPromptDiff: async (sessionId, key) => {
        const ds = ctx.sessionHost.get(sessionId) ?? (await ctx.sessionHost.peek(sessionId))
        if (!ds?.lock) return null
        try {
          return await ds.systemPromptDiff(key)
        } catch (error) {
          if (error instanceof SessionClosedError) return null
          throw error
        }
      },

      rebuildSystemPrompt: async (sessionId) => {
        const ds = ctx.sessionHost.get(sessionId) ?? (await ctx.sessionHost.peek(sessionId))
        if (!ds?.lock) return { success: true }
        try {
          return await ds.rebuildSystemPrompt()
        } catch (error) {
          if (error instanceof SessionClosedError) return { success: false, reason: 'busy' }
          throw error
        }
      },

      contextStatus: (sessionId) =>
        getSessionContextStatus(ctx.sessionHost, sessionId, ctx.catalogTools().length),

      getInfo: async (sessionId, options) => {
        if (!ctx.sessionCatalog.has(sessionId) || ctx.sessionCatalog.isSealed(sessionId)) {
          return null
        }
        const session = options?.ensure
          ? await ctx.sessionHost.open(sessionId)
          : (ctx.sessionHost.get(sessionId) ?? (await ctx.sessionHost.peek(sessionId)))
        if (!session) return null
        if (options?.ensure) {
          try {
            await session.createAgent()
          } catch (error) {
            if (error instanceof AgentCreationError && error.code !== 'extra_tools') {
              ctx.appLog.append(
                'warn',
                'agent',
                `getInfo ensure: agent not created session=${sessionId}: ${error.message}`
              )
              return null
            }
            if (error instanceof SessionClosedError) return null
            throw error
          }
        }
        if (!session.lock) return null
        return (await session.agentInfo(session.lock.conversationId)) ?? null
      },

      respondToInput: async (params) => {
        const ds = ctx.sessionHost.get(params.sessionId)
        if (!ds || !params.requestId) return { success: false }
        const response = params.response
        if (response.kind === 'form') {
          const request = ds.pendingInputs().find((pending) => pending.id === params.requestId)
          if (!request || request.kind !== 'form') return { success: false }
          const result = await redactFormResponse(request, response, ds.redaction)
          if ('error' in result) {
            ctx.emit('agent:event', {
              type: 'error',
              sessionId: params.sessionId,
              error: `The answer was not sent: ${result.error}`
            })
            return { success: false }
          }
          return { success: ds.respondToInput(params.requestId, result.response) }
        }
        if (
          (response.kind === 'other' || response.kind === 'choice') &&
          response.secrets !== undefined
        ) {
          if (!ds.pendingInputs().some((pending) => pending.id === params.requestId)) {
            return { success: false }
          }
          const result = await redactComposerResponse(response, ds.redaction)
          if ('error' in result) {
            ctx.emit('agent:event', {
              type: 'error',
              sessionId: params.sessionId,
              error: `The answer was not sent: ${result.error}`
            })
            return { success: false }
          }
          return { success: ds.respondToInput(params.requestId, result.response) }
        }
        return { success: ds.respondToInput(params.requestId, response) }
      },

      askCounts: () => {
        const out: Record<string, number> = {}
        for (const sessionId of ctx.sessionHost.openSessionIds()) {
          const count = ctx.sessionHost.get(sessionId)?.pendingInputCount ?? 0
          if (count > 0) out[sessionId] = count
        }
        return out
      },

      unattended: () =>
        ctx.sessionHost
          .openSessionIds()
          .filter((sessionId) => ctx.sessionHost.get(sessionId)?.unattended === true),

      attend: (sessionId) => {
        ctx.sessionHost.get(sessionId)?.attend()
        return { success: true }
      },

      pendingInputs: () => {
        const out: Record<string, ReturnType<DurableSession['pendingInputs']>> = {}
        for (const sessionId of ctx.sessionHost.openSessionIds()) {
          const pending = ctx.sessionHost.get(sessionId)?.pendingInputs() ?? []
          if (pending.length > 0) out[sessionId] = pending
        }
        return out
      },

      monitorList: () =>
        listAgentRuntimesCore({
          host: ctx.sessionHost,
          getSessionTitle: (sid) => ctx.sessionCatalog.getById(sid)?.title,
          getProviderName: (id) => ctx.policyProviderName(id),
          getProfileDisplayName: (name) =>
            ctx.userRegistries.agents.getProfile(name)?.displayName?.trim() || name,
          getRuntimeEnvName: (sid) => {
            const rawEnvId = ctx.sessionCatalog.getById(sid)?.settings.runtimeEnvId
            if (rawEnvId === HOST_ENVIRONMENT_ID) return undefined
            const envId = ctx.resolveRuntimeEnvId(rawEnvId)
            if (envId === HOST_ENVIRONMENT_ID) return undefined
            return ctx.runtimeEnvs().find((env) => env.id === envId)?.name
          },
          onSnapshotError: (sid, err) =>
            ctx.appLog.append(
              'warn',
              'agent-monitor',
              `monitorSnapshot failed session=${sid}: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
        }),

      monitorDetail: (agentId) =>
        getAgentRuntimeDetailCore(agentId, {
          host: ctx.sessionHost
        })
    }
  }
}
