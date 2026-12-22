import { describe, it, expect, vi, type Mock } from 'vitest'
import {
  parseResourceUri,
  type ParsedResourceUri,
  type ResourceUriKind
} from '@shuvix/chat-protocol/resourceUri'
import type { FileGuards, FileSystemPort } from '../../fileTools/port'
import type {
  ResourceDirEntry,
  ResourceGateway,
  ResourceSecurityFacts,
  ResourceStat,
  ResourceWriteReceipt
} from '../../resources'
import type {
  AccessMode,
  EnforceOpts,
  ResourceObjectInput,
  SecurityContext
} from '../../security/types'
import { createFileToolSuite, type FileToolDeps, type FileToolSuite } from '../fileToolSuite'
import { executeTool, failureText, resultText } from '../testing/invokeTool'

let callSeq = 0
const run = <TParams>(
  tool: Parameters<typeof executeTool>[0],
  params: TParams
): ReturnType<typeof executeTool> => executeTool(tool, `rc-${++callSeq}`, params)

const fail = <TParams>(tool: Parameters<typeof executeTool>[0], params: TParams): Promise<string> =>
  failureText(run(tool, params))

interface MockRemoteEntry {
  content?: string
  isDirectory?: boolean
  version: string
  readonly?: boolean
  owned?: boolean
  enabled?: boolean
  localPath?: string
}

interface ResourceHarness {
  suite: FileToolSuite
  entries: Map<string, MockRemoteEntry>
  resources: ResourceGateway
  resolvePath: Mock<(raw: string) => string>
  portStat: Mock
  portReadFile: Mock
  portWriteFile: Mock
  enforceResource: Mock<
    (mode: AccessMode, obj: ResourceObjectInput, opts: EnforceOpts) => Promise<void>
  >
  versions: Map<string, string>
  readSet: Set<string>
  nextWriteNote: string | null
  nextWriteVersion: string | null
  moveSpy: Mock
  deleteSpy: Mock
}

interface HarnessOptions {
  entries?: Record<string, MockRemoteEntry>
  supportedKinds?: ResourceUriKind[]
  omitResources?: boolean
  refuseUnreadOverwrite?: boolean
  decoders?: FileToolDeps['decoders']
}

