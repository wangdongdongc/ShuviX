/**
 * 手动新建库 / 文件夹 / 条目的业务规则（宿主无关，唯一一份）—— 校验、保留名、slug 去重、OKF 元数据。
 * 纯规则函数供同步桌面薄包装与异步 `KnowledgeCore` 共用；异步创建器只含端口 IO。
 */
import {
  KNOWLEDGE_BOT_BASE,
  KNOWLEDGE_BUILTIN_BASE,
  KNOWLEDGE_BOTS_DIR,
  KNOWLEDGE_PROJECT_BASE,
  KNOWLEDGE_PROJECTS_DIR
} from '@shuvix/chat-protocol/knowledge'
import { isHiddenProjectId } from '@shuvix/chat-protocol/hiddenProjects'
import { buildConceptText } from '../conceptFile'
import { dedupeFileName, slugify } from '../bundlePaths'
import { normalizeBundlePath } from '../bundlePaths'
import { isReservedFile } from '../validate'
import { isBuiltinBundle, isValidLibraryName } from './paths'

export const HUMAN_CREATE_ACTOR = 'human'
const BAD_NAME_CHARS = /[/\\:*?"<>|]/
const NAME_MAX = 100

export const hasControlChar = (name: string): boolean =>
  [...name].some((c) => {
    const code = c.codePointAt(0) ?? 0
    return code < 0x20 || code === 0x7f
  })

export interface KnowledgeCreateResult {
  success: boolean
  id?: string
  error?: string
}

export function knowledgeNameError(
  name: string,
  t: (key: string, vars?: Record<string, unknown>) => string
): string | null {
  const bad =
    !name ||
    name.length > NAME_MAX ||
    name === '..' ||
    name.startsWith('.') ||
    name.endsWith('.') ||
    BAD_NAME_CHARS.test(name) ||
    hasControlChar(name)
  return bad ? t('knowledge.errInvalidName') : null
}

export function newBaseNameError(
  name: string,
  t: (key: string, vars?: Record<string, unknown>) => string
): string | null {
  if (!isValidLibraryName(name)) return t('knowledge.errInvalidName')
  if (
    name === KNOWLEDGE_PROJECT_BASE ||
    name === KNOWLEDGE_BOT_BASE ||
    name === KNOWLEDGE_BUILTIN_BASE
  ) {
    return t('knowledge.errReserved', { name })
  }
  return null
}

export interface CreateDirTarget {
  bundle: string
  rel: string
}

/** 纯路径段准入（不含磁盘 IO）：解析 id 的容器/层级，并判断是否允许以未建目录的库根为落点 */
export function parseCreateDirId(
  dirId: string,
  opts: {
    isExistingBundle: (bundle: string) => boolean
    projectExists: (id: string) => boolean
    botExists: (key: string) => boolean
  }
):
  | { kind: 'root'; bundle: string }
  | { kind: 'nested'; bundle: string; rel: string; segments: string[] }
  | null {
  const id = normalizeBundlePath(dirId)
  const segs = id ? id.split('/') : []
  if (segs.length < 2 || segs.some((s) => !s || s.startsWith('.'))) return null
  const bundle = `${segs[0]}/${segs[1]}`
  if (!opts.isExistingBundle(bundle)) {
    const isProjectRoot =
      segs.length === 2 &&
      segs[0] === KNOWLEDGE_PROJECTS_DIR &&
      !isHiddenProjectId(segs[1]) &&
      opts.projectExists(segs[1])
    const isBotRoot = segs.length === 2 && segs[0] === KNOWLEDGE_BOTS_DIR && opts.botExists(segs[1])
    if (!isProjectRoot && !isBotRoot) return null
    return { kind: 'root', bundle }
  }
  if (isBuiltinBundle(bundle)) return null
  return { kind: 'nested', bundle, rel: segs.slice(2).join('/'), segments: segs.slice(2) }
}

export function pickNewEntryFileName(
  title: string,
  existingLowerNames: ReadonlySet<string>
): string {
  const isTaken = (file: string): boolean =>
    existingLowerNames.has(file.normalize('NFC').toLowerCase()) || isReservedFile(file)
  return dedupeFileName(`${slugify(title)}.md`, isTaken)
}

export function buildManualEntryText(title: string): string {
  return buildConceptText({ type: 'Memory', title, status: 'draft' }, '')
}

export function dedupeDirEntryName(names: readonly string[], name: string): string | null {
  const wanted = name.normalize('NFC').toLowerCase()
  return names.some((e) => e.normalize('NFC').toLowerCase() === wanted) ? null : name
}

export function hasExactSubdirectory(names: readonly string[], name: string): boolean {
  const wanted = name.normalize('NFC')
  return names.some((e) => e.normalize('NFC') === wanted)
}
