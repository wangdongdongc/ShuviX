/**
 * `KnowledgeCore` 桌面 `FileSystemPort`（纯 `node:fs/promises`，不经本地 execd）——
 * 与桌面原 `scan.ts` / `bundleIndex.ts` 直接读写 Node fs 的行为保持一致。
 */
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname } from 'node:path'
import type { FileSystemPort, FileStat } from '@shuvix/agent-runtime'

function toStat(st: {
  isFile(): boolean
  isDirectory(): boolean
  size: number
  mtimeMs: number
}): FileStat {
  return { isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs }
}

export const nodeCoreFsPort: FileSystemPort & { mkdir: (p: string) => Promise<void> } = {
  stat: async (path) => {
    try {
      return toStat(await stat(path))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  },
  async *readTextLines(path) {
    const stream = createReadStream(path, { encoding: 'utf-8' })
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of rl) yield line
    } finally {
      rl.close()
      stream.destroy()
    }
  },
  readFile: (path) => readFile(path, 'utf-8'),
  readBytes: async (path, offset, length) => {
    const full = await readFile(path)
    const end = Math.min(full.byteLength, offset + length)
    return Uint8Array.from(full.subarray(offset, Math.max(offset, end)))
  },
  writeFile: async (path, content) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, 'utf-8')
  },
  readdir: async (path) =>
    (await readdir(path, { withFileTypes: true })).map((d) => ({
      name: d.name,
      isDirectory: d.isDirectory()
    })),
  rename: async (from, to) => {
    if (from !== to) {
      try {
        await stat(to)
        throw new Error(`EEXIST: destination exists: ${to}`)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    await mkdir(dirname(to), { recursive: true })
    await rename(from, to)
  },
  remove: async (path) => {
    const st = await stat(path)
    if (st.isDirectory()) await rmdir(path)
    else await unlink(path)
  },
  mkdir: async (path) => {
    await mkdir(path, { recursive: true })
  }
}
