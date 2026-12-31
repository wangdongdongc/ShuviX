import { describe, it, expect, vi, afterEach } from 'vitest'
import { resourceAclView } from '@shuvix/chat-protocol/sessionAcl'
import type {
  AskInputRequest,
  InputRequest,
  InputResponse
} from '@shuvix/chat-protocol/types/inputRequest'
import { evaluateMatch } from '../celMatch'
import { buildBuiltinPolicies } from '../builtinPolicies'
import { createInlinePolicyMdReader } from '../builtinPolicies/inlineSources'
import { parsePolicyDefinitionFile } from '../policyFile'
import { assembleRules } from '../assemble'
import { evaluate } from '../evaluate'
import { createSecurityContext } from '../context'
import { clearSessionDecisions, getSessionDecisions } from '../decisionLog'
import type {
  PolicyRuleSpec,
  PolicyVarValue,
  ResourceObjectInput,
  SecurityHostProvider,
  SecurityRequest,
  UserPolicyFile
} from '../types'

const INLINE_POLICY_MD = createInlinePolicyMdReader()
const SID = 'resource-security-test-session'

const withoutPrompt = (rule: PolicyRuleSpec): PolicyRuleSpec => {
  const { prompt: _prompt, ...rest } = rule
  return rest
}

function makeMatchContext(
  uri: string,
  prefixes: PolicyVarValue | unknown
): Record<string, unknown> {
  return {
    subject: { kind: 'agent', agentKind: 'root', profile: '', sessionId: SID, depth: 0 },
    action: 'read',
    tool: { name: 'read', operation: '', restored: [] },
    object: { type: 'resource', uri },
    env: { host: 'desktop', platform: 'darwin' },
    vars: { prefixes: prefixes as PolicyVarValue }
  }
}

function makeResourceRequest(
  action: 'read' | 'write',
  overrides: {
    subjectKind?: 'agent' | 'user'
    uri?: string
    kind?: string
    target?: string
    relPath?: string
    readonly?: boolean
    owned?: boolean
    enabled?: boolean
  } = {}
): SecurityRequest {
  const {
    subjectKind = 'agent',
    uri = 'shuvix://knowledge/team/doc.md',
    kind = 'knowledge',
    target = 'team',
    relPath = 'doc.md',
    readonly = false,
    owned = false,
    enabled = false
  } = overrides
  return {
    subject:
      subjectKind === 'user'
        ? { kind: 'user', sessionId: SID }
        : { kind: 'agent', sessionId: SID, agentKind: 'root' },
    action,
    object: {
      type: 'resource',
      uri,
      kind,
      target,
      relPath,
      readonly,
      owned,
      enabled
    },
    environment: { host: 'desktop' }
  }
}

function makeResourceInput(overrides: Partial<ResourceObjectInput> = {}): ResourceObjectInput {
  return {
    uri: 'shuvix://knowledge/team/doc.md',
    kind: 'knowledge',
    target: 'team',
    relPath: 'doc.md',
    readonly: false,
    owned: false,
    enabled: false,
    ...overrides
  }
}

