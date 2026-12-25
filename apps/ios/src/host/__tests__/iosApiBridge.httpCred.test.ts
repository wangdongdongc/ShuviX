import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildGitToolDescription,
  GIT_OPS,
  initShellParser,
  type SessionHost,
  type SessionHostDeps,
  type ViewServer
} from '@shuvix/agent-runtime'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'
import { iosShellParser } from '../iosShellParser'
import { resolveIosBuiltinAgentProfile } from '../iosBuiltinRegistries'

const HOST_BASE = '/native/Documents/shuvix'

const mocks = vi.hoisted(() => {
  const norm = (p: string): string => {
    const s = String(p)
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
    return s.length > 1 ? s.replace(/\/+$/, '') : s
  }
  const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
  function makeFsClient() {
    const files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
    const dirs = new Set<string>(['/'])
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
        mtimeMs: 1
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
          mtime_ms: 1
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
    const readBytes = vi.fn(async (path: string, offset = 0) => {
      const f = files.get(norm(path))
      if (!f) throw enoent(path)
      return {
        data: f.bytes.slice(offset),
        eof: true,
        bytes_read: f.bytes.byteLength - offset,
        total_size: f.bytes.byteLength
      }
    })
    const readStream = vi.fn((path: string) =>
      (async function* () {
        const f = files.get(norm(path))
        if (!f) throw enoent(path)
        yield f.bytes.slice()
      })()
    )
    const writeBytes = vi.fn(async (path: string, bytes: Uint8Array) => {
      putFile(path, bytes)
      return { bytes_written: bytes.byteLength, mtime_ms: 1 }
    })
    const readdir = vi.fn(async (path: string) => {
      if (!existsDir(norm(path))) throw enoent(path)
      return []
    })
    const remove = vi.fn(async (path: string) => {
      files.delete(norm(path))
    })
    const rename = vi.fn(async () => undefined)
    const listFiles = vi.fn(async () => ({ files: [], truncated: false }))
    const realpath = vi.fn(async (path: string) => norm(path))
    const grep = vi.fn(async () => ({ matches: [] }))
    const readLink = vi.fn(async () => ({ is_symlink: false }))
    return {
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
  }
  const unkernelClient = {
    ...makeFsClient(),
    netHttp: vi.fn(async (_req: Record<string, unknown>) => ({ status: 200, statusText: 'OK' }))
  }
  const hostClient = {
    ...makeFsClient(),
    netHttp: vi.fn(async (_req: Record<string, unknown>) => ({ status: 200, statusText: 'OK' }))
  }
  const mkDriver = (client: unknown) => ({
    getStatus: vi.fn(() => ({ phase: 'running' })),
    ensureClient: vi.fn(async () => client),
    stop: vi.fn(async () => undefined),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  })
  return {
    isNative: false,
    unkernelClient,
    hostClient,
    unkernelDriver: mkDriver(unkernelClient),
    hostDriver: mkDriver(hostClient),
    files: new Map<string, string>(),
    sessionDeps: [] as SessionHostDeps[],
    hosts: [] as SessionHost[],
    viewServers: [] as ViewServer[],
    indexedOpen: vi.fn(),
    indexedDelete: vi.fn(),
    readNativeBasePath: vi.fn(async () => `${HOST_BASE}/`)
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.isNative },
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
  listHostDir: vi.fn(async () => [])
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      mocks.sessionDeps.push(deps)
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      return host
    }),
    createViewServer: vi.fn((opts: Parameters<typeof actual.createViewServer>[0]) => {
      const vs = actual.createViewServer(opts)
      mocks.viewServers.push(vs)
      return vs
    })
  }
})

import { createIosWindowApi } from '../iosApiBridge'

async function setupBridge(): Promise<{ api: ShuviXAPI; sessionDeps: SessionHostDeps }> {
  const api = (await createIosWindowApi()) as unknown as ShuviXAPI
  const sessionDeps = mocks.sessionDeps.at(-1)
  if (!sessionDeps) throw new Error('SessionHostDeps not captured')
  return { api, sessionDeps }
}

