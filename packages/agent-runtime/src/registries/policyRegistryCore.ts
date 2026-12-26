/**
 * `PolicyRegistryCore` —— 安全策略注册表业务核心（桌面与 iOS 单一真源）。
 *
 * 负责用户策略目录扫描与统一缓存、内置策略按语言回退读取、同名裁决（`resolvePolicyFiles`）、
 * 设置页列表与非法文件、原文读取与「创建覆盖副本」（剥除 `shuvix-builtin` + `ensureObjectId`）、
 * 新建与删除。
 */
import { removeBuiltinMarkerLine } from '@shuvix/chat-protocol/mdMeta'
import { isKnownDisableableBuiltin } from '../mdMetaRules'
import { ensureObjectId } from '../mdObjectId'
import { registryFileBase } from '../registryShadowing'
import { resolvePolicyFiles } from '../security/assemble'
import { buildBuiltinPolicies } from '../security/builtinPolicies'
import { parsePolicyDefinitionFile } from '../security/policyFile'
import type { ParsedPolicyFile, UserPolicyFile } from '../security/types'
import { builtinMdFileNames } from '../subagent/builtinAgents/spec'
import type { RegistryFsPort } from './fsPort'

/** 判定路径上两次目录签名核对之间至少隔多久（毫秒） */
export const POLICY_CHECK_INTERVAL_MS = 1000

export interface PolicyListItem extends ParsedPolicyFile {
  source: 'builtin' | 'user'
  basePath: string
  overridden?: boolean
  overriddenBy?: string
  disableable?: boolean
  disabled?: boolean
}

export interface InvalidPolicyFile {
  fileName: string
  error: string
}

interface PolicyScan {
  valid: Array<{ policy: ParsedPolicyFile; fileName: string }>
  invalid: InvalidPolicyFile[]
}

interface PolicyScanCache {
  dir: string
  signature: string
  scan: PolicyScan
  userPolicies: UserPolicyFile[]
}

export interface PolicyRegistryCoreDeps {
  fs: RegistryFsPort
  getUserDir: () => string
  getLanguage: () => string
  readBuiltinPolicyMd: (fileName: string) => string | null
  /** 可选：判断内置策略文件名是否存在（缺省走 `readBuiltinPolicyMd(fileName) !== null`） */
  builtinPolicyFileExists?: (fileName: string) => boolean
  /** 可选：内置策略的展示路径 */
  builtinMdPath?: (fileName: string) => string
  /** 可选：停用开关读口 */
  isDisabledByObjectId?: (objectId: string) => boolean
  /** 变更通知（新建、删除、以及缓存核对到外部改动时触发） */
  onChanged?: () => void
  logger?: {
    info?: (msg: string) => void
    warn?: (msg: string, err?: unknown) => void
  }
}

function comparePolicyRows(a: PolicyListItem, b: PolicyListItem): number {
  return (
    a.name.localeCompare(b.name) ||
    Number(!!a.overridden) - Number(!!b.overridden) ||
    Number(a.source === 'user') - Number(b.source === 'user') ||
    a.basePath.localeCompare(b.basePath)
  )
}

export class PolicyRegistryCore {
  private cache: PolicyScanCache | null = null
  private dirty = true
  private lastCheckAt = 0
  private checkIntervalMs = POLICY_CHECK_INTERVAL_MS
  private now: () => number = Date.now

  constructor(private readonly deps: PolicyRegistryCoreDeps) {}

  /** 单测用：判定路径的核对间隔与时钟 */
  configureCache(opts: { checkIntervalMs?: number; now?: () => number }): void {
    if (opts.checkIntervalMs !== undefined) this.checkIntervalMs = opts.checkIntervalMs
    if (opts.now) this.now = opts.now
  }

  /** 标脏：应用内写了策略目录，下一次读必然重扫 */
  invalidate(): void {
    this.dirty = true
  }

  /** 核一次目录签名（不节流）：变了就重扫并广播变更 */
  refresh(): boolean {
    const before = this.cache
    const after = this.scanned('fresh')
    return before !== null && after !== before
  }

  private directorySignature(dir: string): string {
    if (!this.deps.fs.exists(dir)) return ''
    let names: string[]
    try {
      names = this.deps.fs
        .listFiles(dir)
        .filter((name) => !name.startsWith('.') && name.toLowerCase().endsWith('.md'))
    } catch {
      return '?'
    }
    if (this.deps.fs.fingerprint) {
      return this.deps.fs.fingerprint(dir, names, { includeCtime: true })
    }
    return names
      .map((name) => {
        const text = this.deps.fs.readText(this.deps.fs.join(dir, name))
        return `${name}\0${text === null ? '?' : text}`
      })
      .join('\n')
  }

