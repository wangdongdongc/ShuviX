/**
 * HookService —— 桌面 Hook 注册表 + runner 装配 + 埋点门面。
 * 注册表业务逻辑单一真源见 `@shuvix/agent-runtime` `HookRegistryCore`。
 */
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { shell } from 'electron'
import i18next from 'i18next'
import {
  HookRegistryCore,
  agentsBoundToTrigger,
  createHookRunner,
  resolveHookRunModel,
  toInProcessAgentType,
  type DecideTriggerId,
  type HookDecideOptions,
  type HookDecision,
  type HookListItem,
  type HookRegistryEntry,
  type HookRunModel,
  type HookRunner,
  type InvalidHookFile,
  type SessionObserveTriggerId,
  type TriggerPayloadMap,
  type TriggerResultMap
} from '@shuvix/agent-runtime'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'
import { getBuiltinHooksDir, getDefaultHooksDir } from '../utils/paths'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { agentManager } from '../agents/AgentManager'
import { agentService } from './agentService'
import { getModelRegistry, providerCredentialPort } from './models'
import { getSessionHost } from './sessionHost'
import { sessionService } from './sessionService'
import { createLogger } from '../logger'

const log = createLogger('Hook')

export type { HookListItem, InvalidHookFile }

class HookService {
  private readonly userDir = getDefaultHooksDir()
  private runner: HookRunner | null = null
  private disabledReader: ((objectId: string) => boolean) | null = null
  private readonly core: HookRegistryCore

  constructor() {
    this.core = new HookRegistryCore({
      fs: nodeRegistryFs,
      getUserDir: () => this.userDir,
      getLanguage: () => i18next.language,
      readBuiltinHookMd: (fileName) => this.readBuiltinHookMd(fileName),
      builtinHookFileExists: (fileName) => existsSync(join(getBuiltinHooksDir(), fileName)),
      builtinMdPath: (fileName) => join(getBuiltinHooksDir(), fileName),
      isDisabledByObjectId: (objectId) => !!this.disabledReader?.(objectId),
      onChanged: () => appEventBus.publish({ type: 'hook.changed' }),
      logger: {
        info: (msg) => log.info(msg),
        warn: (msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err))
      }
    })
  }

  setDisabledReader(reader: ((objectId: string) => boolean) | null): void {
    this.disabledReader = reader
  }

  init(): void {
    if (this.runner) return
    this.runner = createHookRunner({
      manager: agentManager,
      listHooks: () => this.listForEngine(),
      resolveAgentProfile: (name) => {
        const profile = agentService.getProfile(name)
        return profile ? toInProcessAgentType(profile) : null
      },
      resolveRunModel: ({ sessionId }) => hookRunModel(sessionId),
      isInterrupted: ({ sessionId }) => getSessionHost().get(sessionId)?.isInterrupted() === true,
      env: { host: 'desktop', platform: process.platform },
      logger: { info: (m) => log.info(m), warn: (m) => log.warn(m), error: (m) => log.error(m) }
    })
    log.info('hook runner ready')
  }

  fire<K extends SessionObserveTriggerId>(id: K, payload: TriggerPayloadMap[K]): void {
    this.runner?.fire(id, payload)
  }

  decide<K extends DecideTriggerId>(
    id: K,
    payload: TriggerPayloadMap[K],
    opts?: HookDecideOptions
  ): Promise<HookDecision<TriggerResultMap[K]> | null> {
    return this.runner ? this.runner.decide(id, payload, opts) : Promise.resolve(null)
  }

  agentsBoundTo(trigger: DecideTriggerId): Set<string> {
    return agentsBoundToTrigger(this.listForEngine(), trigger)
  }

  abortSessionRuns(sessionId: string): number {
    return this.runner?.abortSession(sessionId) ?? 0
  }

  readBuiltinHookMd = (fileName: string): string | null => {
    try {
      return readFileSync(join(getBuiltinHooksDir(), fileName), 'utf-8')
    } catch {
      return null
    }
  }

  builtinSourceFile(name: string): string | null {
    return this.core.builtinSourceFile(name)
  }

  private listForEngine(): HookRegistryEntry[] {
    return this.core.listForEngine()
  }

  listForSettings(): HookListItem[] {
    return this.core.listForSettings()
  }

  listInvalid(): InvalidHookFile[] {
    return this.core.listInvalid()
  }

  getSource(name: string, source: 'builtin' | 'user'): { text: string } | { error: string } {
    return this.core.getSource(name, source)
  }

  create(text: string): { success: boolean; name?: string; error?: string } {
    return this.core.create(text)
  }

  delete(name: string): { success: boolean; error?: string } {
    return this.core.delete(name)
  }

  deleteByFile(fileName: string): { success: boolean; error?: string } {
    return this.core.deleteByFile(fileName)
  }

  getUserDir(): string {
    return this.userDir
  }

  async openUserFolder(): Promise<void> {
    if (!existsSync(this.userDir)) mkdirSync(this.userDir, { recursive: true })
    await shell.openPath(this.userDir)
  }
}

export const hookService = new HookService()

export const hookTriggers = {
  fire: <K extends SessionObserveTriggerId>(id: K, payload: TriggerPayloadMap[K]): void =>
    hookService.fire(id, payload),
  decide: <K extends DecideTriggerId>(
    id: K,
    payload: TriggerPayloadMap[K],
    opts?: HookDecideOptions
  ): Promise<HookDecision<TriggerResultMap[K]> | null> => hookService.decide(id, payload, opts)
}

export function hookRunModel(sessionId: string): Promise<HookRunModel> {
  return resolveHookRunModel({
    session: getSessionHost().get(sessionId),
    selection: async () => {
      const config = await sessionService.resolveRunConfig(sessionId)
      if (!config) return null
      return {
        model: config.model
          ? { provider: config.model.provider, modelId: config.model.model }
          : null,
        capabilities: config.model?.capabilities ?? {},
        thinkingLevel: config.thinkingLevel as ThinkingLevel
      }
    },
    catalog: { registry: getModelRegistry(), port: providerCredentialPort }
  })
}
