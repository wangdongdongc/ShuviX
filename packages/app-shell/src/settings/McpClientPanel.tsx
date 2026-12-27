/**
 * McpClientPanel —— MCP 客户端设置面板（共享）。server 列表 + 增删改 + 启停 + 重连 + 工具展开。
 * 通过注入的 McpApi 操作（桌面 window.api.mcp / 扩展 getChatApi().mcp），caps.allowStdio 控制
 * 是否允许本地进程类型（扩展为 false，仅 http）。
 */
import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Plus,
  Trash2,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Wrench,
  Server,
  Pencil
} from 'lucide-react'
import {
  parseMcpServerMetadata,
  type McpServerInfo,
  type McpToolInfo,
  type McpServerAddParams,
  type McpServerUpdateParams
} from '@shuvix/chat-protocol/types/mcp'
import { builtinMcpCopy, sameAsIdentifier } from '@shuvix/chat-protocol/builtinExtensionCopy'
import { experimentalFeatureOfMcp } from '@shuvix/chat-protocol/experimentalFeatures'
import { ExperimentalTag } from '../common/ExperimentalTag'
import { ConfirmDialog } from '../common/ConfirmDialog'
import { SettingsSection, Toggle } from './SettingsPrimitives'
import {
  McpServerDialog,
  type McpServerDialogData,
  type McpServerDialogInitial
} from './McpServerDialog'
import { sortServersForDisplay } from './mcpServerList'

/** MCP 操作契约（宿主注入：桌面 window.api.mcp / 扩展 chatApiAdapter.mcp） */
export interface McpApi {
  list: () => Promise<McpServerInfo[]>
  add: (params: McpServerAddParams) => Promise<{ success: boolean; error?: string }>
  update: (params: McpServerUpdateParams) => Promise<{ success: boolean; error?: string }>
  delete: (id: string) => Promise<{ success: boolean }>
  connect: (id: string) => Promise<{ success: boolean; error?: string }>
  disconnect: (id: string) => Promise<{ success: boolean }>
  getTools: (id: string) => Promise<McpToolInfo[]>
}

export interface McpServerExtraHelpers {
  /** 刷新该 server 的列表与工具展示；`probe = true` 时同时触发一次 `connect` 重新探测上游工具 */
  refresh: (probe?: boolean) => Promise<void>
}

export interface McpClientPanelProps {
  api: McpApi
  caps?: { allowStdio?: boolean }
  /**
   * 宿主给某台 server 的附加设置，画在该行展开区里、工具列表之后；返回 null 即没有。
   * 用于内置能力服务器自带的设置（桌面：内置 browser 的站点数据 / 证书处理、内置 web_search 的搜索方式）——
   * 设置跟着能力走，而不是散落在别的页面。
   */
  renderServerExtra?: (server: McpServerInfo, helpers: McpServerExtraHelpers) => React.ReactNode
}

function ToolDescItem({ tool }: { tool: McpToolInfo }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="flex items-start gap-2 py-0.5">
      <Wrench size={10} className="text-purple-400 mt-0.5 flex-shrink-0" />
      <div className="min-w-0">
        <span className="text-[11px] font-mono text-purple-300">{tool.name.split('__').pop()}</span>
        {tool.description && (
          <p
            className={`text-[10px] text-text-tertiary cursor-pointer hover:text-text-secondary transition-colors ${expanded ? '' : 'line-clamp-2'}`}
            onClick={() => setExpanded(!expanded)}
          >
            {tool.description}
          </p>
        )}
      </div>
    </div>
  )
}

function jsonEnvToPairs(json: string): Array<{ key: string; value: string }> {
  try {
    const obj = JSON.parse(json) as Record<string, unknown>
    return Object.entries(obj).map(([key, value]) => ({
      key: String(key),
      value: typeof value === 'string' ? value : String(value ?? '')
    }))
  } catch {
    return []
  }
}

function arrayToLines(json: string): string {
  try {
    return (JSON.parse(json) as string[]).join('\n')
  } catch {
    return ''
  }
}

/** 工作目录在 metadata 里（坏的 metadata 当没有） */
function cwdOf(metadata: string): string {
  const cwd = parseMcpServerMetadata(metadata).cwd
  return typeof cwd === 'string' ? cwd : ''
}

function headersToLines(json: string): string {
  try {
    const obj = JSON.parse(json)
    return Object.entries(obj)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')
  } catch {
    return ''
  }
}

