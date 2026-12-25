/**
 * git 网络动作（fetch / push / clone）薄包装契约测试：
 * isomorphic-git 仅 mock fetch / push / clone（以及可控的 currentBranch 委托），
 * 仓库与远端 config 使用真实 node:fs 临时仓库。
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import * as nodeFs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as git from 'isomorphic-git'

import type { GitEnv, GitFsClient } from '../env'
import { createGitTool, type CreateGitToolOptions, type GitTool } from '../tool'
import type { GitHttpClientLike } from '../httpTypes'
import { invokeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'

const netMocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  push: vi.fn(),
  clone: vi.fn(),
  currentBranchImpl: null as (() => Promise<string | null>) | null
}))

vi.mock('isomorphic-git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('isomorphic-git')>()
  return {
    ...actual,
    fetch: netMocks.fetch,
    push: netMocks.push,
    clone: netMocks.clone,
    currentBranch: async (
      args: Parameters<typeof actual.currentBranch>[0]
    ): Promise<string | null | void> =>
      netMocks.currentBranchImpl ? netMocks.currentBranchImpl() : actual.currentBranch(args)
  }
})

const dirs: string[] = []

beforeEach(() => {
  netMocks.fetch.mockReset()
  netMocks.push.mockReset()
  netMocks.clone.mockReset()
  netMocks.currentBranchImpl = null
})

afterEach(() => {
  for (const d of dirs.splice(0)) {
    nodeFs.rmSync(d, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function makeDir(): string {
  const d = nodeFs.mkdtempSync(join(tmpdir(), 'shuvix-git-net-'))
  dirs.push(d)
  return d
}

function envFor(dir: string): GitEnv {
  return { fs: nodeFs as unknown as GitFsClient, dir }
}

async function makeRepo(): Promise<string> {
  const dir = makeDir()
  const fs = envFor(dir).fs
  await git.init({ fs, dir, defaultBranch: 'main' })
  nodeFs.writeFileSync(join(dir, 'a.txt'), 'init\n')
  await git.add({ fs, dir, filepath: 'a.txt' })
  await git.commit({
    fs,
    dir,
    message: 'init',
    author: { name: 'Net Tester', email: 'net@example.com' }
  })
  return dir
}

function makeTool(dir: string, extra: Partial<CreateGitToolOptions> = {}): GitTool {
  return createGitTool({ getEnv: () => envFor(dir), ...extra })
}

function fakeHttp(): GitHttpClientLike {
  return { request: vi.fn() }
}

function detailsOf(result: { details?: unknown }): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>
}

async function callGit(
  tool: GitTool,
  args: Record<string, unknown>,
  options?: { signal?: AbortSignal }
): Promise<{ text: string; details: Record<string, unknown>; isError?: boolean }> {
  const inv = await invokeTool(tool, args as never, options)
  return {
    text: resultText(inv.result),
    details: detailsOf(inv.result),
    isError: inv.result.isError
  }
}

const REMOTE_URL = 'https://example.com/team/repo.git'

describe('git fetch/push/clone 网络门与参数透传', () => {
  it('GN-01 fetch 未注入 resolveHttp 回网络未启用错误且 git.fetch 零调用', async () => {
    const dir = await makeRepo()
    const res = await callGit(makeTool(dir), { action: 'fetch', url: REMOTE_URL })
    expect(res.text).toContain('Error: Network git (fetch/push) is not enabled')
    expect(res.details.error).toBeTruthy()
    expect(netMocks.fetch).not.toHaveBeenCalled()
  })

  it('GN-02 push 未注入 resolveHttp 回同样错误且 git.push 零调用', async () => {
    const dir = await makeRepo()
    const res = await callGit(makeTool(dir), { action: 'push', url: REMOTE_URL })
    expect(res.text).toContain('Error: Network git (fetch/push) is not enabled')
    expect(res.details.error).toBeTruthy()
    expect(netMocks.push).not.toHaveBeenCalled()
  })

  it('GN-03 fetch 默认 origin 并透传 url/ref/prune/http，回显 12 位短 oid 与 fetchHead', async () => {
    const dir = await makeRepo()
    const http = fakeHttp()
    const oid = '1234567890abcdef1234567890abcdef12345678'
    netMocks.fetch.mockResolvedValueOnce({ fetchHead: oid })
    const res = await callGit(makeTool(dir, { resolveHttp: async () => http }), {
      action: 'fetch',
      url: REMOTE_URL,
      ref: 'main',
      prune: true
    })
    expect(res.text.startsWith('Error:')).toBe(false)
    expect(netMocks.fetch).toHaveBeenCalledTimes(1)
    const arg = netMocks.fetch.mock.calls[0][0] as Record<string, unknown>
    expect(arg).toMatchObject({
      remote: 'origin',
      url: REMOTE_URL,
      ref: 'main',
      prune: true,
      http
    })
    expect(res.text).toContain(oid.slice(0, 12))
    expect(res.details.fetchHead).toBe(oid)
  })

  it('GN-04 fetch 用已配置 remote 名且不传 url 时 spy 收到 remote、prune:false 与无 url 键', async () => {
    const dir = await makeRepo()
    const upUrl = 'https://example.com/upstream.git'
    await git.setConfig({ fs: envFor(dir).fs, dir, path: 'remote.up.url', value: upUrl })
    netMocks.fetch.mockResolvedValueOnce({ fetchHead: undefined })
    const http = fakeHttp()
    const res = await callGit(makeTool(dir, { resolveHttp: async () => http }), {
      action: 'fetch',
      remote: 'up'
    })
    expect(res.text.startsWith('Error:')).toBe(false)
    const arg = netMocks.fetch.mock.calls[0][0] as Record<string, unknown>
    expect(arg.remote).toBe('up')
    expect(arg.prune).toBe(false)
    expect('url' in arg).toBe(false)
  })

  it('GN-05 fetch 无已配 URL 且未传 url 回配置缺失错误且 git.fetch 不调', async () => {
    const dir = await makeRepo()
    const res = await callGit(makeTool(dir, { resolveHttp: async () => fakeHttp() }), {
      action: 'fetch'
    })
    expect(res.text.startsWith('Error:')).toBe(true)
    expect(res.text).toContain('No URL configured for remote "origin"')
    expect(res.details.error).toBeTruthy()
    expect(netMocks.fetch).not.toHaveBeenCalled()
  })

  it('GN-06 fetch 401/403 附 Credentials 提示而 network timeout 只回原文', async () => {
    const dir = await makeRepo()
    const tool = makeTool(dir, { resolveHttp: async () => fakeHttp() })
    for (const message of ['HTTP Error: 401 Unauthorized', '403 Forbidden']) {
      netMocks.fetch.mockRejectedValueOnce(new Error(message))
      const res = await callGit(tool, { action: 'fetch', url: REMOTE_URL })
      expect(res.text.startsWith('Error:')).toBe(true)
      expect(res.text).toContain('Settings → Remote resources → Credentials')
    }
    netMocks.fetch.mockRejectedValueOnce(new Error('network timeout'))
    const timeoutRes = await callGit(tool, { action: 'fetch', url: REMOTE_URL })
    expect(timeoutRes.text.startsWith('Error:')).toBe(true)
    expect(timeoutRes.text).toContain('network timeout')
    expect(timeoutRes.text).not.toContain('Settings → Remote resources → Credentials')
  })

  it('GN-07 push 默认当前分支与 force/remoteRef 透传', async () => {
    const dir = await makeRepo()
    await git.branch({ fs: envFor(dir).fs, dir, ref: 'dev', checkout: true })
    netMocks.push.mockResolvedValue({ ok: true })
    const tool = makeTool(dir, { resolveHttp: async () => fakeHttp() })

    const defaultPush = await callGit(tool, { action: 'push', url: REMOTE_URL })
    expect(defaultPush.text).toContain('Pushed dev to')
    const firstArg = netMocks.push.mock.calls[0][0] as Record<string, unknown>
    expect(firstArg.ref).toBe('dev')
    expect(firstArg.force).toBe(false)
    expect('remoteRef' in firstArg).toBe(false)

    const explicitPush = await callGit(tool, {
      action: 'push',
      url: REMOTE_URL,
      force: true,
      remoteRef: 'v1'
    })
    expect(explicitPush.text.startsWith('Error:')).toBe(false)
    const secondArg = netMocks.push.mock.calls[1][0] as Record<string, unknown>
    expect(secondArg.ref).toBe('dev')
    expect(secondArg.force).toBe(true)
    expect(secondArg.remoteRef).toBe('v1')
  })

  it('GN-08 push 无当前分支且无显式 ref 时回确定分支失败且 git.push 不调', async () => {
    const dir = await makeRepo()
    netMocks.currentBranchImpl = async (): Promise<string | null> => null
    const res = await callGit(makeTool(dir, { resolveHttp: async () => fakeHttp() }), {
      action: 'push',
      url: REMOTE_URL
    })
    expect(res.text.startsWith('Error:')).toBe(true)
    expect(res.text).toContain('Cannot determine current branch to push')
    expect(netMocks.push).not.toHaveBeenCalled()
  })

  it('GN-09 push 返回 non-fast-forward 不抛异常，回 fetch+merge 提示且恰好调用 1 次', async () => {
    const dir = await makeRepo()
    netMocks.push.mockResolvedValueOnce({ ok: false, error: 'non-fast-forward' })
    const res = await callGit(makeTool(dir, { resolveHttp: async () => fakeHttp() }), {
      action: 'push',
      url: REMOTE_URL,
      ref: 'main'
    })
    expect(res.isError).not.toBe(true)
    expect(res.text.startsWith('Error:')).toBe(true)
    expect(res.text).toContain('non-fast-forward')
    expect(res.text).toContain('fetch')
    expect(res.text).toContain('merge')
    expect(netMocks.push).toHaveBeenCalledTimes(1)
  })

  it('GN-10 push 非 ff 错误不带 fetch+merge 提示，空 error 回默认拒绝文案', async () => {
    const dir = await makeRepo()
    const tool = makeTool(dir, { resolveHttp: async () => fakeHttp() })
    netMocks.push.mockResolvedValueOnce({ ok: false, error: 'remote rejected' })
    const rejected = await callGit(tool, { action: 'push', url: REMOTE_URL, ref: 'main' })
    expect(rejected.text.startsWith('Error:')).toBe(true)
    expect(rejected.text).toContain('remote rejected')
    expect(rejected.text).not.toContain('Remote has newer commits')
    expect(rejected.text).not.toContain('merge')
    expect(netMocks.push).toHaveBeenCalledTimes(1)

    netMocks.push.mockResolvedValueOnce({ ok: false, error: '' })
    const emptyErr = await callGit(tool, { action: 'push', url: REMOTE_URL, ref: 'main' })
    expect(emptyErr.text).toBe('Error: Push rejected by remote')
    expect(netMocks.push).toHaveBeenCalledTimes(2)
  })

  it('GN-11 push reject 401 附 Credentials 提示且 git.push 仅调用 1 次不重试', async () => {
    const dir = await makeRepo()
    netMocks.push.mockRejectedValueOnce(new Error('401 Unauthorized'))
    const res = await callGit(makeTool(dir, { resolveHttp: async () => fakeHttp() }), {
      action: 'push',
      url: REMOTE_URL,
      ref: 'main'
    })
    expect(res.text.startsWith('Error:')).toBe(true)
    expect(res.text).toContain('401 Unauthorized')
    expect(res.text).toContain('Settings → Remote resources → Credentials')
    expect(netMocks.push).toHaveBeenCalledTimes(1)
  })

  it('GN-12 resolveHttp 收到 dir/params/signal，返回 undefined 时网络动作回未启用错误', async () => {
    const dir = await makeRepo()
    const controller = new AbortController()
    const http = fakeHttp()
    const resolveHttp = vi.fn(
      async (_ctx: { dir: string; params: unknown; signal?: AbortSignal }) => http
    )
    const tool = makeTool(dir, { resolveHttp })
    await callGit(
      tool,
      { action: 'fetch', url: REMOTE_URL, prune: true },
      { signal: controller.signal }
    )
    expect(resolveHttp).toHaveBeenCalledTimes(1)
    const ctx = resolveHttp.mock.calls[0][0]
    expect(ctx.dir).toBe(dir)
    expect(ctx.signal).toBe(controller.signal)
    expect(ctx.params).toMatchObject({
      action: 'fetch',
      url: REMOTE_URL,
      prune: true
    })

    // 本地动作 / merge / remote 不调 resolveHttp
    await callGit(tool, { action: 'status' })
    await callGit(tool, { action: 'remote', url: REMOTE_URL })
    expect(resolveHttp).toHaveBeenCalledTimes(1)

    const undefinedHttp = vi.fn(async () => undefined)
    const blocked = await callGit(
      makeTool(dir, { resolveHttp: undefinedHttp }),
      { action: 'fetch', url: REMOTE_URL },
      { signal: controller.signal }
    )
    expect(blocked.text).toContain('Error: Network git (fetch/push) is not enabled')
    expect(undefinedHttp).toHaveBeenCalledTimes(1)
  })

  it('GN-13 clone 未注入 resolveHttp 回未启用错误，注入时透传 url/ref/depth 调用一次', async () => {
    const dir = makeDir()
    const noHttp = await callGit(makeTool(dir), {
      action: 'clone',
      url: REMOTE_URL
    })
    expect(noHttp.text).toContain('Error: Network git (fetch/push) is not enabled')
    expect(netMocks.clone).not.toHaveBeenCalled()

    const http = fakeHttp()
    netMocks.clone.mockResolvedValueOnce({})
    const cloned = await callGit(makeTool(dir, { resolveHttp: async () => http }), {
      action: 'clone',
      url: `  ${REMOTE_URL}  `,
      ref: 'feat',
      depth: 5
    })
    expect(cloned.text.startsWith('Error:')).toBe(false)
    expect(netMocks.clone).toHaveBeenCalledTimes(1)
    const arg = netMocks.clone.mock.calls[0][0] as Record<string, unknown>
    expect(arg).toMatchObject({
      url: REMOTE_URL,
      ref: 'feat',
      depth: 5,
      remote: 'origin',
      http
    })
  })
})
