/**
 * git 工具（桌面注册壳）—— **仅限控制面仓库使用**（OKF 知识库 / artifacts / widgets 等控制面目录）。
 *
 * 架构约束（Data Locality）：
 * - 绝不通过 `shuvix-execd` 把执行面 `.git/objects`、packfile 或工作树文件拉回控制面用 `isomorphic-git` 计算；
 * - 仅操作控制面本机文件系统（`nodeFs`）与控制面原生 HTTP（`createNodeGitHttpClient`）；
 * - 当目标路径属于执行面（本地项目工作目录、远程 Docker/SSH 执行面或 Unkernel VM）时，
 *   立即拒绝并返回明确说明，引导 agent 直接在执行环境内通过 `bash` 调用原生 `git` CLI。
 */
import * as nodeFs from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  createGitTool,
  buildGitToolDescription,
  buildGitParamsSchema,
  GIT_TOOL_NAME,
  type CallOwner,
  type GitAskReason,
  type GitAuthor,
  type GitEnv,
  type GitFsClient,
  createCredentialHttpClient
} from '@shuvix/agent-runtime'
import { t } from '../i18n'
import {
  TOOL_ABORTED,
  getDesktopSecurityContext,
  resolveProjectConfig,
  assertReadAllowed,
  assertWriteAllowed,
  type ToolContext
} from '../services/toolContext'
import { registerBuiltinTool } from '../services/toolRegistry'
import { createHttpCredentialAuthResolver } from '@shuvix/app-storage'
import { isInsideRootResolved } from '../utils/toolUtils/controlPlaneFsPort'
import {
  getShuvixConfigRoot,
  getShuvixKnowledgeRootDir,
  getUserKnowledgeRootDir
} from '../utils/paths'
import { createNodeGitHttpClient } from '../utils/nodeGitHttpClient'
import { toolRuntimeEnvId } from './toolExecEnv'

export const DESKTOP_GIT_DESCRIPTION = buildGitToolDescription().replace(
  'Prefer this tool over shell git.',
  'Control-plane only (OKF knowledge bases, artifacts, widgets). Unavailable for execution-plane project repositories — run native `git` commands via `bash` in the execution environment instead.'
)

export function controlPlaneGitUnavailableMessage(targetDir: string): string {
  return (
    `The built-in git tool is only available for control-plane repositories ` +
    `(such as OKF knowledge bases and artifacts) and cannot be used in the current execution environment ` +
    `(target: ${targetDir}). Run native \`git\` commands via \`bash\` in the execution environment instead.`
  )
}

/**
 * 内置 git 工具只服务控制面显式仓库根：知识库两个根（项目/bot 库与用户库）与 artifacts 根。
 * 用精确白名单 + realpath containment 判定，不再泛化到整个 `/config` 配置根或 `/data` 目录。
 */
export function isControlPlaneGitAllowed(sessionId: string, absDir: string): boolean {
  if (toolRuntimeEnvId(sessionId) !== HOST_ENVIRONMENT_ID) return false
  const roots = [
    getShuvixKnowledgeRootDir(),
    getUserKnowledgeRootDir(),
    join(getShuvixConfigRoot(), 'artifacts')
  ]
  return roots.some((root) => isInsideRootResolved(absDir, root))
}

/**
 * 校验本次 git 调用是否严格落在控制面仓库内：
 * - 非宿主运行环境（如 Unkernel / 远程挂载环境）一律不可用；
 * - 目标绝对路径必须属于上述显式控制面仓库根（含符号链接解析）。
 */
export function assertControlPlaneGitAllowed(sessionId: string, absDir: string): void {
  if (!isControlPlaneGitAllowed(sessionId, absDir)) {
    throw new Error(controlPlaneGitUnavailableMessage(absDir))
  }
}

/** 提取 gitconfig 文本 [user] 段的 name/email（简易 ini；不处理 include/includeIf 指令） */
function parseUserSection(content: string): Partial<GitAuthor> {
  const out: Partial<GitAuthor> = {}
  let inUser = false
  for (const raw of content.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      inUser = /^\[user\]$/i.test(line)
      continue
    }
    if (!inUser || line.startsWith('#') || line.startsWith(';')) continue
    const m = /^(name|email)\s*=\s*(.+)$/i.exec(line)
    if (!m) continue
    const value = m[2].trim().replace(/^"(.*)"$/, '$1')
    if (m[1].toLowerCase() === 'name') out.name ??= value
    else out.email ??= value
  }
  return out
}

