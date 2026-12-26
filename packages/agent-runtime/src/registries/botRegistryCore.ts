/**
 * `BotRegistryCore` —— Bot 注册表业务核心（桌面与 iOS 单一真源）。
 *
 * 负责 bots 目录扫描、同名裁决（`resolveShadowing`）、改名观察与会话迁移钩子、
 * 内置 bot 首次落地与安全升级（`BUILTIN_BOT_SEEDS` + `BUILTIN_FILES_KEY` 信任认定）、
 * 新建 / 删除 / 按文件名删除 / 归档 / 恢复 / 归档删除，以及身份与 bot 知识库 key 计算。
 */
import { botKnowledgeKey } from '@shuvix/chat-protocol/knowledge'
import { parseObjectId } from '@shuvix/chat-protocol/mdMeta'
import { BUILTIN_BOT_SEEDS } from '../bot/builtinBots'
import {
  parseBotDefinitionFile,
  serializeBotDefinitionFile,
  type ParsedBotFile
} from '../bot/botFile'
import { ensureObjectId } from '../mdObjectId'
import { registryFileBase, resolveShadowing } from '../registryShadowing'
import type { RegistryFsPort } from './fsPort'

/** 笔记本写入后 `bot.changed` 的合并窗口 */
const CHANGED_DEBOUNCE_MS = 300

/** identityOf 等短时缓存时长 */
const IDENTITY_CACHE_MS = 2000

/** 随应用提供的 bot 的内置 id 认定（设置库 key） */
export const BUILTIN_FILES_KEY = 'bots.builtinFiles'

/** bots 目录里记「随应用提供的 bot 已写过哪些」的点文件 */
export const BUILTIN_SEED_MARKER = '.builtin-seeded'

/** bots 目录下放归档的子目录名 */
export const ARCHIVED_DIR_NAME = 'archived'

export interface InvalidBotFile {
  fileName: string
  error: string
}

export interface BotEntry {
  file: ParsedBotFile
  basePath: string
}

export interface ShadowedBotEntry extends BotEntry {
  shadowedBy: string
}

export interface ArchivedBot {
  name: string
  displayName: string
  description: string
  fileName: string
}

export interface BuiltinBotTrustStore {
  get(key: string): string | undefined
  set(key: string, value: string): void
}

export interface BotRegistryCoreDeps {
  fs: RegistryFsPort
  getUserDir: () => string
  /** bot 改名时迁会话绑定（宿主写各自会话存储） */
  onRename?: (oldName: string, newName: string) => void
  /** `createNew` 时额外已占用的 bot 名（例如既有会话绑着的孤儿名字） */
  listBoundBotNames?: () => string[]
  /** 变更广播 */
  onChanged?: () => void
  logger?: {
    info?: (msg: string) => void
    warn?: (msg: string, err?: unknown) => void
  }
}

export class BotRegistryCore {
  private readonly namesByPath = new Map<string, string>()
  private changedTimer: ReturnType<typeof setTimeout> | null = null
  private trustStore: BuiltinBotTrustStore | null = null
  private readonly identityCache = new Map<string, { id: string; at: number }>()
  private readonly knowledgeKeyCache = new Map<string, { key: string | null; at: number }>()
  private knowledgeNamesCache: { names: Map<string, string>; at: number } | null = null
  private readonly fileCache = new Map<string, { file: string | null; at: number }>()

  constructor(private readonly deps: BotRegistryCoreDeps) {}

  private get userDir(): string {
    return this.deps.getUserDir()
  }

  get archivedDir(): string {
    return this.deps.fs.join(this.userDir, ARCHIVED_DIR_NAME)
  }

  get dir(): string {
    return this.userDir
  }

  setBuiltinTrustStore(store: BuiltinBotTrustStore | null): void {
    this.trustStore = store
    this.clearDerivedCaches()
  }

  private clearDerivedCaches(): void {
    this.identityCache.clear()
    this.knowledgeKeyCache.clear()
    this.knowledgeNamesCache = null
    this.fileCache.clear()
  }

  private trustedBuiltinFiles(): Record<string, string> {
    if (!this.trustStore) return {}
    try {
      const parsed: unknown = JSON.parse(this.trustStore.get(BUILTIN_FILES_KEY) ?? '{}')
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v
      return out
    } catch {
      return {}
    }
  }

