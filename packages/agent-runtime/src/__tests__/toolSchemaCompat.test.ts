/**
 * 共享工具参数与结果契约 JSON Schema 兼容性测试（TC-01 ~ TC-05）。
 *
 * Google Gemini / OpenAI 等严格 provider 要求：
 *  - 工具参数顶层为 `type: "object"`；
 *  - 任意嵌套层级的 `enum` 节点必须显式声明 `type`（字符串枚举为 `type: "string"` 且非空），
 *    不能使用 `pi-schema` 的 `oneOf(...)` 产物（缺 `type`）；
 *  - 不能使用 `anyOf`/`oneOf` + `const` 表达枚举（如 `union([lit("a"), lit("b")])`）；
 *  - 同时不得破坏 `pi-schema` `compile(schema).check(...)` 与 `pi-ai` `validateToolArguments(...)` 的运行时校验。
 */
import { describe, expect, it } from 'vitest'
import { validateToolArguments, type Tool, type ToolCall } from '@earendil-works/pi-ai'
import {
  compile,
  lit,
  nullable,
  oneOf,
  str,
  union,
  type JsonSchema
} from '@earendil-works/pi-schema'
import { PERMISSION_VERDICT_SCHEMA } from '@shuvix/chat-protocol/types/permissionReview'
import { AskParamsSchema } from '../askTool'
import { SuggestParamsSchema, SuggestParamsWithImagesSchema } from '../suggestTool'
import { TaskListParamsSchema } from '../taskListTool'
import {
  DeleteParamsSchema,
  EditParamsSchema,
  MoveParamsSchema,
  ReadParamsSchema,
  WriteParamsSchema
} from '../tools/fileToolSuite'
import { buildGitParamsSchema } from '../git/tool'
import { GIT_ACTIONS } from '../git/ops'
import { GIT_HELP_TOPICS } from '../git/help'
import { AgentParamsSchema } from '../subagent/dispatchTool'
import { KnowledgeParamsSchema } from '../knowledge/knowledgeTool'
import {
  KNOWLEDGE_ADMIN_CONTRACT,
  KNOWLEDGE_MIGRATION_CONTRACT,
  KNOWLEDGE_ORGANIZE_CONTRACT
} from '../knowledge/review'
import { browserToolsForCaps } from '../browser/mcpTools'
import type { BrowserCaps } from '../browser/backend'

