import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ExecClient } from '@shuvix/exec-client'

interface SessionRow {
  id: string
  projectId?: string | null
  workingDirectory?: string
  settings?: { notebookPath?: string }
  envId?: string
}

const fx = vi.hoisted(() => ({
  root: '',
  externalExecd: false,
  readonly: false,
  writeAllowed: true,
  defaultLocalPath: null as string | null,
  localPathByUri: {} as Record<string, string>,
  sessions: {} as Record<string, SessionRow>,
  sessionGetById: vi.fn(),
  resolveSessionExecEnv: vi.fn(),
  isPathWriteAllowed: vi.fn(),
  resolveProjectConfig: vi.fn(),
  observeRegistryWrite: vi.fn(),
  noteFileWritten: vi.fn(),
  recordNoteLinks: vi.fn(),
  execClient: { writeBytes: vi.fn() },
  sessionClient: { writeBytes: vi.fn() },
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
vi.mock('../sessionService', () => ({
  sessionService: { getById: (id: string) => fx.sessionGetById(id) }
}))
vi.mock('../sessionExecEnv', () => ({
  sessionRuntimeEnvId: (id: string) => fx.sessions[id]?.envId ?? 'host',
  resolveSessionExecEnv: (id: string) => fx.resolveSessionExecEnv(id)
}))
vi.mock('../toolContext', () => ({
  resolveProjectConfig: (id: string) => fx.resolveProjectConfig(id),
  isPathWriteAllowed: (cfg: unknown, p: string) => fx.isPathWriteAllowed(cfg, p)
}))
vi.mock('../resourceWiring', () => ({
  getDesktopResourceGateway: vi.fn(() => fx.gw)
}))
vi.mock('../registryNotes', () => ({
  observeRegistryWrite: (p: string, fn: () => Promise<unknown>) => fx.observeRegistryWrite(p, fn)
}))
vi.mock('../skillService', () => ({
  skillService: { noteFileWritten: (...args: unknown[]) => fx.noteFileWritten(...args) }
}))
vi.mock('../fileLibrary', () => ({
  recordNoteLinks: (...args: unknown[]) => fx.recordNoteLinks(...args),
  libraryPathOfRef: () => undefined
}))
vi.mock('../shownImages', () => ({ shownImagePathOfRef: () => null }))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: vi.fn(() => fx.externalExecd),
  getDefaultExecClient: vi.fn(async () => fx.execClient)
}))

import {
  previewSessionFile,
  previewSessionTarget,
  resolveSessionFileTarget,
  writeSessionFile,
  writeSessionTarget,
  type SessionFileTarget
} from '../filePreviewService'

const SID = 's-main'

const putFile = (absPath: string, content: string): string => {
  mkdirSync(dirname(absPath), { recursive: true })
  writeFileSync(absPath, content, 'utf8')
  return absPath
}

const clearGatewayAndSessionSpies = (): void => {
  fx.gw.parse.mockClear()
  fx.gw.resolveLocalPath.mockClear()
  fx.gw.describe.mockClear()
  fx.sessionGetById.mockClear()
  fx.observeRegistryWrite.mockClear()
}

