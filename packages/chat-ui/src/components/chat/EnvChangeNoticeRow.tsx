import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { UserTextMessage } from '../../stores/chatStore'
import { SystemNoticeRow } from './SystemNoticeRow'
import { STREAM_PRE_CLASS } from './detailViewport'
import { RedactedText } from './RedactedText'

function formatEnvChangeDetail(
  msg: UserTextMessage,
  t: (key: string, opts?: Record<string, unknown>) => string
): string {
  const envId = msg.metadata?.noticeEnvId
  const envName =
    envId === HOST_ENVIRONMENT_ID
      ? t('runtimeEnv.hostName')
      : msg.metadata?.noticeEnvName?.trim() || ''
  if (envName) {
    return t('envChangeNotice.switchedTo', { name: envName })
  }
  return msg.content.replace(/<\/?environment-change>/g, '').trim()
}

/**
 * 附着在用户气泡正上方右对齐的极简运行环境变更标注（与日期变更通知同形；点击可展开完整新环境信息）。
 * 切换运行环境后发送首条消息时，环境变更通知与紧跟其后的用户消息合成同一项，不再单独占一行。
 */
export function InlineEnvChangeNotice({ msg }: { msg: UserTextMessage }): React.JSX.Element {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const detail = useMemo(() => formatEnvChangeDetail(msg, t), [msg, t])
  return (
    <div
      data-system-notice="env-change"
      data-notice-state={expanded ? 'expanded' : 'collapsed'}
      className="flex max-w-[85%] flex-col items-end"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="px-1 text-[11px] leading-4 text-text-tertiary hover:text-text-secondary transition-colors cursor-pointer"
      >
        {detail}
      </button>
      {expanded && (
        <pre className={`${STREAM_PRE_CLASS} mt-1 max-w-full text-left`}>
          <RedactedText text={msg.content} />
        </pre>
      )}
    </div>
  )
}

/**
 * 兜底的独立运行环境变更通知行 —— 仅在环境变更通知后面未紧跟普通用户消息时使用。
 * 点击展开可看写给模型的完整 `<environment-change>` 原文。
 */
export function EnvChangeNoticeRow({ msg }: { msg: UserTextMessage }): React.JSX.Element {
  const { t } = useTranslation()
  const detail = useMemo(() => formatEnvChangeDetail(msg, t), [msg, t])
  return (
    <SystemNoticeRow kind="env-change" label={t('envChangeNotice.title')} detail={detail}>
      <pre className={`${STREAM_PRE_CLASS} my-1`}>
        <RedactedText text={msg.content} />
      </pre>
    </SystemNoticeRow>
  )
}