interface SchemaAuditResult {
  violations: string[]
  enumNodes: Array<{ path: string; type: unknown; values: unknown[] }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 递归巡检 JSON Schema 树，收集所有不兼容的枚举写法与 `enum` 节点清单。
 */
function inspectSchemaEnumCompat(root: unknown): SchemaAuditResult {
  const violations: string[] = []
  const enumNodes: Array<{ path: string; type: unknown; values: unknown[] }> = []

  const visit = (node: unknown, path: string, ancestors: Set<object>): void => {
    if (!isRecord(node) || ancestors.has(node)) return
    ancestors.add(node)

    if ('enum' in node && Array.isArray(node.enum)) {
      enumNodes.push({ path, type: node.type, values: node.enum })
      if (node.enum.length === 0) {
        violations.push(`${path}: enum must be non-empty`)
      }
      if (typeof node.type !== 'string' || node.type.length === 0) {
        violations.push(`${path}: enum node is missing explicit "type"`)
      } else if (node.enum.every((v) => typeof v === 'string') && node.type !== 'string') {
        violations.push(
          `${path}: string enum must declare type "string" (got ${JSON.stringify(node.type)})`
        )
      }
    }

    for (const combinator of ['anyOf', 'oneOf'] as const) {
      const branches = node[combinator]
      if (Array.isArray(branches)) {
        const hasConstBranch = branches.some((branch) => isRecord(branch) && 'const' in branch)
        if (hasConstBranch) {
          violations.push(
            `${path}.${combinator}: const-branch union is not provider-compatible; use { type: "string", enum: [...] }`
          )
        }
        branches.forEach((branch, index) => {
          visit(branch, `${path}.${combinator}[${index}]`, ancestors)
        })
      }
    }

    if (Array.isArray(node.allOf)) {
      node.allOf.forEach((branch, index) => {
        visit(branch, `${path}.allOf[${index}]`, ancestors)
      })
    }

    for (const mapKey of ['properties', 'patternProperties', '$defs', 'definitions'] as const) {
      const mapping = node[mapKey]
      if (isRecord(mapping)) {
        for (const [key, child] of Object.entries(mapping)) {
          visit(child, `${path}.${mapKey}.${key}`, ancestors)
        }
      }
    }

    if (Array.isArray(node.items)) {
      node.items.forEach((item, index) => {
        visit(item, `${path}.items[${index}]`, ancestors)
      })
    } else if (isRecord(node.items)) {
      visit(node.items, `${path}.items`, ancestors)
    }

    if (Array.isArray(node.prefixItems)) {
      node.prefixItems.forEach((item, index) => {
        visit(item, `${path}.prefixItems[${index}]`, ancestors)
      })
    }

    if (isRecord(node.additionalProperties)) {
      visit(node.additionalProperties, `${path}.additionalProperties`, ancestors)
    }

    for (const singleKey of ['not', 'if', 'then', 'else'] as const) {
      if (isRecord(node[singleKey])) {
        visit(node[singleKey], `${path}.${singleKey}`, ancestors)
      }
    }

    ancestors.delete(node)
  }

  visit(root, '$', new Set())
  return { violations, enumNodes }
}

/** 断言工具 / 契约 schema 满足顶层 object、全树枚举显式 string 且无 const 联合 */
function assertProviderCompatibleObjectSchema(schema: unknown, label: string): SchemaAuditResult {
  expect(isRecord(schema), `${label}: schema must be a plain object`).toBe(true)
  expect((schema as Record<string, unknown>).type, `${label}: root type must be "object"`).toBe(
    'object'
  )
  const audit = inspectSchemaEnumCompat(schema)
  expect(audit.violations, `${label}: schema violations`).toEqual([])
  for (const node of audit.enumNodes) {
    expect(node.type, `${label} ${node.path}: enum must have type "string"`).toBe('string')
    expect(node.values.length, `${label} ${node.path}: enum must be non-empty`).toBeGreaterThan(0)
  }
  return audit
}

function makeToolCall(
  name: string,
  args: Record<string, unknown>
): { toolCall: ToolCall; checkTool: (schema: JsonSchema) => Tool } {
  const toolCall: ToolCall = {
    type: 'toolCall',
    id: `call-${name}`,
    name,
    arguments: args as ToolCall['arguments']
  }
  const checkTool = (schema: JsonSchema): Tool => ({
    name,
    description: name,
    parameters: schema as object
  })
  return { toolCall, checkTool }
}

function expectSchemaAccepts(
  schema: JsonSchema,
  name: string,
  args: Record<string, unknown>
): void {
  expect(
    compile(schema).check(args),
    `${name} compile.check should accept ${JSON.stringify(args)}`
  ).toBe(true)
  const { toolCall, checkTool } = makeToolCall(name, args)
  expect(() => validateToolArguments(checkTool(schema), toolCall)).not.toThrow()
}

function expectSchemaRejects(
  schema: JsonSchema,
  name: string,
  args: Record<string, unknown>
): void {
  expect(
    compile(schema).check(args),
    `${name} compile.check should reject ${JSON.stringify(args)}`
  ).toBe(false)
  const { toolCall, checkTool } = makeToolCall(name, args)
  expect(() => validateToolArguments(checkTool(schema), toolCall)).toThrow()
}

describe('TC-01 递归 schema 巡检辅助函数自身正反例验证', () => {
  it('合法 { type: "string", enum: ["a", "b"] } 在各嵌套层级均通过', () => {
    const validEnum = { type: 'string', enum: ['a', 'b'] }

    expect(inspectSchemaEnumCompat(validEnum).violations).toEqual([])
    expect(
      inspectSchemaEnumCompat({
        type: 'object',
        properties: {
          direct: validEnum,
          list: { type: 'array', items: validEnum },
          record: { type: 'object', additionalProperties: validEnum },
          either: { anyOf: [validEnum, { type: 'null' }] },
          exclusive: { oneOf: [validEnum, { type: 'number' }] },
          combined: { allOf: [{ type: 'object', properties: { nested: validEnum } }] }
        },
        $defs: {
          SharedEnum: validEnum
        }
      }).violations
    ).toEqual([])
  })

  it('缺 type 的 { enum: ["a", "b"] }（含 pi-schema oneOf 产物）在任意嵌套层级均被检出并报告路径', () => {
    const bareEnum = { enum: ['a', 'b'] }
    const piOneOf = oneOf(['a', 'b'])

    const topBare = inspectSchemaEnumCompat(bareEnum)
    expect(topBare.violations).toHaveLength(1)
    expect(topBare.violations[0]).toContain('$')

    const topPiOneOf = inspectSchemaEnumCompat(piOneOf)
    expect(topPiOneOf.violations).toHaveLength(1)
    expect(topPiOneOf.violations[0]).toContain('$')

    const nested = inspectSchemaEnumCompat({
      type: 'object',
      properties: {
        propEnum: bareEnum,
        arrEnum: { type: 'array', items: piOneOf },
        mapEnum: { type: 'object', additionalProperties: bareEnum },
        anyOfEnum: { anyOf: [piOneOf, { type: 'null' }] },
        oneOfEnum: { oneOf: [bareEnum] },
        allOfEnum: { allOf: [{ type: 'object', properties: { deep: piOneOf } }] }
      },
      $defs: {
        DefEnum: piOneOf
      }
    })

    expect(nested.violations).toHaveLength(7)
    expect(nested.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('$.properties.propEnum'),
        expect.stringContaining('$.properties.arrEnum.items'),
        expect.stringContaining('$.properties.mapEnum.additionalProperties'),
        expect.stringContaining('$.properties.anyOfEnum.anyOf[0]'),
        expect.stringContaining('$.properties.oneOfEnum.oneOf[0]'),
        expect.stringContaining('$.properties.allOfEnum.allOf[0].properties.deep'),
        expect.stringContaining('$.$defs.DefEnum')
      ])
    )
  })

