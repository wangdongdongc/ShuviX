import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ResourceGateway } from '@shuvix/agent-runtime'

const h = vi.hoisted(() => ({
  kbRoot: '',
  resolveBase: vi.fn(),
  listBases: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => h.kbRoot,
    getAppPath: () => h.kbRoot,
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
    getBuiltinSkillsDir: () => join(h.kbRoot, 'builtin-skills'),
    getDefaultAgentsDir: () => join(h.kbRoot, 'agents'),
    getBuiltinAgentsDir: () => join(h.kbRoot, 'builtin-agents'),
    getDefaultBotsDir: () => join(h.kbRoot, 'bots'),
    getDefaultDailyDir: () => join(h.kbRoot, 'daily'),
    getDefaultTrackingDir: () => join(h.kbRoot, 'tracking'),
    getDefaultPoliciesDir: () => join(h.kbRoot, 'policies'),
    getBuiltinPoliciesDir: () => join(h.kbRoot, 'builtin-policies'),
    getDefaultHooksDir: () => join(h.kbRoot, 'hooks'),
    getBuiltinHooksDir: () => join(h.kbRoot, 'builtin-hooks')
  }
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

vi.mock('../knowledge', () => ({
  resolveBase: h.resolveBase,
  listBases: h.listBases,
  projectBundleId: (id: string) => `projects/${id}`,
  botBundleId: (key: string) => `bots/${key}`,
  userBundleId: (name: string) => `user/${name}`,
  bundleDir: (bundle: string) => join(h.kbRoot, bundle),
  isValidLibraryName: (name: string) =>
    !!name && !/[/\\]/.test(name) && !name.startsWith('.') && name !== '..',
  notifyKnowledgeFileChanged: vi.fn()
}))

import { getDesktopResourceGateway } from '../resourceWiring'

const gw: ResourceGateway = getDesktopResourceGateway('s-knowledge-alias')

const mustParse = (raw: string): ParsedResourceUri => {
  const parsed = parseResourceUri(raw)
  if (!parsed) throw new Error(`Invalid URI in test: ${raw}`)
  return parsed
}

const makeBundleDir = (rel: string): string => {
  const dir = join(h.kbRoot, rel)
  mkdirSync(dir, { recursive: true })
  return dir
}

const tempRoots: string[] = []

beforeEach(() => {
  h.kbRoot = mkdtempSync(join(tmpdir(), 'shuvix-kb-alias-'))
  tempRoots.push(h.kbRoot)
  h.resolveBase.mockReset().mockResolvedValue({ error: 'not enabled' })
  h.listBases.mockReset().mockResolvedValue([
    { base: 'notes', label: 'notes', dir: join(h.kbRoot, 'user/notes') },
    { base: 'project', label: 'project', dir: join(h.kbRoot, 'project') },
    { base: 'shuvix', label: 'shuvix', dir: join(h.kbRoot, 'builtin/shuvix') }
  ])
})

afterEach(() => {
  for (const d of tempRoots.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Knowledge Provider 库别名解析与 enabled 事实', () => {
  it('KA-1 已启用的用户库别名 resolveBase 命中且 listBases 包含 → enabled:true, owned:false, readonly:false', async () => {
    const dir = makeBundleDir('user/notes')
    h.resolveBase.mockResolvedValue({ bundle: 'user/notes', dir, label: 'notes' })

    const facts = await gw.describe(mustParse('shuvix://knowledge/notes/a.md'))
    expect(facts).not.toBeNull()
    expect(facts).toMatchObject({
      kind: 'knowledge',
      target: 'notes',
      enabled: true,
      owned: false,
      readonly: false
    })
  })

  it('KA-2 跨项目 project:p-other 别名未勾选但 bundle 目录存在 → enabled:false, readonly:false', async () => {
    makeBundleDir('projects/p-other')
    const facts = await gw.describe(mustParse('shuvix://knowledge/project:p-other/sub/a.md'))
    expect(facts).not.toBeNull()
    expect(facts).toMatchObject({ enabled: false, readonly: false, owned: false })
  })

  it('KA-3 bot:bk1 别名未勾选但 bundle 目录存在 → enabled:false', async () => {
    makeBundleDir('bots/bk1')
    const facts = await gw.describe(mustParse('shuvix://knowledge/bot:bk1/a.md'))
    expect(facts).not.toBeNull()
    expect(facts).toMatchObject({ enabled: false, owned: false })
  })

  it('KA-4 未勾选用户库 team-lib 目录存在且 resolveBase error → enabled:false', async () => {
    makeBundleDir('user/team-lib')
    const facts = await gw.describe(mustParse('shuvix://knowledge/team-lib/a.md'))
    expect(facts).not.toBeNull()
    expect(facts).toMatchObject({ enabled: false, owned: false, readonly: false })
  })

  it('KA-5 不可解析 target 时 describe 仍返回 enabled:false 非空事实而 stat 返回 null', async () => {
    makeBundleDir('user/.hidden')
    makeBundleDir('user/project')
    makeBundleDir('user/bot')

    for (const target of [
      'project:p-missing',
      'project:',
      'bot:',
      'no-such-user-lib',
      'project',
      'bot',
      '.hidden'
    ]) {
      const u = mustParse(`shuvix://knowledge/${target}/a.md`)
      const facts = await gw.describe(u)
      expect(facts, target).not.toBeNull()
      expect(facts).toMatchObject({ enabled: false, owned: false })
      expect(await gw.stat(u), target).toBeNull()
    }
  })

  it('KA-6 内置 shuvix 库 resolveBase readonly:true 且 listBases 含 shuvix → readonly:true, enabled:true', async () => {
    const dir = makeBundleDir('builtin/shuvix/en')
    h.resolveBase.mockResolvedValue({
      bundle: 'builtin/shuvix',
      dir,
      label: 'ShuviX manual',
      readonly: true
    })

    const facts = await gw.describe(mustParse('shuvix://knowledge/shuvix/guide.md'))
    expect(facts).not.toBeNull()
    expect(facts).toMatchObject({ readonly: true, enabled: true, kind: 'knowledge' })
  })
})
