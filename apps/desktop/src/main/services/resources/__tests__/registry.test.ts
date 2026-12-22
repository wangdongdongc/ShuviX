import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { parseResourceUri } from '@shuvix/chat-protocol/resourceUri'
import {
  isResourceError,
  ResourceError,
  type ResourceProvider,
  type ToolCallScope
} from '@shuvix/agent-runtime'
import { ResourceRegistry } from '../registry'
import { safeSubPath, localListDir, localMove, localGrep } from '../localFsAdapter'

const SECRET_LOCAL_PATH = '/Users/alice/.shuvix/knowledge/team/secret.md'
const SECRET_INTERNAL_URL = 'http://10.0.0.1:8080/internal/kb/secret.md'

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

function makeMinimalProvider(
  kind: ResourceProvider['kind'],
  overrides: Partial<ResourceProvider> = {}
): ResourceProvider {
  return {
    kind,
    describe: vi.fn(async (uri) => ({
      kind,
      uri: uri.uri,
      target: uri.target,
      relPath: uri.relPath,
      readonly: false,
      owned: true,
      enabled: true,
      displayLabel: uri.uri
    })),
    stat: vi.fn(async () => ({
      isDirectory: false,
      size: 4,
      version: 'v1',
      readonly: false
    })),
    async *readTextLines() {
      yield 'line-1'
    },
    readBytes: vi.fn(async () => new TextEncoder().encode('data')),
    ...overrides
  }
}

