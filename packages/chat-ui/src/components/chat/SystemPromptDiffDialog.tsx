import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Loader2, RefreshCw, X } from 'lucide-react'
import type { SystemPromptSectionDiff } from '@shuvix/chat-protocol/contextStatus'
import { DiffViewer } from './DiffViewer'

export interface SystemPromptDiffDialogProps {
  open: boolean
  label: string
  loading: boolean
  error: boolean
  diffData: SystemPromptSectionDiff | null
  canRebuild: boolean
  rebuilding: boolean
  rebuildBusy: boolean
  onClose: () => void
  onRebuild?: () => void
}

/**
 * 系统提示词段落变更对比对话框：展示当前会话冻结版本与磁盘/配置最新版本的行级差异。
 */
export function SystemPromptDiffDialog({
  open,
  label,
  loading,
  error,
  diffData,
  canRebuild,
  rebuilding,
  rebuildBusy,
  onClose,
  onRebuild
}: SystemPromptDiffDialogProps): React.JSX.Element | null {
  const { t } = useTranslation()

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const subtitle =
    diffData && diffData.frozen === null && diffData.current !== null
      ? t('context.diffAdded')
      : diffData && diffData.frozen !== null && diffData.current === null
        ? t('context.diffRemoved')
        : t('context.diffSubtitle')

  return createPortal(
    <div
      data-context-diff-backdrop=""
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-[2px] p-4 dialog-overlay"
    >
      <div
        data-context-diff-dialog=""
        role="dialog"
        aria-modal="true"
        aria-label={t('context.diffTitle', { name: label })}
        className="w-full max-w-[760px] max-h-[82vh] rounded-2xl border border-border-secondary/35 bg-bg-primary shadow-[0_20px_50px_-12px_rgba(0,0,0,0.22)] flex flex-col overflow-hidden text-left dialog-panel"
      >
        {/* 头部 */}
        <div className="flex items-start justify-between gap-3 px-4 pt-3.5 pb-2.5 border-b border-border-secondary/25">
          <div className="min-w-0 flex flex-col gap-0.5">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-[13px] font-medium text-text-primary truncate">{label}</h2>
              {!loading && diffData && diffData.addedLines > 0 && (
                <span
                  data-context-diff-added=""
                  className="rounded-md bg-green-500/12 px-1.5 py-0.5 text-[10.5px] font-mono leading-none tabular-nums text-[light-dark(#15803d,#4ade80)] flex-shrink-0"
                >
                  +{diffData.addedLines}
                </span>
              )}
              {!loading && diffData && diffData.removedLines > 0 && (
                <span
                  data-context-diff-removed=""
                  className="rounded-md bg-red-500/12 px-1.5 py-0.5 text-[10.5px] font-mono leading-none tabular-nums text-[light-dark(#b91c1c,#f87171)] flex-shrink-0"
                >
                  -{diffData.removedLines}
                </span>
              )}
            </div>
            <p className="text-[11px] text-text-tertiary">{subtitle}</p>
          </div>
          <button
            type="button"
            data-context-diff-close=""
            aria-label={t('common.close', { defaultValue: 'Close' })}
            onClick={onClose}
            className="flex-shrink-0 rounded-lg p-1 text-text-tertiary hover:bg-bg-tertiary/60 hover:text-text-primary transition-colors cursor-pointer"
          >
            <X size={15} />
          </button>
        </div>

        {/* 正文：加载 / 错误 / 无差异 / DiffViewer */}
        <div className="p-4 overflow-hidden flex-1 min-h-[140px] flex flex-col">
          {loading ? (
            <div
              data-context-diff-loading=""
              className="flex-1 flex items-center justify-center gap-2 text-xs text-text-tertiary py-10"
            >
              <Loader2 size={14} className="animate-spin" />
              <span>{t('context.diffLoading')}</span>
            </div>
          ) : error || !diffData ? (
            <div
              data-context-diff-error=""
              className="flex-1 flex items-center justify-center text-xs text-text-tertiary py-10"
            >
              {t('context.diffError')}
            </div>
          ) : !diffData.diff ? (
            <div
              data-context-diff-empty=""
              className="flex-1 flex items-center justify-center text-xs text-text-tertiary py-10"
            >
              {t('context.diffEmpty')}
            </div>
          ) : (
            <DiffViewer diff={diffData.diff} maxHeight="56vh" />
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-border-secondary/25 bg-bg-secondary/35">
          <p className="text-[11px] text-text-tertiary leading-snug min-w-0">
            {rebuildBusy ? t('systemPrompt.rebuildBusy') : t('systemPrompt.staleHint')}
          </p>
          <div className="flex items-center gap-2 flex-shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-3 py-1.5 text-[11.5px] font-medium bg-bg-tertiary/55 text-text-secondary hover:bg-bg-tertiary hover:text-text-primary transition-colors cursor-pointer"
            >
              {t('common.close', { defaultValue: 'Close' })}
            </button>
            {onRebuild && (
              <button
                type="button"
                data-context-diff-rebuild=""
                onClick={onRebuild}
                disabled={!canRebuild || rebuilding}
                className={`flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11.5px] font-medium transition-colors ${
                  !canRebuild || rebuilding
                    ? 'bg-accent/30 text-white/70 cursor-not-allowed'
                    : 'bg-accent text-white hover:bg-accent-hover cursor-pointer'
                }`}
              >
                {rebuilding ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <RefreshCw size={12} />
                )}
                <span>{rebuilding ? t('context.rebuilding') : t('context.rebuildAction')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
