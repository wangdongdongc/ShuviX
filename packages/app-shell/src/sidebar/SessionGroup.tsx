/**
 * SessionGroup —— 共享会话分组，从桌面 Sidebar.renderGroupedSessions 抽出。
 *
 * 一个分组 = 标题行（可选图标 + 标签 + 悬停浮现的 ⋮）+ 正文（通常为 SessionItem 列表）。排版是 Finder 侧栏的
 * 那一套（base.css 的 .sb-row / .sb-section）：可折叠的组是一行着色图标的「位置」，摊开的是小号灰字的分节标题。
 * 六种形态：
 *   - `project`（项目，文件夹图标，可折叠）
 *   - `knowledge`（知识库置顶特殊分组，Library 图标，可折叠，正文为作用域目录树 + 条目行）
 *   - `bots`（Bots 置顶特殊分组，Users 图标，可折叠，正文为 bot 档案列表 —— 与知识库同一副
 *     排版，只换图标；不用 Bot 图标是因为它已经是聊天会话行的身份图标）
 *   - `agents`（智能体档案置顶特殊分组，Bot 图标，可折叠，正文为 agent 档案列表）—— 这里用
 *     Bot 图标正是因为它指的就是「档案」，而 Bots 那组指的是一个个有人格的对话方
 *   - `policies`（安全策略置顶特殊分组，Shield 图标 —— 与设置页那个 tab 同一个图标，可折叠，
 *     正文为策略列表：内置置顶、用户随后、解析不过的缀末尾）
 *   - `hooks`（Hook 置顶特殊分组，Webhook 图标 —— 与设置页那个 tab 同一个图标，可折叠，
 *     正文与策略同构：内置置顶、用户随后、解析不过的缀末尾）
 *   - `skills`（技能置顶特殊分组，BookOpen 图标 —— 与设置页那个 tab 同一个图标，可折叠，
 *     正文是「目录行 + 默认目录的技能平铺」两层）
 *   - `temp`（临时对话，**摊开的纯分节**：无图标、无折叠）—— 它是侧栏最常用的落点，收在
 *     一层折叠后面只是每次多一次点击，而临时会话本来就没有「这个组是什么」要交代，图标与
 *     折叠箭头都只是噪音。
 *   - `section`（分节标题，如「项目」「Bots」）—— 与 `temp` 同一副排版，差别只在正文是**别的分组**
 *     而不是会话行（见下面 bodyShift）。侧栏顶栏留给产品名之后，「项目」就是靠它与「临时
 *     对话」长成一对并列的分节。
 *   - `bot`（「Bots」分节里的一个 bot，可折叠，正文是 bot 文件、Bot 知识库与它的会话 —— 与项目组同形，
 *     图标统一为 Bot）
 * 桌面与扩展共用——扩展只用单个 temp 分组，桌面对每个项目组 + 临时组 + 知识库组各渲染一个。
 *
 * 组头**没有一排小图标**：新建对话 / 新建 Bot 会话 / 项目配置 / 知识库刷新全部收进 `onMenu`
 * 那一份菜单（右键组头与点 ⋮ 同一个入口，见 RowMenuButton）。菜单由容器组装 ——
 * 各形态能做什么本就是容器（ProjectSessionGroups / KnowledgeGroup）才知道的事。唯一的例外是「新对话」那颗 `onAdd`
 * 的「+」：bot 组与「聊天」分节（`temp`）各有一颗 —— 开一条对话是这两处最常做的事，藏在菜单里多一次点击。
 */
import {
  Bot,
  BookOpen,
  Box,
  ChevronRight,
  FolderClosed,
  FolderOpen,
  Library,
  ListChecks,
  MessageSquare,
  Plus,
  Shield,
  Users,
  Webhook
} from 'lucide-react'
import type { ExperimentalFeature } from '@shuvix/chat-protocol/experimentalFeatures'
import { AnimatedCollapse } from '../common/AnimatedCollapse'
import { ExperimentalTag } from '../common/ExperimentalTag'
import { RowMenuButton } from './RowMenuButton'

