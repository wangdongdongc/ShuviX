import { databaseManager } from './database'

export const desktopSettings = databaseManager.settings

/** Re-read settings only after v45+ schema changes are known to have committed. */
export const desktopSettingsReady: Promise<number> = (async () => {
  try {
    const version = await databaseManager.sharedSchemaReady()
    await desktopSettings.init()
    desktopSettings.markReady()
    databaseManager.markBusinessReady()
    return version
  } catch (error) {
    desktopSettings.markFailed(error)
    databaseManager.markBusinessFailed(error)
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