describe('resourceSecurity', () => {
  afterEach(() => {
    clearSessionDecisions(SID)
  })

  describe('S-01: CEL inResource(uri, prefixes)', () => {
    it('列表与单字符串：精确匹配、段边界子路径与前缀粘连', () => {
      const expr = 'inResource(object.uri, vars.prefixes)'

      // 列表精确与子路径
      expect(
        evaluateMatch(
          expr,
          makeMatchContext('shuvix://knowledge/project', ['shuvix://knowledge/project']),
          '/'
        )
      ).toBe(true)
      expect(
        evaluateMatch(
          expr,
          makeMatchContext('shuvix://knowledge/project/a/b.md', [
            'shuvix://artifact',
            'shuvix://knowledge/project'
          ]),
          '/'
        )
      ).toBe(true)

      // 单字符串
      expect(
        evaluateMatch(
          expr,
          makeMatchContext('shuvix://knowledge/project/a.md', 'shuvix://knowledge/project'),
          '/'
        )
      ).toBe(true)

      // 前缀粘连不命中
      expect(
        evaluateMatch(
          expr,
          makeMatchContext('shuvix://knowledge/project2/a.md', ['shuvix://knowledge/project']),
          '/'
        )
      ).toBe(false)
    })

    it('空列表、含 null / 非字符串元素、非 shuvix:// 字符串安全返回 false', () => {
      const expr = 'inResource(object.uri, vars.prefixes)'

      expect(
        evaluateMatch(expr, makeMatchContext('shuvix://knowledge/project/a.md', []), '/')
      ).toBe(false)
      expect(
        evaluateMatch(
          expr,
          makeMatchContext('shuvix://knowledge/project/a.md', [null, 123, true, '']),
          '/'
        )
      ).toBe(false)
      expect(
        evaluateMatch(expr, makeMatchContext('shuvix://knowledge/project/a.md', null), '/')
      ).toBe(false)
      expect(
        evaluateMatch(
          expr,
          makeMatchContext('/Users/alice/project/a.md', ['/Users/alice/project']),
          '/'
        )
      ).toBe(false)
      expect(
        evaluateMatch(expr, makeMatchContext('https://example.com/a', ['https://example.com']), '/')
      ).toBe(false)
    })
  })

  describe('S-02: ask-on-resource-access 三语（en/zh/ja）一致性', () => {
    it('parsePolicyDefinitionFile 与 buildBuiltinPolicies 校验三语结构一致且人读字段非空', () => {
      const rawEn = INLINE_POLICY_MD('ask-on-resource-access.md')
      const rawZh = INLINE_POLICY_MD('ask-on-resource-access.zh.md')
      const rawJa = INLINE_POLICY_MD('ask-on-resource-access.ja.md')
      expect(rawEn).toBeTruthy()
      expect(rawZh).toBeTruthy()
      expect(rawJa).toBeTruthy()

      const parsedEn = parsePolicyDefinitionFile(rawEn!, 'ask-on-resource-access')!
      const parsedZh = parsePolicyDefinitionFile(rawZh!, 'ask-on-resource-access')!
      const parsedJa = parsePolicyDefinitionFile(rawJa!, 'ask-on-resource-access')!

      for (const parsed of [parsedEn, parsedZh, parsedJa]) {
        expect(parsed).not.toBeNull()
        expect(parsed.name).toBe('ask-on-resource-access')
        expect(parsed.objectId).toBe('policy:builtin:ask-on-resource-access')
        expect(parsed.scope).toEqual(parsedEn.scope)
        expect(parsed.rules).toHaveLength(2)
        expect(parsed.rules.map(withoutPrompt)).toEqual(parsedEn.rules.map(withoutPrompt))
        expect(parsed.displayName).toBeTruthy()
        expect(parsed.description).toBeTruthy()
        expect(parsed.body).toBeTruthy()
        for (const rule of parsed.rules) {
          expect(rule.prompt?.trim()).toBeTruthy()
        }
      }

      // buildBuiltinPolicies 按语言加载人读面
      const builtEn = buildBuiltinPolicies({ language: 'en', readMd: INLINE_POLICY_MD }).find(
        (p) => p.name === 'ask-on-resource-access'
      )!
      const builtZh = buildBuiltinPolicies({ language: 'zh', readMd: INLINE_POLICY_MD }).find(
        (p) => p.name === 'ask-on-resource-access'
      )!
      const builtJa = buildBuiltinPolicies({ language: 'ja', readMd: INLINE_POLICY_MD }).find(
        (p) => p.name === 'ask-on-resource-access'
      )!

      expect(builtZh.displayName).not.toBe(builtEn.displayName)
      expect(builtJa.displayName).not.toBe(builtEn.displayName)
      expect(builtZh.rules[0].prompt).not.toBe(builtEn.rules[0].prompt)
      expect(builtJa.rules[0].prompt).not.toBe(builtEn.rules[0].prompt)
    })
  })

  describe('S-03: ask-on-resource-access 读策略判定矩阵', () => {
    const evaluateRead = (
      overrides: Parameters<typeof makeResourceRequest>[1],
      vars: Record<string, PolicyVarValue> = {}
    ): ReturnType<typeof evaluate> => {
      const provider: SecurityHostProvider = {
        host: 'desktop',
        pathSep: '/',
        getVars: () => vars,
        readBuiltinPolicyMd: INLINE_POLICY_MD
      }
      const rules = assembleRules(provider)
      return evaluate(rules, makeResourceRequest('read', overrides), { vars })
    }

    it('owned: true → allow', () => {
      expect(evaluateRead({ owned: true }).effect).toBe('allow')
    })

    it('enabled: true → allow', () => {
      expect(evaluateRead({ enabled: true }).effect).toBe('allow')
    })

    it('命中 vars.aclResourceRead → allow', () => {
      expect(
        evaluateRead(
          { uri: 'shuvix://knowledge/project/guide.md' },
          { aclResourceRead: ['shuvix://knowledge/project'] }
        ).effect
      ).toBe('allow')
    })

    it('三者皆假（含 project2 前缀粘连）→ ask', () => {
      expect(evaluateRead({ uri: 'shuvix://knowledge/team/secret.md' }).effect).toBe('ask')
      expect(
        evaluateRead(
          { uri: 'shuvix://knowledge/project2/guide.md' },
          { aclResourceRead: ['shuvix://knowledge/project'] }
        ).effect
      ).toBe('ask')
    })

    it('subject.kind === "user" → allow', () => {
      expect(
        evaluateRead({
          subjectKind: 'user',
          uri: 'shuvix://knowledge/private/doc.md',
          owned: false,
          enabled: false
        }).effect
      ).toBe('allow')
    })

    it('TR-SEC-02: tool-result 三语策略一致：本会话 owned=true → allow；跨会话 → ask；aclResourceRead 授权后 → allow 且不放行前缀粘连', () => {
      for (const language of ['en', 'zh', 'ja'] as const) {
        const evalWithLang = (
          overrides: Parameters<typeof makeResourceRequest>[1],
          vars: Record<string, PolicyVarValue> = {}
        ): ReturnType<typeof evaluate> => {
          const provider: SecurityHostProvider = {
            host: 'desktop',
            pathSep: '/',
            getLanguage: () => language,
            getVars: () => vars,
            readBuiltinPolicyMd: INLINE_POLICY_MD
          }
          const rules = assembleRules(provider)
          return evaluate(rules, makeResourceRequest('read', overrides), { vars })
        }

        // 本会话 tool-result 读 (owned: true) → allow
        expect(
          evalWithLang({
            kind: 'tool-result',
            uri: `shuvix://tool-result/${SID}/a.log`,
            target: SID,
            relPath: 'a.log',
            readonly: true,
            owned: true,
            enabled: true
          }).effect
        ).toBe('allow')

        // 跨会话读 (owned: false, enabled: false) → ask
        expect(
          evalWithLang({
            kind: 'tool-result',
            uri: 'shuvix://tool-result/other-sess/a.log',
            target: 'other-sess',
            relPath: 'a.log',
            readonly: true,
            owned: false,
            enabled: false
          }).effect
        ).toBe('ask')

        // 跨会话在 vars.aclResourceRead 授权 shuvix://tool-result/other-sess 后 → allow
        expect(
          evalWithLang(
            {
              kind: 'tool-result',
              uri: 'shuvix://tool-result/other-sess/a.log',
              target: 'other-sess',
              relPath: 'a.log',
              readonly: true,
              owned: false,
              enabled: false
            },
            { aclResourceRead: ['shuvix://tool-result/other-sess'] }
          ).effect
        ).toBe('allow')

        // 前缀粘连 <otherSid>2 不放行 → ask
        expect(
          evalWithLang(
            {
              kind: 'tool-result',
              uri: 'shuvix://tool-result/other-sess2/a.log',
              target: 'other-sess2',
              relPath: 'a.log',
              readonly: true,
              owned: false,
              enabled: false
            },
            { aclResourceRead: ['shuvix://tool-result/other-sess'] }
          ).effect
        ).toBe('ask')
      }
    })
  })

  describe('S-04: ask-on-resource-access 写策略判定矩阵', () => {
    const evaluateWrite = (
      overrides: Parameters<typeof makeResourceRequest>[1],
      vars: Record<string, PolicyVarValue> = {}
    ): ReturnType<typeof evaluate> => {
      const provider: SecurityHostProvider = {
        host: 'desktop',
        pathSep: '/',
        getVars: () => vars,
        readBuiltinPolicyMd: INLINE_POLICY_MD
      }
      const rules = assembleRules(provider)
      return evaluate(rules, makeResourceRequest('write', overrides), { vars })
    }

    it('命中 vars.aclResourceWrite → allow', () => {
      expect(
        evaluateWrite(
          { uri: 'shuvix://knowledge/project/notes.md' },
          { aclResourceWrite: ['shuvix://knowledge/project'] }
        ).effect
      ).toBe('allow')
    })

    it('不在 aclResourceWrite 中（即使 owned && enabled 或仅在 aclResourceRead 中）→ ask', () => {
      expect(
        evaluateWrite(
          {
            uri: 'shuvix://knowledge/project/notes.md',
            owned: true,
            enabled: true
          },
          { aclResourceRead: ['shuvix://knowledge/project'] }
        ).effect
      ).toBe('ask')

      expect(
        evaluateWrite(
          {
            uri: 'shuvix://knowledge/project2/notes.md',
            owned: true,
            enabled: true
          },
          { aclResourceWrite: ['shuvix://knowledge/project'] }
        ).effect
      ).toBe('ask')
    })
  })

  describe('S-05: enforceResource 展示名、询问卡与决策日志无物理路径泄露', () => {
    it('决策日志 objectKind === "resource" 且 objectSummary === uri；拒绝文案优先 displayLabel 缺省回退 uri 且无物理路径', async () => {
      const capturedRequests: AskInputRequest[] = []
      const requestUserInput = vi.fn(async (req: InputRequest): Promise<InputResponse> => {
        capturedRequests.push(req as AskInputRequest)
        return { kind: 'ask', allowed: false }
      })

      const provider: SecurityHostProvider = {
        host: 'desktop',
        pathSep: '/',
        getVars: () => ({}),
        readBuiltinPolicyMd: INLINE_POLICY_MD,
        requestUserInput
      }
      const ctx = createSecurityContext(
        { kind: 'agent', sessionId: SID, agentKind: 'root' },
        { host: 'desktop' },
        provider
      )

      // 1. 指定 displayLabel
      const uri1 = 'shuvix://knowledge/team/secret.md'
      await expect(
        ctx.enforceResource('read', makeResourceInput({ uri: uri1, displayLabel: 'Team Secret' }), {
          toolCallId: 'tc-s05-1',
          toolName: 'read'
        })
      ).rejects.toThrow('User denied access to Team Secret')

      // 2. 缺省 displayLabel 回退 uri
      const uri2 = 'shuvix://knowledge/team/plain.md'
      await expect(
        ctx.enforceResource('read', makeResourceInput({ uri: uri2 }), {
          toolCallId: 'tc-s05-2',
          toolName: 'read'
        })
      ).rejects.toThrow(`User denied access to ${uri2}`)

      // 决策日志校验（按最新在前返回）
      const logs = getSessionDecisions(SID)
      expect(logs).toHaveLength(2)
      expect(logs[0].objectKind).toBe('resource')
      expect(logs[0].objectSummary).toBe(uri2)
      expect(logs[1].objectKind).toBe('resource')
      expect(logs[1].objectSummary).toBe(uri1)
      for (const req of capturedRequests) {
        expect(JSON.stringify(req)).not.toMatch(/\/Users\/|\.shuvix/)
      }
    })

    it('询问卡 command 优先 displayLabel，缺省回退 uri', async () => {
      const capturedRequests: AskInputRequest[] = []
      const requestUserInput = vi.fn(async (req: InputRequest): Promise<InputResponse> => {
        capturedRequests.push(req as AskInputRequest)
        return { kind: 'ask', allowed: false }
      })

      const provider: SecurityHostProvider = {
        host: 'desktop',
        pathSep: '/',
        getVars: () => ({}),
        readBuiltinPolicyMd: INLINE_POLICY_MD,
        requestUserInput
      }
      const ctx = createSecurityContext(
        { kind: 'agent', sessionId: SID, agentKind: 'root' },
        { host: 'desktop' },
        provider
      )

      const uri1 = 'shuvix://knowledge/team/secret.md'
      await expect(
        ctx.enforceResource('read', makeResourceInput({ uri: uri1, displayLabel: 'Team Secret' }), {
          toolCallId: 'tc-s05-3',
          toolName: 'read'
        })
      ).rejects.toThrow()
      expect(capturedRequests[0].command).toBe('Team Secret')

      const uri2 = 'shuvix://knowledge/team/plain.md'
      await expect(
        ctx.enforceResource('read', makeResourceInput({ uri: uri2 }), {
          toolCallId: 'tc-s05-4',
          toolName: 'read'
        })
      ).rejects.toThrow()
      expect(capturedRequests[1].command).toBe(uri2)
    })
  })

  describe('S-06: enforceResource fail-closed、用户策略 deny 与 onOther 强制 throw', () => {
    it('无 requestUserInput 时 fail-closed 拒绝', async () => {
      const provider: SecurityHostProvider = {
        host: 'desktop',
        pathSep: '/',
        getVars: () => ({}),
        readBuiltinPolicyMd: INLINE_POLICY_MD
      }
      const ctx = createSecurityContext(
        { kind: 'agent', sessionId: SID, agentKind: 'root' },
        { host: 'desktop' },
        provider
      )

      await expect(
        ctx.enforceResource('read', makeResourceInput(), {
          toolCallId: 'tc-s06-1',
          toolName: 'read'
        })
      ).rejects.toThrow()
    })

    it('用户策略 deny 直接拒绝且不弹询问卡', async () => {
      const requestUserInput = vi.fn(
        async (): Promise<InputResponse> => ({ kind: 'ask', allowed: true })
      )
      const denyPolicy: UserPolicyFile = {
        name: 'deny-team-knowledge',
        displayName: 'Deny team knowledge',
        description: 'Block reading team knowledge',
        body: '',
        scope: { 'subject.kind': ['agent'], 'object.type': ['resource'] },
        rules: [
          {
            effect: 'deny',
            conditions: { action: ['read'] },
            match: "inResource(object.uri, ['shuvix://knowledge/team'])",
            prompt: 'Team knowledge is blocked by policy.'
          }
        ]
      }
      const provider: SecurityHostProvider = {
        host: 'desktop',
        pathSep: '/',
        getVars: () => ({}),
        readBuiltinPolicyMd: INLINE_POLICY_MD,
        getUserPolicies: () => [denyPolicy],
        requestUserInput
      }
      const ctx = createSecurityContext(
        { kind: 'agent', sessionId: SID, agentKind: 'root' },
        { host: 'desktop' },
        provider
      )

      await expect(
        ctx.enforceResource(
          'read',
          makeResourceInput({ uri: 'shuvix://knowledge/team/doc.md', owned: true }),
          { toolCallId: 'tc-s06-2', toolName: 'read' }
        )
      ).rejects.toThrow(/Team knowledge is blocked by policy/)
      expect(requestUserInput).not.toHaveBeenCalled()
    })

    it('用户回答 other 时 enforceResource 强制按 onOther: throw 抛错（即使调用方传入其他值）', async () => {
      const requestUserInput = vi.fn(
        async (): Promise<InputResponse> => ({
          kind: 'other',
          text: 'use another resource instead'
        })
      )
      const provider: SecurityHostProvider = {
        host: 'desktop',
        pathSep: '/',
        getVars: () => ({}),
        readBuiltinPolicyMd: INLINE_POLICY_MD,
        requestUserInput
      }
      const ctx = createSecurityContext(
        { kind: 'agent', sessionId: SID, agentKind: 'root' },
        { host: 'desktop' },
        provider
      )

      await expect(
        ctx.enforceResource('read', makeResourceInput(), {
          toolCallId: 'tc-s06-3',
          toolName: 'read',
          onOther: 'return'
        })
      ).rejects.toThrow(/use another resource instead/)
    })
  })
})

