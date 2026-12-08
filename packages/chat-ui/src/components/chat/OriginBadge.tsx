import { useContext } from 'react'
import { useTranslation } from 'react-i18next'
import type { InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import { ChatHostContext } from '../../host/chatHostContext'

/** 识别需要展示来源标签的输入种类（本机窗口打的不标） */
const BADGED_ORIGINS = new Set<Exclude<InputOrigin['kind'], 'local'>>([
  'remote',
  'chrome',
  'telegram',
  'parent-session',
  'session',
  'trigger'
])

/** 该来源是否需要展示来源标签（本机 / 无记录 / 未识别种类返回 false） */
export function hasOriginBadge(origin: InputOrigin | undefined): boolean {
  if (origin === undefined || origin.kind === 'local') return false
  return BADGED_ORIGINS.has(origin.kind)
}

/**
 * 用户气泡右上方的来源标签（`metadata.origin`，宿主按连接盖的章），采用统一中性轻色胶囊：本机窗口打的不标；
 * 远程连接标对端地址（悬停看连接与浏览器标识）；Chrome / Telegram 标渠道；别的会话发来的标「来自其他会话 / 来自父会话」，
 * 宿主能切会话时点它打开那条会话；触发器替 bot 发的标「触发器」（悬停看是哪个 bot、哪个埋点）。
 */
export function OriginBadge({ origin }: { origin: InputOrigin }): React.JSX.Element | null {
  const { t } = useTranslation()
  const openSession = useContext(ChatHostContext)?.openSession
  if (!hasOriginBadge(origin)) return null
  const chip =
    'px-2 py-px rounded-full text-[10px] font-medium bg-bg-tertiary/60 text-text-secondary'

  switch (origin.kind) {
    case 'remote': {
      const hint = t('message.originRemoteHint', {
        address: origin.address,
        clientId: origin.clientId
      })
      return (
        <span
          className={chip}
          data-origin="remote"
          title={origin.userAgent ? `${hint}\n${origin.userAgent}` : hint}
        >
          {origin.address
            ? t('message.originRemote', { address: origin.address })
            : t('message.originRemoteNoAddress')}
        </span>
      )
    }
    case 'chrome':
      return (
        <span className={chip} data-origin="chrome" title={t('message.originChromeHint')}>
          {t('message.originChrome')}
        </span>
      )
    case 'telegram':
      return (
        <span
          className={chip}
          data-origin="telegram"
          title={t('message.originTelegramHint', { userId: origin.userId })}
        >
          {t('message.originTelegram')}
        </span>
      )
    case 'session':
    case 'parent-session': {
      const parent = origin.kind === 'parent-session'
      const hint = origin.title
        ? t(parent ? 'message.originParentHint' : 'message.originSessionHint', {
            title: origin.title
          })
        : parent
          ? t('message.originParentHintNoTitle')
          : t('message.originSessionHintNoTitle', { sessionId: origin.sessionId })
      const label = t(parent ? 'message.originParent' : 'message.originSession')
      if (!openSession) {
        return (
          <span className={chip} data-origin={origin.kind} title={hint}>
            {label}
          </span>
        )
      }
      return (
        <button
          type="button"
          className={`${chip} hover:bg-bg-hover/70 hover:text-text-primary transition-colors`}
          data-origin={origin.kind}
          title={`${hint}\n${t('message.originOpenHint')}`}
          onClick={() => openSession(origin.sessionId)}
        >
          {label}
        </button>
      )
    }
    case 'trigger':
      return (
        <span
          className={chip}
          data-origin="trigger"
          title={t('message.originTriggerHint', { bot: origin.bot, trigger: origin.trigger })}
        >
          {t('message.originTrigger')}
        </span>
      )
    default:
      return null
  }
}
