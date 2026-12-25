/**
 * 知识库的**提交**（`knowledge` 工具的 `submit`）—— 宿主无关的那一半：交给知识库管理员的任务文本、
 * 结果契约、交回结果的读法，以及它收录之后宿主盖的章。
 *
 * **2026-11-08 改版：库目录只有管理员知道。** 别的 agent 只认库名与条目名（库内路径），条目一律经工具
 * 的 `read` 看；它们不再自己往库里写，而是把要记的内容交上来（`content`，可附一条它更正 / 补充的条目）。
 * 宿主同步派内置的 `knowledge-writer`（显示名「知识库管理员」）：它拿着库目录和文件工具、bash，自己决定
 * 新建、改写、合并、改名还是删掉条目，或者不收；经 `next` 交回 `{accepted, entries, report}`。
 *
 * **管理员只记账，不盖章**：它动过、且仍合规的条目由宿主盖章 —— `generated` 记**提交者**（内容出自谁），
 * `verified` 记管理员的机器确认（OKF 的 machine-confirmed 档）。模型手里从来没有「宣称自己核实过」这条路；
 * 人工审阅（`human:` actor）只来自 UI 动作。
 *
 * **迁移（2026-11-11，docs/project-split-design.md §5）**：`knowledge` 工具的 `migrate` 交上来的不是一段内容，而是另一个
 * 项目库里的现成条目（原路径 + 原文，宿主读的，不经发起迁移的 agent 重抄）。照旧派管理员，任务文本与结果契约各换
 * 一份：它多交一项 `taken` —— 它收下的那几条（按原路径）；宿主之后只把这几条从源库删掉。点名「收下的」而不是
 * 「没收的」：它漏写或写错一条时，那一条留在源库（两边各一份），而不是被删掉。盖章规则与提交相同。
 *
 * **整理（2026-11-12）**：`knowledge` 工具的 `organize` 什么都不交，只请管理员把一个库整个过一遍（合并讲同一件事的
 * 条目、删掉没有长期价值的、按主题分文件夹）。起因是用户反馈库很容易劣化：工作会话把中间过程当知识交上来，条目
 * 数量很快膨胀。平时管理员在每次提交时只顺手整理提交落进去的那一块（规矩在它的 md 里）；已经劣化的库要有一条
 * 一次过完的路。照旧派管理员，任务文本与结果契约各一份：没有「收没收」，只交动了哪几条和一段报告。
 *
 * 管理员只能经这里调起（宿主专用档案，派发工具按名解析不到）。它的边界（只动库里的文件、不碰用户自己的笔记、
 * 不去库外核实事实）只写在它的提示词里 —— 不设硬卡点（2026-11-08 裁决）。
 */
import { knowledgeResourceUri } from '@shuvix/chat-protocol/resourceUri'
import { cleanIndexLine, KNOWLEDGE_FOLDER_DESCRIPTION_MAX } from './bundleIndex'
import { parseOkfText } from './okfCodec'
import { upsertFrontmatterMappings } from '../shuvixMdWrite'
import type { ResultContract } from '../subagent/nextTool'

/** 知识库管理员（内置档案名；用户可按名覆盖它的 md）。名字沿用改版前的写手，覆盖文件照旧按它认 */
export const KNOWLEDGE_WRITER_PROFILE_NAME = 'knowledge-writer'

/** 管理员交回的一条改动 */
export const KNOWLEDGE_ENTRY_CHANGES = ['created', 'updated', 'deleted'] as const
export type KnowledgeEntryChange = (typeof KNOWLEDGE_ENTRY_CHANGES)[number]

