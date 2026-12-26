import { describe, expect, it, vi } from 'vitest'
import { createKnowledgePaths, createMemoryRegistryFs, posixJoin } from '@shuvix/agent-runtime'
import type { Session } from '@shuvix/app-storage'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import {
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_USER_PROJECT_ID
} from '@shuvix/chat-protocol/knowledge'
import {
  REGISTRY_NOTE_PROJECT_IDS,
  type RegistryNoteKind
} from '@shuvix/chat-protocol/registryNotes'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID
} from '@shuvix/chat-protocol/skillNotes'
import { TRACKING_PROJECT_ID } from '@shuvix/chat-protocol/trackingNotes'
import type { ExecClient } from '@shuvix/exec-client'
import type { IosKnowledgeRuntime } from '../iosKnowledgeRuntime'
import type { IosUserRegistries } from '../iosUserRegistries'
import {
  IOS_BUILTIN_NOTE_PREFIX,
  readIosBuiltinAgentMd,
  readIosBuiltinHookMd,
  readIosBuiltinNote,
  readIosBuiltinPolicyMd,
  readIosBuiltinSkillMd
} from '../iosBuiltinRegistries'
import {
  readMobileFile,
  resolveRegistryNoteForSession,
  resolveSafeSkillNoteRelPath,
  writeMobileFile,
  type NoteRouterDeps
} from '../bridge/noteRouter'
import { decodeUtf8, encodeUtf8 } from '../bridge/types'

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    title: 'Note',
    projectId: null,
    parentId: null,
    settings: {},
    createdAt: 1000,
    updatedAt: 1000,
    lastActiveAt: 1000,
    ...overrides
  }
}

interface TestRig {
  deps: NoteRouterDeps
  sessions: Map<string, Session>
  registryFs: ReturnType<typeof createMemoryRegistryFs>
  execFiles: Map<string, Uint8Array>
  mocks: {
    writeTextSpy: ReturnType<typeof vi.spyOn>
    flush: ReturnType<typeof vi.fn<() => Promise<void>>>
    botNoteWriting: ReturnType<typeof vi.fn<(relPath: string) => void>>
    botNoteWritten: ReturnType<typeof vi.fn<() => void>>
    policyInvalidate: ReturnType<typeof vi.fn<() => void>>
    hookInvalidateScan: ReturnType<typeof vi.fn<() => void>>
    skillNoteFileWritten: ReturnType<typeof vi.fn<(relPath: string) => void>>
    notifyKnowledgeFileChanged: ReturnType<
      typeof vi.fn<(absPath: string, event: { kind: 'write' }) => void>
    >
    readBytes: ReturnType<
      typeof vi.fn<(path: string, offset: number, length: number) => Promise<{ data: Uint8Array }>>
    >
    writeBytes: ReturnType<
      typeof vi.fn<
        (path: string, data: Uint8Array, opts?: { createDirs?: boolean }) => Promise<void>
      >
    >
    getHostExecClient: ReturnType<typeof vi.fn<() => Promise<ExecClient>>>
    notifyRegistryNoteWritten: ReturnType<typeof vi.fn<NoteRouterDeps['notifyRegistryNoteWritten']>>
    flushBotRenames: ReturnType<typeof vi.fn<() => Promise<void>>>
  }
}

