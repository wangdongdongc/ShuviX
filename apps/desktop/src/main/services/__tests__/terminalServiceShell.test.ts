/**
 * 本地终端默认 shell 解析与 `createTerminal` 本地环境补齐单测（T1–T8）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { PtyHandle } from '@shuvix/exec-client'
import type { ClientRef } from '../../ipc/registry'

const mockState = vi.hoisted(() => ({
  existsSync: vi.fn<(p: string) => boolean>(() => false),
  localPtyOpen: vi.fn()
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (p: string) => mockState.existsSync(p)
  }
})

vi.mock('../../ipc/registry', () => ({
  isClientAlive: vi.fn(() => true),
  onClientGone: vi.fn(() => () => undefined),
  pushTo: vi.fn()
}))

vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: vi.fn(async () => ({
    ptyOpen: mockState.localPtyOpen
  }))
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

vi.mock('../../utils/paths', () => ({
  getTempWorkspaceBase: vi.fn(() => '/tmp/shuvix-term-shell-test'),
  getTempWorkspace: vi.fn((id: string) => `/tmp/shuvix-term-shell-test/${id}`)
}))

vi.mock('../runtimeEnv', () => ({
  runtimeEnvStore: { get: vi.fn() }
}))

vi.mock('../runtimeEnv/driver', () => ({
  runtimeDriverRegistry: { get: vi.fn() }
}))

import { createTerminal, destroyTerminal, getDefaultLocalShell } from '../terminalService'

function createFakePtyHandle(): PtyHandle {
  return {
    ptyId: 1,
    pid: 1234,
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    kill: vi.fn(async () => true),
    onData: () => () => undefined,
    onExit: () => () => undefined
  }
}

const fakeWindowClient: ClientRef = {
  kind: 'window',
  id: 'ipc:1',
  webContentsId: 1
}

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true
  })
}

function restoreEnvKey(key: string, hadKey: boolean, value: string | undefined): void {
  if (hadKey) {
    process.env[key] = value
  } else {
    delete process.env[key]
  }
}

describe('getDefaultLocalShell', () => {
  it('T1 Windows 默认 shell 解析：优先返回 trim 后的 COMSPEC，缺失或空白回退 powershell.exe 且不调用 exists', () => {
    const exists = vi.fn(() => true)

    expect(
      getDefaultLocalShell('win32', { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, exists)
    ).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(
      getDefaultLocalShell('win32', { COMSPEC: '  C:\\Windows\\System32\\cmd.exe \t ' }, exists)
    ).toBe('C:\\Windows\\System32\\cmd.exe')

    // 未设、空串、纯空白回退 powershell.exe（即使存在 SHELL 也不走 POSIX 分支）
    expect(getDefaultLocalShell('win32', {}, exists)).toBe('powershell.exe')
    expect(getDefaultLocalShell('win32', { COMSPEC: undefined, SHELL: '/bin/bash' }, exists)).toBe(
      'powershell.exe'
    )
    expect(getDefaultLocalShell('win32', { COMSPEC: '' }, exists)).toBe('powershell.exe')
    expect(getDefaultLocalShell('win32', { COMSPEC: '   \t\n ' }, exists)).toBe('powershell.exe')

    expect(exists).not.toHaveBeenCalled()
  })

  it('T2 POSIX 有效 SHELL 优先：env.SHELL 非空且磁盘存在时返回 trim 后的值，不再探测候选列表', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const exists = vi.fn((p: string) => p === '/opt/homebrew/bin/fish')
      const shell = getDefaultLocalShell(platform, { SHELL: '  /opt/homebrew/bin/fish  ' }, exists)
      expect(shell).toBe('/opt/homebrew/bin/fish')
      expect(exists).toHaveBeenCalledTimes(1)
      expect(exists).toHaveBeenCalledWith('/opt/homebrew/bin/fish')
    }
  })

  it('T3 darwin 候选探测顺序：SHELL 未设/空串/不存在时按 /bin/zsh → /bin/bash → /bin/sh 选择首个存在路径', () => {
    // 1. SHELL 未设，三个候选均存在 → 命中 /bin/zsh 后立即停止
    {
      const exists = vi.fn((_p: string) => true)
      expect(getDefaultLocalShell('darwin', {}, exists)).toBe('/bin/zsh')
      expect(exists.mock.calls.map(([p]) => p)).toEqual(['/bin/zsh'])
    }

    // 2. SHELL 为空串，仅 /bin/bash 与 /bin/sh 存在 → /bin/zsh 失败后选 /bin/bash
    {
      const existing = new Set(['/bin/bash', '/bin/sh'])
      const exists = vi.fn((p: string) => existing.has(p))
      expect(getDefaultLocalShell('darwin', { SHELL: '' }, exists)).toBe('/bin/bash')
      expect(exists.mock.calls.map(([p]) => p)).toEqual(['/bin/zsh', '/bin/bash'])
    }

    // 3. SHELL 指向不存在路径，仅 /bin/sh 存在 → 依次探测 SHELL、/bin/zsh、/bin/bash、/bin/sh
    {
      const existing = new Set(['/bin/sh'])
      const exists = vi.fn((p: string) => existing.has(p))
      expect(getDefaultLocalShell('darwin', { SHELL: '/missing/shell' }, exists)).toBe('/bin/sh')
      expect(exists.mock.calls.map(([p]) => p)).toEqual([
        '/missing/shell',
        '/bin/zsh',
        '/bin/bash',
        '/bin/sh'
      ])
    }
  })

  it('T4 linux 及其他 POSIX（如 freebsd）候选探测顺序：按 /bin/bash → /bin/zsh → /bin/sh 选择首个存在路径', () => {
    for (const platform of ['linux', 'freebsd'] as const) {
      // 1. 容器继承 /bin/zsh 但仅存在 /bin/bash → 先探 /bin/zsh 失败，再选 /bin/bash
      {
        const existing = new Set(['/bin/bash'])
        const exists = vi.fn((p: string) => existing.has(p))
        expect(getDefaultLocalShell(platform, { SHELL: '/bin/zsh' }, exists)).toBe('/bin/bash')
        expect(exists.mock.calls.map(([p]) => p)).toEqual(['/bin/zsh', '/bin/bash'])
      }

      // 2. SHELL 未设，/bin/bash 与 /bin/zsh 均存在 → 优先选 /bin/bash
      {
        const existing = new Set(['/bin/bash', '/bin/zsh', '/bin/sh'])
        const exists = vi.fn((p: string) => existing.has(p))
        expect(getDefaultLocalShell(platform, {}, exists)).toBe('/bin/bash')
        expect(exists.mock.calls.map(([p]) => p)).toEqual(['/bin/bash'])
      }

      // 3. SHELL 为空串，仅 /bin/zsh 与 /bin/sh 存在 → /bin/bash 失败后选 /bin/zsh
      {
        const existing = new Set(['/bin/zsh', '/bin/sh'])
        const exists = vi.fn((p: string) => existing.has(p))
        expect(getDefaultLocalShell(platform, { SHELL: '' }, exists)).toBe('/bin/zsh')
        expect(exists.mock.calls.map(([p]) => p)).toEqual(['/bin/bash', '/bin/zsh'])
      }

      // 4. SHELL 指向不存在路径，仅 /bin/sh 存在 → 依次探测 SHELL、/bin/bash、/bin/zsh、/bin/sh
      {
        const existing = new Set(['/bin/sh'])
        const exists = vi.fn((p: string) => existing.has(p))
        expect(getDefaultLocalShell(platform, { SHELL: '/no/such/shell' }, exists)).toBe('/bin/sh')
        expect(exists.mock.calls.map(([p]) => p)).toEqual([
          '/no/such/shell',
          '/bin/bash',
          '/bin/zsh',
          '/bin/sh'
        ])
      }
    }
  })

  it('T5 POSIX 全缺失兜底：候选与 SHELL 均不存在时返回 trim 后的原 SHELL，否则回退 /bin/sh', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const exists = vi.fn(() => false)

      expect(getDefaultLocalShell(platform, { SHELL: '  /custom/missing/shell  ' }, exists)).toBe(
        '/custom/missing/shell'
      )
      expect(getDefaultLocalShell(platform, {}, exists)).toBe('/bin/sh')
      expect(getDefaultLocalShell(platform, { SHELL: '' }, exists)).toBe('/bin/sh')
      expect(getDefaultLocalShell(platform, { SHELL: '   \t ' }, exists)).toBe('/bin/sh')
    }
  })
})

describe('createTerminal 本地终端 SHELL / TERM 注入', () => {
  let savedShell: { has: boolean; val: string | undefined }
  let savedTerm: { has: boolean; val: string | undefined }
  let savedComspec: { has: boolean; val: string | undefined }
  const createdIds: string[] = []

  beforeEach(() => {
    savedShell = { has: 'SHELL' in process.env, val: process.env.SHELL }
    savedTerm = { has: 'TERM' in process.env, val: process.env.TERM }
    savedComspec = { has: 'COMSPEC' in process.env, val: process.env.COMSPEC }
    mockState.existsSync.mockReset().mockReturnValue(false)
    mockState.localPtyOpen.mockReset().mockImplementation(async () => createFakePtyHandle())
  })

  afterEach(() => {
    while (createdIds.length > 0) {
      destroyTerminal(createdIds.pop()!)
    }
    Object.defineProperty(process, 'platform', originalPlatformDescriptor)
    restoreEnvKey('SHELL', savedShell.has, savedShell.val)
    restoreEnvKey('TERM', savedTerm.has, savedTerm.val)
    restoreEnvKey('COMSPEC', savedComspec.has, savedComspec.val)
  })

  it('T6 非 Windows：runtimeEnvId 缺省或为 host，SHELL 未设/不存在且 TERM 未设/为空时补齐且不修改 process.env', async () => {
    setPlatform('linux')
    mockState.existsSync.mockImplementation((p: string) => p === '/bin/bash')

    // 场景 1：runtimeEnvId 缺省，SHELL 与 TERM 均未设
    delete process.env.SHELL
    delete process.env.TERM

    const res1 = await createTerminal({ client: fakeWindowClient })
    createdIds.push(res1.terminalId)

    expect(mockState.localPtyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        argv: ['/bin/bash'],
        env: expect.objectContaining({
          SHELL: '/bin/bash',
          TERM: 'xterm-256color'
        })
      })
    )
    expect('SHELL' in process.env).toBe(false)
    expect('TERM' in process.env).toBe(false)

    // 场景 2：runtimeEnvId 为 'host'，SHELL 指向不存在路径且 TERM 为空串
    process.env.SHELL = '/nonexistent/zsh'
    process.env.TERM = ''

    const res2 = await createTerminal({
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      client: fakeWindowClient
    })
    createdIds.push(res2.terminalId)

    expect(mockState.localPtyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        argv: ['/bin/bash'],
        env: expect.objectContaining({
          SHELL: '/bin/bash',
          TERM: 'xterm-256color'
        })
      })
    )
    expect(process.env.SHELL).toBe('/nonexistent/zsh')
    expect(process.env.TERM).toBe('')
  })

  it('T7 非 Windows：process.env.SHELL（有效路径）与 process.env.TERM 已设时保持原值', async () => {
    setPlatform('darwin')
    mockState.existsSync.mockImplementation((p: string) => p === '/opt/homebrew/bin/fish')
    process.env.SHELL = '/opt/homebrew/bin/fish'
    process.env.TERM = 'screen-256color'

    const res = await createTerminal({
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      client: fakeWindowClient
    })
    createdIds.push(res.terminalId)

    expect(mockState.localPtyOpen).toHaveBeenCalledTimes(1)
    expect(mockState.localPtyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        argv: ['/opt/homebrew/bin/fish'],
        env: expect.objectContaining({
          SHELL: '/opt/homebrew/bin/fish',
          TERM: 'screen-256color'
        })
      })
    )
  })

  it('T8 Windows：SHELL/TERM 未设时 argv 走 COMSPEC 或 powershell.exe，不注入 env.SHELL，补齐 TERM', async () => {
    setPlatform('win32')
    delete process.env.SHELL
    delete process.env.TERM

    // 1. COMSPEC 已设（含空白）
    process.env.COMSPEC = '  C:\\Windows\\System32\\cmd.exe  '
    const res1 = await createTerminal({ client: fakeWindowClient })
    createdIds.push(res1.terminalId)

    const call1 = mockState.localPtyOpen.mock.calls.at(-1)?.[0] as {
      argv?: string[]
      env?: Record<string, string>
    }
    expect(call1.argv).toEqual(['C:\\Windows\\System32\\cmd.exe'])
    expect(call1.env?.SHELL).toBeUndefined()
    expect('SHELL' in (call1.env ?? {})).toBe(false)
    expect(call1.env?.TERM).toBe('xterm-256color')

    // 2. COMSPEC 未设 → 回退 powershell.exe
    delete process.env.COMSPEC
    const res2 = await createTerminal({
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      client: fakeWindowClient
    })
    createdIds.push(res2.terminalId)

    const call2 = mockState.localPtyOpen.mock.calls.at(-1)?.[0] as {
      argv?: string[]
      env?: Record<string, string>
    }
    expect(call2.argv).toEqual(['powershell.exe'])
    expect(call2.env?.SHELL).toBeUndefined()
    expect('SHELL' in (call2.env ?? {})).toBe(false)
    expect(call2.env?.TERM).toBe('xterm-256color')
  })
})