beforeEach(() => {
  fx.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shuvix-fpt-')))
  fx.externalExecd = false
  fx.readonly = false
  fx.writeAllowed = true
  fx.defaultLocalPath = null
  fx.localPathByUri = {}
  fx.sessions = {
    [SID]: { id: SID, projectId: 'p1', workingDirectory: fx.root, settings: {} }
  }

  fx.sessionGetById.mockReset().mockImplementation((id: string) => fx.sessions[id])
  fx.resolveSessionExecEnv
    .mockReset()
    .mockImplementation(async () => ({ client: fx.sessionClient }))
  fx.isPathWriteAllowed.mockReset().mockImplementation(() => fx.writeAllowed)
  fx.resolveProjectConfig.mockReset().mockImplementation((id: string) => ({
    workingDirectory: fx.sessions[id]?.workingDirectory ?? fx.root
  }))
  fx.observeRegistryWrite.mockReset().mockImplementation((_p, fn) => fn())
  fx.noteFileWritten.mockReset()
  fx.recordNoteLinks.mockReset().mockResolvedValue(undefined)
  fx.execClient.writeBytes.mockReset().mockResolvedValue({ bytes_written: 0, mtime_ms: 1 })
  fx.sessionClient.writeBytes.mockReset().mockResolvedValue({ bytes_written: 0, mtime_ms: 1 })

  fx.gw.parse.mockReset().mockImplementation((raw: string) => parseResourceUri(raw))
  fx.gw.resolveLocalPath.mockReset().mockImplementation(async (u: ParsedResourceUri) => {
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
})

afterEach(() => {
  vi.restoreAllMocks()
  if (fx.root) rmSync(fx.root, { recursive: true, force: true })
})

describe('filePreviewService target 解析一次与 target 消费一致性', () => {
  it('NT-T-01 手写 resource target 直接预览：读 target.localPath，不重查 gateway 也不重查会话', async () => {
    const fileA = putFile(join(fx.root, 'a/custom.md'), 'FROM-TARGET-A')
    const fileB = putFile(join(fx.root, 'b/custom.md'), 'FROM-RESOLVER-B')
    fx.localPathByUri['shuvix://agent/custom'] = fileB

    for (const readonly of [true, false]) {
      const target: SessionFileTarget = {
        kind: 'resource',
        uri: 'shuvix://agent/custom',
        localPath: fileA,
        readonly,
        policyPath: fileA,
        displayPath: 'shuvix://agent/custom.md',
        sessionId: SID,
        envId: 'host'
      }
      clearGatewayAndSessionSpies()

      const res = await previewSessionTarget(target)

      expect(res).toMatchObject({ kind: 'text', content: 'FROM-TARGET-A' })
      expect(fx.gw.resolveLocalPath).not.toHaveBeenCalled()
      expect(fx.gw.parse).not.toHaveBeenCalled()
      expect(fx.gw.describe).not.toHaveBeenCalled()
      expect(fx.sessionGetById).not.toHaveBeenCalled()
    }
  })

  it('NT-T-02 只读 target：只读挡写不挡读，拒写不动盘也不回执', async () => {
    const fileA = putFile(join(fx.root, 'a/custom.md'), 'ORIG-A')
    const target: SessionFileTarget = {
      kind: 'resource',
      uri: 'shuvix://agent/custom',
      localPath: fileA,
      readonly: true,
      policyPath: fileA,
      displayPath: 'shuvix://agent/custom.md',
      sessionId: SID,
      envId: 'host'
    }
    clearGatewayAndSessionSpies()

    const readRes = await previewSessionTarget(target)
    expect(readRes).toMatchObject({ kind: 'text', content: 'ORIG-A' })

    clearGatewayAndSessionSpies()
    const writeRes = await writeSessionTarget(target, 'SHOULD-NOT-WRITE')

    expect(writeRes.ok).toBe(false)
    expect(writeRes).toMatchObject({ ok: false })
    if (!writeRes.ok) {
      expect(writeRes.error).toContain('Resource is not writable:')
      expect(writeRes.error).toContain(target.uri)
    }
    expect(readFileSync(fileA, 'utf8')).toBe('ORIG-A')
    expect(fx.observeRegistryWrite).not.toHaveBeenCalled()
    expect(fx.gw.describe).not.toHaveBeenCalled()
    expect(fx.gw.resolveLocalPath).not.toHaveBeenCalled()
    expect(fx.sessionGetById).not.toHaveBeenCalled()
  })

  it('NT-T-03 可写 target：只写 target.localPath，gateway 与 sessionService 零重查', async () => {
    const fileA = putFile(join(fx.root, 'a/custom.md'), 'BEFORE-A')
    const fileB = putFile(join(fx.root, 'b/custom.md'), 'FROM-RESOLVER-B')
    fx.localPathByUri['shuvix://agent/custom'] = fileB
    const target: SessionFileTarget = {
      kind: 'resource',
      uri: 'shuvix://agent/custom',
      localPath: fileA,
      readonly: false,
      policyPath: fileA,
      displayPath: 'shuvix://agent/custom.md',
      sessionId: SID,
      envId: 'host'
    }
    clearGatewayAndSessionSpies()

    const res = await writeSessionTarget(target, 'NEW-FROM-TARGET-A')

    expect(res).toStrictEqual({ ok: true })
    expect(readFileSync(fileA, 'utf8')).toBe('NEW-FROM-TARGET-A')
    expect(readFileSync(fileB, 'utf8')).toBe('FROM-RESOLVER-B')
    expect(fx.gw.resolveLocalPath).not.toHaveBeenCalled()
    expect(fx.gw.parse).not.toHaveBeenCalled()
    expect(fx.gw.describe).not.toHaveBeenCalled()
    expect(fx.sessionGetById).not.toHaveBeenCalled()
    expect(fx.isPathWriteAllowed.mock.calls.at(-1)?.[1]).toBe(target.localPath)
  })

  it('NT-T-04 resolveSessionFileTarget 一次解析事实不变量且不建目录/文件', async () => {
    const localResource = putFile(join(fx.root, 'mapped/agent-custom.md'), 'RES-CONTENT')
    fx.localPathByUri['shuvix://agent/custom'] = localResource
    fx.readonly = true
    const input = 'shuvix://agent/custom.md'

    const t = await resolveSessionFileTarget(SID, input)

    expect(t.kind).toBe('resource')
    if (t.kind === 'resource') {
      expect(t.policyPath).toBe(localResource)
      expect(t.localPath).toBe(localResource)
      expect(t.displayPath).toBe(input)
      expect(t.readonly).toBe(true)
    }
    expect(fx.gw.resolveLocalPath).toHaveBeenCalledTimes(1)
    expect(fx.gw.describe).toHaveBeenCalledTimes(1)

    const neverDir = join(fx.root, 'never-created')
    const neverPath = join(neverDir, 'sub/nope.txt')
    expect(existsSync(neverPath)).toBe(false)
    const localTarget = await resolveSessionFileTarget(SID, neverPath)
    expect(localTarget.kind).toBe('local')
    expect(existsSync(neverPath)).toBe(false)
    expect(existsSync(neverDir)).toBe(false)
  })

  it('NT-T-05 无工作目录相对路径返回 unavailable 且零 FS 探测', async () => {
    fx.sessions['s-none'] = {
      id: 's-none',
      projectId: null,
      workingDirectory: undefined,
      settings: {}
    }
    const rel = 'missing-dir/rel.txt'

    const t = await resolveSessionFileTarget('s-none', rel)
    expect(t.kind).toBe('unavailable')
    if (t.kind === 'unavailable') {
      expect(t.previewReason).toBe('No active workspace for this session')
      expect(t.writeReason).toBe('No active workspace for this session')
    }
    expect(await previewSessionTarget(t)).toStrictEqual({
      kind: 'not-allowed',
      path: rel,
      reason: 'No active workspace for this session'
    })
    expect(await writeSessionTarget(t, 'NOPE')).toStrictEqual({
      ok: false,
      error: 'No active workspace for this session'
    })

    const traversal = await resolveSessionFileTarget('s-none', '../../outside-rel.txt')
    expect(traversal.kind).toBe('unavailable')
    expect(existsSync(join(fx.root, 'missing-dir'))).toBe(false)
    expect(existsSync(join(fx.root, 'outside-rel.txt'))).toBe(false)
  })

  it('NT-T-06 手写 exec target（default / session portKind）写往各自 client 且不调用 resolveSessionExecEnv', async () => {
    const defTarget: SessionFileTarget = {
      kind: 'exec',
      absolutePath: '/exec/dir/f.txt',
      policyPath: '/exec/dir/f.txt',
      displayPath: '/exec/dir/f.txt',
      portKind: 'default',
      getClient: async () => fx.execClient as unknown as ExecClient,
      workspaceMissing: false,
      workspaceAbsOk: false,
      sessionId: SID,
      envId: 'host'
    }
    fx.resolveSessionExecEnv.mockClear()

    const r1 = await writeSessionTarget(defTarget, 'HELLO-DEFAULT')
    expect(r1).toStrictEqual({ ok: true })
    expect(fx.execClient.writeBytes).toHaveBeenCalledTimes(1)
    expect(fx.execClient.writeBytes.mock.calls[0][0]).toBe('/exec/dir/f.txt')
    expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()

    const sessTarget: SessionFileTarget = {
      kind: 'exec',
      absolutePath: '/exec/dir/s.txt',
      policyPath: '/exec/dir/s.txt',
      displayPath: '/exec/dir/s.txt',
      portKind: 'session',
      getClient: async () => fx.sessionClient as unknown as ExecClient,
      workspaceMissing: false,
      workspaceAbsOk: false,
      sessionId: SID,
      envId: 'uk-1'
    }
    const r2 = await writeSessionTarget(sessTarget, 'HELLO-SESSION')
    expect(r2).toStrictEqual({ ok: true })
    expect(fx.sessionClient.writeBytes).toHaveBeenCalledTimes(1)
    expect(fx.sessionClient.writeBytes.mock.calls[0][0]).toBe('/exec/dir/s.txt')
    expect(fx.execClient.writeBytes).toHaveBeenCalledTimes(1)
  })

  it('NT-T-07 兼容包装 previewSessionFile / writeSessionFile 与 target 直调结果一致且不重复解析', async () => {
    const localResource = putFile(join(fx.root, 'mapped/wrap.md'), 'WRAP-ORIGIN')
    fx.localPathByUri['shuvix://agent/custom'] = localResource
    const input = 'shuvix://agent/custom.md'

    fx.gw.resolveLocalPath.mockClear()
    const rWrap = await previewSessionFile(SID, input)
    expect(fx.gw.resolveLocalPath).toHaveBeenCalledTimes(1)

    fx.gw.resolveLocalPath.mockClear()
    const rDirect = await previewSessionTarget(await resolveSessionFileTarget(SID, input))
    expect(fx.gw.resolveLocalPath).toHaveBeenCalledTimes(1)
    expect(rWrap).toStrictEqual(rDirect)
    expect(rWrap).toMatchObject({ kind: 'text', content: 'WRAP-ORIGIN' })

    fx.gw.resolveLocalPath.mockClear()
    const wWrap = await writeSessionFile(SID, input, 'WRAP-WRITTEN')
    expect(fx.gw.resolveLocalPath).toHaveBeenCalledTimes(1)

    fx.gw.resolveLocalPath.mockClear()
    const wDirect = await writeSessionTarget(
      await resolveSessionFileTarget(SID, input),
      'WRAP-WRITTEN'
    )
    expect(fx.gw.resolveLocalPath).toHaveBeenCalledTimes(1)
    expect(wWrap).toStrictEqual(wDirect)
    expect(wWrap).toStrictEqual({ ok: true })
    expect(readFileSync(localResource, 'utf8')).toBe('WRAP-WRITTEN')
  })
})
