import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import * as nodeFs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join as nodeJoin } from 'node:path'
import type { DirEntry, FileStat, FileSystemPort } from '../../fileTools/port'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'
import type { GitFsClient } from '../../git/env'
import { createKnowledgeCore } from '../core/core'
import { posixJoin, userBundleId } from '../core/paths'
import { KNOWLEDGE_BUILTIN_GUIDE_NOTE } from '../core/sessionResolve'
import type { SessionKnowledgeCatalog } from '../core/sessionResolve'
import { buildManualEntryText } from '../core/createOps'
import { buildConceptText } from '../conceptFile'
import { parseOkfText } from '../okfCodec'
import { renderKnowledgeGuide } from '../knowledgeGuide'
import { fileURLToPath } from 'node:url'

const NOW = new Date('2026-12-24T08:00:00.000Z')
const USER_ROOT = '/d/shuvix/knowledge'
const SHUVIX_ROOT = '/d/shuvix/knowledge-shuvix'
const BUILTIN_ROOT = '/d/builtin'

function parentDir(p: string): string {
  const cut = p.lastIndexOf('/')
  return cut <= 0 ? '/' : p.slice(0, cut)
}

class MemoryFs implements FileSystemPort {
  readonly files = new Map<string, { text: string; mtimeMs: number }>()
  readonly dirs = new Set<string>(['/'])
  private tick = 1000

  mkdirp(dir: string): void {
    let cur = dir
    while (cur && cur !== '/' && !this.dirs.has(cur)) {
      this.dirs.add(cur)
      cur = parentDir(cur)
    }
    this.dirs.add('/')
  }

  async stat(path: string): Promise<FileStat | null> {
    const f = this.files.get(path)
    if (f) {
      return {
        isFile: true,
        isDirectory: false,
        size: Buffer.byteLength(f.text),
        mtimeMs: f.mtimeMs
      }
    }
    if (this.dirs.has(path)) return { isFile: false, isDirectory: true, size: 0, mtimeMs: 0 }
    return null
  }

  async readFile(path: string): Promise<string> {
    const f = this.files.get(path)
    if (!f) throw new Error(`ENOENT: ${path}`)
    return f.text
  }

  async readBytes(path: string, offset: number, length: number): Promise<Uint8Array> {
    const buf = Buffer.from(await this.readFile(path), 'utf8')
    return new Uint8Array(buf.subarray(offset, offset + length))
  }

  async *readTextLines(path: string): AsyncIterable<string> {
    for (const line of (await this.readFile(path)).split('\n')) yield line
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.mkdirp(parentDir(path))
    this.files.set(path, { text: content, mtimeMs: ++this.tick })
  }

  async readdir(path: string): Promise<DirEntry[]> {
    const out = new Map<string, boolean>()
    const prefix = path === '/' ? '/' : `${path}/`
    for (const d of this.dirs) {
      if (d.startsWith(prefix) && d.length > prefix.length) {
        const rest = d.slice(prefix.length)
        if (!rest.includes('/')) out.set(rest, true)
      }
    }
    for (const file of this.files.keys()) {
      if (file.startsWith(prefix)) {
        const rest = file.slice(prefix.length)
        if (!rest.includes('/') && rest) out.set(rest, false)
      }
    }
    if (!this.dirs.has(path) && out.size === 0) throw new Error(`ENOENT: ${path}`)
    return [...out].map(([name, isDirectory]) => ({ name, isDirectory }))
  }

  async remove(path: string): Promise<void> {
    if (this.files.delete(path)) return
    if (this.dirs.has(path)) {
      for (const f of this.files.keys()) {
        if (f.startsWith(`${path}/`))
          throw Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' })
      }
      this.dirs.delete(path)
      return
    }
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
  }
}
interface RigOptions {
  fsKind?: 'memory' | 'node'
  language?: string
  builtinDirs?: string[]
  t?: (key: string, vars?: Record<string, unknown>) => string
}

interface CatalogData {
  sessions: Map<string, SessionRow>
  projects: Map<string, NonNullable<ReturnType<SessionKnowledgeCatalog['projectById']>>>
  active: NonNullable<ReturnType<SessionKnowledgeCatalog['activeProjects']>>[number][]
  projectKb: Map<string, string[] | undefined>
  botKeys: Map<string, string | null>
  botNames: Map<string, string | undefined>
}

interface Rig {
  core: ReturnType<typeof createKnowledgeCore>
  fs: FileSystemPort
  mem: MemoryFs | null
  roots: { userRoot: string; shuvixRoot: string; builtinRoot: string }
  catalogData: CatalogData
  catalog: SessionKnowledgeCatalog
  publish: ReturnType<typeof vi.fn>
  warn: ReturnType<typeof vi.fn>
  tSpy: ReturnType<typeof vi.fn>
  readFileMock: ReturnType<typeof vi.fn>
  listFilesMock: ReturnType<typeof vi.fn>
  filesOverride: string[] | null
  truncated: { value: boolean }
  setLanguage: (lang: string) => void
  cleanup: () => Promise<void>
}

