# `@shuvix/ios`

ShuviX 的 iOS 本地运行时极薄壳（**方案 A：前后端 0 重复代码**）。

## 架构

- **后端（0 重复）**：[headless/build.mjs](./headless/build.mjs) 通过 4 个极薄编译期 shim（`electron`、`better-sqlite3 → node:sqlite`、`node-pty`、`@vscode/ripgrep`）直接将 `apps/desktop/src/main/index.ts` 编译为纯 Node Headless 单文件，随 `alpine.erofs` 与桌面端 `out/renderer`（`web.html`）一起打包进 App。
- **沙盒与联网**：App 启动后在 `unkernel/web` 中拉起 Alpine Linux，首次运行通过原生 Swift `ShuviXNetPlugin`（`NWConnection` + DNS）安装 `nodejs` 到 IndexedDB 持久盘，之后拉起 `node --jitless /data/app/main/index.cjs --headless --port 7766`。
- **前端（0 重复）**：原生 Swift `ShuviXLoopbackPlugin` 在本机 `127.0.0.1` 随机端口监听并经 `AF_VSOCK`（`vm.connect(7766)`）转发到 Guest，全屏 `<iframe>` 直接加载桌面端原版 `web.html`（自动进入 `MobileShell`）。

## 常用命令（仓库根目录执行）

```bash
npm run build           # 先构建桌面端（生成 out/renderer/web.html）
npm run sync:ios        # 编译 headless bundle + 打包前端 + cap sync ios
npm run open:ios        # 用 Xcode 打开工程
```
