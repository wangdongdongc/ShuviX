/**
 * Native iOS App-Sandbox file storage wrapper (`ShuviXFsPlugin`),
 * with automatic `localStorage` fallback for desktop Vite preview.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'

export interface HostDirEntry {
  name: string
  isDirectory: boolean
}

interface ShuviXFsPluginApi {
  readText(options: { path: string }): Promise<{ exists: boolean; text?: string }>
  writeText(options: { path: string; text: string }): Promise<{ ok: boolean }>
  listDir(options: { path?: string }): Promise<{ entries: HostDirEntry[] }>
  remove(options: { path: string }): Promise<{ ok: boolean }>
}

const ShuviXFs = registerPlugin<ShuviXFsPluginApi>('ShuviXFs')
const WEB_PREFIX = 'shuvix.ios.fs:'

export async function readHostText(relPath: string): Promise<string | null> {
  if (Capacitor.isNativePlatform()) {
    const res = await ShuviXFs.readText({ path: relPath })
    return res.exists ? (res.text ?? '') : null
  }
  return window.localStorage.getItem(WEB_PREFIX + relPath)
}

export async function writeHostText(relPath: string, text: string): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    await ShuviXFs.writeText({ path: relPath, text })
    return
  }
  window.localStorage.setItem(WEB_PREFIX + relPath, text)
}

export async function removeHostFile(relPath: string): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    await ShuviXFs.remove({ path: relPath })
    return
  }
  window.localStorage.removeItem(WEB_PREFIX + relPath)
}

export async function listHostDir(relPath = ''): Promise<HostDirEntry[]> {
  if (Capacitor.isNativePlatform()) {
    try {
      const res = await ShuviXFs.listDir({ path: relPath })
      return Array.isArray(res.entries) ? res.entries : []
    } catch {
      return []
    }
  }
  const normalized = relPath.replace(/^\/+|\/+$/g, '')
  const prefix = WEB_PREFIX + (normalized ? `${normalized}/` : '')
  const seen = new Map<string, boolean>()
  for (let i = 0; i < window.localStorage.length; i++) {
    const key = window.localStorage.key(i)
    if (!key || !key.startsWith(prefix)) continue
    const rest = key.slice(prefix.length)
    if (!rest) continue
    const slash = rest.indexOf('/')
    if (slash < 0) {
      if (!seen.has(rest)) seen.set(rest, false)
    } else {
      const dir = rest.slice(0, slash)
      seen.set(dir, true)
    }
  }
  return [...seen.entries()]
    .map(([name, isDirectory]) => ({ name, isDirectory }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
