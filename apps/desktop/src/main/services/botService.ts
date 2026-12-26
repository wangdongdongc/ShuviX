/**
 * BotService —— 桌面 bot 注册表宿主适配（业务逻辑单一真源见 `@shuvix/agent-runtime` `BotRegistryCore`）。
 */
import { existsSync, mkdirSync } from 'fs'
import { shell } from 'electron'
import {
  ARCHIVED_DIR_NAME,
  BUILTIN_SEED_MARKER,
  BotRegistryCore,
  type ArchivedBot,
  type BotEntry,
  type BuiltinBotTrustStore,
  type InvalidBotFile,
  type ParsedBotFile,
  type ShadowedBotEntry
} from '@shuvix/agent-runtime'
import { boundBotOf } from '@shuvix/chat-protocol/botSession'
import { getDefaultBotsDir } from '../utils/paths'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { createLogger } from '../logger'
import { sessionRecords } from './sessionRecords'
import { broadcastSessionConfigChanged } from '../utils/sessionConfigBroadcast'

const log = createLogger('BotService')

/** 随应用提供的 bot 的内置 id 认定（设置库 key，同步声明以通过 settingKeyFacts 源码核对） */
export const BUILTIN_FILES_KEY = 'bots.builtinFiles'

export { ARCHIVED_DIR_NAME, BUILTIN_SEED_MARKER }
export type { ArchivedBot, BotEntry, InvalidBotFile, ShadowedBotEntry }

class BotService {
  private readonly core: BotRegistryCore

  constructor() {
    this.core = new BotRegistryCore({
      fs: nodeRegistryFs,
      getUserDir: () => getDefaultBotsDir(),
      onRename: (oldName, newName) => this.migrateRename(oldName, newName),
      listBoundBotNames: () =>
        sessionRecords
          .findAll()
          .map((s) => boundBotOf(s.settings))
          .filter((n): n is string => !!n),
      onChanged: () => appEventBus.publish({ type: 'bot.changed' }),
      logger: {
        info: (msg) => log.info(msg),
        warn: (msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err))
      }
    })
  }

  private migrateRename(oldName: string, newName: string): void {
    let sessions: ReturnType<typeof sessionRecords.findAll> = []
    try {
      sessions = sessionRecords.findAll()
    } catch (e) {
      log.warn(`改名迁移：会话列表读取失败 ${oldName} → ${newName}:`, e)
      return
    }
    for (const session of sessions) {
      if (session.settings?.bot !== oldName) continue
      try {
        sessionRecords.updateSettings(session.id, { bot: newName })
        broadcastSessionConfigChanged(session.id)
      } catch (e) {
        log.warn(`改名迁移：会话 ${session.id} 绑定改写失败:`, e)
      }
    }
  }

  listAll(): BotEntry[] {
    return this.core.listAll()
  }

  listWithInvalid(): {
    valid: BotEntry[]
    shadowed: ShadowedBotEntry[]
    invalid: InvalidBotFile[]
  } {
    return this.core.listWithInvalid()
  }

  get(name: string): BotEntry | null {
    return this.core.get(name)
  }

  forSession(sessionId: string): BotEntry | null {
    const settings = sessionRecords.pick(sessionId, ['settings'])?.settings
    const name = boundBotOf(settings)
    if (!name) return null
    const entry = this.get(name)
    if (!entry) log.warn(`会话 ${sessionId} 绑定的 bot "${name}" 已不存在`)
    return entry
  }

  identityOf(sessionId: string): string {
    const settings = sessionRecords.pick(sessionId, ['settings'])?.settings
    const name = boundBotOf(settings)
    return name ? this.core.identityOfBotName(name) : ''
  }

  identityForFile(file: Pick<ParsedBotFile, 'name' | 'objectId'>, basePath: string): string {
    return this.core.identityForFile(file, basePath)
  }

  knowledgeKeyForFile(
    file: Pick<ParsedBotFile, 'name' | 'objectId'>,
    basePath: string
  ): string | null {
    return this.core.knowledgeKeyForFile(file, basePath)
  }

  knowledgeKeyOfSession(sessionId: string): string | null {
    const name = boundBotOf(sessionRecords.pick(sessionId, ['settings'])?.settings)
    return name ? this.core.knowledgeKeyOfBotName(name) : null
  }

  displayNameOfKnowledgeKey(key: string): string | undefined {
    return this.core.displayNameOfKnowledgeKey(key)
  }

  fileOf(sessionId: string): string | null {
    const name = boundBotOf(sessionRecords.pick(sessionId, ['settings'])?.settings)
    return name ? this.core.fileOfBotName(name) : null
  }

  setBuiltinTrustStore(store: BuiltinBotTrustStore | null): void {
    this.core.setBuiltinTrustStore(store)
  }

  seedBuiltinBots(language: string): void {
    this.core.seedBuiltinBots(language)
  }

  noteWriting(filePath: string): void {
    this.core.noteWriting(filePath)
  }

  noteWritten(): void {
    this.core.noteWritten()
  }

  create(text: string): { success: boolean; name?: string; fileName?: string; error?: string } {
    return this.core.create(text)
  }

  createNew(): { success: boolean; name?: string; fileName?: string; error?: string } {
    return this.core.createNew()
  }

  newBotTemplate(params: { name: string; description?: string; body?: string }): string {
    return this.core.newBotTemplate(params)
  }

  delete(name: string): { success: boolean; error?: string } {
    return this.core.delete(name)
  }

  deleteByFile(fileName: string): { success: boolean; error?: string } {
    return this.core.deleteByFile(fileName)
  }

  get archivedDir(): string {
    return this.core.archivedDir
  }

  listArchived(): ArchivedBot[] {
    return this.core.listArchived()
  }

  archive(name: string): { success: boolean; error?: string } {
    return this.core.archive(name)
  }

  restore(fileName: string): { success: boolean; error?: string } {
    return this.core.restore(fileName)
  }

  deleteArchivedFile(fileName: string): { success: boolean; name?: string; error?: string } {
    return this.core.deleteArchivedFile(fileName)
  }

  async openFolder(): Promise<void> {
    const dir = getDefaultBotsDir()
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      await shell.openPath(dir)
    } catch (e) {
      log.warn(`打开 bots 目录失败:`, e)
    }
  }

  get dir(): string {
    return this.core.dir
  }
}

export const botService = new BotService()
