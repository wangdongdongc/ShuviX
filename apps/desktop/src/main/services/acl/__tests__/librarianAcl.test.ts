/**
 * 知识库管理员临时会话的派生 ACL：知识库只有 `shuvix://knowledge/<baseAlias>` 一行 write，
 * workdir 指向库目录且可写，没有隐式库或只读 `shuvix` 行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'

const state = vi.hoisted(() => ({ root: '', workdir: '' }))
vi.mock('../../../utils/paths', () => ({
  getShuvixKnowledgeRootDir: () => state.root,
  getUserKnowledgeRootDir: () => `${state.root}-user`,
  getBuiltinKnowledgeDir: () => `${state.root}-builtin`,
  getBuiltinSkillsDir: () => '/app/skills/en',
  widgetDirPath: (id: string) => `/Users/u/.shuvix/widgets/${id}`
}))
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('i18next', () => ({ default: { language: 'en', t: (key: string) => key } }))
vi.mock('../../../dao/projectDao', () => ({
  projectDao: { findById: vi.fn(), pick: vi.fn() }
}))
vi.mock('../../../dao/sessionDao', () => ({
  sessionDao: { pick: vi.fn(), pickSettings: vi.fn(() => ({ notebookPath: null })) }
}))
vi.mock('../workdir', () => ({ sessionWorkingDirectory: () => state.workdir }))
vi.mock('../../sandbox', () => ({
  sessionOwnDirsView: (_sid: string, workingDirectory: string) => ({
    workdir: workingDirectory,
    workspaceUnsuitable: null,
    tmp: '/tmp/shuvix-test-tmp',
    artifacts: '/Users/u/.shuvix/artifacts/s1',
    toolResults: '/tmp/shuvix-tool-results'
  }),
  settingDirForAcl: (dir: string) => dir
}))

import { sessionDao } from '../../../dao/sessionDao'
import { bundleDir } from '../../knowledge/knowledgePaths'
import { derivePathEntries } from '../derive'
import {
  builtinLangAt,
  builtinRootOf,
  makeTempRoot,
  userRootOf
} from '../../knowledge/__tests__/fixture'

let root = ''

beforeEach(() => {
  root = makeTempRoot()
  state.root = root
  mkdirSync(builtinLangAt(root, 'shuvix', 'en'), { recursive: true })
  vi.mocked(sessionDao.pickSettings).mockReturnValue({ notebookPath: null } as never)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(userRootOf(root), { recursive: true, force: true })
  rmSync(builtinRootOf(root), { recursive: true, force: true })
})

describe('DS-04 管理员临时会话 derivePathEntries 收窄', () => {
  it('source === knowledge 恰 1 条可写 baseAlias，无只读 shuvix / 其它库；workdir 指向库目录可写', () => {
    for (const [bundle, baseAlias] of [
      ['projects/p1', 'project'],
      ['knowledge/notes', 'notes']
    ] as const) {
      const dir = bundleDir(bundle)
      state.workdir = dir
      vi.mocked(sessionDao.pick).mockReturnValue({
        id: 's1',
        projectId: 'p1',
        settings: {
          workingDirectory: dir,
          knowledgeBases: ['notes'],
          bot: 'scout',
          knowledgeLibrarian: { bundle, baseAlias, label: 'label', folderDescriptions: true }
        }
      } as never)

      const entries = derivePathEntries('s1')
      const knowledge = entries.filter((e) => e.source === 'knowledge')
      expect(knowledge).toEqual([
        {
          kind: 'resource',
          source: 'knowledge',
          sourceKey: baseAlias,
          target: `shuvix://knowledge/${baseAlias}`,
          access: 'write'
        }
      ])
      const workdir = entries.filter((e) => e.source === 'workdir')
      expect(workdir).toHaveLength(1)
      expect(workdir[0]).toMatchObject({ target: dir, access: 'write' })
    }
  })
})
