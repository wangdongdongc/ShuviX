import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { deferred, NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const mocks = vi.hoisted(() => ({
  native: true,
  rpc: {
    open: vi.fn(),
    close: vi.fn(),
    exec: vi.fn(),
    run: vi.fn(),
    query: vi.fn(),
    exists: vi.fn(),
    delete: vi.fn(),
    reset: vi.fn()
  }
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
}))

import {
  IosSqliteDatabase,
  deleteIosSqliteDatabase,
  iosSqliteDatabaseExists,
  openIosSqliteDatabase,
  resetIosSqliteConnections
} from '../iosSqlite'

function installNodeBackend(harness: NodeSqliteRpcHarness): void {
  mocks.rpc.open.mockImplementation((options) => harness.open(options))
  mocks.rpc.close.mockImplementation((options) => harness.close(options))
  mocks.rpc.exec.mockImplementation((options) => harness.exec(options))
  mocks.rpc.run.mockImplementation((options) => harness.run(options))
  mocks.rpc.query.mockImplementation((options) => harness.query(options))
  mocks.rpc.exists.mockImplementation((options) => harness.exists(options))
  mocks.rpc.delete.mockImplementation((options) => harness.delete(options))
}

async function openDatabase(
  path = 'driver.sqlite',
  options: { foreignKeys?: boolean } = {}
): Promise<IosSqliteDatabase> {
  return await openIosSqliteDatabase(path, options)
}

function invokeExecutor(
  executor: SqliteExecutor,
  method: 'exec' | 'run' | 'runCounted' | 'get' | 'all'
): Promise<unknown> {
  switch (method) {
    case 'exec':
      return executor.exec('SELECT 1')
    case 'run':
      return executor.run('SELECT ?', 1)
    case 'runCounted':
      return executor.runCounted('SELECT ?', 1)
    case 'get':
      return executor.get('SELECT ?', 1)
    case 'all':
      return executor.all('SELECT ?', 1)
  }
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error('Expected promise to reject')
    },
    (error: unknown) => error
  )
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  mocks.native = true
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  mocks.rpc.open.mockResolvedValue({ connectionId: 'connection-1' })
  mocks.rpc.close.mockResolvedValue(undefined)
  mocks.rpc.exec.mockResolvedValue(undefined)
  mocks.rpc.run.mockResolvedValue({ changes: 1 })
  mocks.rpc.query.mockResolvedValue({ rows: [] })
  mocks.rpc.exists.mockResolvedValue({ exists: false })
  mocks.rpc.delete.mockResolvedValue(undefined)
  mocks.rpc.reset.mockResolvedValue(undefined)
})

