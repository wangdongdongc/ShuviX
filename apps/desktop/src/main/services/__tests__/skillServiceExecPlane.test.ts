/**
 * SK-SVC-01 ~ SK-SVC-08 —— `skillService` 执行面化（外部 shuvix-execd 与远端会话）单测。
 */
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, posix as posixPath } from 'node:path'
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'

const {
  ROOT,
  CONTROL_SKILLS_DIR,
  BUILTIN_SKILLS_DIR,
  LOCAL_SHARED_CLAUDE_DIR,
  LOCAL_SHARED_AGENTS_DIR,
  state,
  mockPublish
} = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuvix-skill-exec-'))
  return {
    ROOT: root,
    CONTROL_SKILLS_DIR: path.join(root, 'control-skills'),
    BUILTIN_SKILLS_DIR: path.join(root, 'builtin-skills'),
    LOCAL_SHARED_CLAUDE_DIR: path.join(root, 'local-shared-claude'),
    LOCAL_SHARED_AGENTS_DIR: path.join(root, 'local-shared-agents'),
    state: {
      externalMode: true,
      execdSkillsDirOverride: undefined as string | undefined,
      defaultClient: null as ExecClient | null,
      defaultClientError: null as Error | null
    },
    mockPublish: vi.fn()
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
    if (state.defaultClientError) throw state.defaultClientError
    if (!state.defaultClient) throw new Error('default exec client not configured')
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
          isolated: true,
          ...(state.execdSkillsDirOverride ? { skillsDir: state.execdSkillsDirOverride } : {})
        }
      : null
}))

