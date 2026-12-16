/**
 * Resolve staged `shuvix-execd` Rust binaries for both the current host platform
 * and remote guest environments (e.g. `linux-arm64` static musl for Unkernel).
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export type ExecdTargetKey =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'win32-x64'
  | 'win32-arm64'
  | 'linux-x64'
  | 'linux-arm64'

const RUST_TARGET_BY_KEY: Record<ExecdTargetKey, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl'
}

export function currentHostTargetKey(): ExecdTargetKey {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (process.platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  if (process.platform === 'win32') return arch === 'arm64' ? 'win32-arm64' : 'win32-x64'
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
}

export function execdBinaryName(key: ExecdTargetKey): string {
  return key.startsWith('win32-') ? 'shuvix-execd.exe' : 'shuvix-execd'
}

function findUpwards(startDir: string, relPath: string, maxLevels = 8): string | null {
  let cur = resolve(startDir)
  for (let i = 0; i <= maxLevels; i++) {
    const candidate = join(cur, relPath)
    if (existsSync(candidate)) return candidate
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

/**
 * Resolve the `shuvix-execd` executable for `key`.
 * Checks packaged `process.resourcesPath/execd/<key>/`, dev `apps/desktop/resources/execd/<key>/`,
 * and Cargo release output `crates/shuvix-execd/target/<rustTarget>/release/`.
 */
export function resolveExecdBinaryPath(key: ExecdTargetKey = currentHostTargetKey()): string {
  const binName = execdBinaryName(key)
  if (key === currentHostTargetKey() && process.env.SHUVIX_EXECD_PATH) {
    return process.env.SHUVIX_EXECD_PATH
  }

  // 1. Packaged Electron app (`extraResources` -> `Resources/execd/<key>/<bin>`)
  if (process.resourcesPath) {
    const packaged = join(process.resourcesPath, 'execd', key, binName)
    if (existsSync(packaged)) return packaged
  }

  // 2. Staged dev / test directory (`apps/desktop/resources/execd/<key>/<bin>`)
  const stagedDirect = findUpwards(__dirname, join('resources', 'execd', key, binName))
  if (stagedDirect) return stagedDirect

  const stagedFromRoot = findUpwards(
    __dirname,
    join('apps', 'desktop', 'resources', 'execd', key, binName)
  )
  if (stagedFromRoot) return stagedFromRoot

  // 3. Direct Cargo release build fallback for local development
  const rustTarget = RUST_TARGET_BY_KEY[key]
  const cargoTargeted = findUpwards(
    __dirname,
    join('crates', 'shuvix-execd', 'target', rustTarget, 'release', binName)
  )
  if (cargoTargeted) return cargoTargeted

  if (key === currentHostTargetKey()) {
    const cargoDefault = findUpwards(
      __dirname,
      join('crates', 'shuvix-execd', 'target', 'release', binName)
    )
    if (cargoDefault) return cargoDefault
  }

  throw new Error(
    `shuvix-execd binary not found for target "${key}". Run "npm run build:execd" first.`
  )
}

export function resolveHostExecdPath(): string {
  return resolveExecdBinaryPath(currentHostTargetKey())
}

export function resolveUnkernelExecdPath(): string {
  return resolveExecdBinaryPath('linux-arm64')
}
