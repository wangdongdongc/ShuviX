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

export function createIosSessionStorage(knownPreviewStorages: Set<string>): {
  openStorage(sessionId: string): Promise<Storage>
  storageExists(sessionId: string): Promise<boolean>
  deleteStorage(sessionId: string): Promise<void>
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
    }
  }
}
