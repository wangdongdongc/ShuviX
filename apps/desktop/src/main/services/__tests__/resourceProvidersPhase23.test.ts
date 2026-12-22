import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import { isResourceError, type ResourceErrorCode } from '@shuvix/agent-runtime'

// ─── 可控临时目录与依赖桩 ─────────────────────────────────────────────

interface CaseDirs {
  root: string
  bots: string
  daily: string
  tracking: string
  agents: string
  builtinAgents: string
  policies: string
  builtinPolicies: string
  hooks: string
  builtinHooks: string
  artifacts: string
}

let dirs: CaseDirs

const {
  mockI18n,
  mockBotService,
  mockBotScheduleHint,
  mockPolicyCheckHint,
  mockPolicyBotAccessHint,
  mockReviewShuvixMdWrite
} = vi.hoisted(() => ({
  mockI18n: { language: 'en' },
  mockBotService: {
    get: vi.fn(
      (_name: string): { file: { name: string }; basePath: string } | undefined => undefined
    ),
    forSession: vi.fn((_sessionId: string): { file: { name: string } } | null => null),
    listAll: vi.fn((): Array<{ file: { name: string } }> => [])
  },
  mockBotScheduleHint: vi.fn((_absPath: string, _content: string): string | null => null),
  mockPolicyCheckHint: vi.fn((_absPath: string, _content: string): string | null => null),
  mockPolicyBotAccessHint: vi.fn((_absPath: string, _content: string): string | null => null),
  mockReviewShuvixMdWrite: vi.fn()
}))

vi.mock('i18next', () => ({
  default: mockI18n
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  mockReviewShuvixMdWrite.mockImplementation(actual.reviewShuvixMdWrite)
  return {
    ...actual,
    reviewShuvixMdWrite: (...args: Parameters<typeof actual.reviewShuvixMdWrite>) =>
      mockReviewShuvixMdWrite(...args)
  }
})

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {}
  })
}))

vi.mock('../../utils/paths', () => ({
  getDefaultBotsDir: () => dirs.bots,
  getDefaultDailyDir: () => dirs.daily,
  getDefaultTrackingDir: () => dirs.tracking,
  getDefaultAgentsDir: () => dirs.agents,
  getBuiltinAgentsDir: () => dirs.builtinAgents,
  getDefaultPoliciesDir: () => dirs.policies,
  getBuiltinPoliciesDir: () => dirs.builtinPolicies,
  getDefaultHooksDir: () => dirs.hooks,
  getBuiltinHooksDir: () => dirs.builtinHooks,
  getSessionArtifactsDir: (sid: string) => join(dirs.artifacts, sid),
  isSafeSessionId: (sid: string) => /^[A-Za-z0-9_-]+$/.test(sid)
}))

vi.mock('../botService', () => ({
  botService: mockBotService
}))

vi.mock('../botScheduleHint', () => ({
  botScheduleHint: (absPath: string, content: string) => mockBotScheduleHint(absPath, content)
}))

vi.mock('../policyCheckHint', () => ({
  policyCheckHint: (absPath: string, content: string) => mockPolicyCheckHint(absPath, content)
}))

vi.mock('../botAccessHint', () => ({
  policyBotAccessHint: (absPath: string, content: string) =>
    mockPolicyBotAccessHint(absPath, content)
}))

import { getDesktopResourceGateway } from '../resourceWiring'

// ─── 辅助函数 ────────────────────────────────────────────────────────

const SESSION_ID = 'sess-p23-1'

function uriOf(raw: string): ParsedResourceUri {
  const parsed = parseResourceUri(raw)
  if (!parsed) throw new Error(`Failed to parse test URI: ${raw}`)
  return parsed
}

async function readAllLines(iter: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const line of iter) {
    out.push(line)
  }
  return out
}

function assertNoPhysicalPath(text: string | null | undefined, label = 'output'): void {
  if (!text) return
  expect(text, `${label} must not contain temp root path`).not.toContain(dirs.root)
  expect(text, `${label} must not contain temp dir marker`).not.toContain('shuvix-res-p23-')
}

async function expectResourceError(
  action: () => Promise<unknown>,
  code: ResourceErrorCode
): Promise<void> {
  let caught: unknown
  try {
    await action()
  } catch (err) {
    caught = err
  }
  expect(isResourceError(caught), `Expected ResourceError(${code}), got: ${String(caught)}`).toBe(
    true
  )
  if (isResourceError(caught)) {
    expect(caught.code).toBe(code)
    assertNoPhysicalPath(caught.message, `ResourceError(${code}).message`)
  }
}

