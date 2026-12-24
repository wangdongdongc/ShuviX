/**
 * 知识库管理员临时会话的库范围收窄：`enabledTargets` 只剩绑定的那一个库，`resolveBase` 只解 `baseAlias`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const state = vi.hoisted(() => ({ root: '' }))
vi.mock('../../../utils/paths', () => ({
  getShuvixKnowledgeRootDir: () => state.root,
  getUserKnowledgeRootDir: () => `${state.root}-user`,
  getBuiltinKnowledgeDir: () => `${state.root}-builtin`
}))
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('i18next', () => ({ default: { language: 'en', t: (key: string) => key } }))
vi.mock('../../../dao/projectDao', () => ({
  projectDao: { findById: vi.fn(), pick: vi.fn(), findAllActive: vi.fn(() => []) }
}))
vi.mock('../../../dao/sessionDao', () => ({
  sessionDao: { pick: vi.fn(), updateSettings: vi.fn() }
}))

import { sessionDao } from '../../../dao/sessionDao'
import { projectDao } from '../../../dao/projectDao'
import { bundleDir } from '../knowledgePaths'
import { enabledTargets, resolveBase } from '../sessionBundle'
import { setBotKnowledgeHost } from '../botBases'
import { builtinLangAt, builtinRootOf, makeTempRoot, userRootOf } from './fixture'

let root = ''
let row: Record<string, unknown> = {}

beforeEach(() => {
  root = makeTempRoot()
  state.root = root
  mkdirSync(builtinLangAt(root, 'shuvix', 'en'), { recursive: true })
  mkdirSync(join(userRootOf(root), 'notes'), { recursive: true })
  row = {}
  vi.mocked(sessionDao.pick).mockImplementation(((id: string) =>
    id === 's1' ? row : undefined) as unknown as typeof sessionDao.pick)
  vi.mocked(projectDao.findById).mockReturnValue({
    id: 'p1',
    name: 'Acme',
    path: '/repos/acme',
    settings: {}
  } as never)
  setBotKnowledgeHost({ keyOfSession: () => 'botkey', displayNameOf: () => 'Botty' })
})

afterEach(() => {
  setBotKnowledgeHost(null)
  rmSync(root, { recursive: true, force: true })
  rmSync(userRootOf(root), { recursive: true, force: true })
  rmSync(builtinRootOf(root), { recursive: true, force: true })
})

describe('DS-03 管理员临时会话 enabledTargets / resolveBase 收窄', () => {
  it.each([
    ['项目库绑定', 'projects/p1', 'project', true],
    ['用户库绑定', 'knowledge/notes', 'notes', false]
  ])(
    '%s：enabledTargets 恰 1 项，无隐式 project/bot/shuvix/其它勾选库',
    async (_label, bundle, baseAlias, folderDescriptions) => {
      row = {
        projectId: 'p1',
        settings: {
          bot: 'scout',
          knowledgeBases: ['notes', 'project', 'shuvix'],
          knowledgeLibrarian: {
            bundle,
            baseAlias,
            label: `label for ${baseAlias}`,
            ...(folderDescriptions ? { folderDescriptions: true } : {})
          }
        }
      }
      const targets = enabledTargets('s1')
      expect(targets).toHaveLength(1)
      expect(targets[0].name).toBe(baseAlias)
      expect(targets[0].target).toMatchObject({
        bundle,
        dir: bundleDir(bundle),
        label: `label for ${baseAlias}`
      })
      if (folderDescriptions) expect(targets[0].target.folderDescriptions).toBe(true)
      else expect(targets[0].target).not.toHaveProperty('folderDescriptions')
      expect(targets[0].target.readonly).not.toBe(true)

      expect(await resolveBase('s1', baseAlias)).toEqual(targets[0].target)
      for (const other of ['shuvix', 'project', 'bot', 'notes', 'other']) {
        if (other === baseAlias) continue
        expect(await resolveBase('s1', other)).toHaveProperty('error')
      }
    }
  )
})
