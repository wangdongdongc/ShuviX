import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { AsyncMdMetaStore, InMemoryMdAttrDao, MdAttrSqliteDao, migrateAppDatabase } from '../index'

class NodeSqliteDb implements SqliteDatabase {
  constructor(private readonly raw: DatabaseSync) {}
  async exec(sql: string): Promise<void> {
    this.raw.exec(sql)
  }
  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.raw.prepare(sql).run(...(params as SQLInputValue[]))
  }
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return Number(this.raw.prepare(sql).run(...(params as SQLInputValue[])).changes)
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.raw.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.raw.prepare(sql).all(...(params as SQLInputValue[])) as T[]
  }
  async close(): Promise<void> {
    if (this.raw.isOpen) this.raw.close()
  }
  async transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    this.raw.exec('BEGIN IMMEDIATE')
    try {
      const result = await callback(this as unknown as SqliteExecutor)
      this.raw.exec('COMMIT')
      return result
    } catch (error) {
      this.raw.exec('ROLLBACK')
      throw error
    }
  }
}

describe.each(['sqlite', 'memory'] as const)('AsyncMdMetaStore (%s)', (mode) => {
  let raw: DatabaseSync | undefined
  let db: NodeSqliteDb | undefined
  let store: AsyncMdMetaStore

  beforeEach(async () => {
    if (mode === 'sqlite') {
      raw = new DatabaseSync(':memory:')
      db = new NodeSqliteDb(raw)
      await migrateAppDatabase(db)
      store = new AsyncMdMetaStore(new MdAttrSqliteDao(db))
    } else {
      store = new AsyncMdMetaStore(new InMemoryMdAttrDao())
    }
    await store.initialize()
  })

  afterEach(() => {
    if (raw?.isOpen) raw.close()
  })

  it('stores and reloads fm fill values and meta.enabled disable state', async () => {
    const policyId = 'policy:builtin:ask-on-command'
    const agentId = 'agent:builtin:work'

    expect(store.isDisabled(policyId)).toBe(false)
    expect(await store.setEnabled(policyId, true)).toBe(false)
    expect(await store.setEnabled(policyId, false)).toBe(true)
    expect(store.isDisabled(policyId)).toBe(true)

    await store.setFill(agentId, 'shuvix-model', 'openai/gpt-5')
    expect(store.fillFor(agentId, 'agent')).toEqual({ 'shuvix-model': 'openai/gpt-5' })
    expect(store.fillFor(agentId, 'policy')).toBeUndefined()

    if (mode === 'sqlite' && db) {
      const reloaded = new AsyncMdMetaStore(new MdAttrSqliteDao(db))
      await reloaded.initialize()
      expect(reloaded.isDisabled(policyId)).toBe(true)
      expect(reloaded.fillFor(agentId, 'agent')).toEqual({ 'shuvix-model': 'openai/gpt-5' })
    }

    expect(await store.unsetFill(agentId, 'shuvix-model')).toBe(true)
    expect(store.fillFor(agentId, 'agent')).toBeUndefined()
    expect(await store.setEnabled(policyId, true)).toBe(true)
    expect(store.isDisabled(policyId)).toBe(false)
  })
})
