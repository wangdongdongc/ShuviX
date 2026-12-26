import { describe, expect, it, vi } from 'vitest'
import { createInlinePolicyMdReader } from '../../security/builtinPolicies/inlineSources'
import { parsePolicyDefinitionFile } from '../../security/policyFile'
import { PolicyRegistryCore, createMemoryRegistryFs } from '../index'

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function customPolicyMd(name: string, description: string): string {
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
    'Rationale.'
  ].join('\n')
}

describe('PolicyRegistryCore', () => {
  it('REG-PO-01 覆盖副本剥除 shuvix-builtin、保留内置 id 与停用联动，全新策略盖 UUIDv7 且不带 disableable', () => {
    const fs = createMemoryRegistryFs()
    const disabledIds = new Set<string>()
    const onChanged = vi.fn()
    const registry = new PolicyRegistryCore({
      fs,
      getUserDir: () => '/user/policies',
      getLanguage: () => 'en',
      readBuiltinPolicyMd: createInlinePolicyMdReader(),
      builtinMdPath: (f) => `/builtin/policies/${f}`,
      isDisabledByObjectId: (id) => disabledIds.has(id),
      onChanged
    })

    const src = registry.getSource('ask-on-command', 'builtin')
    expect('text' in src).toBe(true)
    if (!('text' in src)) return
    expect(src.text).toContain('shuvix-builtin:')
    expect(src.text).toContain('shuvix-id: policy:builtin:ask-on-command')

    const created = registry.createPolicy(src.text)
    expect(created).toEqual({ success: true, name: 'ask-on-command' })
    expect(onChanged).toHaveBeenCalledTimes(1)

    const diskText = fs.readText('/user/policies/ask-on-command.md')
    expect(diskText).not.toBeNull()
    expect(diskText).not.toContain('shuvix-builtin')
    expect(diskText).toContain('shuvix-id: policy:builtin:ask-on-command')

    // 未停用时两者均带 disableable: true 且不带 disabled
    const enabledRows = registry.listForSettings().filter((p) => p.name === 'ask-on-command')
    expect(enabledRows).toHaveLength(2)
    expect(enabledRows[0]).toMatchObject({
      source: 'user',
      disableable: true
    })
    expect(enabledRows[0].disabled).toBeUndefined()
    expect(enabledRows[1]).toMatchObject({
      source: 'builtin',
      overridden: true,
      overriddenBy: 'ask-on-command.md',
      disableable: true
    })
    expect(enabledRows[1].disabled).toBeUndefined()

    // 停用后覆盖副本与被遮蔽内置项均标 disabled: true
    disabledIds.add('policy:builtin:ask-on-command')
    const disabledRows = registry.listForSettings().filter((p) => p.name === 'ask-on-command')
    expect(disabledRows).toHaveLength(2)
    expect(disabledRows[0].disableable).toBe(true)
    expect(disabledRows[0].disabled).toBe(true)
    expect(disabledRows[1].disableable).toBe(true)
    expect(disabledRows[1].disabled).toBe(true)

    // 全新用户策略盖 UUIDv7 且不带 disableable
    const customRes = registry.createPolicy(customPolicyMd('my-guard', 'Guard rule'))
    expect(customRes).toEqual({ success: true, name: 'my-guard' })
    const customText = fs.readText('/user/policies/my-guard.md')
    expect(parsePolicyDefinitionFile(customText!, 'my-guard')?.objectId).toMatch(UUID_V7_RE)
    const customItem = registry.listForSettings().find((p) => p.name === 'my-guard')
    expect(customItem?.source).toBe('user')
    expect(customItem?.disableable).toBeUndefined()
  })

  it('REG-PO-02 缓存节流、invalidate() 与外部改动探测（含等长内容修改）以及写删操作同步标脏', () => {
    const fs = createMemoryRegistryFs({
      '/user/policies/custom.md': customPolicyMd('custom', 'desc-aaaa')
    })
    let now = 10_000
    const onChanged = vi.fn()
    const registry = new PolicyRegistryCore({
      fs,
      getUserDir: () => '/user/policies',
      getLanguage: () => 'en',
      readBuiltinPolicyMd: createInlinePolicyMdReader(),
      onChanged
    })
    registry.configureCache({ checkIntervalMs: 1000, now: () => now })

    // 首次读取建缓存
    expect(registry.getUserPolicies().map((p) => p.description)).toEqual(['desc-aaaa'])
    expect(onChanged).not.toHaveBeenCalled()

    // 外部改动，但在 checkIntervalMs 内命中缓存
    fs.files.set('/user/policies/custom.md', customPolicyMd('custom', 'desc-bbbb'))
    now += 500
    expect(registry.getUserPolicies().map((p) => p.description)).toEqual(['desc-aaaa'])
    expect(onChanged).not.toHaveBeenCalled()

    // invalidate() 后立即重扫
    registry.invalidate()
    expect(registry.getUserPolicies().map((p) => p.description)).toEqual(['desc-bbbb'])

    // 等长内容修改（'desc-bbbb' -> 'desc-cccc'）：未超间隔命中缓存，超间隔重扫并触发 onChanged
    fs.files.set('/user/policies/custom.md', customPolicyMd('custom', 'desc-cccc'))
    now += 400
    expect(registry.getUserPolicies().map((p) => p.description)).toEqual(['desc-bbbb'])
    expect(onChanged).not.toHaveBeenCalled()

    now += 700
    expect(registry.getUserPolicies().map((p) => p.description)).toEqual(['desc-cccc'])
    expect(onChanged).toHaveBeenCalledTimes(1)

    // createPolicy / deletePolicy / deleteByFile 同步标脏并触发 onChanged（无需推进时钟）
    expect(registry.createPolicy(customPolicyMd('second', 'second-desc')).success).toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(registry.getUserPolicies().map((p) => p.name)).toEqual(['custom', 'second'])

    expect(registry.deletePolicy('second').success).toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(3)
    expect(registry.getUserPolicies().map((p) => p.name)).toEqual(['custom'])

    expect(registry.deleteByFile('custom.md').success).toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(4)
    expect(registry.getUserPolicies()).toEqual([])
  })
})
