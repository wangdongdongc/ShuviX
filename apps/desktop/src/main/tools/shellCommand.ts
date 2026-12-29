/**
 * 命令工具的共用实现 —— `bash`（macOS / Linux）与 `powershell`（Windows）是两个工具、同一条路径：
 * 安全询问（enforceCommand）→ bgTaskService.runCommand（前台 / 后台同一次 spawn）→ 输出折叠。
 * 两者只差 shell、发给模型的描述，以及 PowerShell 的命令行长度上限。
 *
 * 为什么是两个工具而不是一个按平台换描述的 `shell` 工具：工具名本身就是给模型的第一个语法
 * 信号 —— 一个叫 bash 的工具，模型就写 bash；在 Windows 上它想写的是 PowerShell，
 * 于是就会在 bash 里再套一层 `powershell -Command "…"`，`$` 被外层展开掉。
 * 哪个工具在哪个平台上存在由注册表的 `platforms` 决定（见 toolRegistry）。
 */

import { bool, num, obj, opt, str, type Schema } from '@earendil-works/pi-schema'
import {
  BaseTool,
  callOwnerOf,
  spilledDiagnostic,
  type ToolCallScope,
  type UnconfinedReason
} from '@shuvix/agent-runtime'
import type { ToolResult } from '@shuvix/agent-runtime'
import type { BashToolDetails, ShellSandboxState } from '@shuvix/chat-protocol/types/chatMessage'
import { collapseProgressOutput, type ShellKind } from '../utils/toolUtils/shell'
import {
  getDesktopSecurityContext,
  resolveProjectConfig,
  TOOL_ABORTED,
  type ToolContext
} from '../services/toolContext'
import { planFor, sessionTempEnv, whyUnconfined, type SandboxPlan } from '../services/sandbox'
import { sessionAcl } from '../services/acl'
import { CLI_SESSION_KEY_ENV, cliSessionKey } from '../services/cliSession'
import {
  runCommand,
  runningBackgroundTasks,
  stopCommandFor,
  formatStartReceipt,
  MAX_RUNNING_PER_SESSION
} from '../services/bgTaskService'
import {
  resolveToolExecEnv as resolveSessionExecEnv,
  type ResolvedSessionExecEnv
} from './toolExecEnv'

/** 默认超时时间（秒） */
export const DEFAULT_TIMEOUT = 120

export interface ShellCommandParams {
  command: string
  description: string
  timeout?: number
  run_in_background?: boolean
  /** 只在本会话启用沙箱时出现在 schema 里（见 shellCommandParamsSchema 的 sandbox 参数） */
  dangerouslyDisableSandbox?: boolean
}

/**
 * `dangerouslyDisableSandbox` 在类型上恒为可选字段；运行时只有沙箱启用的工具实例才真的带它 ——
 * 提示词绝不能指向 agent 没有的东西。
 */
export type ShellCommandParamsSchema = Schema<ShellCommandParams>

/**
 * 越界参数的说明。名字刻意沿用 Claude Code 的 `dangerouslyDisableSandbox`（camelCase，与
 * `run_in_background` 不一致）：模型对这个名字最熟，不用再学一遍。
 */
const DISABLE_SANDBOX_PARAM =
  "Run this command outside the sandbox, with the user's full privileges. Use it for anything beyond simple work inside the working directory (see the tool description) — set it on the first attempt rather than trying confined first. An automatic reviewer checks the command, and the user may be asked to approve."

/** 参数 schema —— 字段两个工具一致，只有 command 与 run_in_background 的说明因 shell 而异 */
export function shellCommandParamsSchema(text: {
  command: string
  runInBackground: string
  /** 本工具实例的命令在沙箱里跑：带上越界参数 */
  sandboxed?: boolean
}): ShellCommandParamsSchema {
  const base = {
    command: str({ description: text.command }),
    description: str({
      description: 'Brief description of what this command does and why.'
    }),
    timeout: opt(
      num({
        description: `Command timeout in seconds (default: ${DEFAULT_TIMEOUT}s). Increase for long-running commands. Pass 0 for no time limit.`
      })
    ),
    run_in_background: opt(
      bool({
        // 用法说明留在此处（随 tools 块每次请求发一份、走 prompt cache），
        // 不进工具结果 —— 结果会永久留在上下文并被每一步重发。见 formatStartReceipt。
        description: text.runInBackground
      })
    )
  }
  if (text.sandboxed) {
    return obj({
      ...base,
      dangerouslyDisableSandbox: opt(bool({ description: DISABLE_SANDBOX_PARAM }))
    }) as ShellCommandParamsSchema
  }
  return obj(base) as ShellCommandParamsSchema
}

