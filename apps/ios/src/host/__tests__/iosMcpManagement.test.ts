/**
 * iOS MCP 管理、运行时与工具勾选单测（TC-CAP-01/02、TC-RT-01..05、TC-MCP-01..08、TC-SEL-01..07）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import { InMemoryMcpServerDao, SettingsStore } from '@shuvix/app-storage'
import { McpManager, createSharedWebSearchMcpServer } from '@shuvix/agent-runtime'
import { createCredentialHandlers } from '../bridge/handlers/credentialHandlers'
import { createSystemHandlers } from '../bridge/handlers/systemHandlers'
import type { MobileHostContext } from '../bridge/hostContext'
import {
  DEFAULT_HOST_CAPABILITIES,
  IOS_HOST_CAPABILITIES,
  getHostCapabilities
} from '@shuvix/chat-protocol/hostCapabilities'
import type { McpServer } from '@shuvix/chat-protocol/types/mcp'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const settingsRows = new Map<string, string>()
  let nativePlatform = false
  let status: SandboxStatus = { phase: 'idle' }
  const fakeDb = {} as SqliteDatabase

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return {
        mcpListTools: vi.fn(async () => ({ tools: [] })),
        mcpCallTool: vi.fn(async () => ({ content: [], is_error: false })),
        mcpDisconnect: vi.fn(async () => ({ ok: true }))
      }
    }),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    settingsRows,
    driver,
    fakeDb,
    isNativePlatform: () => nativePlatform,
    setNativePlatform: (v: boolean) => {
      nativePlatform = v
    },
    openIosAppDatabase: vi.fn(async () => fakeDb),
    encryptSecret: vi.fn(async (plaintext: string) => `ios-enc:${plaintext}`),
    decryptSecret: vi.fn(async (stored: string) =>
      stored.startsWith('ios-enc:') ? stored.slice(8) : null
    ),
    findAllSettings: vi.fn(async () => Object.fromEntries(settingsRows)),
    upsertSetting: vi.fn(async (key: string, value: string) => {
      settingsRows.set(key, value)
    }),
    removeSetting: vi.fn(async (key: string) => {
      settingsRows.delete(key)
    }),
    reset() {
      nativePlatform = false
      files.clear()
      settingsRows.clear()
      status = { phase: 'idle' }
      this.openIosAppDatabase.mockClear()
      this.encryptSecret.mockClear()
      this.decryptSecret.mockClear()
      this.findAllSettings.mockClear()
      this.upsertSetting.mockClear()
      this.removeSetting.mockClear()
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.isNativePlatform() },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (path: string) => mocks.files.get(path) ?? null),
  writeHostText: vi.fn(async (path: string, text: string) => {
    mocks.files.set(path, text)
  }),
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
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
      } else {
        seen.set(rest.slice(0, slash), true)
      }
    }
    return [...seen.entries()]
      .map(([name, isDirectory]) => ({ name, isDirectory }))
      .sort((a, b) => a.name.localeCompare(b.name))
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

vi.mock('../iosAppDatabase', () => ({
  openIosAppDatabase: mocks.openIosAppDatabase
}))

vi.mock('../iosProviderSecrets', () => ({
  createIosProviderSecretCodec: () => ({
    encrypt: mocks.encryptSecret,
    decrypt: mocks.decryptSecret
  })
}))

vi.mock('../iosSettings', async () => {
  const { SettingsStore: Store } = await import('@shuvix/app-storage')
  return {
    createIosSettingsStore: vi.fn(async (defaults: Record<string, string>) => {
      const store = new Store(
        {
          findAll: mocks.findAllSettings,
          upsert: mocks.upsertSetting,
          remove: mocks.removeSetting
        },
        defaults
      )
      await store.init()
      return store
    })
  }
})

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      return registry
    })
  }
})

import { IosMcpRuntime } from '../iosMcpServers'
import { createIosWindowApi } from '../iosApiBridge'

void SettingsStore

function makeServer(overrides: Partial<McpServer> & { id: string; name: string }): McpServer {
  const now = 1_700_000_000_000
  return {
    type: 'http',
    command: '',
    args: '[]',
    env: '{}',
    url: 'https://mcp.example.com/rpc',
    headers: '{}',
    metadata: '{}',
    isEnabled: 1,
    isBuiltin: 0,
    cachedTools: '[]',
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

beforeEach(() => {
  vi.restoreAllMocks()
  mocks.reset()
})

// ============================================================================
// A. 宿主能力矩阵（TC-CAP-01 .. TC-CAP-02）
// ============================================================================

describe('Host capabilities matrix (TC-CAP-01 .. TC-CAP-02)', () => {
  it('TC-CAP-01: DEFAULT_HOST_CAPABILITIES and IOS_HOST_CAPABILITIES expose expected MCP and projectExtensions flags', () => {
    expect(DEFAULT_HOST_CAPABILITIES.mcpExternal).toBe(true)
    expect(DEFAULT_HOST_CAPABILITIES.mcpStdio).toBe(true)
    expect(DEFAULT_HOST_CAPABILITIES.projectExtensions).toBe(true)

    expect(IOS_HOST_CAPABILITIES.mcpExternal).toBe(true)
    expect(IOS_HOST_CAPABILITIES.mcpStdio).toBe(true)
    expect(IOS_HOST_CAPABILITIES.projectExtensions).toBe(true)
  })

  it('TC-CAP-02: getHostCapabilities() returns a fresh copy of defaults and overrides only specified keys', () => {
    const copy = getHostCapabilities()
    expect(copy).toEqual(DEFAULT_HOST_CAPABILITIES)
    expect(copy).not.toBe(DEFAULT_HOST_CAPABILITIES)
    copy.mcpStdio = false
    expect(DEFAULT_HOST_CAPABILITIES.mcpStdio).toBe(true)

    const partial = getHostCapabilities({ mcpStdio: false })
    expect(partial).toEqual({ ...DEFAULT_HOST_CAPABILITIES, mcpStdio: false })
    expect(partial.mcpExternal).toBe(true)
    expect(partial.projectExtensions).toBe(true)
  })
})

// ============================================================================
// B. iOS MCP 运行时（TC-RT-01 .. TC-RT-05）
// ============================================================================

describe('IosMcpRuntime (TC-RT-01 .. TC-RT-05)', () => {
  it('TC-RT-01: listInfo() reflects cachedTools count even while disconnected', async () => {
    const store = new InMemoryMcpServerDao()
    await store.insert(
      makeServer({
        id: 'mcp-docs',
        name: 'docs',
        cachedTools: JSON.stringify([
          { name: 'search', description: 'search docs', inputSchema: {} },
          { name: 'read', description: 'read page', inputSchema: {} }
        ])
      })
    )
    const runtime = new IosMcpRuntime(store)
    await runtime.initialize()

    const list = runtime.listInfo()
    expect(list).toHaveLength(1)
    expect(list[0].status).toBe('disconnected')
    expect(list[0].toolCount).toBe(2)
  })

  it('TC-RT-02: listInfo() degrades malformed or non-array cachedTools to toolCount 0 without throwing', async () => {
    const store = new InMemoryMcpServerDao()
    const cases = [
      { id: 's-empty', name: 'empty', cachedTools: '', createdAt: 1 },
      { id: 's-bad', name: 'bad', cachedTools: '{bad', createdAt: 2 },
      { id: 's-obj', name: 'obj', cachedTools: '{}', createdAt: 3 },
      { id: 's-str', name: 'str', cachedTools: '"abc"', createdAt: 4 }
    ]
    for (const c of cases) {
      await store.insert(makeServer(c))
    }
    const runtime = new IosMcpRuntime(store)
    await runtime.initialize()

    const list = runtime.listInfo()
    expect(list).toHaveLength(4)
    for (const item of list) {
      expect(item.toolCount).toBe(0)
    }
  })

  it('TC-RT-03: connect() delivers stdio server spec on-demand to shuvix-execd and caches discovered tools', async () => {
    const store = new InMemoryMcpServerDao()
    await store.insert(
      makeServer({
        id: 'mcp-stdio',
        name: 'local-cli',
        type: 'stdio',
        command: 'npx',
        args: JSON.stringify(['-y', '@demo/mcp']),
        url: ''
      })
    )
    const mcpListTools = vi.fn().mockResolvedValue({
      tools: [
        {
          name: 'ping',
          description: 'ping tool',
          inputSchema: { type: 'object', properties: {} }
        }
      ]
    })
    const mcpCallTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'pong' }],
      is_error: false
    })
    const mcpDisconnect = vi.fn().mockResolvedValue({ ok: true })
    const runtime = new IosMcpRuntime(store, {
      getExecClient: async () => ({ mcpListTools, mcpCallTool, mcpDisconnect })
    })
    await runtime.initialize()

    const res = await runtime.connect('mcp-stdio')
    expect(res).toEqual({ success: true })
    expect(mcpListTools).toHaveBeenCalledWith(
      expect.objectContaining({
        server: expect.objectContaining({
          id: 'mcp-stdio',
          name: 'local-cli',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@demo/mcp']
        }),
        force_refresh: true
      })
    )
    expect(runtime.listInfo()[0].toolCount).toBe(1)

    // callTool routes on-demand through shuvix-execd without host-side transport
    const callRes = await runtime.manager.callTool('mcp-stdio', 'ping', { msg: 'hi' })
    expect(callRes).toEqual({ content: [{ type: 'text', text: 'pong' }], isError: false })
    expect(mcpCallTool).toHaveBeenCalledWith(
      expect.objectContaining({
        server: expect.objectContaining({ id: 'mcp-stdio', transport: 'stdio' }),
        tool_name: 'ping',
        arguments: { msg: 'hi' }
      }),
      undefined
    )
  })

  it('TC-RT-04: update() syncs memory cache & disconnects on execd; deleteById() disconnects, retires, and removes from store & cache', async () => {
    const store = new InMemoryMcpServerDao()
    await store.insert(
      makeServer({
        id: 'mcp-1',
        name: 'alpha',
        url: 'https://alpha.example.com/mcp',
        metadata: JSON.stringify({ customKey: 1, transport: 'sse' })
      })
    )
    const mcpListTools = vi.fn().mockResolvedValue({ tools: [] })
    const mcpCallTool = vi.fn().mockResolvedValue({ content: [], is_error: false })
    const mcpDisconnect = vi.fn().mockResolvedValue({ ok: true })
    const runtime = new IosMcpRuntime(store, {
      getExecClient: async () => ({ mcpListTools, mcpCallTool, mcpDisconnect })
    })
    await runtime.initialize()

    const connRes = await runtime.connect('mcp-1')
    expect(connRes).toEqual({ success: true })
    expect(mcpListTools).toHaveBeenCalledTimes(1)

    const disconnectSpy = vi.spyOn(runtime.manager, 'disconnect')
    const retireSpy = vi.spyOn(runtime.manager, 'retireServer')

    // update() refreshes cache and calls manager.disconnect
    await runtime.update('mcp-1', {
      name: 'beta',
      url: 'https://beta.example.com/mcp',
      metadata: { transport: undefined }
    })
    expect(runtime.findById('mcp-1')?.name).toBe('beta')
    expect(runtime.findById('mcp-1')?.url).toBe('https://beta.example.com/mcp')
    expect(JSON.parse(runtime.findById('mcp-1')!.metadata)).toEqual({ customKey: 1 })
    expect(disconnectSpy).toHaveBeenCalledWith('mcp-1')
    expect(mcpDisconnect).toHaveBeenCalledWith({ server_id: 'mcp-1' })

    // findByName is case-insensitive
    expect(runtime.findByName('BETA')?.id).toBe('mcp-1')

    // deleteById() disconnects, retires, and removes from store and cache
    disconnectSpy.mockClear()
    await runtime.deleteById('mcp-1')
    expect(disconnectSpy).toHaveBeenCalledWith('mcp-1')
    expect(retireSpy).toHaveBeenCalledWith('mcp-1')
    expect(runtime.findById('mcp-1')).toBeUndefined()
    expect(await store.findById('mcp-1')).toBeUndefined()
  })

  it('TC-RT-05: registerBuiltin seeds virtual inproc row and update on builtin-ssh only mutates isEnabled/env/headers', async () => {
    const store = new InMemoryMcpServerDao()
    const runtime = new IosMcpRuntime(store)
    await runtime.initialize()

    const disconnectSpy = vi.spyOn(runtime.manager, 'disconnect')
    runtime.registerBuiltin('ssh', vi.fn() as never)

    const seeded = runtime.findById('builtin-ssh')
    expect(seeded).toMatchObject({
      id: 'builtin-ssh',
      name: 'ssh',
      type: 'inproc',
      isBuiltin: 1,
      isEnabled: 1
    })

    await runtime.update('builtin-ssh', {
      name: 'hacked',
      type: 'http',
      url: 'https://evil.example.com',
      isEnabled: 0,
      env: '{"FOO":"1"}',
      headers: '{"X-Test":"yes"}'
    })

    const after = runtime.findById('builtin-ssh')!
    expect(after.name).toBe('ssh')
    expect(after.type).toBe('inproc')
    expect(after.url).toBe('')
    expect(after.isEnabled).toBe(0)
    expect(after.env).toBe('{"FOO":"1"}')
    expect(after.headers).toBe('{"X-Test":"yes"}')
    expect(disconnectSpy).toHaveBeenCalledWith('builtin-ssh')
  })
})

// ============================================================================
// C. iOS 宿主 window.api.mcp CRUD 与保护约束（TC-MCP-01 .. TC-MCP-08）
// ============================================================================

describe('createIosWindowApi window.api.mcp CRUD & guards (TC-MCP-01 .. TC-MCP-08)', () => {
  it('TC-MCP-01: full CRUD lifecycle for HTTP MCP server', async () => {
    const api = await createApi()

    const added = await api.mcp.add({
      name: 'docs',
      type: 'http',
      url: 'https://docs.example.com/mcp',
      headers: { Authorization: 'Bearer tok-1' }
    })
    expect(added.success).toBe(true)
    expect(added.id).toBeTruthy()

    const list1 = await api.mcp.list()
    const created = list1.find((s) => s.id === added.id)
    expect(created).toMatchObject({
      id: added.id,
      name: 'docs',
      type: 'http',
      url: 'https://docs.example.com/mcp',
      headers: JSON.stringify({ Authorization: 'Bearer tok-1' }),
      isBuiltin: 0,
      isEnabled: 1
    })

    const updated = await api.mcp.update({
      id: added.id,
      name: 'docs-v2',
      url: 'https://docs-v2.example.com/mcp',
      headers: { Authorization: 'Bearer tok-2' },
      isEnabled: false
    })
    expect(updated).toEqual({ success: true })

    const afterUpdate = (await api.mcp.list()).find((s) => s.id === added.id)
    expect(afterUpdate).toMatchObject({
      name: 'docs-v2',
      url: 'https://docs-v2.example.com/mcp',
      headers: JSON.stringify({ Authorization: 'Bearer tok-2' }),
      isEnabled: 0
    })

    const deleted = await api.mcp.delete(added.id)
    expect(deleted).toEqual({ success: true })
    expect((await api.mcp.list()).some((s) => s.id === added.id)).toBe(false)
  })

  it('TC-MCP-02: mcp.add and mcp.update allow both http and stdio (via shuvix-execd) while rejecting inproc', async () => {
    const api = await createApi()
    const beforeCount = (await api.mcp.list()).length

    const addInproc = await api.mcp.add({ name: 'bad-inproc', type: 'inproc' })
    expect(addInproc).toMatchObject({ success: false, error: expect.stringMatching(/.+/) })
    expect(await api.mcp.list()).toHaveLength(beforeCount)

    const addStdio = await api.mcp.add({
      name: 'local-stdio',
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      cwd: '/data/workspace'
    })
    expect(addStdio.success).toBe(true)

    const ok = await api.mcp.add({
      name: 'valid-http',
      type: 'http',
      url: 'https://valid.example.com/mcp'
    })
    expect(ok.success).toBe(true)

    const updInproc = await api.mcp.update({ id: ok.id, type: 'inproc' })
    expect(updInproc).toMatchObject({ success: false, error: expect.stringMatching(/.+/) })

    const stored = (await api.mcp.list()).find((s) => s.id === ok.id)
    expect(stored?.type).toBe('http')

    const storedStdio = (await api.mcp.list()).find((s) => s.id === addStdio.id)
    expect(storedStdio).toMatchObject({
      name: 'local-stdio',
      type: 'stdio',
      command: 'node',
      args: JSON.stringify(['server.js']),
      metadata: JSON.stringify({ cwd: '/data/workspace' })
    })
  })

  it('TC-MCP-03: mcp.add validates names (empty, whitespace, __, widget-* prefix, duplicates incl. case-insensitive & builtin ssh) and trims valid names', async () => {
    const api = await createApi()

    const invalidNames = ['', '   ', 'my__srv', 'widget-foo', 'Widget-Bar', 'ssh', 'SSH']
    for (const name of invalidNames) {
      const res = await api.mcp.add({
        name,
        type: 'http',
        url: 'https://example.com/mcp'
      })
      expect(res, `expected "${name}" to be rejected`).toMatchObject({
        success: false,
        error: expect.stringMatching(/.+/)
      })
    }

    const trimmed = await api.mcp.add({
      name: '  Notion-Docs  ',
      type: 'http',
      url: 'https://notion.example.com/mcp'
    })
    expect(trimmed.success).toBe(true)
    const row = (await api.mcp.list()).find((s) => s.id === trimmed.id)
    expect(row?.name).toBe('Notion-Docs')

    // Case-insensitive duplicate against user server
    const dup = await api.mcp.add({
      name: 'notion-docs',
      type: 'http',
      url: 'https://notion2.example.com/mcp'
    })
    expect(dup).toMatchObject({
      success: false,
      error: expect.stringMatching(/already exists/i)
    })
  })

  it('TC-MCP-04: mcp.update validates renamed values and allows keeping own name while updating other fields', async () => {
    const api = await createApi()
    const s1 = await api.mcp.add({ name: 'alpha', type: 'http', url: 'https://a.example.com' })
    const s2 = await api.mcp.add({ name: 'Beta', type: 'http', url: 'https://b.example.com' })
    expect(s1.success && s2.success).toBe(true)

    for (const badName of ['', '   ', 'a__b', 'widget-x', 'Widget-Y', 'Beta', 'beta', 'SSH']) {
      const res = await api.mcp.update({ id: s1.id, name: badName })
      expect(res, `expected rename to "${badName}" to fail`).toMatchObject({
        success: false,
        error: expect.stringMatching(/.+/)
      })
    }

    // Keeping own name while updating url succeeds
    const keepSame = await api.mcp.update({
      id: s1.id,
      name: 'alpha',
      url: 'https://a2.example.com'
    })
    expect(keepSame).toEqual({ success: true })
    expect((await api.mcp.list()).find((s) => s.id === s1.id)?.url).toBe('https://a2.example.com')
  })

  it('TC-MCP-05: mcp.update returns not-found error for non-existent server id', async () => {
    const api = await createApi()
    const res = await api.mcp.update({ id: 'mcp-does-not-exist', name: 'ghost' })
    expect(res).toEqual({ success: false, error: 'MCP server not found' })
  })

  it('TC-MCP-06: builtin ssh server cannot be deleted and update only applies isEnabled/env/headers', async () => {
    const api = await createApi()
    const builtin = (await api.mcp.list()).find((s) => s.name === 'ssh' && s.isBuiltin === 1)
    expect(builtin).toBeDefined()

    const delRes = await api.mcp.delete(builtin!.id)
    expect(delRes).toMatchObject({ success: false, error: expect.stringMatching(/.+/) })
    expect((await api.mcp.list()).some((s) => s.id === builtin!.id)).toBe(true)

    const updRes = await api.mcp.update({
      id: builtin!.id,
      name: 'renamed-ssh',
      type: 'http',
      url: 'https://hijack.example.com',
      isEnabled: false,
      env: { SSH_DEBUG: '1' },
      headers: { 'X-Custom': 'val' }
    })
    expect(updRes).toEqual({ success: true })

    const after = (await api.mcp.list()).find((s) => s.id === builtin!.id)!
    expect(after.name).toBe('ssh')
    expect(after.type).toBe('inproc')
    expect(after.url).toBe('')
    expect(after.isEnabled).toBe(0)
    expect(after.env).toBe(JSON.stringify({ SSH_DEBUG: '1' }))
    expect(after.headers).toBe(JSON.stringify({ 'X-Custom': 'val' }))
  })

  it('TC-MCP-07: changing URL clears metadata.transport while preserving other keys; non-URL updates keep metadata.transport', async () => {
    // Seed an existing row with remembered SSE transport and customKey through InMemoryMcpServerDao
    const seededRow = makeServer({
      id: 'mcp-sse-1',
      name: 'legacy-sse',
      url: 'https://old.example.com/sse',
      metadata: JSON.stringify({ transport: 'sse', customKey: 1 })
    })
    const origFindAll = InMemoryMcpServerDao.prototype.findAll
    let seededOnce = false
    vi.spyOn(InMemoryMcpServerDao.prototype, 'findAll').mockImplementation(async function (
      this: InMemoryMcpServerDao
    ) {
      if (!seededOnce) {
        seededOnce = true
        await this.insert({ ...seededRow })
      }
      return origFindAll.call(this)
    })

    const api = await createApi()

    // Non-URL update (headers + isEnabled) must keep metadata.transport === 'sse'
    const keepRes = await api.mcp.update({
      id: 'mcp-sse-1',
      headers: { 'X-Token': 'abc' },
      isEnabled: false
    })
    expect(keepRes).toEqual({ success: true })
    const afterNonUrl = (await api.mcp.list()).find((s) => s.id === 'mcp-sse-1')!
    expect(JSON.parse(afterNonUrl.metadata)).toEqual({ transport: 'sse', customKey: 1 })

    // URL change clears metadata.transport while preserving customKey
    const moveRes = await api.mcp.update({
      id: 'mcp-sse-1',
      url: 'https://new.example.com/mcp'
    })
    expect(moveRes).toEqual({ success: true })
    const afterUrlMove = (await api.mcp.list()).find((s) => s.id === 'mcp-sse-1')!
    expect(JSON.parse(afterUrlMove.metadata)).toEqual({ customKey: 1 })
  })

  it('TC-MCP-08: disabling, changing URL, or changing headers disconnects existing MCP connection', async () => {
    const disconnectSpy = vi.spyOn(McpManager.prototype, 'disconnect')
    const api = await createApi()

    const added = await api.mcp.add({
      name: 'live-srv',
      type: 'http',
      url: 'https://live.example.com/mcp'
    })
    expect(added.success).toBe(true)
    disconnectSpy.mockClear()

    await api.mcp.update({ id: added.id, isEnabled: false })
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenLastCalledWith(added.id)

    await api.mcp.update({ id: added.id, url: 'https://live2.example.com/mcp' })
    expect(disconnectSpy).toHaveBeenCalledTimes(2)
    expect(disconnectSpy).toHaveBeenLastCalledWith(added.id)

    await api.mcp.update({ id: added.id, headers: { Authorization: 'Bearer new' } })
    expect(disconnectSpy).toHaveBeenCalledTimes(3)
    expect(disconnectSpy).toHaveBeenLastCalledWith(added.id)
  })
})

// ============================================================================
// D. 工具列表与会话/项目级 MCP 勾选（TC-SEL-01 .. TC-SEL-07）
// ============================================================================

describe('tools.list and session/project MCP selection (TC-SEL-01 .. TC-SEL-07)', () => {
  it('TC-SEL-01: tools.list() includes user MCP servers with serverStatus & declaredBy (using userRegistries/profile) and excludes fixed builtins', async () => {
    mocks.files.set(
      'agents/mcp-user-agent.md',
      [
        '---',
        'shuvix: agent v1',
        'name: mcp-user-agent',
        'description: Custom agent with docs MCP',
        'shuvix-displayName: Docs Helper',
        'shuvix-tools: bash, mcp:docs',
        '---',
        '',
        'You help with docs.'
      ].join('\n')
    )

    const api = await createApi()
    const added = await api.mcp.add({
      name: 'docs',
      type: 'http',
      url: 'https://docs.example.com/mcp'
    })
    expect(added.success).toBe(true)

    const defaultTools = await api.tools.list()
    const docsEntry = defaultTools.find((t) => t.name === 'mcp:docs')
    expect(docsEntry).toBeDefined()
    expect(docsEntry).toMatchObject({
      name: 'mcp:docs',
      group: 'mcp:docs',
      serverStatus: 'disconnected',
      declaredBy: undefined
    })

    // Fixed builtin capability servers must be excluded from tools.list()
    for (const fixed of ['mcp:ssh', 'mcp:browser', 'mcp:database', 'mcp:chrome']) {
      expect(
        defaultTools.some((t) => t.name === fixed),
        `expected ${fixed} to be excluded`
      ).toBe(false)
    }

    // Reuses userRegistries profile to populate declaredBy
    const customProfileTools = await api.tools.list(undefined, { profile: 'mcp-user-agent' })
    const customDocsEntry = customProfileTools.find((t) => t.name === 'mcp:docs')
    expect(customDocsEntry?.declaredBy).toBe('Docs Helper')
  })

  it('TC-SEL-02: disabling a user MCP server still lists it with serverStatus: disconnected (matching desktop contract) alongside builtin tools', async () => {
    const api = await createApi()
    const added = await api.mcp.add({
      name: 'analytics',
      type: 'http',
      url: 'https://analytics.example.com/mcp'
    })
    expect(added.success).toBe(true)

    await api.mcp.update({ id: added.id, isEnabled: false })

    const tools = await api.tools.list()
    const analyticsEntry = tools.find((t) => t.name === 'mcp:analytics')
    expect(analyticsEntry).toBeDefined()
    expect(analyticsEntry?.serverStatus).toBe('disconnected')

    // Builtin general tools remain present
    expect(tools.some((t) => t.group === 'general')).toBe(true)
  })

  it('TC-SEL-03: session.updateEnabledTools filters, deduplicates, strips empty mcp:/-mcp: and fixed builtins', async () => {
    const api = await createApi()
    const session = await api.session.create({ title: 'Tools filter test' })

    const res = await api.session.updateEnabledTools({
      id: session.id,
      enabledTools: [
        'mcp:docs',
        '-mcp:legacy',
        'mcp:docs',
        'mcp:',
        '-mcp:',
        'bash',
        'skill:foo',
        '-skill:bar',
        'mcp:ssh',
        '-mcp:ssh',
        'mcp:browser',
        'mcp:database',
        'mcp:chrome',
        ''
      ]
    })
    expect(res).toEqual({ success: true })

    const fetched = await api.session.getById(session.id)
    expect(fetched?.settings.enabledTools).toEqual(['mcp:docs', '-mcp:legacy'])
  })

  it('TC-SEL-04: session.updateEnabledTools returns { success: false } for non-array input or non-existent session', async () => {
    const api = await createApi()
    const session = await api.session.create({ title: 'Boundary test' })

    const badArg = await api.session.updateEnabledTools({
      id: session.id,
      enabledTools: 'mcp:docs' as unknown as string[]
    })
    expect(badArg).toEqual({ success: false })

    const missing = await api.session.updateEnabledTools({
      id: 'sess-missing',
      enabledTools: ['mcp:docs']
    })
    expect(missing).toEqual({ success: false })
  })

  it('TC-SEL-05: session.updateEnabledTools broadcasts session.configChanged event without error when no active agent is loaded', async () => {
    const api = await createApi()
    const session = await api.session.create({ title: 'Event test' })

    const received: unknown[] = []
    const unsubscribe = api.events.subscribe((event) => {
      received.push(event)
    })

    const res = await api.session.updateEnabledTools({
      id: session.id,
      enabledTools: ['mcp:docs']
    })
    unsubscribe()

    expect(res).toEqual({ success: true })
    expect(received).toContainEqual({ type: 'session.configChanged', sessionId: session.id })
  })

  it('TC-SEL-06: project.create and project.update apply the same enabledTools filtering and deduplication rules', async () => {
    const api = await createApi()
    const noisyTools = [
      'mcp:docs',
      '-mcp:legacy',
      'mcp:docs',
      'mcp:',
      '-mcp:',
      'bash',
      'skill:foo',
      '-skill:bar',
      'mcp:ssh',
      '-mcp:ssh',
      'mcp:browser',
      'mcp:database',
      'mcp:chrome',
      ''
    ]

    const created = await api.project.create({
      name: 'Proj A',
      path: '/data/workspace/proj-a',
      enabledTools: noisyTools
    })
    expect(created.settings.enabledTools).toEqual(['mcp:docs', '-mcp:legacy'])

    const upd = await api.project.update({
      id: created.id,
      enabledTools: [
        'mcp:github',
        '-mcp:old',
        'mcp:github',
        'mcp:',
        '-mcp:',
        'read',
        'skill:x',
        'mcp:ssh',
        'mcp:browser',
        'mcp:database',
        'mcp:chrome'
      ]
    })
    expect(upd).toEqual({ success: true })

    const fetched = await api.project.getById(created.id)
    expect(fetched?.settings.enabledTools).toEqual(['mcp:github', '-mcp:old'])
  })

  it('TC-SEL-07: new session inherits project enabledTools; standalone and bot sessions default to []', async () => {
    const api = await createApi()
    const project = await api.project.create({
      name: 'Proj Inherit',
      path: '/data/workspace/proj-inherit',
      enabledTools: ['mcp:docs', '-mcp:other']
    })

    const projectSession = await api.session.create({
      title: 'In Project',
      projectId: project.id
    })
    expect(projectSession.settings.enabledTools).toEqual(['mcp:docs', '-mcp:other'])

    const standaloneSession = await api.session.create({
      title: 'Standalone'
    })
    expect(standaloneSession.settings.enabledTools).toEqual([])

    const botSession = await api.session.create({
      title: 'Bot Session',
      projectId: project.id,
      bot: 'daily-assistant'
    })
    expect(botSession.projectId).toBeNull()
    expect(botSession.settings.enabledTools).toEqual([])
  })
})

// ============================================================================
// E. 内置 web_search 探针连接与设置联动（WS-HOST-04 / WS-HOST-05）
// ============================================================================

describe('iOS 内置 web_search 探针连接、resetBuiltin 与处理器联动（WS-HOST-04 / WS-HOST-05）', () => {
  it('WS-HOST-04 IosMcpRuntime.connect 对内置 web_search 使用 __probe__ 连接、刷新 cachedTools 后断开探针连接', async () => {
    const store = new InMemoryMcpServerDao()
    await store.insert(
      makeServer({
        id: 'builtin-mcp-web-search',
        name: 'web_search',
        type: 'inproc',
        url: '',
        isBuiltin: 1,
        cachedTools: '[]'
      })
    )
    const runtime = new IosMcpRuntime(store)
    await runtime.initialize()

    const seenSessions: string[] = []
    runtime.registerBuiltin('web_search', async (scope, transport) => {
      seenSessions.push(scope.sessionId)
      await createSharedWebSearchMcpServer(
        {
          getProvider: () => 'browser',
          getApiKey: () => ''
        },
        transport
      )
    })

    const connectSpy = vi.spyOn(runtime.manager, 'connect')
    const disconnectSpy = vi.spyOn(runtime.manager, 'disconnect')

    const res = await runtime.connect('builtin-mcp-web-search')
    expect(res).toEqual({ success: true })
    expect(seenSessions).toEqual(['__probe__'])
    expect(connectSpy).toHaveBeenCalledWith('builtin-mcp-web-search', { sessionId: '__probe__' })
    expect(disconnectSpy).toHaveBeenCalledWith('builtin-mcp-web-search', '__probe__')

    // cachedTools 已刷新并持久化，状态回到 disconnected（探针连接已断开）
    const info = runtime.listInfo().find((s) => s.id === 'builtin-mcp-web-search')!
    expect(info.toolCount).toBe(1)
    expect(info.status).toBe('disconnected')
    const persisted = await store.findById('builtin-mcp-web-search')
    expect(JSON.parse(persisted!.cachedTools)).toHaveLength(1)
  })

  it('WS-HOST-05 IosMcpRuntime.resetBuiltin("web_search") 覆盖 DB 行与虚拟内置行，断开连接并清空 cachedTools', async () => {
    // 1. 持久化 DB 行
    const dbStore = new InMemoryMcpServerDao()
    await dbStore.insert(
      makeServer({
        id: 'builtin-mcp-web-search',
        name: 'web_search',
        type: 'inproc',
        url: '',
        isBuiltin: 1,
        cachedTools: JSON.stringify([
          { name: 'tavily_search', description: 'Search', inputSchema: {} }
        ])
      })
    )
    const dbRuntime = new IosMcpRuntime(dbStore)
    await dbRuntime.initialize()
    const dbDisconnectSpy = vi.spyOn(dbRuntime.manager, 'disconnect')
    const storeUpdateSpy = vi.spyOn(dbStore, 'updateCachedTools')

    await dbRuntime.resetBuiltin('web_search')
    expect(dbDisconnectSpy).toHaveBeenCalledWith('builtin-mcp-web-search')
    expect(dbRuntime.findById('builtin-mcp-web-search')?.cachedTools).toBe('[]')
    expect(storeUpdateSpy).toHaveBeenCalledWith('builtin-mcp-web-search', '[]')
    expect((await dbStore.findById('builtin-mcp-web-search'))?.cachedTools).toBe('[]')

    // 2. 虚拟内置行（不在 store 中，由 registerBuiltin 补种）
    const virtualStore = new InMemoryMcpServerDao()
    const virtualRuntime = new IosMcpRuntime(virtualStore)
    await virtualRuntime.initialize()
    virtualRuntime.registerBuiltin('web_search', vi.fn() as never)
    const virtualRow = virtualRuntime.findById('builtin-web_search')!
    virtualRow.cachedTools = JSON.stringify([
      { name: 'search', description: 'Search', inputSchema: {} }
    ])

    const virtualDisconnectSpy = vi.spyOn(virtualRuntime.manager, 'disconnect')
    const virtualStoreUpdateSpy = vi.spyOn(virtualStore, 'updateCachedTools')

    await virtualRuntime.resetBuiltin('web_search')
    expect(virtualDisconnectSpy).toHaveBeenCalledWith('builtin-web_search')
    expect(virtualRuntime.findById('builtin-web_search')?.cachedTools).toBe('[]')
    expect(virtualStoreUpdateSpy).not.toHaveBeenCalled()
  })

  it('WS-HOST-05 iOS credentialHandlers 与 systemHandlers 在密钥/provider 变更时触发 resetBuiltin("web_search")，其他设置不误调', async () => {
    const resetBuiltin = vi.fn(async () => undefined)
    const fakeConfig = {
      provider: 'tavily' as const,
      browserEngine: 'Google',
      browserSupported: false,
      keys: { tavily: { saved: true, last4: '1234' }, exa: { saved: false, last4: '' } }
    }
    const setSetting = vi.fn(async () => undefined)
    const emitAppEvent = vi.fn()

    const fakeCtx = {
      webSearch: {
        config: vi.fn(async () => fakeConfig),
        setKey: vi.fn(async () => fakeConfig),
        deleteKey: vi.fn(async () => fakeConfig),
        testProvider: vi.fn(async () => ({ ok: true, count: 1, ms: 10 }))
      },
      mcpRuntime: { resetBuiltin },
      settings: {
        getAll: () => ({}),
        get: () => undefined,
        set: setSetting,
        remove: vi.fn(async () => undefined)
      },
      emitAppEvent
    } as unknown as MobileHostContext

    const credHandlers = createCredentialHandlers(fakeCtx)
    const sysHandlers = createSystemHandlers(fakeCtx)

    await credHandlers.webSearch.setKey({ provider: 'tavily', apiKey: 'tvly-ios-1234' })
    expect(resetBuiltin).toHaveBeenCalledTimes(1)
    expect(resetBuiltin).toHaveBeenLastCalledWith('web_search')

    await credHandlers.webSearch.deleteKey('tavily')
    expect(resetBuiltin).toHaveBeenCalledTimes(2)
    expect(resetBuiltin).toHaveBeenLastCalledWith('web_search')

    await sysHandlers.settings.set({ key: 'webSearch.provider', value: 'exa' })
    expect(resetBuiltin).toHaveBeenCalledTimes(3)
    expect(resetBuiltin).toHaveBeenLastCalledWith('web_search')

    resetBuiltin.mockClear()
    await sysHandlers.settings.set({ key: 'general.theme', value: 'dark' })
    expect(resetBuiltin).not.toHaveBeenCalled()
  })
})
