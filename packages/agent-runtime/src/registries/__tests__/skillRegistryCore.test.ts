import { describe, expect, it, vi } from 'vitest'
import { invokeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import {
  BUILTIN_SKILL_DIR_NAME,
  SharedSkillTool,
  SkillRegistryCore,
  createMemoryRegistryFs,
  parseSkillMarkdown,
  type BuiltinSkillRawEntry,
  type RegistryFsPort,
  type SkillToolHost
} from '../index'

function skillMd(params: {
  name?: string
  description?: string
  extraFrontmatter?: string[]
  body?: string
}): string {
  const lines = ['---']
  if (params.name !== undefined) lines.push(`name: ${params.name}`)
  if (params.description !== undefined) lines.push(`description: ${params.description}`)
  if (params.extraFrontmatter) lines.push(...params.extraFrontmatter)
  lines.push('---', '', params.body ?? 'Skill instructions.')
  return lines.join('\n')
}

function makeBuiltinRaw(
  dirEntry: string,
  description = `Builtin ${dirEntry} skill`,
  body = `Use ${dirEntry} workflow.`
): BuiltinSkillRawEntry {
  return {
    dirEntry,
    basePath: `/builtin/skills/${dirEntry}`,
    raw: skillMd({ name: dirEntry, description, body })
  }
}

describe('SkillRegistryCore & SharedSkillTool', () => {
  it('REG-SK-01 技能分组契约：内置与默认分组零重复，无内置技能时不产出空 builtin 组', () => {
    const fs = createMemoryRegistryFs({
      '/user/skills/my-skill/SKILL.md': skillMd({
        name: 'my-skill',
        description: 'User custom skill'
      })
    })
    const builtins = [makeBuiltinRaw('drawing'), makeBuiltinRaw('tracking')]
    const registry = new SkillRegistryCore({
      fs,
      getDefaultSkillsDir: () => '/user/skills',
      getBuiltinSkillsDir: () => '/builtin/skills',
      listBuiltinRawSkills: () => builtins,
      t: (k) => k
    })

    const groups = registry.findAllGrouped()
    const builtinGroup = groups.find((g) => g.dirName === BUILTIN_SKILL_DIR_NAME)
    const defaultGroup = groups.find((g) => g.dirName === 'default')

    expect(groups).toHaveLength(2)
    expect(builtinGroup).toMatchObject({
      dirName: 'builtin',
      dirPath: '/builtin/skills',
      isDefault: false,
      isShared: false,
      isEnabled: true
    })
    expect(defaultGroup).toMatchObject({
      dirName: 'default',
      dirPath: '/user/skills',
      isDefault: true,
      isShared: false,
      isEnabled: true
    })

    expect(builtinGroup!.skills.map((s) => s.name)).toEqual(['builtin:drawing', 'builtin:tracking'])
    expect(defaultGroup!.skills.map((s) => s.name)).toEqual(['my-skill'])
    expect(defaultGroup!.skills.some((s) => s.source === 'builtin')).toBe(false)

    // 无内置技能时不产出空 builtin 组
    const noBuiltinRegistry = new SkillRegistryCore({
      fs,
      getDefaultSkillsDir: () => '/user/skills',
      getBuiltinSkillsDir: () => '/empty/builtin',
      listBuiltinRawSkills: () => [],
      t: (k) => k
    })
    const groupsWithoutBuiltin = noBuiltinRegistry.findAllGrouped()
    expect(groupsWithoutBuiltin.find((g) => g.dirName === 'builtin')).toBeUndefined()
    expect(groupsWithoutBuiltin).toHaveLength(1)
    expect(groupsWithoutBuiltin[0]).toMatchObject({
      dirName: 'default',
      isDefault: true
    })
  })

  it('REG-SK-02 单技能开关 + 整组开关 + 共用目录开关与 .config.json 持久化一致', () => {
    const fs = createMemoryRegistryFs({
      '/user/skills/my-skill/SKILL.md': skillMd({ name: 'my-skill', description: 'My skill' }),
      '/shared/claude/review/SKILL.md': skillMd({ name: 'review', description: 'Claude review' })
    })
    const onChanged = vi.fn()
    const makeRegistry = (): SkillRegistryCore =>
      new SkillRegistryCore({
        fs,
        getDefaultSkillsDir: () => '/user/skills',
        getBuiltinSkillsDir: () => '/builtin/skills',
        listBuiltinRawSkills: () => [makeBuiltinRaw('drawing')],
        getSharedSkillsDirs: () => ({ claude: '/shared/claude' }),
        t: (k) => k,
        onChanged
      })

    const registry = makeRegistry()

    // 初始状态：内置与默认开启，共用目录 claude 默认关闭
    const initialGroups = registry.findAllGrouped()
    expect(initialGroups.find((g) => g.dirName === 'claude')).toMatchObject({
      isShared: true,
      isDefault: false,
      isEnabled: false,
      label: '~/.claude/skills'
    })
    expect(registry.findEnabled().map((s) => s.name)).toEqual(['builtin:drawing', 'my-skill'])
    expect(registry.findModelInvocable().map((s) => s.name)).toEqual([
      'builtin:drawing',
      'my-skill'
    ])
    expect(registry.findEnabledAsCommands().map((c) => c.name)).toEqual([
      'builtin:drawing',
      'my-skill'
    ])

    // 关闭单技能 builtin:drawing 与 my-skill
    registry.update({ name: 'builtin:drawing', isEnabled: false })
    registry.update({ name: 'my-skill', isEnabled: false })
    expect(registry.findEnabled()).toEqual([])
    expect(registry.findModelInvocable()).toEqual([])
    expect(registry.findEnabledAsCommands()).toEqual([])
    expect(JSON.parse(fs.readText('/user/skills/.config.json')!)).toMatchObject({
      disabled: ['builtin:drawing', 'my-skill']
    })

    // 重新开启单技能
    registry.update({ name: 'builtin:drawing', isEnabled: true })
    registry.update({ name: 'my-skill', isEnabled: true })
    expect(registry.findEnabled().map((s) => s.name)).toEqual(['builtin:drawing', 'my-skill'])

    // 整组关闭 builtin / default，整组开启共用目录 claude
    registry.setGroupEnabled('builtin', false)
    registry.setGroupEnabled('default', false)
    registry.setGroupEnabled('claude', true)

    expect(JSON.parse(fs.readText('/user/skills/.config.json')!)).toMatchObject({
      disabled: [],
      disabledDirs: ['builtin', 'default'],
      enabledDirs: ['claude']
    })
    expect(registry.findEnabled().map((s) => s.name)).toEqual(['claude:review'])
    expect(registry.findModelInvocable().map((s) => s.name)).toEqual(['claude:review'])
    expect(registry.findEnabledAsCommands().map((c) => c.name)).toEqual(['claude:review'])

    // 重建实例读取同一 .config.json，结果完全一致
    const reloaded = makeRegistry()
    expect(reloaded.findEnabled().map((s) => s.name)).toEqual(['claude:review'])
    expect(reloaded.findModelInvocable().map((s) => s.name)).toEqual(['claude:review'])
    expect(reloaded.findEnabledAsCommands().map((c) => c.name)).toEqual(['claude:review'])
    expect(reloaded.findAllGrouped().find((g) => g.dirName === 'claude')?.isEnabled).toBe(true)

    // 关闭共用目录 claude
    reloaded.setGroupEnabled('claude', false)
    expect(JSON.parse(fs.readText('/user/skills/.config.json')!).enabledDirs).toEqual([])
    expect(reloaded.findEnabled()).toEqual([])
    expect(onChanged).toHaveBeenCalled()
  })

  it('REG-SK-03 调用可见性标志与 SharedSkillTool 货架一致，execute 返回 <skill_content> 或错误 details', async () => {
    const fs = createMemoryRegistryFs({
      '/user/skills/model-hidden/SKILL.md': skillMd({
        name: 'model-hidden',
        description: 'Manual only',
        extraFrontmatter: ['disable-model-invocation: true'],
        body: 'Manual body.'
      }),
      '/user/skills/user-hidden/SKILL.md': skillMd({
        name: 'user-hidden',
        description: 'Model only',
        extraFrontmatter: ['user-invocable: false'],
        body: 'Model only body.'
      }),
      '/user/skills/normal/SKILL.md': skillMd({
        name: 'normal',
        description: 'Normal skill',
        body: 'Normal instructions.'
      }),
      '/user/skills/locked-off/SKILL.md': skillMd({
        name: 'locked-off',
        description: 'Disabled skill',
        body: 'Disabled body.'
      })
    })
    const registry = new SkillRegistryCore({
      fs,
      getDefaultSkillsDir: () => '/user/skills',
      getBuiltinSkillsDir: () => '/builtin/skills',
      listBuiltinRawSkills: () => [],
      t: (k) => k
    })
    registry.update({ name: 'locked-off', isEnabled: false })

    // 斜杠命令：包含 disable-model-invocation: true，排除 user-invocable: false 与禁用项
    expect(registry.findEnabledAsCommands().map((c) => c.name)).toEqual(['model-hidden', 'normal'])

    const host: SkillToolHost = {
      label: 'Skill',
      findModelInvocable: (p) => registry.findModelInvocable(p),
      findAll: (p) => registry.findAll(p),
      scanSkillFiles: async () => ['scripts/run.sh', 'reference/guide.md']
    }

    // 'enabled' 货架：排除 disable-model-invocation: true 与禁用项，保留 user-invocable: false
    const enabledTool = new SharedSkillTool(host, 'enabled')
    expect(enabledTool.hasSkills).toBe(true)
    expect(enabledTool.skillNames).toEqual(['normal', 'user-hidden'])
    expect(enabledTool.description).toContain('<name>normal</name>')
    expect(enabledTool.description).toContain('<name>user-hidden</name>')
    expect(enabledTool.description).not.toContain('<name>model-hidden</name>')
    expect(enabledTool.description).not.toContain('<name>locked-off</name>')

    // { known } 锁定货架：按名单精确回建（含已禁用的 locked-off）
    const knownTool = new SharedSkillTool(host, { known: ['locked-off', 'normal'] })
    expect(knownTool.skillNames).toEqual(['locked-off', 'normal'])

    // execute 命中技能返回 <skill_content> 与文件清单
    const ok = await invokeTool(enabledTool, { name: 'normal' })
    const okText = resultText(ok.result)
    expect(okText).toContain('<skill_content name="normal">')
    expect(okText).toContain('Normal instructions.')
    expect(okText).toContain('Base directory for this skill: /user/skills/normal')
    expect(okText).toContain('<file>scripts/run.sh</file>')
    expect(ok.result.details).toEqual({
      type: 'skill',
      skillName: 'normal',
      dir: '/user/skills/normal'
    })

    // execute 未找到技能返回 error details
    const missing = await invokeTool(enabledTool, { name: 'does-not-exist' })
    expect(resultText(missing.result)).toContain('Skill "does-not-exist" not found')
    expect(missing.result.details).toEqual({
      type: 'skill',
      skillName: 'does-not-exist',
      error: true
    })
  })

  it('REG-SK-04 parseSkillMarkdown 多行描述、缺少 frontmatter/name 回退、${CLAUDE_SKILL_DIR} 替换与目录名保留', () => {
    const folded = parseSkillMarkdown(
      [
        '---',
        'name: folded-skill',
        'description: >',
        '  First line of description',
        '  and second line.',
        '---',
        '',
        'Body here.'
      ].join('\n')
    )
    expect(folded).toMatchObject({
      name: 'folded-skill',
      description: 'First line of description and second line.',
      content: 'Body here.'
    })

    const literal = parseSkillMarkdown(
      [
        '---',
        'name: literal-skill',
        'description: |',
        '  Line one',
        '  Line two',
        '---',
        '',
        'Literal body.'
      ].join('\n')
    )
    expect(literal).toMatchObject({
      name: 'literal-skill',
      description: 'Line one\nLine two',
      content: 'Literal body.'
    })

    expect(parseSkillMarkdown('No frontmatter at all')).toBeNull()
    expect(parseSkillMarkdown('---\ndescription: missing name\n---\nBody')).toBeNull()

    // 扫描目录：无 frontmatter 回落目录名；frontmatter name 与目录名不同时 basePath 保留真目录名；
    // ${CLAUDE_SKILL_DIR} 在命令模板中替换为 POSIX 风格路径（包括 Windows 反斜杠场景）
    const baseFs = createMemoryRegistryFs({
      '/user/skills/plain-dir/SKILL.md': 'Just raw markdown body',
      '/user/skills/real-folder/SKILL.md': skillMd({
        name: 'alias-skill',
        description: 'Renamed in frontmatter',
        body: 'Run ${CLAUDE_SKILL_DIR}/scripts/go.sh from ${CLAUDE_SKILL_DIR}'
      })
    })
    const winFs: RegistryFsPort = {
      ...baseFs,
      sep: '\\',
      join: (...parts) => baseFs.join(...parts)
    }

    const registry = new SkillRegistryCore({
      fs: winFs,
      getDefaultSkillsDir: () => '/user/skills',
      getBuiltinSkillsDir: () => '/builtin/skills',
      listBuiltinRawSkills: () => [
        {
          dirEntry: 'win-skill',
          basePath: 'C:\\Users\\demo\\skills\\win-skill',
          raw: skillMd({
            name: 'win-skill',
            description: 'Win path test',
            body: 'Check ${CLAUDE_SKILL_DIR}/tool.ps1'
          })
        }
      ],
      t: (k) => k
    })

    const plain = registry.findByName('plain-dir')
    expect(plain).toMatchObject({
      name: 'plain-dir',
      description: '',
      content: 'Just raw markdown body',
      basePath: '/user/skills/plain-dir'
    })

    const aliased = registry.findByName('alias-skill')
    expect(aliased).toMatchObject({
      name: 'alias-skill',
      basePath: '/user/skills/real-folder'
    })

    const cmds = registry.findEnabledAsCommands()
    const aliasCmd = cmds.find((c) => c.name === 'alias-skill')
    expect(aliasCmd?.template).toContain('Base directory for this skill: /user/skills/real-folder')
    expect(aliasCmd?.template).toContain(
      'Run /user/skills/real-folder/scripts/go.sh from /user/skills/real-folder'
    )
    expect(aliasCmd?.template).not.toContain('${CLAUDE_SKILL_DIR}')

    const winCmd = cmds.find((c) => c.name === 'builtin:win-skill')
    expect(winCmd?.template).toContain(
      'Base directory for this skill: C:/Users/demo/skills/win-skill'
    )
    expect(winCmd?.template).toContain('Check C:/Users/demo/skills/win-skill/tool.ps1')
  })

  it('REG-SK-05 默认技能编辑与删除边界：允许改默认、拒绝改内置/外部、删除清目录与 disabled 残留', () => {
    const fs = createMemoryRegistryFs({
      '/user/skills/my-skill/SKILL.md': skillMd({
        name: 'my-skill',
        description: 'Old desc',
        body: 'Old body'
      }),
      '/user/skills/my-skill/scripts/helper.sh': '#!/bin/sh\necho hi',
      '/ext/team/ext-skill/SKILL.md': skillMd({ name: 'ext-skill', description: 'Ext desc' })
    })
    const onChanged = vi.fn()
    const registry = new SkillRegistryCore({
      fs,
      getDefaultSkillsDir: () => '/user/skills',
      getBuiltinSkillsDir: () => '/builtin/skills',
      listBuiltinRawSkills: () => [makeBuiltinRaw('drawing')],
      t: (k) => k,
      onChanged
    })
    registry.addExternalDir({ name: 'team', path: '/ext/team' })

    // 允许修改默认技能
    registry.update({ name: 'my-skill', description: 'New desc', content: 'New body' })
    expect(registry.findByName('my-skill')).toMatchObject({
      description: 'New desc',
      content: 'New body'
    })

    // 拒绝修改内置 / 外部 / 不存在技能
    expect(() => registry.update({ name: 'builtin:drawing', description: 'Hack' })).toThrow(
      /built-in/i
    )
    expect(() => registry.update({ name: 'team:ext-skill', content: 'Hack' })).toThrow(/external/i)
    expect(() => registry.update({ name: 'ghost', content: 'Hack' })).toThrow(/not found/i)

    // 先停用 my-skill 产生 disabled 残留，再删除整目录并确认残留被清除
    registry.update({ name: 'my-skill', isEnabled: false })
    expect(JSON.parse(fs.readText('/user/skills/.config.json')!).disabled).toContain('my-skill')

    registry.deleteDefaultSkill('my-skill')
    expect(fs.exists('/user/skills/my-skill/SKILL.md')).toBe(false)
    expect(fs.exists('/user/skills/my-skill/scripts/helper.sh')).toBe(false)
    expect(fs.exists('/user/skills/my-skill')).toBe(false)
    expect(JSON.parse(fs.readText('/user/skills/.config.json')!).disabled).not.toContain('my-skill')

    // 拒绝删除内置 / 外部 / 不存在技能
    expect(() => registry.deleteDefaultSkill('builtin:drawing')).toThrow(/not found/i)
    expect(() => registry.deleteDefaultSkill('team:ext-skill')).toThrow(/not found/i)
    expect(() => registry.deleteDefaultSkill('my-skill')).toThrow(/not found/i)
  })

  it('REG-SK-06 外部目录约束校验与 removeExternalDir 同步清理前缀配置', () => {
    const fs = createMemoryRegistryFs({
      '/user/skills/local/SKILL.md': skillMd({ name: 'local', description: 'Local' }),
      '/shared/claude/c1/SKILL.md': skillMd({ name: 'c1', description: 'Shared claude' }),
      '/shared/agents/a1/SKILL.md': skillMd({ name: 'a1', description: 'Shared agents' }),
      '/ext/team/alpha/SKILL.md': skillMd({ name: 'alpha', description: 'Alpha' }),
      '/ext/other/beta/SKILL.md': skillMd({ name: 'beta', description: 'Beta' })
    })
    const registry = new SkillRegistryCore({
      fs,
      getDefaultSkillsDir: () => '/user/skills',
      getBuiltinSkillsDir: () => '/builtin/skills',
      listBuiltinRawSkills: () => [],
      getSharedSkillsDirs: () => ({ claude: '/shared/claude', agents: '/shared/agents' }),
      t: (k) => k
    })

    // 空名 / 含冒号 / 保留名
    expect(() => registry.addExternalDir({ name: '   ', path: '/ext/team' })).toThrow(/required/i)
    expect(() => registry.addExternalDir({ name: 'bad:name', path: '/ext/team' })).toThrow(/":"/)
    for (const reserved of ['default', 'builtin', 'project', 'claude', 'agents']) {
      expect(() => registry.addExternalDir({ name: reserved, path: '/ext/team' })).toThrow(
        /reserved/i
      )
    }

    // 不存在路径 / 默认目录同路径 / 共用目录同路径
    expect(() => registry.addExternalDir({ name: 'missing', path: '/no/such/dir' })).toThrow(
      /does not exist/i
    )
    expect(() => registry.addExternalDir({ name: 'def-dup', path: '/user/skills' })).toThrow(
      /default skills directory/i
    )
    expect(() => registry.addExternalDir({ name: 'claude-dup', path: '/shared/claude' })).toThrow(
      /shared skills directory/i
    )
    expect(() => registry.addExternalDir({ name: 'agents-dup', path: '/shared/agents' })).toThrow(
      /shared skills directory/i
    )

    // 正常添加后拒绝重名与重复路径
    registry.addExternalDir({ name: 'team', path: '/ext/team' })
    expect(() => registry.addExternalDir({ name: 'team', path: '/ext/other' })).toThrow(
      /already exists/i
    )
    expect(() => registry.addExternalDir({ name: 'team-alias', path: '/ext/team' })).toThrow(
      /already added/i
    )

    // 停用外部技能与整组后移除，验证清理 team:* 与 team 组记录，保留无关配置
    registry.update({ name: 'team:alpha', isEnabled: false })
    registry.update({ name: 'local', isEnabled: false })
    registry.setGroupEnabled('team', false)
    registry.setGroupEnabled('default', false)

    expect(registry.removeExternalDir('unknown')).toBe(false)
    expect(registry.removeExternalDir('team')).toBe(true)

    const cfg = JSON.parse(fs.readText('/user/skills/.config.json')!)
    expect(cfg.dirs).toEqual([])
    expect(cfg.disabled).toEqual(['local'])
    expect(cfg.disabledDirs).toEqual(['default'])
  })
})
