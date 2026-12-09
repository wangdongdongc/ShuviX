/**
 * 属性卡字段槽位里的选择器 —— **直接复用仓库既有的成熟组件**，不另造轮子：
 *   - `shuvix-tools`（csv）→ ToolSelectList（分组勾选、MCP 连接态、skill 启停）
 *   - `shuvix-model`（select）→ ModelSelect（提供商图标、能力标记、搜索、清除）
 *   - OKF 条目的 type / status（select）→ EnumField（契约封闭
 *     枚举的原生下拉；状态带生命周期圆点）。候选项直接引契约常量 —— 它们是静态
 *     契约，不像工具/模型那样依赖运行时目录。
 *   - `shuvix-thinking`（select）→ 同一个 EnumField，候选项是 SELECTABLE_THINKING_LEVELS
 *     （与输入框思考选择器同一份，解析器也只收这几档）。
 *   - `shuvix-prompt-blocks`（csv）→ 固定词表的多选弹层（PromptBlocksField），每项带一句说明。
 *   - 其余 csv 键 → 纯文本逗号串输入。分派按**键**而非 kind：kind 只说"是个列表"，
 *     该配哪个控件是键的事。
 *
 * 卡片本身是纯 DOM 的 CM6 widget，故这里由 LivePreviewEditor 用独立 React root
 * 挂进槽位（widget.destroy → unmount）。独立 root 不继承应用的 Provider，但两个
 * 组件依赖的都是全局单例（i18next 默认实例、zustand store、getChatApi），无需 Provider。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { ModelSelect, useModelCatalogStore, getChatApi } from '@shuvix/chat-ui'
import { formatModelRef, resolveModelRef } from '@shuvix/chat-protocol/agentModelRef'
import {
  AGENT_PROMPT_BLOCKS,
  AGENT_PROMPT_BLOCKS_KEY,
  isAgentPromptBlock,
  orderPromptBlocks
} from '@shuvix/chat-protocol/agentPromptBlocks'
import {
  AGENT_MODEL_KEY,
  AGENT_THINKING_KEY,
  TRACK_STATUS_KEY
} from '@shuvix/chat-protocol/shuvixMdDescriptors'
import { TRACKING_MARKER_TYPE, TRACKING_STATUSES } from '@shuvix/chat-protocol/trackingNotes'
import { SELECTABLE_THINKING_LEVELS } from '@shuvix/chat-protocol/types/thinking'
import {
  KNOWLEDGE_MARKER_TYPE,
  KNOWLEDGE_TYPES,
  OKF_STATUSES,
  OKF_STATUS_KEY,
  OKF_TYPE_KEY
} from '@shuvix/chat-protocol/knowledge'
import { ToolSelectList, type ToolItem } from '../common/ToolSelectList'

export interface FrontmatterFieldPickerProps {
  /** frontmatter 键名 —— csv 的控件按它分派（见文件头注释） */
  fieldKey: string
  /** 本文件的 `shuvix: <type>` 类型段 —— OKF 条目的键名是通用词（`type` / `status`），
   *  只按键分派会和将来别家契约的同名键撞上，故分派看「类型 + 键」 */
  markerType: string
  kind: 'csv' | 'select'
  /** 当前行的原始值（csv 逗号串 / 模型 ref） */
  value: string
  /** 写回（null = 删除该键） */
  onChange: (next: string | null) => void
  /** 只读（内置档案 / 只读预览）：控件照常渲染但不可交互 */
  readOnly?: boolean
  /**
   * 显示的值不来自这份文件，而是 ShuviX 补上的（md 扩展元数据，见 FrontmatterFillField）：值的文字换成
   * 强调色 + 点状下划线 —— 只做样式上的区别，不挂文字标签；说明在补缺行包裹的悬停提示里。
   * 目前只有 select 的两个补缺键（模型 / 思考档位）用得到，其余控件忽略它
   */
  sourced?: boolean
  /**
   * 手机那一副长相（属性卡的 `compact`）：清单排成小标签，超过两行的收成「+N」，点它展开全部。
   * 只有多选清单（工具、提示词块）认它
   */
  compact?: boolean
}

/** 单个控件的入参（分派由外层做完，控件本身不看文件类型 / key / kind） */
type FieldControlProps = Omit<FrontmatterFieldPickerProps, 'kind' | 'fieldKey' | 'markerType'>