/** 管理员的结果契约：收没收 + 动了哪几条 + 给提交者看的几行报告 */
export const KNOWLEDGE_ADMIN_CONTRACT: ResultContract = {
  schema: {
    type: 'object',
    properties: {
      accepted: {
        type: 'boolean',
        description: 'true when the base now records the submission; false when you turned it down'
      },
      entries: {
        type: 'array',
        description:
          'Every entry you created, changed or deleted, by its path inside the base ("/auth/session.md"). A rename is the old name deleted and the new one created.',
        items: {
          type: 'object',
          properties: {
            entry: { type: 'string' },
            change: { type: 'string', enum: [...KNOWLEDGE_ENTRY_CHANGES] }
          },
          required: ['entry', 'change'],
          additionalProperties: false
        }
      },
      folders: {
        type: 'array',
        description:
          'One line for each folder the task lists as lacking a description, and for each folder you created or whose contents you changed so much that its line no longer fits: what the folder holds and when to look in it. Folders by their path inside the base ("/auth").',
        items: {
          type: 'object',
          properties: {
            folder: { type: 'string' },
            description: { type: 'string' }
          },
          required: ['folder', 'description'],
          additionalProperties: false
        }
      },
      report: {
        type: 'string',
        description:
          'A few lines for the submitter: where it went and why, or why you turned it down. Name entries by their path inside the base, never by the directory.'
      }
    },
    required: ['accepted', 'entries', 'report'],
    additionalProperties: false
  },
  sourceLabel: 'knowledge submit'
}

/**
 * 迁移的结果契约：同提交那一份，多一项必填的 `taken`（它收下的条目，按原路径）。单独一份而不是给提交的契约
 * 加一个可选项：那份契约的字段描述每次提交都进管理员的 `next` 工具，迁移才用得上的字段不该让每次提交都付。
 */
export const KNOWLEDGE_MIGRATION_CONTRACT: ResultContract = {
  schema: {
    type: 'object',
    properties: {
      accepted: {
        type: 'boolean',
        description:
          'true when the base now holds at least one of the migrated entries; false when you turned all of them down'
      },
      entries: {
        type: 'array',
        description:
          'Every entry of this base you created, changed or deleted, by its path inside the base ("/auth/session.md"). A rename is the old name deleted and the new one created.',
        items: {
          type: 'object',
          properties: {
            entry: { type: 'string' },
            change: { type: 'string', enum: [...KNOWLEDGE_ENTRY_CHANGES] }
          },
          required: ['entry', 'change'],
          additionalProperties: false
        }
      },
      taken: {
        type: 'array',
        description:
          'The original path of every migrated entry this base now holds — taken as it was, merged or renamed. Exactly these are removed from the base they came from; the ones you leave out stay there.',
        items: { type: 'string' }
      },
      folders: {
        type: 'array',
        description:
          'One line for each folder the task lists as lacking a description, and for each folder you created or whose contents you changed so much that its line no longer fits: what the folder holds and when to look in it. Folders by their path inside the base ("/auth").',
        items: {
          type: 'object',
          properties: {
            folder: { type: 'string' },
            description: { type: 'string' }
          },
          required: ['folder', 'description'],
          additionalProperties: false
        }
      },
      report: {
        type: 'string',
        description:
          'A few lines for whoever asked for the migration: where each entry went, and why you turned any down. Name entries by their path inside the base, never by the directory.'
      }
    },
    required: ['accepted', 'entries', 'taken', 'report'],
    additionalProperties: false
  },
  sourceLabel: 'knowledge migrate'
}

/**
 * 长驻知识库管理员会话的统一 `next` 契约：提交 / 迁移 / 整理三种任务共用同一个工具 schema（工具装在会话上，
 * 一次装好跨任务复用，不能随任务换参数）。`accepted` 必填：提交与迁移按原义填，整理填「这轮有没有实质改动」
 * （整理的消费方仍按 `entries` 判，不读 `accepted`）；`taken` 只在迁移时有意义，`folders` 各任务都可带。
 */
export const KNOWLEDGE_LIBRARIAN_CONTRACT: ResultContract = {
  schema: {
    type: 'object',
    properties: {
      accepted: {
        type: 'boolean',
        description:
          'For a submission: true when the base now records it. For a migration: true when at least one migrated entry was taken. For reorganizing: whether the base was changed.'
      },
      entries: {
        type: 'array',
        description:
          'Every entry you created, changed or deleted, by its path inside the base ("/auth/session.md"). A rename or move is the old name deleted and the new one created.',
        items: {
          type: 'object',
          properties: {
            entry: { type: 'string' },
            change: { type: 'string', enum: [...KNOWLEDGE_ENTRY_CHANGES] }
          },
          required: ['entry', 'change'],
          additionalProperties: false
        }
      },
      taken: {
        type: 'array',
        description:
          'Migrations only: the original path of every migrated entry this base now holds. ShuviX removes exactly these from the source base.',
        items: { type: 'string' }
      },
      folders: {
        type: 'array',
        description:
          'One line for each folder listed as lacking a description, and for each folder you created or changed so much that its line no longer fits: what it holds and when to look in it ("/auth").',
        items: {
          type: 'object',
          properties: {
            folder: { type: 'string' },
            description: { type: 'string' }
          },
          required: ['folder', 'description'],
          additionalProperties: false
        }
      },
      report: {
        type: 'string',
        description:
          'A few lines: what you recorded and where, what you left out or turned down and why, and what you tidied. Name entries by their path inside the base, never by the directory.'
      }
    },
    required: ['accepted', 'entries', 'report'],
    additionalProperties: false
  },
  sourceLabel: 'knowledge librarian task'
}

