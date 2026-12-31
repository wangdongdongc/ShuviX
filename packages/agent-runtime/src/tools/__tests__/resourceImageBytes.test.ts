import { describe, it, expect, vi, type Mock } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ReadToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { FileGuards, FileSystemPort } from '../../fileTools/port'
import type { ResourceGateway, ResourceStat } from '../../resources'
import type { SecurityContext } from '../../security/types'
import { createFileToolSuite, type FileToolDeps, type ReadDecoders } from '../fileToolSuite'
import { readResourceContent } from '../resourceFileOps'
import type { ToolCallScope } from '../toolCall'
import { executeTool, resultText } from '../testing/invokeTool'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
const PNG_URI = 'shuvix://widget/alpha-tool/assets/icon.png'

interface ImageHarnessOptions {
  uri?: string
  content?: Uint8Array
  textLines?: string[]
  resolveLocalPath?: 'omit' | 'null' | string
  omitReadImageBytes?: boolean
  hasKinds?: string[]
  statOverride?: ResourceStat | null
  omitReadImage?: boolean
  extraDecoders?: Partial<ReadDecoders>
  imageExtMap?: Record<string, string>
}

function makeHarness(opts: ImageHarnessOptions = {}): {
  read: ReturnType<typeof createFileToolSuite>['read']
  deps: FileToolDeps
  resources: ResourceGateway
  readBytes: Mock
  readTextLines: Mock
  statMock: Mock
  listMock: Mock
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
  const readTextLines = vi.fn(async function* () {
    for (const line of textLines) yield line
  })
  const statMock = vi.fn(async () => ('statOverride' in opts ? (opts.statOverride ?? null) : st))
  const listMock = vi.fn(async () => [])
  const resolveLocalPath = vi.fn(async () => {
    const mode = opts.resolveLocalPath ?? 'null'
    return mode === 'null' || mode === 'omit' ? null : mode
  })

  const resources: ResourceGateway = {
    parse: parseResourceUri,
    hasKind: (kind) => (opts.hasKinds ?? ['widget', 'tool-result']).includes(kind),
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
    stat: statMock,
    readBytes,
    readTextLines,
    write: vi.fn(async () => ({ version: 'v1' })),
    list: listMock,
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
      imageMimeByExt: opts.imageExtMap ?? { '.png': 'image/png' },
      ...(opts.omitReadImage ? {} : { readImage }),
      ...(opts.omitReadImageBytes ? {} : { readImageBytes }),
      ...(opts.extraDecoders ?? {})
    }
  }

  return {
    read: createFileToolSuite(deps).read,
    deps,
    resources,
    readBytes,
    readTextLines,
    statMock,
    listMock,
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
      expect(h.resolveLocalPath).not.toHaveBeenCalled()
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

  it('RIB-03: 非 tool-result 即使有 resolveLocalPath 也优先走 readImageBytes（不查 resolveLocalPath、不调 readImage）', async () => {
    const localPath = '/control-plane/never-sent-to-exec.png'
    const h = makeHarness({ uri: PNG_URI, resolveLocalPath: localPath })
    const signal = new AbortController().signal
    const res = await executeTool(h.read, 'rib-03', { path: PNG_URI }, signal)

    expect(res.isError).not.toBe(true)
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
    expect(h.readBytes).toHaveBeenCalledTimes(1)
    expect(h.readImageBytes).toHaveBeenCalledWith(PNG_BYTES, PNG_URI, '.png', signal)
    expect(h.recordResourceVersion).toHaveBeenCalledWith(PNG_URI, 'v42')
    expect(h.recordRead).toHaveBeenCalledWith(PNG_URI)
  })

  it('RIB-05: 兼容兜底 —— 宿主未提供 readImageBytes 时才回退 resolveLocalPath + readImage(localPath, ...)', async () => {
    const localPath = '/local/cache/alpha-icon.png'
    const h = makeHarness({
      uri: PNG_URI,
      resolveLocalPath: localPath,
      omitReadImageBytes: true
    })
    const signal = new AbortController().signal
    const res = await executeTool(h.read, 'rib-05', { path: PNG_URI }, signal)

    expect(res.isError).not.toBe(true)
    expect(h.resolveLocalPath).toHaveBeenCalledTimes(1)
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

  it('RIB-06: 多 Provider kind 统一走字节解码并透传 call/signal', async () => {
    const callScope = {} as unknown as ToolCallScope
    const signal = new AbortController().signal
    const uris = [
      'shuvix://knowledge/project/assets/diagram.png',
      'shuvix://skill/drawing/refs/sample.png',
      'shuvix://artifact/sess-other/chart.png'
    ]

    for (const uri of uris) {
      const h = makeHarness({
        uri,
        hasKinds: ['knowledge', 'skill', 'artifact'],
        resolveLocalPath: '/control-plane/x.png'
      })
      const parsed = parseResourceUri(uri)!
      const res = await readResourceContent(h.deps, parsed, { path: uri }, signal, callScope)

      expect(res.isError).not.toBe(true)
      expect(h.statMock).toHaveBeenCalledWith(parsed, callScope)
      expect(h.readBytes).toHaveBeenCalledTimes(1)
      expect(h.readBytes).toHaveBeenCalledWith(parsed, callScope)
      expect(h.readImageBytes).toHaveBeenCalledTimes(1)
      expect(h.readImageBytes).toHaveBeenCalledWith(PNG_BYTES, parsed.uri, '.png', signal)
      expect(h.resolveLocalPath).not.toHaveBeenCalled()
      expect(h.readImage).not.toHaveBeenCalled()
      expect(h.portStat).not.toHaveBeenCalled()
      expect(h.resolvePath).not.toHaveBeenCalled()
      expect(h.recordResourceVersion).toHaveBeenCalledTimes(1)
      expect(h.recordResourceVersion).toHaveBeenCalledWith(uri, 'v42')
      expect(h.recordRead).toHaveBeenCalledTimes(1)
      expect(h.recordRead).toHaveBeenCalledWith(uri)

      const order = [
        h.readBytes.mock.invocationCallOrder[0],
        h.readImageBytes.mock.invocationCallOrder[0],
        h.recordResourceVersion.mock.invocationCallOrder[0],
        h.recordRead.mock.invocationCallOrder[0]
      ]
      expect(order).toEqual([...order].sort((a, b) => a - b))
      expect(new Set(order).size).toBe(4)
    }
  })

  it('RIB-07: 非 tool-result .md 文本不查 resolveLocalPath、不走 decoders.readText', async () => {
    const uri = 'shuvix://knowledge/project/notes.md'
    const readTextSpy = vi.fn<NonNullable<ReadDecoders['readText']>>()
    const h = makeHarness({
      uri,
      hasKinds: ['knowledge'],
      textLines: ['# Title', 'body line'],
      resolveLocalPath: '/control-plane/notes.md',
      extraDecoders: { readText: readTextSpy }
    })

    const res = await executeTool(h.read, 'rib-07', { path: uri })
    expect(res.isError).not.toBe(true)
    expect(resultText(res)).toContain('1│# Title')
    expect(resultText(res)).toContain('2│body line')
    expect(readTextSpy).not.toHaveBeenCalled()
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.recordResourceVersion).toHaveBeenCalledTimes(1)
    expect(h.recordResourceVersion).toHaveBeenCalledWith(uri, 'v42')
    expect(h.recordRead).toHaveBeenCalledTimes(1)
    expect(h.recordRead).toHaveBeenCalledWith(uri)
    expect(h.enforceResource).toHaveBeenCalledTimes(1)
    expect(h.enforceResource.mock.calls[0][0]).toBe('read')
  })

  it('RIB-08: tool-result 图片即使 readImageBytes 可用且 resolveLocalPath 非空仍优先 readImage', async () => {
    const uri = 'shuvix://tool-result/call-9/screen.png'
    const h = makeHarness({ uri, resolveLocalPath: '/control-plane/should-not-use.png' })
    const signal = new AbortController().signal

    const res = await executeTool(h.read, 'rib-08', { path: uri }, signal)
    expect(res.isError).not.toBe(true)
    expect(h.readImage).toHaveBeenCalledTimes(1)
    expect(h.readImage).toHaveBeenCalledWith(uri, uri, '.png', PNG_BYTES.byteLength, signal)
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.recordResourceVersion).not.toHaveBeenCalled()
    expect(h.recordRead).not.toHaveBeenCalled()
  })

  it('RIB-09: tool-result 缺 decoders.readImage 但有 readImageBytes 时回落字节解码', async () => {
    const uri = 'shuvix://tool-result/call-9/screen.png'
    const h = makeHarness({ uri, omitReadImage: true })
    const signal = new AbortController().signal

    const res = await executeTool(h.read, 'rib-09', { path: uri }, signal)
    expect(res.isError).not.toBe(true)
    expect(h.readBytes).toHaveBeenCalledTimes(1)
    expect(h.readImageBytes).toHaveBeenCalledTimes(1)
    expect(h.readImageBytes).toHaveBeenCalledWith(PNG_BYTES, uri, '.png', signal)
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.recordResourceVersion).toHaveBeenCalledTimes(1)
    expect(h.recordResourceVersion).toHaveBeenCalledWith(uri, 'v42')
    expect(h.recordRead).toHaveBeenCalledTimes(1)
    expect(h.recordRead).toHaveBeenCalledWith(uri)
  })

  it('RIB-10: 兼容兜底 resolveLocalPath 落空时不调 readImage、落回文本读取；成功 localPath 时不记 version/read', async () => {
    const uri = PNG_URI
    for (const mode of ['null', '', 'omit'] as const) {
      const h = makeHarness({
        uri,
        omitReadImageBytes: true,
        resolveLocalPath: mode,
        textLines: ['fallback text']
      })
      const parsed = parseResourceUri(uri)!
      const res = await readResourceContent(h.deps, parsed, { path: uri })

      expect(res.isError).not.toBe(true)
      expect(resultText(res)).toContain('fallback text')
      expect(h.readImage).not.toHaveBeenCalled()
      expect(h.readImageBytes).not.toHaveBeenCalled()
      expect(h.readBytes).not.toHaveBeenCalled()
      expect(h.recordResourceVersion).toHaveBeenCalledTimes(1)
      expect(h.recordResourceVersion).toHaveBeenCalledWith(uri, 'v42')
      expect(h.recordRead).toHaveBeenCalledTimes(1)
      expect(h.recordRead).toHaveBeenCalledWith(uri)
    }

    const localPath = '/control-plane/fallback-local.png'
    const hOk = makeHarness({
      uri,
      omitReadImageBytes: true,
      resolveLocalPath: localPath
    })
    const signal = new AbortController().signal
    const resOk = await readResourceContent(hOk.deps, parseResourceUri(uri)!, { path: uri }, signal)
    expect(resOk.isError).not.toBe(true)
    expect(hOk.readImage).toHaveBeenCalledTimes(1)
    expect(hOk.readImage).toHaveBeenCalledWith(localPath, uri, '.png', PNG_BYTES.byteLength, signal)
    expect(hOk.recordResourceVersion).not.toHaveBeenCalled()
    expect(hOk.recordRead).not.toHaveBeenCalled()
  })

  it('RIB-11: .png 结尾但 stat.isDirectory=true 走目录列举不进图片解码', async () => {
    const uri = 'shuvix://skill/drawing/gallery.png'
    const h = makeHarness({
      uri,
      hasKinds: ['skill'],
      resolveLocalPath: '/control-plane/gallery.png',
      statOverride: { isDirectory: true, size: 0, version: 'd1', readonly: true }
    })
    h.listMock.mockResolvedValue([
      { name: 'b.png', isDirectory: false },
      { name: 'a', isDirectory: true }
    ])

    const res = await readResourceContent(h.deps, parseResourceUri(uri)!, { path: uri })
    expect(res.isError).not.toBe(true)
    const text = resultText(res)
    expect(text).toContain(uri)
    expect(text).toContain('a/')
    expect(text).toContain('b.png')
    expect(h.listMock).toHaveBeenCalledTimes(1)
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
  })

  it('RIB-12: resources.readBytes reject 时原样抛出且不记录 version/read', async () => {
    const h = makeHarness({ uri: PNG_URI, resolveLocalPath: '/control-plane/x.png' })
    h.readBytes.mockRejectedValue(new Error('provider backend offline'))

    await expect(
      readResourceContent(h.deps, parseResourceUri(PNG_URI)!, { path: PNG_URI })
    ).rejects.toThrow('provider backend offline')
    expect(h.readBytes).toHaveBeenCalledTimes(1)
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.recordResourceVersion).not.toHaveBeenCalled()
    expect(h.recordRead).not.toHaveBeenCalled()
  })

  it('RIB-13: readImageBytes reject 时原样抛出且不记录 version/read', async () => {
    const h = makeHarness({ uri: PNG_URI, resolveLocalPath: '/control-plane/x.png' })
    h.readImageBytes.mockRejectedValue(new Error('corrupt image header'))

    await expect(
      readResourceContent(h.deps, parseResourceUri(PNG_URI)!, { path: PNG_URI })
    ).rejects.toThrow('corrupt image header')
    expect(h.readBytes).toHaveBeenCalledTimes(1)
    expect(h.readImageBytes).toHaveBeenCalledTimes(1)
    expect(h.recordResourceVersion).not.toHaveBeenCalled()
    expect(h.recordRead).not.toHaveBeenCalled()
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
  })

  it('RIB-14: 权限门 enforceResource reject 时不 stat、不拉字节也不解码', async () => {
    const uri = 'shuvix://knowledge/project/secret.png'
    const h = makeHarness({ uri, hasKinds: ['knowledge'] })
    h.enforceResource.mockRejectedValue(new Error('policy denied knowledge image'))

    const res = await executeTool(h.read, 'rib-14', { path: uri })
    expect(res.isError).toBe(true)
    expect(resultText(res)).toContain('policy denied knowledge image')
    expect(h.enforceResource).toHaveBeenCalledTimes(1)
    expect(h.statMock).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.recordResourceVersion).not.toHaveBeenCalled()
    expect(h.recordRead).not.toHaveBeenCalled()
    expect(h.resolvePath).not.toHaveBeenCalled()
    expect(h.portStat).not.toHaveBeenCalled()
  })

  it('RIB-15: 图片 stat 返回 null 时经 executeTool 报 Resource not found', async () => {
    const uri = 'shuvix://widget/alpha-tool/assets/missing.png'
    const h = makeHarness({ uri, statOverride: null })

    const res = await executeTool(h.read, 'rib-15', { path: uri })
    expect(res.isError).toBe(true)
    expect(resultText(res)).toContain('Resource not found:')
    expect(resultText(res)).toContain(uri)
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.resolveLocalPath).not.toHaveBeenCalled()
    expect(h.readImage).not.toHaveBeenCalled()
    expect(h.readImageBytes).not.toHaveBeenCalled()
    expect(h.recordResourceVersion).not.toHaveBeenCalled()
    expect(h.recordRead).not.toHaveBeenCalled()
  })
})