describe('IosSqliteDatabase · RPC 与值编码', () => {
  it('P0-05 非原生平台的 open/exists/delete 全部拒绝，且不会触达 RPC', async () => {
    mocks.native = false

    await expect(openDatabase()).rejects.toThrow('available only in the native iOS host')
    await expect(iosSqliteDatabaseExists('sessions/a.sqlite')).rejects.toThrow(
      'available only in the native iOS host'
    )
    await expect(deleteIosSqliteDatabase('sessions/a.sqlite')).rejects.toThrow(
      'available only in the native iOS host'
    )
    await expect(resetIosSqliteConnections()).resolves.toBeUndefined()

    for (const method of Object.values(mocks.rpc)) expect(method).not.toHaveBeenCalled()
  })

  it('P0-05b 原生 reset 委托 ShuviXSqlite.reset，拒绝原样传播', async () => {
    await expect(resetIosSqliteConnections()).resolves.toBeUndefined()
    expect(mocks.rpc.reset).toHaveBeenCalledTimes(1)
    expect(mocks.rpc.reset).toHaveBeenCalledWith()

    const failure = new Error('native reset failed')
    mocks.rpc.reset.mockRejectedValueOnce(failure)
    await expect(resetIosSqliteConnections()).rejects.toBe(failure)
  })

  it('P0-06 五个 executor 方法全异步，透传 SQL/位置参数并返回契约形状', async () => {
    const db = await openDatabase()
    expect(mocks.rpc.open).toHaveBeenCalledWith({
      path: 'driver.sqlite',
      foreignKeys: true
    })
    const exec = db.exec('CREATE TABLE items (id INTEGER)')
    expect(exec).toBeInstanceOf(Promise)
    expect(mocks.rpc.exec).not.toHaveBeenCalled()
    await expect(exec).resolves.toBeUndefined()
    expect(mocks.rpc.exec).toHaveBeenCalledWith({
      connectionId: 'connection-1',
      sql: 'CREATE TABLE items (id INTEGER)'
    })

    await expect(db.run('INSERT INTO items VALUES (?, ?)', null, '文本')).resolves.toBeUndefined()
    expect(mocks.rpc.run).toHaveBeenLastCalledWith({
      connectionId: 'connection-1',
      sql: 'INSERT INTO items VALUES (?, ?)',
      values: [null, '文本']
    })

    mocks.rpc.run.mockResolvedValueOnce({ changes: 2 })
    await expect(db.runCounted('UPDATE items SET id = ?', 7)).resolves.toBe(2)
    expect(mocks.rpc.run).toHaveBeenLastCalledWith({
      connectionId: 'connection-1',
      sql: 'UPDATE items SET id = ?',
      values: [{ $shuvixInt: '7' }]
    })

    mocks.rpc.query
      .mockResolvedValueOnce({ rows: [{ id: { $shuvixInt: '3' }, name: '三' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 1 }, { id: 2 }] })
    await expect(db.get('SELECT * FROM items WHERE id = ?', 3)).resolves.toEqual({
      id: 3,
      name: '三'
    })
    await expect(db.get('SELECT * FROM items WHERE id = ?', 99)).resolves.toBeUndefined()
    await expect(db.all('SELECT * FROM items')).resolves.toEqual([{ id: 1 }, { id: 2 }])
    expect(mocks.rpc.query.mock.calls[0][0]).toEqual({
      connectionId: 'connection-1',
      sql: 'SELECT * FROM items WHERE id = ?',
      values: [{ $shuvixInt: '3' }]
    })
  })

  it('P0-06b foreignKeys 显式 false 透传；真实会话库默认开启外键', async () => {
    await openDatabase('foreign-keys-off.sqlite', { foreignKeys: false })
    expect(mocks.rpc.open).toHaveBeenCalledWith({
      path: 'foreign-keys-off.sqlite',
      foreignKeys: false
    })

    const harness = await NodeSqliteRpcHarness.create()
    installNodeBackend(harness)
    try {
      const db = await openDatabase('foreign-keys-default.sqlite')
      await expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')).resolves.toEqual({
        foreign_keys: 1
      })
      await db.close()
    } finally {
      await harness.dispose()
    }
  })

  it.each(['exec', 'run', 'runCounted', 'get', 'all'] as const)(
    'P0-06 原生 %s 同步 throw 也变成同一错误的 Promise rejection',
    async (method) => {
      const db = await openDatabase()
      const failure = new Error(`native sync ${method}`)
      const rpcMethod =
        method === 'exec' || method.startsWith('run')
          ? method === 'exec'
            ? 'exec'
            : 'run'
          : 'query'
      mocks.rpc[rpcMethod].mockImplementation(() => {
        throw failure
      })

      const pending = invokeExecutor(db, method)
      expect(pending).toBeInstanceOf(Promise)
      await expect(pending).rejects.toBe(failure)
    }
  )

  it('P1 SqliteValue 保真：null、安全整数、任意 bigint、Unicode/NUL 文本、浮点数与 blob', async () => {
    const db = await openDatabase()
    const text = '零\0一 😀 é'
    const bytes = Uint8Array.from([0, 1, 2, 127, 128, 255])
    const huge = (1n << 80n) + 123n

    await db.run(
      'INSERT INTO values_table VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      null,
      Number.MAX_SAFE_INTEGER,
      1n,
      huge,
      text,
      bytes,
      1.25,
      -0
    )
    expect(mocks.rpc.run).toHaveBeenCalledWith({
      connectionId: 'connection-1',
      sql: 'INSERT INTO values_table VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      values: [
        null,
        { $shuvixInt: String(Number.MAX_SAFE_INTEGER) },
        { $shuvixBigInt: '1' },
        { $shuvixBigInt: huge.toString() },
        text,
        { $shuvixBlob: Buffer.from(bytes).toString('base64') },
        1.25,
        { $shuvixInt: '0' }
      ]
    })

    mocks.rpc.query.mockResolvedValueOnce({
      rows: [
        {
          nil: null,
          safe: { $shuvixInt: String(Number.MIN_SAFE_INTEGER) },
          big: { $shuvixBigInt: huge.toString() },
          safeBig: { $shuvixBigInt: '7' },
          float: 1.25,
          text,
          blob: { $shuvixBlob: Buffer.from(bytes).toString('base64') }
        }
      ]
    })
    const row = await db.get('SELECT * FROM values_table')
    expect(row).toEqual({
      nil: null,
      safe: Number.MIN_SAFE_INTEGER,
      big: huge,
      safeBig: 7n,
      float: 1.25,
      text,
      blob: bytes
    })
    expect(row).toHaveProperty('text', text)
    expect((row as { blob: Uint8Array }).blob).toBeInstanceOf(Uint8Array)
  })

  it('P1 非有限绑定数与不安全的 $shuvixInt 输出拒绝，不把损坏值交给调用方', async () => {
    const db = await openDatabase()
    await expect(db.run('SELECT ?', Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError)
    expect(mocks.rpc.run).not.toHaveBeenCalled()

    mocks.rpc.query.mockResolvedValueOnce({
      rows: [{ id: { $shuvixInt: String(Number.MAX_SAFE_INTEGER + 1) } }]
    })
    await expect(db.get('SELECT broken_integer')).rejects.toThrow(RangeError)
  })
})

