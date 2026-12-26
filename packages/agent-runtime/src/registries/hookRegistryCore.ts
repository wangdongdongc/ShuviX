/**
 * `HookRegistryCore` —— Hook 注册表业务核心（桌面与 iOS 单一真源）。
 *
 * 负责用户 hook 目录扫描（带指纹缓存）、内置 hook 按语言回退读取、同名裁决（`resolveShadowing`）、
 * 引擎生效集（`listForEngine`）、设置页列表与非法文件、原文读取与「创建覆盖副本」、新建与删除。
 */
import { removeBuiltinMarkerLine } from '@shuvix/chat-protocol/mdMeta'
import { buildBuiltinHooks } from '../hook/builtinHooks'
import { parseHookDefinitionFile, type ParsedHookFile } from '../hook/hookFile'
import type { HookRegistryEntry } from '../hook/hookRunner'
import { isKnownDisableableBuiltin } from '../mdMetaRules'
import { ensureObjectId } from '../mdObjectId'
import { registryFileBase, resolveShadowing, type ShadowResolved } from '../registryShadowing'
import { builtinMdFileNames } from '../subagent/builtinAgents/spec'
import type { RegistryFsPort } from './fsPort'

export interface HookListItem {
  name: string
  displayName: string
  description: string
  agent: string
  triggers: string[]
  source: 'builtin' | 'user'
  basePath: string
  overridden?: boolean
  overriddenBy?: string
  objectId?: string
  disableable?: boolean
  disabled?: boolean
}

export interface InvalidHookFile {
  fileName: string
  error: string
}

interface HookScanResult {
  valid: Array<{ file: ParsedHookFile; basePath: string }>
  invalid: InvalidHookFile[]
}

export interface HookRegistryCoreDeps {
  fs: RegistryFsPort
  getUserDir: () => string
  getLanguage: () => string
  readBuiltinHookMd: (fileName: string) => string | null
  builtinHookFileExists?: (fileName: string) => boolean
  builtinMdPath?: (fileName: string) => string
  isDisabledByObjectId?: (objectId: string) => boolean
  onChanged?: () => void
  logger?: {
    info?: (msg: string) => void
    warn?: (msg: string, err?: unknown) => void
  }
}

export class HookRegistryCore {
  private scanCache: { fingerprint: string; result: HookScanResult } | null = null

  constructor(private readonly deps: HookRegistryCoreDeps) {}

  invalidateScan(): void {
    this.scanCache = null
  }

  private isDisabled(file: ParsedHookFile): boolean {
    return !!file.objectId && !!this.deps.isDisabledByObjectId?.(file.objectId)
  }

  private scanDir(): HookScanResult {
    const userDir = this.deps.getUserDir()
    if (!this.deps.fs.exists(userDir)) return { valid: [], invalid: [] }

    let names: string[]
    try {
      names = this.deps.fs
        .listFiles(userDir)
        .filter((name) => !name.startsWith('.') && name.toLowerCase().endsWith('.md'))
    } catch (e) {
      this.deps.logger?.warn?.(`扫描目录 ${userDir} 失败:`, e)
      return { valid: [], invalid: [] }
    }

    const fingerprint = this.deps.fs.fingerprint
      ? this.deps.fs.fingerprint(userDir, names, { includeCtime: false })
      : null
    if (fingerprint !== null && this.scanCache?.fingerprint === fingerprint) {
      return this.scanCache.result
    }

    const valid: Array<{ file: ParsedHookFile; basePath: string }> = []
    const invalid: InvalidHookFile[] = []
    for (const fileName of names) {
      const filePath = this.deps.fs.join(userDir, fileName)
      let raw: string | null
      try {
        raw = this.deps.fs.readText(filePath)
      } catch (e) {
        this.deps.logger?.warn?.(`加载 hook "${fileName}" 失败:`, e)
        invalid.push({ fileName, error: e instanceof Error ? e.message : String(e) })
        continue
      }
      if (raw === null) continue
      const reasons: string[] = []
      const parsed = parseHookDefinitionFile(raw, fileName.slice(0, -3), (msg) => {
        reasons.push(msg)
        this.deps.logger?.warn?.(msg)
      })
      if (!parsed) {
        invalid.push({ fileName, error: reasons.join('\n') || 'Invalid hook file' })
        continue
      }
      valid.push({ file: parsed, basePath: filePath })
    }
    const result: HookScanResult = { valid, invalid }
    if (fingerprint !== null) this.scanCache = { fingerprint, result }
    return result
  }

  readBuiltinHookMd(fileName: string): string | null {
    return this.deps.readBuiltinHookMd(fileName)
  }

  builtinSourceFile(name: string): string | null {
    const exists =
      this.deps.builtinHookFileExists ??
      ((fileName: string) => this.deps.readBuiltinHookMd(fileName) !== null)
    for (const fileName of builtinMdFileNames(name, this.deps.getLanguage())) {
      if (exists(fileName)) return fileName
    }
    return null
  }

  private resolveHooks(): ShadowResolved<{ file: ParsedHookFile; basePath: string }>[] {
    return resolveShadowing([
      ...buildBuiltinHooks({
        language: this.deps.getLanguage(),
        readMd: (fileName) => this.deps.readBuiltinHookMd(fileName)
      }).map((file) => {
        const builtinFile = this.builtinSourceFile(file.name)
        const basePath = builtinFile
          ? this.deps.builtinMdPath
            ? this.deps.builtinMdPath(builtinFile)
            : builtinFile
          : ''
        return {
          name: file.name,
          source: 'builtin' as const,
          value: { file, basePath }
        }
      }),
      ...this.scanDir().valid.map((user) => ({
        name: user.file.name,
        source: 'user' as const,
        fileName: this.deps.fs.basename(user.basePath),
        value: user
      }))
    ])
  }

