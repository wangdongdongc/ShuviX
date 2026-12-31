/**
 * 共享文件工具套件 —— read / write / edit / move / delete 的整条执行流程（宿主无关）。
 *
 * 把桌面 tools/{read,write,edit}.ts 的 shell 逻辑收敛成一份:路径解析 → 符号链接不跟(路径本身是链接
 * 就只说出它指向哪里) → 路径询问(securityCheck) → 内核(readTextContent/readDirContent/applyWrite/
 * applyEdit) + read 的分派(url/图片/富文档/.doc/二进制/目录/纯文本)。平台差异全部经注入:
 * FileSystemPort / FileGuards / resolvePath / SecurityContext(安全模块 PEP 门面) /
 * ReadDecoders(内容解码器,可选能力函数)。
 *
 * move / delete 是不写内容的那两种改动：同一道路径门（'write'，move 的源与目标各问一次）、同一个变更回调
 * （onFileChange），所以宿主的变更管线（知识库的 git 提交、扫描缓存、files.changed）看得见改名与删除 ——
 * 不必绕去 shell。两者都要 port 的可选能力（rename / remove），没有的宿主上工具直接报不支持。
 */
import { num, obj, opt, str } from '@earendil-works/pi-schema'
import type { ToolResult } from './toolResult'
import type {
  ReadToolDetails,
  EditToolDetails,
  WriteToolDetails
} from '@shuvix/chat-protocol/types/chatMessage'
import { BaseTool } from './baseTool'
import { callOwnerOf, type ToolCallScope } from './toolCall'
import type { FileSystemPort, FileGuards, FileStat, WriteAskHook } from '../fileTools/port'
import { readTextContent, readDirContent } from '../fileTools/read'
import { DEFAULT_MAX_LINES } from '../fileTools/truncate'
import { applyWrite } from '../fileTools/write'
import { applyEdit } from '../fileTools/edit'
import { reviewShuvixMdWrite } from '../shuvixMdWrite'
import type { AccessMode, SecurityContext } from '../security/types'
import { isShuvixUri } from '@shuvix/chat-protocol/resourceUri'
import type { ResourceGateway } from '../resources'
import {
  checkResourceDelete,
  checkResourceMove,
  editResourceContent,
  enforceResourceSecurity,
  readResourceContent,
  resolveResourceUriOrThrow,
  writeResourceContent
} from './resourceFileOps'
import { urlObjectOf } from '../security/urlObject'

type ReadResult = ToolResult<ReadToolDetails>

// ─── 参数 schema（两端一致；导出供工具定义枚举复用，无需实例化） ──────────────
export const ReadParamsSchema = obj({
  path: str({ description: 'The file path, directory path, or URL (http/https) to read' }),
  offset: opt(
    num({
      description: 'Starting line number (1-based) for paginated reading of large files'
    })
  ),
  limit: opt(num({ description: 'Maximum number of lines to read, used together with offset' }))
})
export const WriteParamsSchema = obj({
  path: str({ description: 'The file path to write to (relative or absolute)' }),
  content: str({ description: 'The content to write to the file' })
})
export const EditParamsSchema = obj({
  path: str({ description: 'The file path to modify' }),
  oldText: str({
    description: 'Exact text to find and replace (must match exactly, including whitespace)'
  }),
  newText: str({ description: 'New text to replace with' })
})
export const MoveParamsSchema = obj({
  from: str({ description: 'The file or directory to move (relative or absolute)' }),
  to: str({
    description: 'Its new path, name included (relative or absolute); must not exist yet'
  })
})
export const DeleteParamsSchema = obj({
  path: str({ description: 'The file or empty directory to delete' })
})

/** move 的缺省描述（宿主可经 deps.descriptions.move 换掉） */
export const MOVE_DESCRIPTION =
  'Move or rename a file or directory. The destination must not exist yet — move never replaces anything. Missing parent directories of the destination are created.'
/** delete 的缺省描述（宿主可经 deps.descriptions.delete 换掉） */
export const DELETE_DESCRIPTION =
  'Delete a file, or an empty directory. A directory that still has entries is refused — delete or move its contents first.'

/**
 * 文件工具改动磁盘之后的回调事件（onFileChange）。kind 与 AppEvent 'files.changed' 是同一套：write / edit
 * 写了内容，delete 删掉了一条路径。move 报成一对 —— 源路径一条 delete、紧接着目标路径一条 write ——
 * 消费方因此不必认第四种 kind：跨出 / 跨进某个范围（知识库 bundle）的挪动，两头各自按自己的位置判。
 */
export interface FileChangeEvent {
  /** 该端 port 路径 */
  portPath: string
  kind: 'write' | 'edit' | 'delete'
  /** 改动的是一整个目录（move / delete 一个目录）；缺省 = 文件 */
  isDirectory?: boolean
}

/** 取小写扩展名（含点）；无扩展名返回 '' */
function extOf(path: string): string {
  const name = path.replace(/\\/g, '/').split('/').pop() ?? ''
  const i = name.lastIndexOf('.')
  return i <= 0 ? '' : name.slice(i).toLowerCase()
}

const defaultIsUrl = (p: string): boolean => /^https?:\/\//i.test(p)

/** 取文件名（诊断文案里的 who，同解析器的 defaultName） */
function fileNameOf(path: string): string {
  const name = path.replace(/\\/g, '/').split('/').pop() ?? path
  return name.replace(/\.(md|markdown|mdx)$/i, '')
}

/** 把写后处理的回执并进工具结果的文本块（模型面）；结果的 details 不受影响 */
function withNote<T>(res: ToolResult<T>, note: string | null): ToolResult<T> {
  if (!note) return res
  const content = [...res.content]
  const i = content.findIndex((c) => c.type === 'text')
  if (i < 0) return { ...res, content: [...content, { type: 'text', text: note }] }
  const hit = content[i] as { type: 'text'; text: string }
  content[i] = { ...hit, text: `${hit.text}\n\n${note}` }
  return { ...res, content }
}

/**
 * 宿主文本嗅探结果。text 携带一次性读取所需的解码行流工厂与元数据；
 * 共享内核仍负责行号、分页和截断，宿主不得复制那套逻辑。
 */
export type ReadTextDetection =
  | { kind: 'binary' }
  | {
      kind: 'text'
      encoding: string
      readLines: () => AsyncIterable<string>
      escapedControlChars?: boolean
      headerNote?: string
    }

