/**
 * ShuviX 内部资源统一标识（`shuvix://<kind>/...`）。
 *
 * 将「逻辑资源定位」与「底层存储位置（~/.shuvix、应用包 Resources、未来远端服务）」彻底解耦。
 * 零 Node 依赖，供桌面宿主、@shuvix/agent-runtime、安全策略与前端共用。
 *
 * 设计文档见 docs/internal-resource-uri-design.md。
 */
import { parseLibraryLink } from './fileLibrary'
import { WIDGET_ID_REGEX } from './widgetServers'

export const SHUVIX_RESOURCE_SCHEME = 'shuvix://'

/** 文件类内部资源种类（不含 session / project 实体引用与浏览器内部页） */
export const RESOURCE_URI_KINDS = [
  'knowledge',
  'artifact',
  'tool-result',
  'file',
  'bot',
  'daily',
  'tracking',
  'agent',
  'policy',
  'hook',
  'widget',
  'skill'
] as const

export type ResourceUriKind = (typeof RESOURCE_URI_KINDS)[number]

const KIND_SET = new Set<string>(RESOURCE_URI_KINDS)

/** 单文件注册表种类：不允许子目录，且末尾 `.md` 会归一去掉 */
const SINGLE_ENTRY_REGISTRY_KINDS = new Set<ResourceUriKind>(['bot', 'agent', 'policy', 'hook'])

/** 允许省略 target 表示列根目录的种类 */
const ROOT_LISTABLE_KINDS = new Set<ResourceUriKind>([
  'knowledge',
  'artifact',
  'tool-result',
  'bot',
  'daily',
  'tracking',
  'agent',
  'policy',
  'hook',
  'widget',
  'skill'
])

export interface ParsedResourceUri {
  /** 规范化后的完整 URI（用于展示、fileTime key、安全策略与日志） */
  uri: string
  kind: ResourceUriKind
  /**
   * 第一段逻辑标识：
   * - knowledge: 逻辑库名（project / bot / shuvix / 用户库名 / project:<id>）
   * - artifact: 当前会话产物名，或跨会话引用时的 <sessionId>（此时 relPath 为 <name>）
   * - widget: 组件 id（源码根 `shuvix://widget/<widgetId>`，列根目录 `shuvix://widget` 时为空串）
   * - skill: 内置技能目录名（只读，根 `shuvix://skill/<skillName>`）
   * - file: 文件库 itemId（UUID）
   * - bot / agent / policy / hook: 规范条目名（无 .md 后缀，内置项如 builtin:coding）
   * - daily / tracking: 文件名（或列根目录时为空串）
   */
  target: string
  /** 资源内相对路径（POSIX 正斜杠、无前导/尾随斜杠、已 NFC 归一）；无则 undefined */
  relPath?: string
  /** 原始输入是否以 `/` 结尾（用于区分目录意图） */
  trailingSlash?: boolean
}

/** 是否是任意 `shuvix://` 协议地址（含未知种类，工具层据此拦截而不回落本地路径） */
export function isShuvixUri(input: string): boolean {
  return input.trimStart().toLowerCase().startsWith(SHUVIX_RESOURCE_SCHEME)
}

export function isResourceUriKind(value: string): value is ResourceUriKind {
  return KIND_SET.has(value)
}

function decodeSegment(raw: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  const norm = decoded.normalize('NFC')
  if (
    !norm ||
    norm === '.' ||
    norm === '..' ||
    norm.includes('/') ||
    norm.includes('\\') ||
    norm.includes('\0')
  ) {
    return null
  }
  return norm
}

