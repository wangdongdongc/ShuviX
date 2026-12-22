/**
 * 内部资源提供者（ResourceProvider）与工具层网关（ResourceGateway）契约。
 *
 * 存储后端无关（Node-free）：本地 ~/.shuvix、应用包 Resources、未来远端 HTTP/Git/MCP 服务均实现
 * ResourceProvider，工具层与安全模块只看到规范化后的 `shuvix://` URI 与逻辑事实。
 */
import type { ParsedResourceUri, ResourceUriKind } from '@shuvix/chat-protocol/resourceUri'
import type { ToolCallScope } from '../tools/toolCall'

export interface ResourceCallContext {
  sessionId: string
  call?: ToolCallScope
  signal?: AbortSignal
}

export interface ResourceStat {
  isDirectory: boolean
  size: number
  /** 版本戳：本地为 mtimeMs 字符串，远程可为 ETag / commit SHA */
  version: string
  readonly: boolean
  mime?: string
}

export interface ResourceDirEntry {
  name: string
  isDirectory: boolean
}

export interface ResourceGrepMatch {
  /** 命中的规范化 shuvix:// URI */
  uri: string
  line: number
  text: string
}

export interface ResourceGrepResult {
  matches: ResourceGrepMatch[]
  truncated: boolean
}

export interface ResourceWriteReceipt {
  /** 写后新版本戳（用于刷新 fileTime，避免写后盖章导致陈旧误报） */
  version: string
  /** 宿主附给模型的回执说明（OKF 校验诊断、策略检查提示、bot 排期等） */
  note?: string | null
}

/** 上报给安全策略引擎（object.type: 'resource'）的逻辑事实 */
export interface ResourceSecurityFacts {
  kind: ResourceUriKind
  uri: string
  target: string
  relPath?: string
  readonly: boolean
  owned: boolean
  enabled: boolean
  /** 给询问卡片展示的人读名称（不含物理路径） */
  displayLabel: string
}

/** 单个资源种类的存储提供者（本地或远程） */
export interface ResourceProvider {
  readonly kind: ResourceUriKind

  describe(uri: ParsedResourceUri, ctx: ResourceCallContext): Promise<ResourceSecurityFacts | null>

  stat(uri: ParsedResourceUri, ctx: ResourceCallContext): Promise<ResourceStat | null>

  readTextLines(uri: ParsedResourceUri, ctx: ResourceCallContext): AsyncIterable<string>

  readBytes(uri: ParsedResourceUri, ctx: ResourceCallContext): Promise<Uint8Array>

  /** 可选：读取图片/PDF/Office 等富文档时，若本地有路径可交给既有解码器；远程可返回 undefined */
  resolveLocalPath?(uri: ParsedResourceUri, ctx: ResourceCallContext): Promise<string | null>

  list?(uri: ParsedResourceUri, ctx: ResourceCallContext): Promise<ResourceDirEntry[]>

  grep?(
    uri: ParsedResourceUri,
    opts: { pattern: string; include?: string; limit: number },
    ctx: ResourceCallContext
  ): Promise<ResourceGrepResult>

  write?(
    uri: ParsedResourceUri,
    content: string,
    ctx: ResourceCallContext
  ): Promise<ResourceWriteReceipt>

  move?(from: ParsedResourceUri, to: ParsedResourceUri, ctx: ResourceCallContext): Promise<void>

  delete?(uri: ParsedResourceUri, ctx: ResourceCallContext): Promise<void>

  /** 写前是否要求必须先读过才能覆盖已有文件（例如知识库条目防盲写覆盖） */
  refuseUnreadOverwrite?(uri: ParsedResourceUri, ctx: ResourceCallContext): boolean
}

/**
 * 注入给 fileToolSuite / ls / grep / glob 的会话绑定资源网关。
 * 屏蔽 sessionId 绑定与底层异常脱敏，工具层只传 URI 与操作。
 */
export interface ResourceGateway {
  parse(raw: string): ParsedResourceUri | null
  hasKind(kind: ResourceUriKind): boolean
  describe(uri: ParsedResourceUri, call?: ToolCallScope): Promise<ResourceSecurityFacts | null>
  stat(uri: ParsedResourceUri, call?: ToolCallScope): Promise<ResourceStat | null>
  readTextLines(uri: ParsedResourceUri, call?: ToolCallScope): AsyncIterable<string>
  readBytes(uri: ParsedResourceUri, call?: ToolCallScope): Promise<Uint8Array>
  resolveLocalPath?(uri: ParsedResourceUri, call?: ToolCallScope): Promise<string | null>
  list(uri: ParsedResourceUri, call?: ToolCallScope): Promise<ResourceDirEntry[]>
  grep(
    uri: ParsedResourceUri,
    opts: { pattern: string; include?: string; limit: number },
    call?: ToolCallScope
  ): Promise<ResourceGrepResult>
  write(
    uri: ParsedResourceUri,
    content: string,
    call?: ToolCallScope
  ): Promise<ResourceWriteReceipt>
  move(from: ParsedResourceUri, to: ParsedResourceUri, call?: ToolCallScope): Promise<void>
  delete(uri: ParsedResourceUri, call?: ToolCallScope): Promise<void>
  refuseUnreadOverwrite?(uri: ParsedResourceUri, call?: ToolCallScope): boolean
}
