# ShuviX iOS（端侧原生编排 + 零 Node.js Unkernel 执行沙箱）

## 架构概览

- **编排层（WKWebView / Nitro JIT）**：直接在端侧原生 JS 引擎内运行 `@shuvix/agent-runtime`（`SessionHost` / `DurableSession`）+ 官方 `@earendil-works/pi-durable/storage/indexeddb` 持久存储 + `ShuviXStreamHttpPlugin`（Swift `URLSession` SSE 流式请求）+ `ShuviXFsPlugin`（App Sandbox `Documents/shuvix/`）。冷启动 < 1 秒，纯对话无需启动 Linux 内核。
- **工具执行沙箱（Unkernel Alpine + `shuvix-execd`）**：完全移除 Node.js、`shuvix-headless.tar.gz` 与 Loopback HTTP 代理。仅当智能体调用 `bash`/`read`/`write`/`edit`/`move`/`delete`/`ls`/`grep`/`glob` 时，按需懒启动轻量 Alpine Wasm Linux（192–256 MiB），挂载 1.88 MiB 静态 Rust 二进制 `/runtime/shuvix-execd`（`aarch64-unknown-linux-musl`）并经 SEP v1 `@shuvix/exec-client` 执行工具调用。
- **安全策略与自动脱敏**：与桌面共用 `@shuvix/agent-runtime` 的 `createSecurityContext`、内置策略、`SessionRedaction`、表单/composer 处理及工具参数还原，不维护 iOS 副本。iOS 只注入宿主事实、ACL 持久化与 Keychain 中的 32 字节主密钥；HMAC/AES-GCM 使用共享纯 JS 实现。工具执行顺序为占位符还原 → invocation 门 → path/command 门 → execd，Unkernel 命令按独立隔离环境上报 `sandboxed: true`。

## 构建与运行

```bash
# 1. 编译并同步 linux-arm64 shuvix-execd 到 apps/ios/public/runtime/shuvix-execd
npm run build:execd

# 2. 类型检查与构建前端包
npm run typecheck:ios
npm run build:ios

# 3. 同步到 Xcode 工程并打开
npm run sync:ios
npm run open:ios
```
