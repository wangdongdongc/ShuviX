/**
 * 宿主无关的 `ExecClient` → Unkernel 9p `Fs` 适配器（供 iOS / 未来 Android / 任意内嵌或远程
 * `shuvix-execd` 宿主机将原生工作目录热挂载进 Unkernel Wasm Linux，唯一实现，零 `unkernel` 包耦合）。
 *
 * 安全与一致性保障：
 *  - 所有 Guest 路径严格锚定在 `hostRoot` 子树内（拒绝 `..` 逃逸，返回 `EACCES`）；
 *  - `readOnly: true` 时任何变更方法一律返回 `EROFS`；
 *  - 错误码保留 POSIX errno 名称（`ENOENT` / `EEXIST` / `ENOTEMPTY` / `ENOTDIR` / `EISDIR` 等），
 *    由 Unkernel 9p 服务端直接映射给 Linux Guest。
 */
import type { ExecClient, FsStatResult } from './client'
import { SepError } from './protocol'

export type UnkernelFsFileType = 'file' | 'dir' | 'symlink'

export interface UnkernelFsAttr {
  type: UnkernelFsFileType
  size?: number
  mode?: number
  mtimeMs?: number
  atimeMs?: number
  ctimeMs?: number
  nlink?: number
  ino?: number | bigint
  dev?: number | bigint
}

export interface UnkernelFsDirEntry {
  name: string
  type: UnkernelFsFileType
}

export interface UnkernelFsOpenFlags {
  read: boolean
  write: boolean
  truncate: boolean
  append: boolean
}

export interface UnkernelFsSetAttr {
  mode?: number
  uid?: number
  gid?: number
  size?: number
  atimeMs?: number
  mtimeMs?: number
}

export interface UnkernelFsFile {
  read(offset: number, length: number): Promise<Uint8Array>
  write?(offset: number, data: Uint8Array): Promise<number>
  getattr?(): Promise<UnkernelFsAttr>
  setattr?(attr: UnkernelFsSetAttr): Promise<void>
  fsync?(): Promise<void>
  close?(): Promise<void>
}

export interface UnkernelFs {
  getattr(path: string): Promise<UnkernelFsAttr>
  readdir(path: string): Promise<UnkernelFsDirEntry[]>
  open(path: string, flags: UnkernelFsOpenFlags): Promise<UnkernelFsFile>
  create?(path: string, mode: number): Promise<UnkernelFsFile>
  mkdir?(path: string, mode: number): Promise<void>
  symlink?(path: string, target: string): Promise<void>
  readlink?(path: string): Promise<string>
  remove?(path: string, dir: boolean): Promise<void>
  rename?(from: string, to: string): Promise<void>
  setattr?(path: string, attr: UnkernelFsSetAttr): Promise<void>
}

export interface ExecClientUnkernelFsOptions {
  /** 只读挂载：拒绝一切写入、创建、改名与删除（返回 EROFS） */
  readonly readOnly?: boolean
}

/** 单次 SEP 帧读写块上限（远小于 16 MiB 默认帧上限，避免大文件占满内存） */
const IO_CHUNK_BYTES = 2 * 1024 * 1024

const KNOWN_ERRNO_RE =
  /\b(ENOENT|EEXIST|ENOTEMPTY|ENOTDIR|EISDIR|EACCES|EPERM|EINVAL|EROFS|EXDEV|EOPNOTSUPP|ENOSYS)\b/

function errnoError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function mapSepError(err: unknown): Error & { code: string } {
  if (err && typeof err === 'object' && 'code' in err) {
    const rawCode = String((err as { code?: unknown }).code ?? '')
    const msg = err instanceof Error ? err.message : String(err)
    const codeMatch = KNOWN_ERRNO_RE.exec(rawCode)
    if (codeMatch) {
      return errnoError(codeMatch[1], msg)
    }
    if (err instanceof SepError) {
      const m = KNOWN_ERRNO_RE.exec(err.message)
      return errnoError(m ? m[1] : 'EIO', err.message)
    }
  }
  const msg = err instanceof Error ? err.message : String(err)
  const m = KNOWN_ERRNO_RE.exec(msg)
  return errnoError(m ? m[1] : 'EIO', msg)
}

function normalizeHostRoot(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('hostRoot cannot be empty')
  if (/^\/+$/.test(trimmed)) return '/'
  return trimmed.replace(/\/+$/, '')
}

