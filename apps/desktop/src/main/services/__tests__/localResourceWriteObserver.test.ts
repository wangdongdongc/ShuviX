import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ResourceGateway } from '@shuvix/agent-runtime'

const h = vi.hoisted(() => ({
  root: '',
  botByName: {} as Record<string, { basePath: string } | undefined>,
  noteWriting: vi.fn(),
  noteWritten: vi.fn(),
  policyInvalidate: vi.fn(),
  publish: vi.fn()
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
  default: { language: 'en', t: (k: string) => k }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../../utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths')>()
  return {
    ...actual,
    getBuiltinSkillsDir: () => join(h.root, 'builtin-skills'),
    getDefaultAgentsDir: () => join(h.root, 'agents'),
    getBuiltinAgentsDir: () => join(h.root, 'builtin-agents'),
    getDefaultBotsDir: () => join(h.root, 'bots'),
    getDefaultDailyDir: () => join(h.root, 'daily'),
    getDefaultTrackingDir: () => join(h.root, 'tracking'),
    getDefaultPoliciesDir: () => join(h.root, 'policies'),
    getBuiltinPoliciesDir: () => join(h.root, 'builtin-policies'),
    getDefaultHooksDir: () => join(h.root, 'hooks'),
    getBuiltinHooksDir: () => join(h.root, 'builtin-hooks')
  }
})
vi.mock('../botService', () => ({
  botService: {
    get: vi.fn((n: string) => h.botByName[n]),
    forSession: () => undefined,
    listAll: () => [],
    noteWriting: h.noteWriting,
    noteWritten: h.noteWritten
  }
}))
vi.mock('../policyService', () => ({
  policyService: {
    invalidate: h.policyInvalidate,
    isDisabled: () => false,
    getUserPolicies: () => []
  }
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: { publish: h.publish, subscribe: () => () => {} }
}))
vi.mock('../projectService', () => ({
  projectService: { ensureProject: vi.fn() }
}))
vi.mock('../sessionRecords', () => ({
  sessionRecords: {}
}))
vi.mock('../sessionService', () => ({
  sessionService: {}
}))
vi.mock('../policyCheckHint', () => ({ policyCheckHint: () => null }))
vi.mock('../botAccessHint', () => ({ policyBotAccessHint: () => null }))
vi.mock('../botScheduleHint', () => ({ botScheduleHint: () => null }))
vi.mock('../../utils/toolUtils/ripgrep', () => ({ rgSearch: vi.fn() }))
vi.mock('../../utils/execd/localExecDriver', () => ({ getLocalExecClient: vi.fn() }))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: vi.fn(),
  isExternalDefaultExecd: () => false
}))

import { getDesktopResourceGateway, setResourceWriteObserver } from '../resourceWiring'
import type { ResourceWriteObserver } from '../resourceWiring'
import { localWriteFile } from '../resources/localFsAdapter'
import { observeRegistryWrite } from '../registryNotes'

const gw: ResourceGateway = getDesktopResourceGateway('s-observer')

const mustParse = (raw: string): ParsedResourceUri => {
  const parsed = parseResourceUri(raw)
  if (!parsed) throw new Error(`Invalid URI in test: ${raw}`)
  return parsed
}

const noTmpLeft = (dir: string): boolean => readdirSync(dir).every((name) => !name.endsWith('.tmp'))

const tempRoots: string[] = []
const dirFor = (sub: string): string => join(h.root, sub)

beforeEach(() => {
  h.root = mkdtempSync(join(tmpdir(), 'shuvix-wobs-'))
  tempRoots.push(h.root)
  h.botByName = {}
  h.noteWriting.mockClear()
  h.noteWritten.mockClear()
  h.policyInvalidate.mockClear()
  h.publish.mockClear()
  setResourceWriteObserver(null)
  vi.useFakeTimers()
})

