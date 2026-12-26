/**
 * Shared File Library persistence & view projection (`library_items`, `library_versions`, `library_links`).
 *
 * Both desktop (`LibraryDao` / `libraryTimelineView`) and iOS (`iosLibrary`) call these
 * exact SQL queries and projection rules so file library metadata never diverges.
 */
import type { SqliteDatabase, SqliteValue } from '@earendil-works/chord/sqlite'
import type {
  LibraryItemInfo,
  LibraryItemKind,
  LibraryItemSource,
  LibraryLinkRelation,
  LibraryLinkTarget,
  LibraryTimelineEntry,
  LibraryTimelineResult
} from '@shuvix/chat-protocol/fileLibrary'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'

export interface SyncFileLibrarySqlite {
  query<T>(sql: string, params?: readonly unknown[]): T[]
  run(sql: string, params?: readonly unknown[]): { changes: number }
}

export interface LibraryItemRow {
  id: string
  name: string
  storage: 'managed' | 'linked'
  externalPath: string | null
  currentVersion: number
  kind: LibraryItemKind
  source: LibraryItemSource
  description: string | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  sha256: string
  size: number
  mime: string
  fileName: string
  width: number | null
  height: number | null
  durationMs: number | null
}

export interface NewLibraryItem {
  id: string
  name: string
  storage: 'managed' | 'linked'
  externalPath?: string
  kind: LibraryItemKind
  source: LibraryItemSource
  sha256: string
  size: number
  mime: string
  fileName: string
  width?: number
  height?: number
  createdAt: number
}

export interface LibraryLinkRow {
  itemId: string
  targetType: LibraryLinkTarget
  targetId: string
  relation: LibraryLinkRelation
  origin: 'derived' | 'manual'
  context: string | null
  createdAt: number
}

export interface LibraryTimelineRow extends LibraryItemRow {
  sessionId: string | null
  relation: LibraryLinkRelation | null
  at: number
}

const ITEM_COLUMNS = `i.id, i.name, i.storage, i.externalPath, i.currentVersion, i.kind, i.source, i.description,
  i.createdAt, i.updatedAt, i.deletedAt, v.sha256, v.size, v.mime, v.fileName, v.width, v.height, v.durationMs`

const ITEM_FROM = `library_items i JOIN library_versions v ON v.itemId = i.id AND v.version = i.currentVersion`

