/**
 * ADM-DESK-E2E-02 隔离 Electron 两真实进程（同一假 HOME / SQLite）：
 *
 *   进程 1：建 p1/p2 与成员，删除 p1，确认 getById 为空且 SQL 无 projectId=p1 行；quit() 等进程自行退出后
 *           保留 HOME，停机期间向 SQL 种入两条 legacy 孤儿行（projectId=旧 p1 id）。
 *   进程 2（新 PID）：旧 id session.create 被拒、updateProject 返回 { success: false } 且不落孤儿；
 *           孤儿父行派生、session.fork 被拒；向 null / 真实 p2 迁出修复成功；无项目 / p2 的创建、改名、
 *           unread、扩展能力、知识库等无关写成功；最终 SQL 无指向旧 id 的残留。
 */
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { launchApp, type E2EApp } from '../../harness/launch'
import { createProject, sqlLit, sqlite, sqliteJson, waitRendererReady } from '../../harness/seed'

interface SessionShot {
  id: string
  title: string
  projectId: string | null
  settings: { enabledTools?: string[]; knowledgeBases?: string[] }
}

const ORPHAN_ONE = 'ADM-ORPHAN-ONE'
const ORPHAN_TWO = 'ADM-ORPHAN-TWO'
const ORPHAN_CHILD_TITLE = 'ADM-ORPHAN-CHILD'

let first: E2EApp | undefined
let second: E2EApp | undefined
let keptHome = ''

afterAll(async () => {
  if (second) await second.stop()
  else if (first) await first.stop()
  else if (keptHome) rmSync(keptHome, { recursive: true, force: true })
})

