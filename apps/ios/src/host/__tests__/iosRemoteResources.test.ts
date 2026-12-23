/**
 * iOS 远程资源能力矩阵与宿主接线测试（IOS-CAP-01 / IOS-API-01 .. IOS-API-04）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import {
  AsyncDbCredentialSqliteDao,
  AsyncSshCredentialSqliteDao,
  InMemoryDbCredentialDao,
  InMemorySshCredentialDao,
  SettingsStore
} from '@shuvix/app-storage'
import { IOS_HOST_CAPABILITIES } from '@shuvix/chat-protocol/hostCapabilities'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const settingsRows = new Map<string, string>()
  let nativePlatform = false
  let status: SandboxStatus = { phase: 'idle' }
  const fakeDb = {} as SqliteDatabase

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return {}
    }),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    settingsRows,
    driver,
    fakeDb,
    isNativePlatform: () => nativePlatform,
    setNativePlatform: (v: boolean) => {
      nativePlatform = v
    },
    openIosAppDatabase: vi.fn(async () => fakeDb),
    encryptSecret: vi.fn(async (plaintext: string) => `ios-enc:${plaintext}`),
    decryptSecret: vi.fn(async (stored: string) =>
      stored.startsWith('ios-enc:') ? stored.slice(8) : null
    ),
    findAllSettings: vi.fn(async () => Object.fromEntries(settingsRows)),
    upsertSetting: vi.fn(async (key: string, value: string) => {
      settingsRows.set(key, value)
    }),
    removeSetting: vi.fn(async (key: string) => {
      settingsRows.delete(key)
    }),
    reset() {
      nativePlatform = false
      files.clear()
      settingsRows.clear()
      status = { phase: 'idle' }
      this.openIosAppDatabase.mockClear()
      this.encryptSecret.mockClear()
      this.decryptSecret.mockClear()
      this.findAllSettings.mockClear()
      this.upsertSetting.mockClear()
      this.removeSetting.mockClear()
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.isNativePlatform() },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (path: string) => mocks.files.get(path) ?? null),
  writeHostText: vi.fn(async (path: string, text: string) => {
    mocks.files.set(path, text)
  }),
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

vi.mock('../iosAppDatabase', () => ({
  openIosAppDatabase: mocks.openIosAppDatabase
}))

vi.mock('../iosProviderSecrets', () => ({
  createIosProviderSecretCodec: () => ({
    encrypt: mocks.encryptSecret,
    decrypt: mocks.decryptSecret
  })
}))

vi.mock('../iosSettings', async () => {
  const { SettingsStore: Store } = await import('@shuvix/app-storage')
  return {
    createIosSettingsStore: vi.fn(async (defaults: Record<string, string>) => {
      const store = new Store(
        {
          findAll: mocks.findAllSettings,
          upsert: mocks.upsertSetting,
          remove: mocks.removeSetting
        },
        defaults
      )
      await store.init()
      return store
    })
  }
})

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      return registry
    })
  }
})

import { createIosWindowApi } from '../iosApiBridge'
import { createIosAuxiliaryStores } from '../iosAuxiliaryStores'

// Silence unused import lint while keeping SettingsStore referenced in type context
void SettingsStore

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

beforeEach(() => {
  mocks.reset()
})

describe('IOS-CAP-01: IOS_HOST_CAPABILITIES matrix', () => {
  it('enables remote resources and unified execd MCP while keeping desktop-only capabilities false', () => {
    expect(IOS_HOST_CAPABILITIES.dbCredentials).toBe(true)
    expect(IOS_HOST_CAPABILITIES.sshCredentials).toBe(true)
    expect(IOS_HOST_CAPABILITIES.mcpExternal).toBe(true)
    expect(IOS_HOST_CAPABILITIES.mcpStdio).toBe(true)
    expect(IOS_HOST_CAPABILITIES.projectExtensions).toBe(true)

    const desktopOnlyKeys = [
      'networkServer',
      'localVoice',
      'triggers',
      'telegramBots',
      'browserView',
      'chromeExtension',
      'webSearchConfig',
      'autoUpdate',
      'widgets',
      'projectKnowledgeBases'
    ] as const

    for (const key of desktopOnlyKeys) {
      expect(IOS_HOST_CAPABILITIES[key], `expected ${key} to be false on iOS`).toBe(false)
    }
  })
})

describe('createIosWindowApi remote resources (IOS-API-01 .. IOS-API-03)', () => {
  it('IOS-API-01: sshCredential full lifecycle (add, redacted list, update keeping empty secrets, clearPassphrase, delete nulling child jumpHostId)', async () => {
    const api = await createApi()

    const { id: bastionId } = await api.sshCredential.add({
      name: 'bastion',
      host: 'bastion.example.com',
      port: 22,
      username: 'jump',
      authType: 'key',
      privateKey: 'BASTION-KEY',
      passphrase: 'BASTION-PASS',
      description: 'jump box'
    })
    const { id: appId } = await api.sshCredential.add({
      name: 'app-server',
      host: '10.0.1.5',
      port: 2222,
      username: 'deploy',
      authType: 'password',
      password: 'APP-PASSWORD',
      jumpHostId: bastionId
    })

    const list1 = await api.sshCredential.list()
    expect(list1).toHaveLength(2)
    for (const item of list1) {
      expect('privateKey' in item).toBe(false)
      expect('passphrase' in item).toBe(false)
      expect('password' in item).toBe(false)
    }
    expect(list1[0]).toMatchObject({
      id: bastionId,
      name: 'bastion',
      hasPrivateKey: true,
      hasPassphrase: true,
      hasPassword: false
    })
    expect(list1[1]).toMatchObject({
      id: appId,
      jumpHostId: bastionId,
      hasPassword: true
    })

    // Empty secrets in update keep existing secrets intact
    await expect(
      api.sshCredential.update({
        id: bastionId,
        host: 'bastion2.example.com',
        privateKey: '',
        passphrase: '',
        password: ''
      })
    ).resolves.toEqual({ success: true })

    const afterKeep = (await api.sshCredential.list()).find((r) => r.id === bastionId)!
    expect(afterKeep.host).toBe('bastion2.example.com')
    expect(afterKeep.hasPrivateKey).toBe(true)
    expect(afterKeep.hasPassphrase).toBe(true)

    // clearPassphrase: true clears passphrase while keeping privateKey
    await expect(
      api.sshCredential.update({
        id: bastionId,
        privateKey: '',
        passphrase: 'ignored',
        clearPassphrase: true
      })
    ).resolves.toEqual({ success: true })

    const afterClear = (await api.sshCredential.list()).find((r) => r.id === bastionId)!
    expect(afterClear.hasPrivateKey).toBe(true)
    expect(afterClear.hasPassphrase).toBe(false)

    // Deleting bastion keeps app-server and nulls its jumpHostId
    await expect(api.sshCredential.delete(bastionId)).resolves.toEqual({ success: true })
    const afterDelete = await api.sshCredential.list()
    expect(afterDelete).toHaveLength(1)
    expect(afterDelete[0]).toMatchObject({ id: appId, jumpHostId: null })
  })

  it('IOS-API-02: dbCredential full lifecycle (add, list, update keeping empty password, duplicate name reject, delete)', async () => {
    const api = await createApi()
    const updateSpy = vi.spyOn(InMemoryDbCredentialDao.prototype, 'update')

    const { id: db1 } = await api.dbCredential.add({
      name: 'prod-pg',
      dbType: 'postgresql',
      host: 'pg.internal',
      port: 5432,
      username: 'reader',
      password: 'secret-password',
      database: 'app',
      readonly: true
    })
    const { id: db2 } = await api.dbCredential.add({
      name: 'staging-pg',
      dbType: 'postgresql',
      host: 'pg-stg.internal',
      port: 5432,
      username: 'reader',
      password: 'stg-password',
      database: 'app',
      readonly: false
    })

    const list1 = await api.dbCredential.list()
    expect(list1).toHaveLength(2)
    expect(list1[0]).toMatchObject({
      id: db1,
      name: 'prod-pg',
      dbType: 'postgresql',
      authType: 'password',
      readonly: true
    })
    expect('password' in list1[0]).toBe(false)

    // Empty password in update is stripped before reaching store.update
    await expect(
      api.dbCredential.update({ id: db1, host: 'pg2.internal', password: '' })
    ).resolves.toEqual({ success: true })
    expect(updateSpy).toHaveBeenCalledWith(db1, { host: 'pg2.internal' })

    // Duplicate name conflict is rejected
    await expect(api.dbCredential.update({ id: db1, name: 'staging-pg' })).rejects.toThrow(
      /already exists/i
    )

    // Delete removes the entry
    await expect(api.dbCredential.delete(db2)).resolves.toEqual({ success: true })
    const afterDelete = await api.dbCredential.list()
    expect(afterDelete.map((r) => r.id)).toEqual([db1])
  })

  it('IOS-API-03: testConnection returns localized unsupported error across zh, en, and ja', async () => {
    const api = await createApi()

    const expectations: Array<{ lang: string; dbError: string; sshError: string }> = [
      {
        lang: 'zh',
        dbError: zh.settings.dbTestUnsupportedIos,
        sshError: zh.settings.sshTestUnsupportedIos
      },
      {
        lang: 'en',
        dbError: en.settings.dbTestUnsupportedIos,
        sshError: en.settings.sshTestUnsupportedIos
      },
      {
        lang: 'ja',
        dbError: ja.settings.dbTestUnsupportedIos,
        sshError: ja.settings.sshTestUnsupportedIos
      }
    ]

    for (const { lang, dbError, sshError } of expectations) {
      await api.settings.set({ key: 'general.language', value: lang })

      const dbRes = await api.dbCredential.testConnection({
        dbType: 'postgresql',
        host: '127.0.0.1',
        port: 5432,
        username: 'u',
        password: 'p',
        database: 'd'
      })
      expect(dbRes).toEqual({ success: false, error: dbError })

      const sshRes = await api.sshCredential.testConnection({
        host: '127.0.0.1',
        port: 22,
        username: 'root',
        authType: 'key',
        privateKey: 'K'
      })
      expect(sshRes).toEqual({ success: false, error: sshError })
    }
  })
})

describe('IOS-API-04: createIosAuxiliaryStores native vs preview branching', () => {
  it('returns InMemory DAOs on preview and Async SQLite DAOs on native', async () => {
    mocks.setNativePlatform(false)
    const previewStores = await createIosAuxiliaryStores()
    expect(previewStores.dbCredentials).toBeInstanceOf(InMemoryDbCredentialDao)
    expect(previewStores.sshCredentials).toBeInstanceOf(InMemorySshCredentialDao)
    expect(mocks.openIosAppDatabase).not.toHaveBeenCalled()

    mocks.setNativePlatform(true)
    const nativeStores = await createIosAuxiliaryStores()
    expect(mocks.openIosAppDatabase).toHaveBeenCalledTimes(1)
    expect(nativeStores.dbCredentials).toBeInstanceOf(AsyncDbCredentialSqliteDao)
    expect(nativeStores.sshCredentials).toBeInstanceOf(AsyncSshCredentialSqliteDao)
  })
})