export interface SessionGroupProps {
  label: string
  variant:
    | 'temp'
    | 'project'
    | 'knowledge'
    | 'bots'
    | 'agents'
    | 'policies'
    | 'hooks'
    | 'skills'
    | 'environments'
    | 'tracking'
    | 'section'
    | 'bot'
  /** 组头图标（只有 `bot` 形态用：bot 的头像）；缺省按形态取 */
  icon?: React.ReactNode
  /** 组头悬停时 ⋮ 旁边多一颗「+」（`bot` 形态与 `temp` 分节：新对话）；缺省没有 */
  onAdd?: (e: React.MouseEvent) => void
  /** 「+」的悬停提示 / 无障碍名 */
  addLabel?: string
  /** 整组淡显（找不到 bot 文件的那几组：会话还在，主人没了） */
  muted?: boolean
  /** 折叠态 + 切换；`temp` / `section` 形态是摊开的纯分节，两者都不传 */
  collapsed?: boolean
  onToggle?: () => void
  /** 活动组高亮（当前会话所属组） */
  active?: boolean
  /** 专注模式下整组淡化 */
  dim?: boolean
  /** 与上一节隔开（摊开的分节：上方多留一点白；不再画线） */
  showDividerAbove?: boolean
  /** 组头菜单（右键标题行 / 点 ⋮ 走同一个回调）；缺省即两者都无 */
  onMenu?: (e: React.MouseEvent) => void
  /** 实验功能：标签后缀一枚「实验」小标签 */
  experimental?: ExperimentalFeature
  /**
   * 导航行（手机布局的顶层列表，对标 iOS Mail 的「邮箱」那一层）：组头不再就地展开，点它是「进这一组」——
   * 行尾是会话数与一个箭头，正文不画，「+」也不画（新对话在进去之后那一页的第一行）。`temp` 形态给了它
   * 也画成一行（对话气泡图标），不再是摊开的分节。`key` 是这一组的 key，写在 `data-group-nav` 上（e2e 认它）
   */
  nav?: { key: string; count?: number; onOpen: () => void }
  /** 分组内的会话项（SessionItem 列表） */
  children: React.ReactNode
}

/** 组头的「+」：按场景决定是否常驻可见（折叠行常态藏起免得右侧排满图标；分节头或已展开组轻显） */
function addButton(
  onAdd: (e: React.MouseEvent) => void,
  addLabel: string | undefined,
  className: string
): React.JSX.Element {
  return (
    <button
      data-group-add=""
      onClick={(e) => {
        e.stopPropagation()
        onAdd(e)
      }}
      title={addLabel}
      aria-label={addLabel}
      className={`absolute flex h-7 w-7 items-center justify-center rounded-md text-text-tertiary hover:bg-bg-active hover:text-text-primary active:bg-bg-active transition-opacity ${className}`}
    >
      <Plus size={15} />
    </button>
  )
}