export function McpClientPanel({
  api,
  caps = {},
  renderServerExtra
}: McpClientPanelProps): React.JSX.Element {
  const { t } = useTranslation()
  const allowStdio = caps.allowStdio ?? true
  const [servers, setServers] = useState<McpServerInfo[]>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [tools, setTools] = useState<McpToolInfo[]>([])
  const [dialogInitial, setDialogInitial] = useState<McpServerDialogInitial | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogEditId, setDialogEditId] = useState<string | null>(null)
  const [deletingServer, setDeletingServer] = useState<McpServerInfo | null>(null)
  const [testingIds, setTestingIds] = useState<Set<string>>(() => new Set())
  const [testErrors, setTestErrors] = useState<Record<string, string>>({})

  const loadServers = useCallback(async () => {
    setServers(sortServersForDisplay(await api.list()))
  }, [api])

  useEffect(() => {
    void loadServers()
  }, [loadServers])

  const toggleExpand = async (id: string): Promise<void> => {
    if (expandedId === id) {
      setExpandedId(null)
      setTools([])
    } else {
      setExpandedId(id)
      setTools(await api.getTools(id))
    }
  }

  const openAddDialog = (): void => {
    setDialogInitial(null)
    setDialogEditId(null)
    setDialogOpen(true)
  }

  const openEditDialog = (s: McpServerInfo): void => {
    // 内置能力服务器（inproc）没有可编辑的配置：不起进程、不连网络，没有 command/url/env 可填
    if (s.type === 'inproc') return
    setDialogInitial({
      id: s.id,
      name: s.name,
      type: s.type,
      command: s.command,
      argsText: arrayToLines(s.args),
      cwd: cwdOf(s.metadata),
      envPairs: jsonEnvToPairs(s.env),
      url: s.url,
      headersText: headersToLines(s.headers),
      isBuiltin: s.isBuiltin === 1,
      isEnabled: s.isEnabled === 1
    })
    setDialogEditId(s.id)
    setDialogOpen(true)
  }

  /** 保存失败就抛：对话框接住、把原因显示出来并保持打开（名字撞了、含 `__` …） */
  const handleDialogSave = async (data: McpServerDialogData): Promise<void> => {
    const failed = (r: { success: boolean; error?: string }): never | void => {
      if (!r.success) throw new Error(r.error || t('settings.mcpSaveFailed'))
    }
    if (dialogEditId) {
      const result = await api.update({
        id: dialogEditId,
        name: data.name,
        type: data.type,
        command: data.command,
        args: data.argsLines,
        // 空串 = 清掉：编辑时把目录删空、或换成了 http，存下来的那个就该没了
        cwd: data.cwd,
        env: data.envObject,
        url: data.url,
        headers: data.headersObject
      })
      failed(result)
      if (data.autoEnableBuiltin) await api.update({ id: dialogEditId, isEnabled: true })
    } else {
      failed(
        await api.add({
          name: data.name,
          type: data.type,
          command: data.command,
          args: data.argsLines,
          ...(data.cwd ? { cwd: data.cwd } : {}),
          env: data.envObject,
          url: data.url,
          headers: data.headersObject
        })
      )
    }
    await loadServers()
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deletingServer) return
    const id = deletingServer.id
    setDeletingServer(null)
    await api.delete(id)
    if (expandedId === id) {
      setExpandedId(null)
      setTools([])
    }
    await loadServers()
  }

  const handleToggle = async (s: McpServerInfo): Promise<void> => {
    await api.update({ id: s.id, isEnabled: !s.isEnabled })
    await loadServers()
  }

  const handleTestRefresh = async (id: string): Promise<void> => {
    setTestingIds((prev) => new Set(prev).add(id))
    setTestErrors((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
    try {
      const res = await api.connect(id)
      if (!res.success && res.error) {
        setTestErrors((prev) => ({ ...prev, [id]: res.error! }))
      }
      await loadServers()
      if (expandedId === id) {
        setTools(await api.getTools(id))
      }
    } catch (err) {
      setTestErrors((prev) => ({
        ...prev,
        [id]: err instanceof Error ? err.message : String(err)
      }))
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }

  const reloadServer = async (id: string, probe = false): Promise<void> => {
    if (probe) {
      await handleTestRefresh(id)
      return
    }
    setTestErrors((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
    await loadServers()
    if (expandedId === id) {
      setTools(await api.getTools(id))
    }
  }

  return (
    <div className="flex-1 px-5 py-5 space-y-5">
      <SettingsSection
        title={t('settings.mcpTitle')}
        description={t('settings.mcpDesc')}
        headerAction={
          <button
            onClick={openAddDialog}
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] text-accent hover:bg-accent/10 transition-colors"
          >
            <Plus size={12} />
            {t('settings.mcpAdd')}
          </button>
        }
      >
        {servers.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <Server size={28} className="mx-auto text-text-tertiary mb-2 opacity-40" />
            <p className="text-[11px] text-text-tertiary">{t('settings.mcpEmpty')}</p>
            <p className="text-[10px] text-text-tertiary mt-1">{t('settings.mcpEmptyHint')}</p>
          </div>
        ) : (
          servers.map((s) => {
            const expanded = expandedId === s.id
            const isTesting = testingIds.has(s.id)
            const errorMsg = testErrors[s.id] ?? (s.status === 'error' ? s.error : undefined)
            const toggleTitle = s.isEnabled ? t('settings.mcpDisable') : t('settings.mcpEnable')
            // 内置 server 以本地化名字为主，标识名（工具名前缀、档案里写的那个）并排留着
            const copy = s.isBuiltin === 1 ? builtinMcpCopy(s.name, t) : undefined
            const experimental = s.isBuiltin === 1 ? experimentalFeatureOfMcp(s.name) : undefined
            return (
              <div key={s.id} className="flex flex-col" data-mcp-server={s.name}>
                <div className="flex items-center gap-3 px-4 py-3">
                  <button
                    onClick={() => toggleExpand(s.id)}
                    className="text-text-tertiary hover:text-text-secondary transition-colors"
                  >
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-[13px] text-text-primary truncate">
                        {copy?.label ?? s.name}
                      </span>
                      {copy && !sameAsIdentifier(copy.label, s.name) && (
                        <span
                          data-mcp-identifier
                          className="text-[11px] font-mono text-text-tertiary shrink-0"
                        >
                          {s.name}
                        </span>
                      )}
                      {s.isBuiltin === 1 && (
                        <span className="text-[9px] font-normal text-amber-500 bg-amber-500/10 px-1.5 py-0.5 rounded-md shrink-0">
                          {t('settings.mcpBuiltin')}
                        </span>
                      )}
                      {experimental && <ExperimentalTag feature={experimental} />}
                      <span className="text-[9px] font-normal text-text-tertiary bg-bg-tertiary px-1.5 py-0.5 rounded-md shrink-0">
                        {s.type}
                      </span>
                    </div>
                    {copy && (
                      <div data-mcp-hint className="text-[11px] text-text-secondary mt-0.5">
                        {copy.hint}
                      </div>
                    )}
                    {s.toolCount > 0 && (
                      <div className="text-[11px] mt-0.5 text-text-tertiary">
                        {t('settings.mcpToolCount', { count: s.toolCount })}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {/* 外部服务器或支持探测的内置服务器（如 web_search）：一次性测试并刷新工具列表 */}
                    {(s.type !== 'inproc' || (s.isBuiltin === 1 && s.name === 'web_search')) && (
                      <button
                        onClick={() => void handleTestRefresh(s.id)}
                        disabled={isTesting}
                        className="p-1 text-text-tertiary hover:text-accent disabled:opacity-50 transition-colors"
                        title={t('settings.mcpRefreshTools')}
                      >
                        <RefreshCw size={12} className={isTesting ? 'animate-spin' : ''} />
                      </button>
                    )}
                    {s.type !== 'inproc' && (
                      <button
                        onClick={() => openEditDialog(s)}
                        className="p-1 text-text-tertiary hover:text-text-primary transition-colors"
                        title={t('common.edit') || 'Edit'}
                      >
                        <Pencil size={12} />
                      </button>
                    )}
                    <button
                      onClick={() => setDeletingServer(s)}
                      disabled={s.isBuiltin === 1}
                      className={`p-1 transition-colors ${
                        s.isBuiltin === 1
                          ? 'text-text-tertiary/40 cursor-not-allowed'
                          : 'text-text-tertiary hover:text-error'
                      }`}
                      title={
                        s.isBuiltin === 1
                          ? t('settings.mcpBuiltinCannotDelete')
                          : t('settings.mcpDelete')
                      }
                    >
                      <Trash2 size={12} />
                    </button>
                    {/* 启用开关。它改的是 isEnabled ——「这台服务器能不能被会话勾选」 */}
                    <span className="ml-1 shrink-0" title={toggleTitle}>
                      <Toggle on={!!s.isEnabled} onClick={() => void handleToggle(s)} />
                    </span>
                  </div>
                </div>

                {errorMsg && (
                  <div className="px-4 py-2 text-[11px] text-red-400 bg-red-500/5">{errorMsg}</div>
                )}

                {expanded && (
                  <div className="px-4 py-3 bg-bg-tertiary/15">
                    {tools.length === 0 ? (
                      <p className="text-[11px] text-text-tertiary">
                        {t('settings.mcpNoToolsCached')}
                      </p>
                    ) : (
                      <div className="space-y-1">
                        <p className="text-[11px] text-text-tertiary mb-1.5">
                          {t('settings.mcpTools')} ({tools.length})
                        </p>
                        {tools.map((tool) => (
                          <ToolDescItem key={tool.name} tool={tool} />
                        ))}
                      </div>
                    )}
                    {(() => {
                      const extra = renderServerExtra?.(s, {
                        refresh: (probe) => reloadServer(s.id, probe)
                      })
                      return extra ? (
                        <div className="mt-3" data-mcp-server-extra={s.name}>
                          {extra}
                        </div>
                      ) : null
                    })()}
                  </div>
                )}
              </div>
            )
          })
        )}
      </SettingsSection>

      {deletingServer && (
        <ConfirmDialog
          title={t('settings.mcpDeleteConfirm', { name: deletingServer.name })}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={confirmDelete}
          onCancel={() => setDeletingServer(null)}
        />
      )}

      {dialogOpen && (
        <McpServerDialog
          initial={dialogInitial}
          allowStdio={allowStdio}
          onSave={handleDialogSave}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </div>
  )
}
