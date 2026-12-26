/**
 * iOS 安全策略宿主：只提供平台事实与执行点接线，策略装配、CEL、判定、询问和 Redaction
 * 参数还原全部复用 @shuvix/agent-runtime，不维护 iOS 专用规则或判定实现。
 */
import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable'
import {
  createSecurityContext,
  resolvePosixPath,
  restoreToolArguments,
  toolErrorResult,
  type EnforceOpts,
  type EnforceOutcome,
  type PermissionRequestEvent,
  type PermissionReviewAnswer,
  type RuntimeLogger,
  type SecurityContext,
  type SecurityHostProvider,
  type UserPolicyFile
} from '@shuvix/agent-runtime'
import {
  pathAclView,
  resourceAclView,
  sessionAclView,
  widgetAclView,
  type AclEntry
} from '@shuvix/chat-protocol/sessionAcl'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import { readIosBuiltinPolicyMd } from './iosBuiltinRegistries'
import { iosShellParser } from './iosShellParser'

export interface IosSecurityHostPaths {
  skillsDirs?: string[]
  botsDir?: string
  shuvixConfigDirs?: string[]
  builtinKnowledgeDir?: string
  sessionArtifactsDir?: string
  dailyDir?: string
  trackingDir?: string
}

export interface IosSecurityDeps {
  sessionId: string
  workspaceDir: string
  hostPaths?: IosSecurityHostPaths
  language: () => string
  aclEntries: () => AclEntry[]
  persistGrant: (mode: 'read' | 'write', path: string) => void
  /** 会话权限表的「允许并记住」（`ask-on-session-access`）：写 kind:'session' 的 ACL 行 */
  persistSessionGrant?: (mode: 'read' | 'write', sessionId: string) => void
  requestUserInput: (request: InputRequest) => Promise<InputResponse>
  isDirectory: (path: string) => Promise<boolean>
  getUserPolicies?: () => UserPolicyFile[]
  isPolicyDisabled?: (objectId: string) => boolean
  /** 询问点自动审查接缝（共享 createPermissionReviewService.reviewPermissionRequest）；省略 = 不审查直接问人 */
  onPermissionRequest?: (
    event: PermissionRequestEvent,
    signal?: AbortSignal
  ) => Promise<PermissionReviewAnswer | null>
  /** 是不是判定型 hook 派出的审查档案：审查员自己的工具调用不弹卡、不送审查，ask 一律 fail-closed */
  isReviewerProfile?: (profileName: string) => boolean
  /** 按 durable 对话 id 认出本次调用的 agent（`DurableSession.agentIdentity`）；认不出返回 undefined */
  agentIdentityOf?: (
    conversationId: number | undefined
  ) => { profileName: string; kind: 'root' | 'spawned' } | undefined
  logger: RuntimeLogger
}

