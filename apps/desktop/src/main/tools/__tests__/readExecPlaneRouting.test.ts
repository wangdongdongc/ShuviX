/**
 * Desktop `read` tool execution-plane routing, zero-copy invariants, and contract guards
 * (DT-ZC-01 .. DT-ZC-06, DT-CP-01 .. DT-CP-02 + Unkernel library routing, DT-SIM-01, DT-DEP-01).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { SepError } from '@shuvix/exec-client'
import {
  executeTool,
  failureText,
  resultText
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

const TMP_ROOT = join(tmpdir(), `shuvix-read-routing-${Date.now()}`)
const WORKSPACE_DIR = join(TMP_ROOT, 'workspace')
const CONFIG_DIR = join(TMP_ROOT, 'config')
const LIB_DIR = join(CONFIG_DIR, 'library')
const USER_DATA_DIR = join(TMP_ROOT, 'userdata')

// ─── Controllable mock state (hoisted for vi.mock factories) ──────────

const envState = vi.hoisted(() => ({
  isRemote: false,
  envId: 'host',
  remoteCwd: '/workspace',
  controlPlaneRoots: [] as string[],
  persistFail: false,
  nativeImageDecodes: 0
}))

const execClientMock = vi.hoisted(() => ({
  stat: vi.fn(),
  readLink: vi.fn(async () => ({ is_symlink: false })),
  readText: vi.fn(),
  readImage: vi.fn(),
  readStream: vi.fn(),
  readBytes: vi.fn(),
  readdir: vi.fn(async () => [] as Array<{ name: string; is_dir: boolean }>),
  writeBytes: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  realpath: vi.fn(async (p: string) => p)
}))

const fsSpy = vi.hoisted(() => ({
  open: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn()
}))

const cpPortSpy = vi.hoisted(() => ({
  stat: vi.fn(),
  readTextLines: vi.fn(),
  readFile: vi.fn(),
  readBytes: vi.fn(),
  writeFile: vi.fn(),
  readdir: vi.fn()
}))

const libraryMap = vi.hoisted(
  () => new Map<string, { name: string; linked: boolean; path: string }>()
)

// ─── Module mocks ─────────────────────────────────────────────────────

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    default: actual,
    open: (...args: Parameters<typeof actual.open>) => {
      fsSpy.open(...args)
      return actual.open(...args)
    },
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      fsSpy.readFile(...args)
      return actual.readFile(...args)
    },
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      fsSpy.writeFile(...args)
      if (envState.persistFail) {
        return Promise.reject(new Error('EACCES: injected persist failure'))
      }
      return actual.writeFile(...args)
    }
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA_DIR, isPackaged: false, getLocale: () => 'en-US' },
  session: { fromPartition: vi.fn(), defaultSession: { fetch: vi.fn() } },
  nativeImage: {
    createFromBuffer: () => {
      envState.nativeImageDecodes++
      return {
        isEmpty: () => false,
        getSize: () => ({ width: 800, height: 600 }),
        resize: ({ width }: { width: number }) => ({
          getSize: () => ({ width, height: Math.round((600 * width) / 800) }),
          toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
        }),
        toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
      }
    }
  }
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: async () => execClientMock,
  isExternalDefaultExecd: () => envState.isRemote && envState.envId === HOST_ENVIRONMENT_ID
}))

vi.mock('../toolExecEnv', () => ({
  resolveToolExecEnv: async () => ({
    client: execClientMock,
    isRemote: envState.isRemote,
    remoteCwd: envState.isRemote ? envState.remoteCwd : undefined,
    mapGuestPath: undefined
  }),
  isToolRemoteExecEnv: () => envState.isRemote,
  toolRuntimeEnvId: () => envState.envId,
  expectedToolRemoteCwd: () => envState.remoteCwd
}))

vi.mock('../../utils/toolUtils/controlPlaneFsPort', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/toolUtils/controlPlaneFsPort')>()
  return {
    isControlPlanePath: (absPath: string) =>
      envState.controlPlaneRoots.some((root) => absPath === root || absPath.startsWith(root + '/')),
    controlPlaneFileSystemPort: {
      stat: (p: string) => {
        cpPortSpy.stat(p)
        return actual.controlPlaneFileSystemPort.stat(p)
      },
      readTextLines: (p: string) => {
        cpPortSpy.readTextLines(p)
        return actual.controlPlaneFileSystemPort.readTextLines(p)
      },
      readFile: (p: string) => {
        cpPortSpy.readFile(p)
        return actual.controlPlaneFileSystemPort.readFile(p)
      },
      readBytes: (p: string, offset: number, length: number) => {
        cpPortSpy.readBytes(p, offset, length)
        return actual.controlPlaneFileSystemPort.readBytes(p, offset, length)
      },
      writeFile: (p: string, content: string) => {
        cpPortSpy.writeFile(p, content)
        return actual.controlPlaneFileSystemPort.writeFile(p, content)
      },
      readdir: (p: string) => {
        cpPortSpy.readdir(p)
        return actual.controlPlaneFileSystemPort.readdir(p)
      },
      readLink: (p: string) => actual.controlPlaneFileSystemPort.readLink!(p)
    }
  }
})

vi.mock('../../services/fileLibrary', () => ({
  describeLibraryItem: (id: string) => {
    const item = libraryMap.get(id)
    return item ? { name: item.name, linked: item.linked } : null
  },
  libraryFileOf: (id: string) => {
    const item = libraryMap.get(id)
    return item ? { path: item.path } : null
  },
  forgetNoteLinks: () => {},
  recordNoteLinks: () => {}
}))

vi.mock('../../services/toolContext', () => ({
  resolveProjectConfig: () => ({
    workingDirectory: WORKSPACE_DIR,
    referenceDirs: []
  }),
  getDesktopSecurityContext: () => ({
    evaluate: () => ({ effect: 'allow', matched: [], winning: 'test' }),
    evaluateReadOnly: () => true,
    enforcePath: async () => {},
    enforceUrl: async () => {},
    enforceLibrary: async () => {},
    enforceResource: async () => {},
    enforceCommand: async () => ({ status: 'allowed' }),
    enforceGitOp: async () => {}
  }),
  isSessionDocument: () => false,
  TOOL_ABORTED: 'Aborted'
}))

vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: () => {}
}))

vi.mock('../../i18n', () => ({
  t: (key: string) => key
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {}
  })
}))

import { makeReadTool } from '../read'
import { READ_DESCRIPTION } from '../fileToolDeps'

/** Minimal 1x1 PNG header+bytes for control-plane local image tests. */
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x91, 0x68,
  0x36, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
])
const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9
])

