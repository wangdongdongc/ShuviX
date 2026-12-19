import { defineHandler } from './registry'
import { projectService } from '../services/projectService'
import type { ProjectCreateParams, ProjectUpdateParams, ProjectDeleteParams } from '../types'

/**
 * 项目管理 IPC 处理器
 *
 * project.changed 事件由 projectService 各 mutator 在数据层发布，此处不再广播。
 */
export function registerProjectHandlers(): void {
  /** 获取所有项目 */
  defineHandler('project:list', () => {
    return projectService.list()
  })

  /** 获取已归档项目 */
  defineHandler('project:listArchived', () => {
    return projectService.listArchived()
  })

  /** 获取单个项目 */
  defineHandler('project:getById', (_ctx, id: string) => {
    return projectService.getById(id) || null
  })

  /** 创建项目 */
  defineHandler('project:create', async (_ctx, params: ProjectCreateParams) => {
    return await projectService.create(params)
  })

  /** 更新项目 */
  defineHandler('project:update', async (_ctx, params: ProjectUpdateParams) => {
    const result = await projectService.update(params.id, params)
    return { success: result.success }
  })

  /**
   * 删除项目连同它的会话。会话逐条走 sessionService.delete（运行时、对话文件、工具大结果、产物、权限表、日历行、
   * 子会话一并清掉）—— 以前只删了数据库里那几行，每条会话的文件都留在磁盘上没人管（2026-10-31 补上）。
   * 只删项目的**成员**：引用它当工作位置的 bot 会话只归属 bot，不跟着删（它们退回建会话时记下的路径快照）。
   * 项目知识库（`~/.shuvix/knowledge-shuvix/projects/<id>`）是用户写下的条目，这里不删
   */
  defineHandler('project:delete', async (_ctx, params: ProjectDeleteParams) => {
    await projectService.delete(params.id)
    return { success: true }
  })

  defineHandler('project:agentOptions', () => projectService.agentOptions())

  /** 获取已知项目字段的元数据（labelKey + desc） */
  defineHandler('project:getKnownFields', () => projectService.knownFields())
}
