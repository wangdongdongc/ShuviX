import { describe, expect, it, vi } from 'vitest'
import { createInlineHookMdReader } from '../../hook/builtinHooks/inlineSources'
import { HookRegistryCore, createMemoryRegistryFs } from '../index'

describe('HookRegistryCore', () => {
  it('REG-HK-01 覆盖副本剥除 shuvix-builtin、引擎停用过滤、非法文件隔离、删除恢复与路径安全', () => {
    const fs = createMemoryRegistryFs({
      '/user/hooks/auto-review.md': [
        '---',
        'shuvix: hook v1',
        'name: auto-review',
        'shuvix-hook-agent: titler',
        'on: []',
        '---',
        'Invalid bare on'
      ].join('\n'),
      '/user/secret.md': 'outside'
    })
    const disabledIds = new Set<string>()
    const onChanged = vi.fn()
    const registry = new HookRegistryCore({
      fs,
      getUserDir: () => '/user/hooks',
      getLanguage: () => 'en',
      readBuiltinHookMd: createInlineHookMdReader(),
      builtinMdPath: (f) => `/builtin/hooks/${f}`,
      isDisabledByObjectId: (id) => disabledIds.has(id),
      onChanged
    })

    // 非法 hook 文件进 listInvalid 且不遮蔽同名内置 auto-review
    const invalid = registry.listInvalid()
    expect(invalid).toHaveLength(1)
    expect(invalid[0].fileName).toBe('auto-review.md')
    expect(invalid[0].error).toBeTruthy()
    const autoReviewRow = registry.listForSettings().find((h) => h.name === 'auto-review')
    expect(autoReviewRow?.source).toBe('builtin')
    expect(autoReviewRow?.overridden).toBeUndefined()
    expect(registry.listForEngine().some((e) => e.file.name === 'auto-review')).toBe(true)

    // 创建 auto-title 覆盖副本：剥除 shuvix-builtin，保留内置 id，遮蔽内置项
    const src = registry.getSource('auto-title', 'builtin')
    expect('text' in src).toBe(true)
    if (!('text' in src)) return
    expect(src.text).toContain('shuvix-builtin:')
    expect(src.text).toContain('shuvix-id: hook:builtin:auto-title')

    const created = registry.create(src.text)
    expect(created).toEqual({ success: true, name: 'auto-title' })
    expect(onChanged).toHaveBeenCalledTimes(1)

    const diskText = fs.readText('/user/hooks/auto-title.md')
    expect(diskText).not.toBeNull()
    expect(diskText).not.toContain('shuvix-builtin')
    expect(diskText).toContain('shuvix-id: hook:builtin:auto-title')

    const rows = registry.listForSettings().filter((h) => h.name === 'auto-title')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      name: 'auto-title',
      source: 'user',
      objectId: 'hook:builtin:auto-title',
      disableable: true
    })
    expect(rows[0].overridden).toBeUndefined()
    expect(rows[1]).toMatchObject({
      name: 'auto-title',
      source: 'builtin',
      overridden: true,
      overriddenBy: 'auto-title.md',
      disableable: true
    })
    expect(registry.listForEngine().find((e) => e.file.name === 'auto-title')?.source).toBe('user')

    // 停用后：listForSettings 标 disabled: true，listForEngine 排除该项
    disabledIds.add('hook:builtin:auto-title')
    const disabledRows = registry.listForSettings().filter((h) => h.name === 'auto-title')
    expect(disabledRows[0].disabled).toBe(true)
    expect(disabledRows[1].disabled).toBe(true)
    expect(registry.listForEngine().some((e) => e.file.name === 'auto-title')).toBe(false)
    expect(registry.listForEngine().some((e) => e.file.name === 'auto-review')).toBe(true)

    // delete 删除覆盖副本后恢复内置生效（停用态解除后进引擎）
    disabledIds.delete('hook:builtin:auto-title')
    expect(registry.delete('auto-title')).toEqual({ success: true })
    const restored = registry.listForSettings().filter((h) => h.name === 'auto-title')
    expect(restored).toHaveLength(1)
    expect(restored[0].source).toBe('builtin')
    expect(restored[0].overridden).toBeUndefined()
    expect(registry.listForEngine().find((e) => e.file.name === 'auto-title')?.source).toBe(
      'builtin'
    )

    // deleteByFile 拒绝路径穿越并能清理非法文件
    for (const badName of [
      '../secret.md',
      'a/b.md',
      'a\\b.md',
      '.hidden.md',
      'bad.txt',
      'missing.md'
    ]) {
      expect(registry.deleteByFile(badName).success, badName).toBe(false)
    }
    expect(fs.exists('/user/secret.md')).toBe(true)

    expect(registry.deleteByFile('auto-review.md')).toEqual({ success: true })
    expect(registry.listInvalid()).toEqual([])
  })
})