/**
 * 内容解码器(可选能力函数)—— read 的非纯文本分支与执行面原生读取由各端注入实现。
 * 桌面:执行面 shuvix-execd (fs.read_text / fs.read_image) + 控制面 URL (内置浏览器 + turndown)。
 * 扩展:turndown(url) / Canvas(image)。
 */
export interface ReadDecoders {
  isUrl?(path: string): boolean
  readUrl?(url: string, signal?: AbortSignal): Promise<ReadResult>
  /** ext → mime 映射;ext 命中即走 readImage 分支 */
  imageMimeByExt?: Record<string, string>
  readImage?(
    portPath: string,
    displayPath: string,
    ext: string,
    fileSize: number,
    signal?: AbortSignal
  ): Promise<ReadResult>
  /** 由内部资源 Provider 直接给出图片字节时的宿主本地解码（不经 execd、不暴露物理路径） */
  readImageBytes?(
    bytes: Uint8Array,
    displayPath: string,
    ext: string,
    signal?: AbortSignal
  ): Promise<ReadResult>
  /** 已知二进制扩展名(直接拒绝) */
  knownBinaryExtensions?: Set<string>
  /**
   * 执行面原生文本读取（编码探测 + 二进制判断 + 分页截断一次完成，零原文件拷贝）。
   * 返回 `'binary'` 表示拒绝为二进制文件，否则直接返回已格式化的 ReadResult。
   */
  readText?(
    portPath: string,
    displayPath: string,
    params: { offset?: number; limit?: number },
    fileSize: number,
    signal?: AbortSignal
  ): Promise<ReadResult | 'binary'>
  /** 有限采样后给出解码读取计划；实现此能力时取代 isBinary + 默认 UTF-8 路径 */
  detectText?(portPath: string, fileSize: number): Promise<ReadTextDetection>
  /** 旧式内容嗅探是否二进制；未实现 detectText 的宿主继续使用 */
  isBinary?(portPath: string, fileSize: number): Promise<boolean> | boolean
  /** 文件不存在时的相似路径建议(可选；未提供时回落经 port.readdir 匹配同目录近似名) */
  suggestSimilar?(portPath: string): Promise<string[]> | string[]
}

/**
 * 文件库（docs/file-library-design.md §9）：`read` 认 `shuvix://file/<id>` —— 宿主把链接解成库里那件当前版本的
 * 文件，权限走 `library` 客体（enforceLibrary），不走路径询问：库目录不在任何权限表里，路径询问每次都会问。
 * 不注入（扩展端）则这种链接与普通路径无异（找不到文件）。
 */
export interface LibraryReadDeps {
  /** 是库链接 → 那件的 id；不是 → null */
  match(path: string): string | null
  /** 那件的显示名与是否与本会话有关联（`linked`）；库里没有 → null */
  describe(itemId: string): { name: string; linked: boolean } | null
  /** 那件当前版本的 port 路径；删了、在回收站、文件不在 → null */
  resolve(itemId: string): string | null
  /** 可选：专门用于读取控制面文件库的 FileSystemPort（如远端 / Unkernel 会话读本地库附件时避免打到执行面） */
  port?: FileSystemPort
}

export interface ExecEditTextPreview {
  diff: string
  firstChangedLine?: number
  contentSha256: string
  isShuvixMd: boolean
}

export interface ExecEditTextApplied {
  diff: string
  firstChangedLine?: number
  mtimeMs: number
  isShuvixMd: boolean
}

/**
 * 执行面原生文本编辑驱动（`shuvix-execd` `fs.edit_text` 两阶段零拷贝）：
 * - `preview()` 在执行面原地匹配并生成截断 diff + 原文 SHA-256 指纹（返回 `null` 则回落到控制面本地 `applyEdit`）；
 * - `apply()` 校验 `expectedSha256` 后原地落盘，整份文件绝不跨网回拉。
 */
export interface EditTextDriver {
  preview(
    portPath: string,
    params: { path: string; oldText: string; newText: string },
    signal?: AbortSignal
  ): Promise<ExecEditTextPreview | null>
  apply(
    portPath: string,
    params: { path: string; oldText: string; newText: string; expectedSha256: string },
    signal?: AbortSignal
  ): Promise<ExecEditTextApplied>
  /**
   * 远端 / Unkernel 执行面为 true：询问返回后跳过跨时钟的 `assertNotModifiedSinceRead`（额外远端 stat RTT
   * 且易受宿主/容器时钟偏差误报），由 `apply()` 的 `expectedSha256` 提供不受时钟影响的强一致性校验。
   */
  skipPostAskMtimeCheck?: () => boolean
}