function makeHarness(opts: HarnessOptions = {}): ResourceHarness {
  const entries = new Map<string, MockRemoteEntry>(Object.entries(opts.entries ?? {}))
  const supported = new Set<ResourceUriKind>(opts.supportedKinds ?? ['knowledge', 'artifact'])
  const versions = new Map<string, string>()
  const readSet = new Set<string>()

  const resolvePath = vi.fn((raw: string): string => {
    throw new Error(`resolvePath should not be called for ${raw}`)
  })
  const portStat = vi.fn(() => {
    throw new Error('port.stat should not be called')
  })
  const portReadFile = vi.fn(() => {
    throw new Error('port.readFile should not be called')
  })
  const portWriteFile = vi.fn(() => {
    throw new Error('port.writeFile should not be called')
  })

  const port: FileSystemPort = {
    stat: portStat,
    readFile: portReadFile,
    readTextLines: () => {
      throw new Error('port.readTextLines should not be called')
    },
    readBytes: () => {
      throw new Error('port.readBytes should not be called')
    },
    writeFile: portWriteFile,
    readdir: () => {
      throw new Error('port.readdir should not be called')
    },
    rename: () => {
      throw new Error('port.rename should not be called')
    },
    remove: () => {
      throw new Error('port.remove should not be called')
    }
  }

  const enforceResource = vi.fn(
    async (_mode: AccessMode, _obj: ResourceObjectInput, _opts: EnforceOpts): Promise<void> => {}
  )

  const security = {
    enforcePath: vi.fn(async () => {
      throw new Error('enforcePath should not be called for resource URI')
    }),
    enforceResource
  } as unknown as SecurityContext

  const guards: FileGuards = {
    withFileLock: async (_p, fn) => await fn(),
    hasReadTime: (p) => readSet.has(p),
    recordRead: (p) => {
      readSet.add(p)
    },
    assertNotModifiedSinceRead: async (p) => {
      const recorded = versions.get(p)
      const current = entries.get(p)?.version
      if (recorded !== undefined && current !== undefined && recorded !== current) {
        throw new Error(`File ${p} has been modified since it was last read (version mismatch)`)
      }
    }
  }

  const harnessState = {
    nextWriteNote: null as string | null,
    nextWriteVersion: null as string | null,
    versionCounter: 10
  }

  const isDir = (uri: string): boolean => {
    const e = entries.get(uri)
    if (e?.isDirectory) return true
    const prefix = `${uri}/`
    return [...entries.keys()].some((k) => k.startsWith(prefix))
  }

  const childrenOf = (uri: string): ResourceDirEntry[] => {
    const prefix = `${uri}/`
    const map = new Map<string, boolean>()
    for (const [k, v] of entries) {
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash === -1) {
        map.set(rest, !!v.isDirectory)
      } else {
        map.set(rest.slice(0, slash), true)
      }
    }
    return [...map.entries()].map(([name, isDirectory]) => ({ name, isDirectory }))
  }

  const moveSpy = vi.fn(async (from: ParsedResourceUri, to: ParsedResourceUri): Promise<void> => {
    const entry = entries.get(from.uri)
    if (entry && !entry.isDirectory) {
      entries.delete(from.uri)
      entries.set(to.uri, { ...entry })
      return
    }
    const prefix = `${from.uri}/`
    for (const [k, v] of [...entries]) {
      if (k === from.uri) {
        entries.delete(k)
        entries.set(to.uri, v)
      } else if (k.startsWith(prefix)) {
        entries.delete(k)
        entries.set(`${to.uri}/${k.slice(prefix.length)}`, v)
      }
    }
  })

  const deleteSpy = vi.fn(async (parsed: ParsedResourceUri): Promise<void> => {
    entries.delete(parsed.uri)
  })

  const encoder = new TextEncoder()

  const resources: ResourceGateway = {
    parse: (raw) => parseResourceUri(raw),
    hasKind: (kind) => supported.has(kind),
    describe: async (parsed): Promise<ResourceSecurityFacts | null> => {
      const e = entries.get(parsed.uri)
      return {
        kind: parsed.kind,
        uri: parsed.uri,
        target: parsed.target,
        relPath: parsed.relPath,
        readonly: e?.readonly ?? false,
        owned: e?.owned ?? true,
        enabled: e?.enabled ?? true,
        displayLabel: parsed.uri
      }
    },
    stat: async (parsed): Promise<ResourceStat | null> => {
      const e = entries.get(parsed.uri)
      if (e) {
        return {
          isDirectory: !!e.isDirectory,
          size: e.content ? encoder.encode(e.content).byteLength : 0,
          version: e.version,
          readonly: !!e.readonly
        }
      }
      if (isDir(parsed.uri)) {
        return { isDirectory: true, size: 0, version: 'dir', readonly: false }
      }
      return null
    },
    async *readTextLines(parsed) {
      const e = entries.get(parsed.uri)
      if (!e || e.content === undefined) throw new Error(`Resource not found: ${parsed.uri}`)
      for (const line of e.content.split('\n')) yield line
    },
    readBytes: async (parsed) => {
      const e = entries.get(parsed.uri)
      if (!e || e.content === undefined) throw new Error(`Resource not found: ${parsed.uri}`)
      return encoder.encode(e.content)
    },
    resolveLocalPath: async (parsed) => entries.get(parsed.uri)?.localPath ?? null,
    list: async (parsed) => childrenOf(parsed.uri),
    grep: async () => ({ matches: [], truncated: false }),
    write: async (parsed, content): Promise<ResourceWriteReceipt> => {
      const version = harnessState.nextWriteVersion ?? `v-${++harnessState.versionCounter}`
      harnessState.nextWriteVersion = null
      const note = harnessState.nextWriteNote
      harnessState.nextWriteNote = null
      const prev = entries.get(parsed.uri)
      entries.set(parsed.uri, {
        ...prev,
        content,
        isDirectory: false,
        version
      })
      return { version, note }
    },
    move: moveSpy,
    delete: deleteSpy,
    refuseUnreadOverwrite: () => !!opts.refuseUnreadOverwrite
  }

  const deps: FileToolDeps = {
    port,
    resolvePath,
    guards,
    security,
    labels: { read: 'Read', write: 'Write', edit: 'Edit', move: 'Move', delete: 'Delete' },
    descriptions: {
      read: 'read',
      write: 'write',
      edit: 'edit',
      move: 'move',
      delete: 'delete'
    },
    ...(opts.omitResources ? {} : { resources }),
    recordResourceVersion: (uri, version) => {
      versions.set(uri, version)
    },
    decoders: opts.decoders
  }

  const suite = createFileToolSuite(deps)

  return {
    suite,
    entries,
    resources,
    resolvePath,
    portStat,
    portReadFile,
    portWriteFile,
    enforceResource,
    versions,
    readSet,
    get nextWriteNote() {
      return harnessState.nextWriteNote
    },
    set nextWriteNote(v: string | null) {
      harnessState.nextWriteNote = v
    },
    get nextWriteVersion() {
      return harnessState.nextWriteVersion
    },
    set nextWriteVersion(v: string | null) {
      harnessState.nextWriteVersion = v
    },
    moveSpy,
    deleteSpy
  }
}

