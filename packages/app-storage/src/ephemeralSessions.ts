/**
 * 宿主共享的临时（纯内存）会话存储底座 —— 桌面与 iOS 的临时会话（含知识库管理员会话）共用：
 * 行数据、pi-durable `MemoryStorage` 与已退役 id 集合全在内存 Map 里，不写任何 SQLite/JSON 目录。
 */
import { MemoryStorage, type Storage } from '@earendil-works/pi-durable'

export class EphemeralSessionStore<R> {
  readonly rows = new Map<string, R>()
  readonly storages = new Map<string, MemoryStorage>()
  readonly retired = new Set<string>()

  has(id: string): boolean {
    return this.rows.has(id)
  }

  clearRowsForTests(): void {
    this.rows.clear()
    this.retired.clear()
  }
}

/** 关闭是空操作（存储归 store 管、活到会话删除为止），其余原样转发的内存存储视图 */
export function retainedStorageView(storage: MemoryStorage): Storage {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === 'close') return async () => {}
      const value: unknown = Reflect.get(target, prop, target)
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value
    }
  })
}

/** 取临时会话的纯内存存储（首次建 MemoryStorage）的 retained 视图（宿主 SessionHostDeps.openStorage 用） */
export function ephemeralStorageView<R>(
  store: EphemeralSessionStore<R>,
  sessionId: string
): Storage {
  let mem = store.storages.get(sessionId)
  if (!mem) {
    mem = new MemoryStorage()
    store.storages.set(sessionId, mem)
  }
  return retainedStorageView(mem)
}