function makeRig(
  opts: {
    sessions?: Session[]
    registryFiles?: Record<string, string>
    execFiles?: Record<string, string>
    language?: string
    hostBaseAbs?: string
  } = {}
): TestRig {
  const language = opts.language ?? 'zh'
  const hostBaseAbs = opts.hostBaseAbs ?? '/documents/shuvix'
  const sessions = new Map<string, Session>((opts.sessions ?? []).map((s) => [s.id, s]))

  const registryFs = createMemoryRegistryFs()
  for (const [k, v] of Object.entries(opts.registryFiles ?? {})) {
    registryFs.writeText(k, v)
  }
  const writeTextSpy = vi.spyOn(registryFs, 'writeText')

  const flush = vi.fn<() => Promise<void>>(async () => undefined)
  const botNoteWriting = vi.fn<(relPath: string) => void>()
  const botNoteWritten = vi.fn<() => void>()
  const policyInvalidate = vi.fn<() => void>()
  const hookInvalidateScan = vi.fn<() => void>()
  const skillNoteFileWritten = vi.fn<(relPath: string) => void>()

  const userRegistriesObj = {
    fs: registryFs,
    flush,
    bots: { noteWriting: botNoteWriting, noteWritten: botNoteWritten },
    policies: { invalidate: policyInvalidate },
    hooks: { invalidateScan: hookInvalidateScan },
    skills: { noteFileWritten: skillNoteFileWritten }
  } as unknown as IosUserRegistries

  const userRoot = posixJoin(hostBaseAbs, 'knowledge')
  const shuvixRoot = posixJoin(hostBaseAbs, 'knowledge-shuvix')
  const builtinRoot = posixJoin(hostBaseAbs, '.shuvix-knowledge-builtin')
  const knowledgePaths = createKnowledgePaths({
    getUserRoot: () => userRoot,
    getShuvixRoot: () => shuvixRoot,
    getBuiltinRoot: () => builtinRoot,
    join: posixJoin,
    dirExists: (p) => p === posixJoin(builtinRoot, 'shuvix', 'zh'),
    language: () => language,
    builtinDisplayName: () => 'ShuviX'
  })
  const notifyKnowledgeFileChanged = vi.fn<(absPath: string, event: { kind: 'write' }) => void>()
  const knowledgeRuntime = {
    hostBaseAbs,
    core: {
      paths: knowledgePaths,
      notifyKnowledgeFileChanged
    }
  } as unknown as IosKnowledgeRuntime

  const execFiles = new Map<string, Uint8Array>()
  for (const [k, v] of Object.entries(opts.execFiles ?? {})) {
    execFiles.set(k, encodeUtf8(v))
  }

  const readBytes = vi.fn<
    (path: string, offset: number, length: number) => Promise<{ data: Uint8Array }>
  >(async (path) => {
    const data = execFiles.get(path)
    if (!data) throw new Error(`ENOENT: ${path}`)
    return { data }
  })
  const writeBytes = vi.fn<
    (path: string, data: Uint8Array, opts?: { createDirs?: boolean }) => Promise<void>
  >(async (path, data) => {
    execFiles.set(path, data)
  })
  const execClient = { readBytes, writeBytes } as unknown as ExecClient
  const getHostExecClient = vi.fn<() => Promise<ExecClient>>(async () => execClient)

  const notifyRegistryNoteWritten = vi.fn<NoteRouterDeps['notifyRegistryNoteWritten']>()
  const flushBotRenames = vi.fn<() => Promise<void>>(async () => undefined)

  const deps: NoteRouterDeps = {
    getLanguage: () => language,
    getSession: (id) => sessions.get(id),
    userRegistries: () => userRegistriesObj,
    getKnowledgeRuntime: () => knowledgeRuntime,
    ensureKnowledgeRuntime: async () => knowledgeRuntime,
    getHostExecClient,
    getShuvixPath: () => hostBaseAbs,
    getProjectsPath: () => '/documents/Projects',
    workspaceDirForSession: (sid) => `/temp_workspace/${sid}`,
    mapGuestPathToHost: (_sid, p) => p,
    notifyRegistryNoteWritten,
    flushBotRenames
  }

  return {
    deps,
    sessions,
    registryFs,
    execFiles,
    mocks: {
      writeTextSpy,
      flush,
      botNoteWriting,
      botNoteWritten,
      policyInvalidate,
      hookInvalidateScan,
      skillNoteFileWritten,
      notifyKnowledgeFileChanged,
      readBytes,
      writeBytes,
      getHostExecClient,
      notifyRegistryNoteWritten,
      flushBotRenames
    }
  }
}

