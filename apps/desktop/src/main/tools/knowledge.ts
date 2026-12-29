/**
 * knowledge 工具（桌面注册）—— 复用 @shuvix/agent-runtime 的共享 createKnowledgeTool 内核。
 *
 * 检索、盘点、读条目，加把内容交给知识库管理员（`submit` / `organize` / `migrate`）。普通 agent 不知道库目录，
 * 只有管理员（`knowledge-writer` 临时会话）经资源根 `shuvix://knowledge/<base>/` 或库目录 cwd 改库。
 *
 * 后台队列（`knowledgeAgentManager`）：每个库一条临时会话 + 一条内存 FIFO；`submit` 入队即返回（异步收录、不回报
 * 原会话），`organize` / `migrate` 进同一队列串行跑、只等自己那一项收尾。收尾（盖章、文件夹描述、迁移删源文件）
 * 由任务闭包在队列轮到它、管理员轮次落定时执行，执行结果由宿主变更管线与 `knowledge.changed` 反映。
 */
import { rm } from 'node:fs/promises'
import {
  callOwnerOf,
  KNOWLEDGE_DESCRIPTION,
  KNOWLEDGE_TOOL_NAME,
  KNOWLEDGE_WRITER_PROFILE_NAME,
  KnowledgeParamsSchema,
  createKnowledgeTool
} from '@shuvix/agent-runtime'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import {
  getDesktopSecurityContext,
  resolveProjectConfig,
  TOOL_ABORTED,
  type ToolContext
} from '../services/toolContext'
import { agentActorOf, withCallAgent } from '../services/toolAgent'
import { registerBuiltinTool } from '../services/toolRegistry'
import {
  bundleFilePath,
  listBases,
  locateBundle,
  projectBaseNamed,
  recordFolderDescriptions,
  recordKnowledgeChange,
  resolveBase,
  scanBundle,
  searchBundle
} from '../services/knowledge'
import { knowledgeAgentManager } from '../services/knowledgeAgentManager'
import { controlPlaneFileSystemPort } from '../utils/toolUtils/controlPlaneFsPort'
import { t } from '../i18n'

/**
 * 工具只认 bundle 的绝对路径；宿主这边按它反查 bundle id（`projects/<id>` / `knowledge/<库名>`）。
 * locateBundle 收的是文件路径，拼上去的文件名只是个探针
 */
function bundleIdOf(dir: string): string | null {
  return locateBundle(`${dir.replace(/[/\\]+$/, '')}/probe.md`)?.bundle ?? null
}

export const makeKnowledgeTool = (ctx: ToolContext): ReturnType<typeof createKnowledgeTool> =>
  createKnowledgeTool({
    port: controlPlaneFileSystemPort,
    sessionId: ctx.sessionId,
    workingDirectory: resolveProjectConfig(ctx.sessionId).workingDirectory,
    // ctx.sessionId 恒为根会话 id（派生 agent 按根会话解析；管理员临时会话即它自己）
    resolveBase: (base) => resolveBase(ctx.sessionId, base),
    listBases: () => listBases(ctx.sessionId),
    scan: async (dir) => {
      const located = bundleIdOf(dir)
      if (!located) return { files: [], concepts: [], notes: [] }
      const { files, concepts, notes } = await scanBundle(located)
      return { files, concepts, notes }
    },
    search: (query, opts) => {
      const located = bundleIdOf(opts.bundleDir)
      return located ? searchBundle(located, query, { limit: opts.limit }) : Promise.resolve([])
    },
    // 提交者 = 发起这次调用的 agent（会话级装配的工具被同一会话的每个 agent 共用）
    actor: (call) => agentActorOf(withCallAgent(ctx, call)),
    now: () => new Date(),
    enqueueAdmin: knowledgeAgentManager.enqueue,
    // 管理员看得到库目录；它自己的 submit 一律拒
    isAdmin: (call) =>
      withCallAgent(ctx, call).agent?.profileName === KNOWLEDGE_WRITER_PROFILE_NAME,
    // 盖章是工具自己落盘（不经文件工具），所以变更管线要自己记一笔；正文那条路由 onFileChange 接
    // 异步收尾时原调用方的 agent 身份可能已变：一律用工具在 submit 时捕获好传进来的 `actor`，不再现算
    afterWrite: (e) => {
      const located = bundleIdOf(e.bundleDir)
      if (!located) return
      recordKnowledgeChange({
        bundle: located,
        path: e.path,
        op: 'Update',
        actor: e.actor
      })
    },
    // 管理员给文件夹写的描述：存进父目录的 index.md（项目库与 bot 库；别的库工具不会调到这里）
    saveFolderDescriptions: (e) => {
      const located = bundleIdOf(e.bundleDir)
      if (!located) return
      recordFolderDescriptions(located, e.folders, e.actor)
    },
    resolveProjectBase: async (project) => projectBaseNamed(ctx.sessionId, project),
    // 另一个项目的库不在本会话的权限表里：读、改各过一次路径门。给模型的话里只说「某项目的知识库」
    authorizeProjectBase: async (target, access, run) => {
      const config = resolveProjectConfig(ctx.sessionId)
      await getDesktopSecurityContext(ctx, () => config).enforcePath(access, target.dir, {
        toolCallId: run.toolCallId,
        ...(run.call ? callOwnerOf(run.call) : {}),
        toolName: KNOWLEDGE_TOOL_NAME,
        displayPath: `the knowledge base of ${target.label}`,
        ...(run.purpose ? { description: run.purpose } : {}),
        ...(run.signal ? { signal: run.signal } : {}),
        abortError: TOOL_ABORTED
      })
    },
    // 迁移收尾：管理员收下的条目从源库删掉。文件不经文件工具，所以变更管线自己记一笔（失效缓存 + 提交 + 事件）
    removeEntries: async (source, entries, { actor, movedTo }) => {
      const bundle = bundleIdOf(source.dir)
      if (!bundle) return entries.map((entry) => ({ entry, reason: 'its base was not found' }))
      const failed: Array<{ entry: string; reason: string }> = []
      for (const entry of entries) {
        try {
          await rm(bundleFilePath(bundle, entry))
          recordKnowledgeChange({ bundle, path: entry, op: 'Deletion', actor, movedTo })
        } catch (err) {
          // 只给错误码：message 里带着库目录，那不该进给模型的话
          const code = (err as NodeJS.ErrnoException).code
          failed.push({
            entry,
            reason: code ? `could not be deleted (${code})` : 'could not be deleted'
          })
        }
      }
      return failed
    },
    abortError: TOOL_ABORTED,
    label: t(BUILTIN_TOOL_PRESENTATIONS[KNOWLEDGE_TOOL_NAME].labelKey)
  })

registerBuiltinTool({
  name: KNOWLEDGE_TOOL_NAME,
  group: 'general',
  getLabel: () => t(BUILTIN_TOOL_PRESENTATIONS[KNOWLEDGE_TOOL_NAME].labelKey),
  getHint: () => t('tool.knowledgeHint'),
  factory: (ctx) => makeKnowledgeTool(ctx),
  presentation: BUILTIN_TOOL_PRESENTATIONS[KNOWLEDGE_TOOL_NAME].presentation,
  describe: () => ({
    description: KNOWLEDGE_DESCRIPTION,
    parameters: KnowledgeParamsSchema
  })
})
