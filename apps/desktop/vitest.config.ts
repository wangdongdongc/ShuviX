import { resolve as resolvePath } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      // iOS 入口 DOM 单测与 apps/ios/vite.config.ts 一样指向桌面渲染层。
      '@renderer': resolvePath(__dirname, 'src/renderer/src'),
      // 共享包按**路径**解析，与 electron.vite.config.ts 的 main 配置一致。
      // 不这么做时 Node 会沿 node_modules 往上找到工作区符号链接 —— 在 git worktree 里
      // 那条链接指向主检出，于是测试跑的是另一个检出的包源码（本地改动全看不见）。
      '@shuvix/chat-protocol': resolvePath(__dirname, '../../packages/chat-protocol/src'),
      // 内置 agent / 安全策略 md 的**构建期内联**变体（只给单测用；主进程读随包目录）。
      // 必须排在下面那条之前：Vite 的字符串别名按顺序做前缀匹配，短的会先吃掉长的
      '@shuvix/agent-runtime/builtinAgents/inlineSources': resolvePath(
        __dirname,
        '../../packages/agent-runtime/src/subagent/builtinAgents/inlineSources.ts'
      ),
      '@shuvix/agent-runtime/security/builtinPolicies/inlineSources': resolvePath(
        __dirname,
        '../../packages/agent-runtime/src/security/builtinPolicies/inlineSources.ts'
      ),
      // 工具单测辅助（假 durable api 调一次工具）—— 只给单测用，产品代码不得 import；
      // 同样得排在下面那条前缀别名之前
      '@shuvix/agent-runtime/tools/testing/invokeTool': resolvePath(
        __dirname,
        '../../packages/agent-runtime/src/tools/testing/invokeTool.ts'
      ),
      // 扩展的 browserOps 引这个自带子路径（扩展自己的构建也只给它开了这一条别名）；
      // 同样得排在下面那条前缀别名之前
      '@shuvix/agent-runtime/browser/extractPage': resolvePath(
        __dirname,
        '../../packages/agent-runtime/src/browser/extractPage.ts'
      ),
      // 视图同步的契约（浏览器安全，chat-ui 的 syncClient 引它）；同样得排在下面那条前缀别名之前
      '@shuvix/agent-runtime/sync/viewContracts': resolvePath(
        __dirname,
        '../../packages/agent-runtime/src/sync/viewContracts.ts'
      ),
      '@shuvix/agent-runtime': resolvePath(__dirname, '../../packages/agent-runtime/src/index.ts'),
      '@shuvix/app-storage': resolvePath(__dirname, '../../packages/app-storage/src/index.ts'),
      '@shuvix/exec-client': resolvePath(__dirname, '../../packages/exec-client/src/index.ts'),
      // 渲染层的 DOM 单测会引到 app-shell（设置页的 SettingsPrimitives 等）
      '@shuvix/app-shell': resolvePath(__dirname, '../../packages/app-shell/src'),
      // Electron 提供 node:original-fs（未被 ASAR 补丁的原始 fs），
      // 在 Vitest 的 Node.js 环境中不存在，映射到标准 node:fs
      'node:original-fs': 'node:fs'
    }
  },
  // packages/** 下的 jsdom 用例：Vite 按 /@fs/ URL 取模，仓库根在 vitest root 之外会被
  // fs 守卫挡掉（node 环境不走这条路径，所以只有 jsdom 会炸）
  server: { fs: { allow: [resolvePath(__dirname, '../..')] } },
  test: {
    // Node 22+ 自带的 Web Storage 会抢占 happy-dom 的全局对象且没有完整 Storage 方法。
    // 在 worker 启动时禁用内置实现，让 happy-dom 提供测试所用的 localStorage。
    pool: 'forks',
    execArgv: ['--no-experimental-webstorage'],
    // 测试 main 进程、CLI 及 Node.js 共享代码；外加共享包 chat-protocol / agent-runtime / chat-ui
    // 的单测，以及 Chrome 扩展里的纯逻辑单测（扩展不自配 vitest —— 桥的两端对照要能一条命令
    // 一起跑，分成两套 runner 只会让其中一端悄悄烂掉）
    include: [
      'src/main/**/*.test.ts',
      'src/cli/**/*.test.ts',
      // preload 里抽出来的纯工厂（如视图同步的 `createSyncBridge`，拿假的 ipcRenderer 测）
      'src/preload/**/*.test.ts',
      // 共享层（preload / 渲染层 / 主进程都引的纯模块：通道表、网络线协议 …）
      'src/shared/**/*.test.ts',
      // 渲染层只收**纯逻辑**的单测（node 环境、没有 DOM）：协作编辑的文档运算与 CM6 状态层
      'src/renderer/**/*.test.ts',
      '../../packages/chat-protocol/src/**/*.test.ts',
      '../../packages/agent-runtime/src/**/*.test.ts',
      '../../packages/app-storage/src/**/*.test.ts',
      '../../packages/exec-client/src/**/*.test.ts',
      '../../packages/chat-ui/src/**/*.test.ts',
      '../../packages/chat-ui/src/**/*.test.tsx',
      '../../packages/app-shell/src/**/*.test.ts',
      '../../apps/extension/src/**/*.test.ts',
      '../../apps/ios/src/**/*.test.ts'
    ],
    environment: 'node',
    // vitest 缺省把 .css（连带 `?raw`）换成空串：组件页面的主题（services/widget/widgetTheme.ts）以 `?raw` 读
    // app-shell 的 themes.css，单测要读到真内容，主题名才认得出（构建时 electron-vite 本来就读真文件）
    css: { include: [/themes\.css/] }
  }
})
