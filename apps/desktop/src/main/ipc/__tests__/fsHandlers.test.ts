/**
 * `ipc/fsHandlers.ts`（server mode phase D）—— 服务端文件系统的两条只读通道：`fs:locateFolder`（「在文件管理器中打开」
 * 那几条打开的是哪个目录 / 文件）与 `fs:listDirectories`（web 客户端的目录浏览器）。经注册表的定义直接以窗口 / 网络
 * 上下文调用（`listDefinitions()`）。
 *
 * 替身照 knowledgeHandlers.test.ts：electron 只要 shell 的两个间谍；`utils/paths` 的几个目录指向临时目录的子目录；
 * services/knowledge 的路径三件（entryFilePath / getUserKnowledgeRoot / locateBundle）用**真的**，其余替身；
 * `os.homedir` 指向临时目录里的假主目录（目录列表本身用真的，外面包一层间谍看参数）。
 *
 *   FS-1 agents / policies / hooks / bots / knowledge → 各自「在文件管理器中打开」的那个目录；不在先建；再调一次照常；
 *        网络上下文一样
 *   FS-2 不认识的 kind（含原型链上的名字、非字符串）、没有 kind、参数是 undefined / null → {path:null}，什么也不建
 *   FS-3 knowledgeEntry：用户库 / 项目库的条目 id → 各自根下的绝对路径；落不进任何库的、空的、缺的、非字符串的 → null。
 *        与 knowledge:revealFile 同口径：那边 {success:false} ⇔ 这边 null，不是 null 时就是交给 showItemInFolder 的那个
 *   FS-4 listDirectories：参数原样交给目录列表；不给参数 → 主目录的列表
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientContext } from '../registry'

const state = vi.hoisted(() => ({
  root: '',
  home: '',
  openPath: vi.fn(),
  showItemInFolder: vi.fn(),
  listDirectories: vi.fn(),
  externalDefaultExecd: false,
  getDefaultExecClient: vi.fn()
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => state.externalDefaultExecd,
  getDefaultExecClient: (...args: unknown[]) => state.getDefaultExecClient(...args)
}))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  shell: { openPath: state.openPath, showItemInFolder: state.showItemInFolder }
}))
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  const homedir = (): string => state.home
  return { ...actual, default: { ...actual, homedir }, homedir }
})
vi.mock('../../utils/paths', () => ({
  getDefaultAgentsDir: () => join(state.root, 'agents'),
  getDefaultPoliciesDir: () => join(state.root, 'policies'),
  getDefaultHooksDir: () => join(state.root, 'hooks'),
  getDefaultBotsDir: () => join(state.root, 'bots'),
  getDefaultDailyDir: () => join(state.root, 'daily'),
  getDefaultTrackingDir: () => join(state.root, 'tracking'),
  getShuvixKnowledgeRootDir: () => join(state.root, 'knowledge-shuvix'),
  getBuiltinKnowledgeDir: () => join(state.root, 'knowledge-builtin'),
  getUserKnowledgeRootDir: () => join(state.root, 'knowledge')
}))
vi.mock('i18next', () => ({
  default: { language: 'en', t: (key: string) => key }
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../../services/knowledge', async () => {
  const real = await vi.importActual<typeof import('../../services/knowledge/knowledgePaths')>(
    '../../services/knowledge/knowledgePaths'
  )
  return {
    entryFilePath: real.entryFilePath,
    getUserKnowledgeRoot: real.getUserKnowledgeRoot,
    locateBundle: real.locateBundle,
    createKnowledgeBase: vi.fn(),
    createKnowledgeFolder: vi.fn(),
    createKnowledgeEntry: vi.fn(),
    knowledgeBaseOptions: vi.fn(),
    listKnowledgeEntries: vi.fn(),
    listKnowledgeMentionEntries: vi.fn()
  }
})
vi.mock('../../services/knowledgeNotes', () => ({ openKnowledgeNote: vi.fn() }))
vi.mock('../../services/directoryListing', async () => {
  const real = await vi.importActual<typeof import('../../services/directoryListing')>(
    '../../services/directoryListing'
  )
  state.listDirectories.mockImplementation(real.listDirectories)
  return {
    ...real,
    listDirectories: (...args: unknown[]): unknown => state.listDirectories(...args)
  }
})

import { listDefinitions } from '../registry'
import { registerFsHandlers } from '../fsHandlers'
import { registerKnowledgeHandlers } from '../knowledgeHandlers'
import { setNetworkPathGate } from '../../frontend/network/pathGate'

const netCtx: ClientContext = {
  client: { kind: 'network', id: 'ws:1', remoteAddress: '192.168.1.20', userAgent: 'UA/1' },
  transport: 'network'
}
const winCtx: ClientContext = {
  client: { kind: 'window', id: 'ipc:7', webContentsId: 7 },
  transport: 'ipc'
}

function call(ctx: ClientContext, channel: string, ...args: unknown[]): unknown {
  const definition = listDefinitions().find((d) => d.channel === channel)
  if (!definition) throw new Error(`no definition for ${channel}`)
  return definition.fn(ctx, ...args)
}

const locate = (ctx: ClientContext, params: unknown): unknown =>
  call(ctx, 'fs:locateFolder', params)

/** 每个 kind 对应的那个目录（与 paths 的替身同一份） */
const dirOf = (kind: string): string =>
  ({
    agents: join(state.root, 'agents'),
    policies: join(state.root, 'policies'),
    hooks: join(state.root, 'hooks'),
    bots: join(state.root, 'bots'),
    knowledge: join(state.root, 'knowledge')
  })[kind]!

