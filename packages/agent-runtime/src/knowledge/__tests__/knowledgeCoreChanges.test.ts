import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DirEntry, FileStat, FileSystemPort } from '../../fileTools/port'
import type { GitEnv, GitFsClient } from '../../git/env'
import { readCommitChanges, type CommitChanges } from '../../git/gitOps'
import { createKnowledgeCore } from '../core/core'
import { posixJoin } from '../core/paths'
import { buildConceptText } from '../conceptFile'

interface Rig {
  core: ReturnType<typeof createKnowledgeCore>
  fs: FileSystemPort
  base: string
  userRoot: string
  shuvixRoot: string
  builtinRoot: string
  publish: ReturnType<typeof vi.fn>
  warn: ReturnType<typeof vi.fn>
  failListForDirOnce: { value: string | null }
}

const liveRigs: Rig[] = []

afterEach(async () => {
  for (const r of liveRigs.splice(0)) {
    await r.core.flushKnowledgeChanges().catch(() => undefined)
  }
  vi.clearAllTimers()
  vi.useRealTimers()
  for (const d of cleanupDirs.splice(0)) await rm(d, { recursive: true, force: true })
})

const cleanupDirs: string[] = []

function gitEnvForDir(dir: string): GitEnv {
  return { fs: nodeFs as unknown as GitFsClient, dir }
}

function commitsOf(bundleDir: string, depth = 50): Promise<CommitChanges[]> {
  return readCommitChanges(gitEnvForDir(bundleDir), {}, { depth })
}

function makeNodeFs(): FileSystemPort {
  return {
    async stat(path: string): Promise<FileStat | null> {
      try {
        const s = await fsp.stat(path)
        return {
          isFile: s.isFile(),
          isDirectory: s.isDirectory(),
          size: s.size,
          mtimeMs: s.mtimeMs
        }
      } catch {
        return null
      }
    },
    async readFile(path: string): Promise<string> {
      return fsp.readFile(path, 'utf8')
    },
    async readBytes(path: string, offset: number, length: number): Promise<Uint8Array> {
      const b = await fsp.readFile(path)
      return new Uint8Array(b.subarray(offset, offset + length))
    },
    async *readTextLines(path: string): AsyncIterable<string> {
      for (const line of (await fsp.readFile(path, 'utf8')).split('\n')) yield line
    },
    async writeFile(path: string, content: string): Promise<void> {
      await fsp.mkdir(dirname(path), { recursive: true })
      await fsp.writeFile(path, content, 'utf8')
    },
    async readdir(path: string): Promise<DirEntry[]> {
      const items = await fsp.readdir(path, { withFileTypes: true })
      return items.map((d) => ({ name: d.name, isDirectory: d.isDirectory() }))
    },
    async remove(path: string): Promise<void> {
      await fsp.rm(path)
    }
  }
}
async function makeRig(): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), 'shuvix-kg-'))
  cleanupDirs.push(base)
  const userRoot = join(base, 'knowledge')
  const shuvixRoot = join(base, 'knowledge-shuvix')
  const builtinRoot = join(base, 'builtin')
  await fsp.mkdir(userRoot, { recursive: true })
  await fsp.mkdir(shuvixRoot, { recursive: true })
  await fsp.mkdir(builtinRoot, { recursive: true })

  const failListForDirOnce = { value: null as string | null }
  const fs = makeNodeFs()
  const listMarkdownFiles = async (
    dir: string
  ): Promise<{ files: string[]; truncated: boolean }> => {
    if (failListForDirOnce.value && failListForDirOnce.value === dir) {
      failListForDirOnce.value = null
      throw new Error('injected listMarkdownFiles failure')
    }
    const files: string[] = []
    const walk = async (cur: string, rel: string): Promise<void> => {
      const items = await fsp.readdir(cur, { withFileTypes: true }).catch(() => [])
      for (const item of items) {
        if (item.name.startsWith('.')) continue
        const childRel = rel ? `${rel}/${item.name}` : item.name
        if (item.isDirectory()) await walk(join(cur, item.name), childRel)
        else if (item.name.endsWith('.md')) files.push(childRel)
      }
    }
    await walk(dir, '')
    return { files: files.sort(), truncated: false }
  }

  const publish = vi.fn()
  const warn = vi.fn()
  const core = createKnowledgeCore({
    paths: {
      getUserRoot: () => userRoot,
      getShuvixRoot: () => shuvixRoot,
      getBuiltinRoot: () => builtinRoot,
      join: posixJoin,
      dirExists: (p) => existsSync(p),
      language: () => 'en',
      builtinDisplayName: () => 'ShuviX Manual'
    },
    fs,
    listMarkdownFiles,
    listSubdirectoriesSync: (dir) => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      } catch {
        return []
      }
    },
    dirExistsSync: (p) => existsSync(p),
    gitEnvFor: gitEnvForDir,
    publish,
    catalog: {
      session: () => undefined,
      projectById: (id) => ({ id, name: id }),
      activeProjects: () => [],
      botKeyOfSession: () => null,
      botDisplayNameOf: () => undefined
    },
    projectExists: (id) => id === 'p1' || id === 'p2',
    botExists: (key) => key === 'bot1',
    t: (key) => key,
    warn,
    now: () => new Date('2026-12-24T08:00:00.000Z'),
    debounceMs: 300
  })

  const rig: Rig = {
    core,
    fs,
    base,
    userRoot,
    shuvixRoot,
    builtinRoot,
    publish,
    warn,
    failListForDirOnce
  }
  liveRigs.push(rig)
  return rig
}

