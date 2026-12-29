/**
 * 工具输出落盘口（桌面）—— 截断 / 落盘的内核在 @shuvix/agent-runtime（`processToolOutput` /
 * `wrapDurableOutput`）。
 *
 * `tool_result` 属于执行面资源：经会话对应的 `ExecClient`（`shuvix-execd`）直接落盘到执行环境的
 * `shuvix://tool-result/<sessionId>/<fileName>`，并向模型返回逻辑资源定位符
 * `shuvix://tool-result/<fileName>`（不暴露物理路径、不把执行面大结果沉淀在控制面目录）。
 */
import { createHash } from 'node:crypto'
import { toolResultResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { SpillSink } from '@shuvix/agent-runtime'
import type { ExecClient } from '@shuvix/exec-client'
import { getDefaultExecClient } from '../execd/defaultExecClient'
import { isSafeSessionId } from '../paths'

const encoder = new TextEncoder()

/**
 * 落盘文件名。toolCallId 来自模型提供商（自定义的 OpenAI 兼容中转也算），不能原样拼进路径 ——
 * 带 `/` 或 `..` 的 id 会写出 tool_results 目录之外；只留字母、数字、`_`、`-`，截到一个正常长度。
 */
export function spillFileName(toolCallId: string): string {
  const safe = toolCallId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128)
  return `${safe || 'tool-call'}.txt`
}

/**
 * 本机 / 远端命令任务日志文件名。codemode 嵌套子调用生成的 toolCallId 带 `/c1`（供应商也可能带 `|` / `:`），
 * 直接拼 `${taskId}.log` 会把 `/` 当成不存在的子目录导致 ENOENT；清洗非法路径字符，超长时附带短 hash 防撞名。
 */
export function taskLogFileName(taskId: string): string {
  const safe = taskId.replace(/[^A-Za-z0-9_~-]/g, '_')
  if (safe.length > 160) {
    const hash = createHash('sha256').update(taskId).digest('hex').slice(0, 16)
    return `${safe.slice(0, 120)}_${hash}.log`
  }
  return `${safe || 'task'}.log`
}

/**
 * 桌面落盘口：经执行环境 `shuvix-execd` 写入 `shuvix://tool-result/<sessionId>/<spillId>.txt`，
 * 返回模型可直接用 `read` / `grep` 访问的逻辑 URI `shuvix://tool-result/<spillId>.txt`。
 * 写失败交回 null：内核据此降级为内存截断。
 */
export function desktopSpillSink(
  sessionId: string,
  getExecClient: () => Promise<ExecClient> = getDefaultExecClient
): SpillSink {
  return {
    async write(spillId, fullText) {
      if (!isSafeSessionId(sessionId)) return null
      try {
        const fileName = spillFileName(spillId)
        const execdUri = toolResultResourceUri(fileName, sessionId)
        const client = await getExecClient()
        await client.writeBytes(execdUri, encoder.encode(fullText), { createDirs: true })
        return { locator: toolResultResourceUri(fileName) }
      } catch {
        return null
      }
    }
  }
}
