/**
 * iOS OKF Knowledge Base manager — supports user bases (`knowledge/<base>/`) and project bases
 * (`knowledge-shuvix/projects/<projectId>/`) over `iosNativeFs`, merged with the builtin manual
 * (`listIosBuiltinKnowledge`), using `@shuvix/agent-runtime`'s shared OKF frontmatter helpers.
 */
import type { KnowledgeEntry, KnowledgeMentionEntry } from '@shuvix/chat-protocol/knowledge'
import * as nativeFs from './iosNativeFs'
import { listIosBuiltinKnowledge, listIosKnowledgeMentions } from './iosBuiltinRegistries'

export const IOS_USER_KNOWLEDGE_PREFIX = 'knowledge/'

function safeSegment(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null
  }
  return trimmed
}

function slugifyFileName(title: string): string {
  const cleaned = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return `${cleaned || 'entry'}.md`
}

function parseTitle(raw: string, fallback: string): string {
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const m = line.match(/^title:\s*(.+)$/)
      if (m) return m[1].trim().replace(/^['"]|['"]$/g, '') || fallback
    }
  }
  const h1 = raw.match(/^#\s+(.+)$/m)
  return h1 ? h1[1].trim() : fallback
}

async function scanDirRecursive(
  dir: string,
  bundle: string,
  relPrefix = ''
): Promise<{ entries: KnowledgeEntry[]; dirs: string[] }> {
  const entries: KnowledgeEntry[] = []
  const dirs: string[] = []
  let items: nativeFs.HostDirEntry[] = []
  try {
    items = await nativeFs.listHostDir(dir)
  } catch {
    return { entries, dirs }
  }
  for (const item of items) {
    if (item.name.startsWith('.')) continue
    const full = `${dir}/${item.name}`
    const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name
    if (item.isDirectory) {
      dirs.push(full)
      const sub = await scanDirRecursive(full, bundle, rel)
      entries.push(...sub.entries)
      dirs.push(...sub.dirs)
    } else if (item.name.toLowerCase().endsWith('.md')) {
      const raw = (await nativeFs.readHostText(full)) ?? ''
      const fallback = item.name.replace(/\.md$/i, '')
      entries.push({
        path: full,
        bundle,
        type: 'concept',
        title: parseTitle(raw, fallback),
        description: '',
        status: 'stable',
        tags: [],
        trustTier: 'unverified',
        verifiedCurrent: false,
        stale: false
      })
    }
  }
  return { entries, dirs }
}

export class IosKnowledgeManager {
  async listUserBaseNames(): Promise<string[]> {
    let items: nativeFs.HostDirEntry[] = []
    try {
      items = await nativeFs.listHostDir('knowledge')
    } catch {
      return []
    }
    return items
      .filter((e) => e.isDirectory && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort()
  }

  async listAll(language: string) {
    const builtin = listIosBuiltinKnowledge(language)
    const userBases = await this.listUserBaseNames()
    const entries = [...builtin.entries]
    const dirs = [...builtin.dirs]
    const bundleDirs: Record<string, string> = { ...builtin.bundleDirs }
    const bundleNames: Record<string, string> = { ...builtin.bundleNames }

    for (const base of userBases) {
      const bundleId = `user/${base}`
      const dir = `knowledge/${base}`
      bundleDirs[bundleId] = dir
      bundleNames[bundleId] = base
      dirs.push(dir)
      const scanned = await scanDirRecursive(dir, bundleId)
      entries.push(...scanned.entries)
      dirs.push(...scanned.dirs)
    }

    return {
      root: builtin.root,
      userRoot: 'knowledge',
      entries,
      dirs,
      bundleDirs,
      bundleNames
    }
  }

  async listMentions(language: string): Promise<KnowledgeMentionEntry[]> {
    const builtin = listIosKnowledgeMentions(language)
    const userBases = await this.listUserBaseNames()
    const out: KnowledgeMentionEntry[] = [...builtin]
    for (const base of userBases) {
      const bundleId = `user/${base}`
      const scanned = await scanDirRecursive(`knowledge/${base}`, bundleId)
      for (const entry of scanned.entries) {
        const rel = entry.path.slice(`knowledge/${base}`.length)
        out.push({
          path: entry.path,
          baseName: base,
          bundlePath: rel.startsWith('/') ? rel : `/${rel}`,
          title: entry.title,
          description: entry.description,
          bundleLabel: base
        })
      }
    }
    return out
  }

  async baseOptions(
    selected: readonly string[] | undefined,
    explicit: boolean
  ): Promise<{
    options: Array<{ name: string; label: string }>
    selected: string[]
    explicit: boolean
  }> {
    const userBases = await this.listUserBaseNames()
    const options = [
      { name: 'shuvix', label: 'ShuviX Manual' },
      ...userBases.map((name) => ({ name, label: name }))
    ]
    return {
      options,
      selected: selected ? [...selected] : [],
      explicit
    }
  }

  async createBase(name: string): Promise<{ success: boolean; path?: string; error?: string }> {
    const safe = safeSegment(name)
    if (!safe || safe === 'shuvix') {
      return { success: false, error: 'Invalid knowledge base name' }
    }
    const indexPath = `knowledge/${safe}/index.md`
    await nativeFs.writeHostText(indexPath, `---\ntitle: ${safe}\n---\n\n# ${safe}\n`)
    return { success: true, path: `knowledge/${safe}` }
  }

  async createEntry(
    dir: string,
    title: string
  ): Promise<{ success: boolean; path?: string; error?: string }> {
    const trimmed = title.trim()
    if (!trimmed) return { success: false, error: 'Title is required' }
    if (!dir.startsWith('knowledge/') || dir.includes('..')) {
      return { success: false, error: 'Invalid knowledge directory' }
    }
    const fileName = slugifyFileName(trimmed)
    const fullPath = `${dir.replace(/\/+$/, '')}/${fileName}`
    await nativeFs.writeHostText(fullPath, `---\ntitle: ${trimmed}\n---\n\n# ${trimmed}\n\n`)
    return { success: true, path: fullPath }
  }

  async resolveGuide(selectedBases: readonly string[]): Promise<string | null> {
    if (selectedBases.length === 0) return null
    const lines: string[] = []
    for (const base of selectedBases) {
      if (base === 'shuvix') {
        lines.push('- **shuvix**: Built-in ShuviX manual and reference guides.')
        continue
      }
      const scanned = await scanDirRecursive(`knowledge/${base}`, `user/${base}`)
      const titles = scanned.entries.slice(0, 12).map((e) => e.title)
      lines.push(
        `- **${base}**: ${titles.length > 0 ? titles.join(', ') : '(empty knowledge base)'}`
      )
    }
    return lines.length > 0 ? lines.join('\n') : null
  }
}
