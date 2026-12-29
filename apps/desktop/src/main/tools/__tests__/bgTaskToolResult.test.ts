/**
 * TR-CMD-01 ~ TR-CMD-05 —— `bgTaskService` 与 `ShellCommandTool` 执行面日志与零拷贝大结果单测。
 *
 * 覆盖：
 * - TR-CMD-01: 前台小输出命令（<= 50 KiB）走 `log_path: shuvix://tool-result/<sid>/<taskId>.log`，
 *   退出读回全文、不触发 spilled、未进面板时删除执行面临时日志；
 * - TR-CMD-02: 前台超大输出命令（> 50 KiB）零拷贝，仅经 readBytes 拉首 4KB + 尾 4KB、保留执行面日志，
 *   `ShellCommandTool` 透出 `spilledDiagnostic` 与 `details: { truncated: true, persisted: true }`；
 * - TR-CMD-03: 无换行符 100KB 单行与 UTF-8 多字节跨越 4096B 切分点，预览不抛错、省略字节数正确且控制字符被消毒；
 * - TR-CMD-04: 后台任务启动回执、按字节范围增量轮询（缺省/越界/已删）、退出通知、dismiss / clearFinished 删执行面日志；
 * - TR-CMD-05: `execSpawn` 抛错兜底（追加 `[spawn failed]` 到 `execdLogUri`，即使 writeBytes 也失败仍返回 `spawnFailureText`）。
 */
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type {
  ExecClient,
  ExecExitEvent,
  ExecProcessHandle,
  ExecSpawnParams
} from '@shuvix/exec-client'
import { spillLocatorOf } from '@shuvix/agent-runtime'
import { executeTool } from '@shuvix/agent-runtime/tools/testing/invokeTool'

const STAMP = Date.now()
const USER_DATA_DIR = join(tmpdir(), `shuvix-bgtask-tr-${STAMP}`)

vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA_DIR, isPackaged: false, getVersion: () => '9.9.9' }
}))

let mockExecEnvClient: ExecClient | null = null

vi.mock('../toolExecEnv', () => ({
  resolveToolExecEnv: vi.fn(async () => ({
    envId: 'remote-test',
    kind: 'remote',
    workspaceMode: 'native',
    isolated: true,
    isRemote: true,
    remoteCwd: '/workspace/proj',
    client: mockExecEnvClient,
    sysInfo: { shell: '/bin/sh' },
    mapHostPath: (p: string) => p,
    mapGuestPath: (p: string) => p
  }))
}))

vi.mock('../../services/toolContext', () => ({
  TOOL_ABORTED: 'Aborted',
  resolveProjectConfig: vi.fn(() => ({ workingDirectory: '/workspace/proj', envVars: {} })),
  getDesktopSecurityContext: vi.fn(() => ({
    enforceCommand: vi.fn(async () => ({ status: 'allow' }))
  }))
}))

vi.mock('../../services/sandbox', () => ({
  planFor: vi.fn(() => null),
  sessionTempEnv: vi.fn(() => null),
  whyUnconfined: vi.fn(() => 'unsupported')
}))

vi.mock('../../services/acl', () => ({
  sessionAcl: { sandboxEntries: vi.fn(() => []) }
}))

vi.mock('../../services/cliSession', () => ({
  CLI_SESSION_KEY_ENV: 'SHUVIX_SESSION_KEY',
  cliSessionKey: vi.fn(() => 'mock-key')
}))

import {
  runCommand,
  readBgTaskLog,
  formatStartReceipt,
  dismissBgTask,
  clearFinishedBgTasks,
  setBgTaskNotifier,
  killAllBgTasks
} from '../../services/bgTaskService'
import { ShellCommandTool, shellCommandParamsSchema } from '../shellCommand'
import type { ToolContext } from '../../services/toolContext'

const encoder = new TextEncoder()

interface FakeExecdHarness {
  client: ExecClient
  files: Map<string, Uint8Array>
  spawnCalls: ExecSpawnParams[]
  readCalls: Array<{ path: string; offset: number; length: number }>
  removeCalls: string[]
  writeCalls: Array<{ path: string; bytes: Uint8Array; opts?: unknown }>
  totalBytesRead: () => number
}

