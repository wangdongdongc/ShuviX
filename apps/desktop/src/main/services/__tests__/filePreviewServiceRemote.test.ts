/**
 * filePreviewService.previewSessionFile 远端 / 流式预览单测（任务 A：#4 文件预览流式化）。
 *
 * 不 mock @shuvix/agent-runtime 的 previewFile —— 让真实分类与读头逻辑跑在内存 FileSystemPort 上；
 * 只 mock 会话 / env / execd / 文件系统 port 工厂与副作用模块；./fileServing 用真实模块。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileSystemPort } from '@shuvix/agent-runtime'

interface PortRecord {
  stat: ReturnType<typeof vi.fn>
  readBytes: ReturnType<typeof vi.fn>
  api: FileSystemPort
  files: Map<string, { size: number; bytes?: Uint8Array }>
}

const fx = vi.hoisted(() => {
  const makePort = (): PortRecord => {
    const files = new Map<string, { size: number; bytes?: Uint8Array }>()
    const stat = vi.fn(async (p: string) => {
      const f = files.get(p)
      return f ? { isFile: true, isDirectory: false, size: f.size, mtimeMs: 0 } : null
    })
    const readBytes = vi.fn(async (p: string, offset: number, length: number) => {
      const f = files.get(p)
      if (!f) throw new Error(`not found: ${p}`)
      const src = f.bytes ?? new Uint8Array(Math.min(f.size, 8192)).fill(0x61)
      return src.subarray(offset, Math.min(src.length, offset + length))
    })
    const api: FileSystemPort = {
      stat: (p) => stat(p),
      readBytes: (p, o, l) => readBytes(p, o, l),
      readTextLines: () => {
        throw new Error('not used')
      },
      readFile: () => {
        throw new Error('not used')
      },
      writeFile: () => {
        throw new Error('not used')
      },
      readdir: () => {
        throw new Error('not used')
      }
    }
    return { stat, readBytes, api, files }
  }

  const envPort = makePort()
  const execPort = makePort()
  const localPort = makePort()
  return {
    envPort,
    execPort,
    localPort,
    getById: vi.fn<(id: string) => { workingDirectory?: string } | undefined>(),
    sessionRuntimeEnvId: vi.fn<(id: string) => string>(),
    resolveSessionExecEnv: vi.fn(),
    isExternalDefaultExecd: vi.fn<() => boolean>(),
    getDefaultExecClient: vi.fn(),
    isControlPlanePath: vi.fn<(p: string) => boolean>(),
    createExecPortMock: vi.fn((_getClient: () => Promise<unknown>) => envPort.api)
  }
})

vi.mock('../sessionService', () => ({ sessionService: { getById: fx.getById } }))
vi.mock('../sessionExecEnv', () => ({
  sessionRuntimeEnvId: fx.sessionRuntimeEnvId,
  resolveSessionExecEnv: fx.resolveSessionExecEnv
}))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: fx.isExternalDefaultExecd,
  getDefaultExecClient: fx.getDefaultExecClient
}))
vi.mock('../../utils/toolUtils/controlPlaneFsPort', () => ({
  isControlPlanePath: fx.isControlPlanePath,
  controlPlaneFileSystemPort: fx.localPort.api
}))
vi.mock('../../utils/toolUtils/nodeFileSystemPort', () => ({
  nodeFileSystemPort: fx.execPort.api,
  createDesktopExecFileSystemPort: fx.createExecPortMock
}))
vi.mock('../fileLibrary', () => ({
  libraryPathOfRef: () => undefined,
  recordNoteLinks: vi.fn()
}))
vi.mock('../shownImages', () => ({ shownImagePathOfRef: () => undefined }))
vi.mock('../../utils/paths', () => ({ getSandboxLibsDir: () => '/tmp/sandbox-libs' }))
vi.mock('../toolContext', () => ({
  resolveProjectConfig: () => ({ workingDirectory: '/remote/work' }),
  isPathWriteAllowed: () => true
}))
vi.mock('../registryNotes', () => ({ observeRegistryWrite: vi.fn() }))
vi.mock('../skillService', () => ({ skillService: { noteFileWritten: vi.fn() } }))

import { previewSessionFile, REMOTE_PREVIEW_TEXT_MAX_BYTES } from '../filePreviewService'

const MiB = 1024 * 1024

function pngHeader(w: number, h: number): Uint8Array {
  const b = new Uint8Array(128).fill(0x41)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const dv = new DataView(b.buffer)
  dv.setUint32(8, 13)
  b.set([0x49, 0x48, 0x44, 0x52], 12)
  dv.setUint32(16, w)
  dv.setUint32(20, h)
  return b
}

beforeEach(() => {
  vi.clearAllMocks()
  fx.envPort.files.clear()
  fx.execPort.files.clear()
  fx.localPort.files.clear()
  fx.getById.mockReturnValue({ workingDirectory: '/remote/work' })
  fx.sessionRuntimeEnvId.mockReturnValue('uk-1')
  const sessionClient = { id: 'uk-client' }
  fx.resolveSessionExecEnv.mockResolvedValue({ client: sessionClient })
  fx.isExternalDefaultExecd.mockReturnValue(false)
  fx.isControlPlanePath.mockReturnValue(false)
  fx.createExecPortMock.mockImplementation(() => fx.envPort.api)
})

describe('previewSessionFile：非宿主环境', () => {
  it('FPS-01 非宿主 6 MiB .log → 5 MiB cap too-large，只嗅探 ≤8192，不查 isControlPlanePath，getClient 取会话 client', async () => {
    fx.envPort.files.set('/remote/work/big.log', {
      size: 6 * MiB,
      bytes: new Uint8Array(8192).fill(0x61)
    })
    const r = await previewSessionFile('s1', 'big.log')
    expect(r).toMatchObject({
      kind: 'too-large',
      size: 6 * MiB,
      cap: REMOTE_PREVIEW_TEXT_MAX_BYTES
    })
    expect(REMOTE_PREVIEW_TEXT_MAX_BYTES).toBe(5 * MiB)
    expect(fx.envPort.readBytes.mock.calls.length).toBeGreaterThan(0)
    for (const call of fx.envPort.readBytes.mock.calls) {
      expect(call[2]).toBeLessThanOrEqual(8192)
    }
    expect(fx.createExecPortMock).toHaveBeenCalledTimes(1)
    expect(fx.isControlPlanePath).not.toHaveBeenCalled()

    const getClientFn = fx.createExecPortMock.mock.calls[0][0] as () => Promise<unknown>
    const client = await getClientFn()
    expect(client).toEqual({ id: 'uk-client' })
    expect(fx.resolveSessionExecEnv).toHaveBeenCalledWith('s1')
  })

  it('FPS-02 POSIX 相对路径解析、POSIX 绝对路径放行、无工作目录相对路径 not-allowed', async () => {
    fx.envPort.files.set('/remote/work/logs/a.log', {
      size: 100,
      bytes: new Uint8Array(100).fill(0x61)
    })
    const r1 = await previewSessionFile('s1', 'logs/a.log')
    expect(fx.envPort.stat).toHaveBeenCalledWith('/remote/work/logs/a.log')
    expect(r1.path).toBe('/remote/work/logs/a.log')
    expect(r1.kind).toBe('text')

    fx.getById.mockReturnValue({})
    fx.envPort.files.set('/abs/a.log', { size: 10, bytes: new Uint8Array(10).fill(0x61) })
    const r2 = await previewSessionFile('s1', '/abs/a.log')
    expect(r2.kind).not.toBe('not-allowed')
    expect(fx.envPort.stat).toHaveBeenCalledWith('/abs/a.log')

    fx.envPort.stat.mockClear()
    const r3 = await previewSessionFile('s1', 'rel.log')
    expect(r3.kind).toBe('not-allowed')
    expect(fx.envPort.stat).not.toHaveBeenCalled()
  })

  it('FPS-03 非宿主 .md 维持 2 MiB 上限：1.5 MiB 允许、2.5 MiB too-large(cap=2MiB)', async () => {
    fx.envPort.files.set('/remote/work/a.md', {
      size: 1.5 * MiB,
      bytes: new Uint8Array(8192).fill(0x61)
    })
    const r1 = await previewSessionFile('s1', 'a.md')
    expect(r1.kind).toBe('text')

    fx.envPort.files.set('/remote/work/b.md', {
      size: 2.5 * MiB,
      bytes: new Uint8Array(8192).fill(0x61)
    })
    const r2 = await previewSessionFile('s1', 'b.md')
    expect(r2).toMatchObject({ kind: 'too-large', cap: 2 * MiB })
  })
})

describe('previewSessionFile：本机与控制面 / 双容器分流', () => {
  beforeEach(() => {
    fx.sessionRuntimeEnvId.mockReturnValue('host')
  })

  it('FPS-04 host 本机模式 PNG 不内联但有像素尺寸，走 localPort 只读 64 KiB 头', async () => {
    const size = 200 * 1024
    fx.localPort.files.set('/ws/a.png', { size, bytes: pngHeader(640, 480) })
    const r = await previewSessionFile('s1', '/ws/a.png')
    expect(r).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      pixelWidth: 640,
      pixelHeight: 480,
      size
    })
    expect(r).not.toHaveProperty('dataBase64')
    expect(fx.localPort.readBytes).toHaveBeenCalledTimes(1)
    expect(fx.localPort.readBytes.mock.calls[0][2]).toBe(Math.min(size, 65536))
    expect(fx.createExecPortMock).not.toHaveBeenCalled()
  })

  it('FPS-05 host 本机模式 Office 零读无 base64', async () => {
    fx.localPort.files.set('/ws/a.docx', { size: 2 * MiB })
    const r = await previewSessionFile('s1', '/ws/a.docx')
    expect(r).toMatchObject({
      kind: 'office',
      officeKind: 'docx',
      size: 2 * MiB,
      ext: '.docx'
    })
    expect(r).not.toHaveProperty('dataBase64')
    expect(fx.localPort.readBytes).not.toHaveBeenCalled()
  })

  it('FPS-06 host 本机 6 MiB .log 与 host+外部 execd 控制面 6 MiB 文本不受 5 MiB 上限限制', async () => {
    const size = 6 * MiB
    fx.localPort.files.set('/ws/a.log', { size, bytes: new Uint8Array(8192).fill(0x61) })
    const r1 = await previewSessionFile('s1', '/ws/a.log')
    expect(r1.kind).toBe('text')
    expect(fx.localPort.readBytes.mock.calls.some((c) => c[2] === size)).toBe(true)

    // host + 外部 execd + isControlPlanePath(abs) === true → localPort
    fx.localPort.readBytes.mockClear()
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockImplementation((p: string) => p === '/config/note.log')
    fx.localPort.files.set('/config/note.log', { size, bytes: new Uint8Array(8192).fill(0x61) })
    const r2 = await previewSessionFile('s1', '/config/note.log')
    expect(r2.kind).toBe('text')
    expect(fx.isControlPlanePath).toHaveBeenCalledWith('/config/note.log')
    expect(fx.localPort.readBytes.mock.calls.some((c) => c[2] === size)).toBe(true)
    expect(fx.localPort.stat).toHaveBeenCalledWith('/config/note.log')
  })

  it('FPS-07 host + 外部 execd + 非控制面路径 → 走 execPort（nodeFileSystemPort）且文本 5 MiB 封顶、图片流式', async () => {
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockReturnValue(false)
    const txtSize = 6 * MiB
    fx.execPort.files.set('/remote/a.txt', {
      size: txtSize,
      bytes: new Uint8Array(8192).fill(0x61)
    })
    const rTxt = await previewSessionFile('s1', '/remote/a.txt')
    expect(rTxt).toMatchObject({ kind: 'too-large', cap: 5 * MiB, size: txtSize })
    expect(fx.execPort.stat).toHaveBeenCalledWith('/remote/a.txt')
    expect(fx.localPort.stat).not.toHaveBeenCalled()

    fx.execPort.files.set('/remote/a.png', { size: 200 * 1024, bytes: pngHeader(320, 200) })
    const rImg = await previewSessionFile('s1', '/remote/a.png')
    expect(rImg).toMatchObject({ kind: 'image', pixelWidth: 320, pixelHeight: 200 })
    expect(rImg).not.toHaveProperty('dataBase64')
  })

  it('FPS-08 已解析成本机绝对路径的库 / 快照路径按 local 处理（无 base64、不受 5 MiB 限制）', async () => {
    fx.isExternalDefaultExecd.mockReturnValue(false)
    fx.localPort.files.set('/lib/files/x/a.png', { size: 128 * 1024, bytes: pngHeader(100, 80) })
    const rImg = await previewSessionFile('s1', '/lib/files/x/a.png')
    expect(rImg).toMatchObject({ kind: 'image', pixelWidth: 100, pixelHeight: 80 })
    expect(rImg).not.toHaveProperty('dataBase64')

    fx.localPort.files.set('/shown/s1/abc.png', { size: 200 * 1024, bytes: pngHeader(60, 40) })
    const rImg2 = await previewSessionFile('s1', '/shown/s1/abc.png')
    expect(rImg2.kind).toBe('image')
    expect(rImg2).not.toHaveProperty('dataBase64')

    const size = 6 * MiB
    fx.localPort.files.set('/lib/files/x/big.log', { size, bytes: new Uint8Array(8192).fill(0x61) })
    const rLog = await previewSessionFile('s1', '/lib/files/x/big.log')
    expect(rLog.kind).toBe('text')
    expect(
      fx.localPort.readBytes.mock.calls.some(
        (c) => c[0] === '/lib/files/x/big.log' && c[2] === size
      )
    ).toBe(true)
  })
})
