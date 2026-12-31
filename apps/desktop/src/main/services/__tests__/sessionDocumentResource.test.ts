import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  tmpRoot: '',
  projectId: '__agents__' as string | null,
  notebookPath: 'my-agent.md' as string | null,
  workingDirectory: '/ws/phys',
  workdirProjectId: null as string | null
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => h.tmpRoot,
    getAppPath: () => h.tmpRoot,
    getVersion: () => '0.0.0-test',
    isPackaged: false,
    name: 'ShuviX'
  }
}))
vi.mock('i18next', () => ({
  default: { language: 'en', t: (k: string) => k }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../sessionRecords', () => ({
  sessionRecords: {
    pick: vi.fn(() => ({ projectId: h.projectId })),
    pickSettings: vi.fn(() => ({ notebookPath: h.notebookPath })),
    findById: vi.fn(() => undefined)
  }
}))
vi.mock('../sessionService', () => ({
  sessionService: {
    getById: () => ({
      id: 's-doc',
      projectId: h.workdirProjectId,
      workingDirectory: h.workingDirectory,
      settings: {}
    })
  }
}))
vi.mock('../sessionExecEnv', () => ({
  sessionRuntimeEnvId: () => 'host',
  expectedRemoteWorkspaceCwd: () => '/remote/ws'
}))
vi.mock('../../dao/projectDao', () => ({
  projectDao: { pick: vi.fn(() => undefined) }
}))
vi.mock('../acl', () => ({
  sessionAcl: {
    pathView: () => ({ read: [], write: [] }),
    sessionView: () => ({ read: [], write: [] }),
    widgetView: () => ({ read: [], write: [] })
  }
}))
vi.mock('../policyService', () => ({
  policyService: { getUserPolicies: () => [], isDisabled: () => false }
}))
vi.mock('../botService', () => ({
  botService: { forSession: () => undefined, get: () => undefined }
}))
vi.mock('../skillService', () => ({
  skillService: { listExternalDirs: () => [], listSharedDirs: () => [] }
}))
vi.mock('../shellParserService', () => ({
  shellParser: { parse: () => null }
}))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => false,
  getDefaultExecClient: vi.fn()
}))
vi.mock('../../utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths')>()
  return {
    ...actual,
    getTempWorkspace: (sid: string) => join(h.tmpRoot, 'ws', sid),
    getToolResultsBase: () => join(h.tmpRoot, 'tr'),
    getToolResultsDir: () => join(h.tmpRoot, 'tr', 's-doc'),
    getDefaultSkillsDir: () => join(h.tmpRoot, 'skills'),
    getDefaultBotsDir: () => join(h.tmpRoot, 'bots'),
    getDefaultPoliciesDir: () => join(h.tmpRoot, 'policies'),
    getDefaultAgentsDir: () => join(h.tmpRoot, 'agents'),
    getDefaultHooksDir: () => join(h.tmpRoot, 'hooks'),
    getBuiltinSkillsDir: () => join(h.tmpRoot, 'builtin-skills'),
    getBuiltinKnowledgeDir: () => join(h.tmpRoot, 'builtin-kb'),
    getSessionArtifactsDir: (sid: string) => join(h.tmpRoot, 'artifacts', sid),
    getDefaultDailyDir: () => join(h.tmpRoot, 'daily'),
    getDefaultTrackingDir: () => join(h.tmpRoot, 'tracking')
  }
})

import { isSessionDocument, resolveSessionDocument } from '../toolContext'

const SID = 's-doc'

beforeEach(() => {
  if (!h.tmpRoot) h.tmpRoot = mkdtempSync(join(tmpdir(), 'shuvix-sdoc-'))
  h.projectId = '__agents__'
  h.notebookPath = 'my-agent.md'
  h.workingDirectory = '/ws/phys'
  h.workdirProjectId = null
})

afterAll(() => {
  if (h.tmpRoot) rmSync(h.tmpRoot, { recursive: true, force: true })
})

describe('resolveSessionDocument 与 isSessionDocument 资源 URI 语义', () => {
  it('SD-1 三类控制面笔记本映射为规范资源 URI', () => {
    h.projectId = '__agents__'
    h.notebookPath = 'my-agent.md'
    expect(resolveSessionDocument(SID)).toBe('shuvix://agent/my-agent')

    h.projectId = '__knowledge_user__'
    h.notebookPath = 'notes/a.md'
    expect(resolveSessionDocument(SID)).toBe('shuvix://knowledge/notes/a.md')

    h.projectId = '__skills_builtin__'
    h.notebookPath = 'drawing/SKILL.md'
    expect(resolveSessionDocument(SID)).toBe('shuvix://skill/drawing/SKILL.md')
  })

  it('SD-2 普通项目文档解析为工作目录下的物理路径；notebookPath null → null', () => {
    h.projectId = 'p1'
    h.workdirProjectId = 'p1'
    h.notebookPath = 'sub/a.md'
    h.workingDirectory = '/ws/phys'
    expect(resolveSessionDocument(SID)).toBe(resolve('/ws/phys', 'sub/a.md'))

    h.notebookPath = null
    expect(resolveSessionDocument(SID)).toBeNull()
  })

  it('SD-3 逻辑文档 isSessionDocument 规范化比较 URI', () => {
    h.projectId = '__agents__'
    h.notebookPath = 'my-agent.md'
    expect(isSessionDocument(SID, '/ws/phys/my-agent.md')).toBe(false)
    expect(isSessionDocument(SID, 'shuvix://agent/other-agent')).toBe(false)
    expect(isSessionDocument(SID, 'shuvix://agent/my-agent')).toBe(true)
    expect(isSessionDocument(SID, 'shuvix://agent/my-agent.md')).toBe(true)
    expect(isSessionDocument(SID, 'SHUVIX://agent/my-agent')).toBe(true)
  })

  it('SD-4 物理文档 isSessionDocument 比较解析后路径且不认 shuvix URI', () => {
    h.projectId = 'p1'
    h.workdirProjectId = 'p1'
    h.notebookPath = 'a.md'
    h.workingDirectory = '/ws/phys'
    expect(isSessionDocument(SID, '/ws/phys/a.md')).toBe(true)
    expect(isSessionDocument(SID, '/ws/phys/./a.md')).toBe(true)
    expect(isSessionDocument(SID, '/ws/phys/b.md')).toBe(false)
    expect(isSessionDocument(SID, 'shuvix://agent/a.md')).toBe(false)
  })
})