beforeAll(() => {
  registerFsHandlers()
  registerKnowledgeHandlers()
})

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'shuvix-fs-ipc-'))
  state.home = mkdtempSync(join(tmpdir(), 'shuvix-fs-home-'))
  state.openPath.mockReset().mockResolvedValue('')
  state.showItemInFolder.mockReset()
  state.listDirectories.mockClear()
  state.externalDefaultExecd = false
  state.getDefaultExecClient.mockReset()
})

afterEach(() => {
  setNetworkPathGate(undefined)
  delete process.env.SHUVIX_WORKSPACE_DIR
  state.externalDefaultExecd = false
  rmSync(state.root, { recursive: true, force: true })
  rmSync(state.home, { recursive: true, force: true })
})

describe('FS-1 locateFolder 的几个目录', () => {
  it.each([
    ['window', winCtx],
    ['network', netCtx]
  ])('FS-1 %s 上下文：回那个目录、不在先建、再调一次照常', (_name, ctx) => {
    for (const kind of ['agents', 'policies', 'hooks', 'bots', 'knowledge']) {
      const dir = dirOf(kind)
      expect(existsSync(dir), kind).toBe(false)
      expect(locate(ctx, { kind }), kind).toStrictEqual({ path: dir })
      expect(existsSync(dir), kind).toBe(true)
      expect(locate(ctx, { kind }), kind).toStrictEqual({ path: dir })
    }
    expect(state.openPath).not.toHaveBeenCalled()
    expect(state.showItemInFolder).not.toHaveBeenCalled()
  })
})

describe('FS-2 认不出的参数', () => {
  it('FS-2 → {path:null}，什么也不建', () => {
    for (const params of [
      { kind: 'nope' },
      { kind: 'toString' },
      { kind: '__proto__' },
      { kind: 'constructor' },
      { kind: 5 },
      {},
      undefined,
      null
    ]) {
      expect(locate(netCtx, params), JSON.stringify(params)).toStrictEqual({ path: null })
      expect(locate(winCtx, params), JSON.stringify(params)).toStrictEqual({ path: null })
    }
    expect(readdirSync(state.root)).toStrictEqual([])
  })
})