/** 「值来自 ShuviX」的文字样式（atomic-panel.css）：强调色 + 点状下划线 */
const SOURCED_VALUE = 'cm-shuvix-fmcard-sourced'

/**
 * 卡上控件的共同外观（与 frontmatterCard.ts 的 CONTROL 同一套话）：静止时不描边不填底，
 * 悬停淡底、聚焦才填底描边 —— 属性卡是一张清单，不到交互那一刻控件不该像控件。
 * 描边颜色由各控件自己补（正常态 border-transparent，管线下拉的警示态换琥珀）。
 * 尺寸同样照它的约定：leading-5 + py-px + 1px 描边 = 24px，一行 26px。
 */
const FLAT_CONTROL =
  'appearance-none rounded-md border bg-transparent transition-colors enabled:hover:bg-bg-tertiary/40 focus:outline-none focus:bg-bg-primary focus:border-accent/50'

/**
 * 手机那一副长相里的清单：一项一枚小标签，超过两行的收成「+N」，点「+N」展开全部。
 *
 * 「两行」是量出来的，不是数出来的（工具名有长有短）：每次渲染后看各枚标签落在第几行，从末尾一枚一枚藏起来、
 * 直到连同「+N」都在两行之内。藏与显直接写 DOM（`hidden`）—— 量完再 setState 会先画出一帧没收的。
 */
function ChipList({
  entries,
  formatEntry
}: {
  entries: string[]
  formatEntry?: (entry: string) => string
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return undefined
    const chips = [...box.querySelectorAll<HTMLElement>('[data-chip]')]
    const more = box.querySelector<HTMLElement>('[data-chip-more]')
    const clamp = (): void => {
      for (const chip of chips) chip.hidden = false
      if (!more) return
      more.hidden = true
      if (expanded) return
      const rows = (): number =>
        new Set([...chips, more].filter((node) => !node.hidden).map((node) => node.offsetTop)).size
      if (rows() <= 2) return
      more.hidden = false
      let shown = chips.length
      while (shown > 1 && rows() > 2) {
        shown -= 1
        chips[shown].hidden = true
        more.textContent = `+${chips.length - shown}`
      }
    }
    clamp()
    // 宽度变了（转屏）一行放得下的枚数也变
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(clamp)
    observer.observe(box)
    return () => observer.disconnect()
  }, [entries, expanded])
  return (
    <div ref={boxRef} className="cm-shuvix-fmcard-chiplist flex min-w-0 flex-1 flex-wrap gap-1.5">
      {entries.map((entry, index) => (
        <span
          // 清单里可能有重复项（手写的 `read, read`）：键带上位置
          key={`${index}:${entry}`}
          data-chip={entry}
          className={`cm-shuvix-fmcard-chip rounded-md bg-bg-tertiary px-1.5 py-0.5 text-[12px] leading-5 text-text-secondary ${
            formatEntry ? '' : 'font-mono'
          }`}
        >
          {formatEntry ? formatEntry(entry) : entry}
        </span>
      ))}
      <button
        type="button"
        data-chip-more=""
        onMouseDown={(e) => {
          // 展开清单，不是打开选择弹层（外层那一整块才是触发器）
          e.preventDefault()
          e.stopPropagation()
          setExpanded(true)
        }}
        className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[12px] leading-5 text-accent"
      />
    </div>
  )
}

/**
 * 多选清单的共用外壳：紧凑触发器 + 弹层（工具白名单与提示词块共用，弹层里放什么由调用方给）。
 *
 * 弹层经 portal 渲染到 body（fixed 定位 + 空间不足时上翻）—— 属性卡的圆角盒子带
 * `overflow-hidden`（分隔线与圆角要它），absolute 定位的弹层会被裁掉；ModelSelect
 * 早就是这么逃逸的，这里同策。
 *
 * 触发器上的清单**折行、不截断**：内置档案只读，触发器禁用、弹层打不开，这一行就是看见清单的
 * 唯一地方。箭头留在首行（mt-1 = (20px 行高 - 12px 图标) / 2），只有一行时高度不变。
 */
