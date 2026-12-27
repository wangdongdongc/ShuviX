/**
 * 跨端内置工具的渲染定义（单一真源）—— read/write/edit/move/delete/ask 在桌面与扩展显示一致。
 *
 * label 不在此固化（各端用自己的 i18n t 解析 labelKey）；icon/formItems 等渲染配置共享，
 * 折叠态摘要经 buildSummary 函数生成（由 toolSummaries.ts 注册表收集）。
 * 桌面 toolRegistry 与扩展 chatApiAdapter.tools.presentations 都消费这里，避免两端各写一份导致漂移。
 */
import type { ToolPresentation } from './types/toolPresentation'
import type { ToolSummaryBuilder } from './toolSummaries'
import { asStr, field, fileField, fileNameOf } from './toolSummaryHelpers'

export interface BuiltinToolPresentationDef {
  /** i18n label key（各端用自身 t 解析为本地化显示名） */
  labelKey: string
  /** 渲染配置（不含 label） */
  presentation?: Omit<ToolPresentation, 'label'>
  /**
   * 折叠态摘要函数（根据 args 生成摘要文本）
   *
   * 不随 presentation 序列化下发——由 toolSummaries.ts 注册表收集，chat-ui 直接 import。
   */
  buildSummary?: ToolSummaryBuilder
}

/** 多行参数的折叠行摘要：第一行非空文字，过长截断 */
function firstLine(v: unknown): string | undefined {
  const text = asStr(v)
  const line = text
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean)
  if (!line) return undefined
  return line.length > 48 ? `${line.slice(0, 47)}…` : line
}

/** codemode 折叠行摘要：跳过可选的 `// @options:` 首行，取第一行有意义的代码或注释 */
function codemodeFirstLine(v: unknown): string | undefined {
  const text = asStr(v)
  if (!text) return undefined
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const line = lines.find((l) => !/^\/\/\s*@options\s*:/.test(l)) ?? lines[0]
  if (!line) return undefined
  return line.length > 48 ? `${line.slice(0, 47)}…` : line
}

/** 任务列表（`update_plan`）的图标 —— 旧名 `mcp__plan__update` 的历史呈现也用它 */
export const TASK_LIST_PRESENTATION: Omit<ToolPresentation, 'label'> = {
  icon: 'ListChecks',
  iconColor: '#8b5cf6'
}

/** 任务列表调用的折叠摘要：`items` 调用里那时进行中的一步（没有就第一步）；推进类调用参数里没有步骤名 */
export const taskListSummary: ToolSummaryBuilder = (args) => {
  if (!Array.isArray(args.items)) return undefined
  const steps = args.items as Array<{ content?: unknown; status?: unknown }>
  const current = steps.find((step) => step?.status === 'in_progress') ?? steps[0]
  return asStr(current?.content)
}

