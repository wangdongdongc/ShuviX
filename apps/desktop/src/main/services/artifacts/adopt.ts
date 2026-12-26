/**
 * 桌面认领适配 —— 业务逻辑单一真源见 `@shuvix/agent-runtime` `adoptFigure` / `listAdoptableFigures`。
 */
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import {
  adoptFigure as adoptFigureCore,
  figureArtifactName,
  listAdoptableFigures,
  type AdoptableFigure,
  type FigureKind
} from '@shuvix/agent-runtime'
import { desktopArtifactStore, type ArtifactInfo } from './store'

export { figureArtifactName, listAdoptableFigures, type AdoptableFigure, type FigureKind }

export function adoptFigure(params: {
  sessionId: string
  messages: readonly ChatMessage[]
  ref?: string
}): { artifact: ArtifactInfo; figure: AdoptableFigure; existing: boolean } | null {
  return adoptFigureCore(desktopArtifactStore, params)
}
