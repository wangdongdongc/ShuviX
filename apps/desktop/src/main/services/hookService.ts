/**
 * HookService —— hook 注册表 + runner 装配 + 埋点门面（桌面宿主层）。
 *
 * 设计见 docs/hook-design.md。分工：
 *  - 注册表：内置（@shuvix/agent-runtime buildBuiltinHooks，随语言现算；md 随包发布到
 *    `Resources/builtin-hooks/`、运行时经 readBuiltinHookMd 现读 —— 与 agent/policy 同机制）+ 用户
 *    `~/.shuvix/hooks/<name>.md`（目录扫描，同名覆盖内置 —— 与 agentService 同口径）；
 *  - **纯 md 驱动**：自定义 hook 文件存在且校验通过即生效；内置 hook（及沿用内置 id 的覆盖副本）支持经 md 元数据停用；
 *  - `hookTriggers.fire(id, payload)`：业务埋点的唯一入口 —— **业务侧只声明
 *    「我在哪、上下文里有什么」**（payload 类型由 TriggerPayloadMap 收窄），订阅与
 *    否与它无关；runner 未初始化（启动早期）时静默丢弃。
 *
 * 没有 run journal：一次 run 就是一次派发，派生 agent 在归属会话的面板里可见，起止与跳过
 * 原因进主进程日志（`hook "<name>" run=… start/ok/failed`、`skipped …: busy | unknown-agent | no-model |
 * interrupted`）。hook 的模型锁优先（`hookRunModel`，PIN-06）；被中断的会话上从不派发（PIN-07）。
 *
 * runner 在 init() 里装配（main/index.ts 调用）而非模块顶层 —— 依赖 agentManager /
 * agentService / sessionService 的运行时状态，顶层装配会踩 ESM 初始化环。
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  mkdirSync,
  statSync,
  writeFileSync,
  unlinkSync
} from 'fs'
import { basename, join } from 'path'
import { shell } from 'electron'
import i18next from 'i18next'
import {
  buildBuiltinHooks,
  builtinMdFileNames,
  createHookRunner,
  parseHookDefinitionFile,
  resolveHookRunModel,
  registryFileBase,
  resolveShadowing,
  toInProcessAgentType,
  type DecideTriggerId,
  type HookDecideOptions,
  type HookDecision,
  type HookRunModel,
  type HookRegistryEntry,
  type HookRunner,
  type SessionObserveTriggerId,
  type ParsedHookFile,
  type ShadowResolved,
  type TriggerPayloadMap,
  type TriggerResultMap
} from '@shuvix/agent-runtime'
import { getBuiltinHooksDir, getDefaultHooksDir } from '../utils/paths'
import { appEventBus } from '../utils/appEventBus'
import { removeBuiltinMarkerLine } from '@shuvix/chat-protocol/mdMeta'
import { ensureObjectId } from '../utils/mdObjectId'
import { isKnownDisableableBuiltin } from '../utils/builtinDisable'
import { agentManager } from '../agents/AgentManager'
import { agentService } from './agentService'
import { getModelRegistry, providerCredentialPort } from './models'
import { getSessionHost } from './sessionHost'
import { sessionService } from './sessionService'
import { createLogger } from '../logger'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'

const log = createLogger('Hook')

/**
 * 设置页列表项 —— 正文（任务文本）不外传：列表只需要「是什么、派谁、什么时候跑」，
 * 编辑走它的笔记本会话，内置查看走 getSource（与 agent/policy 设置页同形）。
 */
export interface HookListItem {
  name: string
  displayName: string
  description: string
  /** 派发的 agent 名 */
  agent: string
  /** 绑定的埋点 id 列表（列表行的副标题） */
  triggers: string[]
  source: 'builtin' | 'user'
  /** 文件路径：用户文件在 ~/.shuvix/hooks；内置是它当前语言那一版的随包文件 */
  basePath: string
  /**
   * 被同名遮蔽、当前不生效：被用户文件压过的内置，或同名用户文件里没胜出的那几份（仅展示）
   */
  overridden?: boolean
  /** 压过它的那份用户文件的文件名 */
  overriddenBy?: string
  /** 对象 id（`shuvix-id`；内置为 `hook:builtin:<name>`） */
  objectId?: string
  /** 这一行有禁用开关（持有一个确有其物的内置 hook id：内置本身，或沿用了它的覆盖副本） */
  disableable?: boolean
  /** 被用户停用（内置 hook 的停用开关；沿用内置 id 的覆盖副本一并算）—— 不触发 */
  disabled?: boolean
}

