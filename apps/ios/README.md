# ShuviX iOS（端侧原生编排 + 零 Node.js Unkernel 执行沙箱）

## 架构概览

- **编排层（WKWebView / Nitro JIT）**：直接在端侧原生 JS 引擎内运行 `@shuvix/agent-runtime`（`SessionHost` / `DurableSession`）+ 与桌面同源的官方 `SqliteStorage`（每会话 `Documents/shuvix/sessions/<id>.sqlite`，由 `ShuviXSqlitePlugin` + 随包编译的 SQLite 3.53.4 驱动，不依赖系统 SQLite 版本）+ `ShuviXStreamHttpPlugin`（Swift `URLSession` SSE 流式请求）+ `ShuviXFsPlugin`（App Sandbox `Documents/shuvix/`）。冷启动 < 1 秒，纯对话无需启动 Linux 内核。Vite 浏览器预览才回退 IndexedDB，不迁移也不双写旧数据。中央设置、项目与会话目录已与桌面共用 `@shuvix/app-storage`：native 分别使用 `SettingsDao`/`SettingsStore`、`ProjectDao`/`ProjectService`、`SessionCatalogDao`/`SessionCatalogService` 写入唯一中央库 `shuvix.db`（预览分别使用独立的 `ios-settings.json`、`ios-projects.json`、`ios-sessions.json`）。新库由桌面冻结 v1–v44 生成的共享 schema 基线建表并写入 `user_version=44`，后续共享迁移从 v45 开始；`shuvix.db.sessions` 是会话行的唯一持久真源，`ios-state.json.sessions` 不读取、不迁移、不回写。提供商/模型/凭据同样归共享 `@shuvix/app-storage` ProviderService：native 写同一 `shuvix.db` v44 表并用独立 iOS Keychain 主密钥加密 API key/OAuth（无明文/JSON 回退），预览使用独立 `ios-providers.json` 与测试 codec；旧 `ios-state.json` 的 providers/models/oauthRecords 首次导入与内部 marker 同事务，仅在 marker 为 `done` 且凭据快照可读确认后，才从最新状态仅剥三键；Keychain 根不可用或行密文损坏时保留旧载体并阻断清理，恢复后重试清理，之后只读 SQL/JSON 不重导、不回退。`ios-state.json` 仅保留 ACL、未读与删除中的最小 pending 辅助元数据。iOS 1A 仍不提供桌面独有的配置分享/MCP 导入、TTS 后端与分类模型选择（`provider.listClassifierModels` 恒为空），OAuth 登录流程编排归后续 1B。整页重载先回收旧原生连接并回滚未完成事务；公开设置/项目/会话读取、宿主服务与事件订阅者只读已提交快照，失败或回滚不会把待定值暴露给公开读取。中央库与会话库均默认启用外键，与桌面级联语义一致。
- **工具执行沙箱（Unkernel Alpine + `shuvix-execd`）**：完全移除 Node.js、`shuvix-headless.tar.gz` 与 Loopback HTTP 代理。仅当智能体调用 `bash`/`read`/`write`/`edit`/`move`/`delete`/`ls`/`grep`/`glob` 时，按需懒启动轻量 Alpine Wasm Linux（192–256 MiB），挂载 1.88 MiB 静态 Rust 二进制 `/runtime/shuvix-execd`（`aarch64-unknown-linux-musl`）并经 SEP v1 `@shuvix/exec-client` 执行工具调用。
- **安全策略与自动脱敏**：与桌面共用 `@shuvix/agent-runtime` 的 `createSecurityContext`、内置策略、`SessionRedaction`、表单/composer 处理及工具参数还原，不维护 iOS 副本。iOS 只注入宿主事实、ACL 持久化与 Keychain 中的 32 字节主密钥；HMAC/AES-GCM 使用共享纯 JS 实现。工具执行顺序为占位符还原 → invocation 门 → path/command 门 → execd，Unkernel 命令按独立隔离环境上报 `sandboxed: true`。
- **共享交互工具**：`ask` 与 `update_plan` 直接装配 agent-runtime 的 `createAskTool` / `createTaskListTool`。询问经 durable pending-input 投影挂起与恢复，secret 表单走同一条 Redaction 链；任务列表从当前 `DurableSession` 的已提交条目经共享 `readTaskList` 折叠，不在 iOS 另存状态。
- **本地后台执行与任务通知（自用尽力模式，iOS 27+）**：宿主控制器 `iosBackground.ts` 在有 `'busy'` 会话运行时开启原生 `ShuviXBackgroundPlugin`（`ShuviXBackgroundPlugin.swift`）：静音音频会话（`.playback` + `.mixWithOthers`，音频会话操作在独立串行队列）稳住主进程，滚动 `callAsyncJavaScript` Promise 桥配合隐藏页反节流私有偏好让 WKWebView 里的 `agent-runtime` 与 SSE 持续运行；全部空闲宽限 5 秒后释放。WebContent 被系统回收时原生捕获 `webViewWebContentProcessDidTerminate` 自动 `webView.reload()`（全局 5 分钟 4 次熔断），重载后按原生熔断门控（每会话 5 分钟 3 次）对 `interrupted` 会话自动 `continue`（正常冷启动不自动 resume）。通知直接复用共享 `createNotificationCenter`（ask/done/failed、前台抑制、开关键 `notification.ask/done/failed`），原生用 `UNUserNotificationCenter` 投递/同 key 覆盖/撤回，点击经 `notification:open-session` 与 `consumePendingOpenSession` 复用 `useNotificationBridge` 跳回会话；提交运行前经 `signalsReady` 等待投影生命周期监听就绪（PIN-09）。局限：iOS 强制杀后台/多任务划掉 App 仍会终止任务，重负载抢占时可能被提前冻结；设置项 `ios.backgroundKeepAlive='false'` 可关后台保活。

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
