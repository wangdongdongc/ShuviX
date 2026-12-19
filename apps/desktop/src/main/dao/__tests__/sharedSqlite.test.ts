import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BetterSqliteExecutor, GatedSqliteDatabase } from '../sharedSqlite'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error('Expected promise to reject')
    },
    (error: unknown) => error
  )
}

function invokeExecutor(
  executor: SqliteExecutor,
  method: 'exec' | 'run' | 'runCounted' | 'get' | 'all'
): Promise<unknown> {
  switch (method) {
    case 'exec':
      return executor.exec('SELECT 1')
    case 'run':
      return executor.run("INSERT INTO items VALUES ('stale exec')")
    case 'runCounted':
      return executor.runCounted("INSERT INTO items VALUES ('stale runCounted')")
    case 'get':
      return executor.get('SELECT 1 AS value')
    case 'all':
      return executor.all('SELECT 1 AS value')
  }
}

let root: string
let file: string
let raw: Database.Database | undefined
let competitor: Database.Database | undefined
let adapter: BetterSqliteExecutor | undefined

function openAdapter(): BetterSqliteExecutor {
  raw = new Database(file)
  raw.pragma('journal_mode = WAL')
  raw.pragma('busy_timeout = 0')
  raw.exec('CREATE TABLE items (value TEXT)')
  adapter = new BetterSqliteExecutor(raw)
  return adapter
}

function values(): string[] {
  return (
    raw!.prepare('SELECT value FROM items ORDER BY rowid').all() as Array<{ value: string }>
  ).map((row) => row.value)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shuvix-shared-sqlite-'))
  file = join(root, 'shared.sqlite')
})

