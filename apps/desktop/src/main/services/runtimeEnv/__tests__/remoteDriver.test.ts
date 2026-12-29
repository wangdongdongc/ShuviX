/**
 * `RemoteExecDriver` 契约校验与不杀远端生命周期单测（C-05 / C-07）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient } from '@shuvix/exec-client'

const mocks = vi.hoisted(() => ({
  connectNodeExecdEndpoint: vi.fn()
}))

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

vi.mock('../../../utils/execd/nodeTransports', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/execd/nodeTransports')>()
  return {
    ...actual,
    connectNodeExecdEndpoint: (...args: unknown[]) => mocks.connectNodeExecdEndpoint(...args)
  }
})

import { RemoteExecDriver } from '../remoteDriver'
import { remoteExecPool } from '../../../utils/execd/remoteExecPool'

const ENV_KEYS = [
  'SHUVIX_DEFAULT_EXECD_URL',
  'SHUVIX_DEFAULT_EXECD_PSK',
  'SHUVIX_DEFAULT_EXECD_TOKEN'
] as const

const savedEnv: Record<string, string | undefined> = {}

function makeFakeClient(): {
  client: ExecClient
  close: ReturnType<typeof vi.fn>
  shutdown: ReturnType<typeof vi.fn>
} {
  let closed = false
  const close = vi.fn(() => {
    closed = true
  })
  const shutdown = vi.fn(async () => undefined)
  const client = {
    info: {
      protocol: 1,
      version: '0.1.0',
      os: 'linux',
      arch: 'x64',
      shell: '/bin/bash',
      home_dir: '/root',
      temp_dir: '/tmp',
      pid: 1,
      max_frame_bytes: 1024,
      capabilities: []
    },
    get isClosed() {
      return closed
    },
    close,
    shutdown,
    onClose: () => () => {}
  } as unknown as ExecClient
  return { client, close, shutdown }
}

function makeRemoteHostEnv(): RuntimeEnvironment {
  return {
    id: HOST_ENVIRONMENT_ID,
    name: 'External shuvix-execd',
    kind: 'remote',
    builtin: true,
    isolated: false,
    remoteConfig: {
      endpoint: 'tcp://shuvix-runner:7767',
      authMode: 'psk',
      isolated: false
    },
    capabilities: DEFAULT_ENVIRONMENT_CAPABILITIES,
    createdAt: 0,
    updatedAt: 0
  }
}

beforeEach(async () => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  mocks.connectNodeExecdEndpoint.mockReset()
  await remoteExecPool.disconnectAll()
})

afterEach(async () => {
  await remoteExecPool.disconnectAll()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe('RemoteExecDriver 契约与生命周期（C-05 / C-07）', () => {
  it('C-07 kind 为 remote、workspaceMode 为 native，拒绝非 remote 环境或缺失端点配置', async () => {
    const driver = new RemoteExecDriver()
    expect(driver.kind).toBe('remote')
    expect(driver.workspaceMode).toBe('native')

    // 非 remote 环境直接抛错
    await expect(
      driver.ensureClient({
        id: 'uk-1',
        name: 'Alpine',
        kind: 'unkernel',
        builtin: false,
        capabilities: DEFAULT_ENVIRONMENT_CAPABILITIES,
        createdAt: 1,
        updatedAt: 1
      })
    ).rejects.toThrow(/cannot run environment of kind "unkernel"/i)

    // host 但未设 SHUVIX_DEFAULT_EXECD_URL 抛错
    await expect(driver.ensureClient(makeRemoteHostEnv())).rejects.toThrow(
      /SHUVIX_DEFAULT_EXECD_URL not set/i
    )

    // 非 host remote 环境缺少 endpoint 抛错
    await expect(
      driver.ensureClient({
        id: 'remote-custom',
        name: 'No Endpoint',
        kind: 'remote',
        builtin: false,
        capabilities: DEFAULT_ENVIRONMENT_CAPABILITIES,
        createdAt: 1,
        updatedAt: 1
      })
    ).rejects.toThrow(/has no endpoint configured/i)
  })

  it('C-07 getStatus("host") 携带当前配置的 endpoint，建连与 stop/stopAll 只调 close() 绝不调 shutdown()', async () => {
    const driver = new RemoteExecDriver()
    process.env.SHUVIX_DEFAULT_EXECD_URL = 'tcp://shuvix-runner:7767'
    process.env.SHUVIX_DEFAULT_EXECD_PSK = 'a'.repeat(64)

    // 未连接前 getStatus('host') 也携带 endpoint detail
    expect(driver.getStatus(HOST_ENVIRONMENT_ID)).toMatchObject({
      envId: HOST_ENVIRONMENT_ID,
      phase: 'stopped',
      readiness: 'ready',
      detail: 'tcp://shuvix-runner:7767'
    })

    const fakeHost = makeFakeClient()
    const fakeCustom = makeFakeClient()
    mocks.connectNodeExecdEndpoint
      .mockResolvedValueOnce(fakeHost.client)
      .mockResolvedValueOnce(fakeCustom.client)

    const cHost = await driver.ensureClient(makeRemoteHostEnv())
    expect(cHost).toBe(fakeHost.client)
    expect(driver.getClient(HOST_ENVIRONMENT_ID)).toBe(fakeHost.client)
    expect(driver.getStatus(HOST_ENVIRONMENT_ID)).toMatchObject({
      phase: 'running',
      detail: 'tcp://shuvix-runner:7767'
    })

    const customEnv: RuntimeEnvironment = {
      id: 'remote-2',
      name: 'Node 2',
      kind: 'remote',
      builtin: false,
      remoteConfig: { endpoint: 'unix:///run/node2.sock', authMode: 'none', isolated: false },
      capabilities: DEFAULT_ENVIRONMENT_CAPABILITIES,
      createdAt: 1,
      updatedAt: 1
    }
    const cCustom = await driver.ensureClient(customEnv)
    expect(cCustom).toBe(fakeCustom.client)
    expect(driver.runningEnvIds().sort()).toEqual([HOST_ENVIRONMENT_ID, 'remote-2'])

    // C-05: RemoteExecDriver.stop 只断开单条连接，绝不调 shutdown()
    await driver.stop(HOST_ENVIRONMENT_ID)
    expect(fakeHost.close).toHaveBeenCalledTimes(1)
    expect(fakeHost.shutdown).not.toHaveBeenCalled()
    expect(driver.getClient(HOST_ENVIRONMENT_ID)).toBeUndefined()

    // C-05: RemoteExecDriver.stopAll 只断开剩余连接，绝不调 shutdown()
    await driver.stopAll()
    expect(fakeCustom.close).toHaveBeenCalledTimes(1)
    expect(fakeCustom.shutdown).not.toHaveBeenCalled()
    expect(driver.runningEnvIds()).toEqual([])
  })
})
