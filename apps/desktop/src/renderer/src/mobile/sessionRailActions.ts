import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useBgTaskCount, useBgTaskRunningCount } from '@shuvix/chat-ui'
import { useSessionArtifactCount, type SessionPanelTool } from '@shuvix/app-shell'
import type { NativeRailGroup } from './nativeRailBridge'

export type SessionRailActionKind = 'files' | 'artifacts' | 'tasks' | 'config'

export interface SessionRailItem {
  id: string
  kind: SessionRailActionKind
  symbol: string
  label: string
  active?: boolean
  badge?: number
}

const RAIL_ID_TO_KIND: Record<string, SessionRailActionKind> = {
  'session-files': 'files',
  'session-artifacts': 'artifacts',
  'session-tasks': 'tasks',
  'session-config': 'config'
}

export function sessionRailActionKindOfId(id: string): SessionRailActionKind | null {
  return RAIL_ID_TO_KIND[id] ?? null
}

export interface UseSessionRailItemsOptions {
  sessionId: string | null
  enabled: boolean
  /** 是否展示会话工具项（文件 / 产物 / 后台任务）；悬浮占位态仅保留会话配置 */
  includeTools?: boolean
  /** 展开态右侧会话面板当前激活的工具页签 */
  activeTool?: SessionPanelTool | null
}

/**
 * 折叠态（MobileChatView）与展开态（ChatView）共用的右下角会话操作轨数据源。
 *
 * 与桌面顶栏 SessionToolbar + 会话配置保持同一形态与显隐规则：
 * - 文件常驻
 * - 产物仅在当前会话（或子会话）存在产物时出现
 * - 后台任务仅在当前会话存在任务时出现，并挂运行中数量徽标
 * - 会话配置常驻
 */
export function useSessionRailItems({
  sessionId,
  enabled,
  includeTools = true,
  activeTool = null
}: UseSessionRailItemsOptions): SessionRailItem[] {
  const { t } = useTranslation()
  const toolSessionId = enabled && includeTools ? sessionId : null
  const taskCount = useBgTaskCount(toolSessionId)
  const runningTaskCount = useBgTaskRunningCount(toolSessionId)
  const artifactCount = useSessionArtifactCount(toolSessionId)

  return useMemo(() => {
    if (!enabled || !sessionId) return []
    const items: SessionRailItem[] = []
    if (includeTools) {
      items.push({
        id: 'session-files',
        kind: 'files',
        symbol: 'folder',
        label: t('panel.files'),
        active: activeTool === 'files'
      })
      if (artifactCount > 0) {
        items.push({
          id: 'session-artifacts',
          kind: 'artifacts',
          symbol: 'square.on.circle',
          label: t('panel.artifacts'),
          active: activeTool === 'artifacts'
        })
      }
      if (taskCount > 0) {
        items.push({
          id: 'session-tasks',
          kind: 'tasks',
          symbol: 'square.stack.3d.up',
          label: t('panel.tasks'),
          active: activeTool === 'tasks',
          badge: runningTaskCount > 0 ? runningTaskCount : undefined
        })
      }
    }
    items.push({
      id: 'session-config',
      kind: 'config',
      symbol: 'slider.horizontal.3',
      label: t('sessionConfig.title')
    })
    return items
  }, [enabled, sessionId, includeTools, activeTool, artifactCount, taskCount, runningTaskCount, t])
}

export function toNativeSessionRailGroup(
  items: readonly SessionRailItem[],
  groupId: string
): NativeRailGroup | null {
  if (items.length === 0) return null
  return {
    id: groupId,
    zone: 'bottom',
    items: items.map((item) => ({
      id: item.id,
      symbol: item.symbol,
      active: item.active,
      badge: item.badge,
      accessibilityLabel: item.label
    }))
  }
}
