/**
 * SK-NB-02 & SK-NB-04 —— `previewSessionFile` / `writeSessionFile` 执行面/控制面分流与本机原子写保留权限单测。
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import { SKILL_BUILTIN_PROJECT_ID } from '@shuvix/chat-protocol/skillNotes'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'

const { ROOT, CONFIG_ROOT, DEFAULT_SKILLS_DIR, BUILTIN_SKILLS_DIR, DATA_DIR, state, mockPublish } =
  vi.hoisted(() => {
    const fs = require('node:fs') as typeof import('node:fs')
    const os = require('node:os') as typeof import('node:os')
    const path = require('node:path') as typeof import('node:path')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuvix-fp-skill-routing-'))
    const configRoot = path.join(root, 'home', '.shuvix')
    return {
      ROOT: root,
      CONFIG_ROOT: configRoot,
      DEFAULT_SKILLS_DIR: path.join(configRoot, 'skills'),
      BUILTIN_SKILLS_DIR: path.join(root, 'builtin-skills'),
      DATA_DIR: path.join(root, 'data'),
      state: {
        externalMode: true,
        sessions: new Map<
          string,
          {
            workingDirectory: string
            envId?: string
            projectId?: string
            settings?: { notebookPath?: string }
          }
        >(),
        execClient: null as ExecClient | null,
        envClients: new Map<string, ExecClient>()
      },
      mockPublish: vi.fn()
    }
  })

vi.mock('electron', () => ({
  app: { getPath: () => ROOT, isPackaged: false, getVersion: () => '9.9.9' }
}))

vi.mock('../../utils/paths', () => ({
  getShuvixConfigRoot: () => CONFIG_ROOT,
  getDefaultSkillsDir: () => DEFAULT_SKILLS_DIR,
  getBuiltinSkillsDir: () => BUILTIN_SKILLS_DIR,
  getBuiltinKnowledgeDir: () => join(ROOT, 'builtin-knowledge'),
  getBuiltinAgentsDir: () => join(ROOT, 'builtin-agents'),
  getBuiltinPoliciesDir: () => join(ROOT, 'builtin-policies'),
  getBuiltinHooksDir: () => join(ROOT, 'builtin-hooks'),
  getDataDir: () => DATA_DIR,
  getSharedSkillsDirs: () => ({
    claude: join(ROOT, 'home', '.claude', 'skills'),
    agents: join(ROOT, 'home', '.agents', 'skills')
  })
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => state.externalMode,
  getDefaultExecClient: async () => {
    if (!state.execClient) throw new Error('execClient not configured')
    return state.execClient
  },
  peekDefaultExecSysInfo: () => state.execClient?.info ?? null
}))

vi.mock('../../utils/execd/defaultExecdConfig', () => ({
  resolveDefaultExecdConfig: () =>
    state.externalMode
      ? {
          endpoint: 'tcp://runner:7767',
          authMode: 'psk',
          isolated: true,
          skillsDir: DEFAULT_SKILLS_DIR
        }
      : null
}))

vi.mock('../../utils/appEventBus', () => ({
  appEventBus: { publish: (...args: unknown[]) => mockPublish(...args) }
}))

vi.mock('../sessionService', () => ({
  sessionService: {
    getById: (id: string) => state.sessions.get(id)
  }
}))

vi.mock('../sessionExecEnv', () => ({
  sessionRuntimeEnvId: (sessionId: string) => state.sessions.get(sessionId)?.envId ?? 'host',
  resolveSessionExecEnv: async (sessionId: string) => {
    const envId = state.sessions.get(sessionId)?.envId ?? 'host'
    const client = envId !== 'host' ? state.envClients.get(envId) : state.execClient
    if (!client) throw new Error(`execClient not configured for ${envId}`)
    return { envId, client }
  }
}))

vi.mock('../registryNotes', () => ({
  observeRegistryWrite: (_path: string, fn: () => Promise<unknown>) => fn()
}))

vi.mock('../toolContext', () => ({
  isPathWriteAllowed: () => true,
  resolveProjectConfig: () => ({})
}))

vi.mock('../fileLibrary', () => ({
  recordNoteLinks: vi.fn(async () => undefined)
}))

vi.mock('../resourceWiring', async () => {
  const { parseResourceUri } = await import('@shuvix/chat-protocol/resourceUri')
  return {
    getDesktopResourceGateway: () => ({
      parse: parseResourceUri,
      describe: async (uri: { uri: string; kind: string; target: string }) => ({
        kind: uri.kind,
        uri: uri.uri,
        target: uri.target,
        readonly: uri.kind === 'skill',
        owned: false,
        enabled: false,
        displayLabel: uri.uri
      }),
      resolveLocalPath: async (uri: { kind: string; target: string; relPath?: string }) => {
        if (uri.kind === 'skill') {
          return join(BUILTIN_SKILLS_DIR, uri.target, ...(uri.relPath ? [uri.relPath] : []))
        }
        if (uri.kind === 'agent') return join(CONFIG_ROOT, 'agents', `${uri.target}.md`)
        return null
      }
    })
  }
})

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

import { previewSessionFile, writeSessionFile } from '../filePreviewService'
import { skillService } from '../skillService'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')

function makeMockExecClient(): {
  client: ExecClient
  files: Map<string, Uint8Array>
  statSpy: ReturnType<typeof vi.fn>
  readBytesSpy: ReturnType<typeof vi.fn>
  readStreamSpy: ReturnType<typeof vi.fn>
  writeBytesSpy: ReturnType<typeof vi.fn>
} {
  const files = new Map<string, Uint8Array>()

  const statSpy = vi.fn(async (p: string) => {
    const data = files.get(p)
    if (!data) return { exists: false }
    return { exists: true, is_file: true, is_dir: false, size: data.byteLength, mtime_ms: 1000 }
  })

  const readBytesSpy = vi.fn(async (p: string, offset = 0, length = 65536) => {
    const data = files.get(p)
    if (!data) throw new Error(`ENOENT: ${p}`)
    const end = Math.min(data.byteLength, offset + length)
    const slice = offset >= data.byteLength ? new Uint8Array(0) : data.slice(offset, end)
    return {
      data: slice,
      bytes_read: slice.byteLength,
      total_size: data.byteLength,
      eof: end >= data.byteLength
    }
  })

  const readStreamSpy = vi.fn(async function* (p: string): AsyncIterable<Uint8Array> {
    const data = files.get(p)
    if (!data) throw new Error(`ENOENT: ${p}`)
    yield data
  })

  const writeBytesSpy = vi.fn(async (p: string, data: Uint8Array, _opts?: unknown) => {
    files.set(p, new Uint8Array(data))
    return { bytes_written: data.byteLength, mtime_ms: Date.now() }
  })

  const client = {
    info: { home_dir: join(ROOT, 'home'), temp_dir: '/tmp', shell: '/bin/sh' } as SysInfo,
    stat: statSpy,
    readBytes: readBytesSpy,
    readStream: readStreamSpy,
    writeBytes: writeBytesSpy
  } as unknown as ExecClient

  return { client, files, statSpy, readBytesSpy, readStreamSpy, writeBytesSpy }
}

beforeEach(() => {
  rmSync(CONFIG_ROOT, { recursive: true, force: true })
  rmSync(BUILTIN_SKILLS_DIR, { recursive: true, force: true })
  rmSync(DATA_DIR, { recursive: true, force: true })
  mkdirSync(DEFAULT_SKILLS_DIR, { recursive: true })
  mkdirSync(BUILTIN_SKILLS_DIR, { recursive: true })
  mkdirSync(DATA_DIR, { recursive: true })
  state.sessions.clear()
  state.envClients.clear()
  state.externalMode = true
  state.execClient = null
  mockPublish.mockClear()
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe('SK-NB-02 & SK-NB-04: previewSessionFile / writeSessionFile 路由与回归', () => {
  it('SK-NB-02: 外部 execd 模式下执行面技能（含同 $HOME 的 ~/.shuvix/skills）走 shuvix-execd 原子读写并触发 skill.changed；内置技能与控制面配置走本地 fs 不调 execd', async () => {
    const exec = makeMockExecClient()
    state.execClient = exec.client

    // 1. 执行面技能路径与控制面同 $HOME（~/.shuvix/skills/demo/SKILL.md），但在执行面有独立内容
    const execSkillPath = join(DEFAULT_SKILLS_DIR, 'demo', 'SKILL.md')
    exec.files.set(execSkillPath, encoder.encode('---\nname: demo\n---\nFROM EXECD'))
    state.sessions.set('sess-exec-skill', { workingDirectory: DEFAULT_SKILLS_DIR })

    const previewExec = await previewSessionFile('sess-exec-skill', 'demo/SKILL.md')
    expect(previewExec).toMatchObject({
      kind: 'text',
      path: execSkillPath,
      content: '---\nname: demo\n---\nFROM EXECD'
    })
    expect(exec.statSpy).toHaveBeenCalledWith(execSkillPath, true)

    const updatedSkill = '---\nname: demo\n---\nUPDATED VIA EXECD\n'
    const writeExec = await writeSessionFile('sess-exec-skill', 'demo/SKILL.md', updatedSkill)
    expect(writeExec).toEqual({ ok: true })
    expect(exec.writeBytesSpy).toHaveBeenCalledWith(execSkillPath, expect.any(Uint8Array), {
      createDirs: true,
      atomic: true
    })
    expect(decoder.decode(exec.files.get(execSkillPath)!)).toBe(updatedSkill)
    expect(mockPublish).toHaveBeenCalledWith({ type: 'skill.changed' })

    // 2. 内置技能与控制面配置文档：走控制面本地 fs，绝不发给外部 execd
    exec.statSpy.mockClear()
    exec.readBytesSpy.mockClear()
    exec.readStreamSpy.mockClear()
    exec.writeBytesSpy.mockClear()

    const builtinSkillFile = join(BUILTIN_SKILLS_DIR, 'drawing', 'SKILL.md')
    mkdirSync(join(BUILTIN_SKILLS_DIR, 'drawing'), { recursive: true })
    writeFileSync(builtinSkillFile, '---\nname: drawing\n---\nCONTROL PLANE BUILTIN', 'utf8')
    state.sessions.set('sess-builtin', {
      workingDirectory: BUILTIN_SKILLS_DIR,
      projectId: SKILL_BUILTIN_PROJECT_ID,
      settings: { notebookPath: 'drawing/SKILL.md' }
    })

    const previewBuiltin = await previewSessionFile('sess-builtin', 'drawing/SKILL.md')
    expect(previewBuiltin).toMatchObject({
      kind: 'text',
      path: 'drawing/SKILL.md',
      content: '---\nname: drawing\n---\nCONTROL PLANE BUILTIN'
    })

    const agentsDir = join(CONFIG_ROOT, 'agents')
    const agentFile = join(agentsDir, 'custom.md')
    mkdirSync(agentsDir, { recursive: true })
    writeFileSync(agentFile, '# Old Agent\n', 'utf8')
    state.sessions.set('sess-agent', {
      workingDirectory: agentsDir,
      projectId: REGISTRY_NOTE_PROJECT_IDS.agent,
      settings: { notebookPath: 'custom.md' }
    })

    const previewAgent = await previewSessionFile('sess-agent', 'custom.md')
    expect(previewAgent).toMatchObject({
      kind: 'text',
      path: 'custom.md',
      content: '# Old Agent\n'
    })

    const writeAgent = await writeSessionFile('sess-agent', 'custom.md', '# New Agent\n')
    expect(writeAgent).toEqual({ ok: true })
    expect(readFileSync(agentFile, 'utf8')).toBe('# New Agent\n')

    // 外部 execd 对控制面路径零调用
    expect(exec.statSpy).not.toHaveBeenCalled()
    expect(exec.readBytesSpy).not.toHaveBeenCalled()
    expect(exec.readStreamSpy).not.toHaveBeenCalled()
    expect(exec.writeBytesSpy).not.toHaveBeenCalled()
  })

  it('SK-NB-04: 本机模式 writeSessionFile 原子写保留文件权限并触发 skillService.noteFileWritten 回归', async () => {
    state.externalMode = false

    const skillDir = join(DEFAULT_SKILLS_DIR, 'local-skill')
    const skillFile = join(skillDir, 'SKILL.md')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(skillFile, '---\nname: local-skill\n---\nOld\n', 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(skillFile, 0o640)
    }

    const noteSpy = vi.spyOn(skillService, 'noteFileWritten')
    state.sessions.set('sess-local-skill', { workingDirectory: DEFAULT_SKILLS_DIR })

    const nextContent = '---\nname: local-skill\n---\nSaved atomically\n'
    const res = await writeSessionFile('sess-local-skill', 'local-skill/SKILL.md', nextContent)

    expect(res).toEqual({ ok: true })
    expect(readFileSync(skillFile, 'utf8')).toBe(nextContent)
    if (process.platform !== 'win32') {
      expect(statSync(skillFile).mode & 0o777).toBe(0o640)
    }
    expect(noteSpy).toHaveBeenCalledWith(skillFile)
    // SkillRegistryCore.noteFileWritten 对 onChanged 有防抖定时器，等待其触发 skill.changed
    await vi.waitFor(() => {
      expect(mockPublish).toHaveBeenCalledWith({ type: 'skill.changed' })
    })
    noteSpy.mockRestore()
  })

  it('FP-01 非默认环境 uk-1 技能笔记 previewSessionFile 与 writeSessionFile 路由至 uk-1 ExecClient，不写宿主机 fs 且带 envId 调 noteFileWritten', async () => {
    state.externalMode = false
    const ukExec = makeMockExecClient()
    state.envClients.set('uk-1', ukExec.client)

    const ukDir = '/home/guest/.shuvix/skills'
    const ukFile = `${ukDir}/deploy/SKILL.md`
    ukExec.files.set(ukFile, encoder.encode('---\nname: deploy\n---\nFROM UK-1'))
    state.sessions.set('sess-uk-skill', { workingDirectory: ukDir, envId: 'uk-1' })

    const noteSpy = vi.spyOn(skillService, 'noteFileWritten')
    try {
      const preview = await previewSessionFile('sess-uk-skill', 'deploy/SKILL.md')
      expect(preview).toMatchObject({
        kind: 'text',
        path: ukFile,
        content: '---\nname: deploy\n---\nFROM UK-1'
      })
      expect(ukExec.statSpy).toHaveBeenCalledWith(ukFile, true)

      const updated = '---\nname: deploy\n---\nSAVED TO UK-1\n'
      const writeRes = await writeSessionFile('sess-uk-skill', 'deploy/SKILL.md', updated)
      expect(writeRes).toEqual({ ok: true })
      expect(ukExec.writeBytesSpy).toHaveBeenCalledWith(ukFile, expect.any(Uint8Array), {
        createDirs: true,
        atomic: true
      })
      expect(decoder.decode(ukExec.files.get(ukFile)!)).toBe(updated)
      expect(noteSpy).toHaveBeenCalledWith(ukFile, 'uk-1')
    } finally {
      noteSpy.mockRestore()
    }
  })

  it('FP-02 【回归 DEF-3】非默认环境路径与宿主机控制面 CONFIG_ROOT 同前缀时仍路由到 uk-1 ExecClient 而非宿主机控制面 fs', async () => {
    // 即使 externalMode = true 且路径位于宿主机 CONFIG_ROOT 下（例如 guest home 与宿主机相同），
    // 非默认环境拥有独立文件系统命名空间，绝不能落回宿主机控制面 fs
    state.externalMode = true
    const ukExec = makeMockExecClient()
    state.envClients.set('uk-1', ukExec.client)

    // 宿主机控制面本地放一份不同内容，验证完全不读不写宿主机本地文件
    const sharedPrefixFile = join(DEFAULT_SKILLS_DIR, 'foo', 'SKILL.md')
    mkdirSync(join(DEFAULT_SKILLS_DIR, 'foo'), { recursive: true })
    writeFileSync(sharedPrefixFile, 'HOST CONTROL PLANE CONTENT', 'utf8')

    ukExec.files.set(sharedPrefixFile, encoder.encode('GUEST UK-1 CONTENT'))
    state.sessions.set('sess-uk-collision', {
      workingDirectory: DEFAULT_SKILLS_DIR,
      envId: 'uk-1'
    })

    const preview = await previewSessionFile('sess-uk-collision', 'foo/SKILL.md')
    expect(preview).toMatchObject({
      kind: 'text',
      path: sharedPrefixFile,
      content: 'GUEST UK-1 CONTENT'
    })
    expect(ukExec.statSpy).toHaveBeenCalledWith(sharedPrefixFile, true)

    const writeRes = await writeSessionFile('sess-uk-collision', 'foo/SKILL.md', 'GUEST UPDATED')
    expect(writeRes).toEqual({ ok: true })
    expect(ukExec.writeBytesSpy).toHaveBeenCalledWith(sharedPrefixFile, expect.any(Uint8Array), {
      createDirs: true,
      atomic: true
    })
    expect(decoder.decode(ukExec.files.get(sharedPrefixFile)!)).toBe('GUEST UPDATED')
    // 宿主机本地文件完好无损
    expect(readFileSync(sharedPrefixFile, 'utf8')).toBe('HOST CONTROL PLANE CONTENT')
  })
})