describe('ios/bridge/noteRouter', () => {
  it('NR-01 resolveSafeSkillNoteRelPath 放行合法路径（含子目录与前导 /），拦截反斜杠/../点段/隐藏文件/单段/空段/跨目录/空 sessionNotebookPath', () => {
    // 合法路径
    expect(resolveSafeSkillNoteRelPath('my-skill/SKILL.md', 'my-skill/SKILL.md')).toBe(
      'my-skill/SKILL.md'
    )
    expect(resolveSafeSkillNoteRelPath('my-skill/SKILL.md', '/my-skill/SKILL.md')).toBe(
      'my-skill/SKILL.md'
    )
    expect(
      resolveSafeSkillNoteRelPath('my-skill/SKILL.md', '///my-skill/references/guide.md')
    ).toBe('my-skill/references/guide.md')

    // 非法路径全拦截
    const badPaths = [
      'my-skill\\SKILL.md', // 反斜杠
      'my-skill/../other/SKILL.md', // ..
      'my-skill/..', // ..
      'my-skill/./SKILL.md', // 点段
      'my-skill/.hidden.md', // 隐藏文件
      'my-skill/.secret/a.md', // 隐藏子目录
      '.my-skill/SKILL.md', // 隐藏顶层目录
      'my-skill', // 单段
      '/my-skill', // 剥前导 / 后单段
      'my-skill//SKILL.md', // 空段
      'my-skill/SKILL.md/', // 尾部空段
      '', // 空串
      '/', // 仅斜杠
      'other-skill/SKILL.md' // 跨技能目录
    ]
    for (const p of badPaths) {
      expect(resolveSafeSkillNoteRelPath('my-skill/SKILL.md', p), p).toBeNull()
    }

    // 空 sessionNotebookPath / 无法拆出非空 ownDir（缺陷 #3 修复验证）
    expect(resolveSafeSkillNoteRelPath(undefined, 'my-skill/SKILL.md')).toBeNull()
    expect(resolveSafeSkillNoteRelPath('', 'my-skill/SKILL.md')).toBeNull()
    expect(resolveSafeSkillNoteRelPath('/SKILL.md', 'my-skill/SKILL.md')).toBeNull()
  })

  it('NR-02 resolveRegistryNoteForSession 兼容旧 ios-builtin://（校验文件名）与全部 7 个 REGISTRY_NOTE_PROJECT_IDS，拒绝非法项目/路径', () => {
    // 1. 旧版 ios-builtin:// 合法四类
    for (const [kind, fileName] of [
      ['agent', 'work.zh.md'],
      ['policy', 'ask-on-command.zh.md'],
      ['hook', 'auto-title.zh.md'],
      ['bot', 'daily']
    ] as const) {
      const legacyUri = `${IOS_BUILTIN_NOTE_PREFIX}${kind}/${fileName}`
      const resolved = resolveRegistryNoteForSession(
        makeSession({
          projectId: REGISTRY_NOTE_PROJECT_IDS.bot,
          settings: { notebookPath: legacyUri }
        })
      )
      expect(resolved, legacyUri).toEqual({
        kind,
        builtin: true,
        fileName,
        relPath: '',
        legacyUri
      })
    }

    // 旧版 ios-builtin:// 非法 URI / 文件名拒绝（缺陷 #3 修复验证）
    for (const badUri of [
      `${IOS_BUILTIN_NOTE_PREFIX}agent`, // 无斜杠
      `${IOS_BUILTIN_NOTE_PREFIX}unknown/foo.md`, // 未知 kind
      `${IOS_BUILTIN_NOTE_PREFIX}agent/`, // 空文件名
      `${IOS_BUILTIN_NOTE_PREFIX}agent/sub/a.md`, // 子路径
      `${IOS_BUILTIN_NOTE_PREFIX}agent/a\\b.md`, // 反斜杠
      `${IOS_BUILTIN_NOTE_PREFIX}agent/.hidden.md`, // 点文件
      `${IOS_BUILTIN_NOTE_PREFIX}agent/..`, // ..
      `${IOS_BUILTIN_NOTE_PREFIX}agent/a..b.md` // 含 ..
    ]) {
      expect(
        resolveRegistryNoteForSession(makeSession({ settings: { notebookPath: badUri } })),
        badUri
      ).toBeNull()
    }

    // 2. 全部 7 个 REGISTRY_NOTE_PROJECT_IDS
    const expectedMatrix: Array<{
      regKind: RegistryNoteKind
      kind: 'agent' | 'policy' | 'hook' | 'bot'
      builtin: boolean
      fileName: string
      relPath: string
    }> = [
      {
        regKind: 'agent',
        kind: 'agent',
        builtin: false,
        fileName: 'my.md',
        relPath: 'agents/my.md'
      },
      {
        regKind: 'agentBuiltin',
        kind: 'agent',
        builtin: true,
        fileName: 'work.zh.md',
        relPath: ''
      },
      {
        regKind: 'policy',
        kind: 'policy',
        builtin: false,
        fileName: 'allow.md',
        relPath: 'policies/allow.md'
      },
      {
        regKind: 'policyBuiltin',
        kind: 'policy',
        builtin: true,
        fileName: 'ask-on-command.zh.md',
        relPath: ''
      },
      { regKind: 'hook', kind: 'hook', builtin: false, fileName: 'h.md', relPath: 'hooks/h.md' },
      {
        regKind: 'hookBuiltin',
        kind: 'hook',
        builtin: true,
        fileName: 'auto-title.zh.md',
        relPath: ''
      },
      {
        regKind: 'bot',
        kind: 'bot',
        builtin: false,
        fileName: 'helper.md',
        relPath: 'bots/helper.md'
      }
    ]

    for (const row of expectedMatrix) {
      const s = makeSession({
        projectId: REGISTRY_NOTE_PROJECT_IDS[row.regKind],
        settings: { notebookPath: row.fileName }
      })
      expect(resolveRegistryNoteForSession(s), row.regKind).toEqual({
        kind: row.kind,
        builtin: row.builtin,
        fileName: row.fileName,
        relPath: row.relPath
      })
    }

    // 3. 拒绝 undefined、无 notebookPath、非注册表项目、点文件、子路径、非 .md
    expect(resolveRegistryNoteForSession(undefined)).toBeNull()
    expect(
      resolveRegistryNoteForSession(
        makeSession({ projectId: REGISTRY_NOTE_PROJECT_IDS.agent, settings: {} })
      )
    ).toBeNull()
    expect(
      resolveRegistryNoteForSession(
        makeSession({ projectId: 'normal-project', settings: { notebookPath: 'a.md' } })
      )
    ).toBeNull()
    expect(
      resolveRegistryNoteForSession(
        makeSession({ projectId: TRACKING_PROJECT_ID, settings: { notebookPath: 'a.md' } })
      )
    ).toBeNull()
    for (const badNote of ['.secret.md', 'sub/a.md', 'sub\\a.md', 'readme.txt', 'noext']) {
      expect(
        resolveRegistryNoteForSession(
          makeSession({
            projectId: REGISTRY_NOTE_PROJECT_IDS.agent,
            settings: { notebookPath: badNote }
          })
        ),
        badNote
      ).toBeNull()
    }
  })

  it('NR-03 readMobileFile 覆盖 8 类承载路由成功路径 + 内置知识库 execClient 失败回退随包内联文案', async () => {
    const sAgentUser = makeSession({
      id: 's-agent-u',
      projectId: REGISTRY_NOTE_PROJECT_IDS.agent,
      settings: { notebookPath: 'custom.md' }
    })
    const sAgentBuiltin = makeSession({
      id: 's-agent-b',
      projectId: REGISTRY_NOTE_PROJECT_IDS.agentBuiltin,
      settings: { notebookPath: 'work.zh.md' }
    })
    const sPolicyBuiltin = makeSession({
      id: 's-policy-b',
      projectId: REGISTRY_NOTE_PROJECT_IDS.policyBuiltin,
      settings: { notebookPath: 'ask-on-command.zh.md' }
    })
    const sHookBuiltin = makeSession({
      id: 's-hook-b',
      projectId: REGISTRY_NOTE_PROJECT_IDS.hookBuiltin,
      settings: { notebookPath: 'auto-title.zh.md' }
    })
    const sLegacySession = makeSession({
      id: 's-legacy',
      projectId: REGISTRY_NOTE_PROJECT_IDS.agentBuiltin,
      settings: { notebookPath: `${IOS_BUILTIN_NOTE_PREFIX}agent/work` }
    })
    const sSkillBuiltin = makeSession({
      id: 's-skill-b',
      projectId: SKILL_BUILTIN_PROJECT_ID,
      settings: { notebookPath: 'drawing/SKILL.md' }
    })
    const sSkillUser = makeSession({
      id: 's-skill-u',
      projectId: SKILL_DEFAULT_PROJECT_ID,
      settings: { notebookPath: 'my-skill/SKILL.md' }
    })
    const sTracking = makeSession({
      id: 's-tracking',
      projectId: TRACKING_PROJECT_ID,
      settings: { notebookPath: 'release.md' }
    })
    const sDaily = makeSession({
      id: 's-daily',
      projectId: DAILY_PROJECT_ID,
      settings: { notebookPath: '2026-12-26.md' }
    })
    const sKbProject = makeSession({
      id: 's-kb-proj',
      projectId: KNOWLEDGE_PROJECT_ID,
      settings: { notebookPath: 'projects/p1/arch.md' }
    })
    const sKbUser = makeSession({
      id: 's-kb-user',
      projectId: KNOWLEDGE_USER_PROJECT_ID,
      settings: { notebookPath: 'notes/idea.md' }
    })
    const sKbBuiltin = makeSession({
      id: 's-kb-builtin',
      projectId: KNOWLEDGE_BUILTIN_PROJECT_ID,
      settings: { notebookPath: 'agent-md.md' }
    })
    const sNormal = makeSession({
      id: 's-normal',
      projectId: 'proj-normal'
    })

    const rig = makeRig({
      sessions: [
        sAgentUser,
        sAgentBuiltin,
        sPolicyBuiltin,
        sHookBuiltin,
        sLegacySession,
        sSkillBuiltin,
        sSkillUser,
        sTracking,
        sDaily,
        sKbProject,
        sKbUser,
        sKbBuiltin,
        sNormal
      ],
      registryFiles: {
        'agents/custom.md': '# Custom Agent\nLine 2',
        'skills/my-skill/SKILL.md': '# My Skill',
        'skills/my-skill/references/tips.txt': 'some tips',
        'tracking/release.md': '# Release Tracking',
        'daily/2026-12-26.md': '## 今天做了什么\n- 测试'
      },
      execFiles: {
        '/documents/shuvix/knowledge-shuvix/projects/p1/arch.md': '# Arch Doc',
        '/documents/shuvix/knowledge/notes/idea.md': '# Idea Note',
        '/documents/shuvix/.shuvix-knowledge-builtin/shuvix/zh/agent-md.md': '# Disk Builtin KB',
        '/documents/shuvix/knowledge/direct/file.md': '# Direct KB Prefix',
        '/temp_workspace/s-normal/src/app.ts': 'export const x = 1\n',
        '/documents/Projects/readme.md': '# Root Readme'
      }
    })

    // 1. 直接 ios-builtin:// 路径 & 旧版 legacyUri 会话
    const rBuiltinDirect = await readMobileFile(rig.deps, {
      path: `${IOS_BUILTIN_NOTE_PREFIX}agent/work`
    })
    expect(rBuiltinDirect).toMatchObject({
      kind: 'text',
      content: readIosBuiltinNote(`${IOS_BUILTIN_NOTE_PREFIX}agent/work`, 'zh')
    })

    const rLegacySess = await readMobileFile(rig.deps, {
      sessionId: 's-legacy',
      path: 'work'
    })
    expect(rLegacySess).toMatchObject({
      kind: 'text',
      content: readIosBuiltinNote(`${IOS_BUILTIN_NOTE_PREFIX}agent/work`, 'zh')
    })

    // 2. 注册表（用户 + 内置 agent/policy/hook），用户支持 fileName 与 relPath
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-agent-u', path: 'custom.md' })
    ).toMatchObject({ kind: 'text', content: '# Custom Agent\nLine 2', lines: 2, ext: 'md' })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-agent-u', path: 'agents/custom.md' })
    ).toMatchObject({ kind: 'text', content: '# Custom Agent\nLine 2' })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-agent-b', path: 'work.zh.md' })
    ).toMatchObject({ kind: 'text', content: readIosBuiltinAgentMd('work.zh.md') })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-policy-b', path: 'ask-on-command.zh.md' })
    ).toMatchObject({ kind: 'text', content: readIosBuiltinPolicyMd('ask-on-command.zh.md') })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-hook-b', path: 'auto-title.zh.md' })
    ).toMatchObject({ kind: 'text', content: readIosBuiltinHookMd('auto-title.zh.md') })

    // 3. 内置技能
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-skill-b', path: 'drawing/SKILL.md' })
    ).toMatchObject({ kind: 'text', content: readIosBuiltinSkillMd('drawing', 'zh') })

    // 4. 用户技能（主文件 + 伴随文件）
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-skill-u', path: 'my-skill/SKILL.md' })
    ).toMatchObject({ kind: 'text', content: '# My Skill', ext: 'md' })
    expect(
      await readMobileFile(rig.deps, {
        sessionId: 's-skill-u',
        path: 'my-skill/references/tips.txt'
      })
    ).toMatchObject({ kind: 'text', content: 'some tips', ext: 'txt' })

    // 5. 跟踪项
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-tracking', path: 'release.md' })
    ).toMatchObject({ kind: 'text', content: '# Release Tracking' })

    // 6. 日报
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-daily', path: '2026-12-26.md' })
    ).toMatchObject({ kind: 'text', content: '## 今天做了什么\n- 测试' })

    // 7. 知识库三承载（项目库 / 用户库 / 内置库磁盘命中 + 内置库 execClient 失败回退随包内联文案）
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-kb-proj', path: 'projects/p1/arch.md' })
    ).toMatchObject({
      kind: 'text',
      path: '/documents/shuvix/knowledge-shuvix/projects/p1/arch.md',
      content: '# Arch Doc',
      ext: 'md'
    })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-kb-user', path: 'notes/idea.md' })
    ).toMatchObject({
      kind: 'text',
      path: '/documents/shuvix/knowledge/notes/idea.md',
      content: '# Idea Note'
    })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-kb-builtin', path: 'agent-md.md' })
    ).toMatchObject({
      kind: 'text',
      path: '/documents/shuvix/.shuvix-knowledge-builtin/shuvix/zh/agent-md.md',
      content: '# Disk Builtin KB'
    })

    // 内置知识库 execClient 读失败 -> 回退随包内联文案
    rig.mocks.readBytes.mockRejectedValueOnce(new Error('execd offline'))
    const expectedBundled = readIosBuiltinNote(
      `${IOS_BUILTIN_NOTE_PREFIX}knowledge/agent-md.md`,
      'zh'
    )
    expect(expectedBundled).not.toBeNull()
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-kb-builtin', path: 'agent-md.md' })
    ).toMatchObject({
      kind: 'text',
      path: 'agent-md.md',
      content: expectedBundled
    })

    // 8. 直连知识库前缀路径 & 普通工作区兜底（有/无 sessionId）
    expect(await readMobileFile(rig.deps, { path: 'knowledge/direct/file.md' })).toMatchObject({
      kind: 'text',
      path: '/documents/shuvix/knowledge/direct/file.md',
      content: '# Direct KB Prefix'
    })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-normal', path: 'src/app.ts' })
    ).toMatchObject({
      kind: 'text',
      path: '/temp_workspace/s-normal/src/app.ts',
      content: 'export const x = 1\n',
      ext: 'ts'
    })
    expect(await readMobileFile(rig.deps, { path: 'readme.md' })).toMatchObject({
      kind: 'text',
      path: '/documents/Projects/readme.md',
      content: '# Root Readme'
    })
  })

  it('NR-04 readMobileFile fail-closed 拦截：注册表空串/不匹配/非法 notebookPath、内置技能非 SKILL.md、跟踪/日报/知识库不匹配与 knowledge/.. 越界', async () => {
    const rig = makeRig({
      sessions: [
        makeSession({
          id: 's-reg-u',
          projectId: REGISTRY_NOTE_PROJECT_IDS.agent,
          settings: { notebookPath: 'a.md' }
        }),
        makeSession({
          id: 's-reg-b',
          projectId: REGISTRY_NOTE_PROJECT_IDS.agentBuiltin,
          settings: { notebookPath: 'work.zh.md' }
        }),
        makeSession({
          id: 's-reg-bad-nb',
          projectId: REGISTRY_NOTE_PROJECT_IDS.policy,
          settings: { notebookPath: '../escape.md' }
        }),
        makeSession({
          id: 's-skill-b',
          projectId: SKILL_BUILTIN_PROJECT_ID,
          settings: { notebookPath: 'drawing/SKILL.md' }
        }),
        makeSession({
          id: 's-track-ok',
          projectId: TRACKING_PROJECT_ID,
          settings: { notebookPath: 'ok.md' }
        }),
        makeSession({
          id: 's-track-bad',
          projectId: TRACKING_PROJECT_ID,
          settings: { notebookPath: '../bad.md' }
        }),
        makeSession({
          id: 's-daily-ok',
          projectId: DAILY_PROJECT_ID,
          settings: { notebookPath: '2026-12-26.md' }
        }),
        makeSession({
          id: 's-daily-bad',
          projectId: DAILY_PROJECT_ID,
          settings: { notebookPath: 'not-a-date.md' }
        }),
        makeSession({
          id: 's-kb-proj',
          projectId: KNOWLEDGE_PROJECT_ID,
          settings: { notebookPath: 'projects/p1/a.md' }
        })
      ],
      registryFiles: {
        'agents/a.md': '# A',
        'agents/b.md': '# B',
        'tracking/ok.md': '# OK',
        'daily/2026-12-26.md': '# Day'
      }
    })

    // 1. 注册表不匹配路径 & 空串 path: ''（含内置注册表 relPath === ''，缺陷 #2 修复验证）
    for (const [sid, p] of [
      ['s-reg-u', ''],
      ['s-reg-u', 'b.md'],
      ['s-reg-u', 'agents/b.md'],
      ['s-reg-b', ''],
      ['s-reg-b', 'chat.zh.md']
    ]) {
      expect(await readMobileFile(rig.deps, { sessionId: sid, path: p }), `${sid}:${p}`).toEqual({
        kind: 'error',
        path: p,
        message: 'Path does not match registry note'
      })
    }

    // 2. 注册表承载项目非法 notebookPath fail-closed，不穿透到工作区（缺陷 #3 修复验证）
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-reg-bad-nb', path: '../escape.md' })
    ).toEqual({
      kind: 'error',
      path: '../escape.md',
      message: 'Invalid registry note'
    })

    // 3. 内置技能非 SKILL.md 或跨目录
    for (const badSkill of ['drawing/references/a.md', 'tracking/SKILL.md', '../escape/SKILL.md']) {
      expect(
        await readMobileFile(rig.deps, { sessionId: 's-skill-b', path: badSkill }),
        badSkill
      ).toEqual({
        kind: 'error',
        path: badSkill,
        message: 'Invalid builtin skill path'
      })
    }

    // 4. 跟踪项非法或不匹配路径
    expect(await readMobileFile(rig.deps, { sessionId: 's-track-ok', path: 'other.md' })).toEqual({
      kind: 'error',
      path: 'other.md',
      message: 'Invalid tracking note path'
    })
    expect(await readMobileFile(rig.deps, { sessionId: 's-track-bad', path: '../bad.md' })).toEqual(
      {
        kind: 'error',
        path: '../bad.md',
        message: 'Invalid tracking note path'
      }
    )

    // 5. 日报非法或不匹配路径
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-daily-ok', path: '2026-12-25.md' })
    ).toEqual({
      kind: 'error',
      path: '2026-12-25.md',
      message: 'Invalid daily report path'
    })
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-daily-bad', path: 'not-a-date.md' })
    ).toEqual({
      kind: 'error',
      path: 'not-a-date.md',
      message: 'Invalid daily report path'
    })

    // 6. 知识库不匹配路径
    expect(
      await readMobileFile(rig.deps, { sessionId: 's-kb-proj', path: 'projects/p1/other.md' })
    ).toEqual({
      kind: 'error',
      path: 'projects/p1/other.md',
      message: 'Invalid knowledge note path'
    })

    // 7. 直连知识库前缀目录穿越
    for (const escapePath of [
      'knowledge/../../etc/passwd',
      'projects/../../etc/passwd',
      'bots/../../etc/passwd'
    ]) {
      expect(await readMobileFile(rig.deps, { path: escapePath }), escapePath).toEqual({
        kind: 'error',
        path: escapePath,
        message: 'Invalid knowledge path'
      })
    }

    // 所有 fail-closed 拦截均未触达宿主机 execClient
    expect(rig.mocks.getHostExecClient).not.toHaveBeenCalled()
    expect(rig.mocks.readBytes).not.toHaveBeenCalled()
  })

  it('NR-05 writeMobileFile 全面拒绝只读内置承载（ios-builtin://、旧 bot/daily 会话、三大 builtin 注册表、内置技能与内置知识库），不触任何写端口', async () => {
    const rig = makeRig({
      sessions: [
        makeSession({
          id: 's-legacy-bot',
          projectId: REGISTRY_NOTE_PROJECT_IDS.bot,
          settings: { notebookPath: `${IOS_BUILTIN_NOTE_PREFIX}bot/daily` }
        }),
        makeSession({
          id: 's-agent-b',
          projectId: REGISTRY_NOTE_PROJECT_IDS.agentBuiltin,
          settings: { notebookPath: 'work.zh.md' }
        }),
        makeSession({
          id: 's-policy-b',
          projectId: REGISTRY_NOTE_PROJECT_IDS.policyBuiltin,
          settings: { notebookPath: 'ask-on-command.zh.md' }
        }),
        makeSession({
          id: 's-hook-b',
          projectId: REGISTRY_NOTE_PROJECT_IDS.hookBuiltin,
          settings: { notebookPath: 'auto-title.zh.md' }
        }),
        makeSession({
          id: 's-skill-b',
          projectId: SKILL_BUILTIN_PROJECT_ID,
          settings: { notebookPath: 'drawing/SKILL.md' }
        }),
        makeSession({
          id: 's-kb-b',
          projectId: KNOWLEDGE_BUILTIN_PROJECT_ID,
          settings: { notebookPath: 'agent-md.md' }
        })
      ]
    })

    const readonlyAttempts: Array<{ label: string; sessionId?: string; path: string }> = [
      { label: 'direct ios-builtin:// path', path: `${IOS_BUILTIN_NOTE_PREFIX}agent/work` },
      { label: 'legacy ios-builtin://bot/daily session', sessionId: 's-legacy-bot', path: 'daily' },
      { label: 'agentBuiltin', sessionId: 's-agent-b', path: 'work.zh.md' },
      { label: 'policyBuiltin', sessionId: 's-policy-b', path: 'ask-on-command.zh.md' },
      { label: 'hookBuiltin', sessionId: 's-hook-b', path: 'auto-title.zh.md' },
      { label: 'SKILL_BUILTIN_PROJECT_ID', sessionId: 's-skill-b', path: 'drawing/SKILL.md' },
      { label: 'KNOWLEDGE_BUILTIN_PROJECT_ID', sessionId: 's-kb-b', path: 'agent-md.md' }
    ]

    for (const attempt of readonlyAttempts) {
      await expect(
        writeMobileFile(rig.deps, {
          sessionId: attempt.sessionId,
          path: attempt.path,
          content: 'malicious overwrite'
        }),
        attempt.label
      ).resolves.toEqual({ ok: false, error: 'Built-in notes are read-only' })
    }

    expect(rig.mocks.writeTextSpy).not.toHaveBeenCalled()
    expect(rig.mocks.flush).not.toHaveBeenCalled()
    expect(rig.mocks.botNoteWriting).not.toHaveBeenCalled()
    expect(rig.mocks.botNoteWritten).not.toHaveBeenCalled()
    expect(rig.mocks.flushBotRenames).not.toHaveBeenCalled()
    expect(rig.mocks.notifyRegistryNoteWritten).not.toHaveBeenCalled()
    expect(rig.mocks.getHostExecClient).not.toHaveBeenCalled()
    expect(rig.mocks.writeBytes).not.toHaveBeenCalled()
    expect(rig.mocks.notifyKnowledgeFileChanged).not.toHaveBeenCalled()
  })

  it('NR-06 writeMobileFile 可写承载写后副作用（bot/policy/hook/agent/tracking/daily/skill/知识库）与不匹配/越界路径 fail-closed', async () => {
    const rig = makeRig({
      sessions: [
        makeSession({
          id: 's-bot',
          projectId: REGISTRY_NOTE_PROJECT_IDS.bot,
          settings: { notebookPath: 'helper.md' }
        }),
        makeSession({
          id: 's-policy',
          projectId: REGISTRY_NOTE_PROJECT_IDS.policy,
          settings: { notebookPath: 'allow.md' }
        }),
        makeSession({
          id: 's-hook',
          projectId: REGISTRY_NOTE_PROJECT_IDS.hook,
          settings: { notebookPath: 'on-turn.md' }
        }),
        makeSession({
          id: 's-agent',
          projectId: REGISTRY_NOTE_PROJECT_IDS.agent,
          settings: { notebookPath: 'coder.md' }
        }),
        makeSession({
          id: 's-reg-bad',
          projectId: REGISTRY_NOTE_PROJECT_IDS.agent,
          settings: { notebookPath: '../evil.md' }
        }),
        makeSession({
          id: 's-track',
          projectId: TRACKING_PROJECT_ID,
          settings: { notebookPath: 'q4.md' }
        }),
        makeSession({
          id: 's-daily',
          projectId: DAILY_PROJECT_ID,
          settings: { notebookPath: '2026-12-26.md' }
        }),
        makeSession({
          id: 's-skill',
          projectId: SKILL_DEFAULT_PROJECT_ID,
          settings: { notebookPath: 'my-skill/SKILL.md' }
        }),
        makeSession({
          id: 's-kb-proj',
          projectId: KNOWLEDGE_PROJECT_ID,
          settings: { notebookPath: 'projects/p1/design.md' }
        }),
        makeSession({
          id: 's-kb-user',
          projectId: KNOWLEDGE_USER_PROJECT_ID,
          settings: { notebookPath: 'handbook/intro.md' }
        })
      ]
    })

    // 1. bot：noteWriting -> atomic writeText -> flush -> noteWritten -> flushBotRenames
    await expect(
      writeMobileFile(rig.deps, { sessionId: 's-bot', path: 'helper.md', content: '# Bot' })
    ).resolves.toEqual({ ok: true })
    expect(rig.mocks.botNoteWriting).toHaveBeenCalledWith('bots/helper.md')
    expect(rig.mocks.writeTextSpy).toHaveBeenCalledWith('bots/helper.md', '# Bot', { atomic: true })
    expect(rig.mocks.botNoteWritten).toHaveBeenCalledTimes(1)
    expect(rig.mocks.flushBotRenames).toHaveBeenCalledTimes(1)
    expect(rig.mocks.notifyRegistryNoteWritten).not.toHaveBeenCalled()

    // 2. policy：writeText -> flush -> policies.invalidate -> notifyRegistryNoteWritten('policy')
    await expect(
      writeMobileFile(rig.deps, {
        sessionId: 's-policy',
        path: 'policies/allow.md',
        content: '# P'
      })
    ).resolves.toEqual({ ok: true })
    expect(rig.registryFs.readText('policies/allow.md')).toBe('# P')
    expect(rig.mocks.policyInvalidate).toHaveBeenCalledTimes(1)
    expect(rig.mocks.notifyRegistryNoteWritten).toHaveBeenLastCalledWith('policy')

    // 3. hook：writeText -> flush -> hooks.invalidateScan -> notifyRegistryNoteWritten('hook')
    await expect(
      writeMobileFile(rig.deps, { sessionId: 's-hook', path: 'on-turn.md', content: '# H' })
    ).resolves.toEqual({ ok: true })
    expect(rig.registryFs.readText('hooks/on-turn.md')).toBe('# H')
    expect(rig.mocks.hookInvalidateScan).toHaveBeenCalledTimes(1)
    expect(rig.mocks.notifyRegistryNoteWritten).toHaveBeenLastCalledWith('hook')

    // 4. agent：writeText -> flush -> notifyRegistryNoteWritten('agent')
    await expect(
      writeMobileFile(rig.deps, { sessionId: 's-agent', path: 'coder.md', content: '# A' })
    ).resolves.toEqual({ ok: true })
    expect(rig.registryFs.readText('agents/coder.md')).toBe('# A')
    expect(rig.mocks.notifyRegistryNoteWritten).toHaveBeenLastCalledWith('agent')

    // 5. tracking：atomic writeText -> flush -> notifyRegistryNoteWritten('tracking')
    await expect(
      writeMobileFile(rig.deps, { sessionId: 's-track', path: 'q4.md', content: '# T' })
    ).resolves.toEqual({ ok: true })
    expect(rig.mocks.writeTextSpy).toHaveBeenLastCalledWith('tracking/q4.md', '# T', {
      atomic: true
    })
    expect(rig.mocks.notifyRegistryNoteWritten).toHaveBeenLastCalledWith('tracking')

    // 6. daily：atomic writeText -> flush -> notifyRegistryNoteWritten('daily')
    await expect(
      writeMobileFile(rig.deps, { sessionId: 's-daily', path: '2026-12-26.md', content: '# D' })
    ).resolves.toEqual({ ok: true })
    expect(rig.mocks.writeTextSpy).toHaveBeenLastCalledWith('daily/2026-12-26.md', '# D', {
      atomic: true
    })
    expect(rig.mocks.notifyRegistryNoteWritten).toHaveBeenLastCalledWith('daily')

    // 7. skill：writeText -> flush -> skills.noteFileWritten
    await expect(
      writeMobileFile(rig.deps, {
        sessionId: 's-skill',
        path: 'my-skill/references/guide.md',
        content: '# Guide'
      })
    ).resolves.toEqual({ ok: true })
    expect(rig.registryFs.readText('skills/my-skill/references/guide.md')).toBe('# Guide')
    expect(rig.mocks.skillNoteFileWritten).toHaveBeenCalledWith(
      'skills/my-skill/references/guide.md'
    )

    // 8. 知识库（项目库 & 用户库）：writeBytes({ createDirs: true }) -> notifyKnowledgeFileChanged
    await expect(
      writeMobileFile(rig.deps, {
        sessionId: 's-kb-proj',
        path: 'projects/p1/design.md',
        content: '# Design'
      })
    ).resolves.toEqual({ ok: true })
    const projAbs = '/documents/shuvix/knowledge-shuvix/projects/p1/design.md'
    expect(decodeUtf8(rig.execFiles.get(projAbs)!)).toBe('# Design')
    expect(rig.mocks.writeBytes).toHaveBeenLastCalledWith(projAbs, expect.any(Uint8Array), {
      createDirs: true
    })
    expect(rig.mocks.notifyKnowledgeFileChanged).toHaveBeenLastCalledWith(projAbs, {
      kind: 'write'
    })

    await expect(
      writeMobileFile(rig.deps, {
        sessionId: 's-kb-user',
        path: 'handbook/intro.md',
        content: '# Intro'
      })
    ).resolves.toEqual({ ok: true })
    const userAbs = '/documents/shuvix/knowledge/handbook/intro.md'
    expect(decodeUtf8(rig.execFiles.get(userAbs)!)).toBe('# Intro')
    expect(rig.mocks.notifyKnowledgeFileChanged).toHaveBeenLastCalledWith(userAbs, {
      kind: 'write'
    })

    // 9. 不匹配与越界路径 fail-closed（含注册表空串与非法 notebookPath）
    rig.mocks.writeTextSpy.mockClear()
    rig.mocks.flush.mockClear()
    rig.mocks.writeBytes.mockClear()
    rig.mocks.notifyRegistryNoteWritten.mockClear()
    rig.mocks.notifyKnowledgeFileChanged.mockClear()

    const badWrites: Array<{ sessionId?: string; path: string; expectedError: string }> = [
      { sessionId: 's-agent', path: '', expectedError: 'Path does not match registry note' },
      {
        sessionId: 's-agent',
        path: 'other.md',
        expectedError: 'Path does not match registry note'
      },
      { sessionId: 's-reg-bad', path: '../evil.md', expectedError: 'Invalid registry note' },
      {
        sessionId: 's-track',
        path: 'other.md',
        expectedError: 'Path does not match tracking note'
      },
      {
        sessionId: 's-daily',
        path: '2026-12-25.md',
        expectedError: 'Path does not match daily report'
      },
      {
        sessionId: 's-kb-proj',
        path: 'projects/p1/other.md',
        expectedError: 'Path does not match knowledge note'
      },
      {
        sessionId: 's-skill',
        path: 'other-skill/SKILL.md',
        expectedError: 'Invalid skill file path'
      },
      { path: 'knowledge/../../etc/passwd', expectedError: 'Invalid knowledge path' }
    ]

    for (const c of badWrites) {
      await expect(
        writeMobileFile(rig.deps, {
          sessionId: c.sessionId,
          path: c.path,
          content: 'blocked'
        }),
        `${c.sessionId ?? 'none'}:${c.path}`
      ).resolves.toEqual({ ok: false, error: c.expectedError })
    }

    expect(rig.mocks.writeTextSpy).not.toHaveBeenCalled()
    expect(rig.mocks.flush).not.toHaveBeenCalled()
    expect(rig.mocks.writeBytes).not.toHaveBeenCalled()
    expect(rig.mocks.notifyRegistryNoteWritten).not.toHaveBeenCalled()
    expect(rig.mocks.notifyKnowledgeFileChanged).not.toHaveBeenCalled()
  })
})
