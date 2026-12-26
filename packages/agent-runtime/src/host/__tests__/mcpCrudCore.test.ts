import { describe, expect, it, vi } from 'vitest'
import type {
  McpServer,
  McpServerAddParams,
  McpServerStatus
} from '@shuvix/chat-protocol/types/mcp'
import {
  McpCrudCore,
  type McpCrudExistingRow,
  type McpCrudPorts,
  type McpCrudUpdateFields
} from '../mcpCrudCore'

function makeServer(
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

function makeRig(
  opts: {
    servers?: McpServer[]
    statuses?: Record<string, McpServerStatus>
    errors?: Record<string, string | undefined>
    overrides?: Partial<McpCrudPorts>
  } = {}
): {
  core: McpCrudCore
  byId: Map<string, McpServer>
  insert: ReturnType<typeof vi.fn<(server: McpServer) => Promise<void>>>
  update: ReturnType<typeof vi.fn<(id: string, fields: McpCrudUpdateFields) => Promise<void>>>
  deleteById: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>
  disconnect: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>
} {
  const byId = new Map<string, McpServer>((opts.servers ?? []).map((s) => [s.id, { ...s }]))
  const statuses = opts.statuses ?? {}
  const errors = opts.errors ?? {}

  const insert = vi.fn<(server: McpServer) => Promise<void>>(async (server) => {
    byId.set(server.id, { ...server })
  })
  const update = vi.fn<(id: string, fields: McpCrudUpdateFields) => Promise<void>>(async () => {
    return undefined
  })
  const deleteById = vi.fn<(id: string) => Promise<void>>(async (id) => {
    byId.delete(id)
  })
  const disconnect = vi.fn<(id: string) => Promise<void>>(async () => undefined)

  let seq = 1
  const ports: McpCrudPorts = {
    listAll: () => [...byId.values()],
    findById: (id): McpCrudExistingRow | undefined => byId.get(id),
    findByName: (name) => [...byId.values()].find((s) => s.name === name),
    getStatus: (id) => statuses[id] ?? 'disconnected',
    getError: (id) => errors[id],
    insert,
    update,
    deleteById,
    disconnect,
    createId: () => `mcp-${seq++}`,
    now: () => 1_700_000_000_000,
    ...opts.overrides
  }

  return {
    core: new McpCrudCore(ports),
    byId,
    insert,
    update,
    deleteById,
    disconnect
  }
}

describe('host/mcpCrudCore', () => {
  it('MCC-01 listInfo() 解析正常与异常 cachedTools 并补齐运行时 status / error', () => {
    const servers: McpServer[] = [
      makeServer({
        id: 's-valid',
        name: 'valid',
        type: 'http',
        cachedTools: JSON.stringify([{ name: 'tool_a' }, { name: 'tool_b' }])
      }),
      makeServer({ id: 's-empty', name: 'empty', type: 'stdio', cachedTools: '' }),
      makeServer({ id: 's-broken', name: 'broken', type: 'http', cachedTools: '{not-json' }),
      makeServer({ id: 's-obj', name: 'obj', type: 'http', cachedTools: '{}' }),
      makeServer({ id: 's-null', name: 'nil', type: 'http', cachedTools: 'null' }),
      makeServer({ id: 's-str', name: 'str', type: 'http', cachedTools: '"x"' }),
      makeServer({ id: 's-num', name: 'num', type: 'http', cachedTools: '123' })
    ]

    const { core } = makeRig({
      servers,
      statuses: {
        's-valid': 'connected',
        's-broken': 'error',
        's-empty': 'connecting'
      },
      errors: {
        's-broken': 'connection refused'
      }
    })

    const infos = core.listInfo()
    expect(infos).toHaveLength(7)

    const byId = new Map(infos.map((item) => [item.id, item]))
    expect(byId.get('s-valid')).toMatchObject({
      id: 's-valid',
      name: 'valid',
      status: 'connected',
      error: undefined,
      toolCount: 2
    })
    expect(byId.get('s-empty')).toMatchObject({
      status: 'connecting',
      error: undefined,
      toolCount: 0
    })
    expect(byId.get('s-broken')).toMatchObject({
      status: 'error',
      error: 'connection refused',
      toolCount: 0
    })
    for (const id of ['s-obj', 's-null', 's-str', 's-num']) {
      expect(byId.get(id)?.toolCount, id).toBe(0)
      expect(byId.get(id)?.status, id).toBe('disconnected')
      expect(byId.get(id)?.error, id).toBeUndefined()
    }
  })

  it('MCC-02 add() 校验传输类型白名单（默认 stdio/http 拒绝 inproc 与未知类型；自定义白名单放行与拦截）', async () => {
    const defaultRig = makeRig()

    await expect(
      defaultRig.core.add({ name: 'ok-stdio', type: 'stdio', command: 'npx' })
    ).resolves.toEqual({ success: true, id: 'mcp-1' })
    await expect(
      defaultRig.core.add({ name: 'ok-http', type: 'http', url: 'https://mcp.example.com' })
    ).resolves.toEqual({ success: true, id: 'mcp-2' })

    const beforeCount = defaultRig.insert.mock.calls.length
    for (const badType of ['inproc', 'sse', 'websocket']) {
      await expect(
        defaultRig.core.add({
          name: `bad-${badType}`,
          type: badType as McpServerAddParams['type']
        }),
        badType
      ).resolves.toEqual({
        success: false,
        error: `Unsupported MCP transport "${badType}"`
      })
    }
    expect(defaultRig.insert).toHaveBeenCalledTimes(beforeCount)

    // 自定义白名单仅允许 http：放行 http，拒绝 stdio 且不写库
    const httpOnlyRig = makeRig({
      overrides: { allowedTransports: ['http'] }
    })

    await expect(
      httpOnlyRig.core.add({ name: 'allowed-http', type: 'http', url: 'https://a.example.com' })
    ).resolves.toEqual({ success: true, id: 'mcp-1' })
    expect(httpOnlyRig.insert).toHaveBeenCalledTimes(1)

    await expect(
      httpOnlyRig.core.add({ name: 'blocked-stdio', type: 'stdio', command: 'node' })
    ).resolves.toEqual({
      success: false,
      error: 'Unsupported MCP transport "stdio"'
    })
    expect(httpOnlyRig.insert).toHaveBeenCalledTimes(1)
  })

  it('MCC-03 add() 省略 isAbsolutePath 时 cwd 仅做 trim，合并 meta.addedBy（默认 now 与显式 at）并规范化默认字段', async () => {
    const { core, insert } = makeRig({
      overrides: {
        isAbsolutePath: undefined,
        now: () => 1_700_000_123_456
      }
    })

    // 1. 相对路径 cwd 仅做 trim；meta.addedBy 省略 at 时回落到 now()
    const res1 = await core.add(
      {
        name: '  demo-srv  ',
        type: 'stdio',
        cwd: '  relative/workspace  '
      },
      { addedBy: { sessionId: 'sess-alpha' } }
    )
    expect(res1).toEqual({ success: true, id: 'mcp-1' })
    expect(insert).toHaveBeenNthCalledWith(1, {
      id: 'mcp-1',
      name: 'demo-srv',
      type: 'stdio',
      command: '',
      args: '[]',
      env: '{}',
      url: '',
      headers: '{}',
      metadata: JSON.stringify({
        cwd: 'relative/workspace',
        addedBy: { sessionId: 'sess-alpha', at: 1_700_000_123_456 }
      }),
      isEnabled: 1,
      isBuiltin: 0,
      cachedTools: '[]',
      createdAt: 1_700_000_123_456,
      updatedAt: 1_700_000_123_456
    })

    // 2. 显式 at 与纯空白 cwd（不写入 cwd 键）
    const res2 = await core.add(
      {
        name: 'explicit-at',
        type: 'http',
        url: 'https://mcp.example.com',
        cwd: '   ',
        args: ['--port', '8080'],
        env: { TOKEN: 'x' },
        headers: { Authorization: 'Bearer y' }
      },
      { addedBy: { sessionId: 'sess-beta', at: 9_876_543 } }
    )
    expect(res2).toEqual({ success: true, id: 'mcp-2' })
    const inserted2 = insert.mock.calls[1][0]
    expect(JSON.parse(inserted2.metadata)).toEqual({
      addedBy: { sessionId: 'sess-beta', at: 9_876_543 }
    })
    expect(inserted2.args).toBe('["--port","8080"]')
    expect(inserted2.env).toBe('{"TOKEN":"x"}')
    expect(inserted2.headers).toBe('{"Authorization":"Bearer y"}')

    // 3. 无 cwd 无 meta 时 metadata 为 '{}'
    await expect(core.add({ name: 'plain', type: 'http' })).resolves.toEqual({
      success: true,
      id: 'mcp-3'
    })
    expect(insert.mock.calls[2][0].metadata).toBe('{}')
  })

  it('MCC-04 update() requireExisting: true 缺失行拒绝且不写不断开；默认不传仍调用 update 与 disconnect', async () => {
    const { core, update, disconnect } = makeRig()

    await expect(
      core.update({ id: 'missing-1', isEnabled: false }, { requireExisting: true })
    ).resolves.toEqual({
      success: false,
      error: 'MCP server not found'
    })
    expect(update).not.toHaveBeenCalled()
    expect(disconnect).not.toHaveBeenCalled()

    await expect(core.update({ id: 'missing-1', isEnabled: false })).resolves.toEqual({
      success: true
    })
    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith('missing-1', { isEnabled: 0 })
    expect(disconnect).toHaveBeenCalledTimes(1)
    expect(disconnect).toHaveBeenCalledWith('missing-1')
  })

  it('MCC-05 update() 内置服务器严格白名单：忽略非法 type/name/cwd/command/args/url，仅写 env/headers/isEnabled 并 disconnect', async () => {
    const builtin = makeServer({
      id: 'builtin-ssh',
      name: 'ssh',
      type: 'inproc',
      isBuiltin: 1
    })
    const { core, update, disconnect } = makeRig({
      servers: [builtin],
      overrides: {
        allowedTransports: ['http'],
        isAbsolutePath: () => false
      }
    })

    await expect(
      core.update({
        id: 'builtin-ssh',
        type: 'bogus' as 'http',
        name: 'widget-illegal__name',
        cwd: 'relative/should-be-ignored',
        command: 'rm',
        args: ['-rf', '/'],
        url: 'https://evil.example.com',
        env: { SSH_AUTH: '1' },
        headers: { 'X-Header': 'ok' },
        isEnabled: false
      })
    ).resolves.toEqual({ success: true })

    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith('builtin-ssh', {
      env: JSON.stringify({ SSH_AUTH: '1' }),
      headers: JSON.stringify({ 'X-Header': 'ok' }),
      isEnabled: 0
    })
    const passedFields = update.mock.calls[0][1]
    expect(passedFields).not.toHaveProperty('type')
    expect(passedFields).not.toHaveProperty('name')
    expect(passedFields).not.toHaveProperty('command')
    expect(passedFields).not.toHaveProperty('args')
    expect(passedFields).not.toHaveProperty('url')
    expect(passedFields).not.toHaveProperty('metadata')
    expect(disconnect).toHaveBeenCalledWith('builtin-ssh')

    // isEnabled: true -> 1
    await expect(core.update({ id: 'builtin-ssh', isEnabled: true })).resolves.toEqual({
      success: true
    })
    expect(update).toHaveBeenLastCalledWith('builtin-ssh', { isEnabled: 1 })
  })

  it('MCC-06 update() 非内置行传输白名单、组合 metadata 补丁（cwd + transport: undefined）与 update 严格先于 disconnect', async () => {
    const existing = makeServer({
      id: 'ext-1',
      name: 'remote',
      type: 'http',
      url: 'https://old.example.com',
      isBuiltin: 0
    })
    const callOrder: string[] = []
    let releaseUpdate!: () => void
    const updateStarted = new Promise<void>((resolve) => {
      releaseUpdate = resolve
    })

    const { core, update, disconnect } = makeRig({
      servers: [existing],
      overrides: {
        allowedTransports: ['http', 'stdio']
      }
    })

    // 1. 不在白名单内的传输类型被拒，不写库不断开
    await expect(core.update({ id: 'ext-1', type: 'inproc' as 'http' })).resolves.toEqual({
      success: false,
      error: 'Unsupported MCP transport "inproc"'
    })
    expect(update).not.toHaveBeenCalled()
    expect(disconnect).not.toHaveBeenCalled()

    // 2. 变更 url + cwd 时 metadata 同时携带 cwd 与 transport: undefined，且 await update 严格先于 disconnect
    update.mockImplementationOnce(async () => {
      callOrder.push('update:start')
      releaseUpdate()
      await new Promise((r) => setTimeout(r, 15))
      callOrder.push('update:end')
    })
    disconnect.mockImplementationOnce(async () => {
      callOrder.push('disconnect')
    })

    const updatePromise = core.update({
      id: 'ext-1',
      url: 'https://new.example.com',
      cwd: '  /opt/mcp  '
    })
    await updateStarted
    await expect(updatePromise).resolves.toEqual({ success: true })

    expect(callOrder).toEqual(['update:start', 'update:end', 'disconnect'])
    const patch = update.mock.calls[0][1]
    expect(patch.url).toBe('https://new.example.com')
    expect(patch.metadata).toEqual({ cwd: '/opt/mcp', transport: undefined })
    expect(patch.metadata && 'transport' in patch.metadata).toBe(true)
    expect(patch.metadata?.transport).toBeUndefined()
  })

  it('MCC-07 delete() 拒绝内置服务器且不调端口；普通行先 await disconnect 再 await deleteById', async () => {
    const builtin = makeServer({
      id: 'b-1',
      name: 'database',
      type: 'inproc',
      isBuiltin: 1
    })
    const normal = makeServer({
      id: 'u-1',
      name: 'custom-mcp',
      type: 'http',
      isBuiltin: 0
    })
    const { core, disconnect, deleteById } = makeRig({
      servers: [builtin, normal]
    })

    await expect(core.delete('b-1')).resolves.toEqual({
      success: false,
      error: 'Built-in MCP server "database" cannot be deleted'
    })
    expect(disconnect).not.toHaveBeenCalled()
    expect(deleteById).not.toHaveBeenCalled()

    const order: string[] = []
    disconnect.mockImplementationOnce(async () => {
      order.push('disconnect:start')
      await new Promise((r) => setTimeout(r, 15))
      order.push('disconnect:end')
    })
    deleteById.mockImplementationOnce(async () => {
      order.push('deleteById')
    })

    await expect(core.delete('u-1')).resolves.toEqual({ success: true })
    expect(order).toEqual(['disconnect:start', 'disconnect:end', 'deleteById'])
    expect(disconnect).toHaveBeenCalledWith('u-1')
    expect(deleteById).toHaveBeenCalledWith('u-1')
  })
})
