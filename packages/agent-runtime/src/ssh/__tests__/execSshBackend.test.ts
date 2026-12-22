/**
 * 跨端统一 `shuvix-execd` SSH 后端与连接测试单测（RT-SSH-01 .. RT-SSH-07）：
 *   - `createExecSshBackend`: listHosts、exec、upload、download、disconnect、onClose
 *   - `testExecSshConnection`: 校验、跳板机环路/深度、编辑态机密回退、错误收敛
 */
import { describe, expect, it, vi } from 'vitest'
import type { SshCredentialLookupRecord } from '../backend'
import {
  createExecSshBackend,
  testExecSshConnection,
  type ExecSshClientPort,
  type ExecSshSafeHostRecord,
  type ExecSshStore
} from '../execSshBackend'

function makeCred(
  overrides: Partial<SshCredentialLookupRecord> & { id: string; name: string }
): SshCredentialLookupRecord {
  return {
    host: `${overrides.id}.internal`,
    port: 22,
    username: 'ops',
    authType: 'key',
    privateKey: `KEY-${overrides.id}`,
    passphrase: '',
    password: '',
    jumpHostId: null,
    ...overrides
  }
}

function makeMockClient(): {
  client: ExecSshClientPort
  sshTest: ReturnType<typeof vi.fn>
  sshExec: ReturnType<typeof vi.fn>
  sshUpload: ReturnType<typeof vi.fn>
  sshDownload: ReturnType<typeof vi.fn>
  sshDisconnect: ReturnType<typeof vi.fn>
} {
  const sshTest = vi.fn(async () => ({ success: true, latency_ms: 25 }))
  const sshExec = vi.fn(async () => ({
    stdout: 'ok\n',
    stderr: '',
    exit_code: 0,
    timed_out: false,
    aborted: false
  }))
  const sshUpload = vi.fn(async () => ({ ok: true, bytes: 128 }))
  const sshDownload = vi.fn(async () => ({ ok: true, bytes: 256 }))
  const sshDisconnect = vi.fn(async (params: { session_id: string; alias?: string }) => ({
    was_connected: true,
    closed: params.alias ? [params.alias] : ['target']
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

function createInMemoryStore(
  records: Array<SshCredentialLookupRecord & { description?: string }>
): ExecSshStore {
  const byId = new Map(records.map((r) => [r.id, r]))
  const byName = new Map(records.map((r) => [r.name, r]))
  return {
    listSafe: (): ExecSshSafeHostRecord[] =>
      records.map((r) => ({
        id: r.id,
        name: r.name,
        host: r.host,
        port: r.port,
        username: r.username,
        jumpHostId: r.jumpHostId,
        ...(r.description ? { description: r.description } : {})
      })),
    lookupById: (id) => byId.get(id),
    lookupByName: (name) => byName.get(name)
  }
}

describe('createExecSshBackend (RT-SSH-01 .. RT-SSH-05)', () => {
  it('RT-SSH-01 listHosts 映射元数据、解析 jumpHostName、追踪 connectedAliases 且 supportsBackground 为 false', async () => {
    const outer = {
      ...makeCred({ id: 'j1', name: 'bastion', host: 'bastion.example.com', port: 2200 }),
      description: 'Outer jump'
    }
    const target = {
      ...makeCred({
        id: 't1',
        name: 'app-01',
        host: '10.0.1.20',
        port: 2222,
        username: 'deploy',
        jumpHostId: 'j1'
      }),
      description: 'App node'
    }
    const orphanJump = makeCred({
      id: 't2',
      name: 'orphan',
      host: '10.0.1.21',
      jumpHostId: 'missing-id'
    })

    const store = createInMemoryStore([outer, target, orphanJump])
    const { client } = makeMockClient()

    const defaultBackend = createExecSshBackend({
      sessionId: 'sess-1',
      getClient: () => client,
      store
    })
    expect(defaultBackend.supportsBackground).toBe(false)

    const listedDefault = await defaultBackend.listHosts()
    expect(listedDefault.sourceLabel).toBe('ShuviX managed SSH hosts')
    expect(listedDefault.connectedAliases).toEqual([])
    expect(listedDefault.hosts).toEqual([
      {
        alias: 'bastion',
        hostname: 'bastion.example.com',
        user: 'ops',
        port: 2200,
        source: 'managed',
        description: 'Outer jump'
      },
      {
        alias: 'app-01',
        hostname: '10.0.1.20',
        user: 'deploy',
        port: 2222,
        source: 'managed',
        description: 'App node',
        jumpHostName: 'bastion'
      },
      {
        alias: 'orphan',
        hostname: '10.0.1.21',
        user: 'ops',
        port: 22,
        source: 'managed'
      }
    ])

    // 执行成功后 connectedAliases 包含对应别名
    await defaultBackend.exec({
      host: { alias: 'app-01' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-1'
    })
    expect((await defaultBackend.listHosts()).connectedAliases).toEqual(['app-01'])

    // sourceLabel 覆写
    const customBackend = createExecSshBackend({
      sessionId: 'sess-2',
      getClient: () => client,
      store,
      sourceLabel: 'Settings → Remote Resources → SSH'
    })
    expect((await customBackend.listHosts()).sourceLabel).toBe('Settings → Remote Resources → SSH')
  })

  it('RT-SSH-02 exec 解析三级跳板机链、snake_case 映射、timeoutSec*1000、AbortSignal 透传与结果映射', async () => {
    const outer = makeCred({
      id: 'outer',
      name: 'bastion-1',
      host: 'b1.example.com',
      port: 2201,
      username: 'j1',
      authType: 'key',
      privateKey: 'OUTER-KEY',
      passphrase: 'outer-pass'
    })
    const inner = makeCred({
      id: 'inner',
      name: 'bastion-2',
      host: 'b2.internal',
      port: 2202,
      username: 'j2',
      authType: 'password',
      privateKey: '',
      password: 'inner-password',
      jumpHostId: 'outer'
    })
    const target = makeCred({
      id: 'target',
      name: 'prod-db',
      host: '10.20.0.5',
      port: 2222,
      username: 'dbadmin',
      authType: 'key',
      privateKey: 'TARGET-KEY',
      jumpHostId: 'inner'
    })

    const store = createInMemoryStore([outer, inner, target])
    const { client, sshExec } = makeMockClient()
    sshExec.mockResolvedValueOnce({
      stdout: 'rows=42\n',
      stderr: 'notice\n',
      exit_code: 2,
      timed_out: true,
      aborted: false
    })

    const backend = createExecSshBackend({
      sessionId: 'sess-multi',
      getClient: () => client,
      store
    })
    const ac = new AbortController()
    const outcome = await backend.exec({
      host: { alias: 'prod-db' },
      command: 'psql -c "select 1"',
      timeoutSec: 45,
      signal: ac.signal,
      toolCallId: 'tc-multi'
    })

    expect(outcome).toEqual({
      kind: 'result',
      result: {
        stdout: 'rows=42\n',
        stderr: 'notice\n',
        exitCode: 2,
        timedOut: true,
        aborted: false
      }
    })
    expect(sshExec).toHaveBeenCalledWith(
      {
        session_id: 'sess-multi',
        alias: 'prod-db',
        hops: [
          {
            host: 'b1.example.com',
            port: 2201,
            username: 'j1',
            auth_type: 'key',
            private_key: 'OUTER-KEY',
            passphrase: 'outer-pass',
            password: ''
          },
          {
            host: 'b2.internal',
            port: 2202,
            username: 'j2',
            auth_type: 'password',
            private_key: '',
            passphrase: '',
            password: 'inner-password'
          },
          {
            host: '10.20.0.5',
            port: 2222,
            username: 'dbadmin',
            auth_type: 'key',
            private_key: 'TARGET-KEY',
            passphrase: '',
            password: ''
          }
        ],
        command: 'psql -c "select 1"',
        timeout_ms: 45_000
      },
      ac.signal
    )
    expect((await backend.listHosts()).connectedAliases).toEqual(['prod-db'])
  })

  it('RT-SSH-03 exec 错误处理：缺失主机、缺失认证机密、非法跳板链、客户端 reject 与预中止短路', async () => {
    const noKey = makeCred({ id: 'nokey', name: 'no-key', authType: 'key', privateKey: '' })
    const noPw = makeCred({
      id: 'nopw',
      name: 'no-pw',
      authType: 'password',
      privateKey: '',
      password: ''
    })
    const badJump = makeCred({ id: 'badj', name: 'bad-jump', jumpHostId: 'ghost' })
    const good = makeCred({ id: 'ok', name: 'good' })

    const store = createInMemoryStore([noKey, noPw, badJump, good])
    const { client, sshExec } = makeMockClient()
    const getClient = vi.fn(async () => client)

    const backend = createExecSshBackend({
      sessionId: 'sess-err',
      getClient,
      store
    })

    // 1. 预中止 signal：直接返回 Aborted 且不调用 getClient()
    const preAc = new AbortController()
    preAc.abort()
    const preRes = await backend.exec({
      host: { alias: 'good' },
      command: 'id',
      timeoutSec: 10,
      signal: preAc.signal,
      toolCallId: 'tc-pre'
    })
    expect(preRes).toEqual({ kind: 'error', error: 'Aborted' })
    expect(getClient).not.toHaveBeenCalled()

    // 2. 缺失主机
    const missingRes = await backend.exec({
      host: { alias: 'unknown-host' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-missing'
    })
    expect(missingRes).toEqual({
      kind: 'error',
      error: 'Managed SSH host "unknown-host" not found'
    })

    // 3. 缺失私钥 / 密码
    const noKeyRes = await backend.exec({
      host: { alias: 'no-key' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-nokey'
    })
    expect(noKeyRes.kind).toBe('error')
    if (noKeyRes.kind === 'error') {
      expect(noKeyRes.error).toMatch(/Private key is required/i)
    }

    const noPwRes = await backend.exec({
      host: { alias: 'no-pw' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-nopw'
    })
    expect(noPwRes.kind).toBe('error')
    if (noPwRes.kind === 'error') {
      expect(noPwRes.error).toMatch(/Password is required/i)
    }

    // 4. 非法跳板链
    const badJumpRes = await backend.exec({
      host: { alias: 'bad-jump' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-badj'
    })
    expect(badJumpRes.kind).toBe('error')
    if (badJumpRes.kind === 'error') {
      expect(badJumpRes.error).toMatch(/does not exist/i)
    }

    // 以上所有前置校验失败均未调用 getClient()
    expect(getClient).not.toHaveBeenCalled()

    // 5. ExecClient reject 收敛为 { kind: 'error', error }
    sshExec.mockRejectedValueOnce(new Error('transport dropped'))
    const rejectRes = await backend.exec({
      host: { alias: 'good' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-rej'
    })
    expect(rejectRes).toEqual({ kind: 'error', error: 'transport dropped' })
    expect(getClient).toHaveBeenCalledTimes(1)
  })

  it('RT-SSH-04 upload 与 download 原样传递 localPath、timeout_ms、AbortSignal（含预中止短路）并映射结果', async () => {
    const hostRec = makeCred({ id: 'h1', name: 'srv' })
    const store = createInMemoryStore([hostRec])
    const { client, sshUpload, sshDownload } = makeMockClient()
    const getClient = vi.fn(async () => client)

    const backend = createExecSshBackend({
      sessionId: 'sess-xfer',
      getClient,
      store
    })

    // 1. 预中止短路（不调 getClient）
    const preAc = new AbortController()
    preAc.abort()
    expect(
      await backend.upload({
        host: { alias: 'srv' },
        localPath: '/data/workspace/a.txt',
        remotePath: '/tmp/a.txt',
        timeoutSec: 10,
        signal: preAc.signal
      })
    ).toEqual({ ok: false, error: 'Aborted' })
    expect(
      await backend.download({
        host: { alias: 'srv' },
        localPath: '/data/workspace/b.txt',
        remotePath: '/tmp/b.txt',
        timeoutSec: 10,
        signal: preAc.signal
      })
    ).toEqual({ ok: false, error: 'Aborted' })
    expect(getClient).not.toHaveBeenCalled()

    // 2. upload 成功（带 bytes）
    const ac1 = new AbortController()
    sshUpload.mockResolvedValueOnce({ ok: true, bytes: 512 })
    const upOk = await backend.upload({
      host: { alias: 'srv' },
      localPath: '/data/workspace/report.csv',
      remotePath: '/var/data/report.csv',
      timeoutSec: 25,
      signal: ac1.signal
    })
    expect(upOk).toEqual({ ok: true, detail: '512 bytes' })
    expect(sshUpload).toHaveBeenCalledWith(
      {
        session_id: 'sess-xfer',
        alias: 'srv',
        hops: [
          {
            host: 'h1.internal',
            port: 22,
            username: 'ops',
            auth_type: 'key',
            private_key: 'KEY-h1',
            passphrase: '',
            password: ''
          }
        ],
        local_path: '/data/workspace/report.csv',
        remote_path: '/var/data/report.csv',
        timeout_ms: 25_000
      },
      ac1.signal
    )
    expect((await backend.listHosts()).connectedAliases).toEqual(['srv'])

    // 3. upload 失败（含 timed_out）
    sshUpload.mockResolvedValueOnce({ ok: false, error: 'SFTP upload timed out', timed_out: true })
    const upFail = await backend.upload({
      host: { alias: 'srv' },
      localPath: '/data/workspace/big.bin',
      remotePath: '/tmp/big.bin',
      timeoutSec: 5
    })
    expect(upFail).toEqual({ ok: false, error: 'SFTP upload timed out', timedOut: true })

    // 4. download 成功（无 bytes 时不带 detail）
    const ac2 = new AbortController()
    sshDownload.mockResolvedValueOnce({ ok: true })
    const dlOk = await backend.download({
      host: { alias: 'srv' },
      localPath: '/data/workspace/out.txt',
      remotePath: '/etc/hosts',
      timeoutSec: 15,
      signal: ac2.signal
    })
    expect(dlOk).toEqual({ ok: true })
    expect(sshDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: 'sess-xfer',
        alias: 'srv',
        local_path: '/data/workspace/out.txt',
        remote_path: '/etc/hosts',
        timeout_ms: 15_000
      }),
      ac2.signal
    )

    // 5. download 失败与 reject
    sshDownload.mockResolvedValueOnce({ ok: false })
    expect(
      await backend.download({
        host: { alias: 'srv' },
        localPath: '/data/workspace/x',
        remotePath: '/missing',
        timeoutSec: 10
      })
    ).toEqual({ ok: false, error: 'SSH download failed' })

    sshDownload.mockRejectedValueOnce(new Error('sftp channel broken'))
    expect(
      await backend.download({
        host: { alias: 'srv' },
        localPath: '/data/workspace/x',
        remotePath: '/missing',
        timeoutSec: 10
      })
    ).toEqual({ ok: false, error: 'sftp channel broken' })
  })

  it('RT-SSH-05 disconnect(host?) 与 onClose() 生命周期与幂等性（未触碰 no-op、首调失败仍清理、单别名/全量、吞错）', async () => {
    const h1 = makeCred({ id: 'h1', name: 'a' })
    const h2 = makeCred({ id: 'h2', name: 'b' })
    const store = createInMemoryStore([h1, h2])

    // 1. 未触碰 execd 时 disconnect 与 onClose 均不调 getClient()
    {
      const { client, sshDisconnect } = makeMockClient()
      const getClient = vi.fn(async () => client)
      const idle = createExecSshBackend({ sessionId: 'idle', getClient, store })

      expect(await idle.disconnect('a')).toEqual({ wasConnected: false, closed: [] })
      expect(await idle.disconnect()).toEqual({ wasConnected: false, closed: [] })
      await idle.onClose?.()
      expect(getClient).not.toHaveBeenCalled()
      expect(sshDisconnect).not.toHaveBeenCalled()
    }

    // 2. 首次 exec 抛错后 touchedExecd=true -> onClose 仍执行清理且再次调用幂等
    {
      const { client, sshExec, sshDisconnect } = makeMockClient()
      sshExec.mockRejectedValueOnce(new Error('timeout after connect'))
      const failed = createExecSshBackend({
        sessionId: 'fail-first',
        getClient: () => client,
        store
      })
      const r = await failed.exec({
        host: { alias: 'a' },
        command: 'id',
        timeoutSec: 5,
        toolCallId: 'tc-1'
      })
      expect(r.kind).toBe('error')
      expect((await failed.listHosts()).connectedAliases).toEqual([])

      await failed.onClose?.()
      expect(sshDisconnect).toHaveBeenCalledTimes(1)
      expect(sshDisconnect).toHaveBeenCalledWith({ session_id: 'fail-first' })

      // 幂等：第二次 onClose 不再调用
      await failed.onClose?.()
      expect(sshDisconnect).toHaveBeenCalledTimes(1)
    }

    // 3. 单别名 disconnect vs 全量 disconnect
    {
      const { client, sshDisconnect } = makeMockClient()
      const active = createExecSshBackend({
        sessionId: 'active-s',
        getClient: () => client,
        store
      })
      await active.exec({ host: { alias: 'a' }, command: 'true', timeoutSec: 5, toolCallId: '1' })
      await active.exec({ host: { alias: 'b' }, command: 'true', timeoutSec: 5, toolCallId: '2' })
      expect((await active.listHosts()).connectedAliases.sort()).toEqual(['a', 'b'])

      sshDisconnect.mockResolvedValueOnce({ was_connected: true, closed: ['a'] })
      const d1 = await active.disconnect('a')
      expect(d1).toEqual({ wasConnected: true, closed: ['a'] })
      expect(sshDisconnect).toHaveBeenCalledWith({ session_id: 'active-s', alias: 'a' })
      expect((await active.listHosts()).connectedAliases).toEqual(['b'])

      sshDisconnect.mockResolvedValueOnce({ was_connected: true, closed: ['b'] })
      const dAll = await active.disconnect()
      expect(dAll).toEqual({ wasConnected: true, closed: ['b'] })
      expect(sshDisconnect).toHaveBeenLastCalledWith({ session_id: 'active-s' })
      expect((await active.listHosts()).connectedAliases).toEqual([])
    }

    // 4. onClose 吞掉 getClient / sshDisconnect 异常
    {
      const { client, sshDisconnect } = makeMockClient()
      const swallowing = createExecSshBackend({
        sessionId: 'swallow-s',
        getClient: () => client,
        store
      })
      await swallowing.exec({
        host: { alias: 'a' },
        command: 'true',
        timeoutSec: 5,
        toolCallId: '1'
      })
      sshDisconnect.mockRejectedValueOnce(new Error('execd already exited'))
      await expect(swallowing.onClose?.()).resolves.toBeUndefined()
    }
  })
})

describe('testExecSshConnection (RT-SSH-06 .. RT-SSH-07)', () => {
  it('RT-SSH-06 校验字段、端口、目标与中间跳板认证机密、自环/双节点环/深度>8/缺失跳板，失败时 0 次 getClient 调用', async () => {
    const { client } = makeMockClient()
    const getClient = vi.fn(async () => client)
    const emptyLookup = (): undefined => undefined

    // 1. 基本字段与端口校验
    const basicCases = [
      {
        host: '   ',
        port: 22,
        username: 'u',
        authType: 'key' as const,
        privateKey: 'K',
        expected: /Host is required/i
      },
      {
        host: '10.0.0.1',
        port: 22,
        username: '  ',
        authType: 'key' as const,
        privateKey: 'K',
        expected: /Username is required/i
      },
      {
        host: '10.0.0.1',
        port: 0,
        username: 'u',
        authType: 'key' as const,
        privateKey: 'K',
        expected: /Invalid SSH port/i
      },
      {
        host: '10.0.0.1',
        port: 65536,
        username: 'u',
        authType: 'key' as const,
        privateKey: 'K',
        expected: /Invalid SSH port/i
      },
      {
        host: '10.0.0.1',
        port: 22.5,
        username: 'u',
        authType: 'key' as const,
        privateKey: 'K',
        expected: /Invalid SSH port/i
      },
      {
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'key' as const,
        privateKey: '',
        expected: /Private key is required/i
      },
      {
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'password' as const,
        password: '',
        expected: /Password is required/i
      }
    ]
    for (const { expected, ...params } of basicCases) {
      const res = await testExecSshConnection(params, emptyLookup, getClient)
      expect(res.success).toBe(false)
      expect(res.error).toMatch(expected)
    }

    // 2. 中间跳板机缺失认证机密
    const badJumpCred = makeCred({
      id: 'j-nosecret',
      name: 'j-nosecret',
      authType: 'password',
      privateKey: '',
      password: ''
    })
    const jumpSecretRes = await testExecSshConnection(
      {
        host: '10.0.0.2',
        port: 22,
        username: 'u',
        authType: 'key',
        privateKey: 'TARGET-KEY',
        jumpHostId: 'j-nosecret'
      },
      (id) => (id === 'j-nosecret' ? badJumpCred : undefined),
      getClient
    )
    expect(jumpSecretRes.success).toBe(false)
    expect(jumpSecretRes.error).toMatch(/Password is required/i)

    // 3. 自环
    const selfCycle = await testExecSshConnection(
      {
        id: 'h1',
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'key',
        privateKey: 'K',
        jumpHostId: 'h1'
      },
      emptyLookup,
      getClient
    )
    expect(selfCycle.success).toBe(false)
    expect(selfCycle.error).toMatch(/cycle/i)

    // 4. 双节点环 a -> b -> a
    const cycleMap = new Map<string, SshCredentialLookupRecord>([
      ['a', makeCred({ id: 'a', name: 'a', jumpHostId: 'b' })],
      ['b', makeCred({ id: 'b', name: 'b', jumpHostId: 'a' })]
    ])
    const twoCycle = await testExecSshConnection(
      {
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'key',
        privateKey: 'K',
        jumpHostId: 'a'
      },
      (id) => cycleMap.get(id),
      getClient
    )
    expect(twoCycle.success).toBe(false)
    expect(twoCycle.error).toMatch(/cycle/i)

    // 5. 缺失跳板机
    const missingJump = await testExecSshConnection(
      {
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'key',
        privateKey: 'K',
        jumpHostId: 'ghost'
      },
      emptyLookup,
      getClient
    )
    expect(missingJump.success).toBe(false)
    expect(missingJump.error).toMatch(/does not exist/i)

    // 6. 深度 > 8 (9 级跳板机)
    const deepMap = new Map<string, SshCredentialLookupRecord>()
    for (let i = 1; i <= 9; i++) {
      deepMap.set(
        `j${i}`,
        makeCred({ id: `j${i}`, name: `j${i}`, jumpHostId: i > 1 ? `j${i - 1}` : null })
      )
    }
    const deepRes = await testExecSshConnection(
      {
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'key',
        privateKey: 'K',
        jumpHostId: 'j9'
      },
      (id) => deepMap.get(id),
      getClient
    )
    expect(deepRes.success).toBe(false)
    expect(deepRes.error).toMatch(/maximum depth/i)

    expect(getClient).not.toHaveBeenCalled()
  })

  it('RT-SSH-07 编辑态机密回退、clearPassphrase、表单覆盖、默认端口 22、自定义 timeoutMs、响应映射与异常收敛', async () => {
    const savedMap = new Map<string, SshCredentialLookupRecord>([
      [
        'h-key',
        makeCred({
          id: 'h-key',
          name: 'h-key',
          authType: 'key',
          privateKey: 'STORED-KEY',
          passphrase: 'STORED-PASS'
        })
      ],
      [
        'h-pw',
        makeCred({
          id: 'h-pw',
          name: 'h-pw',
          authType: 'password',
          privateKey: '',
          password: 'STORED-PW'
        })
      ]
    ])
    const lookup = (id: string): SshCredentialLookupRecord | undefined => savedMap.get(id)
    const { client, sshTest } = makeMockClient()

    // 1. 编辑态回退 stored privateKey + passphrase，默认 port=22 与默认 timeout_ms=10_000
    sshTest.mockResolvedValueOnce({ success: true, latency_ms: 41 })
    const r1 = await testExecSshConnection(
      { id: 'h-key', host: '10.0.0.1', username: 'u', authType: 'key' },
      lookup,
      () => client
    )
    expect(r1).toEqual({ success: true, latencyMs: 41 })
    expect(sshTest).toHaveBeenLastCalledWith({
      hops: [
        {
          host: '10.0.0.1',
          port: 22,
          username: 'u',
          auth_type: 'key',
          private_key: 'STORED-KEY',
          passphrase: 'STORED-PASS',
          password: ''
        }
      ],
      timeout_ms: 10_000
    })

    // 2. clearPassphrase: true 显式清空口令，不回退旧 passphrase
    sshTest.mockResolvedValueOnce({ success: true, latency_ms: 19 })
    await testExecSshConnection(
      {
        id: 'h-key',
        host: '10.0.0.1',
        port: 22,
        username: 'u',
        authType: 'key',
        clearPassphrase: true
      },
      lookup,
      () => client
    )
    expect(sshTest.mock.calls.at(-1)![0].hops[0]).toMatchObject({
      private_key: 'STORED-KEY',
      passphrase: ''
    })

    // 3. 表单新值覆盖存储值 + 自定义 timeoutMs
    sshTest.mockResolvedValueOnce({ success: false, error: 'auth rejected' })
    const r3 = await testExecSshConnection(
      {
        id: 'h-key',
        host: '10.0.0.1',
        port: 2222,
        username: 'u',
        authType: 'key',
        privateKey: 'FORM-KEY',
        passphrase: 'FORM-PASS'
      },
      lookup,
      () => client,
      4_500
    )
    expect(r3).toEqual({ success: false, error: 'auth rejected' })
    expect(sshTest).toHaveBeenLastCalledWith({
      hops: [
        {
          host: '10.0.0.1',
          port: 2222,
          username: 'u',
          auth_type: 'key',
          private_key: 'FORM-KEY',
          passphrase: 'FORM-PASS',
          password: ''
        }
      ],
      timeout_ms: 4_500
    })

    // 4. password 回退
    sshTest.mockResolvedValueOnce({ success: true, latency_ms: 10 })
    await testExecSshConnection(
      { id: 'h-pw', host: '10.0.0.2', port: 22, username: 'u', authType: 'password' },
      lookup,
      () => client
    )
    expect(sshTest.mock.calls.at(-1)![0].hops[0].password).toBe('STORED-PW')

    // 5. getClient / sshTest 异常收敛为 { success: false, error }
    const errRes = await testExecSshConnection(
      { host: '10.0.0.3', port: 22, username: 'u', authType: 'key', privateKey: 'K' },
      lookup,
      async () => {
        throw new Error('execd unavailable')
      }
    )
    expect(errRes).toEqual({ success: false, error: 'execd unavailable' })
  })
})
