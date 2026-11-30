import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown from 'react-markdown'
import { Check, Copy } from 'lucide-react'
import type { AssistantMessage } from '../../stores/chatStore'
import { copyToClipboard } from '../../utils/clipboard'
import {
  markdownComponents,
  markdownRemarkPlugins,
  markdownRehypePlugins
} from './markdownComponents'
import { useRestoreForCopy } from '../../hooks/useRedaction'
import { useChatDensity } from '../../host/chatHostContext'

/**
 * 压缩摘要行 —— compaction entry 的投影（一条带 `isCompactionSummary` 的 assistant 消息）。
 *
 * 它是**边界标记**，不是某一轮的终答：buildVisibleItems 让它自成一项，不并入前后任何一张
 * 助手卡（并进去的话，一段被中止的过程会把摘要当成自己的「结论」）。呈现上是一枚居中的浅底圆角
 * 小胶囊（「以上已压缩成摘要」，无 icon、无横向分割线）：它上面的消息（往上翻就接上来，见
 * useCompactedHistory）模型已经看不到了，只剩这段摘要；点开后在下方展示模型写的摘要正文，
 * 并保留复制按钮。
 */
export function CompactionNoticeRow({ msg }: { msg: AssistantMessage }): React.JSX.Element {
  const { t } = useTranslation()
  // 触屏密度（手机）没有悬浮：悬浮才显形的按钮常驻
  const touch = useChatDensity() === 'touch'
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const restore = useRestoreForCopy()
  const handleCopy = (): void => {
    copyToClipboard(restore(msg.content))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  return (
    <div
      className="px-4 py-2"
      data-system-notice="compaction"
      data-notice-state={expanded ? 'expanded' : 'collapsed'}
    >
      <div className="flex justify-center">
        <button
          type="button"
          data-compaction-divider=""
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className={`cursor-pointer rounded-full bg-bg-tertiary/60 text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-secondary ${
            touch ? 'px-3.5 py-1 text-xs' : 'px-3 py-0.5 text-[11px] leading-5'
          }`}
        >
          {t('compact.dividerLabel')}
        </button>
      </div>
      {expanded && (
        <div className="relative group/notice mt-2 rounded-lg bg-bg-tertiary/35 px-3.5 py-2.5">
          <button
            type="button"
            onClick={handleCopy}
            className={`absolute right-2 top-2 rounded p-1 text-text-tertiary ${touch ? '' : 'opacity-0 group-hover/notice:opacity-100'} hover:text-text-secondary transition-opacity`}
            title={t('message.copy')}
          >
            {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
          </button>
          <div className="markdown-body pr-6 text-sm">
            <ReactMarkdown
              remarkPlugins={markdownRemarkPlugins}
              rehypePlugins={markdownRehypePlugins}
              components={markdownComponents}
            >
              {msg.content}
            </ReactMarkdown>
          </div>
        </div>
      )}
    </div>
  )
}
