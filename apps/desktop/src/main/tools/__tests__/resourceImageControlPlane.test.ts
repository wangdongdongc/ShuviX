/**
 * 内部资源图片「控制面字节解码路由」桌面端集成测试（CP-IMG-01 .. CP-IMG-07）：
 * 走远端执行环境 + 真实 makeReadTool / fileToolDeps 装配，验证知识库 / 技能图片字节解码不经 execd。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ResourceGateway } from '@shuvix/agent-runtime'
import { executeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import { _resetAll } from '../../utils/toolUtils/fileTime'

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAFUok9dAAAAAElFTkSuQmCC'
const GIF_B64 = 'R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex'
)
const GIF_1X1 = Buffer.from(
  '47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b',
  'hex'
)

const TMP_ROOT = join(tmpdir(), `shuvix-resource-img-cp-${Date.now()}`)
const USER_DATA_DIR = join(TMP_ROOT, 'userdata')
const WORK_DIR = join(TMP_ROOT, 'workspace')
const LOCAL_PNG_PATH = join(TMP_ROOT, 'local-fixture.png')

const h = vi.hoisted(() => {
  const execClient = {
    readImage: vi.fn(),
    readText: vi.fn()
  }
  const nativeImageSpy = vi.fn(() => {
    throw new Error('unexpected nativeImage decode')
  })
  const resolveToolExecEnvSpy = vi.fn(async () => ({
    envId: 'remote-env-1',
    kind: 'remote',
    workspaceMode: 'native',
    isolated: true,
    isRemote: true,
    client: execClient,
    sysInfo: null,
    mapHostPath: (p: string) => p,
    mapGuestPath: (p: string) => p
  }))
  const enforceResourceSpy = vi.fn(async () => {})
  const enforceLibrarySpy = vi.fn(async () => {})
  const enforcePathSpy = vi.fn(async () => {})
  const enforceUrlSpy = vi.fn(async () => {})
  const securityStub = {
    enforceResource: enforceResourceSpy,
    enforceLibrary: enforceLibrarySpy,
    enforcePath: enforcePathSpy,
    enforceUrl: enforceUrlSpy,
    evaluate: vi.fn(() => ({ effect: 'allow', matched: [], winning: 'test' })),
    evaluateReadOnly: () => true
  }
  return {
    execClient,
    nativeImageSpy,
    resolveToolExecEnvSpy,
    enforceResourceSpy,
    enforceLibrarySpy,
    enforcePathSpy,
    enforceUrlSpy,
    securityStub,
    describeLibraryItem: vi.fn(),
    libraryFileOf: vi.fn(),
    gateway: null as unknown as ResourceGateway
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? USER_DATA_DIR : tmpdir()),
    isPackaged: false,
    getLocale: () => 'en-US'
  },
  nativeImage: { createFromBuffer: h.nativeImageSpy },
  BrowserWindow: class {},
  session: { fromPartition: vi.fn(), defaultSession: { fetch: vi.fn() } }
}))

vi.mock('../../services/readPageRenderer', () => ({
  browserReadSession: vi.fn(),
  browserReadUserAgent: vi.fn(),
  noteReadVisit: vi.fn(),
  renderPage: vi.fn()
}))

vi.mock('../../services/toolContext', () => ({
  TOOL_ABORTED: 'Aborted',
  resolveProjectConfig: () => ({ workingDirectory: WORK_DIR }),
  getDesktopSecurityContext: () => h.securityStub,
  isSessionDocument: () => false
}))

vi.mock('../toolExecEnv', () => ({
  isToolRemoteExecEnv: () => true,
  toolRuntimeEnvId: () => 'remote-env-1',
  resolveToolExecEnv: h.resolveToolExecEnvSpy,
  expectedToolRemoteCwd: () => '/workspace'
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: vi.fn(async () => h.execClient),
  isExternalDefaultExecd: () => false
}))

vi.mock('../../services/resourceWiring', () => ({
  getDesktopResourceGateway: vi.fn(() => h.gateway)
}))

vi.mock('../../services/fileLibrary', () => ({
  describeLibraryItem: h.describeLibraryItem,
  forgetNoteLinks: vi.fn(),
  libraryFileOf: h.libraryFileOf,
  recordNoteLinks: vi.fn(async () => {}),
  libraryPathOfRef: () => null
}))

vi.mock('../../services/knowledge/knowledgePaths', () => ({
  locateBundle: () => null,
  isBuiltinBundle: () => false
}))

vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: vi.fn()
}))

vi.mock('../../i18n', () => ({
  t: (key: string) => key
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} })
}))

import { makeReadTool } from '../read'
import type { ToolContext } from '../../services/toolContext'
import type { ReadToolDetails } from '@shuvix/chat-protocol/types/chatMessage'

function makeGateway(): ResourceGateway {
  return {
    parse: parseResourceUri,
    hasKind: (k) => ['knowledge', 'skill', 'artifact', 'widget', 'tool-result'].includes(k),
    describe: vi.fn(async (u) => ({
      kind: u.kind,
      uri: u.uri,
      target: u.target,
      ...(u.relPath ? { relPath: u.relPath } : {}),
      readonly: false,
      owned: true,
      enabled: true,
      displayLabel: u.uri
    })),
    stat: vi.fn(async () => ({
      isDirectory: false,
      size: PNG_1X1.byteLength,
      version: 'v100',
      readonly: true
    })),
    readTextLines: vi.fn(async function* () {
      // default: empty stream; overridden per test
    }),
    readBytes: vi.fn(async () => new Uint8Array(PNG_1X1)),
    list: vi.fn(async () => []),
    grep: vi.fn(async () => ({ matches: [], truncated: false })),
    write: vi.fn(async () => ({ version: 'v1' })),
    move: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    resolveLocalPath: vi.fn(async () => LOCAL_PNG_PATH)
  }
}

function makeTool(sessionId: string): ReturnType<typeof makeReadTool> {
  return makeReadTool({ sessionId } as unknown as ToolContext)
}

function imageBlockOf(res: {
  content: Array<{ type: string; mimeType?: string; data?: string }>
}): { type: 'image'; mimeType: string; data: string } {
  const block = res.content.find((c) => c.type === 'image')
  if (!block || block.type !== 'image') {
    throw new Error(`expected image block, got: ${JSON.stringify(res.content)}`)
  }
  return block as { type: 'image'; mimeType: string; data: string }
}

beforeAll(() => {
  mkdirSync(USER_DATA_DIR, { recursive: true })
  mkdirSync(WORK_DIR, { recursive: true })
  writeFileSync(LOCAL_PNG_PATH, PNG_1X1)
})

afterAll(() => {
  _resetAll()
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

beforeEach(() => {
  _resetAll()
  vi.clearAllMocks()
  h.execClient.readImage.mockReset()
  h.execClient.readText.mockReset()
  h.describeLibraryItem.mockReset()
  h.libraryFileOf.mockReset()
  h.enforceResourceSpy.mockReset().mockResolvedValue(undefined)
  h.enforceLibrarySpy.mockReset().mockResolvedValue(undefined)
  h.enforcePathSpy.mockReset().mockResolvedValue(undefined)
  h.enforceUrlSpy.mockReset().mockResolvedValue(undefined)
  h.gateway = makeGateway()
})

describe('Desktop 内部资源图片控制面字节解码路由（CP-IMG-01 .. CP-IMG-07）', () => {
  it('CP-IMG-01: 远端执行环境下知识库 PNG 走控制面本地字节解码', async () => {
    const uri = 'shuvix://knowledge/project/assets/shot.png'
    vi.mocked(h.gateway.stat).mockResolvedValue({
      isDirectory: false,
      size: 66,
      version: 'v100',
      readonly: true
    })
    vi.mocked(h.gateway.readBytes).mockResolvedValue(
      new Uint8Array(PNG_1X1.buffer, PNG_1X1.byteOffset, PNG_1X1.byteLength)
    )
    const tool = makeTool('sid-cp-img')

    const res = await executeTool(tool, 'cp-img-01', { path: uri })
    expect(res.isError).not.toBe(true)
    const img = imageBlockOf(res)
    expect(img.mimeType).toBe('image/png')
    expect(img.data).toBe(PNG_B64)

    const details = res.details as ReadToolDetails & {
      image?: { path: string; bytes: number; width?: number; height?: number }
    }
    expect(details.type).toBe('read')
    expect(details.format).toBe('PNG')
    expect(details.fileSize).toBe(66)
    expect(details.truncated).toBe(false)
    expect(details.image?.width).toBe(1)
    expect(details.image?.height).toBe(1)
    expect(details.image?.bytes).toBe(66)
    expect(readFileSync(details.image!.path).equals(PNG_1X1)).toBe(true)

    expect(h.execClient.readImage).not.toHaveBeenCalled()
    expect(h.resolveToolExecEnvSpy).not.toHaveBeenCalled()
    expect(h.gateway.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.nativeImageSpy).not.toHaveBeenCalled()
    expect(h.gateway.readBytes).toHaveBeenCalledTimes(1)
    expect(h.enforceResourceSpy).toHaveBeenCalledTimes(1)
    expect(h.enforcePathSpy).not.toHaveBeenCalled()
  })

  it('CP-IMG-02: 内置技能 .gif 图片 MIME/format 正确且不经执行端', async () => {
    const uri = 'shuvix://skill/drawing/assets/pixel.gif'
    vi.mocked(h.gateway.describe).mockResolvedValue({
      kind: 'skill',
      uri,
      target: 'drawing',
      relPath: 'assets/pixel.gif',
      readonly: true,
      owned: true,
      enabled: true,
      displayLabel: uri
    })
    vi.mocked(h.gateway.stat).mockResolvedValue({
      isDirectory: false,
      size: 43,
      version: 'v-gif',
      readonly: true
    })
    vi.mocked(h.gateway.readBytes).mockResolvedValue(
      new Uint8Array(GIF_1X1.buffer, GIF_1X1.byteOffset, GIF_1X1.byteLength)
    )

    const res = await executeTool(makeTool('sid-cp-gif'), 'cp-img-02', { path: uri })
    expect(res.isError).not.toBe(true)
    const img = imageBlockOf(res)
    expect(img.mimeType).toBe('image/gif')
    expect(img.data).toBe(GIF_B64)
    const details = res.details as ReadToolDetails
    expect(details.format).toBe('GIF')
    expect(details.fileSize).toBe(43)

    expect(h.execClient.readImage).not.toHaveBeenCalled()
    expect(h.gateway.resolveLocalPath).not.toHaveBeenCalled()
  })

  it('CP-IMG-03: readBytes 返回非零 byteOffset 子视图不串前后字节', async () => {
    const uri = 'shuvix://knowledge/project/assets/padded.png'
    const padded = Buffer.concat([Buffer.alloc(17, 0xaa), PNG_1X1, Buffer.alloc(23, 0xbb)])
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 17, PNG_1X1.byteLength)
    vi.mocked(h.gateway.readBytes).mockResolvedValue(view)

    const res = await executeTool(makeTool('sid-cp-img'), 'cp-img-03', { path: uri })
    expect(res.isError).not.toBe(true)
    const img = imageBlockOf(res)
    expect(img.data).toBe(PNG_B64)
    expect(img.data).not.toBe(padded.toString('base64'))
    expect((res.details as ReadToolDetails).fileSize).toBe(66)
    expect(h.execClient.readImage).not.toHaveBeenCalled()
  })

  it('CP-IMG-04: tool-result 图片保留 execd 原生优化（正向对照）', async () => {
    const uri = 'shuvix://tool-result/call-123/screen.png'
    vi.mocked(h.gateway.stat).mockResolvedValue({
      isDirectory: false,
      size: 4096,
      version: 'v4096',
      readonly: true
    })
    h.execClient.readImage.mockResolvedValue({
      data: PNG_1X1,
      mime_type: 'image/png',
      format: 'PNG',
      bytes: 66,
      width: 1,
      height: 1,
      original_width: 800,
      original_height: 600,
      original_bytes: 4096,
      reencoded: true,
      resized: true,
      decode_fallback: false,
      full_page_capped: false
    })

    const res = await executeTool(makeTool('sid-cp-img'), 'cp-img-04', { path: uri })
    expect(res.isError).not.toBe(true)
    expect(h.execClient.readImage).toHaveBeenCalledTimes(1)
    expect(h.execClient.readImage.mock.calls[0][0]).toBe(uri)
    expect(h.execClient.readImage.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        maxWidth: 1024,
        maxBytes: 1048576,
        minTokenSavingRatio: 0.15
      })
    )
    expect(h.gateway.readBytes).not.toHaveBeenCalled()
    expect(h.gateway.resolveLocalPath).not.toHaveBeenCalled()
    const img = imageBlockOf(res)
    expect(img.mimeType).toBe('image/png')
    expect(img.data).toBe(PNG_B64)
  })

  it('CP-IMG-05: 权限门拒绝不拉字节也不回落 execd', async () => {
    const uri = 'shuvix://knowledge/private/secret.png'
    h.enforceResourceSpy.mockRejectedValueOnce(new Error('resource access denied by policy'))

    const res = await executeTool(makeTool('sid-cp-img'), 'cp-img-05', { path: uri })
    expect(res.isError).toBe(true)
    expect(resultText(res)).toContain('resource access denied by policy')
    expect(h.gateway.stat).not.toHaveBeenCalled()
    expect(h.gateway.readBytes).not.toHaveBeenCalled()
    expect(h.gateway.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.execClient.readImage).not.toHaveBeenCalled()
    expect(h.resolveToolExecEnvSpy).not.toHaveBeenCalled()
    expect(h.enforceResourceSpy).toHaveBeenCalledTimes(1)
  })

  it('CP-IMG-06: 非图片知识库 .md 文本在远端环境走控制面 readTextLines 不打执行端 readText', async () => {
    const uri = 'shuvix://knowledge/project/guide.md'
    vi.mocked(h.gateway.readTextLines).mockImplementation(async function* () {
      yield '# Guide'
      yield '第二行'
    })

    const res = await executeTool(makeTool('sid-cp-img'), 'cp-img-06', { path: uri })
    expect(res.isError).not.toBe(true)
    expect(resultText(res)).toContain('# Guide')
    expect(resultText(res)).toContain('第二行')
    expect(h.gateway.readTextLines).toHaveBeenCalled()
    expect(h.execClient.readText).not.toHaveBeenCalled()
    expect(h.execClient.readImage).not.toHaveBeenCalled()
    expect(h.gateway.readBytes).not.toHaveBeenCalled()
    expect(h.gateway.resolveLocalPath).not.toHaveBeenCalled()
  })

  it('CP-IMG-07: shuvix://file/<uuid> 仍走 library 控制面本地通道（回归对照）', async () => {
    const id = '0199d3a2-7b3e-7c4d-9a1f-2e5b8c7d6f10'
    const uri = `shuvix://file/${id}/photo.png`
    h.describeLibraryItem.mockReturnValue({ name: 'photo.png', linked: true })
    h.libraryFileOf.mockReturnValue({ path: LOCAL_PNG_PATH })

    const res = await executeTool(makeTool('sid-cp-img'), 'cp-img-07', { path: uri })
    expect(res.isError).not.toBe(true)
    const img = imageBlockOf(res)
    expect(img.mimeType).toBe('image/png')
    expect(img.data).toBe(PNG_B64)
    expect(h.execClient.readImage).not.toHaveBeenCalled()
    expect(h.gateway.readBytes).not.toHaveBeenCalled()
    expect(h.gateway.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.enforceLibrarySpy).toHaveBeenCalledTimes(1)
    expect(h.enforceResourceSpy).not.toHaveBeenCalled()
  })
})