/**
 * 整理的结果契约：没有「收没收」—— 什么都没交上来。只交它动了哪几条（合并、删除、挪动都算）和给发起者看的报告。
 */
export const KNOWLEDGE_ORGANIZE_CONTRACT: ResultContract = {
  schema: {
    type: 'object',
    properties: {
      entries: {
        type: 'array',
        description:
          'Every entry you created, changed or deleted, by its path inside the base ("/auth/session.md"). A rename or move is the old name deleted and the new one created. Empty when the base needed nothing.',
        items: {
          type: 'object',
          properties: {
            entry: { type: 'string' },
            change: { type: 'string', enum: [...KNOWLEDGE_ENTRY_CHANGES] }
          },
          required: ['entry', 'change'],
          additionalProperties: false
        }
      },
      folders: {
        type: 'array',
        description:
          'One line for each folder the task lists as lacking a description, and for each folder you created or whose contents you changed so much that its line no longer fits: what the folder holds and when to look in it. Folders by their path inside the base ("/auth").',
        items: {
          type: 'object',
          properties: {
            folder: { type: 'string' },
            description: { type: 'string' }
          },
          required: ['folder', 'description'],
          additionalProperties: false
        }
      },
      report: {
        type: 'string',
        description:
          'A few lines for whoever asked: what you merged, what you removed and why, how the base is grouped now, and what you left as it was. Name entries by their path inside the base, never by the directory.'
      }
    },
    required: ['entries', 'report'],
    additionalProperties: false
  },
  sourceLabel: 'knowledge organize'
}

/** 一次迁移里交给管理员的一条：它在原来那个库里的路径（不带前导 `/`）与原文 */
export interface KnowledgeMigratedEntry {
  entry: string
  text: string
}

/** 交给宿主的一次提交 */
export interface KnowledgeSubmission {
  /** 工具里点名的 base */
  base: string
  /** 库的人读标签（如 `knowledge base "notes"`） */
  label: string
  /** 库目录（绝对）—— 只给管理员 */
  bundleDir: string
  /** 给了说明管理员文件工具吃纯路径（不识别 shuvix://），在提示词里点名这个工作目录路径 */
  plainPathRoot?: string
  /** 提交的内容（markdown） */
  content: string
  /** 提交者点名的那一条（库内相对路径，不带前导 `/`）：这次是对它的更正或补充 */
  entry?: string
  /** 提交它的 agent（`shuvix-<profile>/<model>`） */
  submittedBy: string
  /**
   * 迁移（`migrate`）：这次交上来的是另一个库里的现成条目，`content` 为空串。`from` 是源库的人读标签
   * （`project "big"`）—— 源库的目录不给管理员，它只动自己那个库
   */
  migration?: { from: string; entries: KnowledgeMigratedEntry[] }
  /**
   * 整理（`organize`）：这次没有交任何内容，请管理员把整个库过一遍。`content` 是发起者转述的具体要求（可为空串）
   */
  organize?: boolean
  /**
   * 库里已经挤了的文件夹（条目数超过 `KNOWLEDGE_CROWDED_FOLDER`；`folder` 是库内路径，顶层是空串），多的在前。
   * 只是事实：管理员的 md 说「任务点名的拥挤文件夹，这次就按主题分开」—— 让它自己数，实测它不数
   */
  crowded?: KnowledgeCrowdedFolder[]
  /**
   * 放着条目、却还没有描述的文件夹（库内路径）—— 只在宿主为这个库存文件夹描述时给（项目库与 bot 库，见
   * bundleIndex.ts）。同样是点名：让它自己发现哪个文件夹缺描述，它不会去数
   */
  undescribed?: string[]
}