function PopoverListField({
  value,
  onChange,
  readOnly = false,
  compact = false,
  panelClassName,
  width = 300,
  onOpened,
  normalize,
  formatEntry,
  children
}: FieldControlProps & {
  /** 弹层的标识 class（e2e 与样式按它找） */
  panelClassName: string
  width?: number
  /** 弹层打开的那一刻（懒加载候选项用） */
  onOpened?: () => void
  /** 写回前整理草稿（如按固定次序排）；缺省原样 */
  normalize?: (draft: string[]) => string[]
  /** 仅用于展示的条目格式化（如将提示词块键名译为与上下文浮窗一致的本地化标签）；写回仍保留原始键名 */
  formatEntry?: (entry: string) => string
  /** 弹层内容：当前草稿 + 改草稿 */
  children: (selected: string[], setSelected: (next: string[]) => void) => React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  /** 弹层打开期间的草稿（null = 未打开）—— 见下方 closePanel 的一次性写回 */
  const [draft, setDraft] = useState<string[] | null>(null)
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties | null>(null)
  const triggerRef = useRef<HTMLElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const enabled = useMemo(
    () =>
      value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    [value]
  )

  /**
   * 关闭即写回（一次）。**不逐项写回**：每次写回都会让 YAML 变化 → widget 重建 →
   * React root 卸载 → 弹层消失，多选就得反复打开；一次性写回同时把一整轮选择
   * 收敛成一步 undo。
   */
  const closePanel = useCallback(() => {
    setOpen(false)
    setPanelStyle(null)
    setDraft((current) => {
      if (current) {
        const next = normalize ? normalize(current) : current
        if (next.join(', ') !== enabled.join(', ')) {
          onChange(next.length > 0 ? next.join(', ') : null)
        }
      }
      return null
    })
  }, [enabled, onChange, normalize])

  /** 定位：贴触发器下方右对齐；下方空间不足则上翻。在开合的那一刻算（rect 此刻已知） */
  const toggleOpen = useCallback(() => {
    if (open) {
      closePanel()
      return
    }
    setOpen((prev) => {
      if (prev) return prev
      const el = triggerRef.current
      if (!el) return false
      setDraft(enabled)
      const r = el.getBoundingClientRect()
      const below = window.innerHeight - r.bottom - 8
      const flip = below < 200 && r.top > below
      setPanelStyle({
        position: 'fixed',
        width,
        maxHeight: Math.min(320, flip ? r.top - 8 : below),
        left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
        ...(flip ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 })
      })
      return true
    })
    onOpened?.()
  }, [open, closePanel, enabled, width, onOpened])

  // 点外部关闭：触发器与弹层都算「内部」（弹层已 portal 到 body，不在触发器子树里）
  useEffect(() => {
    if (!open) return undefined
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return
      closePanel()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closePanel()
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, closePanel])

  return (
    <>
      {compact ? (
        // 手机：清单是一排小标签；整块是触发器（只读时点了没反应），「+N」自己拦下那一下
        <div
          ref={triggerRef as React.Ref<HTMLDivElement>}
          role={readOnly ? undefined : 'button'}
          data-list-trigger=""
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (!readOnly) toggleOpen()
          }}
          className="flex w-full items-start gap-2 px-2 py-0.5"
        >
          {enabled.length > 0 ? (
            <ChipList entries={enabled} formatEntry={formatEntry} />
          ) : (
            <span className="min-w-0 flex-1 text-[12px] leading-6 text-text-tertiary/70">
              {t('notebook.frontmatter.unset')}
            </span>
          )}
          {!readOnly && <ChevronDown size={14} className="mt-1.5 shrink-0 text-text-tertiary" />}
        </div>
      ) : (
        <button
          ref={triggerRef as React.Ref<HTMLButtonElement>}
          type="button"
          disabled={readOnly}
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (!readOnly) toggleOpen()
          }}
          className={`${FLAT_CONTROL} border-transparent flex items-start gap-1.5 max-w-full px-2 py-px text-left text-[12px] leading-5 text-text-primary disabled:cursor-default disabled:text-text-secondary`}
        >
          <span
            className={`min-w-0 whitespace-normal break-words ${formatEntry ? '' : 'font-mono'}`}
          >
            {enabled.length > 0
              ? formatEntry
                ? enabled.map(formatEntry).join(t('systemPrompt.listSeparator'))
                : enabled.join(', ')
              : t('notebook.frontmatter.unset')}
          </span>
          <ChevronDown size={12} className="mt-1 shrink-0 text-text-tertiary" />
        </button>
      )}
      {open &&
        panelStyle &&
        createPortal(
          <div
            ref={panelRef}
            style={panelStyle}
            className={`${panelClassName} z-50 overflow-y-auto rounded-xl border border-border-secondary bg-bg-secondary shadow-lg p-1.5`}
          >
            {children(draft ?? enabled, setDraft)}
          </div>,
          document.body
        )}
    </>
  )
}