  it('anyOf/oneOf + const（含 union([lit("a"), lit("b")]) 产物）在任意嵌套层级均被检出', () => {
    const anyOfConst = { anyOf: [{ const: 'a' }, { const: 'b' }] }
    const oneOfConst = { oneOf: [{ const: 'a' }, { const: 'b' }] }
    const piUnionLit = union([lit('a'), lit('b')])

    expect(inspectSchemaEnumCompat(anyOfConst).violations).toEqual([
      expect.stringContaining('$.anyOf')
    ])
    expect(inspectSchemaEnumCompat(oneOfConst).violations).toEqual([
      expect.stringContaining('$.oneOf')
    ])
    expect(inspectSchemaEnumCompat(piUnionLit).violations).toEqual([
      expect.stringContaining('$.anyOf')
    ])

    const nested = inspectSchemaEnumCompat({
      type: 'object',
      properties: {
        p1: anyOfConst,
        p2: { type: 'array', items: oneOfConst },
        p3: { type: 'object', additionalProperties: piUnionLit }
      },
      $defs: {
        D: piUnionLit
      }
    })

    expect(nested.violations).toHaveLength(4)
    expect(nested.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('$.properties.p1.anyOf'),
        expect.stringContaining('$.properties.p2.items.oneOf'),
        expect.stringContaining('$.properties.p3.additionalProperties.anyOf'),
        expect.stringContaining('$.$defs.D.anyOf')
      ])
    )
  })

  it('合法可空联合 nullable(str()) 不误报', () => {
    const nullableStr = nullable(str())
    expect(nullableStr).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] })
    expect(inspectSchemaEnumCompat(nullableStr).violations).toEqual([])
    expect(
      inspectSchemaEnumCompat({
        type: 'object',
        properties: {
          cwd: nullableStr,
          env: { type: 'object', additionalProperties: nullableStr }
        }
      }).violations
    ).toEqual([])
  })
})