vi.mock('../../utils/appEventBus', () => ({
  appEventBus: { publish: (...args: unknown[]) => mockPublish(...args) }
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

import { skillService } from '../skillService'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')

interface VirtualExecFs {
  client: ExecClient
  files: Map<string, Uint8Array>
  dirs: Set<string>
  symlinks: Map<string, string>
  writeCalls: Array<{ path: string; text: string; opts?: unknown }>
  removeCalls: Array<{ path: string; opts?: unknown }>
  readBytesCalls: Array<{ path: string; offset: number; length: number }>
  addSkill: (baseDir: string, folder: string, rawMd: string) => void
}

function makeVirtualExecClient(
  opts: {
    homeDir?: string
    chunkCap?: number
  } = {}
): VirtualExecFs {
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>(['/'])
  const symlinks = new Map<string, string>()
  const writeCalls: Array<{ path: string; text: string; opts?: unknown }> = []
  const removeCalls: Array<{ path: string; opts?: unknown }> = []
  const readBytesCalls: Array<{ path: string; offset: number; length: number }> = []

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
    // 模拟真实 realpath：逐段展开符号链接，因此 `/link/../x` 会展开 link 目标再回退 `..`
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
    info: {
      home_dir: opts.homeDir ?? '/home/runner',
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
      readBytesCalls.push({ path: filePath, offset, length })
      const norm = posixPath.normalize(filePath)
      const data = files.get(norm)
      if (!data) throw new Error(`ENOENT: ${norm}`)
      const effectiveLen = opts.chunkCap ? Math.min(length, opts.chunkCap) : length
      const end = Math.min(data.byteLength, offset + effectiveLen)
      const slice = offset >= data.byteLength ? new Uint8Array(0) : data.slice(offset, end)
      return {
        data: slice,
        bytes_read: slice.byteLength,
        total_size: data.byteLength,
        eof: end >= data.byteLength
      }
    }),

    writeBytes: vi.fn(async (filePath: string, data: Uint8Array, writeOpts?: unknown) => {
      const norm = posixPath.normalize(filePath)
      ensureDir(posixPath.dirname(norm))
      files.set(norm, new Uint8Array(data))
      writeCalls.push({ path: norm, text: decoder.decode(data), opts: writeOpts })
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

  return {
    client,
    files,
    dirs,
    symlinks,
    writeCalls,
    removeCalls,
    readBytesCalls,
    addSkill
  }
}

function writeLocalSkill(rootDir: string, folder: string, rawMd: string): void {
  const dir = join(rootDir, folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), rawMd, 'utf8')
}

function writeConfig(cfg: {
  disabled?: string[]
  disabledDirs?: string[]
  enabledDirs?: string[]
  dirs?: Array<{ name: string; path: string }>
}): void {
  mkdirSync(CONTROL_SKILLS_DIR, { recursive: true })
  writeFileSync(
    join(CONTROL_SKILLS_DIR, '.config.json'),
    JSON.stringify(
      {
        disabled: cfg.disabled ?? [],
        disabledDirs: cfg.disabledDirs ?? [],
        enabledDirs: cfg.enabledDirs ?? [],
        dirs: cfg.dirs ?? []
      },
      null,
      2
    ),
    'utf8'
  )
}

function resetLocalDirs(): void {
  for (const d of [
    CONTROL_SKILLS_DIR,
    BUILTIN_SKILLS_DIR,
    LOCAL_SHARED_CLAUDE_DIR,
    LOCAL_SHARED_AGENTS_DIR
  ]) {
    rmSync(d, { recursive: true, force: true })
    mkdirSync(d, { recursive: true })
  }
}

beforeEach(() => {
  resetLocalDirs()
  mockPublish.mockClear()
  state.externalMode = true
  state.execdSkillsDirOverride = undefined
  state.defaultClient = null
  state.defaultClientError = null
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe('SK-SVC: SkillService 执行面化与本机回归', () => {
  it('SK-SVC-01: 外部 execd 模式下控制面无执行面目录也能完整扫描 builtin / default / shared / external / project；空共用目录不占分组行', async () => {
    writeLocalSkill(
      BUILTIN_SKILLS_DIR,
      'drawing',
      '---\nname: drawing\ndescription: Builtin drawing\n---\nDraw with SVG'
    )
    writeConfig({ dirs: [{ name: 'team', path: '/opt/team-skills' }] })

    const exec = makeVirtualExecClient({ homeDir: '/home/runner' })
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      'deploy',
      '---\nname: deploy\ndescription: Deploy helper\n---\nRun deploy.sh'
    )
    exec.addSkill(
      '/home/runner/.claude/skills',
      'reviewer',
      '---\nname: reviewer\ndescription: Claude shared reviewer\n---\nReview PR'
    )
    // ~/.agents/skills 为空目录，不应占分组行
    exec.dirs.add('/home/runner/.agents/skills')
    exec.addSkill(
      '/opt/team-skills',
      'lint',
      '---\nname: lint\ndescription: Team linter\n---\nRun linter'
    )
    exec.addSkill(
      '/workspace/proj/.claude/skills',
      'proj-only',
      '---\nname: proj-only\ndescription: Project skill\n---\nProject steps'
    )
    state.defaultClient = exec.client

    const all = await skillService.findAllAsync('/workspace/proj')
    expect(all.map((s) => `${s.source}:${s.name}`).sort()).toEqual([
      'builtin:builtin:drawing',
      'default:deploy',
      'external:team:lint',
      'project:proj-only',
      'shared:claude:reviewer'
    ])

    const grouped = await skillService.findAllGroupedAsync('/workspace/proj')
    const byName = Object.fromEntries(grouped.map((g) => [g.dirName, g]))

    expect(Object.keys(byName).sort()).toEqual(['builtin', 'claude', 'default', 'project', 'team'])
    // 空共用目录 agents 不占分组行
    expect(byName.agents).toBeUndefined()
    expect(byName.builtin.isDefault).toBe(false)
    expect(byName.default.isDefault).toBe(true)
    expect(byName.default.dirPath).toBe('/home/runner/.shuvix/skills')
    expect(byName.claude.isShared).toBe(true)
    expect(byName.claude.isEnabled).toBe(false)
    expect(byName.team.skills.map((s) => s.name)).toEqual(['team:lint'])
    expect(byName.project.skills.map((s) => s.name)).toEqual(['proj-only'])
  })

  it('SK-SVC-02: SHUVIX_DEFAULT_EXECD_SKILLS_DIR 覆盖默认目录与 home_dir 兜底；execd 不可达时优雅降级返回 builtin', async () => {
    writeLocalSkill(
      BUILTIN_SKILLS_DIR,
      'widget',
      '---\nname: widget\ndescription: Builtin widget\n---\nWidget guide'
    )

    // 1. 显式 SHUVIX_DEFAULT_EXECD_SKILLS_DIR 覆盖
    state.execdSkillsDirOverride = '/srv/custom-skills'
    const exec = makeVirtualExecClient({ homeDir: '/home/runner' })
    exec.addSkill(
      '/srv/custom-skills',
      'custom-one',
      '---\nname: custom-one\ndescription: From override dir\n---\nBody'
    )
    state.defaultClient = exec.client

    expect(await skillService.getDefaultSkillsDirAsync()).toBe('/srv/custom-skills')
    const fromOverride = await skillService.findAllAsync()
    expect(fromOverride.some((s) => s.name === 'custom-one' && s.source === 'default')).toBe(true)

    // 2. 未覆盖时使用 sysInfo.home_dir 兜底
    state.execdSkillsDirOverride = undefined
    const exec2 = makeVirtualExecClient({ homeDir: '/home/custom-user' })
    state.defaultClient = exec2.client
    expect(await skillService.getDefaultSkillsDirAsync()).toBe('/home/custom-user/.shuvix/skills')

    // 3. execd 不可达时优雅降级返回控制面 builtin 技能且不崩溃
    state.defaultClientError = new Error('ECONNREFUSED: runner unreachable')
    const degraded = await skillService.findAllAsync()
    expect(degraded.map((s) => s.name)).toEqual(['builtin:widget'])
    const degradedGroups = await skillService.findAllGroupedAsync()
    expect(degradedGroups.map((g) => g.dirName)).toEqual(['builtin', 'default'])
    expect(degradedGroups.find((g) => g.dirName === 'default')?.skills).toEqual([])
  })

  it('SK-SVC-03: 控制面 .config.json 开关（单技能停用、黑名单组、共用白名单组）过滤与 ${CLAUDE_SKILL_DIR} 展开', async () => {
    const exec = makeVirtualExecClient({ homeDir: '/home/runner' })
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      'active',
      '---\nname: active\ndescription: Active skill\n---\nRun ${CLAUDE_SKILL_DIR}/run.sh'
    )
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      'muted',
      '---\nname: muted\ndescription: Disabled by user\n---\nMuted'
    )
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      'manual-only',
      '---\nname: manual-only\ndescription: Manual\ndisable-model-invocation: true\n---\nManual'
    )
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      'model-only',
      '---\nname: model-only\ndescription: Model only\nuser-invocable: false\n---\nModel only'
    )
    exec.addSkill(
      '/home/runner/.claude/skills',
      'shared-ok',
      '---\nname: shared-ok\ndescription: Shared claude skill\n---\nShared body'
    )
    exec.addSkill(
      '/opt/ext-off',
      'blocked',
      '---\nname: blocked\ndescription: Disabled external group\n---\nBlocked'
    )
    state.defaultClient = exec.client

    writeConfig({
      disabled: ['muted'],
      disabledDirs: ['ext-off'],
      enabledDirs: ['claude'],
      dirs: [{ name: 'ext-off', path: '/opt/ext-off' }]
    })

    const enabled = await skillService.findEnabledAsync()
    expect(enabled.map((s) => s.name).sort()).toEqual([
      'active',
      'claude:shared-ok',
      'manual-only',
      'model-only'
    ])

    const modelInvocable = await skillService.findModelInvocableAsync()
    expect(modelInvocable.map((s) => s.name).sort()).toEqual([
      'active',
      'claude:shared-ok',
      'model-only'
    ])

    const commands = await skillService.findEnabledAsCommandsAsync()
    expect(commands.map((c) => c.name).sort()).toEqual([
      'active',
      'claude:shared-ok',
      'manual-only'
    ])
    const activeCmd = commands.find((c) => c.name === 'active')!
    expect(activeCmd.template).toContain('Run /home/runner/.shuvix/skills/active/run.sh')
    expect(activeCmd.template).not.toContain('${CLAUDE_SKILL_DIR}')

    // 关闭共用组 claude 后立即不再出现在 findEnabledAsync
    skillService.setGroupEnabled('claude', false)
    const afterDisableShared = await skillService.findEnabledAsync()
    expect(afterDisableShared.some((s) => s.name === 'claude:shared-ok')).toBe(false)
  })

  it('SK-SVC-04: 执行面技能写与删（updateAsync 原子写与广播、拒编非 default；deleteDefaultSkillAsync 删目录清 disabled、拒删越界/非 default）', async () => {
    writeLocalSkill(
      BUILTIN_SKILLS_DIR,
      'drawing',
      '---\nname: drawing\ndescription: Builtin\n---\nBody'
    )
    writeConfig({
      disabled: ['editable'],
      dirs: [{ name: 'ext', path: '/opt/ext' }]
    })

    const exec = makeVirtualExecClient({ homeDir: '/home/runner' })
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      'editable',
      '---\nname: editable\ndescription: Old desc\n---\nOld content'
    )
    exec.addSkill('/opt/ext', 'ext-skill', '---\nname: ext-skill\ndescription: Ext\n---\nExt body')
    state.defaultClient = exec.client

    // 1. updateAsync 原子写回执行面并广播 skill.changed
    await skillService.updateAsync({
      name: 'editable',
      description: 'New desc',
      content: 'Updated body'
    })
    expect(exec.writeCalls).toHaveLength(1)
    expect(exec.writeCalls[0].path).toBe('/home/runner/.shuvix/skills/editable/SKILL.md')
    expect(exec.writeCalls[0].opts).toEqual({ createDirs: true, atomic: true })
    expect(exec.writeCalls[0].text).toContain('description: "New desc"')
    expect(exec.writeCalls[0].text).toContain('Updated body')
    expect(mockPublish).toHaveBeenCalledWith({ type: 'skill.changed' })

    // 2. 拒绝编辑非 default 技能（builtin / external）
    await expect(
      skillService.updateAsync({ name: 'builtin:drawing', content: 'hacked' })
    ).rejects.toThrow(/Cannot edit built-in skills/i)
    await expect(
      skillService.updateAsync({ name: 'ext:ext-skill', content: 'hacked' })
    ).rejects.toThrow(/Cannot edit skills from external/i)

    // 3. deleteDefaultSkillAsync 经 execClient.remove 删除目录并清理 .config.json 中的 disabled
    await skillService.deleteDefaultSkillAsync('editable')
    expect(exec.removeCalls).toContainEqual({
      path: '/home/runner/.shuvix/skills/editable',
      opts: { recursive: true }
    })
    const savedCfg = JSON.parse(readFileSync(join(CONTROL_SKILLS_DIR, '.config.json'), 'utf8'))
    expect(savedCfg.disabled).not.toContain('editable')

    // 4. 拒绝删除非 default 技能
    await expect(skillService.deleteDefaultSkillAsync('builtin:drawing')).rejects.toThrow(
      /not found in the default skills directory/i
    )
    await expect(skillService.deleteDefaultSkillAsync('ext:ext-skill')).rejects.toThrow(
      /not found in the default skills directory/i
    )

    // 5. 拒绝删除越界路径（即使 readdir 返回含 `..` 的异常项）
    exec.files.set(
      '/home/runner/.shuvix/escape/SKILL.md',
      encoder.encode('---\nname: escape-skill\ndescription: Escape\n---\nBody')
    )
    const origReaddir = exec.client.readdir as ReturnType<typeof vi.fn>
    origReaddir.mockImplementationOnce(async () => [
      { name: 'sub/../../escape', is_dir: true, is_file: false, is_symlink: false }
    ])
    await expect(skillService.deleteDefaultSkillAsync('escape-skill')).rejects.toThrow(
      /Refusing to delete outside the default skills directory/i
    )
  })

  it('SK-SVC-05: addExternalDirAsync 在执行面校验目录、realpath 符号链接规范化与命名冲突拒绝', async () => {
    const exec = makeVirtualExecClient({ homeDir: '/home/runner' })
    exec.dirs.add('/home/runner/.shuvix/skills')
    exec.dirs.add('/home/runner/.claude/skills')
    exec.dirs.add('/opt/valid-ext')
    exec.dirs.add('/opt/real-base/sub')
    exec.files.set('/opt/regular-file', encoder.encode('not a dir'))
    // 符号链接场景
    exec.symlinks.set('/opt/link-to-default', '/home/runner/.shuvix/skills')
    exec.symlinks.set('/opt/link-to-shared', '/home/runner/.claude/skills')
    exec.symlinks.set('/opt/link-to-valid', '/opt/valid-ext')
    exec.symlinks.set('/opt/symlink-dir', '/opt/real-base/sub')
    state.defaultClient = exec.client

    // 保留名 / 含 ':' / 空名拒绝
    await expect(
      skillService.addExternalDirAsync({ name: '   ', path: '/opt/valid-ext' })
    ).rejects.toThrow(/required/i)
    await expect(
      skillService.addExternalDirAsync({ name: 'bad:name', path: '/opt/valid-ext' })
    ).rejects.toThrow(/cannot contain ":"/i)
    for (const reserved of ['default', 'builtin', 'project', 'claude', 'agents']) {
      await expect(
        skillService.addExternalDirAsync({ name: reserved, path: '/opt/valid-ext' })
      ).rejects.toThrow(/reserved/i)
    }

    // 目录不存在或为普通文件拒绝
    await expect(
      skillService.addExternalDirAsync({ name: 'missing', path: '/opt/does-not-exist' })
    ).rejects.toThrow(/does not exist/i)
    await expect(
      skillService.addExternalDirAsync({ name: 'file', path: '/opt/regular-file' })
    ).rejects.toThrow(/does not exist/i)

    // 含 ..-after-symlink 拒绝（/opt/symlink-dir/.. 词法上是 /opt，物理上是 /opt/real-base）
    exec.dirs.add('/opt')
    exec.dirs.add('/opt/real-base')
    await expect(
      skillService.addExternalDirAsync({ name: 'tricky', path: '/opt/symlink-dir/..' })
    ).rejects.toThrow(/symbolic link/i)

    // 符号链接指向默认目录 / 共用目录拒绝
    await expect(
      skillService.addExternalDirAsync({ name: 'alias-def', path: '/opt/link-to-default' })
    ).rejects.toThrow(/default skills directory/i)
    await expect(
      skillService.addExternalDirAsync({ name: 'alias-shared', path: '/opt/link-to-shared' })
    ).rejects.toThrow(/shared skills directory/i)

    // 正常添加成功
    await skillService.addExternalDirAsync({ name: 'team', path: '/opt/valid-ext/' })
    expect(skillService.listExternalDirs()).toEqual([{ name: 'team', path: '/opt/valid-ext' }])

    // 重复名或符号链接指向已添加外部目录拒绝
    await expect(
      skillService.addExternalDirAsync({ name: 'team', path: '/opt/real-base' })
    ).rejects.toThrow(/already exists/i)
    await expect(
      skillService.addExternalDirAsync({ name: 'team-alias', path: '/opt/link-to-valid' })
    ).rejects.toThrow(/already added/i)
  })

  it('SK-SVC-06: 项目级技能覆盖全局同名且恒为 isEnabled=true；本机模式 + 远端会话全局走本机（共用组保持关闭、不重复 builtin）、项目级走 projectExecClient', async () => {
    // 切换为桌面本机模式（非外部默认 execd），传入远端 projectExecClient
    state.externalMode = false

    writeLocalSkill(
      BUILTIN_SKILLS_DIR,
      'drawing',
      '---\nname: drawing\ndescription: Builtin drawing\n---\nBuiltin body'
    )
    writeLocalSkill(
      CONTROL_SKILLS_DIR,
      'shared-name',
      '---\nname: shared-name\ndescription: Global version\n---\nGlobal body'
    )
    writeLocalSkill(
      LOCAL_SHARED_CLAUDE_DIR,
      'claude-skill',
      '---\nname: claude-skill\ndescription: Shared claude\n---\nShared body'
    )
    // 即使 .config.json 禁用了 shared-name，项目级覆盖后仍恒为 isEnabled: true
    writeConfig({ disabled: ['shared-name'] })

    const remoteProjectExec = makeVirtualExecClient({ homeDir: '/home/remote' })
    remoteProjectExec.addSkill(
      '/remote/repo/.claude/skills',
      'shared-name',
      '---\nname: shared-name\ndescription: Project override\n---\nProject body'
    )
    remoteProjectExec.addSkill(
      '/remote/repo/.claude/skills',
      'remote-only',
      '---\nname: remote-only\ndescription: Remote only\n---\nRemote body'
    )

    const all = await skillService.findAllAsync('/remote/repo', remoteProjectExec.client)
    const overridden = all.find((s) => s.name === 'shared-name')
    expect(overridden).toMatchObject({
      source: 'project',
      description: 'Project override',
      isEnabled: true
    })
    expect(all.filter((s) => s.name === 'shared-name')).toHaveLength(1)
    expect(all.some((s) => s.name === 'remote-only' && s.source === 'project')).toBe(true)

    // findAllGroupedAsync 不重复 builtin 组，且含远端 project 组
    const grouped = await skillService.findAllGroupedAsync('/remote/repo', remoteProjectExec.client)
    expect(grouped.filter((g) => g.dirName === 'builtin')).toHaveLength(1)
    expect(
      grouped
        .find((g) => g.dirName === 'project')
        ?.skills.map((s) => s.name)
        .sort()
    ).toEqual(['remote-only', 'shared-name'])

    // findEnabledAsync：未启用共用组 claude 保持关闭，项目级 shared-name / remote-only 启用
    const enabled = await skillService.findEnabledAsync('/remote/repo', remoteProjectExec.client)
    expect(enabled.some((s) => s.name === 'claude:claude-skill')).toBe(false)
    expect(enabled.some((s) => s.name === 'shared-name' && s.source === 'project')).toBe(true)
    expect(enabled.some((s) => s.name === 'remote-only')).toBe(true)
  })

  it('SK-SVC-07: 超 512KB SKILL.md 分块循环读取；跳过缺失 SKILL.md 与隐藏目录；无 frontmatter 回落目录名与空 description', async () => {
    const exec = makeVirtualExecClient({ homeDir: '/home/runner', chunkCap: 256 * 1024 })
    const bigBody = 'A'.repeat(600 * 1024)
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      'large-skill',
      `---\nname: large-skill\ndescription: Large doc\n---\n${bigBody}`
    )
    // 无 frontmatter → 回落目录名与空 description
    exec.addSkill('/home/runner/.shuvix/skills', 'plain-dir', 'Just markdown without frontmatter')
    // 缺失 SKILL.md 的目录应跳过
    exec.dirs.add('/home/runner/.shuvix/skills/empty-folder')
    // 点开头隐藏目录应跳过
    exec.addSkill(
      '/home/runner/.shuvix/skills',
      '.hidden-skill',
      '---\nname: hidden\ndescription: Hidden\n---\nSecret'
    )
    state.defaultClient = exec.client

    const skills = await skillService.findAllAsync()
    expect(skills.map((s) => s.name).sort()).toEqual(['large-skill', 'plain-dir'])

    const large = skills.find((s) => s.name === 'large-skill')!
    expect(large.content.length).toBe(bigBody.length)
    expect(large.content).toBe(bigBody)
    // 确认确实触发了多次分块 readBytes
    const largeReads = exec.readBytesCalls.filter(
      (c) => c.path === '/home/runner/.shuvix/skills/large-skill/SKILL.md'
    )
    expect(largeReads.length).toBeGreaterThanOrEqual(3)

    const plain = skills.find((s) => s.name === 'plain-dir')!
    expect(plain.name).toBe('plain-dir')
    expect(plain.description).toBe('')
    expect(plain.content).toBe('Just markdown without frontmatter')
  })

  it('SK-SVC-08: 桌面本机模式（未设外部 execd）同步接口回归', () => {
    state.externalMode = false
    writeLocalSkill(
      BUILTIN_SKILLS_DIR,
      'drawing',
      '---\nname: drawing\ndescription: Builtin\n---\nSVG'
    )
    writeLocalSkill(
      CONTROL_SKILLS_DIR,
      'local-s',
      '---\nname: local-s\ndescription: Local skill\n---\nLocal body'
    )

    const all = skillService.findAll()
    expect(all.map((s) => s.name).sort()).toEqual(['builtin:drawing', 'local-s'])
    expect(skillService.findByName('local-s')?.content).toBe('Local body')

    skillService.update({ name: 'local-s', description: 'Edited locally', content: 'New local' })
    expect(skillService.findByName('local-s')?.description).toBe('Edited locally')
    expect(skillService.findByName('local-s')?.content).toBe('New local')

    skillService.deleteDefaultSkill('local-s')
    expect(skillService.findByName('local-s')).toBeNull()
  })
})