/** 工具白名单编辑：ToolSelectList 弹层，候选项打开时才拉 */
function ToolsField({
  value,
  onChange,
  readOnly = false,
  compact
}: FieldControlProps): React.JSX.Element {
  const { t } = useTranslation()
  const [tools, setTools] = useState<ToolItem[]>([])

  const load = useCallback(() => {
    if (tools.length > 0) return
    void getChatApi()
      .tools.list()
      .then((list) => {
        // 派发工具 agent 不在 tools.list 里（那份清单服务于聊天工具选择器，它是 hidden），
        // 但它是 shuvix-tools 的合法条目 —— 合成注入
        setTools([
          ...list,
          { name: 'agent', label: t('tool.subAgentDispatchLabel'), group: 'agent' }
        ])
      })
  }, [tools.length, t])

  return (
    <PopoverListField
      value={value}
      onChange={onChange}
      readOnly={readOnly}
      compact={compact}
      panelClassName="cm-shuvix-fmcard-tools-panel"
      onOpened={load}
    >
      {(selected, setSelected) => (
        <ToolSelectList tools={tools} enabledTools={selected} onChange={setSelected} compact />
      )}
    </PopoverListField>
  )
}

/** 写回提示词块清单：认识的按词表次序，不认识的（手写的、新版本才有的）原样留在后面 —— 不替用户删 */
function normalizePromptBlocks(draft: string[]): string[] {
  const known = orderPromptBlocks(draft.map((name) => name.toLowerCase()))
  const unknown = draft.filter((name) => !isAgentPromptBlock(name.toLowerCase()))
  return [...known, ...new Set(unknown)]
}

/**
 * 提示词块（`shuvix-prompt-blocks`）：固定词表的多选，每一项带一句说明 —— 用户不必记块名，也不会打错。
 * 列的次序就是系统提示词里的次序（清单是集合，写回时按它排）。
 */
function PromptBlocksField({
  value,
  onChange,
  readOnly = false,
  compact
}: FieldControlProps): React.JSX.Element {
  const { t } = useTranslation()
  const formatBlockLabel = useCallback(
    (raw: string): string => {
      const key = raw.toLowerCase()
      if (!isAgentPromptBlock(key)) return raw
      return t(`context.source.${key}`, {
        defaultValue: t(`systemPrompt.source.${key}`, { defaultValue: raw })
      })
    },
    [t]
  )
  return (
    <PopoverListField
      value={value}
      onChange={onChange}
      readOnly={readOnly}
      compact={compact}
      panelClassName="cm-shuvix-fmcard-blocks-panel"
      width={340}
      normalize={normalizePromptBlocks}
      formatEntry={formatBlockLabel}
    >
      {(selected, setSelected) => {
        const on = new Set(selected.map((name) => name.toLowerCase()))
        const toggle = (name: string): void =>
          setSelected(
            on.has(name)
              ? selected.filter((entry) => entry.toLowerCase() !== name)
              : [...selected, name]
          )
        return AGENT_PROMPT_BLOCKS.map((name) => {
          const label = formatBlockLabel(name)
          return (
            <label
              key={name}
              data-prompt-block={name}
              className="flex items-start gap-1.5 w-full px-2 py-1 rounded-md hover:bg-bg-hover transition-colors cursor-pointer"
            >
              <input
                type="checkbox"
                checked={on.has(name)}
                onChange={() => toggle(name)}
                className="mt-0.5 rounded border-border-primary accent-accent w-3.5 h-3.5 flex-shrink-0"
              />
              <span className="min-w-0">
                <span className="flex items-baseline gap-1.5">
                  <span className="text-[11.5px] font-medium text-text-primary">{label}</span>
                  {label !== name && (
                    <span className="text-[10px] font-mono text-text-tertiary/80">{name}</span>
                  )}
                </span>
                <span className="block text-[10px] leading-4 text-text-tertiary">
                  {t(`tool.promptBlock.${name}`)}
                </span>
              </span>
            </label>
          )
        })
      }}
    </PopoverListField>
  )
}