export const FILE_LIBRARY_SQL = {
  findItem: `SELECT ${ITEM_COLUMNS} FROM ${ITEM_FROM} WHERE i.id = ?`,
  findManagedBySha: `SELECT ${ITEM_COLUMNS} FROM ${ITEM_FROM}
       WHERE v.sha256 = ? AND i.storage = 'managed'
       ORDER BY i.createdAt ASC, i.id ASC LIMIT 1`,
  findLinkedByPath: `SELECT ${ITEM_COLUMNS} FROM ${ITEM_FROM}
       WHERE i.storage = 'linked' AND i.externalPath = ?
       ORDER BY i.createdAt ASC, i.id ASC LIMIT 1`,
  touchLinkedVersion: `UPDATE library_versions SET size = ?
         WHERE itemId = ? AND version = (SELECT currentVersion FROM library_items WHERE id = ?)`,
  touchLinkedItem: `UPDATE library_items SET updatedAt = ? WHERE id = ?`,
  convertToManagedVersion: `UPDATE library_versions SET fileName = ?, sha256 = ?, size = ?
         WHERE itemId = ? AND version = (SELECT currentVersion FROM library_items WHERE id = ?)`,
  convertToManagedItem: `UPDATE library_items SET storage = 'managed', externalPath = NULL, updatedAt = ? WHERE id = ?`,
  findLinkedUnder: `SELECT ${ITEM_COLUMNS} FROM ${ITEM_FROM}
       WHERE i.storage = 'linked' AND substr(i.externalPath, 1, ?) = ?`,
  itemsOfTarget: `SELECT ${ITEM_COLUMNS}, l.relation FROM ${ITEM_FROM}
       JOIN library_links l ON l.itemId = i.id
       WHERE l.targetType = ? AND l.targetId = ?`,
  timeline: `SELECT ${ITEM_COLUMNS}, l.targetId AS sessionId, l.relation AS relation,
              COALESCE(l.createdAt, i.createdAt) AS at
       FROM ${ITEM_FROM}
       LEFT JOIN library_links l ON l.itemId = i.id AND l.targetType = 'session'
       WHERE i.deletedAt IS NULL
       ORDER BY at DESC, i.id DESC LIMIT ?`,
  insertItem: `INSERT INTO library_items (id, name, storage, externalPath, currentVersion, kind, source, description,
           createdAt, updatedAt, deletedAt)
         VALUES (?, ?, ?, ?, 1, ?, ?, NULL, ?, ?, NULL)`,
  insertVersion: `INSERT INTO library_versions (itemId, version, sha256, size, mime, fileName, width, height, durationMs, createdAt)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  setDeletedAt: `UPDATE library_items SET deletedAt = ?, updatedAt = ? WHERE id = ?`,
  listDeletedIds: `SELECT id FROM library_items WHERE deletedAt IS NOT NULL`,
  addLink: `INSERT INTO library_links (itemId, targetType, targetId, relation, origin, context, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(itemId, targetType, targetId, relation) DO UPDATE SET context = excluded.context`,
  selectDerivedLinks: `SELECT itemId, createdAt FROM library_links
             WHERE targetType = ? AND targetId = ? AND relation = ? AND origin = 'derived'`,
  deleteDerivedLinks: `DELETE FROM library_links WHERE targetType = ? AND targetId = ? AND relation = ? AND origin = 'derived'`,
  itemExists: `SELECT 1 FROM library_items WHERE id = ?`,
  insertDerivedLink: `INSERT OR IGNORE INTO library_links (itemId, targetType, targetId, relation, origin, context, createdAt)
         VALUES (?, ?, ?, ?, 'derived', NULL, ?)`,
  linksOfItem: `SELECT itemId, targetType, targetId, relation, origin, context, createdAt FROM library_links
       WHERE itemId = ? ORDER BY createdAt ASC`,
  itemIdsOfTarget: `SELECT DISTINCT itemId FROM library_links WHERE targetType = ? AND targetId = ?`,
  linkRelations: `SELECT relation FROM library_links WHERE itemId = ? AND targetType = ? AND targetId = ?`,
  deleteLinksOfTarget: `DELETE FROM library_links WHERE targetType = ? AND targetId = ?`,
  copyLinksOfTarget: `INSERT OR IGNORE INTO library_links (itemId, targetType, targetId, relation, origin, context, createdAt)
       SELECT itemId, targetType, ?, relation, origin, context, createdAt FROM library_links
       WHERE targetType = ? AND targetId = ?`
} as const

const PURGE_CHILD_TABLES = [
  'library_versions',
  'library_item_categories',
  'library_item_tags',
  'library_item_fields',
  'library_links'
] as const

export function toLibraryItemInfo(row: LibraryItemRow): LibraryItemInfo {
  return {
    id: row.id,
    name: row.name,
    fileName: row.fileName,
    kind: row.kind,
    mime: row.mime,
    size: row.size,
    ...(row.width && row.height ? { width: row.width, height: row.height } : {}),
    storage: row.storage,
    source: row.source,
    createdAt: row.createdAt,
    ...(row.deletedAt ? { deletedAt: row.deletedAt } : {})
  }
}

export function clampLibraryTimelineLimit(limit = 400): number {
  return Math.max(1, Math.min(2000, limit))
}

export function buildLibraryTimelineEntries(
  rows: readonly LibraryTimelineRow[],
  isPresent: (row: LibraryTimelineRow) => boolean
): LibraryTimelineEntry[] {
  const seen = new Set<string>()
  const out: LibraryTimelineEntry[] = []
  for (const row of rows) {
    const key = `${row.id}\u0000${row.sessionId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      item: toLibraryItemInfo(row),
      sessionId: row.sessionId,
      relation: row.relation,
      at: row.at,
      ...(isPresent(row) ? {} : { missing: true })
    })
  }
  return out
}

export interface LibraryTimelineSessionLookup {
  title: string
  projectId: string | null
  workProject?: string | null
  notebookPath?: string | null
}

