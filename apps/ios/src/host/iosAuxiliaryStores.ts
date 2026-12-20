/**
 * iOS auxiliary stores (`web_search_keys`, `classifier_logs`, `http_logs`) backed by shared
 * `@shuvix/app-storage` (`shuvix.db` on native, InMemory on preview).
 */
import { Capacitor } from '@capacitor/core'
import {
  AsyncClassifierLogSqliteDao,
  AsyncHttpLogSqliteDao,
  AsyncWebSearchKeySqliteDao,
  InMemoryClassifierLogDao,
  InMemoryHttpLogDao,
  InMemoryWebSearchKeyDao,
  type AsyncClassifierLogStore,
  type AsyncHttpLogStore,
  type AsyncWebSearchKeyStore
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'

export interface IosAuxiliaryStores {
  webSearchKeys: AsyncWebSearchKeyStore
  classifierLogs: AsyncClassifierLogStore
  httpLogs: AsyncHttpLogStore
}

export async function createIosAuxiliaryStores(): Promise<IosAuxiliaryStores> {
  if (Capacitor.isNativePlatform()) {
    const db = await openIosAppDatabase()
    return {
      webSearchKeys: new AsyncWebSearchKeySqliteDao(db),
      classifierLogs: new AsyncClassifierLogSqliteDao(db),
      httpLogs: new AsyncHttpLogSqliteDao(db)
    }
  }
  return {
    webSearchKeys: new InMemoryWebSearchKeyDao(),
    classifierLogs: new InMemoryClassifierLogDao(),
    httpLogs: new InMemoryHttpLogDao()
  }
}
