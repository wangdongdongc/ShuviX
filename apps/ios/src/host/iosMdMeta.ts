import { Capacitor } from '@capacitor/core'
import { AsyncMdMetaStore, InMemoryMdAttrDao, MdAttrSqliteDao } from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'

export async function createIosMdMetaStore(): Promise<AsyncMdMetaStore> {
  const isNative = Capacitor.isNativePlatform()
  const repo = isNative ? new MdAttrSqliteDao(await openIosAppDatabase()) : new InMemoryMdAttrDao()
  const store = new AsyncMdMetaStore(repo)
  await store.initialize()
  return store
}
