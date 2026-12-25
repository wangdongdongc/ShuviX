/**
 * 侧栏条目清单与 @ 引用候选（宿主无关，唯一一份）—— 纯投影与标签映射，扫描与解析经注入函数。
 */
import type { KnowledgeEntry, KnowledgeMentionEntry } from '@shuvix/chat-protocol/knowledge'
import {
  KNOWLEDGE_BUILTIN_BASE,
  KNOWLEDGE_BOT_BASE,
  KNOWLEDGE_PROJECT_BASE
} from '@shuvix/chat-protocol/knowledge'
import { toKnowledgeEntryFromNote } from '../entryView'
import { BOTS_CONTAINER, PROJECTS_CONTAINER, isBuiltinBundle, type KnowledgePaths } from './paths'
import type { BundleScanResult } from './scanner'
import type { SessionBundleTarget } from './sessionResolve'

export interface KnowledgeEntriesDeps {
  paths: KnowledgePaths
  scanAllBundles: () => Promise<BundleScanResult[]>
  scanBundle: (bundle: string) => Promise<BundleScanResult>
  listBundleDirs: (bundle: string) => string[]
  enabledTargets: (sessionId: string) => { name: string; target: SessionBundleTarget }[]
  projectNameOf: (bundleId: string) => string | undefined
  botDisplayNameOf: (key: string) => string | undefined
  projectNameForSession: (sessionId: string) => string | undefined
  botLabelForSession: (sessionId: string) => string | undefined
  now?: () => Date
}

export function createKnowledgeEntriesLister(deps: KnowledgeEntriesDeps): {
  listKnowledgeEntries: () => Promise<{
    entries: KnowledgeEntry[]
    root: string
    userRoot: string
    dirs: string[]
    bundleNames: Record<string, string>
    bundleDirs: Record<string, string>
  }>
  listKnowledgeMentionEntries: (sessionId: string) => Promise<KnowledgeMentionEntry[]>
} {
  const { paths } = deps

  function bundleDisplayNames(bundles: readonly string[]): Record<string, string> {
    const names: Record<string, string> = {}
    for (const bundle of bundles) {
      if (isBuiltinBundle(bundle)) {
        names[bundle] = paths.builtinBaseDisplayName()
        continue
      }
      const [container, id] = bundle.split('/')
      if (container === BOTS_CONTAINER && id) {
        const name = deps.botDisplayNameOf(id)?.trim()
        if (name) names[bundle] = name
        continue
      }
      if (container !== PROJECTS_CONTAINER || !id) continue
      const name = deps.projectNameOf(bundle)?.trim()
      if (name) names[bundle] = name
    }
    return names
  }

  async function listKnowledgeEntries(): Promise<{
    entries: KnowledgeEntry[]
    root: string
    userRoot: string
    dirs: string[]
    bundleNames: Record<string, string>
    bundleDirs: Record<string, string>
  }> {
    const scans = await deps.scanAllBundles()
    const now = deps.now?.() ?? new Date()
    const bundles = scans.map((scan) => scan.bundle)
    const entries = scans.flatMap((scan) =>
      scan.notes.map((note) => toKnowledgeEntryFromNote(note, { bundle: scan.bundle, now }))
    )
    const dirs = bundles.flatMap((bundle) => [
      bundle,
      ...deps.listBundleDirs(bundle).map((rel) => `${bundle}/${rel}`)
    ])
    const bundleNames = bundleDisplayNames(bundles)
    const bundleDirs: Record<string, string> = {}
    for (const bundle of bundles) {
      if (isBuiltinBundle(bundle)) bundleDirs[bundle] = paths.bundleDir(bundle)
    }
    return {
      root: paths.getShuvixKnowledgeRoot(),
      userRoot: paths.getUserKnowledgeRoot(),
      entries,
      dirs,
      bundleNames,
      bundleDirs
    }
  }

  async function listKnowledgeMentionEntries(sessionId: string): Promise<KnowledgeMentionEntry[]> {
    const targets = deps.enabledTargets(sessionId)
    if (targets.length === 0) return []
    const projectName = deps.projectNameForSession(sessionId)?.trim()
    const botLabel = deps.botLabelForSession(sessionId)?.trim()

    const out: KnowledgeMentionEntry[] = []
    for (const { name, target } of targets) {
      const bundleLabel =
        name === KNOWLEDGE_PROJECT_BASE
          ? projectName || name
          : name === KNOWLEDGE_BOT_BASE
            ? botLabel || name
            : name === KNOWLEDGE_BUILTIN_BASE
              ? paths.builtinBaseDisplayName()
              : name
      const scan = await deps.scanBundle(target.bundle)
      for (const note of scan.notes) {
        out.push({
          path: `${target.bundle}/${note.path}`,
          baseName: name,
          bundlePath: `/${note.path}`,
          title: note.title,
          description: note.description,
          bundleLabel
        })
      }
    }
    return out
  }

  return { listKnowledgeEntries, listKnowledgeMentionEntries }
}
