/**
 * `ExecClient` → isomorphic-git `GitFsClient` 适配（宿主无关，唯一一份）——
 * 让 git 在宿主 JS 里跑，但所有 `.git` 对象读写经 `ExecClient` 落在对应 `shuvix-execd` 的文件系统上。
 */
import type { GitFsClient, GitFsPromises, GitFsStat } from '@shuvix/agent-runtime'
import type { ExecClient } from './client'

const READ_CHUNK = 4 * 1024 * 1024

function nodeCodeError(err: unknown): Error & { code?: string } {
  const e = (err instanceof Error ? err : new Error(String(err))) as Error & { code?: string }
  if (!e.code) {
    const msg = e.message
    const m = /\b(ENOENT|EEXIST|ENOTEMPTY|ENOTDIR|EISDIR|EACCES|EPERM)\b/.exec(msg)
    e.code = m ? m[1] : 'EIO'
  }
  return e
}

function toGitStat(s: {
  is_file?: boolean
  is_dir?: boolean
  is_symlink?: boolean
  size?: number
  mtime_ms?: number
}): GitFsStat {
  const isDir = Boolean(s.is_dir)
  return {
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => Boolean(s.is_symlink),
    mode: isDir ? 0o40000 : 0o100644,
    size: s.size ?? 0,
    ino: 0,
    mtimeMs: s.mtime_ms ?? 0,
    ctimeMs: s.mtime_ms ?? 0,
    uid: 0,
    gid: 0,
    dev: 0
  }
}

export function createExecGitFsClient(
  getClient: () => Promise<ExecClient> | ExecClient
): GitFsClient {
  async function readWhole(path: string): Promise<Uint8Array> {
    const client = await getClient()
    const chunks: Uint8Array[] = []
    let offset = 0
    let total = 0
    for (;;) {
      const r = await client.readBytes(path, offset, READ_CHUNK)
      if (r.data.byteLength > 0) {
        chunks.push(r.data)
        total += r.data.byteLength
        offset += r.data.byteLength
      }
      if (r.eof || r.data.byteLength === 0) break
    }
    const out = new Uint8Array(total)
    let pos = 0
    for (const c of chunks) {
      out.set(c, pos)
      pos += c.byteLength
    }
    return out
  }

  const promises: GitFsPromises = {
    async readFile(path, options) {
      const data = await readWhole(path).catch((e) => {
        throw nodeCodeError(e)
      })
      const enc = typeof options === 'string' ? options : options?.encoding
      if (enc === 'utf8') return new TextDecoder('utf-8').decode(data)
      return data
    },
    async writeFile(path, data) {
      try {
        const client = await getClient()
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
        await client.writeBytes(path, bytes, { createDirs: true })
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async unlink(path) {
      try {
        const client = await getClient()
        await client.remove(path)
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async readdir(path) {
      try {
        const client = await getClient()
        return (await client.readdir(path)).map((e) => e.name)
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async mkdir(path) {
      try {
        const client = await getClient()
        const st = await client.stat(path).catch(() => null)
        if (st?.exists) {
          return
        }
        // ExecClient 无独立 mkdir：写一个隐藏占位再删掉，借 writeBytes(create_dirs) 建出父目录链
        const marker = `${path.replace(/\/+$/, '')}/.git-mkdir-${Math.random().toString(36).slice(2, 10)}`
        await client.writeBytes(marker, new Uint8Array(0), { createDirs: true })
        await client.remove(marker).catch(() => undefined)
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async rmdir(path) {
      try {
        const client = await getClient()
        await client.remove(path)
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async stat(path) {
      try {
        const client = await getClient()
        const st = await client.stat(path, true)
        if (!st.exists) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        return toGitStat(st)
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async lstat(path) {
      try {
        const client = await getClient()
        const st = await client.stat(path, false)
        if (!st.exists) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        return toGitStat(st)
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async readlink(path) {
      try {
        const client = await getClient()
        const r = await client.readLink(path)
        if (!r.is_symlink || r.target === undefined) {
          throw Object.assign(new Error(`EINVAL: not a symlink: ${path}`), { code: 'EINVAL' })
        }
        return r.target
      } catch (e) {
        throw nodeCodeError(e)
      }
    },
    async symlink(_target, path) {
      // SEP 当前不提供 fs.symlink 写接口；声明该方法保证 isomorphic-git bindFs 绑定成功，知识库 .md 仓库不创建符号链接
      throw Object.assign(new Error(`ENOSYS: symlink is not supported on exec fs: ${path}`), {
        code: 'ENOSYS'
      })
    }
  }

  return { promises }
}