export interface FileToolDeps {
  port: FileSystemPort
  guards: FileGuards
  /** displayPath(params.path) → port 路径。桌面:read=resolveReadPath/write=resolveToCwd(绝对) */
  resolvePath(displayPath: string, mode: AccessMode): string
  /** 安全模块 PEP 门面（统一评估 + 询问挂起；宿主经 SecurityHostProvider 注入平台细节） */
  security: SecurityContext
  decoders?: ReadDecoders
  /** 可选：执行面原生文本编辑驱动（零整文件回拉；缺省或 preview 返回 null 时走控制面 applyEdit） */
  editText?: EditTextDriver
  /** 文件库链接（只 read 用；见 LibraryReadDeps） */
  library?: LibraryReadDeps
  /** 内部资源统一网关（`shuvix://<kind>/...`；read / write / edit / move / delete 均在本地路径解析前拦截） */
  resources?: ResourceGateway
  /** 写入/读取内部资源后记录版本戳（供陈旧检测使用，支持本地 mtimeMs 与远端 ETag） */
  recordResourceVersion?: (uri: string, version: string) => void
  /** 取消错误文案（缺省 'Aborted'） */
  abortError?: string
  /** move / delete 缺省 'Move' / 'Delete'（只有登记了这两个工具的宿主才需要给） */
  labels: { read: string; write: string; edit: string; move?: string; delete?: string }
  /** move / delete 缺省 MOVE_DESCRIPTION / DELETE_DESCRIPTION */
  descriptions: { read: string; write: string; edit: string; move?: string; delete?: string }
  /**
   * write / edit / move / delete 成功后回调 —— 端用于发布文件变更事件（AppEvent 'files.changed'）。
   * portPath 为该端 port 路径；端闭包负责归一到 UI 路径空间并 publish。见 docs/internal-events.md。
   * move 回调两次（源 delete、目标 write），见 FileChangeEvent。
   * `call` 是这次调用的 scope（单测直接调钩子时为 undefined）—— 会话级装配的工具被同一会话的每个
   * agent 共用，宿主要认出「谁写的」（知识库提交的 actor）只能靠它。
   */
  onFileChange?(e: FileChangeEvent, call: ToolCallScope | undefined): void
  /**
   * 写入方（根）会话 id —— 只用于契约 md 的溯源字段（`shuvix-memory-session`）。
   * 不注入则该字段不写，写后校验与其余盖章照常。
   */
  sessionId?: string
  /**
   * OKF 知识库（写钩子的知识库分支）：绝对路径 → 它所属 bundle 内的相对路径（不在任何
   * bundle 内返回 null，宿主答），加写入者 actor（惰性 —— 模型可能中途切换）。
   *
   * 给的是 **bundle 相对**而不是某个根相对：诊断规则按 bundle 判（`index.md` 是不是根 index），
   * 容器相对的路径会让每个 bundle 的根 index 都被误判成子目录 index。不注入（扩展端）则
   * 知识库目录下的 md 与普通 md 无异。
   *
   * `actor(call)` 收这次调用的 scope（`call.conversationId` 认得出发起调用的 agent）：会话级装配的
   * 工具被同一会话的每个 agent 共用，章要盖成**发起这次写入的** agent。
   */
  knowledge?: {
    locate: (portPath: string) => string | null
    actor: (call: ToolCallScope | undefined) => string
  }
  /**
   * write / edit / move / delete 不许碰的路径（宿主答）：返回拒绝的原因（模型面英文），可写返回 null。今天是
   * 笔记本会话自己那份文档 —— 它只经 doc_* 改，才有虚影、等用户停手与三方合并。在询问之前判：不为一次
   * 不会发生的写入弹卡。move 的源与目标各问一次。
   */
  refuseWrite?: (portPath: string) => string | null
  /**
   * 写完一份文件后宿主想附进回执的一句话（模型面英文），没话说回 null。桌面：带 `network` 主体规则的策略文件 →
   * 「用 `shuvix policy check` 核对」—— 廉价模型写完策略不会自己想到去验，回执是它当场一定会读的地方。
   */
  writtenNote?: (portPath: string, text: string) => string | null
}

/**
 * 写后处理（write/edit 共用）—— 契约 md 落盘之后：校验不通过就把原因带回给模型，
 * 通过则补上缺省字段并回写。**工具本身仍算成功**，文件已经写进去了。
 *
 * 回写与读取都在文件锁内做（与并发 write/edit 互斥），写完补一次 recordRead ——
 * 否则宿主自己盖的这一章会让 agent 的下一次 edit 撞上「读后被改」。
 * 整段 try/catch：这一步出任何问题都不该把一次成功的写入变成失败。
 */
async function reviewWrittenMd(
  deps: FileToolDeps,
  portPath: string,
  call?: ToolCallScope,
  opts?: { writtenContent?: string; isShuvixMd?: boolean }
): Promise<string | null> {
  if (!/\.(md|markdown|mdx)$/i.test(portPath)) return null
  const { port, guards } = deps
  const knowledge = deps.knowledge
  const rel = knowledge?.locate(portPath) ?? null
  // 执行面普通 .md（既不在知识库 bundle 内，又已由执行面确认无 shuvix: frontmatter）：直接跳过，零回拉
  if (opts?.writtenContent === undefined && opts?.isShuvixMd === false && rel === null) {
    return null
  }
  try {
    return await guards.withFileLock(portPath, async () => {
      const text = opts?.writtenContent ?? (await port.readFile(portPath))
      const now = new Date()
      const outcome = reviewShuvixMdWrite(text, fileNameOf(portPath), {
        sessionId: deps.sessionId,
        today: now.toISOString().slice(0, 10),
        knowledge:
          knowledge && rel !== null
            ? { rel, actor: knowledge.actor(call), now: now.toISOString() }
            : undefined
      })
      let extra: string | null = null
      try {
        extra = deps.writtenNote?.(portPath, text) ?? null
      } catch {
        extra = null
      }
      if (outcome?.content != null) {
        await port.writeFile(portPath, outcome.content)
        guards.recordRead(portPath)
      }
      const notes = [outcome?.note ?? null, extra].filter((n): n is string => !!n)
      return notes.length > 0 ? notes.join('\n\n') : null
    })
  } catch {
    return null
  }
}

/**
 * 写入前询问钩子 —— 交给 applyWrite/applyEdit 在锁内调用。
 *
 * 走的仍是统一评估链，所以内置/用户策略、会话权限表这几层
 * 一个不少，只是多带了一份 diff 预览；不通过时它自己 throw，写入不会发生。
 */
function makeWriteAsk(
  deps: FileToolDeps,
  toolName: string,
  toolCallId: string,
  portPath: string,
  signal?: AbortSignal,
  call?: ToolCallScope
): WriteAskHook {
  return async ({ path, diff, isNewFile }) => {
    await deps.security.enforcePath('write', portPath, {
      toolCallId,
      ...callOwnerOf(call),
      toolName,
      displayPath: path,
      abortError: deps.abortError ?? 'Aborted',
      preview: { kind: 'diff', path, diff, isNewFile },
      // 询问点的审查随工具调用一起中止
      signal
    })
  }
}

/** writeFileContent 的参数：路径已由宿主解析好 */
export interface WriteFileContentArgs {
  toolCallId: string
  /** 询问卡片上写的工具名 */
  toolName: string
  /** 展示用路径 */
  path: string
  /** port 路径 */
  portPath: string
  content: string
  /** 调用方已在内存持有旧文件内容时直接传入，避免 applyWrite 为算 diff 再次读盘 */
  knownOldContent?: string
  signal?: AbortSignal
  call?: ToolCallScope
}

/**
 * 把一份完整内容写进文件，走 write 工具同一条流程：锁内的读后被改守卫 + 带 diff 预览的写前询问 → 写入 →
 * 契约 md 写后处理（校验回执、知识库盖章）→ 广播变更。宿主自己的写入型工具（doc_* 的磁盘回落）用它，
 * 免得另抄一份。不做 write 工具 securityCheck 那两道（符号链接、refuseWrite）—— 那是 write 工具对
 * 模型给的路径的把关，调用方写的是它自己认定的文件。
 *
 * 写后处理的回执（`note`）单独交回：write 工具把它并进结果文字，别的调用方按自己的结果排版放。
 */
