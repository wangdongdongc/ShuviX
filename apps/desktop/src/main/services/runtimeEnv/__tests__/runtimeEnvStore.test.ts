/**
 * 运行环境配置存储（RuntimeEnvStore）与遗留 `mountMode: 'none'` 归一化单测（RT-01..RT-03）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_UNKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type UnkernelMountMode
} from '@shuvix/chat-protocol/runtimeEnvironment'

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { RuntimeEnvStore } from '../index'

let rootDir: string
let store: RuntimeEnvStore

const EXECD_ENV_KEYS = [
  'SHUVIX_DEFAULT_EXECD_URL',
  'SHUVIX_DEFAULT_EXECD_PSK',
  'SHUVIX_DEFAULT_EXECD_PSK_FILE',
  'SHUVIX_DEFAULT_EXECD_TOKEN',
  'SHUVIX_DEFAULT_EXECD_ISOLATED',
  'SHUVIX_DEFAULT_EXECD_TEMP_DIR',
  'SHUVIX_WORKSPACE_DIR'
] as const

const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of EXECD_ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  rootDir = mkdtempSync(join(tmpdir(), 'shuvix-runtime-env-store-'))
  store = new RuntimeEnvStore(() => rootDir)
})

afterEach(() => {
  for (const key of EXECD_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(rootDir, { recursive: true, force: true })
})

function writeRawEnv(dirName: string, content: string): void {
  const dir = join(rootDir, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'env.json'), content, 'utf8')
}

describe('RuntimeEnvStore（RT-01..RT-03）', () => {
  it('RT-01 DEFAULT_UNKERNEL_CONFIG.mountMode 默认为 rw', () => {
    expect(DEFAULT_UNKERNEL_CONFIG.mountMode).toBe('rw')
  })

  it('RT-02 历史 mountMode=none / 未知值归一化为 rw；ro/rw 保留；create/update 强传 none 也落盘为 rw', () => {
    // 1. 磁盘已有遗留 "mountMode": "none" 与未知值 -> 读取归一化为 'rw'
    writeRawEnv(
      'uk-legacy-none',
      JSON.stringify({
        id: 'uk-legacy-none',
        name: 'Legacy None',
        kind: 'unkernel',
        builtin: false,
        config: {
          distro: 'alpine',
          memoryMiB: 1024,
          diskSizeMiB: 1024,
          networkMode: 'host-proxy',
          mountMode: 'none'
        },
        capabilities: { mcpViaHost: true },
        createdAt: 1,
        updatedAt: 1
      })
    )
    writeRawEnv(
      'uk-unknown-mode',
      JSON.stringify({
        id: 'uk-unknown-mode',
        name: 'Unknown Mode',
        kind: 'unkernel',
        builtin: false,
        config: {
          distro: 'alpine',
          memoryMiB: 1024,
          diskSizeMiB: 1024,
          networkMode: 'none',
          mountMode: 'invalid-mode'
        },
        capabilities: { mcpViaHost: false },
        createdAt: 2,
        updatedAt: 2
      })
    )
    writeRawEnv(
      'uk-ro',
      JSON.stringify({
        id: 'uk-ro',
        name: 'Read Only',
        kind: 'unkernel',
        builtin: false,
        config: {
          distro: 'alpine',
          memoryMiB: 512,
          diskSizeMiB: 512,
          networkMode: 'none',
          mountMode: 'ro'
        },
        capabilities: { mcpViaHost: true },
        createdAt: 3,
        updatedAt: 3
      })
    )

    expect(store.get('uk-legacy-none')?.config?.mountMode).toBe('rw')
    expect(store.get('uk-unknown-mode')?.config?.mountMode).toBe('rw')
    expect(store.get('uk-ro')?.config?.mountMode).toBe('ro')

    const listed = store.list()
    expect(listed.find((e) => e.id === 'uk-legacy-none')?.config?.mountMode).toBe('rw')
    expect(listed.find((e) => e.id === 'uk-unknown-mode')?.config?.mountMode).toBe('rw')
    expect(listed.find((e) => e.id === 'uk-ro')?.config?.mountMode).toBe('ro')

    // 2. create 传入强转 'none' -> 返回与落盘均为 'rw'
    const created = store.create({
      name: 'Created From None',
      kind: 'unkernel',
      config: { mountMode: 'none' as unknown as UnkernelMountMode }
    })
    expect(created.config?.mountMode).toBe('rw')
    const rawCreated = JSON.parse(readFileSync(join(rootDir, created.id, 'env.json'), 'utf8'))
    expect(rawCreated.config.mountMode).toBe('rw')

    // 3. update 切到 'ro' 保留，再强传 'none' 落盘回 'rw'
    const updatedRo = store.update({ id: created.id, config: { mountMode: 'ro' } })
    expect(updatedRo.config?.mountMode).toBe('ro')
    expect(
      JSON.parse(readFileSync(join(rootDir, created.id, 'env.json'), 'utf8')).config.mountMode
    ).toBe('ro')

    const updatedNone = store.update({
      id: created.id,
      config: { mountMode: 'none' as unknown as UnkernelMountMode }
    })
    expect(updatedNone.config?.mountMode).toBe('rw')
    expect(
      JSON.parse(readFileSync(join(rootDir, created.id, 'env.json'), 'utf8')).config.mountMode
    ).toBe('rw')
  })

  it('RT-03 边界与错误处理：内置 host 禁改删、非法 ID、名称校验、资源范围裁剪、跳过损坏/错位记录', () => {
    // 内置 host 始终存在且禁改删
    expect(store.get(HOST_ENVIRONMENT_ID)).toMatchObject({
      id: HOST_ENVIRONMENT_ID,
      kind: 'host',
      builtin: true
    })
    expect(store.list()[0].id).toBe(HOST_ENVIRONMENT_ID)
    expect(() => store.update({ id: HOST_ENVIRONMENT_ID, name: 'Hack' })).toThrow(
      /cannot be modified/i
    )
    expect(() => store.delete(HOST_ENVIRONMENT_ID)).toThrow(/cannot be deleted/i)

    // 非法 ID 拒读写
    for (const badId of ['', '../escape', 'a/b', 'bad id', 'a'.repeat(81)]) {
      expect(store.get(badId), `get(${badId})`).toBeUndefined()
      expect(() => store.update({ id: badId, name: 'x' }), `update(${badId})`).toThrow(
        /Invalid runtime environment id/i
      )
      expect(() => store.delete(badId), `delete(${badId})`).toThrow(
        /Invalid runtime environment id/i
      )
    }

    // 名称空串/空白/超 80 字符抛错
    expect(() => store.create({ name: '   ', kind: 'unkernel' })).toThrow(/cannot be empty/i)
    expect(() => store.create({ name: 'x'.repeat(81), kind: 'unkernel' })).toThrow(/too long/i)
    expect(() =>
      store.create({ name: 'Bad Kind', kind: 'docker' as unknown as 'unkernel' })
    ).toThrow(/Unsupported runtime environment kind/i)

    // 内存 [128, 8192] 与磁盘 [256, 65536] 范围裁剪
    const clampedLow = store.create({
      name: 'Low Clamped',
      kind: 'unkernel',
      config: { memoryMiB: 16, diskSizeMiB: 32, networkMode: 'none' }
    })
    expect(clampedLow.config?.memoryMiB).toBe(128)
    expect(clampedLow.config?.diskSizeMiB).toBe(256)
    expect(clampedLow.config?.networkMode).toBe('none')

    const clampedHigh = store.create({
      name: 'High Clamped',
      kind: 'unkernel',
      config: { memoryMiB: 999999, diskSizeMiB: 999999, networkMode: 'host-proxy' }
    })
    expect(clampedHigh.config?.memoryMiB).toBe(8192)
    expect(clampedHigh.config?.diskSizeMiB).toBe(65536)
    expect(clampedHigh.config?.networkMode).toBe('host-proxy')

    // update 名称校验与不存在的 ID
    expect(() => store.update({ id: clampedLow.id, name: '' })).toThrow(/cannot be empty/i)
    expect(() => store.update({ id: clampedLow.id, name: 'y'.repeat(81) })).toThrow(/too long/i)
    expect(() => store.update({ id: 'uk-missing', name: 'Nope' })).toThrow(/not found/i)

    // delete 正常删除自定义环境目录
    store.delete(clampedHigh.id)
    expect(store.get(clampedHigh.id)).toBeUndefined()
    expect(existsSync(join(rootDir, clampedHigh.id))).toBe(false)

    // 损坏 JSON、目录名≠id、忽略 `_` / `.` 目录、非法 kind 均在 list()/get() 跳过
    writeRawEnv('uk-corrupt', '{not valid json')
    writeRawEnv(
      'uk-mismatch',
      JSON.stringify({
        id: 'uk-other-id',
        name: 'Mismatch',
        kind: 'unkernel',
        builtin: false,
        config: DEFAULT_UNKERNEL_CONFIG,
        capabilities: { mcpViaHost: true },
        createdAt: 1,
        updatedAt: 1
      })
    )
    writeRawEnv(
      '_images',
      JSON.stringify({
        id: '_images',
        name: 'Hidden Prefix',
        kind: 'unkernel',
        builtin: false,
        config: DEFAULT_UNKERNEL_CONFIG,
        capabilities: { mcpViaHost: true },
        createdAt: 1,
        updatedAt: 1
      })
    )
    writeRawEnv(
      'uk-wrong-kind',
      JSON.stringify({
        id: 'uk-wrong-kind',
        name: 'Wrong Kind',
        kind: 'host',
        builtin: false,
        createdAt: 1,
        updatedAt: 1
      })
    )

    expect(store.get('uk-corrupt')).toBeUndefined()
    expect(store.get('uk-mismatch')).toBeUndefined()
    expect(store.get('uk-wrong-kind')).toBeUndefined()
    const ids = store.list().map((e) => e.id)
    expect(ids).toEqual([HOST_ENVIRONMENT_ID, clampedLow.id])
  })

  it('A-03 历史 env.json 含 kind=unikernel 与 mountMode=none 时，自动归一为 kind=unkernel、isolated=true、mountMode=rw', () => {
    writeRawEnv(
      'uk-legacy-spelling',
      JSON.stringify({
        id: 'uk-legacy-spelling',
        name: '  Legacy Unikernel  ',
        kind: 'unikernel',
        builtin: false,
        config: {
          distro: 'alpine',
          memoryMiB: 1024,
          diskSizeMiB: 2048,
          networkMode: 'host-proxy',
          mountMode: 'none'
        },
        capabilities: { mcpViaHost: true },
        createdAt: 10,
        updatedAt: 20
      })
    )

    const fetched = store.get('uk-legacy-spelling')
    expect(fetched).toMatchObject({
      id: 'uk-legacy-spelling',
      name: 'Legacy Unikernel',
      kind: 'unkernel',
      builtin: false,
      isolated: true,
      config: {
        distro: 'alpine',
        memoryMiB: 1024,
        diskSizeMiB: 2048,
        networkMode: 'host-proxy',
        mountMode: 'rw'
      },
      capabilities: { mcpViaHost: true }
    })

    const fromList = store.list().find((e) => e.id === 'uk-legacy-spelling')
    expect(fromList).toStrictEqual(fetched)
  })

  it('A-04 边界与损坏输入补齐：空白 name / id=host 伪造 / 非有限数裁剪 / 非法时间戳兜底 / .hidden 跳过', () => {
    writeRawEnv(
      'uk-blank-name',
      JSON.stringify({
        id: 'uk-blank-name',
        name: '   ',
        kind: 'unkernel'
      })
    )
    writeRawEnv(
      'host',
      JSON.stringify({
        id: 'host',
        name: 'Spoofed Host',
        kind: 'unkernel'
      })
    )
    writeRawEnv(
      '.dot-dir',
      JSON.stringify({
        id: '.dot-dir',
        name: 'Dot Dir',
        kind: 'unkernel'
      })
    )
    writeRawEnv(
      'uk-nan-config',
      JSON.stringify({
        id: 'uk-nan-config',
        name: 'NaN Config',
        kind: 'unkernel',
        config: {
          memoryMiB: 'not-a-number',
          diskSizeMiB: null,
          networkMode: 'weird'
        },
        createdAt: 'bad-ts',
        updatedAt: 'bad-ts'
      })
    )

    expect(store.get('uk-blank-name')).toBeUndefined()
    // 内置 host 永远返回内置环境而非磁盘伪造文件
    expect(store.get(HOST_ENVIRONMENT_ID)).toMatchObject({
      id: HOST_ENVIRONMENT_ID,
      kind: 'host',
      builtin: true
    })
    const nanEnv = store.get('uk-nan-config')
    expect(nanEnv).toBeDefined()
    expect(nanEnv!.config).toEqual({
      distro: 'alpine',
      memoryMiB: 128,
      diskSizeMiB: 1024,
      networkMode: 'none',
      mountMode: 'rw'
    })
    expect(nanEnv!.createdAt).toBe(0)
    expect(nanEnv!.updatedAt).toBe(0)

    const listIds = store.list().map((e) => e.id)
    expect(listIds).toEqual([HOST_ENVIRONMENT_ID, 'uk-nan-config'])

    // delete 不存在的合法 id 为幂等无错
    expect(() => store.delete('uk-nonexistent')).not.toThrow()
  })

  it('A-05 外部默认 shuvix-execd 激活时：host 返回 kind=remote + 脱敏 remoteConfig，屏蔽 unkernel 且禁止创建', () => {
    // 预先落盘一个自定义 unkernel 环境
    const existing = store.create({ name: 'Preexisting Alpine', kind: 'unkernel' })
    expect(store.get(existing.id)).toBeDefined()

    const secretPsk = 'ab'.repeat(32)
    const secretToken = 'super-secret-token'
    process.env.SHUVIX_DEFAULT_EXECD_URL = 'tcp://shuvix-runner:7767'
    process.env.SHUVIX_DEFAULT_EXECD_PSK = secretPsk
    process.env.SHUVIX_DEFAULT_EXECD_TOKEN = secretToken
    process.env.SHUVIX_DEFAULT_EXECD_ISOLATED = '1'
    process.env.SHUVIX_WORKSPACE_DIR = '/workspace/'
    process.env.SHUVIX_DEFAULT_EXECD_TEMP_DIR = '/tmp/execd-tmp/'

    const listed = store.list()
    expect(listed).toHaveLength(1)

    const hostEnv = store.get(HOST_ENVIRONMENT_ID)
    expect(hostEnv).toBeDefined()
    expect(listed[0]).toStrictEqual(hostEnv)
    expect(hostEnv).toMatchObject({
      id: HOST_ENVIRONMENT_ID,
      kind: 'remote',
      builtin: true,
      isolated: true,
      remoteConfig: {
        endpoint: 'tcp://shuvix-runner:7767',
        authMode: 'psk',
        isolated: true,
        workspaceRoot: '/workspace',
        tempDir: '/tmp/execd-tmp'
      }
    })

    // 脱敏校验：绝不泄露 pskHex / authToken 键或明文值
    const serialized = JSON.stringify(hostEnv)
    expect(serialized).not.toContain('pskHex')
    expect(serialized).not.toContain('authToken')
    expect(serialized).not.toContain(secretPsk)
    expect(serialized).not.toContain(secretToken)

    // 已存在的 unkernel 既不出现在 list()，get(id) 也返回 undefined
    expect(store.get(existing.id)).toBeUndefined()

    // create({ kind: 'unkernel' }) 抛错
    expect(() => store.create({ name: 'Blocked VM', kind: 'unkernel' })).toThrow(
      /external default shuvix-execd is active/i
    )
  })
})