function encodeSegment(seg: string): string {
  return Array.from(seg)
    .map((ch) =>
      /^[\p{L}\p{N}\p{M}\-_.~:]$/u.test(ch)
        ? ch
        : encodeURIComponent(ch).replace(
            /[!'()*]/g,
            (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
          )
    )
    .join('')
}

/** 去掉注册表单项名末尾的 `.md`（大小写不敏感） */
function stripMdSuffix(name: string): string {
  return /\.md$/i.test(name) ? name.slice(0, -3) : name
}

/**
 * 解析并规范化 `shuvix://<kind>/...` 内部资源 URI。
 * 非法语法、未知 kind、路径穿越（`..` / `.` / `\` / `\0`）均返回 null。
 */
export function parseResourceUri(raw: string): ParsedResourceUri | null {
  const trimmed = raw.trim()
  if (!trimmed.toLowerCase().startsWith(SHUVIX_RESOURCE_SCHEME)) return null
  // 拒绝 query / fragment 混入资源路径
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) return null

  const rest = trimmed.slice(SHUVIX_RESOURCE_SCHEME.length)
  if (!rest) return null

  const trailingSlash = rest.endsWith('/')
  const slashIdx = rest.indexOf('/')
  const kindRaw = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).toLowerCase()
  if (!isResourceUriKind(kindRaw)) return null
  const kind: ResourceUriKind = kindRaw

  // file 沿用 fileLibrary 的严格 UUID 解析
  if (kind === 'file') {
    const lib = parseLibraryLink(trimmed)
    if (!lib) return null
    const relPath = lib.fileName?.normalize('NFC')
    const uri = relPath
      ? `${SHUVIX_RESOURCE_SCHEME}file/${lib.itemId}/${encodeSegment(relPath)}`
      : `${SHUVIX_RESOURCE_SCHEME}file/${lib.itemId}`
    return {
      uri,
      kind: 'file',
      target: lib.itemId,
      ...(relPath ? { relPath } : {})
    }
  }

  const tail = slashIdx === -1 ? '' : rest.slice(slashIdx + 1)
  const rawSegments = tail.split('/').filter((s) => s.length > 0)
  // 拒绝连续斜杠（如 shuvix://knowledge/project//a.md）
  const trimmedTail = tail.replace(/\/+$/, '')
  if (trimmedTail && trimmedTail.split('/').some((s) => s.length === 0)) {
    return null
  }

  if (rawSegments.length === 0) {
    if (!ROOT_LISTABLE_KINDS.has(kind)) return null
    return {
      uri: `${SHUVIX_RESOURCE_SCHEME}${kind}`,
      kind,
      target: '',
      ...(trailingSlash ? { trailingSlash: true } : {})
    }
  }

  const segments: string[] = []
  for (const seg of rawSegments) {
    const decoded = decodeSegment(seg)
    if (!decoded) return null
    segments.push(decoded)
  }

  if (SINGLE_ENTRY_REGISTRY_KINDS.has(kind)) {
    if (segments.length !== 1) return null
    const entryName = stripMdSuffix(segments[0])
    if (!entryName) return null
    return {
      uri: `${SHUVIX_RESOURCE_SCHEME}${kind}/${encodeSegment(entryName)}`,
      kind,
      target: entryName
    }
  }

  if (kind === 'daily' || kind === 'tracking') {
    if (segments.length !== 1) return null
    const name = /\.md$/i.test(segments[0]) ? segments[0] : `${segments[0]}.md`
    return {
      uri: `${SHUVIX_RESOURCE_SCHEME}${kind}/${encodeSegment(name)}`,
      kind,
      target: name
    }
  }

  if (kind === 'artifact' || kind === 'tool-result') {
    if (segments.length > 2) return null
    const target = segments[0]
    const relPath = segments[1]
    const uri = relPath
      ? `${SHUVIX_RESOURCE_SCHEME}${kind}/${encodeSegment(target)}/${encodeSegment(relPath)}`
      : `${SHUVIX_RESOURCE_SCHEME}${kind}/${encodeSegment(target)}`
    return {
      uri,
      kind,
      target,
      ...(relPath ? { relPath } : {}),
      ...(trailingSlash ? { trailingSlash: true } : {})
    }
  }

  // skill（内置只读技能）：shuvix://skill/<skillDirName>[/<relPath...>]
  if (kind === 'skill') {
    const [skillName, ...relParts] = segments
    if (!skillName || skillName.startsWith('.') || skillName.includes(':')) return null
    const relPath = relParts.length > 0 ? relParts.join('/') : undefined
    return {
      uri: skillResourceUri(skillName, relPath),
      kind: 'skill',
      target: skillName,
      ...(relPath ? { relPath } : {}),
      ...(trailingSlash ? { trailingSlash: true } : {})
    }
  }

  // widget: shuvix://widget/<widgetId>[/<relPath...>]（id 须为合法 kebab-case）
  if (kind === 'widget') {
    const [widgetId, ...relParts] = segments
    if (!widgetId || !WIDGET_ID_REGEX.test(widgetId)) return null
    const relPath = relParts.length > 0 ? relParts.join('/') : undefined
    return {
      uri: widgetResourceUri(widgetId, relPath),
      kind: 'widget',
      target: widgetId,
      ...(relPath ? { relPath } : {}),
      ...(trailingSlash ? { trailingSlash: true } : {})
    }
  }

  // knowledge: shuvix://knowledge/<base>[/<relPath...>]
  const [target, ...relParts] = segments
  const relPath = relParts.length > 0 ? relParts.join('/') : undefined
  const encodedRel = relParts.map(encodeSegment).join('/')
  const uri = encodedRel
    ? `${SHUVIX_RESOURCE_SCHEME}knowledge/${encodeSegment(target)}/${encodedRel}`
    : `${SHUVIX_RESOURCE_SCHEME}knowledge/${encodeSegment(target)}`
  return {
    uri,
    kind: 'knowledge',
    target,
    ...(relPath ? { relPath } : {}),
    ...(trailingSlash ? { trailingSlash: true } : {})
  }
}

/** 构造知识库资源 URI */
export function knowledgeResourceUri(base: string, relPath?: string): string {
  const b = encodeSegment(base.normalize('NFC'))
  if (!relPath) return `${SHUVIX_RESOURCE_SCHEME}knowledge/${b}`
  const parts = relPath
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map(encodeSegment)
  return parts.length > 0
    ? `${SHUVIX_RESOURCE_SCHEME}knowledge/${b}/${parts.join('/')}`
    : `${SHUVIX_RESOURCE_SCHEME}knowledge/${b}`
}

