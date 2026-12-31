/**
 * SK-TOOL-01 ~ SK-TOOL-04 —— `SkillTool` 与执行面/控制面伴随文件采样单测。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import type { ExecClient, SysInfo } from '@shuvix/exec-client'
import { executeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'

const { ROOT, CONTROL_SKILLS_DIR, BUILTIN_SKILLS_DIR, state } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuvix-skill-tool-exec-'))
  return {
    ROOT: root,
    CONTROL_SKILLS_DIR: path.join(root, 'control-skills'),
    BUILTIN_SKILLS_DIR: path.join(root, 'builtin-skills'),
    state: {
      externalMode: true,
      defaultClient: null as ExecClient | null
    }
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => ROOT, isPackaged: false, getVersion: () => '9.9.9' }
}))

vi.mock('../../utils/paths', () => ({
  getDefaultSkillsDir: () => CONTROL_SKILLS_DIR,
  getBuiltinSkillsDir: () => BUILTIN_SKILLS_DIR,
  getSharedSkillsDirs: () => ({
    claude: join(ROOT, 'unused-claude'),
    agents: join(ROOT, 'unused-agents')
  })
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => state.externalMode,
  getDefaultExecClient: async () => {
    if (!state.defaultClient) throw new Error('defaultClient not set')
    return state.defaultClient
  },
  peekDefaultExecSysInfo: () => state.defaultClient?.info ?? null
}))

vi.mock('../../utils/execd/defaultExecdConfig', () => ({
  resolveDefaultExecdConfig: () =>
    state.externalMode ? { endpoint: 'tcp://runner:7767', authMode: 'psk', isolated: true } : null
}))

vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../toolRegistry', () => ({ registerBuiltinTool: () => {} }))

import { createSkillTool } from '../skillTool'
import { skillService } from '../skillService'

const encoder = new TextEncoder()

interface FakeExecSkillEnv {
  client: ExecClient
  skills: Map<string, string> // full path to SKILL.md -> content
  companionFiles: Map<string, string[]> // skill basePath -> relative files returned by listFiles
  listFilesErrorFor: Set<string>
  listFilesSpy: ReturnType<typeof vi.fn>
}

function makeFakeExecSkillEnv(homeDir = '/home/runner'): FakeExecSkillEnv {
  const skills = new Map<string, string>()
  const companionFiles = new Map<string, string[]>()
  const listFilesErrorFor = new Set<string>()

  const readdir = vi.fn(async (dir: string) => {
    const prefix = `${dir.replace(/\/+$/, '')}/`
    const names = new Set<string>()
    for (const full of skills.keys()) {
      if (!full.startsWith(prefix)) continue
      const rest = full.slice(prefix.length)
      const folder = rest.split('/')[0]
      if (folder) names.add(folder)
    }
    if (names.size === 0) throw new Error(`ENOENT: ${dir}`)
    return [...names].map((name) => ({
      name,
      is_dir: true,
      is_file: false,
      is_symlink: false
    }))
  })

  const readBytes = vi.fn(async (filePath: string) => {
    const content = skills.get(filePath)
    if (content === undefined) throw new Error(`ENOENT: ${filePath}`)
    const bytes = encoder.encode(content)
    return { data: bytes, bytes_read: bytes.byteLength, total_size: bytes.byteLength, eof: true }
  })

  const listFilesSpy = vi.fn(async (params: { cwd: string }) => {
    if (listFilesErrorFor.has(params.cwd)) {
      throw new Error(`ENOENT: ${params.cwd}`)
    }
    const list = companionFiles.get(params.cwd) ?? []
    return { files: list.map((p) => ({ path: p })), truncated: false }
  })

  const client = {
    info: { home_dir: homeDir, temp_dir: '/tmp', shell: '/bin/sh' } as SysInfo,
    readdir,
    readBytes,
    listFiles: listFilesSpy
  } as unknown as ExecClient

  return { client, skills, companionFiles, listFilesErrorFor, listFilesSpy }
}

beforeEach(() => {
  rmSync(CONTROL_SKILLS_DIR, { recursive: true, force: true })
  rmSync(BUILTIN_SKILLS_DIR, { recursive: true, force: true })
  mkdirSync(CONTROL_SKILLS_DIR, { recursive: true })
  mkdirSync(BUILTIN_SKILLS_DIR, { recursive: true })
  state.externalMode = true
  state.defaultClient = null
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe('SK-TOOL: SkillTool 执行面加载与伴随文件采样', () => {
  it('SK-TOOL-01: createSkillTool 加载执行面技能并经 execClient 采样伴随文件（排除 SKILL.md、上限 10 个、返回 POSIX 路径）', async () => {
    const env = makeFakeExecSkillEnv()
    const baseDir = '/workspace/proj/.claude/skills/deploy'
    env.skills.set(
      `${baseDir}/SKILL.md`,
      '---\nname: deploy\ndescription: Deploy workflow\n---\nRun scripts/deploy.sh'
    )
    // 放入 SKILL.md + 12 个伴随文件 → 应排除 SKILL.md 且上限截断为 10 个
    env.companionFiles.set(baseDir, [
      'SKILL.md',
      'scripts/s01.sh',
      'scripts/s02.sh',
      'scripts/s03.sh',
      'scripts/s04.sh',
      'scripts/s05.sh',
      'scripts/s06.sh',
      'scripts/s07.sh',
      'scripts/s08.sh',
      'scripts/s09.sh',
      'scripts/s10.sh',
      'scripts/s11.sh',
      'scripts/s12.sh'
    ])
    state.defaultClient = env.client

    const tool = await createSkillTool('enabled', '/workspace/proj', env.client)
    expect(tool.skillNames).toContain('deploy')

    const res = await executeTool(tool, 'sk-1', { name: 'deploy' })
    expect(res.isError).toBeFalsy()
    const text = resultText(res)
    expect(text).toContain('Run scripts/deploy.sh')
    expect(text).toContain(`Base directory for this skill: ${baseDir}`)

    const fileMatches = [...text.matchAll(/<file>([^<]+)<\/file>/g)].map((m) => m[1])
    expect(fileMatches).toHaveLength(10)
    expect(fileMatches.every((f) => f.startsWith(`${baseDir}/scripts/`))).toBe(true)
    expect(fileMatches.some((f) => f.endsWith('SKILL.md'))).toBe(false)
    expect(fileMatches[0]).toBe('/workspace/proj/.claude/skills/deploy/scripts/s01.sh')
    expect(env.listFilesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: baseDir }),
      undefined
    )
  })

  it('SK-TOOL-02: 外部 execd 模式下加载 builtin 技能，伴随文件采样走控制面本地 fs，严禁向 execClient 发任何 RPC', async () => {
    const drawingDir = join(BUILTIN_SKILLS_DIR, 'drawing')
    mkdirSync(join(drawingDir, 'examples'), { recursive: true })
    writeFileSync(
      join(drawingDir, 'SKILL.md'),
      '---\nname: drawing\ndescription: Drawing guide\n---\nDraw cleanly',
      'utf8'
    )
    writeFileSync(join(drawingDir, 'examples', 'chart.svg'), '<svg/>', 'utf8')
    writeFileSync(join(drawingDir, 'palette.md'), '# Palette', 'utf8')

    const env = makeFakeExecSkillEnv()
    state.defaultClient = env.client

    const tool = await createSkillTool('enabled', '/workspace/proj', env.client)
    // 清空构建阶段的扫描调用，断言加载 builtin 技能时对 execClient 零 RPC
    env.listFilesSpy.mockClear()
    ;(env.client.readdir as ReturnType<typeof vi.fn>).mockClear()
    ;(env.client.readBytes as ReturnType<typeof vi.fn>).mockClear()

    const res = await executeTool(tool, 'sk-2', { name: 'builtin:drawing' })
    expect(res.isError).toBeFalsy()
    const text = resultText(res)
    expect(text).toContain('Draw cleanly')
    expect(text).toContain('Base directory for this skill: shuvix://skill/drawing')

    const fileMatches = [...text.matchAll(/<file>([^<]+)<\/file>/g)].map((m) => m[1])
    expect(fileMatches).toEqual([
      'shuvix://skill/drawing/examples/chart.svg',
      'shuvix://skill/drawing/palette.md'
    ])
    expect(text).not.toContain(drawingDir)
    expect(fileMatches.some((f) => f.endsWith('SKILL.md'))).toBe(false)

    // 严禁向 execClient 发任何 RPC
    expect(env.listFilesSpy).not.toHaveBeenCalled()
    expect(env.client.readdir).not.toHaveBeenCalled()
    expect(env.client.readBytes).not.toHaveBeenCalled()
  })

  it('SK-TOOL-03: refreshModelInvocable 运行期刷新、未知技能 details.error=true 兜底、{ known } 锁重建货架', async () => {
    const env = makeFakeExecSkillEnv()
    env.skills.set(
      '/home/runner/.shuvix/skills/alpha/SKILL.md',
      '---\nname: alpha\ndescription: Alpha\n---\nAlpha body'
    )
    env.skills.set(
      '/home/runner/.shuvix/skills/beta/SKILL.md',
      '---\nname: beta\ndescription: Beta\n---\nBeta body'
    )
    state.defaultClient = env.client

    // 1. { known } 锁重建货架只包含锁里的 alpha
    const locked = await createSkillTool({ known: ['alpha'] }, undefined, env.client)
    expect(locked.skillNames).toEqual(['alpha'])

    // 2. 运行期新增技能 gamma → 未在初始货架中，executeInternal 经 refreshModelInvocable 动态加载
    env.skills.set(
      '/home/runner/.shuvix/skills/gamma/SKILL.md',
      '---\nname: gamma\ndescription: Newly installed\n---\nGamma dynamic body'
    )
    const refreshedRes = await executeTool(locked, 'sk-3a', { name: 'gamma' })
    expect(refreshedRes.isError).toBeFalsy()
    expect(resultText(refreshedRes)).toContain('Gamma dynamic body')
    expect((refreshedRes.details as { error?: boolean })?.error).toBeUndefined()

    // 3. 未知技能兜底返回 details.error: true
    const unknownRes = await executeTool(locked, 'sk-3b', { name: 'no-such-skill' })
    expect(resultText(unknownRes)).toContain('Skill "no-such-skill" not found')
    expect((unknownRes.details as { error?: boolean })?.error).toBe(true)
  })

  it('SK-TOOL-04: 执行面目录缺失 / listFiles 抛异常时仍返回技能正文，不附空 <skill_files>', async () => {
    const env = makeFakeExecSkillEnv()
    const baseDir = '/home/runner/.shuvix/skills/flaky'
    env.skills.set(
      `${baseDir}/SKILL.md`,
      '---\nname: flaky\ndescription: Flaky dir\n---\nFlaky body stays intact'
    )
    env.listFilesErrorFor.add(baseDir)
    state.defaultClient = env.client

    const tool = await createSkillTool('enabled', undefined, env.client)
    const res = await executeTool(tool, 'sk-4', { name: 'flaky' })
    expect(res.isError).toBeFalsy()
    const text = resultText(res)
    expect(text).toContain('Flaky body stays intact')
    expect(text).not.toContain('<skill_files>')
    expect(text).not.toContain('file list is sampled')
  })

  it('ST-01 createSkillTool 按 envId 透传 findModelInvocableAsync / findAllAsync（enabled 与 { known }），builtin 采样走控制面 fs、环境技能采样走 execClient', async () => {
    const drawingDir = join(BUILTIN_SKILLS_DIR, 'drawing')
    mkdirSync(drawingDir, { recursive: true })
    writeFileSync(
      join(drawingDir, 'SKILL.md'),
      '---\nname: drawing\ndescription: Draw\n---\nBuiltin draw body',
      'utf8'
    )
    writeFileSync(join(drawingDir, 'palette.md'), '# Palette', 'utf8')

    const env = makeFakeExecSkillEnv('/home/guest')
    const vmSkillDir = '/home/guest/.shuvix/skills/vm-tool'
    env.skills.set(
      `${vmSkillDir}/SKILL.md`,
      '---\nname: vm-tool\ndescription: VM tool\n---\nRun inside uk-1'
    )
    env.companionFiles.set(vmSkillDir, ['SKILL.md', 'bin/run.sh'])

    const modelSpy = vi.spyOn(skillService, 'findModelInvocableAsync')
    const allSpy = vi.spyOn(skillService, 'findAllAsync')
    try {
      // 1. shelf='enabled' 透传 envId='uk-1'
      const enabledTool = await createSkillTool('enabled', '/workspace/app', env.client, 'uk-1')
      expect(modelSpy).toHaveBeenCalledWith('/workspace/app', env.client, 'uk-1')
      expect(enabledTool.skillNames).toEqual(['builtin:drawing', 'vm-tool'])

      // 环境技能伴随文件走 execClient
      env.listFilesSpy.mockClear()
      const vmRes = await executeTool(enabledTool, 'st-01-vm', { name: 'vm-tool' })
      expect(vmRes.isError).toBeFalsy()
      expect(resultText(vmRes)).toContain(`${vmSkillDir}/bin/run.sh`)
      expect(env.listFilesSpy).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: vmSkillDir }),
        undefined
      )

      // 内置技能伴随文件走控制面 fs，不碰 execClient
      env.listFilesSpy.mockClear()
      const builtinRes = await executeTool(enabledTool, 'st-01-bi', { name: 'builtin:drawing' })
      expect(builtinRes.isError).toBeFalsy()
      expect(resultText(builtinRes)).toContain('shuvix://skill/drawing/palette.md')
      expect(env.listFilesSpy).not.toHaveBeenCalled()

      // 2. shelf={ known } 透传 envId='uk-1' 给 findAllAsync
      const lockedTool = await createSkillTool(
        { known: ['vm-tool'] },
        '/workspace/app',
        env.client,
        'uk-1'
      )
      expect(allSpy).toHaveBeenCalledWith('/workspace/app', env.client, 'uk-1')
      expect(lockedTool.skillNames).toEqual(['vm-tool'])
    } finally {
      modelSpy.mockRestore()
      allSpy.mockRestore()
    }
  })
})
