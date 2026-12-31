import { selectSessionQueueItems, useChatStore } from '../../stores/chatStore'
import { queuedItem } from './conversationItems'
import { MessageRenderer } from './MessageRenderer'

/** 追加输入跟在当前计划之后。笔记本的输入卡片不随对话滚动，需要单独限高。 */
export function FollowUpQueue({
  inComposer = false
}: {
  inComposer?: boolean
}): React.JSX.Element | null {
  const sessionId = useChatStore((s) => s.activeSessionId)
  const queue = useChatStore(selectSessionQueueItems)
  const followUps = queue.filter((entry) => entry.mode === 'followUp')
  if (!sessionId || !followUps.length) return null

  return (
    <div
      key={sessionId}
      className={inComposer ? 'max-h-[25vh] overflow-y-auto thin-scrollbar' : undefined}
    >
      {followUps.map((entry) => (
        <MessageRenderer
          key={entry.submissionId}
          item={queuedItem(sessionId, entry)}
          lastAssistantId={null}
        />
      ))}
    </div>
  )
}
