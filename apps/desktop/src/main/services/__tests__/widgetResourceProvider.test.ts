/**
 * 组件源码资源 Provider（`shuvix://widget`）—— 经真实 `getDesktopResourceGateway` 与 ResourceRegistry 脱敏，
 * 在真实 Node 临时目录上验证源码树映射、widget.json / .git 保护、跨组件 move 拒绝、本机执行面 grep 路由、
 * 符号链接逃逸防护与错误信息脱敏。只 mock widgetService、execd 客户端与 ripgrep 参数观测。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseResourceUri,
  widgetResourceUri,
  type ParsedResourceUri
} from '@shuvix/chat-protocol/resourceUri'
import {
  createFileToolSuite,
  isResourceError,
  type FileToolDeps,
  type ResourceErrorCode,
  type ResourceGateway
} from '@shuvix/agent-runtime'
import {
  executeTool,
  failureText,
  resultText
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

const h = vi.hoisted(() => ({
  configRoot: '',
  getById: vi.fn(),
  listActive: vi.fn(),
  getWidgetsDir: vi.fn(),
  getLocalExecClient: vi.fn(),
  getDefaultExecClient: vi.fn(),
  rgSearch: vi.fn(),
  localExec: {
    grep: vi.fn()
  },
  remoteExec: {
    grep: vi.fn(),
    read: vi.fn(),
    readFile: vi.fn(),
    stat: vi.fn()
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => h.configRoot,
    getAppPath: () => h.configRoot,
    isPackaged: false,
    name: 'ShuviX'
  },
  BrowserWindow: class {},
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  session: { defaultSession: {} },
  ipcMain: { handle: () => {}, on: () => {} },
  shell: { openPath: async () => '', showItemInFolder: () => {} }
}))

vi.mock('i18next', () => ({
  default: { language: 'en', t: (key: string) => key }
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  })
}))

vi.mock('../../utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths')>()
  return {
    ...actual,
    widgetDirPath: (id: string) => join(h.configRoot, 'widgets', id),
    getShuvixConfigRoot: () => h.configRoot,
    getWidgetsDir: () => h.getWidgetsDir()
  }
})

vi.mock('../widget/widgetService', () => ({
  widgetService: {
    getById: h.getById,
    listActive: h.listActive
  }
}))

vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: () => h.getLocalExecClient()
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: () => h.getDefaultExecClient(),
  isExternalDefaultExecd: () => false
}))

vi.mock('../../utils/toolUtils/ripgrep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/toolUtils/ripgrep')>()
  return {
    ...actual,
    rgSearch: (input: Parameters<typeof actual.rgSearch>[0]) => {
      h.rgSearch(input)
      return actual.rgSearch(input)
    }
  }
})

import { getDesktopResourceGateway } from '../resourceWiring'

const gw: ResourceGateway = getDesktopResourceGateway('s-widget')

const ALPHA_DIR = (): string => join(h.configRoot, 'widgets', 'alpha-tool')
const WIDGETS_ROOT = (): string => join(h.configRoot, 'widgets')
const DATA_ROOT = (): string => join(h.configRoot, 'widgets-data')

function mustParse(uri: string): ParsedResourceUri {
  const parsed = parseResourceUri(uri)
  if (!parsed) throw new Error(`Invalid URI in test: ${uri}`)
  return parsed
}

/** 对 bad_id 等 parse 不过的 target 手工构造 ParsedResourceUri 打到 Provider 内部校验 */
function pFor(target: string, relPath?: string): ParsedResourceUri {
  const uri = widgetResourceUri(target, relPath)
  return (
    parseResourceUri(uri) ?? {
      uri,
      kind: 'widget',
      target,
      ...(relPath ? { relPath } : {})
    }
  )
}

const collect = async (iterable: AsyncIterable<string>): Promise<string[]> => {
  const out: string[] = []
  for await (const line of iterable) out.push(line)
  return out
}

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const childRel = rel ? `${rel}/${name}` : name
      const st = lstatSync(join(dir, childRel))
      if (st.isDirectory()) {
        out[childRel] = 'dir'
        walk(childRel)
      } else {
        out[childRel] = `file:${readFileSync(join(dir, childRel)).toString('hex')}`
      }
    }
  }
  walk('')
  return out
}

const isCode =
  (code: ResourceErrorCode) =>
  (err: unknown): boolean =>
    isResourceError(err) && err.code === code && !err.message.includes(h.configRoot)

