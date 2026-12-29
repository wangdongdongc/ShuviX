/**
 * SS-01 ~ SS-15 —— SkillService 控制面/执行面分层与多 envId 隔离单元测试。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix as posixPath } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'

const {
  ROOT,
  CONTROL_SKILLS_DIR,
  BUILTIN_SKILLS_DIR,
  LOCAL_SHARED_CLAUDE_DIR,
  LOCAL_SHARED_AGENTS_DIR,
  LOCAL_EXT_DIR,
  state,
  mockPublish,
  mockGetDefaultExecClient,
  mockEnvStoreGet,
  mockDriverGetClient,
  mockDriverEnsureClient,
  mockDriverPrepare
} = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuvix-skill-multienv-'))
  return {
    ROOT: root,
    CONTROL_SKILLS_DIR: path.join(root, 'control-skills'),
    BUILTIN_SKILLS_DIR: path.join(root, 'builtin-skills'),
    LOCAL_SHARED_CLAUDE_DIR: path.join(root, 'local-shared-claude'),
    LOCAL_SHARED_AGENTS_DIR: path.join(root, 'local-shared-agents'),
    LOCAL_EXT_DIR: path.join(root, 'local-ext'),
    state: {
      externalMode: false,
      defaultClient: null as ExecClient | null,
      defaultClientError: null as Error | null,
      envs: new Map<string, { id: string; kind: string }>(),
      envClients: new Map<string, ExecClient>()
    },
    mockPublish: vi.fn(),
    mockGetDefaultExecClient: vi.fn(),
    mockEnvStoreGet: vi.fn(),
    mockDriverGetClient: vi.fn(),
    mockDriverEnsureClient: vi.fn(),
    mockDriverPrepare: vi.fn()
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => ROOT, isPackaged: false, getVersion: () => '9.9.9' }
}))

vi.mock('../../utils/paths', () => ({
  getDefaultSkillsDir: () => CONTROL_SKILLS_DIR,
  getBuiltinSkillsDir: () => BUILTIN_SKILLS_DIR,
  getSharedSkillsDirs: () => ({
    claude: LOCAL_SHARED_CLAUDE_DIR,
    agents: LOCAL_SHARED_AGENTS_DIR
  })
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => state.externalMode,
  getDefaultExecClient: async () => {
    mockGetDefaultExecClient()
    if (state.defaultClientError) throw state.defaultClientError
    if (!state.defaultClient) throw new Error('default exec client unavailable')
    return state.defaultClient
  },
  peekDefaultExecSysInfo: () => state.defaultClient?.info ?? null
}))

vi.mock('../../utils/execd/defaultExecdConfig', () => ({
  resolveDefaultExecdConfig: () =>
    state.externalMode
      ? {
          endpoint: 'tcp://runner:7767',
          authMode: 'psk',
          isolated: true
        }
      : null
}))

vi.mock('../runtimeEnv', () => ({
  runtimeEnvStore: {
    get: (id: string) => {
      mockEnvStoreGet(id)
      return state.envs.get(id)
    }
  }
}))

vi.mock('../runtimeEnv/driver', () => ({
  runtimeDriverRegistry: {
    get: (_kind: string) => ({
      getClient: (id: string) => {
        mockDriverGetClient(id)
        return state.envClients.get(id)
      },
      ensureClient: (id: string) => {
        mockDriverEnsureClient(id)
        throw new Error('ensureClient must not be called implicitly')
      },
      prepare: (id: string) => {
        mockDriverPrepare(id)
        throw new Error('prepare must not be called implicitly')
      }
    })
  }
}))

vi.mock('../../utils/appEventBus', () => ({
  appEventBus: { publish: (...args: unknown[]) => mockPublish(...args) }
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

import { skillService } from '../skillService'

const encoder = new TextEncoder()

interface VirtualExecFs {
  client: ExecClient
  files: Map<string, Uint8Array>
  dirs: Set<string>
  symlinks: Map<string, string>
  removeCalls: Array<{ path: string; opts?: unknown }>
  ensureDir: (d: string) => void
  addSkill: (baseDir: string, folder: string, rawMd: string) => void
}

function makeVirtualExecClient(opts: { homeDir?: string; isClosed?: boolean } = {}): VirtualExecFs {
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>(['/'])
  const symlinks = new Map<string, string>()
  const removeCalls: Array<{ path: string; opts?: unknown }> = []

  const ensureDir = (d: string): void => {
    const norm = posixPath.normalize(d).replace(/\/+$/, '') || '/'
    const parts = norm.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += `/${part}`
      dirs.add(cur)
    }
  }

  const addSkill = (baseDir: string, folder: string, rawMd: string): void => {
    const skillDir = posixPath.join(baseDir, folder)
    ensureDir(skillDir)
    files.set(posixPath.join(skillDir, 'SKILL.md'), encoder.encode(rawMd))
  }

  const resolveLexicalRealpath = (raw: string): string => {
    const parts = raw.split('/').filter((s) => s.length > 0)
    let cur = ''
    for (const seg of parts) {
      if (seg === '.') continue
      if (seg === '..') {
        cur = posixPath.dirname(cur || '/')
        if (cur === '/') cur = ''
        continue
      }
      const next = `${cur}/${seg}`
      const target = symlinks.get(next)
      if (target) {
        cur = target === '/' ? '' : target.replace(/\/+$/, '')
      } else {
        cur = next
      }
    }
    return cur || '/'
  }

  const client = {
    isClosed: opts.isClosed ?? false,
    info: {
      home_dir: opts.homeDir ?? '/home/guest',
      temp_dir: '/tmp',
      shell: '/bin/sh'
    } as SysInfo,

    readdir: vi.fn(async (dir: string) => {
      const norm = posixPath.normalize(dir).replace(/\/+$/, '') || '/'
      if (!dirs.has(norm)) throw new Error(`ENOENT: ${norm}`)
      const prefix = norm === '/' ? '/' : `${norm}/`
      const children = new Map<string, { is_dir: boolean; is_file: boolean }>()

      for (const d of dirs) {
        if (!d.startsWith(prefix)) continue
        const rest = d.slice(prefix.length)
        const first = rest.split('/')[0]
        if (first) children.set(first, { is_dir: true, is_file: false })
      }
      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue
        const rest = f.slice(prefix.length)
        const segs = rest.split('/')
        if (segs.length === 1 && !children.has(segs[0])) {
          children.set(segs[0], { is_dir: false, is_file: true })
        }
      }
      return [...children.entries()].map(([name, kind]) => ({
        name,
        is_dir: kind.is_dir,
        is_file: kind.is_file,
        is_symlink: false
      }))
    }),

    readBytes: vi.fn(async (filePath: string, offset = 0, length = 512 * 1024) => {
      const norm = posixPath.normalize(filePath)
      const data = files.get(norm)
      if (!data) throw new Error(`ENOENT: ${norm}`)
      const end = Math.min(data.byteLength, offset + length)
      const slice = offset >= data.byteLength ? new Uint8Array(0) : data.slice(offset, end)
      return {
        data: slice,
        bytes_read: slice.byteLength,
        total_size: data.byteLength,
        eof: end >= data.byteLength
      }
    }),

    writeBytes: vi.fn(async (filePath: string, data: Uint8Array) => {
      const norm = posixPath.normalize(filePath)
      ensureDir(posixPath.dirname(norm))
      files.set(norm, new Uint8Array(data))
      return { bytes_written: data.byteLength, mtime_ms: Date.now() }
    }),

    remove: vi.fn(async (targetPath: string, removeOpts?: { recursive?: boolean }) => {
      const norm = posixPath.normalize(targetPath).replace(/\/+$/, '') || '/'
      removeCalls.push({ path: norm, opts: removeOpts })
      files.delete(norm)
      dirs.delete(norm)
      if (removeOpts?.recursive) {
        const prefix = `${norm}/`
        for (const k of [...files.keys()]) {
          if (k.startsWith(prefix)) files.delete(k)
        }
        for (const d of [...dirs]) {
          if (d.startsWith(prefix)) dirs.delete(d)
        }
      }
    }),

    stat: vi.fn(async (targetPath: string) => {
      const resolved = resolveLexicalRealpath(targetPath)
      if (dirs.has(resolved)) {
        return { exists: true, is_dir: true, is_file: false, size: 0, mtime_ms: 1 }
      }
      const f = files.get(resolved)
      if (f) {
        return { exists: true, is_dir: false, is_file: true, size: f.byteLength, mtime_ms: 1 }
      }
      return { exists: false }
    }),

    realpath: vi.fn(async (targetPath: string) => resolveLexicalRealpath(targetPath))
  } as unknown as ExecClient

  return { client, files, dirs, symlinks, removeCalls, ensureDir, addSkill }
}

function writeLocalSkill(rootDir: string, folder: string, rawMd: string): void {
  const dir = join(rootDir, folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), rawMd, 'utf8')
}

function writeConfigJson(data: Record<string, unknown>): void {
  mkdirSync(CONTROL_SKILLS_DIR, { recursive: true })
  writeFileSync(join(CONTROL_SKILLS_DIR, '.config.json'), JSON.stringify(data, null, 2), 'utf8')
}

function readConfigJson(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(CONTROL_SKILLS_DIR, '.config.json'), 'utf8'))
}

function md(name: string, desc = 'desc', body = 'body', extraFm = ''): string {
  return `---\nname: ${name}\ndescription: ${desc}\n${extraFm}---\n\n${body}\n`
}

beforeEach(() => {
  for (const d of [
    CONTROL_SKILLS_DIR,
    BUILTIN_SKILLS_DIR,
    LOCAL_SHARED_CLAUDE_DIR,
    LOCAL_SHARED_AGENTS_DIR,
    LOCAL_EXT_DIR
  ]) {
    rmSync(d, { recursive: true, force: true })
    mkdirSync(d, { recursive: true })
  }
  state.externalMode = false
  state.defaultClient = null
  state.defaultClientError = null
  state.envs.clear()
  state.envClients.clear()
  mockPublish.mockClear()
  mockGetDefaultExecClient.mockClear()
  mockEnvStoreGet.mockClear()
  mockDriverGetClient.mockClear()
  mockDriverEnsureClient.mockClear()
  mockDriverPrepare.mockClear()
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe('SkillService 多运行环境与控制面/执行面分层（SS-01..15）', () => {
  it('SS-01 findBuiltinGrouped 纯控制面，只返回 builtin 分组且绝不调用 execd 或 driver；空目录返回 []', () => {
    expect(skillService.findBuiltinGrouped()).toEqual([])
    expect(mockGetDefaultExecClient).not.toHaveBeenCalled()
    expect(mockDriverGetClient).not.toHaveBeenCalled()
    expect(mockDriverEnsureClient).not.toHaveBeenCalled()
    expect(mockDriverPrepare).not.toHaveBeenCalled()

    writeLocalSkill(BUILTIN_SKILLS_DIR, 'drawing', md('drawing', 'Draw diagrams'))
    writeLocalSkill(CONTROL_SKILLS_DIR, 'local-only', md('local-only', 'Local default'))

    const groups = skillService.findBuiltinGrouped()
    expect(groups).toHaveLength(1)
    expect(groups[0].dirName).toBe('builtin')
    expect(groups[0].skills.map((s) => s.name)).toEqual(['builtin:drawing'])
    expect(mockGetDefaultExecClient).not.toHaveBeenCalled()
    expect(mockDriverGetClient).not.toHaveBeenCalled()
  })

  it('SS-02 listByEnvAsync("host" / undefined) 返回本机 ready 结果，不含 builtin，含 default/非空 shared/外部目录', async () => {
    writeLocalSkill(BUILTIN_SKILLS_DIR, 'drawing', md('drawing'))
    writeLocalSkill(CONTROL_SKILLS_DIR, 'deploy', md('deploy'))
    writeLocalSkill(LOCAL_SHARED_CLAUDE_DIR, 'review', md('review'))
    writeLocalSkill(LOCAL_EXT_DIR, 'ext-one', md('ext-one'))
    writeConfigJson({
      disabled: [],
      disabledDirs: [],
      enabledDirs: [],
      dirs: [{ name: 'extA', path: LOCAL_EXT_DIR }]
    })

    for (const arg of [undefined, 'host']) {
      const res = await skillService.listByEnvAsync(arg)
      expect(res.envId).toBe('host')
      expect(res.state).toBe('ready')
      expect(res.defaultDir).toBe(CONTROL_SKILLS_DIR)
      expect(res.groups.map((g) => g.dirName)).toEqual(['default', 'claude', 'extA'])
      expect(res.groups.some((g) => g.dirName === 'builtin')).toBe(false)
      expect(res.groups.find((g) => g.dirName === 'default')?.skills.map((s) => s.name)).toEqual([
        'deploy'
      ])
      expect(res.groups.find((g) => g.dirName === 'claude')?.skills.map((s) => s.name)).toEqual([
        'claude:review'
      ])
      expect(res.groups.find((g) => g.dirName === 'extA')?.skills.map((s) => s.name)).toEqual([
        'extA:ext-one'
      ])
    }
  })

  it('SS-03 离线/已关闭的 uk-1 调用 listByEnvAsync 绝不冷启，返回 offline 与已登记外部目录空壳', async () => {
    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    writeConfigJson({
      disabled: [],
      disabledDirs: [],
      enabledDirs: [],
      dirs: [],
      environments: {
        'uk-1': {
          disabled: [],
          disabledDirs: ['extOff'],
          enabledDirs: [],
          dirs: [
            { name: 'extOn', path: '/opt/skills-on' },
            { name: 'extOff', path: '/opt/skills-off' }
          ]
        }
      }
    })

    // 情况 1: driver.getClient 返回 undefined
    const res1 = await skillService.listByEnvAsync('uk-1')
    expect(res1).toEqual({
      envId: 'uk-1',
      state: 'offline',
      groups: [
        {
          dirName: 'extOn',
          dirPath: '/opt/skills-on',
          isDefault: false,
          isShared: false,
          isEnabled: true,
          skills: []
        },
        {
          dirName: 'extOff',
          dirPath: '/opt/skills-off',
          isDefault: false,
          isShared: false,
          isEnabled: false,
          skills: []
        }
      ]
    })
    expect(mockDriverEnsureClient).not.toHaveBeenCalled()
    expect(mockDriverPrepare).not.toHaveBeenCalled()

    // 情况 2: driver.getClient 返回 isClosed: true
    const closedVfs = makeVirtualExecClient({ isClosed: true })
    state.envClients.set('uk-1', closedVfs.client)
    const res2 = await skillService.listByEnvAsync('uk-1')
    expect(res2.state).toBe('offline')
    expect(res2.groups.map((g) => g.dirName)).toEqual(['extOn', 'extOff'])
    expect(mockDriverEnsureClient).not.toHaveBeenCalled()
    expect(mockDriverPrepare).not.toHaveBeenCalled()
  })

  it('SS-04 不存在的 envId 或外部默认 execd 连接失败返回 state: "error" 而不崩溃', async () => {
    const missingRes = await skillService.listByEnvAsync('ghost-env')
    expect(missingRes.envId).toBe('ghost-env')
    expect(missingRes.state).toBe('error')
    expect(missingRes.error).toContain('ghost-env')
    expect(missingRes.groups).toEqual([])

    state.externalMode = true
    state.defaultClientError = new Error('dial tcp refused')
    writeConfigJson({
      disabled: [],
      disabledDirs: [],
      enabledDirs: [],
      dirs: [{ name: 'extHost', path: '/srv/skills' }]
    })
    const hostErr = await skillService.listByEnvAsync('host')
    expect(hostErr.envId).toBe('host')
    expect(hostErr.state).toBe('error')
    expect(hostErr.error).toContain('dial tcp refused')
    expect(hostErr.groups).toHaveLength(1)
    expect(hostErr.groups[0]).toMatchObject({
      dirName: 'extHost',
      dirPath: '/srv/skills',
      skills: []
    })
  })

  it('SS-05 运行中 uk-1 经专属 ExecClient 扫描 default/shared/external，不含 builtin，shared 默认关，空 shared 省、空 external 留', async () => {
    writeLocalSkill(BUILTIN_SKILLS_DIR, 'drawing', md('drawing'))
    const vfs = makeVirtualExecClient({ homeDir: '/home/guest' })
    vfs.addSkill('/home/guest/.shuvix/skills', 'vm-skill', md('vm-skill'))
    vfs.addSkill('/home/guest/.claude/skills', 'claude-skill', md('claude-skill'))
    // agents 目录为空，应当省略
    vfs.ensureDir('/home/guest/.agents/skills')
    // external 一个有技能，一个空目录，两者都应保留
    vfs.addSkill('/opt/ext-filled', 'helper', md('helper'))
    vfs.ensureDir('/opt/ext-empty')

    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    state.envClients.set('uk-1', vfs.client)
    writeConfigJson({
      disabled: [],
      disabledDirs: [],
      enabledDirs: [],
      dirs: [],
      environments: {
        'uk-1': {
          disabled: [],
          disabledDirs: [],
          enabledDirs: [],
          dirs: [
            { name: 'extFilled', path: '/opt/ext-filled' },
            { name: 'extEmpty', path: '/opt/ext-empty' }
          ]
        }
      }
    })

    const res = await skillService.listByEnvAsync('uk-1')
    expect(res.envId).toBe('uk-1')
    expect(res.state).toBe('ready')
    expect(res.defaultDir).toBe('/home/guest/.shuvix/skills')
    expect(res.groups.map((g) => g.dirName)).toEqual(['default', 'claude', 'extFilled', 'extEmpty'])
    expect(res.groups.some((g) => g.dirName === 'builtin')).toBe(false)
    expect(res.groups.some((g) => g.dirName === 'agents')).toBe(false)
    expect(res.groups.find((g) => g.dirName === 'claude')?.isEnabled).toBe(false)
    expect(res.groups.find((g) => g.dirName === 'extFilled')?.skills.map((s) => s.name)).toEqual([
      'extFilled:helper'
    ])
    expect(res.groups.find((g) => g.dirName === 'extEmpty')?.skills).toEqual([])
  })

  it('SS-06 旧格式 .config.json（无 environments 字段）向后兼容：host 读旧配置，uk-1 读空配置', async () => {
    writeConfigJson({
      disabled: ['deploy'],
      disabledDirs: ['extHost'],
      enabledDirs: ['claude'],
      dirs: [{ name: 'extHost', path: LOCAL_EXT_DIR }]
    })

    expect(skillService.listExternalDirs('host')).toEqual([
      { name: 'extHost', path: LOCAL_EXT_DIR }
    ])
    expect(skillService.listExternalDirs('uk-1')).toEqual([])

    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    const vfs = makeVirtualExecClient({ homeDir: '/home/guest' })
    vfs.addSkill('/home/guest/.shuvix/skills', 'deploy', md('deploy'))
    vfs.addSkill('/home/guest/.claude/skills', 'c1', md('c1'))
    state.envClients.set('uk-1', vfs.client)

    const ukRes = await skillService.listByEnvAsync('uk-1')
    expect(ukRes.groups.find((g) => g.dirName === 'default')?.skills[0].isEnabled).toBe(true)
    expect(ukRes.groups.find((g) => g.dirName === 'claude')?.isEnabled).toBe(false)
    expect(ukRes.groups.map((g) => g.dirName)).toEqual(['default', 'claude'])
  })

  it('SS-07 多环境写隔离：uk-1 启用 claude、禁用技能、添加外部目录，不影响 host 与 uk-2', async () => {
    const vfs1 = makeVirtualExecClient({ homeDir: '/home/guest1' })
    vfs1.ensureDir('/opt/uk1-ext')
    const vfs2 = makeVirtualExecClient({ homeDir: '/home/guest2' })
    vfs2.ensureDir('/opt/uk2-ext')

    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    state.envs.set('uk-2', { id: 'uk-2', kind: 'unkernel' })
    state.envClients.set('uk-1', vfs1.client)
    state.envClients.set('uk-2', vfs2.client)

    skillService.setGroupEnabled('claude', true, 'uk-1')
    await skillService.updateAsync({ name: 'deploy', isEnabled: false, envId: 'uk-1' })
    await skillService.addExternalDirAsync({ name: 'team', path: '/opt/uk1-ext' }, 'uk-1')

    const cfg = readConfigJson() as {
      disabled: string[]
      enabledDirs: string[]
      dirs: unknown[]
      environments?: Record<string, { disabled: string[]; enabledDirs: string[]; dirs: unknown[] }>
    }
    expect(cfg.disabled).toEqual([])
    expect(cfg.enabledDirs).toEqual([])
    expect(cfg.dirs).toEqual([])
    expect(cfg.environments?.['uk-1']).toEqual({
      disabled: ['deploy'],
      disabledDirs: [],
      enabledDirs: ['claude'],
      dirs: [{ name: 'team', path: '/opt/uk1-ext' }]
    })
    expect(cfg.environments?.['uk-2']).toBeUndefined()
    expect(skillService.listExternalDirs('host')).toEqual([])
    expect(skillService.listExternalDirs('uk-2')).toEqual([])
    expect(skillService.listExternalDirs('uk-1')).toEqual([{ name: 'team', path: '/opt/uk1-ext' }])
  })

  it('SS-08 【回归 DEF-1】本机模式各项写操作均完整保留 .config.json 中的 environments["uk-1"]', async () => {
    writeLocalSkill(BUILTIN_SKILLS_DIR, 'drawing', md('drawing'))
    writeLocalSkill(CONTROL_SKILLS_DIR, 'temp-skill', md('temp-skill'))
    const uk1Snapshot = {
      disabled: ['vm-skill'],
      disabledDirs: ['extOff'],
      enabledDirs: ['claude'],
      dirs: [{ name: 'ukExt', path: '/opt/uk-ext' }]
    }
    writeConfigJson({
      disabled: [],
      disabledDirs: [],
      enabledDirs: [],
      dirs: [],
      environments: { 'uk-1': uk1Snapshot }
    })

    const assertUk1Intact = (step: string): void => {
      const cfg = readConfigJson() as { environments?: Record<string, unknown> }
      expect(cfg.environments?.['uk-1'], `after ${step}`).toEqual(uk1Snapshot)
    }

    await skillService.updateAsync({ name: 'builtin:drawing', isEnabled: false })
    assertUk1Intact('updateAsync(builtin:drawing)')

    skillService.setGroupEnabled('builtin', false)
    assertUk1Intact('setGroupEnabled(builtin)')

    skillService.setGroupEnabled('default', false, 'host')
    assertUk1Intact('setGroupEnabled(default, host)')

    await skillService.addExternalDirAsync({ name: 'localExt', path: LOCAL_EXT_DIR }, 'host')
    assertUk1Intact('addExternalDirAsync(host)')

    expect(skillService.removeExternalDir('localExt', 'host')).toBe(true)
    assertUk1Intact('removeExternalDir(host)')

    await skillService.deleteDefaultSkillAsync('temp-skill', 'host')
    assertUk1Intact('deleteDefaultSkillAsync(host)')
  })

  it('SS-09 builtin 开关即使带 envId="uk-1" 仍写入顶层控制面并跨环境生效', async () => {
    writeLocalSkill(BUILTIN_SKILLS_DIR, 'drawing', md('drawing'))
    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    const vfs = makeVirtualExecClient({ homeDir: '/home/guest' })
    state.envClients.set('uk-1', vfs.client)

    await skillService.updateAsync({ name: 'builtin:drawing', isEnabled: false, envId: 'uk-1' })
    skillService.setGroupEnabled('builtin', false, 'uk-1')

    const cfg = readConfigJson() as {
      disabled: string[]
      disabledDirs: string[]
      environments?: Record<string, unknown>
    }
    expect(cfg.disabled).toContain('builtin:drawing')
    expect(cfg.disabledDirs).toContain('builtin')
    expect(cfg.environments?.['uk-1']).toBeUndefined()

    const builtinHost = skillService.findBuiltinGrouped()
    expect(builtinHost[0].isEnabled).toBe(false)
    expect(builtinHost[0].skills[0].isEnabled).toBe(false)

    const enabledInUk1 = await skillService.findEnabledAsync(undefined, undefined, 'uk-1')
    expect(enabledInUk1.some((s) => s.name === 'builtin:drawing')).toBe(false)
  })

  it('SS-10 离线态 removeExternalDir("extA", "uk-1") 清理 disabled 前缀与 disabledDirs 且不触碰 ExecClient；不存在返回 false', () => {
    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    writeConfigJson({
      disabled: ['extA:host-keep'],
      disabledDirs: ['extA'],
      enabledDirs: [],
      dirs: [],
      environments: {
        'uk-1': {
          disabled: ['extA:s1', 'extA:s2', 'extB:keep', 'deploy'],
          disabledDirs: ['extA', 'extB'],
          enabledDirs: ['claude'],
          dirs: [
            { name: 'extA', path: '/opt/a' },
            { name: 'extB', path: '/opt/b' }
          ]
        }
      }
    })

    expect(skillService.removeExternalDir('extA', 'uk-1')).toBe(true)
    expect(mockDriverGetClient).not.toHaveBeenCalled()
    expect(mockDriverEnsureClient).not.toHaveBeenCalled()

    const cfg = readConfigJson() as {
      disabled: string[]
      disabledDirs: string[]
      environments: Record<
        string,
        { disabled: string[]; disabledDirs: string[]; dirs: Array<{ name: string; path: string }> }
      >
    }
    expect(cfg.disabled).toEqual(['extA:host-keep'])
    expect(cfg.disabledDirs).toEqual(['extA'])
    expect(cfg.environments['uk-1'].dirs).toEqual([{ name: 'extB', path: '/opt/b' }])
    expect(cfg.environments['uk-1'].disabled).toEqual(['extB:keep', 'deploy'])
    expect(cfg.environments['uk-1'].disabledDirs).toEqual(['extB'])

    expect(skillService.removeExternalDir('nonexistent', 'uk-1')).toBe(false)
  })

  it('SS-11 非默认环境 addExternalDirAsync 完整校验矩阵与跨 env 同名支持', async () => {
    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    state.envs.set('uk-2', { id: 'uk-2', kind: 'unkernel' })

    // 空名 / 含冒号 / 保留名
    await expect(
      skillService.addExternalDirAsync({ name: '   ', path: '/opt/a' }, 'uk-1')
    ).rejects.toThrow(/required/i)
    await expect(
      skillService.addExternalDirAsync({ name: 'a:b', path: '/opt/a' }, 'uk-1')
    ).rejects.toThrow(/":"/)
    for (const reserved of ['default', 'builtin', 'project', 'claude', 'agents']) {
      await expect(
        skillService.addExternalDirAsync({ name: reserved, path: '/opt/a' }, 'uk-1')
      ).rejects.toThrow(/reserved/i)
    }

    // 离线态抛错且不冷启
    await expect(
      skillService.addExternalDirAsync({ name: 'ext1', path: '/opt/a' }, 'uk-1')
    ).rejects.toThrow(/not running/i)
    expect(mockDriverEnsureClient).not.toHaveBeenCalled()

    const vfs1 = makeVirtualExecClient({ homeDir: '/home/guest' })
    vfs1.ensureDir('/home/guest/.shuvix/skills')
    vfs1.ensureDir('/home/guest/.claude/skills')
    vfs1.ensureDir('/home/guest/.agents/skills')
    vfs1.ensureDir('/opt/valid')
    vfs1.ensureDir('/real/nested/target')
    vfs1.ensureDir('/real/escape')
    vfs1.files.set('/opt/a-file.txt', encoder.encode('hi'))
    vfs1.symlinks.set('/opt/link', '/real/nested/target')
    // `/opt/link/../..` 经 lexical realpath 指向 `/real`，但 normalizePosix('/opt/link/../..') = '/'
    state.envClients.set('uk-1', vfs1.client)

    // 路径不存在或非目录
    await expect(
      skillService.addExternalDirAsync({ name: 'ext1', path: '/opt/missing' }, 'uk-1')
    ).rejects.toThrow(/does not exist/i)
    await expect(
      skillService.addExternalDirAsync({ name: 'ext1', path: '/opt/a-file.txt' }, 'uk-1')
    ).rejects.toThrow(/does not exist/i)

    // symlink + ".." 越界
    await expect(
      skillService.addExternalDirAsync({ name: 'sym', path: '/opt/link/..' }, 'uk-1')
    ).rejects.toThrow(/\.\./)

    // 默认目录与共用目录均拒绝
    await expect(
      skillService.addExternalDirAsync(
        { name: 'dupDef', path: '/home/guest/.shuvix/skills' },
        'uk-1'
      )
    ).rejects.toThrow(/default skills directory/i)
    await expect(
      skillService.addExternalDirAsync(
        { name: 'dupClaude', path: '/home/guest/.claude/skills' },
        'uk-1'
      )
    ).rejects.toThrow(/shared skills directory/i)
    await expect(
      skillService.addExternalDirAsync(
        { name: 'dupAgents', path: '/home/guest/.agents/skills' },
        'uk-1'
      )
    ).rejects.toThrow(/shared skills directory/i)

    // 合法添加（带尾斜杠应规范化）
    await skillService.addExternalDirAsync({ name: '  team  ', path: '/opt/valid///' }, 'uk-1')
    expect(skillService.listExternalDirs('uk-1')).toEqual([{ name: 'team', path: '/opt/valid' }])

    // 同 env 重名 / 同路径均拒绝
    await expect(
      skillService.addExternalDirAsync({ name: 'team', path: '/real/escape' }, 'uk-1')
    ).rejects.toThrow(/already exists/i)
    await expect(
      skillService.addExternalDirAsync({ name: 'other', path: '/opt/valid/' }, 'uk-1')
    ).rejects.toThrow(/already added/i)

    // 不同 env 允许同名
    const vfs2 = makeVirtualExecClient({ homeDir: '/home/guest2' })
    vfs2.ensureDir('/opt/valid2')
    state.envClients.set('uk-2', vfs2.client)
    await skillService.addExternalDirAsync({ name: 'team', path: '/opt/valid2/' }, 'uk-2')
    expect(skillService.listExternalDirs('uk-2')).toEqual([{ name: 'team', path: '/opt/valid2' }])
  })

  it('SS-12 非默认环境 deleteDefaultSkillAsync：删除并清理 disabled、拒绝非 default、拒绝越界路径、离线抛错', async () => {
    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })

    // 离线态
    await expect(skillService.deleteDefaultSkillAsync('deploy', 'uk-1')).rejects.toThrow()
    expect(mockDriverEnsureClient).not.toHaveBeenCalled()

    const vfs = makeVirtualExecClient({ homeDir: '/home/guest' })
    vfs.addSkill('/home/guest/.shuvix/skills', 'deploy', md('deploy'))
    vfs.addSkill('/opt/ext', 'helper', md('helper'))
    state.envClients.set('uk-1', vfs.client)
    writeConfigJson({
      disabled: [],
      disabledDirs: [],
      enabledDirs: [],
      dirs: [],
      environments: {
        'uk-1': {
          disabled: ['deploy', 'other'],
          disabledDirs: [],
          enabledDirs: [],
          dirs: [{ name: 'ext', path: '/opt/ext' }]
        }
      }
    })

    // 拒绝非 default 来源
    await expect(skillService.deleteDefaultSkillAsync('ext:helper', 'uk-1')).rejects.toThrow(
      /not found in the default/i
    )

    // 正常删除并清理 disabled
    await skillService.deleteDefaultSkillAsync('deploy', 'uk-1')
    expect(vfs.removeCalls).toEqual([
      { path: '/home/guest/.shuvix/skills/deploy', opts: { recursive: true } }
    ])
    const cfg = readConfigJson() as { environments: Record<string, { disabled: string[] }> }
    expect(cfg.environments['uk-1'].disabled).toEqual(['other'])

    // 越界路径：模拟 readdir 返回含子路径穿越的异常条目名（不以 '.' 开头以穿过隐藏目录过滤）
    vfs.files.set('/home/guest/.shuvix/escape/SKILL.md', encoder.encode(md('escape')))
    const origReaddir = vfs.client.readdir as ReturnType<typeof vi.fn>
    origReaddir.mockImplementationOnce(async () => [
      { name: 'a/../../escape', is_dir: true, is_file: false, is_symlink: false }
    ])
    await expect(skillService.deleteDefaultSkillAsync('escape', 'uk-1')).rejects.toThrow(
      /Refusing to delete outside/i
    )
  })

  it('SS-13 removeEnvConfig 仅删指定 envId，空 environments 省略；host 或不存在 envId 为空操作不发事件', () => {
    writeConfigJson({
      disabled: ['host-off'],
      disabledDirs: [],
      enabledDirs: [],
      dirs: [],
      environments: {
        'uk-1': { disabled: ['a'], disabledDirs: [], enabledDirs: [], dirs: [] },
        'uk-2': { disabled: ['b'], disabledDirs: [], enabledDirs: [], dirs: [] }
      }
    })

    skillService.removeEnvConfig('host')
    skillService.removeEnvConfig('non-existent')
    expect(mockPublish).not.toHaveBeenCalled()

    skillService.removeEnvConfig('uk-1')
    expect(mockPublish).toHaveBeenCalledWith({ type: 'skill.changed' })
    const after1 = readConfigJson() as {
      disabled: string[]
      environments?: Record<string, unknown>
    }
    expect(after1.disabled).toEqual(['host-off'])
    expect(after1.environments).toEqual({
      'uk-2': { disabled: ['b'], disabledDirs: [], enabledDirs: [], dirs: [] }
    })

    skillService.removeEnvConfig('uk-2')
    const after2 = readConfigJson() as {
      disabled: string[]
      environments?: Record<string, unknown>
    }
    expect(after2.disabled).toEqual(['host-off'])
    expect(after2.environments).toBeUndefined()
  })

  it('SS-14 findEnabledAsync / findModelInvocableAsync / findEnabledAsCommandsAsync 按 envId 合并、支持 frontmatter 标志与离线退化', async () => {
    writeLocalSkill(
      BUILTIN_SKILLS_DIR,
      'drawing',
      md('drawing', 'Builtin draw', 'Use ${CLAUDE_SKILL_DIR}')
    )
    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })

    const vfs = makeVirtualExecClient({ homeDir: '/home/guest' })
    vfs.addSkill(
      '/home/guest/.shuvix/skills',
      'env-skill',
      md('env-skill', 'Env desc', 'Script at ${CLAUDE_SKILL_DIR}/run.sh')
    )
    vfs.addSkill(
      '/home/guest/.shuvix/skills',
      'manual-only',
      md('manual-only', 'Manual', 'Body', 'disable-model-invocation: true\n')
    )
    vfs.addSkill(
      '/home/guest/.shuvix/skills',
      'model-only',
      md('model-only', 'Model only', 'Body', 'user-invocable: false\n')
    )
    vfs.addSkill(
      '/workspace/proj/.claude/skills',
      'proj-skill',
      md('proj-skill', 'Proj desc', 'Dir=${CLAUDE_SKILL_DIR}')
    )
    state.envClients.set('uk-1', vfs.client)

    const enabled = await skillService.findEnabledAsync('/workspace/proj', undefined, 'uk-1')
    expect(enabled.map((s) => s.name)).toEqual([
      'builtin:drawing',
      'env-skill',
      'manual-only',
      'model-only',
      'proj-skill'
    ])

    const modelInvocable = await skillService.findModelInvocableAsync(
      '/workspace/proj',
      undefined,
      'uk-1'
    )
    expect(modelInvocable.map((s) => s.name)).toEqual([
      'builtin:drawing',
      'env-skill',
      'model-only',
      'proj-skill'
    ])

    const commands = await skillService.findEnabledAsCommandsAsync(
      '/workspace/proj',
      undefined,
      'uk-1'
    )
    expect(commands.map((c) => c.name)).toEqual([
      'builtin:drawing',
      'env-skill',
      'manual-only',
      'proj-skill'
    ])
    const envCmd = commands.find((c) => c.name === 'env-skill')!
    expect(envCmd.template).toContain('/home/guest/.shuvix/skills/env-skill/run.sh')
    expect(envCmd.template).not.toContain('${CLAUDE_SKILL_DIR}')
    const projCmd = commands.find((c) => c.name === 'proj-skill')!
    expect(projCmd.template).toContain('/workspace/proj/.claude/skills/proj-skill')

    // 离线退化：仅返回控制面内置技能
    state.envClients.delete('uk-1')
    const offlineEnabled = await skillService.findEnabledAsync('/workspace/proj', undefined, 'uk-1')
    expect(offlineEnabled.map((s) => s.name)).toEqual(['builtin:drawing'])
  })

  it('SS-15 isInsideWritableRoot 与 noteFileWritten 按 envId 判定并广播 skill.changed', async () => {
    state.envs.set('uk-1', { id: 'uk-1', kind: 'unkernel' })
    const vfs = makeVirtualExecClient({ homeDir: '/home/guest' })
    vfs.ensureDir('/opt/uk1-ext')
    state.envClients.set('uk-1', vfs.client)

    // 先缓存 home_dir 并添加外部目录
    await skillService.addExternalDirAsync({ name: 'ext1', path: '/opt/uk1-ext' }, 'uk-1')
    mockPublish.mockClear()

    expect(
      skillService.isInsideWritableRoot('/home/guest/.shuvix/skills/foo/SKILL.md', 'uk-1')
    ).toBe(true)
    expect(skillService.isInsideWritableRoot('/opt/uk1-ext/bar/SKILL.md', 'uk-1')).toBe(true)
    expect(
      skillService.isInsideWritableRoot('/home/guest/.claude/skills/baz/SKILL.md', 'uk-1')
    ).toBe(true)
    expect(skillService.isInsideWritableRoot('/etc/passwd', 'uk-1')).toBe(false)
    // 另一个 env 未登记 /opt/uk1-ext
    expect(skillService.isInsideWritableRoot('/opt/uk1-ext/bar/SKILL.md', 'uk-2')).toBe(false)

    skillService.noteFileWritten('/etc/passwd', 'uk-1')
    expect(mockPublish).not.toHaveBeenCalled()

    skillService.noteFileWritten('/opt/uk1-ext/bar/SKILL.md', 'uk-1')
    expect(mockPublish).toHaveBeenCalledWith({ type: 'skill.changed' })
  })
})