describe('TC-02 @shuvix/agent-runtime 全量共享工具参数 schema 兼容性', () => {
  const sharedToolSchemas: ReadonlyArray<[string, unknown]> = [
    ['AskParamsSchema', AskParamsSchema],
    ['SuggestParamsSchema', SuggestParamsSchema],
    ['SuggestParamsWithImagesSchema', SuggestParamsWithImagesSchema],
    ['TaskListParamsSchema', TaskListParamsSchema],
    ['ReadParamsSchema', ReadParamsSchema],
    ['WriteParamsSchema', WriteParamsSchema],
    ['EditParamsSchema', EditParamsSchema],
    ['MoveParamsSchema', MoveParamsSchema],
    ['DeleteParamsSchema', DeleteParamsSchema],
    ['buildGitParamsSchema()', buildGitParamsSchema()],
    ['AgentParamsSchema', AgentParamsSchema],
    ['KnowledgeParamsSchema', KnowledgeParamsSchema]
  ]

  it.each(sharedToolSchemas)('%s 顶层为 object 且所有嵌套枚举兼容', (label, schema) => {
    assertProviderCompatibleObjectSchema(schema, label)
  })

  it('确实扫描到了关键工具中的枚举节点', () => {
    expect(inspectSchemaEnumCompat(TaskListParamsSchema).enumNodes.map((n) => n.path)).toContain(
      '$.properties.items.items.properties.status'
    )
    expect(inspectSchemaEnumCompat(buildGitParamsSchema()).enumNodes.map((n) => n.path)).toEqual(
      expect.arrayContaining(['$.properties.action', '$.properties.topic'])
    )
    expect(inspectSchemaEnumCompat(KnowledgeParamsSchema).enumNodes.map((n) => n.path)).toContain(
      '$.properties.action'
    )
  })

  it('AskParamsSchema 弱 wire schema 结构契约：全树无枚举/长度/联合约束，嵌套 items open', () => {
    const audit = inspectSchemaEnumCompat(AskParamsSchema)
    expect(audit.enumNodes).toEqual([])
    expect(audit.violations).toEqual([])

    // 递归遍历原始 JSON 的所有层级（含数组元素），任何位置都不出现长度或枚举硬约束键
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(visit)
        return
      }
      if (!isRecord(node)) return
      for (const key of ['enum', 'minItems', 'maxItems']) {
        expect(Object.keys(node), `unexpected schema keyword "${key}"`).not.toContain(key)
      }
      Object.values(node).forEach(visit)
    }
    visit(AskParamsSchema)

    const schema = AskParamsSchema as unknown as Record<string, unknown> & {
      properties: {
        fields: {
          items: {
            additionalProperties?: unknown
            properties: { type: Record<string, unknown> }
          }
        }
        options: { items: Record<string, unknown> }
      }
    }
    const fieldType = schema.properties.fields.items.properties.type
    expect(fieldType.type).toBe('string')
    expect(fieldType).not.toHaveProperty('const')
    expect(fieldType).not.toHaveProperty('anyOf')
    expect(fieldType).not.toHaveProperty('oneOf')
    expect(schema).not.toHaveProperty('oneOf')
    expect(schema).not.toHaveProperty('anyOf')

    expect(schema.properties.fields.items.additionalProperties).toBeUndefined()
    expect(schema.properties.fields.items.additionalProperties).not.toBe(false)
    expect(schema.properties.options.items.additionalProperties).toBeUndefined()
    expect(schema.properties.options.items.additionalProperties).not.toBe(false)
    expect(schema.additionalProperties).toBe(false)
  })
})

describe('TC-03 内置结果契约（next 工具）schema 兼容性', () => {
  it('PERMISSION_VERDICT_SCHEMA 顶层为 object 且 decision / risk 枚举显式带 type: "string"', () => {
    const audit = assertProviderCompatibleObjectSchema(
      PERMISSION_VERDICT_SCHEMA,
      'PERMISSION_VERDICT_SCHEMA'
    )
    expect(audit.enumNodes.map((n) => n.path)).toEqual(
      expect.arrayContaining(['$.properties.decision', '$.properties.risk'])
    )
  })

  it.each([
    ['KNOWLEDGE_ADMIN_CONTRACT.schema', KNOWLEDGE_ADMIN_CONTRACT.schema],
    ['KNOWLEDGE_MIGRATION_CONTRACT.schema', KNOWLEDGE_MIGRATION_CONTRACT.schema],
    ['KNOWLEDGE_ORGANIZE_CONTRACT.schema', KNOWLEDGE_ORGANIZE_CONTRACT.schema]
  ] as const)('%s 顶层为 object 且 entries[].change 枚举显式带 type: "string"', (label, schema) => {
    const audit = assertProviderCompatibleObjectSchema(schema, label)
    expect(audit.enumNodes.map((n) => n.path)).toContain(
      '$.properties.entries.items.properties.change'
    )
  })
})