const tempRoots: string[] = []

beforeEach(() => {
  h.configRoot = mkdtempSync(join(tmpdir(), 'shuvix-wpr-'))
  tempRoots.push(h.configRoot)

  h.getById.mockReset()
  h.listActive.mockReset()
  h.getWidgetsDir.mockReset().mockImplementation(() => join(h.configRoot, 'widgets'))
  h.getLocalExecClient.mockReset().mockImplementation(async () => h.localExec)
  h.getDefaultExecClient.mockReset().mockImplementation(async () => h.remoteExec)
  h.rgSearch.mockClear()
  h.localExec.grep.mockReset().mockResolvedValue({ matches: [], truncated: false })
  for (const fn of Object.values(h.remoteExec)) {
    fn.mockReset().mockImplementation(async () => {
      throw new Error('remoteExec must not be called for widget source resources')
    })
  }

  const alphaDir = ALPHA_DIR()
  mkdirSync(join(alphaDir, 'src'), { recursive: true })
  mkdirSync(join(alphaDir, 'sub', '.git'), { recursive: true })
  mkdirSync(join(alphaDir, '.git'), { recursive: true })
  writeFileSync(join(alphaDir, 'src', 'a.ts'), 'first\r\nsecond\r\n')
  writeFileSync(join(alphaDir, 'api.ts'), 'export const listBooks = () => []\n')
  writeFileSync(join(alphaDir, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(alphaDir, '.env.example'), 'FOO=\n')
  writeFileSync(join(alphaDir, 'README.md'), '# Alpha\n')
  writeFileSync(join(alphaDir, 'plain.txt'), 'plain content\n')
  writeFileSync(join(alphaDir, 'widget.json'), '{"name":"alpha-tool"}\n')
  writeFileSync(
    join(alphaDir, '.git', 'config'),
    Buffer.from('GIT_CONFIG_SENTINEL\0\xff', 'latin1')
  )
  writeFileSync(join(alphaDir, 'sub', 'inner.txt'), 'inner')
  writeFileSync(join(alphaDir, 'sub', '.git', 'config'), 'NESTED_GIT_CONFIG')

  const betaDir = join(WIDGETS_ROOT(), 'beta-tool')
  mkdirSync(join(betaDir, 'src'), { recursive: true })
  writeFileSync(join(betaDir, 'widget.json'), '{"name":"beta-tool"}\n')

  const archDir = join(WIDGETS_ROOT(), 'arch-tool')
  mkdirSync(join(archDir, 'src'), { recursive: true })
  writeFileSync(join(archDir, 'widget.json'), '{"name":"arch-tool"}\n')
  writeFileSync(join(archDir, 'src', 'keep.ts'), 'archived source')

  // 未登记但物理存在的目录：根 list 也不应列出
  const ghostDir = join(WIDGETS_ROOT(), 'ghost-tool')
  mkdirSync(join(ghostDir, 'src'), { recursive: true })
  writeFileSync(join(ghostDir, 'src', 'a.ts'), 'unregistered physical source')
  mkdirSync(join(WIDGETS_ROOT(), 'unlisted-dir'), { recursive: true })

  const dataDir = join(DATA_ROOT(), 'alpha-tool')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'data.sqlite'), Buffer.from([0x53, 0x51, 0x4c, 0x00, 0x42]))
  writeFileSync(join(dataDir, 'api.js'), 'SNAPSHOT_API_ONLY')

  const alphaWidget = { id: 'alpha-tool', name: 'Alpha', archivedAt: 0 }
  const betaWidget = { id: 'beta-tool', name: 'Beta', archivedAt: 0 }
  const archWidget = { id: 'arch-tool', name: 'Arch', archivedAt: 1_700_000_000_000 }
  const table = new Map<string, typeof alphaWidget>([
    [alphaWidget.id, alphaWidget],
    [betaWidget.id, betaWidget],
    [archWidget.id, archWidget]
  ])
  h.getById.mockImplementation((id: string) => table.get(id))
  // 故意乱序（beta 在前），由 Provider 排序；arch-tool 不在 listActive 中
  h.listActive.mockImplementation(() => [betaWidget, alphaWidget])
})

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('widget 源码资源 Provider（shuvix://widget）', () => {
  it('WPR-01 注册与根目录：hasKind、describe/stat 根、list 根只列排序后的活跃组件', async () => {
    expect(gw.hasKind('widget')).toBe(true)

    const rootP = mustParse('shuvix://widget')
    expect(await gw.describe(rootP)).toMatchObject({
      kind: 'widget',
      uri: 'shuvix://widget',
      target: '',
      readonly: true,
      owned: false,
      enabled: false
    })
    expect((await gw.stat(rootP))?.isDirectory).toBe(true)
    expect(await gw.list(rootP)).toEqual([
      { name: 'alpha-tool', isDirectory: true },
      { name: 'beta-tool', isDirectory: true }
    ])
  })

  it('WPR-02 describe 对未来文件也给逻辑事实；stat 不存在为 null；resolveLocalPath 返回 null', async () => {
    for (const rel of ['src/a.ts', 'src/new-dir/future.ts']) {
      const facts = await gw.describe(mustParse(`shuvix://widget/alpha-tool/${rel}`))
      expect(facts).not.toBeNull()
      expect(facts).toMatchObject({
        kind: 'widget',
        target: 'alpha-tool',
        relPath: rel,
        readonly: false,
        owned: false,
        enabled: false
      })
      expect(facts!.displayLabel).not.toContain(h.configRoot)
    }

    const st = await gw.stat(mustParse('shuvix://widget/alpha-tool/src/a.ts'))
    expect(st).not.toBeNull()
    expect(st!.isDirectory).toBe(false)
    expect(st!.size).toBe(Buffer.byteLength('first\r\nsecond\r\n'))
    expect(await gw.stat(mustParse('shuvix://widget/alpha-tool/src/new-dir/future.ts'))).toBeNull()
    expect(await gw.stat(mustParse('shuvix://widget/alpha-tool/future.ts'))).toBeNull()

    expect(
      await gw.resolveLocalPath!(mustParse('shuvix://widget/alpha-tool/assets/icon.png'))
    ).toBeNull()
  })

  it('WPR-03 未登记 ghost / 归档 arch / 非法 id（绕过 parse）统一拒绝且磁盘分毫不动', async () => {
    const before = snapshotTree(WIDGETS_ROOT())

    for (const target of ['ghost-tool', 'arch-tool', 'bad_id']) {
      const readP = pFor(target, 'src/a.ts')
      const writeP = pFor(target, 'src/write-probe.ts')
      const listP = pFor(target, undefined)

      expect(await gw.describe(readP)).toBeNull()
      expect(await gw.stat(readP)).toBeNull()
      expect(await gw.describe(pFor(target))).toBeNull()

      await expect(gw.list(readP)).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(gw.readBytes(readP)).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(collect(gw.readTextLines(readP))).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(gw.write(writeP, 'HACK')).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(gw.delete(writeP)).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(gw.list(listP)).rejects.toSatisfy(isCode('NOT_FOUND'))
    }

    expect(snapshotTree(WIDGETS_ROOT())).toEqual(before)
    expect(existsSync(join(WIDGETS_ROOT(), 'bad_id'))).toBe(false)
  })

  it('WPR-04 只映射源码树：api.ts 可读；widgets-data 的 data.sqlite / api.js 不可读不写，目录快照不变', async () => {
    const dataBefore = snapshotTree(DATA_ROOT())
    expect(
      Buffer.from(await gw.readBytes(mustParse('shuvix://widget/alpha-tool/api.ts'))).toString(
        'utf8'
      )
    ).toBe('export const listBooks = () => []\n')
    await expect(
      gw.readBytes(mustParse('shuvix://widget/alpha-tool/data.sqlite'))
    ).rejects.toSatisfy(isCode('NOT_FOUND'))
    await expect(gw.readBytes(mustParse('shuvix://widget/alpha-tool/api.js'))).rejects.toSatisfy(
      isCode('NOT_FOUND')
    )

    const rootEntries = await gw.list(mustParse('shuvix://widget/alpha-tool'))
    expect(rootEntries.map((e) => e.name)).not.toContain('data.sqlite')

    await gw.write(mustParse('shuvix://widget/alpha-tool/src/out.ts'), 'export const out = 1\n')
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'out.ts'), 'utf8')).toBe('export const out = 1\n')
    expect(snapshotTree(DATA_ROOT())).toEqual(dataBefore)
  })

  it('WPR-05 list 保留点开头的源码文件、隐藏 .git；不存在目录 NOT_FOUND、普通文件 NOT_DIRECTORY 且无路径泄露', async () => {
    const rootList = await gw.list(mustParse('shuvix://widget/alpha-tool'))
    expect(rootList).toContainEqual({ name: '.gitignore', isDirectory: false })
    expect(rootList).toContainEqual({ name: '.env.example', isDirectory: false })
    expect(rootList).toContainEqual({ name: 'README.md', isDirectory: false })
    expect(rootList).toContainEqual({ name: 'src', isDirectory: true })
    expect(rootList.map((e) => e.name)).not.toContain('.git')

    const subList = await gw.list(mustParse('shuvix://widget/alpha-tool/sub'))
    expect(subList.map((e) => e.name)).toContain('inner.txt')
    expect(subList.map((e) => e.name)).not.toContain('.git')

    await expect(gw.list(mustParse('shuvix://widget/alpha-tool/no-such-dir'))).rejects.toSatisfy(
      isCode('NOT_FOUND')
    )
    await expect(gw.list(mustParse('shuvix://widget/alpha-tool/src/a.ts'))).rejects.toSatisfy(
      isCode('NOT_DIRECTORY')
    )
  })

  it('WPR-06 widget.json、组件根与 .git 保护：readonly、READ_ONLY / VALIDATION 拒绝、.git 隐藏且内容不变', async () => {
    const gitConfigPath = join(ALPHA_DIR(), '.git', 'config')
    const gitConfigBefore = readFileSync(gitConfigPath)
    const manifestBefore = readFileSync(join(ALPHA_DIR(), 'widget.json'), 'utf8')

    expect(await gw.describe(mustParse('shuvix://widget/alpha-tool/widget.json'))).toMatchObject({
      readonly: true
    })
    expect(await gw.stat(mustParse('shuvix://widget/alpha-tool/widget.json'))).toMatchObject({
      readonly: true
    })
    expect(
      Buffer.from(await gw.readBytes(mustParse('shuvix://widget/alpha-tool/widget.json'))).toString(
        'utf8'
      )
    ).toBe(manifestBefore)
    await expect(
      gw.write(mustParse('shuvix://widget/alpha-tool/widget.json'), '{}')
    ).rejects.toSatisfy(isCode('READ_ONLY'))
    await expect(gw.delete(mustParse('shuvix://widget/alpha-tool/widget.json'))).rejects.toSatisfy(
      isCode('READ_ONLY')
    )
    await expect(
      gw.move(
        mustParse('shuvix://widget/alpha-tool/widget.json'),
        mustParse('shuvix://widget/alpha-tool/src/wj-copy.json')
      )
    ).rejects.toSatisfy(isCode('VALIDATION'))
    await expect(
      gw.move(
        mustParse('shuvix://widget/alpha-tool/src/a.ts'),
        mustParse('shuvix://widget/alpha-tool/widget.json')
      )
    ).rejects.toSatisfy(isCode('VALIDATION'))
    expect(readFileSync(join(ALPHA_DIR(), 'widget.json'), 'utf8')).toBe(manifestBefore)

    const rootP = mustParse('shuvix://widget/alpha-tool')
    await expect(gw.write(rootP, 'x')).rejects.toSatisfy(isCode('READ_ONLY'))
    await expect(gw.delete(rootP)).rejects.toSatisfy(isCode('READ_ONLY'))

    const gitProtectedOpsOk = (err: unknown): boolean =>
      isResourceError(err) && (err.code === 'NOT_FOUND' || err.code === 'READ_ONLY')
    for (const rel of ['.git', '.git/config', 'sub/.git/config']) {
      expect(await gw.describe(mustParse(`shuvix://widget/alpha-tool/${rel}`))).toBeNull()
      expect(await gw.stat(mustParse(`shuvix://widget/alpha-tool/${rel}`))).toBeNull()
      const p = mustParse(`shuvix://widget/alpha-tool/${rel}`)
      await expect(gw.list(p)).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(gw.readBytes(p)).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(collect(gw.readTextLines(p))).rejects.toSatisfy(isCode('NOT_FOUND'))
      await expect(gw.write(p, 'HACK')).rejects.toSatisfy(gitProtectedOpsOk)
      await expect(gw.delete(p)).rejects.toSatisfy(gitProtectedOpsOk)
    }

    expect(readFileSync(gitConfigPath).equals(gitConfigBefore)).toBe(true)
  })

  it('WPR-07 正常读写、CRLF 行流、深层 write 与 move / CONFLICT 不覆盖', async () => {
    const srcA = mustParse('shuvix://widget/alpha-tool/src/a.ts')
    const bytes = await gw.readBytes(srcA)
    expect(Buffer.from(bytes).equals(readFileSync(join(ALPHA_DIR(), 'src', 'a.ts')))).toBe(true)
    expect(await collect(gw.readTextLines(srcA))).toEqual(['first', 'second'])

    const deep = mustParse('shuvix://widget/alpha-tool/src/deep/new.ts')
    const r1 = await gw.write(deep, 'line 1\n')
    expect(typeof r1.version).toBe('string')
    expect(r1.version.length).toBeGreaterThan(0)
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'deep', 'new.ts'), 'utf8')).toBe('line 1\n')

    const r2 = await gw.write(deep, 'line 2 overwritten\n')
    expect(typeof r2.version).toBe('string')
    expect(r2.version.length).toBeGreaterThan(0)
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'deep', 'new.ts'), 'utf8')).toBe(
      'line 2 overwritten\n'
    )

    writeFileSync(join(ALPHA_DIR(), 'src', 'move-src.ts'), 'move payload')
    await gw.move(
      mustParse('shuvix://widget/alpha-tool/src/move-src.ts'),
      mustParse('shuvix://widget/alpha-tool/src/moved/renamed.ts')
    )
    expect(existsSync(join(ALPHA_DIR(), 'src', 'move-src.ts'))).toBe(false)
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'moved', 'renamed.ts'), 'utf8')).toBe(
      'move payload'
    )

    writeFileSync(join(ALPHA_DIR(), 'src', 'c1.ts'), 'C1')
    writeFileSync(join(ALPHA_DIR(), 'src', 'c2.ts'), 'C2')
    await expect(
      gw.move(
        mustParse('shuvix://widget/alpha-tool/src/c1.ts'),
        mustParse('shuvix://widget/alpha-tool/src/c2.ts')
      )
    ).rejects.toSatisfy(isCode('CONFLICT'))
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'c1.ts'), 'utf8')).toBe('C1')
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'c2.ts'), 'utf8')).toBe('C2')
  })

  it('WPR-08 跨组件 move 拒绝 VALIDATION，源未动、目标未建', async () => {
    await expect(
      gw.move(
        mustParse('shuvix://widget/alpha-tool/src/a.ts'),
        mustParse('shuvix://widget/beta-tool/src/a.ts')
      )
    ).rejects.toSatisfy(isCode('VALIDATION'))
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'a.ts'), 'utf8')).toBe('first\r\nsecond\r\n')
    expect(existsSync(join(h.configRoot, 'widgets', 'beta-tool', 'src', 'a.ts'))).toBe(false)
  })

  it('WPR-09 delete 工具链：不存在与非空目录在 resources.delete 之前拦截；子文件与空目录走资源删除而非 port.remove', async () => {
    const nonEmptyDir = join(ALPHA_DIR(), 'nonempty')
    mkdirSync(nonEmptyDir)
    writeFileSync(join(nonEmptyDir, 'only.txt'), 'child')
    const childUri = 'shuvix://widget/alpha-tool/nonempty/only.txt'
    const dirUri = 'shuvix://widget/alpha-tool/nonempty'

    const deleteSpy = vi.fn((parsed: ParsedResourceUri) => gw.delete(parsed))
    const portRemove = vi.fn()
    const portStat = vi.fn()
    const resolvePath = vi.fn(() => {
      throw new Error('resolvePath must not be called')
    })
    const readSet = new Set<string>()
    const versions = new Map<string, string>()
    const security = {
      enforceResource: vi.fn(async () => {}),
      enforcePath: vi.fn(async () => {})
    }
    const deps: FileToolDeps = {
      resources: { ...gw, delete: deleteSpy },
      port: {
        stat: portStat,
        readTextLines: vi.fn(),
        readFile: vi.fn(),
        readBytes: vi.fn(),
        writeFile: vi.fn(),
        readdir: vi.fn(),
        rename: vi.fn(),
        remove: portRemove
      },
      resolvePath,
      guards: {
        withFileLock: async (_p, fn) => await fn(),
        hasReadTime: (p) => readSet.has(p),
        recordRead: (p) => {
          readSet.add(p)
          versions.set(p, `v${versions.size + 1}`)
        },
        assertNotModifiedSinceRead: (p) => {
          if (!versions.has(p)) versions.set(p, 'v1')
        }
      },
      security: security as unknown as FileToolDeps['security'],
      labels: { read: 'Read', write: 'Write', edit: 'Edit', move: 'Move', delete: 'Delete' },
      descriptions: {
        read: 'read',
        write: 'write',
        edit: 'edit',
        move: 'move',
        delete: 'delete'
      }
    }
    const del = createFileToolSuite(deps).delete
    let seq = 0
    const runDelete = (path: string): ReturnType<typeof executeTool> =>
      executeTool(del, `wpr09-${++seq}`, { path })

    const missingMsg = await failureText(runDelete('shuvix://widget/alpha-tool/no-such.txt'))
    expect(missingMsg.length).toBeGreaterThan(0)
    const nonEmptyMsg = await failureText(runDelete(dirUri))
    expect(nonEmptyMsg).toContain('directory with 1 entry')
    expect(nonEmptyMsg).not.toContain(h.configRoot)
    expect(deleteSpy).not.toHaveBeenCalled()

    const delChild = await runDelete(childUri)
    expect(delChild.isError).not.toBe(true)
    expect(resultText(delChild)).toContain(`Deleted ${childUri}`)
    expect(existsSync(join(nonEmptyDir, 'only.txt'))).toBe(false)

    const delDir = await runDelete(dirUri)
    expect(delDir.isError).not.toBe(true)
    expect(resultText(delDir)).toContain(`shuvix://widget/alpha-tool/nonempty`)
    expect(resultText(delDir)).toMatch(/^Deleted /)
    expect(existsSync(nonEmptyDir)).toBe(false)

    expect(deleteSpy).toHaveBeenCalledTimes(2)
    expect(portRemove).not.toHaveBeenCalled()
    expect(portStat).not.toHaveBeenCalled()
    expect(resolvePath).not.toHaveBeenCalled()
  })

  it('WPR-10 grep：过滤 .git 与越界命中且不泄物理路径；单文件 target 透传；不存在路径直接空结果', async () => {
    h.localExec.grep.mockResolvedValue({
      matches: [
        { file: '.git/config', line: 1, text: 'needle git' },
        { file: '.gitignore', line: 1, text: 'needle ignore' },
        { file: 'src/a.ts', line: 2, text: 'needle here' },
        { file: '../outside.txt', line: 1, text: 'needle out' }
      ],
      truncated: false
    })

    const rootGrep = await gw.grep(mustParse('shuvix://widget/alpha-tool'), {
      pattern: 'needle',
      limit: 20
    })
    expect(rootGrep).toEqual({
      matches: [
        { uri: 'shuvix://widget/alpha-tool/.gitignore', line: 1, text: 'needle ignore' },
        { uri: 'shuvix://widget/alpha-tool/src/a.ts', line: 2, text: 'needle here' }
      ],
      truncated: false
    })
    expect(JSON.stringify(rootGrep)).not.toContain(h.configRoot)

    h.localExec.grep.mockClear()
    h.localExec.grep.mockResolvedValueOnce({
      matches: [{ file: 'a.ts', line: 2, text: 'needle here' }],
      truncated: false
    })
    await gw.grep(mustParse('shuvix://widget/alpha-tool/src/a.ts'), {
      pattern: 'needle',
      limit: 20
    })
    expect(h.localExec.grep).toHaveBeenCalledTimes(1)
    expect(h.localExec.grep.mock.calls[0][0].target).toBe('a.ts')

    h.localExec.grep.mockClear()
    const nope = await gw.grep(mustParse('shuvix://widget/alpha-tool/nope'), {
      pattern: 'needle',
      limit: 20
    })
    expect(nope).toEqual({ matches: [], truncated: false })
    expect(h.localExec.grep).not.toHaveBeenCalled()
  })

  it('WPR-11 双容器路由：走本机 localExec 与 isRemote:false，不走 defaultExecClient / remoteExec / getWidgetsDir', async () => {
    const defaultBefore = h.getDefaultExecClient.mock.calls.length
    const widgetsDirBefore = h.getWidgetsDir.mock.calls.length
    h.getLocalExecClient.mockClear()

    const grepRes = await gw.grep(mustParse('shuvix://widget/alpha-tool'), {
      pattern: 'first',
      limit: 10
    })
    expect(grepRes.matches.length).toBeGreaterThanOrEqual(0)
    expect(h.getLocalExecClient).toHaveBeenCalled()
    const lastRgInput = h.rgSearch.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastRgInput.client).toBe(h.localExec)
    expect(lastRgInput.isRemote).toBe(false)
    expect(h.localExec.grep.mock.calls.at(-1)?.[0].cwd).toBe(
      join(h.configRoot, 'widgets', 'alpha-tool')
    )

    await gw.stat(mustParse('shuvix://widget/alpha-tool/src/a.ts'))
    await gw.readBytes(mustParse('shuvix://widget/alpha-tool/src/a.ts'))
    await gw.list(mustParse('shuvix://widget/alpha-tool'))

    expect(h.getDefaultExecClient.mock.calls.length - defaultBefore).toBe(0)
    expect(h.getWidgetsDir.mock.calls.length - widgetsDirBefore).toBe(0)
    for (const fn of Object.values(h.remoteExec)) {
      expect(fn).not.toHaveBeenCalled()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'WPR-12 真实符号链接指向外部目录逃逸：读写删移与遍历全部拒绝且不触碰外部文件、链接本身保留',
    async () => {
      const victimDir = join(DATA_ROOT(), 'external-victim')
      mkdirSync(join(victimDir, 'nested'), { recursive: true })
      writeFileSync(join(victimDir, 'secret.txt'), 'EXTERNAL_SECRET')
      writeFileSync(join(victimDir, 'nested', 'secret2.txt'), 'EXTERNAL_SECRET_2')
      symlinkSync(join(victimDir, 'secret.txt'), join(ALPHA_DIR(), 'link-file'))
      symlinkSync(victimDir, join(ALPHA_DIR(), 'link-dir'))

      const safeRejects = (err: unknown): boolean =>
        isResourceError(err) &&
        !err.message.includes(victimDir) &&
        !err.message.includes(h.configRoot)
      const anyRejects = (err: unknown): boolean => isResourceError(err) || err instanceof Error

      for (const rel of ['link-file', 'link-dir/secret.txt']) {
        const p = mustParse(`shuvix://widget/alpha-tool/${rel}`)
        await expect(gw.readBytes(p)).rejects.toSatisfy(safeRejects)
        await expect(collect(gw.readTextLines(p))).rejects.toSatisfy(safeRejects)
      }

      for (const rel of ['link-file', 'link-dir', 'link-dir/secret.txt']) {
        await expect(gw.stat(mustParse(`shuvix://widget/alpha-tool/${rel}`))).rejects.toSatisfy(
          anyRejects
        )
      }
      await expect(gw.list(mustParse('shuvix://widget/alpha-tool/link-dir'))).rejects.toSatisfy(
        anyRejects
      )

      await expect(
        gw.write(mustParse('shuvix://widget/alpha-tool/link-file'), 'HACK')
      ).rejects.toSatisfy(anyRejects)
      await expect(
        gw.write(mustParse('shuvix://widget/alpha-tool/link-dir/nested/new-file.txt'), 'HACK')
      ).rejects.toSatisfy(anyRejects)

      await expect(
        gw.move(
          mustParse('shuvix://widget/alpha-tool/link-dir/secret.txt'),
          mustParse('shuvix://widget/alpha-tool/src/stolen.txt')
        )
      ).rejects.toSatisfy(anyRejects)
      await expect(
        gw.move(
          mustParse('shuvix://widget/alpha-tool/src/a.ts'),
          mustParse('shuvix://widget/alpha-tool/link-dir/escaped.ts')
        )
      ).rejects.toSatisfy(anyRejects)

      for (const rel of ['link-file', 'link-dir/secret.txt', 'link-dir']) {
        await expect(gw.delete(mustParse(`shuvix://widget/alpha-tool/${rel}`))).rejects.toSatisfy(
          anyRejects
        )
      }

      expect(readFileSync(join(victimDir, 'secret.txt'), 'utf8')).toBe('EXTERNAL_SECRET')
      expect(readFileSync(join(victimDir, 'nested', 'secret2.txt'), 'utf8')).toBe(
        'EXTERNAL_SECRET_2'
      )
      expect(readdirSync(victimDir).sort()).toEqual(['nested', 'secret.txt'])
      expect(readdirSync(join(victimDir, 'nested'))).toEqual(['secret2.txt'])
      expect(existsSync(join(ALPHA_DIR(), 'src', 'stolen.txt'))).toBe(false)
      expect(lstatSync(join(ALPHA_DIR(), 'link-file')).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(ALPHA_DIR(), 'link-dir')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(ALPHA_DIR(), 'src', 'a.ts'), 'utf8')).toBe('first\r\nsecond\r\n')
    }
  )

  it.skipIf(process.platform === 'win32')(
    'WPR-13 指向组件内部 real.txt 的 symlink alias.txt：write/delete/move 进出均拒 INVALID_URI',
    async () => {
      writeFileSync(join(ALPHA_DIR(), 'real.txt'), 'REAL_CONTENT')
      symlinkSync(join(ALPHA_DIR(), 'real.txt'), join(ALPHA_DIR(), 'alias.txt'))
      const aliasP = mustParse('shuvix://widget/alpha-tool/alias.txt')

      await expect(gw.write(aliasP, 'hack')).rejects.toSatisfy(isCode('INVALID_URI'))
      await expect(gw.delete(aliasP)).rejects.toSatisfy(isCode('INVALID_URI'))
      await expect(
        gw.move(aliasP, mustParse('shuvix://widget/alpha-tool/b.txt'))
      ).rejects.toSatisfy(isCode('INVALID_URI'))
      await expect(
        gw.move(mustParse('shuvix://widget/alpha-tool/src/a.ts'), aliasP)
      ).rejects.toSatisfy(isCode('INVALID_URI'))

      expect(readFileSync(join(ALPHA_DIR(), 'real.txt'), 'utf8')).toBe('REAL_CONTENT')
      expect(existsSync(join(ALPHA_DIR(), 'b.txt'))).toBe(false)
      expect(lstatSync(join(ALPHA_DIR(), 'alias.txt')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(ALPHA_DIR(), 'src', 'a.ts'), 'utf8')).toBe('first\r\nsecond\r\n')
    }
  )

  it('WPR-14 Registry 错误脱敏：ENOENT → NOT_FOUND、ENOTDIR → NOT_DIRECTORY，message 只含逻辑 URI', async () => {
    const missingP = mustParse('shuvix://widget/alpha-tool/missing.txt')
    await expect(gw.readBytes(missingP)).rejects.toSatisfy((err: unknown) => {
      return (
        isResourceError(err) &&
        err.code === 'NOT_FOUND' &&
        err.message.includes('shuvix://widget/alpha-tool/missing.txt')
      )
    })

    const enotdirP = mustParse('shuvix://widget/alpha-tool/plain.txt/child.txt')
    for (const work of [gw.readBytes(enotdirP), collect(gw.readTextLines(enotdirP))]) {
      await expect(work).rejects.toSatisfy((err: unknown) => {
        return (
          isResourceError(err) &&
          err.code === 'NOT_DIRECTORY' &&
          err.message.includes('shuvix://widget/alpha-tool/plain.txt/child.txt') &&
          !err.message.includes(h.configRoot)
        )
      })
    }
  })

  it('WPR-D1 嵌套 sub/.git/config 与 sub/.git：describe/stat 为 null，读写列均拒绝且文件字节不变', async () => {
    const nestedGitDir = mustParse('shuvix://widget/alpha-tool/sub/.git')
    const nestedGitConfig = mustParse('shuvix://widget/alpha-tool/sub/.git/config')
    const abs = join(ALPHA_DIR(), 'sub', '.git', 'config')
    const before = readFileSync(abs)

    expect(await gw.describe(nestedGitConfig)).toBeNull()
    expect(await gw.stat(nestedGitConfig)).toBeNull()
    await expect(gw.readBytes(nestedGitConfig)).rejects.toSatisfy(isCode('NOT_FOUND'))
    await expect(gw.write(nestedGitConfig, 'HACK')).rejects.toSatisfy((err: unknown) =>
      isResourceError(err)
    )
    await expect(gw.list(nestedGitDir)).rejects.toSatisfy(isCode('NOT_FOUND'))
    expect(readFileSync(abs).equals(before)).toBe(true)
  })

  it('WPR-D2 同 target 跨 kind（widget → knowledge）move 拒绝 ResourceError，源文件未移动', async () => {
    const from = mustParse('shuvix://widget/alpha-tool/src/a.ts')
    const to = mustParse('shuvix://knowledge/alpha-tool/moved.ts')
    expect(from.target).toBe('alpha-tool')
    expect(to.target).toBe('alpha-tool')

    await expect(gw.move(from, to)).rejects.toSatisfy((err: unknown) => isResourceError(err))
    expect(existsSync(join(ALPHA_DIR(), 'src', 'a.ts'))).toBe(true)
    expect(readFileSync(join(ALPHA_DIR(), 'src', 'a.ts'), 'utf8')).toBe('first\r\nsecond\r\n')
  })
})