/**
 * 这条命令为什么没进沙箱 —— 上报到命令客体（`unconfinedReason`），审查员据此分得清「模型申请越界」
 * 与「这台机器本来就没有沙箱」。工具实例是否套沙箱在构造时固定（锁里的钉子，见 bash.ts），「没套」
 * 的原因取 whyUnconfined 的答案，信息性质，不参与是否询问的判定（那只看 sandboxed）。
 */
function unconfinedReasonOf(
  spec: ShellCommandToolSpec,
  escalate: boolean,
  plan: SandboxPlan | null
): UnconfinedReason {
  if (plan) return ''
  if (escalate) return 'escalated'
  // 按会话固定成沙箱模式、这一次却做不出计划：工作区不适合、临时目录建不了、探测失败
  if (spec.sandboxed === true) return 'unavailable'
  // PowerShell 没有沙箱后端
  if (spec.shell !== 'bash') return 'unsupported'
  return whyUnconfined()
}

/** 工具卡上的沙箱标记：圈住了 = confined，否则就是没圈住的原因（ssh 的 remote 走不到这里） */
function sandboxStateOf(reason: UnconfinedReason): ShellSandboxState {
  if (reason === '') return 'confined'
  if (reason === 'remote') return 'unsupported'
  return reason
}

export interface ShellCommandToolSpec {
  shell: ShellKind
  label: string
  description: string
  parameters: ShellCommandParamsSchema
  /**
   * 询问用户之前的拒绝（如 PowerShell 的命令行长度上限）：返回给模型的说明，或 null 放行。
   * 放在询问之前 —— 不该让用户批准一条注定跑不起来的命令。
   */
  reject?: (command: string) => string | null
  /**
   * 本工具实例的命令套沙箱（bash 构造时固定，见 bash.ts 的 ctx.sandboxed）。为 true 时 schema
   * 带 `dangerouslyDisableSandbox`、描述写明受限范围；powershell 目前恒为 false（没有后端）。
   */
  sandboxed?: boolean
}

export class ShellCommandTool extends BaseTool<ShellCommandParamsSchema> {
  readonly name: string
  readonly label: string
  readonly description: string
  readonly parameters: ShellCommandParamsSchema

  constructor(
    private ctx: ToolContext,
    private spec: ShellCommandToolSpec
  ) {
    super()
    this.name = spec.shell
    this.label = spec.label
    this.description = spec.description
    this.parameters = spec.parameters
  }

  async preExecute(): Promise<void> {
    /* no-op */
  }

  /** 安全检查 — 条件性询问是动态的，留在 executeInternal 中 */
  protected async securityCheck(): Promise<void> {
    /* no-op */
  }

  private details(extra: Omit<BashToolDetails, 'type' | 'truncated'>): BashToolDetails {
    return { type: this.spec.shell, truncated: false, ...extra }
  }

