/**
 * guestRuntimeWorker —— 运行在 Unkernel Guest Linux 内的完整 `@shuvix/agent-runtime` SessionHost。
 *
 * 启动方式：由 `unkernelHost` 在 Guest 内执行：
 *   `/usr/bin/node --jitless /opt/shuvix/runtime/guestRuntimeWorker.js`
 *
 * 架构边界：
 *  - 运行完整的 `createSessionHost(guestDeps)`，拥有长驻 `DurableSession`、`AgentProfile`、`AgentLock`、
 *    `SessionProjector` 与 `monitorSnapshot()`；
 *  - 本地工具（`bash` / `read` / `write` / `edit` / `ls`）直接在 Guest Linux 内执行（访问 `/workspace/<projectId>`）；
 *  - 存储（Mode B 宿主机 SQLite）、大模型流式推理、知识库（OKF）、提示词活段落、MCP 工具、
 *    锁/运行状态镜像与 `SessionView` 推送全部经 `AF_VSOCK` 受保护通道与宿主机通信。
 */
import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import net from 'node:net'
import { type as osType, release as osRelease } from 'node:os'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { Storage, ToolRegistration } from '@earendil-works/pi-durable'
import type { AssistantMessage, AssistantMessageEvent, Model, Models } from '@earendil-works/pi-ai'
import {
  createSessionHost,
  localDate,
  renderEnvironment,
  type AgentConfig,
  type AgentMonitorRow,
  type DurableSession,
  type LockRecord,
  type McpToolDeclaration,
  type ModelCatalog,
  type PromptBlockTexts,
  type PromptBlocksCtx,
  type PromptHost,
  type SessionHost,
  type SpawnedAgentRecord,
  type ToolHost
} from '@shuvix/agent-runtime/guest'
import { RpcChannel } from './channel'

const PORT = Number(process.env.SHUVIX_CHANNEL_PORT || '19001')
const EXPECTED_TOKEN = process.env.SHUVIX_CHANNEL_TOKEN || ''

interface CatalogModelSnapshot {
  provider: string
  id: string
  name: string
  api: string
  reasoning: boolean
  input: Array<'text' | 'image'>
  contextWindow: number
  maxTokens: number
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
}

interface CatalogProviderRow {
  id: string
  name: string
  displayName?: string
  isBuiltin: boolean
  isEnabled: boolean
  apiProtocol: string
  piProvider: string
}

interface CatalogSnapshot {
  models: CatalogModelSnapshot[]
  providers: CatalogProviderRow[]
}

interface McpResolvedServer {
  server: string
  description?: string
  declarations: McpToolDeclaration[]
}

function createRemoteStorage(rpc: RpcChannel, sessionId: string): Storage {
  const call = <T>(op: string, args: Record<string, unknown> = {}): Promise<T> =>
    rpc.call<T>(`storage.${op}`, { sessionId, ...args })

  return {
    async commit(batches, receive) {
      const { receipts, result } = await call<{
        receipts: Array<[number, number]>
        result: Awaited<ReturnType<Storage['commit']>>
      }>('commit', { batches })
      for (const [index, seq] of receipts) {
        receive(index, seq as never)
      }
      return result
    },
    mintId: () => call('mintId'),
    conversation: (id) => call('conversation', { id }),
    scanConversations: (query, limit, cursor) =>
      call('scanConversations', { query, limit, cursor }),
    entry: ((...args: unknown[]) => {
      if (args.length === 2) return call('entry', { id: args[0] })
      return call('entry', { conversationId: args[0], id: args[1] })
    }) as Storage['entry'],
    findLatestHeadMarker: (conversationId, atOrBeforeEntryId) =>
      call('findLatestHeadMarker', { conversationId, atOrBeforeEntryId }),
    scanEntries: (query, limit, cursor) => call('scanEntries', { query, limit, cursor }),
    task: (id) => call('task', { id }),
    scanTasks: (query, limit, cursor) => call('scanTasks', { query, limit, cursor }),
    submission: (id) => call('submission', { id }),
    scanSubmissions: (query, limit, cursor) => call('scanSubmissions', { query, limit, cursor }),
    submissionByRequest: (conversationId, requestId) =>
      call('submissionByRequest', { conversationId, requestId }),
    findDocument: (address, at) => call('findDocument', { address, at }),
    document: (id, at) => call('document', { id, at }),
    scanDocuments: (query, limit, cursor) => call('scanDocuments', { query, limit, cursor }),
    close: () => call('close')
  }
}