export function buildLibraryTimelineView(
  entries: LibraryTimelineEntry[],
  lookupSession: (sessionId: string) => LibraryTimelineSessionLookup | undefined,
  lookupProjectName: (projectId: string) => string | undefined
): LibraryTimelineResult {
  const sessions: LibraryTimelineResult['sessions'] = {}
  for (const entry of entries) {
    const id = entry.sessionId
    if (!id || Object.hasOwn(sessions, id)) continue
    const row = lookupSession(id)
    if (!row) continue
    const projectId = row.projectId ?? row.workProject ?? null
    const projectName =
      projectId && !isHiddenProjectId(projectId) ? lookupProjectName(projectId) : undefined
    sessions[id] = {
      title: row.title,
      ...(projectName ? { projectName } : {}),
      ...(row.notebookPath ? { notebook: true } : {})
    }
  }
  return { entries, sessions }
}

/** Synchronous SQLite DAO for desktop (`better-sqlite3` / `node:sqlite`). */
export class FileLibrarySqliteDao {
  constructor(private readonly db: SyncFileLibrarySqlite) {}

  findItem(id: string): LibraryItemRow | null {
    return this.db.query<LibraryItemRow>(FILE_LIBRARY_SQL.findItem, [id])[0] ?? null
  }

  findManagedBySha(sha256: string): LibraryItemRow | null {
    return this.db.query<LibraryItemRow>(FILE_LIBRARY_SQL.findManagedBySha, [sha256])[0] ?? null
  }

  findLinkedByPath(externalPath: string): LibraryItemRow | null {
    return (
      this.db.query<LibraryItemRow>(FILE_LIBRARY_SQL.findLinkedByPath, [externalPath])[0] ?? null
    )
  }

  touchLinked(id: string, size: number, now: number): void {
    this.db.run(FILE_LIBRARY_SQL.touchLinkedVersion, [size, id, id])
    this.db.run(FILE_LIBRARY_SQL.touchLinkedItem, [now, id])
  }

  convertToManaged(
    id: string,
    file: { fileName: string; sha256: string; size: number },
    now: number
  ): void {
    this.db.run(FILE_LIBRARY_SQL.convertToManagedVersion, [
      file.fileName,
      file.sha256,
      file.size,
      id,
      id
    ])
    this.db.run(FILE_LIBRARY_SQL.convertToManagedItem, [now, id])
  }

  findLinkedUnder(prefix: string): LibraryItemRow[] {
    return this.db.query<LibraryItemRow>(FILE_LIBRARY_SQL.findLinkedUnder, [prefix.length, prefix])
  }

  itemsOfTarget(
    targetType: LibraryLinkTarget,
    targetId: string
  ): Array<LibraryItemRow & { relation: LibraryLinkRelation }> {
    return this.db.query<LibraryItemRow & { relation: LibraryLinkRelation }>(
      FILE_LIBRARY_SQL.itemsOfTarget,
      [targetType, targetId]
    )
  }

  timeline(limit: number): LibraryTimelineRow[] {
    return this.db.query<LibraryTimelineRow>(FILE_LIBRARY_SQL.timeline, [limit])
  }

  insertItem(item: NewLibraryItem): void {
    this.db.run(FILE_LIBRARY_SQL.insertItem, [
      item.id,
      item.name,
      item.storage,
      item.externalPath ?? null,
      item.kind,
      item.source,
      item.createdAt,
      item.createdAt
    ])
    this.db.run(FILE_LIBRARY_SQL.insertVersion, [
      item.id,
      item.sha256,
      item.size,
      item.mime,
      item.fileName,
      item.width ?? null,
      item.height ?? null,
      item.createdAt
    ])
  }

  setDeletedAt(id: string, at: number | null, now: number): number {
    return this.db.run(FILE_LIBRARY_SQL.setDeletedAt, [at, now, id]).changes
  }

  purgeItem(id: string): void {
    for (const table of PURGE_CHILD_TABLES) {
      this.db.run(`DELETE FROM ${table} WHERE itemId = ?`, [id])
    }
    this.db.run('DELETE FROM library_items WHERE id = ?', [id])
  }

  listDeletedIds(): string[] {
    return this.db.query<{ id: string }>(FILE_LIBRARY_SQL.listDeletedIds).map((r) => r.id)
  }