function createFakeExecd(
  opts: {
    onSpawn?: (
      params: ExecSpawnParams,
      files: Map<string, Uint8Array>
    ) => Promise<{ pid?: number; exitPromise: Promise<ExecExitEvent> }>
    failWrite?: Error
  } = {}
): FakeExecdHarness {
  const files = new Map<string, Uint8Array>()
  const spawnCalls: ExecSpawnParams[] = []
  const readCalls: Array<{ path: string; offset: number; length: number }> = []
  const removeCalls: string[] = []
  const writeCalls: Array<{ path: string; bytes: Uint8Array; opts?: unknown }> = []

  const client = {
    info: { shell: '/bin/sh' },
    execSpawn: vi.fn(async (params: ExecSpawnParams): Promise<ExecProcessHandle> => {
      spawnCalls.push(params)
      if (!opts.onSpawn) {
        throw new Error('onSpawn not configured')
      }
      const { pid = 4242, exitPromise } = await opts.onSpawn(params, files)
      return {
        procId: 1,
        pid,
        kill: vi.fn(async () => undefined),
        waitExit: () => exitPromise
      } as unknown as ExecProcessHandle
    }),
    stat: vi.fn(async (path: string) => {
      const data = files.get(path)
      if (!data) return { exists: false }
      return { exists: true, is_file: true, size: data.byteLength, mtime_ms: Date.now() }
    }),
    readBytes: vi.fn(async (path: string, offset = 0, length = 65536) => {
      readCalls.push({ path, offset, length })
      const data = files.get(path)
      if (!data) throw new Error(`ENOENT: ${path}`)
      const end = Math.min(data.byteLength, offset + length)
      const slice = offset >= data.byteLength ? new Uint8Array(0) : data.slice(offset, end)
      return {
        data: slice,
        bytes_read: slice.byteLength,
        total_size: data.byteLength,
        eof: end >= data.byteLength
      }
    }),
    writeBytes: vi.fn(
      async (
        path: string,
        data: Uint8Array,
        writeOpts?: { append?: boolean; createDirs?: boolean }
      ) => {
        writeCalls.push({ path, bytes: new Uint8Array(data), opts: writeOpts })
        if (opts.failWrite) throw opts.failWrite
        const prev = writeOpts?.append ? files.get(path) : undefined
        if (prev) {
          const merged = new Uint8Array(prev.byteLength + data.byteLength)
          merged.set(prev, 0)
          merged.set(data, prev.byteLength)
          files.set(path, merged)
        } else {
          files.set(path, new Uint8Array(data))
        }
        return { bytes_written: data.byteLength, mtime_ms: Date.now() }
      }
    ),
    remove: vi.fn(async (path: string) => {
      removeCalls.push(path)
      files.delete(path)
    })
  } as unknown as ExecClient

  return {
    client,
    files,
    spawnCalls,
    readCalls,
    removeCalls,
    writeCalls,
    totalBytesRead: () => readCalls.reduce((sum, c) => sum + c.length, 0)
  }
}

let seq = 0
const nextCallId = (prefix: string): string => `${prefix}-${STAMP}-${++seq}`

afterEach(() => {
  vi.useRealTimers()
  killAllBgTasks()
  setBgTaskNotifier(() => undefined)
  mockExecEnvClient = null
})

afterAll(() => {
  rmSync(USER_DATA_DIR, { recursive: true, force: true })
})

