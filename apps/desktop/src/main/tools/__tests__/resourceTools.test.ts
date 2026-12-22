import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { parseResourceUri } from '@shuvix/chat-protocol/resourceUri'
import { isResourceError, type ResourceError } from '@shuvix/agent-runtime'
import {
  executeTool,
  failureText,
  resultText
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

// ─── 临时目录与可控 mock 状态 ─────────────────────────────────────────

const ROOT = mkdtempSync(join(tmpdir(), 'shuvix-res-tools-'))
const KB_DIR = join(ROOT, 'kb-team')
const KB_READONLY_DIR = join(ROOT, 'kb-readonly')
const ARTIFACTS_ROOT = join(ROOT, 'artifacts')
const LIB_FILE = join(ROOT, 'library', 'report.txt')

const SESSION_ID = 'sess-res-tools-1'
const OTHER_SESSION_ID = 'sess-res-tools-2'
const LIB_UUID = '11111111-2222-3333-4444-555555555555'

const mockEnforceResource = vi.fn(
  async (_mode: string, _obj: unknown, _opts: unknown): Promise<void> => {}
)
const mockResolveSessionExecEnv = vi.fn(async (..._args: unknown[]): Promise<never> => {
  throw new Error('resolveSessionExecEnv must not be called for shuvix:// URIs')
})

vi.mock('../../services/toolContext', () => ({
  resolveProjectConfig: () => ({
    workingDirectory: ROOT,
    referenceDirs: []
  }),
  assertReadAllowed: vi.fn(async () => {
    throw new Error('assertReadAllowed must not be called for shuvix:// URIs')
  }),
  getDesktopSecurityContext: () => ({
    enforceResource: mockEnforceResource
  }),
  TOOL_ABORTED: 'Aborted'
}))

vi.mock('../toolExecEnv', () => ({
  resolveSessionExecEnv: (...args: unknown[]) => mockResolveSessionExecEnv(...args)
}))

vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: () => {}
}))

vi.mock('../../i18n', () => ({
  t: (key: string) => key
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {}
  })
}))

vi.mock('../../utils/paths', () => ({
  getSessionArtifactsDir: (sid: string) => join(ARTIFACTS_ROOT, sid),
  isSafeSessionId: (sid: string) => /^[A-Za-z0-9_-]+$/.test(sid)
}))

vi.mock('../../services/knowledge', () => ({
  resolveBase: vi.fn(async (_sessionId: string, base: string) => {
    if (base === 'team') {
      return { name: 'team', label: 'Team KB', dir: KB_DIR, readonly: false }
    }
    if (base === 'shuvix') {
      return { name: 'shuvix', label: 'ShuviX Manual', dir: KB_READONLY_DIR, readonly: true }
    }
    return { error: `Unknown knowledge base: ${base}` }
  }),
  listSessionBases: vi.fn(async () => [
    { name: 'team', label: 'Team KB', dir: KB_DIR, readonly: false },
    { name: 'shuvix', label: 'ShuviX Manual', dir: KB_READONLY_DIR, readonly: true }
  ]),
  notifyKnowledgeFileChanged: vi.fn()
}))

vi.mock('../../services/fileLibrary', () => ({
  describeLibraryItem: vi.fn((itemId: string, sessionId: string) => {
    if (itemId !== LIB_UUID) return null
    return {
      itemId: LIB_UUID,
      name: 'report.txt',
      linked: sessionId === SESSION_ID
    }
  }),
  libraryFileOf: vi.fn((itemId: string) => {
    if (itemId !== LIB_UUID) return null
    return { path: LIB_FILE, name: 'report.txt' }
  })
}))

import { getDesktopResourceGateway } from '../../services/resourceWiring'
import { ListTool } from '../ls'
import { GrepTool } from '../grep'
import { GlobTool } from '../glob'
import { matchSimpleGlob } from '../resourceToolHelpers'
import type { ToolContext } from '../../services/toolContext'

const ctx: ToolContext = { sessionId: SESSION_ID }
let seq = 0
const nextId = (): string => `rt-${++seq}`

