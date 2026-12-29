/**
 * `ShellCommandTool` 远程执行环境隔离语义与凭据边界单测（D-10）：
 *
 * - 按 `execEnv.isolated` 而非 `execEnv.isRemote` 决定命令客体的 `sandboxed` 与 `unconfinedReason`：
 *   - `isRemote: true, isolated: false`（如宿主机 / 非隔离容器 `shuvix-execd`）：
 *     不设 `sandboxed`、`unconfinedReason: 'remote'`、`details.sandbox: 'unsupported'`（触发 ask-on-command 审批）；
 *   - `isRemote: true, isolated: true`（如隔离容器 / Unkernel）：
 *     设 `sandboxed: true`、`unconfinedReason: ''`、`details.sandbox: 'confined'`；
 * - `isRemote: true` 时绝不向 `extraEnv` 注入 `SHUVIX_SESSION_KEY`（对比本机 `isRemote: false` 会注入）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BashToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { ExecClient } from '@shuvix/exec-client'
import { executeTool } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import type { ToolContext } from '../../services/toolContext'
import type { BgTaskInfo } from '../../services/bgTaskService'
import { CLI_SESSION_KEY_ENV } from '../../services/cliSession'

const mocks = vi.hoisted(() => ({
  enforceCommand: vi.fn(),
  runCommand: vi.fn(),
  runningBackgroundTasks: vi.fn(),
  planFor: vi.fn(),
  whyUnconfined: vi.fn(),
  sessionTempEnv: vi.fn(),
  sandboxEntries: vi.fn(),
  resolveToolExecEnv: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/shuvix-shellcmd-remote-test', isPackaged: false }
}))
vi.mock('../../services/toolContext', () => ({
  getDesktopSecurityContext: () => ({ enforceCommand: mocks.enforceCommand }),
  resolveProjectConfig: () => ({
    workingDirectory: '/local/w',
    envVars: { CUSTOM_VAR: '1' }
  }),
  TOOL_ABORTED: 'Aborted'
}))
vi.mock('../../services/acl', () => ({
  sessionAcl: { sandboxEntries: mocks.sandboxEntries }
}))
vi.mock('../../services/sandbox', () => ({
  planFor: mocks.planFor,
  sandboxGloballyActive: () => false,
  whyUnconfined: mocks.whyUnconfined,
  sessionTempEnv: mocks.sessionTempEnv
}))
vi.mock('../../services/bgTaskService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/bgTaskService')>()
  return {
    ...actual,
    runCommand: mocks.runCommand,
    runningBackgroundTasks: mocks.runningBackgroundTasks
  }
})
vi.mock('../toolExecEnv', () => ({
  resolveToolExecEnv: (...args: unknown[]) => mocks.resolveToolExecEnv(...args)
}))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))

import type { ResolvedSessionExecEnv } from '../toolExecEnv'
import { BashTool } from '../bash'

const SID = 'sess-shell-remote'
const CTX = { sessionId: SID, sandboxed: true } as ToolContext

function makeSettled(exitCode = 0, output = 'ok'): unknown {
  const info: BgTaskInfo = {
    toolCallId: 'tc-1',
    sessionId: SID,
    command: 'ls',
    description: 'List files',
    cwd: '/workspace/proj',
    pid: 1001,
    logPath: '/tmp/tc-1.log',
    status: 'exited',
    exitCode,
    signal: null,
    startedAt: 0,
    endedAt: 1,
    logCapped: false
  }
  return { kind: 'settled', info, output, reason: 'finished' }
}

function makeExecEnv(over: {
  isRemote: boolean
  isolated: boolean
  remoteCwd?: string
}): ResolvedSessionExecEnv {
  return {
    envId: 'host',
    kind: over.isRemote ? ('remote' as const) : ('host' as const),
    workspaceMode: 'native' as const,
    isolated: over.isolated,
    isRemote: over.isRemote,
    remoteCwd: over.remoteCwd,
    client: { tag: 'fake-client' } as unknown as ExecClient,
    sysInfo: null,
    mapHostPath: (p: string) => p,
    mapGuestPath: (p: string) => p
  }
}

beforeEach(() => {
  mocks.enforceCommand.mockReset().mockResolvedValue({ status: 'allowed' })
  mocks.runCommand.mockReset().mockResolvedValue(makeSettled())
  mocks.runningBackgroundTasks.mockReset().mockReturnValue([])
  mocks.planFor.mockReset().mockReturnValue(null)
  mocks.whyUnconfined.mockReset().mockReturnValue('disabled')
  mocks.sessionTempEnv.mockReset().mockReturnValue({ TMPDIR: '/tmp/local-sess' })
  mocks.sandboxEntries.mockReset().mockReturnValue([])
  mocks.resolveToolExecEnv.mockReset()
})

describe('ShellCommandTool 远程执行环境隔离与密钥边界（D-10）', () => {
  it('D-10 isRemote=true 且 isolated=false（宿主机/非隔离外部 execd）：客体不带 sandboxed、unconfinedReason=remote、不注入 SHUVIX_SESSION_KEY', async () => {
    mocks.resolveToolExecEnv.mockResolvedValue(
      makeExecEnv({ isRemote: true, isolated: false, remoteCwd: '/workspace/proj' })
    )

    const tool = new BashTool(CTX)
    const res = await executeTool(tool, 'tc-r1', {
      command: 'rm -rf ./tmp',
      description: 'Clean tmp'
    })

    // 1. 命令客体按 isolated=false 上报（触发 ask-on-command 审批）
    expect(mocks.enforceCommand).toHaveBeenCalledTimes(1)
    const [cmdObj] = mocks.enforceCommand.mock.calls[0] as [Record<string, unknown>]
    expect(cmdObj).toEqual({
      channel: 'bash',
      command: 'rm -rf ./tmp',
      cwd: '/workspace/proj',
      unconfinedReason: 'remote'
    })
    expect('sandboxed' in cmdObj).toBe(false)

    // 2. 不调用本机 planFor / sessionTempEnv
    expect(mocks.planFor).not.toHaveBeenCalled()
    expect(mocks.sessionTempEnv).not.toHaveBeenCalled()

    // 3. runCommand 的 extraEnv 绝不含 SHUVIX_SESSION_KEY，但保留项目 envVars 与 SHUVIX_SESSION_ID
    const runArg = mocks.runCommand.mock.calls[0][0] as {
      cwd: string
      isRemote: boolean
      extraEnv: Record<string, string>
      tempEnv: unknown
      sandbox: unknown
    }
    expect(runArg.cwd).toBe('/workspace/proj')
    expect(runArg.isRemote).toBe(true)
    expect(runArg.sandbox).toBeUndefined()
    expect(runArg.tempEnv).toBeUndefined()
    expect(runArg.extraEnv).toEqual({
      CUSTOM_VAR: '1',
      SHUVIX_SESSION_ID: SID
    })
    expect(CLI_SESSION_KEY_ENV in runArg.extraEnv).toBe(false)

    // 4. details.sandbox 为 unsupported（对应 remote unconfinedReason）
    expect((res.details as BashToolDetails).sandbox).toBe('unsupported')
  })

  it('D-10 isRemote=true 且 isolated=true（隔离容器/Unkernel）：客体带 sandboxed=true、unconfinedReason=""、details.sandbox=confined，仍绝不注入 SHUVIX_SESSION_KEY', async () => {
    mocks.resolveToolExecEnv.mockResolvedValue(
      makeExecEnv({ isRemote: true, isolated: true, remoteCwd: '/workspace/sandbox' })
    )

    const tool = new BashTool(CTX)
    const res = await executeTool(tool, 'tc-r2', {
      command: 'npm test',
      description: 'Run tests'
    })

    const [cmdObj] = mocks.enforceCommand.mock.calls[0] as [Record<string, unknown>]
    expect(cmdObj).toEqual({
      channel: 'bash',
      command: 'npm test',
      cwd: '/workspace/sandbox',
      sandboxed: true,
      unconfinedReason: ''
    })

    const runArg = mocks.runCommand.mock.calls[0][0] as {
      extraEnv: Record<string, string>
    }
    expect(CLI_SESSION_KEY_ENV in runArg.extraEnv).toBe(false)
    expect((res.details as BashToolDetails).sandbox).toBe('confined')
  })

  it('D-10 对比：本机执行环境（isRemote=false）正常注入 SHUVIX_SESSION_KEY', async () => {
    mocks.resolveToolExecEnv.mockResolvedValue(makeExecEnv({ isRemote: false, isolated: false }))

    const tool = new BashTool({ sessionId: SID, sandboxed: false } as ToolContext)
    await executeTool(tool, 'tc-l1', {
      command: 'echo hi',
      description: 'Echo'
    })

    const runArg = mocks.runCommand.mock.calls[0][0] as {
      isRemote: boolean
      extraEnv: Record<string, string>
    }
    expect(runArg.isRemote).toBe(false)
    expect(typeof runArg.extraEnv[CLI_SESSION_KEY_ENV]).toBe('string')
    expect(runArg.extraEnv[CLI_SESSION_KEY_ENV].length).toBeGreaterThan(0)
  })
})