/**
 * 无法解析的用户 hook 文件。身份是文件名 —— 它解析不出 name，删除走 deleteByFile
 * （同 policyService.InvalidPolicyFile）。
 */
export interface InvalidHookFile {
  fileName: string
  /** 人读原因：解析器的拒绝原因 */
  error: string
}

interface ScanResult {
  valid: Array<{ file: ParsedHookFile; basePath: string }>
  invalid: InvalidHookFile[]
}

class HookService {
  private readonly userDir = getDefaultHooksDir()
  private runner: HookRunner | null = null
  /**
   * 停用开关的读口（ShuviX 扩展元数据，按对象 id 认）。由主进程入口注入（setDisabledReader，读 services/mdMeta
   * 的内存快照）—— 本服务不直接依赖数据库：单测里没有库，没注入 = 都不停用。
   */
  private disabledReader: ((objectId: string) => boolean) | null = null

  /** 注入停用开关的读口（主进程启动时调一次；null = 撤掉） */
  setDisabledReader(reader: ((objectId: string) => boolean) | null): void {
    this.disabledReader = reader
  }

  /** 这份 hook 被停用了吗（内置 hook 的停用开关；沿用内置 id 的覆盖副本一并算） */
  private isDisabled(file: ParsedHookFile): boolean {
    return !!file.objectId && !!this.disabledReader?.(file.objectId)
  }

  /**
   * 目录扫描缓存 —— 键是「每份文件的 inode+mtime+size」的指纹。
   *
   * runner 每次 fire 都现算注册表（这是「文件改动即时生效」的实现方式），而现算
   * 意味着 readdir + 逐份 readFile + YAML parse，而触发点落在每个会话的每一轮上。
   * 缓存按指纹失效，所以承诺不变：外部编辑器改文件 mtime 就变，下一次调用照常重扫。
   */
  private scanCache: { fingerprint: string; result: ScanResult } | null = null

  /**
   * 本进程自己的写路径显式失效。指纹已经能兜住外部编辑器，但**同一秒内、同样大小**的
   * 覆写在秒级精度的文件系统上骗得过它 —— 而「点保存后立刻生效」正是本进程最常见的动作。
   */
  private invalidateScan(): void {
    this.scanCache = null
  }

  /** main 启动时装配 runner（此前的 fire 静默丢弃 —— 启动早期没有值得触发的业务事件） */
  init(): void {
    if (this.runner) return
    this.runner = createHookRunner({
      manager: agentManager,
      listHooks: () => this.listForEngine(),
      resolveAgentProfile: (name) => {
        const profile = agentService.getProfile(name)
        return profile ? toInProcessAgentType(profile) : null
      },
      // 基准模型锁优先（Q-P2-18）；被派发 agent 的 shuvix-model 声明优先于它 —— hook 自己不参与选模型
      resolveRunModel: ({ sessionId }) => hookRunModel(sessionId),
      // 被中断的会话：派发的第一次提交就会把被中断的工作续上（PIN-07）—— 只看打开着的（关着的没有调度器）
      isInterrupted: ({ sessionId }) => getSessionHost().get(sessionId)?.isInterrupted() === true,
      env: { host: 'desktop', platform: process.platform },
      logger: { info: (m) => log.info(m), warn: (m) => log.warn(m), error: (m) => log.error(m) }
    })
    log.info('hook runner ready')
  }

  /** 观察型埋点入口（绝不抛出）。runner 未就绪时静默丢弃。 */
  fire<K extends SessionObserveTriggerId>(id: K, payload: TriggerPayloadMap[K]): void {
    this.runner?.fire(id, payload)
  }

  /**
   * 判定型埋点入口（绝不 reject）：命中的 hook 给出的最严结论，没有则 null。runner 未就绪时
   * 返回 null —— 调用方照旧问人。
   */
  decide<K extends DecideTriggerId>(
    id: K,
    payload: TriggerPayloadMap[K],
    opts?: HookDecideOptions
  ): Promise<HookDecision<TriggerResultMap[K]> | null> {
    return this.runner ? this.runner.decide(id, payload, opts) : Promise.resolve(null)
  }

  /**
   * 绑在某个判定型埋点上的 hook 派发的 agent 名（生效集）。询问点审查的防递归读它：这些 agent 自己
   * 要权限时不再交给审查，只问人。
   */
  agentsBoundTo(trigger: DecideTriggerId): Set<string> {
    const names = new Set<string>()
    for (const entry of this.listForEngine()) {
      if (entry.file.bindings.some((b) => b.trigger === trigger)) names.add(entry.file.agent)
    }
    return names
  }

