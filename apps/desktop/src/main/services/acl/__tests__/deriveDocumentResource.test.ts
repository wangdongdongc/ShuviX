import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pathAclView, resourceAclView } from '@shuvix/chat-protocol/sessionAcl'

const state = vi.hoisted(() => ({
  projectId: '__agents__' as string | null,
  notebookPath: 'my-agent.md' as string | null
}))

vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))
vi.mock('../../../utils/paths', () => ({
  getBuiltinSkillsDir: () => '/app/builtin-skills/en'
}))
vi.mock('../workdir', () => ({
  sessionWorkingDirectory: () => '/ws/proj'
}))
vi.mock('../../sessionRecords', () => ({
  sessionRecords: {
    pick: () => ({ projectId: state.projectId }),
    pickSettings: () => ({ notebookPath: state.notebookPath })
  }
}))
vi.mock('../../sandbox', () => ({
  sessionOwnDirsView: () => ({
    workdir: '/ws/proj',
    workspaceUnsuitable: null,
    tmp: '/tmp/s1',
    toolResults: '/tr/s1'
  }),
  settingDirForAcl: (d: string) => d
}))
vi.mock('../../knowledge/sessionBundle', () => ({
  enabledTargets: () => []
}))

import { derivePathEntries } from '../derive'

beforeEach(() => {
  state.projectId = '__agents__'
  state.notebookPath = 'my-agent.md'
})

describe('derivePathEntries document 逻辑资源行', () => {
  it('DR-URI-1 资源型笔记本 document 派生为 kind:resource 的 write 行，不再有 path document 行', () => {
    const entries = derivePathEntries('s1')
    expect(entries).toContainEqual({
      kind: 'resource',
      source: 'document',
      sourceKey: '',
      target: 'shuvix://agent/my-agent',
      access: 'write'
    })
    expect(entries.filter((e) => e.source === 'document' && (e.kind ?? 'path') === 'path')).toEqual(
      []
    )
  })

  it('DR-URI-2 document URI 只进 resourceAclView 不进 pathAclView，widgetDir 行照常', () => {
    const rows = derivePathEntries('s1', ['my-widget']).map((row) => ({
      ...row,
      kind: row.kind ?? 'path'
    }))
    const paths = pathAclView(rows)
    const resources = resourceAclView(rows)

    expect(paths.read).not.toContain('shuvix://agent/my-agent')
    expect(paths.write).not.toContain('shuvix://agent/my-agent')
    expect(resources.read).toContain('shuvix://agent/my-agent')
    expect(resources.write).toContain('shuvix://agent/my-agent')

    expect(rows).toContainEqual({
      kind: 'resource',
      source: 'widgetDir',
      sourceKey: 'my-widget',
      target: 'shuvix://widget/my-widget',
      access: 'write'
    })
    expect(resources.read).toContain('shuvix://widget/my-widget')
    expect(resources.write).toContain('shuvix://widget/my-widget')
  })

  it('DR-URI-3 内置 agent / 内置技能 notebookPath 映射到规范资源 URI', () => {
    state.projectId = '__agents_builtin__'
    state.notebookPath = 'work.zh.md'
    expect(derivePathEntries('s1').find((e) => e.source === 'document')).toMatchObject({
      kind: 'resource',
      target: 'shuvix://agent/builtin:work'
    })

    state.projectId = '__skills_builtin__'
    state.notebookPath = 'drawing/SKILL.md'
    expect(derivePathEntries('s1').find((e) => e.source === 'document')).toMatchObject({
      kind: 'resource',
      target: 'shuvix://skill/drawing/SKILL.md'
    })
  })

  it('DR-URI-4 普通项目 notebookPath 仍为 path document 行并解析到工作目录下', () => {
    state.projectId = 'proj-normal'
    state.notebookPath = 'notes/a.md'
    const docRows = derivePathEntries('s1').filter((e) => e.source === 'document')
    expect(docRows).toHaveLength(1)
    expect(docRows[0].kind ?? 'path').toBe('path')
    expect(docRows[0].target).toBe('/ws/proj/notes/a.md')
  })
})
