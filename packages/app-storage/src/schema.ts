import type { SqliteDatabase, SqliteExecutor } from '@earendil-works/chord/sqlite'
import { APP_SCHEMA_BASELINE, APP_SCHEMA_VERSION } from './schemaBaseline'

export { APP_SCHEMA_BASELINE, APP_SCHEMA_VERSION } from './schemaBaseline'

export interface AppSchemaMigration {
  readonly version: number
  readonly description: string
  up(db: SqliteExecutor): Promise<void>
}

/** Post-baseline migrations, starting at v45. Desktop v1–v44 remain frozen history. */
export const APP_SCHEMA_MIGRATIONS: readonly AppSchemaMigration[] = []

async function userVersion(db: SqliteExecutor): Promise<number> {
  const row = await db.get<{ user_version: number | bigint }>('PRAGMA user_version')
  return Number(row?.user_version ?? 0)
}

/** Initialize a fresh database at the frozen v44 baseline, then apply shared migrations. */
export async function migrateAppDatabase(db: SqliteDatabase): Promise<number> {
  let current = await userVersion(db)
  if (current === 0) {
    await db.transaction(async (transaction) => {
      for (const statement of APP_SCHEMA_BASELINE) {
        await transaction.exec(statement)
      }
      await transaction.exec(`PRAGMA user_version = ${APP_SCHEMA_VERSION}`)
    })
    current = APP_SCHEMA_VERSION
  } else if (current < APP_SCHEMA_VERSION) {
    throw new Error(
      `Central schema v${current} predates the shared baseline; run the desktop legacy migrations first`
    )
  }

  for (const migration of APP_SCHEMA_MIGRATIONS) {
    if (migration.version <= current) continue
    if (migration.version !== current + 1) {
      throw new Error(
        `Central schema migration must be sequential: v${current} → v${migration.version}`
      )
    }
    await db.transaction(async (transaction) => {
      await migration.up(transaction)
      await transaction.exec(`PRAGMA user_version = ${migration.version}`)
    })
    current = migration.version
  }

  const latest = APP_SCHEMA_MIGRATIONS.at(-1)?.version ?? APP_SCHEMA_VERSION
  if (current > latest) {
    throw new Error(`Central schema version ${current} is newer than supported version ${latest}`)
  }
  return current
}
