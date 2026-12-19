import { SettingsDao as SharedSettingsDao, SettingsStore } from '@shuvix/app-storage'
import { databaseManager } from './database'
import { BetterSqliteExecutor } from './sharedSqlite'

/** Settings are unavailable until the shared schema migration has completed successfully. */
export class DesktopSettingsStore extends SettingsStore {
  private ready = false
  private failure: unknown

  private assertReady(): void {
    if (this.failure !== undefined) throw this.failure
    if (!this.ready) throw new Error('Desktop settings are not ready')
  }

  markReady(): void {
    this.ready = true
  }

  markFailed(error: unknown): void {
    this.failure = error
    this.ready = false
  }

  override getAll(): Record<string, string> {
    this.assertReady()
    return super.getAll()
  }

  override getAllOptimistic(): Record<string, string> {
    this.assertReady()
    return super.getAllOptimistic()
  }

  override get(key: string): string | undefined {
    this.assertReady()
    return super.get(key)
  }

  override getOptimistic(key: string): string | undefined {
    this.assertReady()
    return super.getOptimistic(key)
  }

  override set(key: string, value: string, beforeWrite?: () => Promise<unknown>): Promise<void> {
    try {
      this.assertReady()
      return super.set(key, value, beforeWrite)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  override remove(key: string, beforeWrite?: () => Promise<unknown>): Promise<void> {
    try {
      this.assertReady()
      return super.remove(key, beforeWrite)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  override update(
    key: string,
    merge: (current: string | undefined) => string,
    beforeWrite?: () => Promise<unknown>
  ): Promise<void> {
    try {
      this.assertReady()
      return super.update(key, merge, beforeWrite)
    } catch (error) {
      return Promise.reject(error)
    }
  }
}

const db = databaseManager.getDb()
export const desktopSettings = new DesktopSettingsStore(
  new SharedSettingsDao(new BetterSqliteExecutor(db)),
  {},
  () => desktopSettingsReady
)

/** Re-read settings only after v45+ schema changes are known to have committed. */
export const desktopSettingsReady: Promise<number> = (async () => {
  try {
    const version = await databaseManager.sharedSchemaReady()
    await desktopSettings.init()
    desktopSettings.markReady()
    return version
  } catch (error) {
    desktopSettings.markFailed(error)
    throw error
  }
})()
desktopSettingsReady.catch(() => undefined)

/** Compatibility facade for existing desktop call sites. */
export const settingsDao = {
  findByKey(key: string): string | undefined {
    return desktopSettings.get(key)
  },

  /** Synchronous id-creation flows that must immediately reuse a value they just wrote. */
  findOptimistic(key: string): string | undefined {
    return desktopSettings.getOptimistic(key)
  },

  findAll(): Record<string, string> {
    return desktopSettings.getAll()
  },

  upsert(key: string, value: string): Promise<void> {
    return desktopSettings.set(key, value)
  },

  remove(key: string): Promise<void> {
    return desktopSettings.remove(key)
  }
}
