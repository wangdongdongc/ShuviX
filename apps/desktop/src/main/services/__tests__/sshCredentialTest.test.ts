/**
 * Desktop `testSshCredentialConnection` 薄封装单测（DT-TEST-01）
 */
import { describe, expect, it, vi } from 'vitest'
import type { ExecSshClientPort } from '@shuvix/agent-runtime'
import type { SshCredentialRecord } from '@shuvix/app-storage'

const localClientState = vi.hoisted(() => ({
  getLocalExecClient: vi.fn()
}))

vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: localClientState.getLocalExecClient
}))

import { testSshCredentialConnection } from '../sshCredentialTest'

function makeRecord(overrides: Partial<SshCredentialRecord> & { id: string }): SshCredentialRecord {
  return {
    name: overrides.id,
    host: `${overrides.id}.internal`,
    port: 22,
    username: 'ops',
    authType: 'key',
    privateKey: `KEY-${overrides.id}`,
    passphrase: '',
    password: '',
    jumpHostId: null,
    description: '',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function makeMockClient(): {
  client: ExecSshClientPort
  sshTest: ReturnType<typeof vi.fn>
} {
  const sshTest = vi.fn(async () => ({ success: true, latency_ms: 33 }))
  const client: ExecSshClientPort = {
    sshTest,
    sshExec: vi.fn(),
    sshUpload: vi.fn(),
    sshDownload: vi.fn(),
    sshDisconnect: vi.fn()
  }
  return { client, sshTest }
}

describe('testSshCredentialConnection (DT-TEST-01)', () => {
  it('DT-TEST-01 委托至 testExecSshConnection（支持默认 getLocalExecClient、自定义 getClient、多跳与机密回退）', async () => {
    const bastion = makeRecord({
      id: 'bastion',
      host: 'bastion.example.com',
      port: 2201,
      username: 'jump',
      privateKey: 'BASTION-KEY'
    })
    const savedTarget = makeRecord({
      id: 'app',
      host: '10.0.0.5',
      port: 2222,
      username: 'deploy',
      authType: 'key',
      privateKey: 'SAVED-KEY',
      passphrase: 'SAVED-PASS',
      jumpHostId: 'bastion'
    })
    const records = new Map<string, SshCredentialRecord>([
      ['bastion', bastion],
      ['app', savedTarget]
    ])
    const lookup = (id: string): SshCredentialRecord | undefined => records.get(id)

    // 1. 注入自定义 getClient：多级跳板 + 编辑态机密回退
    const { client: injectedClient, sshTest: injectedTest } = makeMockClient()
    const res1 = await testSshCredentialConnection(
      {
        id: 'app',
        host: '10.0.0.5',
        port: 2222,
        username: 'deploy',
        authType: 'key',
        jumpHostId: 'bastion'
      },
      lookup,
      () => injectedClient
    )
    expect(res1).toEqual({ success: true, latencyMs: 33 })
    expect(injectedTest).toHaveBeenCalledWith({
      hops: [
        {
          host: 'bastion.example.com',
          port: 2201,
          username: 'jump',
          auth_type: 'key',
          private_key: 'BASTION-KEY',
          passphrase: '',
          password: ''
        },
        {
          host: '10.0.0.5',
          port: 2222,
          username: 'deploy',
          auth_type: 'key',
          private_key: 'SAVED-KEY',
          passphrase: 'SAVED-PASS',
          password: ''
        }
      ],
      timeout_ms: 10_000
    })

    // 2. 省略 getClient 参数时默认走 getLocalExecClient
    const { client: defaultClient, sshTest: defaultTest } = makeMockClient()
    defaultTest.mockResolvedValueOnce({ success: false, error: 'connection refused' })
    localClientState.getLocalExecClient.mockResolvedValueOnce(defaultClient)

    const res2 = await testSshCredentialConnection(
      {
        id: 'app',
        host: '10.0.0.5',
        port: 2222,
        username: 'deploy',
        authType: 'key',
        clearPassphrase: true
      },
      lookup
    )
    expect(localClientState.getLocalExecClient).toHaveBeenCalledTimes(1)
    expect(res2).toEqual({ success: false, error: 'connection refused' })
    expect(defaultTest.mock.calls[0][0].hops[0].passphrase).toBe('')

    // 3. 校验失败时直接返回 { success: false, error } 且不调 getClient
    const neverCalled = vi.fn()
    const res3 = await testSshCredentialConnection(
      {
        host: '   ',
        port: 22,
        username: 'deploy',
        authType: 'key',
        privateKey: 'K'
      },
      lookup,
      neverCalled
    )
    expect(res3.success).toBe(false)
    expect(res3.error).toMatch(/Host is required/i)
    expect(neverCalled).not.toHaveBeenCalled()
  })
})
