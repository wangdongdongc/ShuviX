import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { FileGuards, FileSystemPort } from '../../fileTools/port'
import type { ResourceGateway } from '../../resources'
import type { SecurityContext } from '../../security/types'
import { createFileToolSuite, type FileToolDeps } from '../fileToolSuite'
import {
  executeTool,
  failureText,
  resultText
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

const URI = 'shuvix://knowledge/notes/doc.md'

const h = vi.hoisted(() => ({
  resWrite: vi.fn(async (_u: unknown, _content: string) => ({ version: 'v2' })),
  enforceResource: vi.fn(async () => {}),
  enforcePath: vi.fn(async () => {}),
  refuseWrite: vi.fn((_uri: string): string | null => null),
  resolvePath: vi.fn(() => {
    throw new Error('resolvePath must not be called for resource URIs')
  })
}))

function makeDeps(): FileToolDeps {
  const readSet = new Set<string>()
  const guards: FileGuards = {
    withFileLock: async (_p, fn) => await fn(),
    hasReadTime: (p) => readSet.has(p),
    recordRead: (p) => {
      readSet.add(p)
    },
    assertNotModifiedSinceRead: async () => {}
  }
  const resources: ResourceGateway = {
    parse: (raw) => parseResourceUri(raw),
    hasKind: () => true,
    describe: async (u) => ({
      kind: 'knowledge',
      uri: u.uri,
      target: u.target,
      readonly: false,
      owned: true,
      enabled: true,
      displayLabel: u.uri
    }),
    stat: async () => ({ isDirectory: false, size: 6, version: '1', readonly: false }),
    readTextLines: async function* (): AsyncGenerator<string> {
      yield 'hello'
    },
    readBytes: async () => new TextEncoder().encode('hello'),
    list: async () => [],
    grep: async () => ({ matches: [], truncated: false }),
    write: h.resWrite,
    move: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    refuseUnreadOverwrite: () => false
  }
  const port: FileSystemPort = {
    stat: vi.fn(async () => null),
    readFile: vi.fn(async () => {
      throw new Error('port.readFile must not be called')
    }),
    readTextLines: () => {
      throw new Error('port.readTextLines must not be called')
    },
    readBytes: vi.fn(async () => {
      throw new Error('port.readBytes must not be called')
    }),
    writeFile: vi.fn(async () => {
      throw new Error('port.writeFile must not be called')
    }),
    readdir: vi.fn(async () => [])
  }

  return {
    port,
    guards,
    resolvePath: h.resolvePath,
    resources,
    security: {
      enforceResource: h.enforceResource,
      enforcePath: h.enforcePath
    } as unknown as SecurityContext,
    labels: { read: 'Read', write: 'Write', edit: 'Edit' },
    descriptions: { read: 'read', write: 'write', edit: 'edit' },
    refuseWrite: h.refuseWrite
  }
}

let seq = 0
const run = (
  tool: Parameters<typeof executeTool>[0],
  args: Record<string, unknown>
): ReturnType<typeof executeTool> => executeTool(tool, `frr-${++seq}`, args)

describe('fileToolSuite 资源 URI 的 refuseWrite 门禁', () => {
  beforeEach(() => {
    h.resWrite.mockClear()
    h.enforceResource.mockClear()
    h.enforcePath.mockClear()
    h.resolvePath.mockClear()
    h.refuseWrite.mockReset().mockReturnValue(null)
  })

  it('FRR-1 write 被 refuseWrite 拒绝时不写资源、不问 enforceResource、不解析物理路径', async () => {
    h.refuseWrite.mockReturnValue('SESSION-DOC-REFUSAL-XYZ')
    const suite = createFileToolSuite(makeDeps())
    const text = await failureText(run(suite.write, { path: URI, content: 'new body' }))
    expect(text).toContain('SESSION-DOC-REFUSAL-XYZ')
    expect(h.resWrite).not.toHaveBeenCalled()
    expect(h.enforceResource).not.toHaveBeenCalled()
    expect(h.resolvePath).not.toHaveBeenCalled()
    expect(h.refuseWrite).toHaveBeenCalledWith(URI)
  })

  it('FRR-2 edit 同样被 refuseWrite 拒绝', async () => {
    h.refuseWrite.mockReturnValue('SESSION-DOC-REFUSAL-XYZ')
    const suite = createFileToolSuite(makeDeps())
    const text = await failureText(
      run(suite.edit, { path: URI, oldText: 'hello', newText: 'world' })
    )
    expect(text).toContain('SESSION-DOC-REFUSAL-XYZ')
    expect(h.resWrite).not.toHaveBeenCalled()
    expect(h.enforceResource).not.toHaveBeenCalled()
    expect(h.resolvePath).not.toHaveBeenCalled()
    expect(h.refuseWrite).toHaveBeenCalledWith(URI)
  })

  it('FRR-3 read 不调用 refuseWrite 且正常读出内容', async () => {
    h.refuseWrite.mockReturnValue('SESSION-DOC-REFUSAL-XYZ')
    const suite = createFileToolSuite(makeDeps())
    const res = await run(suite.read, { path: URI })
    expect(res.isError).not.toBe(true)
    expect(resultText(res)).toContain('hello')
    expect(h.refuseWrite).not.toHaveBeenCalled()
  })

  it('FRR-4 refuseWrite 返回 null 时 write 成功调用 resources.write', async () => {
    const suite = createFileToolSuite(makeDeps())
    const res = await run(suite.write, { path: URI, content: 'brand new content' })
    expect(res.isError).not.toBe(true)
    expect(h.resWrite).toHaveBeenCalledTimes(1)
    expect(h.resWrite.mock.calls[0]?.[1]).toBe('brand new content')
    expect(resultText(res)).toContain('Wrote')
  })
})
