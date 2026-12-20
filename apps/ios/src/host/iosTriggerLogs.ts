/**
 * iOS Trigger Log adapter over shared `@shuvix/app-storage` (`AsyncTriggerLogSqliteDao` on native
 * `shuvix.db`, `InMemoryTriggerLogDao` on browser preview).
 */
import { Capacitor } from '@capacitor/core'
import {
  AsyncTriggerLogSqliteDao,
  InMemoryTriggerLogDao,
  type AsyncTriggerLogStore
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'

export async function createIosTriggerLogStore(): Promise<AsyncTriggerLogStore> {
  if (Capacitor.isNativePlatform()) {
    const db = await openIosAppDatabase()
    return new AsyncTriggerLogSqliteDao(db)
  }
  return new InMemoryTriggerLogDao()
}