beforeAll(() => {
  mkdirSync(join(KB_DIR, 'guides'), { recursive: true })
  mkdirSync(KB_READONLY_DIR, { recursive: true })
  mkdirSync(join(ARTIFACTS_ROOT, SESSION_ID), { recursive: true })
  mkdirSync(join(ARTIFACTS_ROOT, OTHER_SESSION_ID), { recursive: true })
  mkdirSync(join(ROOT, 'library'), { recursive: true })

  writeFileSync(join(KB_DIR, 'README.md'), '# Team Knowledge\nneedle-alpha\n')
  writeFileSync(join(KB_DIR, 'guides', 'setup.md'), '# Setup\nneedle-beta\n')
  writeFileSync(join(KB_DIR, 'guides', 'notes.txt'), 'plain notes\n')
  writeFileSync(join(KB_READONLY_DIR, 'index.md'), '# Manual\n')
  writeFileSync(join(ARTIFACTS_ROOT, SESSION_ID, 'chart.svg'), '<svg>needle-art</svg>\n')
  writeFileSync(join(ARTIFACTS_ROOT, OTHER_SESSION_ID, 'other.md'), '# Other\n')
  writeFileSync(LIB_FILE, 'library report line 1\nline 2\n')
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

beforeEach(() => {
  mockEnforceResource.mockClear()
  mockResolveSessionExecEnv.mockClear()
})

describe('Desktop Resource Providers & ls/grep/glob Tools', () => {
  describe('R-05: Knowledge / Artifact / File Provider 核心语义', () => {
    it('Knowledge Provider: describe / list / stat / read / write / grep / move / delete', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)

      // 根目录 describe
      const rootUri = parseResourceUri('shuvix://knowledge')!
      const rootFacts = await gw.describe(rootUri)
      expect(rootFacts).toMatchObject({
        kind: 'knowledge',
        readonly: true,
        enabled: true
      })

      // 已知可写库 vs 只读库 vs 未知库
      const teamFacts = await gw.describe(parseResourceUri('shuvix://knowledge/team/README.md')!)
      expect(teamFacts).toMatchObject({
        kind: 'knowledge',
        target: 'team',
        readonly: false,
        enabled: true,
        displayLabel: 'Team KB / README.md'
      })
      const roFacts = await gw.describe(parseResourceUri('shuvix://knowledge/shuvix/index.md')!)
      expect(roFacts).toMatchObject({ readonly: true, enabled: true })
      const unknownFacts = await gw.describe(parseResourceUri('shuvix://knowledge/missing/a.md')!)
      expect(unknownFacts).toMatchObject({ enabled: false })

      // readTextLines
      const lines: string[] = []
      for await (const line of gw.readTextLines(
        parseResourceUri('shuvix://knowledge/team/README.md')!
      )) {
        lines.push(line)
      }
      expect(lines).toEqual(['# Team Knowledge', 'needle-alpha'])

      // write + move + delete
      const draftUri = parseResourceUri('shuvix://knowledge/team/draft.md')!
      const movedUri = parseResourceUri('shuvix://knowledge/team/draft-moved.md')!
      const receipt = await gw.write(draftUri, '# Draft\ncontent\n')
      expect(receipt.version).toBeTruthy()
      await gw.move(draftUri, movedUri)
      expect(existsSync(join(KB_DIR, 'draft.md'))).toBe(false)
      expect(existsSync(join(KB_DIR, 'draft-moved.md'))).toBe(true)
      await gw.delete(movedUri)
      expect(existsSync(join(KB_DIR, 'draft-moved.md'))).toBe(false)

      // grep 输出均为 shuvix://knowledge/team/...
      const grepRes = await gw.grep(parseResourceUri('shuvix://knowledge/team')!, {
        pattern: 'needle-',
        limit: 10
      })
      expect(grepRes.matches.map((m) => m.uri).sort()).toEqual([
        'shuvix://knowledge/team/README.md',
        'shuvix://knowledge/team/guides/setup.md'
      ])
      expect(JSON.stringify(grepRes)).not.toContain(KB_DIR)
    })

    it('Artifact Provider: 同会话 owned=true / 跨会话 owned=false / HTML 自动注入 CSP / 跨会话 move 拒绝', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)

      const ownFacts = await gw.describe(parseResourceUri('shuvix://artifact/chart.svg')!)
      expect(ownFacts).toMatchObject({
        kind: 'artifact',
        owned: true,
        enabled: true,
        uri: `shuvix://artifact/${SESSION_ID}/chart.svg`
      })

      const otherFacts = await gw.describe(
        parseResourceUri(`shuvix://artifact/${OTHER_SESSION_ID}/other.md`)!
      )
      expect(otherFacts).toMatchObject({
        kind: 'artifact',
        owned: false,
        enabled: false,
        uri: `shuvix://artifact/${OTHER_SESSION_ID}/other.md`
      })

      // 写 .html 自动注入 CSP
      const htmlUri = parseResourceUri('shuvix://artifact/demo.html')!
      await gw.write(htmlUri, '<html><head></head><body>Hi</body></html>')
      const savedHtml = readFileSync(join(ARTIFACTS_ROOT, SESSION_ID, 'demo.html'), 'utf-8')
      expect(savedHtml).toMatch(/Content-Security-Policy/i)

      // 跨会话 move 拒绝
      await expect(
        gw.move(htmlUri, parseResourceUri(`shuvix://artifact/${OTHER_SESSION_ID}/demo.html`)!)
      ).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && (err as ResourceError).code === 'VALIDATION'
      )

      // 删除临时产物
      await gw.delete(htmlUri)
      expect(existsSync(join(ARTIFACTS_ROOT, SESSION_ID, 'demo.html'))).toBe(false)
    })

    it('File Library Provider: 只读语义、linked 映射 owned/enabled、write/delete 抛 READ_ONLY', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      const otherGw = getDesktopResourceGateway(OTHER_SESSION_ID)
      const fileUri = parseResourceUri(`shuvix://file/${LIB_UUID}/report.txt`)!

      const linkedFacts = await gw.describe(fileUri)
      expect(linkedFacts).toMatchObject({
        kind: 'file',
        readonly: true,
        owned: true,
        enabled: true,
        displayLabel: 'library file "report.txt"'
      })

      const unlinkedFacts = await otherGw.describe(fileUri)
      expect(unlinkedFacts).toMatchObject({
        readonly: true,
        owned: false,
        enabled: false
      })

      const st = await gw.stat(fileUri)
      expect(st?.readonly).toBe(true)
      expect(st?.isDirectory).toBe(false)

      const bytes = await gw.readBytes(fileUri)
      expect(new TextDecoder().decode(bytes)).toContain('library report line 1')
      expect(await gw.resolveLocalPath?.(fileUri)).toBe(LIB_FILE)

      await expect(gw.write(fileUri, 'mutated')).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && (err as ResourceError).code === 'READ_ONLY'
      )
      await expect(gw.delete(fileUri)).rejects.toSatisfy(
        (err: unknown) => isResourceError(err) && (err as ResourceError).code === 'READ_ONLY'
      )
    })
  })

  describe('R-07: ls 工具支持 shuvix://', () => {
    it('绕过 toolExecEnv、调用 enforceResource、输出 shuvix:// 树并支持 ignore 过滤', async () => {
      const tool = new ListTool(ctx)
      const res = await executeTool(tool, nextId(), {
        path: 'shuvix://knowledge/team',
        ignore: ['*.txt']
      })

      expect(res.isError).toBeUndefined()
      expect(mockResolveSessionExecEnv).not.toHaveBeenCalled()
      expect(mockEnforceResource).toHaveBeenCalledTimes(1)
      expect(mockEnforceResource.mock.calls[0][0]).toBe('read')

      const text = resultText(res)
      expect(text).toContain('shuvix://knowledge/team/')
      expect(text).toContain('README.md')
      expect(text).toContain('setup.md')
      expect(text).not.toContain('notes.txt')
      expect(text).not.toContain(ROOT)
    })

    it('超过 LIMIT (100) 文件时截断并提示', async () => {
      const manyDir = join(KB_DIR, 'many-ls')
      mkdirSync(manyDir, { recursive: true })
      for (let i = 0; i < 105; i++) {
        writeFileSync(join(manyDir, `f-${String(i).padStart(3, '0')}.md`), 'x')
      }

      try {
        const tool = new ListTool(ctx)
        const res = await executeTool(tool, nextId(), {
          path: 'shuvix://knowledge/team/many-ls'
        })
        expect(res.isError).toBeUndefined()
        expect(resultText(res)).toContain('Results truncated')
        expect((res.details as { truncated: boolean }).truncated).toBe(true)
      } finally {
        rmSync(manyDir, { recursive: true, force: true })
      }
    })
  })

  describe('R-08: grep 工具支持 shuvix://', () => {
    it('绕过 toolExecEnv、调用 enforceResource、输出 shuvix:// URI 且不泄路径', async () => {
      const tool = new GrepTool(ctx)
      const res = await executeTool(tool, nextId(), {
        path: 'shuvix://knowledge/team',
        pattern: 'needle-'
      })

      expect(res.isError).toBeUndefined()
      expect(mockResolveSessionExecEnv).not.toHaveBeenCalled()
      expect(mockEnforceResource).toHaveBeenCalledTimes(1)

      const text = resultText(res)
      expect(text).toContain('shuvix://knowledge/team/README.md:')
      expect(text).toContain('shuvix://knowledge/team/guides/setup.md:')
      expect(text).not.toContain(ROOT)
    })

    it('无匹配返回 No matches found；超长行截断；非法正则报错且不泄路径', async () => {
      const tool = new GrepTool(ctx)

      // 无匹配
      const empty = await executeTool(tool, nextId(), {
        path: 'shuvix://knowledge/team',
        pattern: 'definitely-not-present-xyz'
      })
      expect(empty.isError).toBeUndefined()
      expect(resultText(empty)).toBe('No matches found')

      // 超长行截断 (> 2000)
      const longFile = join(KB_DIR, 'long-line.md')
      writeFileSync(longFile, `long-needle-${'A'.repeat(2500)}\n`)
      try {
        const longRes = await executeTool(tool, nextId(), {
          path: 'shuvix://knowledge/team/long-line.md',
          pattern: 'long-needle-'
        })
        expect(longRes.isError).toBeUndefined()
        const structured = (longRes as { structuredOutput?: unknown }).structuredOutput as {
          matches: Array<{ file: string; line: number; text: string }>
        }
        expect(structured.matches).toHaveLength(1)
        expect(structured.matches[0].text.endsWith('...')).toBe(true)
        expect(structured.matches[0].text.length).toBe(2003)
      } finally {
        rmSync(longFile, { force: true })
      }

      // 非法正则
      const errMsg = await failureText(
        executeTool(tool, nextId(), {
          path: 'shuvix://knowledge/team',
          pattern: '[unclosed'
        })
      )
      expect(errMsg).toBeTruthy()
      expect(errMsg).not.toContain(ROOT)
    })
  })

  describe('R-09: glob 工具与 matchSimpleGlob 支持 shuvix://', () => {
    it('matchSimpleGlob 支持 **、*、?、{a,b} 与纯文件名匹配', () => {
      expect(matchSimpleGlob('**/*.md', 'README.md')).toBe(true)
      expect(matchSimpleGlob('**/*.md', 'guides/setup.md')).toBe(true)
      expect(matchSimpleGlob('**/*.md', 'guides/notes.txt')).toBe(false)
      expect(matchSimpleGlob('*.md', 'guides/setup.md')).toBe(true)
      expect(matchSimpleGlob('guides/?.md', 'guides/a.md')).toBe(true)
      expect(matchSimpleGlob('guides/?.md', 'guides/ab.md')).toBe(false)
      expect(matchSimpleGlob('**/*.{md,txt}', 'guides/notes.txt')).toBe(true)
      expect(matchSimpleGlob('**/*.{md,txt}', 'guides/pic.png')).toBe(false)
    })

    it('GlobTool 绕过 toolExecEnv、调用 enforceResource、输出 shuvix:// URI 并处理无匹配', async () => {
      const tool = new GlobTool(ctx)
      const res = await executeTool(tool, nextId(), {
        path: 'shuvix://knowledge/team',
        pattern: '**/*.md'
      })

      expect(res.isError).toBeUndefined()
      expect(mockResolveSessionExecEnv).not.toHaveBeenCalled()
      expect(mockEnforceResource).toHaveBeenCalledTimes(1)

      const text = resultText(res)
      expect(text).toContain('shuvix://knowledge/team/README.md')
      expect(text).toContain('shuvix://knowledge/team/guides/setup.md')
      expect(text).not.toContain('notes.txt')
      expect(text).not.toContain(ROOT)

      const empty = await executeTool(tool, nextId(), {
        path: 'shuvix://knowledge/team',
        pattern: '**/*.rs'
      })
      expect(empty.isError).toBeUndefined()
      expect(resultText(empty)).toBe('No files found')
    })
  })
})
