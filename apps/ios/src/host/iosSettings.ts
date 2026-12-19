import { Capacitor } from '@capacitor/core'
import {
  SettingsDao,
  SettingsStore,
  type SettingsRepository,
  type SettingsValues
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'
import { readHostText, writeHostText } from './iosNativeFs'

export const IOS_SETTINGS_FILE = 'ios-settings.json'

/** Vite-preview-only repository. Native iOS always uses SettingsDao + shuvix.db instead. */
class JsonFileSettingsRepository implements SettingsRepository {
  async findAll(): Promise<SettingsValues> {
    const raw = await readHostText(IOS_SETTINGS_FILE)
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      )
    } catch {
      return {}
    }
  }

  async upsert(key: string, value: string): Promise<void> {
    const values = await this.findAll()
    values[key] = value
    await writeHostText(IOS_SETTINGS_FILE, JSON.stringify(values, null, 2))
  }

  async remove(key: string): Promise<void> {
    const values = await this.findAll()
    delete values[key]
    await writeHostText(IOS_SETTINGS_FILE, JSON.stringify(values, null, 2))
  }
}

export async function createIosSettingsStore(defaults: SettingsValues): Promise<SettingsStore> {
  const repository = Capacitor.isNativePlatform()
    ? new SettingsDao(await openIosAppDatabase())
    : new JsonFileSettingsRepository()
  const store = new SettingsStore(repository, defaults)
  await store.init()
  return store
}