describe('FS-3 knowledgeEntry', () => {
  it('FS-3 用户库与项目库的条目 → 各自根下的绝对路径；别的 → null', () => {
    expect(locate(netCtx, { kind: 'knowledgeEntry', path: 'knowledge/notes/a.md' })).toStrictEqual({
      path: join(state.root, 'knowledge', 'notes', 'a.md')
    })
    expect(locate(netCtx, { kind: 'knowledgeEntry', path: 'projects/p1/x.md' })).toStrictEqual({
      path: join(state.root, 'knowledge-shuvix', 'projects', 'p1', 'x.md')
    })
    for (const params of [
      { kind: 'knowledgeEntry', path: 'foo/bar.md' },
      { kind: 'knowledgeEntry', path: 'knowledge/../x.md' },
      { kind: 'knowledgeEntry', path: '' },
      { kind: 'knowledgeEntry' },
      { kind: 'knowledgeEntry', path: 5 }
    ]) {
      expect(locate(netCtx, params), JSON.stringify(params)).toStrictEqual({ path: null })
    }
    // 只算路径，不建东西
    expect(readdirSync(state.root)).toStrictEqual([])
  })

  it('FS-3 与 knowledge:revealFile 同口径', () => {
    for (const path of [
      'knowledge/notes/a.md',
      'projects/p1/x.md',
      'projects/p1/sub/y.md',
      'foo/bar.md',
      'knowledge/../x.md',
      'knowledge/readme.md',
      'knowledge/notes/.trash/a.md',
      '../x.md'
    ]) {
      state.showItemInFolder.mockClear()
      const reveal = call(winCtx, 'knowledge:revealFile', { path }) as { success: boolean }
      const located = locate(netCtx, { kind: 'knowledgeEntry', path }) as { path: string | null }
      if (reveal.success) {
        expect(located.path, path).not.toBeNull()
        expect(state.showItemInFolder, path).toHaveBeenCalledWith(located.path)
      } else {
        expect(located.path, path).toBeNull()
        expect(state.showItemInFolder, path).not.toHaveBeenCalled()
      }
    }
  })
})

describe('FS-4 listDirectories', () => {
  it('FS-4 参数原样交给目录列表', async () => {
    mkdirSync(join(state.root, 'alpha'))
    mkdirSync(join(state.root, '.hidden'))
    const params = { path: state.root, showHidden: true }
    const listing = (await call(netCtx, 'fs:listDirectories', params)) as {
      path: string
      entries: Array<{ name: string }>
    }
    expect(state.listDirectories).toHaveBeenCalledTimes(1)
    expect(state.listDirectories.mock.calls[0][0]).toBe(params)
    expect(listing.path).toBe(state.root)
    expect(listing.entries.map((e) => e.name).sort()).toStrictEqual(['.hidden', 'alpha'])
  })

  it('FS-4 不给参数 → 主目录的列表', async () => {
    mkdirSync(join(state.home, 'Documents'))
    mkdirSync(join(state.home, 'Projects'))
    const listing = (await call(winCtx, 'fs:listDirectories')) as {
      path: string
      home: string
      entries: Array<{ name: string }>
    }
    expect(state.listDirectories).toHaveBeenCalledWith(undefined)
    expect(listing.path).toBe(state.home)
    expect(listing.home).toBe(state.home)
    expect(listing.entries.map((e) => e.name)).toStrictEqual(['Documents', 'Projects'])
  })
})