  private revokeMissingBuiltinFiles(): void {
    const trusted = this.trustedBuiltinFiles()
    const kept = Object.fromEntries(
      Object.entries(trusted).filter(([, path]) => this.deps.fs.exists(path))
    )
    if (Object.keys(kept).length === Object.keys(trusted).length) return
    this.trustStore?.set(BUILTIN_FILES_KEY, JSON.stringify(kept))
    this.identityCache.clear()
    this.knowledgeKeyCache.clear()
    this.knowledgeNamesCache = null
  }

  private scanDir(): {
    valid: BotEntry[]
    shadowed: ShadowedBotEntry[]
    invalid: InvalidBotFile[]
  } {
    this.revokeMissingBuiltinFiles()
    if (!this.deps.fs.exists(this.userDir)) {
      this.namesByPath.clear()
      return { valid: [], shadowed: [], invalid: [] }
    }
    let names: string[]
    try {
      names = this.deps.fs
        .listFiles(this.userDir)
        .filter((name) => !name.startsWith('.') && name.toLowerCase().endsWith('.md'))
    } catch (e) {
      this.deps.logger?.warn?.(`扫描目录 ${this.userDir} 失败:`, e)
      return { valid: [], shadowed: [], invalid: [] }
    }

    const invalid: InvalidBotFile[] = []
    const parsedFiles: Array<{ filePath: string; name: string; entry: BotEntry }> = []
    for (const fileName of names) {
      const filePath = this.deps.fs.join(this.userDir, fileName)
      let raw: string | null
      try {
        raw = this.deps.fs.readText(filePath)
      } catch (e) {
        this.deps.logger?.warn?.(`加载 bot "${fileName}" 失败:`, e)
        invalid.push({ fileName, error: e instanceof Error ? e.message : String(e) })
        continue
      }
      if (raw === null) continue
      const messages: string[] = []
      const parsed = parseBotDefinitionFile(raw, fileName.slice(0, -3), (msg) => messages.push(msg))
      if (!parsed) {
        for (const m of messages) this.deps.logger?.warn?.(m)
        invalid.push({ fileName, error: messages.join('\n') || 'Invalid bot file' })
        continue
      }
      parsedFiles.push({ filePath, name: parsed.name, entry: { file: parsed, basePath: filePath } })
    }
    this.observeRenames(
      names.map((n) => this.deps.fs.join(this.userDir, n)),
      parsedFiles
    )
    const valid: BotEntry[] = []
    const shadowed: ShadowedBotEntry[] = []
    const resolved = resolveShadowing(
      parsedFiles.map((p) => ({
        name: p.name,
        source: 'user' as const,
        fileName: this.deps.fs.basename(p.filePath),
        value: p.entry
      }))
    )
    for (const entry of resolved) {
      if (entry.shadowedBy) {
        shadowed.push({ ...entry.value, shadowedBy: entry.shadowedBy.fileName ?? '' })
      } else {
        valid.push(entry.value)
      }
    }
    return { valid, shadowed, invalid }
  }

  private observeRenames(
    present: string[],
    parsedFiles: Array<{ filePath: string; name: string }>
  ): void {
    const holders = new Map<string, number>()
    for (const { name } of parsedFiles) holders.set(name, (holders.get(name) ?? 0) + 1)
    for (const { filePath, name } of parsedFiles) {
      const prev = this.namesByPath.get(filePath)
      if (prev === name) continue
      if (prev !== undefined && (holders.get(name) ?? 0) > 1) continue
      this.namesByPath.set(filePath, name)
      if (prev !== undefined && !holders.has(prev)) {
        this.deps.onRename?.(prev, name)
      }
    }
    const alive = new Set(present)
    for (const filePath of [...this.namesByPath.keys()]) {
      if (!alive.has(filePath)) this.namesByPath.delete(filePath)
    }
  }

  listAll(): BotEntry[] {
    return this.scanDir().valid
  }

  listWithInvalid(): {
    valid: BotEntry[]
    shadowed: ShadowedBotEntry[]
    invalid: InvalidBotFile[]
  } {
    return this.scanDir()
  }

