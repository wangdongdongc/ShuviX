/**
 * 认领（adopt）共享实现 —— 把对话里已画出的 ```svg / ```interactive 围栏认领为可改 artifact。
 */
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import { slugify } from '../knowledge/bundlePaths'
import { titleOf, type ArtifactInfo, type ArtifactStoreCore } from './store'

export type FigureKind = 'svg' | 'interactive'

export interface AdoptableFigure {
  title: string
  index: number
  source: string
  kind: FigureKind
}

const EXT_OF: Record<FigureKind, string> = { svg: 'svg', interactive: 'html' }

const FIGURE_FENCE_RE =
  /^[ \t]*```[ \t]*(svg|interactive)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gm

export function listAdoptableFigures(messages: readonly ChatMessage[]): AdoptableFigure[] {
  const out: AdoptableFigure[] = []
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    const text = typeof msg.content === 'string' ? msg.content : ''
    if (!text) continue
    for (const m of text.matchAll(FIGURE_FENCE_RE)) {
      const kind = m[1] as FigureKind
      const source = m[2].trim()
      if (!source) continue
      out.push({
        title: titleOf(source, `figure-${out.length + 1}`),
        index: out.length + 1,
        source,
        kind
      })
    }
  }
  return out
}

export function figureArtifactName(title: string, kind: FigureKind = 'svg'): string {
  return `${slugify(title, 'artifact')}.${EXT_OF[kind]}`
}

export function adoptFigure(
  store: ArtifactStoreCore,
  params: {
    sessionId: string
    messages: readonly ChatMessage[]
    ref?: string
  }
): { artifact: ArtifactInfo; figure: AdoptableFigure; existing: boolean } | null {
  const figures = listAdoptableFigures(params.messages)
  if (figures.length === 0) return null

  const ref = params.ref?.trim()
  let figure: AdoptableFigure | undefined
  if (!ref) {
    figure = figures[figures.length - 1]
  } else if (/^\d+$/.test(ref)) {
    figure = figures.find((f) => f.index === Number(ref))
  } else {
    const wanted = ref.toLowerCase()
    figure = [...figures].reverse().find((f) => f.title.toLowerCase().includes(wanted))
  }
  if (!figure) return null

  const already = store.findArtifact(
    params.sessionId,
    figureArtifactName(figure.title, figure.kind)
  )
  if (already) return { artifact: already, figure, existing: true }

  const artifact = store.writeArtifact({
    sessionId: params.sessionId,
    title: figure.title,
    ext: EXT_OF[figure.kind],
    content: figure.source
  })
  return { artifact, figure, existing: false }
}