/** 构造内置技能只读资源 URI（`shuvix://skill/<skillDirName>[/<relPath>]`） */
export function skillResourceUri(skillName: string, relPath?: string): string {
  const name = encodeSegment(skillName.normalize('NFC'))
  if (!relPath) return `${SHUVIX_RESOURCE_SCHEME}skill/${name}`
  const parts = relPath
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map(encodeSegment)
  return parts.length > 0
    ? `${SHUVIX_RESOURCE_SCHEME}skill/${name}/${parts.join('/')}`
    : `${SHUVIX_RESOURCE_SCHEME}skill/${name}`
}

/** 构造组件源码资源 URI（`shuvix://widget/<widgetId>[/<relPath>]`） */
export function widgetResourceUri(widgetId: string, relPath?: string): string {
  const id = encodeSegment(widgetId.normalize('NFC'))
  if (!relPath) return `${SHUVIX_RESOURCE_SCHEME}widget/${id}`
  const parts = relPath
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map(encodeSegment)
  return parts.length > 0
    ? `${SHUVIX_RESOURCE_SCHEME}widget/${id}/${parts.join('/')}`
    : `${SHUVIX_RESOURCE_SCHEME}widget/${id}`
}

/** 构造会话 artifact 资源 URI（省略 sessionId 时表示当前会话） */
export function artifactResourceUri(name: string, sessionId?: string): string {
  const n = encodeSegment(name.normalize('NFC'))
  return sessionId
    ? `${SHUVIX_RESOURCE_SCHEME}artifact/${encodeSegment(sessionId.normalize('NFC'))}/${n}`
    : `${SHUVIX_RESOURCE_SCHEME}artifact/${n}`
}

/** 构造执行面工具大结果资源 URI（省略 sessionId 时表示当前会话；省略 name 表示目录） */
export function toolResultResourceUri(name?: string, sessionId?: string): string {
  if (!name) {
    return sessionId
      ? `${SHUVIX_RESOURCE_SCHEME}tool-result/${encodeSegment(sessionId.normalize('NFC'))}`
      : `${SHUVIX_RESOURCE_SCHEME}tool-result`
  }
  const n = encodeSegment(name.normalize('NFC'))
  return sessionId
    ? `${SHUVIX_RESOURCE_SCHEME}tool-result/${encodeSegment(sessionId.normalize('NFC'))}/${n}`
    : `${SHUVIX_RESOURCE_SCHEME}tool-result/${n}`
}

/** 构造 bot 资源 URI */
export function botResourceUri(name: string): string {
  return `${SHUVIX_RESOURCE_SCHEME}bot/${encodeSegment(stripMdSuffix(name.normalize('NFC')))}`
}

/** 构造 daily / tracking 资源 URI */
export function dailyResourceUri(fileName?: string): string {
  if (!fileName) return `${SHUVIX_RESOURCE_SCHEME}daily`
  const n = /\.md$/i.test(fileName) ? fileName : `${fileName}.md`
  return `${SHUVIX_RESOURCE_SCHEME}daily/${encodeSegment(n.normalize('NFC'))}`
}

export function trackingResourceUri(fileName?: string): string {
  if (!fileName) return `${SHUVIX_RESOURCE_SCHEME}tracking`
  const n = /\.md$/i.test(fileName) ? fileName : `${fileName}.md`
  return `${SHUVIX_RESOURCE_SCHEME}tracking/${encodeSegment(n.normalize('NFC'))}`
}

/** 构造系统注册表（agent / policy / hook）资源 URI */
export function registryResourceUri(
  kind: 'agent' | 'policy' | 'hook' | 'bot',
  name: string
): string {
  return `${SHUVIX_RESOURCE_SCHEME}${kind}/${encodeSegment(stripMdSuffix(name.normalize('NFC')))}`
}

/**
 * 资源 URI 段边界前缀匹配（供安全策略 `inResource(object.uri, prefixes)` 使用）。
 *
 * 例：`shuvix://knowledge/project` 命中 `shuvix://knowledge/project` 及
 * `shuvix://knowledge/project/a.md`，不命中 `shuvix://knowledge/project2/a.md`。
 */
export function matchesResourcePrefix(prefix: string, uri: string): boolean {
  const p = prefix.trim().replace(/\/+$/, '')
  const u = uri.trim().replace(/\/+$/, '')
  if (!p || !u) return false
  if (!p.toLowerCase().startsWith(SHUVIX_RESOURCE_SCHEME)) return false
  if (!u.toLowerCase().startsWith(SHUVIX_RESOURCE_SCHEME)) return false
  const normP = SHUVIX_RESOURCE_SCHEME + p.slice(SHUVIX_RESOURCE_SCHEME.length)
  const normU = SHUVIX_RESOURCE_SCHEME + u.slice(SHUVIX_RESOURCE_SCHEME.length)
  return normU === normP || normU.startsWith(`${normP}/`)
}