  /** 中止某会话名下的全部 run；runner 未就绪返回 0 */
  abortSessionRuns(sessionId: string): number {
    return this.runner?.abortSession(sessionId) ?? 0
  }

  // ─── 注册表 ──────────────────────────────────

  /**
   * 用户目录扫描，分出可解析与不可解析两拨（同 policyService.scanDir 口径）。
   *
   * 非法文件**不进运行时**（不触发、不遮蔽内置），但必须被设置页看见：用外部编辑器
   * 写坏一份 hook 后，它既不生效也不出现在任何界面里 —— 用户无从发现更无从修复。
   * invalid 一路带着人读原因回到 UI。
   */
  private scanDir(): ScanResult {
    if (!existsSync(this.userDir)) return { valid: [], invalid: [] }
    let names: string[]
    try {
      names = readdirSync(this.userDir, { withFileTypes: true })
        .filter(
          (e) => e.isFile() && !e.name.startsWith('.') && e.name.toLowerCase().endsWith('.md')
        )
        .map((e) => e.name)
        .sort()
    } catch (e) {
      log.warn(`扫描目录 ${this.userDir} 失败:`, e)
      return { valid: [], invalid: [] }
    }

    // 指纹命中即复用上次的解析结果（见 scanCache 的注释）
    const fingerprint = this.fingerprint(names)
    if (this.scanCache?.fingerprint === fingerprint) return this.scanCache.result

    const valid: Array<{ file: ParsedHookFile; basePath: string }> = []
    const invalid: InvalidHookFile[] = []
    for (const fileName of names) {
      const filePath = join(this.userDir, fileName)
      let raw: string
      try {
        raw = readFileSync(filePath, 'utf-8')
      } catch (e) {
        log.warn(`加载 hook "${fileName}" 失败:`, e)
        invalid.push({ fileName, error: e instanceof Error ? e.message : String(e) })
        continue
      }
      const reasons: string[] = []
      const parsed = parseHookDefinitionFile(raw, fileName.slice(0, -3), (msg) => {
        reasons.push(msg)
        log.warn(msg)
      })
      if (!parsed) {
        invalid.push({ fileName, error: reasons.join('\n') || 'Invalid hook file' })
        continue
      }
      // 同名的几份都收下 —— 谁生效由 resolveHooks 统一裁决（被遮蔽的照常列进设置页）
      valid.push({ file: parsed, basePath: filePath })
    }
    const result: ScanResult = { valid, invalid }
    this.scanCache = { fingerprint, result }
    return result
  }

  /**
   * 目录指纹：文件名 + inode + mtimeMs + size。stat 失败的条目记为 `?`，天然不命中缓存。
   *
   * inode 那一段是给笔记本的：编辑 hook 就是它的笔记本会话在自动保存，走的是「临时文件 +
   * rename」的原子写 —— 每一笔都换一个 inode，所以秒级精度的文件系统上同一秒内的等长改写
   * 也骗不过指纹（原地覆写的外部编辑器保留 inode，那个缺口照旧）。
   */
  private fingerprint(names: string[]): string {
    return names
      .map((name) => {
        try {
          const st = statSync(join(this.userDir, name))
          return `${name}:${st.ino}:${st.mtimeMs}:${st.size}`
        } catch {
          return `${name}:?`
        }
      })
      .join('|')
  }

  /**
   * 内置（当前界面语言）+ 全部合法用户文件过一遍同名裁决（agent-runtime resolveShadowing）。
   * **runner 的注册表（listForEngine）与设置页列表都从这里取** —— 同一次裁决的两种投影，列表上标着
   * 生效的就是 fire 时真正会跑的那份。
   */
  private resolveHooks(): ShadowResolved<{ file: ParsedHookFile; basePath: string }>[] {
    return resolveShadowing([
      ...buildBuiltinHooks({
        language: i18next.language,
        readMd: (fileName) => this.readBuiltinHookMd(fileName)
      }).map((file) => ({
        name: file.name,
        source: 'builtin' as const,
        // 内置条目的 basePath 是它当前语言那一版的随包文件（与这次构建的语言回退同一条
        // 候选序）—— 侧栏点内置行开的只读笔记本按它认
        value: {
          file,
          basePath: join(getBuiltinHooksDir(), this.builtinSourceFile(file.name) ?? '')
        }
      })),
      ...this.scanDir().valid.map((user) => ({
        name: user.file.name,
        source: 'user' as const,
        fileName: basename(user.basePath),
        value: user
      }))
    ])
  }

