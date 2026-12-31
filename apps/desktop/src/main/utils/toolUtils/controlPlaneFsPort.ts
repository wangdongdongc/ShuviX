/**
 * 控制面本机 FileSystemPort —— 严格走 `node:fs/promises`，只用于读写控制面自身存储
 * （`/config` 下的知识库、Agent/Skill/Policy/Hook/Bot 文档、`/data` 下的内部文件）。
 *
 * 与 `nodeFileSystemPort`（走默认执行环境 `shuvix-execd`）显式分离：
 * 在 Docker 双容器或外部 `shuvix-execd` 模式下，控制面内部文件绝不可误发给外部执行节点。
 */
import * as fsp from 'node:fs/promises'
import { createReadStream, realpathSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import type { DirEntry, FileStat, FileSystemPort } from '@shuvix/agent-runtime'
import {
  getBuiltinAgentsDir,
  getBuiltinHooksDir,
  getBuiltinKnowledgeDir,
  getBuiltinPoliciesDir,
  getBuiltinSkillsDir,
  getDataDir,
  getDefaultSkillsDir,
  getShuvixConfigRoot
} from '../paths'
import { isExternalDefaultExecd } from '../execd/defaultExecClient'

/**
 * 将路径沿真实符号链接解析到底（目标尚不存在时沿最近存在的祖先目录做 realpath，再拼回尾部）。
 * 既可消除 macOS `/var` ↔ `/private/var` 差异，也能拦截控制面目录内指向执行面的符号链接逃逸。
 */
function resolveRealPathOrAncestor(absPath: string): string {
  const normalized = resolve(absPath)
  const tail: string[] = []
  let current = normalized
  while (true) {
    try {
      const real = realpathSync(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return normalized
      tail.push(relative(parent, current))
      current = parent
    }
  }
}

export function isInsideRoot(target: string, root: string): boolean {
  if (!root) return false
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export function isInsideRootResolved(target: string, root: string): boolean {
  if (!root) return false
  if (!isInsideRoot(target, root)) return false
  return isInsideRoot(resolveRealPathOrAncestor(target), resolveRealPathOrAncestor(root))
}

/**
 * 判断绝对路径是否落在控制面自身存储根内（`/config`、`/data` 或内置只读资源目录）。
 * 这些文件恒存在于控制面本机文件系统（如知识库管理员、笔记本编辑 Agent/Skill/Policy/Bot），
 * 不应路由给外部 `shuvix-execd` 执行容器。
 */
export function isControlPlanePath(absPath: string): boolean {
  if (!absPath) return false
  // 外部默认执行环境模式下，用户技能目录（~/.shuvix/skills）归属执行面而非控制面：
  // 即使控制面与执行面恰好共用相同 $HOME 路径，也不应把执行面技能 SKILL.md 误路由到控制面本地 fs。
  // 组件源码目录（<config>/widgets）同理：agent 经 shuvix://widget/<id> 访问，物理路径不再享受控制面特殊路由。
  if (isExternalDefaultExecd()) {
    try {
      const skillsDir = getDefaultSkillsDir()
      if (skillsDir && isInsideRootResolved(absPath, skillsDir)) {
        return false
      }
      // 不调用会创建目录的 getWidgetsDir()：纯路径判定不建目录
      const widgetsRoot = join(getShuvixConfigRoot(), 'widgets')
      if (isInsideRootResolved(absPath, widgetsRoot)) {
        return false
      }
    } catch {
      // ignore in unit tests with partial path mocks
    }
  }
  const roots: string[] = []
  for (const fn of [
    getShuvixConfigRoot,
    getDataDir,
    getBuiltinKnowledgeDir,
    getBuiltinAgentsDir,
    getBuiltinSkillsDir,
    getBuiltinPoliciesDir,
    getBuiltinHooksDir
  ]) {
    try {
      const r = fn()
      if (r) roots.push(r)
    } catch {
      // ignore in unit tests with partial path mocks
    }
  }
  return roots.some((root) => isInsideRootResolved(absPath, root))
}

async function safeLstat(p: string): Promise<Stats | null> {
  try {
    return await fsp.lstat(p)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
}

export const controlPlaneFileSystemPort: FileSystemPort = {
  async stat(path: string): Promise<FileStat | null> {
    try {
      const st = await fsp.stat(path)
      return {
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
        size: st.size,
        mtimeMs: st.mtimeMs
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw err
    }
  },

  async *readTextLines(path: string): AsyncIterable<string> {
    const stream = createReadStream(path, { encoding: 'utf8' })
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of rl) {
        yield line
      }
    } finally {
      rl.close()
      stream.destroy()
    }
  },

  async readFile(path: string): Promise<string> {
    return await fsp.readFile(path, 'utf8')
  },

  async readBytes(path: string, offset: number, length: number): Promise<Uint8Array> {
    const fh = await fsp.open(path, 'r')
    try {
      const buf = Buffer.alloc(Math.max(0, length))
      const { bytesRead } = await fh.read(buf, 0, buf.length, offset)
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead)
    } finally {
      await fh.close()
    }
  },

  async writeFile(path: string, content: string): Promise<void> {
    await fsp.mkdir(dirname(path), { recursive: true })
    await fsp.writeFile(path, content, 'utf8')
  },

  async readdir(path: string): Promise<DirEntry[]> {
    const entries = await fsp.readdir(path, { withFileTypes: true })
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }))
  },

  async readLink(path: string): Promise<{ target: string; resolved: string } | null> {
    const lst = await safeLstat(path)
    if (!lst || !lst.isSymbolicLink()) return null
    const target = await fsp.readlink(path)
    let resolved: string
    try {
      resolved = await fsp.realpath(path)
    } catch {
      resolved = resolve(dirname(path), target)
    }
    return { target, resolved }
  },

  async rename(from: string, to: string): Promise<void> {
    await fsp.mkdir(dirname(to), { recursive: true })
    await fsp.rename(from, to)
  },

  async remove(path: string): Promise<void> {
    const lst = await safeLstat(path)
    if (!lst) return
    if (lst.isDirectory()) {
      await fsp.rmdir(path)
    } else {
      await fsp.unlink(path)
    }
  }
}