export function createIosSecurityContext(deps: IosSecurityDeps): SecurityContext {
  const baseProvider: SecurityHostProvider = {
    host: 'ios',
    pathSep: '/',
    getVars: () => {
      const entries = deps.aclEntries()
      const paths = pathAclView(entries)
      const sessions = sessionAclView(entries)
      const widgets = widgetAclView(entries)
      const resources = resourceAclView(entries)
      return {
        workspace: deps.workspaceDir,
        toolResultsBase: '/tmp',
        skillsDirs: deps.hostPaths?.skillsDirs ?? [],
        botsDir: deps.hostPaths?.botsDir ?? '',
        shuvixConfigDirs: deps.hostPaths?.shuvixConfigDirs ?? [],
        builtinKnowledgeDir: deps.hostPaths?.builtinKnowledgeDir ?? '',
        sessionArtifactsDir: deps.hostPaths?.sessionArtifactsDir ?? '',
        home: '/root',
        systemDirs: [],
        now: new Date().toISOString(),
        dailyDir: deps.hostPaths?.dailyDir ?? '',
        trackingDir: deps.hostPaths?.trackingDir ?? '',
        aclRead: paths.read,
        aclWrite: paths.write,
        aclSessionRead: sessions.read,
        aclSessionWrite: sessions.write,
        aclWidgetRead: widgets.read,
        aclWidgetWrite: widgets.write,
        aclResourceRead: resources.read,
        aclResourceWrite: resources.write
      }
    },
    getLanguage: deps.language,
    readBuiltinPolicyMd: readIosBuiltinPolicyMd,
    ...(deps.getUserPolicies ? { getUserPolicies: deps.getUserPolicies } : {}),
    ...(deps.isPolicyDisabled
      ? {
          isPolicyDisabled: (policy) =>
            Boolean(policy.objectId && deps.isPolicyDisabled!(policy.objectId))
        }
      : {}),
    isDirectory: deps.isDirectory,
    persistGrant: deps.persistGrant,
    ...(deps.persistSessionGrant ? { persistSessionGrant: deps.persistSessionGrant } : {}),
    requestUserInput: deps.requestUserInput,
    shellParser: iosShellParser,
    logger: deps.logger,
    ...(deps.onPermissionRequest ? { onPermissionRequest: deps.onPermissionRequest } : {})
  }

  const environment = {
    host: 'ios' as const,
    platform: 'linux' as const,
    workspaceDir: deps.workspaceDir
  }
  type CallAgent = { profileName: string; kind: 'root' | 'spawned' }
  const contextFor = (agent: CallAgent | undefined): SecurityContext => {
    const provider: SecurityHostProvider =
      agent && agent.kind === 'spawned' && deps.isReviewerProfile?.(agent.profileName)
        ? { ...baseProvider, onPermissionRequest: undefined, requestUserInput: undefined }
        : baseProvider
    return createSecurityContext(
      {
        kind: 'agent',
        sessionId: deps.sessionId,
        agentKind: agent?.kind ?? 'root',
        profileName: agent?.profileName ?? 'work'
      },
      environment,
      provider
    )
  }

  const base = contextFor(undefined)
  const forCall = (opts?: EnforceOpts): SecurityContext => {
    if (!deps.agentIdentityOf) return base
    const agent = deps.agentIdentityOf(opts?.conversationId)
    return agent ? contextFor(agent) : base
  }
  return {
    evaluate: (action, object, opts) => base.evaluate(action, object, opts),
    evaluateReadOnly: (action, object, opts) => base.evaluateReadOnly(action, object, opts),
    judgeGate: (action, object, opts) => base.judgeGate(action, object, opts),
    enforcePath: (mode, resolvedPath, opts) => forCall(opts).enforcePath(mode, resolvedPath, opts),
    enforceCommand: (object, opts) => forCall(opts).enforceCommand(object, opts),
    enforceGitOp: (object, opts) => forCall(opts).enforceGitOp(object, opts),
    enforceDatabase: (object, opts) => forCall(opts).enforceDatabase(object, opts),
    enforceUrl: (object, opts) => forCall(opts).enforceUrl(object, opts),
    enforceSession: (mode, object, opts) => forCall(opts).enforceSession(mode, object, opts),
    enforceWidget: (mode, object, opts) => forCall(opts).enforceWidget(mode, object, opts),
    enforceLibrary: (object, opts) => forCall(opts).enforceLibrary(object, opts),
    enforceResource: (mode, object, opts) => forCall(opts).enforceResource(mode, object, opts),
    enforceExtension: (object, opts) => forCall(opts).enforceExtension(object, opts),
    enforceChannel: (object, opts) => forCall(opts).enforceChannel(object, opts),
    enforceInvocation: (opts) => forCall(opts).enforceInvocation(opts)
  }
}

export interface IosToolWrapperDeps {
  sessionId: string
  workspaceDir: string | (() => string)
  /** 可选：将 Guest 挂载路径（`/workspace/<mountKey>/…`）映射回宿主机原生路径用于 ACL / 安全策略判定 */
  mapGuestPath?: (guestPath: string) => string
  redaction: () => Parameters<typeof restoreToolArguments>[1]['redaction']
  security: (workspaceDir: string) => SecurityContext
  realPath: (path: string) => Promise<string>
  onRedactionError: (message: string) => void
  onPathError: (message: string) => void
}

const READ_PATH_TOOLS = new Set(['read', 'ls', 'grep', 'glob'])
const WRITE_PATH_TOOLS = new Set(['write', 'edit', 'delete'])

function feedbackResult(outcome: EnforceOutcome): ToolExecutionResult | undefined {
  return outcome.status === 'feedback'
    ? {
        output: [
          {
            type: 'text',
            text: `Tool was not executed. User responded with feedback instead:\n${outcome.text}`
          }
        ]
      }
    : undefined
}

/**
 * 统一执行顺序：restore → L1 invocation → path/command PEP → 原工具。
 * 外层 Object.create 保留工具元数据；策略拒绝转成工具错误，用户中止仍原样抛出。
 */