  addLink(link: LibraryLinkRow): void {
    this.db.run(FILE_LIBRARY_SQL.addLink, [
      link.itemId,
      link.targetType,
      link.targetId,
      link.relation,
      link.origin,
      link.context,
      link.createdAt
    ])
  }

  replaceDerivedLinks(
    targetType: LibraryLinkTarget,
    targetId: string,
    relation: LibraryLinkRelation,
    itemIds: string[],
    now: number
  ): string[] {
    const before = new Map(
      this.db
        .query<{
          itemId: string
          createdAt: number
        }>(FILE_LIBRARY_SQL.selectDerivedLinks, [targetType, targetId, relation])
        .map((r) => [r.itemId, r.createdAt])
    )
    this.db.run(FILE_LIBRARY_SQL.deleteDerivedLinks, [targetType, targetId, relation])
    const written: string[] = []
    for (const id of itemIds) {
      if (this.db.query<Record<string, unknown>>(FILE_LIBRARY_SQL.itemExists, [id]).length === 0) {
        continue
      }
      this.db.run(FILE_LIBRARY_SQL.insertDerivedLink, [
        id,
        targetType,
        targetId,
        relation,
        before.get(id) ?? now
      ])
      written.push(id)
    }
    return written
  }

  linksOfItem(itemId: string): LibraryLinkRow[] {
    return this.db.query<LibraryLinkRow>(FILE_LIBRARY_SQL.linksOfItem, [itemId])
  }

  itemIdsOfTarget(targetType: LibraryLinkTarget, targetId: string): string[] {
    return this.db
      .query<{ itemId: string }>(FILE_LIBRARY_SQL.itemIdsOfTarget, [targetType, targetId])
      .map((r) => r.itemId)
  }

  isLinked(
    itemId: string,
    targetType: LibraryLinkTarget,
    targetId: string,
    relations?: readonly LibraryLinkRelation[]
  ): boolean {
    const rows = this.db.query<{ relation: LibraryLinkRelation }>(FILE_LIBRARY_SQL.linkRelations, [
      itemId,
      targetType,
      targetId
    ])
    return relations ? rows.some((r) => relations.includes(r.relation)) : rows.length > 0
  }

  deleteLinksOfTarget(targetType: LibraryLinkTarget, targetId: string): number {
    return this.db.run(FILE_LIBRARY_SQL.deleteLinksOfTarget, [targetType, targetId]).changes
  }

  copyLinksOfTarget(targetType: LibraryLinkTarget, fromId: string, toId: string): number {
    return this.db.run(FILE_LIBRARY_SQL.copyLinksOfTarget, [toId, targetType, fromId]).changes
  }
}

export interface AsyncFileLibraryStore {
  timeline(limit?: number): Promise<LibraryTimelineRow[]>
  deleteLinksOfTarget(targetType: LibraryLinkTarget, targetId: string): Promise<number>
  findItem(id: string): Promise<LibraryItemRow | null>
  insertItem(item: NewLibraryItem): Promise<void>
  addLink(link: LibraryLinkRow): Promise<void>
  copyLinksOfTarget(targetType: LibraryLinkTarget, fromId: string, toId: string): Promise<number>
}

/** Asynchronous SQLite DAO for iOS native `shuvix.db`. */
export class AsyncFileLibrarySqliteDao implements AsyncFileLibraryStore {
  constructor(private readonly db: SqliteDatabase) {}

  async timeline(limit = 400): Promise<LibraryTimelineRow[]> {
    return this.db.all<LibraryTimelineRow>(
      FILE_LIBRARY_SQL.timeline,
      clampLibraryTimelineLimit(limit)
    )
  }

  async deleteLinksOfTarget(targetType: LibraryLinkTarget, targetId: string): Promise<number> {
    return this.db.runCounted(FILE_LIBRARY_SQL.deleteLinksOfTarget, targetType, targetId)
  }

  async findItem(id: string): Promise<LibraryItemRow | null> {
    return (await this.db.get<LibraryItemRow>(FILE_LIBRARY_SQL.findItem, id)) ?? null
  }

