/**
 * 后台任务服务 —— `bash({ run_in_background: true })` 起的长驻进程
 * （Windows 上是 `powershell`，同一条路径；下文的「bash 任务」泛指两者，任务 kind 也都记作 'bash'）
 *
 * **簿记不在这里**：任务的身份、状态、等待者与完成通知归后台任务枢纽
 * （`services/taskRegistry` → `@shuvix/agent-runtime` 的 task/registry），bash、派生 agent
 * 与子会话三条线共用同一份。本文件只剩进程这一半：起进程、持句柄、定期 fstat、
 * 退出时把结果交回枢纽。设计见 docs/background-task-hub-design.md。
 *
 * 保留在这里的设计要点：
 *
 *  1. **输出不经 Node**。子进程的 stdout/stderr 直接重定向到一个已打开的文件描述符
 *     （`tool_results/<sessionId>/<toolCallId>.log`），由操作系统写盘，主进程一个字节都不碰。
 *     换来的性质：单一事实源（模型 read 与面板轮询读的是同一个文件）、零背压、没人看时成本为零。
 *     代价是 stdout / stderr 合并（等价 shell 的 `2>&1`）、日志上限只能靠定期 fstat 近似卡。
 *
 *  2. **落点选在 `tool_results/` 是有意的**。读它不弹询问（内置策略只对凭据位置问读取），
 *     沙箱里的命令也读得到；且这是模型
 *     早已熟悉的约定（任何超长工具输出都落在这里、以 toolCallId 命名）。用 `.log` 而非
 *     `.txt` 从根上排除与 processToolOutput 截断落盘的撞名。
 *
 *  3. **任务身份就是 toolCallId**，不另发明 id —— 枢纽接受调用方传入的 id，正为此。
 *
 *  4. **预热窗口就是一次同步等待**。`join(maxWait: 2s, onTimeout: 'detach')`：窗口内退出的
 *     命令按前台形态把完整输出回话（打错的命令即刻可见），到点还活着就转异步、进面板。
 *     「前台 / 后台」因此不是两套机制，只是这次 join 的两组参数。
 *
 *  5. **不接工具的 AbortSignal**。用户点「停止生成」不该杀后台任务 —— 那正是后台的意义。
 *     只有删除会话（sessionService.delete）与应用退出（before-quit）才级联杀。
 *
 *  6. **没有 stdin**。子进程的 fd 0 是 /dev/null，与前台形态完全一致 —— 读 stdin 立刻拿到 EOF。
 *     这里曾留一个管道供用户在面板上向任务输入，撤销了，两个理由：
 *       (a) 没人能可靠判断一个任务是不是正卡在等输入 —— 提示符常常不带换行，「在等输入」
 *           和「跑得慢」在日志里长得一模一样。那个输入框因此实际上没人用得上，
 *           而它的存在会让人以为后台任务支持交互。
 *       (b) libuv 在 Unix 上用 socketpair() 实现 'pipe' stdio，而 socket 型 stdin 会让 macOS
 *           的 bash 误判自己是被 sshd 拉起的，从而抢先执行用户的 ~/.bashrc（见 shell.ts 的
 *           BASH_ARGS 注释）。那条路已由 `--norc` 独立堵死，此处改成 /dev/null 是把触发条件
 *           本身也一并移除 —— 前台之所以从来不受影响，正是因为它的 stdin 是 /dev/null。
 *     需要真人参与的命令就不该跑在这里：把命令交给用户，让他在自己的终端里执行。
 */

