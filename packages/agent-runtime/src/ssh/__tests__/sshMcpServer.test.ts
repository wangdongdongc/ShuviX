/**
 * 跨端共享 SSH 纯函数与内置 MCP server（`@shuvix/agent-runtime/src/ssh/*`）单测：
 *   - U-SSH-01..09：`resolveSshHopChain`、`clampSshTimeout`、`unsafeRemotePathReason`、`formatSshHostLine`
 *   - U-MCP-01..11：`createSharedSshMcpServer` 隔着 `InMemoryTransport.createLinkedPair()` + MCP `Client`
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { SecurityContext } from '../../security/types'
import {
  SSH_DEFAULT_TIMEOUT_SEC,
  SSH_MAX_JUMP_DEPTH,
  SSH_MAX_LISTED_HOSTS,
  SSH_MAX_TIMEOUT_SEC,
  clampSshTimeout,
  formatSshHostLine,
  resolveSshHopChain,
  unsafeRemotePathReason,
  type SshBackend,
  type SshCredentialLookupRecord,
  type SshHostEntry
} from '../backend'
import { createSharedSshMcpServer, type CreateSharedSshMcpServerOptions } from '../mcpServer'

function makeCred(
  overrides: Partial<SshCredentialLookupRecord> & { id: string; name: string }
): SshCredentialLookupRecord {
  return {
    host: '10.0.0.10',
    port: 22,
    username: 'deploy',
    authType: 'key',
    privateKey: '---PRIVATE KEY---',
    passphrase: '',
    password: '',
    jumpHostId: null,
    ...overrides
  }
}

describe('SSH pure helpers (U-SSH-01..09)', () => {
  it('U-SSH-01 resolveSshHopChain: 直连节点 trim host/username 并保留全部字段', async () => {
    const hops = await resolveSshHopChain(
      {
        id: 'h1',
        host: '  prod.example.com  ',
        port: 2222,
        username: '  ops  ',
        authType: 'key',
        privateKey: 'KEY-DATA',
        passphrase: 'secret',
        password: '',
        jumpHostId: null
      },
      () => undefined
    )

    expect(hops).toEqual([
      {
        host: 'prod.example.com',
        port: 2222,
        username: 'ops',
        authType: 'key',
        privateKey: 'KEY-DATA',
        passphrase: 'secret',
        password: ''
      }
    ])
  })

  it('U-SSH-02 resolveSshHopChain: 多级跳板机按外层 → 内层 → 目标顺序解析（支持 sync 与 async lookup）', async () => {
    const outer = makeCred({
      id: 'outer',
      name: 'bastion-outer',
      host: '  outer.example.com ',
      port: 2201,
      username: '  jump1 ',
      authType: 'password',
      password: 'pw1',
      privateKey: '',
      jumpHostId: null
    })
    const inner = makeCred({
      id: 'inner',
      name: 'bastion-inner',
      host: ' inner.internal ',
      port: 2202,
      username: ' jump2 ',
      authType: 'key',
      privateKey: 'KEY2',
      passphrase: 'pp2',
      jumpHostId: 'outer'
    })
    const target = makeCred({
      id: 'target',
      name: 'app-01',
      host: ' 10.1.2.3 ',
      port: 22,
      username: ' app ',
      jumpHostId: 'inner'
    })
    const byId = new Map<string, SshCredentialLookupRecord>([
      [outer.id, outer],
      [inner.id, inner]
    ])

    const syncHops = await resolveSshHopChain(target, (id) => byId.get(id))
    const asyncHops = await resolveSshHopChain(target, async (id) => byId.get(id))

    const expected = [
      {
        host: 'outer.example.com',
        port: 2201,
        username: 'jump1',
        authType: 'password',
        privateKey: '',
        passphrase: '',
        password: 'pw1'
      },
      {
        host: 'inner.internal',
        port: 2202,
        username: 'jump2',
        authType: 'key',
        privateKey: 'KEY2',
        passphrase: 'pp2',
        password: ''
      },
      {
        host: '10.1.2.3',
        port: 22,
        username: 'app',
        authType: 'key',
        privateKey: '---PRIVATE KEY---',
        passphrase: '',
        password: ''
      }
    ]

    expect(syncHops).toEqual(expected)
    expect(asyncHops).toEqual(expected)
  })

  it('U-SSH-03 resolveSshHopChain: 目标节点 host/username/port 非法时抛错', async () => {
    const base = makeCred({ id: 't', name: 't' })

    await expect(resolveSshHopChain({ ...base, host: '   ' }, () => undefined)).rejects.toThrow(
      'Host is required'
    )
    await expect(resolveSshHopChain({ ...base, username: '' }, () => undefined)).rejects.toThrow(
      'Username is required'
    )
    for (const badPort of [0, -1, 65536, 22.5, Number.NaN]) {
      await expect(resolveSshHopChain({ ...base, port: badPort }, () => undefined)).rejects.toThrow(
        /Invalid SSH port/
      )
    }
  })

  it('U-SSH-04 resolveSshHopChain: 跳板机节点缺少 host/username 或端口非法时抛错', async () => {
    const target = makeCred({ id: 'target', name: 'target', jumpHostId: 'bad-hop' })

    await expect(
      resolveSshHopChain(target, () => makeCred({ id: 'bad-hop', name: 'bad', host: '   ' }))
    ).rejects.toThrow(/missing host/)

    await expect(
      resolveSshHopChain(target, () => makeCred({ id: 'bad-hop', name: 'bad', username: '  ' }))
    ).rejects.toThrow(/missing username/)

    await expect(
      resolveSshHopChain(target, () => makeCred({ id: 'bad-hop', name: 'bad', port: 70000 }))
    ).rejects.toThrow(/Invalid SSH jump host port/)
  })

  it('U-SSH-05 resolveSshHopChain: 自引用与多节点环路均抛错', async () => {
    const selfRef = makeCred({ id: 'self', name: 'self', jumpHostId: 'self' })
    await expect(resolveSshHopChain(selfRef, () => selfRef)).rejects.toThrow(/cycle/)

    const a = makeCred({ id: 'a', name: 'a', jumpHostId: 'b' })
    const b = makeCred({ id: 'b', name: 'b', jumpHostId: 'a' })
    const map = new Map([
      ['a', a],
      ['b', b]
    ])
    await expect(resolveSshHopChain(a, (id) => map.get(id))).rejects.toThrow(/cycle/)
  })

  it('U-SSH-06 resolveSshHopChain: 8 跳跳板机放行，9 跳跳板机拒绝', async () => {
    const buildChain = (
      jumpCount: number
    ): {
      target: SshCredentialLookupRecord
      map: Map<string, SshCredentialLookupRecord>
    } => {
      const map = new Map<string, SshCredentialLookupRecord>()
      let prevId: string | null = null
      for (let i = 1; i <= jumpCount; i++) {
        const id = `hop-${i}`
        map.set(id, makeCred({ id, name: id, host: `${id}.internal`, jumpHostId: prevId }))
        prevId = id
      }
      const target = makeCred({
        id: 'target',
        name: 'target',
        host: 'dst.internal',
        jumpHostId: prevId
      })
      return { target, map }
    }

    const okChain = buildChain(SSH_MAX_JUMP_DEPTH)
    const hops = await resolveSshHopChain(okChain.target, (id) => okChain.map.get(id))
    expect(hops).toHaveLength(SSH_MAX_JUMP_DEPTH + 1)
    expect(hops[0].host).toBe('hop-1.internal')
    expect(hops[hops.length - 1].host).toBe('dst.internal')

    const tooDeep = buildChain(SSH_MAX_JUMP_DEPTH + 1)
    await expect(resolveSshHopChain(tooDeep.target, (id) => tooDeep.map.get(id))).rejects.toThrow(
      new RegExp(`exceeds maximum depth \\(${SSH_MAX_JUMP_DEPTH}\\)`)
    )
  })

  it('U-SSH-07 resolveSshHopChain: 缺失跳板机抛错', async () => {
    const target = makeCred({ id: 'target', name: 'target', jumpHostId: 'ghost' })
    await expect(resolveSshHopChain(target, () => undefined)).rejects.toThrow(
      'SSH jump host "ghost" does not exist'
    )
  })

  it('U-SSH-08 clampSshTimeout: 边界与非法输入回退或钳位', () => {
    expect(clampSshTimeout(undefined)).toBe(SSH_DEFAULT_TIMEOUT_SEC)
    expect(clampSshTimeout('60')).toBe(SSH_DEFAULT_TIMEOUT_SEC)
    expect(clampSshTimeout(Number.NaN)).toBe(SSH_DEFAULT_TIMEOUT_SEC)
    expect(clampSshTimeout(Number.POSITIVE_INFINITY)).toBe(SSH_DEFAULT_TIMEOUT_SEC)
    expect(clampSshTimeout(0)).toBe(SSH_DEFAULT_TIMEOUT_SEC)
    expect(clampSshTimeout(-10)).toBe(SSH_DEFAULT_TIMEOUT_SEC)
    expect(clampSshTimeout(0.4)).toBe(1)
    expect(clampSshTimeout(45.9)).toBe(45)
    expect(clampSshTimeout(SSH_MAX_TIMEOUT_SEC + 999)).toBe(SSH_MAX_TIMEOUT_SEC)
    expect(clampSshTimeout(300)).toBe(300)
  })

  it('U-SSH-09 unsafeRemotePathReason 与 formatSshHostLine 覆盖所有分支', () => {
    expect(unsafeRemotePathReason('')).toMatch(/must not be empty/)
    expect(unsafeRemotePathReason('   ')).toMatch(/must not be empty/)
    expect(unsafeRemotePathReason('/tmp/a\0b')).toMatch(/NUL/)
    expect(unsafeRemotePathReason('/tmp/a\nb')).toMatch(/newlines/)
    expect(unsafeRemotePathReason('/tmp/a\r')).toMatch(/newlines/)
    expect(unsafeRemotePathReason('/tmp/a.txt\n')).toMatch(/newlines/)
    expect(unsafeRemotePathReason('-oProxyCommand=id')).toMatch(/start with "-"/)
    expect(unsafeRemotePathReason('  -rf')).toMatch(/start with "-"/)
    expect(unsafeRemotePathReason('/var/log/app.log')).toBeNull()

    expect(
      formatSshHostLine({ alias: 'prod', user: 'root', hostname: '10.0.0.1', port: 2222 }, false)
    ).toBe('prod  →  root@10.0.0.1:2222')
    expect(formatSshHostLine({ alias: 'bare' }, false)).toBe('bare')
    expect(
      formatSshHostLine(
        { alias: 'app', user: 'deploy', hostname: '10.0.0.2', jumpHostName: 'bastion' },
        false
      )
    ).toBe('app  →  deploy@10.0.0.2  [via bastion]')
    expect(
      formatSshHostLine(
        { alias: 'app', user: 'deploy', hostname: '10.0.0.2', jumpHostName: 'bastion' },
        true
      )
    ).toBe('app  →  deploy@10.0.0.2  [via bastion, connected]')
  })
})

describe('createSharedSshMcpServer (U-MCP-01..11)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  function createMockSecurity(): {
    security: SecurityContext
    enforceCommand: ReturnType<typeof vi.fn>
    enforcePath: ReturnType<typeof vi.fn>
  } {
    const enforceCommand = vi.fn(async () => ({ status: 'proceed' as const }))
    const enforcePath = vi.fn(async () => undefined)
    const security = {
      enforceCommand,
      enforcePath
    } as unknown as SecurityContext
    return { security, enforceCommand, enforcePath }
  }

  function createMockBackend(overrides: Partial<SshBackend> = {}): {
    backend: SshBackend
    listHosts: ReturnType<typeof vi.fn>
    exec: ReturnType<typeof vi.fn>
    upload: ReturnType<typeof vi.fn>
    download: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
    onClose: ReturnType<typeof vi.fn>
  } {
    const defaultHosts: SshHostEntry[] = [
      { alias: 'web-1', hostname: '10.0.1.10', user: 'ubuntu', port: 22, source: 'managed' }
    ]
    const listHosts = vi.fn(async () => ({
      sourceLabel: 'Settings → Remote Resources → SSH',
      hosts: defaultHosts,
      connectedAliases: [] as string[]
    }))
    const exec = vi.fn(async () => ({
      kind: 'result' as const,
      result: { stdout: 'ok\n', stderr: '', exitCode: 0, timedOut: false }
    }))
    const upload = vi.fn(async () => ({ ok: true as const, detail: '42 bytes uploaded' }))
    const download = vi.fn(async () => ({ ok: true as const, detail: '18 bytes downloaded' }))
    const disconnect = vi.fn(async (host?: string) => ({
      wasConnected: Boolean(host),
      closed: host ? [host] : []
    }))
    const onClose = vi.fn()

    const backend: SshBackend = {
      supportsBackground: false,
      listHosts,
      exec,
      upload,
      download,
      disconnect,
      onClose,
      ...overrides
    }
    return { backend, listHosts, exec, upload, download, disconnect, onClose }
  }

  async function mountServer(
    opts: Partial<CreateSharedSshMcpServerOptions> & { backend: SshBackend }
  ): Promise<{
    client: Client
    serverTransport: InMemoryTransport
    clientTransport: InMemoryTransport
    enforceCommand: ReturnType<typeof vi.fn>
    enforcePath: ReturnType<typeof vi.fn>
  }> {
    const sec = createMockSecurity()
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await createSharedSshMcpServer(
      {
        backend: opts.backend,
        security: opts.security ?? (() => sec.security),
        resolveLocalPath: opts.resolveLocalPath ?? ((p) => `/resolved/${p}`),
        sanitizeOutput: opts.sanitizeOutput,
        abortError: opts.abortError
      },
      serverTransport
    )
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    await client.connect(clientTransport)
    cleanups.push(async () => {
      await client.close().catch(() => undefined)
    })
    return {
      client,
      serverTransport,
      clientTransport,
      enforceCommand: sec.enforceCommand,
      enforcePath: sec.enforcePath
    }
  }

  it('U-MCP-01 工具列表按 supportsBackground 与 supportsSync 条件声明', async () => {
    const basic = createMockBackend({ supportsBackground: false })
    const mountedBasic = await mountServer({ backend: basic.backend })
    const basicList = await mountedBasic.client.listTools()
    const basicNames = basicList.tools.map((t) => t.name)
    expect(basicNames).toEqual(['list-hosts', 'exec', 'upload', 'download', 'disconnect'])
    const basicExecProps = (
      basicList.tools.find((t) => t.name === 'exec')?.inputSchema as {
        properties?: Record<string, unknown>
      }
    ).properties
    expect(basicExecProps).not.toHaveProperty('run_in_background')

    const full = createMockBackend({
      supportsBackground: true,
      supportsSync: async () => true,
      sync: vi.fn(async () => ({ ok: true as const }))
    })
    const mountedFull = await mountServer({ backend: full.backend })
    const fullList = await mountedFull.client.listTools()
    expect(fullList.tools.map((t) => t.name)).toEqual([
      'list-hosts',
      'exec',
      'upload',
      'download',
      'sync',
      'disconnect'
    ])
    const fullExecProps = (
      fullList.tools.find((t) => t.name === 'exec')?.inputSchema as {
        properties?: Record<string, unknown>
      }
    ).properties
    expect(fullExecProps).toHaveProperty('run_in_background')
  })

  it('U-MCP-02 list-hosts 覆盖正常返回、空表与 200 条上限截断', async () => {
    const mock = createMockBackend()
    mock.listHosts.mockResolvedValueOnce({
      sourceLabel: 'Managed',
      hosts: [
        {
          alias: 'prod',
          hostname: '10.0.0.1',
          user: 'ops',
          port: 2222,
          source: 'managed',
          jumpHostName: 'bastion'
        }
      ],
      connectedAliases: ['prod']
    })
    const { client } = await mountServer({ backend: mock.backend })

    const normal = await client.callTool({ name: 'list-hosts', arguments: {} })
    expect(normal.isError).toBeFalsy()
    expect((normal.content as Array<{ text: string }>)[0].text).toContain(
      'prod  →  ops@10.0.0.1:2222  [via bastion, connected]'
    )
    expect(normal.structuredContent).toMatchObject({
      configPath: 'Managed',
      total: 1,
      truncated: false,
      hosts: [{ alias: 'prod', connected: true }]
    })

    // 空表
    mock.listHosts.mockResolvedValueOnce({
      sourceLabel: 'Managed',
      hosts: [],
      connectedAliases: []
    })
    const empty = await client.callTool({ name: 'list-hosts', arguments: {} })
    expect(empty.isError).toBeFalsy()
    expect((empty.content as Array<{ text: string }>)[0].text).toContain(
      'No SSH host aliases are configured'
    )
    expect(empty.structuredContent).toMatchObject({ total: 0, truncated: false, hosts: [] })

    // 超过 200 条截断
    const many: SshHostEntry[] = Array.from({ length: SSH_MAX_LISTED_HOSTS + 5 }, (_, i) => ({
      alias: `host-${i}`,
      hostname: `10.0.0.${i % 255}`
    }))
    mock.listHosts.mockResolvedValueOnce({
      sourceLabel: 'Managed',
      hosts: many,
      connectedAliases: []
    })
    const truncated = await client.callTool({ name: 'list-hosts', arguments: {} })
    expect((truncated.content as Array<{ text: string }>)[0].text).toContain('… 5 more not shown')
    expect(truncated.structuredContent).toMatchObject({
      total: SSH_MAX_LISTED_HOSTS + 5,
      truncated: true
    })
    expect((truncated.structuredContent as { hosts: unknown[] }).hosts.length).toBe(
      SSH_MAX_LISTED_HOSTS
    )
  })

  it('U-MCP-03 exec 别名校验与空命令拒绝（均不触达安全门与后端）', async () => {
    const mock = createMockBackend()
    const { client, enforceCommand } = await mountServer({ backend: mock.backend })

    const noHost = await client.callTool({
      name: 'exec',
      arguments: { host: '  ', command: 'ls', description: 'list' }
    })
    expect(noHost.isError).toBe(true)
    expect((noHost.content as Array<{ text: string }>)[0].text).toContain('alias is required')

    const dashHost = await client.callTool({
      name: 'exec',
      arguments: { host: '-oProxyCommand=id', command: 'ls', description: 'list' }
    })
    expect(dashHost.isError).toBe(true)
    expect((dashHost.content as Array<{ text: string }>)[0].text).toContain(
      'not a usable host alias'
    )

    const unknownHost = await client.callTool({
      name: 'exec',
      arguments: { host: 'unknown', command: 'ls', description: 'list' }
    })
    expect(unknownHost.isError).toBe(true)
    expect((unknownHost.content as Array<{ text: string }>)[0].text).toContain('web-1')

    const emptyCmd = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: '   ', description: 'empty' }
    })
    expect(emptyCmd.isError).toBe(true)
    expect((emptyCmd.content as Array<{ text: string }>)[0].text).toContain('`command` is required')

    expect(enforceCommand).not.toHaveBeenCalled()
    expect(mock.exec).not.toHaveBeenCalled()
  })

  it('U-MCP-04 exec 安全门禁：_meta 透传 owner/toolCallId、feedback、deny 与 abort', async () => {
    const mock = createMockBackend()
    const { client, enforceCommand } = await mountServer({
      backend: mock.backend,
      abortError: 'CUSTOM_ABORT'
    })

    // 1. 正常放行 + _meta 透传
    const ok = await client.callTool({
      name: 'exec',
      arguments: {
        host: 'web-1',
        command: 'uptime',
        description: 'check load',
        timeout: 30
      },
      _meta: {
        'shuvix.dev/toolCallId': 'call-123',
        'shuvix.dev/taskId': 7,
        'shuvix.dev/conversationId': 42
      }
    })
    expect(ok.isError).toBeFalsy()
    expect(enforceCommand).toHaveBeenCalledWith(
      { channel: 'ssh', command: 'uptime', host: 'web-1' },
      expect.objectContaining({
        toolCallId: 'call-123',
        taskId: 7,
        conversationId: 42,
        toolName: 'mcp__ssh__exec',
        description: 'check load',
        abortError: 'CUSTOM_ABORT',
        onOther: 'return',
        missingChannel: 'deny'
      })
    )
    expect(mock.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'uptime',
        timeoutSec: 30,
        toolCallId: 'call-123'
      })
    )

    // 2. feedback：不调用后端，返回用户反馈文本（非 isError）
    mock.exec.mockClear()
    enforceCommand.mockResolvedValueOnce({ status: 'feedback', text: 'Use staging instead' })
    const fb = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'rm -rf /tmp/x', description: 'clean' }
    })
    expect(fb.isError).toBeFalsy()
    expect((fb.content as Array<{ text: string }>)[0].text).toContain('Use staging instead')
    expect(mock.exec).not.toHaveBeenCalled()

    // 3. deny（抛错）：返回 isError 且不调用后端
    enforceCommand.mockRejectedValueOnce(new Error('Denied by policy'))
    const denied = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'reboot', description: 'reboot' }
    })
    expect(denied.isError).toBe(true)
    expect((denied.content as Array<{ text: string }>)[0].text).toContain('Denied by policy')
    expect(mock.exec).not.toHaveBeenCalled()

    // 4. 在审批期间客户端取消（abort）：不调用后端
    const ac = new AbortController()
    enforceCommand.mockImplementationOnce(async (_obj, opts: { signal?: AbortSignal }) => {
      ac.abort()
      // 等 cancel 通知传播到 server extra.signal
      await new Promise((r) => setTimeout(r, 15))
      expect(opts.signal?.aborted).toBe(true)
      return { status: 'proceed' as const }
    })
    await expect(
      client.callTool(
        {
          name: 'exec',
          arguments: { host: 'web-1', command: 'sleep 10', description: 'wait' }
        },
        undefined,
        { signal: ac.signal }
      )
    ).rejects.toThrow()
    expect(mock.exec).not.toHaveBeenCalled()
  })

  it('U-MCP-05 exec 结果格式化：text/error/空输出/超时/非零码/aborted 与 sanitizeOutput', async () => {
    const mock = createMockBackend()
    const sanitizeOutput = vi.fn((raw: string, cmd: string) => `[sanitized:${cmd}] ${raw}`)
    const { client } = await mountServer({ backend: mock.backend, sanitizeOutput })

    // kind: 'text'
    mock.exec.mockResolvedValueOnce({ kind: 'text', text: 'background task #1' })
    const textRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'build', description: 'bg' }
    })
    expect(textRes.isError).toBeFalsy()
    expect((textRes.content as Array<{ text: string }>)[0].text).toBe('background task #1')

    // kind: 'error'
    mock.exec.mockResolvedValueOnce({ kind: 'error', error: 'auth failed' })
    const errRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'id', description: 'id' }
    })
    expect(errRes.isError).toBe(true)
    expect((errRes.content as Array<{ text: string }>)[0].text).toBe('auth failed')

    // kind: 'result' with stderr + non-zero exit + sanitizeOutput
    mock.exec.mockResolvedValueOnce({
      kind: 'result',
      result: { stdout: 'out', stderr: 'err', exitCode: 2, timedOut: false }
    })
    const nonZero = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'grep foo', description: 'grep' }
    })
    expect(nonZero.isError).toBeFalsy()
    expect((nonZero.content as Array<{ text: string }>)[0].text).toBe(
      '[sanitized:grep foo] out\nerr\n\n[Exit code: 2]'
    )

    // timedOut
    mock.exec.mockResolvedValueOnce({
      kind: 'result',
      result: { stdout: 'partial', stderr: '', exitCode: 124, timedOut: true }
    })
    const timedOut = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'slow', description: 'slow', timeout: 5 }
    })
    expect((timedOut.content as Array<{ text: string }>)[0].text).toContain(
      '[Command timed out after 5s]'
    )

    // aborted
    mock.exec.mockResolvedValueOnce({
      kind: 'result',
      result: { stdout: '', stderr: '', exitCode: 130, timedOut: false, aborted: true }
    })
    const aborted = await client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'stop', description: 'stop' }
    })
    expect(aborted.isError).toBe(true)
    expect((aborted.content as Array<{ text: string }>)[0].text).toBe('Aborted')

    // 空输出（不传 sanitizeOutput 时返回 '(no output)'）
    const plainMock = createMockBackend()
    plainMock.exec.mockResolvedValueOnce({
      kind: 'result',
      result: { stdout: '', stderr: '', exitCode: 0, timedOut: false }
    })
    const plain = await mountServer({ backend: plainMock.backend })
    const emptyOut = await plain.client.callTool({
      name: 'exec',
      arguments: { host: 'web-1', command: 'true', description: 'noop' }
    })
    expect((emptyOut.content as Array<{ text: string }>)[0].text).toBe('(no output)')
  })

  it('U-MCP-06 upload/download 在 trim 前拦截不安全 remotePath（含尾随换行/NUL/前导 -）', async () => {
    const mock = createMockBackend()
    const { client, enforcePath } = await mountServer({ backend: mock.backend })

    for (const badRemote of ['/tmp/file.txt\n', '/tmp/a\0b', '-evil', '  -rf']) {
      const res = await client.callTool({
        name: 'upload',
        arguments: { host: 'web-1', localPath: 'a.txt', remotePath: badRemote }
      })
      expect(res.isError).toBe(true)
      expect((res.content as Array<{ text: string }>)[0].text).toMatch(/Invalid remotePath/)
    }

    const missingLocal = await client.callTool({
      name: 'download',
      arguments: { host: 'web-1', localPath: '   ', remotePath: '/tmp/a.txt' }
    })
    expect(missingLocal.isError).toBe(true)
    expect((missingLocal.content as Array<{ text: string }>)[0].text).toContain(
      '`localPath` is required'
    )

    expect(enforcePath).not.toHaveBeenCalled()
    expect(mock.upload).not.toHaveBeenCalled()
    expect(mock.download).not.toHaveBeenCalled()
  })

  it('U-MCP-07 upload/download 归一化本地路径后过 enforcePath 并格式化传输结果', async () => {
    const mock = createMockBackend()
    const resolveLocalPath = vi.fn((p: string) => `/workspace/${p.replace(/^\.\//, '')}`)
    const { client, enforcePath } = await mountServer({
      backend: mock.backend,
      resolveLocalPath
    })

    // upload -> enforcePath('read')
    const up = await client.callTool({
      name: 'upload',
      arguments: {
        host: 'web-1',
        localPath: './dist/app.tgz',
        remotePath: ' /srv/app.tgz ',
        timeout: 45
      },
      _meta: { 'shuvix.dev/toolCallId': 'up-1', 'shuvix.dev/conversationId': 9 }
    })
    expect(up.isError).toBeFalsy()
    expect((up.content as Array<{ text: string }>)[0].text).toBe('Upload done.\n42 bytes uploaded')
    expect(enforcePath).toHaveBeenCalledWith(
      'read',
      '/workspace/dist/app.tgz',
      expect.objectContaining({
        toolCallId: 'up-1',
        conversationId: 9,
        toolName: 'mcp__ssh__upload',
        displayPath: './dist/app.tgz',
        description: 'Send to "web-1": /srv/app.tgz',
        missingChannel: 'deny'
      })
    )
    expect(mock.upload).toHaveBeenCalledWith(
      expect.objectContaining({
        localPath: '/workspace/dist/app.tgz',
        remotePath: '/srv/app.tgz',
        timeoutSec: 45
      })
    )

    // download -> enforcePath('write') + 失败与超时分支
    mock.download.mockResolvedValueOnce({ ok: false, error: 'permission denied' })
    const dlErr = await client.callTool({
      name: 'download',
      arguments: { host: 'web-1', localPath: 'out.log', remotePath: '/var/log/a.log' }
    })
    expect(dlErr.isError).toBe(true)
    expect((dlErr.content as Array<{ text: string }>)[0].text).toBe(
      'Download failed: permission denied'
    )
    expect(enforcePath).toHaveBeenLastCalledWith(
      'write',
      '/workspace/out.log',
      expect.objectContaining({ toolName: 'mcp__ssh__download' })
    )

    mock.download.mockResolvedValueOnce({ ok: false, error: 'timeout', timedOut: true })
    const dlTimeout = await client.callTool({
      name: 'download',
      arguments: { host: 'web-1', localPath: 'out.log', remotePath: '/var/log/a.log', timeout: 10 }
    })
    expect(dlTimeout.isError).toBe(true)
    expect((dlTimeout.content as Array<{ text: string }>)[0].text).toBe(
      'Download timed out after 10s.'
    )

    // enforcePath 拒绝时直接返回 isError 且不调后端
    mock.upload.mockClear()
    enforcePath.mockRejectedValueOnce(new Error('Path blocked'))
    const blocked = await client.callTool({
      name: 'upload',
      arguments: { host: 'web-1', localPath: '/etc/shadow', remotePath: '/tmp/x' }
    })
    expect(blocked.isError).toBe(true)
    expect((blocked.content as Array<{ text: string }>)[0].text).toBe('Path blocked')
    expect(mock.upload).not.toHaveBeenCalled()
  })

  it('U-MCP-08 sync 方向校验、参数透传与后端不支持兜底', async () => {
    const syncFn = vi.fn(async () => ({ ok: true as const }))
    const mock = createMockBackend({ supportsSync: async () => true, sync: syncFn })
    const { client, enforcePath } = await mountServer({ backend: mock.backend })

    const badDir = await client.callTool({
      name: 'sync',
      arguments: {
        host: 'web-1',
        direction: 'sideways',
        localPath: 'src',
        remotePath: '/srv/src'
      }
    })
    expect(badDir.isError).toBe(true)
    expect((badDir.content as Array<{ text: string }>)[0].text).toContain(
      '`direction` must be "up" or "down"'
    )

    const okSync = await client.callTool({
      name: 'sync',
      arguments: {
        host: 'web-1',
        direction: 'up',
        localPath: 'src',
        remotePath: '/srv/src',
        delete: true,
        dry_run: true,
        timeout: 60
      }
    })
    expect(okSync.isError).toBeFalsy()
    expect((okSync.content as Array<{ text: string }>)[0].text).toBe('Sync done.')
    expect(enforcePath).toHaveBeenCalledWith(
      'read',
      '/resolved/src',
      expect.objectContaining({ toolName: 'mcp__ssh__sync' })
    )
    expect(syncFn).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'up',
        localPath: '/resolved/src',
        remotePath: '/srv/src',
        deleteExtra: true,
        dryRun: true,
        timeoutSec: 60
      })
    )

    // 后端未实现 sync 时的兜底提示
    const noSyncMock = createMockBackend({ sync: undefined })
    const mountedNoSync = await mountServer({ backend: noSyncMock.backend })
    const unsupported = await mountedNoSync.client.callTool({
      name: 'sync',
      arguments: { host: 'web-1', direction: 'down', localPath: 'src', remotePath: '/srv/src' }
    })
    expect(unsupported.isError).toBe(true)
    expect((unsupported.content as Array<{ text: string }>)[0].text).toContain(
      'Directory sync is not available on this platform.'
    )
  })

  it('U-MCP-09 disconnect 支持单台断开、全量断开与非法别名拒绝', async () => {
    const mock = createMockBackend()
    const { client } = await mountServer({ backend: mock.backend })

    const bad = await client.callTool({ name: 'disconnect', arguments: { host: '-bad' } })
    expect(bad.isError).toBe(true)
    expect((bad.content as Array<{ text: string }>)[0].text).toContain('not a usable host alias')

    mock.disconnect.mockResolvedValueOnce({ wasConnected: true, closed: ['web-1'] })
    const oneOpen = await client.callTool({ name: 'disconnect', arguments: { host: 'web-1' } })
    expect((oneOpen.content as Array<{ text: string }>)[0].text).toBe(
      'Closed SSH connection to "web-1".'
    )

    mock.disconnect.mockResolvedValueOnce({ wasConnected: false, closed: [] })
    const oneClosed = await client.callTool({ name: 'disconnect', arguments: { host: 'web-1' } })
    expect((oneClosed.content as Array<{ text: string }>)[0].text).toBe(
      'No active SSH connection to "web-1".'
    )

    mock.disconnect.mockResolvedValueOnce({ wasConnected: true, closed: ['web-1', 'db-1'] })
    const allOpen = await client.callTool({ name: 'disconnect', arguments: {} })
    expect((allOpen.content as Array<{ text: string }>)[0].text).toBe(
      'Closed 2 SSH connection(s): web-1, db-1.'
    )

    mock.disconnect.mockResolvedValueOnce({ wasConnected: false, closed: [] })
    const allEmpty = await client.callTool({ name: 'disconnect', arguments: {} })
    expect((allEmpty.content as Array<{ text: string }>)[0].text).toBe(
      'No active SSH connections in this session.'
    )
  })

  it('U-MCP-10 transport.onclose 触发 backend.onClose() 并保留已有回调', async () => {
    const mock = createMockBackend()
    const prevOnClose = vi.fn()
    const sec = createMockSecurity()
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    serverTransport.onclose = prevOnClose

    await createSharedSshMcpServer(
      {
        backend: mock.backend,
        security: () => sec.security,
        resolveLocalPath: (p) => p
      },
      serverTransport
    )
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    await client.connect(clientTransport)
    await client.close()

    expect(mock.onClose).toHaveBeenCalledTimes(1)
    expect(prevOnClose).toHaveBeenCalledTimes(1)
  })

  it('U-MCP-11 未知工具名返回 isError 而不中断会话', async () => {
    const mock = createMockBackend()
    const { client } = await mountServer({ backend: mock.backend })

    const unknown = await client.callTool({ name: 'not-a-tool', arguments: {} })
    expect(unknown.isError).toBe(true)
    expect((unknown.content as Array<{ text: string }>)[0].text).toBe('Unknown tool: not-a-tool')

    // 后续调用仍正常
    const followUp = await client.callTool({ name: 'list-hosts', arguments: {} })
    expect(followUp.isError).toBeFalsy()
  })
})
