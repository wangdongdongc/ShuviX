/**
 * 桌面知识库管理员远端同步端口单测（Group D: LR-01 ~ LR-04）。
 *
 * 验证 `desktopLibrarianRemotePorts`、`installDesktopLibrarianRemoteSync` 与
 * `desktopAfterLibrarianTaskFinish` 全部经控制面本机 `node:fs` 与 `createNodeGitHttpClient`
 * + `httpCredentialDao` 接线，不依赖执行面 `shuvix-execd`，且顶层导入零 Electron/SQLite 副作用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as nodeFs from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DurableSession, SessionHost } from '@shuvix/agent-runtime'
import type { HttpCredentialRecord } from '@shuvix/app-storage'

const state = vi.hoisted(() => ({
  infoLogs: [] as string[],
  warnLogs: [] as string[],
  credentials: [] as HttpCredentialRecord[],
  flushKnowledgeChanges: vi.fn(async () => {}),
  sessionRows: new Map<
    string,
    { settings: { knowledgeLibrarian?: unknown; workingDirectory?: string } }
  >(),
  sessionRecordsThrow: false
}))

vi.mock('../../../logger', () => ({
  createLogger: () => ({
    info: (msg: string) => state.infoLogs.push(msg),
    warn: (msg: string) => state.warnLogs.push(msg),
    error: vi.fn()
  })
}))

vi.mock('../../../dao/httpCredentialDao', () => ({
  httpCredentialDao: {
    findAll: vi.fn(() => state.credentials)
  }
}))

vi.mock('../coreInstance', () => ({
  knowledgeCore: {
    flushKnowledgeChanges: () => state.flushKnowledgeChanges()
  }
}))

vi.mock('../../sessionRecords', () => ({
  sessionRecords: {
    findById: (id: string) => {
      if (state.sessionRecordsThrow) throw new Error('db unavailable')
      return state.sessionRows.get(id)
    }
  }
}))

import {
  desktopAfterLibrarianTaskFinish,
  desktopLibrarianRemotePorts,
  installDesktopLibrarianRemoteSync
} from '../librarianRemoteSync'

const tempDirs: string[] = []

function makeTempRepoWithOrigin(originUrl?: string): string {
  const dir = nodeFs.mkdtempSync(join(tmpdir(), 'shuvix-lib-remote-'))
  tempDirs.push(dir)
  execSync('git init -b main', { cwd: dir, stdio: 'ignore' })
  nodeFs.writeFileSync(join(dir, 'index.md'), '# KB\n')
  execSync('git -c user.name=T -c user.email=t@e.com -c commit.gpgsign=false add index.md', {
    cwd: dir,
    stdio: 'ignore'
  })
  execSync('git -c user.name=T -c user.email=t@e.com -c commit.gpgsign=false commit -m init', {
    cwd: dir,
    stdio: 'ignore'
  })
  if (originUrl) {
    execSync(`git remote add origin ${originUrl}`, { cwd: dir, stdio: 'ignore' })
  }
  return dir
}

beforeEach(() => {
  state.infoLogs = []
  state.warnLogs = []
  state.credentials = []
  state.flushKnowledgeChanges.mockReset()
  state.flushKnowledgeChanges.mockResolvedValue(undefined)
  state.sessionRows.clear()
  state.sessionRecordsThrow = false
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const d of tempDirs.splice(0)) {
    nodeFs.rmSync(d, { recursive: true, force: true })
  }
})

describe('desktop librarianRemoteSync（Group D）', () => {
  it('LR-01: desktopLibrarianRemotePorts 暴露控制面 node:fs、默认 author 回退、flushCommits 与分级日志', async () => {
    const ports = desktopLibrarianRemotePorts()

    const env = ports.gitEnvFor('/config/knowledge/demo')
    expect(env.fs).toBe(nodeFs)
    expect(env.dir).toBe('/config/knowledge/demo')
    expect(await env.resolveAuthorFallback?.()).toEqual({
      name: 'ShuviX',
      email: 'shuvix@localhost'
    })

    await ports.flushCommits()
    expect(state.flushKnowledgeChanges).toHaveBeenCalledTimes(1)

    ports.log('info', 'sync ok')
    ports.log('warn', 'sync warn')
    expect(state.infoLogs).toEqual(['sync ok'])
    expect(state.warnLogs).toEqual(['sync warn'])
  })

  it('LR-02: desktopLibrarianRemotePorts().httpFor 经控制面 fetch + httpCredentialDao 自动注入凭据，且跨 origin 重定向剥离 Authorization', async () => {
    state.credentials = [
      {
        id: 'c1',
        name: 'KB Remote',
        kind: 'bearer',
        host: 'kb.example.test',
        pathPrefix: '/org',
        username: '',
        headerName: '',
        secret: 'kb-secret-token',
        httpsOnly: true,
        enabled: true,
        description: '',
        createdAt: 1,
        updatedAt: 1
      }
    ]

    const requests: Array<{
      url: string
      headers: Record<string, string>
      redirect?: RequestRedirect
    }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: { ...((init?.headers as Record<string, string>) ?? {}) },
        redirect: init?.redirect
      })
      if (requests.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://mirror.other.test/org/kb.git' }
        })
      }
      return new Response('ok', { status: 200, statusText: 'OK' })
    })
    vi.stubGlobal('fetch', fetchMock)

    const http = await desktopLibrarianRemotePorts().httpFor('/config/knowledge/org')
    const res = await http.request({ url: 'https://kb.example.test/org/kb.git' })

    expect(res.statusCode).toBe(200)
    expect(requests).toHaveLength(2)
    expect(requests[0].redirect).toBe('manual')
    const authKey = Object.keys(requests[0].headers).find(
      (k) => k.toLowerCase() === 'authorization'
    )
    expect(authKey).toBeDefined()
    expect(requests[0].headers[authKey!]).toBe('Bearer kb-secret-token')
    expect(requests[1].url).toBe('https://mirror.other.test/org/kb.git')
    expect(
      Object.keys(requests[1].headers).find((k) => k.toLowerCase() === 'authorization')
    ).toBeUndefined()
  })

  it('LR-03: installDesktopLibrarianRemoteSync 仅包装带 workingDirectory 的管理员会话；非管理员/缺目录/查库异常原样放行', async () => {
    const repoDir = makeTempRepoWithOrigin('https://kb.example.test/org/notes.git')

    const sessions = new Map<string, { submitUser: ReturnType<typeof vi.fn> }>()
    const makeFakeDurable = (id: string): DurableSession => {
      const d = { id, submitUser: vi.fn(async () => ({ ok: true })) }
      sessions.set(id, d)
      return d as unknown as DurableSession
    }
    const baseHost = {
      open: vi.fn(async (sessionId: string) => makeFakeDurable(sessionId))
    } as unknown as SessionHost

    state.sessionRows.set('s-normal', {
      settings: { workingDirectory: repoDir }
    })
    state.sessionRows.set('s-lib-no-dir', {
      settings: { knowledgeLibrarian: { bundle: 'knowledge/notes' } }
    })
    state.sessionRows.set('s-lib', {
      settings: {
        knowledgeLibrarian: { bundle: 'knowledge/notes' },
        workingDirectory: repoDir
      }
    })

    const fetchMock = vi.fn(async () => new Response('fail', { status: 503, statusText: 'Down' }))
    vi.stubGlobal('fetch', fetchMock)

    const wrappedHost = installDesktopLibrarianRemoteSync(baseHost)

    // 普通会话与缺 workingDirectory 的管理员会话直接返回原始 durable（未包 Proxy）
    const normalDurable = await wrappedHost.open('s-normal')
    expect(normalDurable).toBe(sessions.get('s-normal'))

    const noDirDurable = await wrappedHost.open('s-lib-no-dir')
    expect(noDirDurable).toBe(sessions.get('s-lib-no-dir'))

    // sessionRecords 抛错时安全降级为未包装
    state.sessionRecordsThrow = true
    const errDurable = await wrappedHost.open('s-lib')
    expect(errDurable).toBe(sessions.get('s-lib'))
    state.sessionRecordsThrow = false

    // 正常管理员会话被包装：submitUser 会附加 <remote_status> 且在手动回合收尾 flush + 尝试 push
    const libDurable = await wrappedHost.open('s-lib')
    expect(libDurable).not.toBe(sessions.get('s-lib'))

    await libDurable.submitUser('organize notes', { requestId: 'manual-1' })
    const rawSubmit = sessions.get('s-lib')!.submitUser
    expect(rawSubmit).toHaveBeenCalledTimes(1)
    const sentPrompt = rawSubmit.mock.calls[0][0] as string
    expect(sentPrompt).toContain('organize notes')
    expect(sentPrompt).toContain(`<remote_status bundle_dir="${repoDir}">`)
    expect(sentPrompt).toContain('https://kb.example.test/org/notes.git')
    expect(state.flushKnowledgeChanges).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalled()

    // 后台 kb-librarian: 任务回合由 afterTaskFinish 负责 push，不在 submitUser 内重复 flush
    state.flushKnowledgeChanges.mockClear()
    await libDurable.submitUser('batch job', { requestId: 'kb-librarian:job-1' })
    expect(state.flushKnowledgeChanges).not.toHaveBeenCalled()
  })

  it('LR-04: desktopAfterLibrarianTaskFinish 先 flushCommits 再经控制面 fetch + 凭据尝试单次 push，失败静默记入 info 日志不抛错', async () => {
    const repoDir = makeTempRepoWithOrigin('https://kb.example.test/org/notes.git')
    state.credentials = [
      {
        id: 'c2',
        name: 'Push Cred',
        kind: 'bearer',
        host: 'kb.example.test',
        pathPrefix: '/org',
        username: '',
        headerName: '',
        secret: 'push-token-xyz',
        httpsOnly: true,
        enabled: true,
        description: '',
        createdAt: 1,
        updatedAt: 1
      }
    ]

    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: { ...((init?.headers as Record<string, string>) ?? {}) }
      })
      return new Response('rejected', { status: 403, statusText: 'Forbidden' })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(desktopAfterLibrarianTaskFinish('s-lib', repoDir)).resolves.toBeUndefined()

    expect(state.flushKnowledgeChanges).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalled()
    expect(calls[0].url).toContain('https://kb.example.test/org/notes.git/info/refs')
    const authKey = Object.keys(calls[0].headers).find((k) => k.toLowerCase() === 'authorization')
    expect(authKey).toBeDefined()
    expect(calls[0].headers[authKey!]).toBe('Bearer push-token-xyz')
    expect(state.infoLogs.some((m) => m.includes(repoDir))).toBe(true)

    // flush 抛错且无 origin 时同样吞错记 info 日志、不向外抛
    const noRemoteDir = makeTempRepoWithOrigin()
    state.flushKnowledgeChanges.mockRejectedValueOnce(new Error('flush boom'))
    await expect(desktopAfterLibrarianTaskFinish('s-lib', noRemoteDir)).resolves.toBeUndefined()
    expect(state.infoLogs.some((m) => m.includes('flush boom'))).toBe(true)
  })
})
