/**
 * `createIosWindowApi()` 黑盒知识库接线测试（BRK-01..17）：真实 `IosAppHost` / `IosKnowledgeRuntime` /
 * `KnowledgeTool` / ACL 服务与 `SessionHostDeps`，原生 FS、Unkernel/宿主 `ExecClient`、IndexedDB 与外部插件替身化。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  prepareNewSession,
  type AsyncSessionAclHostDeps,
  type AsyncSessionAclService,
  type Project,
  type Session
} from '@shuvix/app-storage'
import { knowledgeResourceUri } from '@shuvix/chat-protocol/resourceUri'
import {
  renderKnowledgeGuide,
  type SessionHost,
  type SessionHostDeps,
  type ViewServer,
  type DurableSession,
  type KnowledgeAdminJob
} from '@shuvix/agent-runtime'
import {
  invokeTool,
  resultText,
  type InvokableTool
} from '@shuvix/agent-runtime/tools/testing/invokeTool'
import type { SecurityContext } from '@shuvix/agent-runtime'
import type { IosSessionCatalog } from '../iosSessions'
import type { IosKnowledgeRuntime } from '../iosKnowledgeRuntime'
import { initShellParser } from '@shuvix/agent-runtime'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'
import { iosShellParser } from '../iosShellParser'

const HOST_BASE = '/native/Documents/shuvix'
const USER_ROOT = `${HOST_BASE}/knowledge`
const SHUVIX_ROOT = `${HOST_BASE}/knowledge-shuvix`
const BUILTIN_ROOT = `${HOST_BASE}/.shuvix-knowledge-builtin`

const mocks = vi.hoisted(() => {
  const norm = (p: string): string => {
    const s = String(p)
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
    return s.length > 1 ? s.replace(/\/+$/, '') : s
  }
  const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
  function makeClient() {
    const files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
    const dirs = new Set<string>(['/'])
    let clock = 1000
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
      files.set(p, {
        bytes: typeof content === 'string' ? new TextEncoder().encode(content) : content.slice(),
        mtimeMs: ++clock
      })
    }
    const stat = vi.fn(async (path: string) => {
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
        return {
          exists: true,
          is_file: false,
          is_dir: true,
          is_symlink: false,
          size: 0,
          mtime_ms: 1
        }
      return { exists: false, is_file: false, is_dir: false }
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
    const readStream = vi.fn((path: string) => {
      return (async function* () {
        const f = files.get(norm(path))
        if (!f) throw enoent(path)
        yield f.bytes.slice()
      })()
    })
    const writeBytes = vi.fn(async (path: string, bytes: Uint8Array) => {
      putFile(path, bytes)
      return { bytes_written: bytes.byteLength, mtime_ms: ++clock }
    })
    const readdir = vi.fn(async (path: string) => {
      const p = norm(path)
      if (!existsDir(p)) throw enoent(p)
      const prefix = p === '/' ? '/' : `${p}/`
      const map = new Map<string, boolean>()
      for (const d of dirs) {
        if (!d.startsWith(prefix) || d === p) continue
        const seg = d.slice(prefix.length).split('/')[0]
        if (seg) map.set(seg, true)
      }
      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue
        const [seg, ...more] = f.slice(prefix.length).split('/')
        if (seg) map.set(seg, more.length > 0 ? true : (map.get(seg) ?? false))
      }
      return [...map.entries()].map(([name, is_dir]) => ({
        name,
        is_dir,
        is_file: !is_dir,
        is_symlink: false
      }))
    })
    const remove = vi.fn(async (path: string) => {
      const p = norm(path)
      files.delete(p)
      for (const k of [...files.keys()]) if (k.startsWith(`${p}/`)) files.delete(k)
      for (const d of [...dirs]) if (d === p || d.startsWith(`${p}/`)) dirs.delete(d)
    })
    const rename = vi.fn(async (from: string, to: string) => {
      const a = norm(from)
      const b = norm(to)
      const moved = [...files.entries()].filter(([k]) => k === a || k.startsWith(`${a}/`))
      for (const [k] of moved) files.delete(k)
      const movedDirs = [...dirs].filter((d) => d === a || d.startsWith(`${a}/`))
      for (const d of movedDirs) dirs.delete(d)
      for (const [k, v] of moved) putFile(b + k.slice(a.length), v.bytes)
      for (const d of movedDirs) dirs.add(b + d.slice(a.length))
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
        const prefix = `${norm(params.cwd)}/`
        let rels = [...files.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => k.slice(prefix.length))
        if (params.include_hidden === false)
          rels = rels.filter((r) => !r.split('/').some((s) => s.startsWith('.')))
        for (const pat of params.exclude_globs ?? []) {
          const base = pat.replace(/\/\*\*$/, '')
          rels = rels.filter((r) => r !== base && !r.startsWith(`${base}/`))
        }
        if (params.globs?.some((g) => g.includes('*.md')))
          rels = rels.filter((r) => r.endsWith('.md'))
        rels.sort()
        return { files: rels.map((path) => ({ path })), truncated: false }
      }
    )
    const realpath = vi.fn(async (path: string) => norm(path))
    const grep = vi.fn(async () => ({ matches: [] }))
    const readLink = vi.fn(async () => ({ is_symlink: false }))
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
      readLink
    }
    const spies = [
      stat,
      readBytes,
      readStream,
      writeBytes,
      readdir,
      remove,
      rename,
      listFiles,
      realpath
    ]
    return {
      client,
      files,
      dirs,
      putFile,
      writeBytes,
      remove,
      readBytes,
      readStream,
      listFiles,
      rename,
      stat,
      textOf: (p: string) => {
        const f = files.get(norm(p))
        return f ? new TextDecoder().decode(f.bytes) : undefined
      },
      spies,
      reset() {
        files.clear()
        dirs.clear()
        dirs.add('/')
        for (const s of spies) s.mockClear()
      }
    }
  }

  const hostFs = makeClient()
  const unkernelFs = makeClient()
  let status: { phase: 'idle' | 'running' | 'error'; error?: string } = { phase: 'idle' }
  const mkDriver = (c: { client: unknown }) => ({
    getStatus: vi.fn(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return c.client
    }),
    mountWorkspace: vi.fn(async (key: string) => `/workspace/${key}`),
    unmountWorkspace: vi.fn(async () => undefined),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  })
  const hostDriver = mkDriver(hostFs)
  const unkernelDriver = mkDriver(unkernelFs)
  const indexedOpen = vi.fn()
  const indexedDelete = vi.fn()
  const readNativeBasePath = vi.fn(async () => `${HOST_BASE}/`)

  return {
    hostFs,
    unkernelFs,
    hostDriver,
    unkernelDriver,
    indexedOpen,
    indexedDelete,
    readNativeBasePath,
    files: new Map<string, string>(),
    runtimes: [] as IosKnowledgeRuntime[],
    sessionDeps: [] as SessionHostDeps[],
    hosts: [] as SessionHost[],
    viewServers: [] as ViewServer[],
    catalogs: [] as IosSessionCatalog[],
    aclDeps: undefined as unknown as AsyncSessionAclHostDeps,
    aclServices: [] as AsyncSessionAclService[],
    wrapSecurity: undefined as undefined | ((ctx: SecurityContext) => SecurityContext),
    openDurableHook: undefined as undefined | ((id: string) => Promise<DurableSession>),
    gates: [] as Array<() => void>
  }
})
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: (name: string) =>
    name === 'ShuviXFs'
      ? { basePath: async () => ({ path: `${HOST_BASE}/` }) }
      : { openExternal: vi.fn(async () => ({ success: true })) }
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', async () => {
  const { MemoryStorage } = await import('@earendil-works/pi-durable')
  mocks.indexedOpen.mockImplementation(async () => new MemoryStorage())
  mocks.indexedDelete.mockImplementation(async () => undefined)
  return { IndexedDbStorage: { open: mocks.indexedOpen, delete: mocks.indexedDelete } }
})

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.unkernelDriver
}))
vi.mock('../iosHostExecdDriver', () => ({
  iosHostExecdDriver: mocks.hostDriver,
  readNativeShuvixBasePath: mocks.readNativeBasePath
}))
vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (p: string) => mocks.files.get(p) ?? null),
  writeHostText: vi.fn(async (p: string, text: string) => {
    mocks.files.set(p, text)
  }),
  removeHostFile: vi.fn(async (p: string) => {
    mocks.files.delete(p)
  }),
  listHostDir: vi.fn(async (relPath = '') => {
    const normalized = relPath.replace(/^\/+|\/+$/g, '')
    const prefix = normalized ? `${normalized}/` : ''
    const seen = new Map<string, boolean>()
    for (const key of mocks.files.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash < 0) {
        if (!seen.has(rest)) seen.set(rest, false)
      } else seen.set(rest.slice(0, slash), true)
    }
    return [...seen.entries()].map(([name, isDirectory]) => ({ name, isDirectory }))
  })
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      mocks.sessionDeps.push(deps)
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      const origOpen = host.open.bind(host)
      host.open = (async (id: string) =>
        mocks.openDurableHook ? mocks.openDurableHook(id) : origOpen(id)) as typeof host.open
      return host
    }),
    createViewServer: vi.fn((opts: Parameters<typeof actual.createViewServer>[0]) => {
      const vs = actual.createViewServer(opts)
      mocks.viewServers.push(vs)
      return vs
    })
  }
})

vi.mock('../iosSessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../iosSessions')>()
  return {
    ...actual,
    createIosSessionCatalog: vi.fn(
      async (opts: Parameters<typeof actual.createIosSessionCatalog>[0]) => {
        const catalog = await actual.createIosSessionCatalog(opts)
        mocks.catalogs.push(catalog)
        return catalog
      }
    )
  }
})
vi.mock('../iosAcl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../iosAcl')>()
  return {
    ...actual,
    createIosSessionAclService: vi.fn(async (deps: AsyncSessionAclHostDeps) => {
      mocks.aclDeps = deps
      const svc = await actual.createIosSessionAclService(deps)
      mocks.aclServices.push(svc)
      return svc
    })
  }
})

vi.mock('../iosKnowledgeRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../iosKnowledgeRuntime')>()
  class Capturing extends actual.IosKnowledgeRuntime {
    constructor(deps: ConstructorParameters<typeof actual.IosKnowledgeRuntime>[0]) {
      super(deps)
      mocks.runtimes.push(this)
    }
  }
  return { ...actual, IosKnowledgeRuntime: Capturing }
})

vi.mock('../iosSecurity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../iosSecurity')>()
  return {
    ...actual,
    createIosSecurityContext: vi.fn(
      (deps: Parameters<typeof actual.createIosSecurityContext>[0]) => {
        const ctx = actual.createIosSecurityContext(deps)
        return mocks.wrapSecurity ? mocks.wrapSecurity(ctx) : ctx
      }
    )
  }
})

import { createIosWindowApi } from '../iosApiBridge'

function seedProjectFile(rows: Array<Partial<Project> & { id: string; name: string }>): void {
  const full: Project[] = rows.map(
    (r, i) =>
      ({
        path: `/work/${r.id}`,
        systemPrompt: '',
        settings: {},
        archivedAt: 0,
        createdAt: 100 + i,
        updatedAt: 100 + i,
        ...r
      }) as Project
  )
  mocks.files.set('ios-projects.json', JSON.stringify(full, null, 2))
}

beforeAll(async () => {
  await initShellParser(loadShellParserWasmFromNodeModules())
})

beforeEach(() => {
  mocks.files.clear()
  mocks.runtimes.length = 0
  mocks.sessionDeps.length = 0
  mocks.hosts.length = 0
  mocks.viewServers.length = 0
  mocks.catalogs.length = 0
  mocks.aclServices.length = 0
  mocks.wrapSecurity = undefined
  mocks.openDurableHook = undefined
  mocks.hostFs.reset()
  mocks.unkernelFs.reset()
  for (const fn of [mocks.indexedOpen, mocks.indexedDelete, mocks.readNativeBasePath])
    fn.mockClear()
  for (const d of [mocks.hostDriver, mocks.unkernelDriver])
    for (const fn of Object.values(d)) fn.mockClear()
  mocks.files.set('ios-settings.json', JSON.stringify({ 'general.language': 'en' }))
  mocks.files.set(
    'ios-state.json',
    JSON.stringify({ unreadSessionIds: [], aclEntries: [], pendingSessionDeletions: [] })
  )
  vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)
})

afterEach(async () => {
  for (const release of mocks.gates.splice(0)) release()
  for (const rt of mocks.runtimes.splice(0)) rt.manager.dispose()
  for (const vs of mocks.viewServers.splice(0)) await vs.dispose().catch(() => undefined)
  for (const h of mocks.hosts.splice(0)) await h.closeAll().catch(() => undefined)
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function setupBridge() {
  const api = (await createIosWindowApi()) as unknown as ShuviXAPI
  await api.knowledge.list()
  const rt = mocks.runtimes.at(-1)!
  await rt.init()
  clearRuntimeSpies()
  return {
    api,
    rt,
    sessionDeps: mocks.sessionDeps.at(-1)!,
    host: mocks.hosts.at(-1)!,
    catalog: mocks.catalogs.at(-1)!,
    aclDeps: mocks.aclDeps,
    acl: mocks.aclServices.at(-1)!
  }
}

function clearRuntimeSpies(): void {
  for (const s of [...mocks.hostFs.spies, ...mocks.unkernelFs.spies]) s.mockClear()
}
function seedEphRow(
  rt: IosKnowledgeRuntime,
  id: string,
  settings: Session['settings'],
  extra: Partial<Session> = {}
): Session {
  const row = prepareNewSession({
    id,
    title: extra.title ?? 'Librarian',
    defaultTitle: 'Librarian',
    projectId: extra.projectId ?? null,
    parentId: null,
    now: Date.now(),
    settings
  })
  rt.ephemeral.rows.set(id, row)
  return row
}

function adminBinding(bundle = 'knowledge/notes', baseAlias = 'notes') {
  return { bundle, baseAlias, label: `knowledge base "${baseAlias}"` }
}

function makeJob(opts: {
  bundle?: string
  dir: string
  baseAlias?: string
  finish?: KnowledgeAdminJob['finish']
}): KnowledgeAdminJob {
  const baseAlias = opts.baseAlias ?? 'notes'
  const label = `knowledge base "${baseAlias}"`
  return {
    kind: 'submit',
    submission: {
      base: baseAlias,
      label,
      bundleDir: opts.dir,
      content: 'fact',
      submittedBy: 'shuvix-work/t'
    },
    target: { bundle: opts.bundle ?? 'knowledge/notes', dir: opts.dir, label },
    baseAlias,
    prepare: async () => `prompt ${baseAlias}`,
    finish: opts.finish ?? (async () => ({}))
  }
}

function okfDoc(title: string, body: string): string {
  return `---\nshuvix: okf v0.2\ntype: Memory\ntitle: ${title}\ndescription: about ${title}\nstatus: stable\n---\n\n${body}\n`
}

function fakeDurable(submitUser: ReturnType<typeof vi.fn>): DurableSession {
  return {
    closed: false,
    currentConversation: async () => ({ id: 1, entries: async () => ({ items: [] }) }),
    agentIdentity: () => ({
      profileName: 'knowledge-writer',
      getModelConfig: () => ({ model: 'm1' })
    }),
    submitUser
  } as unknown as DurableSession
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function flushUntil(cond: () => boolean, max = 5000): Promise<void> {
  for (let i = 0; i < max && !cond(); i++) await Promise.resolve()
}

async function callTool(
  tool: ToolRegistration,
  args: Record<string, unknown>,
  opts: { conversationId?: number; callId?: string } = {}
) {
  const out = await invokeTool(tool as unknown as InvokableTool, args as never, opts)
  return { result: out.result, text: resultText(out.result), isError: out.result.isError === true }
}

async function execPlainTool(
  tool: ToolRegistration,
  args: Record<string, unknown>,
  callId: string
) {
  return await tool.execute(
    args,
    { callId, taskId: 1, conversationId: 1 } as never,
    BACKGROUND_CONTEXT
  )
}

describe('iosApiBridge · 知识库与临时管理员接线', () => {
  it('BRK-01 host 环境对外不可见且不可设默认/创建/更新', async () => {
    const { api, catalog } = await setupBridge()
    const list = await api.runtimeEnv.list()
    expect(list.environments.every((e) => e.id !== 'host')).toBe(true)
    expect(Object.keys(list.statuses)).not.toContain('host')
    expect(list.defaultEnvironmentId).toBe('ios-alpine')

    const def = await api.runtimeEnv.setDefault('host')
    expect(def.defaultEnvironmentId).toBe('ios-alpine')
    expect((await api.runtimeEnv.list()).defaultEnvironmentId).toBe('ios-alpine')

    const created = await api.session.create({ title: 'S', runtimeEnvId: 'host' })
    expect(created.settings.runtimeEnvId).toBe('ios-alpine')
    expect(catalog.getById(created.id)?.settings.runtimeEnvId).toBe('ios-alpine')

    await expect(
      api.session.updateRuntimeEnv({ id: created.id, runtimeEnvId: 'host' })
    ).resolves.toEqual({ success: true })
    expect(catalog.getById(created.id)?.settings.runtimeEnvId).toBe('ios-alpine')
    expect((await api.session.getById(created.id))?.settings.runtimeEnvId).toBe('ios-alpine')
  })

  it('BRK-02 sessionCatalog 对临时行 getById/has 可见，list/api.session.list/持久化文件不可见', async () => {
    const { api, rt, catalog } = await setupBridge()
    const real = await api.session.create({ title: 'Persistent row' })
    const ephId = 'eph-brk-02'
    seedEphRow(rt, ephId, {
      workingDirectory: `${USER_ROOT}/notes`,
      knowledgeLibrarian: adminBinding()
    })

    expect(catalog.getById(ephId)?.id).toBe(ephId)
    expect(catalog.has(ephId)).toBe(true)
    expect(catalog.list().some((r) => r.id === ephId)).toBe(false)
    const apiList = await api.session.list()
    expect(apiList.some((r) => r.id === real.id)).toBe(true)
    expect(apiList.some((r) => r.id === ephId)).toBe(false)
    expect(await api.session.getById(ephId)).not.toBeNull()

    for (const file of ['ios-sessions.json', 'ios-state.json']) {
      const raw = mocks.files.get(file) ?? ''
      expect(raw.length).toBeGreaterThan(0)
      expect(raw).not.toContain(ephId)
    }
  })

  it('BRK-03 sessionDeps 临时存储分支：存在性、共享底层 MemoryStorage、close 不摘除、未知拒绝', async () => {
    const { rt, sessionDeps } = await setupBridge()
    const ephId = 'eph-brk-03'
    seedEphRow(rt, ephId, {})
    expect(rt.ephemeral.storages.size).toBe(0)
    expect(await sessionDeps.storageExists(ephId)).toBe(true)
    expect(rt.ephemeral.storages.size).toBe(0)

    const v1 = await sessionDeps.openStorage(ephId)
    const v2 = await sessionDeps.openStorage(ephId)
    expect(rt.ephemeral.storages.size).toBe(1)
    const id1 = await v1.mintId()
    const id2 = await v2.mintId()
    expect(id1).not.toBe(id2)
    expect(rt.ephemeral.storages.size).toBe(1)

    await v1.close(BACKGROUND_CONTEXT)
    expect(rt.ephemeral.storages.has(ephId)).toBe(true)

    expect(await sessionDeps.storageExists('unknown-eph')).toBe(false)
    await expect(sessionDeps.openStorage('unknown-eph')).rejects.toThrow()
  })
  it('BRK-04 sessionDeps deleteStorage 临时/retired 只清内存，removeEphemeralSession 后彻底不可见', async () => {
    const { api, rt, sessionDeps } = await setupBridge()
    const real = await api.session.create({ title: 'Persist' })
    await sessionDeps.openStorage(real.id)
    expect(mocks.indexedOpen).toHaveBeenCalledTimes(1)
    mocks.indexedOpen.mockClear()
    mocks.indexedDelete.mockClear()

    const retiredId = 'eph-retired-04'
    rt.ephemeral.retired.add(retiredId)
    const { ephemeralStorageView } = await import('@shuvix/app-storage')
    ephemeralStorageView(rt.ephemeral, retiredId)
    await sessionDeps.deleteStorage(retiredId)
    expect(rt.ephemeral.storages.has(retiredId)).toBe(false)
    expect(mocks.indexedDelete).not.toHaveBeenCalled()

    const ephId = 'eph-brk-04'
    seedEphRow(rt, ephId, {})
    await sessionDeps.openStorage(ephId)
    expect(rt.ephemeral.storages.has(ephId)).toBe(true)

    await rt.removeEphemeralSession(ephId)
    expect(await sessionDeps.storageExists(ephId)).toBe(false)
    expect(sessionDeps.isEphemeral?.(ephId)).toBe(false)
    await expect(sessionDeps.openStorage(ephId)).rejects.toThrow()
    expect(mocks.indexedOpen).not.toHaveBeenCalled()
    expect(mocks.indexedDelete).not.toHaveBeenCalled()
  })

  it('BRK-05 aclService 对临时会话派生/授予只在内存、不落 ios-acl.json，删除后清空', async () => {
    const { api, rt, acl } = await setupBridge()
    const real = await api.session.create({ title: 'Persist for acl' })
    await acl.reconcileSession(real.id)
    expect(mocks.files.get('ios-acl.json')).toBeTruthy()

    const ephId = 'eph-acl-05'
    const bundleDir = `${USER_ROOT}/notes`
    mocks.hostFs.putFile(`${bundleDir}/a.md`, 'x')
    await rt.refreshDirSnapshot()
    seedEphRow(rt, ephId, { workingDirectory: bundleDir, knowledgeLibrarian: adminBinding() })

    await acl.reconcileSession(ephId)
    await acl.grantPath(ephId, '/extra', 'write')
    const shown = acl.entriesForDisplay(ephId)
    expect(shown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'workdir', target: bundleDir, access: 'write' }),
        expect.objectContaining({
          kind: 'resource',
          source: 'knowledge',
          target: knowledgeResourceUri('notes')
        }),
        expect.objectContaining({ target: '/extra', access: 'write' })
      ])
    )
    expect(mocks.files.get('ios-acl.json')!).not.toContain(ephId)

    await rt.removeEphemeralSession(ephId)
    expect(acl.entries(ephId)).toEqual([])
  })

  it('BRK-06 knowledge.list 接共享清单且先刷新快照（含直接写入的新库、内置库、无 user/ 前缀）', async () => {
    const { api, rt } = await setupBridge()
    mocks.hostFs.putFile(`${USER_ROOT}/notes/alpha.md`, 'alpha body')
    await rt.refreshDirSnapshot()
    mocks.hostFs.putFile(`${USER_ROOT}/fresh/f1.md`, 'fresh body')

    const res = await api.knowledge.list()
    expect(Object.keys(res).sort()).toEqual(
      ['bundleDirs', 'bundleNames', 'dirs', 'entries', 'root', 'userRoot'].sort()
    )
    expect(res.root).toBe(SHUVIX_ROOT)
    expect(res.userRoot).toBe(USER_ROOT)
    const paths = res.entries.map((e) => e.path)
    expect(paths).toContain('knowledge/notes/alpha.md')
    expect(paths).toContain('knowledge/fresh/f1.md')
    expect(paths.some((p) => p.startsWith('builtin/shuvix/'))).toBe(true)
    expect(paths.some((p) => p.startsWith('user/'))).toBe(false)
    expect(res.dirs).toContain('knowledge/fresh')
    expect(res.bundleDirs['builtin/shuvix']).toBeTruthy()
  })
  it('BRK-07 createBase/createFolder/createEntry 共享规则与 OKF 格式；保留名/重名/builtin 拒绝且内置零写', async () => {
    const { api } = await setupBridge()
    const base = await api.knowledge.createBase({ name: 'newlib' })
    expect(base.success).toBe(true)
    expect(base.id).toBe('knowledge/newlib')
    const folder = await api.knowledge.createFolder({ dir: base.id!, name: 'sub' })
    expect(folder.success).toBe(true)
    expect(folder.id).toBe('knowledge/newlib/sub')
    const entry = await api.knowledge.createEntry({ dir: base.id!, title: 'Alpha Topic' })
    expect(entry.success).toBe(true)
    expect(entry.id?.startsWith('knowledge/newlib/')).toBe(true)
    expect(entry.id?.endsWith('.md')).toBe(true)

    const abs = `${USER_ROOT}/newlib/${entry.id!.split('/').pop()}`
    const content = mocks.hostFs.textOf(abs)!
    expect(content).toContain('shuvix: okf v0.2')
    expect(content).toContain('type: Memory')
    expect(content).toContain('status: draft')
    const list = await api.knowledge.list()
    expect(list.entries.some((e) => e.path === entry.id)).toBe(true)

    expect((await api.knowledge.createBase({ name: 'project' })).success).toBe(false)
    expect((await api.knowledge.createBase({ name: 'shuvix' })).success).toBe(false)
    expect((await api.knowledge.createBase({ name: 'newlib' })).success).toBe(false)

    mocks.hostFs.writeBytes.mockClear()
    mocks.hostFs.remove.mockClear()
    expect((await api.knowledge.createFolder({ dir: 'builtin/shuvix', name: 'bad' })).success).toBe(
      false
    )
    expect((await api.knowledge.createEntry({ dir: 'builtin/shuvix', title: 'bad' })).success).toBe(
      false
    )
    expect(mocks.hostFs.writeBytes).not.toHaveBeenCalled()
    expect(mocks.hostFs.remove).not.toHaveBeenCalled()
    expect(
      [...mocks.hostFs.files.keys()].some(
        (p) => p.startsWith(`${BUILTIN_ROOT}/`) && p.includes('/bad')
      )
    ).toBe(false)
  })

  it('BRK-08 openNote notebookPath 复用与命名空间规则；files.read 分流 host readBytes 与内置手册', async () => {
    const { api } = await setupBridge()
    for (const p of ['knowledge/notes/a.md', 'projects/p1/a.md', 'bots/bk1/a.md']) {
      const first = await api.knowledge.openNote({ path: p, title: 'N' })
      expect(first.settings.notebookPath).toBe(p)
      const again = await api.knowledge.openNote({ path: p, title: 'N' })
      expect(again.id).toBe(first.id)
    }
    const b1 = await api.knowledge.openNote({ path: 'builtin/shuvix/agent-md.md' })
    const b2 = await api.knowledge.openNote({ path: 'agent-md.md' })
    expect(b1.settings.notebookPath?.startsWith('ios-builtin://knowledge/')).toBe(true)
    expect(b2.settings.notebookPath).toBe('ios-builtin://knowledge/agent-md.md')

    mocks.hostFs.putFile(`${USER_ROOT}/notes/a.md`, 'native note body')
    clearRuntimeSpies()
    const r1 = await api.files.read({ sessionId: '', path: 'knowledge/notes/a.md' })
    expect(r1.kind).toBe('text')
    if (r1.kind === 'text') expect(r1.content).toBe('native note body')
    expect(mocks.hostFs.readBytes.mock.calls.some(([p]) => p === `${USER_ROOT}/notes/a.md`)).toBe(
      true
    )

    mocks.hostFs.readBytes.mockClear()
    const r2 = await api.files.read({ sessionId: '', path: 'ios-builtin://knowledge/agent-md.md' })
    expect(r2.kind).toBe('text')
    if (r2.kind === 'text') expect(r2.content.length).toBeGreaterThan(50)
    expect(mocks.hostFs.readBytes).not.toHaveBeenCalled()
  })
  it('BRK-09 knowledge.baseOptions override 通道：候选剔保留名、selected/explicit 按 settings', async () => {
    const { api, catalog } = await setupBridge()
    mocks.hostFs.putFile(`${USER_ROOT}/notes/a.md`, 'note a')
    mocks.hostFs.putFile(`${USER_ROOT}/中文库/b.md`, 'note b')
    mocks.hostFs.putFile(`${USER_ROOT}/shuvix/bad.md`, 'reserved dir')
    const s1 = await api.session.create({ title: 'S1' })
    await catalog.updateSettings(s1.id, { knowledgeBases: ['notes'] })
    const s2 = await api.session.create({ title: 'S2' })
    await catalog.updateSettings(s2.id, { knowledgeBases: [] })
    const s3 = await api.session.create({ title: 'S3' })

    const r1 = await api.knowledge.baseOptions({ sessionId: s1.id })
    const names = r1.options.map((o) => o.name)
    expect(names).toEqual(expect.arrayContaining(['notes', '中文库']))
    expect(names).not.toContain('shuvix')
    expect(names).not.toContain('project')
    expect(names).not.toContain('bot')
    expect(r1.selected).toEqual(['notes'])
    expect(r1.explicit).toBe(true)

    const r2 = await api.knowledge.baseOptions({ sessionId: s2.id })
    expect(r2.selected).toEqual([])
    expect(r2.explicit).toBe(true)
    const r3 = await api.knowledge.baseOptions({ sessionId: s3.id })
    expect(r3).toMatchObject({ selected: [], explicit: false })

    for (const empty of [await api.knowledge.baseOptions(), await api.knowledge.baseOptions({})]) {
      expect(empty.selected).toEqual([])
      expect(empty.explicit).toBe(false)
      expect(empty.options.map((o) => o.name).sort()).toEqual([...names].sort())
    }
  })

  it('BRK-10 mentions.listKnowledgeEntries 只列启用库且字段完整', async () => {
    const { api, catalog } = await setupBridge()
    mocks.hostFs.putFile(`${USER_ROOT}/enabledLib/doc.md`, '# Enabled Heading\n\nbody')
    mocks.hostFs.putFile(`${USER_ROOT}/disabledLib/other.md`, '# Disabled Heading\n\nbody')
    const s = await api.session.create({ title: 'Mentions' })
    await catalog.updateSettings(s.id, { knowledgeBases: ['enabledLib'] })

    const list = await api.mentions.listKnowledgeEntries({ sessionId: s.id })
    expect(list.length).toBeGreaterThan(0)
    for (const item of list) {
      for (const field of [item.path, item.bundlePath, item.baseName, item.bundleLabel]) {
        expect(typeof field).toBe('string')
        expect(field.length).toBeGreaterThan(0)
      }
    }
    expect(
      list.some((i) => i.baseName === 'enabledLib' && i.path.startsWith('knowledge/enabledLib/'))
    ).toBe(true)
    expect(list.some((i) => i.baseName === 'disabledLib' || i.path.includes('disabledLib'))).toBe(
      false
    )
  })

  it('BRK-11 knowledge.listLibrarians 初始空、投递挂起后返回非空摘要且临时 id 不在 session.list', async () => {
    const { api, rt } = await setupBridge()
    expect(await api.knowledge.listLibrarians()).toEqual([])

    const g = deferred<{ error: string }>()
    mocks.gates.push(() => g.resolve({ error: 'cleanup' }))
    const submitUser = vi.fn(async () => g.promise)
    mocks.openDurableHook = async () => fakeDurable(submitUser)
    const ticket = rt.manager.enqueue(
      makeJob({ dir: `${USER_ROOT}/notes`, bundle: 'knowledge/notes' }),
      {
        call: undefined,
        toolCallId: 'tc-brk-11'
      }
    )
    await flushUntil(() => submitUser.mock.calls.length === 1)
    for (let i = 0; i < 10; i++) await Promise.resolve()

    const list = await api.knowledge.listLibrarians()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ bundle: 'knowledge/notes', busy: true })
    expect(typeof list[0].sessionId).toBe('string')
    const sessions = await api.session.list()
    expect(sessions.some((s) => s.id === list[0].sessionId)).toBe(false)
    expect(await api.session.getById(list[0].sessionId)).not.toBeNull()

    g.resolve({ error: 'stop' })
    await ticket.done
  })
  it('BRK-12 built knowledge 工具普通与管理员 built tools 均存在，读走 host client 不碰 unkernel', async () => {
    const { api, rt, sessionDeps, catalog } = await setupBridge()
    mocks.hostFs.putFile(`${USER_ROOT}/notes/doc.md`, okfDoc('ReadDoc', 'Body secret text'))
    const work = await api.session.create({ title: 'Work' })
    await catalog.updateSettings(work.id, { knowledgeBases: ['notes'] })
    seedEphRow(rt, 'admin-brk-12', {
      workingDirectory: `${USER_ROOT}/notes`,
      knowledgeLibrarian: adminBinding()
    })

    const normalTools = await sessionDeps.toolHost.buildBuiltinTools({
      sessionId: work.id,
      sandboxed: true
    })
    const adminTools = await sessionDeps.toolHost.buildBuiltinTools({
      sessionId: 'admin-brk-12',
      sandboxed: true
    })
    const knowledge = normalTools.find((t) => t.name === 'knowledge')
    expect(knowledge).toBeDefined()
    expect(adminTools.some((t) => t.name === 'knowledge')).toBe(true)

    clearRuntimeSpies()
    const listed = await callTool(knowledge!, { action: 'list', base: 'notes' })
    const read = await callTool(knowledge!, { action: 'read', base: 'notes', entry: '/doc.md' })
    expect(listed.isError).toBe(false)
    expect(read.isError).toBe(false)
    expect(read.text).toContain('Body secret text')
    expect(mocks.hostFs.listFiles.mock.calls.length).toBeGreaterThan(0)
    expect(mocks.hostFs.readStream.mock.calls.length).toBeGreaterThan(0)
    expect(mocks.unkernelFs.listFiles).not.toHaveBeenCalled()
    expect(mocks.unkernelFs.readStream).not.toHaveBeenCalled()
    expect(mocks.unkernelFs.readBytes).not.toHaveBeenCalled()
  })

  it('BRK-13 resolveAgentConfig 管理员档案隔离与普通 work profile.tools', async () => {
    const { api, sessionDeps, rt } = await setupBridge()
    const bundleDir = `${USER_ROOT}/notes`
    seedEphRow(rt, 'admin-brk-13', {
      workingDirectory: bundleDir,
      knowledgeLibrarian: adminBinding(),
      agentProfile: 'work',
      enabledTools: ['bash'],
      runtimeEnvId: 'host'
    })
    const cfg = await sessionDeps.resolveAgentConfig('admin-brk-13')
    expect(cfg.profile.name).toBe('knowledge-writer')
    for (const name of ['knowledge', 'next', 'read', 'write'])
      expect(cfg.profile.tools).toContain(name)
    expect(cfg.profile.tools).not.toContain('bash')
    expect(cfg.toolOverlay).toEqual([])
    expect(cfg.cwd).toBe(bundleDir)

    const work = await api.session.create({ title: 'Normal work' })
    const workCfg = await sessionDeps.resolveAgentConfig(work.id)
    expect(workCfg.profile.tools).toContain('knowledge')
    expect(workCfg.profile.tools).not.toContain('next')
  })

  it('BRK-14 执行 client 按会话路由 + recordFileToolChange：管理员落 host 原生盘、普通落 unkernel', async () => {
    const { api, rt, sessionDeps } = await setupBridge()
    const bundleDir = `${USER_ROOT}/notes`
    mocks.hostFs.putFile(`${bundleDir}/init.md`, 'init')
    await rt.refreshDirSnapshot()
    seedEphRow(rt, 'admin-brk-14', {
      workingDirectory: bundleDir,
      knowledgeLibrarian: adminBinding()
    })
    const recordSpy = vi.spyOn(rt, 'recordFileToolChange').mockImplementation(() => undefined)

    const adminTools = await sessionDeps.toolHost.buildBuiltinTools({
      sessionId: 'admin-brk-14',
      sandboxed: true
    })
    const pick = (tools: readonly ToolRegistration[], name: string) =>
      tools.find((t) => t.name === name)!
    clearRuntimeSpies()
    await execPlainTool(pick(adminTools, 'write'), { path: 'a.md', content: 'hello world' }, 'c-w')
    await execPlainTool(
      pick(adminTools, 'edit'),
      { path: 'a.md', oldText: 'world', newText: 'ios' },
      'c-e'
    )
    await execPlainTool(pick(adminTools, 'move'), { from: 'a.md', to: 'b.md' }, 'c-m')
    await execPlainTool(pick(adminTools, 'delete'), { path: 'b.md' }, 'c-d')

    expect(mocks.hostFs.textOf(`${bundleDir}/a.md`)).toBeUndefined()
    expect(mocks.hostFs.textOf(`${bundleDir}/b.md`)).toBeUndefined()
    expect(recordSpy.mock.calls.map((c) => c[0])).toEqual([
      { portPath: `${bundleDir}/a.md`, kind: 'write' },
      { portPath: `${bundleDir}/a.md`, kind: 'edit' },
      { portPath: `${bundleDir}/a.md`, kind: 'delete' },
      { portPath: `${bundleDir}/b.md`, kind: 'write' },
      { portPath: `${bundleDir}/b.md`, kind: 'delete' }
    ])
    expect(mocks.unkernelFs.writeBytes).not.toHaveBeenCalled()
    expect(mocks.unkernelFs.rename).not.toHaveBeenCalled()
    expect(mocks.unkernelFs.remove).not.toHaveBeenCalled()

    const normal = await api.session.create({ title: 'Normal write' })
    const normalWrite = pick(
      await sessionDeps.toolHost.buildBuiltinTools({ sessionId: normal.id, sandboxed: true }),
      'write'
    )
    recordSpy.mockClear()
    clearRuntimeSpies()
    await execPlainTool(normalWrite, { path: 'n.md', content: 'sandbox' }, 'c-wn')
    expect(mocks.unkernelFs.textOf(`/workspace/session-${normal.id}/n.md`)).toBe('sandbox')
    expect(mocks.hostFs.textOf(`${bundleDir}/n.md`)).toBeUndefined()
    expect(recordSpy).not.toHaveBeenCalled()
  })
  it('BRK-15 promptHost.resolveKnowledgeBases 与共享 guide 一致、librarian 单库隔离、异常回空串', async () => {
    const { api, rt, sessionDeps, catalog } = await setupBridge()
    mocks.hostFs.putFile(`${USER_ROOT}/notes/a.md`, okfDoc('Notes A', 'body'))
    mocks.hostFs.putFile(`${USER_ROOT}/otherlib/o.md`, okfDoc('Other O', 'body'))
    const s = await api.session.create({ title: 'Guide s' })
    await catalog.updateSettings(s.id, { knowledgeBases: ['notes'] })
    const libId = 'lib-brk-15'
    seedEphRow(rt, libId, { knowledgeLibrarian: adminBinding('knowledge/notes', 'notes') })

    const resolve = sessionDeps.promptHost?.resolveKnowledgeBases
    expect(typeof resolve).toBe('function')
    const got = await resolve!(s.id)
    await rt.refreshDirSnapshot()
    expect(got).toBe(renderKnowledgeGuide(await rt.core.enabledBaseGuide(s.id)))

    const libGuide = await resolve!(libId)
    expect(libGuide).toBe(renderKnowledgeGuide(await rt.core.enabledBaseGuide(libId)))
    expect((await rt.core.enabledBaseGuide(libId)).map((b) => b.name)).toEqual(['notes'])
    expect(libGuide).not.toContain('otherlib')

    vi.spyOn(rt.core, 'enabledBaseGuide').mockRejectedValueOnce(new Error('guide boom'))
    await expect(resolve!(s.id)).resolves.toBe('')
  })

  it('BRK-16 aclDeps.derivePathEntries 管理员/普通 workdir 与知识库资源行', async () => {
    const { api, rt, aclDeps, catalog } = await setupBridge()
    mocks.hostFs.putFile(`${USER_ROOT}/notes/a.md`, 'note')
    await rt.refreshDirSnapshot()
    const bundleDir = `${USER_ROOT}/notes`
    seedEphRow(rt, 'admin-brk-16', {
      workingDirectory: bundleDir,
      knowledgeLibrarian: adminBinding()
    })
    const work = await api.session.create({ title: 'Derive work' })
    await catalog.updateSettings(work.id, {
      knowledgeBases: ['notes'],
      workingDirectory: '/data/work-normal'
    })

    const adminEntries = aclDeps.derivePathEntries('admin-brk-16', [])
    expect(adminEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'workdir', target: bundleDir, access: 'write' }),
        expect.objectContaining({
          kind: 'resource',
          target: knowledgeResourceUri('notes'),
          sourceKey: 'notes'
        })
      ])
    )
    expect(knowledgeResourceUri('notes')).toBe('shuvix://knowledge/notes')

    const workEntries = aclDeps.derivePathEntries(work.id, [])
    expect(workEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'workdir',
          target: '/data/work-normal',
          access: 'write'
        }),
        expect.objectContaining({ target: 'shuvix://knowledge/notes' })
      ])
    )
  })

  it('BRK-17 跨项目库读/迁移过路径权限门（enforcePath 收到 read/write + dir，deny 时工具报错不泄露目录）', async () => {
    const enforcePathSpy = vi.fn()
    mocks.wrapSecurity = (ctx) => ({
      ...ctx,
      enforcePath: enforcePathSpy as unknown as SecurityContext['enforcePath']
    })
    seedProjectFile([{ id: 'p2', name: 'Other' }])
    const { api, rt, catalog } = await setupBridge()
    mocks.hostFs.putFile(`${SHUVIX_ROOT}/projects/p2/old.md`, okfDoc('Old Doc', 'old content'))
    mocks.hostFs.putFile(`${USER_ROOT}/notes/n.md`, okfDoc('N Doc', 'n content'))
    await rt.refreshDirSnapshot()
    const sourceDir = `${SHUVIX_ROOT}/projects/p2`
    const work = await api.session.create({ title: 'Cross proj' })
    await catalog.updateSettings(work.id, { knowledgeBases: ['notes'] })
    const tools = await mocks.sessionDeps
      .at(-1)!
      .toolHost.buildBuiltinTools({ sessionId: work.id, sandboxed: true })
    const knowledge = tools.find((t) => t.name === 'knowledge')!

    enforcePathSpy.mockImplementation(async () => undefined)
    await callTool(knowledge, { action: 'list', project: 'Other' }, { callId: 'ep-list-ok' })
    expect(enforcePathSpy.mock.calls.some(([m, p]) => m === 'read' && p === sourceDir)).toBe(true)

    enforcePathSpy.mockClear()
    await callTool(
      knowledge,
      { action: 'read', project: 'Other', entry: '/old.md' },
      { callId: 'ep-read-ok' }
    )
    expect(enforcePathSpy.mock.calls.some(([m, p]) => m === 'read' && p === sourceDir)).toBe(true)

    enforcePathSpy.mockClear()
    enforcePathSpy.mockImplementation(async () => {
      throw new Error('denied by user')
    })
    for (const args of [
      { action: 'list', project: 'Other' },
      { action: 'read', project: 'Other', entry: '/old.md' },
      { action: 'migrate', project: 'Other', entries: ['old.md'], base: 'notes' }
    ]) {
      const r = await callTool(knowledge, args, { callId: 'ep-deny' })
      expect(r.isError).toBe(true)
      expect(r.text).toContain('denied by user')
      expect(r.text).not.toContain(sourceDir)
    }
    expect(enforcePathSpy.mock.calls.some(([m, p]) => m === 'write' && p === sourceDir)).toBe(true)
    expect(await api.knowledge.listLibrarians()).toEqual([])
  })

  it('I01 openOrCreateLibrarian 先刷新目录快照再解析目标并返回管理员 sessionId', async () => {
    const { api, rt } = await setupBridge()
    mocks.hostFs.putFile(`${USER_ROOT}/fresh/f1.md`, 'fresh body')
    const refreshSpy = vi.spyOn(rt, 'refreshDirSnapshot')
    const targetSpy = vi.spyOn(rt.core, 'librarianTargetForBundle')
    const openSpy = vi
      .spyOn(rt.manager, 'openOrCreateLibrarianSession')
      .mockResolvedValue('sess-ios-1')

    const result = await api.knowledge.openOrCreateLibrarian({ bundle: 'knowledge/fresh' })
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(targetSpy).toHaveBeenCalledWith('knowledge/fresh')
    expect(refreshSpy.mock.invocationCallOrder[0]).toBeLessThan(
      targetSpy.mock.invocationCallOrder[0]
    )
    const resolvedTarget = targetSpy.mock.results[0]?.value
    expect(resolvedTarget).not.toBeNull()
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ bundle: 'knowledge/fresh' }))
    expect(result).toEqual({ sessionId: 'sess-ios-1' })
  })

  it('I02 openOrCreateLibrarian 对内置库与不存在的库拒绝且不调用 manager', async () => {
    const { api, rt } = await setupBridge()
    const openSpy = vi.spyOn(rt.manager, 'openOrCreateLibrarianSession')
    for (const bundle of ['builtin/shuvix', 'knowledge/no-such-lib']) {
      await expect(api.knowledge.openOrCreateLibrarian({ bundle })).rejects.toThrow(
        'Knowledge base not found or does not support a librarian'
      )
    }
    expect(openSpy).not.toHaveBeenCalled()
  })
})
