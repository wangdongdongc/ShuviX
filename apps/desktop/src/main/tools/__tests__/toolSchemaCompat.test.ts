/**
 * 桌面端全量内置工具、agentChannels 与内置 MCP 服务器工具 JSON Schema 兼容性测试（TC-06 ~ TC-10）。
 *
 * 确保发往严格 provider（Google Gemini / OpenAI 等）的全部桌面工具参数 schema：
 *  - 顶层均为 `type: "object"`；
 *  - 全树所有 `enum` 节点显式具备 `type`（字符串枚举为 `type: "string"` 且非空）；
 *  - 无 `anyOf`/`oneOf` + `const` 枚举写法（同时允许 `nullable(str())` 产生的 `anyOf: [{ type: "string" }, { type: "null" }]`）；
 *  - 运行时 `compile(schema).check(...)` 与 `validateToolArguments(...)` 校验未退化；
 *  - `allTools` 中无 `describe` 的内置工具仅限于显式登记的已知例外（当前仅 `skill`）。
 */
import { describe, expect, it, vi } from 'vitest'
import { validateToolArguments, type Tool, type ToolCall } from '@earendil-works/pi-ai'
import { compile, type JsonSchema } from '@earendil-works/pi-schema'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/shuvix-schema-compat-test',
    isPackaged: false,
    getVersion: () => '0.0.0-test'
  },
  BrowserWindow: {
    getAllWindows: () => []
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn()
  },
  nativeTheme: {
    shouldUseDarkColors: false
  },
  shell: {
    openExternal: vi.fn(),
    openPath: vi.fn()
  }
}))

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../dao/database', () => ({
  BaseDao: class {},
  databaseManager: { getDb: () => ({ prepare: () => ({ all: () => [] }) }) }
}))

import '../allTools'
import { getBuiltinToolEntries } from '../../services/toolRegistry'
import { SkillTool } from '../../services/skillTool'
import { AGENT_CHANNELS } from '../../services/agentChannels'
import { DATABASE_TOOLS } from '../../services/builtinMcp/databaseServer'
import { createSshMcpServer } from '../../services/builtinMcp/sshServer'
import { shellCommandParamsSchema } from '../shellCommand'
import { ShuvixParamsSchema } from '../shuvix'
import { SessionParamsSchema } from '../session'
import { WidgetParamsSchema } from '../widget'