const makeCtx = (sessionId = 'routing-session'): Parameters<typeof makeReadTool>[0] =>
  ({ sessionId, agentId: 'root', conversationId: 'conv-1' }) as Parameters<typeof makeReadTool>[0]

beforeAll(() => {
  mkdirSync(WORKSPACE_DIR, { recursive: true })
  mkdirSync(CONFIG_DIR, { recursive: true })
  mkdirSync(LIB_DIR, { recursive: true })
  mkdirSync(USER_DATA_DIR, { recursive: true })
})

afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
  envState.isRemote = false
  envState.envId = HOST_ENVIRONMENT_ID
  envState.remoteCwd = '/workspace'
  envState.controlPlaneRoots = [CONFIG_DIR]
  envState.persistFail = false
  envState.nativeImageDecodes = 0
  libraryMap.clear()

  execClientMock.stat.mockResolvedValue({
    exists: true,
    is_file: true,
    is_dir: false,
    size: 128,
    mtime_ms: 1000
  })
  execClientMock.readLink.mockResolvedValue({ is_symlink: false })
  execClientMock.readdir.mockResolvedValue([])
})

describe('Desktop read execution-plane zero-copy routing (DT-ZC-01 .. DT-ZC-06)', () => {
  it('DT-ZC-01: local execution-plane text goes straight to execClient.readText with zero control-plane file reads, and bridges CANCELLED -> Aborted', async () => {
    const absPath = join(WORKSPACE_DIR, 'hello.ts')
    execClientMock.readText.mockResolvedValue({
      kind: 'text',
      file_size: 42,
      encoding: 'UTF-8',
      lines: ['export const x = 1', 'export const y = 2'],
      offset: 2,
      total_lines: 10,
      truncated_by_bytes: false,
      has_more_lines: true
    })

    const tool = makeReadTool(makeCtx())
    const controller = new AbortController()
    const res = await executeTool(
      tool,
      'dt-zc-01',
      { path: absPath, offset: 2, limit: 5 },
      controller.signal
    )

    expect(resultText(res)).toContain('export const x = 1')
    expect(execClientMock.readText).toHaveBeenCalledWith(absPath, {
      offset: 2,
      limit: 5,
      maxBytes: 50 * 1024,
      maxLineChars: 2000,
      signal: controller.signal
    })
    // Zero-copy invariants: no fs/promises open/readFile, no execClient.readStream/readBytes
    expect(fsSpy.open).not.toHaveBeenCalled()
    expect(fsSpy.readFile).not.toHaveBeenCalled()
    expect(execClientMock.readStream).not.toHaveBeenCalled()
    expect(execClientMock.readBytes).not.toHaveBeenCalled()

    // Defect #3 regression: SepError('CANCELLED') from execClient.readText / readImage bridges to TOOL_ABORTED ('Aborted')
    execClientMock.readText.mockRejectedValueOnce(
      new SepError({ code: 'CANCELLED', message: 'read_text cancelled' })
    )
    const cancelErr = await failureText(executeTool(tool, 'dt-zc-01-cancel', { path: absPath }))
    expect(cancelErr).toBe('Aborted')

    execClientMock.readImage.mockRejectedValueOnce(
      new SepError({ code: 'CANCELLED', message: 'read_image cancelled' })
    )
    const imgCancelErr = await failureText(
      executeTool(tool, 'dt-zc-01-img-cancel', { path: join(WORKSPACE_DIR, 'pic.png') })
    )
    expect(imgCancelErr).toBe('Aborted')
  })

  it('DT-ZC-02: dual-container remote host regular path text calls execClient.readText without touching controlPlaneFsPort or fs/promises', async () => {
    envState.isRemote = true
    envState.envId = HOST_ENVIRONMENT_ID
    envState.remoteCwd = '/workspace'

    execClientMock.readText.mockResolvedValue({
      kind: 'text',
      file_size: 64,
      encoding: 'UTF-8',
      lines: ['remote line 1'],
      offset: 1,
      total_lines: 1,
      truncated_by_bytes: false,
      has_more_lines: false
    })

    const tool = makeReadTool(makeCtx())
    const res = await executeTool(tool, 'dt-zc-02', { path: 'app.ts' })
    expect(resultText(res)).toContain('1│remote line 1')
    expect(execClientMock.readText).toHaveBeenCalledWith(
      '/workspace/app.ts',
      expect.objectContaining({ maxBytes: 50 * 1024, maxLineChars: 2000 })
    )
    expect(cpPortSpy.stat).not.toHaveBeenCalled()
    expect(cpPortSpy.readTextLines).not.toHaveBeenCalled()
    expect(fsSpy.open).not.toHaveBeenCalled()
    expect(fsSpy.readFile).not.toHaveBeenCalled()
  })

  it('DT-ZC-03: Unkernel remote environment routes text & image strictly through execClient even when path matches a control-plane root', async () => {
    envState.isRemote = true
    envState.envId = 'unkernel-1'
    envState.remoteCwd = '/workspace'
    envState.controlPlaneRoots = [CONFIG_DIR]

    const collidingTextPath = `${CONFIG_DIR}/looks-like-cp.txt`
    const collidingImgPath = `${CONFIG_DIR}/looks-like-cp.png`
    // Even if a file exists locally at CONFIG_DIR, Unkernel MUST NOT read it locally
    writeFileSync(collidingTextPath, 'CONTROL_PLANE_SECRET_SHOULD_NOT_BE_READ')

    execClientMock.readText.mockResolvedValue({
      kind: 'text',
      file_size: 20,
      encoding: 'UTF-8',
      lines: ['from-unkernel-vm'],
      offset: 1,
      total_lines: 1,
      truncated_by_bytes: false,
      has_more_lines: false
    })
    execClientMock.readImage.mockResolvedValue({
      mime_type: 'image/png',
      format: 'PNG',
      original_width: 100,
      original_height: 80,
      width: 100,
      height: 80,
      original_bytes: TINY_PNG.length,
      bytes: TINY_PNG.length,
      resized: false,
      reencoded: false,
      full_page_capped: false,
      data: new Uint8Array(TINY_PNG)
    })

    const tool = makeReadTool(makeCtx())
    const textRes = await executeTool(tool, 'dt-zc-03-txt', { path: collidingTextPath })
    expect(resultText(textRes)).toContain('from-unkernel-vm')
    expect(resultText(textRes)).not.toContain('CONTROL_PLANE_SECRET_SHOULD_NOT_BE_READ')
    expect(execClientMock.readText).toHaveBeenCalledWith(collidingTextPath, expect.any(Object))
    expect(cpPortSpy.stat).not.toHaveBeenCalled()
    expect(fsSpy.open).not.toHaveBeenCalled()
    expect(fsSpy.readFile).not.toHaveBeenCalled()

    const imgRes = await executeTool(tool, 'dt-zc-03-img', { path: collidingImgPath })
    expect(imgRes.isError).toBeFalsy()
    expect(execClientMock.readImage).toHaveBeenCalledWith(collidingImgPath, expect.any(Object))
    expect(fsSpy.readFile).not.toHaveBeenCalled()
    expect(envState.nativeImageDecodes).toBe(0)
  })

  it('DT-ZC-04: local execution-plane image passthrough points to original path without persisting; reencoded image persists JPEG to tool_results', async () => {
    const absPath = join(WORKSPACE_DIR, 'photo.png')
    const tool = makeReadTool(makeCtx('sess-zc04'))

    // (a) Passthrough (reencoded=false, isRemote=false)
    execClientMock.readImage.mockResolvedValueOnce({
      mime_type: 'image/png',
      format: 'PNG',
      original_width: 300,
      original_height: 200,
      width: 300,
      height: 200,
      original_bytes: TINY_PNG.length,
      bytes: TINY_PNG.length,
      resized: false,
      reencoded: false,
      full_page_capped: false,
      data: new Uint8Array(TINY_PNG)
    })
    const passRes = await executeTool(tool, 'dt-zc-04-a', { path: absPath })
    expect(passRes.isError).toBeFalsy()
    expect((passRes.details as { image?: { path?: string } }).image?.path).toBe(absPath)
    expect(fsSpy.writeFile).not.toHaveBeenCalled()
    expect(fsSpy.readFile).not.toHaveBeenCalled()
    expect(envState.nativeImageDecodes).toBe(0)

    // (b) Reencoded (reencoded=true) -> persists JPEG to tool_results/<sid>/...jpg
    execClientMock.readImage.mockResolvedValueOnce({
      mime_type: 'image/jpeg',
      format: 'JPEG',
      original_width: 1440,
      original_height: 900,
      width: 1024,
      height: 640,
      original_bytes: 500_000,
      bytes: FAKE_JPEG.length,
      resized: true,
      reencoded: true,
      full_page_capped: false,
      data: new Uint8Array(FAKE_JPEG)
    })
    const reencRes = await executeTool(tool, 'dt-zc-04-b', { path: absPath })
    expect(reencRes.isError).toBeFalsy()
    const persistedPath = (reencRes.details as { image?: { path?: string } }).image?.path
    expect(persistedPath).toBeTruthy()
    expect(persistedPath).not.toBe(absPath)
    expect(persistedPath!.endsWith('.jpg')).toBe(true)
    expect(existsSync(persistedPath!)).toBe(true)
    const imgBlock = reencRes.content.find((c) => c.type === 'image')
    expect(imgBlock && imgBlock.type === 'image').toBe(true)
    if (imgBlock && imgBlock.type === 'image') {
      expect(readFileSync(persistedPath!).equals(Buffer.from(imgBlock.data, 'base64'))).toBe(true)
    }
    expect(envState.nativeImageDecodes).toBe(0)
  })

  it('DT-ZC-05: remote execution-plane image always persists preview locally, degrades gracefully on persist failure, and skips persist when sessionId is empty', async () => {
    envState.isRemote = true
    envState.envId = HOST_ENVIRONMENT_ID
    envState.remoteCwd = '/workspace'

    const makeRemoteImgResp = (): Record<string, unknown> => ({
      mime_type: 'image/png',
      format: 'PNG',
      original_width: 200,
      original_height: 150,
      width: 200,
      height: 150,
      original_bytes: TINY_PNG.length,
      bytes: TINY_PNG.length,
      resized: false,
      reencoded: false,
      full_page_capped: false,
      data: new Uint8Array(TINY_PNG)
    })

    // 1. Passthrough on remote STILL persists locally for UI preview
    execClientMock.readImage.mockResolvedValueOnce(makeRemoteImgResp())
    const tool = makeReadTool(makeCtx('sess-zc05'))
    const r1 = await executeTool(tool, 'dt-zc-05-a', { path: '/workspace/shot.png' })
    expect(r1.isError).toBeFalsy()
    const r1ImgPath = (r1.details as { image?: { path?: string } }).image?.path
    expect(r1ImgPath).toBeTruthy()
    expect(r1ImgPath).not.toBe('/workspace/shot.png')
    expect(readFileSync(r1ImgPath!).equals(TINY_PNG)).toBe(true)
    expect(envState.nativeImageDecodes).toBe(0)
    expect(execClientMock.readStream).not.toHaveBeenCalled()
    expect(execClientMock.readBytes).not.toHaveBeenCalled()

    // 2. Persist failure degrades cleanly (no details.image, tool still succeeds)
    envState.persistFail = true
    execClientMock.readImage.mockResolvedValueOnce(makeRemoteImgResp())
    const r2 = await executeTool(tool, 'dt-zc-05-b', { path: '/workspace/shot.png' })
    expect(r2.isError).toBeFalsy()
    expect((r2.details as { image?: unknown }).image).toBeUndefined()
    expect(r2.content[0].type).toBe('image')

    // 3. Empty sessionId -> does not persist at all
    envState.persistFail = false
    fsSpy.writeFile.mockClear()
    execClientMock.readImage.mockResolvedValueOnce(makeRemoteImgResp())
    const toolEmptySid = makeReadTool(makeCtx(''))
    const r3 = await executeTool(toolEmptySid, 'dt-zc-05-c', { path: '/workspace/shot.png' })
    expect(r3.isError).toBeFalsy()
    expect((r3.details as { image?: unknown }).image).toBeUndefined()
    expect(fsSpy.writeFile).not.toHaveBeenCalled()
  })

  it('DT-ZC-06: formats execution-plane image notices for full_page_capped, reencoded+resized, reencoded-only, and decode_fallback', async () => {
    const tool = makeReadTool(makeCtx('sess-zc06'))
    const imgPath = join(WORKSPACE_DIR, 'frame.png')

    // 1. full_page_capped=true
    execClientMock.readImage.mockResolvedValueOnce({
      mime_type: 'image/png',
      format: 'PNG',
      original_width: 2428,
      original_height: 3484,
      width: 2428,
      height: 3484,
      original_bytes: TINY_PNG.length,
      bytes: TINY_PNG.length,
      resized: false,
      reencoded: false,
      full_page_capped: true,
      data: new Uint8Array(TINY_PNG)
    })
    const resFull = await executeTool(tool, 'dt-zc-06-a', { path: imgPath })
    expect(resultText(resFull)).toContain('Capture the viewport or a single element')

    // 2. reencoded=true, resized=true
    execClientMock.readImage.mockResolvedValueOnce({
      mime_type: 'image/jpeg',
      format: 'JPEG',
      original_width: 1440,
      original_height: 900,
      width: 1024,
      height: 640,
      original_bytes: 500_000,
      bytes: FAKE_JPEG.length,
      resized: true,
      reencoded: true,
      full_page_capped: false,
      data: new Uint8Array(FAKE_JPEG)
    })
    const resDown = await executeTool(tool, 'dt-zc-06-b', { path: imgPath })
    expect(resultText(resDown)).toContain('(JPEG 1024×640, downscaled from 1440×900)')

    // 3. reencoded=true, resized=false -> no "downscaled from"
    execClientMock.readImage.mockResolvedValueOnce({
      mime_type: 'image/jpeg',
      format: 'JPEG',
      original_width: 800,
      original_height: 600,
      width: 800,
      height: 600,
      original_bytes: 1_500_000,
      bytes: FAKE_JPEG.length,
      resized: false,
      reencoded: true,
      full_page_capped: false,
      data: new Uint8Array(FAKE_JPEG)
    })
    const resReenc = await executeTool(tool, 'dt-zc-06-c', { path: imgPath })
    expect(resultText(resReenc)).toContain('(JPEG 800×600)')
    expect(resultText(resReenc)).not.toContain('downscaled from')

    // 4. decode_fallback=true -> succeeds cleanly
    execClientMock.readImage.mockResolvedValueOnce({
      mime_type: 'image/png',
      format: 'PNG',
      original_width: 1440,
      original_height: 900,
      width: 1440,
      height: 900,
      original_bytes: TINY_PNG.length,
      bytes: TINY_PNG.length,
      resized: false,
      reencoded: false,
      full_page_capped: false,
      decode_fallback: true,
      data: new Uint8Array(TINY_PNG)
    })
    const resFb = await executeTool(tool, 'dt-zc-06-d', { path: imgPath })
    expect(resFb.isError).toBeFalsy()
    expect(resultText(resFb)).toContain('PNG 1440×900')
  })
})