export async function writeFileContent(
  deps: FileToolDeps,
  args: WriteFileContentArgs
): Promise<{ result: ToolResult<WriteToolDetails>; note: string | null }> {
  const res = await applyWrite(
    deps.port,
    deps.guards,
    args.portPath,
    { path: args.path, content: args.content },
    makeWriteAsk(deps, args.toolName, args.toolCallId, args.portPath, args.signal, args.call),
    {
      refuseUnreadOverwrite: (deps.knowledge?.locate(args.portPath) ?? null) !== null,
      knownOldContent: args.knownOldContent
    }
  )
  // 先审阅（复用内存中的新内容，零回拉；可能回写盖章），再广播变更 —— 让面板刷新读到的是最终内容
  const note = await reviewWrittenMd(deps, args.portPath, args.call, {
    writtenContent: args.content
  })
  deps.onFileChange?.({ portPath: args.portPath, kind: 'write' }, args.call)
  return { result: res, note }
}

export const UNSUPPORTED_SUFFIX =
  '. Supported: text files (including HTML and IPYNB), directories, images (PNG/JPEG/GIF/WebP/BMP), and web URLs. For PDF, Office documents, archives, or other binary files, inspect them directly in the execution environment using CLI tools (e.g. pdftotext, python3, unzip -l, pandoc) via bash.'

/** 各工具在符号链接说明里的开头与动词（read 没有开头） */
const SYMLINK_WORDS: Record<string, { lead: string; verb: string }> = {
  write: { lead: 'Not written: ', verb: 'write to' },
  edit: { lead: 'Not edited: ', verb: 'edit' },
  move: { lead: 'Not moved: ', verb: 'move' },
  delete: { lead: 'Not deleted: ', verb: 'delete' }
}

/**
 * 路径本身是符号链接：不跟过去，抛一句说明 —— 它指向哪里、真要操作就直接用那一条，工具就此结束。
 * 那条链接是谁放的、为什么指向那里都说不准，替 agent 跟过去不如让它看见了自己决定；它真去读写
 * 那头时，那一次照常过路径门。只看最后一段：中间段是链接的（链接目录、macOS 的 /var）照常走，
 * 路径门按真实位置判。放在询问之前 —— 不为一次不会发生的访问弹卡。
 */
async function refuseSymlink(
  deps: FileToolDeps,
  toolName: string,
  displayPath: string,
  portPath: string
): Promise<void> {
  const link = await deps.port.readLink?.(portPath)
  if (!link) return
  // 相对的链接原文说不出落在哪，但说得出它是怎么写的（`../../.ssh/id_rsa`）；绝对的原文与
  // resolved 往往只差系统级链接（macOS 的 /var → /private/var），再抄一遍只是噪音
  const relative = !/^([\\/]|[A-Za-z]:[\\/])/.test(link.target)
  const said = relative ? ` (the link says "${link.target}")` : ''
  const { lead, verb } = SYMLINK_WORDS[toolName] ?? { lead: '', verb: 'read' }
  throw new Error(
    `${lead}${displayPath} is a symbolic link to ${link.resolved}${said}. ` +
      `Symbolic links are not followed — ${verb} ${link.resolved} directly if that is the file you mean.`
  )
}

/** 路径比较用：分隔符归一、去掉结尾分隔符 */
const normSep = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')

/** child 是否落在 parent 之下（不含相等） */
const isInside = (child: string, parent: string): boolean =>
  normSep(child).startsWith(`${normSep(parent)}/`)

/** errno 风格的错误码（port 抛的 Node 错误带它；别的宿主没有就是 undefined） */
const codeOf = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code: unknown }).code)
    : undefined

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

abstract class FileToolBase<
  S extends
    | typeof ReadParamsSchema
    | typeof WriteParamsSchema
    | typeof EditParamsSchema
    | typeof DeleteParamsSchema