describe('resourceFileTools', () => {
  describe('T-01: 先于 resolvePath 拦截', () => {
    it('read / write / edit / move / delete 对 shuvix:// 均走 deps.resources，resolvePath 与 port 零调用', async () => {
      const uri = 'shuvix://knowledge/team/doc.md'
      const movedUri = 'shuvix://knowledge/team/doc-renamed.md'
      const h = makeHarness({
        entries: {
          [uri]: { content: 'hello world\nsecond line', version: 'etag-1' }
        }
      })

      // read
      const readRes = await run(h.suite.read, { path: uri })
      expect(readRes.isError).toBeUndefined()
      expect(resultText(readRes)).toContain('hello world')

      // edit
      const editRes = await run(h.suite.edit, {
        path: uri,
        oldText: 'hello world',
        newText: 'hello shuvix'
      })
      expect(editRes.isError).toBeUndefined()
      expect(resultText(editRes)).toContain(uri)

      // write
      const writeRes = await run(h.suite.write, {
        path: uri,
        content: 'rewritten content'
      })
      expect(writeRes.isError).toBeUndefined()
      expect(resultText(writeRes)).toContain(uri)

      // move
      const moveRes = await run(h.suite.move, { from: uri, to: movedUri })
      expect(moveRes.isError).toBeUndefined()
      expect(resultText(moveRes)).toContain(movedUri)

      // delete
      const delRes = await run(h.suite.delete, { path: movedUri })
      expect(delRes.isError).toBeUndefined()
      expect(resultText(delRes)).toContain(movedUri)

      expect(h.resolvePath).not.toHaveBeenCalled()
      expect(h.portStat).not.toHaveBeenCalled()
      expect(h.portReadFile).not.toHaveBeenCalled()
      expect(h.portWriteFile).not.toHaveBeenCalled()
    })
  })

  describe('T-02: 未知 / 非法 shuvix:// 绝不回落本地路径', () => {
    const badUris = [
      'shuvix://unknown/foo',
      'shuvix://knowledge/team/../secret.md',
      'shuvix://bot/helper' // 未在 supportedKinds 中注册
    ]

    it.each(badUris)('5 个工具对 %s 均报错且 resolvePath 零调用', async (bad) => {
      const h = makeHarness({ supportedKinds: ['knowledge'] })

      expect(await fail(h.suite.read, { path: bad })).toBeTruthy()
      expect(await fail(h.suite.write, { path: bad, content: 'x' })).toBeTruthy()
      expect(await fail(h.suite.edit, { path: bad, oldText: 'a', newText: 'b' })).toBeTruthy()
      expect(
        await fail(h.suite.move, { from: bad, to: 'shuvix://knowledge/team/b.md' })
      ).toBeTruthy()
      expect(await fail(h.suite.delete, { path: bad })).toBeTruthy()

      expect(h.resolvePath).not.toHaveBeenCalled()
    })

    it('deps.resources === undefined 时 5 个工具均报错且 resolvePath 零调用', async () => {
      const h = makeHarness({ omitResources: true })
      const uri = 'shuvix://knowledge/team/doc.md'

      expect(await fail(h.suite.read, { path: uri })).toMatch(/not supported/i)
      expect(await fail(h.suite.write, { path: uri, content: 'x' })).toMatch(/not supported/i)
      expect(await fail(h.suite.edit, { path: uri, oldText: 'a', newText: 'b' })).toMatch(
        /not supported/i
      )
      expect(await fail(h.suite.move, { from: uri, to: 'shuvix://knowledge/team/b.md' })).toMatch(
        /not supported/i
      )
      expect(await fail(h.suite.delete, { path: uri })).toMatch(/not supported/i)

      expect(h.resolvePath).not.toHaveBeenCalled()
    })
  })

  describe('T-03: 只读资源拒绝修改且不弹询问卡', () => {
    it('readonly: true 时 write / edit / delete / move 在 enforceResource 之前拒绝', async () => {
      const uri = 'shuvix://knowledge/shuvix/manual.md'
      const h = makeHarness({
        entries: {
          [uri]: { content: 'read-only manual', version: 'v1', readonly: true }
        }
      })

      // 先读一遍，避免 edit 撞「未读」
      await run(h.suite.read, { path: uri })
      h.enforceResource.mockClear()

      expect(await fail(h.suite.write, { path: uri, content: 'hack' })).toMatch(/read-only/i)
      expect(
        await fail(h.suite.edit, {
          path: uri,
          oldText: 'read-only',
          newText: 'mutable'
        })
      ).toMatch(/read-only/i)
      expect(await fail(h.suite.delete, { path: uri })).toMatch(/read-only/i)
      expect(
        await fail(h.suite.move, {
          from: uri,
          to: 'shuvix://knowledge/shuvix/manual2.md'
        })
      ).toMatch(/read-only/i)

      expect(h.enforceResource).not.toHaveBeenCalled()
    })
  })

  describe('T-04: move 跨空间与跨 kind 拒绝', () => {
    it('本地 ↔ shuvix:// 与 knowledge → artifact 均拒绝且 move / enforceResource 零调用', async () => {
      const kUri = 'shuvix://knowledge/team/a.md'
      const aUri = 'shuvix://artifact/a.md'
      const h = makeHarness({
        entries: {
          [kUri]: { content: 'alpha', version: 'v1' }
        }
      })

      expect(await fail(h.suite.move, { from: kUri, to: '/tmp/local.md' })).toBeTruthy()
      expect(await fail(h.suite.move, { from: '/tmp/local.md', to: kUri })).toBeTruthy()
      expect(await fail(h.suite.move, { from: kUri, to: aUri })).toBeTruthy()

      expect(h.moveSpy).not.toHaveBeenCalled()
      expect(h.enforceResource).not.toHaveBeenCalled()
    })
  })

  describe('T-05: 远端资源 ETag 版本戳、陈旧检测、diff 预览与回执 note', () => {
    it('完整链路：read 记录 etag-1 → 远端变 etag-2 报陈旧 → 重读 → edit 询问卡带 shuvix:// diff → 写后刷新 etag-3 并追加 note → 第二次 edit 不误报陈旧', async () => {
      const uri = 'shuvix://knowledge/team/spec.md'
      const h = makeHarness({
        entries: {
          [uri]: { content: 'line 1\nline 2\nline 3', version: 'etag-1' }
        }
      })

      // 1. 首次读取记录 etag-1
      await run(h.suite.read, { path: uri })
      expect(h.versions.get(uri)).toBe('etag-1')

      // 2. 远端更新版本为 etag-2
      h.entries.set(uri, { content: 'line 1\nline 2 remote\nline 3', version: 'etag-2' })

      // 3. edit / write 均应检测到陈旧
      expect(
        await fail(h.suite.edit, {
          path: uri,
          oldText: 'line 1',
          newText: 'line ONE'
        })
      ).toMatch(/modified/i)
      expect(await fail(h.suite.write, { path: uri, content: 'overwrite' })).toMatch(/modified/i)

      // 4. 重读刷新版本为 etag-2
      await run(h.suite.read, { path: uri })
      expect(h.versions.get(uri)).toBe('etag-2')

      // 5. 再次 edit，验证 enforceResource 收到 diff 预览（path 为 shuvix://）及回执 note 与 etag-3
      h.enforceResource.mockClear()
      h.nextWriteVersion = 'etag-3'
      h.nextWriteNote = 'OKF validation passed with 0 warnings'

      const edit1 = await run(h.suite.edit, {
        path: uri,
        oldText: 'line 2 remote',
        newText: 'line 2 updated'
      })
      expect(edit1.isError).toBeUndefined()

      expect(h.enforceResource).toHaveBeenCalledTimes(1)
      const [, , enforceOpts] = h.enforceResource.mock.calls[0]
      expect(enforceOpts.preview).toMatchObject({
        kind: 'diff',
        path: uri
      })
      expect((enforceOpts.preview as { diff: string }).diff).toContain('-2 line 2 remote')
      expect((enforceOpts.preview as { diff: string }).diff).toContain('+2 line 2 updated')
      expect(resultText(edit1)).toContain('OKF validation passed with 0 warnings')
      expect(h.versions.get(uri)).toBe('etag-3')

      // 6. 紧接着第二次 edit 不误报陈旧
      const edit2 = await run(h.suite.edit, {
        path: uri,
        oldText: 'line 3',
        newText: 'line 3 final'
      })
      expect(edit2.isError).toBeUndefined()
      expect(resultText(edit2)).toContain(uri)
      expect(h.entries.get(uri)?.content).toBe('line 1\nline 2 updated\nline 3 final')
    })
  })

  describe('T-06: write refuseUnreadOverwrite 与 edit 不存在资源', () => {
    it('refuseUnreadOverwrite 开启时未读覆盖已有报错、新建允许；edit 不存在资源报错', async () => {
      const existing = 'shuvix://knowledge/team/existing.md'
      const fresh = 'shuvix://knowledge/team/new.md'
      const missing = 'shuvix://knowledge/team/missing.md'

      const h = makeHarness({
        entries: {
          [existing]: { content: 'original', version: 'v1' }
        },
        refuseUnreadOverwrite: true
      })

      // 未读覆盖已有 → 拒
      expect(await fail(h.suite.write, { path: existing, content: 'blind' })).toMatch(/read/i)

      // 新建文件 → 允许
      const created = await run(h.suite.write, { path: fresh, content: 'brand new' })
      expect(created.isError).toBeUndefined()
      expect(resultText(created)).toContain(fresh)
      expect(h.entries.get(fresh)?.content).toBe('brand new')

      // edit 不存在资源 → 报错
      expect(await fail(h.suite.edit, { path: missing, oldText: 'a', newText: 'b' })).toBeTruthy()
    })
  })

  describe('T-07: move 合法性校验与已读状态继承', () => {
    it('拒绝同 URI、源不存在、目标已存在、目录移入自身', async () => {
      const a = 'shuvix://knowledge/team/a.md'
      const b = 'shuvix://knowledge/team/b.md'
      const dir = 'shuvix://knowledge/team/folder'
      const h = makeHarness({
        entries: {
          [a]: { content: 'a', version: 'v1' },
          [b]: { content: 'b', version: 'v1' },
          [`${dir}/child.md`]: { content: 'c', version: 'v1' }
        }
      })

      expect(await fail(h.suite.move, { from: a, to: a })).toMatch(/same path/i)
      expect(await fail(h.suite.move, { from: 'shuvix://knowledge/team/none.md', to: b })).toMatch(
        /does not exist/i
      )
      expect(await fail(h.suite.move, { from: a, to: b })).toMatch(/already exists/i)
      expect(await fail(h.suite.move, { from: dir, to: `${dir}/sub/folder` })).toMatch(
        /cannot be moved into itself/i
      )
    })

    it('已读文件 move 后新 URI 继承已读状态与版本戳，可直接 edit', async () => {
      const src = 'shuvix://knowledge/team/src.md'
      const dst = 'shuvix://knowledge/team/dst.md'
      const h = makeHarness({
        entries: {
          [src]: { content: 'old body', version: 'etag-src' }
        }
      })

      await run(h.suite.read, { path: src })
      const moved = await run(h.suite.move, { from: src, to: dst })
      expect(moved.isError).toBeUndefined()

      expect(h.readSet.has(dst)).toBe(true)
      expect(h.versions.get(dst)).toBe('etag-src')

      // 紧接着直接 edit 新 URI 不应报「先读」
      const edited = await run(h.suite.edit, {
        path: dst,
        oldText: 'old body',
        newText: 'new body'
      })
      expect(edited.isError).toBeUndefined()
      expect(resultText(edited)).toContain(dst)
      expect(h.entries.get(dst)?.content).toBe('new body')
    })
  })

  describe('T-08: delete 合法性校验与删除文件/空目录回执', () => {
    it('拒绝不存在、非空目录、读后被篡改的文件', async () => {
      const dir = 'shuvix://knowledge/team/nonempty'
      const file = 'shuvix://knowledge/team/watched.md'
      const h = makeHarness({
        entries: {
          [`${dir}/item.md`]: { content: 'x', version: 'v1' },
          [file]: { content: 'v1', version: 'etag-1' }
        }
      })

      expect(await fail(h.suite.delete, { path: 'shuvix://knowledge/team/ghost.md' })).toMatch(
        /does not exist/i
      )

      expect(await fail(h.suite.delete, { path: dir })).toMatch(/directory/i)

      // 读后篡改
      await run(h.suite.read, { path: file })
      h.entries.set(file, { content: 'v2', version: 'etag-2' })
      expect(await fail(h.suite.delete, { path: file })).toMatch(/modified/i)
    })

    it('正常删除文件与空目录并返回对应回执', async () => {
      const file = 'shuvix://knowledge/team/trash.md'
      const emptyDir = 'shuvix://knowledge/team/emptydir'
      const h = makeHarness({
        entries: {
          [file]: { content: 'bye', version: 'v1' },
          [emptyDir]: { isDirectory: true, version: 'v1' }
        }
      })

      const delFile = await run(h.suite.delete, { path: file })
      expect(delFile.isError).toBeUndefined()
      expect(resultText(delFile)).toContain(`Deleted ${file}`)
      expect(h.entries.has(file)).toBe(false)

      const delDir = await run(h.suite.delete, { path: emptyDir })
      expect(delDir.isError).toBeUndefined()
      expect(resultText(delDir)).toContain(emptyDir)
      expect(resultText(delDir)).toMatch(/empty directory/i)
      expect(h.entries.has(emptyDir)).toBe(false)
    })
  })

  describe('T-09: 目录读取与富文档本地路径解码不泄路径', () => {
    it('目录读取列出子条目且不泄露物理路径', async () => {
      const dir = 'shuvix://knowledge/team/docs'
      const h = makeHarness({
        entries: {
          [`${dir}/intro.md`]: { content: '# Intro', version: 'v1' },
          [`${dir}/sub/api.md`]: { content: '# API', version: 'v1' }
        }
      })

      const res = await run(h.suite.read, { path: dir })
      expect(res.isError).toBeUndefined()
      const text = resultText(res)
      expect(text).toContain('intro.md')
      expect(text).toContain('sub/')
      expect(text).not.toMatch(/\/Users\/|\.shuvix/)
    })

    it('图片资源复用 decoders.readImage 时 displayPath 保持为 shuvix:// URI', async () => {
      const uri = 'shuvix://artifact/chart.png'
      const readImage = vi.fn(async (_localPath: string, displayPath: string) => ({
        content: [{ type: 'text' as const, text: `Image loaded: ${displayPath}` }],
        details: {
          type: 'read' as const,
          path: displayPath,
          totalLines: 0,
          shownLines: 0,
          truncated: false
        }
      }))

      const h = makeHarness({
        entries: {
          [uri]: {
            content: 'PNG',
            version: 'v1',
            localPath: '/Users/alice/.shuvix/artifacts/s1/chart.png'
          }
        },
        decoders: {
          imageMimeByExt: { '.png': 'image/png' },
          readImage
        }
      })

      const res = await run(h.suite.read, { path: uri })
      expect(res.isError).toBeUndefined()
      expect(readImage).toHaveBeenCalledTimes(1)
      expect(readImage).toHaveBeenCalledWith(
        '/Users/alice/.shuvix/artifacts/s1/chart.png',
        uri,
        '.png',
        expect.any(Number)
      )
      expect(resultText(res)).toContain(uri)
      expect(resultText(res)).not.toContain('/Users/alice')
    })
  })
})