describe('Control-plane local routing in dual-container & Unkernel modes (DT-CP-01 .. DT-CP-02 + Unkernel library)', () => {
  const LIB_TXT_ID = '0199d3a2-7b3e-7c4d-9a1f-2e5b8c7d6f11'
  const LIB_IMG_ID = '0199d3a2-7b3e-7c4d-9a1f-2e5b8c7d6f22'

  it('DT-CP-01: dual-container 下物理 /config 文本走执行面 readText（无前缀特判），shuvix://file/<id> 文本仍留控制面本地', async () => {
    envState.isRemote = true
    envState.envId = HOST_ENVIRONMENT_ID
    envState.controlPlaneRoots = [CONFIG_DIR]

    const cpDocPath = join(CONFIG_DIR, 'agents', 'my-agent.md')
    mkdirSync(join(CONFIG_DIR, 'agents'), { recursive: true })
    writeFileSync(cpDocPath, '# Agent Profile\nLocal control-plane doc\n')

    execClientMock.readText.mockResolvedValue({
      kind: 'text',
      file_size: 34,
      encoding: 'UTF-8',
      lines: ['# Agent Profile', 'On execution plane view'],
      offset: 1,
      total_lines: 2,
      truncated_by_bytes: false,
      has_more_lines: false
    })

    const libTxtPath = join(LIB_DIR, 'note.txt')
    writeFileSync(libTxtPath, 'Library text line 1\nLibrary text line 2\n')
    libraryMap.set(LIB_TXT_ID, { name: 'note.txt', linked: true, path: libTxtPath })

    const tool = makeReadTool(makeCtx())

    // 1. 非逻辑资源的物理 /config 路径 → 执行面原生 readText
    const r1 = await executeTool(tool, 'dt-cp-01-cfg', { path: cpDocPath })
    expect(r1.isError).toBeFalsy()
    expect(resultText(r1)).toContain('On execution plane view')
    expect(execClientMock.readText).toHaveBeenCalledWith(cpDocPath, expect.anything())

    vi.clearAllMocks()
    // 2. shuvix://file/<id> text → 仍走控制面本地文件库端口，不碰执行端 readText
    const r2 = await executeTool(tool, 'dt-cp-01-lib', {
      path: `shuvix://file/${LIB_TXT_ID}/note.txt`
    })
    expect(resultText(r2)).toContain('Library text line 1')
    expect(execClientMock.readText).not.toHaveBeenCalled()
    expect(execClientMock.stat).not.toHaveBeenCalled()
    expect(execClientMock.readdir).not.toHaveBeenCalled()
  })

  it('DT-CP-02: dual-container shuvix://file/<id> image reads locally via controlPlaneImageResult without calling remote execClient.readImage', async () => {
    envState.isRemote = true
    envState.envId = HOST_ENVIRONMENT_ID
    envState.controlPlaneRoots = [CONFIG_DIR]

    const libPngPath = join(LIB_DIR, 'diagram.png')
    writeFileSync(libPngPath, TINY_PNG)
    libraryMap.set(LIB_IMG_ID, { name: 'diagram.png', linked: true, path: libPngPath })

    const tool = makeReadTool(makeCtx())
    const res = await executeTool(tool, 'dt-cp-02', {
      path: `shuvix://file/${LIB_IMG_ID}/diagram.png`
    })
    expect(res.isError).toBeFalsy()
    expect(res.content[0].type).toBe('image')
    expect((res.details as { image?: { path?: string } }).image?.path).toBe(libPngPath)
    expect(fsSpy.readFile).toHaveBeenCalledWith(libPngPath)
    expect(execClientMock.readImage).not.toHaveBeenCalled()
    expect(execClientMock.stat).not.toHaveBeenCalled()
  })

  it('Unkernel (Defect #9): shuvix://file/<id> text and image stay on control-plane local fs and never hit VM execClient', async () => {
    envState.isRemote = true
    envState.envId = 'unkernel-1'
    envState.controlPlaneRoots = [CONFIG_DIR]

    const libTxtPath = join(LIB_DIR, 'unkernel-attachment.txt')
    writeFileSync(libTxtPath, 'Unkernel attachment text\n')
    libraryMap.set(LIB_TXT_ID, {
      name: 'unkernel-attachment.txt',
      linked: true,
      path: libTxtPath
    })

    const libPngPath = join(LIB_DIR, 'unkernel-attachment.png')
    writeFileSync(libPngPath, TINY_PNG)
    libraryMap.set(LIB_IMG_ID, {
      name: 'unkernel-attachment.png',
      linked: true,
      path: libPngPath
    })

    const tool = makeReadTool(makeCtx())

    const txtRes = await executeTool(tool, 'dt-cp-uk-txt', {
      path: `shuvix://file/${LIB_TXT_ID}/unkernel-attachment.txt`
    })
    expect(resultText(txtRes)).toContain('Unkernel attachment text')
    expect(cpPortSpy.stat).toHaveBeenCalledWith(libTxtPath)
    expect(execClientMock.stat).not.toHaveBeenCalled()
    expect(execClientMock.readText).not.toHaveBeenCalled()

    const imgRes = await executeTool(tool, 'dt-cp-uk-img', {
      path: `shuvix://file/${LIB_IMG_ID}/unkernel-attachment.png`
    })
    expect(imgRes.isError).toBeFalsy()
    expect(fsSpy.readFile).toHaveBeenCalledWith(libPngPath)
    expect(execClientMock.stat).not.toHaveBeenCalled()
    expect(execClientMock.readImage).not.toHaveBeenCalled()
  })
})

