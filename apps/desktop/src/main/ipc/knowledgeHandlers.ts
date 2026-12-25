import { mkdirSync } from 'fs'
import { shell } from 'electron'
import { defineHandler } from './registry'
import {
  createKnowledgeBase,
  createKnowledgeEntry,
  createKnowledgeFolder,
  entryFilePath,
  getUserKnowledgeRoot,
  knowledgeBaseOptions,
  listKnowledgeEntries,
  listKnowledgeMentionEntries,
  locateBundle
} from '../services/knowledge'
import { openKnowledgeNote } from '../services/knowledgeNotes'
import { knowledgeAgentManager } from '../services/knowledgeAgentManager'
import { knowledgeCore } from '../services/knowledge/coreInstance'

/**
 * 知识库 v2 IPC —— 侧栏「知识库」分组：条目清单 + 打开 / 复用笔记本会话（一文件至多一会话）
 * + 目录 / 文件在 OS 文件管理器里显示 + 手动新建（知识库 / 文件夹 / 条目）。路径一律是清单里的 id
 * （`projects/<id>/x.md` / `knowledge/<库名>/x.md`）。写入经宿主变更管线后广播 AppEvent
 * `knowledge.changed`，分组据此重扫。改名与删除仍然交给文件系统（「打开知识库目录」那条路）。
 */
export function registerKnowledgeHandlers(): void {
  defineHandler('knowledge:list', () => listKnowledgeEntries())
  /** 侧栏「知识库管理员」行：直接查 manager 内存里的临时会话，不走 session.list */
  defineHandler('knowledge:listLibrarians', () => knowledgeAgentManager.listLibrarians())
  /** 右键「知识库管理员」：打开（没有则新建）该库的临时管理员会话，返回 sessionId 供前端直接选中 */
  defineHandler('knowledge:openOrCreateLibrarian', async (_ctx, params: { bundle: string }) => {
    const target = knowledgeCore.librarianTargetForBundle(params?.bundle ?? '')
    if (!target) throw new Error('Knowledge base not found or does not support a librarian')
    const sessionId = await knowledgeAgentManager.openOrCreateLibrarianSession(target)
    return { sessionId }
  })

  /** 聊天输入框 `@` 引用「知识库」源候选：该会话启用库内的条目视图（含工具指针），只读 */
  defineHandler('knowledge:mentionEntries', (_ctx, params: { sessionId: string }) =>
    listKnowledgeMentionEntries(params.sessionId)
  )
  defineHandler('knowledge:openNote', (_ctx, params: { path: string; title?: string }) =>
    openKnowledgeNote(params.path, params.title)
  )
  /**
   * 打开**用户知识库根**：拷库、改名、删库都在这里做 —— 所以目录得先在。
   * 项目库是宿主维护的，条目行的「在文件夹中显示」照样够得着。
   */
  defineHandler('knowledge:openFolder', async () => {
    const root = getUserKnowledgeRoot()
    mkdirSync(root, { recursive: true })
    await shell.openPath(root)
    return { success: true }
  })
  /** 在文件夹中显示条目文件；落不进任何 bundle 的路径忽略 */
  defineHandler('knowledge:revealFile', (_ctx, params: { path: string }) => {
    const abs = params.path ? entryFilePath(params.path) : ''
    if (!abs || !locateBundle(abs)) return { success: false }
    shell.showItemInFolder(abs)
    return { success: true }
  })
  /**
   * 配置界面用的候选库与此刻生效的选择：给会话 id 就回这条会话的（含回落出来的缺省），
   * 不给（项目配置对话框）只回候选项。
   */
  defineHandler('knowledge:baseOptions', (_ctx, params?: { sessionId?: string }) =>
    knowledgeBaseOptions(params?.sessionId)
  )
  /** 新建：名字不合法 / 重名 / 目录已不在都回 { success:false, error }，侧栏把原因显示在输入行下面 */
  defineHandler('knowledge:createBase', (_ctx, params: { name: string }) =>
    createKnowledgeBase(params.name)
  )
  defineHandler('knowledge:createFolder', (_ctx, params: { dir: string; name: string }) =>
    createKnowledgeFolder(params.dir, params.name)
  )
  defineHandler('knowledge:createEntry', (_ctx, params: { dir: string; title: string }) =>
    createKnowledgeEntry(params.dir, params.title)
  )
}
