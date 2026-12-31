import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { KNOWLEDGE_USER_PROJECT_ID } from '@shuvix/chat-protocol/knowledge'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { GateVerdict } from '@shuvix/agent-runtime'
import type { NetworkCallFacts } from '../../../shared/network'
import type { ClientContext } from '../registry'
import { listDefinitions } from '../registry'
import { setNetworkPathGate } from '../../frontend/network/pathGate'

type PathGate = NonNullable<Parameters<typeof setNetworkPathGate>[0]>

interface SessionRow {
  id: string
  projectId?: string | null
  workingDirectory?: string
  settings?: { notebookPath?: string }
  envId?: string
}

const fx = vi.hoisted(() => ({
  root: '',
  cwdDir: '',
  externalExecd: false,
  readonly: false,
  writeAllowed: true,
  defaultLocalPath: null as string | null,
  localPathByUri: {} as Record<string, string>,
  resolvedInputs: [] as ParsedResourceUri[],
  sessions: {} as Record<string, SessionRow>,
  execClient: { writeBytes: vi.fn() },
  sessionClient: { writeBytes: vi.fn() },
  observeRegistryWrite: vi.fn(),
  noteFileWritten: vi.fn(),
  recordNoteLinks: vi.fn(),
  isPathWriteAllowed: vi.fn(),
  resolveProjectConfig: vi.fn(),
  resolveSessionExecEnv: vi.fn(),
  gw: {
    parse: vi.fn(),
    resolveLocalPath: vi.fn(),
    describe: vi.fn(),
    write: vi.fn(),
    list: vi.fn(),
    read: vi.fn()
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => fx.root,
    getAppPath: () => fx.root,
    getVersion: () => '0.0.0-test',
    isPackaged: false
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))
vi.mock('../../services/filesWatcherService', () => ({
  scanSessionFiles: vi.fn(),
  scanSessionDir: vi.fn(),
  watchSessionFile: vi.fn(),
  unwatchSessionFile: vi.fn()
}))
vi.mock('../../services/previewWindowService', () => ({ openFileInWindow: vi.fn() }))
vi.mock('../../services/imageFileActions', () => ({
  copyImageFile: vi.fn(),
  saveImageFile: vi.fn()
}))
vi.mock('../ipcAdapter', () => ({ webContentsOf: vi.fn(() => undefined) }))
vi.mock('../../services/artifacts/listing', () => ({ listSessionArtifacts: vi.fn() }))
vi.mock('../../services/artifacts/pins', () => ({
  readArtifactForRef: vi.fn(),
  readCurrentArtifact: vi.fn()
}))
vi.mock('../../services/sessionRecords', () => ({
  sessionRecords: { findChildren: vi.fn(() => []) }
}))
vi.mock('../../services/sessionService', () => ({
  sessionService: { getById: (id: string) => fx.sessions[id] }
}))
vi.mock('../../services/sessionExecEnv', () => ({
  sessionRuntimeEnvId: (id: string) => fx.sessions[id]?.envId ?? 'host',
  resolveSessionExecEnv: (id: string) => fx.resolveSessionExecEnv(id)
}))
vi.mock('../../services/toolContext', () => ({
  resolveProjectConfig: (id: string) => fx.resolveProjectConfig(id),
  isPathWriteAllowed: (cfg: unknown, p: string) => fx.isPathWriteAllowed(cfg, p)
}))
vi.mock('../../services/resourceWiring', () => ({
  getDesktopResourceGateway: vi.fn(() => fx.gw)
}))
vi.mock('../../services/registryNotes', () => ({
  observeRegistryWrite: (p: string, fn: () => Promise<unknown>) => fx.observeRegistryWrite(p, fn)
}))
vi.mock('../../services/skillService', () => ({
  skillService: { noteFileWritten: (...args: unknown[]) => fx.noteFileWritten(...args) }
}))
vi.mock('../../services/fileLibrary', () => ({
  recordNoteLinks: (...args: unknown[]) => fx.recordNoteLinks(...args),
  libraryPathOfRef: () => undefined
}))
vi.mock('../../services/shownImages', () => ({ shownImagePathOfRef: () => null }))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: vi.fn(() => fx.externalExecd),
  getDefaultExecClient: vi.fn(async () => fx.execClient)
}))

import { controlPlaneFileSystemPort } from '../../utils/toolUtils/controlPlaneFsPort'
import { registerFilesHandlers } from '../filesHandlers'