interface SchemaAuditResult {
  violations: string[]
  enumNodes: Array<{ path: string; type: unknown; values: unknown[] }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 递归巡检 JSON Schema 树，收集所有不兼容枚举写法与 enum 节点 */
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

function assertProviderCompatibleObjectSchema(
  schema: unknown,
  label: string,
  opts?: { requireStringEnumType?: boolean }
): SchemaAuditResult {
  expect(isRecord(schema), `${label}: schema must be a plain object`).toBe(true)
  expect((schema as Record<string, unknown>).type, `${label}: root type must be "object"`).toBe(
    'object'
  )
  const audit = inspectSchemaEnumCompat(schema)
  expect(audit.violations, `${label}: schema violations`).toEqual([])
  for (const node of audit.enumNodes) {
    if (opts?.requireStringEnumType) {
      expect(node.type, `${label} ${node.path}: enum must have type "string"`).toBe('string')
    } else {
      expect(typeof node.type, `${label} ${node.path}: enum must have explicit type`).toBe('string')
    }
    expect(node.values.length, `${label} ${node.path}: enum must be non-empty`).toBeGreaterThan(0)
  }
  return audit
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
  const tool: Tool = { name, description: name, parameters: schema as object }
  const toolCall: ToolCall = {
    type: 'toolCall',
    id: `call-${name}`,
    name,
    arguments: args as ToolCall['arguments']
  }
  expect(() => validateToolArguments(tool, toolCall)).not.toThrow()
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
  const tool: Tool = { name, description: name, parameters: schema as object }
  const toolCall: ToolCall = {
    type: 'toolCall',
    id: `call-${name}`,
    name,
    arguments: args as ToolCall['arguments']
  }
  expect(() => validateToolArguments(tool, toolCall)).toThrow()
}

describe('TC-06 桌面全量注册内置工具防回归守护（含动态/双态/无 describe 工具）', () => {
  it('getBuiltinToolEntries() 所有带 describe 的工具参数 schema 均兼容', () => {
    const entries = getBuiltinToolEntries()
    const describable = entries.filter((entry) => typeof entry.describe === 'function')
    expect(describable.length).toBeGreaterThan(0)

    for (const entry of describable) {
      const desc = entry.describe!()
      assertProviderCompatibleObjectSchema(desc.parameters, `builtin.${entry.name}`)
    }
  })

  it('bash 沙箱开/关双态参数 schema 均兼容', () => {
    const confined = shellCommandParamsSchema({
      command: 'Run a shell command',
      runInBackground: 'Run in background',
      sandboxed: true
    })
    const unconfined = shellCommandParamsSchema({
      command: 'Run a shell command',
      runInBackground: 'Run in background',
      sandboxed: false
    })

    assertProviderCompatibleObjectSchema(confined, 'bash(sandboxed=true)')
    assertProviderCompatibleObjectSchema(unconfined, 'bash(sandboxed=false)')
    expect((confined as { properties?: Record<string, unknown> }).properties).toHaveProperty(
      'dangerouslyDisableSandbox'
    )
    expect((unconfined as { properties?: Record<string, unknown> }).properties).not.toHaveProperty(
      'dangerouslyDisableSandbox'
    )
  })

  it('未声明 describe 的 skill 工具实例化后 parameters schema 兼容', () => {
    const tool = new SkillTool({ known: [] })
    assertProviderCompatibleObjectSchema(tool.parameters, 'builtin.skill')
  })
})

describe('TC-07 shuvix 工具 AGENT_CHANNELS 全部通道参数 schema 兼容性', () => {
  it('所有通道 params 顶层为 object、枚举显式带 type: "string"、无 const 联合', () => {
    expect(AGENT_CHANNELS.length).toBeGreaterThan(0)

    const enumChannels: string[] = []
    for (const channel of AGENT_CHANNELS) {
      const audit = assertProviderCompatibleObjectSchema(
        channel.params,
        `agentChannel.${channel.channel}`,
        { requireStringEnumType: true }
      )
      if (audit.enumNodes.length > 0) {
        enumChannels.push(channel.channel)
      }
    }

    expect(enumChannels).toEqual(expect.arrayContaining(['mcp:add', 'mcp:update']))
  })
})

describe('TC-08 桌面内置 inproc MCP 服务器工具 schema 兼容性（database & ssh）', () => {
  it('DATABASE_TOOLS（list-connections / query）的 inputSchema 均兼容', () => {
    const names = DATABASE_TOOLS.map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['list-connections', 'query']))

    for (const tool of DATABASE_TOOLS) {
      assertProviderCompatibleObjectSchema(tool.inputSchema, `database.${tool.name}`)
    }
  })

  it('ssh server 经 InMemoryTransport 连接后 tools/list 返回的全部工具 inputSchema 均兼容', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'schema-compat-test', version: '1.0.0' })

    await createSshMcpServer(
      { sessionId: 'schema-compat-ssh-session' },
      serverTransport,
      '/nonexistent/ssh-config'
    )
    await client.connect(clientTransport)

    try {
      const { tools } = await client.listTools()
      const names = tools.map((t) => t.name)
      expect(names).toEqual(
        expect.arrayContaining(['list-hosts', 'exec', 'upload', 'download', 'disconnect'])
      )
      for (const tool of tools) {
        assertProviderCompatibleObjectSchema(tool.inputSchema, `ssh.${tool.name}`)
      }
    } finally {
      await client.close()
    }
  })
})

