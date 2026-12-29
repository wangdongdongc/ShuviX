/**
 * 桌面 `git` 工具在外部默认 `shuvix-execd`（`isRemote: true`）下的远端文件系统与 `.gitconfig` 解析单测（D-07）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitEnv } from '@shuvix/agent-runtime'
import type { ExecClient } from '@shuvix/exec-client'

interface CapturedGitToolOpts {
  getEnv: () => Promise<GitEnv>
  resolveDir: (
    requested: string,
    opts: { action: string; mutates: boolean; toolCallId: string }
  ) => Promise<string>
}

const state = vi.hoisted(() => ({
  registration: undefined as { factory: (ctx: { sessionId: string }) => unknown } | undefined,
  capturedOpts: undefined as CapturedGitToolOpts | undefined,
  fakeGitFs: { promises: { readFile: vi.fn() } },
  createExecGitFsClient: vi.fn(),
  execEnv: {
    isRemote: true,
    remoteCwd: '/workspace/repo',
    client: null as unknown as ExecClient,
    mapGuestPath: (p: string) => p
  },
  workingDirectory: '/workspace/repo',
  readGuards: [] as Array<{ path: string; displayPath?: string }>,
  writeGuards: [] as Array<{ path: string; displayPath?: string }>
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createGitTool: (opts: CapturedGitToolOpts) => {
      state.capturedOpts = opts
      return { name: 'git', execute: vi.fn() }
    }
  }
})

vi.mock('@shuvix/exec-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/exec-client')>()
  return {
    ...actual,
    createExecGitFsClient: (getClient: () => ExecClient) => {
      state.createExecGitFsClient(getClient)
      return state.fakeGitFs
    }
  }
})

vi.mock('../toolExecEnv', () => ({
  resolveToolExecEnv: vi.fn(async () => state.execEnv)
}))

vi.mock('../../services/toolContext', () => ({
  TOOL_ABORTED: 'Aborted',
  resolveProjectConfig: () => ({ workingDirectory: state.workingDirectory }),
  getDesktopSecurityContext: () => ({ enforceGitOp: vi.fn() }),
  assertReadAllowed: (
    _ctx: unknown,
    _cfg: unknown,
    _id: string,
    _tool: string,
    path: string,
    displayPath?: string
  ) => {
    state.readGuards.push({ path, displayPath })
  },
  assertWriteAllowed: (
    _ctx: unknown,
    _cfg: unknown,
    _id: string,
    _tool: string,
    path: string,
    displayPath?: string
  ) => {
    state.writeGuards.push({ path, displayPath })
  }
}))

vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: (reg: { factory: (ctx: { sessionId: string }) => unknown }) => {
    state.registration = reg
  }
}))

vi.mock('../../i18n', () => ({ t: (k: string) => k }))

import '../git'

const enc = new TextEncoder()

function makeRemoteClient(homeDir: string | undefined, files: Record<string, string>): ExecClient {
  return {
    info: homeDir !== undefined ? { home_dir: homeDir } : undefined,
    readBytes: vi.fn(async (filePath: string) => {
      if (!(filePath in files)) throw new Error(`ENOENT: ${filePath}`)
      return { data: enc.encode(files[filePath]), eof: true }
    })
  } as unknown as ExecClient
}

beforeEach(() => {
  state.capturedOpts = undefined
  state.createExecGitFsClient.mockReset()
  state.readGuards = []
  state.writeGuards = []
  state.workingDirectory = '/workspace/repo'
  state.execEnv = {
    isRemote: true,
    remoteCwd: '/workspace/repo',
    client: makeRemoteClient('/home/runner', {}),
    mapGuestPath: (p: string) => p
  }
})

describe('git 工具外部默认 shuvix-execd 远端集成（D-07）', () => {
  it('D-07 isRemote=true 时经 createExecGitFsClient 提供远端 fs，并按 ~/.gitconfig > ~/.config/git/config 解析远端 author', async () => {
    const remoteClient = makeRemoteClient('/home/runner', {
      '/home/runner/.gitconfig': [
        '# comment',
        '[core]',
        '  editor = vim',
        '[user]',
        '  name = "Remote Dev"',
        '; email intentionally delegated to XDG file'
      ].join('\n'),
      '/home/runner/.config/git/config': [
        '[user]',
        '  name = Fallback Name',
        '  email = remote@example.com'
      ].join('\n')
    })
    state.execEnv.client = remoteClient

    state.registration!.factory({ sessionId: 'sess-git-remote' })
    expect(state.capturedOpts).toBeDefined()

    const gitEnv = await state.capturedOpts!.getEnv()
    expect(gitEnv.fs).toBe(state.fakeGitFs)
    expect(gitEnv.dir).toBe('/workspace/repo')
    expect(state.createExecGitFsClient).toHaveBeenCalledTimes(1)
    // 传给 createExecGitFsClient 的 getter 返回同一个远端 ExecClient
    const getter = state.createExecGitFsClient.mock.calls[0][0] as () => ExecClient
    expect(getter()).toBe(remoteClient)

    // 合并解析：name 来自 ~/.gitconfig（去掉引号），email 回退到 ~/.config/git/config
    const author = await gitEnv.resolveAuthorFallback!()
    expect(author).toEqual({ name: 'Remote Dev', email: 'remote@example.com' })
    expect(remoteClient.readBytes).toHaveBeenCalledWith('/home/runner/.gitconfig', 0, 64 * 1024)
    expect(remoteClient.readBytes).toHaveBeenCalledWith(
      '/home/runner/.config/git/config',
      0,
      64 * 1024
    )
  })

  it('D-07 ~/.gitconfig 已含完整 name+email 时不再读 XDG 配置；缺 home_dir 或信息不全返回 undefined', async () => {
    const completeClient = makeRemoteClient('/home/runner', {
      '/home/runner/.gitconfig': '[user]\nname = Full User\nemail = full@example.com\n'
    })
    state.execEnv.client = completeClient
    state.registration!.factory({ sessionId: 'sess-git-2' })

    const env1 = await state.capturedOpts!.getEnv()
    expect(await env1.resolveAuthorFallback!()).toEqual({
      name: 'Full User',
      email: 'full@example.com'
    })
    expect(completeClient.readBytes).toHaveBeenCalledTimes(1)

    // 缺少 home_dir -> undefined
    state.execEnv.client = makeRemoteClient(undefined, {})
    const env2 = await state.capturedOpts!.getEnv()
    expect(await env2.resolveAuthorFallback!()).toBeUndefined()

    // 仅有 name 无 email -> undefined
    state.execEnv.client = makeRemoteClient('/home/runner', {
      '/home/runner/.gitconfig': '[user]\nname = Only Name\n'
    })
    const env3 = await state.capturedOpts!.getEnv()
    expect(await env3.resolveAuthorFallback!()).toBeUndefined()
  })

  it('D-07 resolveDir 在远端环境下按 POSIX 路径解析并经 mapGuestPath 交给读/写路径门', async () => {
    state.execEnv.remoteCwd = '/workspace/app'
    state.execEnv.mapGuestPath = (p) => p.replace('/workspace/app', '/host/app')

    state.registration!.factory({ sessionId: 'sess-git-3' })
    const readDir = await state.capturedOpts!.resolveDir('packages/core', {
      action: 'status',
      mutates: false,
      toolCallId: 'tc-r'
    })
    expect(readDir).toBe('/workspace/app/packages/core')
    expect(state.readGuards).toEqual([
      { path: '/host/app/packages/core', displayPath: 'packages/core' }
    ])

    const writeDir = await state.capturedOpts!.resolveDir('../other-repo', {
      action: 'add',
      mutates: true,
      toolCallId: 'tc-w'
    })
    expect(writeDir).toBe('/workspace/other-repo')
    expect(state.writeGuards).toEqual([
      { path: '/workspace/other-repo', displayPath: '../other-repo' }
    ])
  })
})