  protected async executeInternal(
    toolCallId: string,
    params: ShellCommandParams,
    signal?: AbortSignal,
    call?: ToolCallScope
  ): Promise<ToolResult<BashToolDetails>> {
    const timeout = params.timeout ?? DEFAULT_TIMEOUT
    const config = resolveProjectConfig(this.ctx.sessionId)
    const execEnv = await resolveSessionExecEnv(this.ctx.sessionId)
    const effectiveCwd = execEnv.isRemote
      ? (execEnv.remoteCwd ?? '/home/user')
      : config.workingDirectory

    const rejected = this.spec.reject?.(params.command)
    if (rejected) {
      return {
        content: [{ type: 'text', text: rejected }],
        details: this.details({ exitCode: -1, cwd: effectiveCwd })
      }
    }

    // 沙箱：仅对本机宿主机生效（远程运行环境本身即独立隔离容器/VM）
    const escalate =
      !execEnv.isRemote && this.spec.sandboxed === true && params.dangerouslyDisableSandbox === true
    const plan =
      !execEnv.isRemote && this.spec.sandboxed === true && !escalate
        ? planFor({
            sessionId: this.ctx.sessionId,
            workingDirectory: effectiveCwd,
            entries: sessionAcl.sandboxEntries(this.ctx.sessionId),
            offerEscalation: true
          })
        : null

    const unconfinedReason: UnconfinedReason = execEnv.isRemote
      ? execEnv.isolated
        ? ''
        : 'remote'
      : unconfinedReasonOf(this.spec, escalate, plan)
    const sandbox = sandboxStateOf(unconfinedReason)

    // 是否询问由安全模块决定：内置 ask-on-command 只问没被圈住的命令（sandboxed=false）。
    // 注意：按环境显式 `isolated` 属性而非 `isRemote` 判定 —— 连接宿主机或未隔离外部 execd 时仍应走命令审批！
    const outcome = await getDesktopSecurityContext(this.ctx).enforceCommand(
      // cwd 供安全模块把重定向目标解析成绝对路径
      {
        channel: this.spec.shell,
        command: params.command,
        cwd: effectiveCwd,
        ...(plan || execEnv.isolated ? { sandboxed: true } : {}),
        unconfinedReason
      },
      {
        toolCallId,
        // 询问与审查按 durable tool task 认人（provider 的 toolCallId 会话内可能重复）
        ...callOwnerOf(call),
        toolName: this.spec.shell,
        description: params.description,
        // 询问点的审查随工具调用一起中止（用户点停止时不必等审查超时）
        signal,
        // 后台任务的询问卡片要标出来 —— 用户批准的是个不会自动结束的进程
        background: params.run_in_background === true,
        // 申请了不受限运行：卡片标「完全访问」—— 平时沙箱里的命令不问，出现询问说明它要的更多
        ...(escalate ? { unsandboxed: true } : {}),
        abortError: TOOL_ABORTED,
        // 用户选择"其它":不执行命令,把反馈文本作为正常 tool result 返回给 AI
        onOther: 'return',
        // fail-closed：ask 且无询问通道 → 拒绝（桌面 root/派生 agent 恒有通道；
        // 此分支只防御未来的无通道调用方）
        missingChannel: 'deny'
      }
    )
    if (outcome.status === 'feedback') {
      return {
        content: [
          {
            type: 'text',
            text: `Command was not executed. User responded with feedback instead:\n${outcome.text}`
          }
        ],
        details: this.details({ exitCode: -1 })
      }
    }

    // 仅本机执行环境注入 SHUVIX_SESSION_KEY 给同机 shuvix-cli（远端容器/宿主机没有控制面 cliServer socket，不外泄密钥）
    const extraEnv = execEnv.isRemote
      ? {
          ...config.envVars,
          SHUVIX_SESSION_ID: this.ctx.sessionId
        }
      : {
          ...config.envVars,
          SHUVIX_SESSION_ID: this.ctx.sessionId,
          [CLI_SESSION_KEY_ENV]: cliSessionKey(this.ctx.sessionId)
        }
    // 没进沙箱的命令也用本会话的临时目录（受限的那份随计划给）：系统提示词让模型把临时文件放这里，
    // mktemp 之类就不该落到另一个地方
    const tempEnv =
      execEnv.isRemote || plan ? undefined : (sessionTempEnv(this.ctx.sessionId) ?? undefined)

    if (params.run_in_background) {
      return this.runInBackground(
        toolCallId,
        params,
        effectiveCwd,
        extraEnv,
        plan,
        tempEnv,
        sandbox,
        execEnv
      )
    }

    // 同步形态 —— 与后台形态**同一条 spawn 路径**，只是等待策略不同（见 bgTaskService.runCommand）。
    // 跑够阈值它也会进后台任务面板：能看实时输出，也能被用户从那里停掉。
    const run = await runCommand({
      sessionId: this.ctx.sessionId,
      toolCallId,
      shell: this.spec.shell,
      command: params.command,
      description: params.description,
      cwd: effectiveCwd,
      extraEnv,
      sandbox: plan ?? undefined,
      tempEnv,
      execClient: execEnv.client,
      isRemote: execEnv.isRemote,
      background: false,
      timeoutMs: timeout > 0 ? timeout * 1000 : 0,
      signal
    })
    // 同步形态不会转后台（onTimeout 是 kill），这里恒为 settled
    if (run.kind !== 'settled') throw new Error('Command unexpectedly detached')
    if (run.reason === 'abort') throw new Error(TOOL_ABORTED)

    // 折叠进度输出（仅匹配进度类命令时生效）
    let text = run.spilled ? run.output : collapseProgressOutput(run.output, params.command)
    const exitCode = run.reason === 'timeout' ? 124 : (run.info.exitCode ?? 1)
    if (run.reason === 'timeout') {
      text += `\n\n[Command timed out (${timeout}s)]`
    } else if (exitCode !== 0) {
      text += `\n\n[Exit code: ${exitCode}]`
    }

    if (run.spilled) {
      return {
        content: [{ type: 'text' as const, text }],
        details: {
          ...this.details({ exitCode, cwd: effectiveCwd, sandbox }),
          truncated: true,
          persisted: true
        },
        diagnostics: [spilledDiagnostic(run.spilled.bytes, run.spilled.locator)]
      }
    }

    // 输出长度的截断/落盘统一由 wrapToolOutput 在构建工具时处理
    return {
      content: [{ type: 'text' as const, text }],
      details: this.details({ exitCode, cwd: effectiveCwd, sandbox })
    }
  }

