/**
 * 精简版 codemode 扩展：复用 `@earendil-works/pi-durable/codemode` 的工具执行体与沙箱协议，
 * 仅替换系统提示词里的 `codemode` 段落，避免重复展开已在顶层 `tools` 中声明的内置工具，
 * 也避免把 MCP 工具的完整 TypeScript 声明塞满上下文。
 *
 * 段落只输出：
 * - 一句引导：顶层已声明工具（model-only 除外）均可在 `codemode` 内通过 `await tools.<name>(args)` 调用
 * - 极少数未归属 namespace 且不在顶层声明的 tools-only 工具名列表（按需 `describeTool(name)` 查）
 * - 各 MCP 命名空间概览（`## <name>` + 简短描述），具体工具与签名按需用
 *   `describeNamespace(name)` / `describeTool(name)` / `searchTools(query, { namespace })` 查询
 */
import {
  defineExtension,
  hook,
  ToolTask,
  section,
  type Extension,
  type ToolRegistration
} from '@earendil-works/pi-durable'
import {
  CODEMODE_TOOL_NAME,
  createCodemodeExtension,
  createCodemodeTool,
  type CodemodeToolOptions
} from '@earendil-works/pi-durable/codemode'
import type { JsonSchema } from '@earendil-works/pi-schema'
import { withCodemodeUtf8 } from './codemodeUtf8'
import type { CodemodeHostConfig } from './seams'

export { CODEMODE_TOOL_NAME }

/** 启用 `codemode` 时默认收拢为 `callers: ['tools']`（仅在代码模式内调用）的内置能力服务器 */
export const CODEMODE_BUILTIN_MCP_SERVERS = ['browser', 'ssh', 'database', 'web_search'] as const

const CODEMODE_BUILTIN_MCP_SET: ReadonlySet<string> = new Set(CODEMODE_BUILTIN_MCP_SERVERS)

export function isCodemodeBuiltinMcpServer(server: string): boolean {
  return CODEMODE_BUILTIN_MCP_SET.has(server)
}

/**
 * 桌面与 iOS 统一的 MCP callers 决议规则：
 * - 启用了 `codemode` 时，内置能力服务器（`browser` / `ssh` / `database`）默认收拢为 `['tools']`，不进模型顶层声明；
 * - 其余情况（`tab` 专用的 `chrome`、第三方 MCP / 组件、或未装配 `codemode` 的宿主）→ 缺省直调（`undefined`）。
 */
export function resolveCodemodeMcpCallers(
  server: string,
  opts: { codemodeActive?: boolean } = {}
): ToolRegistration['callers'] | undefined {
  if (opts.codemodeActive === true && isCodemodeBuiltinMcpServer(server)) return ['tools']
  return undefined
}

/** 内置 MCP 命名空间在 `codemode` 系统提示词里的简短概览（Desktop 与 iOS 共用） */
export const BUILTIN_MCP_NAMESPACE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  browser:
    'Built-in browser automation: open URLs, read pages, click, fill forms, and take screenshots.',
  ssh: 'SSH access to remote hosts from SSH config: list hosts, run commands, transfer or sync files.',
  database:
    'Query and inspect configured SQL databases: list connections, inspect schema, and run SQL.',
  web_search:
    'Web search and web retrieval via the configured provider (in-app browser search, or full Tavily / Exa MCP tools).',
  chrome: "Control the user's real Chrome tabs: read pages, click, fill forms, and navigate."
}

export function mcpNamespaceDescription(server: string): string | undefined {
  return BUILTIN_MCP_NAMESPACE_DESCRIPTIONS[server]
}

let cachedCodemodeToolDescription: { description: string; parameters: JsonSchema } | undefined

/**
 * 共享的 `codemode` 工具声明元数据（桌面与 iOS「设置 → LLM 工具」页共用，与发给 LLM 的 schema 完全一致）。
 * `createCodemodeTool` 只构造声明对象，不触碰 sandbox；默认固定 `models: false`。
 */
export function describeCodemodeTool(): { description: string; parameters: JsonSchema } {
  if (!cachedCodemodeToolDescription) {
    const tool = createCodemodeTool({ sandbox: undefined as never, models: false })
    cachedCodemodeToolDescription = {
      description: tool.description,
      parameters: tool.parameters as JsonSchema
    }
  }
  return cachedCodemodeToolDescription
}

export interface CreateCodemodeHostConfigOptions {
  /** 宿主提供的 QuickJS 沙箱适配器（桌面 Node worker_threads / iOS Web Worker） */
  readonly sandbox: CodemodeHostConfig['sandbox']
  /** 启用代码模式时自动挂载的内置 MCP 服务器名 */
  readonly defaultMcpServers?: readonly string[]
  /** 是否在沙箱内暴露 `models.*`（缺省 false） */
  readonly models?: boolean
  /** `codemode` 提示词段落内联 TS 工具声明的 token 预算 */
  readonly inlineBudget?: number
}

/**
 * 桌面与 iOS 共用的 `CodemodeHostConfig` 工厂：统一默认策略，端侧只注入底层 `sandbox`。
 */
