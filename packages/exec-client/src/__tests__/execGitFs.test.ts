/**
 * `createExecGitFsClient` 契约测试：用有状态内存 `ExecClient` 真跑 isomorphic-git
 * （init → writeFile/add → commit → log），并核对 readlink/symlink/stat/lstat/readFile 端口语义。
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import * as git from 'isomorphic-git'
import { createExecGitFsClient } from '../execGitFs'
import type { ExecClient } from '../client'

const norm = (p: string): string => p.replace(/\/+$/, '') || '/'
const enoent = (p: string): Error & { code: string } =>
  Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })

function makeFakeClient(): {
  client: ExecClient
  files: Map<string, Uint8Array>
  dirs: Set<string>
  symlinks: Set<string>
  readLink: Mock<(_path: string) => Promise<{ is_symlink: boolean; target?: string }>>
} {
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>(['/'])
  const symlinks = new Set<string>()
  let clock = 1000

  const addParents = (p: string): void => {
    let cur = p.slice(0, p.lastIndexOf('/')) || '/'
    while (cur !== '/' && cur !== '') {
      dirs.add(cur)
      cur = cur.slice(0, cur.lastIndexOf('/')) || '/'
    }
  }
  const dirExists = (p: string): boolean =>
    p === '/' || dirs.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`))

  const stat = vi.fn(async (path: string) => {
    const p = norm(path)
    const f = files.get(p)
    if (f) {
      return {
        exists: true,
        is_file: true,
        is_dir: false,
        is_symlink: symlinks.has(p),
        size: f.byteLength,
        mtime_ms: ++clock
      }
    }
    if (dirExists(p))
      return { exists: true, is_file: false, is_dir: true, is_symlink: false, size: 0, mtime_ms: 1 }
    return { exists: false, is_file: false, is_dir: false, is_symlink: false, size: 0, mtime_ms: 0 }
  })
  const readBytes = vi.fn(async (path: string, offset = 0, length?: number) => {
    const f = files.get(norm(path))
    if (!f) throw enoent(path)
    const end = length === undefined ? f.byteLength : Math.min(f.byteLength, offset + length)
    const data = f.slice(offset, end)
    return { data, eof: end >= f.byteLength, bytes_read: data.byteLength, total_size: f.byteLength }
  })
  const writeBytes = vi.fn(
    async (path: string, bytes: Uint8Array, _opts?: { createDirs?: boolean }) => {
      const p = norm(path)
      addParents(p)
      files.set(p, bytes.slice())
      return { bytes_written: bytes.byteLength, mtime_ms: ++clock }
    }
  )
  const remove = vi.fn(async (path: string) => {
    const p = norm(path)
    let hit = files.delete(p)
    for (const k of [...files.keys()])
      if (k.startsWith(`${p}/`)) {
        files.delete(k)
        hit = true
      }
    for (const d of [...dirs])
      if (d !== '/' && (d === p || d.startsWith(`${p}/`))) {
        dirs.delete(d)
        hit = true
      }
    if (!hit) throw enoent(p)
  })
  const readdir = vi.fn(async (path: string) => {
    const p = norm(path)
    if (!dirExists(p)) throw enoent(p)
    const prefix = `${p}/`
    const out = new Map<string, boolean>()
    for (const k of [...files.keys(), ...dirs]) {
      if (!k.startsWith(prefix)) continue
      const [seg, ...rest] = k.slice(prefix.length).split('/')
      if (seg) out.set(seg, rest.length > 0)
    }
    return [...out.entries()].map(([name, is_dir]) => ({ name, is_dir }))
  })
  const rename = vi.fn(async (from: string, to: string) => {
    const a = norm(from)
    const b = norm(to)
    const moved = [...files.entries()].filter(([k]) => k === a || k.startsWith(`${a}/`))
    for (const [k] of moved) files.delete(k)
    for (const [k, v] of moved) {
      addParents(b + k.slice(a.length))
      files.set(b + k.slice(a.length), v)
    }
  })
  const readLink = vi.fn(
    async (_path: string): Promise<{ is_symlink: boolean; target?: string }> => ({
      is_symlink: false
    })
  )
  const client = {
    stat,
    readBytes,
    writeBytes,
    remove,
    readdir,
    rename,
    readLink
  } as unknown as ExecClient
  return { client, files, dirs, symlinks, readLink }
}

const DIR = '/repo'
const GITDIR = `${DIR}/.git`

describe('createExecGitFsClient', () => {
  let rig: ReturnType<typeof makeFakeClient>
  let gfs: ReturnType<typeof createExecGitFsClient>

  beforeEach(() => {
    rig = makeFakeClient()
    gfs = createExecGitFsClient(() => rig.client)
  })

  it('isomorphic-git 全流程 init → writeFile/add → commit → log 在内存 fake 上真跑通', async () => {
    await git.init({ fs: gfs, dir: DIR, gitdir: GITDIR })
    expect(rig.dirs.has(GITDIR)).toBe(true)

    await gfs.promises.mkdir(`${DIR}/docs`, { mode: 0o755 })
    expect(rig.dirs.has(`${DIR}/docs`)).toBe(true)
    await gfs.promises.writeFile(`${DIR}/docs/a.md`, 'hello git')
    await git.add({ fs: gfs, dir: DIR, gitdir: GITDIR, filepath: 'docs/a.md' })
    const sha = await git.commit({
      fs: gfs,
      dir: DIR,
      gitdir: GITDIR,
      message: 'feat: add doc',
      author: { name: 'Git Tester', email: '{{REDACTED_EMAIL_6dnzzufm}}' }
    })
    expect(sha).toMatch(/^[0-9a-f]{40}$/)

    const commits = await git.log({ fs: gfs, dir: DIR, gitdir: GITDIR })
    expect(commits).toHaveLength(1)
    expect(commits[0].oid).toBe(sha)
    expect(commits[0].commit.message.trim()).toBe('feat: add doc')

    const objects = [...rig.files.keys()].filter((p) => p.startsWith(`${GITDIR}/objects/`))
    expect(objects.length).toBeGreaterThan(0)
    expect((await gfs.promises.stat(`${DIR}/docs`)).isDirectory()).toBe(true)
    expect((await gfs.promises.lstat(`${DIR}/docs/a.md`)).isFile()).toBe(true)
  })

  it('readlink 返回目标、非符号链接 EINVAL、底层普通错误补 node 错误码', async () => {
    rig.readLink.mockResolvedValueOnce({ is_symlink: true, target: '../target' })
    await expect(gfs.promises.readlink!('/link-a')).resolves.toBe('../target')

    rig.readLink.mockResolvedValueOnce({ is_symlink: false })
    await expect(gfs.promises.readlink!('/not-link')).rejects.toMatchObject({ code: 'EINVAL' })

    rig.readLink.mockRejectedValueOnce(new Error('transport lost'))
    const err: unknown = await gfs.promises.readlink!('/broken').then(undefined, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    const code = (err as { code?: string }).code
    expect(typeof code).toBe('string')
    expect(code!.length).toBeGreaterThan(0)
  })

  it('symlink 显式拒绝 ENOSYS；stat/lstat 对不存在路径 ENOENT、对符号链接报 isSymbolicLink', async () => {
    await expect(gfs.promises.symlink!('../t', '/link-b')).rejects.toMatchObject({ code: 'ENOSYS' })
    await expect(gfs.promises.stat('/missing')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(gfs.promises.lstat('/missing')).rejects.toMatchObject({ code: 'ENOENT' })

    rig.symlinks.add('/sym')
    await gfs.promises.writeFile('/sym', 'target-text')
    rig.symlinks.add('/sym')
    expect((await gfs.promises.lstat('/sym')).isSymbolicLink()).toBe(true)
    expect((await gfs.promises.lstat('/sym')).isDirectory()).toBe(false)
  })

  it('readFile 对二进制默认返回 Uint8Array、utf8 encoding 返回 string', async () => {
    const bytes = new Uint8Array([0, 255, 65, 10])
    await gfs.promises.writeFile('/bin.dat', bytes)
    const raw = await gfs.promises.readFile('/bin.dat')
    expect(raw).toBeInstanceOf(Uint8Array)
    expect(Array.from(raw as Uint8Array)).toEqual([0, 255, 65, 10])
    await expect(gfs.promises.readFile('/bin.dat', { encoding: 'utf8' })).resolves.toBe(
      new TextDecoder('utf-8').decode(bytes)
    )
    await expect(gfs.promises.readFile('/bin.dat', 'utf8')).resolves.toBe(
      new TextDecoder('utf-8').decode(bytes)
    )
  })
})
