/**
 * iOS WKWebView 没有 Node 全局 `Buffer`；`isomorphic-git`（以及 sha.js/pako）在 ESM 浏览器构建里
 * 直接调用全局 `Buffer`（如 `Buffer.isBuffer`/`Buffer.from`/`Buffer.concat`）。
 * 在宿主加载时补齐标准 npm `buffer` polyfill（幂等；不覆盖已存在的实现，含测试环境注入的实现）。
 */
import { Buffer as BufferPolyfill } from 'buffer'

export function ensureNodeBufferPolyfill(): void {
  const g = globalThis as { Buffer?: unknown }
  if (typeof g.Buffer === 'undefined') {
    g.Buffer = BufferPolyfill
  }
}

ensureNodeBufferPolyfill()
