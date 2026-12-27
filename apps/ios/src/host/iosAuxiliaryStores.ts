/**
 * iOS auxiliary stores (`web_search_keys`, `classifier_logs`, `http_logs`, `db_credentials`,
 * `ssh_credentials`, `telegram_bots`) backed by shared `@shuvix/app-storage` (`shuvix.db` on
 * native, InMemory on preview).
 */
import { Capacitor } from '@capacitor/core'
import {
  AsyncBrowserHistorySqliteDao,
  AsyncClassifierLogSqliteDao,
  AsyncDbCredentialSqliteDao,
  AsyncHttpLogSqliteDao,
  AsyncHttpCredentialSqliteDao,
  AsyncSshCredentialSqliteDao,
  AsyncTelegramBotSqliteDao,
  AsyncWebSearchKeySqliteDao,
  InMemoryBrowserHistoryDao,
  InMemoryClassifierLogDao,
  InMemoryDbCredentialDao,
  InMemoryHttpLogDao,
  InMemoryHttpCredentialStore,
  InMemorySshCredentialDao,
  InMemoryTelegramBotDao,
  InMemoryWebSearchKeyDao,
  type AsyncBrowserHistoryStore,
  type AsyncClassifierLogStore,
  type AsyncDbCredentialStore,
  type AsyncHttpLogStore,
  type AsyncHttpCredentialStore,
  type AsyncSecretBoxCodec,
  type AsyncSshCredentialStore,
  type AsyncTelegramBotStore,
  type AsyncWebSearchKeyStore
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'
import { createIosProviderSecretCodec } from './iosProviderSecrets'

export interface IosAuxiliaryStores {
  browserHistory: AsyncBrowserHistoryStore
  webSearchKeys: AsyncWebSearchKeyStore
  classifierLogs: AsyncClassifierLogStore
  httpLogs: AsyncHttpLogStore
  httpCredentials: AsyncHttpCredentialStore
  dbCredentials: AsyncDbCredentialStore
  sshCredentials: AsyncSshCredentialStore
  telegramBots: AsyncTelegramBotStore
}

function createIosSecretBoxCodec(): AsyncSecretBoxCodec {
  const codec = createIosProviderSecretCodec()
  return {
    encrypt: async (plaintext) => (plaintext ? await codec.encrypt(plaintext) : ''),
    decryptOrEmpty: async (stored) => {
      if (!stored) return ''
      try {
        return (await codec.decrypt(stored)) ?? ''
      } catch {
        return ''
      }
    }
  }
}

export async function createIosAuxiliaryStores(): Promise<IosAuxiliaryStores> {
  if (Capacitor.isNativePlatform()) {
    const db = await openIosAppDatabase()
    const secretCodec = createIosSecretBoxCodec()
    return {
      browserHistory: new AsyncBrowserHistorySqliteDao(db),
      webSearchKeys: new AsyncWebSearchKeySqliteDao(db, secretCodec),
      classifierLogs: new AsyncClassifierLogSqliteDao(db),
      httpLogs: new AsyncHttpLogSqliteDao(db),
      httpCredentials: new AsyncHttpCredentialSqliteDao(db, secretCodec),
      dbCredentials: new AsyncDbCredentialSqliteDao(db, secretCodec),
      sshCredentials: new AsyncSshCredentialSqliteDao(db, secretCodec),
      telegramBots: new AsyncTelegramBotSqliteDao(db, secretCodec)
    }
  }
  return {
    browserHistory: new InMemoryBrowserHistoryDao(),
    webSearchKeys: new InMemoryWebSearchKeyDao(),
    classifierLogs: new InMemoryClassifierLogDao(),
    httpLogs: new InMemoryHttpLogDao(),
    httpCredentials: new InMemoryHttpCredentialStore(),
    dbCredentials: new InMemoryDbCredentialDao(),
    sshCredentials: new InMemorySshCredentialDao(),
    telegramBots: new InMemoryTelegramBotDao()
  }
}