describe('suggestSimilar routing & dependency/description guards (DT-SIM-01, DT-DEP-01)', () => {
  it('DT-SIM-01: routes missing-file suggestions through execClient.readdir (POSIX on remote) or controlPlaneFileSystemPort.readdir (control-plane local)', async () => {
    const tool = makeReadTool(makeCtx())

    // (a) Remote execution-plane missing file -> execClient.readdir with POSIX dir & max 3 suggestions
    envState.isRemote = true
    envState.envId = HOST_ENVIRONMENT_ID
    envState.remoteCwd = '/workspace'
    execClientMock.stat.mockResolvedValue({ exists: false })
    execClientMock.readdir.mockResolvedValue([
      { name: 'config.ts', is_dir: false },
      { name: 'config.json', is_dir: false },
      { name: 'config.yaml', is_dir: false },
      { name: 'config.toml', is_dir: false },
      { name: 'unrelated.txt', is_dir: false }
    ])

    const remoteErr = await failureText(executeTool(tool, 'dt-sim-remote', { path: 'sub/config' }))
    expect(execClientMock.readdir).toHaveBeenCalledWith('/workspace/sub')
    expect(remoteErr).toContain('Did you mean:')
    expect(remoteErr).toContain('sub/config.ts')
    expect(remoteErr).toContain('sub/config.json')
    expect(remoteErr).toContain('sub/config.yaml')
    expect(remoteErr).not.toContain('sub/config.toml') // capped at 3
    expect(remoteErr).not.toContain('\\')
    expect(cpPortSpy.readdir).not.toHaveBeenCalled()

    // (b) 双容器下物理 /config 前缀的缺失文件不再特判本地 readdir，同样向执行端 readdir 要候选
    vi.clearAllMocks()
    const cpSubDir = join(CONFIG_DIR, 'sim-test')
    execClientMock.readdir.mockResolvedValue([{ name: 'policy.md', is_dir: false }])

    const cpErr = await failureText(
      executeTool(tool, 'dt-sim-cp', { path: join(cpSubDir, 'policy') })
    )
    expect(execClientMock.readdir).toHaveBeenCalledTimes(1)
    expect(cpPortSpy.readdir).not.toHaveBeenCalled()
    expect(cpErr).toContain('Did you mean:')
    expect(cpErr).toContain('policy.md')
  })

  it('DT-DEP-01: package.json excludes removed document converters and includes turndown+gfm; READ_DESCRIPTION matches new contract', () => {
    const pkgPath = resolve(__dirname, '../../../../package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies }

    expect(allDeps['markitdown-ts']).toBeUndefined()
    expect(allDeps['word-extractor']).toBeUndefined()
    expect(allDeps['turndown']).toBeTruthy()
    expect(allDeps['@joplin/turndown-plugin-gfm']).toBeTruthy()

    // READ_DESCRIPTION must not promise automatic PDF/Office conversion, and must mention IPYNB text + CLI via bash
    expect(READ_DESCRIPTION).toContain('HTML and IPYNB')
    expect(READ_DESCRIPTION).toContain('CLI tools via bash')
    expect(READ_DESCRIPTION).not.toMatch(/PDF.*converted to Markdown/i)
    expect(READ_DESCRIPTION).not.toMatch(/Word.*Excel.*PowerPoint.*converted to Markdown/i)
  })
})