describe('TC-04 共享 browser 内置 MCP 工具目录全能力集 schema 兼容性', () => {
  const allCaps: BrowserCaps = {
    pdf: true,
    fullPageScreenshot: true,
    elementScreenshot: true,
    screenshotToFile: true,
    evaluate: true,
    network: true,
    console: true,
    rawCdp: true,
    upload: true
  }

  it('全能力集下所有工具 inputSchema 顶层为 object 且枚举节点显式带 type: "string"', () => {
    const tools = browserToolsForCaps(allCaps)
    expect(tools.length).toBeGreaterThan(0)

    const enumPathsByTool = new Map<string, string[]>()
    for (const tool of tools) {
      const audit = assertProviderCompatibleObjectSchema(tool.inputSchema, `browser.${tool.name}`)
      enumPathsByTool.set(
        tool.name,
        audit.enumNodes.map((n) => n.path)
      )
    }

    expect(enumPathsByTool.get('navigate')).toContain('$.properties.nav')
    expect(enumPathsByTool.get('scroll')).toContain('$.properties.direction')
  })
})

describe('TC-05 运行时参数校验未退化（@shuvix/agent-runtime 工具）', () => {
  const badNonStrings: unknown[] = [123, true, null, {}, []]

  it('AskParamsSchema: wire 层 fields[0].type 只约束字符串形状（取值枚举下沉 execute）', () => {
    const makeAsk = (fieldType: unknown): Record<string, unknown> => ({
      question: 'Enter credentials',
      fields: [{ key: 'token', label: 'API Token', type: fieldType }]
    })

    // 弱 wire schema：具体取值（含大小写、空串、未知类型）均放行给 execute 自修复
    for (const accepted of ['text', 'secret', 'invalid', 'password', 'TEXT', '']) {
      expectSchemaAccepts(AskParamsSchema, 'ask', makeAsk(accepted))
    }

    // 缺失 type 与非字符串对象/数组仍在 wire 层拒绝，且 vta 报错指向 fields.0.type
    const missingType = {
      question: 'Enter credentials',
      fields: [{ key: 'token', label: 'API Token' }]
    }
    for (const bad of [missingType, makeAsk({}), makeAsk([])]) {
      expectSchemaRejects(AskParamsSchema, 'ask', bad)
      const { toolCall, checkTool } = makeToolCall('ask', bad)
      expect(() => validateToolArguments(checkTool(AskParamsSchema), toolCall)).toThrow(
        /fields\.0\.type/
      )
    }

    // 原始 JSON Schema 不带 coerce 时拒绝非字符串；pi-ai 的 validateToolArguments 用 coerce: true 会转成字符串放行
    for (const rawType of [123, true, null]) {
      const args = makeAsk(rawType)
      expect(compile(AskParamsSchema).check(args)).toBe(false)
      const { toolCall, checkTool } = makeToolCall('ask', args)
      const coerced = validateToolArguments(checkTool(AskParamsSchema), toolCall) as {
        fields: Array<{ type: string }>
      }
      expect(coerced.fields[0].type).toBe(String(rawType))
    }
  })

  it('AskParamsSchema: wire 层仍拒绝基础必填缺失、非法 required 与根级多余键，放行 options.items 额外键', () => {
    const field = { key: 'token', label: 'Token', type: 'secret' }

    const missingKey = { question: 'Q', fields: [{ label: 'Token', type: 'text' }] }
    expectSchemaRejects(AskParamsSchema, 'ask', missingKey)
    {
      const { toolCall, checkTool } = makeToolCall('ask', missingKey)
      expect(() => validateToolArguments(checkTool(AskParamsSchema), toolCall)).toThrow(
        /fields\.0\.key/
      )
    }

    const missingLabel = { question: 'Q', fields: [{ key: 'token', type: 'text' }] }
    expectSchemaRejects(AskParamsSchema, 'ask', missingLabel)
    {
      const { toolCall, checkTool } = makeToolCall('ask', missingLabel)
      expect(() => validateToolArguments(checkTool(AskParamsSchema), toolCall)).toThrow(
        /fields\.0\.label/
      )
    }

    expectSchemaRejects(AskParamsSchema, 'ask', {
      question: 'Q',
      fields: [{ ...field, required: 'yes' }]
    })
    expectSchemaRejects(AskParamsSchema, 'ask', { fields: [field] })
    expectSchemaRejects(AskParamsSchema, 'ask', { question: 'Q', fields: [field], extraRoot: true })

    const option = { label: 'A', description: 'a' }
    expectSchemaRejects(AskParamsSchema, 'ask', {
      question: 'Q',
      options: [{ description: 'a' }, option]
    })
    expectSchemaRejects(AskParamsSchema, 'ask', {
      question: 'Q',
      options: [{ label: 'A' }, option]
    })
    expectSchemaAccepts(AskParamsSchema, 'ask', {
      question: 'Q',
      options: [
        { ...option, allowMultiple: true },
        { label: 'B', description: 'b', foo: 'bar' }
      ]
    })
  })

  it('AskParamsSchema: wire 层放行长度越界与 options/fields 互斥组合（约束下沉 execute）', () => {
    const options = Array.from({ length: 10 }, (_, i) => ({
      label: `L${i}`,
      description: `D${i}`
    }))
    const fields = Array.from({ length: 9 }, (_, i) => ({
      key: `k${i}`,
      label: `L${i}`,
      type: 'text'
    }))

    for (const args of [
      { question: 'Q', fields: [] },
      { question: 'Q', fields },
      { question: 'Q', options: [] },
      { question: 'Q', options: options.slice(0, 1) },
      { question: 'Q', options },
      { question: 'Q', options: options.slice(0, 2), fields: fields.slice(0, 1) },
      { question: 'Q', options: options.slice(0, 2), fields: [] }
    ]) {
      expectSchemaAccepts(AskParamsSchema, 'ask', args)
    }
  })

  it('AskParamsSchema: fields.items 保持 open（规避 Kimi 对 required 属性 + closed object 的语法编译缺陷）', () => {
    const schema = AskParamsSchema as unknown as {
      additionalProperties?: unknown
      properties: { fields: { items: Record<string, unknown> } }
    }
    expect(schema.properties.fields.items.additionalProperties).toBeUndefined()
    expect(schema.additionalProperties).toBe(false)
    expectSchemaAccepts(AskParamsSchema, 'ask', {
      question: 'Deploy config',
      fields: [{ key: 'token', label: 'Token', type: 'secret', required: false }]
    })
    expectSchemaRejects(AskParamsSchema, 'ask', {
      question: 'Deploy config',
      fields: [{ key: 'token', label: 'Token', type: 'secret', required: 'yes' }]
    })
  })

  it('TaskListParamsSchema: items[0].status 接受 pending/in_progress/completed，拒绝非法值、非字符串与缺失', () => {
    const makePlan = (status: unknown): Record<string, unknown> => ({
      items: [{ content: 'Run tests', status }]
    })

    for (const valid of ['pending', 'in_progress', 'completed']) {
      expectSchemaAccepts(TaskListParamsSchema, 'update_plan', makePlan(valid))
    }
    for (const bad of ['invalid', 'PENDING', '', ...badNonStrings]) {
      expectSchemaRejects(TaskListParamsSchema, 'update_plan', makePlan(bad))
    }
    expectSchemaRejects(TaskListParamsSchema, 'update_plan', {
      items: [{ content: 'Run tests' }]
    })
  })

  it('buildGitParamsSchema(): action 与可选 topic 校验准确', () => {
    const schema = buildGitParamsSchema()

    for (const action of GIT_ACTIONS) {
      expectSchemaAccepts(schema, 'git', { action })
    }
    for (const topic of GIT_HELP_TOPICS) {
      expectSchemaAccepts(schema, 'git', { action: 'help', topic })
    }
    // 可选枚举 topic 省略时通过
    expectSchemaAccepts(schema, 'git', { action: 'help' })

    for (const bad of ['invalid', 'STATUS', '', ...badNonStrings]) {
      expectSchemaRejects(schema, 'git', { action: bad })
    }
    for (const bad of ['invalid', 'DIFF', '', 123, true, {}, []]) {
      expectSchemaRejects(schema, 'git', { action: 'help', topic: bad })
    }
    // 严格 schema 校验拒绝可选枚举传 null（注：pi-ai 的 validateToolArguments 会将可选字段的 null 剥离为省略）
    expect(compile(schema).check({ action: 'help', topic: null })).toBe(false)
    // 必填 action 缺失被拒绝
    expectSchemaRejects(schema, 'git', {})
  })

  it('KnowledgeParamsSchema: action 接受全部 7 个动作，拒绝非法值、非字符串与缺失', () => {
    const actions = ['bases', 'search', 'list', 'read', 'submit', 'organize', 'migrate'] as const

    for (const action of actions) {
      expectSchemaAccepts(KnowledgeParamsSchema, 'knowledge', { action })
    }
    for (const bad of ['invalid', 'BASES', '', ...badNonStrings]) {
      expectSchemaRejects(KnowledgeParamsSchema, 'knowledge', { action: bad })
    }
    expectSchemaRejects(KnowledgeParamsSchema, 'knowledge', {})
  })
})
