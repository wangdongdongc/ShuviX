import type { SqliteDatabase, SqliteExecutor } from '@earendil-works/chord/sqlite'
import { APP_SCHEMA_BASELINE, APP_SCHEMA_VERSION } from './schemaBaseline'

export { APP_SCHEMA_BASELINE, APP_SCHEMA_VERSION } from './schemaBaseline'

export interface AppSchemaMigration {
  readonly version: number
  readonly description: string
  up(db: SqliteExecutor): Promise<void>
}

/** Post-baseline migrations, starting at v45. Desktop v1–v44 remain frozen history. */
export const APP_SCHEMA_MIGRATIONS: readonly AppSchemaMigration[] = [
  {
    version: 45,
    description: '远程资源 SSH 托管主机凭据表（ssh_credentials）',
    async up(db) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS ssh_credentials (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL DEFAULT '',
          port INTEGER NOT NULL DEFAULT 22,
          username TEXT NOT NULL DEFAULT '',
          authType TEXT NOT NULL DEFAULT 'key',
          privateKey TEXT NOT NULL DEFAULT '',
          passphrase TEXT NOT NULL DEFAULT '',
          password TEXT NOT NULL DEFAULT '',
          jumpHostId TEXT REFERENCES ssh_credentials(id) ON DELETE SET NULL,
          description TEXT NOT NULL DEFAULT '',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        )
      `)
    }
  },
  {
    version: 46,
    description: 'HTTP 凭据表（http_credentials，SecretBox 加密 secret）',
    async up(db) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS http_credentials (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL DEFAULT 'bearer',
          host TEXT NOT NULL,
          pathPrefix TEXT NOT NULL DEFAULT '',
          username TEXT NOT NULL DEFAULT '',
          headerName TEXT NOT NULL DEFAULT '',
          secret TEXT NOT NULL DEFAULT '',
          httpsOnly INTEGER NOT NULL DEFAULT 1,
          enabled INTEGER NOT NULL DEFAULT 1,
          description TEXT NOT NULL DEFAULT '',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_http_credentials_scope ON http_credentials(host, pathPrefix);
      `)
    }
  },
  {
    version: 47,
    description:
      '种子内置网络搜索 MCP 服务器（web_search，桌面与移动端共用；撞名自定义行让位改名）',
    async up(db) {
      await db.exec(`
        UPDATE mcp_servers
        SET name = CASE
          WHEN NOT EXISTS (SELECT 1 FROM mcp_servers WHERE name = 'web_search-custom')
            THEN 'web_search-custom'
          ELSE 'web_search-custom-' || id
        END,
        updatedAt = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE name = 'web_search' AND id != 'builtin-mcp-web-search';

        INSERT OR IGNORE INTO mcp_servers
          (id, name, type, command, args, env, url, headers, isEnabled, isBuiltin, cachedTools, metadata, createdAt, updatedAt)
        VALUES (
          'builtin-mcp-web-search',
          'web_search',
          'inproc',
          '',
          '[]',
          '{}',
          '',
          '{}',
          1,
          1,
          '[]',
          '{}',
          CAST(strftime('%s', 'now') AS INTEGER) * 1000,
          CAST(strftime('%s', 'now') AS INTEGER) * 1000
        );
      `)
    }
  }
]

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