function resolveUnderHostRoot(hostRoot: string, guestPath: string): string {
  const cleaned = guestPath.replace(/\\/g, '/')
  const parts: string[] = []
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) {
        throw errnoError('EACCES', `Guest path escapes mounted workspace root: ${guestPath}`)
      }
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  if (parts.length === 0) return hostRoot
  return hostRoot === '/' ? `/${parts.join('/')}` : `${hostRoot}/${parts.join('/')}`
}

function statToFsAttr(st: FsStatResult, guestPath: string): UnkernelFsAttr {
  if (!st.exists) {
    throw errnoError('ENOENT', `No such file or directory: ${guestPath}`)
  }
  const type: UnkernelFsFileType = st.is_symlink ? 'symlink' : st.is_dir ? 'dir' : 'file'
  const defaultMode = type === 'dir' ? 0o755 : type === 'symlink' ? 0o777 : 0o644
  return {
    type,
    size: st.size ?? 0,
    mode: st.mode !== undefined ? st.mode & 0o7777 : defaultMode,
    ...(st.mtime_ms !== undefined ? { mtimeMs: st.mtime_ms } : {}),
    ...(st.atime_ms !== undefined ? { atimeMs: st.atime_ms } : {}),
    ...(st.ctime_ms !== undefined ? { ctimeMs: st.ctime_ms } : {}),
    ...(st.nlink !== undefined ? { nlink: st.nlink } : {}),
    ...(st.ino !== undefined ? { ino: st.ino } : {}),
    ...(st.dev !== undefined ? { dev: st.dev } : {})
  }
}