  get(name: string): BotEntry | null {
    return this.listAll().find((p) => p.file.name === name) ?? null
  }

  identityForFile(file: Pick<ParsedBotFile, 'name' | 'objectId'>, basePath: string): string {
    const id = file.objectId ?? file.name
    if (parseObjectId(id)?.form === 'builtin' && this.trustedBuiltinFiles()[id] !== basePath) {
      return file.name
    }
    return id
  }

  identityOfBotName(name: string): string {
    if (!name) return ''
    const now = Date.now()
    const cached = this.identityCache.get(name)
    if (cached && now - cached.at < IDENTITY_CACHE_MS) return cached.id
    const entry = this.get(name)
    const id = entry ? this.identityForFile(entry.file, entry.basePath) : name
    this.identityCache.set(name, { id, at: now })
    return id
  }

  knowledgeKeyForFile(
    file: Pick<ParsedBotFile, 'name' | 'objectId'>,
    basePath: string
  ): string | null {
    return botKnowledgeKey(this.identityForFile(file, basePath))
  }

  knowledgeKeyOfBotName(name: string): string | null {
    if (!name) return null
    const now = Date.now()
    const cached = this.knowledgeKeyCache.get(name)
    if (cached && now - cached.at < IDENTITY_CACHE_MS) return cached.key
    const entry = this.get(name)
    const key = entry ? this.knowledgeKeyForFile(entry.file, entry.basePath) : null
    this.knowledgeKeyCache.set(name, { key, at: now })
    return key
  }

  displayNameOfKnowledgeKey(key: string): string | undefined {
    const now = Date.now()
    if (!this.knowledgeNamesCache || now - this.knowledgeNamesCache.at >= IDENTITY_CACHE_MS) {
      const names = new Map<string, string>()
      for (const entry of this.listAll()) {
        const k = this.knowledgeKeyForFile(entry.file, entry.basePath)
        if (k && !names.has(k)) names.set(k, entry.file.displayName || entry.file.name)
      }
      this.knowledgeNamesCache = { names, at: now }
    }
    return this.knowledgeNamesCache.names.get(key)
  }

  fileOfBotName(name: string): string | null {
    if (!name) return null
    const now = Date.now()
    const cached = this.fileCache.get(name)
    if (cached && now - cached.at < IDENTITY_CACHE_MS) return cached.file
    const file = this.get(name)?.basePath ?? null
    this.fileCache.set(name, { file, at: now })
    return file
  }

  seedBuiltinBots(language: string): void {
    this.upgradeSeededBots()
    const markerPath = this.deps.fs.join(this.userDir, BUILTIN_SEED_MARKER)
    let seeded: Set<string>
    try {
      const existingMarker = this.deps.fs.exists(markerPath)
        ? (this.deps.fs.readText(markerPath) ?? '')
        : ''
      seeded = new Set(
        existingMarker
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
      )
    } catch (e) {
      this.deps.logger?.warn?.('读取内置 bot 的写入记录失败:', e)
      return
    }
    const pending = BUILTIN_BOT_SEEDS.filter((seed) => !seeded.has(seed.name))
    if (pending.length === 0) return
    const existing = this.scanDir()
    const taken = [...existing.valid, ...existing.shadowed]
    let wrote = false
    for (const seed of pending) {
      seeded.add(seed.name)
      if (taken.some((e) => e.file.name === seed.name || e.file.objectId === seed.objectId))
        continue
      const target = this.deps.fs.join(this.userDir, `${seed.name}.md`)
      if (this.deps.fs.exists(target)) continue
      try {
        this.deps.fs.writeText(target, seed.render(language), { atomic: true })
        wrote = true
        this.trustStore?.set(
          BUILTIN_FILES_KEY,
          JSON.stringify({ ...this.trustedBuiltinFiles(), [seed.objectId]: target })
        )
        this.deps.logger?.info?.(`写入随应用提供的 bot "${seed.name}" → ${target}`)
      } catch (e) {
        this.deps.logger?.warn?.(`写入随应用提供的 bot "${seed.name}" 失败:`, e)
        seeded.delete(seed.name)
      }
    }
    try {
      this.deps.fs.writeText(markerPath, [...seeded].sort().join('\n') + '\n', { atomic: true })
    } catch (e) {
      this.deps.logger?.warn?.('记录内置 bot 的写入失败:', e)
    }
    if (wrote) this.deps.onChanged?.()
  }

