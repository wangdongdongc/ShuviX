import { FileLibrarySqliteDao, type SyncFileLibrarySqlite } from '@shuvix/app-storage'
import { BaseDao } from './database'
import type {
  LibraryItemRow,
  LibraryLinkRow,
  LibraryTimelineRow,
  NewLibraryItem
} from './types/library'
import type { LibraryLinkRelation, LibraryLinkTarget } from '@shuvix/chat-protocol/fileLibrary'

/**
 * 文件库的元数据（迁移 v41，docs/file-library-design.md §3）—— 委托给共享 `@shuvix/app-storage` 的
 * `FileLibrarySqliteDao`，桌面只提供事务与 SQLite 适配器。
 */
export class LibraryDao extends BaseDao {
  private shared(): FileLibrarySqliteDao {
    const adapter: SyncFileLibrarySqlite = {
      query: <T>(sql: string, params: readonly unknown[] = []): T[] =>
        this.stmt(sql).all(...params) as T[],
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = this.stmt(sql).run(...params)
        return { changes: Number(res.changes ?? 0) }
      }
    }
    return new FileLibrarySqliteDao(adapter)
  }

  findItem(id: string): LibraryItemRow | null {
    return this.shared().findItem(id)
  }

  findManagedBySha(sha256: string): LibraryItemRow | null {
    return this.shared().findManagedBySha(sha256)
  }

  findLinkedByPath(externalPath: string): LibraryItemRow | null {
    return this.shared().findLinkedByPath(externalPath)
  }

  touchLinked(id: string, size: number, now: number): void {
    this.transaction(() => this.shared().touchLinked(id, size, now))
  }

  convertToManaged(
    id: string,
    file: { fileName: string; sha256: string; size: number },
    now: number
  ): void {
    this.transaction(() => this.shared().convertToManaged(id, file, now))
  }

  findLinkedUnder(prefix: string): LibraryItemRow[] {
    return this.shared().findLinkedUnder(prefix)
  }

  itemsOfTarget(
    targetType: LibraryLinkTarget,
    targetId: string
  ): Array<LibraryItemRow & { relation: LibraryLinkRelation }> {
    return this.shared().itemsOfTarget(targetType, targetId)
  }

  timeline(limit: number): LibraryTimelineRow[] {
    return this.shared().timeline(limit)
  }

  insertItem(item: NewLibraryItem): void {
    this.transaction(() => this.shared().insertItem(item))
  }

  setDeletedAt(id: string, at: number | null, now: number): number {
    return this.shared().setDeletedAt(id, at, now)
  }

  purgeItem(id: string): void {
    this.transaction(() => this.shared().purgeItem(id))
  }

  listDeletedIds(): string[] {
    return this.shared().listDeletedIds()
  }

  addLink(link: LibraryLinkRow): void {
    this.shared().addLink(link)
  }

  replaceDerivedLinks(
    targetType: LibraryLinkTarget,
    targetId: string,
    relation: LibraryLinkRelation,
    itemIds: string[],
    now: number
  ): string[] {
    return this.transaction(() =>
      this.shared().replaceDerivedLinks(targetType, targetId, relation, itemIds, now)
    )
  }

  linksOfItem(itemId: string): LibraryLinkRow[] {
    return this.shared().linksOfItem(itemId)
  }

  itemIdsOfTarget(targetType: LibraryLinkTarget, targetId: string): string[] {
    return this.shared().itemIdsOfTarget(targetType, targetId)
  }

  isLinked(
    itemId: string,
    targetType: LibraryLinkTarget,
    targetId: string,
    relations?: readonly LibraryLinkRelation[]
  ): boolean {
    return this.shared().isLinked(itemId, targetType, targetId, relations)
  }

  deleteLinksOfTarget(targetType: LibraryLinkTarget, targetId: string): number {
    return this.shared().deleteLinksOfTarget(targetType, targetId)
  }

  copyLinksOfTarget(targetType: LibraryLinkTarget, fromId: string, toId: string): number {
    return this.shared().copyLinksOfTarget(targetType, fromId, toId)
  }

  transaction<T>(fn: () => T): T {
    const db = this.db as unknown as {
      exec(sql: string): void
      inTransaction?: boolean
      isTransaction?: boolean
    }
    if (db.inTransaction || db.isTransaction) return fn()
    db.exec('BEGIN')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
}

export const libraryDao = new LibraryDao()
