/**
 * 当前智能体详情对话框 —— 在会话横幅点击 AgentProfileChip 时弹出，直接展开当前会话根智能体的
 * 运行时详情（模型、上下文、缓存命中、已装载工具、系统提示词等），复用设置 → 监视器里的 AgentDetail。
 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw, X } from 'lucide-react'
import type { AgentMonitorEntry, AgentMonitorPhase } from '@shuvix/chat-protocol/types/agentMonitor'
import { useDialogClose } from '@shuvix/chat-ui'
import { AgentDetail } from '../settings/AgentMonitorPanel'
import { refreshAgentMonitor } from '../../stores/agentMonitorStore'

const PHASE_DOT: Record<AgentMonitorPhase, string> = {
  idle: 'bg-text-tertiary/40',
  turn: 'bg-emerald-500',
  compaction: 'bg-amber-500',
  interrupted: 'bg-sky-500/70'
}

export function AgentDetailDialog({
  entry,
  onClose
}: {
  entry: AgentMonitorEntry
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { closing, handleClose } = useDialogClose(onClose)
  const [detailNonce, setDetailNonce] = useState(0)

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') handleClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [handleClose])

  const handleRefresh = useCallback(async () => {
    setDetailNonce((n) => n + 1)
    await refreshAgentMonitor()
  }, [])

  const name = entry.displayName || entry.profileName
  const running = entry.phase === 'turn' || entry.phase === 'compaction'

  return (
    <div
      data-agent-detail-dialog={entry.profileName}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      onClick={handleClose}
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/40 titlebar-no-drag dialog-overlay${closing ? ' dialog-closing' : ''}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-bg-primary border border-border-primary rounded-xl shadow-xl w-[560px] max-w-[92vw] max-h-[82vh] flex flex-col dialog-panel"
      >
        {/* 头部：相位灯 + 智能体名 + 刷新 + 关闭 */}
        <div className="px-5 py-3 border-b border-border-secondary shrink-0 flex items-center gap-2">
          <span
            data-agent-detail-phase={entry.phase}
            className={`w-2 h-2 rounded-full shrink-0 ${PHASE_DOT[entry.phase]} ${
              running ? 'animate-pulse' : ''
            }`}
          />
          <span className="text-sm font-medium text-text-primary truncate min-w-0">{name}</span>
          {entry.displayName && entry.displayName !== entry.profileName && (
            <span className="text-xs font-mono text-text-tertiary shrink-0">
              {entry.profileName}
            </span>
          )}
          <div className="ml-auto flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-agent-detail-refresh
              onClick={() => void handleRefresh()}
              title={t('common.refresh')}
              aria-label={t('common.refresh')}
              className="inline-flex items-center justify-center w-6 h-6 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors"
            >
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              data-agent-detail-close
              onClick={handleClose}
              title={t('common.close')}
              aria-label={t('common.close')}
              className="inline-flex items-center justify-center w-6 h-6 rounded-md text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* 详情主体 */}
        <div className="@container flex-1 min-h-0 overflow-y-auto">
          <AgentDetail entry={entry} nonce={detailNonce} className="px-5 py-4" />
        </div>
      </div>
    </div>
  )
}
