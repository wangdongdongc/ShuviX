import { SESSION_ACL_SQL, decodeSessionAclRow, type SessionAclRow } from '@shuvix/app-storage'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import { BaseDao } from './database'

/**
 * Desktop synchronous DAO over `session_acl`, sharing SQL & row decoding with `@shuvix/app-storage`.
 */
export class SessionAclDao extends BaseDao {
  findBySession(sessionId: string): AclEntry[] {
    const rows = this.stmt(SESSION_ACL_SQL.findBySession).all(sessionId) as SessionAclRow[]
    return rows.map(decodeSessionAclRow).filter((entry): entry is AclEntry => entry !== null)
  }

  insert(entry: AclEntry): void {
    this.stmt(SESSION_ACL_SQL.insert).run(
      entry.id,
      entry.sessionId,
      entry.kind,
      entry.target,
      entry.access,
      entry.source,
      entry.sourceKey,
      entry.createdAt,
      entry.updatedAt
    )
  }

  updateAccess(sessionId: string, id: string, access: AclEntry['access'], at: number): boolean {
    return this.stmt(SESSION_ACL_SQL.updateAccess).run(access, at, sessionId, id).changes > 0
  }

  deleteById(sessionId: string, id: string): boolean {
    return this.stmt(SESSION_ACL_SQL.deleteById).run(sessionId, id).changes > 0
  }

  findSessionsByTarget(kind: AclEntry['kind'], target: string): string[] {
    const rows = this.stmt(SESSION_ACL_SQL.findSessionsByTarget).all(kind, target) as Array<{
      sessionId: string
    }>
    return rows.map((r) => r.sessionId)
  }

  deleteByTarget(kind: AclEntry['kind'], target: string): number {
    return this.stmt(SESSION_ACL_SQL.deleteByTarget).run(kind, target).changes
  }

  deleteBySession(sessionId: string): number {
    return this.stmt(SESSION_ACL_SQL.deleteBySession).run(sessionId).changes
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

export const sessionAclDao = new SessionAclDao()
