import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import { isResourceError, type ResourceGateway } from '@shuvix/agent-runtime'

const h = vi.hoisted(() => ({
  root: '',
  skillsRoot: '',
  outsideDir: '',
  localExec: { grep: vi.fn() }
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => h.root,
    getAppPath: () => h.root,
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
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../../utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths')>()
  return {
    ...actual,
    getBuiltinSkillsDir: () => h.skillsRoot,
    getDefaultAgentsDir: () => join(h.root, 'registry', 'agents'),
    getBuiltinAgentsDir: () => join(h.root, 'registry', 'builtin-agents'),
    getDefaultBotsDir: () => join(h.root, 'registry', 'bots'),
    getDefaultDailyDir: () => join(h.root, 'registry', 'daily'),
    getDefaultTrackingDir: () => join(h.root, 'registry', 'tracking'),
    getDefaultPoliciesDir: () => join(h.root, 'registry', 'policies'),
    getBuiltinPoliciesDir: () => join(h.root, 'registry', 'builtin-policies'),
    getDefaultHooksDir: () => join(h.root, 'registry', 'hooks'),
    getBuiltinHooksDir: () => join(h.root, 'registry', 'builtin-hooks')
  }
})
vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: async () => h.localExec
}))
vi.mock('../../utils/toolUtils/ripgrep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/toolUtils/ripgrep')>()
  return { ...actual, rgSearch: actual.rgSearch }
})
vi.mock('../botService', () => ({
  botService: {
    get: () => undefined,
    forSession: () => undefined,
    listAll: () => []
  }
}))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: vi.fn(),
  isExternalDefaultExecd: () => false
}))

import { getDesktopResourceGateway } from '../resourceWiring'

const gw: ResourceGateway = getDesktopResourceGateway('s-skill')

const mustParse = (raw: string): ParsedResourceUri => {
  const parsed = parseResourceUri(raw)
  if (!parsed) throw new Error(`Invalid URI in test: ${raw}`)
  return parsed
}

const tempRoots: string[] = []

beforeEach(() => {
  h.root = mkdtempSync(join(tmpdir(), 'shuvix-skill-res-'))
  h.skillsRoot = join(h.root, 'skills')
  h.outsideDir = join(h.root, 'outside')
  tempRoots.push(h.root)

  mkdirSync(join(h.skillsRoot, 'drawing', 'references'), { recursive: true })
  mkdirSync(join(h.skillsRoot, 'drawing', 'empty-dir'), { recursive: true })
  mkdirSync(join(h.skillsRoot, 'widget'), { recursive: true })
  writeFileSync(join(h.skillsRoot, 'drawing', 'SKILL.md'), '# Drawing\nneedle-token\n', 'utf8')
  writeFileSync(
    join(h.skillsRoot, 'drawing', 'references', 'a.md'),
    'reference with needle-token\n',
    'utf8'
  )
  writeFileSync(join(h.skillsRoot, 'widget', 'SKILL.md'), '# Widget\n', 'utf8')
  writeFileSync(join(h.skillsRoot, 'README.txt'), 'root plain file\n', 'utf8')

  mkdirSync(h.outsideDir, { recursive: true })
  writeFileSync(join(h.outsideDir, 'secret.txt'), 'OUTSIDE-SECRET', 'utf8')
  if (process.platform !== 'win32') {
    symlinkSync(h.outsideDir, join(h.skillsRoot, 'drawing', 'escape-link'))
  }

  h.localExec.grep.mockReset()
})