/** 管理员交回的一条文件夹描述（`folder` 已归一成库内相对路径，不带两头的 `/`） */
export interface KnowledgeFolderDescription {
  folder: string
  description: string
}

/** 一个文件夹里直接放着的条目超过这个数就算挤了（管理员的 md 里写的是「about a dozen」） */
export const KNOWLEDGE_CROWDED_FOLDER = 12

/** 一个挤了的文件夹：库内路径（顶层是空串）与它直接放着的条目数 */
export interface KnowledgeCrowdedFolder {
  folder: string
  entries: number
}

/**
 * 库里哪些文件夹挤了：按条目的库内路径数每个文件夹**直接**放着几条（子文件夹里的不算），超过
 * `KNOWLEDGE_CROWDED_FOLDER` 的列出来，多的在前、同数按名字。
 */
export function crowdedFolders(paths: Iterable<string>): KnowledgeCrowdedFolder[] {
  const counts = new Map<string, number>()
  for (const raw of paths) {
    const path = entryName(raw)
    if (!path) continue
    const cut = path.lastIndexOf('/')
    const folder = cut < 0 ? '' : path.slice(0, cut)
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  return [...counts]
    .filter(([, entries]) => entries > KNOWLEDGE_CROWDED_FOLDER)
    .map(([folder, entries]) => ({ folder, entries }))
    .sort((a, b) => b.entries - a.entries || a.folder.localeCompare(b.folder))
}

/** 任务文本里的那一行；没有挤了的文件夹就没有这一行 */
function crowdedLine(crowded: readonly KnowledgeCrowdedFolder[] | undefined): string[] {
  if (!crowded || crowded.length === 0) return []
  const names = crowded.map((c) => `${c.folder ? `/${c.folder}` : 'the top level'} (${c.entries})`)
  return [`- Folders with more than ${KNOWLEDGE_CROWDED_FOLDER} entries: ${names.join(', ')}`]
}

/** 任务文本里点名缺描述的文件夹的那一行（最多点 20 个，免得一个旧库把任务文本撑大） */
function undescribedLine(undescribed: readonly string[] | undefined): string[] {
  if (!undescribed || undescribed.length === 0) return []
  const shown = undescribed.slice(0, 20).map((f) => `/${f}`)
  const rest = undescribed.length - shown.length
  return [
    `- Folders without a description: ${shown.join(', ')}${rest > 0 ? ` (and ${rest} more)` : ''}`
  ]
}

/** 管理员交回的一条改动（`entry` 已归一成库内相对路径，不带前导 `/`） */
export interface KnowledgeEntryChangeRecord {
  entry: string
  change: KnowledgeEntryChange
}

/** 宿主跑完管理员交回的结论；`error` = 管理员没跑成（与「不收」不同） */
export type KnowledgeAdminOutcome =
  | {
      accepted: boolean
      entries: KnowledgeEntryChangeRecord[]
      report: string
      /** 管理员的 actor（`shuvix-knowledge-writer/<model>`）—— 收录时记进 `verified.by` */
      admin: string
      /** 迁移：它收下的条目（原路径，不带前导 `/`）；提交没有这一项 */
      taken?: string[]
      /** 它给文件夹写的描述（没写就没有这一项） */
      folders?: KnowledgeFolderDescription[]
    }
  | { error: string }

/**
 * 派给管理员的任务文本。规则住在它的 md 里（用户可覆盖）；这里只给这一次的事实：哪个库、库目录、谁提交的、
 * 提交者点名的条目、提交它的会话的工作目录（相对路径据此拼成 `sources` 的绝对路径）、本会话的
 * `shuvix://session/<id>`（对话里确立的事以它为出处），最后是提交的内容本身。
 */
export function buildKnowledgeAdminPrompt(
  req: KnowledgeSubmission & { sessionId?: string; workingDirectory?: string }
): string {
  if (req.migration) return buildKnowledgeMigrationPrompt(req, req.migration)
  if (req.organize) return buildKnowledgeOrganizePrompt(req)
  return [
    'Record this submission in the knowledge base.',
    '',
    `- Base: "${req.base}" (${req.label}) — resource root ${knowledgeResourceUri(req.base)}/`,
    ...(req.plainPathRoot
      ? [
          `- Base directory on disk for file tools (also your working directory — for read/write/edit/move/delete/grep pass paths inside this directory instead of shuvix:// URIs): ${req.plainPathRoot}`
        ]
      : []),
    ...crowdedLine(req.crowded),
    ...undescribedLine(req.undescribed),
    `- Submitted by: ${req.submittedBy}`,
    ...(req.entry ? [`- It corrects or extends: /${req.entry}`] : []),
    // 提交的内容里写的多半是项目相对路径（`src/auth/refresh.ts`）；管理员的提示词里没有环境段，不给它工作目录，
    // 它就写不出 `sources` 要的绝对路径。只给它拼路径用：管理员不核实事实 —— 早先这一行写的是「据此解析相对
    // 路径」，用户反馈它真的跑去工作区翻源码确认技术细节
    ...(req.workingDirectory
      ? [
          `- Working directory of the submitting session (only for turning a relative path the submission names into an absolute one in sources; do not open anything there): ${req.workingDirectory}`
        ]
      : []),
    ...(req.sessionId
      ? [
          `- Source for what was established in the submitting conversation: shuvix://session/${req.sessionId}`
        ]
      : []),
    '',
    'Submission:',
    '',
    req.content.trim()
  ].join('\n')
}

/**
 * 迁移的任务文本：哪个库、库目录、条目从哪来、谁发起的，然后是每一条的原路径与原文。条目各套一层 `<entry>` 围栏
 * —— 原文自带 frontmatter 的 `---`，不围起来分不清一条到哪里结束。怎么收的规矩在管理员的 md 里。
 */
function buildKnowledgeMigrationPrompt(
  req: KnowledgeSubmission,
  migration: NonNullable<KnowledgeSubmission['migration']>
): string {
  return [
    'Take these entries into the knowledge base. They are being migrated from another base: each one you take in is removed from there afterwards.',
    '',
    `- Base: "${req.base}" (${req.label}) — resource root ${knowledgeResourceUri(req.base)}/`,
    ...(req.plainPathRoot
      ? [
          `- Base directory on disk for file tools (also your working directory — for read/write/edit/move/delete/grep pass paths inside this directory instead of shuvix:// URIs): ${req.plainPathRoot}`
        ]
      : []),
    ...undescribedLine(req.undescribed),
    `- They come from: the base of ${migration.from}`,
    `- Migrated by: ${req.submittedBy}`,
    '',
    `Entries (${migration.entries.length}), each with the path it had there:`,
    '',
    ...migration.entries.flatMap((e) => [
      `<entry path="/${entryName(e.entry)}">`,
      e.text.trimEnd(),
      '</entry>',
      ''
    ])
  ]
    .join('\n')
    .trimEnd()
}

/**
 * 整理的任务文本：哪个库、库目录、谁发起的、发起者转述的具体要求。怎么整理的规矩在管理员的 md 里
 * （「Keeping the base in order」）；这里只说这一次是整个库、没有新内容要记。
 */
function buildKnowledgeOrganizePrompt(req: KnowledgeSubmission): string {
  const asked = req.content.trim()
  return [
    'Reorganize this knowledge base. Nothing is being submitted: go through everything it holds.',
    '',
    `- Base: "${req.base}" (${req.label}) — resource root ${knowledgeResourceUri(req.base)}/`,
    ...(req.plainPathRoot
      ? [
          `- Base directory on disk for file tools (also your working directory — for read/write/edit/move/delete/grep pass paths inside this directory instead of shuvix:// URIs): ${req.plainPathRoot}`
        ]
      : []),
    ...crowdedLine(req.crowded),
    ...undescribedLine(req.undescribed),
    `- Asked for by: ${req.submittedBy}`,
    ...(asked ? ['', 'What was asked for in particular:', '', asked] : [])
  ].join('\n')
}

/** 库内路径的归一：去空白、反斜杠转正、去前导 `/` */
function entryName(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+/, '')
}

