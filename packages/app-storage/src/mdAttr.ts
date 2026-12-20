/**
 * Shared `md_attrs` storage & `MdMetaStore` rules (v31/v44).
 *
 * Stores frontmatter fill values (`ns='fm'`) and disable switches (`ns='meta', key='enabled'`)
 * keyed by `shuvix-id` (`objectId`) across desktop (better-sqlite3) and iOS (ShuviXSqlitePlugin / preview).
 */
import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import {
  MD_ATTR_NAMESPACES,
  MD_ENABLED_KEY,
  MD_FM_FILL_KEYS,
  isJsonValue,
  type MdAttrNamespace,
  type MdObjectKind
} from '@shuvix/chat-protocol/mdMeta'

export interface MdAttrRow {
  objectId: string
  scope: string
  ns: string
  key: string
  value: string
  updatedAt: number
}

export interface MdAttr {
  objectId: string
  scope: string
  ns: MdAttrNamespace
  key: string
  value: unknown
  updatedAt: number
}

export interface MdAttrKey {
  objectId: string
  scope?: string
  ns: MdAttrNamespace
  key: string
}

export const MD_ATTR_SQL = {
  findAll: 'SELECT objectId, scope, ns, key, value, updatedAt FROM md_attrs',
  findByObject:
    'SELECT objectId, scope, ns, key, value, updatedAt FROM md_attrs WHERE objectId = ?',
  upsert: `INSERT INTO md_attrs (objectId, scope, ns, key, value, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (objectId, scope, ns, key)
       DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`,
  delete: 'DELETE FROM md_attrs WHERE objectId = ? AND scope = ? AND ns = ? AND key = ?',
  deleteByObject: 'DELETE FROM md_attrs WHERE objectId = ?'
} as const

export function decodeMdAttrRow(row: MdAttrRow): MdAttr | null {
  if (!(MD_ATTR_NAMESPACES as readonly string[]).includes(row.ns)) return null
  let value: unknown
  try {
    value = JSON.parse(row.value)
  } catch {
    return null
  }
  return { ...row, ns: row.ns as MdAttrNamespace, value }
}

export function validateMdAttrWrite(attr: MdAttrKey & { value: unknown }): void {
  if (!(MD_ATTR_NAMESPACES as readonly string[]).includes(attr.ns)) {
    throw new Error(`md_attrs: unknown namespace '${attr.ns}'`)
  }
  if (!isJsonValue(attr.value)) {
    throw new Error(`md_attrs: value for '${attr.key}' is not representable as JSON`)
  }
}

export interface AsyncMdAttrRepository {
  findAll(): Promise<MdAttr[]>
  upsert(attr: MdAttrKey & { value: unknown }, updatedAt: number): Promise<void>
  delete(key: MdAttrKey): Promise<boolean>
  deleteByObject(objectId: string): Promise<number>
}

export class MdAttrSqliteDao implements AsyncMdAttrRepository {
  constructor(private readonly db: SqliteDatabase) {}

  async findAll(): Promise<MdAttr[]> {
    const rows = await this.db.all<MdAttrRow>(MD_ATTR_SQL.findAll)
    return rows.map(decodeMdAttrRow).filter((a): a is MdAttr => a !== null)
  }

  async upsert(attr: MdAttrKey & { value: unknown }, updatedAt: number): Promise<void> {
    validateMdAttrWrite(attr)
    await this.db.run(
      MD_ATTR_SQL.upsert,
      attr.objectId,
      attr.scope ?? '',
      attr.ns,
      attr.key,
      JSON.stringify(attr.value),
      updatedAt
    )
  }

  async delete(key: MdAttrKey): Promise<boolean> {
    return (
      (await this.db.runCounted(
        MD_ATTR_SQL.delete,
        key.objectId,
        key.scope ?? '',
        key.ns,
        key.key
      )) > 0
    )
  }

  async deleteByObject(objectId: string): Promise<number> {
    return await this.db.runCounted(MD_ATTR_SQL.deleteByObject, objectId)
  }
}

export class InMemoryMdAttrDao implements AsyncMdAttrRepository {
  private readonly rows = new Map<string, MdAttr>()

  private keyOf(k: MdAttrKey): string {
    return `${k.objectId}\0${k.scope ?? ''}\0${k.ns}\0${k.key}`
  }

  async findAll(): Promise<MdAttr[]> {
    return [...this.rows.values()].map((r) => ({ ...r }))
  }

  async upsert(attr: MdAttrKey & { value: unknown }, updatedAt: number): Promise<void> {
    validateMdAttrWrite(attr)
    this.rows.set(this.keyOf(attr), {
      objectId: attr.objectId,
      scope: attr.scope ?? '',
      ns: attr.ns,
      key: attr.key,
      value: attr.value,
      updatedAt
    })
  }

  async delete(key: MdAttrKey): Promise<boolean> {
    return this.rows.delete(this.keyOf(key))
  }

  async deleteByObject(objectId: string): Promise<number> {
    let n = 0
    for (const [k, row] of this.rows) {
      if (row.objectId === objectId) {
        this.rows.delete(k)
        n += 1
      }
    }
    return n
  }
}

/**
 * Shared async `MdMetaStore` with synchronous confirmed snapshot reads (`fillFor`, `isDisabled`).
 */
export class AsyncMdMetaStore {
  private readonly snapshot = new Map<string, MdAttr[]>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly repo: AsyncMdAttrRepository,
    private readonly now: () => number = Date.now
  ) {}

  async initialize(): Promise<void> {
    await this.reload()
  }

  private async reload(): Promise<void> {
    const all = await this.repo.findAll()
    this.snapshot.clear()
    for (const attr of all) {
      const list = this.snapshot.get(attr.objectId)
      if (list) list.push(attr)
      else this.snapshot.set(attr.objectId, [attr])
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private rows(objectId: string): MdAttr[] {
    return this.snapshot.get(objectId) ?? []
  }

  fillFor(objectId: string, kind: MdObjectKind): Record<string, unknown> | undefined {
    const allowed = MD_FM_FILL_KEYS[kind]
    if (allowed.length === 0) return undefined
    const fill: Record<string, unknown> = {}
    for (const attr of this.rows(objectId)) {
      if (attr.scope === '' && attr.ns === 'fm' && allowed.includes(attr.key)) {
        fill[attr.key] = attr.value
      }
    }
    return Object.keys(fill).length > 0 ? fill : undefined
  }

  isDisabled(objectId: string): boolean {
    return this.rows(objectId).some(
      (attr) =>
        attr.scope === '' &&
        attr.ns === 'meta' &&
        attr.key === MD_ENABLED_KEY &&
        attr.value === false
    )
  }

  setFill(objectId: string, key: string, value: unknown): Promise<void> {
    return this.enqueue(async () => {
      await this.repo.upsert({ objectId, ns: 'fm', key, value }, this.now())
      await this.reload()
    })
  }

  unsetFill(objectId: string, key: string): Promise<boolean> {
    return this.enqueue(async () => {
      const removed = await this.repo.delete({ objectId, ns: 'fm', key })
      if (removed) await this.reload()
      return removed
    })
  }

  setEnabled(objectId: string, enabled: boolean): Promise<boolean> {
    return this.enqueue(async () => {
      if (enabled === !this.isDisabled(objectId)) return false
      if (enabled) {
        await this.repo.delete({ objectId, ns: 'meta', key: MD_ENABLED_KEY })
      } else {
        await this.repo.upsert(
          { objectId, ns: 'meta', key: MD_ENABLED_KEY, value: false },
          this.now()
        )
      }
      await this.reload()
      return true
    })
  }
}