describe('DESK-06 fs:createDirectory', () => {
  const guardedNetCtx: ClientContext = {
    ...netCtx,
    network: {
      peer: {
        address: '192.168.1.20',
        port: 51234,
        localAddress: '192.168.1.10',
        localPort: 3000,
        family: 'ipv4'
      },
      http: {
        headers: {},
        device: 'dev-1',
        userAgent: 'UA/1'
      }
    }
  }

  it('DESK-06 窗口合法建目录成功并返回真实路径；非法目录名返回 EINVAL；已存在返回 EEXIST；父目录不存在返回 ENOENT', async () => {
    const created = (await call(winCtx, 'fs:createDirectory', {
      parentPath: state.root,
      name: '  new-folder  '
    })) as { ok: true; path: string }
    expect(created).toStrictEqual({ ok: true, path: join(state.root, 'new-folder') })
    expect(existsSync(join(state.root, 'new-folder'))).toBe(true)

    // 已存在 -> EEXIST
    expect(
      await call(winCtx, 'fs:createDirectory', { parentPath: state.root, name: 'new-folder' })
    ).toStrictEqual({ ok: false, error: 'EEXIST' })

    // 非法名称 -> EINVAL（不创建任何目录）
    for (const badName of ['', '   ', '.', '..', 'a..b', 'a/b', 'a\\b']) {
      expect(
        await call(winCtx, 'fs:createDirectory', { parentPath: state.root, name: badName }),
        `badName=${JSON.stringify(badName)}`
      ).toStrictEqual({ ok: false, error: 'EINVAL' })
    }

    // 父目录不存在 -> ENOENT
    expect(
      await call(winCtx, 'fs:createDirectory', {
        parentPath: join(state.root, 'does-not-exist'),
        name: 'child'
      })
    ).toStrictEqual({ ok: false, error: 'ENOENT' })
  })

  it('DESK-06 网络上下文被 networkPathVerdict 拒绝时返回 EACCES 且不建目录', async () => {
    const gate = vi.fn(() => ({
      allowed: false as const,
      decision: {
        effect: 'deny' as const,
        matched: ['deny-rule'],
        winning: 'deny-rule',
        reason: 'denied by policy'
      },
      downgraded: false
    }))
    setNetworkPathGate(gate)

    const res = await call(guardedNetCtx, 'fs:createDirectory', {
      parentPath: state.root,
      name: 'blocked-dir'
    })
    expect(res).toStrictEqual({ ok: false, error: 'EACCES' })
    expect(existsSync(join(state.root, 'blocked-dir'))).toBe(false)
    expect(gate).toHaveBeenCalledWith(
      guardedNetCtx.network,
      guardedNetCtx.client.id,
      'write',
      join(state.root, 'blocked-dir'),
      { name: 'fs', operation: 'createDirectory' }
    )
  })
})

