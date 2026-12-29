/**
 * `defaultExecClient.ts` 分流与远端临时工作区路径优先级/净化单测（C-08）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'

const mocks = vi.hoisted(() => ({
  localGetClient: vi.fn(),
  localPeekSysInfo: vi.fn(),
  localStop: vi.fn(async () => undefined),
  remoteEnsureClient: vi.fn(),
  remotePeekSysInfo: vi.fn(),
  remoteDisconnect: vi.fn(async () => undefined)
}))

vi.mock('../localExecDriver', () => ({
  getLocalExecClient: mocks.localGetClient,
  stopLocalExecClient: mocks.localStop,
  localExecManager: {
    getClient: mocks.localGetClient,
    peekSysInfo: mocks.localPeekSysInfo,
    stop: mocks.localStop
  }
}))

vi.mock('../remoteExecPool', () => ({
  remoteExecPool: {
    ensureClient: mocks.remoteEnsureClient,
    peekSysInfo: mocks.remotePeekSysInfo,
    disconnect: mocks.remoteDisconnect
  }
}))

import {
  getDefaultExecClient,
  getRemoteTempWorkspaceBase,
  getRemoteTempWorkspacePath,
  isExternalDefaultExecd,
  peekDefaultExecSysInfo,
  stopDefaultExecClient
} from '../defaultExecClient'

const ENV_KEYS = [
  'SHUVIX_DEFAULT_EXECD_URL',
  'SHUVIX_DEFAULT_EXECD_PSK',
  'SHUVIX_DEFAULT_EXECD_TOKEN',
  'SHUVIX_DEFAULT_EXECD_TEMP_DIR'
] as const

const savedEnv: Record<string, string | undefined> = {}

function makeSysInfo(over: Partial<SysInfo> = {}): SysInfo {
  return {
    protocol: 1,
    version: '0.1.0',
    os: 'linux',
    arch: 'x64',
    shell: '/bin/bash',
    home_dir: '/home/shuvix',
    temp_dir: '/var/tmp',
    pid: 100,
    max_frame_bytes: 16 * 1024 * 1024,
    capabilities: ['fs', 'exec', 'pty'],
    ...over
  }
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  mocks.localGetClient.mockReset()
  mocks.localPeekSysInfo.mockReset()
  mocks.localStop.mockReset().mockResolvedValue(undefined)
  mocks.remoteEnsureClient.mockReset()
  mocks.remotePeekSysInfo.mockReset()
  mocks.remoteDisconnect.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe('defaultExecClient 分流与远端临时工作区路径（C-08）', () => {
  it('未设置 SHUVIX_DEFAULT_EXECD_URL 时走 localExecManager', async () => {
    const localClient = { tag: 'local' } as unknown as ExecClient
    const localInfo = makeSysInfo({ os: 'darwin' })
    mocks.localGetClient.mockResolvedValueOnce(localClient)
    mocks.localPeekSysInfo.mockReturnValueOnce(localInfo)

    expect(isExternalDefaultExecd()).toBe(false)
    expect(await getDefaultExecClient()).toBe(localClient)
    expect(mocks.localGetClient).toHaveBeenCalledTimes(1)
    expect(mocks.remoteEnsureClient).not.toHaveBeenCalled()
    expect(peekDefaultExecSysInfo()).toBe(localInfo)
  })

  it('设置 SHUVIX_DEFAULT_EXECD_URL 时走 remoteExecPool 并携带规范化端点与凭据', async () => {
    const psk = 'f'.repeat(64)
    process.env.SHUVIX_DEFAULT_EXECD_URL = 'tcp://shuvix-runner:7767'
    process.env.SHUVIX_DEFAULT_EXECD_PSK = psk
    process.env.SHUVIX_DEFAULT_EXECD_TOKEN = 'tok-1'

    const remoteClient = { tag: 'remote' } as unknown as ExecClient
    const remoteInfo = makeSysInfo({ os: 'linux' })
    mocks.remoteEnsureClient.mockResolvedValueOnce(remoteClient)
    mocks.remotePeekSysInfo.mockReturnValueOnce(remoteInfo)

    expect(isExternalDefaultExecd()).toBe(true)
    expect(await getDefaultExecClient()).toBe(remoteClient)
    expect(mocks.remoteEnsureClient).toHaveBeenCalledWith(HOST_ENVIRONMENT_ID, {
      endpoint: 'tcp://shuvix-runner:7767',
      pskHex: psk,
      authToken: 'tok-1'
    })
    expect(mocks.localGetClient).not.toHaveBeenCalled()
    expect(peekDefaultExecSysInfo()).toBe(remoteInfo)
    expect(mocks.remotePeekSysInfo).toHaveBeenCalledWith(HOST_ENVIRONMENT_ID)
  })

  it('getRemoteTempWorkspaceBase 与 getRemoteTempWorkspacePath 优先级（ENV > sysInfo.temp_dir > /tmp）及 sessionId 净化', () => {
    process.env.SHUVIX_DEFAULT_EXECD_URL = 'tcp://shuvix-runner:7767'

    // 1. 兜底 /tmp
    mocks.remotePeekSysInfo.mockReturnValue(null)
    expect(getRemoteTempWorkspaceBase()).toBe('/tmp/shuvix-temp-workspace')
    expect(getRemoteTempWorkspacePath('sess-1')).toBe('/tmp/shuvix-temp-workspace/sess-1')

    // 2. sysInfo.temp_dir 优先于 /tmp
    const info = makeSysInfo({ temp_dir: '/var/tmp' })
    expect(getRemoteTempWorkspaceBase(info)).toBe('/var/tmp/shuvix-temp-workspace')
    expect(getRemoteTempWorkspacePath('sess-2', info)).toBe('/var/tmp/shuvix-temp-workspace/sess-2')

    // 3. SHUVIX_DEFAULT_EXECD_TEMP_DIR 最高优先级
    process.env.SHUVIX_DEFAULT_EXECD_TEMP_DIR = '/custom/temp///'
    expect(getRemoteTempWorkspaceBase(info)).toBe('/custom/temp')
    expect(getRemoteTempWorkspacePath('sess-3', info)).toBe('/custom/temp/sess-3')

    // 4. sessionId 净化：含路径穿越与非法字符时绝不逃逸出根目录
    const sanitized = getRemoteTempWorkspacePath('../escape/../../etc', info)
    expect(sanitized.startsWith('/custom/temp/')).toBe(true)
    expect(sanitized).not.toContain('..')
  })

  it('stopDefaultExecClient 同时清理本机与远端 host 连接', async () => {
    await stopDefaultExecClient()
    expect(mocks.localStop).toHaveBeenCalledTimes(1)
    expect(mocks.remoteDisconnect).toHaveBeenCalledWith(HOST_ENVIRONMENT_ID)
  })
})
