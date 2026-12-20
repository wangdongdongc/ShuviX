/**
 * iOS Session Artifacts store — reads and lists per-session named artifacts under
 * `artifacts/<sessionId>/<name>` via `iosNativeFs`.
 */
import type { ArtifactRefContent, SessionArtifact } from '@shuvix/chat-protocol/artifacts'
import * as nativeFs from './iosNativeFs'

function safeName(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null
  }
  return trimmed
}

function titleFromContent(name: string, content: string): string {
  const h1 = content.match(/^#\s+(.+)$/m)
  if (h1) return h1[1].trim()
  return name.replace(/\.[^.]+$/, '')
}

export async function listIosArtifacts(sessionId: string): Promise<SessionArtifact[]> {
  const dir = `artifacts/${sessionId}`
  let items: nativeFs.HostDirEntry[] = []
  try {
    items = await nativeFs.listHostDir(dir)
  } catch {
    return []
  }
  const out: SessionArtifact[] = []
  for (const item of items) {
    if (item.isDirectory || item.name.startsWith('.')) continue
    const path = `${dir}/${item.name}`
    const content = (await nativeFs.readHostText(path)) ?? ''
    out.push({
      sessionId,
      name: item.name,
      title: titleFromContent(item.name, content),
      path,
      versions: 1,
      updatedAt: Date.now()
    })
  }
  return out
}

export async function readIosArtifact(
  sessionId: string,
  name: string
): Promise<ArtifactRefContent | null> {
  const safe = safeName(name)
  if (!safe) return null
  const path = `artifacts/${sessionId}/${safe}`
  const content = await nativeFs.readHostText(path)
  if (content === null) return null
  return {
    sessionId,
    name: safe,
    title: titleFromContent(safe, content),
    content,
    path
  }
}

export async function writeIosArtifact(
  sessionId: string,
  name: string,
  content: string
): Promise<SessionArtifact | null> {
  const safe = safeName(name)
  if (!safe) return null
  const path = `artifacts/${sessionId}/${safe}`
  await nativeFs.writeHostText(path, content)
  return {
    sessionId,
    name: safe,
    title: titleFromContent(safe, content),
    path,
    versions: 1,
    updatedAt: Date.now()
  }
}