import { openSync, closeSync, readSync, statSync, existsSync, rmSync } from 'node:fs'
import { toolResultResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { TaskInfo } from '@shuvix/agent-runtime'
import type { ExecClient, ExecProcessHandle } from '@shuvix/exec-client'
import { sanitizeBinaryOutput, shellInvocation, type ShellKind } from '../utils/toolUtils/shell'
import { getDefaultExecClient } from '../utils/execd/defaultExecClient'
import { buildSpawnEnv } from '../utils/paths'
import { taskLogFileName } from '../utils/toolUtils/processToolOutput'
import { recordInvocation } from './commandInvocation'
import { createLogger } from '../logger'
import { taskRegistry, toBgTaskInfo, setTaskNotifier, type TaskNotifier } from './taskRegistry'
import type { SandboxPlan } from './sandbox'
import type { BgTaskInfo, BgTaskLogChunk, BgTaskStatus } from '@shuvix/chat-protocol/types/bgTask'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')

export type { BgTaskInfo, BgTaskLogChunk, BgTaskStatus }

const log = createLogger('BgTask')

// ─── 常量 ────────────────────────────────────────────

/** 预热窗口：异步形态启动后等这么久，期间退出的命令当场回话（打错命令 / 缺依赖即刻可见） */
const WARMUP_MS = 2000
/**
 * 同步形态跑够这么久才进面板。
 *
 * 一条 `ls` 不该在面板里留下痕迹，而一条跑了半分钟的 `npm test` 该让人看得见、
 * 看得到实时输出、也停得掉。阈值取得和预热窗口一样，纯属两件事恰好都是「2 秒还没完
 * 就不是一次性的小命令了」。
 */
const ANNOUNCE_SYNC_MS = 2000
/** 每会话同时运行的后台任务上限 —— 防止在循环里起 dev server 的智能体把机器打挂 */
export const MAX_RUNNING_PER_SESSION = 100
/** 停止时 SIGINT 到 SIGKILL 的升级等待 */
const KILL_ESCALATE_MS = 3000
/** 日志体检间隔（仅对 running 任务） */
const FSTAT_INTERVAL_MS = 30_000
/** 日志告警阈值：面板标注 + 计入退出通知 */
const LOG_WARN_BYTES = 50 * 1024 * 1024
/** 日志硬上限：自动停止。远超任何正常 dev server 日志，防的是无人值守的智能体循环写满磁盘 */
const LOG_KILL_BYTES = 1024 * 1024 * 1024
/** 退出通知里回显的日志尾部读取窗口（从中再取最后 NOTIFY_TAIL_LINES 行） */
const NOTIFY_TAIL_BYTES = 4096
/** 退出通知里回显的日志行数上限 —— 通知会打断智能体当前思路，必须短 */
const NOTIFY_TAIL_LINES = 20
/**
 * 同步命令内联回传上限（与 processToolOutput DEFAULT_MAX_BYTES 同值）：
 * 超过此字节数时**不整份拷回控制面**，直接把全文留在执行面 `shuvix://tool-result/<taskId>.log`，
 * 仅按字节范围拉取首尾预览窗口返回给模型（零拷贝大结果）。
 */
const INLINE_LOG_MAX_BYTES = 50 * 1024
/** 零拷贝大结果的首/尾各拉取字节数（合起来 ≤ 9KB，确保不再被 wrapDurableOutput 二次落盘） */
const ZERO_COPY_HEAD_BYTES = 4 * 1024
const ZERO_COPY_TAIL_BYTES = 4 * 1024
const ZERO_COPY_HALF_LINES = 80

// ─── 进程簿记 ────────────────────────────────────────

/**
 * 本服务只持有枢纽表达不了的那一半：子进程句柄、执行面日志 URI、升级定时器。
 * 状态、通知开关、等待者全在枢纽里，**不在这里留第二份**。
 */
interface BgProc {
  sessionId: string
  /** 异步形态（调用方会放手）—— 后台并发上限只卡这一类 */
  background: boolean
  handle: ExecProcessHandle | null
  /** 执行该任务的 ExecClient（读日志 / fstat / 删除均经它直达执行面） */
  execClient: ExecClient | null
  /** 面向模型的逻辑资源 URI：`shuvix://tool-result/<taskId>.log` */
  logUri: string
  /** 面向 shuvix-execd 的规范 URI：`shuvix://tool-result/<sessionId>/<taskId>.log` */
  execdLogUri: string
  /** 退出事件带回的日志字节数（未退出或未知为 null） */
  logBytes: number | null
  /** 退出前异步抓取的日志尾部，供同步 formatNotice 使用 */
  exitTail: string
  /** spawn 失败且无法写入执行面日志时的兜底文本 */
  spawnFailureText?: string
  /** 已请求停止 —— 退出时据此把状态记为 killed 而非 exited */
  stopRequested: boolean
  /** SIGINT → SIGKILL 的升级定时器 */
  escalateTimer: NodeJS.Timeout | null
  /** 这条命令套了沙箱：退出时据此判断失败是不是沙箱拦的，并把说明追加进日志 */
  sandbox?: SandboxPlan
}

/** toolCallId → 进程簿记 */
const procs = new Map<string, BgProc>()

let fstatTimer: NodeJS.Timeout | null = null
let checkingLogSizes = false

/**
 * 一次命令的结局。
 *
 * `settled` = 这次调用等到了结果（含被超时/中止杀掉的），`output` 是日志全文或零拷贝首尾预览；
 * `background` = 它还活着，本次调用不再等。两者是**同一条路径的两种等待策略**，
 * 不是两种命令。
 */
export type CommandOutcome =
  | {
      kind: 'settled'
      info: BgTaskInfo
      output: string
      /** 'finished' 自己跑完的；'timeout' 到点被杀；'abort' 用户点了停止生成 */
      reason: 'finished' | 'timeout' | 'abort'
      /** 大结果零拷贝留在执行面时给出逻辑定位符与总字节数 */
      spilled?: { locator: string; bytes: number }
    }
  | { kind: 'background'; info: BgTaskInfo; logBytes: number }

export interface RunCommandParams {
  sessionId: string
  toolCallId: string
  /** 跑命令的 shell —— 与发起它的命令工具同名（bash / powershell），各自只在自己的平台上存在 */
  shell: ShellKind
  command: string
  description: string
  cwd: string
  /** 注入子进程的额外环境变量（项目 env + SHUVIX_SESSION_ID） */
  extraEnv?: Record<string, string>
  /**
   * 异步形态：预热窗口内没落定就转后台、脱离本次调用。
   * 同步形态（false）等到命令结束，到点按 `timeoutMs` 杀。
   */
  background: boolean
  /** 同步形态的上限（毫秒）；省略或 <=0 = 不限时。异步形态忽略它（恒用预热窗口） */
  timeoutMs?: number
  /** 同步形态的中止信号。异步形态刻意不接 —— 那正是后台的意义（见文件头第 5 点） */
  signal?: AbortSignal
  /**
   * 沙箱执行计划（调用方已按它上报过 `sandboxed: true`）。有它就把 shell 包进沙箱、
   * 注入沙箱的环境变量（TMPDIR 等），退出时把「沙箱拦了什么」追加进日志。
   */
  sandbox?: SandboxPlan
  /**
   * 不受限的命令也用本会话的临时目录（TMPDIR / TMP / TEMP，见 sandbox 的 sessionTempEnv）。
   * 与沙箱的变量同一个地位：盖过同名的项目变量、写进「实际执行命令」的记录。有 `sandbox` 时不看它
   */
  tempEnv?: Record<string, string>
  /** 目标运行环境的 ExecClient（缺省使用本机 LocalExecDriver） */
  execClient?: ExecClient
  /** 是否在远程运行环境中执行（远程环境使用 stream_output 流式落盘到宿主机 tool_results） */
  isRemote?: boolean
}

/** 退出通知实现的注入口 —— 保留旧名，转接到枢纽（调用方是 sessionService） */
export type BgTaskNotifier = TaskNotifier
export function setBgTaskNotifier(fn: BgTaskNotifier): void {
  setTaskNotifier(fn)
}

// ─── 查询 ────────────────────────────────────────────

/**
 * 当前会话**脱离了调用方**的运行中任务（按启动时间正序）—— 后台形态的并发上限按它的条数卡，
 * 撞上限时回给模型的停止命令也照它列。
 *
 * 同步形态的命令不算：它占着一次工具调用，并发度早被模型自己的调用数卡死了，
 * 而把它算进来会让「同时跑两条 npm test」莫名其妙地撞上后台任务的上限。
 *
 * **计数与列表必须出自这一份**：读的是本服务的进程簿记，不是枢纽的 `list()` —— 后者只列
 * 已宣告的任务，而一批并行起的后台命令在预热窗口里都还没宣告。早先两边各数各的，模型一次
 * 并行起十条时第九条拿到的是「(0/8) 先停掉下面这些：」，后面一条也没有。
 */
export function runningBackgroundTasks(sessionId: string): BgTaskInfo[] {
  const running: BgTaskInfo[] = []
  for (const [toolCallId, proc] of procs) {
    if (!proc.background || proc.sessionId !== sessionId) continue
    const task = taskRegistry.get(toolCallId)
    const info = task && task.endedAt === null ? toBgTaskInfo(task) : null
    if (info) running.push(info)
  }
  return running.sort((a, b) => a.startedAt - b.startedAt)
}

/** 会话的全部任务（含已结束的，按启动时间正序） */
export function listBgTasks(sessionId: string): BgTaskInfo[] {
  return taskRegistry
    .list(sessionId)
    .map(toBgTaskInfo)
    .filter((info): info is BgTaskInfo => info !== null)
}

export function getBgTask(toolCallId: string): BgTaskInfo | undefined {
  const task = taskRegistry.get(toolCallId)
  return task ? (toBgTaskInfo(task) ?? undefined) : undefined
}

// ─── 日志读取 ────────────────────────────────────────

/**
 * 按字节范围读日志。面板轮询与启动回执共用。
 * - 本机 / 远端 shuvix-execd 任务：经 `ExecClient.readBytes` 直读执行面 `shuvix://tool-result/...`；
 * - ssh 远端镜像任务：回落读控制面本机镜像文件。
 * 文件被外部删除时返回空而不抛。
 */
export async function readBgTaskLog(params: {
  toolCallId: string
  fromByte?: number
  maxBytes?: number
}): Promise<BgTaskLogChunk> {
  const proc = procs.get(params.toolCallId)
  if (proc) {
    const client = proc.execClient
    if (!client) {
      return { exists: false, text: '', fromByte: 0, nextByte: 0, size: 0 }
    }
    try {
      const st = await client.stat(proc.execdLogUri)
      if (!st.exists) {
        return { exists: false, text: '', fromByte: 0, nextByte: 0, size: 0 }
      }
      const size = st.size ?? 0
      const maxBytes = params.maxBytes ?? 200 * 1024
      const from =
        params.fromByte === undefined || params.fromByte > size
          ? Math.max(0, size - maxBytes)
          : Math.max(0, params.fromByte)
      const end = Math.min(size, from + maxBytes)
      if (end <= from) return { exists: true, text: '', fromByte: from, nextByte: from, size }
      const bytes = await readRangeViaExec(client, proc.execdLogUri, from, end - from)
      return {
        exists: true,
        text: sanitizeBinaryOutput(decoder.decode(bytes)),
        fromByte: from,
        nextByte: from + bytes.byteLength,
        size
      }
    } catch {
      return { exists: false, text: '', fromByte: 0, nextByte: 0, size: 0 }
    }
  }

  const logPath = remoteLogPathOf(params.toolCallId)
  if (!logPath || !existsSync(logPath)) {
    return { exists: false, text: '', fromByte: 0, nextByte: 0, size: 0 }
  }
  let size = 0
  try {
    size = statSync(logPath).size
  } catch {
    return { exists: false, text: '', fromByte: 0, nextByte: 0, size: 0 }
  }
  const maxBytes = params.maxBytes ?? 200 * 1024
  // fromByte 缺省 = 取尾部窗口；越界（日志被截断/重建）时回退到窗口起点
  const from =
    params.fromByte === undefined || params.fromByte > size
      ? Math.max(0, size - maxBytes)
      : Math.max(0, params.fromByte)
  const end = Math.min(size, from + maxBytes)
  if (end <= from) return { exists: true, text: '', fromByte: from, nextByte: from, size }

  const buf = readRange(logPath, from, end)
  return {
    exists: true,
    text: sanitizeBinaryOutput(buf.toString('utf-8')),
    fromByte: from,
    nextByte: end,
    size
  }
}

/**
 * ssh 远端任务的本机镜像（services/builtinMcp/sshRemoteTasks）：它们没有本地进程、不在 procs 里，
 * 日志路径记在枢纽的 subject 上。面板读日志、移除时删日志都按它找。
 */
function remoteLogPathOf(toolCallId: string): string | undefined {
  const task = taskRegistry.get(toolCallId)
  return task?.subject.kind === 'bash' && task.subject.host ? task.subject.logPath : undefined
}

/** 同步读取本机文件的 [start, end) 区间（仅用于 SSH 本机镜像日志） */
function readRange(path: string, start: number, end: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const length = end - start
    const buf = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    return buf.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/** 经 ExecClient 按字节区间读取执行面日志（自动循环处理大区间的单帧上限） */
async function readRangeViaExec(
  client: ExecClient,
  execdUri: string,
  offset: number,
  length: number
): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let collected = 0
  let cursor = offset
  while (collected < length) {
    const res = await client.readBytes(execdUri, cursor, length - collected)
    if (res.data.byteLength === 0) break
    chunks.push(res.data)
    collected += res.data.byteLength
    cursor += res.data.byteLength
    if (res.eof) break
  }
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(collected)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.byteLength
  }
  return out
}

