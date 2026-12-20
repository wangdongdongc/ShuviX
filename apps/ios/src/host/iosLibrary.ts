/**
 * iOS File Library adapter over shared `@shuvix/app-storage` (`AsyncFileLibrarySqliteDao` on native
 * `shuvix.db`, `InMemoryFileLibraryDao` on browser preview).
 */
import { Capacitor } from '@capacitor/core'
import {
  AsyncFileLibrarySqliteDao,
  InMemoryFileLibraryDao,
  type AsyncFileLibraryStore
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'

export async function createIosFileLibraryStore(): Promise<AsyncFileLibraryStore> {
  if (Capacitor.isNativePlatform()) {
    const db = await openIosAppDatabase()
    return new AsyncFileLibrarySqliteDao(db)
  }
  return new InMemoryFileLibraryDao()
}