export function wrapIosTool(tool: ToolRegistration, deps: IosToolWrapperDeps): ToolRegistration {
  const toolName = tool.name ?? ''
  const execute: ToolRegistration['execute'] = async (rawArgs, api, context) => {
    // Pin the workspace once per tool call so authorization checks and the actual execution
    // resolve every relative target against the same directory even if the project path changes.
    const workspaceDir =
      typeof deps.workspaceDir === 'function' ? deps.workspaceDir() : deps.workspaceDir
    const mapToHost = (p: string): string => (deps.mapGuestPath ? deps.mapGuestPath(p) : p)
    const securityWorkspaceDir = mapToHost(workspaceDir)
    try {
      const restoredArgs = await restoreToolArguments(rawArgs, {
        redaction: deps.redaction(),
        sessionId: deps.sessionId,
        toolName,
        prepareCommand: iosShellParser.ensureReady,
        onError: deps.onRedactionError
      })
      if ('blocked' in restoredArgs) return restoredArgs.blocked

      const args = restoredArgs.args as Record<string, unknown>
      const security = deps.security(securityWorkspaceDir)
      const opts: EnforceOpts = {
        toolCallId: api.callId,
        ...(api.taskId === undefined ? {} : { taskId: api.taskId }),
        ...(api.conversationId === undefined ? {} : { conversationId: api.conversationId }),
        toolName,
        ...(typeof args.action === 'string' ? { operation: args.action } : {}),
        ...(restoredArgs.restored.length > 0 ? { restored: restoredArgs.restored } : {}),
        abortError: 'Aborted',
        signal: context.abortSignal,
        onOther: 'return'
      }
      const invocation = await security.enforceInvocation(opts)
      const invocationFeedback = feedbackResult(invocation)
      if (invocationFeedback) return invocationFeedback

      const absolute = (path: unknown): string =>
        resolvePosixPath(workspaceDir, typeof path === 'string' ? path : '')
      const guardPath = async (mode: 'read' | 'write', path: unknown): Promise<void> => {
        const requestedPath = absolute(path)
        let resolvedPath = requestedPath
        try {
          // ExecClient 的 realpath 是异步的；在异步 PEP 边界先解析，再交给同步 CEL。
          resolvedPath = await deps.realPath(requestedPath)
        } catch (error) {
          deps.onPathError(
            `session ${deps.sessionId}: cannot resolve ${requestedPath}; judging the requested path: ${String(error)}`
          )
        }
        const hostResolvedPath = mapToHost(resolvedPath)
        await security.enforcePath(mode, hostResolvedPath, {
          ...opts,
          displayPath: typeof path === 'string' ? path : requestedPath,
          requestedPath: mapToHost(requestedPath),
          onOther: 'throw'
        })
      }

      if (toolName === 'bash') {
        const commandOutcome = await security.enforceCommand(
          {
            command: typeof args.command === 'string' ? args.command : '',
            channel: 'bash',
            cwd: mapToHost(args.cwd ? absolute(args.cwd) : workspaceDir),
            // Unkernel 是独立执行隔离单元，不是 macOS Seatbelt，也不是未圈住的宿主 shell。
            sandboxed: true,
            unconfinedReason: 'remote'
          },
          opts
        )
        const commandFeedback = feedbackResult(commandOutcome)
        if (commandFeedback) return commandFeedback
      } else if (READ_PATH_TOOLS.has(toolName)) {
        await guardPath('read', args.path ?? workspaceDir)
      } else if (WRITE_PATH_TOOLS.has(toolName)) {
        await guardPath('write', args.path)
      } else if (toolName === 'move') {
        await guardPath('write', args.from)
        await guardPath('write', args.to)
      }

      const executionArgs: Record<string, unknown> = { ...args }
      if (toolName === 'bash') {
        executionArgs.cwd = args.cwd ? absolute(args.cwd) : workspaceDir
      } else if (READ_PATH_TOOLS.has(toolName) || WRITE_PATH_TOOLS.has(toolName)) {
        executionArgs.path = absolute(args.path ?? workspaceDir)
      } else if (toolName === 'move') {
        executionArgs.from = absolute(args.from)
        executionArgs.to = absolute(args.to)
      }

      return await tool.execute(executionArgs, api, context)
    } catch (error) {
      if (context.abortSignal?.aborted) throw error
      return toolErrorResult(error)
    }
  }

  const wrapped = Object.create(tool) as ToolRegistration
  Object.defineProperty(wrapped, 'execute', {
    value: execute,
    writable: true,
    enumerable: true,
    configurable: true
  })
  return wrapped
}