/** 经 ExecClient 读日志尾部若干字节（丢弃可能被切断的首行） */
async function readTailViaExec(
  client: ExecClient | null,
  execdUri: string,
  maxBytes: number
): Promise<string> {
  if (!client) return ''
  try {
    const st = await client.stat(execdUri)
    const size = st.exists ? (st.size ?? 0) : 0
    if (size === 0) return ''
    const start = Math.max(0, size - maxBytes)
    const bytes = await readRangeViaExec(client, execdUri, start, size - start)
    const text = sanitizeBinaryOutput(decoder.decode(bytes))
    if (start > 0) {
      const nl = text.indexOf('\n')
      return nl >= 0 ? text.slice(nl + 1) : text
    }
    return text
  } catch {
    return ''
  }
}

/** 经 ExecClient 零拷贝构造超大日志的首尾预览（只拉首尾各 4KB，整文件留在执行面） */
async function readZeroCopyPreviewViaExec(
  client: ExecClient,
  execdUri: string,
  totalBytes: number
): Promise<string> {
  const headBytes = await readRangeViaExec(client, execdUri, 0, ZERO_COPY_HEAD_BYTES)
  const tailStart = Math.max(ZERO_COPY_HEAD_BYTES, totalBytes - ZERO_COPY_TAIL_BYTES)
  const tailBytes = await readRangeViaExec(
    client,
    execdUri,
    tailStart,
    Math.max(0, totalBytes - tailStart)
  )

  let headText = sanitizeBinaryOutput(decoder.decode(headBytes))
  const headLastNl = headText.lastIndexOf('\n')
  if (headLastNl > 0) headText = headText.slice(0, headLastNl)
  const headLines = headText.split('\n').slice(0, ZERO_COPY_HALF_LINES)

  let tailText = sanitizeBinaryOutput(decoder.decode(tailBytes))
  const tailFirstNl = tailText.indexOf('\n')
  if (tailStart > 0 && tailFirstNl >= 0) tailText = tailText.slice(tailFirstNl + 1)
  const tailLines = tailText.split('\n').slice(-ZERO_COPY_HALF_LINES)

  const omittedBytes = Math.max(0, totalBytes - headBytes.byteLength - tailBytes.byteLength)
  return [...headLines, `\n... [${omittedBytes} bytes omitted] ...\n`, ...tailLines].join('\n')
}