function createCaseDirs(): CaseDirs {
  const root = mkdtempSync(join(tmpdir(), 'shuvix-res-p23-'))
  return {
    root,
    bots: join(root, 'bots'),
    daily: join(root, 'daily'),
    tracking: join(root, 'tracking'),
    agents: join(root, 'agents'),
    builtinAgents: join(root, 'builtin-agents'),
    policies: join(root, 'policies'),
    builtinPolicies: join(root, 'builtin-policies'),
    hooks: join(root, 'hooks'),
    builtinHooks: join(root, 'builtin-hooks'),
    artifacts: join(root, 'artifacts')
  }
}

// ─── 测试套件 ────────────────────────────────────────────────────────

describe('Desktop Resource Providers (Phase 2 & Phase 3)', () => {
  beforeEach(async () => {
    dirs = createCaseDirs()
    mockI18n.language = 'en'

    mockBotService.get.mockReset().mockReturnValue(undefined)
    mockBotService.forSession.mockReset().mockReturnValue(null)
    mockBotService.listAll.mockReset().mockReturnValue([])

    mockBotScheduleHint.mockReset().mockReturnValue(null)
    mockPolicyCheckHint.mockReset().mockReturnValue(null)
    mockPolicyBotAccessHint.mockReset().mockReturnValue(null)

    const actualRuntime =
      await vi.importActual<typeof import('@shuvix/agent-runtime')>('@shuvix/agent-runtime')
    mockReviewShuvixMdWrite.mockReset().mockImplementation(actualRuntime.reviewShuvixMdWrite)
  })

  afterEach(() => {
    rmSync(dirs.root, { recursive: true, force: true })
  })

  // ═══════════════════════════════════════════════════════════════════
  // Bot Provider (B-01 ~ B-06)
  // ═══════════════════════════════════════════════════════════════════

  describe('Bot Provider (shuvix://bot)', () => {
    it('B-01: list 列根返回 botService.listAll() 规范名；无 bot 返回 []；单条目 list 抛 NOT_DIRECTORY', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)

      // 无 bot 时返回空数组
      mockBotService.listAll.mockReturnValue([])
      expect(await gw.list(uriOf('shuvix://bot'))).toEqual([])

      // 有 bot 时返回规范名
      mockBotService.listAll.mockReturnValue([
        { file: { name: 'morning-brief' } },
        { file: { name: 'ops-watcher' } }
      ])
      expect(await gw.list(uriOf('shuvix://bot'))).toEqual([
        { name: 'morning-brief', isDirectory: false },
        { name: 'ops-watcher', isDirectory: false }
      ])

      // 单条目 list 抛 NOT_DIRECTORY 且不泄露物理路径
      await expectResourceError(() => gw.list(uriOf('shuvix://bot/morning-brief')), 'NOT_DIRECTORY')
    })

    it('B-02: describe 正确判定归属关系，根标记 readonly，displayLabel 不含物理路径', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)

      // 根
      const rootFacts = await gw.describe(uriOf('shuvix://bot'))
      expect(rootFacts).toEqual({
        kind: 'bot',
        uri: 'shuvix://bot',
        target: '',
        readonly: true,
        owned: false,
        enabled: false,
        displayLabel: 'bots'
      })
      assertNoPhysicalPath(rootFacts?.displayLabel, 'bot root displayLabel')

      // 当前会话绑定了 helper bot
      mockBotService.forSession.mockImplementation((sid) =>
        sid === SESSION_ID ? { file: { name: 'helper' } } : null
      )

      const ownFacts = await gw.describe(uriOf('shuvix://bot/helper'))
      expect(ownFacts).toEqual({
        kind: 'bot',
        uri: 'shuvix://bot/helper',
        target: 'helper',
        readonly: false,
        owned: true,
        enabled: true,
        displayLabel: 'bot "helper"'
      })
      assertNoPhysicalPath(ownFacts?.displayLabel, 'own bot displayLabel')

      // 其他 bot
      const otherFacts = await gw.describe(uriOf('shuvix://bot/other'))
      expect(otherFacts).toMatchObject({
        kind: 'bot',
        uri: 'shuvix://bot/other',
        target: 'other',
        readonly: false,
        owned: false,
        enabled: false
      })
      assertNoPhysicalPath(otherFacts?.displayLabel, 'other bot displayLabel')

      // 非 bot 会话
      const nonBotGw = getDesktopResourceGateway('sess-non-bot')
      const nonBotFacts = await nonBotGw.describe(uriOf('shuvix://bot/helper'))
      expect(nonBotFacts).toMatchObject({
        owned: false,
        enabled: false,
        readonly: false
      })
      assertNoPhysicalPath(nonBotFacts?.displayLabel, 'non-bot session displayLabel')
    })

    it('B-03: stat / readTextLines / readBytes 覆盖根、已存在 bot（默认路径与 botService.get 路径）与不存在 bot', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)

      // 根为只读目录，read* 抛 IS_DIRECTORY
      expect(await gw.stat(uriOf('shuvix://bot'))).toEqual({
        isDirectory: true,
        size: 0,
        version: '0',
        readonly: true
      })
      await expectResourceError(
        () => readAllLines(gw.readTextLines(uriOf('shuvix://bot'))),
        'IS_DIRECTORY'
      )
      await expectResourceError(() => gw.readBytes(uriOf('shuvix://bot')), 'IS_DIRECTORY')

      // 已存在 bot（默认目录）
      mkdirSync(dirs.bots, { recursive: true })
      const alphaPath = join(dirs.bots, 'alpha.md')
      writeFileSync(alphaPath, 'line-one\nline-two\n', 'utf-8')

      const st = await gw.stat(uriOf('shuvix://bot/alpha'))
      expect(st).not.toBeNull()
      expect(st?.isDirectory).toBe(false)
      expect(st?.readonly).toBe(false)
      expect(st?.size).toBeGreaterThan(0)

      expect(await readAllLines(gw.readTextLines(uriOf('shuvix://bot/alpha')))).toEqual([
        'line-one',
        'line-two'
      ])
      const bytes = await gw.readBytes(uriOf('shuvix://bot/alpha'))
      expect(new TextDecoder().decode(bytes)).toBe('line-one\nline-two\n')

      // 已存在 bot（通过 botService.get 返回自定义 basePath）
      const customPath = join(dirs.root, 'custom-bots', 'beta.md')
      mkdirSync(join(dirs.root, 'custom-bots'), { recursive: true })
      writeFileSync(customPath, 'custom-beta', 'utf-8')
      mockBotService.get.mockImplementation((name) =>
        name === 'beta' ? { file: { name: 'beta' }, basePath: customPath } : undefined
      )
      expect(await readAllLines(gw.readTextLines(uriOf('shuvix://bot/beta')))).toEqual([
        'custom-beta'
      ])

      // 不存在的 bot
      expect(await gw.stat(uriOf('shuvix://bot/missing'))).toBeNull()
      await expectResourceError(
        () => readAllLines(gw.readTextLines(uriOf('shuvix://bot/missing'))),
        'NOT_FOUND'
      )
      await expectResourceError(() => gw.readBytes(uriOf('shuvix://bot/missing')), 'NOT_FOUND')
    })

    it('B-04 & B-05: write 触发 reviewShuvixMdWrite 与 botScheduleHint，合并 note、更新 version，hint 抛错降级，写根抛 VALIDATION', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      const alphaUri = uriOf('shuvix://bot/alpha')
      const alphaAbs = join(dirs.bots, 'alpha.md')

      // reviewShuvixMdWrite 返回二次改写内容 + note，同时 botScheduleHint 返回排期说明
      mockReviewShuvixMdWrite.mockReturnValueOnce({
        content: '---\nshuvix: bot v2\nname: alpha\n---\nStamped body\n',
        note: 'Review OK'
      })
      mockBotScheduleHint.mockReturnValueOnce('Next run: tomorrow 09:00')

      const receipt = await gw.write(alphaUri, '---\nshuvix: bot v2\n---\nRaw body\n')
      expect(mockReviewShuvixMdWrite).toHaveBeenCalledWith(
        '---\nshuvix: bot v2\n---\nRaw body\n',
        'alpha.md',
        expect.objectContaining({
          sessionId: SESSION_ID,
          today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
        })
      )
      expect(mockBotScheduleHint).toHaveBeenCalledWith(
        alphaAbs,
        '---\nshuvix: bot v2\n---\nRaw body\n'
      )
      expect(readFileSync(alphaAbs, 'utf-8')).toContain('Stamped body')
      expect(receipt.note).toBe('Review OK\n\nNext run: tomorrow 09:00')
      expect(receipt.version).toBeTruthy()
      const statAfter = await gw.stat(alphaUri)
      expect(receipt.version).toBe(statAfter?.version)
      assertNoPhysicalPath(receipt.note, 'bot write receipt.note')

      // botScheduleHint 抛错时降级成功
      mockReviewShuvixMdWrite.mockReturnValueOnce({
        content: null,
        note: 'Review only'
      })
      mockBotScheduleHint.mockImplementationOnce(() => {
        throw new Error(`schedule failure at ${alphaAbs}`)
      })
      const degraded = await gw.write(alphaUri, '---\nshuvix: bot v2\n---\nSecond write\n')
      expect(degraded.note).toBe('Review only')
      expect(degraded.version).toBeTruthy()
      assertNoPhysicalPath(degraded.note, 'degraded bot receipt.note')

      // 写根抛 VALIDATION 且不含物理路径
      await expectResourceError(() => gw.write(uriOf('shuvix://bot'), 'invalid'), 'VALIDATION')
    })

    it('B-06: delete 删用户 bot / 删根 VALIDATION / 不存在 NOT_FOUND；grep 命中 uri 严格为 shuvix://bot/<name>', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      const alphaUri = uriOf('shuvix://bot/alpha')
      const betaUri = uriOf('shuvix://bot/beta')

      await gw.write(alphaUri, 'alpha needle-token line')
      await gw.write(betaUri, 'beta needle-token line')

      // grep 搜根与搜单条目
      const rootGrep = await gw.grep(uriOf('shuvix://bot'), {
        pattern: 'needle-token',
        limit: 20
      })
      expect(rootGrep.matches.map((m) => m.uri).sort()).toEqual([
        'shuvix://bot/alpha',
        'shuvix://bot/beta'
      ])
      for (const m of rootGrep.matches) {
        assertNoPhysicalPath(m.uri, 'bot root grep uri')
      }

      const singleGrep = await gw.grep(alphaUri, { pattern: 'needle-token', limit: 20 })
      expect(singleGrep.matches).toEqual([
        { uri: 'shuvix://bot/alpha', line: 1, text: 'alpha needle-token line' }
      ])

      // delete 正常删除
      await gw.delete(alphaUri)
      expect(await gw.stat(alphaUri)).toBeNull()

      // delete 根抛 VALIDATION
      await expectResourceError(() => gw.delete(uriOf('shuvix://bot')), 'VALIDATION')

      // delete 不存在抛 NOT_FOUND 且不含物理路径
      await expectResourceError(() => gw.delete(uriOf('shuvix://bot/nonexistent')), 'NOT_FOUND')
    })
  })

  // ═══════════════════════════════════════════════════════════════════
  // Daily & Tracking Providers (DT-01 ~ DT-04)
  // ═══════════════════════════════════════════════════════════════════

  describe.each([
    {
      kind: 'daily' as const,
      getDir: () => dirs.daily,
      labelPrefix: 'diary',
      sampleFile: '2026-12-22.md',
      renamedFile: '2026-12-23.md'
    },
    {
      kind: 'tracking' as const,
      getDir: () => dirs.tracking,
      labelPrefix: 'tracking',
      sampleFile: 'habits.md',
      renamedFile: 'habits-archived.md'
    }
  ])(
    '$kind Provider (shuvix://$kind)',
    ({ kind, getDir, labelPrefix, sampleFile, renamedFile }) => {
      it('DT-01: 目录不存在时 stat 根视为空目录、list 返回 []、grep 返回空、stat 单文件为 null，且不提前建目录', async () => {
        const gw = getDesktopResourceGateway(SESSION_ID)
        const rootUri = uriOf(`shuvix://${kind}`)
        const fileUri = uriOf(`shuvix://${kind}/${sampleFile}`)

        expect(existsSync(getDir())).toBe(false)
        expect(await gw.stat(rootUri)).toEqual({
          isDirectory: true,
          size: 0,
          version: '0',
          readonly: false
        })
        expect(await gw.list(rootUri)).toEqual([])
        expect(await gw.grep(rootUri, { pattern: 'anything', limit: 10 })).toEqual({
          matches: [],
          truncated: false
        })
        expect(await gw.stat(fileUri)).toBeNull()
        // 确认只读探测未提前建出物理目录
        expect(existsSync(getDir())).toBe(false)
      })

      it('DT-02: describe 返回 owned: false, enabled: false, readonly: false 且 displayLabel 不含物理路径', async () => {
        const gw = getDesktopResourceGateway(SESSION_ID)

        const rootFacts = await gw.describe(uriOf(`shuvix://${kind}`))
        expect(rootFacts).toEqual({
          kind,
          uri: `shuvix://${kind}`,
          target: '',
          readonly: false,
          owned: false,
          enabled: false,
          displayLabel: labelPrefix
        })
        assertNoPhysicalPath(rootFacts?.displayLabel, `${kind} root displayLabel`)

        const fileFacts = await gw.describe(uriOf(`shuvix://${kind}/${sampleFile}`))
        expect(fileFacts).toEqual({
          kind,
          uri: `shuvix://${kind}/${sampleFile}`,
          target: sampleFile,
          readonly: false,
          owned: false,
          enabled: false,
          displayLabel: `${labelPrefix} ${sampleFile}`
        })
        assertNoPhysicalPath(fileFacts?.displayLabel, `${kind} file displayLabel`)
      })

      it('DT-03: 全链路 write（自动建目录 + reviewShuvixMdWrite）/ read* / grep / move（含 CONFLICT、根 VALIDATION）/ delete', async () => {
        const gw = getDesktopResourceGateway(SESSION_ID)
        const rootUri = uriOf(`shuvix://${kind}`)
        const fileUri = uriOf(`shuvix://${kind}/${sampleFile}`)
        const movedUri = uriOf(`shuvix://${kind}/${renamedFile}`)

        // write 自动建目录并触发 reviewShuvixMdWrite
        mockReviewShuvixMdWrite.mockReturnValueOnce({
          content: '# Entry\nfocus-keyword\n',
          note: 'Frontmatter normalized'
        })
        const receipt = await gw.write(fileUri, '# Draft\n')
        expect(existsSync(getDir())).toBe(true)
        expect(mockReviewShuvixMdWrite).toHaveBeenCalledWith(
          '# Draft\n',
          sampleFile,
          expect.objectContaining({ sessionId: SESSION_ID })
        )
        expect(receipt.note).toBe('Frontmatter normalized')
        assertNoPhysicalPath(receipt.note, `${kind} write note`)

        // readTextLines & readBytes
        expect(await readAllLines(gw.readTextLines(fileUri))).toEqual(['# Entry', 'focus-keyword'])
        expect(new TextDecoder().decode(await gw.readBytes(fileUri))).toBe(
          '# Entry\nfocus-keyword\n'
        )

        // list
        expect(await gw.list(rootUri)).toEqual([{ name: sampleFile, isDirectory: false }])

        // grep 命中 uri 严格为 shuvix://<kind>/<name>.md
        const rootGrep = await gw.grep(rootUri, { pattern: 'focus-keyword', limit: 10 })
        expect(rootGrep.matches).toEqual([
          { uri: `shuvix://${kind}/${sampleFile}`, line: 2, text: 'focus-keyword' }
        ])
        assertNoPhysicalPath(rootGrep.matches[0]?.uri, `${kind} grep uri`)

        const fileGrep = await gw.grep(fileUri, { pattern: 'focus-keyword', limit: 10 })
        expect(fileGrep.matches).toEqual([
          { uri: `shuvix://${kind}/${sampleFile}`, line: 2, text: 'focus-keyword' }
        ])

        // move 冲突返回 CONFLICT
        await gw.write(movedUri, 'existing target\n')
        await expectResourceError(() => gw.move(fileUri, movedUri), 'CONFLICT')

        // move 根抛 VALIDATION
        await expectResourceError(() => gw.move(rootUri, movedUri), 'VALIDATION')
        await expectResourceError(() => gw.move(fileUri, rootUri), 'VALIDATION')

        // 删除目标后再正常 move
        await gw.delete(movedUri)
        await gw.move(fileUri, movedUri)
        expect(await gw.stat(fileUri)).toBeNull()
        expect(await readAllLines(gw.readTextLines(movedUri))).toEqual(['# Entry', 'focus-keyword'])

        // delete 文件与删根 VALIDATION
        await gw.delete(movedUri)
        expect(await gw.stat(movedUri)).toBeNull()
        await expectResourceError(() => gw.delete(rootUri), 'VALIDATION')
      })

      it('DT-04: 根 read* 抛 IS_DIRECTORY、单文件 list 抛 NOT_DIRECTORY、不存在 NOT_FOUND、写根 VALIDATION，报错不含物理路径', async () => {
        const gw = getDesktopResourceGateway(SESSION_ID)
        const rootUri = uriOf(`shuvix://${kind}`)
        const missingUri = uriOf(`shuvix://${kind}/does-not-exist.md`)

        await expectResourceError(() => readAllLines(gw.readTextLines(rootUri)), 'IS_DIRECTORY')
        await expectResourceError(() => gw.readBytes(rootUri), 'IS_DIRECTORY')
        await expectResourceError(() => gw.list(missingUri), 'NOT_DIRECTORY')
        await expectResourceError(() => readAllLines(gw.readTextLines(missingUri)), 'NOT_FOUND')
        await expectResourceError(() => gw.readBytes(missingUri), 'NOT_FOUND')
        await expectResourceError(() => gw.delete(missingUri), 'NOT_FOUND')
        await expectResourceError(
          () => gw.move(missingUri, uriOf(`shuvix://${kind}/other.md`)),
          'NOT_FOUND'
        )
        await expectResourceError(() => gw.write(rootUri, 'nope'), 'VALIDATION')
      })
    }
  )

  // ═══════════════════════════════════════════════════════════════════
  // Agent / Policy / Hook Registry Providers (R-01 ~ R-08)
  // ═══════════════════════════════════════════════════════════════════

  describe.each([
    {
      kind: 'agent' as const,
      getUserDir: () => dirs.agents,
      getBuiltinDir: () => dirs.builtinAgents
    },
    {
      kind: 'policy' as const,
      getUserDir: () => dirs.policies,
      getBuiltinDir: () => dirs.builtinPolicies
    },
    {
      kind: 'hook' as const,
      getUserDir: () => dirs.hooks,
      getBuiltinDir: () => dirs.builtinHooks
    }
  ])('$kind Registry Provider (shuvix://$kind)', ({ kind, getUserDir, getBuiltinDir }) => {
    it('R-01: list 合并用户 .md 与去重后的 builtin:<stem>，忽略子目录与非 .md，用户目录不存在仍列内置项', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      const rootUri = uriOf(`shuvix://${kind}`)

      // 先仅建内置目录（含多语言同名文件、子目录、非 md 文件），用户目录不存在
      mkdirSync(join(getBuiltinDir(), 'nested-dir'), { recursive: true })
      writeFileSync(join(getBuiltinDir(), 'core.md'), '# core en', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'core.zh.md'), '# core zh', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'core.ja.md'), '# core ja', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'helper.en.md'), '# helper en', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'README.txt'), 'ignore me', 'utf-8')

      expect(existsSync(getUserDir())).toBe(false)
      const builtinOnly = await gw.list(rootUri)
      expect(builtinOnly.map((e) => e.name).sort()).toEqual(['builtin:core', 'builtin:helper'])
      expect(builtinOnly.every((e) => !e.isDirectory)).toBe(true)

      // 再建用户目录（含 .md、子目录、非 .md）
      mkdirSync(join(getUserDir(), 'sub-folder'), { recursive: true })
      writeFileSync(join(getUserDir(), 'custom-one.md'), '# custom', 'utf-8')
      writeFileSync(join(getUserDir(), 'notes.json'), '{}', 'utf-8')

      const combined = await gw.list(rootUri)
      expect(combined.map((e) => e.name).sort()).toEqual([
        'builtin:core',
        'builtin:helper',
        'custom-one'
      ])

      // 单条目 list 抛 NOT_DIRECTORY
      await expectResourceError(
        () => gw.list(uriOf(`shuvix://${kind}/custom-one`)),
        'NOT_DIRECTORY'
      )
      await expectResourceError(
        () => gw.list(uriOf(`shuvix://${kind}/builtin:core`)),
        'NOT_DIRECTORY'
      )
    })

    it('R-02: describe / stat 正确区分根与内置项 readonly: true、用户项 readonly: false、缺失内置项 stat 为 null', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      mkdirSync(getBuiltinDir(), { recursive: true })
      mkdirSync(getUserDir(), { recursive: true })
      writeFileSync(join(getBuiltinDir(), 'core.md'), 'builtin body', 'utf-8')
      writeFileSync(join(getUserDir(), 'mine.md'), 'user body', 'utf-8')

      // 根
      const rootDesc = await gw.describe(uriOf(`shuvix://${kind}`))
      expect(rootDesc).toEqual({
        kind,
        uri: `shuvix://${kind}`,
        target: '',
        readonly: true,
        owned: false,
        enabled: false,
        displayLabel: `${kind}s`
      })
      assertNoPhysicalPath(rootDesc?.displayLabel, `${kind} root displayLabel`)
      expect(await gw.stat(uriOf(`shuvix://${kind}`))).toEqual({
        isDirectory: true,
        size: 0,
        version: '0',
        readonly: true
      })

      // 内置项
      const builtinDesc = await gw.describe(uriOf(`shuvix://${kind}/builtin:core`))
      expect(builtinDesc).toEqual({
        kind,
        uri: `shuvix://${kind}/builtin:core`,
        target: 'builtin:core',
        readonly: true,
        owned: false,
        enabled: false,
        displayLabel: `${kind} "builtin:core"`
      })
      assertNoPhysicalPath(builtinDesc?.displayLabel, `${kind} builtin displayLabel`)
      const builtinStat = await gw.stat(uriOf(`shuvix://${kind}/builtin:core`))
      expect(builtinStat).toMatchObject({ isDirectory: false, readonly: true })

      // 缺失内置项 stat 为 null
      expect(await gw.stat(uriOf(`shuvix://${kind}/builtin:missing`))).toBeNull()

      // 用户项
      const userDesc = await gw.describe(uriOf(`shuvix://${kind}/mine`))
      expect(userDesc).toEqual({
        kind,
        uri: `shuvix://${kind}/mine`,
        target: 'mine',
        readonly: false,
        owned: false,
        enabled: false,
        displayLabel: `${kind} "mine"`
      })
      assertNoPhysicalPath(userDesc?.displayLabel, `${kind} user displayLabel`)
      const userStat = await gw.stat(uriOf(`shuvix://${kind}/mine`))
      expect(userStat).toMatchObject({ isDirectory: false, readonly: false })
      expect(await gw.stat(uriOf(`shuvix://${kind}/no-such-user`))).toBeNull()
    })

    it('R-03: builtin:<name> 按 i18next.language 多语言回退读取（zh-CN → .zh.md → .md），缺失抛 NOT_FOUND 且无物理路径', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      mkdirSync(getBuiltinDir(), { recursive: true })
      writeFileSync(join(getBuiltinDir(), 'guide.md'), 'english-default', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'guide.zh.md'), 'chinese-localized', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'fallback-only.md'), 'base-only-text', 'utf-8')

      // zh-CN 命中 .zh.md
      mockI18n.language = 'zh-CN'
      expect(await readAllLines(gw.readTextLines(uriOf(`shuvix://${kind}/builtin:guide`)))).toEqual(
        ['chinese-localized']
      )
      expect(
        new TextDecoder().decode(await gw.readBytes(uriOf(`shuvix://${kind}/builtin:guide`)))
      ).toBe('chinese-localized')

      // zh-CN 无 .zh.md 时回退到 .md
      expect(
        await readAllLines(gw.readTextLines(uriOf(`shuvix://${kind}/builtin:fallback-only`)))
      ).toEqual(['base-only-text'])

      // en 读取 .md
      mockI18n.language = 'en'
      expect(await readAllLines(gw.readTextLines(uriOf(`shuvix://${kind}/builtin:guide`)))).toEqual(
        ['english-default']
      )

      // 缺失内置项抛 NOT_FOUND 且不含物理路径
      await expectResourceError(
        () => readAllLines(gw.readTextLines(uriOf(`shuvix://${kind}/builtin:nonexistent`))),
        'NOT_FOUND'
      )
      await expectResourceError(
        () => gw.readBytes(uriOf(`shuvix://${kind}/builtin:nonexistent`)),
        'NOT_FOUND'
      )
    })

    it('R-04: builtin:<name> write / delete 抛 ResourceError(READ_ONLY) 且不触碰磁盘、不含物理路径', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      mkdirSync(getBuiltinDir(), { recursive: true })
      const builtinFile = join(getBuiltinDir(), 'core.md')
      writeFileSync(builtinFile, 'original-immutable', 'utf-8')

      await expectResourceError(
        () => gw.write(uriOf(`shuvix://${kind}/builtin:core`), 'hacked'),
        'READ_ONLY'
      )
      await expectResourceError(
        () => gw.delete(uriOf(`shuvix://${kind}/builtin:core`)),
        'READ_ONLY'
      )
      // 磁盘未被篡改或删除
      expect(readFileSync(builtinFile, 'utf-8')).toBe('original-immutable')

      // 不存在的 builtin 写也抛 READ_ONLY 且不创建文件
      await expectResourceError(
        () => gw.write(uriOf(`shuvix://${kind}/builtin:ghost`), 'nope'),
        'READ_ONLY'
      )
      expect(existsSync(join(getBuiltinDir(), 'ghost.md'))).toBe(false)
      expect(existsSync(join(getUserDir(), 'builtin:ghost.md'))).toBe(false)
    })

    it('R-05: 用户项 write / read* / stat / delete 全链路；写根与删根抛 VALIDATION', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      const rootUri = uriOf(`shuvix://${kind}`)
      const userUri = uriOf(`shuvix://${kind}/custom-entry`)

      const receipt = await gw.write(userUri, 'line-a\nline-b\n')
      expect(receipt.version).toBeTruthy()
      assertNoPhysicalPath(receipt.note, `${kind} user write note`)

      const st = await gw.stat(userUri)
      expect(st).toMatchObject({ isDirectory: false, readonly: false })
      expect(st?.version).toBe(receipt.version)

      expect(await readAllLines(gw.readTextLines(userUri))).toEqual(['line-a', 'line-b'])
      expect(new TextDecoder().decode(await gw.readBytes(userUri))).toBe('line-a\nline-b\n')

      await gw.delete(userUri)
      expect(await gw.stat(userUri)).toBeNull()

      await expectResourceError(() => gw.write(rootUri, 'bad'), 'VALIDATION')
      await expectResourceError(() => gw.delete(rootUri), 'VALIDATION')
    })

    it('R-07 & R-08: grep 合并用户与内置、搜单用户项/单内置项/缺失内置项，uri 严格规范；边界错误脱敏', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      mkdirSync(getUserDir(), { recursive: true })
      mkdirSync(getBuiltinDir(), { recursive: true })

      writeFileSync(join(getUserDir(), 'user-item.md'), 'shared-marker from user\n', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'core.md'), 'shared-marker from builtin en\n', 'utf-8')
      writeFileSync(join(getBuiltinDir(), 'core.zh.md'), 'shared-marker from builtin zh\n', 'utf-8')

      // 搜根合并用户 + 内置，uri 均为规范 shuvix://<kind>/...
      const rootRes = await gw.grep(uriOf(`shuvix://${kind}`), {
        pattern: 'shared-marker',
        limit: 20
      })
      const uris = rootRes.matches.map((m) => m.uri)
      expect(uris).toContain(`shuvix://${kind}/user-item`)
      expect(uris).toContain(`shuvix://${kind}/builtin:core`)
      for (const m of rootRes.matches) {
        expect(m.uri).toMatch(new RegExp(`^shuvix://${kind}/(builtin:)?[^/]+$`))
        assertNoPhysicalPath(m.uri, `${kind} root grep uri`)
      }

      // 搜单用户项
      const userRes = await gw.grep(uriOf(`shuvix://${kind}/user-item`), {
        pattern: 'shared-marker',
        limit: 10
      })
      expect(userRes.matches).toEqual([
        {
          uri: `shuvix://${kind}/user-item`,
          line: 1,
          text: 'shared-marker from user'
        }
      ])

      // 搜单内置项（按当前语言命中对应文件）
      mockI18n.language = 'zh-CN'
      const builtinRes = await gw.grep(uriOf(`shuvix://${kind}/builtin:core`), {
        pattern: 'shared-marker',
        limit: 10
      })
      expect(builtinRes.matches).toEqual([
        {
          uri: `shuvix://${kind}/builtin:core`,
          line: 1,
          text: 'shared-marker from builtin zh'
        }
      ])

      // 搜缺失内置项返回空
      const missingRes = await gw.grep(uriOf(`shuvix://${kind}/builtin:absent`), {
        pattern: 'shared-marker',
        limit: 10
      })
      expect(missingRes).toEqual({ matches: [], truncated: false })

      // 边界错误脱敏
      const rootUri = uriOf(`shuvix://${kind}`)
      const missingUserUri = uriOf(`shuvix://${kind}/missing-user`)
      await expectResourceError(() => readAllLines(gw.readTextLines(rootUri)), 'IS_DIRECTORY')
      await expectResourceError(() => gw.readBytes(rootUri), 'IS_DIRECTORY')
      await expectResourceError(() => readAllLines(gw.readTextLines(missingUserUri)), 'NOT_FOUND')
      await expectResourceError(() => gw.readBytes(missingUserUri), 'NOT_FOUND')
      await expectResourceError(() => gw.delete(missingUserUri), 'NOT_FOUND')
    })
  })

  // ═══════════════════════════════════════════════════════════════════
  // Policy 专用写入回执（R-06）
  // ═══════════════════════════════════════════════════════════════════

  describe('R-06: Policy 写入回执（policyCheckHint / policyBotAccessHint 脱敏与隔离）', () => {
    it('写 shuvix://policy/<name> 合并 policyCheckHint 与 policyBotAccessHint，且物理路径脱敏为 shuvix://policy/<name>', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      const policyUri = uriOf('shuvix://policy/net-guard')
      const policyAbs = join(dirs.policies, 'net-guard.md')

      mockReviewShuvixMdWrite.mockReturnValueOnce({
        content: null,
        note: 'Schema valid'
      })
      mockPolicyCheckHint.mockImplementationOnce(
        (abs) => `Run \`shuvix policy check ${abs}\` before finishing (${abs}).`
      )
      mockPolicyBotAccessHint.mockImplementationOnce(
        (abs) => `Bot access checked for ${abs}: allowed.`
      )

      const receipt = await gw.write(policyUri, '---\nshuvix: policy v1\n---\n')
      expect(mockPolicyCheckHint).toHaveBeenCalledWith(policyAbs, '---\nshuvix: policy v1\n---\n')
      expect(mockPolicyBotAccessHint).toHaveBeenCalledWith(
        policyAbs,
        '---\nshuvix: policy v1\n---\n'
      )
      expect(receipt.note).toBe(
        [
          'Schema valid',
          'Run `shuvix policy check shuvix://policy/net-guard` before finishing (shuvix://policy/net-guard).',
          'Bot access checked for shuvix://policy/net-guard: allowed.'
        ].join('\n\n')
      )
      assertNoPhysicalPath(receipt.note, 'policy receipt.note')
    })

    it('写 shuvix://agent/<name> 与 shuvix://hook/<name> 不触发 policyCheckHint / policyBotAccessHint', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      mockPolicyCheckHint.mockReturnValue('should-not-appear')
      mockPolicyBotAccessHint.mockReturnValue('should-not-appear')

      const agentReceipt = await gw.write(uriOf('shuvix://agent/my-agent'), '# agent\n')
      const hookReceipt = await gw.write(uriOf('shuvix://hook/my-hook'), '# hook\n')

      expect(mockPolicyCheckHint).not.toHaveBeenCalled()
      expect(mockPolicyBotAccessHint).not.toHaveBeenCalled()
      expect(agentReceipt.note ?? '').not.toContain('should-not-appear')
      expect(hookReceipt.note ?? '').not.toContain('should-not-appear')
    })

    it('policyCheckHint 或 policyBotAccessHint 抛错时降级成功且保留 review note', async () => {
      const gw = getDesktopResourceGateway(SESSION_ID)
      const policyUri = uriOf('shuvix://policy/degraded-policy')

      mockReviewShuvixMdWrite.mockReturnValueOnce({
        content: null,
        note: 'Review kept'
      })
      mockPolicyCheckHint.mockImplementationOnce(() => {
        throw new Error(`boom at ${join(dirs.policies, 'degraded-policy.md')}`)
      })

      const receipt = await gw.write(policyUri, '---\nshuvix: policy v1\n---\n')
      expect(receipt.version).toBeTruthy()
      expect(receipt.note).toBe('Review kept')
      assertNoPhysicalPath(receipt.note, 'degraded policy receipt.note')
    })
  })
})
