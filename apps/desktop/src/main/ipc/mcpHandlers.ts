/**
 * MCP Server 管理 IPC 处理器（桌面薄适配层）—— 增删改查校验与编排复用 `@shuvix/agent-runtime` 的 `McpCrudCore`。
 */
import { isAbsolute } from 'node:path'
import { McpCrudCore, WEB_SEARCH_MCP_SERVER_NAME } from '@shuvix/agent-runtime'
import { defineHandler } from './registry'
import { mcpService } from '../services/mcpService'
import { mcpDao } from '../dao/mcpDao'
import type { McpServerAddParams, McpServerUpdateParams, McpServerInfo } from '../types'

const mcpCrud = new McpCrudCore({
  listAll: () => mcpDao.findAll(),
  findById: (id) => mcpDao.pick(id, ['isBuiltin', 'name', 'type', 'url']),
  findByName: (name) => mcpDao.findAll().find((s) => s.name === name),
  getStatus: (id) => mcpService.getStatus(id),
  getError: (id) => mcpService.getError(id),
  insert: (server) => {
    mcpDao.insert(server)
  },
  update: (id, fields) => {
    mcpDao.update(id, fields)
  },
  deleteById: (id) => {
    mcpDao.deleteById(id)
  },
  disconnect: (id) => mcpService.disconnect(id),
  isAbsolutePath: isAbsolute
})

export function registerMcpHandlers(): void {
  defineHandler('mcp:list', (): McpServerInfo[] => mcpCrud.listInfo())

  defineHandler('mcp:add', (ctx, params: McpServerAddParams) =>
    mcpCrud.add(
      params,
      ctx.client.kind === 'agent' ? { addedBy: { sessionId: ctx.client.sessionId } } : undefined
    )
  )

  defineHandler('mcp:update', (_ctx, params: McpServerUpdateParams) => mcpCrud.update(params))

  defineHandler('mcp:delete', (_ctx, id: string) => mcpCrud.delete(id))

  defineHandler('mcp:connect', async (_ctx, id: string) => {
    const row = mcpDao.pick(id, ['type', 'name'])
    if (row?.type === 'inproc' && row.name === WEB_SEARCH_MCP_SERVER_NAME) {
      const probeSessionId = '__probe__'
      const { ok, error } = await mcpService.connect(id, { sessionId: probeSessionId })
      await mcpService.disconnect(id, probeSessionId).catch(() => undefined)
      return { success: ok, error }
    }
    const { ok, error } = await mcpService.connect(id)
    return { success: ok, error }
  })

  defineHandler('mcp:disconnect', async (_ctx, id: string) => {
    await mcpService.disconnect(id)
    return { success: true }
  })

  defineHandler('mcp:getTools', (_ctx, id: string) => mcpService.getServerToolInfos(id))
}