describe('IosSqliteDatabase · transaction FIFO 与句柄生命周期', () => {
  it('P0-07 BEGIN IMMEDIATE → tx SQL → COMMIT；COMMIT 未结算时外层调用仍 pending', async () => {
    const db = await openDatabase()
    const commitStarted = deferred<void>()
    const releaseCommit = deferred<void>()
    mocks.rpc.exec.mockImplementation(async ({ sql }: { sql: string }) => {
      if (sql === 'COMMIT') {
        commitStarted.resolve()
        await releaseCommit.promise
      }
    })
    let settled = false
    const transaction = db.transaction(async (tx) => {
      await tx.run('INSERT INTO items VALUES (?)', 1)
      return 'committed'
    })
    void transaction.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )

    await commitStarted.promise
    const following = db.run('INSERT INTO items VALUES (?)', 2)
    await flushMicrotasks()
    expect(mocks.rpc.run).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)
    expect(mocks.rpc.exec.mock.calls.map(([options]) => options.sql)).toEqual([
      'BEGIN IMMEDIATE',
      'COMMIT'
    ])

    releaseCommit.resolve()
    await expect(transaction).resolves.toBe('committed')
    await following
    expect(mocks.rpc.run.mock.calls.map(([options]) => options.sql)).toEqual([
      'INSERT INTO items VALUES (?)',
      'INSERT INTO items VALUES (?)'
    ])
    expect(mocks.rpc.run.mock.calls[0][0].values).toEqual([{ $shuvixInt: '1' }])
    expect(mocks.rpc.run.mock.calls[1][0].values).toEqual([{ $shuvixInt: '2' }])
  })

  it('P0-08 callback 同步 throw 以同一错误拒绝并 ROLLBACK，后续操作恢复', async () => {
    const harness = await NodeSqliteRpcHarness.create()
    installNodeBackend(harness)
    try {
      const db = await openDatabase('sync-throw.sqlite')
      await db.exec('CREATE TABLE items (value TEXT)')
      const failure = new Error('synchronous callback failure')

      await expect(
        db.transaction(() => {
          throw failure
        })
      ).rejects.toBe(failure)

      await db.run('INSERT INTO items VALUES (?)', 'after rollback')
      expect(await db.all('SELECT value FROM items')).toEqual([{ value: 'after rollback' }])
      expect(mocks.rpc.exec.mock.calls.map(([options]) => options.sql).slice(-2)).toEqual([
        'BEGIN IMMEDIATE',
        'ROLLBACK'
      ])
      await db.close()
    } finally {
      await harness.dispose()
    }
  })

  it('P0-08 callback 异步 reject 以同一错误拒绝，真实 SQLite 写入回滚且队列恢复', async () => {
    const harness = await NodeSqliteRpcHarness.create()
    installNodeBackend(harness)
    try {
      const db = await openDatabase('async-reject.sqlite')
      await db.exec('CREATE TABLE items (value TEXT)')
      const failure = new Error('asynchronous callback failure')

      await expect(
        db.transaction(async (tx) => {
          await tx.run('INSERT INTO items VALUES (?)', 'must roll back')
          throw failure
        })
      ).rejects.toBe(failure)

      expect(await db.all('SELECT value FROM items')).toEqual([])
      await db.run('INSERT INTO items VALUES (?)', 'next operation')
      expect(await db.all('SELECT value FROM items')).toEqual([{ value: 'next operation' }])
      await db.close()
    } finally {
      await harness.dispose()
    }
  })

  it('P0-09 deferred 事务挡住普通操作和第二个事务；释放后 FIFO，失败不毒化队列', async () => {
    const db = await openDatabase()
    const firstEntered = deferred<void>()
    const releaseFirst = deferred<void>()
    const failure = new Error('first transaction fails')
    const events: string[] = []
    mocks.rpc.exec.mockImplementation(async ({ sql }: { sql: string }) => {
      events.push(`exec:${sql}`)
    })
    mocks.rpc.run.mockImplementation(async ({ sql }: { sql: string }) => {
      events.push(`run:${sql}`)
      return { changes: 1 }
    })

    const first = db.transaction(async (tx) => {
      await tx.run('first')
      firstEntered.resolve()
      await releaseFirst.promise
      throw failure
    })
    await firstEntered.promise
    const ordinary = db.run('ordinary')
    const second = db.transaction(async (tx) => {
      await tx.run('second')
      return 'second committed'
    })
    await flushMicrotasks()
    expect(events).toEqual(['exec:BEGIN IMMEDIATE', 'run:first'])

    const firstRejected = expect(first).rejects.toBe(failure)
    releaseFirst.resolve()
    await firstRejected
    await ordinary
    await expect(second).resolves.toBe('second committed')
    expect(events).toEqual([
      'exec:BEGIN IMMEDIATE',
      'run:first',
      'exec:ROLLBACK',
      'run:ordinary',
      'exec:BEGIN IMMEDIATE',
      'run:second',
      'exec:COMMIT'
    ])
  })

  it('P0-10 tx 结算后五个方法都拒绝且零原生调用', async () => {
    const db = await openDatabase()
    let handle!: SqliteExecutor
    await db.transaction(async (tx) => {
      handle = tx
    })
    mocks.rpc.exec.mockClear()
    mocks.rpc.run.mockClear()
    mocks.rpc.query.mockClear()

    for (const method of ['exec', 'run', 'runCounted', 'get', 'all'] as const) {
      await expect(invokeExecutor(handle, method)).rejects.toThrow(
        'SQLite transaction handle is no longer active'
      )
    }
    expect(mocks.rpc.exec).not.toHaveBeenCalled()
    expect(mocks.rpc.run).not.toHaveBeenCalled()
    expect(mocks.rpc.query).not.toHaveBeenCalled()
  })

  it('P0-10 callback 已返回但 COMMIT 被阻塞时，detached tx 五个方法也不能执行', async () => {
    const db = await openDatabase()
    const commitStarted = deferred<void>()
    const releaseCommit = deferred<void>()
    mocks.rpc.exec.mockImplementation(async ({ sql }: { sql: string }) => {
      if (sql === 'COMMIT') {
        commitStarted.resolve()
        await releaseCommit.promise
      }
    })
    let handle!: SqliteExecutor
    const transaction = db.transaction(async (tx) => {
      handle = tx
      return 'result'
    })
    await commitStarted.promise
    mocks.rpc.exec.mockClear()
    mocks.rpc.run.mockClear()
    mocks.rpc.query.mockClear()

    for (const method of ['exec', 'run', 'runCounted', 'get', 'all'] as const) {
      await expect(invokeExecutor(handle, method)).rejects.toThrow('no longer active')
    }
    expect(mocks.rpc.exec).not.toHaveBeenCalled()
    expect(mocks.rpc.run).not.toHaveBeenCalled()
    expect(mocks.rpc.query).not.toHaveBeenCalled()

    releaseCommit.resolve()
    await expect(transaction).resolves.toBe('result')
  })

  it('P1 BEGIN 失败原样传播且不尝试 ROLLBACK', async () => {
    const db = await openDatabase()
    const failure = new Error('BEGIN failed')
    mocks.rpc.exec.mockImplementation(async ({ sql }: { sql: string }) => {
      if (sql === 'BEGIN IMMEDIATE') throw failure
    })

    await expect(db.transaction(async () => 'unreachable')).rejects.toBe(failure)
    expect(mocks.rpc.exec.mock.calls.map(([options]) => options.sql)).toEqual(['BEGIN IMMEDIATE'])
  })

  it('P1 COMMIT 失败尝试 ROLLBACK；ROLLBACK 成功时保留 COMMIT 错误对象', async () => {
    const db = await openDatabase()
    const failure = new Error('COMMIT failed')
    mocks.rpc.exec.mockImplementation(async ({ sql }: { sql: string }) => {
      if (sql === 'COMMIT') throw failure
    })

    await expect(db.transaction(async () => 'unreachable')).rejects.toBe(failure)
    expect(mocks.rpc.exec.mock.calls.map(([options]) => options.sql)).toEqual([
      'BEGIN IMMEDIATE',
      'COMMIT',
      'ROLLBACK'
    ])
  })

  it.each(['callback', 'COMMIT'] as const)(
    'P1 %s 与 ROLLBACK 同时失败时返回 AggregateError，保留两个原始错误',
    async (origin) => {
      const db = await openDatabase()
      const original = new Error(`${origin} failed`)
      const rollback = new Error('ROLLBACK failed')
      mocks.rpc.exec.mockImplementation(async ({ sql }: { sql: string }) => {
        if (sql === 'ROLLBACK') throw rollback
        if (origin === 'COMMIT' && sql === 'COMMIT') throw original
      })

      const transaction = db.transaction(async () => {
        if (origin === 'callback') throw original
        return 'unreachable'
      })
      const rejection = await rejectionOf(transaction)
      expect(rejection).toBeInstanceOf(AggregateError)
      expect((rejection as AggregateError).errors).toEqual([original, rollback])
      expect(mocks.rpc.exec.mock.calls.map(([options]) => options.sql)).toEqual(
        origin === 'COMMIT'
          ? ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK']
          : ['BEGIN IMMEDIATE', 'ROLLBACK']
      )
    }
  )
})

