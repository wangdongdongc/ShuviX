import { v7 as uuidv7 } from 'uuid'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import { workProjectOf } from '@shuvix/chat-protocol/botSession'
import { projectDao } from '../dao/projectDao'
import { sessionRecords } from './sessionRecords'
import { appEventBus } from '../utils/appEventBus'
import type { Project, ProjectSettings } from '../types'
import { basename, resolve } from 'path'
import { expandPath } from '../utils/toolUtils/pathUtils'
import type { ProjectAgentOption } from '@shuvix/chat-protocol/chatApi'
import { agentService } from './agentService'
import { isFixedBuiltinMcpToolEntry } from './builtinMcp/names'

// ---------- 项目字段元数据注册表 ----------

export interface ProjectFieldMeta {
  /** 对应项目编辑页面的 i18n key（用于前端展示） */
  labelKey: string
  /** AI 可读描述（用于工具参数 description 和 prompt） */
  desc: string
}

/**
 * 所有已知的项目可修改字段元数据注册表
 * 新增字段时在此追加一行，工具参数描述、AI prompt、询问弹窗标签自动同步
 */
export const KNOWN_PROJECT_FIELDS: Record<string, ProjectFieldMeta> = {
  name: { labelKey: 'projectForm.name', desc: 'Project display name' },
  systemPrompt: {
    labelKey: 'projectForm.systemPrompt',
    desc: 'Project-level system prompt as plain text (injected into sessions of this project)'
  },
  enabledTools: {
    labelKey: 'projectForm.wizardStepExtensions',
    desc: 'List of enabled third-party MCP servers or widgets, inherited by sessions created in this project afterwards — entries must be prefixed with mcp:; prefix one with - (e.g. -mcp:github) to untick a server the agent profile declares. Built-in capability servers (browser, ssh, database, chrome) and skills are not configured here (string[])'
  },
  knowledgeBases: {
    labelKey: 'projectForm.knowledgeBases',
    desc: 'Which knowledge bases sessions of this project use by default — names of the user\'s own bases, or "project" for this project\'s own base (string[])'
  }
}

/** 所有已知项目字段描述列表（供 AI prompt / 参数 description 使用） */
export function getProjectFieldDescriptions(): string {
  return Object.entries(KNOWN_PROJECT_FIELDS)
    .map(([field, e]) => `${field} (${e.desc})`)
    .join(', ')
}

// ---------- 项目服务 ----------

/**
 * 项目服务 — 编排项目相关的业务逻辑
 */
export class ProjectService {
  /** 获取未归档项目(不含只承载笔记本会话的隐藏项目;getById 不过滤,保证其会话正常解析) */
  list(): Project[] {
    return projectDao.findAllActive().filter((p) => !isHiddenProjectId(p.id))
  }

  /**
   * 叫这个名字的没归档项目（去掉两头空白、不分大小写）—— bot 触发绑定的 `project` 按它找项目（botTriggerService），
   * bot 文件写入回执里的排期预演按它说对不对得上（botScheduleHint），两边同一条规则
   */
  projectsNamed(name: string): Project[] {
    const wanted = name.trim().toLowerCase()
    return this.list().filter((p) => p.name.trim().toLowerCase() === wanted)
  }

  /** 获取已归档项目(不含隐藏项目) */
  listArchived(): Project[] {
    return projectDao.findAllArchived().filter((p) => !isHiddenProjectId(p.id))
  }

  /** 获取单个项目 */
  getById(id: string): Project | undefined {
    return projectDao.findById(id)
  }

  /** 根据路径查找项目 */
  getByPath(path: string): Project | undefined {
    return projectDao.findByPath(path)
  }

  agentOptions(): ProjectAgentOption[] {
    return agentService
      .listAll()
      .filter((profile) => agentService.isSessionProfile(profile))
      .map((profile) => ({ name: profile.name, label: profile.displayName || profile.name }))
  }