function nodeFsPort(): FileSystemPort {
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
      await fsp.mkdir(nodeJoin(path, '..'), { recursive: true })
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
type SessionRow = NonNullable<ReturnType<SessionKnowledgeCatalog['session']>>

const liveRigs: Rig[] = []
afterEach(async () => {
  for (const r of liveRigs.splice(0)) await r.cleanup()
  vi.clearAllTimers()
  vi.useRealTimers()
})

async function makeRig(opts: RigOptions = {}): Promise<Rig> {
  vi.useFakeTimers()
  const kind = opts.fsKind ?? 'memory'
  const tempBase = kind === 'node' ? await mkdtemp(nodeJoin(tmpdir(), 'shuvix-kc-')) : null
  const userRoot = tempBase ? nodeJoin(tempBase, 'knowledge') : USER_ROOT
  const shuvixRoot = tempBase ? nodeJoin(tempBase, 'knowledge-shuvix') : SHUVIX_ROOT
  const builtinRoot = tempBase ? nodeJoin(tempBase, 'builtin') : BUILTIN_ROOT
  const mem = kind === 'memory' ? new MemoryFs() : null
  const baseFs = mem ?? nodeFsPort()
  const readFileMock = vi.fn((p: string) => baseFs.readFile(p))
  const fs: FileSystemPort = {
    stat: (p) => baseFs.stat(p),
    readFile: (p) => readFileMock(p),
    readBytes: (p, o, l) => baseFs.readBytes(p, o, l),
    readTextLines: (p) => baseFs.readTextLines(p),
    writeFile: (p, c) => baseFs.writeFile(p, c),
    readdir: (p) => baseFs.readdir(p),
    remove: (p) => baseFs.remove!(p)
  }
  let language = opts.language ?? 'zh'
  const extraBuiltin = new Set(opts.builtinDirs ?? [])

  const dirExistsSync = (p: string): boolean =>
    mem ? mem.dirs.has(p) || extraBuiltin.has(p) : existsSync(p)
  const subdirsSync = (dir: string): string[] => {
    if (!mem) {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      } catch {
        return []
      }
    }
    const prefix = dir === '/' ? '/' : `${dir}/`
    const out = new Set<string>()
    for (const d of mem.dirs) {
      if (d.startsWith(prefix) && d.length > prefix.length) {
        const rest = d.slice(prefix.length)
        if (!rest.includes('/')) out.add(rest)
      }
    }
    return [...out]
  }

  const filesOverrideBox: { value: string[] | null } = { value: null }
  const truncated = { value: false }
  const listFilesMock = vi.fn(async (dir: string) => {
    let files: string[] = []
    if (filesOverrideBox.value) {
      files = [...filesOverrideBox.value]
    } else if (mem) {
      const prefix = `${dir}/`
      for (const p of mem.files.keys()) {
        if (!p.startsWith(prefix) || !p.endsWith('.md')) continue
        const rel = p.slice(prefix.length)
        if (rel.split('/').some((s) => s.startsWith('.'))) continue
        files.push(rel)
      }
    } else {
      const walk = async (cur: string, rel: string): Promise<void> => {
        const items = await fsp.readdir(cur, { withFileTypes: true }).catch(() => [])
        for (const item of items) {
          if (item.name.startsWith('.')) continue
          const childRel = rel ? `${rel}/${item.name}` : item.name
          if (item.isDirectory()) await walk(nodeJoin(cur, item.name), childRel)
          else if (item.name.endsWith('.md')) files.push(childRel)
        }
      }
      await walk(dir, '')
    }
    return { files, truncated: truncated.value }
  })

  const data: CatalogData = {
    sessions: new Map<string, SessionRow>(),
    projects: new Map(),
    active: [],
    projectKb: new Map(),
    botKeys: new Map(),
    botNames: new Map()
  }
  const catalog: SessionKnowledgeCatalog = {
    session: (id) => data.sessions.get(id),
    projectKnowledgeBases: (id) => data.projectKb.get(id),
    projectById: (id) => data.projects.get(id),
    activeProjects: () => data.active,
    botKeyOfSession: (id) => data.botKeys.get(id) ?? null,
    botDisplayNameOf: (key) => data.botNames.get(key)
  }
  const publish = vi.fn((_e: AppEvent) => {})
  const warn = vi.fn((_m: string) => {})
  const tSpy = vi.fn(opts.t ?? ((key: string) => key))
  const core = createKnowledgeCore({
    paths: {
      getUserRoot: () => userRoot,
      getShuvixRoot: () => shuvixRoot,
      getBuiltinRoot: () => builtinRoot,
      join: posixJoin,
      dirExists: dirExistsSync,
      language: () => language,
      builtinDisplayName: () => 'ShuviX Manual'
    },
    fs,
    listMarkdownFiles: listFilesMock,
    listSubdirectoriesSync: subdirsSync,
    dirExistsSync,
    gitEnvFor: (dir) => ({ fs: nodeFs as unknown as GitFsClient, dir }),
    publish,
    catalog,
    projectExists: (id) => data.projects.has(id),
    botExists: (key) => data.botNames.has(key) || data.botKeys.has(key),
    t: tSpy,
    warn,
    now: () => NOW,
    debounceMs: 300
  })

  const rig: Rig = {
    core,
    fs,
    mem,
    roots: { userRoot, shuvixRoot, builtinRoot },
    catalogData: data,
    catalog,
    publish,
    warn,
    tSpy,
    readFileMock,
    listFilesMock,
    get filesOverride() {
      return filesOverrideBox.value
    },
    set filesOverride(v: string[] | null) {
      filesOverrideBox.value = v
    },
    truncated,
    setLanguage: (lang: string) => {
      language = lang
    },
    cleanup: async () => {
      if (tempBase) await rm(tempBase, { recursive: true, force: true })
    }
  }
  liveRigs.push(rig)
  return rig
}

function seedDir(rig: Rig, absDir: string): void {
  if (rig.mem) rig.mem.mkdirp(absDir)
  else nodeFs.mkdirSync(absDir, { recursive: true })
}