afterEach(() => {
  for (const d of tempRoots.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Builtin Skill ResourceProvider（只读内置技能）', () => {
  it('SK-1 describe 根与技能内路径均给出只读内置技能事实', async () => {
    const root = await gw.describe(mustParse('shuvix://skill'))
    expect(root).toMatchObject({
      uri: 'shuvix://skill',
      target: '',
      readonly: true,
      enabled: true,
      owned: false,
      kind: 'skill'
    })
    for (const raw of [
      'shuvix://skill/drawing',
      'shuvix://skill/drawing/references/a.md',
      'shuvix://skill/drawing/references'
    ]) {
      const facts = await gw.describe(mustParse(raw))
      expect(facts).not.toBeNull()
      expect(facts).toMatchObject({
        kind: 'skill',
        readonly: true,
        enabled: true,
        owned: false
      })
    }
  })

  it('SK-2 不存在的技能或子文件 describe / stat 返回 null', async () => {
    expect(await gw.describe(mustParse('shuvix://skill/no-such-skill'))).toBeNull()
    expect(await gw.stat(mustParse('shuvix://skill/no-such-skill'))).toBeNull()
    expect(await gw.stat(mustParse('shuvix://skill/drawing/no-such.md'))).toBeNull()
  })

  it('SK-3 list 根只列技能目录；列子目录；不存在目录抛 NOT_FOUND', async () => {
    const rootEntries = await gw.list(mustParse('shuvix://skill'))
    const names = rootEntries.map((e) => e.name)
    expect(names).toContain('drawing')
    expect(names).toContain('widget')
    expect(names).not.toContain('README.txt')
    expect(rootEntries.every((e) => e.isDirectory)).toBe(true)

    const drawingEntries = await gw.list(mustParse('shuvix://skill/drawing'))
    expect(drawingEntries).toContainEqual({ name: 'SKILL.md', isDirectory: false })
    expect(drawingEntries).toContainEqual({ name: 'references', isDirectory: true })

    for (const raw of ['shuvix://skill/no-such-skill', 'shuvix://skill/drawing/no-such-dir']) {
      await expect(gw.list(mustParse(raw))).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && err.code === 'NOT_FOUND'
      )
    }
  })

  it('SK-4 grep 命中映射回资源 URI、越界命中被过滤且不泄露物理根路径', async () => {
    h.localExec.grep.mockResolvedValueOnce({
      matches: [
        { file: 'references/a.md', line: 1, text: 'needle-token' },
        { file: '../outside.txt', line: 1, text: 'needle' }
      ],
      truncated: false
    })
    const sub = await gw.grep(mustParse('shuvix://skill/drawing'), {
      pattern: 'needle-token',
      limit: 20
    })
    expect(sub.matches.map((m) => m.uri)).toEqual(['shuvix://skill/drawing/references/a.md'])
    expect(JSON.stringify(sub)).not.toContain(h.skillsRoot)

    h.localExec.grep.mockResolvedValueOnce({
      matches: [{ file: 'drawing/SKILL.md', line: 2, text: 'needle-token' }],
      truncated: false
    })
    const root = await gw.grep(mustParse('shuvix://skill'), {
      pattern: 'needle-token',
      limit: 20
    })
    expect(root.matches.map((m) => m.uri)).toEqual(['shuvix://skill/drawing/SKILL.md'])
    expect(JSON.stringify(root)).not.toContain(h.skillsRoot)
  })

  it('SK-5 write / move / delete 均抛 READ_ONLY 且磁盘文件不变', async () => {
    const before = readFileSync(join(h.skillsRoot, 'drawing', 'SKILL.md'), 'utf8')
    const a = mustParse('shuvix://skill/drawing/SKILL.md')
    const b = mustParse('shuvix://skill/drawing/other.md')

    await expect(gw.write(a, 'changed')).rejects.toMatchObject({ code: 'READ_ONLY' })
    await expect(gw.move(a, b)).rejects.toMatchObject({ code: 'READ_ONLY' })
    await expect(gw.delete(a)).rejects.toMatchObject({ code: 'READ_ONLY' })

    for (const err of await Promise.all([
      gw.write(a, 'x').catch((e: unknown) => e),
      gw.move(a, b).catch((e: unknown) => e),
      gw.delete(a).catch((e: unknown) => e)
    ])) {
      expect(isResourceError(err)).toBe(true)
      expect((err as { code: string }).code).toBe('READ_ONLY')
    }
    expect(readFileSync(join(h.skillsRoot, 'drawing', 'SKILL.md'), 'utf8')).toBe(before)
  })

  it('SK-6 resolveLocalPath 返回真实物理路径但 write 仍 READ_ONLY', async () => {
    const u = mustParse('shuvix://skill/drawing/references/a.md')
    const abs = await gw.resolveLocalPath!(u)
    expect(abs).toBe(join(h.skillsRoot, 'drawing', 'references', 'a.md'))
    expect(existsSync(abs!)).toBe(true)
    await expect(gw.write(u, 'nope')).rejects.toMatchObject({ code: 'READ_ONLY' })
  })

  it.skipIf(process.platform === 'win32')(
    'SK-7 符号链接逃逸与 ../ relPath 均被拒绝且不泄露外部路径或文件内容',
    async () => {
      const escapeFile = mustParse('shuvix://skill/drawing/escape-link/secret.txt')
      const errors: unknown[] = []
      for (const op of [
        () => gw.stat(escapeFile),
        () => gw.readBytes(escapeFile),
        () => gw.list(mustParse('shuvix://skill/drawing/escape-link'))
      ]) {
        await op().then(
          () => {
            throw new Error('expected operation to reject')
          },
          (err: unknown) => {
            errors.push(err)
          }
        )
      }
      expect(await gw.resolveLocalPath!(escapeFile)).toBeNull()

      // skillRootAbs 的 safeSubPath 以 skills 根为界：`../../outside` 越出 skills 根必抛 INVALID_URI；
      // 单层 `../outside` 落到 skills 根下的兄弟名（不存在时 stat 为 null、readBytes ENOENT 包装拒绝），同样不泄路径
      const traversal: ParsedResourceUri = {
        uri: 'shuvix://skill/drawing',
        kind: 'skill',
        target: 'drawing',
        relPath: '../../outside'
      }
      for (const op of [() => gw.stat(traversal), () => gw.readBytes(traversal)]) {
        await op().then(
          () => {
            throw new Error('expected traversal to reject')
          },
          (err: unknown) => {
            errors.push(err)
          }
        )
      }
      expect(await gw.stat({ ...traversal, relPath: '../outside' })).toBeNull()
      await gw.readBytes({ ...traversal, relPath: '../outside' }).then(
        () => {
          throw new Error('expected sibling traversal readBytes to reject')
        },
        (err: unknown) => {
          errors.push(err)
        }
      )

      expect(errors.length).toBe(6)
      for (const err of errors) {
        expect(isResourceError(err)).toBe(true)
        const msg = (err as Error).message
        expect(msg).not.toContain(h.skillsRoot)
        expect(msg).not.toContain(h.outsideDir)
        expect(msg).not.toContain('OUTSIDE-SECRET')
      }
    }
  )

  it('SK-8 gw.parse 拒绝隐藏目录、含冒号 target 与连续斜杠', () => {
    for (const raw of [
      'shuvix://skill/.hidden/a.md',
      'shuvix://skill/builtin:drawing/SKILL.md',
      'shuvix://skill/builtin%3Adrawing/SKILL.md',
      'shuvix://skill/drawing//a.md'
    ]) {
      expect(gw.parse(raw)).toBeNull()
    }
  })
})