export function createExecClientUnkernelFs(
  getClient: () => Promise<ExecClient> | ExecClient,
  hostRoot: string,
  opts: ExecClientUnkernelFsOptions = {}
): UnkernelFs {
  const root = normalizeHostRoot(hostRoot)
  const readOnly = opts.readOnly === true

  const assertWritable = (op: string): void => {
    if (readOnly) {
      throw errnoError('EROFS', `Read-only mounted workspace cannot ${op}`)
    }
  }

  const getattrPath = async (hostPath: string, guestPath: string): Promise<UnkernelFsAttr> => {
    try {
      const client = await getClient()
      const st = await client.stat(hostPath, false)
      return statToFsAttr(st, guestPath)
    } catch (err) {
      throw mapSepError(err)
    }
  }

  const makeOpenFile = (
    hostPath: string,
    guestPath: string,
    writable: boolean,
    appendMode: boolean
  ): UnkernelFsFile => {
    const file: UnkernelFsFile = {
      async read(offset: number, length: number): Promise<Uint8Array> {
        if (length <= 0) return new Uint8Array(0)
        try {
          const client = await getClient()
          if (length <= IO_CHUNK_BYTES) {
            const res = await client.readBytes(hostPath, offset, length)
            return res.data
          }
          const chunks: Uint8Array[] = []
          let cursor = offset
          let remaining = length
          let total = 0
          while (remaining > 0) {
            const take = Math.min(remaining, IO_CHUNK_BYTES)
            const res = await client.readBytes(hostPath, cursor, take)
            if (res.data.byteLength > 0) {
              chunks.push(res.data)
              cursor += res.data.byteLength
              remaining -= res.data.byteLength
              total += res.data.byteLength
            }
            if (res.eof || res.data.byteLength === 0) break
          }
          const out = new Uint8Array(total)
          let pos = 0
          for (const chunk of chunks) {
            out.set(chunk, pos)
            pos += chunk.byteLength
          }
          return out
        } catch (err) {
          throw mapSepError(err)
        }
      },
      async getattr(): Promise<UnkernelFsAttr> {
        return await getattrPath(hostPath, guestPath)
      },
      async fsync(): Promise<void> {
        // Every writeBytes call already flushes to the host OS file.
      },
      async close(): Promise<void> {
        // Stateless path-backed handle; nothing to release.
      }
    }

    if (writable && !readOnly) {
      file.write = async (offset: number, data: Uint8Array): Promise<number> => {
        assertWritable('write')
        if (data.byteLength === 0) return 0
        try {
          const client = await getClient()
          let written = 0
          while (written < data.byteLength) {
            const slice = data.subarray(
              written,
              Math.min(data.byteLength, written + IO_CHUNK_BYTES)
            )
            if (appendMode) {
              await client.writeBytes(hostPath, slice, { createDirs: false, append: true })
            } else {
              await client.writeBytes(hostPath, slice, {
                createDirs: false,
                offset: offset + written
              })
            }
            written += slice.byteLength
          }
          return written
        } catch (err) {
          throw mapSepError(err)
        }
      }
      file.setattr = async (attr: UnkernelFsSetAttr): Promise<void> => {
        assertWritable('setattr')
        try {
          const client = await getClient()
          await client.setattr(hostPath, {
            ...(attr.mode !== undefined ? { mode: attr.mode } : {}),
            ...(attr.size !== undefined ? { size: attr.size } : {}),
            ...(attr.atimeMs !== undefined ? { atimeMs: attr.atimeMs } : {}),
            ...(attr.mtimeMs !== undefined ? { mtimeMs: attr.mtimeMs } : {})
          })
        } catch (err) {
          throw mapSepError(err)
        }
      }
    }

    return file
  }

  return {
    async getattr(guestPath: string): Promise<UnkernelFsAttr> {
      const hostPath = resolveUnderHostRoot(root, guestPath)
      return await getattrPath(hostPath, guestPath)
    },

    async readdir(guestPath: string): Promise<UnkernelFsDirEntry[]> {
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        const entries = await client.readdir(hostPath)
        return entries.map((e) => ({
          name: e.name,
          type: e.is_symlink ? 'symlink' : e.is_dir ? 'dir' : 'file'
        }))
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async open(guestPath: string, flags: UnkernelFsOpenFlags): Promise<UnkernelFsFile> {
      if (flags.write || flags.truncate || flags.append) {
        assertWritable('open for writing')
      }
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        const st = await client.stat(hostPath, true)
        if (!st.exists) {
          throw errnoError('ENOENT', `No such file or directory: ${guestPath}`)
        }
        if (st.is_dir) {
          throw errnoError('EISDIR', `Is a directory: ${guestPath}`)
        }
        if (flags.truncate) {
          await client.setattr(hostPath, { size: 0 })
        }
        return makeOpenFile(hostPath, guestPath, flags.write || flags.append, flags.append)
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async create(guestPath: string, mode: number): Promise<UnkernelFsFile> {
      assertWritable('create')
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        await client.writeBytes(hostPath, new Uint8Array(0), {
          createDirs: false,
          createNew: true,
          mode: mode & 0o7777
        })
        return makeOpenFile(hostPath, guestPath, true, false)
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async mkdir(guestPath: string, mode: number): Promise<void> {
      assertWritable('mkdir')
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        await client.mkdir(hostPath, { recursive: false, mode: mode & 0o7777 })
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async symlink(guestPath: string, target: string): Promise<void> {
      assertWritable('symlink')
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        await client.symlink(target, hostPath)
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async readlink(guestPath: string): Promise<string> {
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        const res = await client.readLink(hostPath)
        if (!res.is_symlink || res.target === undefined) {
          throw errnoError('EINVAL', `Not a symbolic link: ${guestPath}`)
        }
        return res.target
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async remove(guestPath: string, dir: boolean): Promise<void> {
      assertWritable('remove')
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        await client.remove(hostPath, { recursive: false, dirOnly: dir })
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async rename(fromGuest: string, toGuest: string): Promise<void> {
      assertWritable('rename')
      const fromHost = resolveUnderHostRoot(root, fromGuest)
      const toHost = resolveUnderHostRoot(root, toGuest)
      try {
        const client = await getClient()
        await client.rename(fromHost, toHost, { noClobber: false, createDirs: false })
      } catch (err) {
        throw mapSepError(err)
      }
    },

    async setattr(guestPath: string, attr: UnkernelFsSetAttr): Promise<void> {
      assertWritable('setattr')
      const hostPath = resolveUnderHostRoot(root, guestPath)
      try {
        const client = await getClient()
        await client.setattr(hostPath, {
          ...(attr.mode !== undefined ? { mode: attr.mode } : {}),
          ...(attr.size !== undefined ? { size: attr.size } : {}),
          ...(attr.atimeMs !== undefined ? { atimeMs: attr.atimeMs } : {}),
          ...(attr.mtimeMs !== undefined ? { mtimeMs: attr.mtimeMs } : {})
        })
      } catch (err) {
        throw mapSepError(err)
      }
    }
  }
}
