import { describe, expect, it, vi } from 'vitest'
import {
  CONFIG_SHARE_MAGIC,
  type ConfigSharePayload
} from '@shuvix/chat-protocol/types/configShare'
import type { McpServer } from '@shuvix/chat-protocol/types/mcp'
import {
  ConfigShareCore,
  type ConfigShareMcpUpdatePatch,
  type ConfigShareModelRow,
  type ConfigSharePorts,
  type ConfigShareProviderRow
} from '../configShareCore'

function makeProvider(
  overrides: Partial<ConfigShareProviderRow> & Pick<ConfigShareProviderRow, 'id' | 'name'>
): ConfigShareProviderRow {
  return {
    displayName: overrides.name,
    apiProtocol: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-secret-12345',
    metadata: '{"region":"us"}',
    isBuiltin: 0,
    ...overrides
  }
}

function makeMcp(
  overrides: Partial<McpServer> & Pick<McpServer, 'id' | 'name' | 'type'>
): McpServer {
  return {
    command: '',
    args: '[]',
    env: '{}',
    url: '',
    headers: '{}',
    metadata: '{}',
    isEnabled: 1,
    isBuiltin: 0,
    cachedTools: '[]',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides
  }
}

function makeShareRig(
  opts: {
    allProviders?: ConfigShareProviderRow[]
    enabledProviders?: ConfigShareProviderRow[]
    modelsByProvider?: Record<string, ConfigShareModelRow[]>
    mcpServers?: McpServer[]
    importProviderConfigs?: ConfigSharePorts['providers']['importProviderConfigs']
  } = {}
): {
  core: ConfigShareCore
  mcpById: Map<string, McpServer>
  insert: ReturnType<typeof vi.fn<(server: McpServer) => Promise<void>>>
  update: ReturnType<typeof vi.fn<(id: string, patch: ConfigShareMcpUpdatePatch) => Promise<void>>>
  disconnect: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>
  importProviderConfigs: ReturnType<
    typeof vi.fn<ConfigSharePorts['providers']['importProviderConfigs']>
  >
  onError: ReturnType<typeof vi.fn<(message: string) => void>>
} {
  const allProviders = opts.allProviders ?? opts.enabledProviders ?? []
  const enabledProviders = opts.enabledProviders ?? allProviders
  const modelsByProvider = opts.modelsByProvider ?? {}
  const mcpById = new Map<string, McpServer>((opts.mcpServers ?? []).map((s) => [s.id, { ...s }]))

  const insert = vi.fn<(server: McpServer) => Promise<void>>(async (server) => {
    mcpById.set(server.id, { ...server })
  })
  const update = vi.fn<(id: string, patch: ConfigShareMcpUpdatePatch) => Promise<void>>(
    async (id, patch) => {
      const row = mcpById.get(id)
      if (row) mcpById.set(id, { ...row, ...patch })
    }
  )
  const disconnect = vi.fn<(id: string) => Promise<void>>(async () => undefined)
  const importProviderConfigs = vi.fn<ConfigSharePorts['providers']['importProviderConfigs']>(
    opts.importProviderConfigs ??
      (async (_exported, providerNames) => [...providerNames].map((name) => ({ name, ok: true })))
  )
  const onError = vi.fn<(message: string) => void>()

  let seq = 1
  const core = new ConfigShareCore({
    appVersion: () => '1.2.3',
    providers: {
      listAll: () => allProviders,
      listEnabled: () => enabledProviders,
      listEnabledModels: (providerId) => modelsByProvider[providerId] ?? [],
      importProviderConfigs
    },
    mcp: {
      findEnabled: () => [...mcpById.values()].filter((s) => s.isEnabled === 1),
      findByName: (name) => [...mcpById.values()].find((s) => s.name === name),
      insert,
      update,
      disconnect
    },
    createId: () => `mcp-new-${seq++}`,
    now: () => 1_700_000_000_000,
    onError
  })

  return { core, mcpById, insert, update, disconnect, importProviderConfigs, onError }
}

