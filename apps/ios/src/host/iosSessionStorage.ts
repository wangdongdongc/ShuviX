/**
 * Per-session transcript storage for the iOS host.
 *
 * Native builds use the same upstream `SqliteStorage` as the desktop. IndexedDB remains only as
 * a developer-preview fallback for Vite/browser runs, where the native Capacitor plugin does not
 * exist. Existing IndexedDB data is deliberately neither migrated nor dual-written.
 */
import { Capacitor } from '@capacitor/core'
import type { Storage } from '@earendil-works/pi-durable'
import { IndexedDbStorage } from '@earendil-works/pi-durable/storage/indexeddb'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import {
  deleteIosSqliteDatabase,
  iosSqliteDatabaseExists,
  openIosSqliteDatabase
} from './iosSqlite'

export function iosSessionSqlitePath(sessionId: string): string {
  // Session ids are host-generated. Encoding also makes a restored/untrusted metadata row unable
  // to turn the id into path traversal; the Swift plugin independently enforces the sandbox root.
  return `sessions/${encodeURIComponent(sessionId)}.sqlite`
}

function previewStorageName(sessionId: string): string {
  return `shuvix-ios-session-${sessionId}`
}

async function copyIndexedDbDatabase(sourceName: string, targetName: string): Promise<void> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is unavailable for preview storage copy')
  }
  const openDb = (name: string): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(name)
      req.onerror = () => reject(req.error ?? new Error(`Failed to open IndexedDB ${name}`))
      req.onsuccess = () => resolve(req.result)
    })

  const src = await openDb(sourceName)
  const storeNames = Array.from(src.objectStoreNames)
  const version = src.version
  const schemas: Array<{
    name: string
    keyPath: string | string[] | null
    autoIncrement: boolean
    indexes: Array<{
      name: string
      keyPath: string | string[]
      unique: boolean
      multiEntry: boolean
    }>
    entries: Array<{ key: IDBValidKey; value: unknown }>
  }> = []

  try {
    if (storeNames.length > 0) {
      const tx = src.transaction(storeNames, 'readonly')
      for (const name of storeNames) {
        const store = tx.objectStore(name)
        const indexes = Array.from(store.indexNames).map((idxName) => {
          const idx = store.index(idxName)
          return {
            name: idx.name,
            keyPath: idx.keyPath,
            unique: idx.unique,
            multiEntry: idx.multiEntry
          }
        })
        const entries = await new Promise<Array<{ key: IDBValidKey; value: unknown }>>(
          (resolve, reject) => {
            const items: Array<{ key: IDBValidKey; value: unknown }> = []
            const cursorReq = store.openCursor()
            cursorReq.onerror = () => reject(cursorReq.error)
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result
              if (!cursor) {
                resolve(items)
                return
              }
              items.push({ key: cursor.key, value: cursor.value })
              cursor.continue()
            }
          }
        )
        schemas.push({
          name,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes,
          entries
        })
      }
    }
  } finally {
    src.close()
  }

  const dst = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(targetName, version)
    req.onerror = () => reject(req.error ?? new Error(`Failed to create IndexedDB ${targetName}`))
    req.onupgradeneeded = () => {
      const db = req.result
      for (const schema of schemas) {
        if (!db.objectStoreNames.contains(schema.name)) {
          const store = db.createObjectStore(schema.name, {
            ...(schema.keyPath !== null ? { keyPath: schema.keyPath } : {}),
            autoIncrement: schema.autoIncrement
          })
          for (const idx of schema.indexes) {
            store.createIndex(idx.name, idx.keyPath, {
              unique: idx.unique,
              multiEntry: idx.multiEntry
            })
          }
        }
      }
    }
    req.onsuccess = () => resolve(req.result)
  })

  try {
    if (schemas.length > 0) {
      const tx = dst.transaction(
        schemas.map((s) => s.name),
        'readwrite'
      )
      await new Promise<void>((resolve, reject) => {
        tx.onerror = () => reject(tx.error)
        tx.oncomplete = () => resolve()
        for (const schema of schemas) {
          const store = tx.objectStore(schema.name)
          for (const entry of schema.entries) {
            if (schema.keyPath !== null) {
              store.put(entry.value)
            } else {
              store.put(entry.value, entry.key)
            }
          }
        }
      })
    }
  } finally {
    dst.close()
  }
}

export interface CreateIosSessionStorageOptions {
  /** Native shuvix root path (used to resolve `VACUUM INTO` absolute target path). */
  getShuvixPath?: () => string
}

export function createIosSessionStorage(
  knownPreviewStorages: Set<string>,
  options?: CreateIosSessionStorageOptions
): {
  openStorage(sessionId: string): Promise<Storage>
  storageExists(sessionId: string): Promise<boolean>
  deleteStorage(sessionId: string): Promise<void>
  copyStorage(fromSessionId: string, toSessionId: string): Promise<void>
} {
  return {
    async openStorage(sessionId) {
      if (Capacitor.isNativePlatform()) {
        const database = await openIosSqliteDatabase(iosSessionSqlitePath(sessionId))
        return await SqliteStorage.open(database)
      }
      knownPreviewStorages.add(sessionId)
      return await IndexedDbStorage.open(previewStorageName(sessionId))
    },

    async storageExists(sessionId) {
      if (Capacitor.isNativePlatform()) {
        return await iosSqliteDatabaseExists(iosSessionSqlitePath(sessionId))
      }
      return knownPreviewStorages.has(sessionId)
    },

    async deleteStorage(sessionId) {
      if (Capacitor.isNativePlatform()) {
        await deleteIosSqliteDatabase(iosSessionSqlitePath(sessionId))
        return
      }
      knownPreviewStorages.delete(sessionId)
      await IndexedDbStorage.delete(previewStorageName(sessionId))
    },

    async copyStorage(fromSessionId, toSessionId) {
      if (Capacitor.isNativePlatform()) {
        const base = (options?.getShuvixPath?.() ?? '').replace(/\/+$/, '')
        if (!base) throw new Error('Native shuvixPath unavailable for session storage copy')
        const destAbs = `${base}/${iosSessionSqlitePath(toSessionId)}`
        const db = await openIosSqliteDatabase(iosSessionSqlitePath(fromSessionId))
        try {
          await db.run('VACUUM INTO ?', destAbs)
        } finally {
          await db.close()
        }
        return
      }
      await copyIndexedDbDatabase(
        previewStorageName(fromSessionId),
        previewStorageName(toSessionId)
      )
      knownPreviewStorages.add(toSessionId)
    }
  }
}
