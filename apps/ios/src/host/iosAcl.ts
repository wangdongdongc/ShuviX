import { Capacitor } from '@capacitor/core'
import {
  AsyncSessionAclService,
  InMemorySessionAclDao,
  SessionAclSqliteDao,
  type AclReconcilePlan,
  type AsyncSessionAclHostDeps,
  type AsyncSessionAclRepository
} from '@shuvix/app-storage'
import type { AclEntry, AclKind, PathAccess } from '@shuvix/chat-protocol/sessionAcl'
import { openIosAppDatabase } from './iosAppDatabase'
import { readHostText, writeHostText } from './iosNativeFs'

export const IOS_ACL_PREVIEW_FILE = 'ios-acl.json'

class PreviewFileSessionAclDao implements AsyncSessionAclRepository {
  private readonly mem = new InMemorySessionAclDao()

  async load(): Promise<void> {
    const raw = await readHostText(IOS_ACL_PREVIEW_FILE)
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        await this.mem.insertBatch(parsed as AclEntry[])
      }
    } catch {
      // ignore invalid preview file
    }
  }

  private async save(): Promise<void> {
    const all = await this.mem.findAll()
    await writeHostText(IOS_ACL_PREVIEW_FILE, JSON.stringify(all))
  }

  findAll(): Promise<AclEntry[]> {
    return this.mem.findAll()
  }

  findBySession(sessionId: string): Promise<AclEntry[]> {
    return this.mem.findBySession(sessionId)
  }

  async insert(entry: AclEntry): Promise<void> {
    await this.mem.insert(entry)
    await this.save()
  }

  async updateAccess(
    sessionId: string,
    id: string,
    access: PathAccess,
    at: number
  ): Promise<boolean> {
    const changed = await this.mem.updateAccess(sessionId, id, access, at)
    if (changed) await this.save()
    return changed
  }

  async deleteById(sessionId: string, id: string): Promise<boolean> {
    const changed = await this.mem.deleteById(sessionId, id)
    if (changed) await this.save()
    return changed
  }

  findSessionsByTarget(kind: AclKind, target: string): Promise<string[]> {
    return this.mem.findSessionsByTarget(kind, target)
  }

  async deleteByTarget(kind: AclKind, target: string): Promise<number> {
    const n = await this.mem.deleteByTarget(kind, target)
    if (n > 0) await this.save()
    return n
  }

  async deleteBySession(sessionId: string): Promise<number> {
    const n = await this.mem.deleteBySession(sessionId)
    if (n > 0) await this.save()
    return n
  }

  async applyReconcile(sessionId: string, plan: AclReconcilePlan): Promise<void> {
    if (plan.toDelete.length === 0 && plan.toUpdate.length === 0 && plan.toInsert.length === 0) {
      return
    }
    await this.mem.applyReconcile(sessionId, plan)
    await this.save()
  }

  async insertBatch(entries: readonly AclEntry[]): Promise<void> {
    if (entries.length === 0) return
    await this.mem.insertBatch(entries)
    await this.save()
  }
}

export async function createIosSessionAclService(
  deps: AsyncSessionAclHostDeps
): Promise<AsyncSessionAclService> {
  const isNative = Capacitor.isNativePlatform()
  let repo: AsyncSessionAclRepository
  if (isNative) {
    repo = new SessionAclSqliteDao(await openIosAppDatabase())
  } else {
    const previewRepo = new PreviewFileSessionAclDao()
    await previewRepo.load()
    repo = previewRepo
  }
  const service = new AsyncSessionAclService(repo, deps)
  await service.initialize()
  return service
}