// ─── 退出通知文案 ────────────────────────────────────

/**
 * 退出通知文案。带上日志绝对路径而不只是尾部若干行：智能体要看全的话
 * read 那个文件是免询问的，比让它去猜路径便宜得多。
 */
function formatExitNotice(task: TaskInfo, tail: string): string {
  if (task.subject.kind !== 'bash') return ''
  const { pid, command, logPath, signal, exitCode } = task.subject
  const status =
    task.status === 'killed'
      ? 'stopped by the user'
      : signal
        ? `killed by ${signal}`
        : `exited with code ${exitCode}`
  const seconds = Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000)
  const lines = [
    `<background-task pid="${pid}" status="${status}" duration="${seconds}s">`,
    command
  ]
  const trimmed = tail.trimEnd()
  if (trimmed) {
    lines.push('Last output:')
    lines.push(...trimmed.split('\n').slice(-NOTIFY_TAIL_LINES))
  }
  lines.push(`Full log: ${logPath}`, '</background-task>')
  return lines.join('\n')
}

// ─── 启动 ────────────────────────────────────────────

/**
 * 跑一条命令。**调用方须已通过安全模块的命令门**（enforceCommand）——
 * 本服务不做准入判断，只负责执行与簿记。
 *
 * **同步与异步是同一条路径的两组等待参数**（见文件头第 4 点），spawn / 日志 / 杀进程
 * 三件事只有一份实现：
 *
 *   同步：`join(maxWait: timeoutMs, onTimeout: 'kill', signal, onAbort: 'kill')`
 *         —— 到点或被中止就下死手（调用方正等着结果，先温和再升级只是让它多等几秒）；
 *         跑够 `ANNOUNCE_SYNC_MS` 才进面板，于是能看实时输出、也能从面板停掉。
 *   异步：`join(maxWait: WARMUP_MS, onTimeout: 'detach')`
 *         —— 窗口内退出的当场把全文回话（打错的命令即刻可见，面板不留秒退的僵尸条目）。
 *
 * 两种形态都把 stdout+stderr 合并写进同一个日志文件：输出不经 Node，**交错顺序是真的**
 * （旧的同步形态分别收集两条管道再拼，交错从那时就丢了）。
 */