/** 模型选择：ModelSelect 自带 portal 下拉与清除，直接受控接进来 */
function ModelField({
  value,
  onChange,
  readOnly = false,
  sourced = false
}: FieldControlProps): React.JSX.Element {
  const availableModels = useModelCatalogStore((s) => s.availableModels)
  const allProviders = useModelCatalogStore((s) => s.providers)
  // 只列**已启用**的提供商 —— 传全量会把没开启的也渲染成分组（同 ModelPicker 的过滤）
  const providers = useMemo(() => allProviders.filter((p) => p.isEnabled), [allProviders])
  // `<provider>/<model>` 与裸 `<model>` 都能读（解析规则与 agent 档案一致）
  const resolved = useMemo(() => resolveModelRef(value, availableModels), [value, availableModels])

  // 有值但解析不出（提供商停用 / 模型已删）：占位文案退回原始 ref，
  // 否则显示「选择模型」会让人以为没设置，一选就把档案里的值静默改掉
  const unresolved = value.trim() !== '' && !resolved

  return (
    <ModelSelect
      availableModels={availableModels}
      providers={providers}
      provider={resolved?.providerId ?? ''}
      model={resolved?.modelId ?? ''}
      placeholder={unresolved ? value.trim() : undefined}
      readonly={readOnly}
      width={230}
      flat
      valueClassName={sourced ? SOURCED_VALUE : undefined}
      allowClear
      onChange={(provider, model) =>
        onChange(provider && model ? formatModelRef(provider, model) : null)
      }
    />
  )
}

/**
 * 通用列表输入：逗号串原样编辑（回车/失焦提交，Esc 还原，清空即删键）。
 * 视觉与属性卡的文本行同源（同一套 bg/圆角/焦点描边），只是收窄成槽位宽度。
 *
 * 非受控（defaultValue + ref）：写回会改 YAML → CM6 重建 widget → 本 React root
 * 整个卸载重挂，外部值变化天然由重挂承接，不需要 state 去追 prop。
 */
function TextListField({
  value,
  onChange,
  readOnly = false
}: FieldControlProps): React.JSX.Element {
  const { t } = useTranslation()

  const commit = (next: string): void => {
    const cleaned = next.replace(/\s*\n+\s*/g, ' ').trim()
    if (cleaned === value.trim()) return
    onChange(cleaned === '' ? null : cleaned)
  }

  return (
    <input
      defaultValue={value}
      disabled={readOnly}
      placeholder={t('notebook.frontmatter.unset')}
      className={`cm-shuvix-fmcard-input ${FLAT_CONTROL} border-transparent w-full max-w-[320px] px-2 py-px text-[12px] font-mono leading-5 text-text-primary placeholder:text-text-tertiary/70 disabled:opacity-60`}
      onBlur={(e) => commit(e.target.value)}
      onKeyDown={(e) => {
        // 卡内按键不外泄给编辑器（同 ToolsField / 属性卡文本行）
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          e.currentTarget.blur()
        } else if (e.key === 'Escape') {
          e.currentTarget.value = value
          e.currentTarget.blur()
        }
      }}
    />
  )
}

/**
 * OKF 条目状态的生命周期圆点 —— 一眼可辨，色彩不承载唯一信息。`draft` 是「还没定稿」（琥珀，
 * 同侧栏那枚草稿徽标），`deprecated` 才是灰的退场态。
 */
const OKF_STATUS_DOT: Record<string, string> = {
  draft: 'bg-amber-400',
  stable: 'bg-green-500',
  deprecated: 'bg-text-tertiary/50'
}

/** 跟踪项状态的圆点：在跟 = 强调色，等待中 = 琥珀（同收件箱行上的标签），已归档 = 灰 */
const TRACK_STATUS_DOT: Record<string, string> = {
  active: 'bg-accent',
  waiting: 'bg-amber-400',
  archived: 'bg-text-tertiary/50'
}

/**
 * 契约封闭枚举的下拉（原生 select + 自绘箭头，样式对齐卡片输入框）。
 * 空值 = 删除该键（同其它控件的 onChange(null) 约定，读者对缺失自有缺省）；
 * 枚举外的手改值如实并入候选（不静默吞掉 —— 保存前它仍是文件里的事实）。
 *
 * `sourced`：值的文字由盖在下拉上的一层 span 画（下拉自己的字透明）—— 原生 select 的 text-decoration
 * 各平台不一定画，下划线的长度也只该到字为止，不该铺满按最长候选撑开的宽度。
 */
