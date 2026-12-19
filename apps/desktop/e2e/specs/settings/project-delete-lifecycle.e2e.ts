/**
 * DEL-06 隔离实例中的项目删除生命周期：
 *   p1 含 root+child 成员、bot（仅 workProject=p1 引用 + 子会话）、p2 成员、用户知识库与项目知识库；
 *   注入项目存储删除失败时 0 个 project.changed 且项目保留；恢复后重试成功，恰 1 个 project.changed
 *   且回调内 getById/ list 已无 p1。
 *   p1 成员会话行 / 转写 / 工具结果 / artifacts 被清理；bot、bot 子会话、p2 成员与两处知识库字节不变。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sleep, until } from '../../harness/cdp'
import { launchApp, type E2EApp } from '../../harness/launch'
import {
  createAgentSession,
  createProject,
  seedProjectKnowledgeBase,
  seedKnowledgeBase,
  sqlLit,
  sqlite,
  sqliteJson,
  waitRendererReady,
  writeBotMd
} from '../../harness/seed'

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
  projectId: string | null
  parentId: string | null
  workingDirectory?: string
  settings: { workProject?: string; workingDirectory?: string }
}

describe('DEL-06 隔离桌面实例项目删除（成员/ bot / 知识库 / 失败注入与事件）', () => {
  it('失败注入 0 事件且项目保留；重试成功后成员清理、bot 与 p2 保留、知识库字节不变、恰 1 次 project.changed', async () => {
    const dir1 = join(app.home, 'del06-project-p1')
    const dir2 = join(app.home, 'del06-project-p2')
    mkdirSync(dir1, { recursive: true })
    mkdirSync(dir2, { recursive: true })

    const p1 = await createProject(app.main, { name: 'DEL-06 P1', path: dir1, systemPrompt: 'p1' })
    const p2 = await createProject(app.main, { name: 'DEL-06 P2', path: dir2, systemPrompt: 'p2' })
    const p1Shot = await app.main.eval<{ id: string; path: string }>(
      `window.api.project.getById(${JSON.stringify(p1.id)})`
    )

    const userKbDir = seedKnowledgeBase(app, 'del06-user', [{ path: 'a.md', title: 'User A' }])
    const projectKbDir = seedProjectKnowledgeBase(app, p1.id, [
      { path: 'b.md', title: 'Project B' }
    ])
    const userFile = join(userKbDir, 'a.md')
    const projectFile = join(projectKbDir, 'b.md')
    const userBytes = readFileSync(userFile)
    const projectBytes = readFileSync(projectFile)

    writeBotMd(app, 'helper')

    const root = await createAgentSession(app.main, { projectId: p1.id, title: 'DEL06-root' })
    const child = await app.main.eval<string>(
      `window.api.session.create({ parentId: ${JSON.stringify(root.sid)}, title: 'DEL06-child' }).then((s) => s.id)`
    )
    await app.main.eval(
      `window.api.agent.getInfo(${JSON.stringify(child)}, { ensure: true }).then((info) => Boolean(info))`
    )
    const p2Member = await createAgentSession(app.main, { projectId: p2.id, title: 'DEL06-p2' })
    const botId = await app.main.eval<string>(
      `window.api.session.create({ title: 'DEL06-bot', bot: 'helper', workProject: ${JSON.stringify(p1.id)} }).then((s) => s.id)`
    )
    const botChild = await app.main.eval<string>(
      `window.api.session.create({ parentId: ${JSON.stringify(botId)}, title: 'DEL06-bot-child' }).then((s) => s.id)`
    )
    // ensureDefaultModel + ensure 打开的会话已有转写存储；补上工具结果与 artifacts 目录用于断言清理
    for (const sid of [root.sid, child]) {
      const toolDir = join(app.userData, 'tool_results', sid)
      mkdirSync(toolDir, { recursive: true })
      writeFileSync(join(toolDir, 'result.txt'), sid)
      const artifactDir = join(app.home, '.shuvix', 'artifacts', sid)
      mkdirSync(artifactDir, { recursive: true })
      writeFileSync(join(artifactDir, 'note.md'), sid)
    }
    const sessionDir = join(app.userData, 'data', 'sessions')
    expect(existsSync(join(sessionDir, `${root.sid}.sqlite`))).toBe(true)
    expect(existsSync(join(sessionDir, `${child}.sqlite`))).toBe(true)

    await app.main.eval(`(() => {
      window.__del06Events = []
      window.__del06Off = window.api.events.subscribe(async (event) => {
        if (event.type !== 'project.changed') return
        const project = await window.api.project.getById(${JSON.stringify(p1.id)})
        const list = await window.api.project.list()
        window.__del06Events.push({
          byId: project ? project.id : null,
          listIds: list.map((row) => row.id)
        })
      })
      return true
    })()`)

    // 注入项目存储删除失败（SQLite trigger）：0 事件、项目保留
    sqlite(
      app.home,
      `CREATE TRIGGER del06_block_delete BEFORE DELETE ON projects
       WHEN OLD.id = ${sqlLit(p1.id)}
       BEGIN SELECT RAISE(ABORT, 'del06 blocked'); END`
    )
    const failure = await app.main.eval<string | null>(
      `window.api.project.delete({ id: ${JSON.stringify(p1.id)} }).then(
         () => null,
         (error) => String(error && error.message ? error.message : error)
       )`
    )
    expect(failure).toContain('del06 blocked')
    await sleep(300)
    expect(await app.main.eval<number>('window.__del06Events.length')).toBe(0)
    expect(
      await app.main.eval<string | null>(
        `window.api.project.getById(${JSON.stringify(p1.id)}).then((p) => (p ? p.id : null))`
      )
    ).toBe(p1.id)

    // 恢复存储后重试：成功并恰发 1 次 project.changed
    sqlite(app.home, 'DROP TRIGGER del06_block_delete')
    await expect(
      app.main.eval(`window.api.project.delete({ id: ${JSON.stringify(p1.id)} }).then((r) => r)`)
    ).resolves.toEqual({ success: true })
    await until(
      async () => ((await app.main.eval<number>('window.__del06Events.length')) >= 1 ? true : null),
      'project.changed event'
    )
    await sleep(300)
    const events =
      await app.main.eval<Array<{ byId: string | null; listIds: string[] }>>('window.__del06Events')
    expect(events).toHaveLength(1)
    expect(events[0].byId).toBeNull()
    expect(events[0].listIds).not.toContain(p1.id)

    const getSession = (sid: string): Promise<SessionShot | null> =>
      app.main.eval(`window.api.session.getById(${JSON.stringify(sid)})`)

    // 成员被清理；bot、bot 子会话与 p2 成员存活
    expect(await getSession(root.sid)).toBeNull()
    expect(await getSession(child)).toBeNull()
    expect((await getSession(p2Member.sid))?.id).toBe(p2Member.sid)
    const bot = await getSession(botId)
    expect(bot).toMatchObject({
      id: botId,
      projectId: null,
      settings: { workProject: p1.id }
    })
    expect(bot?.settings.workingDirectory).toBe(p1Shot.path)
    expect(bot?.workingDirectory).toBe(p1Shot.path)
    const botChildShot = await getSession(botChild)
    expect(botChildShot?.id).toBe(botChild)
    expect(botChildShot?.settings.workProject).toBe(p1.id)
    expect(botChildShot?.workingDirectory).toBe(p1Shot.path)

    // 项目列表与 SQL 行
    expect(await app.main.eval(`window.api.project.getById(${JSON.stringify(p1.id)})`)).toBeNull()
    const activeIds = await app.main.eval<string[]>(
      'window.api.project.list().then((list) => list.map((row) => row.id))'
    )
    expect(activeIds).not.toContain(p1.id)
    expect(activeIds).toContain(p2.id)
    expect(
      sqliteJson<{ id: string }>(app.home, `SELECT id FROM projects ORDER BY id`).map(
        (row) => row.id
      )
    ).toEqual(expect.arrayContaining([p2.id]))
    const sessionRows = sqliteJson<{ id: string }>(
      app.home,
      `SELECT id FROM sessions WHERE id IN (${[root.sid, child, p2Member.sid, botId, botChild].map(sqlLit).join(', ')})`
    ).map((row) => row.id)
    expect(sessionRows).not.toContain(root.sid)
    expect(sessionRows).not.toContain(child)
    expect(sessionRows).toEqual(expect.arrayContaining([p2Member.sid, botId, botChild]))

    // 用户知识库与项目知识库字节不变
    expect(existsSync(userFile)).toBe(true)
    expect(readFileSync(userFile)).toEqual(userBytes)
    expect(existsSync(projectFile)).toBe(true)
    expect(readFileSync(projectFile)).toEqual(projectBytes)

    // 成员转写 / 工具结果 / artifacts 清理；保留会话不受影响
    for (const sid of [root.sid, child]) {
      expect(existsSync(join(sessionDir, `${sid}.sqlite`))).toBe(false)
      expect(existsSync(join(app.userData, 'tool_results', sid))).toBe(false)
      expect(existsSync(join(app.home, '.shuvix', 'artifacts', sid))).toBe(false)
    }
    expect(existsSync(join(sessionDir, `${p2Member.sid}.sqlite`))).toBe(true)

    await app.main.eval('window.__del06Off?.()')
  })
})
