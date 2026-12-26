/**
 * iOS 宿主 Artifacts 桥接单测（ART-IOS-01..03，含 DEF-03 `artifacts.changed` 广播验证）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionHostDeps } from '@shuvix/agent-runtime'
import { invokeTool } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const sessionDeps: SessionHostDeps[] = []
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
    sessionDeps,
    driver,
    resetSqlite: vi.fn(),
    reset() {
      files.clear()
      sessionDeps.length = 0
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

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))
vi.mock('../iosSqlite', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../iosSqlite')>()),
  resetIosSqliteConnections: mocks.resetSqlite
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      mocks.sessionDeps.push(deps)
      return actual.createSessionHost(deps)
    })
  }
})

import { createIosWindowApi } from '../iosApiBridge'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

beforeEach(() => {
  mocks.reset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createIosWindowApi · Artifacts', () => {
  it('ART-IOS-01 tools.definitions() 包含 artifact 工具定义与完整参数 schema，且工具写盘广播 artifacts.changed', async () => {
    const api = await createApi()
    const defs = await api.tools.definitions()
    const artifactDef = defs.find((d) => d.name === 'artifact')

    expect(artifactDef).toBeDefined()
    expect(artifactDef!.description).toContain('artifact')
    const props = (artifactDef!.parameters as { properties?: Record<string, unknown> })?.properties
    expect(props).toBeDefined()
    expect(Object.keys(props!)).toEqual(
      expect.arrayContaining(['action', 'ref', 'title', 'ext', 'content'])
    )

    // DEF-03: SharedArtifactTool 的 afterWrite 在 flush() 后广播 { type: 'artifacts.changed', sessionIds: [sessionId] }
    await api.mdMeta.setEnabled({
      objectId: 'policy:builtin:ask-on-resource-access',
      enabled: false
    })
    const session = await api.session.create({ title: 'Artifact Session' })
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const deps = mocks.sessionDeps.at(-1)!
    const builtTools = await deps.toolHost.buildBuiltinTools({
      sessionId: session.id
    })
    const artifactTool = builtTools.find((t) => t.name === 'artifact')
    expect(artifactTool).toBeDefined()

    const res = await invokeTool(artifactTool!, {
      action: 'create',
      title: 'Design Doc',
      ext: 'md',
      content: '# Design Doc\nHello'
    })
    expect(res.result.isError, JSON.stringify(res.result)).toBeFalsy()

    expect(mocks.files.get(`artifacts/${session.id}/design-doc.md`)).toBe('# Design Doc\nHello')
    expect(events).toContainEqual({ type: 'artifacts.changed', sessionIds: [session.id] })
    off()
  })

  it('ART-IOS-02 artifact.list & artifact.read 仅聚合父会话与直接子会话（排除孙会话与兄弟会话），支持同名优先与唯一标题回退', async () => {
    const api0 = await createApi()
    const parent = await api0.session.create({ title: 'Parent' })
    const child = await api0.session.create({ title: 'Direct Child', parentId: parent.id })
    const grandChild = await api0.session.create({ title: 'Grand Child', parentId: child.id })
    const sibling = await api0.session.create({ title: 'Sibling' })

    // 预置四个会话的产物并重建实例触发 initialize() 装载
    mocks.files.set(`artifacts/${parent.id}/shared.md`, '# Parent Shared\nFrom parent')
    mocks.files.set(`artifacts/${parent.id}/parent-only.md`, '# Parent Exclusive\nParent body')
    mocks.files.set(`artifacts/${child.id}/shared.md`, '# Child Shared\nFrom child')
    mocks.files.set(`artifacts/${child.id}/child-only.md`, '# Child Unique Title\nChild body')
    mocks.files.set(`artifacts/${grandChild.id}/grand.md`, '# Grand Title\nGrand body')
    mocks.files.set(`artifacts/${sibling.id}/sibling.md`, '# Sibling Title\nSibling body')

    const api = await createApi()

    // list 仅包含 parent（无 subSessionTitle）和直接子会话（带 subSessionTitle），不含孙会话和兄弟会话
    const listed = await api.artifact.list({ sessionId: parent.id })
    expect(listed.map((a) => `${a.sessionId}:${a.name}`)).toEqual(
      expect.arrayContaining([
        `${parent.id}:shared.md`,
        `${parent.id}:parent-only.md`,
        `${child.id}:shared.md`,
        `${child.id}:child-only.md`
      ])
    )
    expect(listed).toHaveLength(4)

    const parentRow = listed.find((a) => a.sessionId === parent.id && a.name === 'parent-only.md')!
    expect(parentRow.subSessionTitle).toBeUndefined()

    const childRow = listed.find((a) => a.sessionId === child.id && a.name === 'child-only.md')!
    expect(childRow.subSessionTitle).toBe('Direct Child')

    expect(listed.some((a) => a.sessionId === grandChild.id)).toBe(false)
    expect(listed.some((a) => a.sessionId === sibling.id)).toBe(false)

    // read：本会话同名优先
    const readShared = await api.artifact.read({ sessionId: parent.id, name: 'shared.md' })
    expect(readShared).toMatchObject({
      sessionId: parent.id,
      name: 'shared.md',
      title: 'Parent Shared',
      content: '# Parent Shared\nFrom parent'
    })

    // read：本会话不存在时回退直接子会话并返回子会话 sessionId
    const readChildByName = await api.artifact.read({ sessionId: parent.id, name: 'child-only.md' })
    expect(readChildByName).toMatchObject({
      sessionId: child.id,
      name: 'child-only.md',
      title: 'Child Unique Title',
      content: '# Child Unique Title\nChild body'
    })

    // read：支持按唯一标题读取（含回退子会话）
    const readByTitle = await api.artifact.read({
      sessionId: parent.id,
      name: 'Child Unique Title'
    })
    expect(readByTitle).toMatchObject({
      sessionId: child.id,
      name: 'child-only.md',
      content: '# Child Unique Title\nChild body'
    })

    // 孙会话、兄弟会话与不存在的产物均返回 null
    expect(await api.artifact.read({ sessionId: parent.id, name: 'grand.md' })).toBeNull()
    expect(await api.artifact.read({ sessionId: parent.id, name: 'sibling.md' })).toBeNull()
    expect(await api.artifact.read({ sessionId: parent.id, name: 'missing.md' })).toBeNull()
  })

  it('ART-IOS-03 删除会话（含带子会话的父会话）级联清理产物目录与底层持久化文件', async () => {
    const api0 = await createApi()
    const parent = await api0.session.create({ title: 'Parent To Delete' })
    const child = await api0.session.create({ title: 'Child To Delete', parentId: parent.id })
    const unrelated = await api0.session.create({ title: 'Keep Me' })

    mocks.files.set(`artifacts/${parent.id}/p.md`, '# P')
    mocks.files.set(`artifacts/${child.id}/c.md`, '# C')
    mocks.files.set(`artifacts/${unrelated.id}/u.md`, '# U')

    const api = await createApi()
    expect(await api.artifact.list({ sessionId: parent.id })).toHaveLength(2)

    await api.session.delete(parent.id)

    expect(await api.artifact.list({ sessionId: parent.id })).toEqual([])
    expect(await api.artifact.list({ sessionId: child.id })).toEqual([])
    expect(mocks.files.has(`artifacts/${parent.id}/p.md`)).toBe(false)
    expect(mocks.files.has(`artifacts/${child.id}/c.md`)).toBe(false)

    // 无关会话产物不受影响
    expect(await api.artifact.list({ sessionId: unrelated.id })).toHaveLength(1)
    expect(mocks.files.has(`artifacts/${unrelated.id}/u.md`)).toBe(true)
  })
})