export async function runCommand(params: RunCommandParams): Promise<CommandOutcome> {
  const { sessionId, toolCallId, command, description, cwd, extraEnv, background } = params
  const logFileName = taskLogFileName(toolCallId)
  const logUri = toolResultResourceUri(logFileName)
  const execdLogUri = toolResultResourceUri(logFileName, sessionId)
  const isRemote = Boolean(params.isRemote && params.execClient)
  const remoteShell = params.execClient?.info?.shell?.trim() || '/bin/sh'
  const base = isRemote
    ? { file: remoteShell, args: ['-c', command] }
    : shellInvocation(params.shell, command)
  const invocation = !isRemote && params.sandbox ? params.sandbox.wrap(base) : base
  // 宿主给的变量：沙箱计划的（TMPDIR 等），没套沙箱时是本会话的临时目录 —— 都盖过同名的项目变量
  const hostEnv =
    !isRemote && params.sandbox ? params.sandbox.env : isRemote ? {} : (params.tempEnv ?? {})
  // 工具卡上「实际执行命令」的那份记录：写出复现需要的变量（TMPDIR 等、会话 id），
  // 项目环境变量只列名字（见 commandInvocation.ts）
  // （与宿主变量同名的项目变量被宿主的值盖掉，只按实际生效的那份写一次）
  // 会话 key（SHUVIX_SESSION_KEY，见 cliSession.ts）是凭据：不写进记录，连名字也不列
  const { SHUVIX_SESSION_ID, SHUVIX_SESSION_KEY: _sessionKey, ...projectEnv } = extraEnv ?? {}
  const shownEnv: Record<string, string> = {
    ...hostEnv,
    ...(SHUVIX_SESSION_ID !== undefined ? { SHUVIX_SESSION_ID } : {})
  }
  recordInvocation(sessionId, toolCallId, {
    shell: params.shell,
    invocation,
    cwd,
    env: shownEnv,
    hiddenEnv: Object.keys(projectEnv).filter((key) => !(key in shownEnv))
  })

  const spawnEnv: Record<string, string> = isRemote
    ? { ...extraEnv }
    : Object.fromEntries(
        Object.entries(buildSpawnEnv({ ...extraEnv, ...hostEnv })).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      )

  // 同步完成进程簿记与任务枢纽登记（位于首个 await 之前），确保同 tick 并发发起的多条后台任务
  // 立即可被 `runningBackgroundTasks(sessionId)` 观测并计入并发上限，且中途 stop/kill 不会漏杀。
  const proc: BgProc = {
    sessionId,
    background,
    handle: null,
    execClient: params.execClient ?? null,
    logUri,
    execdLogUri,
    logBytes: null,
    exitTail: '',
    stopRequested: false,
    escalateTimer: null,
    sandbox: isRemote ? undefined : params.sandbox
  }
  procs.set(toolCallId, proc)

  taskRegistry.create({
    taskId: toolCallId,
    kind: 'bash',
    sessionId,
    // 面板行的标题用 description 而非命令：命令太长、前缀又常常雷同
    title: description,
    subject: {
      kind: 'bash',
      command,
      cwd,
      pid: -1,
      logPath: logUri,
      exitCode: null,
      signal: null,
      logCapped: false
    },
    // 异步形态：预热窗口内退出的不该进面板（完整输出已当场回话），而转异步那一刻
    // 枢纽会无条件宣告，所以这里不设阈值；同步形态：跑够阈值才值得占一行
    announceAfter: background ? Number.POSITIVE_INFINITY : ANNOUNCE_SYNC_MS,
    formatNotice: (task) => formatExitNotice(task, proc.exitTail),
    stop: (force) => killProc(toolCallId, force)
  })

  ensureFstatTimer()

  void (async () => {
    let handle: ExecProcessHandle | null = null
    let spawnErr: Error | null = null
    try {
      const client = params.execClient ?? (await getDefaultExecClient())
      proc.execClient = client
      if (proc.stopRequested) {
        await finishTask(toolCallId, null, 'SIGTERM')
        return
      }
      // 无论本机还是远端执行环境，统一通过 `log_path: shuvix://tool-result/<sid>/<taskId>.log`
      // 由 shuvix-execd 在执行面原地解析并直写文件，零字节回拷控制面。
      handle = await client.execSpawn({
        argv: [invocation.file, ...invocation.args],
        cwd,
        env: spawnEnv,
        clear_env: !isRemote,
        merge_stderr: true,
        log_path: execdLogUri,
        kill_on_disconnect: true
      })
    } catch (err) {
      spawnErr = err instanceof Error ? err : new Error(String(err))
    }

    if (spawnErr || !handle) {
      const msg = spawnErr?.message ?? 'spawn failed'
      log.error(`spawn failed ${toolCallId}: ${msg}`)
      const failLine = `[spawn failed] ${msg}\n`
      proc.spawnFailureText = failLine
      if (proc.execClient) {
        try {
          await proc.execClient.writeBytes(execdLogUri, encoder.encode(failLine), {
            append: true,
            createDirs: true
          })
        } catch {
          /* 忽略 */
        }
      }
      await finishTask(toolCallId, -1, null)
      return
    }

    proc.handle = handle
    taskRegistry.update(toolCallId, { subject: { pid: handle.pid } })
    log.info(
      `start ${toolCallId} pid=${handle.pid} session=${sessionId} ` +
        `${background ? 'background' : 'sync'}: ${command.slice(0, 80)}`
    )

    if (proc.stopRequested) {
      void handle.kill('SIGKILL', true).catch(() => undefined)
    }

    const ev = await handle.waitExit()
    proc.logBytes = ev.log_bytes ?? null
    await finishTask(toolCallId, ev.exit_code, (ev.signal as NodeJS.Signals | null) ?? null)
  })()

  const timeoutMs = params.timeoutMs
  const outcome = await taskRegistry.join(
    toolCallId,
    background
      ? { maxWait: WARMUP_MS, onTimeout: 'detach' }
      : {
          maxWait: timeoutMs && timeoutMs > 0 ? timeoutMs : undefined,
          onTimeout: 'kill',
          killForce: true,
          signal: params.signal,
          onAbort: 'kill'
        }
  )
  const info = outcome && toBgTaskInfo(outcome.task)
  if (!info) throw new Error(`Command task ${toolCallId} vanished while starting`)

  if (outcome.kind === 'detached') {
    let logBytes = 0
    if (proc.execClient) {
      try {
        const st = await proc.execClient.stat(execdLogUri)
        if (st.exists) logBytes = st.size ?? 0
      } catch {
        /* 忽略 */
      }
    }
    return { kind: 'background', info, logBytes }
  }

  let size = proc.logBytes
  if (size === null && proc.execClient) {
    try {
      const st = await proc.execClient.stat(execdLogUri)
      size = st.exists ? (st.size ?? 0) : 0
    } catch {
      size = 0
    }
  }
  const totalBytes = size ?? 0

  if (totalBytes > INLINE_LOG_MAX_BYTES && proc.execClient) {
    // 零拷贝大结果：全文留在执行面 shuvix://tool-result/<taskId>.log，只拉首尾预览窗回控制面
    const preview = await readZeroCopyPreviewViaExec(proc.execClient, execdLogUri, totalBytes)
    log.info(
      `settled ${toolCallId} (zero-copy spill ${totalBytes}B) reason=${outcome.reason} exit=${info.exitCode}`
    )
    return {
      kind: 'settled',
      info,
      output: preview,
      spilled: { locator: logUri, bytes: totalBytes },
      reason: outcome.reason
    }
  }

  let output = ''
  if (totalBytes > 0 && proc.execClient) {
    try {
      const bytes = await readRangeViaExec(proc.execClient, execdLogUri, 0, totalBytes)
      output = sanitizeBinaryOutput(decoder.decode(bytes))
    } catch {
      output = proc.spawnFailureText ?? ''
    }
  } else if (proc.spawnFailureText) {
    output = proc.spawnFailureText
  }

  // 没进过面板的任务连日志一起销掉 —— 它在界面上从不存在，留着只是垃圾；
  // 进过面板的留着，那一行还要能展开看输出（用户点「移除」或「清空」时才收）
  if (!isAnnounced(toolCallId)) dismissBgTask(toolCallId)
  log.info(`settled ${toolCallId} reason=${outcome.reason} exit=${info.exitCode}`)
  return { kind: 'settled', info, output, reason: outcome.reason }
}

