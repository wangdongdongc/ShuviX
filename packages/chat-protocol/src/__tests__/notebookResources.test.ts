import { describe, expect, it } from 'vitest'
import {
  notebookDocumentResourceUri,
  resolveResourceRelativeUri,
  resourceUriForSessionPath
} from '../notebookResources'
import {
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_USER_PROJECT_ID
} from '../knowledge'
import { REGISTRY_NOTE_PROJECT_IDS } from '../registryNotes'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID,
  skillDefaultProjectId,
  skillExternalProjectId
} from '../skillNotes'
import { DAILY_PROJECT_ID } from '../dailyNotes'
import { TRACKING_PROJECT_ID } from '../trackingNotes'

describe('notebookDocumentResourceUri', () => {
  it('NB-D1 可写注册表：单文件 .md 映射到对应 kind 的逻辑 URI', () => {
    expect(notebookDocumentResourceUri(REGISTRY_NOTE_PROJECT_IDS.bot, 'my-bot.md')).toBe(
      'shuvix://bot/my-bot'
    )
    expect(notebookDocumentResourceUri(REGISTRY_NOTE_PROJECT_IDS.agent, 'my-agent.md')).toBe(
      'shuvix://agent/my-agent'
    )
    expect(notebookDocumentResourceUri(REGISTRY_NOTE_PROJECT_IDS.policy, 'sec.md')).toBe(
      'shuvix://policy/sec'
    )
    expect(notebookDocumentResourceUri(REGISTRY_NOTE_PROJECT_IDS.hook, 'h.md')).toBe(
      'shuvix://hook/h'
    )
  })

  it('NB-D2 内置注册表剥离语言后缀并加 builtin: 前缀', () => {
    for (const name of ['work.zh.md', 'work.en.md', 'work.ja.md', 'work.md']) {
      expect(notebookDocumentResourceUri(REGISTRY_NOTE_PROJECT_IDS.agentBuiltin, name)).toBe(
        'shuvix://agent/builtin:work'
      )
    }
    expect(
      notebookDocumentResourceUri(REGISTRY_NOTE_PROJECT_IDS.policyBuiltin, 'network.zh.md')
    ).toBe('shuvix://policy/builtin:network')
    expect(
      notebookDocumentResourceUri(REGISTRY_NOTE_PROJECT_IDS.hookBuiltin, 'auto-title.md')
    ).toBe('shuvix://hook/builtin:auto-title')
  })

  it('NB-D3 非法文件名一律返回 null', () => {
    for (const projectId of [
      REGISTRY_NOTE_PROJECT_IDS.bot,
      REGISTRY_NOTE_PROJECT_IDS.agentBuiltin
    ]) {
      for (const name of ['sub/a.md', 'a\\b.md', '.hidden.md', 'a.txt', '../a.md']) {
        expect(notebookDocumentResourceUri(projectId, name)).toBeNull()
      }
    }
  })

  it('NB-D4 知识库内置与用户载体', () => {
    expect(notebookDocumentResourceUri(KNOWLEDGE_BUILTIN_PROJECT_ID, 'concept/a.md')).toBe(
      'shuvix://knowledge/shuvix/concept/a.md'
    )
    expect(notebookDocumentResourceUri(KNOWLEDGE_USER_PROJECT_ID, 'notes/sub/a.md')).toBe(
      'shuvix://knowledge/notes/sub/a.md'
    )
    for (const name of ['a.md', '/a.md', 'notes/']) {
      expect(notebookDocumentResourceUri(KNOWLEDGE_USER_PROJECT_ID, name)).toBeNull()
    }
  })

  it('NB-D5 项目与 bot 知识库映射', () => {
    expect(notebookDocumentResourceUri(KNOWLEDGE_PROJECT_ID, 'projects/p1/sub/a.md')).toBe(
      'shuvix://knowledge/project:p1/sub/a.md'
    )
    expect(notebookDocumentResourceUri(KNOWLEDGE_PROJECT_ID, 'bots/bkey/a.md')).toBe(
      'shuvix://knowledge/bot:bkey/a.md'
    )
    for (const name of ['projects/p1', 'projects/p1/', 'others/p1/a.md', 'projects/../a.md']) {
      expect(notebookDocumentResourceUri(KNOWLEDGE_PROJECT_ID, name)).toBeNull()
    }
  })

  it('NB-D6 内置技能、daily、tracking 映射', () => {
    expect(notebookDocumentResourceUri(SKILL_BUILTIN_PROJECT_ID, 'drawing/SKILL.md')).toBe(
      'shuvix://skill/drawing/SKILL.md'
    )
    expect(notebookDocumentResourceUri(SKILL_BUILTIN_PROJECT_ID, 'drawing')).toBeNull()
    expect(notebookDocumentResourceUri(SKILL_BUILTIN_PROJECT_ID, '.hidden/SKILL.md')).toBeNull()
    expect(notebookDocumentResourceUri(DAILY_PROJECT_ID, '2026-12-31.md')).toBe(
      'shuvix://daily/2026-12-31.md'
    )
    expect(notebookDocumentResourceUri(TRACKING_PROJECT_ID, 'weight.md')).toBe(
      'shuvix://tracking/weight.md'
    )
  })

  it('NB-D7 非资源载体与非法输入返回 null', () => {
    const nonResourceIds = [
      'proj-1',
      SKILL_DEFAULT_PROJECT_ID,
      '__skills:ext__',
      skillExternalProjectId('ext'),
      skillDefaultProjectId('env-2')
    ]
    for (const id of nonResourceIds) {
      expect(notebookDocumentResourceUri(id, 'x.md')).toBeNull()
      expect(notebookDocumentResourceUri(id, 'd/SKILL.md')).toBeNull()
    }
    const agentProjectId = REGISTRY_NOTE_PROJECT_IDS.agent
    for (const p of [null, '', undefined, 'shuvix://agent/x', '  SHUVIX://agent/x']) {
      expect(notebookDocumentResourceUri(agentProjectId, p)).toBeNull()
    }
    for (const id of [null, undefined, '']) {
      expect(notebookDocumentResourceUri(id, 'x.md')).toBeNull()
    }
  })
})

