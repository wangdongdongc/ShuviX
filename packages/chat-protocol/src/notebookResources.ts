/**
 * 隐藏承载项目下的笔记本会话 → 逻辑资源 URI（`shuvix://...`）纯映射。
 *
 * 设计要点：`settings.notebookPath` 仍保留原目录内相对路径（侧栏高亮、一文件一会话复用、标题 basename 全不变），
 * 只在需要读写/预览文件时由主进程按「承载项目 id + notebookPath」映射到逻辑资源 URI，不再用物理路径前缀猜归属。
 * 普通项目笔记与执行面技能笔记不映射（返回 null），继续按各自执行环境路径处理。
 */
import {
  KNOWLEDGE_BUILTIN_BASE,
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_USER_PROJECT_ID
} from './knowledge'
import { DAILY_PROJECT_ID } from './dailyNotes'
import { TRACKING_PROJECT_ID } from './trackingNotes'
import { REGISTRY_NOTE_PROJECT_IDS, type RegistryNoteKind } from './registryNotes'
import { SKILL_BUILTIN_PROJECT_ID } from './skillNotes'
import {
  botResourceUri,
  dailyResourceUri,
  isShuvixUri,
  knowledgeResourceUri,
  parseResourceUri,
  registryResourceUri,
  skillResourceUri,
  trackingResourceUri
} from './resourceUri'

const REGISTRY_KIND_BY_PROJECT: Readonly<Record<string, RegistryNoteKind>> = Object.fromEntries(
  (Object.keys(REGISTRY_NOTE_PROJECT_IDS) as RegistryNoteKind[]).map((k) => [
    REGISTRY_NOTE_PROJECT_IDS[k],
    k
  ])
)

function validSegments(rel: string): boolean {
  return rel
    .split('/')
    .every((s) => !!s && s !== '.' && s !== '..' && !s.includes('\\') && !s.includes('\0'))
}

const isSingleFileName = (name: string): boolean =>
  /^[^/\\]+\.md$/i.test(name) && !name.startsWith('.')

/** 承载项目 id + 会话内 notebookPath → 该笔记本文档的逻辑资源 URI；非控制面资源型笔记本 → null */
export function notebookDocumentResourceUri(
  projectId: string | null | undefined,
  notebookPath: string | null | undefined
): string | null {
  if (!projectId || !notebookPath || isShuvixUri(notebookPath)) return null
  const rel = notebookPath.replace(/\\/g, '/').replace(/^\/+/, '')

  const registryKind = REGISTRY_KIND_BY_PROJECT[projectId]
  if (registryKind) {
    if (!isSingleFileName(rel)) return null
    if (registryKind === 'bot') return botResourceUri(rel)
    const stem = rel.replace(/\.md$/i, '')
    if (registryKind.endsWith('Builtin')) {
      const baseKind = registryKind.slice(0, -'Builtin'.length) as 'agent' | 'policy' | 'hook'
      const baseStem = stem.replace(/\.(?:zh|en|ja)$/i, '')
      return baseStem ? registryResourceUri(baseKind, `builtin:${baseStem}`) : null
    }
    return registryResourceUri(registryKind as 'agent' | 'policy' | 'hook', stem)
  }

  if (projectId === KNOWLEDGE_BUILTIN_PROJECT_ID) {
    return rel && validSegments(rel) ? knowledgeResourceUri(KNOWLEDGE_BUILTIN_BASE, rel) : null
  }
  if (projectId === KNOWLEDGE_USER_PROJECT_ID) {
    const slash = rel.indexOf('/')
    if (slash <= 0 || slash >= rel.length - 1) return null
    const libName = rel.slice(0, slash)
    const sub = rel.slice(slash + 1)
    return validSegments(`${libName}/${sub}`) ? knowledgeResourceUri(libName, sub) : null
  }
  if (projectId === KNOWLEDGE_PROJECT_ID) {
    const segs = rel.split('/')
    if (segs.length < 3 || !validSegments(rel)) return null
    if (segs[0] === 'projects' && segs[1]) {
      return knowledgeResourceUri(`project:${segs[1]}`, segs.slice(2).join('/'))
    }
    if (segs[0] === 'bots' && segs[1]) {
      return knowledgeResourceUri(`bot:${segs[1]}`, segs.slice(2).join('/'))
    }
    return null
  }

  if (projectId === SKILL_BUILTIN_PROJECT_ID) {
    const segs = rel.split('/')
    if (segs.length < 2 || segs[0].startsWith('.') || !validSegments(rel)) return null
    return skillResourceUri(segs[0], segs.slice(1).join('/'))
  }

  if (projectId === DAILY_PROJECT_ID) {
    return isSingleFileName(rel) ? dailyResourceUri(rel) : null
  }
  if (projectId === TRACKING_PROJECT_ID) {
    return isSingleFileName(rel) ? trackingResourceUri(rel) : null
  }

  return null
}

/**
 * 相对某个资源文档解析旁边的相对路径（如图片 `./img/a.png`），结果限制在同一资源作用域内
 *（kind 与 target 均相同，例如同一知识库 base 下、同一技能目录下），不越出该资源根。
 */
export function resolveResourceRelativeUri(docUri: string, relativePath: string): string | null {
  const doc = parseResourceUri(docUri)
  if (!doc) return null
  const clean = relativePath.split('#')[0].split('?')[0].trim()
  if (
    !clean ||
    isShuvixUri(clean) ||
    clean.startsWith('/') ||
    clean.startsWith('~') ||
    /^[A-Za-z]:[\\/]/.test(clean)
  ) {
    return null
  }
  let decoded = clean
  try {
    decoded = decodeURIComponent(clean)
  } catch {
    // 非合法百分号编码按原样处理
  }
  if (decoded.includes('\\') || decoded.includes('\0') || decoded.startsWith('~')) return null

  const lastSlash = doc.uri.lastIndexOf('/')
  if (lastSlash < 'shuvix://'.length) return null
  const basePath = doc.uri.slice('shuvix://'.length, lastSlash)
  const segs = basePath.split('/')
  // 逻辑资源路径结构恒为 <kind>/<target>/...（target 单段编码）；相对路径回退不可越过 target 根
  const minLen = 2
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (segs.length <= minLen) return null
      segs.pop()
    } else {
      segs.push(seg)
    }
  }
  const candidate = parseResourceUri(`shuvix://${segs.join('/')}`)
  if (
    !candidate ||
    candidate.kind !== doc.kind ||
    candidate.target !== doc.target ||
    !candidate.relPath
  ) {
    return null
  }
  return candidate.uri
}

/**
 * 给定会话行（`projectId` + `settings.notebookPath`）解析文件请求路径为逻辑资源 URI：
 * 入参已是 `shuvix://` → 规范化 URI；入参是本会话文档或其同资源根内相对路径 → 对应资源 URI；
 * 非逻辑资源笔记本或绝对物理路径 → null（调用方按普通路径处理，不猜物理前缀）。
 */
export function resourceUriForSessionPath(
  session: { projectId?: string | null; settings?: { notebookPath?: string } } | null | undefined,
  path: string
): string | null {
  if (isShuvixUri(path)) return parseResourceUri(path)?.uri ?? null
  if (!session || typeof session.settings?.notebookPath !== 'string') return null
  const notebookPath = session.settings.notebookPath
  const docUri = notebookDocumentResourceUri(session.projectId, notebookPath)
  if (!docUri) return null
  if (!path || path === notebookPath) return docUri
  if (
    path.startsWith('/') ||
    path.startsWith('~') ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)
  ) {
    return null
  }
  return resolveResourceRelativeUri(docUri, path)
}
