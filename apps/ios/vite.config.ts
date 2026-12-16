import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const chatProtocol = resolve(__dirname, '../../packages/chat-protocol/src')
const agentRuntime = resolve(__dirname, '../../packages/agent-runtime/src')

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@shuvix/chat-protocol': chatProtocol,
      '@shuvix/agent-runtime': agentRuntime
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
    target: 'esnext'
  }
})