const SID = 's1'

const allowV = (): GateVerdict =>
  ({
    allowed: true,
    downgraded: false,
    decision: { effect: 'allow', matched: [], winning: 'default' }
  }) as unknown as GateVerdict

const denyV = (msg?: string): GateVerdict =>
  ({
    allowed: false,
    downgraded: false,
    ...(msg !== undefined ? { message: msg } : {}),
    decision: {
      effect: 'deny',
      matched: ['p'],
      winning: 'p',
      ...(msg !== undefined ? { reason: msg } : {})
    }
  }) as unknown as GateVerdict

const askDowngradedV = (): GateVerdict =>
  ({
    allowed: false,
    downgraded: true,
    decision: { effect: 'ask', matched: ['p'], winning: 'p' }
  }) as unknown as GateVerdict

const networkFacts: NetworkCallFacts = {
  peer: {
    address: '192.168.1.20',
    port: 50123,
    localAddress: '192.168.1.1',
    localPort: 7766,
    family: 'ipv4'
  },
  http: { headers: {}, device: '', userAgent: 'UA/1' }
}

const netCtx = (): ClientContext => ({
  client: { kind: 'network', id: 'ws:1', remoteAddress: '192.168.1.20', userAgent: 'UA/1' },
  transport: 'network',
  network: networkFacts
})

const winCtx = (): ClientContext => ({
  client: { kind: 'window', id: 'ipc:7', webContentsId: 7 },
  transport: 'ipc'
})

let gate: Mock<PathGate>

function invoke(
  channel: string,
  ctx: ClientContext,
  params: Record<string, unknown>
): Promise<unknown> {
  const d = listDefinitions().find((x) => x.channel === channel)
  if (!d || d.kind !== 'handle') throw new Error(`No handle definition for ${channel}`)
  return Promise.resolve(d.fn(ctx, params))
}

const putFile = (absPath: string, content: string): string => {
  mkdirSync(dirname(absPath), { recursive: true })
  writeFileSync(absPath, content, 'utf8')
  return absPath
}

const noTmpResidue = (dir: string): boolean =>
  readdirSync(dir).every((name) => !name.endsWith('.tmp'))

beforeAll(() => {
  registerFilesHandlers()
})

beforeEach(() => {
  fx.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shuvix-nt-')))
  fx.cwdDir = join(fx.root, 'ws')
  mkdirSync(fx.cwdDir, { recursive: true })
  fx.externalExecd = false
  fx.readonly = false
  fx.writeAllowed = true
  fx.defaultLocalPath = null
  fx.localPathByUri = {}
  fx.resolvedInputs = []
  fx.sessions = {
    [SID]: { id: SID, projectId: 'p1', workingDirectory: fx.cwdDir, settings: {} }
  }

  fx.execClient.writeBytes.mockReset().mockResolvedValue({ bytes_written: 0, mtime_ms: 1 })
  fx.sessionClient.writeBytes.mockReset().mockResolvedValue({ bytes_written: 0, mtime_ms: 1 })
  fx.observeRegistryWrite.mockReset().mockImplementation((_p, fn) => fn())
  fx.noteFileWritten.mockReset()
  fx.recordNoteLinks.mockReset().mockResolvedValue(undefined)
  fx.isPathWriteAllowed.mockReset().mockImplementation(() => fx.writeAllowed)
  fx.resolveProjectConfig.mockReset().mockImplementation((id: string) => ({
    workingDirectory: fx.sessions[id]?.workingDirectory ?? fx.root
  }))
  fx.resolveSessionExecEnv
    .mockReset()
    .mockImplementation(async () => ({ client: fx.sessionClient }))

  fx.gw.parse.mockReset().mockImplementation((raw: string) => parseResourceUri(raw))
  fx.gw.resolveLocalPath.mockReset().mockImplementation(async (u: ParsedResourceUri) => {
    fx.resolvedInputs.push(u)
    return fx.localPathByUri[u.uri] ?? fx.defaultLocalPath
  })
  fx.gw.describe.mockReset().mockImplementation(async (u: ParsedResourceUri) => ({
    kind: u.kind,
    uri: u.uri,
    target: u.target,
    readonly: fx.readonly,
    owned: true,
    enabled: true,
    displayLabel: u.uri
  }))

  gate = vi.fn<PathGate>(() => allowV())
  setNetworkPathGate(gate)
})

