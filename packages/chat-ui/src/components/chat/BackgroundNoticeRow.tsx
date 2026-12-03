import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { UserTextMessage } from '../../stores/chatStore'
import { SystemNoticeRow } from './SystemNoticeRow'
import { CountBadge } from './StepRow'
import { summarizeSystemNotice } from './systemNotice'
import { STREAM_PRE_CLASS } from './detailViewport'
import { RedactedText } from './RedactedText'

/**
 * 后台完成通知行 —— **自动续跑**那一轮的输入。
 *
 * 在对话流中，若其后紧跟助手回复（或正在流式续跑），由 `conversationItems.ts` 并入助手过程步骤，
 * 随相邻工具调用一起折叠进 `StepGroup`；展开后（或孤立出现时）以无图标极简步骤行呈现。
 * 摘要位放解析出的人读一句（命令 · 状态 · 时长 / 标题 · 状态，见 systemNotice.ts）；
 * 正文是写给模型看的原文（带标签），展开态按等宽原样给出，不走 markdown —— 那不是文章。
 */
export function BackgroundNoticeRow({
  msg,
  inline = false
}: {
  msg: UserTextMessage
  /** 嵌在过程步骤组（StepGroup / AssistantBubble）内时去掉外层边距 */
  inline?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const notices = useMemo(() => summarizeSystemNotice(msg.content), [msg.content])
  return (
    <SystemNoticeRow
      kind="background"
      inline={inline}
      label={t('backgroundNotice.title')}
      // 多条通知之间用竖线分隔：每句内部已经用 · 连着 命令 · 状态 · 时长，再用 · 就读不出边界
      detail={notices.map((n) => n.text).join(' | ')}
      trailing={notices.length > 1 ? <CountBadge count={notices.length} /> : undefined}
    >
      <pre className={`${STREAM_PRE_CLASS} my-1`}>
        <RedactedText text={msg.content} />
      </pre>
    </SystemNoticeRow>
  )
}

/**
 * 连续多条孤立后台任务完成通知的合并折叠行（后无助手续跑时使用）：
 * 折叠态单行展示统一标题、汇总摘要与条数徽章；展开后逐条渲染紧凑的 BackgroundNoticeRow，
 * 每条仍可单独点开查看原始通知正文。
 */
export function BackgroundNoticeGroup({ msgs }: { msgs: UserTextMessage[] }): React.JSX.Element {
  const { t } = useTranslation()
  const detail = useMemo(() => {
    const seen = new Set<string>()
    for (const msg of msgs) {
      for (const notice of summarizeSystemNotice(msg.content)) {
        if (notice.text) seen.add(notice.text)
      }
    }
    return [...seen].join(' | ')
  }, [msgs])
  return (
    <SystemNoticeRow
      kind="background"
      label={t('backgroundNotice.title')}
      detail={detail}
      trailing={<CountBadge count={msgs.length} />}
    >
      <div className="space-y-0.5">
        {msgs.map((m) => (
          <BackgroundNoticeRow key={m.id} msg={m} inline />
        ))}
      </div>
    </SystemNoticeRow>
  )
}