/** 这条任务进没进过面板（枢纽的 list 只给宣告过的） */
function isAnnounced(toolCallId: string): boolean {
  const task = taskRegistry.get(toolCallId)
  return !!task && taskRegistry.list(task.sessionId).some((t) => t.taskId === toolCallId)
}

/** 沙箱拒绝说明取日志尾部多少字节来判断 */
const SANDBOX_TAIL_BYTES = 16 * 1024

/**
 * 套了沙箱的命令失败时，判断是不是沙箱拦的，是就把说明追加进日志（见 sandbox/classify.ts）。
 * 用户主动停掉的不追究。任何异常都只记日志：这一步不能把一次正常的退出变成别的东西。
 */
async function annotateSandboxDenial(proc: BgProc, code: number | null): Promise<void> {
  if (!proc.sandbox || proc.stopRequested || !proc.execClient) return
  try {
    const tail = await readTailViaExec(proc.execClient, proc.execdLogUri, SANDBOX_TAIL_BYTES)
    const note = proc.sandbox.explain(tail, code)
    if (note) {
      const appended = `\n${note}\n`
      const bytes = encoder.encode(appended)
      await proc.execClient.writeBytes(proc.execdLogUri, bytes, {
        append: true,
        createDirs: true
      })
      if (proc.logBytes !== null) proc.logBytes += bytes.byteLength
    }
  } catch (err) {
    log.warn(`sandbox denial annotation failed: ${(err as Error).message}`)
  }
}

/** 进程退出：把结果交回枢纽（解挂等待者，没人等的话由枢纽发通知） */
async function finishTask(
  toolCallId: string,
  code: number | null,
  signal: NodeJS.Signals | null
): Promise<void> {
  const proc = procs.get(toolCallId)
  if (!proc) return
  if (proc.escalateTimer) {
    clearTimeout(proc.escalateTimer)
    proc.escalateTimer = null
  }
  const status = proc.stopRequested ? 'killed' : code === 0 ? 'done' : 'error'
  log.info(`exit ${toolCallId} status=${status} code=${code} signal=${signal}`)
  // 在 settle 之前：前台结果与后台退出通知都在之后读日志
  await annotateSandboxDenial(proc, code)
  proc.exitTail = await readTailViaExec(proc.execClient, proc.execdLogUri, NOTIFY_TAIL_BYTES)
  taskRegistry.settle(toolCallId, { status, subject: { exitCode: code, signal } })
  maybeStopFstatTimer()
}

