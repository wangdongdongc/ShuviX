/**
 * iOS SSH 薄适配层（`iosSshBackend.ts`）与 `IosMcpRuntime` 内置 `ssh` 接线单测（IOS-SSH-01 .. IOS-SSH-05）
 */
import { describe, expect, it, vi } from 'vitest'
import {
  createSharedSshMcpServer,
  type ExecSshClientPort,
  type SecurityContext
} from '@shuvix/agent-runtime'
import { InMemoryMcpServerDao, InMemorySshCredentialDao } from '@shuvix/app-storage'

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({})
}))

import { IosMcpRuntime } from '../../host/iosMcpServers'
import { createIosSshBackend, testIosSshCredentialConnection } from '../iosSshBackend'

function createMockExecClient(): {
  client: ExecSshClientPort
  sshTest: ReturnType<typeof vi.fn>
  sshExec: ReturnType<typeof vi.fn>
  sshUpload: ReturnType<typeof vi.fn>
  sshDownload: ReturnType<typeof vi.fn>
  sshDisconnect: ReturnType<typeof vi.fn>
} {
  const sshTest = vi.fn(async () => ({ success: true, latency_ms: 42 }))
  const sshExec = vi.fn(async () => ({
    stdout: 'hello\n',
    stderr: '',
    exit_code: 0,
    timed_out: false,
    aborted: false
  }))
  const sshUpload = vi.fn(async () => ({ ok: true, bytes: 128 }))
  const sshDownload = vi.fn(async () => ({ ok: true, bytes: 256 }))
  const sshDisconnect = vi.fn(async (params: { session_id: string; alias?: string }) => ({
    was_connected: true,
    closed: params.alias ? [params.alias] : ['app-01']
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

async function seedStore(): Promise<InMemorySshCredentialDao> {
  const store = new InMemorySshCredentialDao()
  await store.insert('bastion', {
    name: 'bastion',
    host: 'bastion.example.com',
    port: 2200,
    username: 'jump',
    authType: 'key',
    privateKey: 'BASTION-KEY',
    passphrase: 'bastion-pass',
    description: 'Jump box'
  })
  await store.insert('app', {
    name: 'app-01',
    host: '10.0.1.20',
    port: 2222,
    username: 'deploy',
    authType: 'key',
    privateKey: 'SAVED-APP-KEY',
    passphrase: 'saved-app-passphrase',
    password: 'saved-password',
    jumpHostId: 'bastion',
    description: 'Primary app server'
  })
  return store
}

function createPassThroughSecurity(): SecurityContext {
  return {
    enforceCommand: vi.fn(async () => ({ status: 'proceed' as const })),
    enforcePath: vi.fn(async () => undefined)
  } as unknown as SecurityContext
}

describe('iosSshBackend & IosMcpRuntime ssh wiring (IOS-SSH-01 .. IOS-SSH-05)', () => {
  it('IOS-SSH-01 testIosSshCredentialConnection: 非原生 fail-closed；原生走 execd 多跳、编辑态回退、clearPassphrase 与错误收敛', async () => {
    const store = await seedStore()
    const { client, sshTest } = createMockExecClient()
    const getClient = vi.fn(async () => client)

    // 1. 非原生预览态 fail-closed 且不调用 getClient
    const previewRes = await testIosSshCredentialConnection(
      {
        host: '10.0.1.20',
        port: 22,
        username: 'deploy',
        authType: 'key',
        privateKey: 'KEY'
      },
      store,
      { getClient, isNative: () => false }
    )
    expect(previewRes.success).toBe(false)
    expect(previewRes.error).toContain('unavailable in browser preview')
    expect(getClient).not.toHaveBeenCalled()

    // 2. 原生模式：多跳 + 编辑态机密回退
    const okRes = await testIosSshCredentialConnection(
      {
        id: 'app',
        host: '10.0.1.20',
        port: 2222,
        username: 'deploy',
        authType: 'key',
        jumpHostId: 'bastion'
      },
      store,
      { getClient, isNative: () => true }
    )
    expect(okRes).toEqual({ success: true, latencyMs: 42 })
    expect(sshTest).toHaveBeenCalledWith({
      hops: [
        {
          host: 'bastion.example.com',
          port: 2200,
          username: 'jump',
          auth_type: 'key',
          private_key: 'BASTION-KEY',
          passphrase: 'bastion-pass',
          password: ''
        },
        {
          host: '10.0.1.20',
          port: 2222,
          username: 'deploy',
          auth_type: 'key',
          private_key: 'SAVED-APP-KEY',
          passphrase: 'saved-app-passphrase',
          password: 'saved-password'
        }
      ],
      timeout_ms: 10_000
    })

    // 3. clearPassphrase: true 显式清空口令
    sshTest.mockClear()
    await testIosSshCredentialConnection(
      {
        id: 'app',
        host: '10.0.1.20',
        port: 2222,
        username: 'deploy',
        authType: 'key',
        clearPassphrase: true,
        jumpHostId: 'bastion'
      },
      store,
      { getClient, isNative: () => true }
    )
    expect(sshTest.mock.calls[0][0].hops[1]).toMatchObject({
      private_key: 'SAVED-APP-KEY',
      passphrase: ''
    })

    // 4. 缺失跳板机与客户端异常均收敛为 { success: false, error }
    const missingJump = await testIosSshCredentialConnection(
      {
        host: '10.0.1.20',
        port: 22,
        username: 'deploy',
        authType: 'key',
        privateKey: 'KEY',
        jumpHostId: 'no-such-hop'
      },
      store,
      { getClient, isNative: () => true }
    )
    expect(missingJump).toEqual({
      success: false,
      error: 'SSH jump host "no-such-hop" does not exist'
    })

    sshTest.mockRejectedValueOnce(new Error('execd handshake timeout'))
    const errRes = await testIosSshCredentialConnection(
      {
        host: '10.0.1.20',
        port: 22,
        username: 'deploy',
        authType: 'key',
        privateKey: 'KEY'
      },
      store,
      { getClient, isNative: () => true }
    )
    expect(errRes).toEqual({ success: false, error: 'execd handshake timeout' })
  })

  it('IOS-SSH-02 createIosSshBackend: listHosts 元数据映射、supportsBackground=false、非原生 fail-closed 与预中止短路', async () => {
    const store = await seedStore()
    const { client, sshExec, sshUpload, sshDownload } = createMockExecClient()
    const getClient = vi.fn(async () => client)
    const host = { alias: 'app-01' }

    const nativeBackend = createIosSshBackend('ios-sess-1', store, {
      getClient,
      isNative: () => true
    })
    expect(nativeBackend.supportsBackground).toBe(false)

    const listed = await nativeBackend.listHosts()
    expect(listed.sourceLabel).toBe('Settings → Remote Resources → SSH')
    expect(listed.connectedAliases).toEqual([])
    expect(listed.hosts).toEqual([
      {
        alias: 'bastion',
        hostname: 'bastion.example.com',
        user: 'jump',
        port: 2200,
        source: 'managed',
        description: 'Jump box'
      },
      {
        alias: 'app-01',
        hostname: '10.0.1.20',
        user: 'deploy',
        port: 2222,
        source: 'managed',
        description: 'Primary app server',
        jumpHostName: 'bastion'
      }
    ])

    // 非原生预览态 fail-closed（0 次 getClient）
    const previewBackend = createIosSshBackend('ios-preview', store, {
      getClient,
      isNative: () => false
    })
    const execPreview = await previewBackend.exec({
      host,
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'c1'
    })
    expect(execPreview.kind).toBe('error')
    if (execPreview.kind === 'error') {
      expect(execPreview.error).toContain('unavailable in browser preview')
    }
    expect(
      await previewBackend.upload({ host, localPath: '/a', remotePath: '/b', timeoutSec: 10 })
    ).toMatchObject({ ok: false })
    expect(
      await previewBackend.download({ host, localPath: '/a', remotePath: '/b', timeoutSec: 10 })
    ).toMatchObject({ ok: false })

    // 原生模式预中止 AbortSignal 短路（0 次 getClient）
    const ac = new AbortController()
    ac.abort()
    expect(
      await nativeBackend.exec({
        host,
        command: 'id',
        timeoutSec: 10,
        toolCallId: 'c2',
        signal: ac.signal
      })
    ).toEqual({ kind: 'error', error: 'Aborted' })
    expect(
      await nativeBackend.upload({
        host,
        localPath: '/data/workspace/a',
        remotePath: '/tmp/a',
        timeoutSec: 10,
        signal: ac.signal
      })
    ).toEqual({ ok: false, error: 'Aborted' })
    expect(
      await nativeBackend.download({
        host,
        localPath: '/data/workspace/b',
        remotePath: '/tmp/b',
        timeoutSec: 10,
        signal: ac.signal
      })
    ).toEqual({ ok: false, error: 'Aborted' })

    expect(getClient).not.toHaveBeenCalled()
    expect(sshExec).not.toHaveBeenCalled()
    expect(sshUpload).not.toHaveBeenCalled()
    expect(sshDownload).not.toHaveBeenCalled()
  })

  it('IOS-SSH-03 createIosSshBackend: 原生 exec/upload/download 原样透传 Unkernel local_path 并更新连接态', async () => {
    const store = await seedStore()
    const { client, sshExec, sshUpload, sshDownload } = createMockExecClient()
    const backend = createIosSshBackend('ios-native', store, {
      getClient: () => client,
      isNative: () => true
    })
    const host = { alias: 'app-01' }

    const execOut = await backend.exec({
      host,
      command: 'uname -a',
      timeoutSec: 15,
      toolCallId: 'tc-1'
    })
    expect(execOut).toEqual({
      kind: 'result',
      result: { stdout: 'hello\n', stderr: '', exitCode: 0, timedOut: false, aborted: false }
    })
    expect(sshExec).toHaveBeenCalledWith(
      {
        session_id: 'ios-native',
        alias: 'app-01',
        hops: [
          expect.objectContaining({ host: 'bastion.example.com', auth_type: 'key' }),
          expect.objectContaining({ host: '10.0.1.20', auth_type: 'key' })
        ],
        command: 'uname -a',
        timeout_ms: 15_000
      },
      undefined
    )
    expect((await backend.listHosts()).connectedAliases).toEqual(['app-01'])

    // upload 直接传 /data/workspace/... 路径，无 base64 转换
    const upOut = await backend.upload({
      host,
      localPath: '/data/workspace/a.txt',
      remotePath: '/tmp/a.txt',
      timeoutSec: 20
    })
    expect(upOut).toEqual({ ok: true, detail: '128 bytes' })
    expect(sshUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: 'ios-native',
        alias: 'app-01',
        local_path: '/data/workspace/a.txt',
        remote_path: '/tmp/a.txt',
        timeout_ms: 20_000
      }),
      undefined
    )

    // download 失败透传 timedOut
    sshDownload.mockResolvedValueOnce({ ok: false, error: 'disk full', timed_out: true })
    const dlFail = await backend.download({
      host,
      localPath: '/data/workspace/b.txt',
      remotePath: '/tmp/b.txt',
      timeoutSec: 30
    })
    expect(dlFail).toEqual({ ok: false, error: 'disk full', timedOut: true })

    // 不存在的别名
    const missing = await backend.exec({
      host: { alias: 'deleted-host' },
      command: 'id',
      timeoutSec: 5,
      toolCallId: 'tc-2'
    })
    expect(missing).toEqual({
      kind: 'error',
      error: 'Managed SSH host "deleted-host" not found'
    })
  })

  it('IOS-SSH-04 disconnect 与 onClose 生命周期：未触碰 no-op、首调失败仍清理、单别名断开与幂等 onClose', async () => {
    const store = await seedStore()
    const { client, sshExec, sshDisconnect } = createMockExecClient()
    const getClient = vi.fn(async () => client)

    // 1. 从未触碰 execd 时 onClose 不发请求
    const untouched = createIosSshBackend('ios-idle', store, { getClient, isNative: () => true })
    await untouched.onClose?.()
    expect(getClient).not.toHaveBeenCalled()

    // 2. 首次 exec 抛错（connected 为空但 touchedExecd=true）-> onClose 仍调用 sshDisconnect 且幂等
    sshExec.mockRejectedValueOnce(new Error('auth failed after connect'))
    const failedFirst = createIosSshBackend('ios-fail-first', store, {
      getClient,
      isNative: () => true
    })
    const res = await failedFirst.exec({
      host: { alias: 'app-01' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-fail'
    })
    expect(res.kind).toBe('error')
    expect((await failedFirst.listHosts()).connectedAliases).toEqual([])

    await failedFirst.onClose?.()
    expect(sshDisconnect).toHaveBeenCalledTimes(1)
    expect(sshDisconnect).toHaveBeenCalledWith({ session_id: 'ios-fail-first' })

    await failedFirst.onClose?.()
    expect(sshDisconnect).toHaveBeenCalledTimes(1)

    // 3. 正常连接后按别名 disconnect
    sshDisconnect.mockClear()
    const active = createIosSshBackend('ios-active', store, { getClient, isNative: () => true })
    await active.exec({
      host: { alias: 'app-01' },
      command: 'id',
      timeoutSec: 10,
      toolCallId: 'tc-ok'
    })
    expect((await active.listHosts()).connectedAliases).toEqual(['app-01'])

    const discRes = await active.disconnect('app-01')
    expect(discRes).toEqual({ wasConnected: true, closed: ['app-01'] })
    expect(sshDisconnect).toHaveBeenCalledWith({ session_id: 'ios-active', alias: 'app-01' })
    expect((await active.listHosts()).connectedAliases).toEqual([])
  })

  it('IOS-SSH-05 IosMcpRuntime 内置 ssh 接线：按 sessionId 隔离、单工具过滤、codemode callers 与 closeSession 清理', async () => {
    const store = await seedStore()
    const { client } = createMockExecClient()
    const runtime = new IosMcpRuntime(new InMemoryMcpServerDao())
    const createdSessions: string[] = []
    const onCloseBySession = new Map<string, ReturnType<typeof vi.fn>>()

    runtime.registerBuiltin('ssh', (scope, transport) => {
      createdSessions.push(scope.sessionId)
      const base = createIosSshBackend(scope.sessionId, store, {
        getClient: () => client,
        isNative: () => true
      })
      const onCloseSpy = vi.fn(async () => {
        await base.onClose?.()
      })
      onCloseBySession.set(scope.sessionId, onCloseSpy)
      return createSharedSshMcpServer(
        {
          backend: { ...base, onClose: onCloseSpy },
          security: () => createPassThroughSecurity(),
          resolveLocalPath: (p) => `/data/workspace/${p}`
        },
        transport
      )
    })

    // 1. 缺失 sessionId 拒绝建连
    const noSession = await runtime.resolveServersForOverlay(['mcp:ssh'])
    expect(noSession).toEqual([])
    expect(createdSessions).toEqual([])

    // 2. 会话 A：全量 mcp:ssh（不含 sync）
    const overlayA = await runtime.resolveServersForOverlay(['mcp:ssh'], undefined, 'sess-A')
    expect(overlayA).toHaveLength(1)
    expect(overlayA[0].server).toBe('ssh')
    expect(overlayA[0].tools.map((t) => t.name).sort()).toEqual([
      'mcp__ssh__disconnect',
      'mcp__ssh__download',
      'mcp__ssh__exec',
      'mcp__ssh__list-hosts',
      'mcp__ssh__upload'
    ])

    // 3. 会话 B：单工具过滤 + codemodeActive=true -> callers: ['tools'] & 匹配 declarations
    const overlayB = await runtime.resolveServersForOverlay(
      ['mcp__ssh__list-hosts'],
      undefined,
      'sess-B',
      true
    )
    expect(overlayB).toHaveLength(1)
    expect(overlayB[0].description).toContain('SSH')
    expect(overlayB[0].tools.map((t) => t.name)).toEqual(['mcp__ssh__list-hosts'])
    expect(overlayB[0].tools[0].callers).toEqual(['tools'])
    expect(overlayB[0].declarations.map((d) => d.name)).toEqual(['list-hosts'])

    // 4. 同会话再次解析复用原实例
    await runtime.resolveServersForOverlay(['mcp:ssh'], undefined, 'sess-A')
    expect(createdSessions).toEqual(['sess-A', 'sess-B'])

    // 5. closeSession 仅触发目标会话的 backend.onClose()
    await runtime.closeSession('sess-A')
    expect(onCloseBySession.get('sess-A')).toHaveBeenCalledTimes(1)
    expect(onCloseBySession.get('sess-B')).not.toHaveBeenCalled()

    await runtime.closeSession('sess-B')
    expect(onCloseBySession.get('sess-B')).toHaveBeenCalledTimes(1)
  })
})
