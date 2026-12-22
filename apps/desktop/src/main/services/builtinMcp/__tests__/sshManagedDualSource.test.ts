/**
 * Desktop `createSshMcpServer` 双源、托管主机（经 `shuvix-execd`）与远程执行环境单测（DT-SSH-01 .. DT-SSH-08）
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { ExecSshClientPort } from '@shuvix/agent-runtime'
import type { SshCredentialRecord, SshCredentialSafeRecord } from '@shuvix/app-storage'
import type { DesktopBuiltinMcpScope } from '../types'

const securityMocks = vi.hoisted(() => ({
  enforceCommand: vi.fn(async () => ({ status: 'proceed' as const })),
  enforcePath: vi.fn(async () => undefined)
}))

vi.mock('../../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  })
}))

vi.mock('../../toolContext', () => ({
  TOOL_ABORTED: 'Aborted',
  resolveProjectConfig: () => ({ workingDirectory: '/ws' }),
  getDesktopSecurityContext: () => securityMocks
}))

vi.mock('../sshControl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sshControl')>()
  return {
    ...actual,
    rsyncAvailable: vi.fn(async () => true),
    sshSessionHasSockets: vi.fn(async () => false),
    sshConnectedAliases: vi.fn(() => []),
    sshDisconnect: vi.fn(async () => false),
    sshCloseSession: vi.fn(async () => 0)
  }
})

import {
  createSshMcpServer,
  SSH_RUNTIME_PREFIX,
  sshDisconnectRuntime,
  sshRuntimeStatuses,
  type ManagedSshStorePort
} from '../sshServer'

function makeRecord(
  overrides: Partial<SshCredentialRecord> & { id: string; name: string }
): SshCredentialRecord {
  const now = Date.now()
  return {
    host: '10.0.0.10',
    port: 22,
    username: 'deploy',
    authType: 'key',
    privateKey: '---BEGIN KEY---',
    passphrase: '',
    password: '',
    jumpHostId: null,
    description: '',
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function toSafe(r: SshCredentialRecord): SshCredentialSafeRecord {
  return {
    id: r.id,
    name: r.name,
    host: r.host,
    port: r.port,
    username: r.username,
    authType: r.authType,
    hasPrivateKey: Boolean(r.privateKey),
    hasPassphrase: Boolean(r.passphrase),
    hasPassword: Boolean(r.password),
    jumpHostId: r.jumpHostId,
    description: r.description,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
  }
}

function createManagedStore(records: SshCredentialRecord[]): ManagedSshStorePort {
  const byId = new Map(records.map((r) => [r.id, r]))
  return {
    findAllSafe: () => [...byId.values()].map(toSafe),
    findById: (id) => byId.get(id)
  }
}

function createMockExecClient(): {
  client: ExecSshClientPort
  sshTest: ReturnType<typeof vi.fn>
  sshExec: ReturnType<typeof vi.fn>
  sshUpload: ReturnType<typeof vi.fn>
  sshDownload: ReturnType<typeof vi.fn>
  sshDisconnect: ReturnType<typeof vi.fn>
} {
  const sshTest = vi.fn(async () => ({ success: true, latency_ms: 15 }))
  const sshExec = vi.fn(async () => ({
    stdout: 'hello\n',
    stderr: '',
    exit_code: 0,
    timed_out: false,
    aborted: false
  }))
  const sshUpload = vi.fn(async () => ({ ok: true, bytes: 2048 }))
  const sshDownload = vi.fn(async () => ({ ok: true, bytes: 1024 }))
  const sshDisconnect = vi.fn(async (params: { session_id: string; alias?: string }) => ({
    was_connected: true,
    closed: params.alias ? [params.alias] : ['shared']
  }))
  const client: ExecSshClientPort = {
    sshTest,
    sshExec,
    sshUpload,
    sshDownload,
    sshDisconnect
  }
  return { client, sshTest, sshExec, sshUpload, sshDownload, sshDisconnect }
}

function textOf(res: Awaited<ReturnType<McpClient['callTool']>>): string {
  const content = res.content as Array<{ type: string; text?: string }>
  return content
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('\n')
}

describe('createSshMcpServer dual-source & remote-env (DT-SSH-01 .. DT-SSH-08)', () => {
  let tmpDir = ''
  let tmpConfigPath = ''
  const clientsToClose: McpClient[] = []

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'shuvix-ssh-dual-'))
    tmpConfigPath = join(tmpDir, 'config')
    writeFileSync(
      tmpConfigPath,
      [
        'Host shared',
        '  HostName 192.168.1.1',
        '  User config-user',
        '  Port 2201',
        '',
        'Host legacy',
        '  HostName 192.168.1.2',
        '  User legacy-user',
        ''
      ].join('\n'),
      'utf8'
    )
  })

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    securityMocks.enforceCommand.mockClear()
    securityMocks.enforcePath.mockClear()
  })

  afterEach(async () => {
    while (clientsToClose.length > 0) {
      const c = clientsToClose.pop()
      await c?.close().catch(() => undefined)
    }
  })

  async function mountDesktopSsh(opts: {
    sessionId: string
    store: ManagedSshStorePort
    execClient?: () => Promise<ExecSshClientPort> | ExecSshClientPort
    scopeOverrides?: Partial<DesktopBuiltinMcpScope>
  }): Promise<{
    client: McpClient
    events: Array<Parameters<NonNullable<DesktopBuiltinMcpScope['emitChatEvent']>>[0]>
  }> {
    const events: Array<Parameters<NonNullable<DesktopBuiltinMcpScope['emitChatEvent']>>[0]> = []
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await createSshMcpServer(
      {
        sessionId: opts.sessionId,
        emitChatEvent: (ev) => events.push(ev),
        ...opts.scopeOverrides
      },
      serverTransport,
      tmpConfigPath,
      opts.store,
      opts.execClient
    )
    const client = new McpClient({ name: 'test-desktop', version: '1.0.0' })
    await client.connect(clientTransport)
    clientsToClose.push(client)
    return { client, events }
  }

  it('DT-SSH-01 list-hosts 双源合并且 managed 覆盖同名 ~/.ssh/config 别名', async () => {
    const store = createManagedStore([
      makeRecord({
        id: 'm1',
        name: 'shared',
        host: '10.0.0.1',
        username: 'managed-user',
        port: 2222
      }),
      makeRecord({ id: 'm2', name: 'managed-only', host: '10.0.0.2', username: 'ops', port: 22 })
    ])
    const { client: execClient } = createMockExecClient()
    const { client } = await mountDesktopSsh({
      sessionId: 'dt-ssh-01',
      store,
      execClient: () => execClient
    })

    const res = await client.callTool({ name: 'list-hosts', arguments: {} })
    expect(res.isError).toBeFalsy()
    const structured = res.structuredContent as {
      configPath: string
      total: number
      hosts: Array<{
        alias: string
        hostname?: string
        user?: string
        port?: number
        source?: string
        connected?: boolean
      }>
    }
    expect(structured.configPath).toBe(tmpConfigPath)
    expect(structured.total).toBe(3)
    expect(structured.hosts.map((h) => h.alias)).toEqual(['shared', 'managed-only', 'legacy'])
    expect(structured.hosts[0]).toMatchObject({
      alias: 'shared',
      hostname: '10.0.0.1',
      user: 'managed-user',
      port: 2222,
      source: 'managed',
      connected: false
    })
    expect(structured.hosts[2]).toMatchObject({
      alias: 'legacy',
      hostname: '192.168.1.2',
      user: 'legacy-user',
      source: 'ssh_config'
    })
  })

  it('DT-SSH-02 托管主机 exec 经 execd 执行多跳命令并正确格式化输出、退出码、超时与 result.aborted', async () => {
    const bastion = makeRecord({
      id: 'b1',
      name: 'bastion',
      host: 'bastion.example.com',
      port: 2200,
      username: 'jump',
      privateKey: 'BASTION-KEY'
    })
    const app = makeRecord({
      id: 'a1',
      name: 'shared',
      host: '10.0.1.5',
      port: 2222,
      username: 'deploy',
      privateKey: 'APP-KEY',
      jumpHostId: 'b1'
    })
    const store = createManagedStore([bastion, app])
    const { client: execClient, sshExec } = createMockExecClient()
    const { client } = await mountDesktopSsh({
      sessionId: 'dt-ssh-02',
      store,
      execClient: () => execClient
    })

    // 1. 正常执行 + 多跳透传
    sshExec.mockResolvedValueOnce({
      stdout: 'Linux host1\n',
      stderr: '',
      exit_code: 0,
      timed_out: false,
      aborted: false
    })
    const okRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'uname -a', description: 'check os', timeout: 30 }
    })
    expect(okRes.isError).toBeFalsy()
    expect(textOf(okRes)).toBe('Linux host1')
    expect(sshExec).toHaveBeenCalledWith(
      {
        session_id: 'dt-ssh-02',
        alias: 'shared',
        hops: [
          expect.objectContaining({ host: 'bastion.example.com', port: 2200, username: 'jump' }),
          expect.objectContaining({ host: '10.0.1.5', port: 2222, username: 'deploy' })
        ],
        command: 'uname -a',
        timeout_ms: 30_000
      },
      expect.any(AbortSignal)
    )

    // 2. 非零退出码
    sshExec.mockResolvedValueOnce({
      stdout: 'out',
      stderr: 'err',
      exit_code: 42,
      timed_out: false,
      aborted: false
    })
    const nzRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'false', description: 'exit 42' }
    })
    expect(nzRes.isError).toBeFalsy()
    expect(textOf(nzRes)).toContain('[Exit code: 42]')

    // 3. timed_out: true
    sshExec.mockResolvedValueOnce({
      stdout: '',
      stderr: '',
      exit_code: 124,
      timed_out: true,
      aborted: false
    })
    const toRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'sleep 99', description: 'timeout', timeout: 5 }
    })
    expect(toRes.isError).toBeFalsy()
    expect(textOf(toRes)).toContain('[Command timed out after 5s]')

    // 4. result.aborted: true -> isError: true & 'Aborted'
    sshExec.mockResolvedValueOnce({
      stdout: 'partial',
      stderr: '',
      exit_code: 130,
      timed_out: false,
      aborted: true
    })
    const abRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'tail -f /var/log/a', description: 'abort test' }
    })
    expect(abRes.isError).toBe(true)
    expect(textOf(abRes)).toBe('Aborted')
  })

  it('DT-SSH-03 托管主机 exec 守卫：拒绝 run_in_background、缺失凭据、缺失认证机密与 execd 异常', async () => {
    const noSecret = makeRecord({
      id: 'm-nosecret',
      name: 'no-secret',
      authType: 'password',
      privateKey: '',
      password: ''
    })
    const good = makeRecord({ id: 'm-good', name: 'good-host' })
    const store = createManagedStore([noSecret, good])
    const { client: execClient, sshExec } = createMockExecClient()
    const { client } = await mountDesktopSsh({
      sessionId: 'dt-ssh-03',
      store,
      execClient: () => execClient
    })

    // 1. run_in_background: true 不支持
    const bgRes = await client.callTool({
      name: 'exec',
      arguments: {
        host: 'good-host',
        command: 'sleep 10',
        description: 'bg',
        run_in_background: true
      }
    })
    expect(bgRes.isError).toBe(true)
    expect(textOf(bgRes)).toContain('does not support background tasks')

    // 2. 缺失认证机密（validateSshHopCredentials 拦截，不调 sshExec）
    const noSecRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'no-secret', command: 'id', description: 'missing password' }
    })
    expect(noSecRes.isError).toBe(true)
    expect(textOf(noSecRes)).toMatch(/Password is required/i)
    expect(sshExec).not.toHaveBeenCalled()

    // 3. sshExec 抛错收敛为 isError: true
    sshExec.mockRejectedValueOnce(new Error('network unreachable'))
    const errRes = await client.callTool({
      name: 'exec',
      arguments: { host: 'good-host', command: 'id', description: 'fail' }
    })
    expect(errRes.isError).toBe(true)
    expect(textOf(errRes)).toContain('network unreachable')
  })

  it('DT-SSH-04 托管主机 upload/download 走 execd，返回字节数或失败/超时；托管主机 sync 返回明确拒绝', async () => {
    const app = makeRecord({ id: 'a1', name: 'shared' })
    const store = createManagedStore([app])
    const { client: execClient, sshUpload, sshDownload } = createMockExecClient()
    const { client } = await mountDesktopSsh({
      sessionId: 'dt-ssh-04',
      store,
      execClient: () => execClient
    })

    // 1. upload 成功
    sshUpload.mockResolvedValueOnce({ ok: true, bytes: 2048 })
    const upOk = await client.callTool({
      name: 'upload',
      arguments: {
        host: 'shared',
        localPath: 'dist/app.js',
        remotePath: '/srv/app.js',
        timeout: 20
      }
    })
    expect(upOk.isError).toBeFalsy()
    expect(textOf(upOk)).toContain('Uploaded 2048 bytes')
    expect(sshUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: 'dt-ssh-04',
        alias: 'shared',
        local_path: '/ws/dist/app.js',
        remote_path: '/srv/app.js',
        timeout_ms: 20_000
      }),
      expect.any(AbortSignal)
    )

    // 2. download 失败 & 超时
    sshDownload.mockResolvedValueOnce({ ok: false, error: 'Permission denied' })
    const dlErr = await client.callTool({
      name: 'download',
      arguments: { host: 'shared', localPath: 'out.txt', remotePath: '/root/secret' }
    })
    expect(dlErr.isError).toBe(true)
    expect(textOf(dlErr)).toContain('Permission denied')

    sshDownload.mockResolvedValueOnce({ ok: false, error: 'SFTP timed out', timed_out: true })
    const dlTimeout = await client.callTool({
      name: 'download',
      arguments: { host: 'shared', localPath: 'out.txt', remotePath: '/big', timeout: 12 }
    })
    expect(dlTimeout.isError).toBe(true)
    expect(textOf(dlTimeout)).toContain('timed out after 12s')

    // 3. 托管主机不支持 sync
    const syncRes = await client.callTool({
      name: 'sync',
      arguments: {
        host: 'shared',
        localPath: 'dir',
        remotePath: '/srv/dir',
        direction: 'up'
      }
    })
    expect(syncRes.isError).toBe(true)
    expect(textOf(syncRes)).toContain('not supported for managed SSH host')
  })

  it('DT-SSH-05 远程执行环境：仅暴露托管主机、隐藏 sync、直接调 sync 立即拒绝且不触发安全询问、传输按 remoteCwd POSIX 解析', async () => {
    const app = makeRecord({ id: 'a1', name: 'remote-box' })
    const store = createManagedStore([app])
    const { client: execClient, sshUpload } = createMockExecClient()
    const { client } = await mountDesktopSsh({
      sessionId: 'dt-ssh-05',
      store,
      scopeOverrides: {
        isRemoteExecEnv: () => true,
        resolveExecEnv: async () => ({
          client: execClient,
          isRemote: true,
          remoteCwd: '/data/workspace'
        })
      }
    })

    // 1. listTools 不含 sync
    const listedTools = await client.listTools()
    expect(listedTools.tools.map((t) => t.name)).not.toContain('sync')

    // 2. list-hosts 仅返回托管主机（忽略 ~/.ssh/config 的 legacy/shared），configPath 指向远程资源设置
    const hostsRes = await client.callTool({ name: 'list-hosts', arguments: {} })
    const structured = hostsRes.structuredContent as {
      configPath: string
      hosts: Array<{ alias: string }>
    }
    expect(structured.configPath).toBe('Settings → Remote Resources → SSH')
    expect(structured.hosts.map((h) => h.alias)).toEqual(['remote-box'])

    // 3. 直接调 sync：立即返回 isError: true 且不触发 enforcePath / enforceCommand 询问
    const syncRes = await client.callTool({
      name: 'sync',
      arguments: {
        host: 'remote-box',
        localPath: 'src',
        remotePath: '/srv/src',
        direction: 'up'
      }
    })
    expect(syncRes.isError).toBe(true)
    expect(textOf(syncRes)).toContain('not available in a remote execution environment')
    expect(securityMocks.enforcePath).not.toHaveBeenCalled()
    expect(securityMocks.enforceCommand).not.toHaveBeenCalled()

    // 4. upload 相对路径按 remoteCwd（POSIX）解析
    await client.callTool({
      name: 'upload',
      arguments: { host: 'remote-box', localPath: 'sub/../file.txt', remotePath: '/tmp/file.txt' }
    })
    expect(sshUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        local_path: '/data/workspace/file.txt',
        remote_path: '/tmp/file.txt'
      }),
      expect.any(AbortSignal)
    )
  })

  it('DT-SSH-06 disconnect 工具断开托管主机连接并更新连接态', async () => {
    const app = makeRecord({ id: 'a1', name: 'shared' })
    const store = createManagedStore([app])
    const { client: execClient, sshDisconnect } = createMockExecClient()
    const { client } = await mountDesktopSsh({
      sessionId: 'dt-ssh-06',
      store,
      execClient: () => execClient
    })

    // 未连接时断开
    const idleDisc = await client.callTool({ name: 'disconnect', arguments: { host: 'shared' } })
    expect(idleDisc.isError).toBeFalsy()
    expect(textOf(idleDisc)).toContain('There was no open connection')
    expect(sshDisconnect).not.toHaveBeenCalled()

    // 执行后变为已连接，再断开
    await client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'id', description: 'connect' }
    })
    const activeDisc = await client.callTool({ name: 'disconnect', arguments: { host: 'shared' } })
    expect(activeDisc.isError).toBeFalsy()
    expect(textOf(activeDisc)).toContain('Closed the connection to "shared"')
    expect(sshDisconnect).toHaveBeenCalledWith({ session_id: 'dt-ssh-06', alias: 'shared' })
  })

  it('DT-SSH-07 sshRuntimeStatuses / emitChatEvent / sshDisconnectRuntime 完整生命周期', async () => {
    const app = makeRecord({ id: 'a1', name: 'shared' })
    const store = createManagedStore([app])
    const { client: execClient, sshDisconnect } = createMockExecClient()
    const { client, events } = await mountDesktopSsh({
      sessionId: 'dt-ssh-07',
      store,
      execClient: () => execClient
    })

    // 非 ssh: 前缀返回 undefined
    expect(sshDisconnectRuntime('dt-ssh-07', 'other:foo')).toBeUndefined()

    await client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'id', description: 'connect' }
    })

    // 连接后 runtime status 点亮
    const statuses = await sshRuntimeStatuses('dt-ssh-07', tmpConfigPath)
    expect(statuses[`${SSH_RUNTIME_PREFIX}shared`]).toMatchObject({ label: 'shared' })
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'runtime_event',
        runtimeId: `${SSH_RUNTIME_PREFIX}shared`,
        status: expect.objectContaining({ label: 'shared' })
      })
    )

    // 通过胶囊 X 断开
    const closed = await sshDisconnectRuntime('dt-ssh-07', `${SSH_RUNTIME_PREFIX}shared`)
    expect(closed).toBe(true)
    expect(sshDisconnect).toHaveBeenCalledWith({ session_id: 'dt-ssh-07', alias: 'shared' })
    expect(await sshRuntimeStatuses('dt-ssh-07', tmpConfigPath)).toEqual({})
  })

  it('DT-SSH-08 会话传输关闭时仅清理目标会话的托管连接，未触碰会话不调用 execClient', async () => {
    const app = makeRecord({ id: 'a1', name: 'shared' })
    const store = createManagedStore([app])
    const exec1 = createMockExecClient()
    const exec2 = createMockExecClient()
    const idleGetClient = vi.fn(async () => createMockExecClient().client)

    const m1 = await mountDesktopSsh({
      sessionId: 'dt-ssh-08-a',
      store,
      execClient: () => exec1.client
    })
    const m2 = await mountDesktopSsh({
      sessionId: 'dt-ssh-08-b',
      store,
      execClient: () => exec2.client
    })
    const mIdle = await mountDesktopSsh({
      sessionId: 'dt-ssh-08-idle',
      store,
      execClient: idleGetClient
    })

    await m1.client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'id', description: 'a' }
    })
    await m2.client.callTool({
      name: 'exec',
      arguments: { host: 'shared', command: 'id', description: 'b' }
    })

    // 关闭 idle 会话：不调 getClient
    await mIdle.client.close()
    await Promise.resolve()
    expect(idleGetClient).not.toHaveBeenCalled()

    // 关闭 session A：仅清理 session A，session B 保持连接
    await m1.client.close()
    await new Promise((r) => setTimeout(r, 10))
    expect(exec1.sshDisconnect).toHaveBeenCalledWith({ session_id: 'dt-ssh-08-a' })
    expect(exec2.sshDisconnect).not.toHaveBeenCalled()
    expect(await sshRuntimeStatuses('dt-ssh-08-a', tmpConfigPath)).toEqual({})
    expect(Object.keys(await sshRuntimeStatuses('dt-ssh-08-b', tmpConfigPath))).toEqual([
      `${SSH_RUNTIME_PREFIX}shared`
    ])
  })
})
