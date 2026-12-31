/**
 * Desktop `fileToolDeps.ts` `editText` 路由、控制面本地回落与 SEP 错误映射单测（DT-RT-01 ~ DT-RT-03）：
 *
 * - DT-RT-01: 本机 / 双容器远端 / Unkernel 挂载三态下的 `editText` 路由与 `skipPostAskMtimeCheck` 行为
 *   （含 `preview`/`apply` 参数透传、`remoteCwd`/`mapGuestPath` 缓存、预取消 `signal` 直接抛 `TOOL_ABORTED`）。
 * - DT-RT-02: 物理路径不再按控制面前缀特判本地回落（统一交 editText 驱动）；shuvix:// 资源写走
 *   ResourceGateway，不进入物理 editText / port。
 * - DT-RT-03: `rethrowEditSepError` 全量错误码映射（`CANCELLED`/`ECANCELED`/`signal.aborted`/`ENOENT`/
 *   `EISDIR`/`ECONFLICT`/`EEDIT_NOOP`/`EINVAL`/`EEDIT_NOT_FOUND`/`EEDIT_MULTIPLE`/未映射错原样透传）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { SepError } from '@shuvix/exec-client'
import { createFileToolSuite, type FileToolDeps } from '@shuvix/agent-runtime'
import { executeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'

const state = vi.hoisted(() => ({
  rootDir: '',
  configDir: '',
  dataDir: '',
  workspaceDir: '',
  isRemote: false,
  isExternalDefaultExecd: false,
  runtimeEnvId: 'host' as string,
  expectedRemoteCwd: '/workspace/proj',
  remoteCwdFromEnv: undefined as string | undefined,
  mapGuestPathFromEnv: undefined as ((p: string) => string) | undefined,
  editTextMock: vi.fn(),
  resolveToolExecEnvMock: vi.fn(),
  enforcePathMock: vi.fn(async () => undefined),
  policyCheckHintMock: vi.fn((_path: string, _text: string): string | null => null),
  botScheduleHintMock: vi.fn((_path: string, _text: string): string | null => null),
  policyBotAccessHintMock: vi.fn((_path: string, _text: string): string | null => null)
}))

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }))
vi.mock('../../utils/paths', () => ({
  getShuvixConfigRoot: () => state.configDir,
  getDataDir: () => state.dataDir,
  getDefaultSkillsDir: () => join(state.configDir, 'skills'),
  getBuiltinKnowledgeDir: () => join(state.rootDir, 'builtin-knowledge'),
  getBuiltinAgentsDir: () => join(state.rootDir, 'builtin-agents'),
  getBuiltinSkillsDir: () => join(state.rootDir, 'builtin-skills'),
  getBuiltinPoliciesDir: () => join(state.rootDir, 'builtin-policies'),
  getBuiltinHooksDir: () => join(state.rootDir, 'builtin-hooks'),
  getToolResultsDir: () => join(state.dataDir, 'tool_results')
}))
vi.mock('../../utils/execd/defaultExecClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/execd/defaultExecClient')>()
  return {
    ...actual,
    isExternalDefaultExecd: () => state.isExternalDefaultExecd
  }
})
vi.mock('../toolExecEnv', () => ({
  isToolRemoteExecEnv: () => state.isRemote,
  toolRuntimeEnvId: () => state.runtimeEnvId,
  expectedToolRemoteCwd: () => state.expectedRemoteCwd,
  resolveToolExecEnv: (...args: unknown[]) => state.resolveToolExecEnvMock(...args)
}))
vi.mock('../../services/toolContext', () => ({
  resolveProjectConfig: () => ({ workingDirectory: state.workspaceDir }),
  getDesktopSecurityContext: () => ({
    enforcePath: state.enforcePathMock,
    enforceResource: vi.fn(async () => undefined),
    enforceLibrary: vi.fn(async () => undefined),
    enforceUrl: vi.fn(async () => undefined)
  }),
  isSessionDocument: () => false,
  TOOL_ABORTED: 'Aborted'
}))
vi.mock('../../services/resourceWiring', () => ({
  getDesktopResourceGateway: () => ({
    parse: () => null,
    hasKind: () => false
  })
}))
vi.mock('../../services/fileLibrary', () => ({
  describeLibraryItem: vi.fn(),
  forgetNoteLinks: vi.fn(),
  libraryFileOf: vi.fn(),
  recordNoteLinks: vi.fn(async () => undefined)
}))
vi.mock('../../services/knowledge/knowledgePaths', () => ({
  locateBundle: () => null,
  isBuiltinBundle: () => false
}))
vi.mock('../../services/policyCheckHint', () => ({
  policyCheckHint: (p: string, text: string) => state.policyCheckHintMock(p, text)
}))
vi.mock('../../services/botScheduleHint', () => ({
  botScheduleHint: (p: string, text: string) => state.botScheduleHintMock(p, text)
}))
vi.mock('../../services/botAccessHint', () => ({
  policyBotAccessHint: (p: string, text: string) => state.policyBotAccessHintMock(p, text)
}))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: vi.fn() } }))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

import { makeDesktopFileToolDeps } from '../fileToolDeps'
import { _resetAll } from '../../utils/toolUtils/fileTime'
import type { ToolContext } from '../../services/toolContext'

const SAMPLE_PREVIEW_RES = {
  diff: '-1 old\n+1 next',
  first_changed_line: 1,
  replacer_name: 'Exact',
  applied: false,
  content_sha256: 'a'.repeat(64),
  file_size: 10,
  mtime_ms: 1700000000000,
  is_shuvix_md: false
}

const SAMPLE_APPLY_RES = {
  diff: '-1 old\n+1 next',
  first_changed_line: 1,
  replacer_name: 'Exact',
  applied: true,
  content_sha256: 'b'.repeat(64),
  file_size: 11,
  mtime_ms: 1700000001000,
  is_shuvix_md: false
}

beforeAll(() => {
  state.rootDir = mkdtempSync(join(tmpdir(), 'shuvix-edit-routing-'))
  state.configDir = join(state.rootDir, 'config')
  state.dataDir = join(state.rootDir, 'data')
  state.workspaceDir = join(state.rootDir, 'workspace')
  mkdirSync(join(state.configDir, 'bots'), { recursive: true })
  mkdirSync(join(state.configDir, 'policies'), { recursive: true })
  mkdirSync(join(state.configDir, 'knowledge', 'default'), { recursive: true })
  mkdirSync(join(state.configDir, 'skills', 'demo'), { recursive: true })
  mkdirSync(state.dataDir, { recursive: true })
  mkdirSync(state.workspaceDir, { recursive: true })
})

afterAll(() => {
  rmSync(state.rootDir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
  _resetAll()
  state.isRemote = false
  state.isExternalDefaultExecd = false
  state.runtimeEnvId = HOST_ENVIRONMENT_ID
  state.expectedRemoteCwd = '/workspace/proj'
  state.remoteCwdFromEnv = undefined
  state.mapGuestPathFromEnv = undefined
  state.editTextMock.mockImplementation(async (_path: string, opts: { dryRun?: boolean }) =>
    opts.dryRun ? SAMPLE_PREVIEW_RES : SAMPLE_APPLY_RES
  )
  state.resolveToolExecEnvMock.mockImplementation(async () => ({
    isRemote: state.isRemote,
    remoteCwd: state.remoteCwdFromEnv,
    mapGuestPath: state.mapGuestPathFromEnv,
    client: { editText: state.editTextMock }
  }))
  state.policyCheckHintMock.mockReturnValue(null)
  state.botScheduleHintMock.mockReturnValue(null)
  state.policyBotAccessHintMock.mockReturnValue(null)
})

function makeDeps(sessionId = 'sess-edit-routing'): FileToolDeps {
  return makeDesktopFileToolDeps({ sessionId } as ToolContext)
}

describe('fileToolDeps editText 路由与控制面回落（DT-RT-01 ~ DT-RT-03）', () => {
  it('DT-RT-01 本机 / 双容器远端 / Unkernel 挂载三态路由与 skipPostAskMtimeCheck', async () => {
    const wsFile = join(state.workspaceDir, 'app.ts')

    // 1. 本机模式（isRemote=false, host）：skipPostAskMtimeCheck=false，工作区走 execClient.editText
    {
      state.isRemote = false
      state.runtimeEnvId = HOST_ENVIRONMENT_ID
      const deps = makeDeps('sess-local')
      expect(deps.editText!.skipPostAskMtimeCheck!()).toBe(false)

      const preview = await deps.editText!.preview(wsFile, {
        path: 'app.ts',
        oldText: 'old',
        newText: 'next'
      })
      expect(preview).toEqual({
        diff: '-1 old\n+1 next',
        firstChangedLine: 1,
        contentSha256: 'a'.repeat(64),
        isShuvixMd: false
      })
      expect(state.editTextMock).toHaveBeenCalledWith(wsFile, {
        oldText: 'old',
        newText: 'next',
        dryRun: true,
        signal: undefined
      })

      const applied = await deps.editText!.apply(wsFile, {
        path: 'app.ts',
        oldText: 'old',
        newText: 'next',
        expectedSha256: 'a'.repeat(64)
      })
      expect(applied).toEqual({
        diff: '-1 old\n+1 next',
        firstChangedLine: 1,
        mtimeMs: 1700000001000,
        isShuvixMd: false
      })
      expect(state.editTextMock).toHaveBeenLastCalledWith(wsFile, {
        oldText: 'old',
        newText: 'next',
        dryRun: false,
        expectedSha256: 'a'.repeat(64),
        signal: undefined
      })
    }

    // 2. 双容器远端（isRemote=true, host）：skipPostAskMtimeCheck=true，工作区直通 execClient.editText
    {
      vi.clearAllMocks()
      state.isRemote = true
      state.isExternalDefaultExecd = true
      state.runtimeEnvId = HOST_ENVIRONMENT_ID
      const deps = makeDeps('sess-dual')
      expect(deps.editText!.skipPostAskMtimeCheck!()).toBe(true)

      const remoteFile = '/workspace/proj/index.ts'
      const preview = await deps.editText!.preview(remoteFile, {
        path: 'index.ts',
        oldText: 'old',
        newText: 'next'
      })
      expect(preview?.contentSha256).toBe('a'.repeat(64))
      expect(state.editTextMock).toHaveBeenCalledWith(remoteFile, {
        oldText: 'old',
        newText: 'next',
        dryRun: true,
        signal: undefined
      })
    }

    // 3. Unkernel 挂载（isRemote=true, runtimeEnvId='uk-1'）：skipPostAskMtimeCheck=true，
    // 即使路径落在控制面目录形如 state.configDir/bots/daily.md 也不返回 null（mounted 绝不绕回宿主机控制面）
    {
      vi.clearAllMocks()
      state.isRemote = true
      state.runtimeEnvId = 'uk-1'
      state.remoteCwdFromEnv = '/workspace/mounted'
      state.mapGuestPathFromEnv = (p) => p.replace('/workspace/mounted', state.workspaceDir)
      const deps = makeDeps('sess-uk')
      expect(deps.editText!.skipPostAskMtimeCheck!()).toBe(true)

      const guestBotLikePath = join(state.configDir, 'bots', 'daily.md')
      const preview = await deps.editText!.preview(guestBotLikePath, {
        path: guestBotLikePath,
        oldText: 'old',
        newText: 'next'
      })
      expect(preview).not.toBeNull()
      expect(state.editTextMock).toHaveBeenCalledWith(guestBotLikePath, {
        oldText: 'old',
        newText: 'next',
        dryRun: true,
        signal: undefined
      })
      // resolveToolExecEnv 返回的 remoteCwd 与 mapGuestPath 生效
      expect(deps.resolvePath('sub/file.ts', 'write')).toBe('/workspace/mounted/sub/file.ts')
      await deps.security.enforcePath('write', '/workspace/mounted/sub/file.ts', {
        toolCallId: 'tc-uk',
        toolName: 'edit'
      })
      expect(state.enforcePathMock).toHaveBeenCalledWith(
        'write',
        join(state.workspaceDir, 'sub/file.ts'),
        expect.objectContaining({ toolCallId: 'tc-uk', toolName: 'edit' })
      )
    }

    // 4. 预取消 signal：preview 与 apply 均直接抛 TOOL_ABORTED，不调 resolveToolExecEnv
    {
      vi.clearAllMocks()
      const deps = makeDeps('sess-abort')
      const ac = new AbortController()
      ac.abort()
      await expect(
        deps.editText!.preview(wsFile, { path: 'app.ts', oldText: 'a', newText: 'b' }, ac.signal)
      ).rejects.toThrow('Aborted')
      await expect(
        deps.editText!.apply(
          wsFile,
          { path: 'app.ts', oldText: 'a', newText: 'b', expectedSha256: '0'.repeat(64) },
          ac.signal
        )
      ).rejects.toThrow('Aborted')
      expect(state.resolveToolExecEnvMock).not.toHaveBeenCalled()
    }
  })

  it('DT-RT-02 物理路径 editText 不再按 /config 前缀特判回落；shuvix:// 资源写走 ResourceGateway 而不碰 editText', async () => {
    const policyFile = join(state.configDir, 'policies', 'allow.md')
    const skillFile = join(state.configDir, 'skills', 'demo', 'SKILL.md')
    const wsFile = join(state.workspaceDir, 'main.ts')
    writeFileSync(policyFile, '# Policy\nOLD_RULE\n', 'utf8')
    writeFileSync(skillFile, '# Skill\nbody\n', 'utf8')

    // 1. 物理路径 preview 一律走会话执行环境的 editText 驱动（本机或双容器都不再用控制面前缀特判返回 null）
    for (const [isRemote, ext] of [
      [false, false],
      [true, true]
    ] as const) {
      vi.clearAllMocks()
      state.isRemote = isRemote
      state.isExternalDefaultExecd = ext
      state.runtimeEnvId = HOST_ENVIRONMENT_ID
      const deps = makeDeps('sess-rt2')
      for (const p of [wsFile, policyFile, skillFile]) {
        const preview = await deps.editText!.preview(p, { path: p, oldText: 'a', newText: 'b' })
        expect(preview).not.toBeNull()
      }
      expect(state.editTextMock).toHaveBeenCalledTimes(3)
    }

    // 2. shuvix://policy/<name> 资源写：走 ResourceGateway 写（Provider 回执 note 透传），editText 零调用
    vi.clearAllMocks()
    state.isRemote = true
    state.isExternalDefaultExecd = true
    state.runtimeEnvId = HOST_ENVIRONMENT_ID
    const { parseResourceUri } = await import('@shuvix/chat-protocol/resourceUri')
    let stored = '# Policy\nOLD_RULE\n'
    const resourcesWrite = vi.fn(async (_u: unknown, content: string) => {
      stored = content
      return { version: '200', note: 'RUN shuvix policy check' }
    })
    const deps = makeDeps('sess-rt2-res')
    deps.resources = {
      parse: (raw: string) => parseResourceUri(raw),
      hasKind: () => true,
      describe: async (u: { uri: string; kind: string; target: string }) => ({
        kind: 'policy',
        uri: u.uri,
        target: u.target,
        readonly: false,
        owned: false,
        enabled: true,
        displayLabel: u.uri
      }),
      stat: async () => ({
        isDirectory: false,
        size: stored.length,
        version: '100',
        readonly: false
      }),
      readTextLines: async function* () {
        for (const l of stored.split('\n')) yield l
      },
      readBytes: async () => new TextEncoder().encode(stored),
      list: async () => [],
      grep: async () => ({ matches: [], truncated: false }),
      write: resourcesWrite,
      move: async () => undefined,
      delete: async () => undefined,
      refuseUnreadOverwrite: () => false
    } as unknown as NonNullable<typeof deps.resources>

    const { write } = createFileToolSuite(deps)
    const res = await executeTool(write, 'tc-res-write', {
      path: 'shuvix://policy/allow',
      content: '# Policy\nNEW_RULE\n'
    })
    expect(res.isError).toBeFalsy()
    expect(resultText(res)).toContain('RUN shuvix policy check')
    expect(stored).toBe('# Policy\nNEW_RULE\n')
    expect(resourcesWrite).toHaveBeenCalledTimes(1)
    expect(state.editTextMock).not.toHaveBeenCalled()
  })

  it('DT-RT-03 rethrowEditSepError 全部错误码映射（preview 与 apply 两条路径均一致）', async () => {
    const deps = makeDeps('sess-errors')
    const portPath = join(state.workspaceDir, 'sample.ts')
    const displayPath = 'src/sample.ts'

    const invokeBoth = async (
      injectedErr: unknown,
      signal?: AbortSignal
    ): Promise<[unknown, unknown]> => {
      state.editTextMock.mockRejectedValueOnce(injectedErr)
      let previewErr: unknown
      try {
        await deps.editText!.preview(
          portPath,
          { path: displayPath, oldText: 'a', newText: 'b' },
          signal
        )
      } catch (e) {
        previewErr = e
      }

      state.editTextMock.mockRejectedValueOnce(injectedErr)
      let applyErr: unknown
      try {
        await deps.editText!.apply(
          portPath,
          { path: displayPath, oldText: 'a', newText: 'b', expectedSha256: '0'.repeat(64) },
          signal
        )
      } catch (e) {
        applyErr = e
      }
      return [previewErr, applyErr]
    }

    const mappedCases: Array<{ label: string; err: unknown; expectedMsg: string }> = [
      {
        label: 'CANCELLED',
        err: new SepError({ code: 'CANCELLED', message: 'cancelled' }),
        expectedMsg: 'Aborted'
      },
      {
        label: 'ECANCELED (plain error object)',
        err: Object.assign(new Error('canceled'), { code: 'ECANCELED' }),
        expectedMsg: 'Aborted'
      },
      {
        label: 'ENOENT',
        err: new SepError({ code: 'ENOENT', message: 'no such file' }),
        expectedMsg: `File not found: ${displayPath}`
      },
      {
        label: 'EISDIR',
        err: new SepError({ code: 'EISDIR', message: 'is a directory' }),
        expectedMsg: `File not found: ${displayPath}`
      },
      {
        label: 'ECONFLICT',
        err: new SepError({ code: 'ECONFLICT', message: 'hash mismatch' }),
        expectedMsg: `File ${displayPath} has been modified since it was last read; please read it again before modifying it.`
      },
      {
        label: 'EEDIT_NOOP',
        err: new SepError({ code: 'EEDIT_NOOP', message: 'identical' }),
        expectedMsg: `No change produced: ${displayPath} — newText is identical to oldText; provide a newText that differs.`
      },
      {
        label: 'EINVAL',
        err: new SepError({ code: 'EINVAL', message: 'oldText is empty.' }),
        expectedMsg: `${displayPath}: oldText is empty.`
      },
      {
        label: 'EEDIT_NOT_FOUND',
        err: new SepError({ code: 'EEDIT_NOT_FOUND', message: 'No match found.' }),
        expectedMsg: `${displayPath}: No match found.`
      },
      {
        label: 'EEDIT_MULTIPLE',
        err: new SepError({ code: 'EEDIT_MULTIPLE', message: 'Found 3 matches.' }),
        expectedMsg: `${displayPath}: Found 3 matches.`
      }
    ]

    for (const tc of mappedCases) {
      const [pErr, aErr] = await invokeBoth(tc.err)
      expect((pErr as Error)?.message, `preview ${tc.label}`).toBe(tc.expectedMsg)
      expect((aErr as Error)?.message, `apply ${tc.label}`).toBe(tc.expectedMsg)
    }

    // 在途 signal abort（即便底层返回了普通 EIO / 非 CANCELLED 错，只要 signal.aborted 也归一为 TOOL_ABORTED）
    {
      const ac = new AbortController()
      state.editTextMock.mockImplementationOnce(async () => {
        ac.abort()
        throw new SepError({ code: 'EIO', message: 'interrupted' })
      })
      await expect(
        deps.editText!.preview(
          portPath,
          { path: displayPath, oldText: 'a', newText: 'b' },
          ac.signal
        )
      ).rejects.toThrow('Aborted')
    }

    // 未映射的 SEP 错误（如 EFBIG / EACCES / EIO）原样透传 SepError 实例
    for (const rawCode of ['EFBIG', 'EACCES', 'EIO'] as const) {
      const original = new SepError({ code: rawCode, message: `raw:${rawCode}` })
      const [pErr, aErr] = await invokeBoth(original)
      expect(pErr, `preview passthrough ${rawCode}`).toBe(original)
      expect(aErr, `apply passthrough ${rawCode}`).toBe(original)
    }
  })
})
