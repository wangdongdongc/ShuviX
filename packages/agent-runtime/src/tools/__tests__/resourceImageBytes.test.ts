import { describe, it, expect, vi, type Mock } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ReadToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { FileGuards, FileSystemPort } from '../../fileTools/port'
import type { ResourceGateway, ResourceStat } from '../../resources'
import type { SecurityContext } from '../../security/types'
import { createFileToolSuite, type FileToolDeps, type ReadDecoders } from '../fileToolSuite'
import { executeTool, resultText } from '../testing/invokeTool'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
const PNG_URI = 'shuvix://widget/alpha-tool/assets/icon.png'

interface ImageHarnessOptions {
  uri?: string
  content?: Uint8Array
  textLines?: string[]
  resolveLocalPath?: 'omit' | 'null' | string
}

function makeHarness(opts: ImageHarnessOptions = {}): {
  read: ReturnType<typeof createFileToolSuite>['read']
  resources: ResourceGateway
  readBytes: Mock
  resolveLocalPath: Mock
  readImage: Mock
  readImageBytes: Mock
  portStat: Mock
  resolvePath: Mock
  recordRead: Mock
  recordResourceVersion: Mock
  enforceResource: Mock
} {
  const content = opts.content ?? PNG_BYTES
  const textLines = opts.textLines ?? []
  const st: ResourceStat = {
    isDirectory: false,
    size: content.byteLength,
    version: 'v42',
    readonly: false
  }

  const readBytes = vi.fn(async () => content)
  const resolveLocalPath = vi.fn(async () => {
    const mode = opts.resolveLocalPath ?? 'null'
    return mode === 'null' || mode === 'omit' ? null : mode
  })

  const resources: ResourceGateway = {
    parse: parseResourceUri,
    hasKind: (kind) => kind === 'widget' || kind === 'tool-result',
    describe: vi.fn(async (parsed: ParsedResourceUri) => ({
      kind: parsed.kind,
      uri: parsed.uri,
      target: parsed.target,
      ...(parsed.relPath ? { relPath: parsed.relPath } : {}),
      readonly: false,
      owned: false,
      enabled: false,
      displayLabel: parsed.uri
    })),
    stat: vi.fn(async () => st),
    readBytes,
    async *readTextLines() {
      for (const line of textLines) yield line
    },
    write: vi.fn(async () => ({ version: 'v1' })),
    list: vi.fn(async () => []),
    grep: vi.fn(async () => ({ matches: [], truncated: false })),
    move: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    ...(opts.resolveLocalPath === 'omit' ? {} : { resolveLocalPath })
  }

  const portStat = vi.fn()
  const port: FileSystemPort = {
    stat: portStat,
    readTextLines: vi.fn(),
    readFile: vi.fn(),
    readBytes: vi.fn(),
    writeFile: vi.fn(),
    readdir: vi.fn()
  }

  const recordRead = vi.fn()
  const guards: FileGuards = {
    hasReadTime: () => false,
    assertNotModifiedSinceRead: () => {},
    recordRead,
    withFileLock: async (_p, fn) => fn()
  }

  const resolvePath = vi.fn(() => {
    throw new Error('resolvePath must not be called for shuvix:// URIs')
  })
  const enforceResource = vi.fn(async () => {})
  const security = {
    enforcePath: vi.fn(async () => {}),
    enforceResource
  } as unknown as SecurityContext

  const details: ReadToolDetails = { type: 'read', truncated: false, fileSize: content.byteLength }
  const readImage = vi.fn<NonNullable<ReadDecoders['readImage']>>(async (_p, display) => ({
    content: [{ type: 'text', text: `readImage:${display}` }],
    details
  }))
  const readImageBytes = vi.fn<NonNullable<ReadDecoders['readImageBytes']>>(async (b, display) => ({
    content: [{ type: 'text', text: `decoded:${display}:${b.byteLength}` }],
    details
  }))
  const recordResourceVersion = vi.fn()

  const deps: FileToolDeps = {
    port,
    resolvePath,
    guards,
    security,
    labels: { read: 'Read', write: 'Write', edit: 'Edit', move: 'Move', delete: 'Delete' },
    descriptions: { read: 'read', write: 'write', edit: 'edit', move: 'move', delete: 'delete' },
    resources,
    recordResourceVersion,
    decoders: {
      imageMimeByExt: { '.png': 'image/png' },
      readImage,
      readImageBytes
    }
  }

  return {
    read: createFileToolSuite(deps).read,
    resources,
    readBytes,
    resolveLocalPath,
    readImage,
    readImageBytes,
    portStat,
    resolvePath,
    recordRead,
    recordResourceVersion,
    enforceResource
  }
}