describe('widget 源码资源 ACL 策略矩阵（aclResourceRead / aclResourceWrite）', () => {
  const evaluateWithLang = (
    language: 'en' | 'zh' | 'ja',
    action: 'read' | 'write',
    overrides: Parameters<typeof makeResourceRequest>[1],
    vars: Record<string, PolicyVarValue>
  ): ReturnType<typeof evaluate> => {
    const provider: SecurityHostProvider = {
      host: 'desktop',
      pathSep: '/',
      getLanguage: () => language,
      getVars: () => vars,
      readBuiltinPolicyMd: INLINE_POLICY_MD
    }
    return evaluate(assembleRules(provider), makeResourceRequest(action, overrides), { vars })
  }

  it('WSEC-01 resourceAclView 产出的 write 前缀同时放行 widget 根与子路径的读和写（三语一致）', () => {
    const aclRows = [
      {
        kind: 'resource' as const,
        source: 'widgetDir' as const,
        sourceKey: 'my-w',
        target: 'shuvix://widget/my-w',
        access: 'write' as const
      }
    ]
    const view = resourceAclView(aclRows)
    const vars: Record<string, PolicyVarValue> = {
      aclResourceRead: view.read,
      aclResourceWrite: view.write
    }

    for (const language of ['en', 'zh', 'ja'] as const) {
      for (const [uri, relPath] of [
        ['shuvix://widget/my-w', ''],
        ['shuvix://widget/my-w/src/a.ts', 'src/a.ts']
      ] as const) {
        const base = {
          uri,
          kind: 'widget',
          target: 'my-w',
          relPath,
          readonly: false,
          owned: false,
          enabled: false
        }
        expect(
          evaluateWithLang(language, 'read', base, vars).effect,
          `${language} read ${uri}`
        ).toBe('allow')
        expect(
          evaluateWithLang(language, 'write', base, vars).effect,
          `${language} write ${uri}`
        ).toBe('allow')
      }
    }
  })

  it('WSEC-02 无 aclResource vars → ask；仅读授权 → 读 allow 写 ask；my-w2 前缀粘连不放行（三语一致）', () => {
    const myW = { kind: 'widget', target: 'my-w', readonly: false, owned: false, enabled: false }

    for (const language of ['en', 'zh', 'ja'] as const) {
      const noVars: Record<string, PolicyVarValue> = {}
      expect(
        evaluateWithLang(
          language,
          'read',
          { ...myW, uri: 'shuvix://widget/my-w/src/a.ts', relPath: 'src/a.ts' },
          noVars
        ).effect
      ).toBe('ask')
      expect(
        evaluateWithLang(
          language,
          'write',
          { ...myW, uri: 'shuvix://widget/my-w/src/a.ts', relPath: 'src/a.ts' },
          noVars
        ).effect
      ).toBe('ask')

      const readOnlyVars: Record<string, PolicyVarValue> = {
        aclResourceRead: ['shuvix://widget/my-w']
      }
      expect(
        evaluateWithLang(
          language,
          'read',
          { ...myW, uri: 'shuvix://widget/my-w/src/a.ts', relPath: 'src/a.ts' },
          readOnlyVars
        ).effect
      ).toBe('allow')
      expect(
        evaluateWithLang(
          language,
          'write',
          { ...myW, uri: 'shuvix://widget/my-w/src/a.ts', relPath: 'src/a.ts' },
          readOnlyVars
        ).effect
      ).toBe('ask')

      const bothVars: Record<string, PolicyVarValue> = {
        aclResourceRead: ['shuvix://widget/my-w'],
        aclResourceWrite: ['shuvix://widget/my-w']
      }
      const sibling = {
        uri: 'shuvix://widget/my-w2/src/a.ts',
        kind: 'widget',
        target: 'my-w2',
        relPath: 'src/a.ts',
        readonly: false,
        owned: false,
        enabled: false
      }
      expect(evaluateWithLang(language, 'read', sibling, bothVars).effect).toBe('ask')
      expect(evaluateWithLang(language, 'write', sibling, bothVars).effect).toBe('ask')
    }
  })
})