  private activeUserFile(name: string): { file: ParsedHookFile; basePath: string } | undefined {
    return this.resolveHooks().find(
      (entry) => entry.source === 'user' && !entry.shadowedBy && entry.name === name
    )?.value
  }

  /** 生效集（同名裁决之后，过滤停用项） */
  listForEngine(): HookRegistryEntry[] {
    return this.resolveHooks()
      .filter((entry) => !entry.shadowedBy && !this.isDisabled(entry.value.file))
      .map((entry) => ({ file: entry.value.file, source: entry.source }))
  }

  listForSettings(): HookListItem[] {
    return this.resolveHooks()
      .map(
        (entry): HookListItem => ({
          ...this.toListItem(entry.value.file, entry.source, entry.value.basePath),
          ...(entry.shadowedBy
            ? {
                overridden: true,
                ...(entry.shadowedBy.fileName ? { overriddenBy: entry.shadowedBy.fileName } : {})
              }
            : {})
        })
      )
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) ||
          Number(!!a.overridden) - Number(!!b.overridden) ||
          Number(a.source === 'user') - Number(b.source === 'user') ||
          a.basePath.localeCompare(b.basePath)
      )
  }

  private toListItem(
    file: ParsedHookFile,
    source: 'builtin' | 'user',
    basePath: string
  ): HookListItem {
    return {
      name: file.name,
      displayName: file.displayName,
      description: file.description,
      agent: file.agent,
      triggers: file.bindings.map((b) => b.trigger),
      source,
      basePath,
      ...(file.objectId ? { objectId: file.objectId } : {}),
      ...(file.objectId && isKnownDisableableBuiltin(file.objectId, 'hook')
        ? { disableable: true }
        : {}),
      ...(this.isDisabled(file) ? { disabled: true } : {})
    }
  }

  listInvalid(): InvalidHookFile[] {
    return this.scanDir().invalid
  }

  getSource(name: string, source: 'builtin' | 'user'): { text: string } | { error: string } {
    if (source === 'user') {
      const target = this.activeUserFile(name)
      if (!target) return { error: `Hook "${name}" not found` }
      try {
        const text = this.deps.fs.readText(target.basePath)
        if (text === null) return { error: `Hook "${name}" not found` }
        return { text }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }
    const fileName = this.builtinSourceFile(name)
    if (!fileName) return { error: `Builtin hook "${name}" not found` }
    try {
      const text = this.deps.readBuiltinHookMd(fileName)
      if (text === null) return { error: `Builtin hook "${name}" not found` }
      return { text }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }

  private parseForWrite(
    text: string,
    defaultName: string
  ): { file: ParsedHookFile } | { error: string } {
    const messages: string[] = []
    const file = parseHookDefinitionFile(text, defaultName, (msg) => messages.push(msg))
    if (!file) return { error: messages.join('\n') || 'Invalid hook file' }
    return { file }
  }

  /** 新建用户 hook（「新建」与「创建覆盖副本」共用） */
  create(text: string): { success: boolean; name?: string; error?: string } {
    const parsed = this.parseForWrite(text, 'hook')
    if ('error' in parsed) return { success: false, error: parsed.error }
    const name = parsed.file.name
    const content = ensureObjectId(removeBuiltinMarkerLine(text), (t) =>
      parseHookDefinitionFile(t, 'hook')
    )
    if (this.scanDir().valid.some((u) => u.file.name === name)) {
      return { success: false, error: `Hook "${name}" already exists` }
    }

    const userDir = this.deps.getUserDir()
    const safeBase = registryFileBase(name) || 'hook'
    let filePath = this.deps.fs.join(userDir, `${safeBase}.md`)
    for (let i = 1; this.deps.fs.exists(filePath); i++) {
      filePath = this.deps.fs.join(userDir, `${safeBase}-${i}.md`)
    }
    try {
      this.deps.fs.writeText(filePath, content)
      this.invalidateScan()
    } catch (e) {
      this.deps.logger?.warn?.(`新建 hook "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.onChanged?.()
    return { success: true, name }
  }

  delete(name: string): { success: boolean; error?: string } {
    const target = this.activeUserFile(name)
    if (!target) return { success: false, error: `Hook "${name}" not found` }
    try {
      this.deps.fs.deleteFile(target.basePath)
      this.invalidateScan()
    } catch (e) {
      this.deps.logger?.warn?.(`删除 hook "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.logger?.info?.(`已删除 hook "${name}" (${target.basePath})`)
    this.deps.onChanged?.()
    return { success: true }
  }

  private resolveUserFile(fileName: string): string | null {
    if (!/^[^/\\]+\.md$/i.test(fileName) || fileName.startsWith('.')) return null
    const filePath = this.deps.fs.join(this.deps.getUserDir(), fileName)
    return this.deps.fs.exists(filePath) ? filePath : null
  }

  deleteByFile(fileName: string): { success: boolean; error?: string } {
    const filePath = this.resolveUserFile(fileName)
    if (!filePath) return { success: false, error: `Hook file "${fileName}" not found` }
    try {
      this.deps.fs.deleteFile(filePath)
      this.invalidateScan()
    } catch (e) {
      this.deps.logger?.warn?.(`删除 hook 文件 "${fileName}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.logger?.info?.(`已删除 hook 文件 "${fileName}"`)
    this.deps.onChanged?.()
    return { success: true }
  }
}