  /**
   * 后台形态 —— 进程脱离本次工具调用存活，输出由 OS 直接写 tool_results 下的日志文件。
   *
   * 刻意**不传 signal**：用户点「停止生成」不该杀后台任务，这正是后台的意义。
   * 任务只在删除会话 / 应用退出时被级联杀（见 bgTaskService）。
   */
  private async runInBackground(
    toolCallId: string,
    params: { command: string; description: string },
    cwd: string,
    extraEnv: Record<string, string>,
    plan: SandboxPlan | null,
    tempEnv: Record<string, string> | undefined,
    sandbox: ShellSandboxState,
    execEnv: ResolvedSessionExecEnv
  ): Promise<ToolResult<BashToolDetails>> {
    const sessionId = this.ctx.sessionId

    const running = runningBackgroundTasks(sessionId)
    if (running.length >= MAX_RUNNING_PER_SESSION) {
      const text = [
        `Too many background tasks in this session (${running.length}/${MAX_RUNNING_PER_SESSION}).`,
        'Stop one before starting another:',
        ...running.map((task) => `  ${stopCommandFor(task)}   # ${task.description}`)
      ].join('\n')
      return {
        content: [{ type: 'text', text }],
        details: this.details({ exitCode: -1, cwd })
      }
    }

    const started = await runCommand({
      sessionId,
      toolCallId,
      shell: this.spec.shell,
      command: params.command,
      description: params.description,
      cwd,
      extraEnv,
      sandbox: plan ?? undefined,
      tempEnv,
      execClient: execEnv.client,
      isRemote: execEnv.isRemote,
      background: true
    })

    // 预热窗口内就退出了（打错命令 / 缺依赖）→ 按前台形态回话，不留后台条目
    if (started.kind === 'settled') {
      const exitCode = started.info.exitCode ?? 1
      let text = started.spilled
        ? started.output
        : collapseProgressOutput(started.output, params.command)
      if (exitCode !== 0) text += `\n\n[Exit code: ${exitCode}]`
      if (started.spilled) {
        return {
          content: [{ type: 'text' as const, text }],
          details: {
            ...this.details({ exitCode, cwd, sandbox }),
            truncated: true,
            persisted: true
          },
          diagnostics: [spilledDiagnostic(started.spilled.bytes, started.spilled.locator)]
        }
      }
      return {
        content: [{ type: 'text' as const, text }],
        details: this.details({ exitCode, cwd, sandbox })
      }
    }

    return {
      content: [
        { type: 'text' as const, text: formatStartReceipt(started.info, started.logBytes) }
      ],
      // exitCode 0 = 启动成功（非命令结果）；background 标记让 UI 走后台形态
      details: this.details({ exitCode: 0, cwd, background: true, sandbox })
    }
  }
}

/**
 * run_in_background 说明里与 shell 无关的部分 —— 两个工具各自补上「别自己脱离 / 重定向」与
 * 「把回答写进命令里」的具体写法。
 */
export function backgroundParamDescription(parts: {
  stopHint: string
  noDetach: string
  answersInline: string
}): string {
  return (
    'Run the command as a background task of this session, with no timeout (dev servers, ' +
    'watchers, long builds). Returns a pid and a log file path at once, with no output: ' +
    '`read` the log to confirm the task is ready and whenever you need its output (no ' +
    `approval needed); stop it with \`${parts.stopHint}\`. ` +
    `Write the command as you would in the foreground: ${parts.noDetach} — the tracked ` +
    'process would exit at once and the task could no longer be stopped. ' +
    `The task has no stdin, so put any answers in the command itself (${parts.answersInline}). ` +
    'A command that needs a person at a terminal (a password, a TTY-only prompt) cannot run ' +
    'here or in the foreground: give the user the exact command to run in their own terminal.'
  )
}
