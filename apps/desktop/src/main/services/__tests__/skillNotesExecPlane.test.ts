/**
 * SK-NB-01 —— 外部 `shuvix-execd` 模式下 `openSkillNote` 路由单测。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID,
  skillExternalProjectId
} from '@shuvix/chat-protocol/skillNotes'
import type { ExecClient } from '@shuvix/exec-client'
import type { Project, Session, Skill, SkillDir } from '../../types'

const { ROOT, BUILTIN_DIR, state, mockStat } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shuvix-skill-notes-exec-'))
  return {
    ROOT: root,
    BUILTIN_DIR: path.join(root, 'builtin-skills'),
    state: {
      skills: [] as Skill[],
      externalDirs: [] as SkillDir[],
      sharedDirs: [] as SkillDir[],
      execDefaultDir: '/home/runner/.shuvix/skills',
      projects: new Map<string, Project>(),
      sessions: [] as Array<{
        id: string
        projectId: string
        notebookPath: string
        title: string
      }>,
      seq: 0
    },
    mockStat: vi.fn<(path: string) => Promise<{ exists: boolean; is_file?: boolean }>>()
  }
})

vi.mock('../../utils/paths', () => ({
  getBuiltinSkillsDir: () => BUILTIN_DIR,
  getDefaultSkillsDir: () => join(ROOT, 'control-default-skills')
}))

vi.mock('../../utils/execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => true,
  getDefaultExecClient: async () =>
    ({
      stat: (p: string) => mockStat(p)
    }) as unknown as ExecClient
}))

vi.mock('../skillService', () => ({
  skillService: {
    findByNameAsync: vi.fn(
      async (name: string) => state.skills.find((s) => s.name === name) ?? null
    ),
    findByName: vi.fn((name: string) => state.skills.find((s) => s.name === name) ?? null),
    getDefaultSkillsDirAsync: vi.fn(async () => state.execDefaultDir),
    listExternalDirs: vi.fn(() => state.externalDirs),
    listSharedDirs: vi.fn(() => state.sharedDirs)
  }
}))

vi.mock('../projectService', () => ({
  projectService: {
    getById: vi.fn((id: string) => state.projects.get(id)),
    ensureProject: vi.fn(async (params: { id: string; name?: string; path?: string }) => {
      const p: Project = {
        id: params.id,
        name: params.name ?? '',
        path: params.path ?? '',
        systemPrompt: '',
        settings: {},
        archivedAt: 0,
        createdAt: 1,
        updatedAt: 1
      }
      state.projects.set(params.id, p)
      return p
    }),
    delete: vi.fn()
  }
}))

vi.mock('../sessionRecords', () => ({
  sessionRecords: {
    findByProjectAndNotebookPath: vi.fn((projectId: string, notebookPath: string) =>
      state.sessions.find((s) => s.projectId === projectId && s.notebookPath === notebookPath)
    )
  }
}))

vi.mock('../sessionService', () => ({
  sessionService: {
    create: vi.fn((params: { projectId: string; notebookPath: string; title: string }) => {
      const row = {
        id: `sess-${++state.seq}`,
        projectId: params.projectId,
        notebookPath: params.notebookPath,
        title: params.title
      }
      state.sessions.push(row)
      return row as unknown as Session
    })
  }
}))

import { sessionService } from '../sessionService'
import { openSkillNote } from '../skillNotes'

beforeEach(() => {
  rmSync(BUILTIN_DIR, { recursive: true, force: true })
  mkdirSync(BUILTIN_DIR, { recursive: true })
  state.skills = []
  state.externalDirs = []
  state.sharedDirs = []
  state.projects.clear()
  state.sessions = []
  state.seq = 0
  mockStat.mockReset()
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe('SK-NB-01: 外部 execd 模式下 openSkillNote 路由', () => {
  it('非 builtin 技能走 execClient.stat；目录名与 frontmatter name 不同按 basename(basePath) 定位', async () => {
    state.skills.push({
      name: 'pretty-frontmatter-name',
      description: 'Desc',
      content: 'Body',
      basePath: '/home/runner/.shuvix/skills/actual-folder-name',
      isEnabled: true,
      source: 'default'
    })
    state.externalDirs.push({ name: 'team', path: '/opt/team-skills' })
    state.skills.push({
      name: 'team:lint',
      description: 'Lint',
      content: 'Lint body',
      basePath: '/opt/team-skills/lint-dir',
      isEnabled: true,
      source: 'external',
      dirName: 'team'
    })

    mockStat.mockImplementation(async (p) => {
      if (
        p === '/home/runner/.shuvix/skills/actual-folder-name/SKILL.md' ||
        p === '/opt/team-skills/lint-dir/SKILL.md'
      ) {
        return { exists: true, is_file: true }
      }
      return { exists: false }
    })

    // 1. default 技能（frontmatter name !== 目录名）→ 按 basename(basePath) 查 execClient.stat
    const defaultNote = await openSkillNote('pretty-frontmatter-name')
    expect(mockStat).toHaveBeenCalledWith('/home/runner/.shuvix/skills/actual-folder-name/SKILL.md')
    expect(defaultNote.projectId).toBe(SKILL_DEFAULT_PROJECT_ID)
    expect(defaultNote.workingDirectory).toBe('/home/runner/.shuvix/skills')
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: SKILL_DEFAULT_PROJECT_ID,
      notebookPath: 'actual-folder-name/SKILL.md',
      title: 'actual-folder-name'
    })

    // 2. external 技能同样走 execClient.stat
    const extNote = await openSkillNote('team:lint')
    expect(mockStat).toHaveBeenCalledWith('/opt/team-skills/lint-dir/SKILL.md')
    expect(extNote.projectId).toBe(skillExternalProjectId('team'))
    expect(extNote.workingDirectory).toBe('/opt/team-skills')
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: skillExternalProjectId('team'),
      notebookPath: 'lint-dir/SKILL.md',
      title: 'lint-dir'
    })

    // 3. execClient.stat 报文件不存在时抛错且不建载体项目
    state.skills.push({
      name: 'ghost',
      description: '',
      content: '',
      basePath: '/home/runner/.shuvix/skills/ghost-dir',
      isEnabled: true,
      source: 'default'
    })
    await expect(openSkillNote('ghost')).rejects.toThrow('Skill file not found: ghost-dir/SKILL.md')
  })

  it('builtin 技能在外部 execd 模式下走控制面本地 fs，严禁调用 execClient.stat', async () => {
    const drawingDir = join(BUILTIN_DIR, 'drawing')
    mkdirSync(drawingDir, { recursive: true })
    writeFileSync(join(drawingDir, 'SKILL.md'), '---\nname: drawing\n---\nSVG', 'utf8')

    state.skills.push({
      name: 'builtin:drawing',
      description: 'Drawing',
      content: 'SVG',
      basePath: drawingDir,
      isEnabled: true,
      source: 'builtin',
      dirName: 'builtin'
    })

    const note = await openSkillNote('builtin:drawing')
    expect(note.projectId).toBe(SKILL_BUILTIN_PROJECT_ID)
    expect(note.workingDirectory).toBe(BUILTIN_DIR)
    expect(sessionService.create).toHaveBeenCalledWith({
      projectId: SKILL_BUILTIN_PROJECT_ID,
      notebookPath: 'drawing/SKILL.md',
      title: 'drawing'
    })
    expect(mockStat).not.toHaveBeenCalled()
  })
})
