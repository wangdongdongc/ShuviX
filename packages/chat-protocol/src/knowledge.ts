/**
 * 知识库 v2（OKF）的跨端常量与视图形状 —— 设计见 docs/okf-knowledge-design.md。
 *
 * **两个根，一个库一个 bundle**：
 *   `~/.shuvix/knowledge/`         用户的库（容器，不是 bundle）—— 每个非隐藏子目录都是一个用户
 *                                  知识库，不要求任何标记；簿记（git 提交）与 ShuviX 维护的库
 *                                  一视同仁。建库 / 删库交给文件系统。
 *   `~/.shuvix/knowledge-shuvix/`  ShuviX 维护的（容器，不是 bundle）—— 每个绑定实体一个
 *                                  bundle，本期只有 `projects/<projectId>/`。
 *
 * 条目 id 与 bundle id 两个根共用一个名字空间：`projects/<projectId>/…` / `knowledge/<库名>/…`。
 *
 * 一个库就是一个目录。跨 bundle 引用**不用 bundle 绝对路径**（那只在自己 bundle 内成立），
 * 用 `shuvix://` URI —— 链接校验对带 scheme 的目标天然跳过。
 */
import { parseObjectId } from './mdMeta'

/** 承载知识库笔记本会话的隐藏项目 id（项目列表不可见） */
export const KNOWLEDGE_PROJECT_ID = '__knowledge__'

/**
 * 用户知识库（`~/.shuvix/knowledge/<库名>/`）笔记本会话的隐藏承载项目。与项目库的承载项目分开：
 * 承载项目的 path 决定 notebookPath 相对哪个根解析，两个根共用一个承载项目就得改存量会话的路径。
 */
export const KNOWLEDGE_USER_PROJECT_ID = '__knowledge_user__'

/**
 * 内置库（`builtin/<库名>/…`）笔记本会话的隐藏承载项目：path 是内置库**当前语言那一版**的目录，
 * notebookPath 是库内相对路径 —— 各语言版本同名同路径，切换语言后同一条会话读到的就是新语言的那份。
 * 这些笔记本是**只读**的（文件在应用包里，改了会随下次更新消失，macOS 上还会破坏签名）。
 */
export const KNOWLEDGE_BUILTIN_PROJECT_ID = '__knowledge_builtin__'

/** 三个知识库承载项目之一（隐藏项目过滤、侧栏选中态、笔记本属性卡兜底共用） */
export const isKnowledgeProjectId = (id: string | null | undefined): boolean =>
  id === KNOWLEDGE_PROJECT_ID ||
  id === KNOWLEDGE_USER_PROJECT_ID ||
  id === KNOWLEDGE_BUILTIN_PROJECT_ID

/** 本库遵循的 OKF 版本（自述行 `shuvix: okf v…` 的版本段） */
export const OKF_VERSION = '0.2'

/**
 * 知识库条目的 ShuviX 类型标记（`shuvix: okf v0.2`）—— 类型段声明「这是一份 OKF 知识库条目」，
 * 版本段就是它遵循的 OKF 规范版本。
 *
 * 只是**自述**，不是准入：`shuvix` 是 OKF 允许的未知键，带着它的文件对任何 OKF 消费者
 * （Obsidian、社区校验器）仍是一份合规概念；反过来，bundle 里**没有**标记的 `.md` 照样按概念
 * 解析 —— 外部工具与用户手写的条目不该因为少一行而消失。它买到的是判别力：写钩子据此把条目
 * 送进 OKF 分支、属性卡据此认出这是知识库条目，而带**别的**标记的文件（agent / policy /
 * 旧记忆）明确不是概念。
 */
export const KNOWLEDGE_MARKER_TYPE = 'okf'
export const KNOWLEDGE_MARKER = `${KNOWLEDGE_MARKER_TYPE} v${OKF_VERSION}`

/** 两个根目录在 `~/.shuvix/` 下的名字 */
export const KNOWLEDGE_USER_ROOT_DIR = 'knowledge'
export const KNOWLEDGE_SHUVIX_ROOT_DIR = 'knowledge-shuvix'