// ─── 控制 ────────────────────────────────────────────

/**
 * 停止实现（注入给枢纽）。默认先 SIGINT 给进程清理机会，3 秒未退再 killProcessTree。
 * Windows 无进程组信号，直接走 taskkill /T /F。
 */
function killProc(toolCallId: string, force: boolean): void {
  const proc = procs.get(toolCallId)
  if (!proc) return
  proc.stopRequested = true
  const handle = proc.handle
  if (!handle) return

  if (force || process.platform === 'win32') {
    void handle.kill('SIGKILL', true).catch(() => undefined)
    return
  }

  void handle.kill('SIGINT', true).catch(() => undefined)
  proc.escalateTimer = setTimeout(() => {
    if (taskRegistry.get(toolCallId)?.endedAt === null) {
      log.warn(`escalate to SIGKILL ${toolCallId}`)
      void handle.kill('SIGKILL', true).catch(() => undefined)
    }
  }, KILL_ESCALATE_MS)
  proc.escalateTimer.unref?.()
}

/** 用户从面板停止任务（停完仍会通知智能体 —— 停它的不是它自己） */
export function stopBgTask(toolCallId: string, force = false): boolean {
  return taskRegistry.stop(toolCallId, { by: 'user', force })
}

/**
 * 智能体停掉本会话的一条后台任务（`shuvix task stop <pid>`，经 CLI 服务）。
 *
 * 为什么不让它自己 `kill -- -<pid>`：命令沙箱里每条命令是一个独立的 sandbox-exec 实例，
 * `signal (target same-sandbox)` 只够到自己这一条；能跨实例的 `(target others)` 实测连主进程、
 * Finder 这些不在沙箱里的同用户进程都够得到。所以停「上一条命令起的后台任务」交给宿主 ——
 * 与面板上的停止同一条路径，只是记为智能体自己停的（不再回头通知它）。
 */
export function stopBgTaskByAgent(
  sessionId: string,
  pid: number
): 'stopped' | 'not-found' | 'not-running' {
  // pid 会被复用：同一个 pid 可能对着一条早已结束的旧任务和一条正在跑的新任务，先认正在跑的
  const matches = listBgTasks(sessionId).filter((t) => t.pid === pid)
  const info = matches.find((t) => t.status === 'running') ?? matches.at(-1)
  if (!info) return 'not-found'
  if (info.status !== 'running') return 'not-running'
  return taskRegistry.stop(info.toolCallId, { by: 'agent' }) ? 'stopped' : 'not-running'
}

/**
 * 智能体按**任务 id** 停本会话的一条后台任务（`shuvix task stop <task id>`）。ssh 的远端任务没有本机 pid
 * （远端进程组号与本机 pid 会撞），启动回执给的是任务 id；本机任务也认这个 id（就是发起它的 tool call id）。
 */
export function stopTaskByAgentId(
  sessionId: string,
  taskId: string
): 'stopped' | 'not-found' | 'not-running' {
  const task = taskRegistry.get(taskId)
  if (!task || task.sessionId !== sessionId || task.kind !== 'bash') return 'not-found'
  if (task.endedAt !== null) return 'not-running'
  return taskRegistry.stop(taskId, { by: 'agent' }) ? 'stopped' : 'not-running'
}

/** 丢掉本地簿记（可选连日志文件一起删） */
function forget(toolCallId: string, opts: { removeLog?: boolean } = {}): void {
  const proc = procs.get(toolCallId)
  if (!proc) return
  if (proc.escalateTimer) clearTimeout(proc.escalateTimer)
  procs.delete(toolCallId)
  if (opts.removeLog && proc.execClient) {
    void proc.execClient.remove(proc.execdLogUri).catch(() => undefined)
  }
}

/** 移除一条已结束的任务（连同日志文件）。运行中的任务不移除 */
export function dismissBgTask(toolCallId: string): boolean {
  const remoteLog = remoteLogPathOf(toolCallId)
  if (!taskRegistry.dismiss(toolCallId)) return false
  forget(toolCallId, { removeLog: true })
  if (remoteLog) rmSync(remoteLog, { force: true })
  return true
}

/**
 * 清空会话内所有已结束的任务 —— **三类都清**（面板的「清空」按钮是整张表的）。
 * bash 那些顺带把日志文件删掉，其余的枢纽自己销账即可。
 */
export function clearFinishedBgTasks(sessionId: string): number {
  // 远端任务的本机镜像（没有 procs 条目）
  for (const task of taskRegistry.list(sessionId)) {
    if (task.endedAt === null) continue
    const remoteLog = remoteLogPathOf(task.taskId)
    if (remoteLog) rmSync(remoteLog, { force: true })
  }
  for (const [toolCallId, proc] of [...procs.entries()]) {
    if (proc.sessionId !== sessionId) continue
    if (taskRegistry.get(toolCallId)?.endedAt !== null) forget(toolCallId, { removeLog: true })
  }
  return taskRegistry.clearFinished(sessionId)
}

// ─── 级联清理 ────────────────────────────────────────

/**
 * 杀掉会话的全部任务并清空簿记（删除会话时调用）。
 * 日志文件不在此删除 —— sessionService.delete 会整目录 rm 掉 tool_results/<sid>。
 */