export const BUILTIN_TOOL_PRESENTATIONS: Record<string, BuiltinToolPresentationDef> = {
  bash: {
    labelKey: 'tool.bashLabel',
    presentation: {
      icon: 'Terminal',
      iconColor: '#eab308',
      // 展开态融成一段终端会话（提示符 + cwd + 命令 + 输出）；formItems 保留作降级
      detailView: 'terminal',
      formItems: [
        {
          field: 'command',
          renderer: { type: 'code', language: 'bash', wrap: true, lineNumbers: true }
        }
      ],
      showUndeclaredFields: false
    }
  },
  powershell: {
    labelKey: 'tool.powershellLabel',
    presentation: {
      icon: 'Terminal',
      iconColor: '#3b82f6',
      // 与 bash 同一种终端形态详情；formItems 保留作降级
      detailView: 'terminal',
      formItems: [
        {
          field: 'command',
          renderer: { type: 'code', language: 'powershell', wrap: true, lineNumbers: true }
        }
      ],
      showUndeclaredFields: false
    }
  },
  ls: {
    labelKey: 'tool.lsLabel',
    presentation: { icon: 'FolderTree' }
  },
  grep: {
    labelKey: 'tool.grepLabel',
    presentation: { icon: 'Search' }
  },
  glob: {
    labelKey: 'tool.globLabel',
    presentation: { icon: 'FileSearch2' }
  },
  skill: {
    labelKey: 'tool.skillLabel',
    presentation: { icon: 'BookOpen', iconColor: '#10b981' }
  },
  read: {
    labelKey: 'tool.readLabel',
    presentation: { icon: 'FileText' },
    buildSummary: fileField('path')
  },
  write: {
    labelKey: 'tool.writeLabel',
    presentation: {
      icon: 'FileOutput',
      // content 不固化 language —— 渲染层按 args.path 扩展名推导
      formItems: [{ field: 'path' }, { field: 'content', renderer: { type: 'code' } }]
    },
    buildSummary: fileField('path')
  },
  edit: {
    labelKey: 'tool.editLabel',
    presentation: {
      icon: 'FilePen',
      // oldText/newText 不固化 language —— 渲染层按 args.path 扩展名推导
      formItems: [
        { field: 'path' },
        { field: 'oldText', renderer: { type: 'code' } },
        { field: 'newText', renderer: { type: 'code' } }
      ]
    },
    buildSummary: fileField('path')
  },
  // 挪动 / 改名：折叠行摆「源 → 目标」（各取文件名，同 fileField）；只有一头时就那一头
  move: {
    labelKey: 'tool.moveLabel',
    presentation: {
      icon: 'FolderInput',
      formItems: [{ field: 'from' }, { field: 'to' }]
    },
    buildSummary: (args) => {
      const from = fileNameOf(args.from)
      const to = fileNameOf(args.to)
      return from && to ? `${from} → ${to}` : (from ?? to)
    }
  },
  delete: {
    labelKey: 'tool.deleteLabel',
    presentation: { icon: 'Trash2' },
    buildSummary: fileField('path')
  },
  // 协作编辑（笔记本基座）：改的是编辑器里那份活文档，不是磁盘文件 —— 折叠行摘要取
  // 定位原文 / 插入文字的第一行，参数单独渲染成代码块
  doc_read: {
    labelKey: 'tool.docReadLabel',
    presentation: { icon: 'BookOpen', iconColor: '#8b5cf6' }
  },
  doc_edit: {
    labelKey: 'tool.docEditLabel',
    presentation: {
      icon: 'FilePen',
      iconColor: '#8b5cf6',
      formItems: [
        { field: 'find', renderer: { type: 'code', language: 'markdown' } },
        { field: 'replace', renderer: { type: 'code', language: 'markdown' } }
      ]
    },
    buildSummary: (args) => firstLine(args.find)
  },
  doc_insert: {
    labelKey: 'tool.docInsertLabel',
    presentation: {
      icon: 'FileOutput',
      iconColor: '#8b5cf6',
      formItems: [
        { field: 'after' },
        { field: 'before' },
        { field: 'text', renderer: { type: 'code', language: 'markdown' } }
      ]
    },
    buildSummary: (args) => firstLine(args.text)
  },
  ask: {
    labelKey: 'tool.askLabel',
    presentation: { icon: 'MessageCircleQuestion', iconColor: '#60a5fa' },
    buildSummary: field('question')
  },
  // 提议：折叠行上摆第一条的标题（卡片本身不在步骤组里，见 chat-ui SuggestionCards）
  suggest: {
    labelKey: 'tool.suggestLabel',
    presentation: { icon: 'Lightbulb', iconColor: '#f59e0b' },
    buildSummary: (args) => {
      const list = Array.isArray(args.suggestions) ? args.suggestions : []
      const first: unknown = list[0]
      const title =
        typeof first === 'object' && first !== null
          ? asStr((first as Record<string, unknown>).title)
          : undefined
      return title && list.length > 1 ? `${title} · +${list.length - 1}` : title
    }
  },
  // 任务列表：每次调用照普通工具行显示（让人看得到列表是什么时候怎么改的），摘要是那时进行中的步骤；
  // 转正之前的 `mcp__plan__update` 在旧会话里用同一份摘要（toolSummaries）与呈现（builtinMcpPresentations 的历史表）
  update_plan: {
    labelKey: 'tool.taskListLabel',
    presentation: TASK_LIST_PRESENTATION,
    buildSummary: taskListSummary
  },
  // 落定的调用画成图片块（chat-ui ShownImagesBlock），走到这一行的只有执行中 / 出错的那几次
  show_image: {
    labelKey: 'tool.showImageLabel',
    presentation: { icon: 'Image', iconColor: '#38bdf8' },
    buildSummary: (args) => {
      const list = Array.isArray(args.images) ? args.images : []
      const first: unknown = list[0]
      const o =
        typeof first === 'object' && first !== null ? (first as Record<string, unknown>) : {}
      const name = asStr(o.caption) ?? asStr(o.path)?.split(/[\\/]/).pop()
      return name && list.length > 1 ? `${name} · +${list.length - 1}` : name
    }
  },
  artifact: {
    labelKey: 'tool.artifactLabel',
    presentation: { icon: 'Archive', iconColor: '#8b5cf6' },
    // 折叠行上把动作摆出来（list / adopt / create）—— 这张表同时喂 TOOL_SUMMARY_BUILDERS，
    // 不进表的工具在步骤行里只有标签、没有摘要
    buildSummary: field('action')
  },
  session: {
    labelKey: 'tool.sessionLabel',
    presentation: { icon: 'Wrench', iconColor: '#8b5cf6' },
    // action + 该 action 最有信息量的参数（set-title → 新标题；代答 → 选项或答复首行；插话 → 消息首行；
    // 查看现场 → 展开的编号 / 搜索词，§19）
    buildSummary: (args) => {
      const action = asStr(args.action)
      const selections = Array.isArray(args.selections)
        ? args.selections.filter((s): s is string => typeof s === 'string').join(', ')
        : undefined
      // 2026-10-20 之前的动作名（`answer-sub-session` / `steer-sub-session`）在旧会话的历史里还在
      const spoken = /^(answer|steer)-(sub-)?session$/.test(action ?? '')
        ? firstLine(args.message)
        : undefined
      const detail =
        asStr(args.title) ??
        (selections || undefined) ??
        spoken ??
        asStr(args.item) ??
        asStr(args.match)
      return [action, detail].filter(Boolean).join(' · ') || undefined
    }
  },
  git: {
    labelKey: 'tool.gitLabel',
    presentation: { icon: 'GitBranch', iconColor: '#f59e0b' },
    // action + 该 action 最有信息量的参数 + 目标仓库目录
    buildSummary: (args) => {
      const action = asStr(args.action)
      if (!action) return undefined
      const detail =
        asStr(args.message) ??
        asStr(args.name) ??
        asStr(args.ref) ??
        (Array.isArray(args.paths) ? args.paths.join(' ') : undefined) ??
        asStr(args.path)
      const dir = asStr(args.dir)
      return [action, detail, dir && `(${dir})`].filter(Boolean).join(' ')
    }
  },
  knowledge: {
    labelKey: 'tool.knowledgeLabel',
    presentation: { icon: 'BookOpen', iconColor: '#10b981' },
    // action + 该 action 最有信息量的参数（read / submit → 条目名；search → 查询词；没点名条目的 submit / list → 库名；
    // 历史转写里的 create → 标题、旧 submit → 路径）
    buildSummary: (args) =>
      [
        asStr(args.action),
        asStr(args.title) ??
          asStr(args.entry) ??
          asStr(args.path) ??
          asStr(args.query) ??
          asStr(args.base)
      ]
        .filter(Boolean)
        .join(' · ') || undefined
  },
  tool_search: {
    labelKey: 'tool.toolSearchLabel',
    presentation: { icon: 'Puzzle', iconColor: '#8b5cf6' },
    buildSummary: (args) => asStr(args.query)
  },
  codemode: {
    labelKey: 'tool.codemodeLabel',
    presentation: {
      icon: 'Code',
      iconColor: '#38bdf8',
      formItems: [{ field: 'code', renderer: { type: 'code', language: 'javascript' } }]
    },
    buildSummary: (args) => codemodeFirstLine(args.code)
  },
  shuvix: {
    labelKey: 'tool.shuvixLabel',
    presentation: { icon: 'SlidersHorizontal', iconColor: '#3b82f6' },
    // describe 时是看哪一块，call 时是哪条通道 —— 卡上与折叠行都要一眼看出在动哪一样设置
    buildSummary: (args) =>
      asStr(args.channel) ??
      asStr(args.scope) ??
      (asStr(args.action) === 'describe' ? 'describe' : undefined)
  },
  widget: {
    labelKey: 'tool.widgetLabel',
    presentation: { icon: 'Wrench', iconColor: '#f59e0b' },
    // action · 组件 · 操作（test，旧会话里还有 call）—— 一眼看出动的是哪个组件的哪个操作
    buildSummary: (args) =>
      [asStr(args.action), asStr(args.widget), asStr(args.op)].filter(Boolean).join(' · ') ||
      undefined
  },
  agent: {
    labelKey: 'tool.agentLabel',
    presentation: { icon: 'Bot' },
    // 派发目标 ref（现参数 `name`；兼容历史消息的 `agent` / `subagent_type`）+ 任务描述
    buildSummary: (args) =>
      [asStr(args.name) ?? asStr(args.agent) ?? asStr(args.subagent_type), asStr(args.description)]
        .filter(Boolean)
        .join(' · ') || undefined
  },
  // 结果契约收口工具（知识库管理员 / 审查员等）：落定后在界面画成独立结果卡（NextResultCard），
  // 走到普通工具行的只有生成中 / 执行中 / 校验出错的那几次
  next: {
    labelKey: 'tool.nextLabel',
    presentation: { icon: 'CheckCircle2', iconColor: '#10b981' },
    buildSummary: (args) =>
      firstLine(args.report) ?? firstLine(args.summary) ?? asStr(args.decision)
  }
}

/**
 * 将 `BUILTIN_TOOL_PRESENTATIONS` 按指定翻译函数解析成下发给渲染层的 `Record<string, ToolPresentation>`。
 * 桌面、iOS、扩展端统一复用此函数，确保 `label` 与 `icon`/`detailView`/`formItems` 永不漂移。
 */
export function resolveBuiltinToolPresentations(
  t: (key: string) => string
): Record<string, ToolPresentation> {
  const out: Record<string, ToolPresentation> = {}
  for (const [name, def] of Object.entries(BUILTIN_TOOL_PRESENTATIONS)) {
    const label = t(def.labelKey)
    out[name] = def.presentation ? { label, ...def.presentation } : { label }
  }
  return out
}