describe('CT-FS 固定项目工作区根目录（SHUVIX_WORKSPACE_DIR）', () => {
  const ORIGINAL_WORKSPACE_DIR = process.env.SHUVIX_WORKSPACE_DIR
  const guardedNetCtx: ClientContext = {
    ...netCtx,
    network: {
      peer: {
        address: '192.168.1.20',
        port: 51234,
        localAddress: '192.168.1.10',
        localPort: 7766,
        family: 'ipv4'
      },
      http: {
        headers: {},
        device: 'dev-1',
        userAgent: 'UA/1'
      }
    }
  }

  afterEach(() => {
    if (ORIGINAL_WORKSPACE_DIR === undefined) {
      delete process.env.SHUVIX_WORKSPACE_DIR
    } else {
      process.env.SHUVIX_WORKSPACE_DIR = ORIGINAL_WORKSPACE_DIR
    }
  })

  it('CT-FS-01 fs:listDirectories 锁定 SHUVIX_WORKSPACE_DIR：懒建根目录、过滤普通文件与默认隐藏目录、任意请求路径均不越界', async () => {
    const fixedRoot = join(state.root, 'workspace-root')
    process.env.SHUVIX_WORKSPACE_DIR = fixedRoot

    // fixedRoot 尚不存在时自动懒创建并返回空 entries
    expect(existsSync(fixedRoot)).toBe(false)
    const initial = (await call(netCtx, 'fs:listDirectories')) as {
      path: string
      parent: string | null
      home: string
      entries: Array<{ name: string }>
    }
    expect(existsSync(fixedRoot)).toBe(true)
    expect(initial).toMatchObject({
      path: fixedRoot,
      parent: null,
      home: fixedRoot,
      entries: []
    })

    // 放入子目录、深层目录、隐藏目录与普通文件
    mkdirSync(join(fixedRoot, 'alpha', 'nested'), { recursive: true })
    mkdirSync(join(fixedRoot, 'beta'))
    mkdirSync(join(fixedRoot, '.secret'))
    writeFileSync(join(fixedRoot, 'readme.txt'), 'hello')

    // 无论传入什么 path，始终仅列 fixedRoot 直接子目录且 parent === null、home === fixedRoot
    for (const reqPath of [
      undefined,
      fixedRoot,
      join(fixedRoot, 'alpha'),
      '/etc',
      '/',
      '..',
      `${fixedRoot}/alpha/../../etc`
    ]) {
      const listing = (await call(
        netCtx,
        'fs:listDirectories',
        reqPath === undefined ? undefined : { path: reqPath }
      )) as {
        path: string
        parent: string | null
        home: string
        entries: Array<{ name: string }>
      }
      expect(listing.path, String(reqPath)).toBe(fixedRoot)
      expect(listing.home, String(reqPath)).toBe(fixedRoot)
      expect(listing.parent, String(reqPath)).toBeNull()
      expect(
        listing.entries.map((e) => e.name),
        String(reqPath)
      ).toStrictEqual(['alpha', 'beta'])
    }

    // showHidden: true 时可见隐藏目录，但仍过滤普通文件
    const withHidden = (await call(netCtx, 'fs:listDirectories', {
      path: '/etc',
      showHidden: true
    })) as {
      path: string
      parent: string | null
      home: string
      entries: Array<{ name: string }>
    }
    expect(withHidden.path).toBe(fixedRoot)
    expect(withHidden.parent).toBeNull()
    expect(withHidden.entries.map((e) => e.name).sort()).toStrictEqual(['.secret', 'alpha', 'beta'])
  })

  it('CT-FS-02 fs:createDirectory 在 SHUVIX_WORKSPACE_DIR 下创建直接子目录（支持省略/空/带尾斜杠 parentPath、自动 trim 与懒建根、重名 EEXIST）', async () => {
    const fixedRoot = join(state.root, 'lazy-ws')
    process.env.SHUVIX_WORKSPACE_DIR = fixedRoot

    // fixedRoot 尚不存在，省略 parentPath 自动创建根并建子目录
    expect(existsSync(fixedRoot)).toBe(false)
    expect(await call(netCtx, 'fs:createDirectory', { name: '  proj-a  ' })).toStrictEqual({
      ok: true,
      path: join(fixedRoot, 'proj-a')
    })
    expect(existsSync(join(fixedRoot, 'proj-a'))).toBe(true)

    // 空串 parentPath
    expect(
      await call(netCtx, 'fs:createDirectory', { parentPath: '', name: 'proj-b' })
    ).toStrictEqual({
      ok: true,
      path: join(fixedRoot, 'proj-b')
    })
    expect(existsSync(join(fixedRoot, 'proj-b'))).toBe(true)

    // fixedRoot 本体
    expect(
      await call(netCtx, 'fs:createDirectory', { parentPath: fixedRoot, name: 'proj-c' })
    ).toStrictEqual({
      ok: true,
      path: join(fixedRoot, 'proj-c')
    })
    expect(existsSync(join(fixedRoot, 'proj-c'))).toBe(true)

    // 带尾斜杠的 fixedRoot
    expect(
      await call(netCtx, 'fs:createDirectory', { parentPath: `${fixedRoot}/`, name: 'proj-d' })
    ).toStrictEqual({
      ok: true,
      path: join(fixedRoot, 'proj-d')
    })
    expect(existsSync(join(fixedRoot, 'proj-d'))).toBe(true)

    // 重名返回 EEXIST
    expect(
      await call(netCtx, 'fs:createDirectory', { parentPath: fixedRoot, name: 'proj-a' })
    ).toStrictEqual({ ok: false, error: 'EEXIST' })
  })

  it('CT-FS-03 fs:createDirectory 在 SHUVIX_WORKSPACE_DIR 下拒绝越界 parentPath（EACCES）与隐藏/非法名（EINVAL）', async () => {
    const fixedRoot = join(state.root, 'ws-guard')
    mkdirSync(join(fixedRoot, 'sub'), { recursive: true })
    process.env.SHUVIX_WORKSPACE_DIR = fixedRoot

    // 越界 parentPath → EACCES 且不建目录
    for (const badParent of [
      '/etc',
      '/tmp',
      join(fixedRoot, 'sub'),
      join(fixedRoot, '..'),
      'relative/dir'
    ]) {
      expect(
        await call(netCtx, 'fs:createDirectory', { parentPath: badParent, name: 'escape-dir' }),
        `parent=${badParent}`
      ).toStrictEqual({ ok: false, error: 'EACCES' })
    }
    expect(existsSync(join(fixedRoot, 'sub', 'escape-dir'))).toBe(false)
    expect(existsSync(join(state.root, 'escape-dir'))).toBe(false)

    // 隐藏目录名 → EINVAL
    for (const hidden of ['.git', '.hidden', ' .dot ']) {
      expect(
        await call(netCtx, 'fs:createDirectory', { parentPath: fixedRoot, name: hidden }),
        `hidden=${JSON.stringify(hidden)}`
      ).toStrictEqual({ ok: false, error: 'EINVAL' })
    }

    // 非法名 → EINVAL
    for (const badName of ['', '   ', '.', '..', 'a..b', 'a/b', 'a\\b', 'bad\0name']) {
      expect(
        await call(netCtx, 'fs:createDirectory', { parentPath: fixedRoot, name: badName }),
        `badName=${JSON.stringify(badName)}`
      ).toStrictEqual({ ok: false, error: 'EINVAL' })
    }

    // 根目录里除初始 sub 外没有新增任何条目
    expect(readdirSync(fixedRoot)).toStrictEqual(['sub'])
  })

  it('CT-FS-04 SHUVIX_WORKSPACE_DIR 边界与错误降级：普通文件 ENOTDIR/EEXIST、相对路径回退任意目录、非容器策略拒绝 EACCES', async () => {
    // ① SHUVIX_WORKSPACE_DIR 指向已有普通文件
    const fileAsRoot = join(state.root, 'not-a-dir')
    writeFileSync(fileAsRoot, 'file-content')
    process.env.SHUVIX_WORKSPACE_DIR = fileAsRoot

    const listOnFile = (await call(netCtx, 'fs:listDirectories')) as {
      path: string
      parent: string | null
      home: string
      entries: unknown[]
      error?: string
    }
    expect(listOnFile.error).toBe('ENOTDIR')
    expect(listOnFile.parent).toBeNull()
    expect(listOnFile.home).toBe(fileAsRoot)
    expect(listOnFile.entries).toStrictEqual([])

    const createOnFile = (await call(netCtx, 'fs:createDirectory', {
      parentPath: fileAsRoot,
      name: 'child'
    })) as { ok: boolean; error?: string }
    expect(createOnFile.ok).toBe(false)
    expect(['EEXIST', 'ENOTDIR']).toContain(createOnFile.error)

    // ② SHUVIX_WORKSPACE_DIR 为相对路径 → 退回普通任意目录模式
    process.env.SHUVIX_WORKSPACE_DIR = './ws'
    const arbitraryDir = join(state.root, 'arbitrary')
    mkdirSync(join(arbitraryDir, 'existing-sub'), { recursive: true })
    const arbitraryList = (await call(winCtx, 'fs:listDirectories', { path: arbitraryDir })) as {
      path: string
      home: string
      entries: Array<{ name: string }>
    }
    expect(arbitraryList.path).toBe(arbitraryDir)
    expect(arbitraryList.home).toBe(state.home)
    expect(arbitraryList.entries.map((e) => e.name)).toStrictEqual(['existing-sub'])
    expect(
      await call(winCtx, 'fs:createDirectory', { parentPath: arbitraryDir, name: 'new-sub' })
    ).toStrictEqual({ ok: true, path: join(arbitraryDir, 'new-sub') })

    // ③ 非容器 + networkPathVerdict 拒绝时，网络上下文调 listDirectories 与 createDirectory 均返回 EACCES
    delete process.env.SHUVIX_WORKSPACE_DIR
    const denyGate = vi.fn(() => ({
      allowed: false as const,
      decision: {
        effect: 'deny' as const,
        matched: ['deny-rule'],
        winning: 'deny-rule',
        reason: 'denied by policy'
      },
      downgraded: false
    }))
    setNetworkPathGate(denyGate)

    const deniedList = (await call(guardedNetCtx, 'fs:listDirectories', {
      path: arbitraryDir
    })) as { error?: string; entries: unknown[] }
    expect(deniedList.error).toBe('EACCES')
    expect(deniedList.entries).toStrictEqual([])

    const deniedCreate = await call(guardedNetCtx, 'fs:createDirectory', {
      parentPath: arbitraryDir,
      name: 'blocked'
    })
    expect(deniedCreate).toStrictEqual({ ok: false, error: 'EACCES' })
    expect(existsSync(join(arbitraryDir, 'blocked'))).toBe(false)
  })
})

