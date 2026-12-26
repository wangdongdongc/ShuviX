/**
 * 移动端宿主 API Handler 总装配入口：将 7 个领域模块编译为通道分发 Map。
 */
import type { MobileHostContext } from '../hostContext'
import { compileInvokeHandlers, type TypedIosHandlers } from '../types'
import { createAgentHandlers } from './agentHandlers'
import { createCredentialHandlers } from './credentialHandlers'
import { createFileHandlers } from './fileHandlers'
import { createModelHandlers } from './modelHandlers'
import { createRegistryHandlers } from './registryHandlers'
import { createSessionHandlers } from './sessionHandlers'
import { createSystemHandlers } from './systemHandlers'

export function buildMobileInvokeHandlers(
  ctx: MobileHostContext
): Map<string, (...args: unknown[]) => unknown> {
  const handlers: TypedIosHandlers = {
    ...createSystemHandlers(ctx),
    ...createModelHandlers(ctx),
    ...createSessionHandlers(ctx),
    ...createAgentHandlers(ctx),
    ...createRegistryHandlers(ctx),
    ...createFileHandlers(ctx),
    ...createCredentialHandlers(ctx)
  }

  return compileInvokeHandlers(handlers, {
    knowledgeBaseOptions: async (params) => {
      const rt = await ctx.ensureKnowledgeRuntime()
      await rt.refreshDirSnapshot()
      return rt.core.knowledgeBaseOptions(params?.sessionId)
    }
  })
}