describe('resolveResourceRelativeUri', () => {
  const doc = 'shuvix://knowledge/notes/sub/a.md'

  it('NB-R1 同资源根内的相对路径解析', () => {
    expect(resolveResourceRelativeUri(doc, './b.png')).toBe('shuvix://knowledge/notes/sub/b.png')
    expect(resolveResourceRelativeUri(doc, 'b.png')).toBe('shuvix://knowledge/notes/sub/b.png')
    expect(resolveResourceRelativeUri(doc, './sub2/c%20d.png?size=2#frag')).toBe(
      'shuvix://knowledge/notes/sub/sub2/c%20d.png'
    )
    expect(resolveResourceRelativeUri('shuvix://skill/drawing/SKILL.md', './references/a.md')).toBe(
      'shuvix://skill/drawing/references/a.md'
    )
  })

  it('NB-R2 ../ 边界与非法 doc', () => {
    expect(resolveResourceRelativeUri(doc, '../top.md')).toBe('shuvix://knowledge/notes/top.md')
    expect(resolveResourceRelativeUri(doc, '../..')).toBeNull()
    expect(resolveResourceRelativeUri('shuvix://knowledge/notes/a.md', '../other/x.md')).toBeNull()
    for (const badDoc of ['/tmp/a.md', 'shuvix://bogus/x']) {
      expect(resolveResourceRelativeUri(badDoc, './b.png')).toBeNull()
    }
  })

  it('NB-R3 拒绝绝对路径、盘符、~、scheme、反斜杠与 NUL', () => {
    for (const rel of [
      '/abs/a.png',
      'C:\\a.png',
      'C:/a.png',
      'shuvix://agent/x',
      '',
      'a\\b.png',
      'a%5Cb.png',
      'a%00b.png',
      '~',
      '~/a.png'
    ]) {
      expect(resolveResourceRelativeUri(doc, rel)).toBeNull()
    }
  })

  it('单文件注册表文档不允许跨到别的 target', () => {
    expect(resolveResourceRelativeUri('shuvix://agent/my-agent', './other.md')).toBeNull()
  })
})

describe('resourceUriForSessionPath', () => {
  const knowledgeSession = {
    projectId: KNOWLEDGE_USER_PROJECT_ID,
    settings: { notebookPath: 'notes/sub/a.md' }
  }

  it('NB-S1 shuvix:// 入参优先规范化并与 session 无关', () => {
    for (const session of [undefined, null, { projectId: 'p1' }]) {
      expect(resourceUriForSessionPath(session, 'shuvix://agent/my-agent.md')).toBe(
        'shuvix://agent/my-agent'
      )
      expect(resourceUriForSessionPath(session, 'shuvix://skill/builtin:x')).toBeNull()
    }
  })

  it('NB-S2 空 path、等于 notebookPath 与同根相对路径', () => {
    expect(resourceUriForSessionPath(knowledgeSession, '')).toBe(
      'shuvix://knowledge/notes/sub/a.md'
    )
    expect(resourceUriForSessionPath(knowledgeSession, 'notes/sub/a.md')).toBe(
      'shuvix://knowledge/notes/sub/a.md'
    )
    expect(resourceUriForSessionPath(knowledgeSession, 'b.png')).toBe(
      'shuvix://knowledge/notes/sub/b.png'
    )
    const skillSession = {
      projectId: SKILL_BUILTIN_PROJECT_ID,
      settings: { notebookPath: 'drawing/SKILL.md' }
    }
    expect(resourceUriForSessionPath(skillSession, 'references/x.md')).toBe(
      'shuvix://skill/drawing/references/x.md'
    )
  })

  it('NB-S3 拒绝物理绝对路径、~、scheme、非映射载体与缺失 notebookPath', () => {
    for (const p of [
      '/etc/passwd',
      'C:\\x.png',
      'C:/x.png',
      '~/a.png',
      'file:///etc/passwd',
      'https://example.com/x'
    ]) {
      expect(resourceUriForSessionPath(knowledgeSession, p)).toBeNull()
    }
    expect(
      resourceUriForSessionPath({ projectId: 'proj-1', settings: { notebookPath: 'a.md' } }, 'a.md')
    ).toBeNull()
    expect(resourceUriForSessionPath({ projectId: '__agents__', settings: {} }, '')).toBeNull()
  })
})
