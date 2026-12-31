import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KNOWLEDGE_USER_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'

interface SessionRow {
  id: string
  projectId: string | null
  workingDirectory: string
  settings: { notebookPath?: string }
  envId?: string
}

const fx = vi.hoisted(() => ({
  root: '',
  workingDirectory: '/ws/phys',
  externalExecd: false,
  isPathWriteAllowed: vi.fn((_cfg?: unknown, _p?: string) => true),
  describeReadonly: false,
  resourceLocalPath: '',
  localPathOf: {} as Record<string, string>,
  sessions: {} as Record<string, SessionRow>,
  sessionEnvClient: { marker: 'session-env-client' },
  execClient: { writeBytes: vi.fn(async () => {}) },
  gwDescribe: vi.fn(),
  gwResolveLocalPath: vi.fn(),
  gwWrite: vi.fn(),
  recordNoteLinks: vi.fn(async (..._args: unknown[]) => {}),
  noteFileWritten: vi.fn((..._args: unknown[]) => {}),
  execPortStat: vi.fn(),
  execPortReadBytes: vi.fn(),
  envPortStat: vi.fn(),
  envPortReadBytes: vi.fn(),
  createExecPortFactory: vi.fn((..._args: unknown[]) => {}),
  resolveSessionExecEnv: vi.fn(async (..._args: unknown[]) => ({})),
  getDefaultExecClient: vi.fn(),
  isExternalDefaultExecd: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => fx.root,
    getAppPath: () => fx.root,
    getVersion: () => '0.0.0-test',
    isPackaged: false,
    name: 'ShuviX'
  }
}))
vi.mock('../../utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths')>()
  return {
    ...actual,
    getSandboxLibsDir: () => fx.root,
    getTempWorkspace: (sid: string) => join(fx.root, 'temp-ws', sid)
  }
})
vi.mock('../sessionService', () => ({
  sessionService: { getById: (id: string) => fx.sessions[id] }
}))
vi.mock('../sessionExecEnv', () => ({
  sessionRuntimeEnvId: (id: string) => fx.sessions[id]?.envId ?? 'host',
  resolveSessionExecEnv: (...args: unknown[]) => fx.resolveSessionExecEnv(...args)
}))
vi.mock('../toolContext', () => ({
  resolveProjectConfig: () => ({ workingDirectory: fx.workingDirectory }),
  isPathWriteAllowed: (cfg: unknown, p: string) => fx.isPathWriteAllowed(cfg, p)
}))
vi.mock('../registryNotes', () => ({
  observeRegistryWrite: (_p: string, fn: () => Promise<unknown>) => fn()
}))
vi.mock('../skillService', () => ({
  skillService: { noteFileWritten: (...args: unknown[]) => fx.noteFileWritten(...args) }
}))
vi.mock('../fileLibrary', () => ({
  recordNoteLinks: (...args: unknown[]) => fx.recordNoteLinks(...args),
  libraryPathOfRef: () => undefined
}))
vi.mock('../shownImages', () => ({ shownImagePathOfRef: () => null }))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: vi.fn() } }))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => fx.isExternalDefaultExecd(),
  getDefaultExecClient: () => fx.getDefaultExecClient()
}))
vi.mock('../resourceWiring', () => ({
  getDesktopResourceGateway: () => ({
    parse: (raw: string) => parseResourceUri(raw),
    describe: fx.gwDescribe,
    resolveLocalPath: fx.gwResolveLocalPath,
    write: fx.gwWrite
  })
}))

type MemPort = {
  stat: (p: string) => Promise<unknown>
  readBytes: (p: string, o: number, l: number) => Promise<unknown>
  readFile: () => Promise<string>
  readTextLines: () => AsyncGenerator<string, void, unknown>
  writeFile: () => Promise<void>
  readdir: () => Promise<never[]>
}

const { execPort, envPort } = vi.hoisted(() => {
  const makeMemPort = (
    statFn: (p: string) => Promise<unknown>,
    readFn: (p: string, o: number, l: number) => Promise<unknown>
  ): MemPort => ({
    stat: statFn,
    readBytes: readFn,
    readFile: async () => '',
    readTextLines: async function* () {},
    writeFile: async () => {},
    readdir: async () => []
  })
  return {
    execPort: makeMemPort(
      (p) => Promise.resolve(fx.execPortStat(p)),
      (p, o, l) => Promise.resolve(fx.execPortReadBytes(p, o, l))
    ),
    envPort: makeMemPort(
      (p) => Promise.resolve(fx.envPortStat(p)),
      (p, o, l) => Promise.resolve(fx.envPortReadBytes(p, o, l))
    )
  }
})

vi.mock('../../utils/toolUtils/nodeFileSystemPort', () => ({
  nodeFileSystemPort: execPort,
  createDesktopExecFileSystemPort: (getClient: () => Promise<unknown>) => {
    fx.createExecPortFactory(getClient)
    return {
      ...envPort,
      stat: async (p: string) => {
        await getClient()
        return envPort.stat(p)
      },
      readBytes: async (p: string, o: number, l: number) => {
        await getClient()
        return envPort.readBytes(p, o, l)
      }
    }
  }
}))