  async insertItem(item: NewLibraryItem): Promise<void> {
    await this.db.run(
      FILE_LIBRARY_SQL.insertItem,
      item.id,
      item.name,
      item.storage,
      item.externalPath ?? null,
      item.kind,
      item.source,
      item.createdAt,
      item.createdAt
    )
    await this.db.run(
      FILE_LIBRARY_SQL.insertVersion,
      item.id,
      item.sha256,
      item.size,
      item.mime,
      item.fileName,
      item.width ?? null,
      item.height ?? null,
      item.createdAt
    )
  }

  async addLink(link: LibraryLinkRow): Promise<void> {
    await this.db.run(
      FILE_LIBRARY_SQL.addLink,
      link.itemId,
      link.targetType,
      link.targetId,
      link.relation,
      link.origin,
      link.context as SqliteValue,
      link.createdAt
    )
  }

  async copyLinksOfTarget(
    targetType: LibraryLinkTarget,
    fromId: string,
    toId: string
  ): Promise<number> {
    return await this.db.runCounted(FILE_LIBRARY_SQL.copyLinksOfTarget, toId, targetType, fromId)
  }
}

/** In-memory File Library store for iOS preview / unit tests. */
export class InMemoryFileLibraryDao implements AsyncFileLibraryStore {
  private readonly items = new Map<string, LibraryItemRow>()
  private readonly links: LibraryLinkRow[] = []

  async timeline(limit = 400): Promise<LibraryTimelineRow[]> {
    const rows: LibraryTimelineRow[] = []
    for (const item of this.items.values()) {
      if (item.deletedAt !== null) continue
      const sessionLinks = this.links.filter(
        (l) => l.itemId === item.id && l.targetType === 'session'
      )
      if (sessionLinks.length === 0) {
        rows.push({ ...item, sessionId: null, relation: null, at: item.createdAt })
      } else {
        for (const link of sessionLinks) {
          rows.push({
            ...item,
            sessionId: link.targetId,
            relation: link.relation,
            at: link.createdAt
          })
        }
      }
    }
    rows.sort((a, b) => (b.at !== a.at ? b.at - a.at : b.id.localeCompare(a.id)))
    return rows.slice(0, clampLibraryTimelineLimit(limit))
  }

  async deleteLinksOfTarget(targetType: LibraryLinkTarget, targetId: string): Promise<number> {
    let removed = 0
    for (let i = this.links.length - 1; i >= 0; i--) {
      if (this.links[i].targetType === targetType && this.links[i].targetId === targetId) {
        this.links.splice(i, 1)
        removed++
      }
    }
    return removed
  }

  async findItem(id: string): Promise<LibraryItemRow | null> {
    return this.items.get(id) ?? null
  }

  async insertItem(item: NewLibraryItem): Promise<void> {
    this.items.set(item.id, {
      id: item.id,
      name: item.name,
      storage: item.storage,
      externalPath: item.externalPath ?? null,
      currentVersion: 1,
      kind: item.kind,
      source: item.source,
      description: null,
      createdAt: item.createdAt,
      updatedAt: item.createdAt,
      deletedAt: null,
      sha256: item.sha256,
      size: item.size,
      mime: item.mime,
      fileName: item.fileName,
      width: item.width ?? null,
      height: item.height ?? null,
      durationMs: null
    })
  }

  async addLink(link: LibraryLinkRow): Promise<void> {
    const existing = this.links.find(
      (l) =>
        l.itemId === link.itemId &&
        l.targetType === link.targetType &&
        l.targetId === link.targetId &&
        l.relation === link.relation
    )
    if (existing) {
      existing.context = link.context
    } else {
      this.links.push({ ...link })
    }
  }

  async copyLinksOfTarget(
    targetType: LibraryLinkTarget,
    fromId: string,
    toId: string
  ): Promise<number> {
    let inserted = 0
    for (const link of [...this.links]) {
      if (link.targetType !== targetType || link.targetId !== fromId) continue
      const dup = this.links.some(
        (l) =>
          l.itemId === link.itemId &&
          l.targetType === targetType &&
          l.targetId === toId &&
          l.relation === link.relation
      )
      if (dup) continue
      this.links.push({ ...link, targetId: toId })
      inserted++
    }
    return inserted
  }
}