  private validatedDefaultAgent(value: string | null): string | undefined {
    if (value === null) return undefined
    const profile = typeof value === 'string' ? agentService.getProfile(value) : undefined
    if (!profile || !agentService.isSessionProfile(profile)) {
      throw new Error('This agent profile cannot be used as a project default')
    }
    return profile.name
  }

  /** 创建项目 */
  create(params: {
    defaultAgent?: string | null
    name?: string
    path: string
    systemPrompt?: string
    enabledTools?: string[]
    knowledgeBases?: string[]
    tool?: import('../dao/types').ToolSettings
    archived?: boolean
  }): Project {
    const now = Date.now()
    const id = uuidv7()
    const settings: ProjectSettings = {}
    const defaultAgent = this.validatedDefaultAgent(
      params.defaultAgent === undefined ? null : params.defaultAgent
    )
    if (defaultAgent) settings.defaultAgent = defaultAgent
    if (params.enabledTools) {
      settings.enabledTools = params.enabledTools.filter(
        (name) => !isFixedBuiltinMcpToolEntry(name)
      )
    }
    if (params.knowledgeBases) settings.knowledgeBases = params.knowledgeBases
    if (params.tool) settings.tool = params.tool
    const project: Project = {
      id,
      name: params.name || basename(params.path) || params.path,
      path: resolve(expandPath(params.path)),
      systemPrompt: params.systemPrompt ?? '',
      settings,
      archivedAt: params.archived ? now : 0,
      createdAt: now,
      updatedAt: now
    }
    projectDao.insert(project)
    appEventBus.publish({ type: 'project.changed' })
    return project
  }

  /** 更新项目 */
  update(
    id: string,
    params: {
      defaultAgent?: string | null
      name?: string
      path?: string
      systemPrompt?: string
      enabledTools?: string[]
      knowledgeBases?: string[]
      tool?: import('../dao/types').ToolSettings
      archived?: boolean
    }
  ): void {
    // 处理 settings 字段（合并而非覆盖）
    let settingsUpdate: ProjectSettings | undefined
    if (
      params.enabledTools !== undefined ||
      params.knowledgeBases !== undefined ||
      params.defaultAgent !== undefined ||
      params.tool !== undefined
    ) {
      const existing = projectDao.pick(id, ['settings'])
      const current: ProjectSettings = { ...(existing?.settings || {}) }
      if (params.enabledTools !== undefined) {
        current.enabledTools = params.enabledTools.filter(
          (name) => !isFixedBuiltinMcpToolEntry(name)
        )
      }
      if (params.knowledgeBases !== undefined) current.knowledgeBases = params.knowledgeBases
      if (params.tool !== undefined) current.tool = { ...(current.tool || {}), ...params.tool }
      if (params.defaultAgent !== undefined) {
        const name = this.validatedDefaultAgent(params.defaultAgent)
        if (name) current.defaultAgent = name
        else delete current.defaultAgent
      }
      settingsUpdate = current
    }
    const newPath = params.path !== undefined ? resolve(expandPath(params.path)) : undefined
    projectDao.update(id, {
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(newPath !== undefined ? { path: newPath } : {}),
      ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
      ...(params.archived !== undefined ? { archivedAt: params.archived ? Date.now() : 0 } : {}),
      ...(settingsUpdate !== undefined ? { settings: settingsUpdate } : {})
    })
    // 引用这个项目当工作位置的 bot 会话（只归属 bot、不是成员）记着一份项目路径的快照 —— 项目被删时退回那里。
    // 项目搬了家，快照跟着搬：否则删掉项目之后它退回的是一个已经不在的旧路径
    if (newPath !== undefined) {
      for (const s of sessionRecords.findAll()) {
        if (workProjectOf(s.settings) === id && s.settings.workingDirectory !== newPath) {
          sessionRecords.updateSettings(s.id, { workingDirectory: newPath })
        }
      }
    }
    appEventBus.publish({ type: 'project.changed' })
  }

  /** 删除项目及其所有关联会话和消息 */
  delete(id: string): void {
    projectDao.deleteById(id)
    appEventBus.publish({ type: 'project.changed' })
  }
}

export const projectService = new ProjectService()
