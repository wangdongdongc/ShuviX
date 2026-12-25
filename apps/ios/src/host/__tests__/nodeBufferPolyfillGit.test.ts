/**
 * Buffer polyfill 下的 isomorphic-git 与 `git` 工具端到端回归（GIT-01~03、TOOL-01~02）。
 * - GIT-01 直接调 isomorphic-git 验证根因（Buffer 缺失时裸全局 Buffer 触发 TypeError，不经工具吞错）；
 * - GIT-02/03 验证补齐 polyfill 后分支、非快进合并链路；
 * - TOOL-01/02 走 `createGitTool` + `createExecGitFsClient`（内存 fake `ExecClient`）复刻 iOS 宿主 git 路径。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as git from 'isomorphic-git'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createExecGitFsClient, type ExecClient } from '@shuvix/exec-client'
import { createGitTool } from '@shuvix/agent-runtime'
import { executeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import { ensureNodeBufferPolyfill } from '../nodeBufferPolyfill'

const globalScope = globalThis as unknown as { Buffer?: unknown }
const AUTHOR = { name: 'Polyfill Tester', email: 'polyfill-tester@example.com' }

function expectCleanMatrix(rows: Array<[string, number, number, number]>): void {
  const dirty = rows.filter(
    ([, head, workdir, stage]) => !(head === 1 && workdir === 1 && stage === 1)
  )
  expect(dirty).toEqual([])
}

const norm = (p: string): string => {
  const n = path.posix.normalize(p.replace(/\\/g, '/'))
  return n.length > 1 ? n.replace(/\/+$/, '') || '/' : n
}
const enoent = (p: string): Error & { code: string } =>
  Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })

/** 精简自 `exec-client/src/__tests__/execGitFs.test.ts` 的有状态内存 ExecClient fake */
function makeFakeExecClient(): ExecClient {
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>(['/'])
  const mtimes = new Map<string, number>()
  let clock = 1_700_000_000_000

  const addParents = (p: string): void => {
    let cur = p.slice(0, p.lastIndexOf('/')) || '/'
    while (cur !== '/' && cur !== '') {
      dirs.add(cur)
      cur = cur.slice(0, cur.lastIndexOf('/')) || '/'
    }
  }
  const dirExists = (p: string): boolean =>
    p === '/' || dirs.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`))

  const stat = async (
    pathArg: string
  ): Promise<{
    exists: boolean
    is_file: boolean
    is_dir: boolean
    is_symlink: boolean
    size: number
    mtime_ms: number
  }> => {
    const p = norm(pathArg)
    const f = files.get(p)
    if (f) {
      return {
        exists: true,
        is_file: true,
        is_dir: false,
        is_symlink: false,
        size: f.byteLength,
        mtime_ms: mtimes.get(p) ?? clock
      }
    }
    if (dirExists(p)) {
      return { exists: true, is_file: false, is_dir: true, is_symlink: false, size: 0, mtime_ms: 1 }
    }
    return { exists: false, is_file: false, is_dir: false, is_symlink: false, size: 0, mtime_ms: 0 }
  }
  const readBytes = async (
    pathArg: string,
    offset = 0,
    length?: number
  ): Promise<{ data: Uint8Array; eof: boolean; bytes_read: number; total_size: number }> => {
    const f = files.get(norm(pathArg))
    if (!f) throw enoent(pathArg)
    const end = length === undefined ? f.byteLength : Math.min(f.byteLength, offset + length)
    const data = f.slice(offset, end)
    return { data, eof: end >= f.byteLength, bytes_read: data.byteLength, total_size: f.byteLength }
  }
  const writeBytes = async (
    pathArg: string,
    bytes: Uint8Array
  ): Promise<{ bytes_written: number; mtime_ms: number }> => {
    const p = norm(pathArg)
    addParents(p)
    files.set(p, bytes.slice())
    mtimes.set(p, ++clock)
    return { bytes_written: bytes.byteLength, mtime_ms: clock }
  }
  const remove = async (pathArg: string): Promise<void> => {
    const p = norm(pathArg)
    let hit = files.delete(p)
    mtimes.delete(p)
    for (const k of [...files.keys()]) {
      if (k.startsWith(`${p}/`)) {
        files.delete(k)
        mtimes.delete(k)
        hit = true
      }
    }
    for (const d of [...dirs]) {
      if (d !== '/' && (d === p || d.startsWith(`${p}/`))) {
        dirs.delete(d)
        hit = true
      }
    }
    if (!hit) throw enoent(p)
  }
  const readdir = async (pathArg: string): Promise<Array<{ name: string; is_dir: boolean }>> => {
    const p = norm(pathArg)
    if (!dirExists(p)) throw enoent(p)
    const prefix = `${p}/`
    const out = new Map<string, boolean>()
    for (const k of [...files.keys(), ...dirs]) {
      if (!k.startsWith(prefix)) continue
      const [seg, ...rest] = k.slice(prefix.length).split('/')
      if (seg) out.set(seg, rest.length > 0)
    }
    return [...out.entries()].map(([name, is_dir]) => ({ name, is_dir }))
  }
  const rename = async (from: string, to: string): Promise<void> => {
    const a = norm(from)
    const b = norm(to)
    const moved = [...files.entries()].filter(([k]) => k === a || k.startsWith(`${a}/`))
    for (const [k] of moved) files.delete(k)
    for (const [k, v] of moved) {
      addParents(b + k.slice(a.length))
      files.set(b + k.slice(a.length), v)
    }
  }
  const readLink = async (): Promise<{ is_symlink: boolean; target?: string }> => ({
    is_symlink: false
  })

  return { stat, readBytes, writeBytes, remove, readdir, rename, readLink } as unknown as ExecClient
}

function expectToolOk(res: Awaited<ReturnType<typeof executeTool>>): {
  text: string
  details: Record<string, unknown>
} {
  const text = resultText(res)
  const details = (res.details ?? {}) as Record<string, unknown>
  expect(res.isError).not.toBe(true)
  expect(text.startsWith('Error:'), text).toBe(false)
  expect(details.error).toBeUndefined()
  return { text, details }
}

describe('Buffer polyfill 下的 isomorphic-git 与 git 工具', () => {
  let originalBuffer: unknown
  let tempDirs: string[]

  beforeEach(() => {
    originalBuffer = globalScope.Buffer
    tempDirs = []
  })

  afterEach(() => {
    if (originalBuffer === undefined) {
      delete globalScope.Buffer
    } else {
      globalScope.Buffer = originalBuffer
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  const makeRepoDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuvix-polyfill-git-'))
    tempDirs.push(dir)
    return dir
  }

  it('GIT-01（反向对照）：原生 Buffer 下 init 后撤掉 Buffer 且不装 polyfill，git.add 抛 TypeError', async () => {
    const dir = makeRepoDir()
    await git.init({ fs, dir, defaultBranch: 'main' })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello buffer\n')

    globalScope.Buffer = undefined
    await expect(git.add({ fs, dir, filepath: 'a.txt' })).rejects.toBeInstanceOf(TypeError)
    await expect(git.add({ fs, dir, filepath: 'a.txt' })).rejects.toThrow(
      /isBuffer|Buffer|reading '(from|alloc|concat)'/
    )
  })

  it('GIT-02：补齐 polyfill 后 init / add / commit / branch / checkout 全链路正常且工作区干净', async () => {
    const dir = makeRepoDir()
    globalScope.Buffer = undefined
    ensureNodeBufferPolyfill()

    await git.init({ fs, dir, defaultBranch: 'main' })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'main v1\n')
    await git.add({ fs, dir, filepath: 'a.txt' })
    const oid1 = await git.commit({ fs, dir, message: 'main initial', author: AUTHOR })

    await git.branch({ fs, dir, ref: 'feat', checkout: true })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'feat v2\n')
    await git.add({ fs, dir, filepath: 'a.txt' })
    const oid2 = await git.commit({ fs, dir, message: 'feat change', author: AUTHOR })

    expect(oid1).not.toBe(oid2)
    const mainLog = await git.log({ fs, dir, ref: 'main' })
    expect(mainLog.map((c) => c.oid)).toEqual([oid1])

    await git.checkout({ fs, dir, ref: 'main' })
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('main v1\n')
    expectCleanMatrix(await git.statusMatrix({ fs, dir }))
  })

  it('GIT-03：补齐 polyfill 后无冲突分叉非快进 merge 生成双父提交且两边文件齐整、状态干净', async () => {
    const dir = makeRepoDir()
    globalScope.Buffer = undefined
    ensureNodeBufferPolyfill()

    await git.init({ fs, dir, defaultBranch: 'main' })
    fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n')
    await git.add({ fs, dir, filepath: 'base.txt' })
    await git.commit({ fs, dir, message: 'base commit', author: AUTHOR })

    await git.branch({ fs, dir, ref: 'feat', checkout: true })
    fs.writeFileSync(path.join(dir, 'feat.txt'), 'from feat\n')
    await git.add({ fs, dir, filepath: 'feat.txt' })
    await git.commit({ fs, dir, message: 'feat file', author: AUTHOR })

    await git.checkout({ fs, dir, ref: 'main' })
    fs.writeFileSync(path.join(dir, 'main.txt'), 'from main\n')
    await git.add({ fs, dir, filepath: 'main.txt' })
    await git.commit({ fs, dir, message: 'main file', author: AUTHOR })

    const merged = await git.merge({
      fs,
      dir,
      theirs: 'feat',
      fastForward: false,
      author: AUTHOR,
      committer: AUTHOR,
      message: 'merge feat into main'
    })
    expect(merged.oid).toBeTruthy()

    // isomorphic-git 原生 merge 只更新 index 与分支 ref，checkout 对齐工作区后再核对内容
    await git.checkout({ fs, dir, ref: 'main', force: true })

    const latest = await git.log({ fs, dir, ref: 'main', depth: 1 })
    expect(latest[0].oid).toBe(merged.oid)
    expect(latest[0].commit.parent).toHaveLength(2)
    expect(fs.readFileSync(path.join(dir, 'base.txt'), 'utf8')).toBe('base\n')
    expect(fs.readFileSync(path.join(dir, 'main.txt'), 'utf8')).toBe('from main\n')
    expect(fs.readFileSync(path.join(dir, 'feat.txt'), 'utf8')).toBe('from feat\n')
    expectCleanMatrix(await git.statusMatrix({ fs, dir }))
  })

  it('TOOL-01：git 工具经 createExecGitFsClient 在 polyfill 下完成 init/branch/commit/checkout/log/status', async () => {
    globalScope.Buffer = undefined
    ensureNodeBufferPolyfill()

    const fakeClient = makeFakeExecClient()
    const gfs = createExecGitFsClient(() => fakeClient)
    const dir = '/repo'
    const tool = createGitTool({ getEnv: () => ({ fs: gfs, dir }) })
    const authorParams = { authorName: AUTHOR.name, authorEmail: AUTHOR.email }

    expectToolOk(await executeTool(tool, 'tool-init', { action: 'init' }))
    await gfs.promises.writeFile(`${dir}/a.txt`, 'v1 on main')
    expectToolOk(await executeTool(tool, 'tool-add-1', { action: 'add', paths: ['.'] }))
    expectToolOk(
      await executeTool(tool, 'tool-commit-1', {
        action: 'commit',
        message: 'main: add a',
        ...authorParams
      })
    )

    expectToolOk(await executeTool(tool, 'tool-branch', { action: 'branch', name: 'feat' }))
    await gfs.promises.writeFile(`${dir}/a.txt`, 'v2 on feat')
    await gfs.promises.writeFile(`${dir}/feat.txt`, 'feat branch file')
    expectToolOk(await executeTool(tool, 'tool-add-2', { action: 'add', paths: ['.'] }))
    expectToolOk(
      await executeTool(tool, 'tool-commit-2', {
        action: 'commit',
        message: 'feat: update a',
        ...authorParams
      })
    )

    expectToolOk(await executeTool(tool, 'tool-checkout', { action: 'checkout', ref: 'main' }))
    expect(await gfs.promises.readFile(`${dir}/a.txt`, 'utf8')).toBe('v1 on main')

    const mainLog = expectToolOk(
      await executeTool(tool, 'tool-log-main', { action: 'log', ref: 'main' })
    )
    const featLog = expectToolOk(
      await executeTool(tool, 'tool-log-feat', { action: 'log', ref: 'feat' })
    )
    expect(mainLog.details.fileCount).toBe(1)
    expect(featLog.details.fileCount).toBe(2)
    expect(mainLog.text.trim().split('\n')).toHaveLength(1)
    expect(featLog.text.trim().split('\n')).toHaveLength(2)

    const status = expectToolOk(await executeTool(tool, 'tool-status', { action: 'status' }))
    expect(status.text).toContain('nothing to commit, working tree clean')
  })

  it('TOOL-02：git 工具 merge 在 polyfill 下完成非快进合并，不误判脏工作区且生成双父提交', async () => {
    globalScope.Buffer = undefined
    ensureNodeBufferPolyfill()

    const fakeClient = makeFakeExecClient()
    const gfs = createExecGitFsClient(() => fakeClient)
    const dir = '/repo'
    const tool = createGitTool({ getEnv: () => ({ fs: gfs, dir }) })
    const authorParams = { authorName: AUTHOR.name, authorEmail: AUTHOR.email }

    expectToolOk(await executeTool(tool, 'merge-init', { action: 'init' }))
    await gfs.promises.writeFile(`${dir}/base.txt`, 'base\n')
    expectToolOk(await executeTool(tool, 'merge-add-0', { action: 'add', paths: ['.'] }))
    expectToolOk(
      await executeTool(tool, 'merge-commit-0', {
        action: 'commit',
        message: 'base commit',
        ...authorParams
      })
    )

    expectToolOk(await executeTool(tool, 'merge-branch', { action: 'branch', name: 'feat' }))
    await gfs.promises.writeFile(`${dir}/feat.txt`, 'from feat\n')
    expectToolOk(await executeTool(tool, 'merge-add-feat', { action: 'add', paths: ['.'] }))
    expectToolOk(
      await executeTool(tool, 'merge-commit-feat', {
        action: 'commit',
        message: 'feat file',
        ...authorParams
      })
    )

    expectToolOk(
      await executeTool(tool, 'merge-checkout-main', { action: 'checkout', ref: 'main' })
    )
    await gfs.promises.writeFile(`${dir}/main.txt`, 'from main\n')
    expectToolOk(await executeTool(tool, 'merge-add-main', { action: 'add', paths: ['.'] }))
    expectToolOk(
      await executeTool(tool, 'merge-commit-main', {
        action: 'commit',
        message: 'main file',
        ...authorParams
      })
    )

    const merged = expectToolOk(
      await executeTool(tool, 'merge-run', {
        action: 'merge',
        ref: 'feat',
        message: 'merge feat into main',
        ...authorParams
      })
    )
    expect(merged.text).not.toContain('uncommitted changes')
    expect(merged.details.mergeCommit).toBe(true)
    expect(typeof merged.details.oid).toBe('string')

    const status = expectToolOk(await executeTool(tool, 'merge-status', { action: 'status' }))
    expect(status.text).toContain('nothing to commit, working tree clean')
    expect(status.details.fileCount).toBe(0)

    expect(await gfs.promises.readFile(`${dir}/base.txt`, 'utf8')).toBe('base\n')
    expect(await gfs.promises.readFile(`${dir}/main.txt`, 'utf8')).toBe('from main\n')
    expect(await gfs.promises.readFile(`${dir}/feat.txt`, 'utf8')).toBe('from feat\n')

    const commits = await git.log({ fs: gfs, dir, ref: 'main', depth: 1 })
    expect(commits).toHaveLength(1)
    expect(commits[0].oid).toBe(merged.details.oid)
    expect(commits[0].commit.parent).toHaveLength(2)
  })
})