describe('D-05 外部默认 shuvix-execd 模式下的 fs:listDirectories 与 fs:createDirectory', () => {
  const guardedNetCtx: ClientContext = {
    ...netCtx,
    network: {
      peer: {
        address: '192.168.1.20',
        port: 51234,
        localAddress: '192.168.1.10',
        localPort: 7766,
        family: 'ipv4'
      },
      http: {
        headers: {},
        device: 'dev-1',
        userAgent: 'UA/1'
      }
    }
  }

  function makeRemoteClient(opts?: {
    homeDir?: string
    workspaceRoot?: string
    dirs?: Record<string, Array<{ name: string; is_dir: boolean }>>
    existing?: Set<string>
  }): {
    info: { home_dir: string; workspace_root?: string }
    mkdir: ReturnType<typeof vi.fn>
    stat: ReturnType<typeof vi.fn>
    readdir: ReturnType<typeof vi.fn>
  } {
    const existing = opts?.existing ?? new Set<string>(Object.keys(opts?.dirs ?? {}))
    const dirs = opts?.dirs ?? {}
    const mkdir = vi.fn(async (p: string) => {
      existing.add(p)
      if (!dirs[p]) dirs[p] = []
    })
    const stat = vi.fn(async (p: string) => ({
      exists: existing.has(p),
      is_dir: existing.has(p),
      is_file: false,
      is_symlink: false
    }))
    const readdir = vi.fn(async (p: string) =>
      (dirs[p] ?? []).map((e) => ({
        name: e.name,
        is_dir: e.is_dir,
        is_file: !e.is_dir,
        is_symlink: false
      }))
    )
    return {
      info: {
        home_dir: opts?.homeDir ?? '/home/runner',
        ...(opts?.workspaceRoot ? { workspace_root: opts.workspaceRoot } : {})
      },
      mkdir,
      stat,
      readdir
    }
  }

  it('D-05 fixed-root（workspace_root / SHUVIX_WORKSPACE_DIR）：锁定根列举与创建，拒绝越界 parentPath 与隐藏名，已存在返回 EEXIST', async () => {
    state.externalDefaultExecd = true
    const client = makeRemoteClient({
      workspaceRoot: '/workspace',
      dirs: {
        '/workspace': [
          { name: 'proj-a', is_dir: true },
          { name: '.hidden', is_dir: true },
          { name: 'readme.md', is_dir: false }
        ]
      },
      existing: new Set(['/workspace', '/workspace/proj-a'])
    })
    state.getDefaultExecClient.mockResolvedValue(client)

    // 传入越界路径仍锁定列 /workspace 且 parent === null
    const listing = (await call(winCtx, 'fs:listDirectories', { path: '/etc' })) as {
      path: string
      parent: string | null
      home: string
      entries: Array<{ name: string; path: string }>
    }
    expect(listing).toStrictEqual({
      path: '/workspace',
      parent: null,
      home: '/workspace',
      entries: [{ name: 'proj-a', path: '/workspace/proj-a' }]
    })
    expect(state.listDirectories).not.toHaveBeenCalled()

    // createDirectory 正常创建
    const created = await call(winCtx, 'fs:createDirectory', { name: 'proj-b' })
    expect(created).toStrictEqual({ ok: true, path: '/workspace/proj-b' })
    expect(client.mkdir).toHaveBeenCalledWith('/workspace/proj-b', { recursive: false })

    // 已存在 -> EEXIST
    expect(
      await call(winCtx, 'fs:createDirectory', { parentPath: '/workspace', name: 'proj-a' })
    ).toStrictEqual({ ok: false, error: 'EEXIST' })

    // 越界 parentPath -> EACCES；隐藏名 -> EINVAL
    expect(
      await call(winCtx, 'fs:createDirectory', { parentPath: '/etc', name: 'evil' })
    ).toStrictEqual({ ok: false, error: 'EACCES' })
    expect(
      await call(winCtx, 'fs:createDirectory', { parentPath: '/workspace', name: '.git' })
    ).toStrictEqual({ ok: false, error: 'EINVAL' })
  })

  it('D-05 自由浏览模式（无 fixed-root）：按远端 home_dir 浏览与建目录，权限策略拒绝返回 EACCES', async () => {
    state.externalDefaultExecd = true
    const client = makeRemoteClient({
      homeDir: '/home/dev',
      dirs: {
        '/home/dev': [{ name: 'code', is_dir: true }],
        '/home/dev/code': [{ name: 'shuvix', is_dir: true }]
      },
      existing: new Set(['/home/dev', '/home/dev/code', '/home/dev/code/shuvix'])
    })
    state.getDefaultExecClient.mockResolvedValue(client)

    const listing = (await call(winCtx, 'fs:listDirectories', { path: '~/code' })) as {
      path: string
      parent: string | null
      home: string
      entries: Array<{ name: string; path: string }>
    }
    expect(listing).toStrictEqual({
      path: '/home/dev/code',
      parent: '/home/dev',
      home: '/home/dev',
      entries: [{ name: 'shuvix', path: '/home/dev/code/shuvix' }]
    })

    const created = await call(winCtx, 'fs:createDirectory', {
      parentPath: '~/code',
      name: 'new-repo'
    })
    expect(created).toStrictEqual({ ok: true, path: '/home/dev/code/new-repo' })

    // 权限拒绝 -> listDirectories 与 createDirectory 均返回 EACCES
    setNetworkPathGate(() => ({
      allowed: false as const,
      decision: {
        effect: 'deny' as const,
        matched: ['deny-net'],
        winning: 'deny-net',
        reason: 'denied'
      },
      downgraded: false
    }))

    const deniedList = (await call(guardedNetCtx, 'fs:listDirectories', {
      path: '/home/dev/code'
    })) as { error?: string; entries: unknown[] }
    expect(deniedList.error).toBe('EACCES')
    expect(deniedList.entries).toStrictEqual([])

    const deniedCreate = await call(guardedNetCtx, 'fs:createDirectory', {
      parentPath: '/home/dev/code',
      name: 'blocked'
    })
    expect(deniedCreate).toStrictEqual({ ok: false, error: 'EACCES' })
  })

  it('D-05 外部 execd 不可达时返回 ECONNREFUSED（listDirectories 与 createDirectory 均降级）', async () => {
    state.externalDefaultExecd = true
    process.env.SHUVIX_WORKSPACE_DIR = '/workspace'
    state.getDefaultExecClient.mockRejectedValue(new Error('connect ECONNREFUSED'))

    const listRes = (await call(winCtx, 'fs:listDirectories')) as {
      path: string
      parent: string | null
      entries: unknown[]
      error?: string
    }
    expect(listRes).toStrictEqual({
      path: '/workspace',
      parent: null,
      home: '/workspace',
      entries: [],
      error: 'ECONNREFUSED'
    })

    const createRes = await call(winCtx, 'fs:createDirectory', {
      parentPath: '/workspace',
      name: 'proj-x'
    })
    expect(createRes).toStrictEqual({ ok: false, error: 'ECONNREFUSED' })
  })
})
