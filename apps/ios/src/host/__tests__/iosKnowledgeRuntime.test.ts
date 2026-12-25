/**
 * `IosKnowledgeRuntime` 适配层单测：真实 `KnowledgeCore` / `KnowledgeAgentManager` / `KnowledgeTool`，
 * 宿主 `ExecClient` 用有状态内存 fake（同时支撑 FileSystemPort 与 isomorphic-git 文件读写）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EphemeralSessionStore,
  ephemeralStorageView,
  prepareNewSession,
  type Session
} from '@shuvix/app-storage'
import type { KnowledgeLibrarianBinding } from '@shuvix/chat-protocol/knowledge'
import { knowledgeResourceUri } from '@shuvix/chat-protocol/resourceUri'
import { type ExecClient } from '@shuvix/exec-client'
import { buildConceptText, type DurableSession } from '@shuvix/agent-runtime'
import type { KnowledgeAdminJob, KnowledgeToolParams } from '@shuvix/agent-runtime'
import {
  invokeTool,
  resultText,
  type InvokableTool
} from '@shuvix/agent-runtime/tools/testing/invokeTool'
import { IosKnowledgeRuntime, type IosKnowledgeRuntimeDeps } from '../iosKnowledgeRuntime'
import { builtinManualRawFiles } from '../iosBuiltinRegistries'

const norm = (p: string): string => {
  const s = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  return s.length > 1 ? s.replace(/\/+$/, '') : s
}
const enoent = (p: string): Error =>
  Object.assign(new Error(`ENOENT: no such file or directory, ${p}`), { code: 'ENOENT' })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function okfText(title: string, body = 'body', description = `about ${title}`): string {
  return buildConceptText({ type: 'Memory', title, description, status: 'stable' }, body)
}

async function flushMicrotasks(n = 30): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

async function flushUntil(cond: () => boolean, max = 5000): Promise<void> {
  for (let i = 0; i < max && !cond(); i++) await Promise.resolve()
}

function fakeDurable(id: string, submitUser: ReturnType<typeof vi.fn>): DurableSession {
  return {
    closed: false,
    sessionId: id,
    currentConversation: async () => ({ id: 1, entries: async () => ({ items: [] }) }),
    agentIdentity: () => ({
      profileName: 'knowledge-writer',
      getModelConfig: () => ({ model: 'test-model' })
    }),
    submitUser
  } as unknown as DurableSession
}

function makeFakeExec() {
  const files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
  const dirs = new Set<string>(['/'])
  let clock = 1000
  const hooks: {
    beforeWrite?: (path: string) => Promise<void> | void
    beforeReaddir?: (path: string) => Promise<void> | void
    failWriteOnce?: (path: string) => Error | null
    listFilesTruncated?: boolean
  } = {}

  const parentDirs = (p: string): string[] => {
    const out: string[] = []
    let cur = p.slice(0, p.lastIndexOf('/')) || '/'
    while (cur && cur !== '/') {
      out.unshift(cur)
      cur = cur.slice(0, cur.lastIndexOf('/')) || '/'
    }
    return out
  }
  const existsDir = (p: string): boolean =>
    dirs.has(p) || p === '/' || [...files.keys(), ...dirs].some((k) => k.startsWith(`${p}/`))

  const putFile = (path: string, content: string | Uint8Array): void => {
    const p = norm(path)
    for (const d of parentDirs(p)) dirs.add(d)
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content.slice()
    files.set(p, { bytes, mtimeMs: ++clock })
  }
  const textOf = (path: string): string | undefined => {
    const f = files.get(norm(path))
    return f ? new TextDecoder().decode(f.bytes) : undefined
  }
  const stat = vi.fn(async (path: string, _follow = true) => {
    const p = norm(path)
    const f = files.get(p)
    if (f)
      return {
        exists: true,
        is_file: true,
        is_dir: false,
        is_symlink: false,
        size: f.bytes.byteLength,
        mtime_ms: f.mtimeMs
      }
    if (existsDir(p))
      return { exists: true, is_file: false, is_dir: true, is_symlink: false, size: 0, mtime_ms: 1 }
    return { exists: false, is_file: false, is_dir: false, is_symlink: false }
  })
  const readBytes = vi.fn(async (path: string, offset = 0, length?: number) => {
    const f = files.get(norm(path))
    if (!f) throw enoent(path)
    const start = Math.max(0, offset)
    const end =
      length === undefined ? f.bytes.byteLength : Math.min(f.bytes.byteLength, start + length)
    const data = f.bytes.slice(start, end)
    return {
      data,
      eof: end >= f.bytes.byteLength,
      bytes_read: data.byteLength,
      total_size: f.bytes.byteLength
    }
  })
  const readStream = vi.fn((path: string, opts?: { offset?: number; signal?: AbortSignal }) => {
    return (async function* () {
      const f = files.get(norm(path))
      if (!f) throw enoent(path)
      const off = opts?.offset ?? 0
      for (let i = off; i < f.bytes.byteLength; i += 4096) {
        if (opts?.signal?.aborted) return
        yield f.bytes.slice(i, Math.min(f.bytes.byteLength, i + 4096))
      }
    })()
  })
  const writeBytes = vi.fn(
    async (path: string, bytes: Uint8Array, opts?: { createDirs?: boolean; atomic?: boolean }) => {
      await hooks.beforeWrite?.(path)
      const fail = hooks.failWriteOnce?.(path)
      if (fail) throw fail
      putFile(path, bytes)
      return { bytes_written: bytes.byteLength, mtime_ms: files.get(norm(path))!.mtimeMs }
    }
  )
  const readdir = vi.fn(async (path: string) => {
    const p = norm(path)
    await hooks.beforeReaddir?.(p)
    if (!existsDir(p)) throw enoent(p)
    const prefix = p === '/' ? '/' : `${p}/`
    const names = new Map<string, boolean>()
    for (const d of dirs) {
      if (!d.startsWith(prefix) || d === p) continue
      const rest = d.slice(prefix.length)
      const seg = rest.split('/')[0]
      if (seg) names.set(seg, true)
    }
    for (const f of files.keys()) {
      if (!f.startsWith(prefix)) continue
      const rest = f.slice(prefix.length)
      const [seg, ...more] = rest.split('/')
      if (seg) names.set(seg, more.length > 0 ? true : (names.get(seg) ?? false))
    }
    return [...names.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, is_dir]) => ({ name, is_dir, is_file: !is_dir, is_symlink: false }))
  })
  const remove = vi.fn(async (path: string) => {
    const p = norm(path)
    let hit = files.delete(p)
    const prefix = `${p}/`
    for (const k of [...files.keys()])
      if (k.startsWith(prefix)) {
        files.delete(k)
        hit = true
      }
    for (const d of [...dirs])
      if (d === p || d.startsWith(prefix)) {
        dirs.delete(d)
        hit = true
      }
    if (!hit) throw enoent(path)
  })
  const rename = vi.fn(async (from: string, to: string) => {
    const a = norm(from)
    const b = norm(to)
    const movedFiles = [...files.entries()].filter(([k]) => k === a || k.startsWith(`${a}/`))
    if (movedFiles.length === 0 && !existsDir(a)) throw enoent(from)
    for (const [k] of movedFiles) files.delete(k)
    const oldDirs = [...dirs].filter((d) => d === a || d.startsWith(`${a}/`))
    for (const d of oldDirs) dirs.delete(d)
    for (const [k, v] of movedFiles) putFile(b + k.slice(a.length), v.bytes)
    for (const d of oldDirs) dirs.add(b + d.slice(a.length))
    for (const d of parentDirs(b)) dirs.add(d)
  })
  const listFiles = vi.fn(
    async (params: {
      cwd: string
      globs?: string[]
      exclude_globs?: string[]
      include_hidden?: boolean
      limit?: number
    }) => {
      const cwd = norm(params.cwd)
      const prefix = `${cwd}/`
      let rels = [...files.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
      if (params.include_hidden === false)
        rels = rels.filter((r) => !r.split('/').some((s) => s.startsWith('.')))
      for (const pat of params.exclude_globs ?? []) {
        const base = pat.replace(/\/\*\*$/, '')
        rels = rels.filter((r) => r !== base && !r.startsWith(`${base}/`))
      }
      if (params.globs?.length) {
        rels = rels.filter((r) =>
          params.globs!.some((g) =>
            new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(r)
          )
        )
      }
      rels.sort()
      let truncated = hooks.listFilesTruncated ?? false
      if (params.limit !== undefined && rels.length > params.limit) {
        rels = rels.slice(0, params.limit)
        truncated = true
      }
      return { files: rels.map((path) => ({ path, mtime_ms: 1 })), truncated }
    }
  )
  const realpath = vi.fn(async (path: string, _loose?: boolean) => norm(path))
  const grep = vi.fn(async () => ({ matches: [] }))
  const readLink = vi.fn(async () => ({ is_symlink: false }))
  const execSpawn = vi.fn(async () => {
    throw Object.assign(new Error('UNSUPPORTED'), { code: 'UNSUPPORTED' })
  })
  const client = {
    stat,
    readBytes,
    readStream,
    writeBytes,
    readdir,
    remove,
    rename,
    listFiles,
    realpath,
    grep,
    readLink,
    execSpawn
  } as unknown as ExecClient
  return {
    client,
    files,
    dirs,
    hooks,
    putFile,
    textOf,
    stat,
    readBytes,
    readStream,
    writeBytes,
    readdir,
    remove,
    rename,
    listFiles,
    realpath
  }
}
type ProjectLite = { id: string; name: string }

function makeJob(opts: {
  bundle?: string
  dir: string
  baseAlias?: string
  label?: string
  folderDescriptions?: boolean
  finish?: KnowledgeAdminJob['finish']
  prepare?: () => Promise<string>
}): KnowledgeAdminJob {
  const baseAlias = opts.baseAlias ?? 'notes'
  const label = opts.label ?? `knowledge base "${baseAlias}"`
  const bundle = opts.bundle ?? 'knowledge/notes'
  return {
    kind: 'submit',
    submission: {
      base: baseAlias,
      label,
      bundleDir: opts.dir,
      content: 'remember this',
      submittedBy: 'shuvix-work/test'
    },
    target: {
      bundle,
      dir: opts.dir,
      label,
      ...(opts.folderDescriptions ? { folderDescriptions: true } : {})
    },
    baseAlias,
    prepare: opts.prepare ?? (async () => `prompt for ${baseAlias}`),
    finish: opts.finish ?? (async () => ({}))
  }
}

function makeRig(overrides: Partial<IosKnowledgeRuntimeDeps> = {}) {
  const hostBaseAbs = '/native/Documents/shuvix'
  const fake = makeFakeExec()
  const ephemeral = new EphemeralSessionStore<Session>()
  const sessions = new Map<string, Session>()
  const projects = new Map<string, ProjectLite>()
  const botNames = new Map<string, string>()
  const log = vi.fn()
  const emitAppEvent = vi.fn()
  const getClient = vi.fn(async () => fake.client)
  const closeSession = vi.fn(async () => undefined)
  const deleteAclCache = vi.fn(async () => undefined)
  const signalsReady = vi.fn(async () => undefined)
  const enforceProjectBaseAcl = vi.fn<IosKnowledgeRuntimeDeps['enforceProjectBaseAcl']>(
    async () => undefined
  )
  const sessionAgentIdentity = vi.fn<IosKnowledgeRuntimeDeps['sessionAgentIdentity']>(
    () => undefined
  )
  const openDurableSession = vi.fn<IosKnowledgeRuntimeDeps['openDurableSession']>(async (id) =>
    fakeDurable(
      id,
      vi.fn(async () => ({ error: 'default stop' }))
    )
  )
  let lang = 'en'
  const t = vi.fn((key: string, _vars?: Record<string, unknown>) => {
    if (key === 'knowledge.librarianTitle') return 'Knowledge Librarian'
    if (key === 'knowledge.builtinBaseName') return 'ShuviX'
    return key
  })

  const seedRow = (
    id: string,
    settings: Session['settings'] = {},
    extra: Partial<Session> = {}
  ): Session => {
    const row = prepareNewSession({
      id,
      title: extra.title ?? id,
      defaultTitle: id,
      projectId: extra.projectId ?? null,
      parentId: extra.parentId ?? null,
      now: Date.now(),
      settings
    })
    sessions.set(id, row)
    return row
  }

  const deps: IosKnowledgeRuntimeDeps = {
    hostBaseAbs,
    getClient,
    ephemeral,
    getSessionRow: (id) => sessions.get(id) ?? ephemeral.rows.get(id),
    openDurableSession,
    sessionAgentIdentity,
    closeSession,
    signalsReady,
    isInFront: () => false,
    projectById: (id) => projects.get(id),
    activeProjects: () => [...projects.values()].map((p) => ({ id: p.id, name: p.name })),
    activeProjectIdForSession: (id) => sessions.get(id)?.projectId ?? null,
    botKeyOfSession: (id) => sessions.get(id)?.settings.bot ?? null,
    botDisplayNameOf: (key) => botNames.get(key),
    emitAppEvent,
    t,
    language: () => lang,
    enforceProjectBaseAcl,
    deleteAclCache,
    log,
    ...overrides
  }
  const rt = new IosKnowledgeRuntime(deps)
  runtimes.push(rt)
  return {
    rt,
    deps,
    fake,
    ephemeral,
    sessions,
    projects,
    botNames,
    log,
    emitAppEvent,
    getClient,
    closeSession,
    deleteAclCache,
    signalsReady,
    enforceProjectBaseAcl,
    sessionAgentIdentity,
    openDurableSession,
    t,
    setLanguage: (l: string) => {
      lang = l
    },
    seedRow,
    hostBaseAbs,
    userRoot: `${hostBaseAbs}/knowledge`,
    shuvixRoot: `${hostBaseAbs}/knowledge-shuvix`,
    builtinRoot: `${hostBaseAbs}/.shuvix-knowledge-builtin`
  }
}

const runtimes: IosKnowledgeRuntime[] = []
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.manager.dispose()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function callKnowledge(
  rig: ReturnType<typeof makeRig>,
  sessionId: string,
  args: KnowledgeToolParams,
  opts: { conversationId?: number; callId?: string } = {}
) {
  const tool = rig.rt.knowledgeToolRegistration(sessionId)
  const out = await invokeTool(tool as unknown as InvokableTool, args as never, opts)
  return { result: out.result, text: resultText(out.result), isError: out.result.isError === true }
}
describe('IosKnowledgeRuntime · core fs / init / 快照', () => {
  it('IKR-01 构造函数同步不触 getClient；fs 端口懒走 host ExecClient 且三根正确', async () => {
    const rig = makeRig()
    expect(rig.getClient).not.toHaveBeenCalled()
    expect(rig.rt.hostBaseAbs).toBe(rig.hostBaseAbs)
    expect(rig.rt.core.paths.getUserKnowledgeRoot()).toBe(rig.userRoot)
    expect(rig.rt.core.paths.getShuvixKnowledgeRoot()).toBe(rig.shuvixRoot)
    expect(rig.rt.core.paths.getBuiltinKnowledgeRoot()).toBe(rig.builtinRoot)

    await rig.rt.core.fs.writeFile(`${rig.userRoot}/notes/a.md`, 'hello')
    expect(rig.fake.files.has(`${rig.userRoot}/notes/a.md`)).toBe(true)
    expect(rig.fake.writeBytes).toHaveBeenCalled()
    expect(await rig.rt.core.fs.readFile(`${rig.userRoot}/notes/a.md`)).toBe('hello')
    expect(rig.fake.readStream).toHaveBeenCalled()
    expect(Array.from(await rig.rt.core.fs.readBytes(`${rig.userRoot}/notes/a.md`, 0, 5))).toEqual(
      Array.from(new TextEncoder().encode('hello'))
    )
    expect(await rig.rt.core.fs.readdir(`${rig.userRoot}/notes`)).toEqual([
      { name: 'a.md', isDirectory: false }
    ])
    expect(await rig.rt.core.fs.stat(`${rig.userRoot}/notes/a.md`)).toMatchObject({ isFile: true })
    expect(rig.getClient.mock.calls.length).toBeGreaterThan(0)
  })

  it('IKR-02 init() 物化 en/ja/zh 内置手册且并发/重复幂等、预热快照', async () => {
    const rig = makeRig()
    const p1 = rig.rt.init()
    const p2 = rig.rt.init()
    expect(p1).toBe(p2)
    await Promise.all([p1, p2])
    await rig.rt.init()

    const expected = new Map<string, string>()
    for (const [full, content] of Object.entries(builtinManualRawFiles())) {
      const m = full.match(/\/shuvix\/(en|ja|zh)\/([^/]+\.md)$/)
      if (m) expected.set(`${rig.builtinRoot}/shuvix/${m[1]}/${m[2]}`, content)
    }
    expect(expected.size).toBeGreaterThan(0)
    const manualWrites = rig.fake.writeBytes.mock.calls.filter(([p]) =>
      String(p).startsWith(`${rig.builtinRoot}/shuvix/`)
    )
    expect(manualWrites).toHaveLength(expected.size)
    const seen = new Set<string>()
    for (const [p, bytes, opts] of manualWrites) {
      seen.add(p)
      expect(new TextDecoder().decode(bytes)).toBe(expected.get(p))
      expect(opts).toEqual({ createDirs: true })
    }
    expect(seen.size).toBe(expected.size)
    expect(rig.fake.writeBytes).toHaveBeenCalledTimes(expected.size)
    expect(rig.rt.core.builtinManualDir()).toBe(`${rig.builtinRoot}/shuvix/en`)
  })

  it('IKR-03 init() 失败重置 Promise 可重试成功', async () => {
    const rig = makeRig()
    let failed = false
    rig.fake.hooks.failWriteOnce = (p) => {
      if (!failed && p.includes('/shuvix/en/') && p.endsWith('.md')) {
        failed = true
        return new Error('disk full')
      }
      return null
    }
    await expect(rig.rt.init()).rejects.toThrow('disk full')
    rig.fake.hooks.failWriteOnce = undefined
    await expect(rig.rt.init()).resolves.toBeUndefined()
    expect(rig.rt.core.builtinManualDir()).not.toBeNull()
  })

  it('IKR-04 listMarkdownFiles 经 listFiles 过滤参数与相对路径约定；truncated 记 warn', async () => {
    const rig = makeRig()
    rig.fake.putFile(`${rig.userRoot}/notes/sub/a.md`, okfText('Sub A'))
    rig.fake.putFile(`${rig.userRoot}/notes/.git/ignored.md`, okfText('Ignored'))
    await rig.rt.refreshDirSnapshot()
    const scan = await rig.rt.core.scanBundle('knowledge/notes')
    expect(rig.fake.listFiles).toHaveBeenCalledWith({
      cwd: `${rig.userRoot}/notes`,
      globs: ['*.md'],
      exclude_globs: ['.git', '.git/**'],
      include_hidden: false,
      limit: 20000
    })
    expect(scan.notes.map((n) => n.path)).toEqual(['sub/a.md'])
    expect(rig.fake.listFiles.mock.calls.at(-1)![0].cwd).not.toBe('')

    rig.fake.hooks.listFilesTruncated = true
    await rig.rt.core.scanBundle('knowledge/notes')
    expect(rig.log).toHaveBeenCalledWith('warn', expect.stringContaining('truncated'))
  })

  it('IKR-05 refreshDirSnapshot 并发单飞与根目录不存在容错', async () => {
    const rig = makeRig()
    await rig.rt.init()
    const gate = deferred<void>()
    let first = true
    rig.fake.readdir.mockClear()
    rig.fake.hooks.beforeReaddir = async (p) => {
      if (p === rig.userRoot && first) {
        first = false
        await gate.promise
      }
    }
    const p1 = rig.rt.refreshDirSnapshot()
    const p2 = rig.rt.refreshDirSnapshot()
    await flushUntil(() => rig.fake.readdir.mock.calls.some(([p]) => p === rig.userRoot))
    gate.resolve()
    await Promise.all([p1, p2])
    expect(rig.fake.readdir.mock.calls.filter(([p]) => p === rig.userRoot)).toHaveLength(1)

    rig.fake.hooks.beforeReaddir = undefined
    rig.fake.dirs.delete(rig.userRoot)
    rig.fake.dirs.delete(rig.shuvixRoot)
    await expect(rig.rt.refreshDirSnapshot()).resolves.toBeUndefined()
    expect(rig.rt.core.listUserLibraries()).toEqual([])
    expect(rig.rt.core.builtinManualDir()).toBe(`${rig.builtinRoot}/shuvix/en`)
  })
  it('IKR-06 快照预取跳过隐藏目录（不递归 readdir 隐藏目录）', async () => {
    const rig = makeRig()
    rig.fake.putFile(`${rig.userRoot}/.secret-lib/s.md`, okfText('Secret'))
    rig.fake.putFile(`${rig.userRoot}/notes/.git/config.md`, okfText('Git'))
    rig.fake.putFile(`${rig.userRoot}/notes/a.md`, okfText('Normal'))
    rig.fake.readdir.mockClear()
    await rig.rt.refreshDirSnapshot()

    const paths = rig.fake.readdir.mock.calls.map(([p]) => p)
    expect(paths.some((p) => p.includes('/.secret-lib') || p.includes('/.git'))).toBe(false)
    expect(paths).toContain(`${rig.userRoot}/notes`)
    expect(rig.rt.core.listUserLibraries()).toContain('notes')
    expect(rig.rt.core.listUserLibraries()).not.toContain('.secret-lib')
  })

  it('IKR-07 快照 BFS 深度边界：覆盖 depth 4 目录、不请求 depth 5', async () => {
    const rig = makeRig()
    for (let i = 1; i <= 6; i++)
      rig.fake.dirs.add(
        `${rig.userRoot}/d1/d2/d3/d4/d5/d6`
          .split('/')
          .slice(0, 4 + i)
          .join('/')
      )
    rig.fake.putFile(`${rig.userRoot}/d1/d2/d3/d4/d5/d6/keep.md`, 'x')
    rig.fake.readdir.mockClear()
    await rig.rt.refreshDirSnapshot()
    const paths = rig.fake.readdir.mock.calls.map(([p]) => p)
    expect(paths).toContain(`${rig.userRoot}/d1/d2/d3/d4`)
    expect(paths).not.toContain(`${rig.userRoot}/d1/d2/d3/d4/d5`)
  })

  it('IKR-08 内置手册 entry.path、语言切换、只读目标与无 .git', async () => {
    const rig = makeRig()
    rig.setLanguage('zh')
    rig.seedRow('s1', { knowledgeBases: [] })
    await rig.rt.init()
    expect(rig.rt.core.paths.bundleDir('builtin/shuvix')).toBe(`${rig.builtinRoot}/shuvix/zh`)
    rig.setLanguage('en')
    expect(rig.rt.core.paths.bundleDir('builtin/shuvix')).toBe(`${rig.builtinRoot}/shuvix/en`)

    const list = await rig.rt.core.listKnowledgeEntries()
    const builtinEntries = list.entries.filter((e) => e.bundle === 'builtin/shuvix')
    expect(builtinEntries.length).toBeGreaterThan(0)
    for (const e of builtinEntries) {
      expect(e.path.startsWith('builtin/shuvix/')).toBe(true)
      expect(e.path).not.toMatch(/\/(zh|en)\//)
      expect(e.path).not.toMatch(/^user\//)
    }

    rig.setLanguage('zh')
    const zhScan = await rig.rt.core.scanBundle('builtin/shuvix')
    rig.setLanguage('en')
    const enScan = await rig.rt.core.scanBundle('builtin/shuvix')
    const rawEntry = (lang: string) =>
      Object.entries(builtinManualRawFiles()).find(([k]) =>
        k.endsWith(`/shuvix/${lang}/agent-md.md`)
      )![1]
    expect(zhScan.files.find((f) => f.path === 'agent-md.md')?.text).toBe(rawEntry('zh'))
    expect(enScan.files.find((f) => f.path === 'agent-md.md')?.text).toBe(rawEntry('en'))

    const resolved = await rig.rt.core.resolveBase('s1', 'shuvix')
    expect(resolved).toMatchObject({ bundle: 'builtin/shuvix', readonly: true })
    expect(
      [...rig.fake.files.keys()].some(
        (p) => p.startsWith(`${rig.builtinRoot}/`) && p.includes('/.git/')
      )
    ).toBe(false)
  })
})

describe('IosKnowledgeRuntime · ACL 与 knowledge 工具', () => {
  it('IKR-09 knowledgeAclEntriesFor 资源行映射与内置只读，librarian 仅绑定一行', async () => {
    const rig = makeRig()
    rig.projects.set('p1', { id: 'p1', name: 'Alpha' })
    rig.botNames.set('bk1', 'Bot One')
    rig.fake.putFile(`${rig.userRoot}/notes/.keep`, '')
    rig.fake.putFile(`${rig.userRoot}/中文库/.keep`, '')
    rig.fake.putFile(`${rig.userRoot}/knowledge-unused/.keep`, '')
    rig.fake.dirs.add(rig.builtinRoot + '/shuvix/en')
    await rig.rt.refreshDirSnapshot()
    rig.seedRow('s1', { knowledgeBases: ['notes', '中文库'], bot: 'bk1' }, { projectId: 'p1' })

    const entries = rig.rt.knowledgeAclEntriesFor('s1')
    expect(entries).toEqual(
      ['project', 'bot', 'notes', '中文库', 'shuvix'].map((name) => ({
        kind: 'resource',
        source: 'knowledge',
        sourceKey: name,
        target: knowledgeResourceUri(name),
        access: name === 'shuvix' ? 'read' : 'write'
      }))
    )

    const binding: KnowledgeLibrarianBinding = {
      bundle: 'knowledge/notes',
      baseAlias: 'notes',
      label: 'Notes'
    }
    rig.seedRow('lib1', { knowledgeLibrarian: binding })
    expect(rig.rt.knowledgeAclEntriesFor('lib1')).toEqual([
      {
        kind: 'resource',
        source: 'knowledge',
        sourceKey: 'notes',
        target: knowledgeResourceUri('notes'),
        access: 'write'
      }
    ])
  })

  it('IKR-10 knowledgeToolRegistration 缓存、工具名与 work 基础读检索、不泄露库目录', async () => {
    const rig = makeRig()
    rig.fake.putFile(
      `${rig.userRoot}/notes/sub/a.md`,
      okfText('ZebraAuth Guide', 'Token refresh details here.', 'Zebra auth flow')
    )
    rig.fake.putFile(`${rig.userRoot}/other/b.md`, okfText('Other B'))
    rig.seedRow('s1', { knowledgeBases: ['notes'] })
    rig.seedRow('s2', { knowledgeBases: ['notes'] })
    await rig.rt.init()

    const t1 = rig.rt.knowledgeToolRegistration('s1')
    expect(rig.rt.knowledgeToolRegistration('s1')).toBe(t1)
    expect(rig.rt.knowledgeToolRegistration('s2')).not.toBe(t1)
    expect(t1.name).toBe('knowledge')

    rig.fake.listFiles.mockClear()
    rig.fake.readStream.mockClear()
    const bundleDir = `${rig.userRoot}/notes`
    const bases = await callKnowledge(rig, 's1', { action: 'bases' })
    const search = await callKnowledge(rig, 's1', {
      action: 'search',
      base: 'notes',
      query: 'ZebraAuth'
    })
    const list = await callKnowledge(rig, 's1', { action: 'list', base: 'notes' })
    const read = await callKnowledge(rig, 's1', {
      action: 'read',
      base: 'notes',
      entry: '/sub/a.md'
    })
    for (const r of [bases, search, list, read]) expect(r.isError).toBe(false)
    expect(bases.text).toContain('notes')
    expect(search.text).toContain('/sub/a.md')
    expect(list.text).toContain('/sub/a.md')
    expect(read.text).toContain('Token refresh details here.')
    for (const r of [bases, search, list, read]) expect(r.text).not.toContain(bundleDir)
    expect(rig.fake.listFiles.mock.calls.length).toBeGreaterThan(0)
    expect(rig.fake.readStream.mock.calls.length).toBeGreaterThan(0)
  })
  it('IKR-11 工具 resolveBase/listBases/scan/search 先刷新目录快照', async () => {
    const rig = makeRig()
    rig.fake.putFile(`${rig.userRoot}/notes/sub/a.md`, okfText('ZebraAuth'))
    rig.seedRow('s1', { knowledgeBases: ['notes'] })
    await rig.rt.init()
    const refreshSpy = vi.spyOn(rig.rt, 'refreshDirSnapshot')
    const resolveSpy = vi.spyOn(rig.rt.core, 'resolveBase')
    const basesSpy = vi.spyOn(rig.rt.core, 'listBases')
    const scanSpy = vi.spyOn(rig.rt.core, 'scanForDir')
    const searchSpy = vi.spyOn(rig.rt.core, 'searchForDir')

    for (const [args, coreSpy] of [
      [{ action: 'list', base: 'notes' } as const, scanSpy],
      [{ action: 'bases' } as const, basesSpy],
      [{ action: 'search', base: 'notes', query: 'ZebraAuth' } as const, searchSpy]
    ] as const) {
      refreshSpy.mockClear()
      coreSpy.mockClear()
      const res = await callKnowledge(rig, 's1', args)
      expect(res.isError).toBe(false)
      expect(refreshSpy.mock.invocationCallOrder.length).toBeGreaterThan(0)
      expect(coreSpy.mock.invocationCallOrder.length).toBeGreaterThan(0)
      expect(Math.max(...refreshSpy.mock.invocationCallOrder)).toBeLessThan(
        coreSpy.mock.invocationCallOrder[0]
      )
    }
    expect(resolveSpy.mock.calls.length).toBeGreaterThan(0)
  })

  it('IKR-12 librarianPlainPaths:true 投递带 plainPathRoot 且 submit 入队即回、prepare 含纯路径行', async () => {
    const rig = makeRig()
    rig.fake.putFile(`${rig.userRoot}/notes/a.md`, okfText('Existing A'))
    rig.seedRow('s1', { knowledgeBases: ['notes'] })
    await rig.rt.refreshDirSnapshot()
    const jobs: KnowledgeAdminJob[] = []
    const resolvers: Array<(v: { error?: string }) => void> = []
    vi.spyOn(rig.rt.manager, 'enqueue').mockImplementation((job) => {
      jobs.push(job)
      const d = deferred<{ error?: string }>()
      resolvers.push(d.resolve)
      return { taskId: 't1', position: 0, done: d.promise }
    })

    const sub = await callKnowledge(rig, 's1', {
      action: 'submit',
      base: 'notes',
      content: 'new fact'
    })
    expect(sub.isError).toBe(false)
    expect(sub.text).toContain('queued with the knowledge librarian')

    const orgPromise = callKnowledge(rig, 's1', {
      action: 'organize',
      base: 'notes',
      content: 'tidy'
    })
    await flushUntil(() => jobs.length === 2)
    expect(jobs).toHaveLength(2)
    const targetDir = `${rig.userRoot}/notes`
    for (const job of jobs) {
      expect(job.target.dir).toBe(targetDir)
      expect(job.submission.plainPathRoot).toBe(targetDir)
      const prompt = await job.prepare()
      expect(prompt).toContain('Base directory on disk for file tools')
      expect(prompt).toContain(targetDir)
    }
    for (const r of resolvers) r({ error: 'done in test' })
    await orgPromise
  })

  it('IKR-13 isAdmin 拒 knowledge-writer submit；actor 拼 shuvix-<profile>/<model> 与回退', async () => {
    const rig = makeRig({
      sessionAgentIdentity: vi.fn((_sid: string, convId: number) => {
        if (convId === 7) return { profileName: 'knowledge-writer' }
        if (convId === 8) return { profileName: 'work', getModelConfig: () => ({ model: 'gpt-x' }) }
        return undefined
      })
    })
    rig.fake.putFile(`${rig.userRoot}/notes/a.md`, okfText('A'))
    rig.seedRow('s1', { knowledgeBases: ['notes'] })
    await rig.rt.refreshDirSnapshot()
    const jobs: KnowledgeAdminJob[] = []
    const enq = vi.spyOn(rig.rt.manager, 'enqueue').mockImplementation((job) => {
      jobs.push(job)
      return { taskId: `t${jobs.length}`, position: 0, done: new Promise(() => {}) }
    })

    const denied = await callKnowledge(
      rig,
      's1',
      { action: 'submit', base: 'notes', content: 'x' },
      { conversationId: 7 }
    )
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain('librarian')
    expect(enq).not.toHaveBeenCalled()

    const ok = await callKnowledge(
      rig,
      's1',
      { action: 'submit', base: 'notes', content: 'x' },
      { conversationId: 8 }
    )
    expect(ok.isError).toBe(false)
    expect(jobs[0].submission.submittedBy).toBe('shuvix-work/gpt-x')

    const fallback = await callKnowledge(
      rig,
      's1',
      { action: 'submit', base: 'notes', content: 'x' },
      { conversationId: 9 }
    )
    expect(fallback.isError).toBe(false)
    expect(jobs[1].submission.submittedBy).toBe('shuvix-agent/unknown')
  })
  it('IKR-14 afterWrite 与 saveFolderDescriptions 走 core 变更/index 管线：盖章、index、提交与事件', async () => {
    const rig = makeRig({
      sessionAgentIdentity: () => ({
        profileName: 'work',
        getModelConfig: () => ({ model: 'gpt-x' })
      })
    })
    rig.projects.set('p1', { id: 'p1', name: 'Alpha' })
    rig.seedRow('s1', { knowledgeBases: [] }, { projectId: 'p1' })
    const bundleDir = `${rig.shuvixRoot}/projects/p1`
    expect(rig.rt.core.paths.bundleDir('projects/p1')).toBe(bundleDir)
    rig.fake.putFile(`${bundleDir}/sub/a.md`, okfText('Auth A', 'Original body', 'Auth desc'))
    await rig.rt.init()
    const jobs: KnowledgeAdminJob[] = []
    vi.spyOn(rig.rt.manager, 'enqueue').mockImplementation((job) => {
      jobs.push(job)
      return { taskId: 't14', position: 0, done: new Promise(() => {}) }
    })

    const sub = await callKnowledge(rig, 's1', {
      action: 'submit',
      base: 'project',
      content: 'update auth'
    })
    expect(sub.isError).toBe(false)
    expect(jobs).toHaveLength(1)
    const job = jobs[0]
    expect(job.target.folderDescriptions).toBe(true)
    await job.prepare()

    const abs = `${bundleDir}/sub/a.md`
    await rig.rt.core.fs.writeFile(
      abs,
      `${okfText('Auth A', 'Rewritten body by librarian', 'Auth desc')}\n`
    )
    const done = await job.finish({
      structured: {
        accepted: true,
        entries: [{ entry: 'sub/a.md', change: 'updated' }],
        folders: [{ folder: 'sub', description: '认证目录' }],
        report: 'updated a'
      },
      adminActor: 'shuvix-knowledge-writer/test-model'
    })
    expect(done.error).toBeUndefined()
    expect(done.result).toBeDefined()
    rig.emitAppEvent.mockClear()
    await rig.rt.core.flushKnowledgeChanges()

    const stamped = rig.fake.textOf(abs)!
    expect(stamped).toContain('Rewritten body by librarian')
    expect(stamped).toContain('shuvix-work/gpt-x')
    expect(stamped).toContain('verified')
    const indexText = rig.fake.textOf(`${bundleDir}/index.md`) ?? ''
    expect(indexText).toContain('认证目录')
    expect(rig.emitAppEvent).toHaveBeenCalledWith({ type: 'knowledge.changed' })
    expect(rig.fake.textOf(`${bundleDir}/sub/index.md`)).toBeTruthy()
  })

  it('IKR-15 authorizeProjectBase 调 enforceProjectBaseAcl 且拒绝时阻断 list/migrate', async () => {
    const rig = makeRig()
    rig.projects.set('p1', { id: 'p1', name: 'Mine' })
    rig.projects.set('p2', { id: 'p2', name: 'Other' })
    rig.fake.putFile(`${rig.shuvixRoot}/projects/p2/old.md`, okfText('Old Entry'))
    rig.fake.putFile(`${rig.userRoot}/notes/n.md`, okfText('Mine Note'))
    rig.seedRow('s1', { knowledgeBases: ['notes'] }, { projectId: 'p1' })
    await rig.rt.refreshDirSnapshot()
    const enq = vi.spyOn(rig.rt.manager, 'enqueue').mockImplementation(() => ({
      taskId: 'x',
      position: 0,
      done: new Promise(() => {})
    }))
    const otherDir = `${rig.shuvixRoot}/projects/p2`
    const acl = rig.enforceProjectBaseAcl

    await callKnowledge(
      rig,
      's1',
      { action: 'list', project: 'Other' },
      { callId: 'tc-list-allow' }
    )
    expect(acl).toHaveBeenCalledWith(
      's1',
      otherDir,
      'read',
      expect.objectContaining({ toolCallId: 'tc-list-allow' })
    )

    acl.mockRejectedValueOnce(new Error('denied by user'))
    const denyList = await callKnowledge(
      rig,
      's1',
      { action: 'list', project: 'Other' },
      { callId: 'tc-list-deny' }
    )
    expect(denyList.isError).toBe(true)
    expect(denyList.text).toContain('denied by user')
    expect(denyList.text).not.toContain(otherDir)

    acl.mockRejectedValueOnce(new Error('denied by user'))
    const denyMig = await callKnowledge(
      rig,
      's1',
      { action: 'migrate', project: 'Other', entries: ['old.md'], base: 'notes' },
      { callId: 'tc-mig-deny' }
    )
    expect(denyMig.isError).toBe(true)
    expect(denyMig.text).not.toContain(otherDir)
    expect(acl).toHaveBeenLastCalledWith(
      's1',
      otherDir,
      'write',
      expect.objectContaining({ toolCallId: 'tc-mig-deny' })
    )
    expect(enq).not.toHaveBeenCalled()
  })

  it('IKR-16 removeEntries 适配器经 core.removeEntries 在迁移收尾删源并保留未收条目', async () => {
    const rig = makeRig()
    rig.projects.set('p1', { id: 'p1', name: 'Mine' })
    rig.projects.set('p2', { id: 'p2', name: 'Other' })
    rig.fake.putFile(`${rig.shuvixRoot}/projects/p2/old.md`, okfText('Old Entry', 'old body'))
    rig.fake.putFile(`${rig.shuvixRoot}/projects/p2/keep.md`, okfText('Keep Entry', 'keep body'))
    rig.fake.putFile(`${rig.userRoot}/notes/n.md`, okfText('Mine Note'))
    rig.seedRow('s1', { knowledgeBases: ['notes'] }, { projectId: 'p1' })
    await rig.rt.refreshDirSnapshot()

    const jobs: KnowledgeAdminJob[] = []
    const ticketDone = deferred<{ error?: string }>()
    vi.spyOn(rig.rt.manager, 'enqueue').mockImplementation((job) => {
      jobs.push(job)
      return { taskId: 'tmig', position: 0, done: ticketDone.promise }
    })
    const coreRemove = vi.spyOn(rig.rt.core, 'removeEntries')
    rig.emitAppEvent.mockClear()
    const p = callKnowledge(rig, 's1', {
      action: 'migrate',
      project: 'Other',
      entries: ['old.md', 'keep.md'],
      base: 'notes'
    })
    await flushUntil(() => jobs.length === 1)
    expect(jobs).toHaveLength(1)
    const job = jobs[0]
    await job.prepare()
    const done = await job.finish({
      structured: {
        accepted: true,
        entries: [{ entry: 'old.md', change: 'created' }],
        taken: ['old.md'],
        report: 'took old'
      },
      adminActor: 'shuvix-knowledge-writer/test-model'
    })
    expect(done.error).toBeUndefined()
    ticketDone.resolve(done)
    const out = await p
    expect(out.isError).toBe(false)

    expect(rig.fake.files.has(`${rig.shuvixRoot}/projects/p2/old.md`)).toBe(false)
    expect(rig.fake.files.has(`${rig.shuvixRoot}/projects/p2/keep.md`)).toBe(true)

    const sourceDir = `${rig.shuvixRoot}/projects/p2`
    expect(coreRemove).toHaveBeenCalledWith(
      expect.objectContaining({ dir: sourceDir }),
      ['old.md'],
      expect.any(String),
      expect.any(String)
    )
    await rig.rt.core.flushKnowledgeChanges()
    expect(rig.emitAppEvent).toHaveBeenCalledWith({ type: 'knowledge.changed' })
  })
})

describe('IosKnowledgeRuntime · 管理员临时会话与 manager 端口', () => {
  it('IKR-17 manager createSession 建纯内存临时行与字段契约（含空 title 回退）', async () => {
    const rig = makeRig()
    const dir = `${rig.userRoot}/notes`
    const t1 = rig.rt.manager.enqueue(makeJob({ dir, label: 'Notes label' }), {
      call: undefined,
      toolCallId: 'c1'
    })
    await t1.done
    await flushMicrotasks(10)
    expect(rig.ephemeral.rows.size).toBe(1)
    const sid = [...rig.ephemeral.rows.keys()][0]
    const row = rig.ephemeral.rows.get(sid)!
    const binding = { bundle: 'knowledge/notes', baseAlias: 'notes', label: 'Notes label' }
    expect(row.projectId).toBeNull()
    expect(row.parentId).toBeNull()
    expect(row.title).toBe('Knowledge Librarian')
    expect(row.settings.workingDirectory).toBe(dir)
    expect(row.settings.knowledgeLibrarian).toEqual(binding)
    expect(row.settings.runtimeEnvId).toBe('host')
    expect(row.settings.enabledTools).toEqual([])

    const rigFallback = makeRig({
      t: vi.fn().mockReturnValueOnce('').mockReturnValue('Fallback Librarian Title')
    })
    const t2 = rigFallback.rt.manager.enqueue(makeJob({ dir: `${rigFallback.userRoot}/notes` }), {
      call: undefined,
      toolCallId: 'c2'
    })
    await t2.done
    await flushMicrotasks(10)
    const rows = [...rigFallback.ephemeral.rows.values()]
    expect(rows).toHaveLength(1)
    expect(rows[0].title).toBe('Fallback Librarian Title')
  })

  it('IKR-18 manager openSession/signalsReady 接 iOS 端口且同库复用临时会话、任务串行', async () => {
    const submitUser = vi.fn()
    const g1 = deferred<{ error: string }>()
    const order: string[] = []
    submitUser
      .mockImplementationOnce(async () => {
        order.push('s1')
        const r = await g1.promise
        order.push('e1')
        return r
      })
      .mockImplementationOnce(async () => {
        order.push('s2')
        return { error: 'done2' }
      })
    const openDurableSession = vi.fn(async (id: string) => fakeDurable(id, submitUser))
    const signalsReady = vi.fn(async (_id: string) => undefined)
    const rig = makeRig({ openDurableSession, signalsReady })
    const dir = `${rig.userRoot}/notes`
    const before = rig.ephemeral.rows.size
    const t1 = rig.rt.manager.enqueue(makeJob({ dir }), { call: undefined, toolCallId: 'a' })
    const t2 = rig.rt.manager.enqueue(makeJob({ dir }), { call: undefined, toolCallId: 'b' })

    await flushUntil(() => submitUser.mock.calls.length === 1)
    expect(submitUser).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['s1'])
    g1.resolve({ error: 'done1' })
    await Promise.all([t1.done, t2.done])

    expect(order).toEqual(['s1', 'e1', 's2'])
    expect(openDurableSession).toHaveBeenCalledTimes(2)
    expect(signalsReady).toHaveBeenCalledTimes(2)
    const sid = openDurableSession.mock.calls[0][0]
    expect(sid).toBe(openDurableSession.mock.calls[1][0])
    expect(signalsReady.mock.calls.map((c) => c[0])).toEqual([sid, sid])
    expect(rig.ephemeral.rows.size).toBe(before + 1)
  })

  it('IKR-19 removeEphemeralSession 清行/存储、retired、关会话与监听者容错隔离', async () => {
    const closeSession = vi.fn(async () => {
      throw new Error('close boom')
    })
    const deleteAclCache = vi.fn(async () => {
      throw new Error('acl boom')
    })
    const rig = makeRig({ closeSession, deleteAclCache })
    const id = 'eph-remove-19'
    rig.ephemeral.rows.set(
      id,
      prepareNewSession({ id, title: 'T', defaultTitle: 'T', now: Date.now() })
    )
    await ephemeralStorageView(rig.ephemeral, id).mintId()
    expect(rig.ephemeral.storages.has(id)).toBe(true)

    const bad = vi.fn(() => {
      throw new Error('bad listener')
    })
    const good = vi.fn()
    const listeners = (rig.rt as unknown as { externalDeleteListeners: Set<(sid: string) => void> })
      .externalDeleteListeners
    listeners.add(bad)
    listeners.add(good)

    await expect(rig.rt.removeEphemeralSession(id)).resolves.toBeUndefined()
    expect(rig.ephemeral.rows.has(id)).toBe(false)
    expect(rig.ephemeral.storages.has(id)).toBe(false)
    expect(rig.ephemeral.retired.has(id)).toBe(true)
    expect(closeSession).toHaveBeenCalledWith(id)
    expect(deleteAclCache).toHaveBeenCalledWith(id)
    expect(bad).toHaveBeenCalledWith(id)
    expect(good).toHaveBeenCalledWith(id)
  })
  it('IKR-20 manager 空闲回收经 deleteSession 清理临时会话，isInFront 顺延', async () => {
    vi.useFakeTimers()
    let inFront = true
    const submitUser = vi.fn(async () => ({ error: 'done turn' }))
    const openDurableSession = vi.fn(async (id: string) => fakeDurable(id, submitUser))
    const closeSession = vi.fn(async () => undefined)
    const deleteAclCache = vi.fn(async () => undefined)
    const rig = makeRig({
      openDurableSession,
      isInFront: () => inFront,
      closeSession,
      deleteAclCache
    })
    const idir = `${rig.userRoot}/notes`
    const t = rig.rt.manager.enqueue(makeJob({ dir: idir }), {
      call: undefined,
      toolCallId: 'idle1'
    })
    await t.done
    await flushUntil(() => vi.getTimerCount() > 0)
    const sid = openDurableSession.mock.calls[0][0] as string
    expect(rig.ephemeral.rows.has(sid)).toBe(true)

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    await flushMicrotasks(20)
    expect(inFront).toBe(true)
    expect(closeSession).not.toHaveBeenCalled()
    expect(rig.ephemeral.rows.has(sid)).toBe(true)
    expect(await rig.rt.manager.listLibrarians()).toHaveLength(1)

    inFront = false
    rig.emitAppEvent.mockClear()
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    await flushMicrotasks(30)
    expect(closeSession).toHaveBeenCalledWith(sid)
    expect(deleteAclCache).toHaveBeenCalledWith(sid)
    expect(rig.ephemeral.retired.has(sid)).toBe(true)
    expect(rig.ephemeral.rows.has(sid)).toBe(false)
    expect(await rig.rt.manager.listLibrarians()).toEqual([])
    expect(rig.emitAppEvent).toHaveBeenCalledWith({ type: 'knowledge.librariansChanged' })
    rig.rt.manager.dispose()
  })

  it('IKR-21 listLibrarians() 真实非空摘要、sessionExists 过滤与 120ms 去抖事件', async () => {
    vi.useFakeTimers()
    const g = deferred<{ error: string }>()
    const submitUser = vi
      .fn()
      .mockImplementationOnce(async () => g.promise)
      .mockImplementation(async () => ({ error: 'done rest' }))
    const openDurableSession = vi.fn(async (id: string) => fakeDurable(id, submitUser))
    const rig = makeRig({ openDurableSession })
    const dir = `${rig.userRoot}/notes`
    rig.rt.manager.enqueue(makeJob({ dir }), { call: undefined, toolCallId: 'q1' })
    rig.rt.manager.enqueue(makeJob({ dir }), { call: undefined, toolCallId: 'q2' })
    await flushUntil(() => submitUser.mock.calls.length === 1)
    await flushMicrotasks(20)

    const list = await rig.rt.manager.listLibrarians()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      bundle: 'knowledge/notes',
      title: 'Knowledge Librarian',
      busy: true,
      queued: 1
    })
    expect(typeof list[0].sessionId).toBe('string')
    expect(typeof list[0].updatedAt).toBe('number')

    const sid = list[0].sessionId
    const savedRow = rig.ephemeral.rows.get(sid)!
    rig.ephemeral.rows.delete(sid)
    expect(await rig.rt.manager.listLibrarians()).toEqual([])
    rig.ephemeral.rows.set(sid, savedRow)

    rig.emitAppEvent.mockClear()
    g.resolve({ error: 'release first' })
    await flushMicrotasks(80)
    await vi.advanceTimersByTimeAsync(120)
    expect(rig.emitAppEvent).toHaveBeenCalledWith({ type: 'knowledge.librariansChanged' })
    rig.rt.manager.dispose()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('IKR-22 librarianNextTool() 接统一契约：name=next、合法返回 details、缺必填报错', async () => {
    const rig = makeRig()
    const next = rig.rt.librarianNextTool()
    expect(next.name).toBe('next')
    const ok = await invokeTool(
      next as unknown as InvokableTool,
      { accepted: true, entries: [], report: 'ok' } as never
    )
    expect(ok.result.isError).toBeFalsy()
    expect(ok.result.details).toEqual({ result: { accepted: true, entries: [], report: 'ok' } })
    expect(ok.result.control).toEqual({ terminate: true })

    const bad = await invokeTool(
      next as unknown as InvokableTool,
      { accepted: true, entries: [] } as never
    )
    expect(bad.result.isError).toBe(true)
    expect(resultText(bad.result)).toContain('report')
  })
})