describe('TC-09 运行时参数校验未退化（桌面专有工具 & agentChannels）', () => {
  it('ShuvixParamsSchema: action 接受 describe/call，拒绝非法值、非字符串与缺失', () => {
    for (const action of ['describe', 'call']) {
      expectSchemaAccepts(ShuvixParamsSchema, 'shuvix', { action })
    }
    for (const bad of ['run', 'DESCRIBE', '', 1, true, null, {}, []]) {
      expectSchemaRejects(ShuvixParamsSchema, 'shuvix', { action: bad })
    }
    expectSchemaRejects(ShuvixParamsSchema, 'shuvix', {})
  })

  it('SessionParamsSchema: action 接受全部 12 个声明动作，拒绝非法动作、已退役旧名、非字符串与缺失', () => {
    const declaredActions = [
      'set-title',
      'create-sub-session',
      'prompt-session',
      'wait-for-sessions',
      'wait-for-next-turn',
      'list-sessions',
      'read-session',
      'stop-session',
      'answer-session',
      'steer-session',
      'inspect-session',
      'move-session'
    ] as const
    expect(declaredActions).toHaveLength(12)

    for (const action of declaredActions) {
      expectSchemaAccepts(SessionParamsSchema, 'session', { action })
    }
    for (const bad of ['unknown', 'prompt-sub-session', 'SET-TITLE', '', 123, true, null, {}, []]) {
      expectSchemaRejects(SessionParamsSchema, 'session', { action: bad })
    }
    expectSchemaRejects(SessionParamsSchema, 'session', {})
  })

  it('WidgetParamsSchema: action / sizes / theme 枚举校验准确', () => {
    const widgetActions = [
      'list',
      'create',
      'build',
      'test',
      'preview',
      'sql',
      'export',
      'open'
    ] as const
    expect(widgetActions).toHaveLength(8)

    for (const action of widgetActions) {
      expectSchemaAccepts(WidgetParamsSchema, 'widget', { action })
    }
    for (const bad of ['delete', 'LIST', '', 1, null]) {
      expectSchemaRejects(WidgetParamsSchema, 'widget', { action: bad })
    }
    expectSchemaRejects(WidgetParamsSchema, 'widget', {})

    // sizes 数组元素枚举
    expectSchemaAccepts(WidgetParamsSchema, 'widget', {
      action: 'preview',
      sizes: ['panel', 'window', 'phone']
    })
    expectSchemaAccepts(WidgetParamsSchema, 'widget', {
      action: 'preview',
      sizes: ['phone']
    })
    expectSchemaRejects(WidgetParamsSchema, 'widget', {
      action: 'preview',
      sizes: ['desktop']
    })
    expectSchemaRejects(WidgetParamsSchema, 'widget', {
      action: 'preview',
      sizes: [123]
    })

    // theme 可选枚举
    expectSchemaAccepts(WidgetParamsSchema, 'widget', { action: 'preview', theme: 'light' })
    expectSchemaAccepts(WidgetParamsSchema, 'widget', { action: 'preview', theme: 'dark' })
    expectSchemaAccepts(WidgetParamsSchema, 'widget', { action: 'preview' })
    expectSchemaRejects(WidgetParamsSchema, 'widget', { action: 'preview', theme: 'system' })
    expectSchemaRejects(WidgetParamsSchema, 'widget', { action: 'preview', theme: false })
  })

  it('AGENT_CHANNELS 中 mcp:add 与 mcp:update 的 type 枚举校验准确', () => {
    const mcpAdd = AGENT_CHANNELS.find((c) => c.channel === 'mcp:add')
    const mcpUpdate = AGENT_CHANNELS.find((c) => c.channel === 'mcp:update')
    expect(mcpAdd).toBeDefined()
    expect(mcpUpdate).toBeDefined()

    const addSchema = mcpAdd!.params
    const updateSchema = mcpUpdate!.params

    for (const type of ['stdio', 'http']) {
      expectSchemaAccepts(addSchema, 'mcp:add', { name: 'demo', type })
      expectSchemaAccepts(updateSchema, 'mcp:update', { name: 'demo', type })
    }
    for (const bad of ['sse', 'STDIO', '', 1, true]) {
      expectSchemaRejects(addSchema, 'mcp:add', { name: 'demo', type: bad })
      expectSchemaRejects(updateSchema, 'mcp:update', { name: 'demo', type: bad })
    }
    // mcp:add 缺 type 拒绝，mcp:update 缺 type 通过
    expectSchemaRejects(addSchema, 'mcp:add', { name: 'demo' })
    expectSchemaAccepts(updateSchema, 'mcp:update', { name: 'demo' })
  })
})

describe('TC-10 回归防线：allTools 中无 describe 的工具显式审计', () => {
  it('getBuiltinToolEntries() 中缺少 describe 的工具集合仅包含已知例外（skill）', () => {
    const entries = getBuiltinToolEntries()
    expect(entries.length).toBeGreaterThan(0)

    const withoutDescribe = entries
      .filter((entry) => typeof entry.describe !== 'function')
      .map((entry) => entry.name)
      .sort()

    expect(withoutDescribe).toEqual(['skill'])
  })
})
