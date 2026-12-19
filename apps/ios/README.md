# ShuviX iOS（端侧原生编排 + 零 Node.js Unkernel 执行沙箱）

## 架构概览

- **编排层（WKWebView / Nitro JIT）**：直接在端侧原生 JS 引擎内运行 `@shuvix/agent-runtime`（`SessionHost` / `DurableSession`）+ 与桌面同源的官方 `SqliteStorage`（每会话 `Documents/shuvix/sessions/<id>.sqlite`，由 `ShuviXSqlitePlugin` + 随包编译的 SQLite 3.53.4 驱动，不依赖系统 SQLite 版本）+ `ShuviXStreamHttpPlugin`（Swift `URLSession` SSE 流式请求）+ `ShuviXFsPlugin`（App Sandbox `Documents/shuvix/`）。冷启动 < 1 秒，纯对话无需启动 Linux 内核。Vite 浏览器预览才回退 IndexedDB，不迁移也不双写旧数据。中央设置已与桌面共用 `@shuvix/app-storage` 的 `SettingsDao` / `SettingsStore` 并写入 `shuvix.db`（预览使用独立的 `ios-settings.json`）。新库由桌面冻结 v1–v44 生成的共享 schema 基线建表并写入 `user_version=44`，后续共享迁移从 v45 开始；providers、projects、sessions 等其他元数据仍暂存 `ios-state.json`，后续按领域继续统一。整页重载先回收旧原生连接并回滚未完成事务；公开设置读取、宿主服务与事件订阅者只读已提交快照，只有明确的编辑和 ID 创建流程使用乐观快照。中央库与会话库均默认启用外键，与桌面级联语义一致。
- **工具执行沙箱（Unkernel Alpine + `shuvix-execd`）**：完全移除 Node.js、`shuvix-headless.tar.gz` 与 Loopback HTTP 代理。仅当智能体调用 `bash`/`read`/`write`/`edit`/`move`/`delete`/`ls`/`grep`/`glob` 时，按需懒启动轻量 Alpine Wasm Linux（192–256 MiB），挂载 1.88 MiB 静态 Rust 二进制 `/runtime/shuvix-execd`（`aarch64-unknown-linux-musl`）并经 SEP v1 `@shuvix/exec-client` 执行工具调用。
- **安全策略与自动脱敏**：与桌面共用 `@shuvix/agent-runtime` 的 `createSecurityContext`、内置策略、`SessionRedaction`、表单/composer 处理及工具参数还原，不维护 iOS 副本。iOS 只注入宿主事实、ACL 持久化与 Keychain 中的 32 字节主密钥；HMAC/AES-GCM 使用共享纯 JS 实现。工具执行顺序为占位符还原 → invocation 门 → path/command 门 → execd，Unkernel 命令按独立隔离环境上报 `sandboxed: true`。
- **共享交互工具**：`ask` 与 `update_plan` 直接装配 agent-runtime 的 `createAskTool` / `createTaskListTool`。询问经 durable pending-input 投影挂起与恢复，secret 表单走同一条 Redaction 链；任务列表从当前 `DurableSession` 的已提交条目经共享 `readTaskList` 折叠，不在 iOS 另存状态。

## 构建与运行

```bash
# 1. 编译并同步 linux-arm64 shuvix-execd 到 apps/ios/public/runtime/shuvix-execd
npm run build:execd

# 2. 类型检查
npm run typecheck:ios

# 3. 构建并同步到 Xcode 工程（一条命令，避免运行旧的 Web 资源）
npm run build:ios

# 4. 打开 Xcode
npm run open:ios
```