export function SessionGroup({
  label,
  variant,
  collapsed = false,
  onToggle,
  active = false,
  dim = false,
  showDividerAbove = false,
  onMenu,
  experimental,
  icon,
  onAdd,
  addLabel,
  muted = false,
  nav,
  children
}: SessionGroupProps): React.JSX.Element {
  // temp / section 是摊开的纯分节：没有折叠，也就没有折叠图标（见文件头注释）；导航行永远是一行
  const flat = (variant === 'temp' || variant === 'section') && !nav
  const Icon =
    variant === 'knowledge'
      ? Library
      : variant === 'bots'
        ? Users
        : variant === 'agents' || variant === 'bot'
          ? Bot
          : variant === 'policies'
            ? Shield
            : variant === 'hooks'
              ? Webhook
              : variant === 'skills'
                ? BookOpen
                : variant === 'environments'
                  ? Box
                  : variant === 'tracking'
                    ? ListChecks
                    : variant === 'temp'
                      ? MessageSquare
                      : collapsed || nav
                        ? FolderClosed
                        : FolderOpen
  return (
    <div className={`transition-opacity duration-200 ${dim ? 'opacity-30 hover:opacity-100' : ''}`}>
      {/* 当前会话所在的组：整组垫一层很淡的底（桌面侧栏上看得出「我在哪个项目里」；手机侧栏底色就是 bg-primary，
          这一层自然看不见） */}
      <div
        className={`mb-px rounded-[var(--sb-radius)] ${flat && showDividerAbove ? 'mt-1' : ''} ${
          active && !flat && !nav ? 'bg-bg-primary/30' : ''
        }`}
      >
        {flat ? (
          /* 分节标题（Bots / 项目 / 聊天）：全侧栏只有寥寥数个，保留 1 颗极轻的右对齐入口（聊天用 +，其余用 ⋮），
             避免成排竖点；聊天旁边同义的 ⋮ 仅悬停显现。 */
          <div
            data-group={variant}
            className="sb-section relative group/header"
            onContextMenu={onMenu}
          >
            <span
              data-has-add={onAdd ? '' : undefined}
              className={`flex items-center gap-[var(--sb-gap)] flex-1 min-w-0 ${
                onAdd ? 'pr-9 group-hover/header:pr-16' : onMenu ? 'pr-9' : ''
              }`}
            >
              <span className="truncate">{label}</span>
              {experimental && <ExperimentalTag feature={experimental} />}
            </span>
            {onAdd &&
              addButton(onAdd, addLabel, 'right-1 opacity-55 group-hover/header:opacity-100')}
            {onMenu && (
              <RowMenuButton
                className={
                  onAdd
                    ? 'absolute right-9 opacity-0 group-hover/header:opacity-100'
                    : 'absolute right-1 opacity-45 group-hover/header:opacity-100'
                }
                onOpen={onMenu}
              />
            )}
          </div>
        ) : (
          /* 可折叠的组（项目、Bots、智能体…）：折叠态右侧完全留白（悬停显现、触屏长按可呼出菜单），
             只在已展开或当前活跃的组上轻显操作入口，避免折叠列表右侧排满一列竖点。 */
          <div
            data-group={variant}
            data-group-nav={nav ? nav.key : undefined}
            className={`sb-row group/header cursor-pointer transition-colors active:bg-bg-active/70 ${
              active || !collapsed
                ? 'text-text-primary font-medium'
                : 'text-text-secondary hover:text-text-primary hover:bg-bg-hover/60'
            } ${muted ? 'opacity-50' : ''}`}
            onContextMenu={onMenu}
          >
            <button
              onClick={nav ? nav.onOpen : onToggle}
              data-has-add={onAdd && !nav ? '' : undefined}
              className={`flex items-center gap-[var(--sb-gap)] flex-1 min-w-0 self-stretch text-left ${
                nav
                  ? ''
                  : !collapsed || active
                    ? onAdd
                      ? 'pr-16'
                      : onMenu
                        ? 'pr-9'
                        : ''
                    : onAdd
                      ? 'group-hover/header:pr-16'
                      : onMenu
                        ? 'group-hover/header:pr-9'
                        : ''
              }`}
            >
              {icon ? (
                <span className="sb-icon">{icon}</span>
              ) : (
                <Icon
                  className={`sb-icon transition-colors ${
                    active || !collapsed
                      ? 'text-accent'
                      : 'text-text-tertiary/85 group-hover/header:text-text-secondary'
                  }`}
                />
              )}
              <span className={`truncate ${muted ? 'line-through' : ''}`}>{label}</span>
              {experimental && <ExperimentalTag feature={experimental} />}
              {nav && (
                <span className="ml-auto flex shrink-0 items-center gap-1 text-text-tertiary">
                  {nav.count !== undefined && nav.count > 0 && (
                    <span data-group-count="" className="text-[0.9em] tabular-nums">
                      {nav.count}
                    </span>
                  )}
                  <ChevronRight className="h-[1em] w-[1em]" aria-hidden="true" />
                </span>
              )}
            </button>
            {onAdd &&
              !nav &&
              addButton(
                onAdd,
                addLabel,
                `right-9 ${
                  !collapsed || active
                    ? 'opacity-50 group-hover/header:opacity-100'
                    : 'opacity-0 group-hover/header:opacity-100'
                }`
              )}
            {onMenu && !nav && (
              <RowMenuButton
                className={`absolute right-1 ${
                  !collapsed || active
                    ? 'opacity-45 group-hover/header:opacity-100'
                    : 'opacity-0 group-hover/header:opacity-100'
                }`}
                onOpen={onMenu}
              />
            )}
          </div>
        )}
        {nav ? null : flat ? (
          <div>{children}</div>
        ) : (
          <AnimatedCollapse open={!collapsed}>
            <div className="sb-body">{children}</div>
          </AnimatedCollapse>
        )}
      </div>
    </div>
  )
}
