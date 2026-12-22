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
import type { FileToolDeps } from './fileToolSuite'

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

  // 若本地有物理路径，图片 / 富文档仍复用既有解码器（displayPath 保持为 shuvix:// URI，绝不泄露路径）
  const dec = deps.decoders
  const ext = extOfUri(parsed.uri)
  if (dec && resources.resolveLocalPath) {
    const localPath = await resources.resolveLocalPath(parsed, call)
    if (localPath) {
      if (dec.richExtensions?.has(ext) && dec.readRich) {
        return await dec.readRich(localPath, parsed.uri, st.size, signal)
      }
      if (dec.imageMimeByExt && ext in dec.imageMimeByExt && dec.readImage) {
        return await dec.readImage(localPath, parsed.uri, ext, st.size)
      }
      if (ext === '.doc' && dec.readLegacyDoc) {
        return await dec.readLegacyDoc(localPath, parsed.uri, st.size, signal)
      }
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
