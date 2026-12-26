import { describe, expect, it, vi } from 'vitest'
import { createInlineMdReader } from '../../subagent/builtinAgents/inlineSources'
import { parseAgentDefinitionFile } from '../../agentProfile/definitionFile'
import { AgentRegistryCore, createMemoryRegistryFs } from '../index'

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function makeAgentMd(lines: string[], body = 'You are a helpful specialist.'): string {
  return ['---', ...lines, '---', '', body].join('\n')
}

describe('AgentRegistryCore', () => {
  it('REG-AG-01 Agent 覆盖副本不烤入 DB 补缺值，保留内置 shuvix-id 并遮蔽内置项', () => {
    const fs = createMemoryRegistryFs()
    const onChanged = vi.fn()
    const registry = new AgentRegistryCore({
      fs,
      getUserDir: () => '/user/agents',
      getLanguage: () => 'en',
      readBuiltinMd: createInlineMdReader(),
      builtinMdPath: (f) => `/builtin/agents/${f}`,
      getMetaFill: () => (objectId) =>
        objectId === 'agent:builtin:explore' ? { 'shuvix-model': 'openai/gpt-5' } : undefined,
      onChanged
    })

    const beforeExplore = registry.listForSettings().find((a) => a.name === 'explore')
    expect(beforeExplore).toMatchObject({
      name: 'explore',
      source: 'builtin',
      model: 'openai/gpt-5'
    })
    expect(beforeExplore?.overridden).toBeUndefined()

    // getSource('explore', 'builtin') 不应包含补缺值 shuvix-model
    const source = registry.getSource('explore', 'builtin')
    expect('text' in source).toBe(true)
    if (!('text' in source)) return
    expect(source.text).not.toContain('shuvix-model')
    expect(source.text).not.toContain('openai/gpt-5')
    expect(source.text).toContain('shuvix-id: agent:builtin:explore')
    expect(parseAgentDefinitionFile(source.text, 'explore')).not.toBeNull()

    // 创建覆盖副本后：同时出现用户生效项与被遮蔽内置项，且用户文件保留内置 objectId
    const created = registry.createAgentSource(source.text)
    expect(created).toEqual({ success: true, name: 'explore' })
    expect(onChanged).toHaveBeenCalledTimes(1)

    const userRaw = fs.readText('/user/agents/explore.md')
    expect(userRaw).toContain('shuvix-id: agent:builtin:explore')
    expect(userRaw).not.toContain('shuvix-model')

    const rows = registry.listForSettings().filter((a) => a.name === 'explore')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      name: 'explore',
      source: 'user',
      model: 'openai/gpt-5',
      objectId: 'agent:builtin:explore'
    })
    expect(rows[0].overridden).toBeUndefined()
    expect(rows[1]).toMatchObject({
      name: 'explore',
      source: 'builtin',
      overridden: true,
      overriddenBy: 'explore.md'
    })
  })

  it('REG-AG-02 Agent 新建盖 UUIDv7、非法/重名拒绝、文件名碰撞派生与删除恢复内置', () => {
    const fs = createMemoryRegistryFs({
      '/user/agents/foo.md': makeAgentMd([
        'shuvix: agent v1',
        'name: other',
        'description: Occupies foo.md'
      ])
    })
    const onChanged = vi.fn()
    const registry = new AgentRegistryCore({
      fs,
      getUserDir: () => '/user/agents',
      getLanguage: () => 'en',
      readBuiltinMd: createInlineMdReader(),
      onChanged
    })

    // 全新无 shuvix-id 原文自动写入合法 UUIDv7
    const freshMd = makeAgentMd([
      'shuvix: agent v1',
      'name: custom-helper',
      'description: Custom helper'
    ])
    const created = registry.createAgentSource(freshMd)
    expect(created).toEqual({ success: true, name: 'custom-helper' })
    const written = fs.readText('/user/agents/custom-helper.md')
    expect(written).not.toBeNull()
    const parsed = parseAgentDefinitionFile(written!, 'custom-helper')
    expect(parsed?.objectId).toMatch(UUID_V7_RE)

    // 非法原文拒绝落盘并返回解析原因
    const bad = registry.createAgentSource('plain text without frontmatter')
    expect(bad.success).toBe(false)
    expect(bad.error).toContain('no YAML frontmatter block')
    expect(fs.listFiles('/user/agents')).toEqual(['custom-helper.md', 'foo.md'])

    // 重名用户项拒绝覆盖
    const dup = registry.createAgentSource(freshMd)
    expect(dup.success).toBe(false)
    expect(dup.error).toContain('already exists')

    // 同名文件名已被 other 占用（foo.md）→ 自动派生 foo-1.md
    const collided = registry.createAgentSource(
      makeAgentMd(['shuvix: agent v1', 'name: foo', 'description: Foo agent'])
    )
    expect(collided).toEqual({ success: true, name: 'foo' })
    expect(fs.exists('/user/agents/foo-1.md')).toBe(true)
    expect(fs.readText('/user/agents/foo.md')).toContain('name: other')

    // 创建内置 explore 的覆盖副本，再 deleteAgent 后恢复内置生效
    const exploreSrc = registry.getSource('explore', 'builtin')
    expect('text' in exploreSrc).toBe(true)
    if (!('text' in exploreSrc)) return
    expect(registry.createAgentSource(exploreSrc.text).success).toBe(true)
    expect(
      registry.listForSettings().find((a) => a.name === 'explore' && a.source === 'builtin')
        ?.overridden
    ).toBe(true)

    expect(registry.deleteAgent('explore')).toEqual({ success: true })
    const restoredRows = registry.listForSettings().filter((a) => a.name === 'explore')
    expect(restoredRows).toHaveLength(1)
    expect(restoredRows[0].source).toBe('builtin')
    expect(restoredRows[0].overridden).toBeUndefined()
  })

  it('REG-AG-03 非法文件进入 listInvalid 不遮蔽内置；deleteByFile 支持清理非法/被遮蔽文件并拒绝路径穿越', () => {
    const fs = createMemoryRegistryFs({
      '/user/agents/explore.md': '---\nshuvix: agent v1\nname: explore\nshuvix-tools: [bad]\n---\n',
      '/user/agents/dup-a.md': makeAgentMd(['shuvix: agent v1', 'name: dup', 'description: A']),
      '/user/agents/dup-b.md': makeAgentMd(['shuvix: agent v1', 'name: dup', 'description: B']),
      '/user/secret.md': 'outside'
    })
    const registry = new AgentRegistryCore({
      fs,
      getUserDir: () => '/user/agents',
      getLanguage: () => 'en',
      readBuiltinMd: createInlineMdReader()
    })

    // 坏 frontmatter 文件进入 listInvalid，不遮蔽同名内置 explore
    const invalid = registry.listInvalid()
    expect(invalid).toHaveLength(1)
    expect(invalid[0].fileName).toBe('explore.md')
    expect(invalid[0].error).toBeTruthy()
    const builtinExplore = registry.listForSettings().find((a) => a.name === 'explore')
    expect(builtinExplore?.source).toBe('builtin')
    expect(builtinExplore?.overridden).toBeUndefined()

    // 被遮蔽的同名用户文件
    const shadowedDup = registry
      .listForSettings()
      .find((a) => a.name === 'dup' && a.overridden === true)
    expect(shadowedDup).toBeDefined()
    const shadowedFileName = fs.basename(shadowedDup!.basePath)

    // deleteByFile 拒绝路径穿越、隐藏文件、非 .md 与不存在文件
    for (const badName of [
      '../secret.md',
      'a/b.md',
      'a\\b.md',
      '.hidden.md',
      'notes.txt',
      'missing.md'
    ]) {
      expect(registry.deleteByFile(badName).success, badName).toBe(false)
    }
    expect(fs.exists('/user/secret.md')).toBe(true)

    // deleteByFile 可删非法文件与被遮蔽同名用户文件
    expect(registry.deleteByFile('explore.md')).toEqual({ success: true })
    expect(registry.listInvalid()).toEqual([])

    expect(registry.deleteByFile(shadowedFileName)).toEqual({ success: true })
    const remainingDup = registry.listForSettings().filter((a) => a.name === 'dup')
    expect(remainingDup).toHaveLength(1)
    expect(remainingDup[0].overridden).toBeUndefined()
  })
})