/** commit author 回退：控制面 ~/.gitconfig 优先，其次 $XDG_CONFIG_HOME/git/config（对齐 git 优先级） */
async function globalGitAuthor(): Promise<GitAuthor | undefined> {
  const xdgBase = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  const candidates = [join(homedir(), '.gitconfig'), join(xdgBase, 'git', 'config')]
  const merged: Partial<GitAuthor> = {}
  for (const file of candidates) {
    try {
      const user = parseUserSection(await nodeFs.promises.readFile(file, 'utf8'))
      merged.name ??= user.name
      merged.email ??= user.email
    } catch {
      // 文件不存在/不可读：继续下一个候选
    }
    if (merged.name && merged.email) break
  }
  return merged.name && merged.email ? (merged as GitAuthor) : undefined
}

function createDesktopGitEnv(sessionId: string): GitEnv {
  return {
    fs: nodeFs as unknown as GitFsClient,
    dir: resolveProjectConfig(sessionId).workingDirectory,
    resolveAuthorFallback: globalGitAuthor
  }
}

/**
 * "dir" 参数解析：先判定是否落在控制面仓库——若属执行面则跳过路径询问，直接把 `abs` 交由
 * 紧随其后的 `validateTargetDir` 统一以 `isError: true` 拒绝（确保绝不弹路径询问且与缺省 `dir` 返回形态一致）；
 * 控制面路径则按该 action 的读/写语义过控制面会话权限表。
 */
function makeDesktopResolveDir(ctx: ToolContext) {
  return async (
    requested: string,
    opts: { action: string; mutates: boolean; toolCallId: string } & CallOwner
  ): Promise<string> => {
    const config = resolveProjectConfig(ctx.sessionId)
    const abs = resolve(config.workingDirectory, requested)
    if (!isControlPlaneGitAllowed(ctx.sessionId, abs)) {
      return abs
    }
    const guard = opts.mutates ? assertWriteAllowed : assertReadAllowed
    await guard(ctx, config, opts.toolCallId, GIT_TOOL_NAME, abs, requested, {
      taskId: opts.taskId,
      conversationId: opts.conversationId
    })
    return abs
  }
}

/**
 * 逐操作安全评估 —— 每个控制面 git 工具操作都上报（gitAction/force/delete 是客体属性，
 * 出厂没有 git 策略，全部默认放行；用户策略按这些属性自己挂门）。
 */
function makeDesktopAskOp(ctx: ToolContext) {
  return async (
    info: {
      action: string
      reason: GitAskReason | null
      force: boolean
      delete: boolean
      command: string
      toolCallId: string
    } & CallOwner
  ): Promise<void> => {
    await getDesktopSecurityContext(ctx).enforceGitOp(
      { gitAction: info.action, command: info.command, force: info.force, delete: info.delete },
      {
        toolCallId: info.toolCallId,
        taskId: info.taskId,
        conversationId: info.conversationId,
        toolName: GIT_TOOL_NAME,
        description: info.reason ? t(`tool.gitAsk.${info.reason}`) : undefined,
        abortError: TOOL_ABORTED,
        missingChannel: 'deny'
      }
    )
  }
}

registerBuiltinTool({
  name: GIT_TOOL_NAME,
  group: 'general',
  // 不在内置 default 档案的工具清单里；仅控制面角色（如 knowledge-writer 知识库管理员）使用
  getLabel: () => t('tool.gitLabel'),
  getHint: () => t('tool.gitHint'),
  factory: (ctx) =>
    createGitTool({
      getEnv: () => createDesktopGitEnv(ctx.sessionId),
      resolveDir: makeDesktopResolveDir(ctx),
      validateTargetDir: (dir) => {
        assertControlPlaneGitAllowed(ctx.sessionId, resolve(dir))
      },
      resolveHttp: async () =>
        createCredentialHttpClient(createNodeGitHttpClient(), {
          resolveAuthHeaders: createHttpCredentialAuthResolver({
            findAll: async () =>
              (await import('../dao/httpCredentialDao')).httpCredentialDao.findAll()
          })
        }),
      askOp: makeDesktopAskOp(ctx),
      abortError: TOOL_ABORTED,
      label: t('tool.gitLabel'),
      description: DESKTOP_GIT_DESCRIPTION
    }),
  presentation: {
    icon: 'GitBranch',
    iconColor: '#f59e0b'
  },
  describe: () => ({
    description: DESKTOP_GIT_DESCRIPTION,
    parameters: buildGitParamsSchema()
  })
})