describe('host/configShareCore', () => {
  it('CS-C-01 buildExportSnapshot 只返回已启用 Provider/模型与非 inproc 的已启用 MCP', () => {
    const pOpenai = makeProvider({
      id: 'p1',
      name: 'openai',
      displayName: 'OpenAI',
      isBuiltin: 1
    })
    const pCustomNoDisplay = makeProvider({
      id: 'p2',
      name: 'my-proxy',
      displayName: '',
      isBuiltin: 0
    })
    const pDisabled = makeProvider({
      id: 'p3',
      name: 'disabled-prov',
      displayName: 'Disabled'
    })

    const { core } = makeShareRig({
      allProviders: [pOpenai, pCustomNoDisplay, pDisabled],
      enabledProviders: [pOpenai, pCustomNoDisplay],
      modelsByProvider: {
        p1: [{ modelId: 'gpt-4o', capabilities: '{"vision":true}' }],
        p2: [{ modelId: 'proxy-1', capabilities: '{}' }],
        p3: [{ modelId: 'hidden-model', capabilities: '{}' }]
      },
      mcpServers: [
        makeMcp({ id: 'm1', name: 'remote-http', type: 'http', url: 'https://mcp.example.com' }),
        makeMcp({ id: 'm2', name: 'local-stdio', type: 'stdio', command: 'npx', isBuiltin: 1 }),
        makeMcp({ id: 'm3', name: 'ssh', type: 'inproc', isBuiltin: 1, isEnabled: 1 }),
        makeMcp({ id: 'm4', name: 'disabled-mcp', type: 'http', isEnabled: 0 })
      ]
    })

    expect(core.buildExportSnapshot()).toEqual({
      providers: [
        { name: 'openai', displayName: 'OpenAI', isBuiltin: true, models: [{ modelId: 'gpt-4o' }] },
        {
          name: 'my-proxy',
          displayName: 'my-proxy',
          isBuiltin: false,
          models: [{ modelId: 'proxy-1' }]
        }
      ],
      mcpServers: [
        { name: 'remote-http', type: 'http', isBuiltin: false },
        { name: 'local-stdio', type: 'stdio', isBuiltin: true }
      ]
    })
  })

  it('CS-C-02 buildExportPayload 按勾选打包、脱敏、容错坏 JSON、内置仅导 env 并跳过 inproc', () => {
    const { core } = makeShareRig({
      enabledProviders: [
        makeProvider({
          id: 'p1',
          name: 'with-key',
          displayName: 'With Key',
          apiKey: 'sk-live-abc',
          metadata: '{invalid-json'
        }),
        makeProvider({
          id: 'p2',
          name: 'empty-key',
          displayName: 'Empty Key',
          baseUrl: '',
          apiKey: '',
          metadata: '{"tier":"pro"}'
        }),
        makeProvider({ id: 'p3', name: 'unselected', displayName: 'Unselected' })
      ],
      modelsByProvider: {
        p1: [
          { modelId: 'm-bad-cap', capabilities: '{broken' },
          { modelId: 'm-skip', capabilities: '{}' }
        ],
        p2: [{ modelId: 'm-ok', capabilities: '{"tools":true}' }]
      },
      mcpServers: [
        makeMcp({
          id: 'm1',
          name: 'ext-stripped',
          type: 'http',
          url: 'https://api.mcp.dev',
          env: '{"API_TOKEN":"secret-env"}',
          headers: '{"Authorization":"Bearer xyz"}',
          metadata: '{"cwd":"/work"}'
        }),
        makeMcp({
          id: 'm2',
          name: 'ext-full',
          type: 'stdio',
          command: 'node',
          args: '["server.js"]',
          env: '{"TOKEN":"keep-me"}',
          headers: '{}'
        }),
        makeMcp({
          id: 'm3',
          name: 'builtin-stdio',
          type: 'stdio',
          command: 'builtin-cmd',
          args: '["--flag"]',
          env: '{"SECRET":"val"}',
          url: 'https://ignored',
          headers: '{"X-Key":"ignored"}',
          metadata: '{"k":"ignored"}',
          isBuiltin: 1
        }),
        makeMcp({
          id: 'm4',
          name: 'ssh',
          type: 'inproc',
          isBuiltin: 1
        })
      ]
    })

    const encoded = core.buildExportPayload({
      providers: [
        { name: 'with-key', modelIds: ['m-bad-cap'], includeApiKey: true },
        { name: 'empty-key', modelIds: ['m-ok'], includeApiKey: true }
      ],
      mcpServers: [
        { name: 'ext-stripped', includeSensitive: false },
        { name: 'ext-full', includeSensitive: true },
        { name: 'builtin-stdio', includeSensitive: false },
        { name: 'ssh', includeSensitive: true }
      ]
    })

    expect(encoded.startsWith(CONFIG_SHARE_MAGIC)).toBe(true)
    const parsed = core.parseImportPayload(encoded)
    expect(parsed.version).toBe(1)
    expect(parsed.appVersion).toBe('1.2.3')
    expect(parsed.exportedAt).toBe(new Date(1_700_000_000_000).toISOString())

    // Provider 校验
    expect(parsed.providers).toEqual([
      {
        name: 'with-key',
        displayName: 'With Key',
        apiProtocol: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-live-abc',
        metadata: null,
        isBuiltin: false,
        models: [{ modelId: 'm-bad-cap', capabilities: null }]
      },
      {
        name: 'empty-key',
        displayName: 'Empty Key',
        apiProtocol: 'openai-completions',
        baseUrl: null,
        apiKey: null,
        metadata: { tier: 'pro' },
        isBuiltin: false,
        models: [{ modelId: 'm-ok', capabilities: { tools: true } }]
      }
    ])

    // includeApiKey: false 明确剥离密钥
    const strippedEncoded = core.buildExportPayload({
      providers: [{ name: 'with-key', modelIds: [], includeApiKey: false }],
      mcpServers: []
    })
    const strippedParsed = core.parseImportPayload(strippedEncoded)
    expect(strippedParsed.providers?.[0]?.apiKey).toBeNull()
    expect(strippedParsed.mcpServers).toBeUndefined()

    // MCP 校验：跳过 ssh(inproc)、外部脱敏置空、内置仅导 env
    expect(parsed.mcpServers).toEqual([
      {
        name: 'ext-stripped',
        type: 'http',
        command: null,
        args: [],
        env: { API_TOKEN: '' },
        url: 'https://api.mcp.dev',
        headers: { Authorization: '' },
        metadata: { cwd: '/work' },
        sensitiveStripped: true,
        isBuiltin: false
      },
      {
        name: 'ext-full',
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: { TOKEN: 'keep-me' },
        url: null,
        headers: {},
        metadata: {},
        sensitiveStripped: false,
        isBuiltin: false
      },
      {
        name: 'builtin-stdio',
        type: 'stdio',
        command: null,
        args: null,
        env: { SECRET: '' },
        url: null,
        headers: null,
        metadata: null,
        sensitiveStripped: true,
        isBuiltin: true
      }
    ])
  })

  it('CS-C-03 parseImportPayload 校验非法分享串并抛出对应错误码', () => {
    const { core } = makeShareRig()
    const b64 = (s: string): string => Buffer.from(s, 'utf-8').toString('base64')

    expect(() => core.parseImportPayload('not-a-share-string')).toThrow('MAGIC_MISMATCH')
    expect(() => core.parseImportPayload(`${CONFIG_SHARE_MAGIC}${b64('{bad json')}`)).toThrow(
      'JSON_INVALID'
    )
    expect(() => core.parseImportPayload(`${CONFIG_SHARE_MAGIC}${b64('null')}`)).toThrow(
      'SCHEMA_INVALID'
    )
    expect(() => core.parseImportPayload(`${CONFIG_SHARE_MAGIC}${b64('"hello"')}`)).toThrow(
      'SCHEMA_INVALID'
    )
    expect(() =>
      core.parseImportPayload(`${CONFIG_SHARE_MAGIC}${b64(JSON.stringify({ version: 2 }))}`)
    ).toThrow('VERSION_UNSUPPORTED')
    expect(() =>
      core.parseImportPayload(`${CONFIG_SHARE_MAGIC}${b64(JSON.stringify({}))}`)
    ).toThrow('VERSION_UNSUPPORTED')
  })

  it('CS-C-04 planImport 覆盖 Provider 与 MCP 全动作矩阵（含 widget-* 大小写空白与 inproc）', () => {
    const { core } = makeShareRig({
      allProviders: [
        makeProvider({ id: 'p-builtin', name: 'openai', isBuiltin: 1 }),
        makeProvider({ id: 'p-custom', name: 'existing-custom', isBuiltin: 0 })
      ],
      mcpServers: [
        makeMcp({ id: 'm-ext', name: 'existing-ext', type: 'http', isBuiltin: 0 }),
        makeMcp({ id: 'm-builtin', name: 'local-builtin', type: 'stdio', isBuiltin: 1 }),
        makeMcp({ id: 'm-inproc', name: 'ssh', type: 'inproc', isBuiltin: 1 })
      ]
    })

    const payload: ConfigSharePayload = {
      version: 1,
      exportedAt: '2026-12-26T00:00:00.000Z',
      appVersion: '1.0.0',
      providers: [
        {
          name: 'brand-new',
          displayName: 'New',
          apiProtocol: 'openai-completions',
          baseUrl: 'https://new.example.com',
          apiKey: 'sk-1',
          metadata: null,
          isBuiltin: false,
          models: [{ modelId: 'm1', capabilities: null }]
        },
        {
          name: 'existing-custom',
          displayName: 'Existing',
          apiProtocol: 'openai-completions',
          baseUrl: 'https://old.example.com',
          apiKey: null,
          metadata: null,
          isBuiltin: false,
          models: [{ modelId: 'm2', capabilities: null }]
        },
        {
          name: 'openai',
          displayName: 'OpenAI',
          apiProtocol: 'openai-completions',
          baseUrl: null,
          apiKey: null,
          metadata: null,
          isBuiltin: true,
          models: [{ modelId: 'gpt-4o', capabilities: null }]
        }
      ],
      mcpServers: [
        {
          name: 'new-mcp',
          type: 'http',
          command: null,
          args: [],
          env: { A: '1' },
          url: 'https://new.mcp',
          headers: { H: '1' },
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        },
        {
          name: 'existing-ext',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://ext.mcp',
          headers: {},
          metadata: null,
          sensitiveStripped: true,
          isBuiltin: false
        },
        {
          name: 'local-builtin',
          type: 'stdio',
          command: null,
          args: null,
          env: { K: 'v' },
          url: null,
          headers: null,
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: true
        },
        {
          name: 'missing-builtin',
          type: 'stdio',
          command: null,
          args: null,
          env: {},
          url: null,
          headers: null,
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: true
        },
        {
          name: 'ssh',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://spoof.ssh',
          headers: {},
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        },
        {
          name: '  Widget-Foo  ',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://spoof.widget',
          headers: {},
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        }
      ]
    }

    const plan = core.planImport(payload)
    expect(plan.providers).toEqual([
      { name: 'brand-new', action: 'create', modelIds: ['m1'], missingApiKey: false },
      { name: 'existing-custom', action: 'overwrite', modelIds: ['m2'], missingApiKey: true },
      { name: 'openai', action: 'mergeBuiltin', modelIds: ['gpt-4o'], missingApiKey: true }
    ])
    expect(plan.mcpServers.map((s) => ({ name: s.name, action: s.action }))).toEqual([
      { name: 'new-mcp', action: 'create' },
      { name: 'existing-ext', action: 'overwrite' },
      { name: 'local-builtin', action: 'mergeBuiltin' },
      { name: 'missing-builtin', action: 'skipMissingBuiltin' },
      { name: 'ssh', action: 'skipBuiltin' },
      { name: '  Widget-Foo  ', action: 'skipBuiltin' }
    ])
  })

  it('CS-C-05 applyImportPayload 完整应用（Provider委托、外部新建/覆盖、内置env合并、拒绝保留项与逐项隔离）', async () => {
    const callOrder: string[] = []
    const { core, mcpById, insert, update, disconnect, importProviderConfigs, onError } =
      makeShareRig({
        mcpServers: [
          makeMcp({
            id: 'm-existing',
            name: 'ext-overwrite',
            type: 'http',
            url: 'https://old.example.com',
            headers: '{"X-Old":"1"}',
            metadata: '{"preserved":true}',
            createdAt: 500
          }),
          makeMcp({
            id: 'm-builtin',
            name: 'builtin-merge',
            type: 'stdio',
            env: '{"EXISTING":"keep","OVERRIDE":"old"}',
            isBuiltin: 1,
            isEnabled: 0
          }),
          makeMcp({
            id: 'm-inproc',
            name: 'ssh',
            type: 'inproc',
            isBuiltin: 1
          })
        ],
        importProviderConfigs: async () => [
          { name: 'p-ok', ok: true },
          { name: 'p-fail', ok: false, error: 'duplicate url' }
        ]
      })

    disconnect.mockImplementation(async (id: string) => {
      callOrder.push(`disconnect:${id}`)
    })
    const origUpdate = update.getMockImplementation()!
    update.mockImplementation(async (id: string, patch: ConfigShareMcpUpdatePatch) => {
      callOrder.push(`update:${id}`)
      return origUpdate(id, patch)
    })

    const payload: ConfigSharePayload = {
      version: 1,
      exportedAt: '2026-12-26T00:00:00.000Z',
      appVersion: '1.0.0',
      providers: [
        {
          name: 'p-ok',
          displayName: 'OK',
          apiProtocol: 'openai-completions',
          baseUrl: 'https://ok.example.com',
          apiKey: 'sk-ok',
          metadata: null,
          isBuiltin: false,
          models: []
        },
        {
          name: 'p-fail',
          displayName: 'Fail',
          apiProtocol: 'openai-completions',
          baseUrl: 'https://fail.example.com',
          apiKey: null,
          metadata: null,
          isBuiltin: false,
          models: []
        }
      ],
      mcpServers: [
        // 1. 被拒：widget-* 保留前缀（大小写 + 空白）
        {
          name: '  Widget-Demo ',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://bad',
          headers: {},
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        },
        // 2. 被拒：本地 inproc 内置服务器
        {
          name: 'ssh',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://bad-ssh',
          headers: {},
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        },
        // 3. 被拒：导出的内置项在本地不存在
        {
          name: 'missing-builtin',
          type: 'stdio',
          command: null,
          args: null,
          env: { A: '1' },
          url: null,
          headers: null,
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: true
        },
        // 4. 成功：内置非 inproc 仅合并非空 env（空串/纯空白不覆盖）且先 disconnect 后 update
        {
          name: 'builtin-merge',
          type: 'stdio',
          command: null,
          args: null,
          env: { EXISTING: '   ', OVERRIDE: 'new-val', ADDED: 'added-val' },
          url: null,
          headers: null,
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: true
        },
        // 5. 成功：外部覆盖（先 disconnect 再 update，metadata 保持既有契约不改）
        {
          name: 'ext-overwrite',
          type: 'http',
          command: null,
          args: [],
          env: { E: '2' },
          url: 'https://new.example.com',
          headers: { 'X-New': '2' },
          metadata: { ignored: true },
          sensitiveStripped: false,
          isBuiltin: false
        },
        // 6. 成功：外部新建
        {
          name: 'ext-create',
          type: 'stdio',
          command: 'uvx',
          args: ['mcp-server'],
          env: { KEY: 'secret' },
          url: null,
          headers: {},
          metadata: { cwd: '/tmp' },
          sensitiveStripped: false,
          isBuiltin: false
        },
        // 7. 未勾选，不处理
        {
          name: 'unselected-mcp',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://skip.me',
          headers: {},
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        }
      ]
    }

    const res = await core.applyImportPayload(payload, {
      providerNames: ['p-ok', 'p-fail'],
      modelKeys: [],
      mcpNames: [
        '  Widget-Demo ',
        'ssh',
        'missing-builtin',
        'builtin-merge',
        'ext-overwrite',
        'ext-create'
      ]
    })

    expect(importProviderConfigs).toHaveBeenCalledTimes(1)
    expect(res.providers).toEqual([
      { name: 'p-ok', ok: true },
      { name: 'p-fail', ok: false, error: 'duplicate url' }
    ])

    // 逐项结果：前 3 项失败但不阻断后 3 项成功
    expect(res.mcpServers).toHaveLength(6)
    expect(res.mcpServers[0]).toMatchObject({ name: '  Widget-Demo ', ok: false })
    expect(res.mcpServers[0].error).toContain('widget-')
    expect(res.mcpServers[1]).toMatchObject({ name: 'ssh', ok: false })
    expect(res.mcpServers[1].error).toContain('built-in server')
    expect(res.mcpServers[2]).toMatchObject({ name: 'missing-builtin', ok: false })
    expect(res.mcpServers[2].error).toContain('not available')
    expect(res.mcpServers[3]).toEqual({ name: 'builtin-merge', ok: true })
    expect(res.mcpServers[4]).toEqual({ name: 'ext-overwrite', ok: true })
    expect(res.mcpServers[5]).toEqual({ name: 'ext-create', ok: true })

    // onError 记录 1 个失败 provider + 3 个失败 mcp
    expect(onError).toHaveBeenCalledTimes(4)

    // disconnect 发生在 update 之前
    expect(callOrder).toEqual([
      'disconnect:m-builtin',
      'update:m-builtin',
      'disconnect:m-existing',
      'update:m-existing'
    ])

    // 内置合并 env 后状态
    const mergedBuiltin = mcpById.get('m-builtin')!
    expect(JSON.parse(mergedBuiltin.env)).toEqual({
      EXISTING: 'keep',
      OVERRIDE: 'new-val',
      ADDED: 'added-val'
    })
    expect(mergedBuiltin.isEnabled).toBe(1)

    // 外部覆盖后状态（metadata 按现有契约不被 update patch 覆盖）
    const overwritten = mcpById.get('m-existing')!
    expect(overwritten.url).toBe('https://new.example.com')
    expect(JSON.parse(overwritten.headers)).toEqual({ 'X-New': '2' })
    expect(overwritten.metadata).toBe('{"preserved":true}')

    // 外部新建后状态
    expect(insert).toHaveBeenCalledTimes(1)
    const created = mcpById.get('mcp-new-1')!
    expect(created).toMatchObject({
      name: 'ext-create',
      type: 'stdio',
      command: 'uvx',
      args: JSON.stringify(['mcp-server']),
      env: JSON.stringify({ KEY: 'secret' }),
      metadata: JSON.stringify({ cwd: '/tmp' }),
      isEnabled: 1,
      isBuiltin: 0
    })
  })
})