function resolveGuestPath(cwd: string, p: string): string {
  return isAbsolute(p) ? p : resolve(cwd, p)
}

interface HostBuiltinToolDecl {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___GLOBSTAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___GLOBSTAR___/g, '.*')
  return new RegExp(`^${escaped}$`)
}

function walkGuestFiles(rootDir: string, maxFiles = 2000): string[] {
  const out: string[] = []
  const skip = new Set(['node_modules', '.git', 'dist', 'out'])
  const visit = (dir: string): void => {
    if (out.length >= maxFiles) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (out.length >= maxFiles) return
      if (skip.has(name)) continue
      const full = resolve(dir, name)
      try {
        const st = statSync(full)
        if (st.isDirectory()) visit(full)
        else if (st.isFile()) out.push(full)
      } catch {
        // ignore unreadable entries
      }
    }
  }
  visit(rootDir)
  return out
}

async function buildGuestBuiltinTools(
  rpc: RpcChannel,
  sessionId: string,
  cwdOf: (sid: string) => string
): Promise<ToolRegistration[]> {
  const localTools: ToolRegistration[] = [
    {
      name: 'bash',
      description: 'Execute a shell command inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute via /bin/sh -c' },
          timeoutMs: { type: 'number', description: 'Optional timeout in ms (default 60000)' }
        },
        required: ['command']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { command: string; timeoutMs?: number }
        const cwd = cwdOf(sessionId)
        const timeout = Math.min(300_000, Math.max(1000, Number(args.timeoutMs) || 60_000))
        return await new Promise((resolveResult) => {
          execFile(
            '/bin/sh',
            ['-c', args.command],
            { cwd: existsSync(cwd) ? cwd : '/', timeout, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout, stderr) => {
              const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0
              const out = [stdout, stderr].filter(Boolean).join('\n').trim()
              const text = out ? `${out}\n\n[exitCode=${code}]` : `[exitCode=${code}]`
              resolveResult({
                output: [{ type: 'text', text }],
                isError: code !== 0
              })
            }
          )
        })
      }
    },
    {
      name: 'read',
      description: 'Read a text file inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'number' },
          limit: { type: 'number' }
        },
        required: ['path']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { path: string; offset?: number; limit?: number }
        if (typeof args.path === 'string' && /^(https?|shuvix):\/\//i.test(args.path.trim())) {
          const res = await rpc.call<{ output?: unknown; content?: unknown; isError?: boolean }>(
            'tools.executeHostBuiltin',
            {
              sessionId,
              toolName: 'read',
              args: rawArgs
            }
          )
          return {
            output: (res.output ?? res.content ?? []) as never,
            ...(res.isError ? { isError: true } : {})
          }
        }
        const target = resolveGuestPath(cwdOf(sessionId), args.path)
        const lines = readFileSync(target, 'utf8').split('\n')
        const start = Math.max(0, (args.offset ?? 1) - 1)
        const end = args.limit ? start + args.limit : lines.length
        return {
          output: [{ type: 'text', text: lines.slice(start, end).join('\n') }]
        }
      }
    },
    {
      name: 'write',
      description: 'Create or overwrite a text file inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' }
        },
        required: ['path', 'content']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { path: string; content: string }
        const target = resolveGuestPath(cwdOf(sessionId), args.path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, args.content, 'utf8')
        return {
          output: [{ type: 'text', text: `Wrote ${args.content.length} chars to ${target}` }]
        }
      }
    },
    {
      name: 'edit',
      description: 'Replace an exact text snippet in a file inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          oldText: { type: 'string' },
          newText: { type: 'string' }
        },
        required: ['path', 'oldText', 'newText']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { path: string; oldText: string; newText: string }
        const target = resolveGuestPath(cwdOf(sessionId), args.path)
        const src = readFileSync(target, 'utf8')
        if (!src.includes(args.oldText)) {
          return {
            output: [{ type: 'text', text: `oldText not found in ${target}` }],
            isError: true
          }
        }
        writeFileSync(target, src.replace(args.oldText, args.newText), 'utf8')
        return {
          output: [{ type: 'text', text: `Updated ${target}` }]
        }
      }
    },
    {
      name: 'move',
      description: 'Move or rename a file or directory inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' }
        },
        required: ['from', 'to']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { from: string; to: string }
        const cwd = cwdOf(sessionId)
        const src = resolveGuestPath(cwd, args.from)
        const dst = resolveGuestPath(cwd, args.to)
        mkdirSync(dirname(dst), { recursive: true })
        renameSync(src, dst)
        return { output: [{ type: 'text', text: `Moved ${src} -> ${dst}` }] }
      }
    },
    {
      name: 'delete',
      description: 'Delete a file or directory inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          recursive: { type: 'boolean' }
        },
        required: ['path']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { path: string; recursive?: boolean }
        const target = resolveGuestPath(cwdOf(sessionId), args.path)
        rmSync(target, { recursive: !!args.recursive, force: true })
        return { output: [{ type: 'text', text: `Deleted ${target}` }] }
      }
    },
    {
      name: 'ls',
      description: 'List files and directories inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' }
        }
      },
      execute: async (rawArgs) => {
        const args = (rawArgs ?? {}) as { path?: string }
        const target = resolveGuestPath(cwdOf(sessionId), args.path || '.')
        const entries = readdirSync(target).map((name) => {
          try {
            const st = statSync(resolve(target, name))
            return st.isDirectory() ? `${name}/` : name
          } catch {
            return name
          }
        })
        return {
          output: [{ type: 'text', text: entries.join('\n') || '(empty)' }]
        }
      }
    },
    {
      name: 'glob',
      description: 'Find files matching a glob pattern inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' }
        },
        required: ['pattern']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { pattern: string; path?: string }
        const root = resolveGuestPath(cwdOf(sessionId), args.path || '.')
        const re = globToRegExp(args.pattern)
        const files = walkGuestFiles(root)
          .map((f) => relative(root, f))
          .filter((rel) => re.test(rel))
          .slice(0, 200)
        return { output: [{ type: 'text', text: files.join('\n') || '(no matches)' }] }
      }
    },
    {
      name: 'grep',
      description:
        'Search file contents by regex or substring inside the Unkernel Linux environment.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' }
        },
        required: ['pattern']
      },
      execute: async (rawArgs) => {
        const args = rawArgs as { pattern: string; path?: string }
        const root = resolveGuestPath(cwdOf(sessionId), args.path || '.')
        const re = new RegExp(args.pattern)
        const matches: string[] = []
        const files = statSync(root).isFile() ? [root] : walkGuestFiles(root, 1000)
        for (const file of files) {
          if (matches.length >= 100) break
          try {
            const st = statSync(file)
            if (st.size > 512 * 1024) continue
            const lines = readFileSync(file, 'utf8').split('\n')
            for (let i = 0; i < lines.length; i++) {
              if (re.test(lines[i])) {
                matches.push(`${relative(root, file) || file}:${i + 1}: ${lines[i].slice(0, 240)}`)
                if (matches.length >= 100) break
              }
            }
          } catch {
            // ignore binary/unreadable
          }
        }
        return { output: [{ type: 'text', text: matches.join('\n') || '(no matches)' }] }
      }
    }
  ]

  // 从宿主机单一真源 toolRegistry 拉取：
  // 1) runtime 本地工具的权威描述与参数 Schema（避免两端漂移）；
  // 2) 所有 execution !== 'runtime' 的宿主机内置工具（零硬编码白名单，新增工具自动生效）。
  const [runtimeSpecs, hostBuiltins] = await Promise.all([
    rpc
      .call<
        Record<string, { description: string; parameters: Record<string, unknown> }>
      >('tools.listRuntimeSpecs', { sessionId })
      .catch(
        () => ({}) as Record<string, { description: string; parameters: Record<string, unknown> }>
      ),
    rpc
      .call<HostBuiltinToolDecl[]>('tools.listHostBuiltins', { sessionId })
      .catch(() => [] as HostBuiltinToolDecl[])
  ])

  const syncedLocalTools: ToolRegistration[] = localTools.map((tool) => {
    const spec = runtimeSpecs[tool.name]
    if (!spec) return tool
    return {
      ...tool,
      description: spec.description,
      parameters: spec.parameters as ToolRegistration['parameters']
    }
  })

  const hostProxyTools: ToolRegistration[] = hostBuiltins.map((decl) => ({
    name: decl.name,
    description: decl.description,
    parameters: decl.parameters as ToolRegistration['parameters'],
    execute: async (rawArgs) => {
      const res = await rpc.call<{ content?: unknown[]; output?: unknown[]; isError?: boolean }>(
        'tools.executeHostBuiltin',
        { sessionId, toolName: decl.name, args: rawArgs }
      )
      return {
        output: (res.output ?? res.content ?? []) as never,
        ...(res.isError ? { isError: true } : {})
      }
    }
  }))

  return [...syncedLocalTools, ...hostProxyTools]
}