afterEach(() => {
  setResourceWriteObserver(null)
  vi.clearAllTimers()
  vi.useRealTimers()
  for (const d of tempRoots.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('localWriteFile 原子写入', () => {
  it('LW-1 新建父目录、返回非空 version、内容正确且无 tmp 残留', async () => {
    const target = join(h.root, 'a', 'b', 'new.md')
    const version = await localWriteFile(target, 'hello-new')
    expect(version).toBeTruthy()
    expect(readFileSync(target, 'utf8')).toBe('hello-new')
    expect(noTmpLeft(join(h.root, 'a', 'b'))).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('LW-2 覆盖保留 0o640 mode 且无 tmp 残留', async () => {
    const dir = join(h.root, 'modes')
    mkdirSync(dir, { recursive: true })
    const target = join(dir, 'keep.md')
    writeFileSync(target, 'old', 'utf8')
    chmodSync(target, 0o640)

    await localWriteFile(target, 'new-content')
    expect(statSync(target).mode & 0o777).toBe(0o640)
    expect(readFileSync(target, 'utf8')).toBe('new-content')
    expect(noTmpLeft(dir)).toBe(true)
  })

  it('LW-3 目标是目录时拒绝、清理 tmp 且原目录子文件仍在', async () => {
    const dir = join(h.root, 'parent')
    const targetDir = join(dir, 'occupied.md')
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, 'child.txt'), 'keep', 'utf8')

    await expect(localWriteFile(targetDir, 'overwrite')).rejects.toThrow()
    expect(noTmpLeft(dir)).toBe(true)
    expect(readFileSync(join(targetDir, 'child.txt'), 'utf8')).toBe('keep')
  })

  it('LW-4 同路径并发 5 个 5000 字节写入全成功且最终内容为其中一份完整字符串', async () => {
    const dir = join(h.root, 'concurrent')
    const target = join(dir, 'race.txt')
    const chars = ['a', 'b', 'c', 'd', 'e']
    const payloads = chars.map((c) => c.repeat(5000))

    const versions = await Promise.all(payloads.map((p) => localWriteFile(target, p)))
    expect(versions).toHaveLength(5)
    for (const v of versions) expect(v).toBeTruthy()
    expect(payloads).toContain(readFileSync(target, 'utf8'))
    expect(noTmpLeft(dir)).toBe(true)
  })
})

describe('ResourceGateway 写观察器钩子', () => {
  it('WO-1 默认与 setResourceWriteObserver(null) 透传写入，spy 注入与移除生效', async () => {
    const uri = mustParse('shuvix://agent/w1')
    const abs = join(dirFor('agents'), 'w1.md')

    await gw.write(uri, 'first')
    expect(readFileSync(abs, 'utf8')).toBe('first')

    const spyPaths: string[] = []
    const observer: ResourceWriteObserver = async (p, write) => {
      spyPaths.push(p)
      return write()
    }
    setResourceWriteObserver(observer)
    await gw.write(uri, 'second')
    expect(spyPaths).toEqual([abs])
    expect(readFileSync(abs, 'utf8')).toBe('second')

    setResourceWriteObserver(null)
    await gw.write(uri, 'third')
    expect(spyPaths).toEqual([abs])
    expect(readFileSync(abs, 'utf8')).toBe('third')
  })

  it('WO-2 bot/agent/policy/hook 写入在 observer 回调内执行（before OLD、after 新内容）', async () => {
    const cases = [
      { kind: 'bot', dir: 'bots', target: 'b-wo', marker: 'NEW-BOT-BODY' },
      { kind: 'agent', dir: 'agents', target: 'a-wo', marker: 'NEW-AGENT-BODY' },
      { kind: 'policy', dir: 'policies', target: 'p-wo', marker: 'NEW-POLICY-BODY' },
      { kind: 'hook', dir: 'hooks', target: 'h-wo', marker: 'NEW-HOOK-BODY' }
    ] as const

    for (const c of cases) {
      const dir = dirFor(c.dir)
      mkdirSync(dir, { recursive: true })
      const abs = join(dir, `${c.target}.md`)
      writeFileSync(abs, 'OLD', 'utf8')

      const seen: Array<{ abs: string; before: string | null; after: string | null }> = []
      setResourceWriteObserver(async (p, write) => {
        const before = existsSync(p) ? readFileSync(p, 'utf8') : null
        const out = await write()
        const after = existsSync(p) ? readFileSync(p, 'utf8') : null
        seen.push({ abs: p, before, after })
        return out
      })

      const content = `---\nshuvix: ${c.kind === 'bot' ? 'bot v2' : `${c.kind} v1`}\n---\n\n${c.marker}\n`
      const receipt = await gw.write(mustParse(`shuvix://${c.kind}/${c.target}`), content)

      expect(seen).toHaveLength(1)
      expect(seen[0].abs).toBe(abs)
      expect(seen[0].before).toBe('OLD')
      expect(seen[0].after).toBe(readFileSync(abs, 'utf8'))
      expect(seen[0].after).toContain(c.marker)
      expect(receipt.version).toBeTruthy()
    }
  })

  it('WO-3 observer 吞掉回调时 write 与 delete 均不落盘', async () => {
    const dir = dirFor('agents')
    mkdirSync(dir, { recursive: true })
    const abs = join(dir, 'keep.md')
    writeFileSync(abs, 'ORIGINAL', 'utf8')

    setResourceWriteObserver(async <T>(_p: string, _write: () => Promise<T>): Promise<T> => {
      return { version: 'fake-version' } as unknown as T
    })

    await gw.write(mustParse('shuvix://agent/keep'), 'CHANGED')
    expect(readFileSync(abs, 'utf8')).toBe('ORIGINAL')

    await gw.delete(mustParse('shuvix://agent/keep'))
    expect(existsSync(abs)).toBe(true)
  })

  it('WO-4 六种 delete 均在 observer 回调内执行；内置只读 delete 抛 READ_ONLY 且不调 observer', async () => {
    const cases = [
      { uri: 'shuvix://bot/d-bot', dir: 'bots', file: 'd-bot.md' },
      { uri: 'shuvix://agent/d-agent', dir: 'agents', file: 'd-agent.md' },
      { uri: 'shuvix://policy/d-pol', dir: 'policies', file: 'd-pol.md' },
      { uri: 'shuvix://hook/d-hook', dir: 'hooks', file: 'd-hook.md' },
      { uri: 'shuvix://daily/2026-01-01.md', dir: 'daily', file: '2026-01-01.md' },
      { uri: 'shuvix://tracking/weight.md', dir: 'tracking', file: 'weight.md' }
    ]

    for (const c of cases) {
      const dir = dirFor(c.dir)
      mkdirSync(dir, { recursive: true })
      const abs = join(dir, c.file)
      writeFileSync(abs, 'to-be-deleted', 'utf8')

      const states: boolean[] = []
      const spyPaths: string[] = []
      const observer: ResourceWriteObserver = async (p, write) => {
        expect(p).toBe(abs)
        spyPaths.push(p)
        states.push(existsSync(p))
        const out = await write()
        states.push(existsSync(p))
        return out
      }
      setResourceWriteObserver(observer)

      await gw.delete(mustParse(c.uri))
      expect(spyPaths).toEqual([abs])
      expect(states).toEqual([true, false])
      expect(existsSync(abs)).toBe(false)
    }

    const builtinPaths: string[] = []
    const builtinObserver: ResourceWriteObserver = async (p, write) => {
      builtinPaths.push(p)
      return write()
    }
    setResourceWriteObserver(builtinObserver)
    await expect(gw.delete(mustParse('shuvix://agent/builtin:nonexistent'))).rejects.toMatchObject({
      code: 'READ_ONLY'
    })
    expect(builtinPaths).toEqual([])
  })

  it('WO-5 daily 与 tracking 的 move 包进 observer（首参源路径，回调内完成改名）', async () => {
    const cases = [
      { kind: 'daily', from: '2026-01-01.md', to: '2026-01-02.md' },
      { kind: 'tracking', from: 'weight-old.md', to: 'weight-new.md' }
    ]
    for (const c of cases) {
      const dir = dirFor(c.kind)
      mkdirSync(dir, { recursive: true })
      const fromAbs = join(dir, c.from)
      const toAbs = join(dir, c.to)
      writeFileSync(fromAbs, `content-${c.kind}`, 'utf8')

      const spyPaths: string[] = []
      const observer: ResourceWriteObserver = async (p, write) => {
        expect(p).toBe(fromAbs)
        spyPaths.push(p)
        expect(existsSync(fromAbs)).toBe(true)
        expect(existsSync(toAbs)).toBe(false)
        const out = await write()
        expect(existsSync(fromAbs)).toBe(false)
        expect(existsSync(toAbs)).toBe(true)
        return out
      }
      setResourceWriteObserver(observer)

      await gw.move(
        mustParse(`shuvix://${c.kind}/${c.from}`),
        mustParse(`shuvix://${c.kind}/${c.to}`)
      )
      expect(spyPaths).toEqual([fromAbs])
      expect(readFileSync(toAbs, 'utf8')).toBe(`content-${c.kind}`)
    }
  })

  it('WO-6 注入真实 observeRegistryWrite：policy invalidate 与 bot noteWriting/noteWritten 触发', async () => {
    setResourceWriteObserver(observeRegistryWrite)
    const polDir = dirFor('policies')
    mkdirSync(polDir, { recursive: true })
    const polReceipt = await gw.write(
      mustParse('shuvix://policy/real-pol'),
      '---\nshuvix: policy v1\n---\nreal policy body\n'
    )
    expect(polReceipt.version).toBeTruthy()
    expect(h.policyInvalidate).toHaveBeenCalled()
    expect(readFileSync(join(polDir, 'real-pol.md'), 'utf8')).toContain('real policy body')

    const botsDir = dirFor('bots')
    mkdirSync(botsDir, { recursive: true })
    writeFileSync(join(botsDir, 'b1.md'), 'OLD BOT', 'utf8')
    const botReceipt = await gw.write(
      mustParse('shuvix://bot/b1'),
      '---\nshuvix: bot v2\n---\nreal bot body\n'
    )
    expect(botReceipt.version).toBeTruthy()
    expect(h.noteWriting).toHaveBeenCalledWith(join(botsDir, 'b1.md'))
    expect(h.noteWritten).toHaveBeenCalled()
    expect(readFileSync(join(botsDir, 'b1.md'), 'utf8')).toContain('real bot body')
  })
})
