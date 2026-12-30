/**
 * createGitTool 扩展选项契约测试（Group A: GT-01 ~ GT-07）：
 * - description 覆盖与默认回退
 * - validateTargetDir 在缺省 dir 与显式 dir 两种路径下均在 env.dir 确定后、askOp 与 dispatch 之前调用
 * - 同步抛错 / 异步拒绝对 askOp / resolveHttp / dispatch 的短路与 isError: true 口径
 * - help / 未知 action / 缺必参 / resolveDir 失败 / abort 等边界
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import * as nodeFs from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { GitEnv, GitFsClient } from '../env'
import { buildGitToolDescription, createGitTool, type CreateGitToolOptions } from '../tool'
import { invokeTool, resultText } from '../../tools/testing/invokeTool'

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) {
    nodeFs.rmSync(d, { recursive: true, force: true })
  }
})

function makeRepo(): string {
  const d = nodeFs.mkdtempSync(join(tmpdir(), 'shuvix-git-opts-'))
  dirs.push(d)
  execSync('git init -b main', { cwd: d, stdio: 'ignore' })
  return d
}

function envFor(dir: string): GitEnv {
  return { fs: nodeFs as unknown as GitFsClient, dir }
}

const FAKE_ENV = { dir: '/work/repo', fs: { promises: {} } } as unknown as GitEnv

function makeFakeTool(over: Partial<CreateGitToolOptions> = {}): ReturnType<typeof createGitTool> {
  return createGitTool({ getEnv: () => FAKE_ENV, ...over })
}

describe('createGitTool options（Group A）', () => {
  it('GT-01: description 选项覆盖默认描述，未传时回退到 buildGitToolDescription()', () => {
    const defaultTool = makeFakeTool()
    expect(defaultTool.description).toBe(buildGitToolDescription())
    expect(defaultTool.name).toBe('git')
    expect(defaultTool.replay).toBe('unsafe')

    const customDesc = 'Control-plane only git tool.'
    const customTool = makeFakeTool({ description: customDesc, label: 'Control Git' })
    expect(customTool.description).toBe(customDesc)
    expect(customTool.label).toBe('Control Git')
    expect(customTool.parameters).toEqual(defaultTool.parameters)
  })

  it('GT-02: 缺省 dir 时 validateTargetDir 仍会被调用，并收到 getEnv().dir 与完整调用元数据', async () => {
    const repo = makeRepo()
    nodeFs.writeFileSync(join(repo, 'a.txt'), 'hello\n')
    const validateTargetDir = vi.fn()
    const tool = createGitTool({
      getEnv: () => envFor(repo),
      validateTargetDir
    })

    const r1 = await invokeTool(
      tool,
      { action: 'status' },
      { callId: 'call-read', taskId: 11, conversationId: 3 }
    )
    expect(r1.result.isError).toBeUndefined()
    expect(resultText(r1.result)).toContain('a.txt')

    const r2 = await invokeTool(
      tool,
      { action: 'add', paths: ['a.txt'] },
      { callId: 'call-write', taskId: 12, conversationId: 4 }
    )
    expect(r2.result.isError).toBeUndefined()

    expect(validateTargetDir).toHaveBeenCalledTimes(2)
    expect(validateTargetDir).toHaveBeenNthCalledWith(1, repo, {
      action: 'status',
      mutates: false,
      toolCallId: 'call-read',
      taskId: 11,
      conversationId: 3
    })
    expect(validateTargetDir).toHaveBeenNthCalledWith(2, repo, {
      action: 'add',
      mutates: true,
      toolCallId: 'call-write',
      taskId: 12,
      conversationId: 4
    })
  })

  it('GT-03: 显式 dir 时按 resolveDir → validateTargetDir → askOp → resolveHttp → dispatch 严格顺序执行，且 validateTargetDir 拿到归一后的目录', async () => {
    const work = makeRepo()
    const target = makeRepo()
    const order: string[] = []

    const resolveDir = vi.fn(async (requested: string) => {
      order.push(`resolveDir:${requested}`)
      return target
    })
    const validateTargetDir = vi.fn(async (dir: string) => {
      order.push(`validateTargetDir:${dir}`)
    })
    const askOp = vi.fn(async () => {
      order.push('askOp')
    })
    const resolveHttp = vi.fn(async ({ dir }: { dir: string }) => {
      order.push(`resolveHttp:${dir}`)
      return undefined
    })

    const tool = createGitTool({
      getEnv: () => envFor(work),
      resolveDir,
      validateTargetDir,
      askOp,
      resolveHttp
    })

    const { result } = await invokeTool(
      tool,
      { action: 'fetch', dir: 'relative/sub', url: 'https://example.invalid/repo.git' },
      { callId: 'call-order', taskId: 7, conversationId: 2 }
    )

    // fetch 在 resolveHttp 返回 undefined 时会在 dispatch 阶段回业务错误（证明已走过完整前置链路）
    expect(order).toEqual([
      'resolveDir:relative/sub',
      `validateTargetDir:${target}`,
      'askOp',
      `resolveHttp:${target}`
    ])
    expect(validateTargetDir).toHaveBeenCalledWith(target, {
      action: 'fetch',
      mutates: true,
      toolCallId: 'call-order',
      taskId: 7,
      conversationId: 2
    })
    expect(resultText(result)).toContain('Network git')
  })

  it('GT-04: validateTargetDir 同步抛错或异步 reject 均收口为 isError: true，并彻底短路 askOp / resolveHttp / dispatch', async () => {
    const repo = makeRepo()
    const askOp = vi.fn()
    const resolveHttp = vi.fn()

    const syncTool = createGitTool({
      getEnv: () => envFor(repo),
      validateTargetDir: () => {
        throw new Error('blocked synchronously')
      },
      askOp,
      resolveHttp
    })
    const syncOut = await invokeTool(syncTool, {
      action: 'fetch',
      url: 'https://example.invalid/r.git'
    })
    expect(syncOut.result).toStrictEqual({
      isError: true,
      content: [{ type: 'text', text: 'blocked synchronously' }]
    })

    const asyncTool = createGitTool({
      getEnv: () => envFor(repo),
      validateTargetDir: async () => {
        throw new Error('blocked asynchronously')
      },
      askOp,
      resolveHttp
    })
    const asyncOut = await invokeTool(asyncTool, { action: 'init' })
    expect(asyncOut.result).toStrictEqual({
      isError: true,
      content: [{ type: 'text', text: 'blocked asynchronously' }]
    })

    expect(askOp).not.toHaveBeenCalled()
    expect(resolveHttp).not.toHaveBeenCalled()
  })

  it('GT-05: help / 未知 action / 缺必参不调用 validateTargetDir；resolveDir 抛错走 usageError 且不调用 validateTargetDir', async () => {
    const getEnv = vi.fn(() => FAKE_ENV)
    const validateTargetDir = vi.fn()
    const askOp = vi.fn()

    const tool = createGitTool({
      getEnv,
      resolveDir: async () => {
        throw new Error('denied by dir guard')
      },
      validateTargetDir,
      askOp
    })

    const helpRes = await invokeTool(tool, { action: 'help' })
    expect(helpRes.result.isError).toBeUndefined()
    expect(resultText(helpRes.result)).toContain('git')

    const unknownRes = await invokeTool(tool, { action: 'nonexistent' as never })
    expect(resultText(unknownRes.result)).toContain('Unknown action')

    const missingRes = await invokeTool(tool, { action: 'commit' })
    expect(resultText(missingRes.result)).toContain('Missing required parameter')

    expect(getEnv).not.toHaveBeenCalled()
    expect(validateTargetDir).not.toHaveBeenCalled()

    const resolveFailRes = await invokeTool(tool, { action: 'status', dir: '/blocked' })
    expect(resolveFailRes.result.isError).toBeUndefined()
    expect(resultText(resolveFailRes.result)).toContain('Cannot access repository dir "/blocked"')
    expect(resultText(resolveFailRes.result)).toContain('denied by dir guard')
    expect(validateTargetDir).not.toHaveBeenCalled()
    expect(askOp).not.toHaveBeenCalled()
  })

  it('GT-06: 预取消 signal 直接 reject 且不调 validateTargetDir；validateTargetDir 中途被取消则原样 reject 而非收口为 isError', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const validateTargetDir = vi.fn()
    const tool1 = makeFakeTool({ validateTargetDir, abortError: 'CustomAborted' })

    await expect(
      invokeTool(tool1, { action: 'status' }, { signal: preAborted.signal })
    ).rejects.toThrow('CustomAborted')
    expect(validateTargetDir).not.toHaveBeenCalled()

    const midAbort = new AbortController()
    const abortErr = new Error('CustomAborted')
    const tool2 = makeFakeTool({
      abortError: 'CustomAborted',
      validateTargetDir: async () => {
        midAbort.abort()
        throw abortErr
      }
    })
    await expect(invokeTool(tool2, { action: 'status' }, { signal: midAbort.signal })).rejects.toBe(
      abortErr
    )
  })

  it('GT-07: 缺省 dir 与显式 dir 被 validateTargetDir 拒绝时返回完全一致的 isError: true 结果且零 askOp', async () => {
    const askOp = vi.fn()
    const rejectMsg = (dir: string): string => `Control-plane only (target: ${dir})`
    const tool = createGitTool({
      getEnv: () => ({ ...FAKE_ENV, dir: '/workspace/project' }),
      resolveDir: async (requested) => requested,
      validateTargetDir: (dir) => {
        throw new Error(rejectMsg(dir))
      },
      askOp
    })

    const omitted = await invokeTool(tool, { action: 'status' })
    const explicit = await invokeTool(tool, { action: 'status', dir: '/workspace/project' })

    expect(omitted.result).toStrictEqual({
      isError: true,
      content: [{ type: 'text', text: rejectMsg('/workspace/project') }]
    })
    expect(explicit.result).toStrictEqual(omitted.result)
    expect(askOp).not.toHaveBeenCalled()
  })
})