  private upgradeSeededBots(): void {
    const trusted = this.trustedBuiltinFiles()
    let wrote = false
    for (const seed of BUILTIN_BOT_SEEDS) {
      const path = trusted[seed.objectId]
      if (!seed.upgrade || !path || !this.deps.fs.exists(path)) continue
      try {
        const raw = this.deps.fs.readText(path)
        if (raw === null) continue
        const next = seed.upgrade(raw)
        if (next === null) continue
        this.deps.fs.writeText(path, next, { atomic: true })
        wrote = true
        this.deps.logger?.info?.(`升级随应用提供的 bot "${seed.name}" → ${path}`)
      } catch (e) {
        this.deps.logger?.warn?.(`升级随应用提供的 bot "${seed.name}" 失败:`, e)
      }
    }
    if (wrote) this.deps.onChanged?.()
  }

  noteWriting(filePath: string): void {
    if (!this.namesByPath.has(filePath)) this.scanDir()
  }

  noteWritten(): void {
    this.scanDir()
    this.clearDerivedCaches()
    if (this.changedTimer) clearTimeout(this.changedTimer)
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null
      this.deps.onChanged?.()
    }, CHANGED_DEBOUNCE_MS)
  }

  private parseForWrite(
    text: string,
    fallbackName: string
  ): { file: ParsedBotFile } | { error: string } {
    const messages: string[] = []
    const parsed = parseBotDefinitionFile(text, fallbackName, (m) => messages.push(m))
    if (!parsed) return { error: messages.join('\n') || 'Invalid bot file' }
    return { file: parsed }
  }

  create(text: string): { success: boolean; name?: string; fileName?: string; error?: string } {
    const parsed = this.parseForWrite(text, 'bot')
    if ('error' in parsed) return { success: false, error: parsed.error }
    const name = parsed.file.name
    const content = ensureObjectId(text, (t) => parseBotDefinitionFile(t, 'bot'))
    if (this.listAll().some((p) => p.file.name === name)) {
      return { success: false, error: `Bot "${name}" already exists` }
    }

    const safeBase = registryFileBase(name) || 'bot'
    let filePath = this.deps.fs.join(this.userDir, `${safeBase}.md`)
    for (let i = 1; this.deps.fs.exists(filePath); i++) {
      filePath = this.deps.fs.join(this.userDir, `${safeBase}-${i}.md`)
    }
    try {
      this.deps.fs.writeText(filePath, content, { atomic: true })
    } catch (e) {
      this.deps.logger?.warn?.(`新建 bot "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.clearDerivedCaches()
    this.deps.onChanged?.()
    return { success: true, name, fileName: this.deps.fs.basename(filePath) }
  }

  createNew(): { success: boolean; name?: string; fileName?: string; error?: string } {
    const taken = new Set([
      ...this.listAll().map((p) => p.file.name),
      ...this.listArchived().map((b) => b.name),
      ...(this.deps.listBoundBotNames?.() ?? [])
    ])
    let name = 'my-bot'
    for (let i = 2; taken.has(name); i++) name = `my-bot-${i}`
    return this.create(this.newBotTemplate({ name }))
  }

  newBotTemplate(params: { name: string; description?: string; body?: string }): string {
    const body =
      params.body?.trim() ||
      [
        '## 我是谁',
        '',
        `你是 ${params.name}。（写下它的口吻、职责与纪律 —— 这段是人设，由你维护。）`,
        '',
        '## 我记得什么',
        '',
        '（这一段归它自己。它会把了解到的你的偏好按主题整理在这里，并随对话不断更新。）'
      ].join('\n')
    return serializeBotDefinitionFile({
      name: params.name,
      displayName: params.name,
      description: params.description?.trim() || `${params.name} —— 一句话说明这个 bot 管什么`,
      body
    })
  }

  delete(name: string): { success: boolean; error?: string } {
    const target = this.get(name)
    if (!target) return { success: false, error: `Bot "${name}" not found` }
    try {
      this.deps.fs.deleteFile(target.basePath)
    } catch (e) {
      this.deps.logger?.warn?.(`删除 bot "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.namesByPath.delete(target.basePath)
    this.clearDerivedCaches()
    this.deps.logger?.info?.(`已删除 bot "${name}" (${target.basePath})`)
    this.deps.onChanged?.()
    return { success: true }
  }

  private resolveUserFile(fileName: string): string | null {
    if (!/^[^/\\]+\.md$/i.test(fileName) || fileName.startsWith('.')) return null
    const filePath = this.deps.fs.join(this.userDir, fileName)
    return this.deps.fs.exists(filePath) ? filePath : null
  }

  deleteByFile(fileName: string): { success: boolean; error?: string } {
    const filePath = this.resolveUserFile(fileName)
    if (!filePath) return { success: false, error: `File "${fileName}" not found` }
    try {
      this.deps.fs.deleteFile(filePath)
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.namesByPath.delete(filePath)
    this.clearDerivedCaches()
    this.deps.onChanged?.()
    return { success: true }
  }

  listArchived(): ArchivedBot[] {
    const dir = this.archivedDir
    if (!this.deps.fs.exists(dir)) return []
    let names: string[]
    try {
      names = this.deps.fs
        .listFiles(dir)
        .filter((name) => !name.startsWith('.') && name.toLowerCase().endsWith('.md'))
    } catch (e) {
      this.deps.logger?.warn?.(`扫描归档目录 ${dir} 失败:`, e)
      return []
    }
    return names.map((fileName) => {
      let parsed: ParsedBotFile | null = null
      try {
        const raw = this.deps.fs.readText(this.deps.fs.join(dir, fileName))
        if (raw !== null) parsed = parseBotDefinitionFile(raw, fileName.slice(0, -3))
      } catch {
        parsed = null
      }
      const name = parsed?.name ?? fileName.slice(0, -3)
      return {
        name,
        displayName: parsed?.displayName ?? name,
        description: parsed?.description ?? '',
        fileName
      }
    })
  }

  archive(name: string): { success: boolean; error?: string } {
    const target = this.get(name)
    if (!target) return { success: false, error: `Bot "${name}" not found` }
    const fileName = this.deps.fs.basename(target.basePath)
    const dest = this.deps.fs.join(this.archivedDir, fileName)
    if (this.deps.fs.exists(dest)) {
      return { success: false, error: `An archived bot file "${fileName}" already exists` }
    }
    try {
      this.deps.fs.moveFile(target.basePath, dest)
    } catch (e) {
      this.deps.logger?.warn?.(`归档 bot "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.namesByPath.delete(target.basePath)
    this.clearDerivedCaches()
    this.deps.logger?.info?.(`已归档 bot "${name}" → ${dest}`)
    this.deps.onChanged?.()
    return { success: true }
  }

  restore(fileName: string): { success: boolean; error?: string } {
    const src = this.resolveArchivedFile(fileName)
    if (!src) return { success: false, error: `Archived file "${fileName}" not found` }
    const dest = this.deps.fs.join(this.userDir, fileName)
    if (this.deps.fs.exists(dest)) {
      return { success: false, error: `A bot file "${fileName}" already exists in the bots folder` }
    }
    const name = this.listArchived().find((b) => b.fileName === fileName)?.name
    if (name && this.get(name)) {
      return { success: false, error: `A bot named "${name}" is already in use` }
    }
    try {
      this.deps.fs.moveFile(src, dest)
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.clearDerivedCaches()
    this.deps.onChanged?.()
    return { success: true }
  }

  deleteArchivedFile(fileName: string): { success: boolean; name?: string; error?: string } {
    const filePath = this.resolveArchivedFile(fileName)
    if (!filePath) return { success: false, error: `Archived file "${fileName}" not found` }
    const name = this.listArchived().find((b) => b.fileName === fileName)?.name
    try {
      this.deps.fs.deleteFile(filePath)
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.onChanged?.()
    return { success: true, name }
  }

  private resolveArchivedFile(fileName: string): string | null {
    if (!/^[^/\\]+\.md$/i.test(fileName) || fileName.startsWith('.')) return null
    const filePath = this.deps.fs.join(this.archivedDir, fileName)
    return this.deps.fs.exists(filePath) ? filePath : null
  }
}
