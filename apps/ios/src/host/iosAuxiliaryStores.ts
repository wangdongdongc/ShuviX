/**
 * iOS auxiliary stores (`web_search_keys`, `classifier_logs`, `http_logs`, `db_credentials`,
 * `telegram_bots`) backed by shared `@shuvix/app-storage` (`shuvix.db` on native, InMemory on
 * preview).
 */
import { Capacitor } from '@capacitor/core'
import {
  AsyncClassifierLogSqliteDao,
  AsyncDbCredentialSqliteDao,
  AsyncHttpLogSqliteDao,
  AsyncTelegramBotSqliteDao,
  AsyncWebSearchKeySqliteDao,
  InMemoryClassifierLogDao,
  InMemoryDbCredentialDao,
  InMemoryHttpLogDao,
  InMemoryTelegramBotDao,
  InMemoryWebSearchKeyDao,
  type AsyncClassifierLogStore,
  type AsyncDbCredentialStore,
  type AsyncHttpLogStore,
  type AsyncTelegramBotStore,
  type AsyncWebSearchKeyStore
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'

export interface IosAuxiliaryStores {
  webSearchKeys: AsyncWebSearchKeyStore
  classifierLogs: AsyncClassifierLogStore
  httpLogs: AsyncHttpLogStore
  dbCredentials: AsyncDbCredentialStore
  telegramBots: AsyncTelegramBotStore
}

export async function createIosAuxiliaryStores(): Promise<IosAuxiliaryStores> {
  if (Capacitor.isNativePlatform()) {
    const db = await openIosAppDatabase()
    return {
      webSearchKeys: new AsyncWebSearchKeySqliteDao(db),
      classifierLogs: new AsyncClassifierLogSqliteDao(db),
      httpLogs: new AsyncHttpLogSqliteDao(db),
      dbCredentials: new AsyncDbCredentialSqliteDao(db),
      telegramBots: new AsyncTelegramBotSqliteDao(db)
    }
  }
  return {
    webSearchKeys: new InMemoryWebSearchKeyDao(),
    classifierLogs: new InMemoryClassifierLogDao(),
    httpLogs: new InMemoryHttpLogDao(),
    dbCredentials: new InMemoryDbCredentialDao(),
    telegramBots: new InMemoryTelegramBotDao()
  }
}
