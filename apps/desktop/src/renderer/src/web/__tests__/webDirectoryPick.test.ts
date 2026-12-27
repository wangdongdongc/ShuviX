/**
 * `web/webDirectoryPick.ts`（WDP-STORE-01）—— 目录选择挂起请求仓库的选项形态、快照引用稳定性、并发重入与旧 id 静默忽略契约。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  currentDirectoryPick,
  requestDirectoryPick,
  settleDirectoryPick,
  subscribeDirectoryPick
} from '../webDirectoryPick'

afterEach(() => {
  const pending = currentDirectoryPick()
  if (pending) settleDirectoryPick(pending.id, null)
})

describe('WDP-STORE-01 webDirectoryPick 仓库选项与状态契约', () => {
  it('WDP-STORE-01 支持字符串起点、选项对象、空 startPath 省略及无参 / 空对象', async () => {
    expect(currentDirectoryPick()).toBeNull()

    // 1. 字符串起点 -> { id, startPath: '/start' }（无 mode 键）
    const p1 = requestDirectoryPick('/start')
    const r1 = currentDirectoryPick()
    expect(r1).toStrictEqual({ id: r1!.id, startPath: '/start' })
    expect('mode' in r1!).toBe(false)
    settleDirectoryPick(r1!.id, '/start/chosen')
    await expect(p1).resolves.toBe('/start/chosen')
    expect(currentDirectoryPick()).toBeNull()

    // 2. 选项对象 { mode: 'fixed-root' } -> { id, mode: 'fixed-root' }（无 startPath 键）
    const p2 = requestDirectoryPick({ mode: 'fixed-root' })
    const r2 = currentDirectoryPick()
    expect(r2).toStrictEqual({ id: r2!.id, mode: 'fixed-root' })
    expect('startPath' in r2!).toBe(false)
    settleDirectoryPick(r2!.id, null)
    await expect(p2).resolves.toBeNull()

    // 3. { startPath: '', mode: 'fixed-root' } 不写入空 startPath
    const p3 = requestDirectoryPick({ startPath: '', mode: 'fixed-root' })
    const r3 = currentDirectoryPick()
    expect(r3).toStrictEqual({ id: r3!.id, mode: 'fixed-root' })
    expect('startPath' in r3!).toBe(false)
    settleDirectoryPick(r3!.id, null)
    await expect(p3).resolves.toBeNull()

    // 4. 无参 / {} 仅含 id
    const p4 = requestDirectoryPick()
    const r4 = currentDirectoryPick()
    expect(r4).toStrictEqual({ id: r4!.id })
    expect(Object.keys(r4!)).toStrictEqual(['id'])
    settleDirectoryPick(r4!.id, null)
    await expect(p4).resolves.toBeNull()

    const p5 = requestDirectoryPick({})
    const r5 = currentDirectoryPick()
    expect(r5).toStrictEqual({ id: r5!.id })
    expect(Object.keys(r5!)).toStrictEqual(['id'])
    settleDirectoryPick(r5!.id, null)
    await expect(p5).resolves.toBeNull()
  })

  it('WDP-STORE-01 currentDirectoryPick 引用稳定；并发重入前一次 resolve null；旧 id settle 静默忽略', async () => {
    const listener = vi.fn()
    const unsub = subscribeDirectoryPick(listener)

    try {
      const first = requestDirectoryPick('/one')
      const snap1a = currentDirectoryPick()
      const snap1b = currentDirectoryPick()
      expect(snap1a).not.toBeNull()
      // useSyncExternalStore 要求同一次挂起请求的快照引用稳定
      expect(snap1a).toBe(snap1b)

      // 并发重入：前一次立刻 resolve null，快照切到新请求
      const second = requestDirectoryPick({ mode: 'fixed-root' })
      await expect(first).resolves.toBeNull()
      const snap2a = currentDirectoryPick()
      const snap2b = currentDirectoryPick()
      expect(snap2a).not.toBeNull()
      expect(snap2a).toBe(snap2b)
      expect(snap2a!.id).toBeGreaterThan(snap1a!.id)
      expect(snap2a).toStrictEqual({ id: snap2a!.id, mode: 'fixed-root' })

      // 用旧 id 调 settleDirectoryPick 静默忽略，不影响当前挂起请求
      const callsBeforeStale = listener.mock.calls.length
      settleDirectoryPick(snap1a!.id, '/stale/path')
      expect(currentDirectoryPick()).toBe(snap2a)
      expect(listener).toHaveBeenCalledTimes(callsBeforeStale)

      // 结算当前请求
      settleDirectoryPick(snap2a!.id, '/documents/Projects/demo')
      await expect(second).resolves.toBe('/documents/Projects/demo')
      expect(currentDirectoryPick()).toBeNull()
    } finally {
      unsub()
    }
  })
})