describe('IosSqliteDatabase · close 排水与关闭后契约', () => {
  it('P0-11 close 等普通操作和事务排水；并发/重复 close 只关闭原生一次', async () => {
    const db = await openDatabase()
    const firstStarted = deferred<void>()
    const releaseFirst = deferred<void>()
    const events: string[] = []
    mocks.rpc.run.mockImplementation(async ({ sql }: { sql: string }) => {
      events.push(`run:${sql}`)
      if (sql === 'first') {
        firstStarted.resolve()
        await releaseFirst.promise
      }
      return { changes: 1 }
    })
    mocks.rpc.exec.mockImplementation(async ({ sql }: { sql: string }) => {
      events.push(`exec:${sql}`)
    })
    mocks.rpc.close.mockImplementation(async () => {
      events.push('close')
    })

    const ordinary = db.run('first')
    await firstStarted.promise
    const transaction = db.transaction(async (tx) => {
      await tx.run('inside transaction')
    })
    const closes = [db.close(), db.close(), db.close()]
    await flushMicrotasks()
    expect(mocks.rpc.close).not.toHaveBeenCalled()

    releaseFirst.resolve()
    await ordinary
    await transaction
    await Promise.all(closes)
    await db.close()
    expect(mocks.rpc.close).toHaveBeenCalledTimes(1)
    expect(mocks.rpc.close).toHaveBeenCalledWith({ connectionId: 'connection-1' })
    expect(events).toEqual([
      'run:first',
      'exec:BEGIN IMMEDIATE',
      'run:inside transaction',
      'exec:COMMIT',
      'close'
    ])

    mocks.rpc.exec.mockClear()
    mocks.rpc.run.mockClear()
    mocks.rpc.query.mockClear()
    for (const method of ['exec', 'run', 'runCounted', 'get', 'all'] as const) {
      await expect(invokeExecutor(db, method)).rejects.toThrow('SQLite database is closed')
    }
    await expect(db.transaction(async () => undefined)).rejects.toThrow('SQLite database is closed')
    expect(mocks.rpc.exec).not.toHaveBeenCalled()
    expect(mocks.rpc.run).not.toHaveBeenCalled()
    expect(mocks.rpc.query).not.toHaveBeenCalled()
  })

  it('P0-11 前序原生操作失败不会阻止后排的 close', async () => {
    const db = await openDatabase()
    const failure = new Error('write failed')
    mocks.rpc.run.mockRejectedValueOnce(failure)
    const write = db.run('broken write')
    const close = db.close()

    await expect(write).rejects.toBe(failure)
    await expect(close).resolves.toBeUndefined()
    expect(mocks.rpc.close).toHaveBeenCalledTimes(1)
  })
})
