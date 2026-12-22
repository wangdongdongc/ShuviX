/**
 * 桌面内部资源注册表（ResourceRegistry）—— 按 kind 路由到对应 ResourceProvider，
 * 并在边界处统一脱敏底层异常（确保物理路径与内网地址永不进入模型上下文）。
 */
import {
  parseResourceUri,
  type ParsedResourceUri,
  type ResourceUriKind
} from '@shuvix/chat-protocol/resourceUri'
import {
  isResourceError,
  ResourceError,
  type ResourceCallContext,
  type ResourceDirEntry,
  type ResourceGateway,
  type ResourceGrepResult,
  type ResourceProvider,
  type ResourceSecurityFacts,
  type ResourceStat,
  type ResourceWriteReceipt,
  type ToolCallScope
} from '@shuvix/agent-runtime'
import { createLogger } from '../../logger'

const log = createLogger('ResourceRegistry')

function errnoCodeOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return String((err as { code: unknown }).code)
  }
  return undefined
}

/** 统一包装底层异常：保留 ResourceError，屏蔽其余异常里可能含有的本地路径或远端内网地址 */
function sanitizeResourceError(op: string, uri: string, err: unknown): ResourceError {
  if (isResourceError(err)) return err
  const code = errnoCodeOf(err)
  const rawMsg = err instanceof Error ? err.message : String(err)
  log.warn(`resource ${op} failed uri=${uri} code=${code ?? 'unknown'}: ${rawMsg}`)
  if (code === 'ENOENT') {
    return new ResourceError('NOT_FOUND', uri, `Resource not found: ${uri}`)
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new ResourceError('READ_ONLY', uri, `Resource is read-only or not accessible: ${uri}`)
  }
  if (code === 'EISDIR') {
    return new ResourceError('IS_DIRECTORY', uri, `Resource is a directory: ${uri}`)
  }
  if (code === 'ENOTDIR') {
    return new ResourceError('NOT_DIRECTORY', uri, `Resource is not a directory: ${uri}`)
  }
  if (code === 'EEXIST' || code === 'ENOTEMPTY') {
    return new ResourceError('CONFLICT', uri, `Resource conflict at ${uri} (${code})`)
  }
  return new ResourceError(
    'IO',
    uri,
    code ? `Failed to ${op} ${uri} (${code})` : `Failed to ${op} ${uri}`
  )
}

export class ResourceRegistry {
  private readonly providers = new Map<ResourceUriKind, ResourceProvider>()

  register(provider: ResourceProvider): void {
    this.providers.set(provider.kind, provider)
  }

  unregister(kind: ResourceUriKind): void {
    this.providers.delete(kind)
  }

  has(kind: ResourceUriKind): boolean {
    return this.providers.has(kind)
  }

  get(kind: ResourceUriKind): ResourceProvider | undefined {
    return this.providers.get(kind)
  }

  private requireProvider(uri: ParsedResourceUri): ResourceProvider {
    const p = this.providers.get(uri.kind)
    if (!p) {
      throw new ResourceError(
        'UNSUPPORTED_KIND',
        uri.uri,
        `Unsupported internal resource kind "${uri.kind}": ${uri.uri}`
      )
    }
    return p
  }

  /** 为指定会话构造 ResourceGateway（绑定 sessionId 并统一脱敏） */
  gatewayFor(sessionId: string): ResourceGateway {
    const ctxOf = (call?: ToolCallScope): ResourceCallContext => ({
      sessionId,
      ...(call ? { call } : {})
    })

    return {
      parse: (raw) => parseResourceUri(raw),
      hasKind: (kind) => this.has(kind),

      describe: async (uri, call): Promise<ResourceSecurityFacts | null> => {
        const provider = this.requireProvider(uri)
        try {
          return await provider.describe(uri, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('describe', uri.uri, err)
        }
      },

      stat: async (uri, call): Promise<ResourceStat | null> => {
        const provider = this.requireProvider(uri)
        try {
          return await provider.stat(uri, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('stat', uri.uri, err)
        }
      },

      readTextLines: (uri, call): AsyncIterable<string> => {
        const provider = this.requireProvider(uri)
        const inner = provider.readTextLines(uri, ctxOf(call))
        return {
          async *[Symbol.asyncIterator]() {
            try {
              for await (const line of inner) {
                yield line
              }
            } catch (err) {
              throw sanitizeResourceError('read', uri.uri, err)
            }
          }
        }
      },

      readBytes: async (uri, call): Promise<Uint8Array> => {
        const provider = this.requireProvider(uri)
        try {
          return await provider.readBytes(uri, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('read', uri.uri, err)
        }
      },

      resolveLocalPath: async (uri, call): Promise<string | null> => {
        const provider = this.requireProvider(uri)
        if (!provider.resolveLocalPath) return null
        try {
          return await provider.resolveLocalPath(uri, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('resolve', uri.uri, err)
        }
      },

      list: async (uri, call): Promise<ResourceDirEntry[]> => {
        const provider = this.requireProvider(uri)
        if (!provider.list) {
          throw new ResourceError(
            'NOT_DIRECTORY',
            uri.uri,
            `Listing is not supported for ${uri.uri}`
          )
        }
        try {
          return await provider.list(uri, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('list', uri.uri, err)
        }
      },

      grep: async (uri, opts, call): Promise<ResourceGrepResult> => {
        const provider = this.requireProvider(uri)
        if (!provider.grep) {
          throw new ResourceError(
            'VALIDATION',
            uri.uri,
            `Searching is not supported for ${uri.uri}`
          )
        }
        try {
          return await provider.grep(uri, opts, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('grep', uri.uri, err)
        }
      },

      write: async (uri, content, call): Promise<ResourceWriteReceipt> => {
        const provider = this.requireProvider(uri)
        if (!provider.write) {
          throw new ResourceError(
            'READ_ONLY',
            uri.uri,
            `Cannot modify read-only resource: ${uri.uri}`
          )
        }
        try {
          return await provider.write(uri, content, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('write', uri.uri, err)
        }
      },

      move: async (from, to, call): Promise<void> => {
        const provider = this.requireProvider(from)
        if (!provider.move) {
          throw new ResourceError(
            'READ_ONLY',
            from.uri,
            `Moving is not supported for ${from.uri}`
          )
        }
        try {
          await provider.move(from, to, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('move', from.uri, err)
        }
      },

      delete: async (uri, call): Promise<void> => {
        const provider = this.requireProvider(uri)
        if (!provider.delete) {
          throw new ResourceError(
            'READ_ONLY',
            uri.uri,
            `Deleting is not supported for ${uri.uri}`
          )
        }
        try {
          await provider.delete(uri, ctxOf(call))
        } catch (err) {
          throw sanitizeResourceError('delete', uri.uri, err)
        }
      },

      refuseUnreadOverwrite: (uri, call): boolean => {
        const provider = this.providers.get(uri.kind)
        return provider?.refuseUnreadOverwrite?.(uri, ctxOf(call)) ?? false
      }
    }
  }
}

/** 桌面进程级单例内部资源注册表 */
export const resourceRegistry = new ResourceRegistry()