describe('ADM-DESK-E2E-02 两真实进程重开后的成员准入与 legacy 孤儿修复', () => {
  it('进程 1 删除项目后退出；进程 2 新 PID 拒绝旧 id 新建/派生/fork，孤儿迁出成功，SQL 无残留', async () => {
    first = await launchApp()
    await waitRendererReady(first.main)
    const pid1 = first.pid
    keptHome = first.home
    const p1Dir = join(keptHome, 'adm-reopen-p1')
    const p2Dir = join(keptHome, 'adm-reopen-p2')
    mkdirSync(p1Dir, { recursive: true })
    mkdirSync(p2Dir, { recursive: true })
    const p1 = await createProject(first.main, { name: 'ADM-REOPEN P1', path: p1Dir })
    const p2 = await createProject(first.main, { name: 'ADM-REOPEN P2', path: p2Dir })
    const old = p1.id

    const member = await first.main.eval<string>(
      `window.api.session.create({ projectId: ${JSON.stringify(old)}, title: 'ADM-REOPEN-member' }).then((s) => s.id)`
    )
    const p2Member = await first.main.eval<string>(
      `window.api.session.create({ projectId: ${JSON.stringify(p2.id)}, title: 'ADM-REOPEN-p2' }).then((s) => s.id)`
    )
    await expect(
      first.main.eval(`window.api.project.delete({ id: ${JSON.stringify(old)} })`)
    ).resolves.toEqual({ success: true })
    expect(
      await first.main.eval(`window.api.project.getById(${JSON.stringify(old)}).then((p) => p)`)
    ).toBeNull()
    expect(
      await first.main.eval(`window.api.session.getById(${JSON.stringify(member)})`)
    ).toBeNull()
    expect(
      sqliteJson<{ id: string }>(
        keptHome,
        `SELECT id FROM sessions WHERE projectId = ${sqlLit(old)}`
      )
    ).toEqual([])

    // 进程真正退出（quit 等自行退出），保留 HOME
    const outcome = await first.quit()
    expect(outcome, first.output().slice(-2000)).toMatchObject({ exited: true, jsExited: true })
    await first.stop({ keepHome: true })
    first = undefined

    // 停机期间向 SQL 种入两条 legacy 孤儿行（projectId=旧 p1 id）
    const insertOrphan = (id: string, title: string): string =>
      `INSERT INTO sessions (id, title, projectId, parentId, settings, createdAt, updatedAt, lastActiveAt, storageKind)
       VALUES (${sqlLit(id)}, ${sqlLit(title)}, ${sqlLit(old)}, NULL, '{"enabledTools":[]}', 1, 1, 1, 'durable-sqlite-1');`
    sqlite(keptHome, insertOrphan(ORPHAN_ONE, 'ADM orphan one'))
    sqlite(keptHome, insertOrphan(ORPHAN_TWO, 'ADM orphan two'))

    second = await launchApp({ home: keptHome })
    await waitRendererReady(second.main)
    expect(second.pid).not.toBe(pid1)
    const main = second.main

    // 旧 id 新建 / 移入失败且不留孤儿
    const staleCreate = await main.eval<{ ok: boolean; message?: string }>(`(async () => {
      try {
        const s = await window.api.session.create({
          projectId: ${JSON.stringify(old)},
          title: 'ADM-REOPEN-stale-create'
        })
        return { ok: true, id: s.id }
      } catch (error) {
        return { ok: false, message: String(error && error.message ? error.message : error) }
      }
    })()`)
    expect(staleCreate.ok).toBe(false)
    expect(staleCreate.message).toMatch(/being deleted|no longer exists/)

    const normal = await main.eval<SessionShot>(
      `window.api.session.create({ title: 'ADM-REOPEN-normal' })`
    )
    await expect(
      main.eval(
        `window.api.session.updateProject({ id: ${JSON.stringify(normal.id)}, projectId: ${JSON.stringify(old)} })`
      )
    ).resolves.toEqual({ success: false })
    expect(
      await main.eval<SessionShot>(`window.api.session.getById(${JSON.stringify(normal.id)})`)
    ).toMatchObject({ id: normal.id, projectId: null })

    // legacy 孤儿父行派生被拒
    const derive = await main.eval<{ ok: boolean; message?: string }>(`(async () => {
      try {
        const s = await window.api.session.create({
          parentId: ${JSON.stringify(ORPHAN_ONE)},
          title: ${JSON.stringify(ORPHAN_CHILD_TITLE)}
        })
        return { ok: true, id: s.id }
      } catch (error) {
        return { ok: false, message: String(error && error.message ? error.message : error) }
      }
    })()`)
    expect(derive.ok).toBe(false)
    expect(derive.message).toMatch(/being deleted|no longer exists/)
    expect(
      sqliteJson<{ id: string }>(
        keptHome,
        `SELECT id FROM sessions WHERE title = ${sqlLit(ORPHAN_CHILD_TITLE)}`
      )
    ).toEqual([])

    // legacy 孤儿 fork 返回失败且不落 fork 行
    const forkResult = await main.eval<{ success: boolean; reason?: string }>(
      `window.api.session.fork({ sessionId: ${JSON.stringify(ORPHAN_ONE)} })`
    )
    expect(forkResult.success).toBe(false)

    // 向 null 与真实 p2 迁出修复成功
    await expect(
      main.eval(
        `window.api.session.updateProject({ id: ${JSON.stringify(ORPHAN_ONE)}, projectId: null })`
      )
    ).resolves.toEqual({ success: true })
    await expect(
      main.eval(
        `window.api.session.updateProject({ id: ${JSON.stringify(ORPHAN_TWO)}, projectId: ${JSON.stringify(p2.id)} })`
      )
    ).resolves.toEqual({ success: true })
    expect(projectOfSql(keptHome, ORPHAN_ONE), 'legacy orphan migrated to null').toBeNull()
    expect(projectOfSql(keptHome, ORPHAN_TWO), 'legacy orphan migrated to p2').toBe(p2.id)

    // 无关写成功：无项目 / p2 创建、改名、unread、扩展能力、知识库
    const created = await main.eval<SessionShot>(
      `window.api.session.create({ title: 'ADM-REOPEN-created' })`
    )
    await expect(
      main.eval(
        `window.api.session.updateTitle({ id: ${JSON.stringify(created.id)}, title: 'ADM-REOPEN-renamed' })`
      )
    ).resolves.toEqual({ success: true })
    await expect(
      main.eval(`window.api.session.markUnread(${JSON.stringify(created.id)})`)
    ).resolves.toEqual({ success: true })
    await expect(
      main.eval(
        `window.api.session.updateEnabledTools({ id: ${JSON.stringify(created.id)}, enabledTools: ['mcp:reopen'] })`
      )
    ).resolves.toEqual({ success: true })
    await expect(
      main.eval(
        `window.api.session.updateKnowledgeBases({ id: ${JSON.stringify(created.id)}, knowledgeBases: ['reopen-kb'] })`
      )
    ).resolves.toEqual({ success: true })
    await expect(
      main.eval(
        `window.api.session.updateTitle({ id: ${JSON.stringify(p2Member)}, title: 'ADM-REOPEN-p2 renamed' })`
      )
    ).resolves.toEqual({ success: true })
    const createdShot = await main.eval<SessionShot>(
      `window.api.session.getById(${JSON.stringify(created.id)})`
    )
    expect(createdShot).toMatchObject({
      id: created.id,
      title: 'ADM-REOPEN-renamed',
      projectId: null,
      settings: { enabledTools: ['mcp:reopen'], knowledgeBases: ['reopen-kb'] }
    })
    expect(
      await main.eval<SessionShot>(`window.api.session.getById(${JSON.stringify(p2Member)})`)
    ).toMatchObject({ id: p2Member, title: 'ADM-REOPEN-p2 renamed', projectId: p2.id })

    // 最终 SQL：无指向旧 id 的残留，也无陈旧派生 / fork 行
    expect(
      sqliteJson<{ id: string }>(
        keptHome,
        `SELECT id FROM sessions WHERE projectId = ${sqlLit(old)}`
      )
    ).toEqual([])
    expect(
      sqliteJson<{ id: string }>(
        keptHome,
        `SELECT id FROM sessions WHERE title IN (${sqlLit('ADM-REOPEN-stale-create')}, ${sqlLit(ORPHAN_CHILD_TITLE)})`
      )
    ).toEqual([])
    expect(
      sqliteJson<{ id: string; projectId: string | null }>(
        keptHome,
        `SELECT id, projectId FROM sessions WHERE id = ${sqlLit(ORPHAN_ONE)}`
      )
    ).toEqual([{ id: ORPHAN_ONE, projectId: null }])
    expect(
      sqliteJson<{ id: string; projectId: string | null }>(
        keptHome,
        `SELECT id, projectId FROM sessions WHERE id = ${sqlLit(ORPHAN_TWO)}`
      )
    ).toEqual([{ id: ORPHAN_TWO, projectId: p2.id }])
  }, 180_000)
})

function projectOfSql(home: string, sessionId: string): string | null {
  const rows = sqliteJson<{ projectId: string | null }>(
    home,
    `SELECT projectId FROM sessions WHERE id = ${sqlLit(sessionId)}`
  )
  return rows[0]?.projectId ?? null
}
