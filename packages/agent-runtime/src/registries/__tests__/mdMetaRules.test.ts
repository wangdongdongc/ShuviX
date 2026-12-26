import { describe, expect, it } from 'vitest'
import {
  buildMdMetaNoteView,
  validateMdMetaSetEnabled,
  validateMdMetaSetFill
} from '../../mdMetaRules'
import { validateShuvixMdText } from '../../shuvixMdValidate'

const md = (...lines: string[]): string => lines.join('\n')

const UUID = '0199d3a2-7b3e-7c4d-9a1f-2e5b8c7d6f10'

describe('mdMetaRules & validateShuvixMdText', () => {
  it('REG-MM-01 buildMdMetaNoteView / validateMdMetaSetFill / validateMdMetaSetEnabled / validateShuvixMdText 完整校验规则', () => {
    // ── 1. buildMdMetaNoteView ──
    const builtinExploreMd = md(
      '---',
      'shuvix: agent v1',
      'shuvix-id: agent:builtin:explore',
      'name: explore',
      '---',
      'Explore codebase.'
    )
    const builtinAgentView = buildMdMetaNoteView({
      kind: 'agent',
      builtin: true,
      rawText: builtinExploreMd,
      fillFor: () => ({ 'shuvix-model': 'openai/gpt-5' }),
      isDisabled: () => false
    })
    expect(builtinAgentView).toEqual({
      kind: 'agent',
      objectId: 'agent:builtin:explore',
      idStatus: 'ok',
      fillKeys: ['shuvix-model', 'shuvix-thinking'],
      fill: { 'shuvix-model': 'openai/gpt-5' },
      declared: [],
      warnings: [],
      readOnly: true
    })

    // 已在 md 中声明的键进 declared 且不被无效补缺值告警；未声明键的非法补缺值产出 warnings
    const userAgentMd = md(
      '---',
      'shuvix: agent v1',
      `shuvix-id: ${UUID}`,
      'name: custom',
      'shuvix-model: anthropic/claude-sonnet-4',
      '---',
      'Body'
    )
    const userAgentView = buildMdMetaNoteView({
      kind: 'agent',
      builtin: false,
      rawText: userAgentMd,
      fillFor: () => ({ 'shuvix-model': 'bad', 'shuvix-thinking': 'ultra-bogus' }),
      isDisabled: () => false
    })
    expect(userAgentView.readOnly).toBe(false)
    expect(userAgentView.declared).toEqual(['shuvix-model'])
    expect(userAgentView.warnings).toHaveLength(1)

    // 缺少 id / 坏 id
    const noIdView = buildMdMetaNoteView({
      kind: 'agent',
      builtin: false,
      rawText: md('---', 'shuvix: agent v1', 'name: no-id', '---'),
      fillFor: () => ({ 'shuvix-model': 'openai/gpt-5' }),
      isDisabled: () => false
    })
    expect(noIdView).toMatchObject({ objectId: null, idStatus: 'none', fill: {} })

    const badIdView = buildMdMetaNoteView({
      kind: 'agent',
      builtin: false,
      rawText: md('---', 'shuvix: agent v1', 'shuvix-id: not-a-uuid', 'name: bad-id', '---'),
      fillFor: () => undefined,
      isDisabled: () => false
    })
    expect(badIdView).toMatchObject({ objectId: null, idStatus: 'malformed', fill: {} })

    // 内置 policy / hook 带 enabled 字段；普通用户 policy 不带 enabled
    const builtinPolicyView = buildMdMetaNoteView({
      kind: 'policy',
      builtin: true,
      rawText: md(
        '---',
        'shuvix: policy v1',
        'shuvix-id: policy:builtin:ask-on-command',
        'name: ask-on-command',
        '---'
      ),
      fillFor: () => undefined,
      isDisabled: (id) => id === 'policy:builtin:ask-on-command'
    })
    expect(builtinPolicyView.enabled).toBe(false)
    expect(builtinPolicyView.readOnly).toBe(true)

    const userPolicyView = buildMdMetaNoteView({
      kind: 'policy',
      builtin: false,
      rawText: md('---', 'shuvix: policy v1', `shuvix-id: ${UUID}`, 'name: custom', '---'),
      fillFor: () => undefined,
      isDisabled: () => false
    })
    expect(userPolicyView.enabled).toBeUndefined()

    // ── 2. validateMdMetaSetFill ──
    expect(
      validateMdMetaSetFill({
        kind: 'agent',
        rawText: builtinExploreMd,
        objectId: 'agent:builtin:explore',
        key: 'shuvix-model',
        value: '  openai/gpt-5  '
      })
    ).toEqual({
      ok: true,
      objectId: 'agent:builtin:explore',
      key: 'shuvix-model',
      value: 'openai/gpt-5'
    })
    expect(
      validateMdMetaSetFill({
        kind: 'agent',
        rawText: builtinExploreMd,
        objectId: 'agent:builtin:explore',
        key: 'shuvix-thinking',
        value: '  HIGH  '
      })
    ).toEqual({
      ok: true,
      objectId: 'agent:builtin:explore',
      key: 'shuvix-thinking',
      value: 'high'
    })
    expect(
      validateMdMetaSetFill({
        kind: 'agent',
        rawText: builtinExploreMd,
        objectId: 'agent:builtin:explore',
        key: 'description',
        value: 'nope'
      })
    ).toEqual({ ok: false, result: { success: false, reason: 'key-not-allowed' } })
    expect(
      validateMdMetaSetFill({
        kind: 'policy',
        rawText: md('---', `shuvix-id: ${UUID}`, '---'),
        objectId: UUID,
        key: 'shuvix-model',
        value: 'openai/gpt-5'
      })
    ).toEqual({ ok: false, result: { success: false, reason: 'key-not-allowed' } })
    expect(
      validateMdMetaSetFill({
        kind: 'agent',
        rawText: builtinExploreMd,
        objectId: UUID,
        key: 'shuvix-model',
        value: 'openai/gpt-5'
      })
    ).toEqual({ ok: false, result: { success: false, reason: 'no-object-id' } })
    expect(
      validateMdMetaSetFill({
        kind: 'agent',
        rawText: builtinExploreMd,
        objectId: 'agent:builtin:explore',
        key: 'shuvix-model',
        value: '   '
      })
    ).toMatchObject({ ok: false, result: { success: false, reason: 'invalid-value' } })
    expect(
      validateMdMetaSetFill({
        kind: 'agent',
        rawText: builtinExploreMd,
        objectId: 'agent:builtin:explore',
        key: 'shuvix-thinking',
        value: 'not-a-level'
      })
    ).toMatchObject({ ok: false, result: { success: false, reason: 'invalid-value' } })

    // ── 3. validateMdMetaSetEnabled ──
    expect(
      validateMdMetaSetEnabled({ objectId: 'policy:builtin:ask-on-command', enabled: false })
    ).toEqual({
      ok: true,
      objectId: 'policy:builtin:ask-on-command',
      enabled: false,
      kind: 'policy'
    })
    expect(
      validateMdMetaSetEnabled({ objectId: 'hook:builtin:auto-title', enabled: true })
    ).toEqual({
      ok: true,
      objectId: 'hook:builtin:auto-title',
      enabled: true,
      kind: 'hook'
    })
    expect(
      validateMdMetaSetEnabled({ objectId: 'agent:builtin:explore', enabled: false })
    ).toMatchObject({ ok: false, result: { success: false, reason: 'key-not-allowed' } })
    expect(
      validateMdMetaSetEnabled({ objectId: 'policy:builtin:does-not-exist', enabled: false })
    ).toMatchObject({ ok: false, result: { success: false, reason: 'key-not-allowed' } })
    expect(validateMdMetaSetEnabled({ objectId: UUID, enabled: false })).toMatchObject({
      ok: false,
      result: { success: false, reason: 'key-not-allowed' }
    })
    expect(
      validateMdMetaSetEnabled({ objectId: 'hook:builtin:auto-title', enabled: 'yes' })
    ).toMatchObject({ ok: false, result: { success: false, reason: 'invalid-value' } })

    // ── 4. validateShuvixMdText（agent / policy / hook / bot 的 valid / warn / invalid + unknown） ──
    expect(validateShuvixMdText('agent', md('---', 'shuvix: agent v1', 'name: a1', '---'))).toEqual(
      { status: 'valid', messages: [] }
    )
    const agentWarn = validateShuvixMdText(
      'agent',
      md('---', 'shuvix: agent v1', 'shuvix-id: bad-id', 'name: a1', '---')
    )
    expect(agentWarn.status).toBe('valid')
    expect(agentWarn.messages.length).toBeGreaterThan(0)
    expect(
      validateShuvixMdText(
        'agent',
        md('---', 'shuvix: agent v1', 'name: a1', 'shuvix-tools: [read]', '---')
      ).status
    ).toBe('invalid')

    expect(
      validateShuvixMdText(
        'policy',
        md(
          '---',
          'shuvix: policy v1',
          'name: p1',
          'shuvix-policy-rules:',
          '  - effect: ask',
          '    subject.kind: [agent]',
          '---'
        )
      )
    ).toEqual({ status: 'valid', messages: [] })
    const policyWarn = validateShuvixMdText(
      'policy',
      md(
        '---',
        'shuvix: policy v1',
        'name: p1',
        'shuvix-policy-rules:',
        '  - effect: deny',
        '    subject.kind: [agent]',
        `    match: "object.path != ''"`,
        '---'
      )
    )
    expect(policyWarn.status).toBe('valid')
    expect(policyWarn.messages.length).toBeGreaterThan(0)
    expect(
      validateShuvixMdText('policy', md('---', 'shuvix: policy v1', 'name: p1', '---')).status
    ).toBe('invalid')

    expect(
      validateShuvixMdText(
        'hook',
        md(
          '---',
          'shuvix: hook v1',
          'name: h1',
          'shuvix-hook-agent: titler',
          'shuvix-hook-on:',
          '  - trigger: session.turn-completed',
          '---'
        )
      )
    ).toEqual({ status: 'valid', messages: [] })
    const hookWarn = validateShuvixMdText(
      'hook',
      md(
        '---',
        'shuvix: hook v1',
        'name: h1',
        'shuvix-hook-agent: titler',
        'shuvix-hook-on:',
        '  - trigger: unknown.event',
        '---'
      )
    )
    expect(hookWarn.status).toBe('valid')
    expect(hookWarn.messages.length).toBeGreaterThan(0)
    expect(
      validateShuvixMdText(
        'hook',
        md('---', 'shuvix: hook v1', 'name: h1', 'shuvix-hook-agent: work', '---')
      ).status
    ).toBe('invalid')

    expect(validateShuvixMdText('bot', md('---', 'shuvix: bot v2', 'name: b1', '---'))).toEqual({
      status: 'valid',
      messages: []
    })
    const botWarn = validateShuvixMdText(
      'bot',
      md('---', 'shuvix: bot v1', 'name: b1', 'shuvix-bot-pipeline:', '  workflow: bot-chat', '---')
    )
    expect(botWarn.status).toBe('valid')
    expect(botWarn.messages.length).toBeGreaterThan(0)
    expect(
      validateShuvixMdText('bot', md('---', 'shuvix: agent v1', 'name: b1', '---')).status
    ).toBe('invalid')

    expect(validateShuvixMdText('chart', '---\nshuvix: chart v1\n---\n')).toEqual({
      status: 'unknown',
      messages: []
    })
  })
})
