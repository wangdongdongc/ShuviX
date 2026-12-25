/**
 * 运行环境配置存储（RuntimeEnvStore）与遗留 `mountMode: 'none'` 归一化单测（RT-01..RT-03）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type UnikernelMountMode
} from '@shuvix/chat-protocol/runtimeEnvironment'

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { RuntimeEnvStore } from '../index'

let rootDir: string
let store: RuntimeEnvStore

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'shuvix-runtime-env-store-'))
  store = new RuntimeEnvStore(() => rootDir)
})

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true })
})

function writeRawEnv(dirName: string, content: string): void {
  const dir = join(rootDir, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'env.json'), content, 'utf8')
}

describe('RuntimeEnvStore（RT-01..RT-03）', () => {
  it('RT-01 DEFAULT_UNIKERNEL_CONFIG.mountMode 默认为 rw', () => {
    expect(DEFAULT_UNIKERNEL_CONFIG.mountMode).toBe('rw')
  })

  it('RT-02 历史 mountMode=none / 未知值归一化为 rw；ro/rw 保留；create/update 强传 none 也落盘为 rw', () => {
    // 1. 磁盘已有遗留 "mountMode": "none" 与未知值 -> 读取归一化为 'rw'
    writeRawEnv(
      'uk-legacy-none',
      JSON.stringify({
        id: 'uk-legacy-none',
        name: 'Legacy None',
        kind: 'unikernel',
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
        kind: 'unikernel',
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
        kind: 'unikernel',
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
      kind: 'unikernel',
      config: { mountMode: 'none' as unknown as UnikernelMountMode }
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
      config: { mountMode: 'none' as unknown as UnikernelMountMode }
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
    expect(() => store.create({ name: '   ', kind: 'unikernel' })).toThrow(/cannot be empty/i)
    expect(() => store.create({ name: 'x'.repeat(81), kind: 'unikernel' })).toThrow(/too long/i)
    expect(() =>
      store.create({ name: 'Bad Kind', kind: 'docker' as unknown as 'unikernel' })
    ).toThrow(/Unsupported runtime environment kind/i)

    // 内存 [128, 8192] 与磁盘 [256, 65536] 范围裁剪
    const clampedLow = store.create({
      name: 'Low Clamped',
      kind: 'unikernel',
      config: { memoryMiB: 16, diskSizeMiB: 32, networkMode: 'none' }
    })
    expect(clampedLow.config?.memoryMiB).toBe(128)
    expect(clampedLow.config?.diskSizeMiB).toBe(256)
    expect(clampedLow.config?.networkMode).toBe('none')

    const clampedHigh = store.create({
      name: 'High Clamped',
      kind: 'unikernel',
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
        kind: 'unikernel',
        builtin: false,
        config: DEFAULT_UNIKERNEL_CONFIG,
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
        kind: 'unikernel',
        builtin: false,
        config: DEFAULT_UNIKERNEL_CONFIG,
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
})
