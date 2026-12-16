/**
 * Native iOS App-Sandbox file storage wrapper (`ShuviXFsPlugin`),
 * with automatic `localStorage` fallback for desktop Vite preview.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'

interface ShuviXFsPluginApi {
  readText(options: { path: string }): Promise<{ exists: boolean; text?: string }>
  writeText(options: { path: string; text: string }): Promise<{ ok: boolean }>
  listDir(options: {
    path?: string
  }): Promise<{ entries: Array<{ name: string; isDirectory: boolean }> }>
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
