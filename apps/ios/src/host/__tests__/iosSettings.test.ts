import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NodeSqliteRpcHarness } from './support/iosSqliteHarness'

const SETTINGS_FILE = 'ios-settings.json'

const mocks = vi.hoisted(() => ({
  native: true,
  files: new Map<string, string>(),
  read: vi.fn(),
  write: vi.fn(),
  rpc: {
    open: vi.fn(),
    close: vi.fn(),
    exec: vi.fn(),
    run: vi.fn(),
    query: vi.fn(),
    exists: vi.fn(),
    delete: vi.fn()
  }
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => mocks.rpc
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: mocks.read,
  writeHostText: mocks.write
}))

let harness: NodeSqliteRpcHarness

function installNodeBackend(): void {
  mocks.rpc.open.mockImplementation((options) => harness.open(options))
  mocks.rpc.close.mockImplementation((options) => harness.close(options))
  mocks.rpc.exec.mockImplementation((options) => harness.exec(options))
  mocks.rpc.run.mockImplementation((options) => harness.run(options))
  mocks.rpc.query.mockImplementation((options) => harness.query(options))
  mocks.rpc.exists.mockImplementation((options) => harness.exists(options))
  mocks.rpc.delete.mockImplementation((options) => harness.delete(options))
}

async function loadFactory(): Promise<typeof import('../iosSettings').createIosSettingsStore> {
  return (await import('../iosSettings')).createIosSettingsStore
}

async function closeAppDatabase(): Promise<void> {
  const { openIosAppDatabase } = await import('../iosAppDatabase')
  await (await openIosAppDatabase()).close()
}

beforeEach(async () => {
  vi.resetModules()
  mocks.native = true
  mocks.files.clear()
  mocks.read.mockReset()
  mocks.write.mockReset()
  mocks.read.mockImplementation(async (path: string) => mocks.files.get(path) ?? null)
  mocks.write.mockImplementation(async (path: string, text: string) => {
    mocks.files.set(path, text)
  })
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend()
})

afterEach(async () => {
  await harness.dispose()
})

describe('createIosSettingsStore · native / preview 后端隔离', () => {
  it('IS-1 native 经真实 SQLite 关闭重开后读回，且全程零 ios-settings.json 读写', async () => {
    const firstFactory = await loadFactory()
    const first = await firstFactory({ fallback: 'default', empty: 'default' })
    await first.set('general.theme', 'dark')
    await first.set('empty', '')
    await first.set('deleted', 'remove me')
    await first.remove('deleted')
    await closeAppDatabase()

    vi.resetModules()
    const secondFactory = await loadFactory()
    const reopened = await secondFactory({ fallback: 'default', empty: 'default' })

    expect(reopened.getAll()).toEqual({ fallback: 'default', 'general.theme': 'dark', empty: '' })
    expect(reopened.get('deleted')).toBeUndefined()
    expect(mocks.rpc.open.mock.calls.map(([options]) => options.path)).toEqual([
      'shuvix.db',
      'shuvix.db'
    ])
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.write).not.toHaveBeenCalled()
    expect(mocks.files.has(SETTINGS_FILE)).toBe(false)
    await closeAppDatabase()
  })

  it('IS-2 preview 使用独立 ios-settings.json 重载，全程零 SQLite', async () => {
    mocks.native = false
    const create = await loadFactory()
    const first = await create({ fallback: 'default', empty: 'default' })
    await first.set('general.language', 'en')
    await first.set('empty', '')
    await first.set('deleted', 'remove me')
    await first.remove('deleted')

    const reopened = await create({ fallback: 'default', empty: 'default' })

    expect(reopened.getAll()).toEqual({
      fallback: 'default',
      'general.language': 'en',
      empty: ''
    })
    expect(reopened.get('deleted')).toBeUndefined()
    expect(JSON.parse(mocks.files.get(SETTINGS_FILE)!)).toEqual({
      'general.language': 'en',
      empty: ''
    })
    expect(mocks.rpc.open).not.toHaveBeenCalled()
    expect(mocks.rpc.exec).not.toHaveBeenCalled()
    expect(existsSync(harness.file('shuvix.db'))).toBe(false)
  })

  it('IS-3 native SQLite 写失败原样传播，不 fallback 到 JSON', async () => {
    const create = await loadFactory()
    const store = await create({ key: 'default' })
    const failure = new Error('native settings write failed')
    mocks.rpc.run.mockRejectedValueOnce(failure)

    await expect(store.set('key', 'new')).rejects.toBe(failure)

    expect(store.get('key')).toBe('default')
    expect(mocks.read).not.toHaveBeenCalled()
    expect(mocks.write).not.toHaveBeenCalled()
    expect(mocks.files.has(SETTINGS_FILE)).toBe(false)
    await closeAppDatabase()
  })

  it('IS-4 preview 读取与写入错误都原样传播，不 fallback 到 SQLite', async () => {
    mocks.native = false
    const create = await loadFactory()
    const readFailure = new Error('preview settings read failed')
    mocks.read.mockRejectedValueOnce(readFailure)

    await expect(create({})).rejects.toBe(readFailure)
    expect(mocks.rpc.open).not.toHaveBeenCalled()

    const store = await create({ key: 'default' })
    const writeFailure = new Error('preview settings write failed')
    mocks.write.mockRejectedValueOnce(writeFailure)
    await expect(store.set('key', 'new')).rejects.toBe(writeFailure)
    expect(store.get('key')).toBe('default')
    expect(mocks.rpc.open).not.toHaveBeenCalled()
    expect(mocks.rpc.exec).not.toHaveBeenCalled()
    expect(existsSync(harness.file('shuvix.db'))).toBe(false)
  })
})