describe('iosApiBridge httpCredential', () => {
  beforeAll(async () => {
    await initShellParser(loadShellParserWasmFromNodeModules())
  })

  beforeEach(() => {
    mocks.isNative = false
    mocks.files.clear()
    mocks.sessionDeps.length = 0
    mocks.hosts.length = 0
    mocks.viewServers.length = 0
    mocks.files.set('ios-settings.json', JSON.stringify({ 'general.language': 'en' }))
    mocks.files.set(
      'ios-state.json',
      JSON.stringify({ unreadSessionIds: [], aclEntries: [], pendingSessionDeletions: [] })
    )
    for (const d of [mocks.hostDriver, mocks.unkernelDriver]) d.ensureClient.mockClear()
    mocks.unkernelClient.netHttp.mockReset().mockResolvedValue({ status: 200, statusText: 'OK' })
    mocks.hostClient.netHttp.mockReset().mockResolvedValue({ status: 200, statusText: 'OK' })
    vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)
  })

  afterEach(async () => {
    for (const vs of mocks.viewServers.splice(0)) await vs.dispose().catch(() => undefined)
    for (const h of mocks.hosts.splice(0)) await h.closeAll().catch(() => undefined)
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('IC-01 add returns id and list returns hasSecret without secret field or plaintext', async () => {
    const { api } = await setupBridge()
    const { id } = await api.httpCredential.add({
      name: 'corp',
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok-preview-1'
    })
    expect(id).toBeTruthy()
    const list = await api.httpCredential.list()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id, hasSecret: true, host: 'git.corp' })
    expect(list[0]).not.toHaveProperty('secret')
    expect(JSON.stringify(list)).not.toContain('tok-preview-1')
  })

  it('IC-02 update with secret empty string preserves stored token for testConnection', async () => {
    const { api } = await setupBridge()
    const { id } = await api.httpCredential.add({
      name: 'corp',
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok-old'
    })
    expect(await api.httpCredential.update({ id, secret: '', description: 'updated' })).toEqual({
      success: true
    })
    const res = await api.httpCredential.testConnection({
      id,
      kind: 'bearer',
      host: 'git.corp',
      secret: ''
    })
    expect(res.success).toBe(true)
    expect(mocks.unkernelClient.netHttp.mock.calls[0]?.[0]).toMatchObject({
      headers: { authorization: 'Bearer tok-old' }
    })
  })

  it('IC-03 update with new secret replaces token used by subsequent testConnection', async () => {
    const { api } = await setupBridge()
    const { id } = await api.httpCredential.add({
      name: 'corp',
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok-old'
    })
    await api.httpCredential.update({ id, secret: 'tok-new' })
    await api.httpCredential.testConnection({ id, kind: 'bearer', host: 'git.corp', secret: '' })
    const headers = (
      mocks.unkernelClient.netHttp.mock.calls[0]?.[0] as
        | { headers?: Record<string, string> }
        | undefined
    )?.headers
    expect(headers).toEqual({ authorization: 'Bearer tok-new' })
    expect(JSON.stringify(headers)).not.toContain('tok-old')
  })

  it('IC-04 delete clears list and testing deleted id with empty secret fails before netHttp', async () => {
    const { api } = await setupBridge()
    const { id } = await api.httpCredential.add({
      name: 'corp',
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok-del'
    })
    await api.httpCredential.delete(id)
    expect(await api.httpCredential.list()).toEqual([])
    const res = await api.httpCredential.testConnection({
      id,
      kind: 'bearer',
      host: 'git.corp',
      secret: ''
    })
    expect(res.success).toBe(false)
    expect(mocks.unkernelClient.netHttp).not.toHaveBeenCalled()
  })

  it('IC-05 preview testConnection routes via unkernel client and probes info/refs URL', async () => {
    const { api } = await setupBridge()
    mocks.hostDriver.ensureClient.mockClear()
    mocks.unkernelDriver.ensureClient.mockClear()
    const res = await api.httpCredential.testConnection({
      kind: 'bearer',
      host: 'git.corp',
      pathPrefix: '/team',
      secret: 'tok',
      testRepoPath: 'org/repo.git'
    })
    expect(res).toMatchObject({ success: true, reachable: true, status: 200 })
    expect(mocks.unkernelDriver.ensureClient).toHaveBeenCalled()
    expect(mocks.hostDriver.ensureClient).not.toHaveBeenCalled()
    expect(mocks.unkernelClient.netHttp.mock.calls[0]?.[0]).toMatchObject({
      url: 'https://git.corp/team/org/repo.git/info/refs?service=git-upload-pack',
      method: 'GET',
      timeout_ms: 15000
    })
  })

  it('IC-06 maps 401, blocks non-local http with httpsOnly, and uses host execd when native', async () => {
    const { api } = await setupBridge()
    mocks.unkernelClient.netHttp.mockResolvedValueOnce({ status: 401, statusText: 'Unauthorized' })
    expect(
      await api.httpCredential.testConnection({ kind: 'bearer', host: 'git.corp', secret: 'tok' })
    ).toMatchObject({ success: false, reachable: true, status: 401 })

    mocks.unkernelClient.netHttp.mockClear()
    const blocked = await api.httpCredential.testConnection({
      scheme: 'http',
      httpsOnly: true,
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok'
    })
    expect(blocked.success).toBe(false)
    expect(blocked.error).toContain('HTTPS-only')
    expect(mocks.unkernelClient.netHttp).not.toHaveBeenCalled()

    mocks.hostDriver.ensureClient.mockClear()
    mocks.isNative = true
    const nativeRes = await api.httpCredential.testConnection({
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok-native'
    })
    expect(nativeRes.success).toBe(true)
    expect(mocks.hostDriver.ensureClient).toHaveBeenCalledTimes(1)
    expect(mocks.hostClient.netHttp).toHaveBeenCalledTimes(1)
  })

  it('IC-07 buildBuiltinTools exposes exactly one git tool describing fetch and push', async () => {
    const { api, sessionDeps } = await setupBridge()
    const work = await api.session.create({ title: 'Git tools' })
    const tools = await sessionDeps.toolHost.buildBuiltinTools({
      sessionId: work.id,
      sandboxed: true
    })
    const gitTools = tools.filter((t) => t.name === 'git')
    expect(gitTools).toHaveLength(1)
    expect(gitTools[0].description).toContain('fetch')
    expect(gitTools[0].description).toContain('push')
  })

  it('IC-08 knowledge-writer builtin profile has knowledge and git but no shell tools in zh/en/ja', () => {
    for (const lang of ['zh', 'en', 'ja']) {
      const profile = resolveIosBuiltinAgentProfile('knowledge-writer', lang)
      expect(profile.name).toBe('knowledge-writer')
      expect(profile.tools).toContain('knowledge')
      expect(profile.tools).toContain('git')
      expect(profile.tools).not.toContain('bash')
      expect(profile.tools).not.toContain('powershell')
    }
  })

  it('IC-09 rejects invalid name/host and duplicate name or scope without growing list', async () => {
    const { api } = await setupBridge()
    await api.httpCredential.add({
      name: 'one',
      kind: 'bearer',
      host: 'git.corp',
      pathPrefix: '/team',
      secret: 's1'
    })
    await expect(
      api.httpCredential.add({ name: ' ', kind: 'bearer', host: 'git.other', secret: 's' })
    ).rejects.toThrow()
    await expect(
      api.httpCredential.add({
        name: 'bad-host',
        kind: 'bearer',
        host: 'ssh://git.corp',
        secret: 's'
      })
    ).rejects.toThrow()
    await expect(
      api.httpCredential.add({ name: 'one', kind: 'bearer', host: 'git.other', secret: 's' })
    ).rejects.toThrow()
    await expect(
      api.httpCredential.add({
        name: 'two',
        kind: 'bearer',
        host: 'git.corp',
        pathPrefix: 'team',
        secret: 's'
      })
    ).rejects.toThrow()
    expect(await api.httpCredential.list()).toHaveLength(1)
  })

  it('IC-10 redacts secret echoed in netHttp rejection error', async () => {
    const { api } = await setupBridge()
    mocks.unkernelClient.netHttp.mockRejectedValueOnce(
      new Error('failed with tok-ios-secret-99 and tok-ios-secret-99 again')
    )
    const res = await api.httpCredential.testConnection({
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok-ios-secret-99'
    })
    expect(res.success).toBe(false)
    expect(res.error).toContain('***')
    expect(res.error).not.toContain('tok-ios-secret-99')
  })

  it('IC-11 git tool is replay unsafe with shared description and remote git actions', async () => {
    const { api, sessionDeps } = await setupBridge()
    const work = await api.session.create({ title: 'Git schema' })
    const tools = await sessionDeps.toolHost.buildBuiltinTools({
      sessionId: work.id,
      sandboxed: true
    })
    const gitTool = tools.find((t) => t.name === 'git')!
    expect(gitTool.replay).toBe('unsafe')
    expect(gitTool.description).toBe(buildGitToolDescription())
    const names = GIT_OPS.map((o) => o.name)
    for (const op of ['remote', 'fetch', 'merge', 'push', 'clone']) {
      expect(names).toContain(op)
      const usage = GIT_OPS.find((o) => o.name === op)!.usage
      expect(gitTool.description).toContain(usage)
    }
  })
})
