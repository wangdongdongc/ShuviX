import { describe, it, expect, vi, type Mock } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { FileGuards, FileSystemPort } from '../../fileTools/port'
import type { ResourceGateway, ResourceStat } from '../../resources'
import type { SecurityContext } from '../../security/types'
import {
  createFileToolSuite,
  type FileToolDeps,
  type ReadDecoders,
  type ReadTextDetection
} from '../fileToolSuite'
import { readResourceContent } from '../resourceFileOps'
import { executeTool, failureText, resultText } from '../testing/invokeTool'

function makeBaseDeps(overrides: Partial<FileToolDeps> = {}): {
  deps: FileToolDeps
  port: FileSystemPort
  stat: Mock
  readTextLines: Mock
  readFile: Mock
  readBytes: Mock
  recordRead: Mock
} {
  const readTextLines = vi.fn(async function* () {
    yield 'port-line-1'
    yield 'port-line-2'
  })
  const readFile = vi.fn(async () => 'port-line-1\nport-line-2')
  const readBytes = vi.fn(async () => new Uint8Array([1, 2, 3]))
  const stat = vi.fn(async () => ({
    isFile: true,
    isDirectory: false,
    size: 128,
    mtimeMs: 1000
  }))
  const port: FileSystemPort = {
    stat,
    readTextLines,
    readFile,
    readBytes,
    writeFile: vi.fn(async () => {}),
    readdir: vi.fn(async () => [])
  }
  const recordRead = vi.fn()
  const guards: FileGuards = {
    hasReadTime: () => false,
    assertNotModifiedSinceRead: () => {},
    recordRead,
    withFileLock: async (_p, fn) => fn()
  }
  const security = {
    enforcePath: vi.fn(async () => {}),
    enforceResource: vi.fn(async () => {}),
    enforceLibrary: vi.fn(async () => {}),
    enforceUrl: vi.fn(async () => {})
  } as unknown as SecurityContext

  const deps: FileToolDeps = {
    port,
    guards,
    resolvePath: (p) => (p.startsWith('/') ? p : `/ws/${p}`),
    security,
    labels: { read: 'Read', write: 'Write', edit: 'Edit' },
    descriptions: { read: 'Read', write: 'Write', edit: 'Edit' },
    ...overrides
  }
  return { deps, port, stat, readTextLines, readFile, readBytes, recordRead }
}

describe('ReadFileTool execution-plane decoders (RT-SUITE-01 .. RT-SUITE-04)', () => {
  it('RT-SUITE-01: prefers decoders.readText without touching port streams or legacy detectors and records read', async () => {
    const readText = vi.fn<NonNullable<ReadDecoders['readText']>>(async () => ({
      content: [{ type: 'text', text: 'File: note.txt (1 lines, 128B)\n\n1│from-execd' }],
      details: { type: 'read', totalLines: 1, fileSize: 128, truncated: false, encoding: 'UTF-8' }
    }))
    const detectText = vi.fn<NonNullable<ReadDecoders['detectText']>>()
    const isBinary = vi.fn<NonNullable<ReadDecoders['isBinary']>>()

    const { deps, readTextLines, readFile, recordRead } = makeBaseDeps({
      decoders: { readText, detectText, isBinary }
    })
    const { read } = createFileToolSuite(deps)

    const res = await executeTool(read, 'tc-1', { path: 'note.txt', offset: 2, limit: 10 })
    expect(resultText(res)).toContain('from-execd')

    expect(readText).toHaveBeenCalledTimes(1)
    expect(readText).toHaveBeenCalledWith(
      '/ws/note.txt',
      'note.txt',
      { path: 'note.txt', offset: 2, limit: 10 },
      128,
      undefined
    )
    expect(readTextLines).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
    expect(detectText).not.toHaveBeenCalled()
    expect(isBinary).not.toHaveBeenCalled()
    expect(recordRead).toHaveBeenCalledWith('/ws/note.txt')
  })

  it('RT-SUITE-02: rejects with Unsupported format + CLI guidance when decoders.readText returns binary and skips recordRead', async () => {
    const readText = vi.fn<NonNullable<ReadDecoders['readText']>>(async () => 'binary')
    const { deps, recordRead } = makeBaseDeps({
      decoders: { readText }
    })
    const { read } = createFileToolSuite(deps)

    const err = await failureText(executeTool(read, 'tc-2', { path: 'mystery.custom' }))
    expect(err).toContain('Unsupported format (.custom): mystery.custom')
    expect(err).toContain('pdftotext')
    expect(err).toContain('python3')
    expect(err).toContain('unzip -l')
    expect(err).toContain('pandoc')
    expect(err).toContain('bash')
    expect(recordRead).not.toHaveBeenCalled()
  })

  it.each(['.pdf', '.docx', '.zip'])(
    'RT-SUITE-03: immediately rejects knownBinaryExtensions (%s) without calling decoders.readText or reading file',
    async (ext) => {
      const readText = vi.fn<NonNullable<ReadDecoders['readText']>>()
      const { deps, readTextLines, readFile, recordRead } = makeBaseDeps({
        decoders: {
          knownBinaryExtensions: new Set(['.pdf', '.docx', '.zip']),
          readText
        }
      })
      const { read } = createFileToolSuite(deps)

      const filePath = `report${ext}`
      const err = await failureText(executeTool(read, `tc-bin-${ext}`, { path: filePath }))
      expect(err).toContain(`Unsupported format (${ext}): ${filePath}`)
      expect(err).toContain('pdftotext')
      expect(err).toContain('bash')
      expect(readText).not.toHaveBeenCalled()
      expect(readTextLines).not.toHaveBeenCalled()
      expect(readFile).not.toHaveBeenCalled()
      expect(recordRead).not.toHaveBeenCalled()
    }
  )

  it('RT-SUITE-04: falls back to decoders.detectText and readTextContent when decoders.readText is absent', async () => {
    // 1. detectText fallback
    const detectText = vi.fn<NonNullable<ReadDecoders['detectText']>>(
      async (): Promise<ReadTextDetection> => ({
        kind: 'text',
        encoding: 'UTF-16LE',
        headerNote: 'UTF-16LE',
        readLines: async function* () {
          yield 'decoded-via-detectText'
        }
      })
    )
    const h1 = makeBaseDeps({ decoders: { detectText } })
    const res1 = await executeTool(createFileToolSuite(h1.deps).read, 'tc-fb1', { path: 'a.txt' })
    expect(resultText(res1)).toContain('decoded-via-detectText')
    expect(resultText(res1)).toContain('UTF-16LE')
    expect(detectText).toHaveBeenCalledTimes(1)
    expect(h1.recordRead).toHaveBeenCalledWith('/ws/a.txt')

    // 2. Pure readTextContent fallback (no decoders at all, e.g. virtual control-plane / extension)
    const h2 = makeBaseDeps({ decoders: undefined })
    const res2 = await executeTool(createFileToolSuite(h2.deps).read, 'tc-fb2', { path: 'b.txt' })
    expect(resultText(res2)).toContain('1│port-line-1')
    expect(resultText(res2)).toContain('2│port-line-2')
    expect(h2.readTextLines).toHaveBeenCalledWith('/ws/b.txt')
    expect(h2.recordRead).toHaveBeenCalledWith('/ws/b.txt')
  })
})