describe('iOS 中央设置生产依赖图', () => {
  it('IS-5 iosSettings/iosAppDatabase 可达源码不含 node:*、better-sqlite3 或桌面 DAO', async () => {
    const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
    const appStorageRoot = resolve(sourceRoot, '../../../packages/app-storage/src')
    const entries = [
      resolve(sourceRoot, 'host/iosSettings.ts'),
      resolve(sourceRoot, 'host/iosAppDatabase.ts')
    ]
    const visited = new Set<string>()
    const pending = [...entries]
    const bannedImport = /^node:|better-sqlite3|desktop\/src\/main\/dao|main\/dao\/settingsDao/

    while (pending.length > 0) {
      const file = pending.pop()!
      if (visited.has(file)) continue
      visited.add(file)
      const source = await readFile(file, 'utf8')
      const specifiers = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*)['"]([^'"]+)['"]/g)].map(
        (match) => match[1]
      )
      for (const specifier of specifiers) {
        expect(specifier, `${file} must not import ${specifier}`).not.toMatch(bannedImport)
        if (specifier === '@shuvix/app-storage') {
          pending.push(resolve(appStorageRoot, 'index.ts'))
          continue
        }
        if (!specifier.startsWith('.')) continue
        const base = resolve(dirname(file), specifier)
        for (const candidate of [`${base}.ts`, resolve(base, 'index.ts')]) {
          if (existsSync(candidate)) {
            pending.push(candidate)
            break
          }
        }
      }
    }

    expect(visited).toEqual(
      new Set([
        ...entries,
        resolve(sourceRoot, 'host/iosSqlite.ts'),
        resolve(sourceRoot, 'host/iosNativeFs.ts'),
        resolve(appStorageRoot, 'auxiliaryStores.ts'),
        resolve(appStorageRoot, 'fileLibrary.ts'),
        resolve(appStorageRoot, 'index.ts'),
        resolve(appStorageRoot, 'mcpServer.ts'),
        resolve(appStorageRoot, 'mdAttr.ts'),
        resolve(appStorageRoot, 'settings.ts'),
        resolve(appStorageRoot, 'schema.ts'),
        resolve(appStorageRoot, 'schemaBaseline.ts'),
        resolve(appStorageRoot, 'projectDao.ts'),
        resolve(appStorageRoot, 'projectService.ts'),
        resolve(appStorageRoot, 'projectTypes.ts'),
        resolve(appStorageRoot, 'providerCatalogCore.ts'),
        resolve(appStorageRoot, 'providerDefaults.ts'),
        resolve(appStorageRoot, 'providerLegacyImport.ts'),
        resolve(appStorageRoot, 'providerLiteLLM.ts'),
        resolve(appStorageRoot, 'providerService.ts'),
        resolve(appStorageRoot, 'providerSqliteRepository.ts'),
        resolve(appStorageRoot, 'sessionAcl.ts'),
        resolve(appStorageRoot, 'sessionCatalog.ts'),
        resolve(appStorageRoot, 'sessionCatalogDao.ts'),
        resolve(appStorageRoot, 'sessionCatalogService.ts'),
        resolve(appStorageRoot, 'sessionDayPrompt.ts'),
        resolve(appStorageRoot, 'sessionMentions.ts'),
        resolve(appStorageRoot, 'sessionPresence.ts'),
        resolve(appStorageRoot, 'sessionUnread.ts'),
        resolve(appStorageRoot, 'triggerLog.ts')
      ])
    )
  })
})