/** `knowledge-shuvix/` 下的容器目录名：项目库 `projects/<projectId>`、bot 库 `bots/<key>` */
export const KNOWLEDGE_PROJECTS_DIR = 'projects'
export const KNOWLEDGE_BOTS_DIR = 'bots'

/**
 * `knowledge` 工具里「本会话所属项目的库」的名字。用户库按目录名点名，保留名优先 ——
 * 目录恰好叫 `project` 的用户库因此够不着工具，这是一条已知的代价。
 */
export const KNOWLEDGE_PROJECT_BASE = 'project'

/**
 * `knowledge` 工具里「本会话绑定的 bot 自己的库」的名字（2026-11-14，用户裁决：每个 bot 一个独立的库）。
 * 与 `project` 同一条规则：保留名优先，目录恰好叫 `bot` 的用户库够不着工具。只有 bot 会话本身（及它派出的
 * agent）有它；bot 开的子会话没有。库的 key 见 {@link botKnowledgeKey}。
 */
export const KNOWLEDGE_BOT_BASE = 'bot'

/**
 * 知识库管理员临时会话（`ephemeral`）的设置标记 —— 只由主进程 `knowledgeAgentManager` 写入：
 * 会话行与转写都只活在内存里，不进 `session.list`；档案恒为 `knowledge-writer`，工作目录与权限都收窄到这一个库。
 * `baseAlias` 是它任务文本里点名的库名（`project` / `bot` / 用户库目录名），与资源根 `shuvix://knowledge/<baseAlias>/` 对应。
 */
export interface KnowledgeLibrarianBinding {
  /** bundle id（`projects/<id>` / `bots/<key>` / `knowledge/<库名>`） */
  bundle: string
  /** 管理员会话里启用的唯一库名（`project` / `bot` / 用户库名） */
  baseAlias: string
  /** 人读标签（如 `project "Acme"`） */
  label: string
  /** 宿主是否维护这个库的 index.md 文件夹描述（项目库 / bot 库为 true） */
  folderDescriptions?: boolean
}

/** 侧栏「知识库管理员」行的查询视图 —— 由宿主直接查 `knowledgeAgentManager` 得到，不走 `session.list` */
export interface KnowledgeLibrarianSummary {
  /** 所属库的 bundle id（与 `KnowledgeEntry.bundle` 同一名字空间） */
  bundle: string
  /** 管理员临时会话 id（点击用它订阅会话视图） */
  sessionId: string
  /** 行标题（如「知识库管理员」） */
  title: string
  /** 是否正在处理任务 */
  busy: boolean
  /** 队列里尚未开跑的任务数 */
  queued: number
  /** 最近一次状态变化时间戳（ms） */
  updatedAt: number
}

