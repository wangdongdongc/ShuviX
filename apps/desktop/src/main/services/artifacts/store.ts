/**
 * 桌面会话 Artifacts 存储适配 —— 业务逻辑单一真源见 `@shuvix/agent-runtime` `ArtifactStoreCore`。
 */
import { cpSync } from 'fs'
import {
  ArtifactStoreCore,
  titleOf,
  withStandaloneCsp,
  type ArtifactInfo
} from '@shuvix/agent-runtime'
import { nodeRegistryFs } from '../../utils/nodeRegistryFs'
import { getSessionArtifactsDir, isSafeSessionId } from '../../utils/paths'

export { titleOf, withStandaloneCsp, type ArtifactInfo }

export const desktopArtifactStore = new ArtifactStoreCore({
  fs: nodeRegistryFs,
  getSessionDir: (sessionId) => getSessionArtifactsDir(sessionId),
  isSafeSessionId,
  copyDir: (from, to) => {
    cpSync(from, to, { recursive: true, force: false, errorOnExist: true })
  }
})

export function listArtifacts(sessionId: string): ArtifactInfo[] {
  return desktopArtifactStore.listArtifacts(sessionId)
}

export function findArtifact(sessionId: string, name: string): ArtifactInfo | null {
  return desktopArtifactStore.findArtifact(sessionId, name)
}

export function readArtifact(sessionId: string, name: string): string | null {
  return desktopArtifactStore.readArtifact(sessionId, name)
}

export function writeArtifact(params: {
  sessionId: string
  title: string
  ext: string
  content: string
}): ArtifactInfo {
  return desktopArtifactStore.writeArtifact(params)
}

export function setArtifactWriteObserver(
  observer: ((sessionId: string, artifact: ArtifactInfo) => void) | null
): void {
  desktopArtifactStore.setWriteObserver(observer)
}

export function copySessionArtifacts(fromSessionId: string, toSessionId: string): void {
  desktopArtifactStore.copySessionArtifacts(fromSessionId, toSessionId)
}

export function deleteSessionArtifacts(sessionId: string): void {
  desktopArtifactStore.deleteSessionArtifacts(sessionId)
}