  /**
   * 内置 hook md 的读取口 —— 随包发布的目录现读（与 policyService.readBuiltinPolicyMd 同一套）。
   * 读不到回 null，构建器按语言回退。
   */
  readBuiltinHookMd(fileName: string): string | null {
    try {
      return readFileSync(join(getBuiltinHooksDir(), fileName), 'utf-8')
    } catch {
      return null // 该语言没有这一版（或目录不在）—— 构建器按 en 回退
    }
  }

  /**
   * 某份内置 hook 当前语言那一版的文件名（`auto-title.zh.md`）—— 侧栏点内置行开只读笔记本
   * 要按它认。与构建时那次语言回退同一条候选序（精确语言 → 基础语言 → en），UI 不另挑。
   */
  builtinSourceFile(name: string): string | null {
    const dir = getBuiltinHooksDir()
    for (const fileName of builtinMdFileNames(name, i18next.language)) {
      if (existsSync(join(dir, fileName))) return fileName
    }
    return null
  }

  /** 生效的用户 hook 里叫这个名字的那份（按名寻址的读 / 删用；被遮蔽的几份只能按文件名删） */
  private activeUserFile(name: string): { file: ParsedHookFile; basePath: string } | undefined {
    return this.resolveHooks().find(
      (entry) => entry.source === 'user' && !entry.shadowedBy && entry.name === name
    )?.value
  }

  /**
   * 生效集（同名裁决之后，内置在前、用户在后）；runner 每次 fire 现算，文件改动即时生效。
   * 被停用的不在其中 —— 同名裁决照常（它仍然遮蔽同名的那几份），只是不触发；判定型的 auto-review
   * 停用后审批请求不经审查员、直接落到人手上
   */
  private listForEngine(): HookRegistryEntry[] {
    return this.resolveHooks()
      .filter((entry) => !entry.shadowedBy && !this.isDisabled(entry.value.file))
      .map((entry) => ({ file: entry.value.file, source: entry.source }))
  }

  // ─── 设置页 API（对标 policyService：全量列表 / md 原文 / 非法文件） ───

  /**
   * 设置页列表：同一次同名裁决的全部份数 —— 被遮蔽的（被用户文件压过的内置，或同名用户文件里没胜出
   * 的那几份）带 `overridden` 与 `overriddenBy`，只作展示。按名字排，同名里生效的在前。
   */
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

  /** ParsedHookFile → 前端列表项（正文不外传：列表不需要，编辑走笔记本） */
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

  /** 目录里无法解析的 hook 文件（设置页显示为可点开修复的告警项） */
  listInvalid(): InvalidHookFile[] {
    return this.scanDir().invalid
  }

