import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const desktopRenderer = resolve(__dirname, '../desktop/src/renderer/src')
const chatProtocol = resolve(__dirname, '../../packages/chat-protocol/src')
const chatUi = resolve(__dirname, '../../packages/chat-ui/src/index.ts')
const appShell = resolve(__dirname, '../../packages/app-shell/src')
const agentRuntime = resolve(__dirname, '../../packages/agent-runtime/src/index.ts')
const appStorage = resolve(__dirname, '../../packages/app-storage/src/index.ts')
const viewContracts = resolve(__dirname, '../../packages/agent-runtime/src/sync/viewContracts.ts')
const execClient = resolve(__dirname, '../../packages/exec-client/src/index.ts')
const atomicEditorSrc = resolve(__dirname, '../../packages/atomic-editor/src')

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@renderer': desktopRenderer,
      '@shuvix/chat-protocol': chatProtocol,
      '@shuvix/agent-runtime/sync/viewContracts': viewContracts,
      '@shuvix/agent-runtime': agentRuntime,
      '@shuvix/app-storage': appStorage,
      '@shuvix/chat-ui': chatUi,
      '@shuvix/app-shell': appShell,
      '@shuvix/exec-client': execClient,
      '@shuvix/atomic-editor/code-languages': resolve(atomicEditorSrc, 'code-languages.ts'),
      '@shuvix/atomic-editor/styles.css': resolve(atomicEditorSrc, 'styles/inline-preview.css'),
      '@shuvix/atomic-editor': resolve(atomicEditorSrc, 'index.ts')
    },
    dedupe: ['react', 'react-dom']
  },
  optimizeDeps: {
    // Keep unkernel unbundled in dev so bundledKernelUrl resolves unkernel.wasm next to the module.
    exclude: ['unkernel']
  },
  server: {
    host: true,
    port: 5179,
    fs: {
      allow: [resolve(__dirname, '../..')]
    },
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }
  },
  preview: {
    host: true,
    port: 5179,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'esnext',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('@earendil-works/chord')) return 'chord'
          return undefined
        }
      }
    }
  }
})