import { controlPlaneFileSystemPort } from '../../utils/toolUtils/controlPlaneFsPort'
import { previewSessionFile, writeSessionFile } from '../filePreviewService'
import { resolvePreviewTargetAsync } from '../fileServing'

const tempDirs: string[] = []

const putLocalFile = (rel: string, content: string): string => {
  const p = join(fx.root, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, content, 'utf8')
  return p
}

beforeEach(() => {
  fx.root = mkdtempSync(join(tmpdir(), 'shuvix-pfr-'))
  tempDirs.push(fx.root)
  fx.workingDirectory = fx.root
  fx.externalExecd = false
  fx.describeReadonly = false
  fx.localPathOf = {}
  fx.sessions = {}
  fx.isPathWriteAllowed.mockReset().mockReturnValue(true)

  fx.recordNoteLinks.mockReset().mockResolvedValue(undefined)
  fx.noteFileWritten.mockReset()
  fx.createExecPortFactory.mockReset()
  fx.execClient.writeBytes.mockReset().mockResolvedValue(undefined)
  fx.resolveSessionExecEnv.mockReset().mockResolvedValue({ client: fx.sessionEnvClient })
  fx.getDefaultExecClient.mockReset().mockResolvedValue(fx.execClient)
  fx.isExternalDefaultExecd.mockReset().mockImplementation(() => fx.externalExecd)

  fx.execPortStat.mockReset().mockImplementation(async (_p: string) => ({
    isFile: true,
    isDirectory: false,
    size: Buffer.byteLength('EXEC-CONTENT\n'),
    mtimeMs: 1
  }))
  fx.execPortReadBytes
    .mockReset()
    .mockImplementation(async (_p: string, o: number, l: number) =>
      new TextEncoder().encode('EXEC-CONTENT\n').subarray(o, o + l)
    )
  fx.envPortStat.mockReset().mockImplementation(async () => ({
    isFile: true,
    isDirectory: false,
    size: Buffer.byteLength('ENV-CONTENT\n'),
    mtimeMs: 1
  }))
  fx.envPortReadBytes
    .mockReset()
    .mockImplementation(async (_p: string, o: number, l: number) =>
      new TextEncoder().encode('ENV-CONTENT\n').subarray(o, o + l)
    )

  fx.resourceLocalPath = putLocalFile('resources/custom.md', 'LOCAL-RESOURCE-CONTENT\n')
  fx.gwDescribe.mockReset().mockImplementation(async (u: ParsedResourceUri) => ({
    kind: u.kind,
    uri: u.uri,
    target: u.target,
    readonly: fx.describeReadonly,
    owned: true,
    enabled: true,
    displayLabel: u.uri
  }))
  fx.gwResolveLocalPath
    .mockReset()
    .mockImplementation(
      async (u: ParsedResourceUri) => fx.localPathOf[u.uri] ?? fx.resourceLocalPath
    )
  fx.gwWrite.mockReset()
})

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('filePreviewService / fileServing 资源路由与物理路径分流', () => {
  it('PFR-1 资源笔记本预览走 gateway.resolveLocalPath 与本地控制面 port，外部 execd 下也不碰 exec port', async () => {
    const sid = 's-pfr1'
    fx.sessions[sid] = {
      id: sid,
      projectId: '__agents__',
      settings: { notebookPath: 'custom.md' },
      workingDirectory: fx.root
    }
    fx.externalExecd = true
    const localStatSpy = vi.spyOn(controlPlaneFileSystemPort, 'stat')

    try {
      const r = await previewSessionFile(sid, 'custom.md')
      expect(r).toMatchObject({
        kind: 'text',
        content: 'LOCAL-RESOURCE-CONTENT\n',
        path: 'custom.md'
      })
      expect(fx.gwResolveLocalPath).toHaveBeenCalled()
      expect(localStatSpy).toHaveBeenCalledWith(fx.resourceLocalPath)
      expect(fx.execPortStat).not.toHaveBeenCalled()
      expect(fx.execPortReadBytes).not.toHaveBeenCalled()
      expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()
    } finally {
      localStatSpy.mockRestore()
    }
  })

  it('PFR-2 非资源物理路径：外部默认 execd 走 nodeFileSystemPort；非 host 环境走 resolveSessionExecEnv', async () => {
    const sidExt = 's-pfr2-ext'
    const remoteLog = putLocalFile('local-decoy.log', 'LOCAL-DECOY')
    fx.sessions[sidExt] = {
      id: sidExt,
      projectId: 'p-normal',
      settings: {},
      workingDirectory: fx.root,
      envId: 'host'
    }
    fx.externalExecd = true
    const localStatSpy = vi.spyOn(controlPlaneFileSystemPort, 'stat')

    try {
      const r1 = await previewSessionFile(sidExt, remoteLog)
      expect(r1).toMatchObject({ kind: 'text', content: 'EXEC-CONTENT\n' })
      expect(fx.execPortStat).toHaveBeenCalledWith(remoteLog)
      expect(localStatSpy).not.toHaveBeenCalled()
      expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()

      const sidEnv = 's-pfr2-env'
      fx.sessions[sidEnv] = {
        id: sidEnv,
        projectId: 'p-normal',
        settings: {},
        workingDirectory: '/remote/work',
        envId: 'uk-1'
      }
      fx.externalExecd = false
      const r2 = await previewSessionFile(sidEnv, '/remote/work/app.log')
      expect(r2).toMatchObject({ kind: 'text', content: 'ENV-CONTENT\n' })
      expect(fx.resolveSessionExecEnv).toHaveBeenCalledWith(sidEnv)
      expect(fx.envPortStat).toHaveBeenCalledWith('/remote/work/app.log')
      expect(fx.execPortStat).not.toHaveBeenCalledWith('/remote/work/app.log')
      expect(readFileSync(remoteLog, 'utf8')).toBe('LOCAL-DECOY')
    } finally {
      localStatSpy.mockRestore()
    }
  })

  it('PFR-3 writeSessionFile：只读资源拒写不改盘；可写资源本地原子写并回执；外部 execd 非资源走 execClient', async () => {
    const sid = 's-pfr3'
    fx.sessions[sid] = {
      id: sid,
      projectId: '__agents__',
      settings: { notebookPath: 'custom.md' },
      workingDirectory: fx.root
    }
    fx.describeReadonly = true
    const roRes = await writeSessionFile(sid, 'custom.md', 'BLOCKED')
    expect(roRes.ok).toBe(false)
    expect(readFileSync(fx.resourceLocalPath, 'utf8')).toBe('LOCAL-RESOURCE-CONTENT\n')

    fx.describeReadonly = false
    fx.isPathWriteAllowed.mockReturnValue(true)
    const okRes = await writeSessionFile(sid, 'custom.md', 'NEW RESOURCE TEXT\n')
    expect(okRes).toEqual({ ok: true })
    expect(readFileSync(fx.resourceLocalPath, 'utf8')).toBe('NEW RESOURCE TEXT\n')
    expect(fx.recordNoteLinks).toHaveBeenCalledWith(fx.resourceLocalPath, 'NEW RESOURCE TEXT\n')
    expect(fx.noteFileWritten).toHaveBeenCalledWith(fx.resourceLocalPath, 'host')
    expect(fx.gwWrite).not.toHaveBeenCalled()

    fx.externalExecd = true
    const sidPlain = 's-pfr3-ext'
    const remoteTarget = join(fx.root, 'exec-only.log')
    fx.sessions[sidPlain] = {
      id: sidPlain,
      projectId: 'p-normal',
      settings: {},
      workingDirectory: fx.root,
      envId: 'host'
    }
    const extRes = await writeSessionFile(sidPlain, remoteTarget, 'to execd')
    expect(extRes).toEqual({ ok: true })
    expect(fx.execClient.writeBytes).toHaveBeenCalledWith(
      remoteTarget,
      new TextEncoder().encode('to execd'),
      { createDirs: true, atomic: true }
    )
    expect(existsSync(remoteTarget)).toBe(false)
  })

  it('PFR-4 resolvePreviewTargetAsync：资源相对路径与直接 URI 解到 local target，非资源绝对路径解到 exec target', async () => {
    const sid = 's-pfr4'
    fx.sessions[sid] = {
      id: sid,
      projectId: KNOWLEDGE_USER_PROJECT_ID,
      settings: { notebookPath: 'notes/sub/a.md' },
      workingDirectory: fx.root,
      envId: 'host'
    }
    const picLocal = putLocalFile('resources/pic.png', 'fake-png-bytes')
    fx.localPathOf['shuvix://knowledge/notes/sub/pic.png'] = picLocal

    const t1 = await resolvePreviewTargetAsync(sid, 'pic.png')
    expect(t1).toEqual({ kind: 'local', absolutePath: picLocal })
    expect(
      fx.gwResolveLocalPath.mock.calls.some(
        (c) => c[0]?.uri === 'shuvix://knowledge/notes/sub/pic.png'
      )
    ).toBe(true)

    const agentLocal = putLocalFile('resources/agent-custom.md', 'agent custom')
    fx.localPathOf['shuvix://agent/custom'] = agentLocal
    const t2 = await resolvePreviewTargetAsync(sid, 'shuvix://agent/custom')
    expect(t2).toEqual({ kind: 'local', absolutePath: agentLocal })
    expect(
      fx.gwResolveLocalPath.mock.calls.some((c) => c[0]?.uri === 'shuvix://agent/custom')
    ).toBe(true)

    fx.externalExecd = true
    const plainAbs = join(fx.root, 'plain-exec.log')
    const t3 = await resolvePreviewTargetAsync(sid, plainAbs)
    expect(t3.kind).toBe('exec')
    if (t3.kind === 'exec') {
      expect(t3.absolutePath).toBe(plainAbs)
      expect(await t3.getClient()).toBe(fx.execClient)
    }
  })
})