function buildMcpProxyTools(
  rpc: RpcChannel,
  sessionId: string,
  serverName: string,
  declarations: readonly McpToolDeclaration[]
): ToolRegistration[] {
  return declarations.map((decl) => ({
    name: `mcp__${serverName}__${decl.name}`,
    description: decl.description ?? '',
    parameters: decl.inputSchema as ToolRegistration['parameters'],
    execute: async (rawArgs) => {
      const res = await rpc.call<{ content?: unknown[]; output?: unknown[]; isError?: boolean }>(
        'mcp.callTool',
        {
          sessionId,
          serverName,
          toolName: decl.name,
          args: rawArgs
        }
      )
      return {
        output: (res.output ?? res.content ?? []) as never,
        ...(res.isError ? { isError: true } : {})
      }
    }
  }))
}

function createGuestRuntime(rpc: RpcChannel): {
  host: SessionHost
  ensureViewForwarder: (session: DurableSession) => Promise<void>
  updateCatalog: (snap: CatalogSnapshot) => void
  setSessionCwd: (sessionId: string, cwd: string) => void
  dispose: () => Promise<void>
} {
  let catalog: CatalogSnapshot = { models: [], providers: [] }
  const sessionCwds = new Map<string, string>()
  const viewTeardowns = new Map<string, () => void>()

  const toModel = (m: CatalogModelSnapshot): Model<'openai-completions'> => ({
    id: m.id,
    name: m.name,
    api: (m.api as 'openai-completions') ?? 'openai-completions',
    provider: m.provider,
    baseUrl: 'https://host-channel.invalid',
    reasoning: m.reasoning,
    input: m.input,
    cost: m.cost,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens
  })

  const lookupModel = (provider: string, id: string): Model<'openai-completions'> | undefined => {
    const hit = catalog.models.find((m) => m.provider === provider && m.id === id)
    if (hit) return toModel(hit)
    return undefined
  }

  const doStream = (
    model: Model<never>,
    context: unknown,
    options?: unknown
  ): AsyncIterable<AssistantMessageEvent> & { result: () => Promise<AssistantMessage> } => {
    const stream = rpc.streamCall<AssistantMessageEvent>('models.stream', {
      provider: model.provider,
      modelId: model.id,
      context,
      options:
        options && typeof options === 'object'
          ? { reasoning: (options as { reasoning?: unknown }).reasoning }
          : undefined
    })
    let finalMsg: AssistantMessage | undefined
    return {
      async *[Symbol.asyncIterator]() {
        for await (const ev of stream) {
          if (ev.type === 'done') finalMsg = ev.message
          else if (ev.type === 'error') finalMsg = ev.error
          yield ev
        }
      },
      async result() {
        if (!finalMsg) {
          for await (const ev of stream) {
            if (ev.type === 'done') finalMsg = ev.message
            else if (ev.type === 'error') finalMsg = ev.error
          }
        }
        if (!finalMsg) throw new Error('Host model stream ended without a final message')
        return finalMsg
      }
    }
  }

  const remoteModels = {
    getProviders: () => [...new Set(catalog.models.map((m) => m.provider))],
    getProvider: () => undefined,
    getModels: (provider: string) =>
      catalog.models.filter((m) => m.provider === provider).map(toModel),
    getModel: (provider: string, id: string) => lookupModel(provider, id),
    getModelsOfType: (_type: string, provider?: string) =>
      (provider ? catalog.models.filter((m) => m.provider === provider) : catalog.models).map(
        toModel
      ),
    getModelOfType: (_type: string, provider: string, id: string) => lookupModel(provider, id),
    getAllModels: (provider?: string) =>
      (provider ? catalog.models.filter((m) => m.provider === provider) : catalog.models).map(
        toModel
      ),
    refresh: async () => {},
    checkAuth: async () => ({ authenticated: true }),
    getAvailable: async (provider?: string) =>
      (provider ? catalog.models.filter((m) => m.provider === provider) : catalog.models).map(
        toModel
      ),
    getAvailableOfType: async (_type: string, provider?: string) =>
      (provider ? catalog.models.filter((m) => m.provider === provider) : catalog.models).map(
        toModel
      ),
    getAllAvailable: async (provider?: string) =>
      (provider ? catalog.models.filter((m) => m.provider === provider) : catalog.models).map(
        toModel
      ),
    getAuth: async () => undefined,
    login: async () => {},
    logout: async () => {},
    stream: doStream as Models['stream'],
    streamSimple: doStream as Models['streamSimple'],
    complete: (async (m: Model<never>, c: unknown, o?: unknown) =>
      doStream(m, c, o).result()) as Models['complete'],
    completeSimple: (async (m: Model<never>, c: unknown, o?: unknown) =>
      doStream(m, c, o).result()) as Models['completeSimple'],
    streamDeferred: doStream as Models['streamDeferred'],
    fetchDeferred: async () => undefined,
    cancelDeferred: async () => {},
    generateImages: async () => ({ images: [] }),
    classify: async () => ({})
  } as unknown as Models

  const modelCatalog: ModelCatalog = {
    registry: {
      models: remoteModels,
      modelRefOf: (providerRowId: string, modelId: string) => {
        const row = catalog.providers.find((p) => p.id === providerRowId)
        if (!row) return undefined
        const model = lookupModel(row.piProvider, modelId)
        return model ? { provider: row.piProvider, id: model.id } : undefined
      }
    },
    port: {
      listProviders: () =>
        catalog.providers.map((p) => ({
          id: p.id,
          name: p.name,
          ...(p.displayName ? { displayName: p.displayName } : {}),
          isBuiltin: p.isBuiltin,
          isEnabled: p.isEnabled,
          apiKey: '',
          baseUrl: '',
          apiProtocol: p.apiProtocol
        })) as never
    }
  }

  const toolHost: ToolHost = {
    buildBuiltinTools: ({ sessionId }) =>
      buildGuestBuiltinTools(rpc, sessionId, (sid) => sessionCwds.get(sid) ?? '/home/user'),

    resolveAgentTools: async (request) => {
      const mcpServers = request.names
        .filter((n) => n.startsWith('mcp:'))
        .map((n) => n.slice('mcp:'.length))
      const resolved =
        mcpServers.length > 0
          ? await rpc.call<McpResolvedServer[]>('mcp.resolveDeclarations', {
              sessionId: request.sessionId,
              servers: mcpServers
            })
          : []
      return {
        mcp: resolved.map((s) => ({
          server: s.server,
          description: s.description,
          declarations: s.declarations,
          tools: buildMcpProxyTools(rpc, request.sessionId, s.server, s.declarations)
        })),
        sandboxed: false
      }
    },

    rebuildAgentTools: (record: LockRecord | SpawnedAgentRecord, context) => {
      const mcpEntries = Array.isArray(record.mcp)
        ? []
        : Object.entries(record.mcp ?? {}).map(([server, declarations]) => ({
            server,
            tools: buildMcpProxyTools(
              rpc,
              context.sessionId,
              server,
              declarations as readonly McpToolDeclaration[]
            )
          }))
      return {
        mcp: mcpEntries,
        ...(context.extraTools ? { extraTools: context.extraTools } : {})
      }
    },

    reconfigureAgentTools: async (request) => {
      const resolved =
        request.servers.length > 0
          ? await rpc.call<McpResolvedServer[]>('mcp.resolveDeclarations', {
              sessionId: request.sessionId,
              servers: request.servers
            })
          : []
      return {
        mcp: resolved.map((s) => ({
          server: s.server,
          description: s.description,
          declarations: s.declarations,
          tools: buildMcpProxyTools(rpc, request.sessionId, s.server, s.declarations)
        }))
      }
    }
  }

  const promptHost: PromptHost = {
    resolveProjectPrompt: (rootSessionId) =>
      rpc.call<string | null>('prompt.projectPrompt', { sessionId: rootSessionId }),
    resolveKnowledgeBases: (rootSessionId) =>
      rpc.call<string | null>('prompt.knowledgeBases', { sessionId: rootSessionId }),
    resolveBotContext: (rootSessionId, opts) =>
      rpc.call<string | null>('prompt.botContext', {
        sessionId: rootSessionId,
        compare: opts?.compare
      })
  }

  const promptBlocks = async (ctx: PromptBlocksCtx): Promise<PromptBlockTexts> => {
    const sid = ctx.rootSessionId ?? ctx.sessionId ?? ''
    const hostRes = sid
      ? await rpc.call<{ blocks: PromptBlockTexts; language?: string }>('prompt.blocks', ctx)
      : { blocks: {} as PromptBlockTexts, language: undefined }
    const guestCwd = ctx.cwd || (sid ? sessionCwds.get(sid) : undefined) || '/home/user'
    return {
      ...hostRes.blocks,
      environment: renderEnvironment(hostRes.language, {
        workingDirectory: guestCwd,
        platform: 'linux',
        shell: '/bin/sh',
        os: `${osType()} ${osRelease()} (Unkernel Wasm Linux)`,
        date: localDate()
      })
    }
  }

  const viewReadyPromises = new Map<string, Promise<void>>()

  const attachViewForwarder = (session: DurableSession): Promise<void> => {
    const existing = viewReadyPromises.get(session.sessionId)
    if (existing) return existing
    let alive = true
    let release: (() => void) | undefined
    let unsub: (() => void) | undefined
    viewTeardowns.set(session.sessionId, () => {
      alive = false
      viewReadyPromises.delete(session.sessionId)
      unsub?.()
      release?.()
    })
    const ready = session
      .projector()
      .then((proj) => {
        if (!alive) return
        const lease = proj.acquire()
        release = () => lease.release()
        // 挂载完成即推一次当前快照，避免订阅前刚落下的用户消息丢失
        if (lease.state.value) {
          rpc.notify('session.view', { sessionId: session.sessionId, view: lease.state.value })
        }
        unsub = lease.state.subscribe((view) => {
          if (!alive) return
          rpc.notify('session.view', { sessionId: session.sessionId, view })
        })
      })
      .catch((err: unknown) => {
        viewReadyPromises.delete(session.sessionId)
        rpc.notify('session.report', {
          sessionId: session.sessionId,
          error: `projector attach failed: ${err instanceof Error ? err.message : String(err)}`
        })
      })
    viewReadyPromises.set(session.sessionId, ready)
    return ready
  }

  const host = createSessionHost({
    models: remoteModels,
    modelCatalog,
    toolHost,
    promptHost,
    promptBlocks,
    resolveAgentConfig: async (sessionId, locked) => {
      const cfg = await rpc.call<AgentConfig>('session.resolveAgentConfig', { sessionId, locked })
      if (cfg.cwd) sessionCwds.set(sessionId, cfg.cwd)
      return cfg
    },
    onLockChange: (sessionId, locked) => {
      rpc.notify('session.lockChanged', { sessionId, locked })
    },
    onRunStateChange: (sessionId, state) => {
      rpc.notify('session.runStateChanged', { sessionId, state })
    },
    openStorage: async (sessionId) => createRemoteStorage(rpc, sessionId),
    storageExists: (sessionId) => rpc.call<boolean>('storage.exists', { sessionId }),
    deleteStorage: async (sessionId) => {
      await rpc.call('storage.delete', { sessionId })
    },
    isPinned: () => false,
    eventSink: {
      broadcast: (event) => {
        rpc.notify('session.runtimeEvent', { event })
      }
    },
    onSessionOpened: (session) => {
      void attachViewForwarder(session)
    },
    onSessionClosed: (sessionId, reason) => {
      viewTeardowns.get(sessionId)?.()
      viewTeardowns.delete(sessionId)
      rpc.notify('session.closed', { sessionId, reason })
    },
    today: () => localDate(),
    runtimeEnv: async (sessionId) => {
      const info = await rpc.call<{
        envId: string
        envName: string
        language?: string
        switched?: boolean
      }>('session.runtimeEnvInfo', { sessionId })
      const guestCwd = sessionCwds.get(sessionId) ?? '/home/user'
      return {
        id: info.envId,
        name: info.envName,
        details: renderEnvironment(info.language, {
          workingDirectory: guestCwd,
          platform: 'linux',
          shell: '/bin/sh',
          os: `${osType()} ${osRelease()} (Unkernel Wasm Linux)`,
          date: localDate()
        }),
        switched: info.switched
      }
    },
    onReport: (sessionId, error) => {
      let detail: string
      if (error instanceof Error) {
        detail = error.stack || error.message
      } else {
        try {
          detail = JSON.stringify(error)
        } catch {
          detail = String(error)
        }
      }
      rpc.notify('session.report', {
        sessionId,
        error: detail
      })
    },
    logger: {
      info: () => {},
      warn: (msg) => process.stderr.write(`[guest-runtime warn] ${msg}\n`),
      error: (msg) => process.stderr.write(`[guest-runtime error] ${msg}\n`)
    }
  })

  return {
    host,
    ensureViewForwarder: attachViewForwarder,
    updateCatalog: (snap) => {
      catalog = snap
    },
    setSessionCwd: (sessionId, cwd) => {
      sessionCwds.set(sessionId, cwd)
    },
    dispose: async () => {
      for (const off of viewTeardowns.values()) off()
      viewTeardowns.clear()
      await host.closeAll().catch(() => undefined)
    }
  }
}