  /**
   * 取 md 原文。两侧都是**盘上文件逐字原文**：用户文件读生效那份；内置读随包发布目录里
   * 当前语言那一版（与 builtinSourceFile / 构建的语言回退同一条候选序）—— 这就是
   * 「创建覆盖副本」的初值，副本与运行时读的那一份只差 `shuvix-builtin` 一行。
   */
  getSource(name: string, source: 'builtin' | 'user'): { text: string } | { error: string } {
    if (source === 'user') {
      const target = this.activeUserFile(name)
      if (!target) return { error: `Hook "${name}" not found` }
      try {
        return { text: readFileSync(target.basePath, 'utf-8') }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }
    const fileName = this.builtinSourceFile(name)
    if (!fileName) return { error: `Builtin hook "${name}" not found` }
    try {
      return { text: readFileSync(join(getBuiltinHooksDir(), fileName), 'utf-8') }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }

  /**
   * 写盘前校验。**非法一律拒绝**：一份存在但非法的 hook 会被扫描跳过（不触发也不遮蔽内置），
   * 与其让它躺在磁盘上假装生效，不如把原因交回 UI。
   */
  private parseForWrite(
    text: string,
    defaultName: string
  ): { file: ParsedHookFile } | { error: string } {
    const messages: string[] = []
    const file = parseHookDefinitionFile(text, defaultName, (msg) => messages.push(msg))
    if (!file) return { error: messages.join('\n') || 'Invalid hook file' }
    return { file }
  }

  /**
   * 新建用户 hook（「新建」与「创建覆盖副本」共用）；文件名由 name 净化派生。
   * 新文件一出生就带 `shuvix-id`：覆盖副本复制内置原文（只去掉 `shuvix-builtin` 一行），内置 id 跟着来；「新建」的模板补一个新的。
   */
  create(text: string): { success: boolean; name?: string; error?: string } {
    const parsed = this.parseForWrite(text, 'hook')
    if ('error' in parsed) return { success: false, error: parsed.error }
    const name = parsed.file.name
    // 副本是用户的文件，不留内置的自述标记
    const content = ensureObjectId(removeBuiltinMarkerLine(text), (t) =>
      parseHookDefinitionFile(t, 'hook')
    )
    if (this.scanDir().valid.some((u) => u.file.name === name)) {
      return { success: false, error: `Hook "${name}" already exists` }
    }

    // 文件名净化（与同名裁决认「文件名就是这个名字」同一套规则）；frontmatter name 才是标识
    const safeBase = registryFileBase(name) || 'hook'
    if (!existsSync(this.userDir)) mkdirSync(this.userDir, { recursive: true })
    let filePath = join(this.userDir, `${safeBase}.md`)
    for (let i = 1; existsSync(filePath); i++) {
      filePath = join(this.userDir, `${safeBase}-${i}.md`)
    }
    try {
      writeFileSync(filePath, content, 'utf-8')
      this.invalidateScan()
    } catch (e) {
      log.warn(`新建 hook "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    appEventBus.publish({ type: 'hook.changed' })
    return { success: true, name }
  }

  /** 删除生效的那份用户 hook（删掉覆盖副本后同名内置自动恢复；被遮蔽的几份按文件名删） */
  delete(name: string): { success: boolean; error?: string } {
    const target = this.activeUserFile(name)
    if (!target) return { success: false, error: `Hook "${name}" not found` }
    try {
      unlinkSync(target.basePath)
      this.invalidateScan()
    } catch (e) {
      log.warn(`删除 hook "${name}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    log.info(`已删除 hook "${name}" (${target.basePath})`)
    appEventBus.publish({ type: 'hook.changed' })
    return { success: true }
  }

  /**
   * 文件名白名单：仅接受 hook 目录下的单个 .md 文件名，杜绝路径穿越
   * （fileName 来自渲染进程，虽只由 listInvalid 的返回值填充，仍按不可信入参处理）。
   */
  private resolveUserFile(fileName: string): string | null {
    if (!/^[^/\\]+\.md$/i.test(fileName) || fileName.startsWith('.')) return null
    const filePath = join(this.userDir, fileName)
    return existsSync(filePath) ? filePath : null
  }

  /** 按文件名删除 —— 非法文件（它解析不出 name）、或同名里被遮蔽的那几份（按名删会删到生效的那份） */
  deleteByFile(fileName: string): { success: boolean; error?: string } {
    const filePath = this.resolveUserFile(fileName)
    if (!filePath) return { success: false, error: `Hook file "${fileName}" not found` }
    try {
      unlinkSync(filePath)
      this.invalidateScan()
    } catch (e) {
      log.warn(`删除 hook 文件 "${fileName}" 失败:`, e)
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
    log.info(`已删除 hook 文件 "${fileName}"`)
    appEventBus.publish({ type: 'hook.changed' })
    return { success: true }
  }

  getUserDir(): string {
    return this.userDir
  }

  /** 打开用户 hook 目录（OS 文件管理器；懒创建） */
  async openUserFolder(): Promise<void> {
    if (!existsSync(this.userDir)) mkdirSync(this.userDir, { recursive: true })
    await shell.openPath(this.userDir)
  }
}

export const hookService = new HookService()

/**
 * 业务埋点门面 —— emit 侧唯一入口。用法：
 *   hookTriggers.fire('session.turn-completed', { sessionId, … })
 * payload 形状由 TriggerPayloadMap 按 id 收窄（埋点目录见 agent-runtime hook/triggerPoints.ts）。
 */
export const hookTriggers = {
  fire: <K extends SessionObserveTriggerId>(id: K, payload: TriggerPayloadMap[K]): void =>
    hookService.fire(id, payload),
  decide: <K extends DecideTriggerId>(
    id: K,
    payload: TriggerPayloadMap[K],
    opts?: HookDecideOptions
  ): Promise<HookDecision<TriggerResultMap[K]> | null> => hookService.decide(id, payload, opts)
}

/**
 * 一次 hook run 的模型（PIN-06，锁优先）：会话打开着且锁定了 → 锁的模型 + 根对话此刻的思考档位；否则 →
 * 会话的模型选择经 resolveLockModel（没有选择 = null，跳过；行没了 / 停用 / 模型不存在 = 失败的 run）。
 */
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
