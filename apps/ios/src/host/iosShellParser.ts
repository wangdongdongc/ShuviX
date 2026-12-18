/**
 * iOS 的共享 tree-sitter-bash 接线：Vite 把两份 WASM 作为本地资产带入 Capacitor 包，
 * 经 fetch 读成字节后交给 agent-runtime 的同一个 parser；没有 Node fs / createRequire。
 */
import { analyzeShellCommand, initShellParser, type ShellFacts } from '@shuvix/agent-runtime'
import runtimeUrl from 'web-tree-sitter/web-tree-sitter.wasm?url'
import grammarUrl from 'tree-sitter-bash/tree-sitter-bash.wasm?url'

let ready: Promise<void> | undefined
let failed = false

async function wasmBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Cannot load shell parser asset: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function ensureReady(): Promise<void> {
  if (failed) return
  ready ??= (async () => {
    const [runtime, grammar] = await Promise.all([wasmBytes(runtimeUrl), wasmBytes(grammarUrl)])
    await initShellParser({ runtime, grammar })
  })().catch((error: unknown) => {
    failed = true
    console.error('tree-sitter-bash initialization failed on iOS', error)
  })
  await ready
}

export const iosShellParser = {
  ensureReady,
  analyze: (command: string): ShellFacts => analyzeShellCommand(command)
}