afterEach(async () => {
  if (adapter) await adapter.close().catch(() => undefined)
  if (raw?.open) raw.close()
  if (competitor?.open) competitor.close()
  adapter = undefined
  raw = undefined
  competitor = undefined
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe('BetterSqliteExecutor · 真实 SQLite transaction FIFO 与锁', () => {
  it('BS-1 deferred callback 持锁并挡住普通操作/第二个事务；释放后严格 FIFO', async () => {
    const db = openAdapter()
    const entered = deferred<void>()
    const release = deferred<void>()
    const events: string[] = []

    const first = db.transaction(async (tx) => {
      events.push('first:start')
      await tx.run('INSERT INTO items VALUES (?)', 'first')
      entered.resolve()
      await release.promise
      events.push('first:end')
      return 'first result'
    })
    await entered.promise
    const ordinary = db.run('INSERT INTO items VALUES (?)', 'ordinary').then(() => {
      events.push('ordinary')
    })
    const second = db.transaction(async (tx) => {
      events.push('second')
      await tx.run('INSERT INTO items VALUES (?)', 'second')
      return 'second result'
    })
    await flushMicrotasks()

    expect(events).toEqual(['first:start'])
    expect(values()).toEqual(['first'])

    release.resolve()
    await expect(first).resolves.toBe('first result')
    await ordinary
    await expect(second).resolves.toBe('second result')
    expect(events).toEqual(['first:start', 'first:end', 'ordinary', 'second'])
    expect(values()).toEqual(['first', 'ordinary', 'second'])
  })

  it.each(['sync throw', 'async reject'] as const)(
    'BS-2 callback %s 回滚真实写入，同一错误传播且后续队列恢复',
    async (kind) => {
      const db = openAdapter()
      const failure = new Error(kind)

      const transaction =
        kind === 'sync throw'
          ? db.transaction((tx) => {
              void tx.run('INSERT INTO items VALUES (?)', 'must roll back')
              throw failure
            })
          : db.transaction(async (tx) => {
              await tx.run('INSERT INTO items VALUES (?)', 'must roll back')
              throw failure
            })

      await expect(transaction).rejects.toBe(failure)
      expect(values()).toEqual([])
      await db.run('INSERT INTO items VALUES (?)', 'after rollback')
      expect(values()).toEqual(['after rollback'])
    }
  )

  it('BS-3 独立连接在 BEGIN IMMEDIATE 后 busy；COMMIT/ROLLBACK 后锁都恢复', async () => {
    const db = openAdapter()
    competitor = new Database(file)
    competitor.pragma('busy_timeout = 0')
    const entered = deferred<void>()
    const release = deferred<void>()

    const transaction = db.transaction(async (tx) => {
      await tx.run('INSERT INTO items VALUES (?)', 'committed')
      entered.resolve()
      await release.promise
    })
    await entered.promise
    expect(() => competitor!.prepare('INSERT INTO items VALUES (?)').run('blocked')).toThrow(
      /locked|busy/i
    )

    release.resolve()
    await transaction
    expect(() =>
      competitor!.prepare('INSERT INTO items VALUES (?)').run('after commit')
    ).not.toThrow()

    const failure = new Error('rollback now')
    await expect(
      db.transaction(async (tx) => {
        await tx.run('INSERT INTO items VALUES (?)', 'must roll back')
        throw failure
      })
    ).rejects.toBe(failure)
    expect(() =>
      competitor!.prepare('INSERT INTO items VALUES (?)').run('after rollback')
    ).not.toThrow()
    expect(values()).toEqual(['committed', 'after commit', 'after rollback'])
  })

  it('BS-4 COMMIT 失败尝试真实 ROLLBACK；ROLLBACK 成功保留原错误且队列恢复', async () => {
    const db = openAdapter()
    const failure = new Error('injected COMMIT failure')
    const originalExec = raw!.exec.bind(raw)
    const exec = vi.spyOn(raw!, 'exec').mockImplementation((sql: string) => {
      if (sql === 'COMMIT') throw failure
      return originalExec(sql)
    })

    await expect(
      db.transaction(async (tx) => {
        await tx.run('INSERT INTO items VALUES (?)', 'must roll back')
      })
    ).rejects.toBe(failure)

    expect(exec.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'])
    expect(values()).toEqual([])
    exec.mockRestore()
    await db.run('INSERT INTO items VALUES (?)', 'after commit failure')
    expect(values()).toEqual(['after commit failure'])
  })

  it.each(['callback', 'COMMIT'] as const)(
    'BS-5 %s 与 ROLLBACK 同时失败返回 AggregateError，并保留两个原始错误',
    async (origin) => {
      const db = openAdapter()
      const original = new Error(`${origin} failed`)
      const rollback = new Error('ROLLBACK failed')
      const originalExec = raw!.exec.bind(raw)
      const exec = vi.spyOn(raw!, 'exec').mockImplementation((sql: string) => {
        if (sql === 'ROLLBACK') throw rollback
        if (origin === 'COMMIT' && sql === 'COMMIT') throw original
        return originalExec(sql)
      })

      const transaction = db.transaction(async (tx) => {
        await tx.run('INSERT INTO items VALUES (?)', 'uncommitted')
        if (origin === 'callback') throw original
      })
      const rejection = await rejectionOf(transaction)

      expect(rejection).toBeInstanceOf(AggregateError)
      expect((rejection as AggregateError).errors).toEqual([original, rollback])
      expect(exec.mock.calls.map(([sql]) => sql)).toEqual(
        origin === 'COMMIT'
          ? ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']
          : ['BEGIN IMMEDIATE', 'ROLLBACK']
      )
    }
  )
})

describe('BetterSqliteExecutor · tx 生命周期与 close 排水', () => {
  it('BS-6 tx 结算后五个方法全部拒绝，不再触达 SQLite', async () => {
    const db = openAdapter()
    let handle!: SqliteExecutor
    await db.transaction(async (tx) => {
      handle = tx
      await tx.run('INSERT INTO items VALUES (?)', 'committed')
    })
    const exec = vi.spyOn(raw!, 'exec')
    const prepare = vi.spyOn(raw!, 'prepare')
    exec.mockClear()
    prepare.mockClear()

    for (const method of ['exec', 'run', 'runCounted', 'get', 'all'] as const) {
      await expect(invokeExecutor(handle, method)).rejects.toThrow(
        'SQLite transaction handle is no longer active'
      )
    }
    expect(exec).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(values()).toEqual(['committed'])
  })

  it('BS-7 close 等事务排水，并发/重复 close 幂等；关闭后所有工作拒绝', async () => {
    const db = openAdapter()
    const entered = deferred<void>()
    const release = deferred<void>()
    const close = vi.spyOn(raw!, 'close')

    const transaction = db.transaction(async (tx) => {
      await tx.run('INSERT INTO items VALUES (?)', 'before close')
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const closes = [db.close(), db.close(), db.close()]
    await flushMicrotasks()
    expect(close).not.toHaveBeenCalled()
    expect(raw!.open).toBe(true)

    release.resolve()
    await transaction
    await Promise.all(closes)
    await db.close()

    expect(close).toHaveBeenCalledTimes(1)
    expect(raw!.open).toBe(false)
    for (const method of ['exec', 'run', 'runCounted', 'get', 'all'] as const) {
      await expect(invokeExecutor(db, method)).rejects.toThrow('SQLite database is closed')
    }
    await expect(db.transaction(async () => undefined)).rejects.toThrow('SQLite database is closed')
  })

  it('BS-8 两个 adapter 共享同一 raw DB 的 FIFO：A 回滚后 B 的普通写才开始', async () => {
    const a = openAdapter()
    const b = new BetterSqliteExecutor(raw!)
    const entered = deferred<void>()
    const release = deferred<void>()
    const failure = new Error('A rolls back')
    const events: string[] = []

    const first = a.transaction(async (tx) => {
      events.push('A:start')
      await tx.run('INSERT INTO items VALUES (?)', 'from A')
      entered.resolve()
      await release.promise
      throw failure
    })
    await entered.promise
    const second = b.run('INSERT INTO items VALUES (?)', 'from B').then(() => {
      events.push('B:write')
    })
    await flushMicrotasks()

    expect(events).toEqual(['A:start'])
    expect(values()).toEqual(['from A'])

    const firstRejection = expect(first).rejects.toBe(failure)
    release.resolve()
    await firstRejection
    await expect(second).resolves.toBeUndefined()

    expect(events).toEqual(['A:start', 'B:write'])
    expect(values()).toEqual(['from B'])
  })

  it('BS-9 A close 后同 raw DB 的 B 六种工作全部拒绝；重复 close 只关 raw 一次', async () => {
    const a = openAdapter()
    const b = new BetterSqliteExecutor(raw!)
    const close = vi.spyOn(raw!, 'close')

    await a.close()

    expect(raw!.open).toBe(false)
    for (const method of ['exec', 'run', 'runCounted', 'get', 'all'] as const) {
      await expect(invokeExecutor(b, method)).rejects.toThrow('SQLite database is closed')
    }
    await expect(b.transaction(async () => undefined)).rejects.toThrow('SQLite database is closed')
    await expect(b.close()).resolves.toBeUndefined()
    await expect(a.close()).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('GatedSqliteDatabase · close 不受业务门禁限制', () => {
  it.each(['pending', 'failure'] as const)(
    'GS-1 %s 状态 close 直接放行且不调用 assertReady',
    async (state) => {
      const db = openAdapter()
      const failure = new Error(`${state} gate must not run during cleanup`)
      const assertReady = vi.fn(() => {
        throw failure
      })
      const gated = new GatedSqliteDatabase(db, assertReady)

      await expect(gated.close()).resolves.toBeUndefined()

      expect(assertReady).not.toHaveBeenCalled()
      expect(raw!.open).toBe(false)
    }
  )

  it('GS-2 底层 close 原样传播错误，门禁不吞错也不改写成 not ready', async () => {
    const db = openAdapter()
    const failure = new Error('raw close failed')
    const close = vi.spyOn(db, 'close').mockRejectedValueOnce(failure)
    const assertReady = vi.fn(() => {
      throw new Error('business is pending')
    })
    const gated = new GatedSqliteDatabase(db, assertReady)

    await expect(gated.close()).rejects.toBe(failure)

    expect(assertReady).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
    close.mockRestore()
  })
})
