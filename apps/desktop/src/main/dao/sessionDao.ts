import { BaseDao } from './database'
import { buildJsonPatch } from './utils'
import { storageKindOf, type SessionStorageKind } from '@shuvix/chat-protocol/sessionStorageKind'
import type { Session, SessionSettings } from './types'

/** DB 原始行类型（JSON 字段在 DB 中为字符串） */
type SessionRow = Omit<Session, 'settings'> & { settings: string }

/** 安全解析 JSON，失败返回空对象 */
function safeParse<T>(json: string | undefined | null): T {
  try {
    return JSON.parse(json || '{}')
  } catch {
    return {} as T
  }
}

/** 将 DB 行的 JSON 字符串字段解析为类型化对象 */
function parseRow(row: SessionRow): Session {
  return { ...row, settings: safeParse<SessionSettings>(row.settings) }
}

/**
 * Session DAO — 会话表的纯数据访问操作
 */
export class SessionDao extends BaseDao {
  /** 获取所有会话，按用户最后动手时间倒序 */
  findAll(): Session[] {
    const rows = this.stmt(
      'SELECT * FROM sessions ORDER BY lastActiveAt DESC'
    ).all() as SessionRow[]
    return rows.map(parseRow)
  }

  /** 根据 ID 获取单个会话 */
  findById(id: string): Session | undefined {
    const row = this.stmt('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined
    return row ? parseRow(row) : undefined
  }

  /** 按需查询：只 SELECT 指定字段，JSON 字段仅在需要时解析 */
  pick<K extends keyof Session>(id: string, fields: K[]): Pick<Session, K> | undefined {
    const columns = fields.map((f) => String(f)).join(', ')
    const row = this.stmt(`SELECT ${columns} FROM sessions WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined
    if (!row) return undefined
    const result = { ...row } as Record<string, unknown>
    if ('settings' in row) {
      result.settings = safeParse<SessionSettings>(row.settings as string)
    }
    return result as Pick<Session, K>
  }

  /**
   * 从 settings JSON 中按需提取指定字段（无需解析整个 JSON）。
   *
   * 用 `->` 而不是 `json_extract`：`->` 对任何值都回它的 **JSON 文本**（字符串带引号、true 是
   * `true`），逐个 `JSON.parse` 就得到原本的类型。`json_extract` 回的是 SQL 值 —— 对象与数组
   * 是 JSON 文本、布尔是 1 / 0、字符串是裸文本，调用方分不清一段文本本来是字符串还是对象：
   * 从前只把 `[` 开头的再解析一遍，对象值（`chromeTab`）于是一律以字符串回来，形态判定全判成「不是」。
   * 缺键仍是 null。
   */
  pickSettings<K extends keyof SessionSettings>(
    id: string,
    keys: K[]
  ): Pick<SessionSettings, K> | undefined {
    const selects = keys.map((k) => `settings -> '$.${String(k)}' as ${String(k)}`).join(', ')
    const row = this.stmt(`SELECT ${selects} FROM sessions WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined
    if (!row) return undefined
    for (const k of keys) {
      const v = row[String(k)]
      if (typeof v === 'string') row[String(k)] = JSON.parse(v)
    }
    return row as Pick<SessionSettings, K>
  }

  /** 插入会话 */
  insert(session: Session): void {
    this.stmt(
      'INSERT INTO sessions (id, title, projectId, parentId, storageKind, settings, createdAt, updatedAt, lastActiveAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      session.id,
      session.title,
      session.projectId,
      session.parentId,
      storageKindOf(session),
      JSON.stringify(session.settings),
      session.createdAt,
      session.updatedAt,
      session.lastActiveAt
    )
  }

  /** 更新标题和账本时间（updatedAt）。不 bump lastActiveAt。 */
  updateTitle(id: string, title: string): void {
    this.stmt('UPDATE sessions SET title = ?, updatedAt = ? WHERE id = ?').run(
      title,
      Date.now(),
      id
    )
  }

  /** 账本时间：只 bump updatedAt。lastActiveAt 只在用户消息入账时 touchActive。 */
  touch(id: string): void {
    this.stmt('UPDATE sessions SET updatedAt = ? WHERE id = ?').run(Date.now(), id)
  }

  /** 用户在这条会话上动手。不 bump updatedAt。 */
  touchActive(id: string): void {
    this.stmt('UPDATE sessions SET lastActiveAt = ? WHERE id = ?').run(Date.now(), id)
  }

  /** 更新会话所属项目 */
  updateProjectId(id: string, projectId: string | null): void {
    this.stmt('UPDATE sessions SET projectId = ?, updatedAt = ? WHERE id = ?').run(
      projectId,
      Date.now(),
      id
    )
  }

  /**
   * 换这条会话的存储类型。调用方两处，语义同一：会话从此是一条全新的新格式会话，什么都不带过去 ——
   * 不是迁移。
   *  - 「清空一条旧格式会话」（裁决 PIN-22）：旧转写已删；
   *  - 启动切换（services/legacySwitchover）：绑着文件的旧格式会话原地重置，`.jsonl` 留在盘上
   *    （不再读它，删 / 清空这条会话时随 deleteSessionStorage 一起删）。
   */
  updateStorageKind(id: string, storageKind: SessionStorageKind): void {
    this.stmt('UPDATE sessions SET storageKind = ?, updatedAt = ? WHERE id = ?').run(
      storageKind,
      Date.now(),
      id
    )
  }

  /** 查找指定项目下的所有会话 */
  findByProjectId(projectId: string): Session[] {
    const rows = this.stmt(
      'SELECT * FROM sessions WHERE projectId = ? ORDER BY lastActiveAt DESC'
    ).all(projectId) as SessionRow[]
    return rows.map(parseRow)
  }

  /**
   * 更新会话级配置（patch 语义：仅更新传入的字段，其余保留）。
   * 恒 bump updatedAt（账本）；不 bump lastActiveAt。
   */
  updateSettings(id: string, patch: SessionSettings): void {
    const { setClauses, values } = buildJsonPatch(patch as Record<string, unknown>)
    if (!setClauses) return
    this.db
      .prepare(
        `UPDATE sessions SET settings = json_set(COALESCE(settings, '{}'), ${setClauses}), updatedAt = ? WHERE id = ?`
      )
      .run(...values, Date.now(), id)
  }

  /** Atomically patch settings for several sessions in one short SQLite transaction. */
  updateSettingsForIds(ids: readonly string[], patch: SessionSettings): void {
    if (ids.length === 0) return
    const { setClauses, values } = buildJsonPatch(patch as Record<string, unknown>)
    if (!setClauses) return
    const statement = this.db.prepare(
      `UPDATE sessions SET settings = json_set(COALESCE(settings, '{}'), ${setClauses}), updatedAt = ? WHERE id = ?`
    )
    const apply = this.db.transaction((targets: readonly string[]) => {
      const now = Date.now()
      for (const id of targets) statement.run(...values, now, id)
    })
    apply(ids)
  }

  /** 查找项目内绑定了指定 md 文件的笔记本会话（知识库等载体项目：一文件至多一会话） */
  findByProjectAndNotebookPath(projectId: string, notebookPath: string): Session | undefined {
    const row = this.stmt(
      "SELECT * FROM sessions WHERE projectId = ? AND json_extract(settings, '$.notebookPath') = ? LIMIT 1"
    ).get(projectId, notebookPath) as SessionRow | undefined
    return row ? parseRow(row) : undefined
  }

  /**
   * 某存储类型下、`settings.notebookPath` 非空的会话（创建序）—— 启动切换找「绑着文件的旧格式会话」。
   *
   * `<> ''` 同时排除缺键（NULL）与空串（「非空即为笔记本会话」）。`json_valid` 包在 CASE 里先判：
   * 一行坏 JSON 会让 `json_extract` 把整条 SELECT 抛掉，而 WHERE 里的 AND 不保证求值次序，CASE 保证。
   */
  findByStorageKindWithNotebookPath(storageKind: string): Session[] {
    const rows = this.stmt(
      `SELECT * FROM sessions
        WHERE storageKind = ?
          AND (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.notebookPath') END) <> ''
        ORDER BY createdAt ASC`
    ).all(storageKind) as SessionRow[]
    return rows.map(parseRow)
  }

  /**
   * 某存储类型下、`settings.chromeTab` 是个对象的会话（创建序）—— 启动切换找旧格式的 Chrome 标签页会话。
   * 只是候选：字段全不全由调用方经 `chromeTabOf` 判（与侧栏、清扫、归属核对同一判定）。坏 JSON 同上跳过。
   */
  findByStorageKindWithChromeTab(storageKind: string): Session[] {
    const rows = this.stmt(
      `SELECT * FROM sessions
        WHERE storageKind = ?
          AND (CASE WHEN json_valid(settings) THEN json_type(settings, '$.chromeTab') END) = 'object'
        ORDER BY createdAt ASC`
    ).all(storageKind) as SessionRow[]
    return rows.map(parseRow)
  }

  /**
   * 某会话的直接子会话（创建序）。子会话只有一层，所以「直接子」就是全部后代。
   * 排序按 createdAt 升序：侧栏与工具的 list 都要求「先开的在上面」，
   * 而 findAll 的 lastActiveAt 倒序会让一组子会话每跑一轮就重排一次。
   */
  findChildren(parentId: string): Session[] {
    const rows = this.stmt('SELECT * FROM sessions WHERE parentId = ? ORDER BY createdAt ASC').all(
      parentId
    ) as SessionRow[]
    return rows.map(parseRow)
  }

  /**
   * 有没有会话的 `settings.workingDirectory` 正是 `dir`（会话 fork 与临时会话的子会话共用别的会话的临时工作区：删除时判断它还有没有
   * 人用）。坏 JSON 的行跳过，理由同 findByStorageKindWithNotebookPath。
   */
  existsWithWorkingDirectory(dir: string): boolean {
    const row = this.stmt(
      `SELECT 1 FROM sessions
        WHERE (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.workingDirectory') END) = ?
        LIMIT 1`
    ).get(dir)
    return row !== undefined
  }

  /** 有没有会话的 `settings.tempDirOwner` 正是 `owner`（fork 借着它的临时目录：删除时判断还有没有人用）。坏 JSON 的行跳过 */
  existsWithTempDirOwner(owner: string): boolean {
    const row = this.stmt(
      `SELECT 1 FROM sessions
        WHERE (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.tempDirOwner') END) = ?
        LIMIT 1`
    ).get(owner)
    return row !== undefined
  }

  /** 删除会话。日历索引行由 sessionService.delete 显式清（FK CASCADE 未开）。 */
  deleteById(id: string): void {
    this.stmt('DELETE FROM sessions WHERE id = ?').run(id)
  }
}

export const sessionDao = new SessionDao()