describe('readResourceContent 图片字节解码（widget 源码图片不经本地路径 / execd）', () => {
  it('RIB-01: 非 tool-result 图片在无 resolveLocalPath / 返回 null 时走 readImageBytes(bytes, uri, ext, signal)', async () => {
    for (const mode of ['omit', 'null'] as const) {
      const h = makeHarness({ uri: PNG_URI, resolveLocalPath: mode })
      const signal = new AbortController().signal
      const res = await executeTool(h.read, `rib-01-${mode}`, { path: PNG_URI }, signal)

      expect(res.isError).not.toBe(true)
      expect(resultText(res)).toContain(`decoded:${PNG_URI}:4`)
      expect(h.readBytes).toHaveBeenCalledTimes(1)
      expect(h.readImageBytes).toHaveBeenCalledTimes(1)
      expect(h.readImageBytes).toHaveBeenCalledWith(PNG_BYTES, PNG_URI, '.png', signal)
      expect(h.readImage).not.toHaveBeenCalled()
      expect(h.portStat).not.toHaveBeenCalled()
      expect(h.resolvePath).not.toHaveBeenCalled()
      expect(h.recordResourceVersion).toHaveBeenCalledWith(PNG_URI, 'v42')
      expect(h.recordRead).toHaveBeenCalledWith(PNG_URI)
      expect(h.enforceResource).toHaveBeenCalledWith(
        'read',
        expect.objectContaining({ kind: 'widget', uri: PNG_URI }),
        expect.any(Object)
      )
      if (mode === 'omit') expect(h.resolveLocalPath).not.toHaveBeenCalled()
    }
  })

  it('RIB-02: 大写扩展名 .PNG 归一成 .png 且 displayPath 保留原 URI；.txt 走文本读取不碰图片解码', async () => {
    const upperUri = 'shuvix://widget/alpha-tool/assets/icon.PNG'
    const hUpper = makeHarness({ uri: upperUri, resolveLocalPath: 'null' })
    const signal = new AbortController().signal
    const upperRes = await executeTool(hUpper.read, 'rib-02-upper', { path: upperUri }, signal)

    expect(upperRes.isError).not.toBe(true)
    expect(resultText(upperRes)).toContain(`decoded:${upperUri}:4`)
    expect(hUpper.readImageBytes).toHaveBeenCalledTimes(1)
    expect(hUpper.readImageBytes.mock.calls[0][1]).toBe(upperUri)
    expect(hUpper.readImageBytes.mock.calls[0][2]).toBe('.png')
    expect(hUpper.readImageBytes.mock.calls[0][3]).toBe(signal)
    expect(hUpper.readImage).not.toHaveBeenCalled()

    const txtUri = 'shuvix://widget/alpha-tool/notes.txt'
    const text = new TextEncoder().encode('hello widget\nsecond line\n')
    const hTxt = makeHarness({
      uri: txtUri,
      content: text,
      textLines: ['hello widget', 'second line']
    })
    const txtRes = await executeTool(hTxt.read, 'rib-02-txt', { path: txtUri }, signal)
    expect(txtRes.isError).not.toBe(true)
    expect(resultText(txtRes)).toContain('hello widget')
    expect(resultText(txtRes)).toContain('second line')
    expect(hTxt.readImageBytes).not.toHaveBeenCalled()
    expect(hTxt.readImage).not.toHaveBeenCalled()
  })

  it('RIB-03: resolveLocalPath 给出本地路径时走原 readImage(localPath, uri, ext, size, signal) 分支', async () => {
    const localPath = '/local/cache/alpha-icon.png'
    const h = makeHarness({ uri: PNG_URI, resolveLocalPath: localPath })
    const signal = new AbortController().signal
    const res = await executeTool(h.read, 'rib-03', { path: PNG_URI }, signal)

    expect(res.isError).not.toBe(true)
    expect(h.readImage).toHaveBeenCalledTimes(1)
    expect(h.readImage).toHaveBeenCalledWith(
      localPath,
      PNG_URI,
      '.png',
      PNG_BYTES.byteLength,
      signal
    )
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
  })

  it('RIB-04: shuvix://tool-result 图片在 resolveLocalPath 为 null 时仍走 readImage(uri, uri, ext, size, signal)', async () => {
    const uri = 'shuvix://tool-result/call-9/screen.png'
    const h = makeHarness({ uri, resolveLocalPath: 'null' })
    const signal = new AbortController().signal
    const res = await executeTool(h.read, 'rib-04', { path: uri }, signal)

    expect(res.isError).not.toBe(true)
    expect(h.readImage).toHaveBeenCalledTimes(1)
    expect(h.readImage).toHaveBeenCalledWith(uri, uri, '.png', PNG_BYTES.byteLength, signal)
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
  })
})