describe('TR-CMD: bgTaskService 与 ShellCommandTool 执行面日志与零拷贝', () => {
  it('TR-CMD-01: 前台小输出命令（<= 50 KiB）写执行面日志、读回全文、不触发 spilled 且未进面板时删除临时日志', async () => {
    const sid = 'sess-cmd-01'
    const taskId = nextCallId('cmd01')
    const payload = 'hello stdout\nhello stderr\n'
    const payloadBytes = encoder.encode(payload)

    const execd = createFakeExecd({
      onSpawn: async (params, files) => {
        files.set(params.log_path!, payloadBytes)
        return {
          pid: 1001,
          exitPromise: Promise.resolve({
            proc_id: 1,
            exit_code: 0,
            signal: null,
            log_bytes: payloadBytes.byteLength
          })
        }
      }
    })

    const outcome = await runCommand({
      sessionId: sid,
      toolCallId: taskId,
      shell: 'bash',
      command: 'echo hello',
      description: 'small output',
      cwd: '/workspace/proj',
      background: false,
      execClient: execd.client,
      isRemote: true
    })

    const expectedExecdUri = `shuvix://tool-result/${sid}/${taskId}.log`
    expect(execd.spawnCalls).toHaveLength(1)
    expect(execd.spawnCalls[0].log_path).toBe(expectedExecdUri)

    expect(outcome.kind).toBe('settled')
    if (outcome.kind !== 'settled') return
    expect(outcome.output).toBe(payload)
    expect(outcome.spilled).toBeUndefined()
    expect(outcome.info.exitCode).toBe(0)

    // 未进面板的任务退出后立即删除执行面临时日志
    await Promise.resolve()
    expect(execd.removeCalls).toContain(expectedExecdUri)
    expect(execd.files.has(expectedExecdUri)).toBe(false)
  })

  it('TR-CMD-02: 前台超大输出命令（> 50 KiB）零拷贝，仅拉首尾 4KB、保留执行面日志，ShellCommandTool 透出 spilledDiagnostic', async () => {
    const sid = 'sess-cmd-02'
    const taskId = nextCallId('cmd02')
    const lines: string[] = []
    let len = 0
    let idx = 0
    while (len < 200_000) {
      const line = `line-${String(idx++).padStart(5, '0')}: ${'x'.repeat(80)}\n`
      lines.push(line)
      len += line.length
    }
    const bigBytes = encoder.encode(lines.join('')).slice(0, 200_000)
    expect(bigBytes.byteLength).toBe(200_000)

    const execd = createFakeExecd({
      onSpawn: async (params, files) => {
        files.set(params.log_path!, bigBytes)
        return {
          pid: 1002,
          exitPromise: Promise.resolve({
            proc_id: 1,
            exit_code: 0,
            signal: null,
            log_bytes: bigBytes.byteLength
          })
        }
      }
    })

    // 1. 直接验证 bgTaskService.runCommand 零拷贝行为
    const outcome = await runCommand({
      sessionId: sid,
      toolCallId: taskId,
      shell: 'bash',
      command: 'gen-200k',
      description: 'large output',
      cwd: '/workspace/proj',
      background: false,
      execClient: execd.client,
      isRemote: true
    })

    const expectedExecdUri = `shuvix://tool-result/${sid}/${taskId}.log`
    const expectedLogicalUri = `shuvix://tool-result/${taskId}.log`

    expect(outcome.kind).toBe('settled')
    if (outcome.kind !== 'settled') return
    expect(outcome.spilled).toEqual({ locator: expectedLogicalUri, bytes: 200_000 })
    expect(outcome.output).toContain('bytes omitted')
    // 仅按小窗口拉取（finishTask 尾窗 + 零拷贝首 4KB + 尾 4KB），绝不整份拉取 200KB
    expect(execd.totalBytesRead()).toBeLessThan(20_000)
    expect(execd.readCalls).toContainEqual({ path: expectedExecdUri, offset: 0, length: 4096 })
    expect(execd.readCalls).toContainEqual({
      path: expectedExecdUri,
      offset: 200_000 - 4096,
      length: 4096
    })
    // 保留执行面日志文件（不 remove）
    expect(execd.removeCalls).toHaveLength(0)
    expect(execd.files.has(expectedExecdUri)).toBe(true)
    // 控制面本地 tool_results 目录不落盘 200KB 输出日志（仅可有 UI 用的 .invocation.txt 元数据）
    expect(existsSync(join(USER_DATA_DIR, 'tool_results', sid, `${taskId}.log`))).toBe(false)

    // 2. 验证 ShellCommandTool 透出 spilledDiagnostic 与 details: { truncated: true, persisted: true }
    const toolTaskId = nextCallId('cmd02tool')
    const execd2 = createFakeExecd({
      onSpawn: async (params, files) => {
        files.set(params.log_path!, bigBytes)
        return {
          pid: 1003,
          exitPromise: Promise.resolve({
            proc_id: 2,
            exit_code: 0,
            signal: null,
            log_bytes: bigBytes.byteLength
          })
        }
      }
    })
    mockExecEnvClient = execd2.client

    const tool = new ShellCommandTool({ sessionId: sid } as ToolContext, {
      shell: 'bash',
      label: 'Bash',
      description: 'bash',
      parameters: shellCommandParamsSchema({ command: 'cmd', runInBackground: 'bg' })
    })
    const res = await executeTool(tool, toolTaskId, { command: 'gen-200k', description: 'big' })
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy()
    const details = res.details as { truncated?: boolean; persisted?: boolean } | undefined
    expect(details?.truncated).toBe(true)
    expect(details?.persisted).toBe(true)
    expect(res.diagnostics).toHaveLength(1)
    expect(res.diagnostics?.[0].code).toBe('spilled')
    expect(spillLocatorOf(res.diagnostics?.[0])).toBe(`shuvix://tool-result/${toolTaskId}.log`)
  })

  it('TR-CMD-03: 无换行符 100KB 单行与 UTF-8 多字节跨越 4096B 切分点，预览不抛错、省略字节数正确且控制字符被消毒', async () => {
    const sid = 'sess-cmd-03'

    // Case A: 单行 100KB 无换行符，首尾混入不可见控制字符 (\x00, \x07, \x1b[31m)
    const singleLine = `\x07START_${'A'.repeat(100_000)}_END\x00`
    const singleBytes = encoder.encode(singleLine)
    const execdA = createFakeExecd({
      onSpawn: async (params, files) => {
        files.set(params.log_path!, singleBytes)
        return {
          pid: 2001,
          exitPromise: Promise.resolve({
            proc_id: 1,
            exit_code: 0,
            signal: null,
            log_bytes: singleBytes.byteLength
          })
        }
      }
    })

    const resA = await runCommand({
      sessionId: sid,
      toolCallId: nextCallId('cmd03a'),
      shell: 'bash',
      command: 'single-line',
      description: 'no newlines',
      cwd: '/workspace/proj',
      background: false,
      execClient: execdA.client,
      isRemote: true
    })
    expect(resA.kind).toBe('settled')
    if (resA.kind !== 'settled') return
    expect(resA.spilled?.bytes).toBe(singleBytes.byteLength)
    const expectedOmittedA = singleBytes.byteLength - 4096 - 4096
    expect(resA.output).toContain(`[${expectedOmittedA} bytes omitted]`)
    expect(resA.output).toContain('START_')
    expect(resA.output).toContain('_END')
    // 控制字符已被 sanitizeBinaryOutput 清除
    expect(resA.output).not.toContain('\x07')
    expect(resA.output).not.toContain('\x00')

    // Case B: 中文 3 字节 UTF-8 字符（每字 3B，4096 % 3 = 1）刻意跨越 4096B 切分点
    const cjkPrefix = 'X' // 偏移 1 字节，确保在 4096 处劈开中文字符
    const cjkBody = '中'.repeat(30_000) // 90,000 bytes
    const cjkBytes = encoder.encode(`${cjkPrefix}${cjkBody}`)
    const execdB = createFakeExecd({
      onSpawn: async (params, files) => {
        files.set(params.log_path!, cjkBytes)
        return {
          pid: 2002,
          exitPromise: Promise.resolve({
            proc_id: 2,
            exit_code: 0,
            signal: null,
            log_bytes: cjkBytes.byteLength
          })
        }
      }
    })

    const resB = await runCommand({
      sessionId: sid,
      toolCallId: nextCallId('cmd03b'),
      shell: 'bash',
      command: 'cjk-big',
      description: 'utf8 boundary',
      cwd: '/workspace/proj',
      background: false,
      execClient: execdB.client,
      isRemote: true
    })
    expect(resB.kind).toBe('settled')
    if (resB.kind !== 'settled') return
    expect(resB.spilled?.bytes).toBe(cjkBytes.byteLength)
    const expectedOmittedB = cjkBytes.byteLength - 4096 - 4096
    expect(resB.output).toContain(`[${expectedOmittedB} bytes omitted]`)
    expect(resB.output).toContain('中')
  })

  it('TR-CMD-04: 后台任务启动回执、按字节范围增量轮询、退出通知及 dismiss / clearFinished 清理执行面日志', async () => {
    vi.useFakeTimers()

    const sid = 'sess-cmd-04'
    const taskId1 = nextCallId('cmd04a')
    const taskId2 = nextCallId('cmd04b')
    const expectedLogUri1 = `shuvix://tool-result/${taskId1}.log`
    const expectedExecdUri1 = `shuvix://tool-result/${sid}/${taskId1}.log`
    const expectedExecdUri2 = `shuvix://tool-result/${sid}/${taskId2}.log`

    const notices: Array<{ sessionId: string; message: string }> = []
    setBgTaskNotifier((sessionId, message) => {
      notices.push({ sessionId, message })
    })

    let resolveExit1!: (ev: ExecExitEvent) => void
    let resolveExit2!: (ev: ExecExitEvent) => void
    const exitPromise1 = new Promise<ExecExitEvent>((r) => {
      resolveExit1 = r
    })
    const exitPromise2 = new Promise<ExecExitEvent>((r) => {
      resolveExit2 = r
    })

    let spawnCount = 0
    const execd = createFakeExecd({
      onSpawn: async (params, files) => {
        spawnCount++
        files.set(params.log_path!, encoder.encode('boot line 1\n'))
        return {
          pid: 3000 + spawnCount,
          exitPromise: spawnCount === 1 ? exitPromise1 : exitPromise2
        }
      }
    })

    // 启动后台任务 1，推进假时钟超过 2s 预热窗口转后台
    const p1 = runCommand({
      sessionId: sid,
      toolCallId: taskId1,
      shell: 'bash',
      command: 'serve --port 3000',
      description: 'dev server 1',
      cwd: '/workspace/proj',
      background: true,
      execClient: execd.client,
      isRemote: true
    })
    await vi.advanceTimersByTimeAsync(2100)
    const bg1 = await p1

    expect(bg1.kind).toBe('background')
    if (bg1.kind !== 'background') return
    expect(bg1.info.logPath).toBe(expectedLogUri1)
    expect(bg1.logBytes).toBe(encoder.encode('boot line 1\n').byteLength)
    const receipt = formatStartReceipt(bg1.info, bg1.logBytes)
    expect(receipt).toContain(expectedLogUri1)
    expect(receipt).toContain('pid 3001')

    // 增量追加输出并测试 readBgTaskLog：指定 fromByte、fromByte 缺省取尾部、fromByte 越界回退
    const fullContent = 'boot line 1\nsecond line\nthird line\n'
    execd.files.set(expectedExecdUri1, encoder.encode(fullContent))

    const c1 = await readBgTaskLog({ toolCallId: taskId1, fromByte: 0, maxBytes: 12 })
    expect(c1).toEqual({
      exists: true,
      text: 'boot line 1\n',
      fromByte: 0,
      nextByte: 12,
      size: fullContent.length
    })

    const c2 = await readBgTaskLog({ toolCallId: taskId1, fromByte: c1.nextByte, maxBytes: 100 })
    expect(c2).toEqual({
      exists: true,
      text: 'second line\nthird line\n',
      fromByte: 12,
      nextByte: fullContent.length,
      size: fullContent.length
    })

    // fromByte 缺省取尾部窗口
    const cTail = await readBgTaskLog({ toolCallId: taskId1, maxBytes: 11 })
    expect(cTail.exists).toBe(true)
    expect(cTail.text).toBe('third line\n')
    expect(cTail.fromByte).toBe(fullContent.length - 11)
    expect(cTail.nextByte).toBe(fullContent.length)

    // fromByte 越界回退到尾部窗口
    const cOob = await readBgTaskLog({ toolCallId: taskId1, fromByte: 999_999, maxBytes: 11 })
    expect(cOob.exists).toBe(true)
    expect(cOob.text).toBe('third line\n')

    // 触发任务 1 退出 → 退出通知含 Full log: shuvix://tool-result/<taskId>.log 与末尾行
    resolveExit1({ proc_id: 1, exit_code: 0, signal: null, log_bytes: fullContent.length })
    await vi.advanceTimersByTimeAsync(1000)

    expect(notices).toHaveLength(1)
    expect(notices[0].sessionId).toBe(sid)
    expect(notices[0].message).toContain(`Full log: ${expectedLogUri1}`)
    expect(notices[0].message).toContain('third line')

    // 文件已删时 readBgTaskLog 返回 exists: false
    execd.files.delete(expectedExecdUri1)
    const cMissing = await readBgTaskLog({ toolCallId: taskId1 })
    expect(cMissing).toEqual({ exists: false, text: '', fromByte: 0, nextByte: 0, size: 0 })

    // dismissBgTask 调 execClient.remove(execdLogUri)
    expect(dismissBgTask(taskId1)).toBe(true)
    expect(execd.removeCalls).toContain(expectedExecdUri1)

    // 启动任务 2 转后台并退出，验证 clearFinishedBgTasks 调 execClient.remove(execdLogUri2)
    const p2 = runCommand({
      sessionId: sid,
      toolCallId: taskId2,
      shell: 'bash',
      command: 'serve --port 3001',
      description: 'dev server 2',
      cwd: '/workspace/proj',
      background: true,
      execClient: execd.client,
      isRemote: true
    })
    await vi.advanceTimersByTimeAsync(2100)
    await p2
    resolveExit2({ proc_id: 2, exit_code: 0, signal: null, log_bytes: 12 })
    await vi.advanceTimersByTimeAsync(10)

    const cleared = clearFinishedBgTasks(sid)
    expect(cleared).toBe(1)
    expect(execd.removeCalls).toContain(expectedExecdUri2)
  })

  it('TR-CMD-05: execSpawn 抛错兜底（追加 [spawn failed]；即使 writeBytes 也失败仍返回 spawnFailureText）', async () => {
    const sid = 'sess-cmd-05'

    // Case A: execSpawn 抛错，writeBytes 成功追加 [spawn failed]
    const taskIdA = nextCallId('cmd05a')
    const execdA = createFakeExecd({
      onSpawn: async () => {
        throw new Error('ENOENT: /no/such/shell')
      }
    })
    const resA = await runCommand({
      sessionId: sid,
      toolCallId: taskIdA,
      shell: 'bash',
      command: 'echo hi',
      description: 'spawn fail writable',
      cwd: '/workspace/proj',
      background: false,
      execClient: execdA.client,
      isRemote: true
    })
    expect(resA.kind).toBe('settled')
    if (resA.kind !== 'settled') return
    expect(resA.info.exitCode).toBe(-1)
    expect(resA.output).toContain('[spawn failed] ENOENT: /no/such/shell')
    expect(execdA.writeCalls).toHaveLength(1)
    expect(execdA.writeCalls[0].path).toBe(`shuvix://tool-result/${sid}/${taskIdA}.log`)
    expect(execdA.writeCalls[0].opts).toEqual({ append: true, createDirs: true })

    // Case B: execSpawn 抛错且 writeBytes 也抛错，仍返回 spawnFailureText
    const taskIdB = nextCallId('cmd05b')
    const execdB = createFakeExecd({
      onSpawn: async () => {
        throw new Error('ECONNRESET: execd disconnected')
      },
      failWrite: new Error('EPIPE: broken pipe')
    })
    const resB = await runCommand({
      sessionId: sid,
      toolCallId: taskIdB,
      shell: 'bash',
      command: 'echo hi',
      description: 'spawn fail and write fail',
      cwd: '/workspace/proj',
      background: false,
      execClient: execdB.client,
      isRemote: true
    })
    expect(resB.kind).toBe('settled')
    if (resB.kind !== 'settled') return
    expect(resB.info.exitCode).toBe(-1)
    expect(resB.output).toContain('[spawn failed] ECONNRESET: execd disconnected')
  })
})
