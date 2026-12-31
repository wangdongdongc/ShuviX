/**
 * 文件工具的 `shuvix://` 内部资源操作适配 —— 将 ResourceGateway 桥接到共享的
 * readTextContent / readDirContent / applyWrite / applyEdit 内核，使内部资源
 * （无论本地或远端）与普通文件共享同一套行号分页、模糊替换、diff 预览与陈旧校验。
 */
import type { ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type {
  EditToolDetails,
  ReadToolDetails,
  WriteToolDetails
} from '@shuvix/chat-protocol/types/chatMessage'
import type { FileStat, FileSystemPort, WriteAskHook } from '../fileTools/port'
import { readDirContent, readTextContent } from '../fileTools/read'
import { applyWrite } from '../fileTools/write'
import { applyEdit } from '../fileTools/edit'
import type {
  ResourceGateway,
  ResourceSecurityFacts,
  ResourceStat,
  ResourceWriteReceipt
} from '../resources'
import type { AccessMode } from '../security/types'
import { callOwnerOf, type ToolCallScope } from './toolCall'
import type { ToolResult } from './toolResult'
import { UNSUPPORTED_SUFFIX, type FileToolDeps } from './fileToolSuite'

const decoder = new TextDecoder('utf-8')

function toFileStat(st: ResourceStat): FileStat {
  const num = Number(st.version)
  return {
    isFile: !st.isDirectory,
    isDirectory: st.isDirectory,
    size: st.size,
    mtimeMs: Number.isFinite(num) ? num : 0
  }
}

/** 解析并校验 `shuvix://` URI；不合法或宿主未注册该种类时直接抛错（绝不回落本地路径） */
export function resolveResourceUriOrThrow(
  resources: ResourceGateway | undefined,
  raw: string
): ParsedResourceUri {
  if (!resources) {
    throw new Error(`Internal resource URIs are not supported here: ${raw}`)
  }
  const parsed = resources.parse(raw)
  if (!parsed) {
    throw new Error(`Invalid internal resource URI: ${raw}`)
  }
  if (!resources.hasKind(parsed.kind)) {
    throw new Error(`Unsupported internal resource kind "${parsed.kind}": ${parsed.uri}`)
  }
  return parsed
}

/** 内部资源安全检查（read / delete / move 使用；write / edit 在 apply 层带 diff 预览时调用） */
export async function enforceResourceSecurity(
  deps: FileToolDeps,
  mode: AccessMode,
  parsed: ParsedResourceUri,
  opts: {
    toolCallId: string
    toolName: string
    signal?: AbortSignal
    call?: ToolCallScope
    preview?: { kind: 'diff'; path: string; diff: string; isNewFile?: boolean }
  }
): Promise<ResourceSecurityFacts | null> {
  const resources = deps.resources!
  const facts = await resources.describe(parsed, opts.call)
  if (!facts) {
    if (mode === 'write') {
      throw new Error(`Resource target not found or not writable: ${parsed.uri}`)
    }
    return null
  }
  if (mode === 'write' && facts.readonly) {
    throw new Error(`Cannot modify read-only resource: ${parsed.uri}`)
  }
  await deps.security.enforceResource(mode, facts, {
    toolCallId: opts.toolCallId,
    ...callOwnerOf(opts.call),
    toolName: opts.toolName,
    displayPath: parsed.uri,
    ...(opts.preview ? { preview: opts.preview } : {}),
    abortError: deps.abortError ?? 'Aborted',
    signal: opts.signal
  })
  return facts
}

/** 把单次调用的 ResourceGateway 适配为 FileSystemPort，供共享内核使用 */
function makeResourcePort(
  resources: ResourceGateway,
  parsed: ParsedResourceUri,
  call?: ToolCallScope,
  onReceipt?: (receipt: ResourceWriteReceipt) => void
): FileSystemPort {
  return {
    stat: async () => {
      const st = await resources.stat(parsed, call)
      return st ? toFileStat(st) : null
    },
    readTextLines: () => resources.readTextLines(parsed, call),
    readFile: async () => {
      const bytes = await resources.readBytes(parsed, call)
      return decoder.decode(bytes)
    },
    readBytes: async (_p, offset, length) => {
      const bytes = await resources.readBytes(parsed, call)
      return bytes.subarray(offset, offset + length)
    },
    writeFile: async (_p, content) => {
      const receipt = await resources.write(parsed, content, call)
      onReceipt?.(receipt)
    },
    readdir: () => resources.list(parsed, call)
  }
}

function makeResourceWriteAsk(
  deps: FileToolDeps,
  toolName: string,
  toolCallId: string,
  parsed: ParsedResourceUri,
  signal?: AbortSignal,
  call?: ToolCallScope
): WriteAskHook {
  return async ({ diff, isNewFile }) => {
    await enforceResourceSecurity(deps, 'write', parsed, {
      toolCallId,
      toolName,
      signal,
      call,
      preview: { kind: 'diff', path: parsed.uri, diff, isNewFile }
    })
  }
}

function extOfUri(uri: string): string {
  const dot = uri.lastIndexOf('.')
  const slash = uri.lastIndexOf('/')
  return dot > slash ? uri.slice(dot).toLowerCase() : ''
}

export async function readResourceContent(
  deps: FileToolDeps,
  parsed: ParsedResourceUri,
  params: { path: string; offset?: number; limit?: number },
  signal?: AbortSignal,
  call?: ToolCallScope
): Promise<ToolResult<ReadToolDetails>> {
  const resources = deps.resources!
  const abortError = deps.abortError ?? 'Aborted'
  if (signal?.aborted) throw new Error(abortError)

  const st = await resources.stat(parsed, call)
  if (!st) {
    throw new Error(`Resource not found: ${parsed.uri}`)
  }

  const port = makeResourcePort(resources, parsed, call)
  const displayParams = { ...params, path: parsed.uri }

  if (st.isDirectory) {
    return await readDirContent(port, parsed.uri, displayParams)
  }

  // 图片分支：
  // - 远端执行面上的 `shuvix://tool-result/...` 直接把 URI 交给 execd 原生解码（大图不跨网整拉，保留优化）；
  // - 其余内部资源（知识库、内置技能、组件、artifacts、注册表等）统一经 Provider `readBytes` 取字节，
  //   交给宿主 `readImageBytes` 本地解码，绝不把控制面物理路径发给会话执行端 `readImage`；
  // - 仅在宿主未提供 `readImageBytes` 时才回退 `resolveLocalPath` + `readImage`。
  const dec = deps.decoders
  const ext = extOfUri(parsed.uri)
  if (dec?.imageMimeByExt && ext in dec.imageMimeByExt) {
    if (parsed.kind === 'tool-result' && dec.readImage) {
      return await dec.readImage(parsed.uri, parsed.uri, ext, st.size, signal)
    }
    if (dec.readImageBytes) {
      const bytes = await resources.readBytes(parsed, call)
      const res = await dec.readImageBytes(bytes, parsed.uri, ext, signal)
      deps.recordResourceVersion?.(parsed.uri, st.version)
      deps.guards.recordRead(parsed.uri)
      return res
    }
    if (dec.readImage && resources.resolveLocalPath) {
      const localPath = await resources.resolveLocalPath(parsed, call)
      if (localPath) {
        return await dec.readImage(localPath, parsed.uri, ext, st.size, signal)
      }
    }
  }

  // shuvix://tool-result/... 位于执行面：优先走执行面原生 fs.read_text，避免分页跳过前 N 行时跨网拉流
  if (parsed.kind === 'tool-result') {
    if (dec?.knownBinaryExtensions?.has(ext)) {
      throw new Error(`Unsupported format (${ext}): ${parsed.uri}${UNSUPPORTED_SUFFIX}`)
    }
    if (dec?.readText) {
      const res = await dec.readText(parsed.uri, parsed.uri, params, st.size, signal)
      if (res === 'binary') {
        throw new Error(
          `Unsupported format (${ext || 'binary'}): ${parsed.uri}${UNSUPPORTED_SUFFIX}`
        )
      }
      deps.recordResourceVersion?.(parsed.uri, st.version)
      deps.guards.recordRead(parsed.uri)
      return res
    }
  }

  const result = await readTextContent(port, parsed.uri, displayParams, st.size)
  deps.recordResourceVersion?.(parsed.uri, st.version)
  deps.guards.recordRead(parsed.uri)
  return result
}

export async function writeResourceContent(
  deps: FileToolDeps,
  parsed: ParsedResourceUri,
  args: {
    toolCallId: string
    toolName: string
    content: string
    signal?: AbortSignal
    call?: ToolCallScope
  }
): Promise<{ result: ToolResult<WriteToolDetails>; note: string | null }> {
  const resources = deps.resources!
  let receipt: ResourceWriteReceipt | undefined
  const port = makeResourcePort(resources, parsed, args.call, (r) => {
    receipt = r
    if (r.version) deps.recordResourceVersion?.(parsed.uri, r.version)
  })
  const refuseUnreadOverwrite = resources.refuseUnreadOverwrite?.(parsed, args.call) ?? false
  const result = await applyWrite(
    port,
    deps.guards,
    parsed.uri,
    { path: parsed.uri, content: args.content },
    makeResourceWriteAsk(deps, args.toolName, args.toolCallId, parsed, args.signal, args.call),
    { refuseUnreadOverwrite }
  )
  return { result, note: receipt?.note ?? null }
}

export async function editResourceContent(
  deps: FileToolDeps,
  parsed: ParsedResourceUri,
  args: {
    toolCallId: string
    toolName: string
    oldText: string
    newText: string
    signal?: AbortSignal
    call?: ToolCallScope
  }
): Promise<{ result: ToolResult<EditToolDetails>; note: string | null }> {
  const resources = deps.resources!
  let receipt: ResourceWriteReceipt | undefined
  const port = makeResourcePort(resources, parsed, args.call, (r) => {
    receipt = r
    if (r.version) deps.recordResourceVersion?.(parsed.uri, r.version)
  })
  const result = await applyEdit(
    port,
    deps.guards,
    parsed.uri,
    { path: parsed.uri, oldText: args.oldText, newText: args.newText },
    makeResourceWriteAsk(deps, args.toolName, args.toolCallId, parsed, args.signal, args.call)
  )
  return { result, note: receipt?.note ?? null }
}

/** 内部资源 move 合法性校验（与 checkMove 同口径） */
export async function checkResourceMove(
  resources: ResourceGateway,
  from: ParsedResourceUri,
  to: ParsedResourceUri,
  call?: ToolCallScope
): Promise<ResourceStat> {
  if (from.uri === to.uri) {
    throw new Error(`Not moved: ${from.uri} and ${to.uri} are the same path.`)
  }
  const source = await resources.stat(from, call)
  if (!source) {
    throw new Error(`Not moved: ${from.uri} does not exist.`)
  }
  const caseOnly = from.uri.toLowerCase() === to.uri.toLowerCase()
  if (!caseOnly && (await resources.stat(to, call))) {
    throw new Error(
      `Not moved: ${to.uri} already exists. move never replaces anything — pick another destination, or delete ${to.uri} first.`
    )
  }
  if (source.isDirectory && to.uri.startsWith(`${from.uri}/`)) {
    throw new Error(
      `Not moved: ${to.uri} is inside ${from.uri} — a directory cannot be moved into itself.`
    )
  }
  return source
}

/** 内部资源 delete 合法性校验（与 checkDelete 同口径） */
export async function checkResourceDelete(
  deps: FileToolDeps,
  parsed: ParsedResourceUri,
  call?: ToolCallScope
): Promise<ResourceStat> {
  const resources = deps.resources!
  const st = await resources.stat(parsed, call)
  if (!st) {
    throw new Error(`Not deleted: ${parsed.uri} does not exist.`)
  }
  if (st.isDirectory) {
    const entries = await resources.list(parsed, call)
    if (entries.length > 0) {
      throw new Error(
        `Not deleted: ${parsed.uri} is a directory with ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'} in it. delete removes only files and empty directories — delete or move what is inside first.`
      )
    }
  } else if (deps.guards.hasReadTime(parsed.uri)) {
    await deps.guards.assertNotModifiedSinceRead(parsed.uri)
  }
  return st
}