const server = net.createServer((socket) => {
  let authed = false
  const rpc = new RpcChannel({
    writeLine: (line) => {
      socket.write(line + '\n')
    }
  })
  const runtime = createGuestRuntime(rpc)

  socket.setNoDelay(true)
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => rpc.feed(chunk))
  socket.on('close', () => {
    rpc.close('Host disconnected')
    void runtime.dispose()
  })

  const requireAuth = (): void => {
    if (!authed) throw new Error('Unauthenticated')
  }

  rpc.onRequest('guest.auth', (raw) => {
    const { token } = (raw ?? {}) as { token?: string }
    if (EXPECTED_TOKEN && token !== EXPECTED_TOKEN) {
      throw new Error('Invalid capability token')
    }
    authed = true
    return { ok: true, pid: process.pid, node: process.version }
  })

  rpc.onRequest('guest.ping', () => {
    requireAuth()
    return { ok: true, pid: process.pid, uptime: process.uptime() }
  })

  rpc.onRequest('guest.syncCatalog', (raw) => {
    requireAuth()
    runtime.updateCatalog(raw as CatalogSnapshot)
    return { ok: true }
  })

  rpc.onRequest('guest.session.prompt', async (raw) => {
    requireAuth()
    const { sessionId, text, cwd } = raw as { sessionId: string; text: string; cwd?: string }
    if (cwd) runtime.setSessionCwd(sessionId, cwd)
    const session = await runtime.host.open(sessionId)
    await runtime.ensureViewForwarder(session)
    return await session.submitUser(text)
  })

  rpc.onRequest('guest.session.createAgent', async (raw) => {
    requireAuth()
    const { sessionId, cwd } = raw as { sessionId: string; cwd?: string }
    if (cwd) runtime.setSessionCwd(sessionId, cwd)
    const session = await runtime.host.open(sessionId)
    await runtime.ensureViewForwarder(session)
    await session.createAgent()
    const lock = session.lock
    if (!lock) return null
    return (await session.agentInfo(lock.conversationId)) ?? null
  })

  rpc.onRequest('guest.session.abort', async (raw) => {
    requireAuth()
    const { sessionId } = raw as { sessionId: string }
    const session = runtime.host.get(sessionId)
    if (!session) return { ok: false }
    await session.abort()
    return { ok: true }
  })

  rpc.onRequest('guest.session.destroyAgent', async (raw) => {
    requireAuth()
    const { sessionId } = raw as { sessionId: string }
    const session = runtime.host.get(sessionId)
    if (!session) return { ok: false }
    await session.destroyAgent()
    return { ok: true }
  })

  rpc.onRequest('guest.session.rollbackTo', async (raw) => {
    requireAuth()
    const { sessionId, entryId, keep } = raw as {
      sessionId: string
      entryId: number
      keep?: boolean
    }
    const session = await runtime.host.peek(sessionId)
    if (!session) return { ok: false, reason: 'not_found' }
    return keep
      ? await session.rollbackTo(entryId, { keep: true })
      : await session.rollbackTo(entryId)
  })

  rpc.onRequest('guest.session.getRuntimeInfo', async (raw) => {
    requireAuth()
    const { sessionId } = raw as { sessionId: string }
    const session = runtime.host.get(sessionId)
    if (!session || session.closed) return null
    const lock = session.lock
    if (!lock) return null
    return (await session.agentInfo(lock.conversationId)) ?? null
  })

  rpc.onRequest('guest.session.monitorSnapshots', async () => {
    requireAuth()
    const rows: AgentMonitorRow[] = []
    for (const sid of runtime.host.openSessionIds()) {
      const s = runtime.host.get(sid)
      if (!s || s.closed) continue
      try {
        rows.push(...(await s.monitorSnapshot()))
      } catch {
        // skip closed/racing session
      }
    }
    return rows
  })

  rpc.onRequest('guest.session.close', async (raw) => {
    requireAuth()
    const { sessionId } = raw as { sessionId: string }
    await runtime.host.close(sessionId)
    return { ok: true }
  })
})

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write('WORKER_READY\n')
})