export function createCodemodeHostConfig(
  options: CreateCodemodeHostConfigOptions
): CodemodeHostConfig {
  return {
    sandbox: options.sandbox,
    models: options.models ?? false,
    ...(options.inlineBudget === undefined ? {} : { inlineBudget: options.inlineBudget }),
    ...(options.defaultMcpServers === undefined
      ? {}
      : { defaultMcpServers: options.defaultMcpServers })
  }
}

type ExtensionNamespace = NonNullable<Extension['namespace']>

const CODEMODE_INTERNAL_PREFIX = 'pi.codemode.'

function isModelVisible(tool: ToolRegistration): boolean {
  return tool.callers === undefined || tool.callers.includes('model')
}

function collectDeclaredNamespaces(extensions: readonly Extension[]): ExtensionNamespace[] {
  const byName = new Map<string, ExtensionNamespace>()
  for (const ext of extensions) {
    if (ext.namespace !== undefined && !byName.has(ext.namespace.name)) {
      byName.set(ext.namespace.name, ext.namespace)
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function collectNamespacedToolNames(extensions: readonly Extension[]): Set<string> {
  const seen = new Set<string>()
  const namespaced = new Set<string>()
  for (const ext of extensions) {
    for (const tool of ext.tools ?? []) {
      if (seen.has(tool.name)) continue
      seen.add(tool.name)
      if (ext.namespace !== undefined) namespaced.add(tool.name)
    }
  }
  return namespaced
}

/**
 * 渲染精简版 `codemode` 系统提示词段落：
 * - 去重顶层工具（不展开 `read`/`bash`/`edit` 等已在顶层声明的工具）
 * - 仅列 MCP 命名空间概览（不展开下属工具的描述与 TS 签名，按需在沙箱内发现）
 */
export function renderCompactCodemodeSection(
  callableTools: readonly ToolRegistration[],
  extensions: readonly Extension[],
  modelTools: readonly ToolRegistration[] = callableTools.filter(isModelVisible)
): string | undefined {
  const tools = callableTools.filter(
    (tool) => !tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) && tool.deferred !== true
  )
  const namespaces = collectDeclaredNamespaces(extensions)
  if (tools.length === 0 && namespaces.length === 0) return undefined

  const namespacedTools = collectNamespacedToolNames(extensions)
  // modelTools 还会按对话收起部分入口，仅看注册项的 callers 无法识别。
  const offered = new Set(modelTools.map((tool) => tool.name))
  const ungroupedHiddenTools = tools.filter(
    (tool) => !namespacedTools.has(tool.name) && !offered.has(tool.name)
  )

  const blocks: string[] = [
    'All tools declared in your tool list (except model-only tools) can also be called inside `codemode` via `await tools.<name>(args)`. Use `await describeTool(name)` if you need a tool’s return type or full signature. UTF-8: `new TextEncoder().encode(str).toBase64()` and `new TextDecoder().decode(Uint8Array.fromBase64(b64))`. Filter or page large tool results; program-only text is limited to 1 MiB per call.'
  ]

  if (ungroupedHiddenTools.length > 0) {
    const names = ungroupedHiddenTools.map((tool) => `\`${tool.name}\``).join(', ')
    blocks.push(
      `Additional codemode-only tools (call \`await describeTool(name)\` for parameters): ${names}`
    )
  }

  if (namespaces.length > 0) {
    blocks.push(
      'MCP tool namespaces (call `await describeNamespace(name)` to list tools, `await describeTool(name)` for parameters, or `await searchTools(query, { namespace })` to search):'
    )
    for (const ns of namespaces) {
      const desc = ns.description.trim()
      blocks.push(desc ? `## ${ns.name}\n${desc}` : `## ${ns.name}`)
    }
  }

  return blocks.join('\n\n')
}

export function createCompactCodemodeExtension(options: CodemodeToolOptions): Extension {
  const base = createCodemodeExtension({ ...options, sandbox: withCodemodeUtf8(options.sandbox) })
  return defineExtension({
    ...base,
    hooks: [
      ...(base.hooks ?? []),
      // Dual-entry tools (e.g. bash) may have already spilled upstream. Durable
      // only passes text to schema-less scripts, not the accompanying diagnostics.
      hook(ToolTask, {
        afterTool(call, result) {
          if (!call.parent || result.isError || result.structuredOutput !== undefined) return
          const notices = result.diagnostics?.filter(
            (d) => d.code === 'spilled' || d.code === 'truncated'
          )
          if (!notices?.length) return
          return {
            ...result,
            isError: true,
            output: [
              {
                type: 'text',
                text:
                  notices.map((d) => d.message).join('\n') +
                  '\nFilter or page the output instead of parsing a preview.'
              }
            ]
          }
        }
      })
    ],
    sections: [
      section('codemode', (input) =>
        renderCompactCodemodeSection(
          input.agent.callable,
          input.agent.extensions,
          input.agent.tools
        )
      )
    ]
  })
}
