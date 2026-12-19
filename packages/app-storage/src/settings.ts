import type { SqliteExecutor } from '@earendil-works/chord/sqlite'

export type SettingsValues = Record<string, string>

export interface SettingsRow {
  key: string
  value: string
}

/** Async persistence behind one SettingsStore. Hosts may supply SQLite or a preview-only store. */
export interface SettingsRepository {
  findAll(): Promise<SettingsValues>
  upsert(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

/** The single settings SQL implementation shared by desktop and native iOS. */
export class SettingsDao implements SettingsRepository {
  constructor(private readonly db: SqliteExecutor) {}

  async findAll(): Promise<SettingsValues> {
    const rows = await this.db.all<SettingsRow>('SELECT key, value FROM settings')
    return Object.fromEntries(rows.map((row) => [row.key, row.value]))
  }

  async upsert(key: string, value: string): Promise<void> {
    await this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', key, value)
  }

  async remove(key: string): Promise<void> {
    await this.db.run('DELETE FROM settings WHERE key = ?', key)
  }
}

/**
 * A loaded settings snapshot with ordered optimistic writes.
 *
 * Reads are synchronous only after init/prime, so hot host paths never cross a native bridge.
 * get/getAll expose the committed snapshot to host services and event subscribers; the explicit
 * optimistic accessors are for the settings editor and synchronous id-creation flows. Every
 * mutation is visible immediately there and returns a promise for its durable write. Writes are
 * serialized in invocation order. When the latest write of a key fails, its visible value returns
 * to the last confirmed durable state; older failures never overwrite newer optimistic writes.
 */
export class SettingsStore {
  private rows = new Map<string, string>()
  /** Last state known to be durable; failures never roll back to a value that only looked new. */
  private confirmedRows = new Map<string, string>()
  private readonly versions = new Map<string, number>()
  private tail: Promise<void> = Promise.resolve()

  constructor(
    private readonly repository: SettingsRepository,
    private readonly defaults: SettingsValues = {},
    private readonly beforeWrite?: () => Promise<unknown>
  ) {}

  /** Load the persisted rows before exposing this store to readers. */
  async init(): Promise<void> {
    this.prime(await this.repository.findAll())
  }

  /** Prime synchronously from an already-open host connection (desktop startup compatibility). */
  prime(values: SettingsValues): void {
    this.rows = new Map(Object.entries(values))
    this.confirmedRows = new Map(this.rows)
    this.versions.clear()
  }

  /** Committed view for host services and cross-window subscribers. */
  getAll(): SettingsValues {
    return { ...this.defaults, ...Object.fromEntries(this.confirmedRows) }
  }

  get(key: string): string | undefined {
    return this.confirmedRows.has(key) ? this.confirmedRows.get(key) : this.defaults[key]
  }

  /** Optimistic view for the settings editor and synchronous id creation flows. */
  getAllOptimistic(): SettingsValues {
    return { ...this.defaults, ...Object.fromEntries(this.rows) }
  }

  getOptimistic(key: string): string | undefined {
    return this.rows.has(key) ? this.rows.get(key) : this.defaults[key]
  }

  set(key: string, value: string, beforeWrite?: () => Promise<unknown>): Promise<void> {
    const version = this.nextVersion(key)
    this.rows.set(key, value)
    return this.enqueue(async () => {
      try {
        await (beforeWrite ?? this.beforeWrite)?.()
        await this.repository.upsert(key, value)
        this.confirmedRows.set(key, value)
      } catch (error) {
        this.restoreConfirmed(key, version)
        throw error
      }
    })
  }

  remove(key: string, beforeWrite?: () => Promise<unknown>): Promise<void> {
    const version = this.nextVersion(key)
    this.rows.delete(key)
    return this.enqueue(async () => {
      try {
        await (beforeWrite ?? this.beforeWrite)?.()
        await this.repository.remove(key)
        this.confirmedRows.delete(key)
      } catch (error) {
        this.restoreConfirmed(key, version)
        throw error
      }
    })
  }

  /**
   * Read-modify-write as one queued operation. Unlike set/remove, merge runs when this operation
   * reaches the queue, so concurrent completions cannot overwrite each other's committed values.
   */
  update(
    key: string,
    merge: (current: string | undefined) => string,
    beforeWrite?: () => Promise<unknown>
  ): Promise<void> {
    const version = this.nextVersion(key)
    return this.enqueue(async () => {
      try {
        await (beforeWrite ?? this.beforeWrite)?.()
        const value = merge(this.get(key))
        // A later set/remove already owns the optimistic value. The update still persists in
        // invocation order, but must not overwrite that newer optimistic state when it runs.
        if (this.versions.get(key) === version) this.rows.set(key, value)
        await this.repository.upsert(key, value)
        this.confirmedRows.set(key, value)
      } catch (error) {
        this.restoreConfirmed(key, version)
        throw error
      }
    })
  }

  private nextVersion(key: string): number {
    const version = (this.versions.get(key) ?? 0) + 1
    this.versions.set(key, version)
    return version
  }

  private restoreConfirmed(key: string, version: number): void {
    if (this.versions.get(key) !== version) return
    if (this.confirmedRows.has(key)) this.rows.set(key, this.confirmedRows.get(key)!)
    else this.rows.delete(key)
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.tail.then(operation)
    this.tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}