describe('resourceSecurity 跨项目知识库别名 PEP 与 resourceAclView', () => {
  afterEach(() => {
    clearSessionDecisions(SID)
  })

  const run = (
    action: 'read' | 'write',
    overrides: Parameters<typeof makeResourceRequest>[1],
    vars: Record<string, PolicyVarValue> = {}
  ): ReturnType<typeof evaluate> => {
    const provider: SecurityHostProvider = {
      host: 'desktop',
      pathSep: '/',
      getVars: () => vars,
      readBuiltinPolicyMd: INLINE_POLICY_MD
    }
    return evaluate(assembleRules(provider), makeResourceRequest(action, overrides), { vars })
  }

  it('KB-PEP-1 未启用且未拥有的跨项目知识库资源读 → ask', () => {
    expect(
      run(
        'read',
        {
          uri: 'shuvix://knowledge/project:p-other/a.md',
          kind: 'knowledge',
          target: 'project:p-other',
          relPath: 'a.md',
          readonly: false,
          owned: false,
          enabled: false
        },
        {}
      ).effect
    ).toBe('ask')
  })

  it('KB-PEP-2 resourceAclView 产 aclResourceRead / aclResourceWrite：段边界授权与写授权', () => {
    const readAclRow = {
      kind: 'resource' as const,
      source: 'document' as const,
      sourceKey: '',
      target: 'shuvix://knowledge/project:p-other',
      access: 'read' as const
    }
    const readView = resourceAclView([readAclRow])
    expect(readView.read).toEqual(['shuvix://knowledge/project:p-other'])
    expect(readView.write).toEqual([])

    const readVars = { aclResourceRead: readView.read }
    const base = {
      kind: 'knowledge',
      target: 'project:p-other',
      readonly: false,
      owned: false,
      enabled: false
    }
    expect(
      run(
        'read',
        { ...base, uri: 'shuvix://knowledge/project:p-other/a.md', relPath: 'a.md' },
        readVars
      ).effect
    ).toBe('allow')
    expect(
      run(
        'read',
        {
          ...base,
          target: 'project:p-other2',
          uri: 'shuvix://knowledge/project:p-other2/a.md',
          relPath: 'a.md'
        },
        readVars
      ).effect
    ).toBe('ask')
    expect(
      run(
        'write',
        { ...base, uri: 'shuvix://knowledge/project:p-other/a.md', relPath: 'a.md' },
        { ...readVars, aclResourceWrite: readView.write }
      ).effect
    ).toBe('ask')

    const writeAclRow = {
      ...readAclRow,
      access: 'write' as const
    }
    const writeView = resourceAclView([writeAclRow])
    expect(
      run(
        'write',
        { ...base, uri: 'shuvix://knowledge/project:p-other/a.md', relPath: 'a.md' },
        { aclResourceWrite: writeView.write }
      ).effect
    ).toBe('allow')
  })
})
