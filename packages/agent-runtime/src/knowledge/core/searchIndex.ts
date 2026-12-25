/**
 * 知识库检索索引（宿主无关，唯一一份）—— `okf-minisearch` + `Intl.Segmenter` 中日文分词，
 * 只索引门面字段与标题行；输入来自同一 `KnowledgeCore` 的 `scanBundle`。
 */
import { createOkfSearch, type OkfSearch } from 'okf-minisearch'
import { buildOkfConceptDocument } from '../okfCodec'
import { headingsOf } from '../conceptFile'
import { isReservedFile } from '../validate'
import { splitFrontmatter } from '../../markdownFrontmatter'
import type { KnowledgeNote } from '../conceptFile'
import type { KnowledgeSearchHit } from '../knowledgeTool'
import type { BundleScanResult } from './scanner'

const WORD_BREAK = '\u200A'
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
const PLAIN_NOTE_TYPE = '·'

export function createKnowledgeSearch(deps: {
  scanBundle: (bundle: string) => Promise<BundleScanResult>
  warn: (message: string) => void
}): {
  searchBundle: (
    bundle: string,
    query: string,
    opts: { limit: number }
  ) => Promise<KnowledgeSearchHit[]>
  invalidateKnowledgeSearch: (bundle?: string) => void
} {
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

  function segmentCjk(text: string): string {
    if (!CJK_RE.test(text)) return text
    let out = ''
    let prevWord = false
    let prevCjk = false
    for (const s of segmenter.segment(text)) {
      const cjk = CJK_RE.test(s.segment)
      if (s.isWordLike && prevWord && (cjk || prevCjk)) out += WORD_BREAK
      out += s.segment
      prevWord = s.isWordLike === true
      prevCjk = cjk
    }
    return out
  }

  function indexPathOf(rel: string): string {
    if (!isReservedFile(rel)) return rel
    const cut = rel.lastIndexOf('/') + 1
    return `${rel.slice(0, cut)}.${rel.slice(cut)}`
  }

  function indexTextOf(note: KnowledgeNote, text: string): string {
    const split = splitFrontmatter(text)
    const body = split ? split.body : text.replace(/^\uFEFF/, '')
    const headings = headingsOf(body)
      .map((h) => `${'#'.repeat(h.level)} ${h.text}`)
      .join('\n\n')
    const concept = note.concept
    return buildOkfConceptDocument(
      {
        type: note.type || PLAIN_NOTE_TYPE,
        title: note.title,
        description: note.description || undefined,
        tags: note.tags.length > 0 ? note.tags : undefined,
        status: note.status,
        resource: concept?.resource,
        sources: concept && concept.sources.length > 0 ? concept.sources : undefined
      },
      headings
    )
  }

  interface Built {
    index: OkfSearch
    notes: Map<string, KnowledgeNote>
  }

  const built = new Map<string, Built>()

  function invalidateKnowledgeSearch(bundle?: string): void {
    if (bundle === undefined) built.clear()
    else built.delete(bundle)
  }

  async function getIndex(bundle: string): Promise<Built> {
    const hit = built.get(bundle)
    if (hit) return hit
    const { files, notes } = await deps.scanBundle(bundle)
    const textOf = new Map(files.map((f) => [f.path, f.text] as const))
    const index = createOkfSearch([])
    const byPath = new Map<string, KnowledgeNote>()
    const skipped: string[] = []
    for (const note of notes) {
      const path = indexPathOf(note.path)
      try {
        index.ingest({ path, markdown: segmentCjk(indexTextOf(note, textOf.get(note.path) ?? '')) })
        byPath.set(path, note)
      } catch {
        skipped.push(note.path)
      }
    }
    if (skipped.length > 0) {
      deps.warn(`knowledge search: left out of ${bundle}: ${skipped.join(', ')}`)
    }
    const entry = { index, notes: byPath }
    built.set(bundle, entry)
    return entry
  }

  async function searchBundle(
    bundle: string,
    query: string,
    opts: { limit: number }
  ): Promise<KnowledgeSearchHit[]> {
    const { index, notes } = await getIndex(bundle)
    const hits = index.search(segmentCjk(query), {
      limit: Math.max(opts.limit * 4, 40),
      fuzzy: 0.2
    })
    const out: KnowledgeSearchHit[] = []
    for (const hit of hits) {
      const note = notes.get(hit.path.replace(/^\/+/, ''))
      if (!note || note.status === 'deprecated') continue
      out.push({
        path: note.path,
        title: note.title,
        description: note.description,
        status: note.status
      })
      if (out.length >= opts.limit) break
    }
    return out
  }

  return { searchBundle, invalidateKnowledgeSearch }
}
