/**
 * 桌面工具（ls / grep / glob）共享的 `shuvix://` 内部资源辅助函数：
 * 统一解析 URI、过 `object.type: resource` 门，并递归列举目录（绕开 shuvix-execd 与远端环境）。
 */
import {
  isShuvixUri,
  parseResourceUri,
  type ParsedResourceUri
} from '@shuvix/chat-protocol/resourceUri'
import { callOwnerOf, type ResourceGateway, type ToolCallScope } from '@shuvix/agent-runtime'
import { getDesktopResourceGateway } from '../services/resourceWiring'
import { getDesktopSecurityContext, TOOL_ABORTED, type ToolContext } from '../services/toolContext'

export { isShuvixUri }

export function parseDesktopResourceOrThrow(
  sessionId: string,
  raw: string
): { gateway: ResourceGateway; parsed: ParsedResourceUri } {
  const gateway = getDesktopResourceGateway(sessionId)
  const parsed = parseResourceUri(raw)
  if (!parsed) {
    throw new Error(`Invalid internal resource URI: ${raw}`)
  }
  if (!gateway.hasKind(parsed.kind)) {
    throw new Error(`Unsupported internal resource kind "${parsed.kind}": ${parsed.uri}`)
  }
  return { gateway, parsed }
}

/** 内部资源只读权限检查（ls / grep / glob 共用） */
export async function enforceDesktopResourceRead(
  ctx: ToolContext,
  raw: string,
  opts: {
    toolCallId: string
    toolName: string
    signal?: AbortSignal
    call?: ToolCallScope
  }
): Promise<ParsedResourceUri> {
  const { gateway, parsed } = parseDesktopResourceOrThrow(ctx.sessionId, raw)
  const facts = await gateway.describe(parsed, opts.call)
  if (!facts) return parsed
  await getDesktopSecurityContext(ctx).enforceResource('read', facts, {
    toolCallId: opts.toolCallId,
    ...callOwnerOf(opts.call),
    toolName: opts.toolName,
    displayPath: parsed.uri,
    abortError: TOOL_ABORTED,
    signal: opts.signal
  })
  return parsed
}

/** 递归列举内部资源目录中的文件（相对起点路径，POSIX 分隔符） */
export async function listResourceFilesRecursive(
  gateway: ResourceGateway,
  root: ParsedResourceUri,
  limit: number,
  call?: ToolCallScope
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = []
  let truncated = false

  const walk = async (cur: ParsedResourceUri, prefix: string): Promise<void> => {
    const entries = await gateway.list(cur, call)
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (files.length >= limit) {
        truncated = true
        return
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory) {
        const childRaw = `${cur.uri.replace(/\/+$/, '')}/${encodeURIComponent(entry.name)}`
        const childParsed = gateway.parse(childRaw)
        if (childParsed) {
          await walk(childParsed, rel)
          if (truncated) return
        }
      } else {
        files.push(rel)
      }
    }
  }

  await walk(root, '')
  return { files, truncated }
}

/** 轻量 glob → RegExp（支持 `**`、`*`、`?` 与 `{a,b}`，供内部资源 glob 使用） */
export function matchSimpleGlob(pattern: string, relPath: string): boolean {
  const normPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  let rx = '^'
  for (let i = 0; i < normPattern.length; i++) {
    const ch = normPattern[i]
    if (ch === '*') {
      if (normPattern[i + 1] === '*') {
        if (normPattern[i + 2] === '/') {
          rx += '(?:.*/)?'
          i += 2
        } else {
          rx += '.*'
          i += 1
        }
      } else {
        rx += '[^/]*'
      }
    } else if (ch === '?') {
      rx += '[^/]'
    } else if (ch === '{') {
      const close = normPattern.indexOf('}', i)
      if (close > i) {
        const alts = normPattern
          .slice(i + 1, close)
          .split(',')
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        rx += `(?:${alts.join('|')})`
        i = close
      } else {
        rx += '\\{'
      }
    } else {
      rx += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  rx += '$'
  const re = new RegExp(rx)
  // 若模式不含 `/`（如 `*.md`），同时支持按文件名匹配
  return re.test(relPath) || (!normPattern.includes('/') && re.test(relPath.split('/').pop() ?? ''))
}