async function seedNote(
  rig: Rig,
  bundle: string,
  rel: string,
  title: string,
  extra = ''
): Promise<string> {
  const text = buildConceptText({ type: 'Memory', title, status: 'stable' }, extra || 'body')
  await rig.fs.writeFile(posixJoin(rig.core.paths.bundleDir(bundle), rel), text)
  return text
}
describe('KnowledgeCore KC-01..20', () => {
  it('KC-01 四类 bundle 命名空间与路径解析统一，绝不产生 user/<name>', async () => {
    const rig = await makeRig({ builtinDirs: ['/d/builtin/shuvix/zh'] })
    const { paths } = rig.core
    expect(paths.bundleDir('knowledge/notes')).toBe('/d/shuvix/knowledge/notes')
    expect(paths.bundleDir('projects/p1')).toBe('/d/shuvix/knowledge-shuvix/projects/p1')
    expect(paths.bundleDir('bots/builtin-x')).toBe('/d/shuvix/knowledge-shuvix/bots/builtin-x')
    expect(paths.bundleDir('builtin/shuvix')).toBe('/d/builtin/shuvix/zh')
    expect(paths.bundleFilePath('knowledge/notes', '/a/b.md')).toBe(
      paths.entryFilePath('knowledge/notes/a/b.md')
    )
    expect(userBundleId('n')).toBe('knowledge/n')
    expect(rig.core.isBuiltinBundle('./builtin/shuvix')).toBe(true)
    expect(rig.core.isBuiltinBundle('knowledge/shuvix')).toBe(false)
  })

  it('KC-02 locateBundle 正逆映射、隐藏段与边界拒绝', async () => {
    const rig = await makeRig({ language: 'zh', builtinDirs: ['/d/builtin/shuvix/zh'] })
    const locate = rig.core.paths.locateBundle
    expect(locate('/d/shuvix/knowledge/notes/sub/a.md')).toEqual({
      bundle: 'knowledge/notes',
      rel: 'sub/a.md'
    })
    expect(locate('/d/shuvix/knowledge-shuvix/projects/p1/a.md')).toEqual({
      bundle: 'projects/p1',
      rel: 'a.md'
    })
    expect(locate('/d/shuvix/knowledge-shuvix/bots/k1/a.md')).toEqual({
      bundle: 'bots/k1',
      rel: 'a.md'
    })
    expect(locate('/d/builtin/shuvix/zh/a.md')).toEqual({ bundle: 'builtin/shuvix', rel: 'a.md' })

    for (const bad of [
      '/d/shuvix/knowledge/direct.md',
      '/d/shuvix/knowledge-shuvix/skills/x/a.md',
      '/d/shuvix/knowledge-shuvix/projects/p1',
      '/d/shuvix/knowledge/notes/.hidden/a.md',
      '/d/shuvix/knowledge/.secret/a.md',
      '/d/builtin/shuvix/ja/a.md',
      '/d/shuvix/knowledge-evil/n/a.md'
    ]) {
      expect(locate(bad), bad).toBeNull()
    }
    const found = locate('/d/shuvix/knowledge/notes/sub/a.md')
    expect(found?.rel.startsWith('/')).toBe(false)
  })

  it('KC-03 posixJoin 规范化与 builtinLanguageDir 语言回落', async () => {
    expect(posixJoin('/a/b', '../c//d')).toBe('/a/c/d')
    expect(posixJoin('a', './b', 'c')).toBe('a/b/c')
    expect(posixJoin('', '')).toBe('.')
    expect(posixJoin('/', '')).toBe('/')

    const rig = await makeRig({
      builtinDirs: ['/d/builtin/shuvix/zh', '/d/builtin/shuvix/ja', '/d/builtin/shuvix/en']
    })
    const langDir = (lang: string): string => {
      rig.setLanguage(lang)
      return rig.core.paths.builtinLanguageDir('shuvix')
    }
    expect(langDir('zh-CN')).toBe('zh')
    expect(langDir('ja')).toBe('ja')
    expect(langDir('en-US')).toBe('en')
    expect(langDir('fr')).toBe('en')
    expect(langDir('')).toBe('en')

    rig.setLanguage('zh-CN')
    expect(rig.core.paths.builtinLanguageDir('missing')).toBe('en')
  })

  it('KC-04 启用库解析链：own → parent → project，保留名/空白/去重/NFC 命中与 explicit', async () => {
    const rig = await makeRig()
    for (const name of ['notes', 'café', 'project', 'bot', 'shuvix', '.hidden']) {
      seedDir(rig, posixJoin(rig.roots.userRoot, name))
    }
    const { catalogData: d } = rig
    d.sessions.set('parent', { settings: { knowledgeBases: ['parentOnly'] } })
    d.sessions.set('child', {
      projectId: 'p1',
      parentId: 'parent',
      settings: { knowledgeBases: [' notes ', 'cafe\u0301', '', 'notes', 'shuvix'] }
    })
    d.projects.set('p1', { id: 'p1', name: 'P1', knowledgeBases: ['fromRow'] })
    d.projectKb.set('p1', ['fromPort'])

    const opts1 = rig.core.knowledgeBaseOptions('child')
    expect(opts1.options.map((o) => o.name).sort()).toEqual(['café', 'notes'].sort())
    expect(opts1.selected).toEqual(['notes', 'cafe\u0301'])
    expect(opts1.explicit).toBe(true)
    const bundles = rig.core.enabledTargets('child').map((t) => t.target.bundle)
    expect(bundles).toEqual(expect.arrayContaining(['knowledge/notes', 'knowledge/café']))
    expect(bundles).not.toContain('knowledge/shuvix')

    // own 非数组时回落 parent；own/parent 都缺省取 project（projectKnowledgeBases 优先于 projectById.knowledgeBases）
    d.sessions.set('c2', { projectId: 'p1', parentId: 'parent', settings: {} })
    expect(rig.core.knowledgeBaseOptions('c2').selected).toEqual(['parentOnly'])
    d.sessions.set('parent', { settings: {} })
    expect(rig.core.knowledgeBaseOptions('c2').selected).toEqual(['fromPort'])
    expect(rig.core.knowledgeBaseOptions('c2').explicit).toBe(true)

    // 端口未提供时回落 projectById.knowledgeBases；全缺省 explicit=false
    delete rig.catalog.projectKnowledgeBases
    expect(rig.core.knowledgeBaseOptions('c2').selected).toEqual(['fromRow'])
    delete d.projects.get('p1')!.knowledgeBases
    expect(rig.core.knowledgeBaseOptions('c2')).toMatchObject({ selected: [], explicit: false })

    // 子显式 [] 不回落父级
    d.sessions.set('parent', { settings: { knowledgeBases: ['parentOnly'] } })
    d.sessions.set('c3', { projectId: 'p1', parentId: 'parent', settings: { knowledgeBases: [] } })
    expect(rig.core.knowledgeBaseOptions('c3')).toMatchObject({ selected: [], explicit: true })
  })

  it('KC-05 启用目标顺序、隐式 project/bot、内置只读与隐藏承载项目排除', async () => {
    const rig = await makeRig({ builtinDirs: ['/d/builtin/shuvix/zh'] })
    seedDir(rig, posixJoin(rig.roots.userRoot, 'u1'))
    rig.catalogData.projects.set('p1', { id: 'p1', name: 'P1' })
    rig.catalogData.sessions.set('s', {
      projectId: 'p1',
      settings: { knowledgeBases: ['u1'] }
    })
    rig.catalogData.botKeys.set('s', 'k1')
    rig.catalogData.botNames.set('k1', 'Bot One')

    const targets = rig.core.enabledTargets('s')
    expect(targets.map((t) => t.name)).toEqual(['project', 'bot', 'u1', 'shuvix'])
    expect(targets[0]!.target).toMatchObject({
      bundle: 'projects/p1',
      folderDescriptions: true
    })
    expect(targets[1]!.target).toMatchObject({
      bundle: 'bots/k1',
      folderDescriptions: true
    })
    expect(targets[3]!.target).toMatchObject({ bundle: 'builtin/shuvix', readonly: true })

    rig.catalogData.projects.set('__knowledge__', { id: '__knowledge__', name: 'Hidden' })
    rig.catalogData.sessions.set('h', { projectId: '__knowledge__' })
    expect(rig.core.sessionBundle('h')).toHaveProperty('error')
    expect(rig.core.enabledTargets('h').map((t) => t.name)).not.toContain('project')
  })

  it('KC-06 knowledgeLibrarian 绑定把会话收窄到单库', async () => {
    const rig = await makeRig({ builtinDirs: ['/d/builtin/shuvix/zh'] })
    rig.catalogData.sessions.set('s', {
      projectId: 'p1',
      settings: {
        knowledgeBases: ['notes'],
        knowledgeLibrarian: {
          bundle: 'knowledge/notes',
          baseAlias: 'notes',
          label: 'knowledge base "notes"',
          folderDescriptions: false
        }
      }
    })
    rig.catalogData.projects.set('p1', { id: 'p1', name: 'P1' })
    rig.catalogData.botKeys.set('s', 'k1')

    const targets = rig.core.enabledTargets('s')
    expect(targets).toHaveLength(1)
    expect(targets[0]!.name).toBe('notes')
    expect(targets[0]!.target.dir).toBe(rig.core.paths.bundleDir('knowledge/notes'))
    expect(await rig.core.resolveBase('s', 'notes')).toMatchObject({ bundle: 'knowledge/notes' })
    for (const name of ['project', 'shuvix', 'bot']) {
      expect(await rig.core.resolveBase('s', name)).toHaveProperty('error')
    }
    expect((await rig.core.listBases('s')).map((b) => b.base)).toEqual(['notes'])
    expect((await rig.core.enabledBaseGuide('s')).map((b) => b.name)).toEqual(['notes'])
    expect(rig.core.knowledgeBaseOptions('s').selected).toEqual(['notes'])
  })
  it('KC-07 resolveBase / projectBaseNamed 错误可读且不含内部路径泄漏滥用', async () => {
    const rig = await makeRig()
    const { catalogData: d } = rig
    d.sessions.set('plain', { settings: { knowledgeBases: ['notes'] } })
    d.sessions.set('own', { projectId: 'p1', settings: { knowledgeBases: ['notes'] } })
    seedDir(rig, posixJoin(rig.core.paths.bundleDir('knowledge/notes')))
    d.projects.set('p1', { id: 'p1', name: 'Alpha', path: '/work/alpha' })
    d.projects.set('p2', { id: 'p2', name: 'Twin', path: '/work/t1' })
    d.projects.set('p3', { id: 'p3', name: 'twin', path: '/work/t2' })
    d.projects.set('p4', { id: 'p4', name: 'NoDir', path: '/work/nodir' })
    d.projects.set('p6', { id: 'p6', name: 'BetaProj', path: '/work/beta' })
    d.projects.set('arch', { id: 'arch', name: 'Archived', path: '/work/arch' })
    d.active.push(d.projects.get('p1')!, d.projects.get('p2')!, d.projects.get('p3')!)
    d.active.push(d.projects.get('p4')!, d.projects.get('p6')!)
    seedDir(rig, rig.core.paths.bundleDir('projects/p1'))
    seedDir(rig, rig.core.paths.bundleDir('projects/p2'))
    seedDir(rig, rig.core.paths.bundleDir('projects/p3'))
    seedDir(rig, rig.core.paths.bundleDir('projects/p6'))

    expect(await rig.core.resolveBase('plain', 'project')).toEqual({
      error: expect.stringContaining('does not belong to a project')
    })
    expect(await rig.core.resolveBase('plain', 'bot')).toEqual({
      error: expect.stringContaining('"bot"')
    })
    const other = await rig.core.resolveBase('plain', 'other')
    expect(other).toEqual({ error: expect.stringContaining('"other" is not one of this session') })

    expect(await rig.core.projectBaseNamed('own', 'p6')).toMatchObject({ bundle: 'projects/p6' })
    expect(await rig.core.projectBaseNamed('own', 'betaproj')).toMatchObject({
      bundle: 'projects/p6'
    })
    const amb = await rig.core.projectBaseNamed('own', 'TWIN')
    expect(amb).toHaveProperty('error')
    if ('error' in amb) {
      expect(amb.error).toContain('p2')
      expect(amb.error).toContain('p3')
    }
    expect(await rig.core.projectBaseNamed('own', 'Alpha')).toEqual({
      error: expect.stringContaining('own project')
    })
    expect(await rig.core.projectBaseNamed('own', 'NoDir')).toEqual({
      error: expect.stringContaining('has no knowledge base yet')
    })
    expect(await rig.core.projectBaseNamed('own', 'Archived')).toEqual({
      error: expect.stringContaining('No project is named')
    })
    const ghost = await rig.core.projectBaseNamed('own', 'Ghost')
    expect(ghost).toEqual({ error: expect.stringContaining('No project is named "Ghost"') })
    if ('error' in ghost) expect(ghost.error).not.toContain('/work/')
  })

  it('KC-08 enabledBaseGuide outline 挂载、KNOWLEDGE_BUILTIN_GUIDE_NOTE 与 renderKnowledgeGuide', async () => {
    const rig = await makeRig({ builtinDirs: ['/d/builtin/shuvix/zh'] })
    seedDir(rig, posixJoin(rig.roots.userRoot, 'notes'))
    rig.catalogData.projects.set('p1', { id: 'p1', name: 'P1' })
    rig.catalogData.sessions.set('s', { projectId: 'p1', settings: { knowledgeBases: ['notes'] } })
    rig.catalogData.botKeys.set('s', 'k1')
    rig.catalogData.botNames.set('k1', 'Daily')

    await seedNote(rig, 'projects/p1', 'auth/a.md', 'Alpha Note')
    await seedNote(rig, 'bots/k1', 'b.md', 'Bot Note')
    await seedNote(rig, 'knowledge/notes', 'u.md', 'User Note')
    rig.core.queueFolderDescriptions('projects/p1', [
      { folder: 'auth', description: 'Auth folder line' }
    ])
    await rig.core.syncBundleIndexes('projects/p1')

    expect(rig.core.maintainsBundleIndex('projects/p1')).toBe(true)
    expect(rig.core.maintainsBundleIndex('bots/k1')).toBe(true)
    expect(rig.core.maintainsBundleIndex('knowledge/notes')).toBe(false)
    expect(rig.core.maintainsBundleIndex('builtin/shuvix')).toBe(false)

    const guide = await rig.core.enabledBaseGuide('s')
    const byName = new Map(guide.map((g) => [g.name, g]))
    expect(byName.get('project')?.outline).toBeTruthy()
    expect(byName.get('bot')?.outline).toBeTruthy()
    expect(byName.get('notes')?.outline).toBeUndefined()
    expect(byName.get('shuvix')).toMatchObject({
      readonly: true,
      note: KNOWLEDGE_BUILTIN_GUIDE_NOTE
    })
    const rendered = renderKnowledgeGuide(guide)!
    expect(rendered).toContain('Auth folder line')
    expect(rendered).toContain(KNOWLEDGE_BUILTIN_GUIDE_NOTE)

    rig.listFilesMock.mockImplementationOnce(async () => {
      throw new Error('outline scan failed')
    })
    const degraded = await rig.core.enabledBaseGuide('s')
    expect(degraded.find((g) => g.name === 'project')?.outline).toBeUndefined()

    const roOnly = renderKnowledgeGuide([{ name: 'shuvix', readonly: true }])!
    expect(roOnly).not.toContain('submit durable entries')
  })
  it('KC-09 扫描分类：相对路径排序、OKF/旧笔记/投影 index.md 分流', async () => {
    const rig = await makeRig()
    const bundle = 'knowledge/notes'
    const dir = rig.core.paths.bundleDir(bundle)
    await seedNote(rig, bundle, 'sub/b.md', 'B Title')
    await seedNote(rig, bundle, 'a.md', 'A Title')
    await rig.fs.writeFile(posixJoin(dir, 'plain-old.md'), '# 旧标题\n\nplain body\n')
    await rig.fs.writeFile(posixJoin(dir, 'index.md'), '## Folders\n\n* [sub](sub/)\n')
    rig.filesOverride = ['sub/b.md', 'a.md', 'plain-old.md', 'index.md']

    const scan = await rig.core.scanBundle(bundle)
    expect(scan.files.map((f) => f.path)).toEqual(['a.md', 'index.md', 'plain-old.md', 'sub/b.md'])
    expect(rig.listFilesMock).toHaveBeenCalledWith(dir)
    const conceptPaths = scan.concepts.map((c) => c.path)
    expect(conceptPaths).toEqual(expect.arrayContaining(['a.md', 'sub/b.md']))
    expect(conceptPaths).not.toContain('plain-old.md')
    expect(conceptPaths).not.toContain('index.md')
    expect(scan.notes.map((n) => n.path)).toEqual(expect.arrayContaining(['a.md', 'plain-old.md']))
    expect(scan.notes.map((n) => n.path)).not.toContain('index.md')
    expect(scan.notes.find((n) => n.path === 'plain-old.md')?.title).toBe('旧标题')
  })

  it('KC-10 扫描缓存命中、变更重读、删除清理与手动失效、truncated 告警', async () => {
    const rig = await makeRig()
    const bundle = 'knowledge/notes'
    await seedNote(rig, bundle, 'a.md', 'A1')
    await seedNote(rig, bundle, 'b.md', 'B1')

    await rig.core.scanBundle(bundle)
    const afterFirst = rig.readFileMock.mock.calls.length
    expect(afterFirst).toBe(2)
    await rig.core.scanBundle(bundle)
    expect(rig.readFileMock.mock.calls.length).toBe(afterFirst)

    const absA = rig.core.paths.bundleFilePath(bundle, 'a.md')
    await rig.fs.writeFile(
      absA,
      `${buildConceptText({ type: 'Memory', title: 'A1', status: 'stable' }, '')} changed longer`
    )
    const third = await rig.core.scanBundle(bundle)
    expect(rig.readFileMock.mock.calls.length).toBe(afterFirst + 1)
    expect(third.files.find((f) => f.path === 'a.md')?.text).toContain('changed longer')

    await rig.fs.remove!(rig.core.paths.bundleFilePath(bundle, 'b.md'))
    await rig.core.scanBundle(bundle)
    expect(rig.core.knownKnowledgePaths().has(`${bundle}/b.md`)).toBe(false)
    expect(rig.core.knownKnowledgePaths().has(`${bundle}/a.md`)).toBe(true)

    rig.core.invalidateKnowledgeScan(bundle, 'a.md')
    const beforeOne = rig.readFileMock.mock.calls.length
    await rig.core.scanBundle(bundle)
    expect(rig.readFileMock.mock.calls.length).toBe(beforeOne + 1)

    rig.truncated.value = true
    await rig.core.scanBundle(bundle)
    expect(rig.warn).toHaveBeenCalledWith(expect.stringContaining('knowledge/notes'))
    rig.truncated.value = false
  })

  it('KC-11 检索只索引门面/标题行而非正文散文、过滤 deprecated、CJK 分词与 limit', async () => {
    const rig = await makeRig()
    const bundle = 'knowledge/notes'
    const put = async (
      rel: string,
      title: string,
      body: string,
      status: 'stable' | 'deprecated' = 'stable'
    ): Promise<void> => {
      await rig.fs.writeFile(
        rig.core.paths.bundleFilePath(bundle, rel),
        buildConceptText({ type: 'Memory', title, status }, body)
      )
    }
    await put('t1.md', 'AlphaTerm Guide', 'ordinary prose here')
    await put('t2.md', 'Other Subject', 'BetaBodyWord only in body prose')
    await put('t3.md', 'AlphaTerm Old', 'old body', 'deprecated')
    await put('zh.md', '令牌刷新指南', '说明正文')

    const hits = await rig.core.searchBundle(bundle, 'AlphaTerm', { limit: 10 })
    expect(hits.some((h) => h.path === 't1.md')).toBe(true)
    expect(hits.some((h) => h.path === 't2.md' || h.path === 't3.md')).toBe(false)
    for (const h of hits) {
      expect(Object.keys(h).sort()).toEqual(['description', 'path', 'status', 'title'])
      expect(h.path.startsWith('/')).toBe(false)
    }
    expect(await rig.core.searchBundle(bundle, 'BetaBodyWord', { limit: 10 })).toEqual([])
    const zhHits = await rig.core.searchBundle(bundle, '令牌刷新', { limit: 10 })
    expect(zhHits.some((h) => h.path === 'zh.md')).toBe(true)
    expect(await rig.core.searchBundle(bundle, 'AlphaTerm', { limit: 1 })).toHaveLength(1)
  })
  it('KC-12 createBase 非法名与保留名全矩阵拒绝且零副作用', async () => {
    const invalid = [
      '',
      '   ',
      '..',
      '.x',
      'x.',
      'a/b',
      'a\\b',
      'a:b',
      'a?b',
      'a|b',
      'a\u0001b',
      'a\u007fb',
      'x'.repeat(101)
    ]
    const reserved = ['project', 'bot', 'shuvix']
    const rig = await makeRig()
    seedDir(rig, rig.roots.userRoot)
    const writeSpy = vi.spyOn(rig.fs, 'writeFile')

    for (const name of invalid) {
      rig.publish.mockClear()
      const res = await rig.core.createBase(name)
      expect(res, JSON.stringify(name)).toMatchObject({
        success: false,
        error: 'knowledge.errInvalidName'
      })
      expect(rig.tSpy).toHaveBeenCalledWith('knowledge.errInvalidName')
      expect(rig.publish).not.toHaveBeenCalledWith({ type: 'knowledge.changed' })
    }
    for (const name of reserved) {
      rig.tSpy.mockClear()
      rig.publish.mockClear()
      const res = await rig.core.createBase(name)
      expect(res).toEqual({ success: false, error: 'knowledge.errReserved' })
      expect(rig.tSpy).toHaveBeenCalledWith('knowledge.errReserved', { name })
      expect(rig.publish).not.toHaveBeenCalledWith({ type: 'knowledge.changed' })
    }
    expect(await rig.fs.readdir(rig.roots.userRoot)).toEqual([])
    expect(writeSpy).not.toHaveBeenCalled()
  })

  it('KC-13 createBase 大小写/NFC 重名拒绝与合法 trim 建库', async () => {
    const rig = await makeRig()
    seedDir(rig, posixJoin(rig.roots.userRoot, 'Notes'))
    seedDir(rig, posixJoin(rig.roots.userRoot, 'café'))

    expect(await rig.core.createBase('notes')).toEqual({
      success: false,
      error: 'knowledge.errNameTaken'
    })
    expect(await rig.core.createBase('cafe\u0301')).toEqual({
      success: false,
      error: 'knowledge.errNameTaken'
    })
    rig.publish.mockClear()
    const ok = await rig.core.createBase('  读书笔记  ')
    expect(ok).toEqual({ success: true, id: 'knowledge/读书笔记' })
    const dir = rig.core.paths.bundleDir(ok.id!)
    expect(dir).toBe(posixJoin(rig.roots.userRoot, '读书笔记'))
    expect(dir.startsWith('/d/shuvix/user/')).toBe(false)
    expect(await rig.fs.readdir(dir)).toEqual([])
    expect(rig.publish).toHaveBeenCalledTimes(1)
    expect(rig.publish).toHaveBeenCalledWith({ type: 'knowledge.changed' })
    expect(rig.core.listUserLibraries()).toContain('读书笔记')
  })

  it('KC-14 createFolder 只读/逃逸/重名/不存在父目录拒绝，合法嵌套返回命名空间 id', async () => {
    const rig = await makeRig()
    const notesDir = rig.core.paths.bundleDir('knowledge/notes')
    seedDir(rig, posixJoin(notesDir, 'auth'))
    await rig.fs.writeFile(posixJoin(notesDir, 'existingFile'), '')
    seedDir(rig, posixJoin(notesDir, 'existingDir'))

    for (const dirId of ['builtin/shuvix', '/builtin/shuvix']) {
      const res = await rig.core.createFolder(dirId, 'x')
      expect(res).toEqual({ success: false, error: 'knowledge.errReadOnly' })
    }
    for (const dirId of ['knowledge/notes/nope', 'knowledge/notes/.hidden', 'knowledge/notes/..']) {
      const res = await rig.core.createFolder(dirId, 'x')
      expect(res.success).toBe(false)
      expect(['knowledge.errNoSuchDir', 'knowledge.errInvalidName']).toContain(res.error)
    }
    for (const name of ['existingFile', 'existingDir', 'EXISTINGDIR']) {
      expect(await rig.core.createFolder('knowledge/notes', name)).toEqual({
        success: false,
        error: 'knowledge.errNameTaken'
      })
    }

    const ok = await rig.core.createFolder('knowledge/notes/auth', ' token ')
    expect(ok).toEqual({ success: true, id: 'knowledge/notes/auth/token' })
    const targetDir = rig.core.paths.bundleDir('knowledge/notes/auth/token')
    expect((await rig.fs.stat(targetDir))?.isDirectory).toBe(true)
    expect(existsSync(posixJoin(targetDir, 'index.md'))).toBe(false)
    const entries = await rig.fs.readdir(targetDir)
    expect(entries.map((e) => e.name)).not.toContain('index.md')
  })
  it('KC-15 createEntry OKF v0.2 格式、slug 去重、未建 project/bot 根准入与边界拒绝', async () => {
    const rig = await makeRig({ builtinDirs: ['/d/builtin/shuvix/zh'] })
    const d = rig.catalogData
    seedDir(rig, rig.core.paths.bundleDir('knowledge/notes'))
    await rig.fs.writeFile(
      rig.core.paths.bundleFilePath('knowledge/notes', 'index.md'),
      '# Hand index\n'
    )
    d.projects.set('p1', { id: 'p1', name: 'P1' })
    d.botNames.set('bot1', 'Bot1')

    const first = await rig.core.createEntry('knowledge/notes', 'Token Refresh!')
    expect(first.success).toBe(true)
    expect(first.id?.startsWith('knowledge/notes/')).toBe(true)
    const firstAbs = rig.core.paths.entryFilePath(first.id!)
    const firstText = await rig.fs.readFile(firstAbs)
    const parsed = parseOkfText(firstText)
    expect(parsed?.fields).toMatchObject({
      shuvix: 'okf v0.2',
      type: 'Memory',
      title: 'Token Refresh!',
      status: 'draft'
    })

    const second = await rig.core.createEntry('knowledge/notes', 'token refresh!')
    expect(second.success).toBe(true)
    expect(second.id).not.toBe(first.id)
    expect(await rig.fs.readFile(firstAbs)).toBe(firstText)
    expect(
      await rig.fs.readFile(rig.core.paths.bundleFilePath('knowledge/notes', 'index.md'))
    ).toBe('# Hand index\n')
    const indexNamed = await rig.core.createEntry('knowledge/notes', 'Index')
    expect(indexNamed.success).toBe(true)
    expect(indexNamed.id).not.toBe('knowledge/notes/index.md')

    const proj = await rig.core.createEntry('projects/p1', 'Proj Entry')
    expect(proj).toEqual({ success: true, id: 'projects/p1/proj-entry.md' })
    const bot = await rig.core.createEntry('bots/bot1', 'Bot Entry')
    expect(bot).toEqual({ success: true, id: 'bots/bot1/bot-entry.md' })

    expect(await rig.core.createEntry('projects/p-unknown', 'X')).toEqual({
      success: false,
      error: 'knowledge.errNoSuchDir'
    })
    expect(await rig.core.createEntry('projects/__knowledge__', 'X')).toEqual({
      success: false,
      error: 'knowledge.errNoSuchDir'
    })
    expect(await rig.core.createEntry('knowledge/notes', '   ')).toEqual({
      success: false,
      error: 'knowledge.errEmptyTitle'
    })
    expect(await rig.core.createEntry('builtin/shuvix', 'X')).toEqual({
      success: false,
      error: 'knowledge.errReadOnly'
    })
  })

  it('KC-16 listKnowledgeEntries 清单结构与 entry.path/bundleNames/bundleDirs', async () => {
    const rig = await makeRig({ builtinDirs: ['/d/builtin/shuvix/zh'] })
    const d = rig.catalogData
    d.projects.set('p1', { id: 'p1', name: 'Alpha' })
    d.botNames.set('k1', 'Daily')
    await seedNote(rig, 'knowledge/notes', 'sub/a.md', 'User A')
    await rig.fs.writeFile(
      rig.core.paths.bundleFilePath('knowledge/notes', 'index.md'),
      '## Entries\n\n* [A](sub/a.md)\n'
    )
    await seedNote(rig, 'projects/p1', 'p.md', 'Proj P')
    await seedNote(rig, 'bots/k1', 'b.md', 'Bot B')
    await seedNote(rig, 'builtin/shuvix', 'guide.md', 'Manual Guide')

    const list = await rig.core.listKnowledgeEntries()
    expect(list.root).toBe(rig.roots.shuvixRoot)
    expect(list.userRoot).toBe(rig.roots.userRoot)
    const byPath = new Map(list.entries.map((e) => [e.path, e]))
    expect(byPath.get('knowledge/notes/sub/a.md')?.bundle).toBe('knowledge/notes')
    expect(byPath.get('projects/p1/p.md')?.bundle).toBe('projects/p1')
    expect(byPath.get('builtin/shuvix/guide.md')?.bundle).toBe('builtin/shuvix')
    expect(list.entries.some((e) => e.path.endsWith('index.md'))).toBe(false)
    expect(list.dirs).toEqual(
      expect.arrayContaining(['knowledge/notes', 'knowledge/notes/sub', 'projects/p1', 'bots/k1'])
    )
    expect(list.bundleNames['projects/p1']).toBe('Alpha')
    expect(list.bundleNames['bots/k1']).toBe('Daily')
    expect(list.bundleNames['builtin/shuvix']).toBe('ShuviX Manual')
    expect(list.bundleDirs['builtin/shuvix']).toBe(rig.core.paths.bundleDir('builtin/shuvix'))
  })

  it('KC-17 removeEntries 批量删除、部分失败与库找不到原因', async () => {
    const rig = await makeRig()
    const bundle = 'knowledge/notes'
    const dir = rig.core.paths.bundleDir(bundle)
    for (const n of ['a.md', 'b.md', 'c.md']) {
      await seedNote(rig, bundle, n, n)
    }
    const removeSpy = vi.spyOn(rig.fs, 'remove').mockImplementation(async (p: string) => {
      if (p === `${dir}/b.md`) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      await rig.mem!.remove(p)
    })

    const failed = await rig.core.removeEntries(
      { bundle, dir },
      ['a.md', 'b.md', 'c.md'],
      'archive/',
      'actor-x'
    )
    expect(failed).toEqual([{ entry: 'b.md', reason: expect.stringContaining('EACCES') }])
    expect(removeSpy).toHaveBeenCalledTimes(3)
    expect(await rig.fs.stat(`${dir}/a.md`)).toBeNull()
    expect(await rig.fs.stat(`${dir}/c.md`)).toBeNull()
    expect(await rig.fs.stat(`${dir}/b.md`)).not.toBeNull()

    removeSpy.mockClear()
    const missing = await rig.core.removeEntries(
      { dir: '/nowhere/outside' },
      ['a.md', 'c.md'],
      'archive/'
    )
    expect(missing).toEqual([
      { entry: 'a.md', reason: 'its base was not found' },
      { entry: 'c.md', reason: 'its base was not found' }
    ])
    expect(removeSpy).not.toHaveBeenCalled()
  })
  it('KC-18 knowledgeBaseOptions 与 listKnowledgeMentionEntries core 契约', async () => {
    const rig = await makeRig({ builtinDirs: ['/d/builtin/shuvix/zh'] })
    const d = rig.catalogData
    d.projects.set('p1', { id: 'p1', name: 'Alpha' })
    seedDir(rig, posixJoin(rig.roots.userRoot, 'notes'))
    seedDir(rig, posixJoin(rig.roots.userRoot, 'other'))
    d.sessions.set('s', { projectId: 'p1', settings: { knowledgeBases: ['notes'] } })
    await seedNote(rig, 'projects/p1', 'p.md', 'P Mention')
    await seedNote(rig, 'knowledge/notes', 'u.md', 'U Mention')
    await seedNote(rig, 'knowledge/other', 'o.md', 'Other Mention')
    await seedNote(rig, 'builtin/shuvix', 'g.md', 'G Mention')

    expect(rig.core.knowledgeBaseOptions()).toMatchObject({ selected: [], explicit: false })
    const mention = await rig.core.listKnowledgeMentionEntries('s')
    const byBase = new Map(mention.map((m) => [m.baseName, m]))
    expect(byBase.get('project')).toMatchObject({
      path: 'projects/p1/p.md',
      bundlePath: '/p.md',
      title: 'P Mention',
      bundleLabel: 'Alpha'
    })
    expect(byBase.get('notes')).toMatchObject({
      path: 'knowledge/notes/u.md',
      bundlePath: '/u.md',
      title: 'U Mention',
      bundleLabel: 'notes'
    })
    expect(byBase.get('shuvix')).toMatchObject({ baseName: 'shuvix', bundleLabel: 'ShuviX Manual' })
    expect(mention.some((m) => m.path.includes('other'))).toBe(false)

    // bot 会话另测 + 项目名缺失回退
    d.botNames.set('k1', 'Daily')
    d.sessions.set('bs', { projectId: 'p1', settings: { knowledgeBases: [] } })
    d.botKeys.set('bs', 'k1')
    await seedNote(rig, 'bots/k1', 'b.md', 'B Mention')
    const bMention = await rig.core.listKnowledgeMentionEntries('bs')
    expect(bMention.find((m) => m.baseName === 'bot')?.bundleLabel).toBe('Daily')

    d.projects.set('p-noname', { id: 'p-noname', name: '' })
    d.sessions.set('ns', { projectId: 'p-noname', settings: { knowledgeBases: [] } })
    await seedNote(rig, 'projects/p-noname', 'x.md', 'NoName P')
    const nMention = await rig.core.listKnowledgeMentionEntries('ns')
    expect(nMention.find((m) => m.baseName === 'project')?.bundleLabel).toBe('project')

    // 完全无启用目标（无项目、无 bot、无选中用户库、内置目录不存在）
    const bare = await makeRig({ builtinDirs: [] })
    bare.catalogData.sessions.set('none', { settings: { knowledgeBases: [] } })
    expect(await bare.core.listKnowledgeMentionEntries('none')).toEqual([])
  })

  it('KC-19 跨 FileSystemPort 参数化一致性（memory vs node 横向 deep equal）', async () => {
    const runScenario = async (kind: 'memory' | 'node'): Promise<Record<string, unknown>> => {
      const rig = await makeRig({ fsKind: kind, builtinDirs: [] })
      rig.catalogData.projects.set('p1', { id: 'p1', name: 'Alpha' })
      rig.catalogData.sessions.set('s', {
        projectId: 'p1',
        settings: { knowledgeBases: ['notes'] }
      })
      seedDir(rig, posixJoin(rig.roots.userRoot, 'notes'))
      await seedNote(rig, 'knowledge/notes', 'seed.md', 'Seed Note')
      await seedNote(rig, 'projects/p1', 'p.md', 'Proj Seed')

      const normalizeList = (
        l: Awaited<ReturnType<typeof rig.core.listKnowledgeEntries>>
      ): unknown => ({
        ...l,
        root: '<root>',
        userRoot: '<userRoot>',
        bundleDirs: Object.fromEntries(
          Object.entries(l.bundleDirs).map(([k, v]) => [
            k,
            v.split(l.root).join('<root>').split(l.userRoot).join('<userRoot>')
          ])
        )
      })
      const initialList = normalizeList(await rig.core.listKnowledgeEntries())
      const guide = await rig.core.enabledBaseGuide('s')
      const baseRes = await rig.core.createBase('fresh')
      const folderRes = await rig.core.createFolder('knowledge/notes', 'sub folder')
      const entryRes = await rig.core.createEntry('knowledge/notes/sub folder', 'My New Note!')
      const entryText = await rig.fs.readFile(rig.core.paths.entryFilePath(entryRes.id!))
      const afterList = normalizeList(await rig.core.listKnowledgeEntries())
      return { initialList, guide, baseRes, folderRes, entryRes, entryText, afterList }
    }

    const memOut = await runScenario('memory')
    const nodeOut = await runScenario('node')
    expect(nodeOut).toEqual(memOut)
    expect(memOut.baseRes).toEqual({ success: true, id: 'knowledge/fresh' })
    expect(memOut.folderRes).toEqual({ success: true, id: 'knowledge/notes/sub folder' })
    expect(memOut.entryText).toBe(buildManualEntryText('My New Note!'))
  })
  it('KC-20 共享知识层纯 JS 边界守卫（无 Node/Electron/桌面主进程 import 回潮）', () => {
    const coreDir = fileURLToPath(new URL('../core', import.meta.url))
    const kbDir = fileURLToPath(new URL('..', import.meta.url))
    const files = [
      ...nodeFs
        .readdirSync(coreDir)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => nodeJoin(coreDir, f)),
      ...['librarianManager.ts', 'review.ts', 'knowledgeTool.ts'].map((f) => nodeJoin(kbDir, f))
    ]
    expect(files.length).toBeGreaterThan(5)
    const importRe = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"]([^'"]+)['"]/g
    for (const file of files) {
      const text = nodeFs.readFileSync(file, 'utf8')
      for (const match of text.matchAll(importRe)) {
        const spec = match[1]!
        expect(spec.startsWith('node:'), `${file}: ${spec}`).toBe(false)
        expect(spec === 'electron' || spec.startsWith('electron/'), `${file}: ${spec}`).toBe(false)
        expect(spec.includes('apps/desktop'), `${file}: ${spec}`).toBe(false)
        expect(spec.includes('src/main/services'), `${file}: ${spec}`).toBe(false)
      }
    }
  })
})
