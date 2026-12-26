/**
 * iOS 宿主 P2 统一业务模块桥接单测：
 * - IOS-KN-01..03：知识库笔记打开/读写/防抖广播/路径隔离与越界 fail-closed
 * - IOS-AM-01：智能体监控列表与详情（血缘排序、自定义 Provider 名、host 环境不误标、无 conversationId）
 * - IOS-SC-01：斜杠命令列表（项目会话、Bot workProject、无项目/null/扫描失败降级、项目覆盖同名 skill）
 * - IOS-CS-01：配置分享导出/导入端到端闭环（含 inproc 排除与 widget-<id>、ssh 跳过）
 * - IOS-WS-01：商业搜索 API 配置/密钥/测试端到端契约（不泄明文、失败脱敏、删后不发请求）
 * - IOS-TG-01：Telegram Bot 增删改查与校验端到端契约（不泄 token、allowedUsers、空 token 不覆盖、无 username 清空）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMonitorRow, DurableSession, SessionHostDeps } from '@shuvix/agent-runtime'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import {
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_USER_PROJECT_ID
} from '@shuvix/chat-protocol/knowledge'
import { piProviderIdOf } from '@shuvix/chat-protocol/providerIdentity'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ConfigSharePayload } from '@shuvix/chat-protocol/types/configShare'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import type { IosAuxiliaryStores } from '../iosAuxiliaryStores'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const HOST_BASE = '/native/Documents/shuvix'
const SESSIONS_FILE = 'ios-sessions.json'
const SETTINGS_FILE = 'ios-settings.json'

interface FakeMonitorSession {
  rows?: AgentMonitorRow[]
  lock?: { conversationId: number }
  spawned?: Array<{ agentId: string; conversationId: number }>
  agentInfoByConv?: Record<number, AgentRuntimeInfo>
  closed?: boolean
}

const mocks = vi.hoisted(() => {
  const norm = (p: string): string => {
    const s = String(p)
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
    return s.length > 1 ? s.replace(/\/+$/, '') : s
  }
  const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })

  function makeExecFs() {
    const files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
    const dirs = new Set<string>(['/'])
    let clock = 1000
    let failReadPred: ((absPath: string) => boolean) | null = null
    let failReaddirPred: ((absPath: string) => boolean) | null = null

    const parentDirs = (p: string): string[] => {
      const out: string[] = []
      let cur = p.slice(0, p.lastIndexOf('/')) || '/'
      while (cur && cur !== '/') {
        out.unshift(cur)
        cur = cur.slice(0, cur.lastIndexOf('/')) || '/'
      }
      return out
    }
    const existsDir = (p: string): boolean =>
      dirs.has(p) || p === '/' || [...files.keys(), ...dirs].some((k) => k.startsWith(`${p}/`))

    const putFile = (path: string, content: string | Uint8Array): void => {
      const p = norm(path)
      for (const d of parentDirs(p)) dirs.add(d)
      files.set(p, {
        bytes: typeof content === 'string' ? new TextEncoder().encode(content) : content.slice(),
        mtimeMs: ++clock
      })
    }

    const stat = vi.fn(async (path: string) => {
      const p = norm(path)
      const f = files.get(p)
      if (f) {
        return {
          exists: true,
          is_file: true,
          is_dir: false,
          is_symlink: false,
          size: f.bytes.byteLength,
          mtime_ms: f.mtimeMs
        }
      }
      if (existsDir(p)) {
        return {
          exists: true,
          is_file: false,
          is_dir: true,
          is_symlink: false,
          size: 0,
          mtime_ms: 1
        }
      }
      return { exists: false, is_file: false, is_dir: false }
    })

    const readBytes = vi.fn(async (path: string, offset = 0, length?: number) => {
      const p = norm(path)
      if (failReadPred?.(p)) throw new Error(`EIO simulated read error: ${p}`)
      const f = files.get(p)
      if (!f) throw enoent(path)
      const start = Math.max(0, offset)
      const end =
        length === undefined ? f.bytes.byteLength : Math.min(f.bytes.byteLength, start + length)
      const data = f.bytes.slice(start, end)
      return {
        data,
        eof: end >= f.bytes.byteLength,
        bytes_read: data.byteLength,
        total_size: f.bytes.byteLength
      }
    })

    const readStream = vi.fn((path: string) => {
      return (async function* () {
        const p = norm(path)
        if (failReadPred?.(p)) throw new Error(`EIO simulated read error: ${p}`)
        const f = files.get(p)
        if (!f) throw enoent(path)
        yield f.bytes.slice()
      })()
    })

    const writeBytes = vi.fn(async (path: string, bytes: Uint8Array) => {
      putFile(path, bytes)
      return { bytes_written: bytes.byteLength, mtime_ms: ++clock }
    })

    const readdir = vi.fn(async (path: string) => {
      const p = norm(path)
      if (failReaddirPred?.(p)) throw new Error(`EIO simulated readdir error: ${p}`)
      if (!existsDir(p)) throw enoent(p)
      const prefix = p === '/' ? '/' : `${p}/`
      const map = new Map<string, boolean>()
      for (const d of dirs) {
        if (!d.startsWith(prefix) || d === p) continue
        const seg = d.slice(prefix.length).split('/')[0]
        if (seg) map.set(seg, true)
      }
      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue
        const [seg, ...more] = f.slice(prefix.length).split('/')
        if (seg) map.set(seg, more.length > 0 ? true : (map.get(seg) ?? false))
      }
      return [...map.entries()].map(([name, is_dir]) => ({
        name,
        is_dir,
        is_file: !is_dir,
        is_symlink: false
      }))
    })

    const remove = vi.fn(async (path: string) => {
      const p = norm(path)
      files.delete(p)
      for (const k of [...files.keys()]) if (k.startsWith(`${p}/`)) files.delete(k)
      for (const d of [...dirs]) if (d === p || d.startsWith(`${p}/`)) dirs.delete(d)
    })

    const rename = vi.fn(async (from: string, to: string) => {
      const a = norm(from)
      const b = norm(to)
      const moved = [...files.entries()].filter(([k]) => k === a || k.startsWith(`${a}/`))
      for (const [k] of moved) files.delete(k)
      for (const [k, v] of moved) putFile(b + k.slice(a.length), v.bytes)
    })

    const listFiles = vi.fn(
      async (params: {
        cwd: string
        globs?: string[]
        exclude_globs?: string[]
        include_hidden?: boolean
      }) => {
        const prefix = `${norm(params.cwd)}/`
        let rels = [...files.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((k) => k.slice(prefix.length))
        if (params.include_hidden === false) {
          rels = rels.filter((r) => !r.split('/').some((s) => s.startsWith('.')))
        }
        for (const pat of params.exclude_globs ?? []) {
          const base = pat.replace(/\/\*\*$/, '')
          rels = rels.filter((r) => r !== base && !r.startsWith(`${base}/`))
        }
        if (params.globs?.some((g) => g.includes('*.md'))) {
          rels = rels.filter((r) => r.endsWith('.md'))
        }
        rels.sort()
        return { files: rels.map((path) => ({ path })), truncated: false }
      }
    )

    const realpath = vi.fn(async (path: string) => norm(path))
    const grep = vi.fn(async () => ({ matches: [] }))
    const readLink = vi.fn(async () => ({ is_symlink: false }))

    const client = {
      stat,
      readBytes,
      readStream,
      writeBytes,
      readdir,
      remove,
      rename,
      listFiles,
      realpath,
      grep,
      readLink
    }

    return {
      client,
      files,
      dirs,
      putFile,
      readBytes,
      writeBytes,
      readdir,
      textOf: (p: string) => {
        const f = files.get(norm(p))
        return f ? new TextDecoder().decode(f.bytes) : undefined
      },
      setFailRead: (fn: ((absPath: string) => boolean) | null) => {
        failReadPred = fn
      },
      setFailReaddir: (fn: ((absPath: string) => boolean) | null) => {
        failReaddirPred = fn
      },
      reset() {
        files.clear()
        dirs.clear()
        dirs.add('/')
        failReadPred = null
        failReaddirPred = null
        stat.mockClear()
        readBytes.mockClear()
        readStream.mockClear()
        writeBytes.mockClear()
        readdir.mockClear()
        remove.mockClear()
        rename.mockClear()
        listFiles.mockClear()
        realpath.mockClear()
      }
    }
  }

  const hostFs = makeExecFs()
  const unkernelFs = makeExecFs()
  let status: SandboxStatus = { phase: 'idle' }
  const mkDriver = (fsObj: { client: unknown }) => ({
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn<() => Promise<unknown>>(async () => {
      status = { phase: 'running' }
      return fsObj.client
    }),
    mountWorkspace: vi.fn(async (key: string) => `/workspace/${key}`),
    unmountWorkspace: vi.fn(async () => undefined),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  })

  const hostDriver = mkDriver(hostFs)
  const unkernelDriver = mkDriver(unkernelFs)
  const nativeFiles = new Map<string, string>()
  const monitorSessions = new Map<string, FakeMonitorSession>()
  let lastAuxStores: IosAuxiliaryStores | null = null

  return {
    hostFs,
    unkernelFs,
    hostDriver,
    unkernelDriver,
    nativeFiles,
    monitorSessions,
    getAuxStores: () => lastAuxStores,
    setAuxStores: (s: IosAuxiliaryStores) => {
      lastAuxStores = s
    },
    readNativeBasePath: vi.fn(async () => `${HOST_BASE}/`),
    resetSqlite: vi.fn(),
    reset() {
      hostFs.reset()
      unkernelFs.reset()
      nativeFiles.clear()
      monitorSessions.clear()
      lastAuxStores = null
      status = { phase: 'idle' }
      this.resetSqlite.mockReset()
      this.readNativeBasePath.mockClear()
      for (const fn of Object.values(hostDriver)) fn.mockClear()
      for (const fn of Object.values(unkernelDriver)) fn.mockClear()
    }
  }
})

function buildFakeMonitorDurable(cfg: FakeMonitorSession): DurableSession {
  return {
    closed: cfg.closed ?? false,
    lock: cfg.lock,
    monitorSnapshot: vi.fn(async () => cfg.rows ?? []),
    spawnedRecords: vi.fn(() => cfg.spawned ?? []),
    agentInfo: vi.fn(async (convId: number) => cfg.agentInfoByConv?.[convId]),
    pendingInputs: vi.fn(() => [])
  } as unknown as DurableSession
}

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: (name: string) =>
    name === 'ShuviXFs'
      ? { basePath: async () => ({ path: `${HOST_BASE}/` }) }
      : { openExternal: vi.fn(async () => ({ success: true })) }
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', async () => {
  const { MemoryStorage } = await import('@earendil-works/pi-durable')
  return {
    IndexedDbStorage: {
      open: vi.fn(async () => new MemoryStorage()),
      delete: vi.fn(async () => undefined)
    }
  }
})

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.unkernelDriver
}))

vi.mock('../iosHostExecdDriver', () => ({
  iosHostExecdDriver: mocks.hostDriver,
  readNativeShuvixBasePath: mocks.readNativeBasePath
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (relPath: string) => mocks.nativeFiles.get(relPath) ?? null),
  writeHostText: vi.fn(async (relPath: string, text: string) => {
    mocks.nativeFiles.set(relPath, text)
  }),
  removeHostFile: vi.fn(async (relPath: string) => {
    mocks.nativeFiles.delete(relPath)
  }),
  listHostDir: vi.fn(async (relPath = '') => {
    const normalized = relPath.replace(/^\/+|\/+$/g, '')
    const prefix = normalized ? `${normalized}/` : ''
    const seen = new Map<string, boolean>()
    for (const key of mocks.nativeFiles.keys()) {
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

vi.mock('../iosAuxiliaryStores', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../iosAuxiliaryStores')>()
  return {
    ...actual,
    createIosAuxiliaryStores: async () => {
      const stores = await actual.createIosAuxiliaryStores()
      mocks.setAuxStores(stores)
      return stores
    }
  }
})

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      const realHost = actual.createSessionHost(deps)
      const origOpenIds = realHost.openSessionIds.bind(realHost)
      const origGet = realHost.get.bind(realHost)
      realHost.openSessionIds = () => {
        const ids = new Set<string>(origOpenIds())
        for (const id of mocks.monitorSessions.keys()) ids.add(id)
        return [...ids]
      }
      realHost.get = (sessionId: string) => {
        const cfg = mocks.monitorSessions.get(sessionId)
        if (cfg) return buildFakeMonitorDurable(cfg)
        return origGet(sessionId)
      }
      return realHost
    })
  }
})

import { createIosWindowApi } from '../iosApiBridge'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function seedSettings(settings: Record<string, string>): void {
  mocks.nativeFiles.set(SETTINGS_FILE, JSON.stringify(settings))
}

beforeEach(() => {
  mocks.reset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── Knowledge Notes & File Read/Write ─────────────────────────────────────────

describe('createIosWindowApi · P2 Knowledge Note Pipeline', () => {
  it('IOS-KN-01 knowledge.openNote 三承载项目建/复用且跨承载不串用', async () => {
    seedSettings({ 'general.language': 'en' })
    mocks.hostFs.putFile(`${HOST_BASE}/knowledge-shuvix/projects/p1/guide.md`, '# Project Guide')
    mocks.hostFs.putFile(`${HOST_BASE}/knowledge/notes/guide.md`, '# User Guide')
    mocks.hostFs.putFile(
      `${HOST_BASE}/.shuvix-knowledge-builtin/shuvix/en/agent-md.md`,
      '# Agent MD'
    )

    const api = await createApi()

    // 1. 项目库
    const projNote1 = await api.knowledge.openNote({
      path: 'projects/p1/guide.md',
      title: 'Project Guide'
    })
    expect(projNote1.projectId).toBe(KNOWLEDGE_PROJECT_ID)
    expect(projNote1.settings.notebookPath).toBe('projects/p1/guide.md')
    // 重复打开复用同会话
    const projNote2 = await api.knowledge.openNote({ path: 'projects/p1/guide.md' })
    expect(projNote2.id).toBe(projNote1.id)

    // 2. 用户库
    const userNote1 = await api.knowledge.openNote({ path: 'knowledge/notes/guide.md' })
    expect(userNote1.projectId).toBe(KNOWLEDGE_USER_PROJECT_ID)
    expect(userNote1.settings.notebookPath).toBe('notes/guide.md')
    expect(userNote1.id).not.toBe(projNote1.id)
    const userNote2 = await api.knowledge.openNote({ path: 'knowledge/notes/guide.md' })
    expect(userNote2.id).toBe(userNote1.id)

    // 3. 内置手册
    const builtinNote1 = await api.knowledge.openNote({ path: 'builtin/shuvix/agent-md.md' })
    expect(builtinNote1.projectId).toBe(KNOWLEDGE_BUILTIN_PROJECT_ID)
    expect(builtinNote1.settings.notebookPath).toBe('agent-md.md')
    expect(builtinNote1.id).not.toBe(projNote1.id)
    expect(builtinNote1.id).not.toBe(userNote1.id)
    const builtinNote2 = await api.knowledge.openNote({ path: 'builtin/shuvix/agent-md.md' })
    expect(builtinNote2.id).toBe(builtinNote1.id)
  })

  it('IOS-KN-02 files.read 正常读写、内置手册盘面失败回落内联文案、不匹配/越界 fail-closed 与非知识库会话越界拒绝', async () => {
    seedSettings({ 'general.language': 'en' })
    mocks.hostFs.putFile(`${HOST_BASE}/knowledge-shuvix/projects/p1/doc.md`, '# Project Doc\nBody')
    mocks.hostFs.putFile(`${HOST_BASE}/knowledge/mybase/note.md`, '# User Note')
    mocks.hostFs.putFile(
      `${HOST_BASE}/.shuvix-knowledge-builtin/shuvix/en/agent-md.md`,
      '# On-Disk Agent MD'
    )
    mocks.hostFs.putFile('/outside-secret.txt', 'TOP_SECRET')

    const api = await createApi()

    // 1. 项目库会话正常读
    const projNote = await api.knowledge.openNote({ path: 'projects/p1/doc.md' })
    const projRead = await api.files.read({
      sessionId: projNote.id,
      path: 'projects/p1/doc.md'
    })
    expect(projRead.kind).toBe('text')
    if (projRead.kind === 'text') expect(projRead.content).toContain('# Project Doc')

    // 2. 用户库会话正常读
    const userNote = await api.knowledge.openNote({ path: 'knowledge/mybase/note.md' })
    const userRead = await api.files.read({
      sessionId: userNote.id,
      path: 'mybase/note.md'
    })
    expect(userRead.kind).toBe('text')
    if (userRead.kind === 'text') expect(userRead.content).toBe('# User Note')

    // 3. 内置手册盘面读失败时自动回落内联文案
    const builtinNote = await api.knowledge.openNote({ path: 'builtin/shuvix/agent-md.md' })
    mocks.hostFs.setFailRead((p) => p.includes('.shuvix-knowledge-builtin'))
    const fallbackRead = await api.files.read({
      sessionId: builtinNote.id,
      path: 'agent-md.md'
    })
    expect(fallbackRead.kind).toBe('text')
    if (fallbackRead.kind === 'text') {
      expect(fallbackRead.content.length).toBeGreaterThan(50)
      expect(fallbackRead.content).not.toBe('# On-Disk Agent MD')
    }
    mocks.hostFs.setFailRead(null)

    // 4. 知识库会话请求不匹配或越界路径 fail-closed，且不调 readBytes
    mocks.hostFs.readBytes.mockClear()
    for (const badPath of [
      'projects/p1/other.md',
      'projects/p1/../p2/secret.md',
      '../outside-secret.txt',
      '/outside-secret.txt'
    ]) {
      const res = await api.files.read({ sessionId: projNote.id, path: badPath })
      expect(res.kind, badPath).toBe('error')
    }
    expect(mocks.hostFs.readBytes).not.toHaveBeenCalled()

    // 5. 非知识库会话尝试通过 knowledge/../../ 或 projects/../../ 越界逃逸 baseAbs 被拒绝（缺陷 #6）
    const plainSession = await api.session.create({ title: 'Plain Chat' })
    mocks.hostFs.readBytes.mockClear()
    for (const escapePath of [
      'knowledge/../../../../outside-secret.txt',
      'projects/../../../outside-secret.txt',
      'bots/../../../outside-secret.txt'
    ]) {
      const res = await api.files.read({ sessionId: plainSession.id, path: escapePath })
      expect(res.kind, escapePath).toBe('error')
    }
    expect(mocks.hostFs.readBytes).not.toHaveBeenCalled()
  })

  it('IOS-KN-03 files.write 拒绝内置只读与不匹配/越界路径，合法写入落盘并经 300ms 去抖广播 knowledge.changed', async () => {
    seedSettings({ 'general.language': 'en' })
    mocks.hostFs.putFile(`${HOST_BASE}/knowledge-shuvix/projects/p1/doc.md`, '# Initial Proj')
    mocks.hostFs.putFile(`${HOST_BASE}/knowledge/mybase/note.md`, '# Initial User')
    mocks.hostFs.putFile(
      `${HOST_BASE}/.shuvix-knowledge-builtin/shuvix/en/agent-md.md`,
      '# Builtin'
    )

    const api = await createApi()
    const events: AppEvent[] = []
    const off = api.events.subscribe((ev) => events.push(ev))

    const projNote = await api.knowledge.openNote({ path: 'projects/p1/doc.md' })
    const userNote = await api.knowledge.openNote({ path: 'knowledge/mybase/note.md' })
    const builtinNote = await api.knowledge.openNote({ path: 'builtin/shuvix/agent-md.md' })

    // 1. 拒绝内置手册只读写入（盘面内容保持原状不被篡改）
    const builtinDiskPath = `${HOST_BASE}/.shuvix-knowledge-builtin/shuvix/en/agent-md.md`
    const builtinBefore = mocks.hostFs.textOf(builtinDiskPath)
    expect(builtinBefore).toBeTruthy()
    const builtinWrite = await api.files.write({
      sessionId: builtinNote.id,
      path: 'agent-md.md',
      content: 'tampered'
    })
    expect(builtinWrite.ok).toBe(false)
    expect(mocks.hostFs.textOf(builtinDiskPath)).toBe(builtinBefore)

    // 2. 拒绝不匹配与越界路径（知识库会话 + 非知识库会话缺陷 #6 逃逸）
    const badProjWrite = await api.files.write({
      sessionId: projNote.id,
      path: 'projects/p1/../p2/other.md',
      content: 'hack'
    })
    expect(badProjWrite.ok).toBe(false)

    const plainSession = await api.session.create({ title: 'Plain' })
    const escapeWrite = await api.files.write({
      sessionId: plainSession.id,
      path: 'knowledge/../../../../outside-pwn.md',
      content: 'hack'
    })
    expect(escapeWrite.ok).toBe(false)

    // 3. 合法写入项目库与用户库笔记：落盘并在 300ms 去抖后广播 knowledge.changed
    events.length = 0
    expect(
      await api.files.write({
        sessionId: projNote.id,
        path: 'projects/p1/doc.md',
        content: '# Updated Proj\nNew content'
      })
    ).toEqual({ ok: true })
    expect(
      await api.files.write({
        sessionId: userNote.id,
        path: 'mybase/note.md',
        content: '# Updated User\nFresh content'
      })
    ).toEqual({ ok: true })

    expect(mocks.hostFs.textOf(`${HOST_BASE}/knowledge-shuvix/projects/p1/doc.md`)).toBe(
      '# Updated Proj\nNew content'
    )
    expect(mocks.hostFs.textOf(`${HOST_BASE}/knowledge/mybase/note.md`)).toBe(
      '# Updated User\nFresh content'
    )

    // 去抖期内尚未广播
    expect(events.filter((e) => e.type === 'knowledge.changed')).toHaveLength(0)

    // 超过 300ms 去抖后收到 knowledge.changed 广播
    await vi.waitFor(
      () => {
        expect(events.some((e) => e.type === 'knowledge.changed')).toBe(true)
      },
      { timeout: 5000 }
    )
    off()
  })
})

// ── Agent Monitor ─────────────────────────────────────────────────────────────

describe('createIosWindowApi · P2 Agent Monitor', () => {
  it('IOS-AM-01 agent.monitorList 血缘排序/自定义 Provider 名/host 环境不误标/无 conversationId & monitorDetail 根与派生查询', async () => {
    // 预置一条内部 host 会话（rawEnvId === 'host'）验证缺陷 #5 不误标 Alpine
    const now = Date.now()
    mocks.nativeFiles.set(
      SESSIONS_FILE,
      JSON.stringify([
        {
          id: 'sess-host-internal',
          title: 'Internal Host Task',
          projectId: null,
          parentId: null,
          storageKind: 'durable-sqlite-1',
          settings: { enabledTools: [], runtimeEnvId: HOST_ENVIRONMENT_ID },
          createdAt: now,
          updatedAt: now,
          lastActiveAt: now
        }
      ])
    )

    const api = await createApi()

    // 创建自定义 Provider 验证 policyProviderName 映射
    const createdProv = await api.provider.add({
      name: 'my-gateway',
      baseUrl: 'https://gw.example.com/v1',
      apiKey: 'sk-gateway-1234',
      apiProtocol: 'openai-completions'
    })
    const provPiId = piProviderIdOf({
      id: createdProv.id,
      name: 'my-gateway',
      isBuiltin: false
    })!

    // 普通沙盒会话
    const sandboxSess = await api.session.create({ title: 'Sandbox Work' })

    const rootInfo = {
      agentId: sandboxSess.id,
      profileName: 'work',
      model: { provider: provPiId, id: 'gw-model', contextWindow: 64_000 },
      thinkingLevel: 'off',
      tools: []
    } as unknown as AgentRuntimeInfo
    const spawnedInfo = {
      agentId: 'sub-explorer-1',
      profileName: 'explore',
      model: { provider: provPiId, id: 'gw-model', contextWindow: 64_000 },
      thinkingLevel: 'off',
      tools: []
    } as unknown as AgentRuntimeInfo

    const baseRow = {
      queue: { steer: 0, followUp: 0 },
      model: { provider: provPiId, id: 'gw-model', contextWindow: 64_000 },
      thinkingLevel: 'off' as const,
      toolCount: 4,
      contextTokens: 1200,
      cache: { input: 100, cacheRead: 0, cacheWrite: 0, reported: false },
      startedAt: 1000
    }

    mocks.monitorSessions.set('sess-host-internal', {
      lock: { conversationId: 1 },
      rows: [
        {
          ...baseRow,
          agentId: 'sess-host-internal',
          kind: 'root',
          rootSessionId: 'sess-host-internal',
          depth: 0,
          profileName: 'work',
          conversationId: 1,
          phase: 'idle',
          lastActivityAt: 900
        }
      ]
    })
    mocks.monitorSessions.set(sandboxSess.id, {
      lock: { conversationId: 10 },
      spawned: [{ agentId: 'sub-explorer-1', conversationId: 11 }],
      agentInfoByConv: { 10: rootInfo, 11: spawnedInfo },
      rows: [
        {
          ...baseRow,
          agentId: sandboxSess.id,
          kind: 'root',
          rootSessionId: sandboxSess.id,
          depth: 0,
          profileName: 'work',
          conversationId: 10,
          phase: 'idle',
          lastActivityAt: 200
        },
        {
          ...baseRow,
          agentId: 'sub-explorer-1',
          kind: 'spawned',
          rootSessionId: sandboxSess.id,
          parentAgentId: sandboxSess.id,
          depth: 1,
          profileName: 'explore',
          displayName: 'Explorer',
          conversationId: 11,
          phase: 'turn',
          lastActivityAt: 500
        }
      ]
    })

    const list = await api.agent.monitorList()
    // sandboxSess 组含 turn 态子 agent，血缘排在 idle 的 sess-host-internal 前面，组内父在前子在后
    expect(list.map((e) => e.agentId)).toEqual([
      sandboxSess.id,
      'sub-explorer-1',
      'sess-host-internal'
    ])

    // 所有条目剥离 conversationId，provider 映射为自定义名 'my-gateway'
    for (const entry of list) {
      expect('conversationId' in entry).toBe(false)
      expect(entry.model.provider).toBe('my-gateway')
    }

    const byId = new Map(list.map((e) => [e.agentId, e]))
    expect(byId.get(sandboxSess.id)).toMatchObject({
      rootSessionTitle: 'Sandbox Work',
      runtimeEnvName: expect.any(String)
    })
    expect(byId.get(sandboxSess.id)!.displayName).toContain(
      byId.get(sandboxSess.id)!.runtimeEnvName!
    )

    // 内部 host 会话不误标 Alpine 沙盒环境名（缺陷 #5）
    const hostEntry = byId.get('sess-host-internal')!
    expect(hostEntry.rootSessionTitle).toBe('Internal Host Task')
    expect(hostEntry.runtimeEnvName).toBeUndefined()
    expect(hostEntry.displayName).not.toContain('Alpine')

    // monitorDetail：根 agent 与派生 agent 均可查到，未知 id 返回 null
    expect(await api.agent.monitorDetail(sandboxSess.id)).toEqual(rootInfo)
    expect(await api.agent.monitorDetail('sub-explorer-1')).toEqual(spawnedInfo)
    expect(await api.agent.monitorDetail('non-existent-agent')).toBeNull()
  })
})

// ── Slash Commands ────────────────────────────────────────────────────────────

describe('createIosWindowApi · P2 Slash Commands', () => {
  it('IOS-SC-01 command.list 覆盖项目会话、Bot workProject、无项目/null/扫描失败降级及项目覆盖同名 skill', async () => {
    // 预置两个已启用用户 skill：shared-cmd（将被项目同名命令覆盖）与 only-skill（保留为 skill）
    mocks.nativeFiles.set(
      'skills/shared-cmd/SKILL.md',
      '---\nname: shared-cmd\ndescription: Skill version\n---\nSkill body $ARGUMENTS'
    )
    mocks.nativeFiles.set(
      'skills/only-skill/SKILL.md',
      '---\nname: only-skill\ndescription: Standalone skill\n---\nStandalone body'
    )

    const api = await createApi()

    // 创建项目并在其 .claude/commands 下放置自定义命令 + 同名覆盖 skill 'shared-cmd'
    const proj = await api.project.create({
      name: 'CmdProj',
      path: `${HOST_BASE}/projects/cmd-proj`
    })
    mocks.hostFs.putFile(
      `${proj.path}/.claude/commands/review.md`,
      '---\nname: Project Review\ndescription: Review diff\n---\nReview $ARGUMENTS'
    )
    mocks.hostFs.putFile(
      `${proj.path}/.claude/commands/ops/ship.md`,
      '---\nname: Ship\ndescription: Ship release\n---\nShip $ARGUMENTS'
    )
    mocks.hostFs.putFile(
      `${proj.path}/.claude/commands/shared-cmd.md`,
      '---\nname: Project Shared\ndescription: Project override\n---\nProject body $ARGUMENTS'
    )

    // 1. 普通项目会话：发现项目命令 + 项目 shared-cmd 覆盖同名 skill + 保留不冲突的 only-skill
    const projSession = await api.session.create({ title: 'Proj Chat', projectId: proj.id })
    const projCmds = (await api.command.list({ sessionId: projSession.id })) as SlashCommand[]
    expect(projCmds.find((c) => c.commandId === 'review')).toMatchObject({
      kind: 'project',
      name: 'Project Review'
    })
    expect(projCmds.find((c) => c.commandId === 'ops:ship')).toMatchObject({
      kind: 'project',
      name: 'Ship'
    })
    expect(projCmds.find((c) => c.commandId === 'shared-cmd')).toMatchObject({
      kind: 'project',
      name: 'Project Shared'
    })
    expect(projCmds.filter((c) => c.commandId === 'shared-cmd')).toHaveLength(1)
    expect(projCmds.find((c) => c.commandId === 'only-skill')).toMatchObject({
      kind: 'skill',
      name: 'only-skill'
    })

    // 2. Bot workProject 会话同样解析到对应项目命令
    const botSession = await api.session.create({
      title: 'Bot Work',
      bot: 'daily',
      workProject: proj.id
    })
    const botCmds = (await api.command.list({ sessionId: botSession.id })) as SlashCommand[]
    expect(botCmds.find((c) => c.commandId === 'review')?.kind).toBe('project')
    expect(botCmds.find((c) => c.commandId === 'ops:ship')?.kind).toBe('project')
    expect(botCmds.find((c) => c.commandId === 'shared-cmd')?.kind).toBe('project')

    // 3. 无项目会话与 sessionId: null 仅返回 skill 命令（不含项目命令，shared-cmd 回到 skill 版本）
    const plainSession = await api.session.create({ title: 'No Project' })
    const plainCmds = (await api.command.list({ sessionId: plainSession.id })) as SlashCommand[]
    expect(plainCmds.some((c) => c.commandId === 'review')).toBe(false)
    expect(plainCmds.find((c) => c.commandId === 'shared-cmd')).toMatchObject({
      kind: 'skill',
      description: 'Skill version'
    })
    expect(plainCmds.find((c) => c.commandId === 'only-skill')?.kind).toBe('skill')

    const nullCmds = (await api.command.list({ sessionId: null })) as SlashCommand[]
    expect(nullCmds.some((c) => c.commandId === 'review')).toBe(false)
    expect(nullCmds.every((c) => c.kind === 'skill')).toBe(true)
    expect(nullCmds.find((c) => c.commandId === 'shared-cmd')?.kind).toBe('skill')

    // 4. 扫描目录失败时优雅降级，不抛错且仍返回 skill 命令
    mocks.hostFs.setFailReaddir((p) => p.includes('.claude/commands'))
    const degraded = (await api.command.list({ sessionId: projSession.id })) as SlashCommand[]
    expect(degraded.some((c) => c.commandId === 'review')).toBe(false)
    expect(degraded.find((c) => c.commandId === 'shared-cmd')?.kind).toBe('skill')
    expect(degraded.find((c) => c.commandId === 'only-skill')?.kind).toBe('skill')
    mocks.hostFs.setFailReaddir(null)
  })
})

// ── Config Share ──────────────────────────────────────────────────────────────

describe('createIosWindowApi · P2 Config Share', () => {
  it('IOS-CS-01 config 导出/解码/预演/导入端到端闭环（排除 inproc ssh，跳过 widget-foo 与 ssh）', async () => {
    const api = await createApi()

    // 1. 准备数据：自定义 Provider + 模型 + 外部 HTTP MCP（内置 inproc ssh 已自动注册）
    const prov = await api.provider.add({
      name: 'share-custom',
      baseUrl: 'https://share.example.com/v1',
      apiKey: 'sk-share-secret-9999',
      apiProtocol: 'openai-completions'
    })
    expect(await api.provider.addModel({ providerId: prov.id, modelId: 'share-model-1' })).toEqual({
      success: true
    })
    const addedMcp = await api.mcp.add({
      name: 'docs-http',
      type: 'http',
      url: 'https://mcp.docs.example.com',
      headers: { Authorization: 'Bearer mcp-secret' }
    })
    expect(addedMcp.success).toBe(true)

    // 2. buildExportSnapshot：包含自定义 Provider + 模型 + 外部 MCP，排除内置 inproc ssh
    const snap = await api.config.buildExportSnapshot()
    const snapProv = snap.providers.find((p) => p.name === 'share-custom')
    expect(snapProv).toBeDefined()
    expect(snapProv!.models.map((m) => m.modelId)).toContain('share-model-1')
    expect(snap.mcpServers.map((s) => s.name)).toContain('docs-http')
    expect(snap.mcpServers.map((s) => s.name)).not.toContain('ssh')

    // 3. buildExportPayload & parseImportPayload
    const encoded = await api.config.buildExportPayload({
      providers: [{ name: 'share-custom', modelIds: ['share-model-1'], includeApiKey: true }],
      mcpServers: [{ name: 'docs-http', includeSensitive: true }]
    })
    const parsed = await api.config.parseImportPayload(encoded)
    expect(parsed.providers?.map((p) => p.name)).toEqual(['share-custom'])
    expect(parsed.mcpServers?.map((s) => s.name)).toEqual(['docs-http'])

    // 4. 在一个干净实例中导入（同时掺入非法 widget-foo 与 ssh 验证 plan/apply 均跳过）
    mocks.reset()
    const freshApi = await createApi()
    const augmentedPayload: ConfigSharePayload = {
      ...parsed,
      mcpServers: [
        ...(parsed.mcpServers ?? []),
        {
          name: 'widget-foo',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://bad-widget',
          headers: {},
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        },
        {
          name: 'ssh',
          type: 'http',
          command: null,
          args: [],
          env: {},
          url: 'https://bad-ssh',
          headers: {},
          metadata: null,
          sensitiveStripped: false,
          isBuiltin: false
        }
      ]
    }

    const plan = await freshApi.config.planImport(augmentedPayload)
    expect(plan.providers).toEqual([
      { name: 'share-custom', action: 'create', modelIds: ['share-model-1'], missingApiKey: false }
    ])
    expect(plan.mcpServers.map((s) => ({ name: s.name, action: s.action }))).toEqual([
      { name: 'docs-http', action: 'create' },
      { name: 'widget-foo', action: 'skipBuiltin' },
      { name: 'ssh', action: 'skipBuiltin' }
    ])

    const applyRes = await freshApi.config.applyImport({
      payload: augmentedPayload,
      selection: {
        providerNames: ['share-custom'],
        modelKeys: ['share-custom::share-model-1'],
        mcpNames: ['docs-http', 'widget-foo', 'ssh']
      }
    })
    expect(applyRes.providers).toEqual([{ name: 'share-custom', ok: true }])
    expect(applyRes.mcpServers[0]).toEqual({ name: 'docs-http', ok: true })
    expect(applyRes.mcpServers[1]).toMatchObject({ name: 'widget-foo', ok: false })
    expect(applyRes.mcpServers[2]).toMatchObject({ name: 'ssh', ok: false })

    // 验证新实例已真实落库 Provider、Model 与 docs-http，且未落库 widget-foo
    const importedProv = (await freshApi.provider.listAll()).find((p) => p.name === 'share-custom')
    expect(importedProv).toBeDefined()
    const importedModels = await freshApi.provider.listModels(importedProv!.id)
    expect(importedModels.map((m) => m.modelId)).toContain('share-model-1')
    const mcpList = await freshApi.mcp.list()
    expect(mcpList.some((m) => m.name === 'docs-http')).toBe(true)
    expect(mcpList.some((m) => m.name === 'widget-foo')).toBe(false)
  })
})

// ── Web Search API ────────────────────────────────────────────────────────────

describe('createIosWindowApi · P2 Web Search API', () => {
  it('IOS-WS-01 webSearch.config/setKey/deleteKey/test 不泄明文、失败脱敏、删除后不再发请求', async () => {
    const secret = 'tvly-ios-secret-8765'
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)

    const api = await createApi()

    // 初始未配置
    const initial = await api.webSearch.config()
    expect(initial.provider).toBe('browser')
    expect(initial.keys.tavily).toEqual({ saved: false, last4: '' })

    // 保存密钥：返回 last4 不泄明文
    const afterSet = await api.webSearch.setKey({ provider: 'tavily', apiKey: secret })
    expect(afterSet.keys.tavily).toEqual({ saved: true, last4: '8765' })
    expect(JSON.stringify(afterSet)).not.toContain(secret)

    // test 成功
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: [{ title: 'ShuviX', url: 'https://shuvix.dev', content: 'local AI' }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const okRes = await api.webSearch.test('tavily')
    expect(okRes).toMatchObject({ ok: true, count: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // test 失败（回包带密钥明文）→ 脱敏
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: { error: `rejected ${secret}` } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    const failRes = await api.webSearch.test('tavily')
    expect(failRes.ok).toBe(false)
    if (!failRes.ok) {
      expect(failRes.error).toContain('[key]')
      expect(failRes.error).not.toContain(secret)
    }

    // 删除密钥后再 test 不发网络请求
    const afterDel = await api.webSearch.deleteKey('tavily')
    expect(afterDel.keys.tavily).toEqual({ saved: false, last4: '' })
    fetchMock.mockClear()
    const noKeyRes = await api.webSearch.test('tavily')
    expect(noKeyRes.ok).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

// ── Telegram Bots ─────────────────────────────────────────────────────────────

describe('createIosWindowApi · P2 Telegram Bot Registry', () => {
  it('IOS-TG-01 telegram 增删改查/校验、不泄 token、allowedUsers、空 token 不覆盖、无 username 清空', async () => {
    const token1 = '11111:AA_first_secret_token'
    const token2 = '22222:BB_second_secret_token'
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)

    const api = await createApi()

    // 1. validateToken 成功与失败脱敏
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          result: { id: 1001, first_name: 'Alpha Bot', username: 'alpha_bot' }
        }),
        { status: 200 }
      )
    )
    expect(await api.telegram.validateToken(token1)).toEqual({
      valid: true,
      id: 1001,
      username: 'alpha_bot'
    })

    fetchMock.mockRejectedValueOnce(new Error(`dial failed ${token1}`))
    const badCheck = await api.telegram.validateToken(token1)
    expect(badCheck.valid).toBe(false)
    if (!badCheck.valid) {
      expect(badCheck.error).not.toContain(token1)
      expect(badCheck.error).toContain('[token]')
    }

    // 2. addBot & listBots 不泄露 token
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          result: { id: 1001, first_name: 'Alpha Bot', username: 'alpha_bot' }
        }),
        { status: 200 }
      )
    )
    const added = await api.telegram.addBot({ token: token1 })
    expect(added).toMatchObject({
      id: '1001',
      name: 'Alpha Bot',
      username: 'alpha_bot',
      allowedUsers: []
    })
    expect('token' in added).toBe(false)
    expect(JSON.stringify(added)).not.toContain(token1)

    const listed1 = await api.telegram.listBots()
    expect(listed1).toHaveLength(1)
    expect('token' in listed1[0]).toBe(false)
    expect(JSON.stringify(listed1)).not.toContain(token1)

    // 3. updateBot：更新 name + allowedUsers 且传空串 token: '' 不覆盖旧密钥也不触发网络请求（缺陷 #3）
    fetchMock.mockClear()
    expect(
      await api.telegram.updateBot({
        id: '1001',
        name: 'Alpha Renamed',
        token: '',
        allowedUsers: [12345, 67890]
      })
    ).toEqual({ success: true })
    expect(fetchMock).not.toHaveBeenCalled()

    const listed2 = await api.telegram.listBots()
    expect(listed2[0]).toMatchObject({
      id: '1001',
      name: 'Alpha Renamed',
      username: 'alpha_bot',
      allowedUsers: [12345, 67890]
    })
    // 验证底层 store 仍保留原 token1 未被清空
    const storedAfterEmptyToken = await mocks.getAuxStores()!.telegramBots.findById('1001')
    expect(storedAfterEmptyToken?.token).toBe(token1)

    // 4. updateBot 换绑新 token2，且新 bot 无 username → 将旧 username 清为 ''（缺陷 #3）
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          result: { id: 1001, first_name: 'Nameless Bot' }
        }),
        { status: 200 }
      )
    )
    expect(await api.telegram.updateBot({ id: '1001', token: token2 })).toEqual({ success: true })
    const listed3 = await api.telegram.listBots()
    expect(listed3[0]).toMatchObject({
      id: '1001',
      name: 'Alpha Renamed',
      username: '',
      allowedUsers: [12345, 67890]
    })
    const storedAfterSwap = await mocks.getAuxStores()!.telegramBots.findById('1001')
    expect(storedAfterSwap?.token).toBe(token2)

    // 5. deleteBot 清理
    expect(await api.telegram.deleteBot('1001')).toEqual({ success: true })
    expect(await api.telegram.listBots()).toEqual([])
  })
})
