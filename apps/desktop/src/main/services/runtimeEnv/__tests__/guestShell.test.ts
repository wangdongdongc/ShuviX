/**
 * Guest Linux bash 执行器单测（runGuestShellCommand）。
 *
 * 覆盖用例：
 *   U-SH-01 正常 0 退出码与 stdout/stderr 合并；空输出命令 text 为 [exitCode=0]
 *   U-SH-02 非 0 退出码（如 exit 42）→ isError: true, exitCode: 42，含 [exitCode=42]
 *   U-SH-03 cwd 存在 vs 不存在 / 空串 / 普通文件时回退 /
 *   U-SH-04 独立进程组运行验证（子进程 PGID === PID 且不同于父进程 PGID）
 *   U-SH-05 超时终止整个进程组（含后台孙进程，无孤儿残留）
 *   U-SH-06 子进程忽略 SIGTERM 时宽限后升级 SIGKILL 终结，保留已有输出并附带超时诊断
 *   U-SH-07 启动前已 abort → 立即返回 [Aborted before start] 且不 spawn 子进程
 *   U-SH-08 运行中收到 AbortSignal 终止整个进程组（含孙进程）
 *   U-SH-09 输出超过 maxOutputBytes 时截断并标注 [Output truncated at 2 KiB]，子进程不阻塞正常退出 0
 *   U-SH-10 timeoutMs 钳制（< 1000ms 钳到 1s）与非法值（0/-5/NaN/Infinity）回退默认超时
 *   U-SH-11 外部信号终止（kill -KILL $$）→ signal: 'SIGKILL'，含 [Terminated by signal SIGKILL]
 *   U-SH-12 命令完成后再调 controller.abort() 不抛错
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_GUEST_BASH_TIMEOUT_MS, runGuestShellCommand } from '../guestShell'

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function waitForPidFile(file: string, timeoutMs = 3_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8').trim()
      const pid = Number(raw)
      if (Number.isInteger(pid) && pid > 0) return pid
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for PID file: ${file}`)
}

async function waitForProcessExit(pid: number, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise((r) => setTimeout(r, 20))
  }
}

function expectProcessEsrch(pid: number): void {
  let caught: NodeJS.ErrnoException | undefined
  try {
    process.kill(pid, 0)
  } catch (err) {
    caught = err as NodeJS.ErrnoException
  }
  expect(caught?.code).toBe('ESRCH')
}

describe.skipIf(process.platform === 'win32')('runGuestShellCommand', () => {
  let tmpDir: string
  const trackedPids: number[] = []

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shuvix-guest-shell-'))
    trackedPids.length = 0
  })

  afterEach(() => {
    for (const pid of trackedPids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already dead
      }
    }
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('U-SH-01 正常 0 退出码与 stdout/stderr 合并；空输出命令 text 为 [exitCode=0]', async () => {
    const res = await runGuestShellCommand({
      command: "printf 'out-line\\n'; printf 'err-line\\n' >&2",
      cwd: tmpDir
    })
    expect(res).toEqual({
      text: 'out-line\n\nerr-line\n\n[exitCode=0]',
      isError: false,
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      truncated: false
    })

    const emptyRes = await runGuestShellCommand({
      command: 'true',
      cwd: tmpDir
    })
    expect(emptyRes).toEqual({
      text: '[exitCode=0]',
      isError: false,
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      truncated: false
    })
  })

  it('U-SH-02 非 0 退出码（exit 42）返回 isError: true, exitCode: 42 且含 [exitCode=42]', async () => {
    const res = await runGuestShellCommand({
      command: "echo 'boom' >&2; exit 42",
      cwd: tmpDir
    })
    expect(res.isError).toBe(true)
    expect(res.exitCode).toBe(42)
    expect(res.signal).toBeNull()
    expect(res.timedOut).toBe(false)
    expect(res.aborted).toBe(false)
    expect(res.text).toContain('boom')
    expect(res.text).toContain('[exitCode=42]')
  })

  it('U-SH-03 cwd 存在时在该目录执行；不存在 / 空串 / 指向普通文件时回退 /', async () => {
    // 1) 真实临时目录
    const existing = await runGuestShellCommand({ command: 'pwd', cwd: tmpDir })
    expect(existing.isError).toBe(false)
    expect(existing.text.split('\n')[0].trim()).toBe(realpathSync(tmpDir))

    // 2) 不存在的目录 → 回退 /
    const missing = await runGuestShellCommand({
      command: 'pwd',
      cwd: join(tmpDir, 'does-not-exist')
    })
    expect(missing.isError).toBe(false)
    expect(missing.text.split('\n')[0].trim()).toBe('/')

    // 3) 空串 → 回退 /
    const emptyCwd = await runGuestShellCommand({ command: 'pwd', cwd: '' })
    expect(emptyCwd.isError).toBe(false)
    expect(emptyCwd.text.split('\n')[0].trim()).toBe('/')

    // 4) 指向普通文件 → 回退 /
    const regularFile = join(tmpDir, 'not-a-dir.txt')
    writeFileSync(regularFile, 'hello', 'utf8')
    const fileCwd = await runGuestShellCommand({ command: 'pwd', cwd: regularFile })
    expect(fileCwd.isError).toBe(false)
    expect(fileCwd.text.split('\n')[0].trim()).toBe('/')
  })

  it('U-SH-04 独立进程组运行：子进程 PGID 等于自身 PID，且不同于测试父进程 PGID', async () => {
    const parentPgid = Number(
      execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim()
    )
    const res = await runGuestShellCommand({
      command: 'ps -o pid=,pgid= -p $$',
      cwd: tmpDir
    })
    expect(res.isError).toBe(false)
    const firstLine = res.text.split('\n')[0].trim()
    const [childPid, childPgid] = firstLine.split(/\s+/).map(Number)
    expect(childPid).toBeGreaterThan(0)
    expect(childPgid).toBe(childPid)
    expect(childPgid).not.toBe(parentPgid)
  })

  it('U-SH-05 超时终止整个进程组（含后台孙进程），输出含超时诊断且无孤儿进程残留', async () => {
    const pidFile = join(tmpDir, 'grandchild.pid')
    const res = await runGuestShellCommand({
      command: `sleep 60 & echo $! > "${pidFile}"; wait`,
      cwd: tmpDir,
      timeoutMs: 1_000,
      killGraceMs: 200
    })

    expect(res.isError).toBe(true)
    expect(res.timedOut).toBe(true)
    expect(res.aborted).toBe(false)
    expect(res.text).toContain('[Timed out after 1s; process group terminated.')
    expect(res.text).toContain(`timeoutMs (up to ${MAX_GUEST_BASH_TIMEOUT_MS})`)

    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
    trackedPids.push(grandchildPid)
    expect(grandchildPid).toBeGreaterThan(0)
    await waitForProcessExit(grandchildPid)
    expectProcessEsrch(grandchildPid)
  })

  it('U-SH-06 子进程忽略 SIGTERM 时宽限后升级 SIGKILL 终结，保留已有输出并附带超时诊断', async () => {
    const pidFile = join(tmpDir, 'trapped-grandchild.pid')
    const res = await runGuestShellCommand({
      command: `trap '' TERM; echo "before-trap"; (trap '' TERM; sleep 60) & echo $! > "${pidFile}"; wait`,
      cwd: tmpDir,
      timeoutMs: 1_000,
      killGraceMs: 200
    })

    expect(res.isError).toBe(true)
    expect(res.timedOut).toBe(true)
    expect(res.aborted).toBe(false)
    expect(res.text).toContain('before-trap')
    expect(res.text).toContain('[Timed out after 1s; process group terminated.')

    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
    trackedPids.push(grandchildPid)
    expect(grandchildPid).toBeGreaterThan(0)
    await waitForProcessExit(grandchildPid)
    expectProcessEsrch(grandchildPid)
  })

  it('U-SH-07 启动前已 abort 立即返回 [Aborted before start] 且不 spawn 子进程', async () => {
    const sentinel = join(tmpDir, 'should-not-exist')
    const controller = new AbortController()
    controller.abort()

    const res = await runGuestShellCommand({
      command: `touch "${sentinel}"`,
      cwd: tmpDir,
      signal: controller.signal
    })

    expect(res).toEqual({
      text: '[Aborted before start]',
      isError: true,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      truncated: false
    })
    expect(existsSync(sentinel)).toBe(false)
  })

  it('U-SH-08 运行中收到 AbortSignal 终止整个进程组（含孙进程）', async () => {
    const pidFile = join(tmpDir, 'abort-grandchild.pid')
    const controller = new AbortController()

    const promise = runGuestShellCommand({
      command: `sleep 60 & echo $! > "${pidFile}"; wait`,
      cwd: tmpDir,
      timeoutMs: 10_000,
      killGraceMs: 200,
      signal: controller.signal
    })

    const grandchildPid = await waitForPidFile(pidFile)
    trackedPids.push(grandchildPid)
    controller.abort()

    const res = await promise
    expect(res.aborted).toBe(true)
    expect(res.isError).toBe(true)
    expect(res.timedOut).toBe(false)
    expect(res.text).toContain('[Aborted; process group terminated]')

    await waitForProcessExit(grandchildPid)
    expectProcessEsrch(grandchildPid)
  })

  it('U-SH-09 输出超过 maxOutputBytes 时截断并标注 [Output truncated at 2 KiB]，子进程正常退出 0', async () => {
    const res = await runGuestShellCommand({
      command: "head -c 16384 /dev/zero | tr '\\0' 'A'",
      cwd: tmpDir,
      maxOutputBytes: 2048
    })

    expect(res.truncated).toBe(true)
    expect(res.isError).toBe(false)
    expect(res.exitCode).toBe(0)
    expect(res.text).toContain('[Output truncated at 2 KiB]')
    expect(res.text.endsWith('[exitCode=0]')).toBe(true)
    expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThan(3000)
  })

  it('U-SH-10 timeoutMs 钳制（< 1000ms 钳到 1s）与非法值（0/-5/NaN/Infinity）回退默认超时不误判', async () => {
    // 1) 小于 1000ms 钳到 1s
    const start = Date.now()
    const clamped = await runGuestShellCommand({
      command: 'sleep 10',
      cwd: tmpDir,
      timeoutMs: 50,
      killGraceMs: 100
    })
    const elapsed = Date.now() - start
    expect(clamped.timedOut).toBe(true)
    expect(clamped.isError).toBe(true)
    expect(clamped.text).toContain('[Timed out after 1s;')
    expect(elapsed).toBeGreaterThanOrEqual(900)

    // 2) 非法值回退默认超时，正常命令不误判超时
    for (const invalidTimeout of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await runGuestShellCommand({
        command: 'echo ok',
        cwd: tmpDir,
        timeoutMs: invalidTimeout
      })
      expect(res.isError).toBe(false)
      expect(res.timedOut).toBe(false)
      expect(res.exitCode).toBe(0)
      expect(res.text).toContain('ok')
    }
  })

  it('U-SH-11 外部信号终止（kill -KILL $$）返回 isError: true, signal: SIGKILL 与诊断标签', async () => {
    const res = await runGuestShellCommand({
      command: 'kill -KILL $$',
      cwd: tmpDir
    })

    expect(res.isError).toBe(true)
    expect(res.timedOut).toBe(false)
    expect(res.aborted).toBe(false)
    expect(res.signal).toBe('SIGKILL')
    expect(res.text).toContain('[Terminated by signal SIGKILL]')
  })

  it('U-SH-12 命令完成后再调 controller.abort() 不抛错', async () => {
    const controller = new AbortController()
    const res = await runGuestShellCommand({
      command: 'echo done',
      cwd: tmpDir,
      signal: controller.signal
    })
    expect(res.isError).toBe(false)
    expect(res.exitCode).toBe(0)
    expect(() => controller.abort()).not.toThrow()
  })
})