afterEach(() => {
  setNetworkPathGate(undefined)
  vi.restoreAllMocks()
  if (fx.root) rmSync(fx.root, { recursive: true, force: true })
})

describe('filesHandlers 网络 files:read / files:write 一次解析目标', () => {
  it('NT-H-01 资源读被策略拒绝：判定真实解析路径而非 cwd 诱饵，且不发生任何读 IO', async () => {
    const realAgentPath = putFile(join(fx.root, 'agent-store/custom.md'), 'AGENT-TEXT')
    const decoyPath = putFile(join(fx.cwdDir, 'shuvix:/agent/custom.md'), 'DECOY')
    fx.localPathByUri['shuvix://agent/custom'] = realAgentPath
    gate.mockReturnValue(denyV('denied by rule'))

    const statSpy = vi.spyOn(controlPlaneFileSystemPort, 'stat')
    const readBytesSpy = vi.spyOn(controlPlaneFileSystemPort, 'readBytes')
    const readFileSpy = vi.spyOn(controlPlaneFileSystemPort, 'readFile')

    const res = await invoke('files:read', netCtx(), {
      sessionId: SID,
      path: 'shuvix://agent/custom.md'
    })

    expect(res).toStrictEqual({
      kind: 'not-allowed',
      path: 'shuvix://agent/custom.md',
      reason: 'denied by rule'
    })
    expect(gate).toHaveBeenCalledTimes(1)
    expect(gate.mock.calls[0][0]).toBe(networkFacts)
    expect(gate.mock.calls[0][1]).toBe('ws:1')
    expect(gate.mock.calls[0][2]).toBe('read')
    expect(gate.mock.calls[0][3]).toBe(realAgentPath)
    expect(gate.mock.calls[0][3]).not.toBe(decoyPath)
    expect(gate.mock.calls[0][4]).toEqual({ name: 'files', operation: 'read' })
    expect(readFileSync(realAgentPath, 'utf8')).toBe('AGENT-TEXT')
    expect(readFileSync(decoyPath, 'utf8')).toBe('DECOY')
    expect(statSpy).not.toHaveBeenCalled()
    expect(readBytesSpy).not.toHaveBeenCalled()
    expect(readFileSpy).not.toHaveBeenCalled()
  })

  it('NT-H-02 资源读策略放行：策略判定路径与预览实际读取路径同源（同一 policyPath）', async () => {
    const realAgentPath = putFile(join(fx.root, 'agent-store/custom.md'), 'AGENT-TEXT')
    const decoyPath = putFile(join(fx.cwdDir, 'shuvix:/agent/custom.md'), 'DECOY')
    fx.localPathByUri['shuvix://agent/custom'] = realAgentPath
    gate.mockReturnValue(allowV())

    const statSpy = vi.spyOn(controlPlaneFileSystemPort, 'stat')
    const readBytesSpy = vi.spyOn(controlPlaneFileSystemPort, 'readBytes')
    const readFileSpy = vi.spyOn(controlPlaneFileSystemPort, 'readFile')

    const res = await invoke('files:read', netCtx(), {
      sessionId: SID,
      path: 'shuvix://agent/custom.md'
    })

    expect(res).toMatchObject({
      kind: 'text',
      content: 'AGENT-TEXT',
      path: 'shuvix://agent/custom.md'
    })
    const gp = gate.mock.calls[0][3]
    expect(gp).toBe(realAgentPath)
    expect(statSpy.mock.calls.length).toBeGreaterThan(0)
    expect(readBytesSpy.mock.calls.length).toBeGreaterThan(0)
    for (const c of [...statSpy.mock.calls, ...readBytesSpy.mock.calls]) {
      expect(c[0]).toBe(gp)
      expect(c[0]).not.toBe(decoyPath)
    }
    expect(readFileSpy).not.toHaveBeenCalled()
    expect(readFileSync(decoyPath, 'utf8')).toBe('DECOY')
  })

  it('NT-H-03 知识库资源 URI 读取：gate 第 4 参为映射本地路径，tool 标注 files/read', async () => {
    const kbLocal = putFile(join(fx.root, 'kb-store/topic/doc.md'), 'KB-TEXT')
    fx.localPathByUri['shuvix://knowledge/notes/topic/doc.md'] = kbLocal

    const res = await invoke('files:read', netCtx(), {
      sessionId: SID,
      path: 'shuvix://knowledge/notes/topic/doc.md'
    })

    expect(res).toMatchObject({ kind: 'text', content: 'KB-TEXT' })
    expect(gate).toHaveBeenCalledTimes(1)
    expect(gate.mock.calls[0][3]).toBe(kbLocal)
    expect(gate.mock.calls[0][4]).toEqual({ name: 'files', operation: 'read' })
  })

  it('NT-H-04 资源写被 deny 拒绝：不改真实文件也不碰诱饵，写准入与回执均短路', async () => {
    const realPolicyPath = putFile(join(fx.root, 'policy-store/existing.md'), 'BEFORE-POLICY\n')
    const decoyPath = putFile(join(fx.cwdDir, 'shuvix:/policy/existing'), 'DECOY')
    fx.localPathByUri['shuvix://policy/existing'] = realPolicyPath
    gate.mockReturnValue(denyV('no policy edit'))

    const res = await invoke('files:write', netCtx(), {
      sessionId: SID,
      path: 'shuvix://policy/existing',
      content: 'AFTER-POLICY\n'
    })

    expect(res).toStrictEqual({ ok: false, error: 'no policy edit' })
    expect(gate).toHaveBeenCalledTimes(1)
    expect(gate.mock.calls[0][3]).toBe(realPolicyPath)
    expect(gate.mock.calls[0][2]).toBe('write')
    expect(gate.mock.calls[0][4]).toEqual({ name: 'files', operation: 'write' })
    expect(readFileSync(realPolicyPath, 'utf8')).toBe('BEFORE-POLICY\n')
    expect(readFileSync(decoyPath, 'utf8')).toBe('DECOY')
    expect(fx.observeRegistryWrite).not.toHaveBeenCalled()
    expect(fx.isPathWriteAllowed).not.toHaveBeenCalled()
    expect(fx.resolveProjectConfig).not.toHaveBeenCalled()
    expect(fx.noteFileWritten).not.toHaveBeenCalled()
    expect(noTmpResidue(dirname(realPolicyPath))).toBe(true)
  })

  it('NT-H-05 资源写遇 ask 降级拒且无 message：回退文案拒绝且不写盘', async () => {
    const realPolicyPath = putFile(join(fx.root, 'policy-store/existing.md'), 'BEFORE-POLICY\n')
    fx.localPathByUri['shuvix://policy/existing'] = realPolicyPath
    gate.mockReturnValue(askDowngradedV())

    const res = await invoke('files:write', netCtx(), {
      sessionId: SID,
      path: 'shuvix://policy/existing',
      content: 'AFTER-POLICY\n'
    })

    expect(res).toStrictEqual({ ok: false, error: 'Refused by a security policy.' })
    expect(readFileSync(realPolicyPath, 'utf8')).toBe('BEFORE-POLICY\n')
    expect(fx.observeRegistryWrite).not.toHaveBeenCalled()
    expect(noTmpResidue(dirname(realPolicyPath))).toBe(true)
  })

  it('NT-H-06 资源写策略放行：策略判定路径即原子写目标与回执路径，无临时文件残留', async () => {
    const realPolicyPath = putFile(join(fx.root, 'policy-store/existing.md'), 'BEFORE-POLICY\n')
    const decoyPath = putFile(join(fx.cwdDir, 'shuvix:/policy/existing'), 'DECOY')
    fx.localPathByUri['shuvix://policy/existing'] = realPolicyPath
    gate.mockReturnValue(allowV())

    const res = await invoke('files:write', netCtx(), {
      sessionId: SID,
      path: 'shuvix://policy/existing',
      content: 'AFTER-POLICY\n'
    })

    expect(res).toStrictEqual({ ok: true })
    const gp = gate.mock.calls[0][3]
    expect(gp).toBe(realPolicyPath)
    expect(readFileSync(realPolicyPath, 'utf8')).toBe('AFTER-POLICY\n')
    expect(fx.observeRegistryWrite).toHaveBeenCalledTimes(1)
    expect(fx.observeRegistryWrite.mock.calls[0][0]).toBe(gp)
    expect(fx.recordNoteLinks.mock.calls[0][0]).toBe(gp)
    expect(fx.isPathWriteAllowed.mock.calls[0][1]).toBe(gp)
    expect(readFileSync(decoyPath, 'utf8')).toBe('DECOY')
    expect(noTmpResidue(dirname(realPolicyPath))).toBe(true)
  })

  it('NT-H-07 读拒绝无 message 字段时 reason 回退为空串且零读 IO', async () => {
    const realAgentPath = putFile(join(fx.root, 'agent-store/custom.md'), 'AGENT-TEXT')
    fx.localPathByUri['shuvix://agent/custom'] = realAgentPath
    gate.mockReturnValue(denyV())

    const statSpy = vi.spyOn(controlPlaneFileSystemPort, 'stat')
    const readBytesSpy = vi.spyOn(controlPlaneFileSystemPort, 'readBytes')
    const readFileSpy = vi.spyOn(controlPlaneFileSystemPort, 'readFile')

    const res = await invoke('files:read', netCtx(), {
      sessionId: SID,
      path: 'shuvix://agent/custom.md'
    })

    expect(res).toStrictEqual({
      kind: 'not-allowed',
      path: 'shuvix://agent/custom.md',
      reason: ''
    })
    expect(statSpy).not.toHaveBeenCalled()
    expect(readBytesSpy).not.toHaveBeenCalled()
    expect(readFileSpy).not.toHaveBeenCalled()
  })

  it('NT-H-08 逻辑资源笔记本 %20 相对兄弟读：URI 解码定位真实含空格路径而非字面 %20 诱饵', async () => {
    const resourceBase = join(fx.root, 'kb-resource-base')
    mkdirSync(resourceBase, { recursive: true })
    fx.sessions[SID] = {
      id: SID,
      projectId: KNOWLEDGE_USER_PROJECT_ID,
      settings: { notebookPath: 'notes/index.md' },
      workingDirectory: resourceBase
    }
    const spacePath = putFile(join(resourceBase, 'a b.md'), 'DECODED-CONTENT')
    const rawDecoyPath = putFile(join(resourceBase, 'a%20b.md'), 'RAW-DECOY')
    fx.localPathByUri['shuvix://knowledge/notes/a%20b.md'] = spacePath

    const res = await invoke('files:read', netCtx(), { sessionId: SID, path: 'a%20b.md' })

    expect(res).toMatchObject({ content: 'DECODED-CONTENT', path: 'a%20b.md' })
    expect(fx.resolvedInputs.length).toBe(1)
    expect(fx.resolvedInputs[0].uri).toBe('shuvix://knowledge/notes/a%20b.md')
    expect(fx.resolvedInputs[0].relPath).toContain('a b')
    expect(fx.resolvedInputs[0].relPath).not.toContain('%20')
    expect(gate).toHaveBeenCalledTimes(1)
    expect(gate.mock.calls[0][3]).toBe(spacePath)
    expect(gate.mock.calls[0][3]).not.toContain('%20')
    expect(gate.mock.calls[0][3]).not.toBe(rawDecoyPath)
  })

  it('NT-H-09 逻辑资源笔记本 %20 相对兄弟写：写含空格真实路径，字面 %20 诱饵不变', async () => {
    const resourceBase = join(fx.root, 'kb-resource-base')
    mkdirSync(resourceBase, { recursive: true })
    fx.sessions[SID] = {
      id: SID,
      projectId: KNOWLEDGE_USER_PROJECT_ID,
      settings: { notebookPath: 'notes/index.md' },
      workingDirectory: resourceBase
    }
    const spacePath = putFile(join(resourceBase, 'a b.md'), 'BEFORE-SPACE')
    const rawDecoyPath = putFile(join(resourceBase, 'a%20b.md'), 'RAW-DECOY')
    fx.localPathByUri['shuvix://knowledge/notes/a%20b.md'] = spacePath
    fx.readonly = false

    const res = await invoke('files:write', netCtx(), {
      sessionId: SID,
      path: 'a%20b.md',
      content: 'WRITTEN-SPACE'
    })

    expect(res).toStrictEqual({ ok: true })
    expect(readFileSync(spacePath, 'utf8')).toBe('WRITTEN-SPACE')
    expect(readFileSync(rawDecoyPath, 'utf8')).toBe('RAW-DECOY')
    expect(fx.observeRegistryWrite.mock.calls[0][0]).toBe(gate.mock.calls[0][3])
    expect(gate.mock.calls[0][3]).toBe(spacePath)
  })

  it('NT-H-10 外部 execd 执行面非资源写：策略判定路径与 execClient.writeBytes 收到路径一致', async () => {
    fx.externalExecd = true
    fx.sessions[SID] = {
      id: SID,
      projectId: 'p1',
      workingDirectory: '/remote/workspace',
      settings: {},
      envId: 'host'
    }

    const okRes = await invoke('files:write', netCtx(), {
      sessionId: SID,
      path: 'sub/out.txt',
      content: 'EXEC-WRITE'
    })

    expect(okRes).toStrictEqual({ ok: true })
    expect(fx.execClient.writeBytes).toHaveBeenCalledTimes(1)
    expect(gate).toHaveBeenCalledTimes(1)
    expect(gate.mock.calls[0][3]).toBe(fx.execClient.writeBytes.mock.calls[0][0])

    gate.mockReturnValue(denyV('exec write denied'))
    fx.execClient.writeBytes.mockClear()
    gate.mockClear()

    const denyRes = await invoke('files:write', netCtx(), {
      sessionId: SID,
      path: 'sub/out.txt',
      content: 'EXEC-WRITE-2'
    })

    expect(denyRes).toStrictEqual({ ok: false, error: 'exec write denied' })
    expect(fx.execClient.writeBytes).not.toHaveBeenCalled()
  })

  it('NT-H-11 目标不可用时 handler 短路：无工作目录相对路径与无法本地映射的资源均不判 gate 不触 IO', async () => {
    const statSpy = vi.spyOn(controlPlaneFileSystemPort, 'stat')
    const readBytesSpy = vi.spyOn(controlPlaneFileSystemPort, 'readBytes')
    for (const wd of [undefined, '']) {
      fx.sessions[SID] = { id: SID, projectId: 'p1', workingDirectory: wd, settings: {} }

      const rRead = await invoke('files:read', netCtx(), { sessionId: SID, path: 'rel.txt' })
      const rWrite = await invoke('files:write', netCtx(), {
        sessionId: SID,
        path: 'rel.txt',
        content: 'x'
      })

      expect(rRead).toMatchObject({
        kind: 'not-allowed',
        reason: 'No active workspace for this session'
      })
      expect(rWrite).toStrictEqual({ ok: false, error: 'No active workspace for this session' })
    }
    expect(gate).not.toHaveBeenCalled()
    expect(statSpy).not.toHaveBeenCalled()
    expect(readBytesSpy).not.toHaveBeenCalled()
    expect(fx.observeRegistryWrite).not.toHaveBeenCalled()
    expect(fx.execClient.writeBytes).not.toHaveBeenCalled()
    expect(fx.sessionClient.writeBytes).not.toHaveBeenCalled()

    // (b) 资源 URI 在 gateway 侧解析不到本地路径（localPath 为 null）
    fx.sessions[SID] = { id: SID, projectId: 'p1', workingDirectory: fx.cwdDir, settings: {} }
    fx.defaultLocalPath = null
    const bRead = (await invoke('files:read', netCtx(), {
      sessionId: SID,
      path: 'shuvix://agent/nolocal'
    })) as { kind: string }
    const bWrite = await invoke('files:write', netCtx(), {
      sessionId: SID,
      path: 'shuvix://agent/nolocal',
      content: 'x'
    })
    expect(bRead.kind).toBe('not-allowed')
    expect(bWrite).toMatchObject({ ok: false })
    expect(gate).not.toHaveBeenCalled()
    expect(fx.observeRegistryWrite).not.toHaveBeenCalled()
    expect(existsSync(join(fx.cwdDir, 'shuvix:/agent/nolocal'))).toBe(false)
  })

  it('NT-H-12 非完整网络门上下文跳过 gate 但 IO 正常：ipc / 缺 network 属性 / agent transport', async () => {
    const localFile = putFile(join(fx.cwdDir, 'local-note.txt'), 'LOCAL-IO-OK')
    const params = { sessionId: SID, path: localFile }

    const r1 = await invoke('files:read', winCtx(), params)
    const r2 = await invoke(
      'files:read',
      {
        client: { kind: 'network', id: 'ws:1', remoteAddress: '192.168.1.20', userAgent: 'UA/1' },
        transport: 'network'
      },
      params
    )
    const r3 = await invoke(
      'files:read',
      { client: { kind: 'agent', id: 'agent:s1', sessionId: 's1' }, transport: 'agent' },
      params
    )

    for (const r of [r1, r2, r3]) {
      expect(r).toMatchObject({ kind: 'text', content: 'LOCAL-IO-OK' })
    }
    expect(gate).not.toHaveBeenCalled()
  })
})