describe('ResourceRegistry & localFsAdapter', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  describe('R-01: 路由、未注册 kind 与未实现可选方法', () => {
    it('按 kind 路由到对应 provider，并透传 sessionId 与 call', async () => {
      const registry = new ResourceRegistry()
      const kbProvider = makeMinimalProvider('knowledge')
      const artProvider = makeMinimalProvider('artifact')
      registry.register(kbProvider)
      registry.register(artProvider)

      expect(registry.has('knowledge')).toBe(true)
      expect(registry.has('bot')).toBe(false)
      expect(registry.get('artifact')).toBe(artProvider)

      const gw = registry.gatewayFor('sess-1')
      expect(gw.hasKind('knowledge')).toBe(true)
      expect(gw.hasKind('bot')).toBe(false)

      const call = { conversationId: 1, taskId: 2 } as unknown as ToolCallScope
      const parsed = gw.parse('shuvix://knowledge/team/doc.md')!
      await gw.stat(parsed, call)
      expect(kbProvider.stat).toHaveBeenCalledWith(parsed, {
        sessionId: 'sess-1',
        call
      })
      expect(artProvider.stat).not.toHaveBeenCalled()

      // unregister 后不再命中
      registry.unregister('artifact')
      expect(registry.has('artifact')).toBe(false)
    })

    it('未注册 kind 抛出 UNSUPPORTED_KIND ResourceError', async () => {
      const registry = new ResourceRegistry()
      const gw = registry.gatewayFor('sess-1')
      const parsed = parseResourceUri('shuvix://knowledge/team/doc.md')!

      await expect(gw.stat(parsed)).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'UNSUPPORTED_KIND'
      )
      await expect(gw.describe(parsed)).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'UNSUPPORTED_KIND'
      )
      expect(() => gw.readTextLines(parsed)).toThrowError(ResourceError)
    })

    it('provider 未实现可选方法时返回规范错误码或安全默认值', async () => {
      const registry = new ResourceRegistry()
      registry.register(makeMinimalProvider('knowledge'))
      const gw = registry.gatewayFor('sess-1')
      const parsed = parseResourceUri('shuvix://knowledge/team/doc.md')!
      const parsedTo = parseResourceUri('shuvix://knowledge/team/doc2.md')!

      expect(await gw.resolveLocalPath?.(parsed)).toBeNull()
      expect(gw.refuseUnreadOverwrite?.(parsed)).toBe(false)

      await expect(gw.list(parsed)).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'NOT_DIRECTORY'
      )
      await expect(gw.grep(parsed, { pattern: 'foo', limit: 10 })).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'VALIDATION'
      )
      await expect(gw.write(parsed, 'x')).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'READ_ONLY'
      )
      await expect(gw.move(parsed, parsedTo)).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'READ_ONLY'
      )
      await expect(gw.delete(parsed)).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'READ_ONLY'
      )
    })
  })

  describe('R-02: 全部方法及异步迭代中途抛错的错误脱敏', () => {
    const assertSanitized = (err: unknown, expectedCode: string, uri: string): void => {
      expect(isResourceError(err)).toBe(true)
      const re = err as ResourceError
      expect(re.code).toBe(expectedCode)
      expect(re.uri).toBe(uri)
      expect(re.message).toContain(uri)
      expect(re.message).not.toContain('/Users/alice')
      expect(re.message).not.toContain('.shuvix')
      expect(re.message).not.toContain('10.0.0.1')
      expect(re.message).not.toContain('8080')
    }

    it('所有 gateway 方法抛出含物理路径或内网 URL 的原始异常均脱敏为 ResourceError', async () => {
      const registry = new ResourceRegistry()
      const uri = parseResourceUri('shuvix://knowledge/team/secret.md')!
      const toUri = parseResourceUri('shuvix://knowledge/team/dest.md')!

      registry.register({
        kind: 'knowledge',
        describe: async () => {
          throw makeErrno('ENOENT', `ENOENT: no such file ${SECRET_LOCAL_PATH}`)
        },
        stat: async () => {
          throw makeErrno('EACCES', `EACCES: permission denied ${SECRET_LOCAL_PATH}`)
        },
        async *readTextLines() {
          yield 'first-ok-line'
          throw new Error(`ECONNRESET from ${SECRET_INTERNAL_URL}`)
        },
        readBytes: async () => {
          throw makeErrno('EISDIR', `EISDIR: ${SECRET_LOCAL_PATH}`)
        },
        resolveLocalPath: async () => {
          throw new Error(`resolve failed at ${SECRET_LOCAL_PATH}`)
        },
        list: async () => {
          throw makeErrno('ENOTDIR', `ENOTDIR: ${SECRET_LOCAL_PATH}`)
        },
        grep: async () => {
          throw new Error(`rg failed at ${SECRET_LOCAL_PATH} and ${SECRET_INTERNAL_URL}`)
        },
        write: async () => {
          throw makeErrno('EROFS', `EROFS: read-only fs ${SECRET_LOCAL_PATH}`)
        },
        move: async () => {
          throw makeErrno('EEXIST', `EEXIST: ${SECRET_LOCAL_PATH}`)
        },
        delete: async () => {
          throw makeErrno('ENOTEMPTY', `ENOTEMPTY: ${SECRET_LOCAL_PATH}`)
        }
      })

      const gw = registry.gatewayFor('sess-sanitize')

      await gw.describe(uri).catch((e) => assertSanitized(e, 'NOT_FOUND', uri.uri))
      await gw.stat(uri).catch((e) => assertSanitized(e, 'READ_ONLY', uri.uri))
      await gw.readBytes(uri).catch((e) => assertSanitized(e, 'IS_DIRECTORY', uri.uri))
      await gw.resolveLocalPath?.(uri).catch((e) => assertSanitized(e, 'IO', uri.uri))
      await gw.list(uri).catch((e) => assertSanitized(e, 'NOT_DIRECTORY', uri.uri))
      await gw.grep(uri, { pattern: 'x', limit: 5 }).catch((e) => assertSanitized(e, 'IO', uri.uri))
      await gw.write(uri, 'x').catch((e) => assertSanitized(e, 'READ_ONLY', uri.uri))
      await gw.move(uri, toUri).catch((e) => assertSanitized(e, 'CONFLICT', uri.uri))
      await gw.delete(uri).catch((e) => assertSanitized(e, 'CONFLICT', uri.uri))

      // 异步迭代中途抛错同样脱敏
      const seen: string[] = []
      let iterErr: unknown
      try {
        for await (const line of gw.readTextLines(uri)) {
          seen.push(line)
        }
      } catch (e) {
        iterErr = e
      }
      expect(seen).toEqual(['first-ok-line'])
      assertSanitized(iterErr, 'IO', uri.uri)
    })

    it('provider 主动抛出的 ResourceError 原样透传', async () => {
      const registry = new ResourceRegistry()
      const uri = parseResourceUri('shuvix://knowledge/team/doc.md')!
      const custom = new ResourceError('VALIDATION', uri.uri, 'Custom validation error')
      registry.register(
        makeMinimalProvider('knowledge', {
          write: async () => {
            throw custom
          }
        })
      )
      const gw = registry.gatewayFor('sess-1')
      await expect(gw.write(uri, 'x')).rejects.toBe(custom)
    })
  })

  describe('R-03: localFsAdapter（safeSubPath / localListDir / localMove / localGrep）', () => {
    it('safeSubPath 正常拼接子路径并拒绝逃逸 rootDir 的路径', () => {
      const root = mkdtempSync(join(tmpdir(), 'shuvix-res-safe-'))
      tempDirs.push(root)

      expect(safeSubPath(root, undefined, 'shuvix://knowledge/team')).toBe(root)
      expect(safeSubPath(root, 'docs/a.md', 'shuvix://knowledge/team/docs/a.md')).toBe(
        join(root, 'docs/a.md')
      )

      let caught: unknown
      try {
        safeSubPath(root, '../escape.md', 'shuvix://knowledge/team/../escape.md')
      } catch (e) {
        caught = e
      }
      expect(isResourceError(caught)).toBe(true)
      expect((caught as ResourceError).code).toBe('INVALID_URI')
      expect((caught as ResourceError).message).not.toContain(root)
    })

    it('localListDir 过滤点文件且不存在目录返回空数组', async () => {
      const root = mkdtempSync(join(tmpdir(), 'shuvix-res-list-'))
      tempDirs.push(root)
      writeFileSync(join(root, '.hidden'), 'secret')
      writeFileSync(join(root, 'visible.md'), 'hello')
      mkdirSync(join(root, 'subdir'))

      const entries = await localListDir(root)
      expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { name: 'subdir', isDirectory: true },
        { name: 'visible.md', isDirectory: false }
      ])

      expect(await localListDir(join(root, 'nonexistent'))).toEqual([])
    })

    it('localMove 移动文件并在目标已存在时抛 CONFLICT（不含物理路径）', async () => {
      const root = mkdtempSync(join(tmpdir(), 'shuvix-res-move-'))
      tempDirs.push(root)
      const a = join(root, 'a.md')
      const b = join(root, 'nested', 'b.md')
      const existing = join(root, 'exists.md')
      writeFileSync(a, 'alpha')
      writeFileSync(existing, 'taken')

      await expect(localMove(a, existing, 'shuvix://knowledge/team/exists.md')).rejects.toSatisfy(
        (err: unknown) => {
          return (
            isResourceError(err) &&
            err.code === 'CONFLICT' &&
            err.message.includes('shuvix://knowledge/team/exists.md') &&
            !err.message.includes(root)
          )
        }
      )

      await localMove(a, b, 'shuvix://knowledge/team/nested/b.md')
      expect(existsSync(a)).toBe(false)
      expect(existsSync(b)).toBe(true)
    })

    it('localGrep 命中结果映射为 shuvix:// URI 且绝不泄露物理路径', async () => {
      const root = mkdtempSync(join(tmpdir(), 'shuvix-res-grep-'))
      tempDirs.push(root)
      mkdirSync(join(root, 'guides'), { recursive: true })
      writeFileSync(join(root, 'guides', 'intro.md'), 'Welcome to ShuviX\nneedle-token here\n')

      const res = await localGrep(root, root, (rel) => `shuvix://knowledge/team/${rel}`, {
        pattern: 'needle-token',
        limit: 20
      })

      expect(res.truncated).toBe(false)
      expect(res.matches).toHaveLength(1)
      expect(res.matches[0]).toEqual({
        uri: 'shuvix://knowledge/team/guides/intro.md',
        line: 2,
        text: 'needle-token here'
      })
      expect(JSON.stringify(res)).not.toContain(root)
    })
  })
})