  private scanned(mode: 'fresh' | 'throttled'): PolicyScanCache {
    const dir = this.deps.getUserDir()
    const now = this.now()
    const cached = this.cache
    if (cached === null || this.dirty || cached.dir !== dir) {
      this.dirty = false
      this.lastCheckAt = now
      return this.rescan(dir, this.directorySignature(dir))
    }
    if (mode === 'throttled' && now - this.lastCheckAt < this.checkIntervalMs) return cached
    this.lastCheckAt = now
    const signature = this.directorySignature(dir)
    if (signature === cached.signature) return cached
    const next = this.rescan(dir, signature)
    this.deps.onChanged?.()
    return next
  }

  private rescan(dir: string, signature: string): PolicyScanCache {
    const scan = this.scanDir()
    this.cache = {
      dir,
      signature,
      scan,
      userPolicies: scan.valid.map(({ policy, fileName }) => ({ ...policy, fileName }))
    }
    return this.cache
  }

  isDisabled(policy: ParsedPolicyFile): boolean {
    return !!policy.objectId && !!this.deps.isDisabledByObjectId?.(policy.objectId)
  }

  /** 评估侧的用户策略来源（全部可解析的用户文件，非法文件不进运行时） */
  getUserPolicies(): UserPolicyFile[] {
    return this.scanned('throttled').userPolicies
  }

  private scanDir(): PolicyScan {
    const dir = this.deps.getUserDir()
    if (!this.deps.fs.exists(dir)) return { valid: [], invalid: [] }

    let names: string[]
    try {
      names = this.deps.fs.listFiles(dir)
    } catch (e) {
      this.deps.logger?.warn?.(`扫描策略目录 ${dir} 失败:`, e)
      return { valid: [], invalid: [] }
    }

    const valid: Array<{ policy: ParsedPolicyFile; fileName: string }> = []
    const invalid: InvalidPolicyFile[] = []
    for (const fileName of names) {
      if (fileName.startsWith('.')) continue
      if (!fileName.toLowerCase().endsWith('.md')) continue
      const defaultName = fileName.slice(0, -3)
      if (!defaultName) continue
      const filePath = this.deps.fs.join(dir, fileName)
      let raw: string | null
      try {
        raw = this.deps.fs.readText(filePath)
      } catch (e) {
        this.deps.logger?.warn?.(`读取策略 "${defaultName}" 失败:`, e)
        invalid.push({ fileName, error: e instanceof Error ? e.message : String(e) })
        continue
      }
      if (raw === null) continue
      const reasons: string[] = []
      const policy = parsePolicyDefinitionFile(raw, defaultName, (msg) => {
        reasons.push(msg)
        this.deps.logger?.warn?.(msg)
      })
      if (!policy) {
        this.deps.logger?.warn?.(
          `策略 "${defaultName}": frontmatter 非法，已跳过（不遮蔽内置同名策略）`
        )
        invalid.push({ fileName, error: reasons.join('\n') || 'Invalid policy file' })
        continue
      }
      valid.push({ policy, fileName })
    }
    return { valid, invalid }
  }

  readBuiltinPolicyMd(fileName: string): string | null {
    return this.deps.readBuiltinPolicyMd(fileName)
  }

  builtinSourceFile(name: string): string | null {
    const exists =
      this.deps.builtinPolicyFileExists ??
      ((fileName: string) => this.deps.readBuiltinPolicyMd(fileName) !== null)
    for (const fileName of builtinMdFileNames(name, this.deps.getLanguage())) {
      if (exists(fileName)) return fileName
    }
    return null
  }

  private resolve(): Array<ReturnType<typeof resolvePolicyFiles>[number] & { basePath: string }> {
    const dir = this.deps.getUserDir()
    return resolvePolicyFiles(
      buildBuiltinPolicies({
        language: this.deps.getLanguage(),
        readMd: (fileName) => this.deps.readBuiltinPolicyMd(fileName)
      }),
      this.scanned('fresh').userPolicies
    ).map((entry) => {
      const builtinFile =
        entry.sourceKind === 'builtin' ? this.builtinSourceFile(entry.policy.name) : null
      const builtinPath = builtinFile
        ? this.deps.builtinMdPath
          ? this.deps.builtinMdPath(builtinFile)
          : builtinFile
        : ''
      return {
        ...entry,
        basePath:
          entry.sourceKind === 'user' && entry.fileName
            ? this.deps.fs.join(dir, entry.fileName)
            : builtinPath
      }
    })
  }

