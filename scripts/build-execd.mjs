#!/usr/bin/env node
/**
 * Build & stage `shuvix-execd` Rust binaries for local development and CI.
 *
 * Usage:
 *   node scripts/build-execd.mjs                    # Build host target + linux-arm64 (for Unkernel)
 *   node scripts/build-execd.mjs --host-only        # Build only the current host platform
 *   node scripts/build-execd.mjs --targets=darwin-arm64,darwin-x64,linux-arm64
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')
const crateDir = join(repoRoot, 'crates', 'shuvix-execd')
const desktopExecdDir = join(repoRoot, 'apps', 'desktop', 'resources', 'execd')
// Extension `.bin` is required so Capacitor iOS WebViewAssetHandler serves binary bytes instead of SPA index.html
const iosRuntimeBin = join(repoRoot, 'apps', 'ios', 'public', 'runtime', 'shuvix-execd.bin')

const TARGET_MAP = {
  'darwin-arm64': { rustTarget: 'aarch64-apple-darwin', binName: 'shuvix-execd' },
  'darwin-x64': { rustTarget: 'x86_64-apple-darwin', binName: 'shuvix-execd' },
  'win32-x64': { rustTarget: 'x86_64-pc-windows-msvc', binName: 'shuvix-execd.exe' },
  'win32-arm64': { rustTarget: 'aarch64-pc-windows-msvc', binName: 'shuvix-execd.exe' },
  'linux-x64': { rustTarget: 'x86_64-unknown-linux-musl', binName: 'shuvix-execd' },
  'linux-arm64': { rustTarget: 'aarch64-unknown-linux-musl', binName: 'shuvix-execd' }
}

function hostKey() {
  const plat = process.platform
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  return `${plat}-${arch}`
}

function parseArgs() {
  const args = process.argv.slice(2)
  let hostOnly = false
  let targets = null
  let offline = false
  for (const arg of args) {
    if (arg === '--host-only') hostOnly = true
    else if (arg === '--offline') offline = true
    else if (arg.startsWith('--targets=') || arg.startsWith('--target=')) {
      const value = arg.slice(arg.indexOf('=') + 1)
      targets = value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    }
  }
  if (!targets) {
    const h = hostKey()
    targets = hostOnly ? [h] : Array.from(new Set([h, 'linux-arm64']))
  }
  return { targets, offline }
}

function resolveCargoEnv() {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const extraPaths =
    process.platform === 'win32'
      ? [join(home, '.cargo', 'bin')]
      : ['/opt/homebrew/bin', join(home, '.cargo', 'bin')]
  const sep = process.platform === 'win32' ? ';' : ':'
  return {
    ...process.env,
    PATH: [...extraPaths, process.env.PATH || ''].filter(Boolean).join(sep)
  }
}

const { targets, offline } = parseArgs()
const env = resolveCargoEnv()
const host = hostKey()

for (const key of targets) {
  const spec = TARGET_MAP[key]
  if (!spec) {
    throw new Error(`Unknown execd target key: ${key}`)
  }
  const cargoArgs = ['build', '--release', '--target', spec.rustTarget]
  if (offline) cargoArgs.push('--offline')
  if (process.env.SHUVIX_CARGO_MIRROR === 'rsproxy') {
    cargoArgs.unshift(
      '--config',
      'source.crates-io.replace-with="rsproxy-sparse"',
      '--config',
      'source.rsproxy-sparse.registry="sparse+https://rsproxy.cn/index/"'
    )
  }

  console.log(`[build-execd] Building ${key} (${spec.rustTarget})…`)
  try {
    execFileSync('cargo', cargoArgs, { cwd: crateDir, env, stdio: 'inherit' })
  } catch (err) {
    // Fallback to offline with rsproxy cache if direct crates.io failed on local dev
    if (!offline && !process.env.CI) {
      console.log(`[build-execd] Retrying ${key} with local offline cache…`)
      execFileSync(
        'cargo',
        [
          '--config',
          'source.crates-io.replace-with="rsproxy-sparse"',
          '--config',
          'source.rsproxy-sparse.registry="sparse+https://rsproxy.cn/index/"',
          'build',
          '--release',
          '--offline',
          '--target',
          spec.rustTarget
        ],
        { cwd: crateDir, env, stdio: 'inherit' }
      )
    } else {
      throw err
    }
  }

  const builtPath = join(crateDir, 'target', spec.rustTarget, 'release', spec.binName)
  if (!existsSync(builtPath)) {
    throw new Error(`Expected built binary not found: ${builtPath}`)
  }
  const destDir = join(desktopExecdDir, key)
  mkdirSync(destDir, { recursive: true })
  const destPath = join(destDir, spec.binName)
  // Unlink first so macOS Apple Silicon never serves a stale vnode code-signature cache (SIGKILL 137)
  rmSync(destPath, { force: true })
  copyFileSync(builtPath, destPath)
  if (process.platform !== 'win32' && !spec.binName.endsWith('.exe')) {
    chmodSync(destPath, 0o755)
  }
  const sizeMiB = (statSync(destPath).size / (1024 * 1024)).toFixed(2)
  console.log(`[build-execd] Staged ${key} -> ${destPath} (${sizeMiB} MiB)`)

  if (key === 'linux-arm64') {
    mkdirSync(dirname(iosRuntimeBin), { recursive: true })
    copyFileSync(builtPath, iosRuntimeBin)
    if (process.platform !== 'win32') {
      chmodSync(iosRuntimeBin, 0o644)
    }
    console.log(`[build-execd] Staged iOS Unkernel binary -> ${iosRuntimeBin} (${sizeMiB} MiB)`)
  }
}

console.log(`[build-execd] Done (host=${host}, targets=${targets.join(', ')})`)