/** 结果契约捕获的对象 → `{accepted, entries, report}`；形状不对返回 null（当作没交回结论） */
export function readKnowledgeAdminResult(
  structured: unknown,
  /** 整理的结论没有 `accepted`：动了条目就算成了 */
  kind: 'submit' | 'organize' = 'submit'
): {
  accepted: boolean
  entries: KnowledgeEntryChangeRecord[]
  report: string
  /** 迁移的结论才有：收下的条目（归一成库内相对路径、去重） */
  taken?: string[]
  /** 它给文件夹写的描述（同一个文件夹以后一条为准；空描述丢掉） */
  folders?: KnowledgeFolderDescription[]
} | null {
  if (typeof structured !== 'object' || structured === null) return null
  const { accepted, entries, report, taken, folders } = structured as {
    accepted?: unknown
    entries?: unknown
    report?: unknown
    taken?: unknown
    folders?: unknown
  }
  if (kind === 'submit' && typeof accepted !== 'boolean') return null
  if (kind === 'organize' && !Array.isArray(entries)) return null
  const changes: KnowledgeEntryChangeRecord[] = []
  for (const item of Array.isArray(entries) ? entries : []) {
    if (typeof item !== 'object' || item === null) continue
    const { entry, change } = item as { entry?: unknown; change?: unknown }
    if (typeof entry !== 'string' || !entryName(entry)) continue
    if (!KNOWLEDGE_ENTRY_CHANGES.includes(change as KnowledgeEntryChange)) continue
    changes.push({ entry: entryName(entry), change: change as KnowledgeEntryChange })
  }
  const tookIn = Array.isArray(taken)
    ? [
        ...new Set(
          taken
            .filter((d): d is string => typeof d === 'string')
            .map(entryName)
            .filter(Boolean)
        )
      ]
    : undefined
  const described = new Map<string, string>()
  for (const item of Array.isArray(folders) ? folders : []) {
    if (typeof item !== 'object' || item === null) continue
    const { folder, description } = item as { folder?: unknown; description?: unknown }
    if (typeof folder !== 'string' || typeof description !== 'string') continue
    const path = entryName(folder).replace(/\/+$/, '')
    const line = cleanIndexLine(description, KNOWLEDGE_FOLDER_DESCRIPTION_MAX)
    if (path && line) described.set(path, line)
  }
  return {
    accepted: typeof accepted === 'boolean' ? accepted : changes.length > 0,
    entries: changes,
    report: typeof report === 'string' ? report.trim() : '',
    ...(tookIn ? { taken: tookIn } : {}),
    ...(described.size > 0
      ? { folders: [...described].map(([folder, description]) => ({ folder, description })) }
      : {})
  }
}