> extends BaseTool<S> {
  constructor(
    protected deps: FileToolDeps,
    protected mode: AccessMode
  ) {
    super()
  }

  async preExecute(): Promise<void> {
    /* no-op */
  }

  protected get abortError(): string {
    return this.deps.abortError ?? 'Aborted'
  }

  protected isUrl(path: string): boolean {
    return (this.deps.decoders?.isUrl ?? defaultIsUrl)(path)
  }

  /**
   * 写类工具（write/edit）把路径询问推迟到 apply 层 —— 那里才算得出 diff，
   * 询问卡片才能带预览。留在这里的话同一次写入会先弹一个光秃秃的路径询问、
   * 再弹一次预览询问。read 不受影响（没有"即将发生的改动"可言）。
   */
  protected get deferAskToApply(): boolean {
    return false
  }

  /**
   * 询问之前、拒写判定之后的最后一道（缺省没有）：delete 在这里判「不存在 / 目录非空」——
   * 不为一次不会发生的删除弹卡。
   */
  protected async beforeAsk(_displayPath: string, _portPath: string): Promise<void> {
    /* no-op */
  }

  protected async securityCheck(
    toolCallId: string,
    params: { path: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<void> {
    if (signal?.aborted) throw new Error(this.abortError)
    // read 的文件库链接：权限走 `library` 客体（与本会话有关联直接读，其余询问），不走路径询问
    const libraryId = this.mode === 'read' ? (this.deps.library?.match(params.path) ?? null) : null
    if (libraryId !== null && this.deps.library) {
      // 库里没有这件：不为一次读不到的访问弹卡（执行时报找不到）
      const info = this.deps.library.describe(libraryId)
      if (info === null) return
      await this.deps.security.enforceLibrary(
        { itemId: libraryId, name: info.name, linked: info.linked },
        {
          toolCallId,
          ...callOwnerOf(call),
          toolName: this.name,
          displayPath: params.path,
          abortError: this.abortError,
          signal
        }
      )
      return
    }
    // 其他 shuvix:// 内部资源：在 resolvePath 与 URL 解析前拦截，走 object.type: 'resource' 守卫
    if (isShuvixUri(params.path)) {
      const parsed = resolveResourceUriOrThrow(this.deps.resources, params.path)
      const refused = this.mode === 'write' ? this.deps.refuseWrite?.(parsed.uri) : null
      if (refused) throw new Error(refused)
      if (this.deferAskToApply) {
        const facts = await this.deps.resources!.describe(parsed, call)
        if (!facts) {
          throw new Error(`Resource target not found or not writable: ${parsed.uri}`)
        }
        if (facts.readonly) {
          throw new Error(`Cannot modify read-only resource: ${parsed.uri}`)
        }
        return
      }
      if (this.name === 'delete') {
        await checkResourceDelete(this.deps, parsed, call)
      }
      await enforceResourceSecurity(this.deps, this.mode, parsed, {
        toolCallId,
        toolName: this.name,
        signal,
        call
      })
      return
    }
    // read 的 URL 分支不走文件系统询问，走地址判定：它可能在隐藏页面里运行这个页面的脚本。缺省没有策略，直接放行
    if (this.mode === 'read' && this.isUrl(params.path)) {
      await this.deps.security.enforceUrl(urlObjectOf(params.path), {
        toolCallId,
        ...callOwnerOf(call),
        toolName: this.name,
        abortError: this.abortError,
        signal
      })
      return
    }
    const portPath = this.deps.resolvePath(params.path, this.mode)
    await refuseSymlink(this.deps, this.name, params.path, portPath)
    if (this.mode === 'write') {
      const refused = this.deps.refuseWrite?.(portPath)
      if (refused) throw new Error(refused)
    }
    await this.beforeAsk(params.path, portPath)
    if (this.deferAskToApply) return
    await this.deps.security.enforcePath(this.mode, portPath, {
      toolCallId,
      ...callOwnerOf(call),
      toolName: this.name,
      displayPath: params.path,
      abortError: this.abortError,
      signal
    })
  }
}

const MAX_NOT_FOUND_SIBLING_ENTRIES = 20

/** 拆出路径的父目录与文件名（兼容 POSIX `/` 与 Windows `\`，去掉尾部多余分隔符） */
function splitDirAndBase(filePath: string): { dir: string; base: string } {
  if (!filePath) return { dir: '', base: '' }
  const trimmed = filePath.replace(/[\\/]+$/, '')
  if (!trimmed) {
    return { dir: filePath.startsWith('\\') ? '\\' : '/', base: '' }
  }
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (lastSep === -1) {
    return { dir: '.', base: trimmed }
  }
  if (lastSep === 0) {
    return { dir: trimmed[0], base: trimmed.slice(1) }
  }
  // Windows 盘符根（如 C:\foo → dir='C:\'）
  if (lastSep === 2 && /^[A-Za-z]:/.test(trimmed)) {
    return { dir: trimmed.slice(0, 3), base: trimmed.slice(3) }
  }
  return { dir: trimmed.slice(0, lastSep), base: trimmed.slice(lastSep + 1) }
}

/** 规范化目录路径用于同目录判等（统一 `/` 并折叠连续分隔符） */
function normalizeDirForCompare(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+/g, '/')
}

/** 按输入路径的目录前缀格式化同目录文件名，保持与输入一致的相对/绝对路径风格 */
function formatSiblingLikeInput(inputPath: string, siblingName: string): string {
  const normalized = inputPath.startsWith('@') ? inputPath.slice(1) : inputPath
  const trimmed = normalized.replace(/[\\/]+$/, '')
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (lastSep === -1) return siblingName
  return trimmed.slice(0, lastSep + 1) + siblingName
}

/** 将建议路径对齐到输入路径的相对/绝对模式（同目录建议复用输入前缀；跨目录原样保留） */
function formatSuggestionForInput(inputPath: string, portPath: string, suggestion: string): string {
  const target = splitDirAndBase(portPath)
  const cand = splitDirAndBase(suggestion)
  if (
    cand.base &&
    target.dir &&
    normalizeDirForCompare(cand.dir) === normalizeDirForCompare(target.dir)
  ) {
    return formatSiblingLikeInput(inputPath, cand.base)
  }
  return suggestion
}

async function listSameDirEntries(
  port: FileSystemPort,
  portPath: string,
  maxEntries = MAX_NOT_FOUND_SIBLING_ENTRIES
): Promise<{ entries: string[]; total: number } | null> {
  const { dir } = splitDirAndBase(portPath)
  if (!dir) return null
  try {
    const raw = await port.readdir(dir)
    if (raw.length === 0) return null
    const formatted = raw
      .map((entry) => (entry.isDirectory ? `${entry.name}/` : entry.name))
      .sort((a, b) => a.localeCompare(b))
    return {
      entries: formatted.slice(0, maxEntries),
      total: formatted.length
    }
  } catch {
    return null
  }
}

class ReadFileTool extends FileToolBase<typeof ReadParamsSchema> {
  readonly name = 'read'
  readonly label: string
  readonly description: string
  readonly parameters = ReadParamsSchema
  // 只读：中断后恢复时重读一遍无害（读到的是那一刻的文件，正是模型要的）
  readonly replay = 'safe' as const
  // 保留开头：超限的 read 结果里模型该拿到文件的**前**一段，接着用 offset 往下读
  readonly outputStrategy = 'keep-start' as const
  readonly outputMaxBytes = 80 * 1024
  // readTextContent 已经自己把正文截到 DEFAULT_MAX_LINES 行，再包上最多 5 行外壳（文件头、
  // 空行、末尾那句 `Use offset=N to continue.`）。宿主的行数上限若还是 DEFAULT_MAX_LINES，
  // keep-start 正好砍掉的就是那句提示 —— 而「接着用 offset 往下读」正是 keep-start 的理由。
  // 给外壳留出位置：≥2000 行的文件照常一次读满 2000 行并拿到续读的 offset。
  readonly outputMaxLines = DEFAULT_MAX_LINES + 5

  constructor(deps: FileToolDeps) {
    super(deps, 'read')
    this.label = deps.labels.read
    this.description = deps.descriptions.read
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { path: string; offset?: number; limit?: number },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ReadResult> {
    if (signal?.aborted) throw new Error(this.abortError)
    const { port, guards } = this.deps
    const dec = this.deps.decoders

    // URL：抓取网页转 Markdown
    if (this.isUrl(params.path)) {
      if (!dec?.readUrl) throw new Error(`URL reading is not supported: ${params.path}`)
      try {
        return await dec.readUrl(params.path, signal)
      } catch (err) {
        if (err instanceof Error && err.message === this.abortError) throw err
        throw new Error(`Failed to fetch URL: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // 文件库链接：解成库里那件当前版本的文件，之后与普通文件同一条读法（图片、富文本、文本）
    const libraryId = this.deps.library?.match(params.path) ?? null
    if (libraryId === null && isShuvixUri(params.path)) {
      const parsed = resolveResourceUriOrThrow(this.deps.resources, params.path)
      return await readResourceContent(this.deps, parsed, params, signal, call)
    }
    let portPath: string
    if (libraryId !== null && this.deps.library) {
      const resolved = this.deps.library.resolve(libraryId)
      if (resolved === null) {
        throw new Error(`Library file not found (deleted or missing): ${params.path}`)
      }
      portPath = resolved
    } else {
      portPath = this.deps.resolvePath(params.path, 'read')
    }

    // 不存在 → 报错（不重复回显输入路径）；有相似路径给对齐风格后的建议，否则兜底列同目录文件名
    const readPort = libraryId !== null && this.deps.library?.port ? this.deps.library.port : port
    const st = await readPort.stat(portPath)
    if (!st) {
      if (libraryId !== null) {
        throw new Error('File not found.')
      }
      const rawSuggestions = (await dec?.suggestSimilar?.(portPath)) ?? []
      if (rawSuggestions.length > 0) {
        const formatted = rawSuggestions.map((s) =>
          formatSuggestionForInput(params.path, portPath, s)
        )
        throw new Error(`File not found. Did you mean:\n${formatted.join('\n')}`)
      }
      const siblings = await listSameDirEntries(readPort, portPath)
      if (siblings) {
        const header =
          siblings.total > siblings.entries.length
            ? `File not found. Entries in the same directory (${siblings.entries.length} of ${siblings.total}):`
            : 'File not found. Entries in the same directory:'
        throw new Error(`${header}\n${siblings.entries.join(', ')}`)
      }
      throw new Error('File not found.')
    }

    try {
      // 目录：列出条目
      if (st.isDirectory) return await readDirContent(readPort, portPath, params)
      if (!st.isFile) throw new Error(`Not a file: ${params.path}`)
      if (signal?.aborted) throw new Error(this.abortError)

      // 文件库链接按解出的那个文件认类型：链接里的文件名段可以没有、也可以不是真名
      const ext = extOf(libraryId !== null ? portPath : params.path)
      // 图片 → base64 多模态
      if (dec?.imageMimeByExt && ext in dec.imageMimeByExt && dec.readImage) {
        return await dec.readImage(portPath, params.path, ext, st.size, signal)
      }
      // 已知二进制（含 PDF / Office / 归档等）→ 拒绝并引导执行面 CLI 工具处理
      if (dec?.knownBinaryExtensions?.has(ext)) {
        throw new Error(`Unsupported format (${ext}): ${params.path}${UNSUPPORTED_SUFFIX}`)
      }
      // 执行面原生文本读取（shuvix-execd fs.read_text：编码探测 + 二进制判断 + 分页一次完成）
      if (dec?.readText) {
        const result = await dec.readText(portPath, params.path, params, st.size, signal)
        if (result === 'binary') {
          throw new Error(
            `Unsupported format (${ext || 'binary'}): ${params.path}${UNSUPPORTED_SUFFIX}`
          )
        }
        guards.recordRead(portPath)
        return result
      }
      // 新能力：宿主给出编码与解码行流；旧宿主保持 isBinary + UTF-8 行为
      if (dec?.detectText) {
        const detected = await dec.detectText(portPath, st.size)
        if (detected.kind === 'binary') {
          throw new Error(
            `Unsupported format (${ext || 'binary'}): ${params.path}${UNSUPPORTED_SUFFIX}`
          )
        }
        const result = await readTextContent(readPort, portPath, params, st.size, {
          lines: detected.readLines(),
          encoding: detected.encoding,
          escapedControlChars: detected.escapedControlChars,
          headerNote: detected.headerNote
        })
        guards.recordRead(portPath)
        return result
      }
      // 内容嗅探二进制 → 拒绝
      if (dec?.isBinary && (await dec.isBinary(portPath, st.size))) {
        throw new Error(
          `Unsupported format (${ext || 'binary'}): ${params.path}${UNSUPPORTED_SUFFIX}`
        )
      }
      // 纯文本：共享内核流式逐行读取，记录读取时间
      const result = await readTextContent(readPort, portPath, params, st.size)
      guards.recordRead(portPath)
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === this.abortError) throw err
      throw new Error(`Failed: ${msg}`)
    }
  }
}

class WriteFileTool extends FileToolBase<typeof WriteParamsSchema> {
  readonly name = 'write'
  readonly label: string
  readonly description: string
  readonly parameters = WriteParamsSchema

  constructor(deps: FileToolDeps) {
    super(deps, 'write')
    this.label = deps.labels.write
    this.description = deps.descriptions.write
  }

  protected get deferAskToApply(): boolean {
    return true
  }

  protected async executeInternal(
    toolCallId: string,
    params: { path: string; content: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ToolResult<WriteToolDetails>> {
    if (signal?.aborted) throw new Error(this.abortError)
    if (isShuvixUri(params.path)) {
      const parsed = resolveResourceUriOrThrow(this.deps.resources, params.path)
      const { result, note } = await writeResourceContent(this.deps, parsed, {
        toolCallId,
        toolName: this.name,
        content: params.content,
        signal,
        call
      })
      return withNote(result, note)
    }
    const { result, note } = await writeFileContent(this.deps, {
      toolCallId,
      toolName: this.name,
      path: params.path,
      portPath: this.deps.resolvePath(params.path, 'write'),
      content: params.content,
      signal,
      call
    })
    return withNote(result, note)
  }
}

class EditFileTool extends FileToolBase<typeof EditParamsSchema> {
  readonly name = 'edit'
  readonly label: string
  readonly description: string
  readonly parameters = EditParamsSchema

  constructor(deps: FileToolDeps) {
    super(deps, 'write')
    this.label = deps.labels.edit
    this.description = deps.descriptions.edit
  }

  protected get deferAskToApply(): boolean {
    return true
  }

  protected async executeInternal(
    toolCallId: string,
    params: { path: string; oldText: string; newText: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ToolResult<EditToolDetails>> {
    if (signal?.aborted) throw new Error(this.abortError)
    if (isShuvixUri(params.path)) {
      const parsed = resolveResourceUriOrThrow(this.deps.resources, params.path)
      const { result, note } = await editResourceContent(this.deps, parsed, {
        toolCallId,
        toolName: this.name,
        oldText: params.oldText,
        newText: params.newText,
        signal,
        call
      })
      return withNote(result, note)
    }
    const portPath = this.deps.resolvePath(params.path, 'write')
    const ask = makeWriteAsk(this.deps, this.name, toolCallId, portPath, signal, call)
    let writtenContent: string | undefined
    let isShuvixMd: boolean | undefined
    let res: ToolResult<EditToolDetails>

    if (this.deps.editText) {
      const driver = this.deps.editText
      const { guards } = this.deps
      let fallbackToLocal = false
      res = await guards.withFileLock(portPath, async () => {
        const wasRead = guards.hasReadTime(portPath)
        if (wasRead) {
          await guards.assertNotModifiedSinceRead(portPath)
        }
        const preview = await driver.preview(portPath, params, signal)
        if (preview === null) {
          fallbackToLocal = true
          return {
            content: [{ type: 'text' as const, text: '' }],
            details: { type: 'edit' as const, diff: '' }
          }
        }
        if (!wasRead) {
          guards.recordRead(portPath)
        }
        await ask({ path: params.path, diff: preview.diff })
        if (!driver.skipPostAskMtimeCheck?.()) {
          await guards.assertNotModifiedSinceRead(portPath)
        }
        const applied = await driver.apply(
          portPath,
          { ...params, expectedSha256: preview.contentSha256 },
          signal
        )
        guards.recordRead(portPath)
        isShuvixMd = applied.isShuvixMd
        return {
          content: [{ type: 'text' as const, text: `Successfully edited ${params.path}` }],
          details: {
            type: 'edit' as const,
            diff: applied.diff,
            firstChangedLine: applied.firstChangedLine
          }
        }
      })
      if (fallbackToLocal) {
        res = await applyEdit(this.deps.port, this.deps.guards, portPath, params, ask, {
          onWritten: (content) => {
            writtenContent = content
          }
        })
      }
    } else {
      res = await applyEdit(this.deps.port, this.deps.guards, portPath, params, ask, {
        onWritten: (content) => {
          writtenContent = content
        }
      })
    }

    const note = await reviewWrittenMd(this.deps, portPath, call, {
      writtenContent,
      isShuvixMd
    })
    this.deps.onFileChange?.({ portPath, kind: 'edit' }, call)
    return withNote(res, note)
  }
}

/** 读取时间还作数吗：读过之后没被改过（守卫不抛） */
async function stillAsRead(guards: FileGuards, portPath: string): Promise<boolean> {
  try {
    await guards.assertNotModifiedSinceRead(portPath)
    return true
  } catch {
    return false
  }
}

/** 两把文件锁按固定次序拿（A→B 与 B→A 两次并发的 move 不互等） */
function withTwoLocks<T>(
  guards: FileGuards,
  a: string,
  b: string,
  fn: () => Promise<T>
): Promise<T> {
  const [first, second] = a < b ? [a, b] : [b, a]
  return guards.withFileLock(first, () => guards.withFileLock(second, fn))
}

/**
 * move 能不能做（询问之前判一次，拿到锁之后再判一次 —— 询问期间盘上可能变了）。交回源的 stat。
 * 目标「已存在」有一种例外：只差大小写（大小写不敏感的盘上目标查得到，正是源自己）—— 交给 port 判，
 * 它认得出是不是同一个文件，不是就抛 EEXIST。
 */
async function checkMove(
  port: FileSystemPort,
  params: { from: string; to: string },
  from: string,
  to: string
): Promise<FileStat> {
  if (normSep(from) === normSep(to)) {
    throw new Error(`Not moved: ${params.from} and ${params.to} are the same path.`)
  }
  const source = await port.stat(from)
  if (!source) throw new Error(`Not moved: ${params.from} does not exist.`)
  const caseOnly = normSep(from).toLowerCase() === normSep(to).toLowerCase()
  if (!caseOnly && (await port.stat(to))) {
    throw new Error(
      `Not moved: ${params.to} already exists. move never replaces anything — pick another destination, or delete ${params.to} first.`
    )
  }
  if (source.isDirectory && isInside(to, from)) {
    throw new Error(
      `Not moved: ${params.to} is inside ${params.from} — a directory cannot be moved into itself.`
    )
  }
  return source
}

class MoveFileTool extends BaseTool<typeof MoveParamsSchema> {
  readonly name = 'move'
  readonly label: string
  readonly description: string
  readonly parameters = MoveParamsSchema

  constructor(private deps: FileToolDeps) {
    super()
    this.label = deps.labels.move ?? 'Move'
    this.description = deps.descriptions.move ?? MOVE_DESCRIPTION
  }

  private get abortError(): string {
    return this.deps.abortError ?? 'Aborted'
  }

  async preExecute(): Promise<void> {
    if (!this.deps.port.rename && !this.deps.resources) {
      throw new Error('move is not available here: this host cannot move or rename files.')
    }
  }

  /**
   * 两头都是写：源（它从那里消失）与目标（它在这里出现）各过一次路径门，都在动盘之前。
   * 次序同 write：符号链接 → 宿主拒写 → 做不做得成（不为一次不会发生的挪动弹卡）→ 询问。
   */
  protected async securityCheck(
    toolCallId: string,
    params: { from: string; to: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<void> {
    if (signal?.aborted) throw new Error(this.abortError)
    if (isShuvixUri(params.from) || isShuvixUri(params.to)) {
      if (!isShuvixUri(params.from) || !isShuvixUri(params.to)) {
        throw new Error(
          `Not moved: cannot move between a local filesystem path and an internal resource URI (${params.from} → ${params.to}).`
        )
      }
      const fromParsed = resolveResourceUriOrThrow(this.deps.resources, params.from)
      const toParsed = resolveResourceUriOrThrow(this.deps.resources, params.to)
      if (fromParsed.kind !== toParsed.kind) {
        throw new Error(
          `Not moved: cannot move across different resource kinds (${fromParsed.kind} → ${toParsed.kind}).`
        )
      }
      await checkResourceMove(this.deps.resources!, fromParsed, toParsed, call)
      await enforceResourceSecurity(this.deps, 'write', fromParsed, {
        toolCallId,
        toolName: this.name,
        signal,
        call
      })
      await enforceResourceSecurity(this.deps, 'write', toParsed, {
        toolCallId,
        toolName: this.name,
        signal,
        call
      })
      return
    }
    const from = this.deps.resolvePath(params.from, 'write')
    const to = this.deps.resolvePath(params.to, 'write')
    const ends: Array<[string, string]> = [
      [params.from, from],
      [params.to, to]
    ]
    for (const [displayPath, portPath] of ends) {
      await refuseSymlink(this.deps, this.name, displayPath, portPath)
      const refused = this.deps.refuseWrite?.(portPath)
      if (refused) throw new Error(refused)
    }
    await checkMove(this.deps.port, params, from, to)
    for (const [displayPath, portPath] of ends) {
      await this.deps.security.enforcePath('write', portPath, {
        toolCallId,
        ...callOwnerOf(call),
        toolName: this.name,
        displayPath,
        abortError: this.abortError,
        signal
      })
    }
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { from: string; to: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ToolResult> {
    if (signal?.aborted) throw new Error(this.abortError)
    const { port, guards } = this.deps
    if (isShuvixUri(params.from) || isShuvixUri(params.to)) {
      const fromParsed = resolveResourceUriOrThrow(this.deps.resources, params.from)
      const toParsed = resolveResourceUriOrThrow(this.deps.resources, params.to)
      const resources = this.deps.resources!
      await withTwoLocks(guards, fromParsed.uri, toParsed.uri, async () => {
        const source = await checkResourceMove(resources, fromParsed, toParsed, call)
        const carryRead =
          !source.isDirectory &&
          guards.hasReadTime(fromParsed.uri) &&
          (await stillAsRead(guards, fromParsed.uri))
        await resources.move(fromParsed, toParsed, call)
        if (carryRead) {
          const moved = await resources.stat(toParsed, call)
          if (moved) this.deps.recordResourceVersion?.(toParsed.uri, moved.version)
          guards.recordRead(toParsed.uri)
        }
      })
      return {
        content: [{ type: 'text', text: `Moved ${fromParsed.uri} → ${toParsed.uri}` }],
        details: undefined
      }
    }
    const from = this.deps.resolvePath(params.from, 'write')
    const to = this.deps.resolvePath(params.to, 'write')
    const isDirectory = await withTwoLocks(guards, from, to, async () => {
      const source = await checkMove(port, params, from, to)
      // 读过、且读后没被改过的文件，挪过去仍算读过 —— 紧接着在新位置 edit 不该撞「先读一遍」
      const carryRead =
        !source.isDirectory && guards.hasReadTime(from) && (await stillAsRead(guards, from))
      try {
        await port.rename!(from, to)
      } catch (err) {
        if (codeOf(err) === 'EEXIST') {
          throw new Error(
            `Not moved: ${params.to} already exists. move never replaces anything — pick another destination, or delete ${params.to} first.`
          )
        }
        throw new Error(`Not moved: ${messageOf(err)}`)
      }
      if (carryRead) guards.recordRead(to)
      return source.isDirectory
    })
    const dir = isDirectory ? { isDirectory: true } : {}
    this.deps.onFileChange?.({ portPath: from, kind: 'delete', ...dir }, call)
    this.deps.onFileChange?.({ portPath: to, kind: 'write', ...dir }, call)
    return {
      content: [{ type: 'text', text: `Moved ${params.from} → ${params.to}` }],
      details: undefined
    }
  }
}

/**
 * delete 能不能做（询问之前判一次，拿到锁之后再判一次）。交回它的 stat。
 * 读过的文件读后被改过 → 守卫抛「先重读」：删掉的会是 agent 没见过的内容。
 */
async function checkDelete(
  deps: FileToolDeps,
  displayPath: string,
  portPath: string
): Promise<FileStat> {
  const st = await deps.port.stat(portPath)
  if (!st) throw new Error(`Not deleted: ${displayPath} does not exist.`)
  if (st.isDirectory) {
    const count = (await deps.port.readdir(portPath)).length
    if (count > 0) {
      throw new Error(
        `Not deleted: ${displayPath} is a directory with ${count} ${count === 1 ? 'entry' : 'entries'} in it. delete removes only files and empty directories — delete or move what is inside first.`
      )
    }
  } else if (deps.guards.hasReadTime(portPath)) {
    await deps.guards.assertNotModifiedSinceRead(portPath)
  }
  return st
}

class DeleteFileTool extends FileToolBase<typeof DeleteParamsSchema> {
  readonly name = 'delete'
  readonly label: string
  readonly description: string
  readonly parameters = DeleteParamsSchema

  constructor(deps: FileToolDeps) {
    super(deps, 'write')
    this.label = deps.labels.delete ?? 'Delete'
    this.description = deps.descriptions.delete ?? DELETE_DESCRIPTION
  }

  async preExecute(): Promise<void> {
    if (!this.deps.port.remove && !this.deps.resources) {
      throw new Error('delete is not available here: this host cannot delete files.')
    }
  }

  protected async beforeAsk(displayPath: string, portPath: string): Promise<void> {
    await checkDelete(this.deps, displayPath, portPath)
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { path: string },
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ToolResult> {
    if (signal?.aborted) throw new Error(this.abortError)
    if (isShuvixUri(params.path)) {
      const parsed = resolveResourceUriOrThrow(this.deps.resources, params.path)
      const isDirectory = await this.deps.guards.withFileLock(parsed.uri, async () => {
        const st = await checkResourceDelete(this.deps, parsed, call)
        await this.deps.resources!.delete(parsed, call)
        return st.isDirectory
      })
      return {
        content: [
          {
            type: 'text',
            text: isDirectory
              ? `Deleted the empty directory ${parsed.uri}`
              : `Deleted ${parsed.uri}`
          }
        ],
        details: undefined
      }
    }
    const portPath = this.deps.resolvePath(params.path, 'write')
    const isDirectory = await this.deps.guards.withFileLock(portPath, async () => {
      const st = await checkDelete(this.deps, params.path, portPath)
      try {
        await this.deps.port.remove!(portPath)
      } catch (err) {
        if (codeOf(err) === 'ENOTEMPTY' || codeOf(err) === 'EEXIST') {
          throw new Error(
            `Not deleted: ${params.path} is a directory that is not empty. delete removes only files and empty directories — delete or move what is inside first.`
          )
        }
        throw new Error(`Not deleted: ${messageOf(err)}`)
      }
      return st.isDirectory
    })
    this.deps.onFileChange?.(
      { portPath, kind: 'delete', ...(isDirectory ? { isDirectory: true } : {}) },
      call
    )
    return {
      content: [
        {
          type: 'text',
          text: isDirectory
            ? `Deleted the empty directory ${params.path}`
            : `Deleted ${params.path}`
        }
      ],
      details: undefined
    }
  }
}

export interface FileToolSuite {
  read: ReadFileTool
  write: WriteFileTool
  edit: EditFileTool
  move: MoveFileTool
  delete: DeleteFileTool
}

/** 构建一套 read/write/edit/move/delete 工具（BaseTool 子类，即 durable 的 ToolRegistration） */
export function createFileToolSuite(deps: FileToolDeps): FileToolSuite {
  return {
    read: new ReadFileTool(deps),
    write: new WriteFileTool(deps),
    edit: new EditFileTool(deps),
    move: new MoveFileTool(deps),
    delete: new DeleteFileTool(deps)
  }
}