function EnumField({
  options,
  dotByValue,
  value,
  onChange,
  readOnly = false,
  sourced = false
}: FieldControlProps & {
  options: readonly string[]
  dotByValue?: Record<string, string>
}): React.JSX.Element {
  const { t } = useTranslation()
  const current = value.trim()
  const opts = current && !options.includes(current) ? [current, ...options] : [...options]
  return (
    <span className="cm-shuvix-fmcard-enum flex items-center gap-1.5">
      {dotByValue && current !== '' && (
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotByValue[current] ?? 'bg-text-tertiary/50'}`}
        />
      )}
      <span className="relative">
        <select
          value={current}
          disabled={readOnly}
          className={`cm-shuvix-fmcard-input ${FLAT_CONTROL} border-transparent pl-2 pr-6 py-px text-[12px] font-mono leading-5 ${
            sourced && current !== '' ? 'text-transparent' : 'text-text-primary'
          } disabled:opacity-60 cursor-pointer disabled:cursor-default`}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <option value="" className="text-text-primary">
            {t('notebook.frontmatter.unset')}
          </option>
          {opts.map((o) => (
            <option key={o} value={o} className="text-text-primary">
              {o}
            </option>
          ))}
        </select>
        {sourced && current !== '' && (
          <span
            aria-hidden
            className={`${SOURCED_VALUE} absolute left-0 top-1/2 -translate-y-1/2 pl-[9px] pointer-events-none text-[12px] font-mono leading-5`}
          >
            {current}
          </span>
        )}
        <ChevronDown
          size={11}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 pointer-events-none text-text-tertiary"
        />
      </span>
    </span>
  )
}

export function FrontmatterFieldPicker({
  fieldKey,
  markerType,
  kind,
  value,
  onChange,
  readOnly,
  sourced,
  compact
}: FrontmatterFieldPickerProps): React.JSX.Element {
  if (kind === 'select') {
    // **按键显式分派**：模型选择器只认模型键。曾经它是 select 的兜底，于是任何新加的
    // select 字段（如已退役的工作流重入策略）都会静默变成一个写着「选择模型」的模型下拉 ——
    // 属性卡不认识某个键时，退回自由文本下拉才是诚实的降级。
    if (fieldKey === AGENT_MODEL_KEY) {
      return <ModelField value={value} onChange={onChange} readOnly={readOnly} sourced={sourced} />
    }
    if (fieldKey === AGENT_THINKING_KEY) {
      return (
        <EnumField
          options={SELECTABLE_THINKING_LEVELS}
          value={value}
          onChange={onChange}
          readOnly={readOnly}
          sourced={sourced}
        />
      )
    }
    if (markerType === TRACKING_MARKER_TYPE && fieldKey === TRACK_STATUS_KEY) {
      return (
        <EnumField
          options={TRACKING_STATUSES}
          dotByValue={TRACK_STATUS_DOT}
          value={value}
          onChange={onChange}
          readOnly={readOnly}
        />
      )
    }
    // OKF 条目的键名是通用词（type / status），先按标记类型收窄再按键分派 ——
    // 别家契约里的同名键不该拿到知识库的候选项
    const okf = markerType === KNOWLEDGE_MARKER_TYPE
    const options = okf
      ? fieldKey === OKF_TYPE_KEY
        ? KNOWLEDGE_TYPES
        : fieldKey === OKF_STATUS_KEY
          ? OKF_STATUSES
          : []
      : []
    return (
      <EnumField
        options={options}
        dotByValue={okf && fieldKey === OKF_STATUS_KEY ? OKF_STATUS_DOT : undefined}
        value={value}
        onChange={onChange}
        readOnly={readOnly}
      />
    )
  }
  if (fieldKey === 'shuvix-tools') {
    return <ToolsField value={value} onChange={onChange} readOnly={readOnly} compact={compact} />
  }
  if (fieldKey === AGENT_PROMPT_BLOCKS_KEY) {
    return (
      <PromptBlocksField value={value} onChange={onChange} readOnly={readOnly} compact={compact} />
    )
  }
  return <TextListField value={value} onChange={onChange} readOnly={readOnly} />
}
