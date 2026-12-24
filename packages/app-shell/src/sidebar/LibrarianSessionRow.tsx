/**
 * 知识库树下的一行「知识库管理员」临时会话 —— 数据直接来自 manager 摘要（不是 session.list）。
 * 点行打开该临时会话的正常对话视图（setActiveSessionId 由宿主注入的 openLibrarian 给）。
 */
import { useTranslation } from 'react-i18next'
import { Bot, Loader2 } from 'lucide-react'
import type { KnowledgeLibrarianSummary } from '@shuvix/chat-protocol/knowledge'

export interface LibrarianSessionRowProps {
  summary: KnowledgeLibrarianSummary
  /** 缩进层级（库根下的一级为 1；用户库树里的库根目录下一级也是 depth + 1） */
  depth: number
  active: boolean
  dim?: boolean
  onOpen: (sessionId: string) => void | Promise<void>
}

export function LibrarianSessionRow({
  summary,
  depth,
  active,
  dim = false,
  onOpen
}: LibrarianSessionRowProps): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div
      data-knowledge-librarian-row={summary.bundle}
      data-librarian-session-id={summary.sessionId}
      onClick={() => void onOpen(summary.sessionId)}
      title={t('knowledge.librarianTitle')}
      style={{ '--sb-depth': depth } as React.CSSProperties}
      className={`group relative sb-row cursor-pointer transition-[opacity,color,background-color] duration-150 ${
        active
          ? 'bg-bg-active/80 text-text-primary font-medium'
          : `text-text-secondary hover:text-text-primary hover:bg-bg-hover/60 ${
              dim ? 'opacity-30 hover:opacity-100' : ''
            }`
      }`}
    >
      <Bot className={`sb-icon ${active ? 'text-accent' : 'text-text-tertiary'}`} />
      <span className="flex-1 min-w-0 truncate">
        {summary.title || t('knowledge.librarianTitle')}
      </span>
      <span className="flex items-center gap-1 shrink-0 text-text-tertiary">
        {summary.queued > 0 && (
          <span className="text-[11px] tabular-nums" data-librarian-queued={summary.queued}>
            +{summary.queued}
          </span>
        )}
        {summary.busy && (
          <Loader2 size={11} className="animate-spin text-accent" data-librarian-busy="" />
        )}
      </span>
    </div>
  )
}
