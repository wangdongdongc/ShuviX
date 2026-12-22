/**
 * ShuviX 内部资源统一错误类型 —— 错误文案只包含 `shuvix://` 逻辑 URI，绝不泄露底层物理路径或内网 URL。
 */

export type ResourceErrorCode =
  | 'INVALID_URI'
  | 'UNSUPPORTED_KIND'
  | 'NOT_FOUND'
  | 'READ_ONLY'
  | 'IS_DIRECTORY'
  | 'NOT_DIRECTORY'
  | 'CONFLICT'
  | 'VALIDATION'
  | 'IO'

export class ResourceError extends Error {
  readonly code: ResourceErrorCode
  readonly uri: string

  constructor(code: ResourceErrorCode, uri: string, message: string) {
    super(message)
    this.name = 'ResourceError'
    this.code = code
    this.uri = uri
  }
}

export function isResourceError(err: unknown): err is ResourceError {
  return err instanceof ResourceError
}