function flowStamp(s: { by: string; at: string }): string {
  return `{ by: ${JSON.stringify(s.by)}, at: ${JSON.stringify(s.at)} }`
}

/**
 * 收录之后的章：`generated` 记**提交者**（内容出自它 —— 管理员落笔那几次会被写钩子盖成管理员，这里改回来），
 * `verified` 追加管理员的机器确认，两者同一时刻，核实因此恰好「仍当前」。
 *
 * 旧的机器确认被这一笔取代（只留最新一条，免得每次提交都往列表里堆一行）；人工核实是历史，**原样**
 * 保留（连同缺字段、多出来的键 —— 宿主不替人改写他的记录）。它们早于这次的 `generated`，视图按
 * currentTrustTierOf 不再拿它们为新内容背书。文件开头不是 frontmatter 返回 null。
 */
export function stampKnowledgeReview(
  text: string,
  stamp: { submittedBy: string; reviewer: string; at: string }
): string | null {
  const raw = parseOkfText(text)?.fields.verified
  const items: unknown[] = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]
  // 认不出形状的项（不是映射、没有 by）不是谁的核实记录，也不是人工那一档：与旧的机器章一起让位
  const humans = items.filter(
    (v): v is Record<string, unknown> =>
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v) &&
      typeof (v as { by?: unknown }).by === 'string' &&
      (v as { by: string }).by.startsWith('human:')
  )
  const flow = [
    ...humans.map((h) => JSON.stringify(h)),
    flowStamp({ by: stamp.reviewer, at: stamp.at })
  ]
  const verifiedValue = flow.length === 1 ? flow[0] : `[${flow.join(', ')}]`
  return upsertFrontmatterMappings(text, [
    ['generated', flowStamp({ by: stamp.submittedBy, at: stamp.at })],
    ['verified', verifiedValue]
  ])
}
