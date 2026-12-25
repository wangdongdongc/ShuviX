/**
 * git 远端本地动作（remote / merge）与目录互斥锁契约测试：
 * 使用真实 node:fs 临时仓库 + isomorphic-git（不 mock git 实现），工具调用经 invokeTool。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as nodeFs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as git from 'isomorphic-git'

import type { GitEnv, GitFsClient } from '../env'
import {
  createGitTool,
  buildGitParamsSchema,
  type CreateGitToolOptions,
  type GitTool
} from '../tool'
import { GIT_OPS } from '../ops'
import { GIT_HELP_TOPICS, buildGitHelp } from '../help'
import { withGitDirLock } from '../dirMutex'
import { invokeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'

const AUTHOR = { name: 'Fixture Author', email: 'fixture@example.com' }

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) {
    nodeFs.rmSync(d, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function makeDir(): string {
  const d = nodeFs.mkdtempSync(join(tmpdir(), 'shuvix-git-remote-'))
  dirs.push(d)
  return d
}

function envFor(dir: string): GitEnv {
  return { fs: nodeFs as unknown as GitFsClient, dir }
}

async function makeRepo(): Promise<string> {
  const dir = makeDir()
  const fs = envFor(dir).fs
  await git.init({ fs, dir, defaultBranch: 'main' })
  await git.setConfig({ fs, dir, path: 'user.name', value: AUTHOR.name })
  await git.setConfig({ fs, dir, path: 'user.email', value: AUTHOR.email })
  return dir
}

function writeFile(dir: string, rel: string, content: string): void {
  nodeFs.writeFileSync(join(dir, rel), content)
}

async function commitAll(dir: string, message: string): Promise<string> {
  const fs = envFor(dir).fs
  const status = await git.statusMatrix({ fs, dir })
  for (const [filepath, , work, stage] of status) {
    if (work !== stage) await git.add({ fs, dir, filepath })
  }
  return git.commit({ fs, dir, message, author: AUTHOR })
}

function makeTool(dir: string, extra: Partial<CreateGitToolOptions> = {}): GitTool {
  return createGitTool({ getEnv: () => envFor(dir), ...extra })
}

function detailsOf(result: { details?: unknown }): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>
}

async function callGit(
  tool: GitTool,
  args: Record<string, unknown>
): Promise<{ text: string; details: Record<string, unknown>; isError?: boolean }> {
  const inv = await invokeTool(tool, args as never)
  return {
    text: resultText(inv.result),
    details: detailsOf(inv.result),
    isError: inv.result.isError
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('git remote/merge 静态契约与 remote 操作', () => {
  it('GR-01 GIT_OPS、参数 schema 与工具 description 覆盖 5 个新 action', () => {
    const names = GIT_OPS.map((o) => o.name)
    const desc = makeTool('/tmp').description
    for (const a of ['remote', 'fetch', 'merge', 'push', 'clone']) {
      expect(names).toContain(a)
      expect(desc).toContain(`${a}(`)
    }
    expect(names).not.toContain('pull')

    const schema = buildGitParamsSchema() as unknown as {
      properties: Record<string, { enum?: string[] }>
    }
    const actionEnum = schema.properties.action?.enum ?? []
    for (const a of ['remote', 'fetch', 'merge', 'push', 'clone']) {
      expect(actionEnum).toContain(a)
    }
    expect(actionEnum).not.toContain('pull')
    for (const key of [
      'url',
      'remote',
      'remoteRef',
      'prune',
      'abortOnConflict',
      'allowUnrelatedHistories'
    ]) {
      expect(schema.properties).toHaveProperty(key)
    }
    expect(GIT_OPS.find((o) => o.name === 'merge')?.required).toEqual(['ref'])
    expect(GIT_OPS.find((o) => o.name === 'clone')?.required).toEqual(['url'])
  })

  it('GR-02 help 的 usage 与 topic 枚举包含 remote', async () => {
    expect(GIT_OPS.find((o) => o.name === 'help')?.usage).toContain('remote')
    expect(GIT_HELP_TOPICS).toContain('remote')
    const dir = await makeRepo()
    const res = await callGit(makeTool(dir), { action: 'help', topic: 'remote' })
    expect(res.text).toContain('## remote')
  })

  it('GR-03 buildGitHelp 清单含 5 个新 action 且无过时网络禁用说明', () => {
    const help = buildGitHelp()
    for (const a of ['remote', 'fetch', 'merge', 'push', 'clone']) {
      expect(help).toContain(`- ${a}(`)
    }
    expect(help).not.toContain('no clone/fetch/pull/push')
    expect(help).not.toContain('network git is out of scope')
  })

  it('GR-04 空仓库无 url 的 remote 返回 No remotes configured. 且无 error', async () => {
    const dir = await makeRepo()
    const res = await callGit(makeTool(dir), { action: 'remote' })
    expect(res.text).toBe('No remotes configured.')
    expect(res.details.error).toBeUndefined()
  })

  it('GR-05 remote(url) 默认 origin 落盘并可 list 回显', async () => {
    const dir = await makeRepo()
    const tool = makeTool(dir)
    const url = 'https://example.com/team/repo.git'
    const setRes = await callGit(tool, { action: 'remote', url })
    expect(setRes.text).toBe(`Remote "origin" set to ${url}`)

    const listRes = await callGit(tool, { action: 'remote' })
    expect(listRes.text).toContain('origin')
    expect(listRes.text).toContain(url)
    expect(await git.getConfig({ fs: envFor(dir).fs, dir, path: 'remote.origin.url' })).toBe(url)
  })

  it('GR-06 remote 指定 name 与二次 force 覆盖不影响 origin', async () => {
    const dir = await makeRepo()
    const tool = makeTool(dir)
    const originUrl = 'https://example.com/origin.git'
    const upUrl1 = 'https://example.com/up-1.git'
    const upUrl2 = 'https://example.com/up-2.git'
    await callGit(tool, { action: 'remote', url: originUrl })
    await callGit(tool, { action: 'remote', name: 'up', url: upUrl1 })
    const overwrite = await callGit(tool, {
      action: 'remote',
      name: 'up',
      url: upUrl2,
      force: true
    })
    expect(overwrite.text).toBe(`Remote "up" set to ${upUrl2}`)

    const listRes = await callGit(tool, { action: 'remote' })
    expect(listRes.text).toContain(`up\t${upUrl2}`)
    expect(listRes.text).toContain(`origin\t${originUrl}`)
    expect(listRes.text).not.toContain(upUrl1)
    const fs = envFor(dir).fs
    expect(await git.getConfig({ fs, dir, path: 'remote.up.url' })).toBe(upUrl2)
    expect(await git.getConfig({ fs, dir, path: 'remote.origin.url' })).toBe(originUrl)
  })

  it('GR-07 含 userinfo 的远端 URL 原样保存与回显', async () => {
    const dir = await makeRepo()
    const tool = makeTool(dir)
    const url = `https://user:${'userinfo-pass'}@host/team/r.git`
    const res = await callGit(tool, { action: 'remote', url })
    expect(res.text).toBe(`Remote "origin" set to ${url}`)
    expect(await git.getConfig({ fs: envFor(dir).fs, dir, path: 'remote.origin.url' })).toBe(url)

    const listRes = await callGit(tool, { action: 'remote' })
    const remotes = listRes.details.remotes as Array<{ remote: string; url: string }>
    expect(remotes[0]).toEqual({ remote: 'origin', url })
  })

  it('GR-08 纯空白 url 走 list 分支，空 name 回退默认 origin', async () => {
    const dir = await makeRepo()
    const tool = makeTool(dir)
    const blank = await callGit(tool, { action: 'remote', url: '   ' })
    expect(blank.text).toBe('No remotes configured.')

    const url = 'https://example.com/blank-name.git'
    const setRes = await callGit(tool, { action: 'remote', name: '', url })
    expect(setRes.text).toBe(`Remote "origin" set to ${url}`)
    expect(await git.getConfig({ fs: envFor(dir).fs, dir, path: 'remote.origin.url' })).toBe(url)
  })
})

describe('git merge 操作', () => {
  it('GR-09 merge 缺 ref 或 ref 为空串回参数错误且不调用 getEnv', async () => {
    const dir = await makeRepo()
    const getEnv = vi.fn(() => envFor(dir))
    const tool = createGitTool({ getEnv })
    for (const args of [{ action: 'merge' }, { action: 'merge', ref: '' }]) {
      const res = await callGit(tool, args)
      expect(res.text).toContain('Error: Missing required parameter "ref"')
      expect(res.text).toContain('Usage:')
      expect(res.details.error).toBeTruthy()
    }
    expect(getEnv).not.toHaveBeenCalled()
  })

  it('GR-10 merge fast-forward 更新分支与工作区文件', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'a.txt', 'base\n')
    await commitAll(dir, 'base')
    await git.branch({ fs: envFor(dir).fs, dir, ref: 'feat' })
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'feat' })
    writeFile(dir, 'a.txt', 'feat content\n')
    await commitAll(dir, 'feat advance')
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'main' })

    const res = await callGit(makeTool(dir), { action: 'merge', ref: 'feat' })
    expect(res.text).toContain('Fast-forwarded to ')
    expect(res.details.fastForward).toBe(true)
    expect(typeof res.details.oid).toBe('string')
    expect(res.text).toContain(String(res.details.oid).slice(0, 12))
    const fs = envFor(dir).fs
    expect(await git.resolveRef({ fs, dir, ref: 'HEAD' })).toBe(res.details.oid)
    expect(nodeFs.readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('feat content\n')
  })

  it('GR-11 merge 冲突默认干净中止且不改工作区', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'c.txt', 'base\n')
    await commitAll(dir, 'base')
    await git.branch({ fs: envFor(dir).fs, dir, ref: 'feat' })
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'feat' })
    writeFile(dir, 'c.txt', 'feat side\n')
    await commitAll(dir, 'feat change')
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'main' })
    writeFile(dir, 'c.txt', 'main side\n')
    await commitAll(dir, 'main change')

    const res = await callGit(makeTool(dir), { action: 'merge', ref: 'feat' })
    expect(res.text.startsWith('Error:')).toBe(true)
    expect(res.text).toContain('c.txt')
    expect(res.text).toContain('abortOnConflict:false')
    expect(res.details.conflicted).not.toBe(true)
    expect(nodeFs.readFileSync(join(dir, 'c.txt'), 'utf8')).toBe('main side\n')
  })

  it('GR-12 merge abortOnConflict:false 写入冲突标记并返回解决指引', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'c.txt', 'base\n')
    await commitAll(dir, 'base')
    await git.branch({ fs: envFor(dir).fs, dir, ref: 'feat' })
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'feat' })
    writeFile(dir, 'c.txt', 'feat side\n')
    await commitAll(dir, 'feat change')
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'main' })
    writeFile(dir, 'c.txt', 'main side\n')
    await commitAll(dir, 'main change')

    const res = await callGit(makeTool(dir), {
      action: 'merge',
      ref: 'feat',
      abortOnConflict: false
    })
    expect(res.text.startsWith('Error:')).toBe(false)
    expect(res.details.error).toBeUndefined()
    expect(res.text).toContain('Merge stopped with conflicts')
    expect(res.text).toContain('c.txt')
    expect(res.text).toContain('git add')
    expect(res.text).toContain('commit')
    expect(res.details.conflicted).toBe(true)
    expect(nodeFs.readFileSync(join(dir, 'c.txt'), 'utf8')).toContain('<<<<<<<')
  })

  it('GR-13 重复合并已包含分支返回 Already up to date.', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'a.txt', 'one\n')
    await commitAll(dir, 'one')
    const first = await callGit(makeTool(dir), { action: 'merge', ref: 'main' })
    expect(first.text.startsWith('Error:')).toBe(false)
    const second = await callGit(makeTool(dir), { action: 'merge', ref: 'main' })
    expect(second.text).toBe('Already up to date.')
  })

  it('GR-14 无共同祖先的两个历史需显式 allowUnrelatedHistories 才能合并', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'a.txt', 'a\n')
    await commitAll(dir, 'root a')

    const fs = envFor(dir).fs
    const fullAuthor = { ...AUTHOR, timestamp: Math.floor(Date.now() / 1000), timezoneOffset: 0 }
    const bBlob = await git.writeBlob({ fs, dir, blob: Buffer.from('b\n') })
    const otherTree = await git.writeTree({
      fs,
      dir,
      tree: [{ mode: '100644', path: 'b.txt', oid: bBlob, type: 'blob' }]
    })
    const otherCommit = await git.writeCommit({
      fs,
      dir,
      commit: {
        message: 'root b',
        tree: otherTree,
        parent: [],
        author: fullAuthor,
        committer: fullAuthor
      }
    })
    await git.writeRef({ fs, dir, ref: 'refs/heads/other', value: otherCommit })

    const tool = makeTool(dir)
    const denied = await callGit(tool, {
      action: 'merge',
      ref: 'other',
      authorName: AUTHOR.name,
      authorEmail: AUTHOR.email
    })
    expect(denied.text.startsWith('Error:')).toBe(true)

    const allowed = await callGit(tool, {
      action: 'merge',
      ref: 'other',
      allowUnrelatedHistories: true,
      authorName: AUTHOR.name,
      authorEmail: AUTHOR.email
    })
    expect(allowed.text.startsWith('Error:')).toBe(false)
    expect(allowed.details.error).toBeUndefined()
    const tree = await git.readTree({ fs, dir, oid: String(allowed.details.oid) })
    expect(tree.tree.map((entry) => entry.path).sort()).toEqual(['a.txt', 'b.txt'])
    expect(nodeFs.readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n')
    expect(nodeFs.readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b\n')
  })

  it('GR-19 merge 拒绝有未提交跟踪文件改动的工作区且保留原改动，commit 后可正常合并', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'a.txt', 'base a\n')
    await commitAll(dir, 'base')
    await git.branch({ fs: envFor(dir).fs, dir, ref: 'feat' })
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'feat' })
    writeFile(dir, 'b.txt', 'feat b\n')
    await git.add({ fs: envFor(dir).fs, dir, filepath: 'b.txt' })
    await commitAll(dir, 'feat b')
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'main' })

    writeFile(dir, 'a.txt', 'local uncommitted a\n')
    const tool = makeTool(dir)
    const blocked = await callGit(tool, { action: 'merge', ref: 'feat' })
    expect(blocked.text.startsWith('Error:')).toBe(true)
    expect(blocked.text).toContain('uncommitted changes')
    expect(blocked.details.error).toBeTruthy()
    expect(nodeFs.readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('local uncommitted a\n')

    // 通过同一 git 工具实例 add + commit（共享工具 cache，与真实 agent 流程一致）
    expect(
      (await callGit(tool, { action: 'add', paths: ['a.txt'] })).text.startsWith('Error:')
    ).toBe(false)
    expect(
      (await callGit(tool, { action: 'commit', message: 'commit local a' })).text.startsWith(
        'Error:'
      )
    ).toBe(false)
    const merged = await callGit(tool, { action: 'merge', ref: 'feat' })
    expect(merged.text.startsWith('Error:')).toBe(false)
    expect(merged.details.error).toBeUndefined()
    expect(nodeFs.readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('local uncommitted a\n')
    expect(nodeFs.readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('feat b\n')
  })

  it('GR-15 非 ff 合并透传 authorName/authorEmail 到 merge commit', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'base.txt', 'base\n')
    await commitAll(dir, 'base')
    await git.branch({ fs: envFor(dir).fs, dir, ref: 'feat' })
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'feat' })
    writeFile(dir, 'feat.txt', 'from feat\n')
    await commitAll(dir, 'feat file')
    await git.checkout({ fs: envFor(dir).fs, dir, ref: 'main' })
    writeFile(dir, 'main.txt', 'from main\n')
    await commitAll(dir, 'main file')

    const authorName = 'Merge Author'
    const authorEmail = 'merge-author@example.com'
    const res = await callGit(makeTool(dir), {
      action: 'merge',
      ref: 'feat',
      authorName,
      authorEmail
    })
    expect(res.details.mergeCommit).toBe(true)
    const head = await git.resolveRef({ fs: envFor(dir).fs, dir, ref: 'HEAD' })
    const commit = await git.readCommit({ fs: envFor(dir).fs, dir, oid: head })
    expect(commit.commit.author.name).toBe(authorName)
    expect(commit.commit.author.email).toBe(authorEmail)
    expect(commit.commit.committer?.name).toBe(authorName)
    expect(commit.commit.committer?.email).toBe(authorEmail)
  })

  it('GR-17 merge 不存在的 ref 回业务错误文本而不抛异常', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'a.txt', 'one\n')
    await commitAll(dir, 'one')
    const res = await callGit(makeTool(dir), { action: 'merge', ref: 'no-such-ref' })
    expect(res.text.startsWith('Error:')).toBe(true)
    expect(res.details.error).toBeTruthy()
    expect(res.details.conflicted).not.toBe(true)
  })

  it('GR-18 resolveDir 收到 mutates:true，askOp command 按契约格式化', async () => {
    const dir = await makeRepo()
    writeFile(dir, 'a.txt', 'one\n')
    await commitAll(dir, 'one')
    const resolveDir = vi.fn(async (_requested: string) => dir)
    const askOp = vi.fn(async (_info: { command: string }) => {})
    const tool = createGitTool({
      getEnv: () => envFor(dir),
      resolveDir,
      askOp
    })
    const url = 'https://example.com/team/r.git'
    const r1 = await callGit(tool, { action: 'remote', name: 'up', url })
    expect(r1.text.startsWith('Error:')).toBe(false)
    expect(askOp.mock.calls[0][0].command).toBe(`git remote up ${url}`)

    const r2 = await callGit(tool, { action: 'merge', ref: 'main', abortOnConflict: false })
    expect(r2.text.startsWith('Error:')).toBe(false)
    expect(askOp.mock.calls[1][0].command).toBe('git merge (allow-conflicts) main')

    const r3 = await callGit(tool, { action: 'remote', url, dir: 'nested/sub' })
    expect(r3.text.startsWith('Error:')).toBe(false)
    expect(resolveDir).toHaveBeenCalledWith(
      'nested/sub',
      expect.objectContaining({ action: 'remote', mutates: true })
    )
  })
})

describe('withGitDirLock', () => {
  it('GR-16 目录锁串行化同目录（尾部斜杠归一）、允许跨目录并行且异常后释放', async () => {
    const dir = await makeRepo()
    const otherDir = makeDir()
    const gate = deferred()
    const events: string[] = []

    const first = withGitDirLock(`${dir}/`, async () => {
      events.push('start1')
      await gate.promise
      events.push('end1')
      return 'first'
    })
    const second = withGitDirLock(dir, async () => {
      events.push('start2')
      return 'second'
    })
    const parallelOther = withGitDirLock(otherDir, async () => {
      events.push('otherDir')
      return 'other'
    })
    await parallelOther
    expect(events).toContain('otherDir')
    expect(events).not.toContain('start2')
    gate.resolve()
    expect(await Promise.all([first, second])).toEqual(['first', 'second'])
    expect(events.indexOf('end1')).toBeLessThan(events.indexOf('start2'))

    await expect(
      withGitDirLock(dir, async () => {
        throw new Error('lock task failed')
      })
    ).rejects.toThrow('lock task failed')
    expect(await withGitDirLock(dir, async () => 'after-error')).toBe('after-error')
  })
})
