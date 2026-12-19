/**
 * ADM-DESK-E2E-01 隔离实例真 API：项目删除后陈旧 projectId 不能新建/移入，无关会话写不被阻断。
 *
 *   p1 含成员、p2 含成员、无项目普通会话；删除 p1（真实 sessionService.delete 生命周期）成功后：
 *   - 用旧 p1 id 调 session.create 必须 reject；session.updateProject 移入返回 { success: false }；
 *   - 无项目/p2 会话的创建、改名、updateEnabledTools、updateKnowledgeBases 都成功；
 *   - SQL sessions 表不存在任何 projectId=旧 id 的行，也没有陈旧新建留下的孤儿行。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, type E2EApp } from '../../harness/launch'
import { createProject, sqlLit, sqliteJson, waitRendererReady } from '../../harness/seed'

let app: E2EApp

beforeAll(async () => {
  app = await launchApp()
  await waitRendererReady(app.main)
}, 120_000)

afterAll(async () => {
  await app?.stop()
})

interface SessionShot {
  id: string
  title: string
  projectId: string | null
  settings: { enabledTools?: string[]; knowledgeBases?: string[] }
}

describe('ADM-DESK-E2E-01 删除后陈旧项目 id 的成员准入', () => {
  it('旧 id 新建/移入被拒；无关会话创建/改名/设置成功；SQL 无 p1 孤儿行', async () => {
    const p1Dir = join(app.home, 'adm-e2e-p1')
    const p2Dir = join(app.home, 'adm-e2e-p2')
    mkdirSync(p1Dir, { recursive: true })
    mkdirSync(p2Dir, { recursive: true })
    const p1 = await createProject(app.main, { name: 'ADM-E2E P1', path: p1Dir })
    const p2 = await createProject(app.main, { name: 'ADM-E2E P2', path: p2Dir })
    const old = p1.id

    const member = await app.main.eval<string>(
      `window.api.session.create({ projectId: ${JSON.stringify(p1.id)}, title: 'ADM-member' }).then((s) => s.id)`
    )
    const p2Member = await app.main.eval<string>(
      `window.api.session.create({ projectId: ${JSON.stringify(p2.id)}, title: 'ADM-p2-member' }).then((s) => s.id)`
    )
    const normal = await app.main.eval<string>(
      `window.api.session.create({ title: 'ADM-normal' }).then((s) => s.id)`
    )

    await expect(
      app.main.eval(`window.api.project.delete({ id: ${JSON.stringify(old)} })`)
    ).resolves.toEqual({ success: true })
    expect(
      await app.main.eval(`window.api.project.getById(${JSON.stringify(old)}).then((p) => p)`)
    ).toBeNull()
    expect(await app.main.eval(`window.api.session.getById(${JSON.stringify(member)})`)).toBeNull()

    // 旧 id 新建必须 reject，且不留下任何行
    const staleCreate = await app.main.eval<{ ok: boolean; message?: string }>(`(async () => {
      try {
        const s = await window.api.session.create({
          projectId: ${JSON.stringify(old)},
          title: 'ADM-stale-create'
        })
        return { ok: true, id: s.id }
      } catch (error) {
        return { ok: false, message: String(error && error.message ? error.message : error) }
      }
    })()`)
    expect(staleCreate.ok).toBe(false)
    expect(staleCreate.message).toMatch(/being deleted|no longer exists/)

    // 旧 id 移入必须返回 success false，原归属不变
    await expect(
      app.main.eval(
        `window.api.session.updateProject({ id: ${JSON.stringify(normal)}, projectId: ${JSON.stringify(old)} })`
      )
    ).resolves.toEqual({ success: false })
    expect(
      await app.main.eval<SessionShot>(`window.api.session.getById(${JSON.stringify(normal)})`)
    ).toMatchObject({ id: normal, projectId: null })

    // 无关写：创建、改名、扩展能力、知识库都成功（无项目与 p2 成员）
    const created = await app.main.eval<SessionShot>(
      `window.api.session.create({ title: 'ADM-created' })`
    )
    await expect(
      app.main.eval(
        `window.api.session.updateTitle({ id: ${JSON.stringify(created.id)}, title: 'ADM-created-renamed' })`
      )
    ).resolves.toEqual({ success: true })
    await expect(
      app.main.eval(
        `window.api.session.updateEnabledTools({ id: ${JSON.stringify(created.id)}, enabledTools: ['mcp:admission'] })`
      )
    ).resolves.toEqual({ success: true })
    await expect(
      app.main.eval(
        `window.api.session.updateKnowledgeBases({ id: ${JSON.stringify(created.id)}, knowledgeBases: ['admission-kb'] })`
      )
    ).resolves.toEqual({ success: true })
    await expect(
      app.main.eval(
        `window.api.session.updateTitle({ id: ${JSON.stringify(p2Member)}, title: 'ADM-p2-renamed' })`
      )
    ).resolves.toEqual({ success: true })

    const createdShot = await app.main.eval<SessionShot>(
      `window.api.session.getById(${JSON.stringify(created.id)})`
    )
    expect(createdShot).toMatchObject({
      id: created.id,
      title: 'ADM-created-renamed',
      projectId: null,
      settings: { enabledTools: ['mcp:admission'], knowledgeBases: ['admission-kb'] }
    })
    expect(
      await app.main.eval<SessionShot>(`window.api.session.getById(${JSON.stringify(p2Member)})`)
    ).toMatchObject({ id: p2Member, title: 'ADM-p2-renamed', projectId: p2.id })

    // SQL：无任何引用旧 p1 id 的会话行，也无陈旧新建/移入留下的孤儿
    expect(
      sqliteJson<{ id: string }>(
        app.home,
        `SELECT id FROM sessions WHERE projectId = ${sqlLit(old)}`
      )
    ).toEqual([])
    expect(
      sqliteJson<{ id: string }>(
        app.home,
        `SELECT id FROM sessions WHERE title = 'ADM-stale-create'`
      )
    ).toEqual([])
    const normalRow = sqliteJson<{ id: string; projectId: string | null }>(
      app.home,
      `SELECT id, projectId FROM sessions WHERE id = ${sqlLit(normal)}`
    )
    expect(normalRow).toEqual([{ id: normal, projectId: null }])
  })
})
