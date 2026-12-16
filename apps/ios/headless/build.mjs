import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../..')
const desktopRoot = resolve(repoRoot, 'apps/desktop')
const distRoot = resolve(__dirname, 'dist')
const outMain = resolve(distRoot, 'main/index.cjs')
const outRenderer = resolve(distRoot, 'renderer')
const desktopRenderer = resolve(desktopRoot, 'out/renderer')

const shimsDir = resolve(__dirname, 'shims')

const aliasMap = new Map([
  ['electron', resolve(shimsDir, 'electronShim.ts')],
  ['better-sqlite3', resolve(shimsDir, 'betterSqliteShim.ts')],
  ['node-pty', resolve(shimsDir, 'noopShim.ts')],
  ['electron-updater', resolve(shimsDir, 'noopShim.ts')],
  ['@vscode/ripgrep', resolve(shimsDir, 'rgShim.ts')],
  ['original-fs', resolve(shimsDir, 'originalFsShim.ts')],
  ['node:original-fs', resolve(shimsDir, 'originalFsShim.ts')]
])

const workspacePrefixes = [
  ['@shuvix/chat-protocol', resolve(repoRoot, 'packages/chat-protocol/src')],
  ['@shuvix/agent-runtime', resolve(repoRoot, 'packages/agent-runtime/src')],
  ['@shuvix/chat-ui', resolve(repoRoot, 'packages/chat-ui/src')],
  ['@shuvix/app-shell', resolve(repoRoot, 'packages/app-shell/src')]
]

function resolveWorkspace(spec) {
  for (const [prefix, dir] of workspacePrefixes) {
    if (spec === prefix) {
      return resolve(dir, 'index.ts')
    }
    if (spec.startsWith(`${prefix}/`)) {
      const sub = spec.slice(prefix.length + 1)
      const candidates = [
        resolve(dir, `${sub}.ts`),
        resolve(dir, `${sub}.tsx`),
        resolve(dir, sub, 'index.ts'),
        resolve(dir, sub)
      ]
      for (const c of candidates) {
        if (existsSync(c)) return c
      }
    }
  }
  return null
}

const headlessPlugin = {
  name: 'shuvix-headless-shims',
  setup(b) {
    for (const [pkg, target] of aliasMap) {
      const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      b.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({ path: target }))
    }

    // Rewrite raw ?raw imports (e.g. builtin agent md / policy md / css files)
    b.onResolve({ filter: /\?raw$/ }, (args) => {
      const clean = args.path.slice(0, -4)
      const full = resolveWorkspace(clean) ?? resolve(args.resolveDir, clean)
      return { path: full, namespace: 'raw-text' }
    })
    b.onLoad({ filter: /.*/, namespace: 'raw-text' }, async (args) => {
      const { readFileSync } = await import('node:fs')
      return {
        contents: readFileSync(args.path, 'utf8'),
        loader: 'text'
      }
    })

    b.onLoad({ filter: /inlineSources\.ts$/ }, (args) => {
      const src = readFileSync(args.path, 'utf8')
      const mdDir = resolve(dirname(args.path), 'md')
      if (!existsSync(mdDir)) return null
      const entries = {}
      for (const file of readdirSync(mdDir)) {
        if (file.endsWith('.md')) {
          entries[`./md/${file}`] = readFileSync(resolve(mdDir, file), 'utf8')
        }
      }
      const replaced = src.replace(
        /import\.meta\.glob(?:<[^>]+>)?\([\s\S]*?\}\)/g,
        `(${JSON.stringify(entries)} as Record<string, string>)`
      )
      return { contents: replaced, loader: 'ts' }
    })

    b.onResolve({ filter: /^@shuvix\// }, (args) => {
      const resolved = resolveWorkspace(args.path)
      return resolved ? { path: resolved } : null
    })
  }
}

rmSync(distRoot, { recursive: true, force: true })
mkdirSync(resolve(distRoot, 'main'), { recursive: true })

console.log('Building pure-Node headless backend from apps/desktop/src/main/index.ts…')
const started = performance.now()
await build({
  entryPoints: [resolve(desktopRoot, 'src/main/index.ts')],
  outfile: outMain,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  minify: true,
  external: ['node:sqlite', 'fsevents', 'youtube-transcript', '@aws-sdk/client-s3'],
  plugins: [headlessPlugin],
  define: {
    'process.env.NODE_ENV': '"production"'
  },
  logLevel: 'warning'
})
console.log(`Built ${outMain} in ${Math.round(performance.now() - started)} ms`)

if (existsSync(desktopRenderer)) {
  cpSync(desktopRenderer, outRenderer, { recursive: true })
  console.log(`Copied desktop renderer (${desktopRenderer}) -> ${outRenderer}`)
} else {
  console.warn(`Desktop renderer not found at ${desktopRenderer}. Run "npm run build" first.`)
}

// Copy self-contained resources (builtin agents / policies / hooks / skills / knowledge / litellm)
const outResources = resolve(distRoot, 'resources')
mkdirSync(outResources, { recursive: true })
const resourceCopies = [
  [
    resolve(repoRoot, 'packages/agent-runtime/src/subagent/builtinAgents/md'),
    resolve(outResources, 'builtin-agents')
  ],
  [
    resolve(repoRoot, 'packages/agent-runtime/src/security/builtinPolicies/md'),
    resolve(outResources, 'builtin-policies')
  ],
  [
    resolve(repoRoot, 'packages/agent-runtime/src/hook/builtinHooks/md'),
    resolve(outResources, 'builtin-hooks')
  ],
  [resolve(desktopRoot, 'resources/skills'), resolve(outResources, 'skills')],
  [resolve(desktopRoot, 'resources/knowledge'), resolve(outResources, 'knowledge')],
  [resolve(desktopRoot, 'resources/sandbox-libs'), resolve(outResources, 'sandbox-libs')],
  [
    resolve(desktopRoot, 'resources/litellm-models.json'),
    resolve(outResources, 'litellm-models.json')
  ]
]
for (const [src, dst] of resourceCopies) {
  if (existsSync(src)) {
    cpSync(src, dst, { recursive: true })
  }
}
console.log(`Copied headless resources -> ${outResources}`)

// Package dist/{main,renderer,resources} into a single gzipped tarball + bundle alpine.erofs into apps/ios/public/runtime/
const publicRuntime = resolve(__dirname, '../public/runtime')
mkdirSync(publicRuntime, { recursive: true })
const tarPath = resolve(publicRuntime, 'shuvix-headless.tar.gz')
rmSync(tarPath, { force: true })
execFileSync('tar', ['-czf', tarPath, '-C', distRoot, 'main', 'renderer', 'resources'])
const tarBytes = readFileSync(tarPath)
const versionHash = createHash('sha256').update(tarBytes).digest('hex').slice(0, 16)
writeFileSync(
  resolve(publicRuntime, 'bundle-meta.json'),
  JSON.stringify({ version: versionHash, bytes: tarBytes.byteLength }, null, 2)
)
console.log(
  `Packed ${tarPath} (${(tarBytes.byteLength / 1024 / 1024).toFixed(2)} MiB, version=${versionHash})`
)

const uk = await import('unkernel/node')
const alpinePath = await uk.fetchDistro('alpine')
cpSync(alpinePath, resolve(publicRuntime, 'alpine.erofs'))
console.log(`Bundled Alpine rootfs -> ${resolve(publicRuntime, 'alpine.erofs')}`)
