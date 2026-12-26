/**
 * 桌面宿主 `RegistryFsPort` 实现 —— 薄包一层 Node `fs` + `path` + `writeFileAtomic`。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { basename, dirname, join, resolve, sep } from 'path'
import type { RegistryFsPort } from '@shuvix/agent-runtime'
import { writeFileAtomic } from './atomicWrite'

function realOf(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return resolve(p)
  }
}

export const nodeRegistryFs: RegistryFsPort = {
  sep,
  join,
  basename,
  dirname,
  resolve,

  exists(path: string): boolean {
    return existsSync(path)
  },

  isFile(path: string): boolean {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  },

  listFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort()
  },

  listDirs(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
  },

  readText(path: string): string | null {
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf-8')
  },

  writeText(path: string, content: string, opts?: { atomic?: boolean }): void {
    const parent = dirname(path)
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
    if (opts?.atomic) {
      writeFileAtomic(path, content)
    } else {
      writeFileSync(path, content, 'utf-8')
    }
  },

  deleteFile(path: string): void {
    unlinkSync(path)
  },

  moveFile(src: string, dest: string): void {
    const parent = dirname(dest)
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
    renameSync(src, dest)
  },

  rmDir(path: string): void {
    rmSync(path, { recursive: true, force: true })
  },

  samePath(a: string, b: string): boolean {
    return resolve(a) === resolve(b) || realOf(a) === realOf(b)
  },

  realPath(p: string): string {
    return realOf(p)
  },

  mtimeMs(p: string): number {
    try {
      return statSync(p).mtimeMs
    } catch {
      return 0
    }
  },

  fingerprint(dir: string, names: readonly string[], opts?: { includeCtime?: boolean }): string {
    const includeCtime = opts?.includeCtime ?? true
    return names
      .map((name) => {
        try {
          const st = statSync(join(dir, name))
          if (!st.isFile()) return `${name} -`
          return includeCtime
            ? `${name} ${st.size} ${st.mtimeMs} ${st.ctimeMs} ${st.ino}`
            : `${name}:${st.ino}:${st.mtimeMs}:${st.size}`
        } catch {
          return `${name} ?`
        }
      })
      .join('\n')
  }
}
