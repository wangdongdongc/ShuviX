/**
 * iOS File Library adapter over shared `@shuvix/app-storage` (`AsyncFileLibrarySqliteDao` on native
 * `shuvix.db`, `InMemoryFileLibraryDao` on browser preview) with pure Web Crypto SHA-256 ingest.
 */
import { Capacitor } from '@capacitor/core'
import {
  AsyncFileLibrarySqliteDao,
  InMemoryFileLibraryDao,
  toLibraryItemInfo,
  type AsyncFileLibraryStore
} from '@shuvix/app-storage'
import {
  libraryKindOf,
  libraryMarkdown,
  sanitizeLibraryFileName,
  type LibraryAddParams,
  type LibraryAddResult
} from '@shuvix/chat-protocol/fileLibrary'
import { openIosAppDatabase } from './iosAppDatabase'
import { writeHostText } from './iosNativeFs'

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function addIosLibraryItem(
  store: AsyncFileLibraryStore,
  params: LibraryAddParams
): Promise<LibraryAddResult> {
  const item = params.item
  if (item.kind !== 'bytes' || !item.name) {
    return {
      ok: false,
      name: '',
      reason: 'refused',
      message: 'Only byte uploads are supported on iOS'
    }
  }
  const rawBytes = base64ToBytes(item.dataBase64)
  const fileName = sanitizeLibraryFileName(item.name)
  const sha = await sha256Hex(rawBytes)
  const id = `lib_${sha.slice(0, 16)}`
  const now = Date.now()
  const mime = item.mimeType || 'application/octet-stream'
  const kind = libraryKindOf(mime, fileName)

  const existing = await store.findItem(id)
  if (!existing) {
    await writeHostText(`library/files/${id}/${fileName}.b64`, item.dataBase64)
    await store.insertItem({
      id,
      name: fileName,
      storage: 'managed',
      kind,
      source: params.source ?? 'import',
      sha256: sha,
      size: rawBytes.byteLength,
      mime,
      fileName,
      createdAt: now
    })
  }
  const saved = (await store.findItem(id))!
  if (params.sessionId) {
    await store.addLink({
      itemId: id,
      targetType: 'session',
      targetId: params.sessionId,
      relation: 'sent',
      origin: 'derived',
      context: null,
      createdAt: now
    })
  }
  const info = toLibraryItemInfo(saved)
  return {
    ok: true,
    item: info,
    reused: Boolean(existing),
    markdown: libraryMarkdown({
      itemId: info.id,
      fileName: info.fileName,
      originalName: params.label ?? item.name,
      image: info.kind === 'image'
    })
  }
}

export async function createIosFileLibraryStore(): Promise<AsyncFileLibraryStore> {
  if (Capacitor.isNativePlatform()) {
    const db = await openIosAppDatabase()
    return new AsyncFileLibrarySqliteDao(db)
  }
  return new InMemoryFileLibraryDao()
}