describe('readResourceContent execution-plane routing (RT-RES-01 .. RT-RES-02 + tool-result binary/image)', () => {
  function makeResources(opts: {
    stat: ResourceStat | null
    localPath?: string | null
    lines?: string[]
  }): {
    gateway: ResourceGateway
    readTextLines: Mock
    readBytes: Mock
    resolveLocalPath: Mock
  } {
    const readTextLines = vi.fn(async function* () {
      for (const l of opts.lines ?? ['res-line-1', 'res-line-2']) yield l
    })
    const readBytes = vi.fn(async () =>
      new TextEncoder().encode((opts.lines ?? ['res']).join('\n'))
    )
    const resolveLocalPath = vi.fn(async () => opts.localPath ?? null)
    const gateway: ResourceGateway = {
      parse: parseResourceUri,
      hasKind: () => true,
      describe: vi.fn(async () => null),
      stat: vi.fn(async () => opts.stat),
      readTextLines,
      readBytes,
      write: vi.fn(async () => ({ version: 'v1', note: null })),
      list: vi.fn(async () => []),
      grep: vi.fn(async () => ({ matches: [], truncated: false })),
      move: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      resolveLocalPath
    }
    return { gateway, readTextLines, readBytes, resolveLocalPath }
  }

  function mustParse(uri: string): ParsedResourceUri {
    const parsed = parseResourceUri(uri)
    if (!parsed) throw new Error(`Invalid test URI: ${uri}`)
    return parsed
  }

  it('RT-RES-01: routes shuvix://tool-result/... text through decoders.readText without streaming resource bytes', async () => {
    const uri = 'shuvix://tool-result/sess-1/out.txt'
    const parsed = mustParse(uri)
    const { gateway, readTextLines, readBytes } = makeResources({
      stat: { isDirectory: false, size: 512, version: 'v-512', readonly: false }
    })
    const readText = vi.fn<NonNullable<ReadDecoders['readText']>>(async () => ({
      content: [{ type: 'text', text: `File: ${uri} (2 lines, 512B)\n\n1│exec-r1\n2│exec-r2` }],
      details: { type: 'read', totalLines: 2, fileSize: 512, truncated: false }
    }))
    const recordResourceVersion = vi.fn()
    const { deps, recordRead } = makeBaseDeps({
      resources: gateway,
      recordResourceVersion,
      decoders: { readText }
    })

    const controller = new AbortController()
    const params = { path: uri, offset: 1, limit: 50 }
    const res = await readResourceContent(deps, parsed, params, controller.signal)
    expect(resultText(res)).toContain('exec-r1')
    expect(readText).toHaveBeenCalledWith(uri, uri, params, 512, controller.signal)
    expect(readTextLines).not.toHaveBeenCalled()
    expect(readBytes).not.toHaveBeenCalled()
    expect(recordResourceVersion).toHaveBeenCalledWith(uri, 'v-512')
    expect(recordRead).toHaveBeenCalledWith(uri)
  })

  it('RT-RES-02: keeps non-tool-result resources (e.g. knowledge) on readTextContent without calling decoders.readText', async () => {
    const uri = 'shuvix://knowledge/default/guide.md'
    const parsed = mustParse(uri)
    const { gateway, readTextLines } = makeResources({
      stat: { isDirectory: false, size: 40, version: 'v-kb', readonly: false },
      lines: ['# Guide', 'Hello KB']
    })
    const readText = vi.fn<NonNullable<ReadDecoders['readText']>>()
    const recordResourceVersion = vi.fn()
    const { deps, recordRead } = makeBaseDeps({
      resources: gateway,
      recordResourceVersion,
      decoders: { readText }
    })

    const res = await readResourceContent(deps, parsed, { path: uri })
    expect(resultText(res)).toContain('1│# Guide')
    expect(resultText(res)).toContain('2│Hello KB')
    expect(readText).not.toHaveBeenCalled()
    expect(readTextLines).toHaveBeenCalledTimes(1)
    expect(recordResourceVersion).toHaveBeenCalledWith(uri, 'v-kb')
    expect(recordRead).toHaveBeenCalledWith(uri)
  })

  it('rejects shuvix://tool-result/... binary files (knownBinaryExtensions and readText="binary") with CLI guidance', async () => {
    // 1. knownBinaryExtensions hit (.pdf)
    const pdfUri = 'shuvix://tool-result/sess-1/report.pdf'
    const resPdf = makeResources({
      stat: { isDirectory: false, size: 4096, version: 'v-pdf', readonly: false }
    })
    const readTextSpy = vi.fn<NonNullable<ReadDecoders['readText']>>()
    const hPdf = makeBaseDeps({
      resources: resPdf.gateway,
      decoders: {
        knownBinaryExtensions: new Set(['.pdf', '.zip']),
        readText: readTextSpy
      }
    })
    await expect(
      readResourceContent(hPdf.deps, mustParse(pdfUri), { path: pdfUri })
    ).rejects.toThrow(/Unsupported format \(\.pdf\).*pdftotext.*bash/)
    expect(readTextSpy).not.toHaveBeenCalled()
    expect(resPdf.readTextLines).not.toHaveBeenCalled()
    expect(hPdf.recordRead).not.toHaveBeenCalled()

    // 2. decoders.readText returns 'binary' (e.g. .dat or unknown ext) -> must NOT fall through to readTextContent
    const binUri = 'shuvix://tool-result/sess-1/payload.bin'
    const resBin = makeResources({
      stat: { isDirectory: false, size: 1024, version: 'v-bin', readonly: false }
    })
    const readTextBinary = vi.fn<NonNullable<ReadDecoders['readText']>>(async () => 'binary')
    const recordResourceVersion = vi.fn()
    const hBin = makeBaseDeps({
      resources: resBin.gateway,
      recordResourceVersion,
      decoders: { readText: readTextBinary }
    })
    await expect(
      readResourceContent(hBin.deps, mustParse(binUri), { path: binUri })
    ).rejects.toThrow(/Unsupported format \(\.bin\).*bash/)
    expect(readTextBinary).toHaveBeenCalledTimes(1)
    expect(resBin.readTextLines).not.toHaveBeenCalled()
    expect(recordResourceVersion).not.toHaveBeenCalled()
    expect(hBin.recordRead).not.toHaveBeenCalled()
  })

  it('routes remote shuvix://tool-result/... image directly to decoders.readImage(uri) when resolveLocalPath returns null', async () => {
    const imgUri = 'shuvix://tool-result/sess-1/screenshot.png'
    const parsed = mustParse(imgUri)
    const { gateway, readTextLines, readBytes } = makeResources({
      stat: { isDirectory: false, size: 8192, version: 'v-img', readonly: false },
      localPath: null
    })
    const readImage = vi.fn<NonNullable<ReadDecoders['readImage']>>(async () => ({
      content: [
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        { type: 'text', text: `Image: ${imgUri} (PNG 640×480)` }
      ],
      details: { type: 'read', fileSize: 8192, format: 'PNG', truncated: false }
    }))
    const readText = vi.fn<NonNullable<ReadDecoders['readText']>>()
    const { deps } = makeBaseDeps({
      resources: gateway,
      decoders: {
        imageMimeByExt: { '.png': 'image/png' },
        readImage,
        readText
      }
    })

    const controller = new AbortController()
    const res = await readResourceContent(deps, parsed, { path: imgUri }, controller.signal)
    expect(res.content[0].type).toBe('image')
    expect(readImage).toHaveBeenCalledTimes(1)
    expect(readImage).toHaveBeenCalledWith(imgUri, imgUri, '.png', 8192, controller.signal)
    expect(readText).not.toHaveBeenCalled()
    expect(readTextLines).not.toHaveBeenCalled()
    expect(readBytes).not.toHaveBeenCalled()
  })
})
