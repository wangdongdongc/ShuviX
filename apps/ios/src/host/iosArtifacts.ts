/**
 * iOS 会话 Artifacts 投影辅助 —— 存储与标题解析全部复用 `@shuvix/agent-runtime` `ArtifactStoreCore`。
 */
import type { ArtifactRefContent, SessionArtifact } from '@shuvix/chat-protocol/artifacts'
import type { ArtifactStoreCore, RegistryFsPort } from '@shuvix/agent-runtime'

export interface IosArtifactListSource {
  sessionId: string
  subSessionTitle?: string
}

export function listIosSessionArtifacts(
  store: ArtifactStoreCore,
  fs: RegistryFsPort,
  sources: readonly IosArtifactListSource[]
): SessionArtifact[] {
  const out: SessionArtifact[] = []
  for (const source of sources) {
    const owned = store.listArtifacts(source.sessionId)
    if (owned.length === 0) continue
    const rows = owned.map(
      (a): SessionArtifact => ({
        sessionId: source.sessionId,
        ...(source.subSessionTitle !== undefined
          ? { subSessionTitle: source.subSessionTitle }
          : {}),
        name: a.name,
        title: a.title,
        path: a.path,
        versions: 1,
        updatedAt: fs.mtimeMs ? fs.mtimeMs(a.path) : 0
      })
    )
    rows.sort((x, y) => y.updatedAt - x.updatedAt || x.name.localeCompare(y.name))
    out.push(...rows)
  }
  return out
}

export function readIosSessionArtifact(
  store: ArtifactStoreCore,
  sessionIds: readonly string[],
  name: string
): ArtifactRefContent | null {
  for (const sessionId of sessionIds) {
    const found = store.findArtifact(sessionId, name)
    if (!found) continue
    const content = store.readArtifact(sessionId, found.name)
    if (content === null) continue
    return {
      sessionId,
      name: found.name,
      title: found.title,
      content,
      path: found.path
    }
  }
  return null
}