export function killBySession(sessionId: string): void {
  // 枢纽会对每条运行中的任务回调 killProc(force=true)，本地不再重复杀
  taskRegistry.killBySession(sessionId)
  for (const [toolCallId, proc] of [...procs.entries()]) {
    if (proc.sessionId === sessionId) forget(toolCallId)
  }
  maybeStopFstatTimer()
}

/** 应用退出：杀掉全部后台任务 */
export function killAllBgTasks(): void {
  taskRegistry.killAll()
  for (const toolCallId of [...procs.keys()]) forget(toolCallId)
  maybeStopFstatTimer()
}

// ─── 日志体检 ────────────────────────────────────────

/**
 * 输出不经 Node，字节数只能事后量。每 30s 对 running 任务经 ExecClient stat 一次：
 * 超告警阈值标记 logCapped（面板提示 + 计入退出通知），超硬上限直接停止。
 */
function checkLogSizes(): void {
  if (checkingLogSizes) return
  checkingLogSizes = true
  void (async () => {
    try {
      for (const [toolCallId, proc] of [...procs.entries()]) {
        const task = taskRegistry.get(toolCallId)
        if (!task || task.endedAt !== null || task.subject.kind !== 'bash') continue
        const client = proc.execClient
        if (!client) continue
        let size = 0
        try {
          const st = await client.stat(proc.execdLogUri)
          if (!st.exists) continue
          size = st.size ?? 0
        } catch {
          continue
        }
        if (!task.subject.logCapped && size >= LOG_WARN_BYTES) {
          taskRegistry.update(toolCallId, { subject: { logCapped: true } })
          log.warn(`log exceeds warn threshold ${toolCallId} size=${size}`)
        }
        if (size >= LOG_KILL_BYTES) {
          log.error(`log exceeds hard cap, stopping ${toolCallId} size=${size}`)
          // 按「用户停的」记 —— 智能体没停过它，这条结束必须通知到它
          stopBgTask(toolCallId, true)
        }
      }
    } finally {
      checkingLogSizes = false
    }
  })()
}

function ensureFstatTimer(): void {
  if (fstatTimer) return
  fstatTimer = setInterval(checkLogSizes, FSTAT_INTERVAL_MS)
  // 不要因为这个定时器把进程留住
  fstatTimer.unref?.()
}

function maybeStopFstatTimer(): void {
  if (!fstatTimer) return
  for (const toolCallId of procs.keys()) {
    if (taskRegistry.get(toolCallId)?.endedAt === null) return
  }
  clearInterval(fstatTimer)
  fstatTimer = null
}

// ─── 回执文案 ────────────────────────────────────────

/** 停止该任务的命令（逐字给模型，它不需要知道 pgid 是怎么来的） */
export function stopCommandFor(info: BgTaskInfo): string {
  // spawn 尚未回填 pid 时也必须是可执行的停止命令：task id 与 pid 走同一条宿主停止路径。
  if (info.pid <= 0) return `shuvix task stop ${info.toolCallId}`
  return process.platform === 'win32'
    ? `taskkill /T /F /PID ${info.pid}`
    : `shuvix task stop ${info.pid}`
}

/**
 * 停止命令的模板形态 —— 供参数 schema 描述使用（见 formatStartReceipt 关于指令归属的说明）。
 * 按 shell 而不是按当前平台给：设置页在任何平台上都要展示两个工具各自真实的描述。
 */
export function stopCommandHint(shell: ShellKind): string {
  // bash 不教 `kill`：沙箱里的命令发不出跨实例的信号（见 stopBgTaskByAgent），宿主代停在沙箱内外都能用
  return shell === 'powershell' ? 'taskkill /T /F /PID <pid>' : 'shuvix task stop <pid>'
}

/**
 * 启动回执 —— **只放模型无从得知的稳定事实**：pid、日志绝对路径，以及一个不引用内容的
 * 活性信号（预热窗口内已写入的字节数）。
 *
 * 刻意不放的四样，以及为什么：
 *
 *  - **日志内容采样（曾是尾部 5 行）**：t≈2s 的尾部是对启动输出的随机采样，与"命令成没
 *    成功"没有语义保证，却落在模型注意力最高的通道（工具结果）里 —— 一行 error 长相的
 *    启动噪音就足以把智能体带去排查一个不存在的问题；且结果永久留在上下文、每步重发，
 *    噪音会被一直重申。快速失败已由预热窗口的 settled 路径全量接住；readiness 则该由
 *    智能体在使用服务前 read 日志确认（这条引导写在 run_in_background 的参数 schema 里，
 *    走 prompt cache）。
 *  - **命令与 description**：模型自己刚写进 tool call 参数，纯重复。
 *  - **"用 read 读它 / 用 kill 停它" 这类指令**：指令属于参数 schema（每次请求随 tools 块
 *    发一份，走 prompt cache），不属于结果。工具结果会永久留在上下文里、被 agent loop
 *    每一步重发 —— 把用法说明写进结果等于按任务数征收永久 token 税。
 *  - **"其它还在跑的任务"**：那些任务自己的回执还在上下文里、pid 都带着；此处重列只多
 *    告诉模型"它们还活着"，而那正是退出通知（P4）负责的事。
 */
export function formatStartReceipt(info: BgTaskInfo, logBytes: number): string {
  const activity = logBytes > 0 ? `${logBytes} bytes of output so far` : 'no output yet'
  return `Background task started, pid ${info.pid} (${activity}). Output is being appended to:\n${info.logPath}`
}
