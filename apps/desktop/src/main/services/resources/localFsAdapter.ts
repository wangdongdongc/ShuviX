/**
 * 本地文件系统 ResourceProvider 辅助适配器 —— 封装常见 Node fs 操作与 ripgrep 搜索，
 * 并保证路径严格落在根目录内、输出中的路径全部回写为 `shuvix://` URI。
 */
import { createReadStream } from 'node:fs'
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import {
  ResourceError,
  type ResourceDirEntry,
  type ResourceGrepMatch,
  type ResourceGrepResult,
  type ResourceStat
} from '@shuvix/agent-runtime'
import { rgSearch } from '../../utils/toolUtils/ripgrep'
import { getLocalExecClient } from '../../utils/execd/localExecDriver'

/** 将相对路径安全拼到 rootDir 下；任何逃逸 rootDir 的路径直接抛 ResourceError */
export function safeSubPath(rootDir: string, relPath: string | undefined, uri: string): string {
  const root = resolve(rootDir)
  if (!relPath) return root
  const target = resolve(root, relPath)
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new ResourceError('INVALID_URI', uri, `Invalid resource path: ${uri}`)
  }
  return target
}

export async function localStat(absPath: string, readonly: boolean): Promise<ResourceStat | null> {
  try {
    const st = await stat(absPath)
    return {
      isDirectory: st.isDirectory(),
      size: st.size,
      version: String(st.mtimeMs),
      readonly
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

export async function* localReadTextLines(absPath: string): AsyncIterable<string> {
  const stream = createReadStream(absPath, { encoding: 'utf-8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      yield line
    }
  } finally {
    rl.close()
    stream.destroy()
  }
}

export async function localReadBytes(absPath: string): Promise<Uint8Array> {
  const buf = await readFile(absPath)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

export async function localListDir(absPath: string): Promise<ResourceDirEntry[]> {
  try {
    const entries = await readdir(absPath, { withFileTypes: true })
    return entries
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

let writeTmpSeq = 0

/** 同目录临时文件 + 原子 rename（保留既有文件权限），避免读到半截文件或打断 inode 监听 */
export async function localWriteFile(absPath: string, content: string): Promise<string> {
  const dir = dirname(absPath)
  await mkdir(dir, { recursive: true })
  const mode = await stat(absPath).then(
    (s) => s.mode,
    () => null
  )
  const tmpPath = join(dir, `.${basename(absPath)}.${process.pid}.${writeTmpSeq++}.tmp`)
  try {
    await writeFile(tmpPath, content, 'utf-8')
    if (mode !== null) await chmod(tmpPath, mode)
    await rename(tmpPath, absPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
  const st = await stat(absPath)
  return String(st.mtimeMs)
}

export async function localMove(
  fromAbs: string,
  toAbs: string,
  toUri: string
): Promise<void> {
  const caseOnly = fromAbs.toLowerCase() === toAbs.toLowerCase()
  if (!caseOnly) {
    try {
      await stat(toAbs)
      throw new ResourceError('CONFLICT', toUri, `Resource already exists: ${toUri}`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  await mkdir(dirname(toAbs), { recursive: true })
  await rename(fromAbs, toAbs)
}

export async function localDelete(absPath: string): Promise<void> {
  const st = await stat(absPath)
  if (st.isDirectory()) {
    await rmdir(absPath)
  } else {
    await unlink(absPath)
  }
}

/**
 * 在本地目录或单文件上跑 ripgrep，并将命中路径映射回 `shuvix://` URI（绝不泄露物理路径）。
 */
export async function localGrep(
  rootDir: string,
  searchAbs: string,
  toUri: (relPosix: string) => string,
  opts: { pattern: string; include?: string; limit: number }
): Promise<ResourceGrepResult> {
  const st = await localStat(searchAbs, true)
  if (!st) return { matches: [], truncated: false }

  const matches: ResourceGrepMatch[] = []
  const root = resolve(rootDir)
  const isFile = !st.isDirectory
  const cwd = isFile ? dirname(searchAbs) : searchAbs
  const target = isFile ? relative(cwd, searchAbs) : undefined

  // 本适配器只服务控制面本地资源：必须显式用控制面本机 execd 客户端，
  // 不能用 rgSearch 缺省的 getDefaultExecClient()（双容器下是远端执行面 execd，没有 /config 路径）。
  const res = await rgSearch({
    cwd,
    ...(target ? { target } : {}),
    pattern: opts.pattern,
    ...(opts.include ? { include: opts.include } : {}),
    limit: opts.limit,
    client: await getLocalExecClient(),
    isRemote: false
  })

  for (const hit of res.matches) {
    const absHit = resolve(cwd, hit.path)
    const rel = relative(root, absHit).replace(/\\/g, '/')
    if (rel.startsWith('..')) continue
    matches.push({
      uri: toUri(rel),
      line: hit.lineNum,
      text: hit.lineText
    })
  }

  return { matches, truncated: res.truncated }
}