/** 一个名字里不能进目录名的字符（任一平台）换成 `-`，首尾的空白与点去掉（Windows 不认结尾的点） */
function safeDirSegment(name: string): string {
  return (
    name
      // eslint-disable-next-line no-control-regex -- 控制字符正是要换掉的东西
      .replace(/[/\\:*?"<>|\u0000-\u001f]/g, '-')
      .replace(/^[\s.]+|[\s.]+$/g, '')
  )
}

/**
 * bot 库的目录名（`bots/<key>` 的 key），由 bot 的**身份**算出 —— 与安全策略看到的 `subject.bot` 是同一个值
 * （botService.identityForFile：文件的对象 id，没有就是名字）：
 *   - UUID → 原样（小写）：改名不变，复制出的同 id 文件共用一个库；
 *   - 内置形态 `bot:builtin:<name>` → `builtin-<name>`（冒号在 Windows 上不能做目录名）；
 *   - 别的（文件没写 `shuvix-id`，身份就是名字）→ `name-<名字>`：改名就换了身份，库也跟着换 —— 与按名字写的配套策略
 *     改名后不再匹配同一个道理。刻意不替这类文件补 id：补了 `subject.bot` 就从名字变成 id，按名字写的配套策略随即失效。
 * 空身份 → null。
 */
export function botKnowledgeKey(identity: string | null | undefined): string | null {
  const text = identity?.trim()
  if (!text) return null
  const parsed = parseObjectId(text)
  if (parsed?.form === 'uuid') return parsed.id
  if (parsed?.form === 'builtin') {
    if (parsed.kind !== 'bot') return null
    const seg = safeDirSegment(parsed.name)
    return seg ? `builtin-${seg}` : null
  }
  const seg = safeDirSegment(text)
  return seg ? `name-${seg}` : null
}

/**
 * ShuviX 自带的知识库（随应用发布、只读）在工具里的保留名 —— 与 `project` 同一条规则：保留名优先，
 * 目录恰好叫 `shuvix` 的用户库够不着工具。它装的是 ShuviX 自己的说明书（各种 md 文件的规范等），
 * 给用户的 agent 查；不是用户的内容，所以只读，随每个版本一起更新。
 */
export const KNOWLEDGE_BUILTIN_BASE = 'shuvix'

/**
 * 内置库 bundle id 的首段：`builtin/<库名>` —— 与 `projects/<id>` / `knowledge/<库名>` 平行的第三个
 * 名字空间。目录不在 `~/.shuvix` 下而在应用包里（桌面 `getBuiltinKnowledgeDir()`），一库一目录、
 * **目录下按语言再分一层**（`<库名>/<lang>/…`），生效的只有界面语言那一版。
 */
export const KNOWLEDGE_BUILTIN_DIR = 'builtin'
// 「这个 id 是不是内置库」刻意**不**在这里出判定函数：宿主那一侧的 `isBuiltinBundle` 走
// normalizeBundlePath（连 `./` 一起剥），这里若再写一个只剥前导 `/` 的版本，两套归一之间就有一条
// 绕过只读闸的路（`./builtin/…` 一个说不是、另一个说是）。渲染端按首段自己比即可。

/**
 * ShuviX 的 `type` 词汇表（开放：OKF 消费者必须容忍未知 type，宿主对未知值只展示不拒绝）。
 * 同一份词汇表写在内置 `knowledge-writer` 的提示词里，那是 agent 侧的唯一事实源。
 */
export const KNOWLEDGE_TYPES = [
  'Memory',
  'Concept',
  'Entity',
  'Decision',
  'Guide',
  'Source'
] as const
export type KnowledgeType = (typeof KNOWLEDGE_TYPES)[number]

/**
 * OKF v0.2 `status` —— **生命周期**，缺省 stable（规范：absent ⇒ stable）。
 * 规范的语义：draft = 尚未定稿、可能不完整；stable = 可供消费；deprecated = 只为链接与历史留着。
 *
 * 它与「谁核实过」是**两根互不相干的轴**（规范明说两者各自变动：deprecated 的条目照样可以带
 * 人工核实，draft 也可以是 machine-confirmed）。核实那一轴归 `verified` / trust tier ——
 * 别再让 status 兼职表达审阅状态。
 */
export const OKF_STATUSES = ['draft', 'stable', 'deprecated'] as const
export type OkfStatus = (typeof OKF_STATUSES)[number]

/** 属性卡两个下拉字段的键名（描述符与选择器共用一个真源） */
export const OKF_TYPE_KEY = 'type'
export const OKF_STATUS_KEY = 'status'

/** 从 `verified` 推导的信任档（OKF §5.2）：未验证 / 机器确认 / 人工审阅 */
export type OkfTrustTier = 'unverified' | 'machine-confirmed' | 'human-reviewed'

/**
 * 资源 URI 约定：**跨 bundle 的引用**
 * —— bundle 绝对路径只在自己 bundle 内成立，指向别的 bundle 要用这个。
 */
export const KNOWLEDGE_RESOURCE_SCHEME = 'shuvix://'
export const sessionResource = (sessionId: string): string => `shuvix://session/${sessionId}`

/**
 * OKF 保留的文件名（§3）：不是 concept。ShuviX 不再生成它们 —— 早先生成的留在原地、不当笔记，
 * 用户自己写的同名文件照常是笔记
 */
export const OKF_INDEX_FILE = 'index.md'
export const OKF_LOG_FILE = 'log.md'

/**
 * 条目的前端视图形状 —— 侧栏 / 管理页一行所需，不含正文（正文由笔记本会话按需读）。
 * `path` 与 `bundle` 用两个根共用的 id 名字空间，forward-slash、无前导 `/`；`path` 同时是条目的
 * 稳定 id。不合规的 md（没有 frontmatter / 没有 `type` / 别家标记）也有一行：读得出的 title / description /
 * tags / status 照带，其余取缺省值。
 */
export interface KnowledgeEntry {
  /**
   * 条目 id，两个根共用一个名字空间：项目库 `projects/<projectId>/x.md`（相对 knowledge-shuvix 根），
   * 用户库 `knowledge/<库名>/x.md`（首段就是用户根的目录名）
   */
  path: string
  /** bundle id，同上口径：`projects/<projectId>` / `knowledge/<库名>` */
  bundle: string
  type: string
  title: string
  description: string
  status: OkfStatus
  tags: string[]
  /**
   * 核实仍当前时 = 为当前内容背书的那几条 `verified` 的档（机器确认 = `submit` 通过，人工审阅 = UI 核实）；
   * 不再当前时 = 全部记录的档
   */
  trustTier: OkfTrustTier
  /** 最近一次 `verified` 仍为当前内容背书（不早于 `generated.at`）；未核实恒为 false */
  verifiedCurrent: boolean
  /** `stale_after` 已过（按宿主当日判定） */
  stale: boolean
  /** `generated.at`（ISO 8601，可缺） */
  generatedAt?: string
  generatedBy?: string
}

/**
 * 聊天输入框 `@` 引用「知识库」源的一条候选 —— 本会话**启用库**内的条目视图（不含正文）。
 * `path` 用 KnowledgeEntry 同口径的条目 id；`baseName` + `bundlePath` 是发给 agent 的指针
 * （knowledge 工具 `read` 直接接受的形态）。
 */
export interface KnowledgeMentionEntry {
  /** 条目 id（KnowledgeEntry.path 口径：`knowledge/<库名>/x.md` / `projects/<id>/x.md` / `builtin/<库名>/x.md`） */
  path: string
  /** knowledge 工具侧库名（用户库目录名，或保留名 `project` / `shuvix`） */
  baseName: string
  /** bundle 内相对路径（前导 `/`，如 `/token-refresh.md`） */
  bundlePath: string
  title: string
  description: string
  /** 所属库显示名（用户库=目录名，项目库=项目当前名，内置库=产品名） */
  bundleLabel: string
}

/**
 * 条目 id → knowledge 工具指针（baseName + bundlePath）。库名映射：用户库 `knowledge/<名>` →
 * base `<名>`；项目库 `projects/<id>` → `project`；bot 库 `bots/<key>` → `bot`；内置库 `builtin/<名>` → `shuvix`。
 * 落不进任何一种形态（或条目 id 只到库、没有文件部分）返回 null。
 */
export function baseNameFromEntryPath(
  entryPath: string
): { baseName: string; bundlePath: string } | null {
  const segs = entryPath.split('/').filter(Boolean)
  if (segs.length < 3) return null
  const [container, , ...rest] = segs
  const bundlePath = `/${rest.join('/')}`
  if (container === KNOWLEDGE_USER_ROOT_DIR) return { baseName: segs[1], bundlePath }
  if (container === KNOWLEDGE_PROJECTS_DIR) return { baseName: KNOWLEDGE_PROJECT_BASE, bundlePath }
  if (container === KNOWLEDGE_BOTS_DIR) return { baseName: KNOWLEDGE_BOT_BASE, bundlePath }
  if (container === KNOWLEDGE_BUILTIN_DIR) return { baseName: KNOWLEDGE_BUILTIN_BASE, bundlePath }
  return null
}