  private activeUserFile(name: string): { basePath: string } | undefined {
    return this.resolve().find(
      (entry) => entry.sourceKind === 'user' && !entry.shadowedBy && entry.policy.name === name
    )
  }

  listInvalid(): InvalidPolicyFile[] {
    return this.scanned('fresh').scan.invalid
  }

  listForSettings(): PolicyListItem[] {
    return this.resolve()
      .map(({ policy, sourceKind, basePath, shadowedBy }): PolicyListItem => {
        const { fileName: _fileName, ...fields } = policy as UserPolicyFile
        return {
          ...fields,
          source: sourceKind,
          basePath,
          ...(policy.objectId && isKnownDisableableBuiltin(policy.objectId, 'policy')
            ? { disableable: true }
            : {}),
          ...(this.isDisabled(policy) ? { disabled: true } : {}),
          ...(shadowedBy
            ? {
                overridden: true,
                ...(shadowedBy.fileName ? { overriddenBy: shadowedBy.fileName } : {})
              }
            : {})
        }
      })
      .sort(comparePolicyRows)
  }

  getSource(name: string, source: 'builtin' | 'user'): { text: string } | { error: string } {
    if (source === 'user') {
      const target = this.activeUserFile(name)
      if (!target) return { error: `Policy "${name}" not found` }
      try {
        const text = this.deps.fs.readText(target.basePath)
        if (text === null) return { error: `Policy "${name}" not found` }
        return { text }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }
    const fileName = this.builtinSourceFile(name)
    if (!fileName) return { error: `Builtin policy "${name}" not found` }
    try {
      const text = this.deps.readBuiltinPolicyMd(fileName)
      if (text === null) return { error: `Builtin policy "${name}" not found` }
      return { text }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }

  private parseForWrite(
    text: string,
    defaultName: string
  ): { policy: ParsedPolicyFile } | { error: string } {
    const messages: string[] = []
    const policy = parsePolicyDefinitionFile(text, defaultName, (msg) => messages.push(msg))
    if (!policy) return { error: messages.join('\n') || 'Invalid policy file' }
    return { policy }
  }

  /** 新建用户策略文件（「新建」与「创建覆盖副本」共用） */
  createPolicy(text: string): { success: boolean; name?: string; error?: string } {
    const parsed = this.parseForWrite(text, 'policy')
    if ('error' in parsed) return { success: false, error: parsed.error }
    const name = parsed.policy.name
    const content = ensureObjectId(removeBuiltinMarkerLine(text), (t) =>
      parsePolicyDefinitionFile(t, 'policy')
    )

    if (this.scanned('fresh').scan.valid.some((u) => u.policy.name === name)) {
      return { success: false, error: `Policy "${name}" already exists` }
    }

    const safeBase = registryFileBase(name) || 'policy'
    const dir = this.deps.getUserDir()
    let filePath = this.deps.fs.join(dir, `${safeBase}.md`)
    for (let i = 1; this.deps.fs.exists(filePath); i++) {
      filePath = this.deps.fs.join(dir, `${safeBase}-${i}.md`)
    }

    try {
      this.deps.fs.writeText(filePath, content)
    } catch (e) {
      this.deps.logger?.warn?.(`新建策略 "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.invalidate()
    this.deps.onChanged?.()
    return { success: true, name }
  }

  private resolveUserFile(fileName: string): string | null {
    if (!/^[^/\\]+\.md$/i.test(fileName) || fileName.startsWith('.')) return null
    const filePath = this.deps.fs.join(this.deps.getUserDir(), fileName)
    return this.deps.fs.exists(filePath) ? filePath : null
  }

  deleteByFile(fileName: string): { success: boolean; error?: string } {
    const filePath = this.resolveUserFile(fileName)
    if (!filePath) return { success: false, error: `Policy file "${fileName}" not found` }
    try {
      this.deps.fs.deleteFile(filePath)
    } catch (e) {
      this.deps.logger?.warn?.(`删除策略文件 "${fileName}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.logger?.info?.(`已删除策略文件 "${fileName}"`)
    this.invalidate()
    this.deps.onChanged?.()
    return { success: true }
  }

  deletePolicy(name: string): { success: boolean; error?: string } {
    const target = this.activeUserFile(name)
    if (!target) return { success: false, error: `Policy "${name}" not found` }
    try {
      this.deps.fs.deleteFile(target.basePath)
    } catch (e) {
      this.deps.logger?.warn?.(`删除策略 "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.deps.logger?.info?.(`已删除策略 "${name}" (${target.basePath})`)
    this.invalidate()
    this.deps.onChanged?.()
    return { success: true }
  }
}
