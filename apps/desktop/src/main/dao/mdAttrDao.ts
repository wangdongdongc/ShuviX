import {
  MD_ATTR_SQL,
  decodeMdAttrRow,
  validateMdAttrWrite,
  type MdAttrRow
} from '@shuvix/app-storage'
import { BaseDao } from './database'
import type { MdAttr, MdAttrKey } from './types'

/**
 * Desktop synchronous DAO over `md_attrs`, sharing SQL & validation with `@shuvix/app-storage`.
 */
export class MdAttrDao extends BaseDao {
  findAll(): MdAttr[] {
    const rows = this.stmt(MD_ATTR_SQL.findAll).all() as MdAttrRow[]
    return rows.map(decodeMdAttrRow).filter((attr): attr is MdAttr => attr !== null)
  }

  findByObject(objectId: string): MdAttr[] {
    const rows = this.stmt(MD_ATTR_SQL.findByObject).all(objectId) as MdAttrRow[]
    return rows.map(decodeMdAttrRow).filter((attr): attr is MdAttr => attr !== null)
  }

  upsert(attr: MdAttrKey & { value: unknown }): void {
    validateMdAttrWrite(attr)
    this.stmt(MD_ATTR_SQL.upsert).run(
      attr.objectId,
      attr.scope ?? '',
      attr.ns,
      attr.key,
      JSON.stringify(attr.value),
      Date.now()
    )
  }

  delete(key: MdAttrKey): boolean {
    const result = this.stmt(MD_ATTR_SQL.delete).run(key.objectId, key.scope ?? '', key.ns, key.key)
    return result.changes > 0
  }

  deleteByObject(objectId: string): number {
    return this.stmt(MD_ATTR_SQL.deleteByObject).run(objectId).changes
  }
}

export const mdAttrDao = new MdAttrDao()
