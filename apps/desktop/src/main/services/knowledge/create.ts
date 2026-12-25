/**
 * 手动维护知识库（桌面同步薄包装）—— 业务校验/保留名/slug 去重/条目内容规则用共享纯函数，
 * 同步文件 IO 保持桌面原行为（与 `create.test.ts` 真临时盘断言完全兼容）。
 */
import { mkdirSync, readdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  HUMAN_CREATE_ACTOR,
  buildManualEntryText,
  isBuiltinBundle,
  knowledgeNameError,
  newBaseNameError,
  parseCreateDirId,
  pickNewEntryFileName,
  type KnowledgeCreateResult
} from '@shuvix/agent-runtime'
import { projectDao } from '../../dao/projectDao'
import { appEventBus } from '../../utils/appEventBus'
import { t } from '../../i18n'
import { botDisplayNameOf } from './botBases'
import { recordKnowledgeChange } from './changes'
import { bundleDir, getUserKnowledgeRoot, userBundleId } from './knowledgePaths'
import { invalidateKnowledgeScan, listBundles } from './scan'

export type { KnowledgeCreateResult }

function hasSubdirectory(parent: string, name: string): boolean {
  const wanted = name.normalize('NFC')
  try {
    return readdirSync(parent, { withFileTypes: true }).some(
      (e) => e.isDirectory() && e.name.normalize('NFC') === wanted
    )
  } catch {
    return false
  }
}

function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function announce(): void {
  invalidateKnowledgeScan()
  appEventBus.publish({ type: 'knowledge.changed' })
}

function resolveDir(dirId: string): { bundle: string; rel: string; abs: string } | null {
  const parsed = parseCreateDirId(dirId, {
    isExistingBundle: (b) => listBundles().includes(b),
    projectExists: (id) => !!projectDao.findById(id),
    botExists: (key) => botDisplayNameOf(key) !== undefined
  })
  if (!parsed) return null
  let abs = bundleDir(parsed.bundle)
  if (parsed.kind === 'root') return { bundle: parsed.bundle, rel: '', abs }
  for (const seg of parsed.segments) {
    if (!hasSubdirectory(abs, seg)) return null
    abs = join(abs, seg)
  }
  return { bundle: parsed.bundle, rel: parsed.rel, abs }
}

export function createKnowledgeBase(rawName: string): KnowledgeCreateResult {
  const name = rawName.trim()
  const bad = knowledgeNameError(name, t) ?? newBaseNameError(name, t)
  if (bad) return { success: false, error: bad }

  const root = getUserKnowledgeRoot()
  mkdirSync(root, { recursive: true })
  const wanted = name.normalize('NFC').toLowerCase()
  if (namesIn(root).some((e) => e.normalize('NFC').toLowerCase() === wanted)) {
    return { success: false, error: t('knowledge.errNameTaken', { name }) }
  }
  try {
    mkdirSync(join(root, name))
  } catch (e) {
    return {
      success: false,
      error: t('knowledge.errCreateFailed', { error: (e as Error).message })
    }
  }
  announce()
  return { success: true, id: userBundleId(name) }
}

export function createKnowledgeFolder(dirId: string, rawName: string): KnowledgeCreateResult {
  const name = rawName.trim()
  const bad = knowledgeNameError(name, t)
  if (bad) return { success: false, error: bad }
  if (isBuiltinBundle(dirId)) return { success: false, error: t('knowledge.errReadOnly') }
  const target = resolveDir(dirId)
  if (!target) return { success: false, error: t('knowledge.errNoSuchDir') }
  const wanted = name.normalize('NFC').toLowerCase()
  if (namesIn(target.abs).some((e) => e.normalize('NFC').toLowerCase() === wanted)) {
    return { success: false, error: t('knowledge.errNameTaken', { name }) }
  }
  try {
    mkdirSync(join(target.abs, name), { recursive: true })
  } catch (e) {
    return {
      success: false,
      error: t('knowledge.errCreateFailed', { error: (e as Error).message })
    }
  }
  announce()
  const dir = target.rel ? `${target.bundle}/${target.rel}` : target.bundle
  return { success: true, id: `${dir}/${name}` }
}

export function createKnowledgeEntry(dirId: string, rawTitle: string): KnowledgeCreateResult {
  const title = rawTitle.trim()
  if (!title) return { success: false, error: t('knowledge.errEmptyTitle') }
  if (isBuiltinBundle(dirId)) return { success: false, error: t('knowledge.errReadOnly') }
  const target = resolveDir(dirId)
  if (!target) return { success: false, error: t('knowledge.errNoSuchDir') }

  const existing = new Set(namesIn(target.abs).map((e) => e.normalize('NFC').toLowerCase()))
  const file = pickNewEntryFileName(title, existing)
  try {
    mkdirSync(target.abs, { recursive: true })
    writeFileSync(join(target.abs, file), buildManualEntryText(title))
  } catch (e) {
    return {
      success: false,
      error: t('knowledge.errCreateFailed', { error: (e as Error).message })
    }
  }

  const rel = target.rel ? `${target.rel}/${file}` : file
  recordKnowledgeChange({
    bundle: target.bundle,
    path: rel,
    op: 'Creation',
    actor: HUMAN_CREATE_ACTOR
  })
  return { success: true, id: `${target.bundle}/${rel}` }
}
