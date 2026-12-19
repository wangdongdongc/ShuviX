import { migrateAppDatabase } from '@shuvix/app-storage'
import { openIosSqliteDatabase, type IosSqliteDatabase } from './iosSqlite'

let appDatabase: Promise<IosSqliteDatabase> | null = null

/**
 * The native iOS central application database. Fresh installs create the shared frozen-v44
 * schema; desktop v1–v44 history remains untouched and future migrations start at v45.
 */
export function openIosAppDatabase(): Promise<IosSqliteDatabase> {
  appDatabase ??= (async () => {
    const database = await openIosSqliteDatabase('shuvix.db')
    try {
      await migrateAppDatabase(database)
      return database
    } catch (error) {
      await database.close().catch(() => undefined)
      throw error
    }
  })()
  appDatabase.catch(() => {
    appDatabase = null
  })
  return appDatabase
}
