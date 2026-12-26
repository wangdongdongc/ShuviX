/**
 * iOS 宿主注册表与技能桥接集成单测（IOS-SK-01..04 / IOS-OV-01..04 / IOS-RN-01..07 / IOS-BT-01..04）：
 *
 * 完整实现 `iosNativeFs` 四个方法（`readHostText` / `writeHostText` / `removeHostFile` / `listHostDir`），
 * 覆盖重建 `createIosWindowApi()` 的跨重启持久化回放、事件广播、只读/可写笔记路径守卫与元数据联动。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import { REGISTRY_NOTE_PROJECT_IDS } from '@shuvix/chat-protocol/registryNotes'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID
} from '@shuvix/chat-protocol/skillNotes'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const SETTINGS_FILE = 'ios-settings.json'
const SESSIONS_FILE = 'ios-sessions.json'
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  let status: SandboxStatus = { phase: 'idle' }

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn<() => Promise<unknown>>(async () => {
      status = { phase: 'running' }
      return {}
    }),
    stop: vi.fn<() => Promise<void>>(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn<() => Promise<void>>(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    driver,
    resetSqlite: vi.fn(),
    reset() {
      files.clear()
      this.resetSqlite.mockReset()
      status = { phase: 'idle' }
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (relPath: string) => mocks.files.get(relPath) ?? null),
  writeHostText: vi.fn(async (relPath: string, text: string) => {
    mocks.files.set(relPath, text)
  }),
  removeHostFile: vi.fn(async (relPath: string) => {
    mocks.files.delete(relPath)
  }),
  listHostDir: vi.fn(async (relPath = '') => {
    const normalized = relPath.replace(/^\/+|\/+$/g, '')
    const prefix = normalized ? `${normalized}/` : ''
    const seen = new Map<string, boolean>()
    for (const key of mocks.files.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash < 0) {
        if (!seen.has(rest)) seen.set(rest, false)
      } else {
        seen.set(rest.slice(0, slash), true)
      }
    }
    return [...seen.entries()]
      .map(([name, isDirectory]) => ({ name, isDirectory }))
      .sort((a, b) => a.name.localeCompare(b.name))
  })
}))

vi.mock('../iosStreamFetch', () => ({
  installIosNativeFetch: vi.fn()
}))

vi.mock('../iosLayoutMetrics', () => ({
  notifyIosAppReady: vi.fn()
}))

vi.mock('../iosSqlite', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../iosSqlite')>()),
  resetIosSqliteConnections: mocks.resetSqlite
}))

import { createIosWindowApi } from '../iosApiBridge'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function seedSettings(settings: Record<string, string>): void {
  mocks.files.set(SETTINGS_FILE, JSON.stringify(settings))
}

function makeSkillMd(
  name: string,
  description = `Skill ${name}`,
  body = `Body of ${name}`
): string {
  return ['---', `name: ${name}`, `description: ${description}`, '---', '', body].join('\n')
}

function makeAgentMd(name: string, extra: string[] = [], body = 'Agent instructions.'): string {
  return [
    '---',
    'shuvix: agent v1',
    `name: ${name}`,
    `description: Agent ${name}`,
    ...extra,
    '---',
    '',
    body
  ].join('\n')
}

function makePolicyMd(name: string, description = `Policy ${name}`): string {
  return [
    '---',
    'shuvix: policy v1',
    `name: ${name}`,
    `description: ${description}`,
    'shuvix-policy-rules:',
    '  - effect: ask',
    '    subject.kind: [agent]',
    '---',
    '',
    'Policy rationale.'
  ].join('\n')
}

function makeHookMd(name: string): string {
  return [
    '---',
    'shuvix: hook v1',
    `name: ${name}`,
    'shuvix-hook-agent: titler',
    'shuvix-hook-on:',
    '  - trigger: session.turn-completed',
    '---',
    '',
    'Hook prompt.'
  ].join('\n')
}

function makeBotMd(name: string): string {
  return [
    '---',
    'shuvix: bot v2',
    `name: ${name}`,
    `description: Bot ${name}`,
    '---',
    '',
    `Persona for ${name}.`
  ].join('\n')
}

beforeEach(() => {
  mocks.reset()
})

afterEach(() => {
  vi.useRealTimers()
})

// ── Skills ─────────────────────────────────────────────────────────────────────

describe('createIosWindowApi · Skills', () => {
  it('IOS-SK-01 内置与默认技能分组零重复（空目录与预置默认技能）', async () => {
    // 1. 空用户目录
    const apiEmpty = await createApi()
    const emptyGroups = await apiEmpty.skill.listGrouped()
    expect(emptyGroups.map((g) => g.dirName)).toEqual(['builtin', 'default'])
    expect(emptyGroups[0]).toMatchObject({ dirName: 'builtin', isDefault: false })
    expect(emptyGroups[0].skills.length).toBeGreaterThan(0)
    expect(emptyGroups[0].skills.every((s) => s.source === 'builtin')).toBe(true)
    expect(emptyGroups[1]).toMatchObject({ dirName: 'default', isDefault: true, skills: [] })

    // 2. 预置默认用户技能 skills/my-skill/SKILL.md
    mocks.files.set('skills/my-skill/SKILL.md', makeSkillMd('my-skill', 'My local skill'))
    const api = await createApi()
    const groups = await api.skill.listGrouped()
    expect(groups.map((g) => g.dirName)).toEqual(['builtin', 'default'])

    const builtinGroup = groups.find((g) => g.dirName === 'builtin')!
    const defaultGroup = groups.find((g) => g.dirName === 'default')!
    expect(builtinGroup.isDefault).toBe(false)
    expect(defaultGroup.isDefault).toBe(true)
    expect(builtinGroup.skills.every((s) => s.name.startsWith('builtin:'))).toBe(true)
    expect(defaultGroup.skills.map((s) => s.name)).toEqual(['my-skill'])

    const allNames = groups.flatMap((g) => g.skills.map((s) => s.name))
    expect(new Set(allNames).size).toBe(allNames.length)
  })

  it('IOS-SK-02 单技能 & 整组开关与 command.list、tools.definitions、skill.changed 及跨重启持久化一致', async () => {
    mocks.files.set('skills/my-skill/SKILL.md', makeSkillMd('my-skill', 'Custom workflow'))
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const getSkillToolDesc = async (target: ShuviXAPI): Promise<string> => {
      const defs = await target.tools.definitions()
      const skillDef = defs.find((d) => d.name === 'skill')
      expect(skillDef).toBeDefined()
      return skillDef!.description
    }

    // 初始均可用
    expect(
      (await api.command.list({ sessionId: null })).some((c) => c.name === 'builtin:drawing')
    ).toBe(true)
    expect((await api.command.list({ sessionId: null })).some((c) => c.name === 'my-skill')).toBe(
      true
    )
    expect(await getSkillToolDesc(api)).toContain('<name>builtin:drawing</name>')
    expect(await getSkillToolDesc(api)).toContain('<name>my-skill</name>')

    // 关闭单技能 builtin:drawing
    await api.skill.update({ name: 'builtin:drawing', isEnabled: false })
    expect(events.some((e) => e.type === 'skill.changed')).toBe(true)
    const afterSingle = await api.skill.listGrouped()
    expect(
      afterSingle
        .find((g) => g.dirName === 'builtin')!
        .skills.find((s) => s.name === 'builtin:drawing')?.isEnabled
    ).toBe(false)
    expect(
      (await api.command.list({ sessionId: null })).some((c) => c.name === 'builtin:drawing')
    ).toBe(false)
    expect(await getSkillToolDesc(api)).not.toContain('<name>builtin:drawing</name>')

    // 关闭整组 default
    events.length = 0
    await api.skill.setGroupEnabled({ dirName: 'default', isEnabled: false })
    expect(events.some((e) => e.type === 'skill.changed')).toBe(true)
    expect((await api.skill.listGrouped()).find((g) => g.dirName === 'default')?.isEnabled).toBe(
      false
    )
    expect((await api.command.list({ sessionId: null })).some((c) => c.name === 'my-skill')).toBe(
      false
    )
    expect(await getSkillToolDesc(api)).not.toContain('<name>my-skill</name>')
    off()

    // 跨重启重建 createIosWindowApi()，四处视图持久化保持一致
    const api2 = await createApi()
    const grouped2 = await api2.skill.listGrouped()
    expect(
      grouped2
        .find((g) => g.dirName === 'builtin')!
        .skills.find((s) => s.name === 'builtin:drawing')?.isEnabled
    ).toBe(false)
    expect(grouped2.find((g) => g.dirName === 'default')?.isEnabled).toBe(false)
    expect(
      (await api2.command.list({ sessionId: null })).some((c) => c.name === 'builtin:drawing')
    ).toBe(false)
    expect((await api2.command.list({ sessionId: null })).some((c) => c.name === 'my-skill')).toBe(
      false
    )
    const desc2 = await getSkillToolDesc(api2)
    expect(desc2).not.toContain('<name>builtin:drawing</name>')
    expect(desc2).not.toContain('<name>my-skill</name>')

    // 重开单技能与整组
    await api2.skill.update({ name: 'builtin:drawing', isEnabled: true })
    await api2.skill.setGroupEnabled({ dirName: 'default', isEnabled: true })
    expect(
      (await api2.command.list({ sessionId: null })).some((c) => c.name === 'builtin:drawing')
    ).toBe(true)
    expect((await api2.command.list({ sessionId: null })).some((c) => c.name === 'my-skill')).toBe(
      true
    )
    const descRestored = await getSkillToolDesc(api2)
    expect(descRestored).toContain('<name>builtin:drawing</name>')
    expect(descRestored).toContain('<name>my-skill</name>')
  })

  it('IOS-SK-03 默认技能笔记可写、保存防抖事件、路径安全与删除（内置拒绝删除）', async () => {
    mocks.files.set('skills/my-skill/SKILL.md', makeSkillMd('my-skill', 'Init', 'Initial body'))
    mocks.files.set('skills/other-skill/SKILL.md', makeSkillMd('other-skill', 'Other', 'Secret'))
    mocks.files.set('skills/.config.json', JSON.stringify({ disabled: [] }))

    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const note1 = await api.skill.openNote({ name: 'my-skill' })
    expect(note1.projectId).toBe(SKILL_DEFAULT_PROJECT_ID)
    expect(note1.settings.notebookPath).toBe('my-skill/SKILL.md')

    // 复用同一会话
    const note2 = await api.skill.openNote({ name: 'my-skill' })
    expect(note2.id).toBe(note1.id)

    // 可读
    const read1 = await api.files.read({ sessionId: note1.id, path: 'my-skill/SKILL.md' })
    expect(read1).toMatchObject({ kind: 'text' })
    if (read1.kind === 'text') expect(read1.content).toContain('Initial body')

    // 可写并触发防抖 skill.changed
    vi.useFakeTimers()
    const updated = makeSkillMd('my-skill', 'Updated', 'Updated body')
    const writeRes = await api.files.write({
      sessionId: note1.id,
      path: 'my-skill/SKILL.md',
      content: updated
    })
    expect(writeRes).toEqual({ ok: true })
    expect(events.some((e) => e.type === 'skill.changed')).toBe(false)
    vi.advanceTimersByTime(300)
    expect(events.some((e) => e.type === 'skill.changed')).toBe(true)
    vi.useRealTimers()
    off()

    const read2 = await api.files.read({ sessionId: note1.id, path: 'my-skill/SKILL.md' })
    expect(read2).toMatchObject({ kind: 'text' })
    if (read2.kind === 'text') expect(read2.content).toContain('Updated body')

    // 越界读写 .config.json 或其他技能目录被拒
    for (const badPath of [
      '.config.json',
      '../.config.json',
      'my-skill/../.config.json',
      'other-skill/SKILL.md',
      'my-skill\\SKILL.md'
    ]) {
      const r = await api.files.read({ sessionId: note1.id, path: badPath })
      expect(r.kind, `read ${badPath}`).toBe('error')
      const w = await api.files.write({ sessionId: note1.id, path: badPath, content: 'x' })
      expect(w.ok, `write ${badPath}`).toBe(false)
    }

    // deleteDefault 删除并跨重启生效
    await expect(api.skill.deleteDefault('my-skill')).resolves.toEqual({ success: true })
    expect((await api.skill.list()).some((s) => s.name === 'my-skill')).toBe(false)

    const api2 = await createApi()
    expect((await api2.skill.list()).some((s) => s.name === 'my-skill')).toBe(false)

    // 对内置技能 deleteDefault 抛错
    await expect(api2.skill.deleteDefault('builtin:drawing')).rejects.toThrow()
  })

  it('IOS-SK-04 内置技能笔记只读（fail-closed）', async () => {
    const api = await createApi()

    const note = await api.skill.openNote({ name: 'builtin:drawing' })
    expect(note.projectId).toBe(SKILL_BUILTIN_PROJECT_ID)
    expect(note.settings.notebookPath).toBe('drawing/SKILL.md')

    const okRead = await api.files.read({ sessionId: note.id, path: 'drawing/SKILL.md' })
    expect(okRead.kind).toBe('text')
    if (okRead.kind === 'text') expect(okRead.content.length).toBeGreaterThan(0)

    // 异常路径返回 error
    for (const badPath of ['drawing/../../secret', 'tracking/SKILL.md', 'drawing/other.md']) {
      const badRead = await api.files.read({ sessionId: note.id, path: badPath })
      expect(badRead.kind, badPath).toBe('error')
    }

    // 写入拒绝
    const writeRes = await api.files.write({
      sessionId: note.id,
      path: 'drawing/SKILL.md',
      content: 'overwrite'
    })
    expect(writeRes.ok).toBe(false)
    expect(mocks.files.has('skills/drawing/SKILL.md')).toBe(false)
  })
})

// ── Overrides & Invalid Files ──────────────────────────────────────────────────

describe('createIosWindowApi · Registry Overrides & Invalid Cleanup', () => {
  it('IOS-OV-01 Agent 创建覆盖副本完整闭环（不烤入补缺值、跨重启生效、删除恢复）', async () => {
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    // 为内置 explore 设补缺模型
    const builtinNote = await api.subAgent.openBuiltinNote({ name: 'explore' })
    const fillRes = await api.mdMeta.setFill({
      sessionId: builtinNote.id,
      objectId: 'agent:builtin:explore',
      key: 'shuvix-model',
      value: 'openai/gpt-5'
    })
    expect(fillRes).toEqual({ success: true })
    expect((await api.subAgent.list()).find((a) => a.name === 'explore')?.model).toBe(
      'openai/gpt-5'
    )

    // getSource 不包含补缺值
    const src = await api.subAgent.getSource({ name: 'explore', source: 'builtin' })
    expect('text' in src).toBe(true)
    if (!('text' in src)) return
    expect(src.text).not.toContain('shuvix-model')
    expect(src.text).not.toContain('openai/gpt-5')
    expect(src.text).toContain('shuvix-id: agent:builtin:explore')

    // createSource 落盘保留 agent:builtin:explore，广播 agent.changed，list 同现用户与被遮蔽内置项
    events.length = 0
    const created = await api.subAgent.createSource({ text: src.text })
    expect(created).toEqual({ success: true, name: 'explore' })
    expect(events.some((e) => e.type === 'agent.changed')).toBe(true)
    expect(mocks.files.get('agents/explore.md')).toContain('shuvix-id: agent:builtin:explore')
    expect(mocks.files.get('agents/explore.md')).not.toContain('shuvix-model')
    off()

    const list1 = (await api.subAgent.list()).filter((a) => a.name === 'explore')
    expect(list1).toHaveLength(2)
    expect(list1[0]).toMatchObject({ name: 'explore', source: 'user' })
    expect(list1[0].overridden).toBeUndefined()
    expect(list1[1]).toMatchObject({
      name: 'explore',
      source: 'builtin',
      overridden: true,
      overriddenBy: 'explore.md'
    })

    // 重建 createIosWindowApi() 覆盖副本仍生效
    const api2 = await createApi()
    const list2 = (await api2.subAgent.list()).filter((a) => a.name === 'explore')
    expect(list2).toHaveLength(2)
    expect(list2[0].source).toBe('user')
    expect(list2[1]).toMatchObject({
      source: 'builtin',
      overridden: true,
      overriddenBy: 'explore.md'
    })

    // 删除后内置恢复
    expect(await api2.subAgent.delete({ name: 'explore' })).toEqual({ success: true })
    const restored = (await api2.subAgent.list()).filter((a) => a.name === 'explore')
    expect(restored).toHaveLength(1)
    expect(restored[0].source).toBe('builtin')
    expect(restored[0].overridden).toBeUndefined()
  })

  it('IOS-OV-02 Policy 创建覆盖副本、剥除 shuvix-builtin、拒绝重名/非法与删除恢复', async () => {
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const src = await api.policy.getSource({ name: 'ask-on-command', source: 'builtin' })
    expect('text' in src).toBe(true)
    if (!('text' in src)) return
    expect(src.text).toContain('shuvix-builtin:')

    const created = await api.policy.create({ text: src.text })
    expect(created).toEqual({ success: true, name: 'ask-on-command' })
    expect(events.some((e) => e.type === 'policy.changed')).toBe(true)
    off()

    const disk = mocks.files.get('policies/ask-on-command.md')
    expect(disk).toBeDefined()
    expect(disk).not.toContain('shuvix-builtin')
    expect(disk).toContain('shuvix-id: policy:builtin:ask-on-command')

    const rows = (await api.policy.list()).filter((p) => p.name === 'ask-on-command')
    expect(rows).toHaveLength(2)
    expect(rows[0].source).toBe('user')
    expect(rows[1]).toMatchObject({
      source: 'builtin',
      overridden: true,
      overriddenBy: 'ask-on-command.md'
    })

    // 重名与非法拒绝
    expect((await api.policy.create({ text: src.text })).success).toBe(false)
    expect((await api.policy.create({ text: 'invalid policy' })).success).toBe(false)

    // 删除后恢复内置
    expect(await api.policy.delete({ name: 'ask-on-command' })).toEqual({ success: true })
    const restored = (await api.policy.list()).filter((p) => p.name === 'ask-on-command')
    expect(restored).toHaveLength(1)
    expect(restored[0].source).toBe('builtin')
    expect(restored[0].overridden).toBeUndefined()
  })

  it('IOS-OV-03 Hook 创建覆盖副本、剥除 shuvix-builtin、停用联动与删除恢复', async () => {
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const src = await api.hook.getSource({ name: 'auto-title', source: 'builtin' })
    expect('text' in src).toBe(true)
    if (!('text' in src)) return
    expect(src.text).toContain('shuvix-builtin:')

    expect(await api.hook.create({ text: src.text })).toEqual({
      success: true,
      name: 'auto-title'
    })
    const disk = mocks.files.get('hooks/auto-title.md')
    expect(disk).not.toContain('shuvix-builtin')
    expect(disk).toContain('shuvix-id: hook:builtin:auto-title')

    // 停用内置 id 后，用户覆盖副本与被遮蔽内置项均标 disabled: true
    events.length = 0
    expect(
      await api.mdMeta.setEnabled({ objectId: 'hook:builtin:auto-title', enabled: false })
    ).toEqual({ success: true })
    expect(events.some((e) => e.type === 'hook.changed')).toBe(true)
    off()

    const disabledRows = (await api.hook.list()).filter((h) => h.name === 'auto-title')
    expect(disabledRows).toHaveLength(2)
    expect(disabledRows[0]).toMatchObject({
      source: 'user',
      disableable: true,
      disabled: true
    })
    expect(disabledRows[1]).toMatchObject({
      source: 'builtin',
      overridden: true,
      overriddenBy: 'auto-title.md',
      disableable: true,
      disabled: true
    })

    // 删除覆盖副本后内置恢复
    expect(await api.hook.delete({ name: 'auto-title' })).toEqual({ success: true })
    const restored = (await api.hook.list()).filter((h) => h.name === 'auto-title')
    expect(restored).toHaveLength(1)
    expect(restored[0].source).toBe('builtin')
    expect(restored[0].overridden).toBeUndefined()
  })

  it('IOS-OV-04 三类注册表全新新建自动盖 UUIDv7 & listInvalid + deleteByFile 清理与路径安全', async () => {
    mocks.files.set('agents/broken.md', 'not frontmatter')
    mocks.files.set('policies/broken.md', '---\nshuvix: policy v1\nname: broken\n---')
    mocks.files.set('hooks/broken.md', '---\nshuvix: hook v1\nname: broken\non: []\n---')
    mocks.files.set('outside.md', 'keep')

    const api = await createApi()

    // 新建无 id 原文自动盖 UUIDv7
    expect(await api.subAgent.createSource({ text: makeAgentMd('fresh-agent') })).toEqual({
      success: true,
      name: 'fresh-agent'
    })
    expect(await api.policy.create({ text: makePolicyMd('fresh-policy') })).toEqual({
      success: true,
      name: 'fresh-policy'
    })
    expect(await api.hook.create({ text: makeHookMd('fresh-hook') })).toEqual({
      success: true,
      name: 'fresh-hook'
    })

    for (const file of [
      'agents/fresh-agent.md',
      'policies/fresh-policy.md',
      'hooks/fresh-hook.md'
    ]) {
      const content = mocks.files.get(file) ?? ''
      const match = content.match(/^shuvix-id:\s*(\S+)$/m)
      expect(match?.[1], file).toMatch(UUID_V7_RE)
    }

    // 坏文件进 listInvalid
    expect((await api.subAgent.listInvalid()).map((f) => f.fileName)).toEqual(['broken.md'])
    expect((await api.policy.listInvalid()).map((f) => f.fileName)).toEqual(['broken.md'])
    expect((await api.hook.listInvalid()).map((f) => f.fileName)).toEqual(['broken.md'])

    // deleteByFile 拒绝路径穿越
    for (const bad of ['../outside.md', 'a/b.md', 'a\\b.md', '.dot.md', 'bad.txt']) {
      expect((await api.subAgent.deleteByFile({ fileName: bad })).success, `agent ${bad}`).toBe(
        false
      )
      expect((await api.policy.deleteByFile({ fileName: bad })).success, `policy ${bad}`).toBe(
        false
      )
      expect((await api.hook.deleteByFile({ fileName: bad })).success, `hook ${bad}`).toBe(false)
    }
    expect(mocks.files.has('outside.md')).toBe(true)

    // deleteByFile 清理非法与合法文件
    expect(await api.subAgent.deleteByFile({ fileName: 'broken.md' })).toEqual({ success: true })
    expect(await api.policy.deleteByFile({ fileName: 'broken.md' })).toEqual({ success: true })
    expect(await api.hook.deleteByFile({ fileName: 'broken.md' })).toEqual({ success: true })
    expect(await api.subAgent.listInvalid()).toEqual([])
    expect(await api.policy.listInvalid()).toEqual([])
    expect(await api.hook.listInvalid()).toEqual([])

    expect(await api.subAgent.deleteByFile({ fileName: 'fresh-agent.md' })).toEqual({
      success: true
    })
    expect(await api.policy.deleteByFile({ fileName: 'fresh-policy.md' })).toEqual({
      success: true
    })
    expect(await api.hook.deleteByFile({ fileName: 'fresh-hook.md' })).toEqual({ success: true })
  })
})

// ── Registry Notes, mdMeta & shuvixMd.validate ─────────────────────────────────

describe('createIosWindowApi · Registry Notes, mdMeta & shuvixMd.validate', () => {
  it('IOS-RN-01 四类用户文件 openNote 打开/复用与非法路径拒绝', async () => {
    mocks.files.set('agents/u-agent.md', makeAgentMd('u-agent'))
    mocks.files.set('policies/u-policy.md', makePolicyMd('u-policy'))
    mocks.files.set('hooks/u-hook.md', makeHookMd('u-hook'))
    mocks.files.set('bots/u-bot.md', makeBotMd('u-bot'))

    const api = await createApi()

    const cases = [
      {
        label: 'agent',
        fileName: 'u-agent.md',
        projectId: REGISTRY_NOTE_PROJECT_IDS.agent,
        open: (fileName: string) => api.subAgent.openNote({ fileName })
      },
      {
        label: 'policy',
        fileName: 'u-policy.md',
        projectId: REGISTRY_NOTE_PROJECT_IDS.policy,
        open: (fileName: string) => api.policy.openNote({ fileName })
      },
      {
        label: 'hook',
        fileName: 'u-hook.md',
        projectId: REGISTRY_NOTE_PROJECT_IDS.hook,
        open: (fileName: string) => api.hook.openNote({ fileName })
      },
      {
        label: 'bot',
        fileName: 'u-bot.md',
        projectId: REGISTRY_NOTE_PROJECT_IDS.bot,
        open: (fileName: string) => api.bot.openNote({ fileName })
      }
    ] as const

    for (const c of cases) {
      const s1 = await c.open(c.fileName)
      expect(s1.projectId, c.label).toBe(c.projectId)
      expect(s1.settings.notebookPath, c.label).toBe(c.fileName)
      const s2 = await c.open(c.fileName)
      expect(s2.id, `${c.label} reuse`).toBe(s1.id)

      for (const bad of [
        'missing.md',
        `../${c.fileName}`,
        `sub/${c.fileName}`,
        '.dot.md',
        'a.txt'
      ]) {
        await expect(c.open(bad), `${c.label} ${bad}`).rejects.toThrow()
      }
    }
  })

  it('IOS-RN-02 openBuiltinNote 按语言（zh/en/ja）打开只读内置笔记与复用，未知内置名抛错', async () => {
    for (const [lang, expectedSuffix] of [
      ['zh', '.zh.md'],
      ['en', '.md'],
      ['ja', '.ja.md']
    ] as const) {
      mocks.reset()
      seedSettings({ 'general.language': lang })
      const api = await createApi()

      const a1 = await api.subAgent.openBuiltinNote({ name: 'work' })
      expect(a1.projectId).toBe(REGISTRY_NOTE_PROJECT_IDS.agentBuiltin)
      expect(a1.settings.notebookPath).toBe(`work${expectedSuffix}`)
      expect((await api.subAgent.openBuiltinNote({ name: 'work' })).id).toBe(a1.id)

      const p1 = await api.policy.openBuiltinNote({ name: 'ask-on-command' })
      expect(p1.projectId).toBe(REGISTRY_NOTE_PROJECT_IDS.policyBuiltin)
      expect(p1.settings.notebookPath).toBe(`ask-on-command${expectedSuffix}`)
      expect((await api.policy.openBuiltinNote({ name: 'ask-on-command' })).id).toBe(p1.id)

      const h1 = await api.hook.openBuiltinNote({ name: 'auto-title' })
      expect(h1.projectId).toBe(REGISTRY_NOTE_PROJECT_IDS.hookBuiltin)
      expect(h1.settings.notebookPath).toBe(`auto-title${expectedSuffix}`)
      expect((await api.hook.openBuiltinNote({ name: 'auto-title' })).id).toBe(h1.id)

      await expect(api.subAgent.openBuiltinNote({ name: 'no-such-agent' })).rejects.toThrow()
      await expect(api.policy.openBuiltinNote({ name: 'no-such-policy' })).rejects.toThrow()
      await expect(api.hook.openBuiltinNote({ name: 'no-such-hook' })).rejects.toThrow()
    }
  })

  it('IOS-RN-03 跨载体同名笔记会话隔离（内置 vs 用户、跨注册表与技能同名），用户可写、内置只读', async () => {
    seedSettings({ 'general.language': 'en' })
    mocks.files.set('policies/work.md', makePolicyMd('work'))
    mocks.files.set('hooks/work.md', makeHookMd('work'))
    mocks.files.set('bots/work.md', makeBotMd('work'))
    mocks.files.set('skills/work/SKILL.md', makeSkillMd('work'))

    const api = await createApi()

    // en 下内置 work 文件名为 work.md
    const builtinWork = await api.subAgent.openBuiltinNote({ name: 'work' })
    expect(builtinWork.projectId).toBe(REGISTRY_NOTE_PROJECT_IDS.agentBuiltin)
    expect(builtinWork.settings.notebookPath).toBe('work.md')

    // 创建用户覆盖副本 agents/work.md 并打开
    const src = await api.subAgent.getSource({ name: 'work', source: 'builtin' })
    expect('text' in src).toBe(true)
    if (!('text' in src)) return
    expect((await api.subAgent.createSource({ text: src.text })).success).toBe(true)

    const userWork = await api.subAgent.openNote({ fileName: 'work.md' })
    expect(userWork.projectId).toBe(REGISTRY_NOTE_PROJECT_IDS.agent)
    expect(userWork.settings.notebookPath).toBe('work.md')

    const policyWork = await api.policy.openNote({ fileName: 'work.md' })
    const hookWork = await api.hook.openNote({ fileName: 'work.md' })
    const botWork = await api.bot.openNote({ fileName: 'work.md' })
    const skillWork = await api.skill.openNote({ name: 'work' })

    const sessions = [builtinWork, userWork, policyWork, hookWork, botWork, skillWork]
    expect(new Set(sessions.map((s) => s.id)).size).toBe(sessions.length)
    expect(new Set(sessions.map((s) => s.projectId)).size).toBe(sessions.length)

    // 用户 work.md 可写，内置 work.md 只读
    expect(
      await api.files.write({
        sessionId: userWork.id,
        path: 'work.md',
        content: makeAgentMd('work', ['shuvix-id: agent:builtin:work'], 'Edited user work.')
      })
    ).toEqual({ ok: true })
    expect(
      (
        await api.files.write({
          sessionId: builtinWork.id,
          path: 'work.md',
          content: 'hack'
        })
      ).ok
    ).toBe(false)
  })

  it('IOS-RN-04 用户注册表笔记读写持久化、300ms 事件防抖、策略即时标脏与错路径 fail-closed', async () => {
    mocks.files.set('agents/n-agent.md', makeAgentMd('n-agent', [], 'Old agent body'))
    mocks.files.set('policies/n-policy.md', makePolicyMd('n-policy', 'Old policy desc'))
    mocks.files.set('hooks/n-hook.md', makeHookMd('n-hook'))

    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const agentNote = await api.subAgent.openNote({ fileName: 'n-agent.md' })
    const policyNote = await api.policy.openNote({ fileName: 'n-policy.md' })
    const hookNote = await api.hook.openNote({ fileName: 'n-hook.md' })

    // 读出初始内容
    const initialPolicy = await api.files.read({ sessionId: policyNote.id, path: 'n-policy.md' })
    expect(initialPolicy.kind).toBe('text')
    if (initialPolicy.kind === 'text') expect(initialPolicy.content).toContain('Old policy desc')

    // 错路径 fail-closed
    expect((await api.files.read({ sessionId: agentNote.id, path: 'other.md' })).kind).toBe('error')
    expect(
      (await api.files.write({ sessionId: agentNote.id, path: 'other.md', content: 'x' })).ok
    ).toBe(false)

    // 写入 agent / hook / policy，验证策略不等防抖立即反映，300ms 后广播对应 changed 事件
    vi.useFakeTimers()

    expect(
      await api.files.write({
        sessionId: agentNote.id,
        path: 'n-agent.md',
        content: makeAgentMd('n-agent', [], 'New agent body')
      })
    ).toEqual({ ok: true })
    expect(
      await api.files.write({
        sessionId: hookNote.id,
        path: 'n-hook.md',
        content: makeHookMd('n-hook') + '\nUpdated'
      })
    ).toEqual({ ok: true })
    expect(
      await api.files.write({
        sessionId: policyNote.id,
        path: 'n-policy.md',
        content: makePolicyMd('n-policy', 'Immediate policy desc')
      })
    ).toEqual({ ok: true })

    // 尚未推进防抖计时器，policy.list() 已即时可见最新内容
    expect(events.filter((e) => e.type.endsWith('.changed'))).toEqual([])
    const policiesNow = await api.policy.list()
    expect(policiesNow.find((p) => p.name === 'n-policy')?.description).toBe(
      'Immediate policy desc'
    )

    vi.advanceTimersByTime(300)
    const changedTypes = new Set(events.map((e) => e.type))
    expect(changedTypes.has('agent.changed')).toBe(true)
    expect(changedTypes.has('policy.changed')).toBe(true)
    expect(changedTypes.has('hook.changed')).toBe(true)

    vi.useRealTimers()
    off()

    expect(mocks.files.get('agents/n-agent.md')).toContain('New agent body')
    expect(mocks.files.get('policies/n-policy.md')).toContain('Immediate policy desc')
  })

  it('IOS-RN-05 内置只读注册表笔记可读且写入 fail-closed（含三类内置笔记及历史 ios-builtin:// 路径）', async () => {
    mocks.files.set(
      SESSIONS_FILE,
      JSON.stringify([
        {
          id: 'legacy-builtin-note',
          title: 'Legacy Work',
          projectId: REGISTRY_NOTE_PROJECT_IDS.agentBuiltin,
          parentId: null,
          storageKind: 'harness-v3-jsonl',
          settings: { notebookPath: 'ios-builtin://agent/work' },
          createdAt: 1000,
          updatedAt: 1000,
          lastActiveAt: 1000
        }
      ])
    )
    const api = await createApi()

    const agentNote = await api.subAgent.openBuiltinNote({ name: 'work' })
    const policyNote = await api.policy.openBuiltinNote({ name: 'ask-on-command' })
    const hookNote = await api.hook.openBuiltinNote({ name: 'auto-title' })

    for (const note of [agentNote, policyNote, hookNote]) {
      const path = note.settings.notebookPath!
      const r = await api.files.read({ sessionId: note.id, path })
      expect(r.kind, path).toBe('text')
      if (r.kind === 'text') expect(r.content.length).toBeGreaterThan(0)
      const w = await api.files.write({ sessionId: note.id, path, content: 'mutated' })
      expect(w.ok, path).toBe(false)
    }

    // 历史 ios-builtin:// 路径可读且写入 fail-closed
    for (const legacyPath of [
      'ios-builtin://agent/work',
      'ios-builtin://policy/ask-on-command',
      'ios-builtin://hook/auto-title'
    ]) {
      const r = await api.files.read({ sessionId: 'legacy-builtin-note', path: legacyPath })
      expect(r.kind, legacyPath).toBe('text')
      if (r.kind === 'text') expect(r.content.length).toBeGreaterThan(0)
      const w = await api.files.write({
        sessionId: 'legacy-builtin-note',
        path: legacyPath,
        content: 'mutated'
      })
      expect(w.ok, legacyPath).toBe(false)
    }
  })

  it('IOS-RN-06 mdMeta 全方法支持用户与内置注册表笔记（普通会话拒绝、fill/unsetFill、错误校验、setEnabled）', async () => {
    const userUuid = '0199d3a2-7b3e-7c4d-9a1f-2e5b8c7d6f10'
    mocks.files.set(
      'agents/custom.md',
      makeAgentMd('custom', [`shuvix-id: ${userUuid}`, 'shuvix-model: anthropic/claude-sonnet-4'])
    )
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    // 1. 普通会话返回 null / not-registry-note
    const chatSess = await api.session.create({ title: 'Regular chat' })
    expect(await api.mdMeta.get({ sessionId: chatSess.id })).toBeNull()
    expect(
      await api.mdMeta.setFill({
        sessionId: chatSess.id,
        objectId: userUuid,
        key: 'shuvix-model',
        value: 'openai/gpt-5'
      })
    ).toEqual({ success: false, reason: 'not-registry-note' })
    expect(
      await api.mdMeta.unsetFill({
        sessionId: chatSess.id,
        objectId: userUuid,
        key: 'shuvix-model'
      })
    ).toEqual({ success: false, reason: 'not-registry-note' })

    // 2. 内置 agent 笔记 readOnly: true + setFill / unsetFill
    const builtinAgent = await api.subAgent.openBuiltinNote({ name: 'explore' })
    expect(await api.mdMeta.get({ sessionId: builtinAgent.id })).toMatchObject({
      kind: 'agent',
      objectId: 'agent:builtin:explore',
      idStatus: 'ok',
      readOnly: true,
      fill: {},
      declared: []
    })
    events.length = 0
    expect(
      await api.mdMeta.setFill({
        sessionId: builtinAgent.id,
        objectId: 'agent:builtin:explore',
        key: 'shuvix-model',
        value: 'openai/gpt-5'
      })
    ).toEqual({ success: true })
    expect(events.some((e) => e.type === 'agent.changed')).toBe(true)
    expect((await api.mdMeta.get({ sessionId: builtinAgent.id }))?.fill).toEqual({
      'shuvix-model': 'openai/gpt-5'
    })

    events.length = 0
    expect(
      await api.mdMeta.unsetFill({
        sessionId: builtinAgent.id,
        objectId: 'agent:builtin:explore',
        key: 'shuvix-model'
      })
    ).toEqual({ success: true })
    expect(events.some((e) => e.type === 'agent.changed')).toBe(true)
    expect((await api.mdMeta.get({ sessionId: builtinAgent.id }))?.fill).toEqual({})

    // 3. 用户 agent 笔记 readOnly: false + declared + setFill + id 不匹配 + key-not-allowed
    const userAgent = await api.subAgent.openNote({ fileName: 'custom.md' })
    expect(await api.mdMeta.get({ sessionId: userAgent.id })).toMatchObject({
      kind: 'agent',
      objectId: userUuid,
      readOnly: false,
      declared: ['shuvix-model']
    })
    expect(
      await api.mdMeta.setFill({
        sessionId: userAgent.id,
        objectId: userUuid,
        key: 'shuvix-thinking',
        value: 'HIGH'
      })
    ).toEqual({ success: true })
    expect((await api.mdMeta.get({ sessionId: userAgent.id }))?.fill).toEqual({
      'shuvix-thinking': 'high'
    })
    expect(
      await api.mdMeta.setFill({
        sessionId: userAgent.id,
        objectId: 'agent:builtin:explore',
        key: 'shuvix-thinking',
        value: 'low'
      })
    ).toEqual({ success: false, reason: 'no-object-id' })
    expect(
      await api.mdMeta.setFill({
        sessionId: userAgent.id,
        objectId: userUuid,
        key: 'description',
        value: 'nope'
      })
    ).toEqual({ success: false, reason: 'key-not-allowed' })

    // 4. setEnabled 开关内置 policy / hook，拒绝内置 agent
    const builtinPolicy = await api.policy.openBuiltinNote({ name: 'ask-on-command' })
    const builtinHook = await api.hook.openBuiltinNote({ name: 'auto-title' })

    expect(
      await api.mdMeta.setEnabled({ objectId: 'policy:builtin:ask-on-command', enabled: false })
    ).toEqual({ success: true })
    expect((await api.mdMeta.get({ sessionId: builtinPolicy.id }))?.enabled).toBe(false)
    expect((await api.policy.list()).find((p) => p.name === 'ask-on-command')?.disabled).toBe(true)

    expect(
      await api.mdMeta.setEnabled({ objectId: 'hook:builtin:auto-title', enabled: false })
    ).toEqual({ success: true })
    expect((await api.mdMeta.get({ sessionId: builtinHook.id }))?.enabled).toBe(false)
    expect((await api.hook.list()).find((h) => h.name === 'auto-title')?.disabled).toBe(true)

    expect(
      await api.mdMeta.setEnabled({ objectId: 'policy:builtin:ask-on-command', enabled: true })
    ).toEqual({ success: true })
    expect((await api.mdMeta.get({ sessionId: builtinPolicy.id }))?.enabled).toBe(true)

    expect(
      await api.mdMeta.setEnabled({ objectId: 'agent:builtin:explore', enabled: false })
    ).toMatchObject({ success: false, reason: 'key-not-allowed' })
    off()
  })

  it('IOS-RN-07 shuvixMd.validate 契约校验（agent/policy/hook/bot valid/warn/invalid 与 unknown）', async () => {
    const api = await createApi()

    // agent
    expect(
      await api.shuvixMd.validate({ type: 'agent', text: makeAgentMd('a1'), name: 'a1.md' })
    ).toEqual({ status: 'valid', messages: [] })
    const agentWarn = await api.shuvixMd.validate({
      type: 'agent',
      text: makeAgentMd('a1', ['shuvix-id: bad'])
    })
    expect(agentWarn.status).toBe('valid')
    expect(agentWarn.messages.length).toBeGreaterThan(0)
    expect(
      (
        await api.shuvixMd.validate({
          type: 'agent',
          text: makeAgentMd('a1', ['shuvix-tools: [read]'])
        })
      ).status
    ).toBe('invalid')

    // policy
    expect(await api.shuvixMd.validate({ type: 'policy', text: makePolicyMd('p1') })).toEqual({
      status: 'valid',
      messages: []
    })
    const policyWarn = await api.shuvixMd.validate({
      type: 'policy',
      text: [
        '---',
        'shuvix: policy v1',
        'name: p1',
        'shuvix-policy-rules:',
        '  - effect: deny',
        '    subject.kind: [agent]',
        `    match: "object.path != ''"`,
        '---'
      ].join('\n')
    })
    expect(policyWarn.status).toBe('valid')
    expect(policyWarn.messages.length).toBeGreaterThan(0)
    expect(
      (await api.shuvixMd.validate({ type: 'policy', text: '---\nshuvix: policy v1\n---' })).status
    ).toBe('invalid')

    // hook
    expect(await api.shuvixMd.validate({ type: 'hook', text: makeHookMd('h1') })).toEqual({
      status: 'valid',
      messages: []
    })
    const hookWarn = await api.shuvixMd.validate({
      type: 'hook',
      text: makeHookMd('h1').replace('session.turn-completed', 'custom.unknown')
    })
    expect(hookWarn.status).toBe('valid')
    expect(hookWarn.messages.length).toBeGreaterThan(0)
    expect(
      (
        await api.shuvixMd.validate({
          type: 'hook',
          text: '---\nshuvix: hook v1\nname: h1\nshuvix-hook-agent: work\n---'
        })
      ).status
    ).toBe('invalid')

    // bot
    expect(await api.shuvixMd.validate({ type: 'bot', text: makeBotMd('b1') })).toEqual({
      status: 'valid',
      messages: []
    })
    const botWarn = await api.shuvixMd.validate({
      type: 'bot',
      text: [
        '---',
        'shuvix: bot v1',
        'name: b1',
        'shuvix-bot-pipeline:',
        '  workflow: bot-chat',
        '---'
      ].join('\n')
    })
    expect(botWarn.status).toBe('valid')
    expect(botWarn.messages.length).toBeGreaterThan(0)
    expect(
      (await api.shuvixMd.validate({ type: 'bot', text: makeAgentMd('wrong-kind') })).status
    ).toBe('invalid')

    // unknown
    expect(
      await api.shuvixMd.validate({ type: 'chart', text: '---\nshuvix: chart v1\n---' })
    ).toEqual({ status: 'unknown', messages: [] })
  })
})

// ── Bots ───────────────────────────────────────────────────────────────────────

describe('createIosWindowApi · Bots', () => {
  it('IOS-BT-01 首次按语言落地内置 Bot 种子、不污染 settings.getAll()，删除后重启不再重建', async () => {
    for (const [lang, expectedDisplay] of [
      ['zh', '日记助手'],
      ['en', 'Diary'],
      ['ja', '日記']
    ] as const) {
      mocks.reset()
      seedSettings({ 'general.language': lang })
      const api = await createApi()

      const listed = await api.bot.list()
      const daily = listed.bots.find((b) => b.name === 'daily')
      expect(daily, lang).toBeDefined()
      expect(daily?.displayName).toBe(expectedDisplay)

      expect(mocks.files.has('bots/daily.md')).toBe(true)
      expect(mocks.files.has('bots/.builtin-seeded')).toBe(true)
      expect(mocks.files.has('ios-bot-trust.json')).toBe(true)

      const allSettings = await api.settings.getAll()
      expect('bots.builtinFiles' in allSettings).toBe(false)
    }

    // 删除 daily.md 后重启不再重建
    const api = await createApi()
    expect(await api.bot.deleteByFile({ fileName: 'daily.md' })).toEqual({ success: true })
    expect((await api.bot.list()).bots.some((b) => b.name === 'daily')).toBe(false)

    const api2 = await createApi()
    expect((await api2.bot.list()).bots.some((b) => b.name === 'daily')).toBe(false)
  })

  it('IOS-BT-02 bot.createNew、bot.openNote 与经 files.write 改名迁移会话绑定并广播事件', async () => {
    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const b1 = await api.bot.createNew()
    expect(b1).toEqual({ success: true, name: 'my-bot', fileName: 'my-bot.md' })
    const b2 = await api.bot.createNew()
    expect(b2).toEqual({ success: true, name: 'my-bot-2', fileName: 'my-bot-2.md' })

    const boundSession = await api.session.create({ bot: 'my-bot', title: 'Talk with my-bot' })
    expect(boundSession.settings.bot).toBe('my-bot')

    const note = await api.bot.openNote({ fileName: 'my-bot.md' })
    const rawRead = await api.files.read({ sessionId: note.id, path: 'my-bot.md' })
    expect(rawRead.kind).toBe('text')
    if (rawRead.kind !== 'text') return

    events.length = 0
    vi.useFakeTimers()

    const renamed = rawRead.content.replace('name: my-bot', 'name: helper-bot')
    expect(
      await api.files.write({ sessionId: note.id, path: 'my-bot.md', content: renamed })
    ).toEqual({ ok: true })

    // 写入完成即刻迁移绑定会话并广播 session.configChanged
    const updatedSession = await api.session.getById(boundSession.id)
    expect(updatedSession?.settings.bot).toBe('helper-bot')
    expect(
      events.some((e) => e.type === 'session.configChanged' && e.sessionId === boundSession.id)
    ).toBe(true)

    // 推进 300ms 触发防抖 bot.changed
    expect(events.some((e) => e.type === 'bot.changed')).toBe(false)
    vi.advanceTimersByTime(300)
    expect(events.some((e) => e.type === 'bot.changed')).toBe(true)

    vi.useRealTimers()
    off()
  })

  it('IOS-BT-03 bot.archive 同步清理打开中的笔记会话 + listArchived 会话计数 + restore 冲突拒绝与成功恢复', async () => {
    const api = await createApi()

    const b1 = await api.bot.createNew()
    expect(b1.name).toBe('my-bot')

    const note = await api.bot.openNote({ fileName: 'my-bot.md' })
    const s1 = await api.session.create({ bot: 'my-bot', title: 'Chat 1' })
    const s2 = await api.session.create({ bot: 'my-bot', title: 'Chat 2' })

    expect(await api.bot.archive({ name: 'my-bot' })).toEqual({ success: true })
    // 打开中的笔记会话已被同步清理，绑定会话保留
    expect(await api.session.getById(note.id)).toBeNull()
    expect(await api.session.getById(s1.id)).not.toBeNull()
    expect(await api.session.getById(s2.id)).not.toBeNull()

    const archived = await api.bot.listArchived()
    expect(archived).toContainEqual(
      expect.objectContaining({
        name: 'my-bot',
        fileName: 'my-bot.md',
        sessionCount: 2
      })
    )

    // 制造同名活跃 bot 冲突（建一个 my-bot-2 后改名为 my-bot）→ restore 拒绝
    const b2 = await api.bot.createNew()
    expect(b2.fileName).toBe('my-bot-2.md')
    const note2 = await api.bot.openNote({ fileName: 'my-bot-2.md' })
    const raw2 = await api.files.read({ sessionId: note2.id, path: 'my-bot-2.md' })
    expect(raw2.kind).toBe('text')
    if (raw2.kind !== 'text') return
    await api.files.write({
      sessionId: note2.id,
      path: 'my-bot-2.md',
      content: raw2.content.replace('name: my-bot-2', 'name: my-bot')
    })

    const nameConflict = await api.bot.restore({ fileName: 'my-bot.md' })
    expect(nameConflict.success).toBe(false)
    expect(nameConflict.error).toContain('already in use')

    // 清理冲突文件后改为制造同名文件冲突 → restore 拒绝
    await api.bot.deleteByFile({ fileName: 'my-bot-2.md' })
    mocks.files.set('bots/my-bot.md', makeBotMd('different-name'))
    const apiReloaded = await createApi()
    const fileConflict = await apiReloaded.bot.restore({ fileName: 'my-bot.md' })
    expect(fileConflict.success).toBe(false)
    expect(fileConflict.error).toContain('already exists')

    // 删除同名文件后 restore 成功
    await apiReloaded.bot.deleteByFile({ fileName: 'my-bot.md' })
    expect(await apiReloaded.bot.restore({ fileName: 'my-bot.md' })).toEqual({ success: true })
    expect((await apiReloaded.bot.list()).bots.some((b) => b.name === 'my-bot')).toBe(true)
    expect(await apiReloaded.bot.listArchived()).toEqual([])
  })

  it('IOS-BT-04 bot.deleteArchived 级联清孤儿与同名保护 + bot.deleteSessions + bot.deleteByFile', async () => {
    const api = await createApi()

    // 1. 孤儿级联清理：归档后无同名持有者 → deleteArchived 连同绑定会话一起删除
    await api.bot.createNew() // my-bot
    const orphan1 = await api.session.create({ bot: 'my-bot', title: 'Orphan 1' })
    const orphan2 = await api.session.create({ bot: 'my-bot', title: 'Orphan 2' })
    expect(await api.bot.archive({ name: 'my-bot' })).toEqual({ success: true })

    expect(await api.bot.deleteArchived({ fileName: 'my-bot.md' })).toEqual({
      success: true,
      deletedSessions: 2
    })
    expect(await api.session.getById(orphan1.id)).toBeNull()
    expect(await api.session.getById(orphan2.id)).toBeNull()

    // 2. 同名保护：归档 my-bot 后另有一份活跃 bot 改名为 my-bot → deleteArchived 只删归档文件，保留会话
    await api.bot.createNew() // my-bot
    const protectedSess = await api.session.create({ bot: 'my-bot', title: 'Protected chat' })
    expect(await api.bot.archive({ name: 'my-bot' })).toEqual({ success: true })

    const second = await api.bot.createNew() // my-bot-2
    expect(second.fileName).toBe('my-bot-2.md')
    const secondNote = await api.bot.openNote({ fileName: 'my-bot-2.md' })
    const secondRaw = await api.files.read({ sessionId: secondNote.id, path: 'my-bot-2.md' })
    expect(secondRaw.kind).toBe('text')
    if (secondRaw.kind !== 'text') return
    await api.files.write({
      sessionId: secondNote.id,
      path: 'my-bot-2.md',
      content: secondRaw.content.replace('name: my-bot-2', 'name: my-bot')
    })

    expect(await api.bot.deleteArchived({ fileName: 'my-bot.md' })).toEqual({
      success: true,
      deletedSessions: 0
    })
    expect(await api.session.getById(protectedSess.id)).not.toBeNull()

    // 3. bot.deleteSessions：名字仍被持有时拒绝；deleteByFile 删掉持有者后清理成功
    const denied = await api.bot.deleteSessions({ name: 'my-bot' })
    expect(denied.success).toBe(false)
    expect(denied.deletedSessions).toBe(0)

    expect(await api.bot.deleteByFile({ fileName: 'my-bot-2.md' })).toEqual({ success: true })
    expect(await api.bot.deleteSessions({ name: 'my-bot' })).toEqual({
      success: true,
      deletedSessions: 1
    })
    expect(await api.session.getById(protectedSess.id)).toBeNull()

    // 4. deleteByFile 路径穿越拒绝
    for (const bad of ['../x.md', 'a/b.md', 'a\\b.md', '.hidden.md', 'missing.md']) {
      expect((await api.bot.deleteByFile({ fileName: bad })).success, bad).toBe(false)
    }
  })
})
