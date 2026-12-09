import type { HTMLAttributes, ReactNode } from 'react'
import { RedactedText } from './RedactedText'

/**
 * 图标槽 — 类型图标与状态图标共用同一列。
 * 不给状态单独留槽：done 是常态，空槽会让每行白吃一段缩进。
 * 两种图标都没有的行（混合步骤的合并行）连这一槽也不出：它没有东西可对齐，留一段空白只是缩进。
 */
export const ICON_SLOT = 'w-3.5 flex-shrink-0 flex items-center justify-center'

interface StepRowProps {
  /** 状态图标 — 传入时顶替类型图标（运行中 spinner、出错标记、待询问等） */
  lead?: ReactNode
  /** 类型图标 */
  icon?: ReactNode
  /** 图标与名称之间的小标记（如 bash 的「后台」标签）—— 属于这次调用的性质，
   *  该跟工具名挨在一起，而不是被摘要挤到行尾 */
  badge?: ReactNode
  /**
   * 类型标签 — 放不下时截断：混合段的「每种工具各几次」可以比一屏还长，不收就把整行（连同行尾的
   * 计数）顶出对话列，手机上整条对话都能左右滑。摘要的基准宽度是 0，所以总是摘要先让到没有，标签才开始收
   */
  label?: ReactNode
  /** 摘要 — 占满剩余宽度并截断 */
  detail?: ReactNode
  /** 紧贴摘要后的行内附注（如人工审批决定 `→ 你已允许一次`，类似 AskRecord 单行形态） */
  inlineNote?: ReactNode
  /** 行尾附加内容（计数徽章、生成中提示等） */
  trailing?: ReactNode
  /** 可展开 — 整行给出 hover 反馈；展开与否由下方内容自身体现，不额外出指示符 */
  expandable?: boolean
  onClick?: () => void
  /** 追加类名（展开态卡片头部覆盖内边距/描边） */
  className?: string
}

/**
 * 步骤行骨架 — 工具调用 / 文本步骤共用的单行布局。
 * 单图标列宽度固定，各类步骤行无论有无状态图标都在同一列起排。
 */
export function StepRow({
  lead,
  icon,
  badge,
  label,
  detail,
  inlineNote,
  trailing,
  expandable,
  onClick,
  className = ''
}: StepRowProps): React.JSX.Element {
  const glyph = lead ?? icon
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full flex items-center gap-2 px-1.5 py-1 rounded-lg text-left text-[11px] text-text-tertiary/80 transition-colors ${
        expandable
          ? 'hover:bg-bg-tertiary/45 hover:text-text-secondary cursor-pointer'
          : 'cursor-default'
      } ${className}`}
    >
      {glyph != null && <span className={ICON_SLOT}>{glyph}</span>}
      {badge}
      {label && (
        <span data-step-label="" className="font-medium text-text-secondary/85 min-w-0 truncate">
          {label}
        </span>
      )}
      <span className="flex-1 min-w-0 flex items-center gap-1.5">
        {detail != null && detail !== '' && (
          <span className="min-w-0 truncate text-text-tertiary/65">
            {typeof detail === 'string' ? <RedactedText text={detail} /> : detail}
          </span>
        )}
        {inlineNote}
      </span>
      {trailing}
    </button>
  )
}

/**
 * 行尾计数徽章 —— 合并行的调用次数、合并通知的条数共用这一枚。
 * 多余的 props（`data-*` 之类的语义锚点）原样落到 span 上，e2e 据此定位而不必认样式类。
 */
export function CountBadge({
  count,
  ...rest
}: { count: number } & HTMLAttributes<HTMLSpanElement>): React.JSX.Element {
  return (
    <span
      {...rest}
      className="flex-shrink-0 rounded-full bg-bg-tertiary/45 text-text-tertiary/85 px-1.5 text-[10px] leading-4 tabular-nums"
    >
      {count}
    </span>
  )
}
