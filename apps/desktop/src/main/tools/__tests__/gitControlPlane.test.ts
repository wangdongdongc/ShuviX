/**
 * 桌面内置 `git` 工具仅控制面可用（Control-Plane-Only）契约测试（Group B: DG-01 ~ DG-09 + CP-02）。
 *
 * 真实调用 `isControlPlanePath`（经 `SHUVIX_CONFIG_DIR` 隔离临时控制面根目录，不 mock 路径守卫）
 * 与经 `registerBuiltinTool` 捕获的桌面注册项，验证：
 * - 工具描述与不可用提示明确限定控制面并引导执行面改用 bash + 原生 git；
 * - 缺省 dir 与显式 dir 指向执行面、或会话位于非宿主运行环境时，均统一返回 isError: true、
 *   零路径询问、零 enforceGitOp、零 execd；
 * - 控制面内真实 git 读写、跨控制面目录权限门、help 豁免、globalGitAuthor 回退、
 *   控制面原生 fetch + 凭据注入以及控制面内符号链接逃逸拦截（CP-02）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as nodeFs from 'node:fs'
import { execSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { HttpCredentialRecord } from '@shuvix/app-storage'
import {
  invokeTool,
  resultText,
  type InvokableTool
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

interface CapturedRegistration {
  name: string
  factory: (ctx: { sessionId: string }) => InvokableTool
  describe: () => { description: string; parameters: unknown }
}

const state = vi.hoisted(() => ({
  registration: undefined as CapturedRegistration | undefined,
  workingDirectory: '',
  runtimeEnvId: 'host',
  externalExecd: false,
  credentials: [] as HttpCredentialRecord[],
  readGuards: [] as Array<{ path: string; displayPath?: string }>,
  writeGuards: [] as Array<{ path: string; displayPath?: string }>,
  gitOps: [] as Array<{ gitAction: string; command: string; force: boolean; delete: boolean }>,
  getDefaultExecClient: vi.fn(async () => {
    throw new Error('execd must never be invoked by desktop control-plane git tool')
  })
}))

vi.mock('../../services/toolContext', () => ({
  TOOL_ABORTED: 'Aborted',
  resolveProjectConfig: () => ({ workingDirectory: state.workingDirectory }),
  sessionRuntimeEnvId: () => state.runtimeEnvId,
  getDesktopSecurityContext: () => ({
    enforceGitOp: async (object: {
      gitAction: string
      command: string
      force: boolean
      delete: boolean
    }) => {
      state.gitOps.push({ ...object })
    }
  }),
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
  registerBuiltinTool: (reg: CapturedRegistration) => {
    state.registration = reg
  }
}))

vi.mock('../../i18n', () => ({ t: (k: string) => k }))

vi.mock('../../dao/httpCredentialDao', () => ({
  httpCredentialDao: {
    findAll: vi.fn(() => state.credentials)
  }
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => state.externalExecd,
  getDefaultExecClient: (...args: unknown[]) =>
    (state.getDefaultExecClient as (...a: unknown[]) => unknown)(...args)
}))

import {
  DESKTOP_GIT_DESCRIPTION,
  assertControlPlaneGitAllowed,
  controlPlaneGitUnavailableMessage,
  isControlPlaneGitAllowed
} from '../git'
import { getShuvixConfigRoot, getShuvixKnowledgeRootDir } from '../../utils/paths'

const tempDirs: string[] = []
let prevConfigDir: string | undefined
let configRoot = ''
let execPlaneDir = ''

function trackTempDir(prefix: string): string {
  const dir = nodeFs.mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTool(sessionId = 'sess-cp-git'): InvokableTool {
  if (!state.registration) throw new Error('git tool was not registered')
  return state.registration.factory({ sessionId })
}

beforeEach(() => {
  prevConfigDir = process.env.SHUVIX_CONFIG_DIR
  configRoot = trackTempDir('shuvix-cp-config-')
  execPlaneDir = trackTempDir('shuvix-exec-plane-')
  process.env.SHUVIX_CONFIG_DIR = configRoot

  state.workingDirectory = execPlaneDir
  state.runtimeEnvId = HOST_ENVIRONMENT_ID
  state.externalExecd = false
  state.credentials = []
  state.readGuards = []
  state.writeGuards = []
  state.gitOps = []
  state.getDefaultExecClient.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (prevConfigDir === undefined) delete process.env.SHUVIX_CONFIG_DIR
  else process.env.SHUVIX_CONFIG_DIR = prevConfigDir
  for (const d of tempDirs.splice(0)) {
    nodeFs.rmSync(d, { recursive: true, force: true })
  }
})

describe('桌面内置 git 工具控制面限制（Group B）', () => {
  it('DG-01: DESKTOP_GIT_DESCRIPTION、describe() 与 factory().description 均声明仅控制面可用并移除旧提示', () => {
    expect(DESKTOP_GIT_DESCRIPTION).not.toContain('Prefer this tool over shell git.')
    expect(DESKTOP_GIT_DESCRIPTION).toContain('Control-plane only')
    expect(DESKTOP_GIT_DESCRIPTION).toContain('bash')

    expect(state.registration?.describe().description).toBe(DESKTOP_GIT_DESCRIPTION)
    expect(makeTool().description).toBe(DESKTOP_GIT_DESCRIPTION)
  })

  it('DG-02: 执行面工作目录 + 缺省 dir → 返回 isError: true（含不可用说明），零路径询问、零 enforceGitOp、零 execd', async () => {
    const tool = makeTool()
    const expectedText = controlPlaneGitUnavailableMessage(resolve(execPlaneDir))

    for (const args of [{ action: 'status' as const }, { action: 'init' as const }]) {
      const { result } = await invokeTool(tool, args)
      expect(result).toStrictEqual({
        isError: true,
        content: [{ type: 'text', text: expectedText }]
      })
    }

    expect(state.readGuards).toEqual([])
    expect(state.writeGuards).toEqual([])
    expect(state.gitOps).toEqual([])
    expect(state.getDefaultExecClient).not.toHaveBeenCalled()
    expect(nodeFs.existsSync(join(execPlaneDir, '.git'))).toBe(false)
  })

  it('DG-03: 工作目录在控制面但显式 dir 指向执行面（相对/绝对）→ 跳过路径守卫，与缺省 dir 一致返回 isError: true', async () => {
    const kbDir = join(configRoot, 'knowledge', 'docs')
    nodeFs.mkdirSync(kbDir, { recursive: true })
    state.workingDirectory = kbDir

    const tool = makeTool()
    const expectedAbs = resolve(execPlaneDir)
    const expectedText = controlPlaneGitUnavailableMessage(expectedAbs)

    const readOut = await invokeTool(tool, { action: 'status', dir: execPlaneDir })
    expect(readOut.result).toStrictEqual({
      isError: true,
      content: [{ type: 'text', text: expectedText }]
    })

    const writeOut = await invokeTool(tool, {
      action: 'add',
      dir: execPlaneDir,
      paths: ['a.txt']
    })
    expect(writeOut.result).toStrictEqual({
      isError: true,
      content: [{ type: 'text', text: expectedText }]
    })

    expect(state.readGuards).toEqual([])
    expect(state.writeGuards).toEqual([])
    expect(state.gitOps).toEqual([])
    expect(state.getDefaultExecClient).not.toHaveBeenCalled()
  })

  it('DG-04: 非宿主运行环境（如 Unkernel / 远程环境）即使目标在控制面路径也一律拒绝，缺省与显式 dir 行为一致', async () => {
    const kbDir = join(configRoot, 'knowledge', 'team')
    nodeFs.mkdirSync(kbDir, { recursive: true })
    state.workingDirectory = kbDir
    state.runtimeEnvId = 'unkernel-vm-1'

    expect(isControlPlaneGitAllowed('sess-cp-git', kbDir)).toBe(false)
    expect(() => assertControlPlaneGitAllowed('sess-cp-git', kbDir)).toThrow(
      controlPlaneGitUnavailableMessage(kbDir)
    )

    const tool = makeTool()
    const expected = {
      isError: true,
      content: [{ type: 'text', text: controlPlaneGitUnavailableMessage(resolve(kbDir)) }]
    }

    const omitted = await invokeTool(tool, { action: 'status' })
    const explicit = await invokeTool(tool, { action: 'status', dir: kbDir })

    expect(omitted.result).toStrictEqual(expected)
    expect(explicit.result).toStrictEqual(expected)
    expect(state.readGuards).toEqual([])
    expect(state.writeGuards).toEqual([])
    expect(state.gitOps).toEqual([])
    expect(state.getDefaultExecClient).not.toHaveBeenCalled()
  })

  it('DG-05: 控制面目录（含外部默认 execd 模式下）正常走 node:fs 执行 git，且外部 execd 下 ~/.shuvix/skills 被拒绝', async () => {
    const kbDir = join(configRoot, 'knowledge', 'notes')
    const skillsDir = join(configRoot, 'skills', 'demo-skill')
    nodeFs.mkdirSync(kbDir, { recursive: true })
    nodeFs.mkdirSync(skillsDir, { recursive: true })

    // 即使外部默认 execd 启用，控制面知识库仍允许走本机 node:fs，而用户技能目录归属执行面被拒绝
    state.externalExecd = true
    state.workingDirectory = kbDir
    expect(isControlPlaneGitAllowed('sess-cp-git', kbDir)).toBe(true)
    expect(isControlPlaneGitAllowed('sess-cp-git', skillsDir)).toBe(false)

    const tool = makeTool()
    const initRes = await invokeTool(tool, { action: 'init' })
    expect(initRes.result.isError).toBeUndefined()
    expect(nodeFs.existsSync(join(kbDir, '.git'))).toBe(true)

    nodeFs.writeFileSync(join(kbDir, 'index.md'), '# Notes\n')
    const addRes = await invokeTool(tool, { action: 'add', paths: ['index.md'] })
    expect(addRes.result.isError).toBeUndefined()

    const commitRes = await invokeTool(tool, {
      action: 'commit',
      message: 'initial note',
      authorName: 'Librarian',
      authorEmail: 'lib@example.com'
    })
    expect(commitRes.result.isError).toBeUndefined()
    expect(resultText(commitRes.result)).toContain('initial note')
    expect(state.gitOps.map((g) => g.gitAction)).toEqual(['init', 'add', 'commit'])

    // 外部 execd 模式下对 skillsDir 的 git 调用直接被拒
    const skillOut = await invokeTool(tool, { action: 'status', dir: skillsDir })
    expect(skillOut.result).toStrictEqual({
      isError: true,
      content: [{ type: 'text', text: controlPlaneGitUnavailableMessage(resolve(skillsDir)) }]
    })
    expect(state.getDefaultExecClient).not.toHaveBeenCalled()
  })

  it('DG-06: 显式 dir 指向另一控制面目录时按读/写语义过路径守卫并执行操作', async () => {
    const workKb = join(configRoot, 'knowledge', 'work-kb')
    const otherArt = join(configRoot, 'artifacts', 'sess-1')
    nodeFs.mkdirSync(workKb, { recursive: true })
    nodeFs.mkdirSync(otherArt, { recursive: true })
    execSync('git init -b main', { cwd: otherArt, stdio: 'ignore' })
    nodeFs.writeFileSync(join(otherArt, 'chart.svg'), '<svg/>')

    state.workingDirectory = workKb
    const tool = makeTool()

    const st = await invokeTool(tool, { action: 'status', dir: otherArt })
    expect(st.result.isError).toBeUndefined()
    expect(resultText(st.result)).toContain('chart.svg')

    const ad = await invokeTool(tool, { action: 'add', dir: otherArt, paths: ['chart.svg'] })
    expect(ad.result.isError).toBeUndefined()

    expect(state.readGuards).toEqual([{ path: otherArt, displayPath: otherArt }])
    expect(state.writeGuards).toEqual([{ path: otherArt, displayPath: otherArt }])
    expect(state.gitOps.map((g) => g.gitAction)).toEqual(['status', 'add'])
  })

  it('DG-07: action:"help" 在执行面目录和非宿主环境下均正常返回手册，不触发路径门或校验', async () => {
    state.workingDirectory = execPlaneDir
    state.runtimeEnvId = 'remote-docker'
    const tool = makeTool()

    const { result } = await invokeTool(tool, { action: 'help' })
    expect(result.isError).toBeUndefined()
    expect(resultText(result)).toContain('git')
    expect(state.readGuards).toEqual([])
    expect(state.writeGuards).toEqual([])
    expect(state.gitOps).toEqual([])
  })

  it('DG-08: commit 缺省 author 时按控制面 ~/.gitconfig > $XDG_CONFIG_HOME/git/config 合并回退', async () => {
    const kbDir = join(configRoot, 'knowledge', 'author-test')
    nodeFs.mkdirSync(kbDir, { recursive: true })
    execSync('git init -b main', { cwd: kbDir, stdio: 'ignore' })
    nodeFs.writeFileSync(join(kbDir, 'doc.md'), 'v1\n')

    const fakeHome = trackTempDir('shuvix-git-home-')
    const fakeXdg = join(fakeHome, 'xdg')
    nodeFs.mkdirSync(join(fakeXdg, 'git'), { recursive: true })
    nodeFs.writeFileSync(
      join(fakeHome, '.gitconfig'),
      ['# comment', '[core]', '  autocrlf = false', '[user]', '  name = "Control User"'].join('\n')
    )
    nodeFs.writeFileSync(
      join(fakeXdg, 'git', 'config'),
      ['[user]', '  name = Xdg Ignored', '  email = control@example.test'].join('\n')
    )

    const prevHome = process.env.HOME
    const prevXdg = process.env.XDG_CONFIG_HOME
    process.env.HOME = fakeHome
    process.env.XDG_CONFIG_HOME = fakeXdg
    try {
      state.workingDirectory = kbDir
      const tool = makeTool()
      await invokeTool(tool, { action: 'add', paths: ['doc.md'] })
      const commitRes = await invokeTool(tool, { action: 'commit', message: 'fallback author' })
      expect(commitRes.result.isError).toBeUndefined()

      const authorLine = execSync('git log -1 --format="%an <%ae>"', {
        cwd: kbDir,
        encoding: 'utf8'
      }).trim()
      expect(authorLine).toBe('Control User <control@example.test>')
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdg
    }
  })

  it('DG-09: 远端 fetch 走控制面原生 fetch（redirect: manual）并从 httpCredentialDao 注入凭据，不经 execd', async () => {
    const kbDir = join(configRoot, 'knowledge', 'remote-kb')
    nodeFs.mkdirSync(kbDir, { recursive: true })
    execSync('git init -b main', { cwd: kbDir, stdio: 'ignore' })
    execSync('git remote add origin https://git.example.test/team/kb.git', {
      cwd: kbDir,
      stdio: 'ignore'
    })

    state.credentials = [
      {
        id: 'cred-1',
        name: 'Team Git',
        kind: 'bearer',
        host: 'git.example.test',
        pathPrefix: '/team',
        username: '',
        headerName: '',
        secret: 'tok-control-plane-123',
        httpsOnly: true,
        enabled: true,
        description: '',
        createdAt: 1,
        updatedAt: 1
      }
    ]

    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return new Response('unauthorized', { status: 401, statusText: 'Unauthorized' })
    })
    vi.stubGlobal('fetch', fetchMock)

    state.workingDirectory = kbDir
    const tool = makeTool()
    await invokeTool(tool, { action: 'fetch', remote: 'origin' })

    expect(fetchMock).toHaveBeenCalled()
    expect(calls[0].url).toContain('https://git.example.test/team/kb.git/info/refs')
    expect(calls[0].init?.redirect).toBe('manual')
    const headers = calls[0].init?.headers as Record<string, string>
    const authKey = Object.keys(headers).find((k) => k.toLowerCase() === 'authorization')
    expect(authKey).toBeDefined()
    expect(headers[authKey!]).toBe('Bearer tok-control-plane-123')
    expect(state.getDefaultExecClient).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')(
    'CP-02: 控制面目录内指向执行面的符号链接（含尚未存在的后代路径）在缺省 dir 与显式 dir 下均被拦截且零路径询问',
    async () => {
      const kbRoot = join(configRoot, 'knowledge')
      nodeFs.mkdirSync(kbRoot, { recursive: true })
      const escapeLink = join(kbRoot, 'escape-repo')
      nodeFs.symlinkSync(execPlaneDir, escapeLink)

      expect(isControlPlaneGitAllowed('sess-cp-git', escapeLink)).toBe(false)
      expect(isControlPlaneGitAllowed('sess-cp-git', join(escapeLink, 'future-sub'))).toBe(false)

      // 1) 作为工作目录（缺省 dir）
      state.workingDirectory = escapeLink
      const tool = makeTool()
      const omitted = await invokeTool(tool, { action: 'status' })
      expect(omitted.result).toStrictEqual({
        isError: true,
        content: [{ type: 'text', text: controlPlaneGitUnavailableMessage(resolve(escapeLink)) }]
      })

      // 2) 作为显式 dir（含符号链接下的未创建子目录）
      state.workingDirectory = kbRoot
      const nestedUnderLink = join(escapeLink, 'sub', 'new-repo')
      const explicit = await invokeTool(tool, { action: 'init', dir: nestedUnderLink })
      expect(explicit.result).toStrictEqual({
        isError: true,
        content: [
          { type: 'text', text: controlPlaneGitUnavailableMessage(resolve(nestedUnderLink)) }
        ]
      })

      expect(state.readGuards).toEqual([])
      expect(state.writeGuards).toEqual([])
      expect(state.gitOps).toEqual([])
      expect(state.getDefaultExecClient).not.toHaveBeenCalled()
    }
  )
})

describe('isControlPlaneGitAllowed 白名单边界', () => {
  it('GIT-WL-1 host 环境下 shuvix 知识库根内的目录允许使用内置 git', () => {
    const kbDir = join(getShuvixKnowledgeRootDir(), 'bundle-1')
    nodeFs.mkdirSync(kbDir, { recursive: true })
    expect(state.runtimeEnvId).toBe(HOST_ENVIRONMENT_ID)
    expect(isControlPlaneGitAllowed('sess-cp-git', kbDir)).toBe(true)
  })

  it('GIT-WL-2 agents 与 policies 不在 git 白名单，artifacts 在白名单', () => {
    const agentsDir = join(getShuvixConfigRoot(), 'agents')
    const policiesDir = join(getShuvixConfigRoot(), 'policies')
    const artifactsDir = join(getShuvixConfigRoot(), 'artifacts', 'sess-cp-git')
    for (const d of [agentsDir, policiesDir, artifactsDir]) nodeFs.mkdirSync(d, { recursive: true })

    expect(isControlPlaneGitAllowed('sess-cp-git', agentsDir)).toBe(false)
    expect(isControlPlaneGitAllowed('sess-cp-git', policiesDir)).toBe(false)
    expect(isControlPlaneGitAllowed('sess-cp-git', artifactsDir)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'GIT-WL-3 知识库目录内指向 agents 的逃逸 symlink 不被白名单放行',
    () => {
      const agentsDir = join(getShuvixConfigRoot(), 'agents')
      const kbDir = join(getShuvixKnowledgeRootDir(), 'bundle-1')
      nodeFs.mkdirSync(agentsDir, { recursive: true })
      nodeFs.mkdirSync(kbDir, { recursive: true })
      const escapeLink = join(kbDir, 'escape-agents')
      nodeFs.symlinkSync(agentsDir, escapeLink)

      expect(isControlPlaneGitAllowed('sess-cp-git', escapeLink)).toBe(false)
      expect(isControlPlaneGitAllowed('sess-cp-git', join(escapeLink, 'nested'))).toBe(false)
    }
  )
})