function okf(title: string): string {
  return buildConceptText({ type: 'Memory', title, status: 'stable' }, 'body')
}

async function put(rig: Rig, bundle: string, rel: string, text: string): Promise<string> {
  const abs = join(rig.core.paths.bundleDir(bundle), rel)
  await rig.fs.writeFile(abs, text)
  return abs
}

function changedCount(rig: Rig): number {
  return rig.publish.mock.calls.filter(
    (c) => (c[0] as { type?: string })?.type === 'knowledge.changed'
  ).length
}
describe('KnowledgeCore 变更/index/git 管线 KG-01..08', () => {
  it('KG-01 300ms 去抖合批、多库独立批次与 flushKnowledgeChanges 立即落定', async () => {
    vi.useFakeTimers()
    const rig = await makeRig()
    await put(rig, 'knowledge/notes', 'a.md', okf('A1'))
    await put(rig, 'knowledge/notes', 'b.md', okf('B1'))
    await put(rig, 'projects/p1', 'p.md', okf('P1'))

    rig.core.recordKnowledgeChange({ bundle: 'knowledge/notes', path: 'a.md', op: 'Creation' })
    rig.core.recordKnowledgeChange({ bundle: 'knowledge/notes', path: 'a.md', op: 'Update' })
    rig.core.recordKnowledgeChange({ bundle: 'knowledge/notes', path: 'b.md', op: 'Creation' })
    rig.core.recordKnowledgeChange({ bundle: 'projects/p1', path: 'p.md', op: 'Creation' })

    await vi.advanceTimersByTimeAsync(299)
    expect(changedCount(rig)).toBe(0)
    expect(existsSync(join(rig.core.paths.bundleDir('knowledge/notes'), '.git'))).toBe(false)
    expect(existsSync(join(rig.core.paths.bundleDir('projects/p1'), '.git'))).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await rig.core.flushKnowledgeChanges()
    expect(changedCount(rig)).toBe(1)

    const notesCommits = await commitsOf(rig.core.paths.bundleDir('knowledge/notes'))
    const projCommits = await commitsOf(rig.core.paths.bundleDir('projects/p1'))
    const notesBatch = notesCommits.find((c) => c.message.includes('kb(batch):'))
    expect(notesBatch).toBeDefined()
    expect(notesBatch!.message.split('\n')[0]).toBe('kb(batch): 3 changes')
    expect(notesBatch!.message).toContain('- creation /a.md')
    expect(notesBatch!.message).toContain('- update /a.md')
    expect(notesBatch!.message).toContain('- creation /b.md')
    expect(notesBatch!.changes.map((c) => c.path).sort()).toEqual(['a.md', 'b.md'])
    expect(projCommits.some((c) => c.message.includes('kb(creation): /p.md'))).toBe(true)
  })

  it('KG-02 首次变更自动 git init + 基线排除本批文件 + 单条提交 trailer', async () => {
    const rig = await makeRig()
    const dir = rig.core.paths.bundleDir('knowledge/notes')
    await put(rig, 'knowledge/notes', 'existing.md', okf('Existing'))
    await put(rig, 'knowledge/notes', 'new.md', okf('New File'))

    rig.core.recordKnowledgeChange({
      bundle: 'knowledge/notes',
      path: 'new.md',
      op: 'Creation',
      actor: 'shuvix-work/m1'
    })
    await rig.core.flushKnowledgeChanges()

    expect(existsSync(join(dir, '.git'))).toBe(true)
    const commits = await commitsOf(dir)
    expect(commits.length).toBeGreaterThanOrEqual(2)
    const baseline = commits.at(-1)!
    expect(baseline.message.trim()).toBe('kb(init): knowledge base')
    const baselinePaths = baseline.changes.map((c) => c.path)
    expect(baselinePaths).toContain('existing.md')
    expect(baselinePaths).not.toContain('new.md')

    const top = commits[0]!
    expect(top.message).toContain('kb(creation): /new.md')
    expect(top.message).toContain('Knowledge-Op: creation')
    expect(top.message).toContain('Knowledge-Actor: shuvix-work/m1')
    expect(top.changes.map((c) => c.path)).toContain('new.md')
    expect(existsSync(join(dir, 'index.md'))).toBe(false)
  })

  it('KG-03 批量提交 kb(batch)、Knowledge-Moved-To 与无关脏文件不夹带', async () => {
    const rig = await makeRig()
    const dir = rig.core.paths.bundleDir('knowledge/notes')
    await put(rig, 'knowledge/notes', 'a.md', okf('A'))
    await put(rig, 'knowledge/notes', 'b.md', okf('B'))
    await put(rig, 'knowledge/notes', 'unrelated.md', okf('Unrelated'))
    await rig.core.ensureBundleRepo('knowledge/notes')
    const before = await commitsOf(dir)
    expect(before.length).toBe(1)

    await put(rig, 'knowledge/notes', 'unrelated.md', `${okf('Unrelated')}\nDIRTY`)
    await put(rig, 'knowledge/notes', 'a.md', `${okf('A')}\nCHANGED`)
    await put(rig, 'knowledge/notes', 'b.md', `${okf('B')}\nMOVED`)
    rig.core.recordKnowledgeChange({
      bundle: 'knowledge/notes',
      path: 'a.md',
      op: 'Update',
      actor: 'agent/1'
    })
    rig.core.recordKnowledgeChange({
      bundle: 'knowledge/notes',
      path: 'b.md',
      op: 'Update',
      actor: 'agent/1',
      movedTo: 'archive/'
    })
    await rig.core.flushKnowledgeChanges()

    const after = await commitsOf(dir)
    expect(after.length).toBe(before.length + 1)
    const head = after[0]!
    expect(head.message.split('\n')[0]).toBe('kb(batch): 2 changes')
    expect(head.message).toContain('Knowledge-Op: batch')
    expect(head.message).toContain('- update /a.md')
    expect(head.message).toContain('- update /b.md')
    expect(head.message).toContain('Knowledge-Actor: agent/1')
    expect(head.message).toContain('Knowledge-Moved-To: archive/')
    expect(head.changes.map((c) => c.path)).toEqual(expect.arrayContaining(['a.md', 'b.md']))
    expect(head.changes.map((c) => c.path)).not.toContain('unrelated.md')
  })
  it('KG-04 删除变更提交（Deletion）与跨窗口全局串行顺序', async () => {
    const rig = await makeRig()
    const dir = rig.core.paths.bundleDir('knowledge/notes')
    await put(rig, 'knowledge/notes', 'del.md', okf('Del'))
    await put(rig, 'knowledge/notes', 'upd.md', okf('Upd'))
    await rig.core.ensureBundleRepo('knowledge/notes')

    await rig.fs.remove!(join(dir, 'del.md'))
    rig.core.recordKnowledgeChange({ bundle: 'knowledge/notes', path: 'del.md', op: 'Deletion' })
    await rig.core.flushKnowledgeChanges()

    let commits = await commitsOf(dir)
    expect(commits[0]!.message).toContain('kb(deletion): /del.md')
    expect(commits[0]!.message).toContain('Knowledge-Op: deletion')
    expect(commits[0]!.changes.find((c) => c.path === 'del.md')?.status).toBe('D')
    const deletionOid = commits[0]!.oid

    await put(rig, 'knowledge/notes', 'upd.md', `${okf('Upd')}\nV2`)
    rig.core.recordKnowledgeChange({ bundle: 'knowledge/notes', path: 'upd.md', op: 'Update' })
    await rig.core.flushKnowledgeChanges()

    commits = await commitsOf(dir)
    const delIdx = commits.findIndex((c) => c.oid === deletionOid)
    expect(delIdx).toBeGreaterThan(0)
    const head = commits[0]!
    expect(head.message).toContain('Knowledge-Op: update')
    expect(head.changes.find((c) => c.path === 'upd.md')?.status).toBe('M')
  })

  it('KG-05 recordFileToolChange：write/edit→Update、delete→Deletion，内置与库外忽略', async () => {
    const rig = await makeRig()
    const notesDir = rig.core.paths.bundleDir('knowledge/notes')
    const abs = await put(rig, 'knowledge/notes', 'a.md', okf('A'))
    await rig.core.ensureBundleRepo('knowledge/notes')

    await rig.fs.writeFile(abs, `${okf('A')}\nW1`)
    rig.core.recordFileToolChange({ portPath: abs, kind: 'write' })
    await rig.core.flushKnowledgeChanges()
    let commits = await commitsOf(notesDir)
    expect(commits[0]!.message).toContain('Knowledge-Op: update')

    await rig.fs.writeFile(abs, `${okf('A')}\nE`)
    rig.core.recordFileToolChange({ portPath: abs, kind: 'edit' })
    await rig.core.flushKnowledgeChanges()
    commits = await commitsOf(notesDir)
    expect(commits[0]!.message).toContain('Knowledge-Op: update')

    await rig.fs.remove!(abs)
    rig.core.recordFileToolChange({ portPath: abs, kind: 'delete' })
    await rig.core.flushKnowledgeChanges()
    commits = await commitsOf(notesDir)
    expect(commits[0]!.message).toContain('Knowledge-Op: deletion')

    const builtinDir = join(rig.builtinRoot, 'shuvix', 'en')
    await fsp.mkdir(builtinDir, { recursive: true })
    const evilDir = `${rig.userRoot}-evil`
    await fsp.mkdir(evilDir, { recursive: true })
    await fsp.writeFile(join(evilDir, 'x.md'), 'evil')
    const outsideFile = join(rig.base, 'outside.md')
    await fsp.writeFile(outsideFile, 'out')
    rig.publish.mockClear()

    rig.core.recordFileToolChange({ portPath: join(builtinDir, 'x.md'), kind: 'write' })
    rig.core.recordFileToolChange({ portPath: join(evilDir, 'x.md'), kind: 'write' })
    rig.core.recordFileToolChange({ portPath: outsideFile, kind: 'write' })
    await rig.core.flushKnowledgeChanges()

    expect(changedCount(rig)).toBe(0)
    expect(existsSync(join(rig.core.paths.bundleDir('builtin/shuvix'), '.git'))).toBe(false)
    expect(existsSync(join(builtinDir, 'x.md'))).toBe(false)
    expect(existsSync(join(evilDir, '.git'))).toBe(false)
    expect(existsSync(join(rig.base, '.git'))).toBe(false)
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('KG-06 notifyKnowledgeFileChanged 按已知集合区分 Creation/Update 并过滤非 md/内置', async () => {
    const rig = await makeRig()
    const notesDir = rig.core.paths.bundleDir('knowledge/notes')
    await put(rig, 'knowledge/notes', 'old.md', okf('Old'))
    await rig.core.scanBundle('knowledge/notes')
    expect(rig.core.knownKnowledgePaths().has('knowledge/notes/old.md')).toBe(true)
    await rig.core.ensureBundleRepo('knowledge/notes')

    const brandNew = await put(rig, 'knowledge/notes', 'brand-new.md', okf('New'))
    rig.core.notifyKnowledgeFileChanged(brandNew, { kind: 'write' })
    await rig.core.flushKnowledgeChanges()
    let commits = await commitsOf(notesDir)
    expect(commits[0]!.message).toContain('kb(creation): /brand-new.md')
    expect(commits[0]!.message).toContain('Knowledge-Op: creation')

    await rig.fs.writeFile(join(notesDir, 'old.md'), `${okf('Old')}\nW`)
    rig.core.notifyKnowledgeFileChanged(join(notesDir, 'old.md'), { kind: 'write' })
    await rig.core.flushKnowledgeChanges()
    commits = await commitsOf(notesDir)
    expect(commits[0]!.message).toContain('Knowledge-Op: update')

    await rig.fs.writeFile(join(notesDir, 'old.md'), `${okf('Old')}\nWE`)
    rig.core.notifyKnowledgeFileChanged(join(notesDir, 'old.md'), { kind: 'edit' })
    await rig.core.flushKnowledgeChanges()
    commits = await commitsOf(notesDir)
    expect(commits[0]!.message).toContain('Knowledge-Op: update')

    await put(rig, 'knowledge/notes', 'notes.txt', 'plain text')
    const beforeCount = (await commitsOf(notesDir)).length
    const beforeEvents = changedCount(rig)
    rig.core.notifyKnowledgeFileChanged(join(notesDir, 'notes.txt'), { kind: 'write' })
    await rig.core.flushKnowledgeChanges()
    expect((await commitsOf(notesDir)).length).toBe(beforeCount)
    expect(changedCount(rig)).toBe(beforeEvents)

    await put(rig, 'knowledge/notes', 'sub/newfile.md', okf('Nested'))
    rig.core.notifyKnowledgeFileChanged(join(notesDir, 'sub'), { kind: 'write', isDirectory: true })
    await rig.core.flushKnowledgeChanges()
    const rescan = await rig.core.scanBundle('knowledge/notes')
    expect(rescan.files.map((f) => f.path)).toContain('sub/newfile.md')

    const builtinDir = join(rig.builtinRoot, 'shuvix', 'en')
    await fsp.mkdir(builtinDir, { recursive: true })
    const beforeBuiltin = (await commitsOf(notesDir)).length
    rig.core.notifyKnowledgeFileChanged(join(builtinDir, 'x.md'), { kind: 'write' })
    await rig.core.flushKnowledgeChanges()
    expect((await commitsOf(notesDir)).length).toBe(beforeBuiltin)
    expect(existsSync(join(rig.core.paths.bundleDir('builtin/shuvix'), '.git'))).toBe(false)
  })
  it('KG-07 index.md 维护：项目写描述与索引、手写不覆盖、用户库不写', async () => {
    const rig = await makeRig()
    const p1Dir = rig.core.paths.bundleDir('projects/p1')
    await put(rig, 'projects/p1', 'auth/a.md', okf('A in auth'))

    rig.core.recordFolderDescriptions('projects/p1', [{ folder: 'auth', description: '认证相关' }])
    rig.core.recordKnowledgeChange({ bundle: 'projects/p1', path: 'auth/a.md', op: 'Creation' })
    await rig.core.flushKnowledgeChanges()

    const rootIndex = await fsp.readFile(join(p1Dir, 'index.md'), 'utf8')
    expect(rootIndex).toContain('认证相关')
    expect(rootIndex).toContain('auth')
    const authIndex = await fsp.readFile(join(p1Dir, 'auth', 'index.md'), 'utf8')
    expect(authIndex).toContain('a.md')
    const p1Commits = await commitsOf(p1Dir)
    expect(p1Commits[0]!.changes.map((c) => c.path)).toContain('index.md')

    const p2Dir = rig.core.paths.bundleDir('projects/p2')
    const handwritten = '# My Home\n\nwelcome\n'
    await put(rig, 'projects/p2', 'index.md', handwritten)
    await put(rig, 'projects/p2', 'auth/a.md', okf('P2 A'))
    rig.core.recordKnowledgeChange({ bundle: 'projects/p2', path: 'auth/a.md', op: 'Creation' })
    await rig.core.flushKnowledgeChanges()
    expect(await fsp.readFile(join(p2Dir, 'index.md'), 'utf8')).toBe(handwritten)

    const uDir = rig.core.paths.bundleDir('knowledge/notes')
    await put(rig, 'knowledge/notes', 'a.md', okf('U A'))
    expect(
      rig.core.queueFolderDescriptions('knowledge/notes', [{ folder: '', description: 'U' }])
    ).toBe(false)
    rig.core.recordFolderDescriptions('knowledge/notes', [{ folder: '', description: 'U' }])
    await rig.core.flushKnowledgeChanges()
    expect(existsSync(join(uDir, 'index.md'))).toBe(false)
  })

  it('KG-08 管线内部失败被捕获降级：warn、仍广播事件、不毒化后续串行队列', async () => {
    const rig = await makeRig()
    await put(rig, 'projects/p1', 'auth/a.md', okf('A'))
    rig.failListForDirOnce.value = rig.core.paths.bundleDir('projects/p1')
    rig.warn.mockClear()
    rig.publish.mockClear()

    rig.core.recordKnowledgeChange({ bundle: 'projects/p1', path: 'auth/a.md', op: 'Update' })
    await expect(rig.core.flushKnowledgeChanges()).resolves.toBeUndefined()
    expect(rig.warn).toHaveBeenCalledWith(
      expect.stringContaining('knowledge change pipeline failed')
    )
    expect(changedCount(rig)).toBeGreaterThanOrEqual(1)

    await rig.fs.writeFile(
      join(rig.core.paths.bundleDir('projects/p1'), 'auth', 'a.md'),
      `${okf('A')}\nSECOND`
    )
    rig.warn.mockClear()
    rig.core.recordKnowledgeChange({ bundle: 'projects/p1', path: 'auth/a.md', op: 'Update' })
    await rig.core.flushKnowledgeChanges()

    expect(rig.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('knowledge change pipeline failed')
    )
    const commits = await commitsOf(rig.core.paths.bundleDir('projects/p1'))
    expect(commits[0]!.message).toContain('Knowledge-Op: update')
    expect(commits[0]!.changes.map((c) => c.path)).toContain('auth/a.md')
  })
})
