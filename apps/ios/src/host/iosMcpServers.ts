/**
 * iOS MCP Server persistence adapter over shared `@shuvix/app-storage` (`AsyncMcpServerSqliteDao`
 * on native `shuvix.db`, `InMemoryMcpServerDao` on browser preview).
 */
import { Capacitor } from '@capacitor/core'
import {
  AsyncMcpServerSqliteDao,
  InMemoryMcpServerDao,
  type AsyncMcpServerStore
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'

export async function createIosMcpServerStore(): Promise<AsyncMcpServerStore> {
  if (Capacitor.isNativePlatform()) {
    const db = await openIosAppDatabase()
    return new AsyncMcpServerSqliteDao(db)
  }
  return new InMemoryMcpServerDao()
}
