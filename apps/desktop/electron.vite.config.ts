import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { build as esbuild } from 'esbuild'

const chatProtocol = resolve(__dirname, '../../packages/chat-protocol/src')
const chatUi = resolve(__dirname, '../../packages/chat-ui/src/index.ts')
const agentRuntime = resolve(__dirname, '../../packages/agent-runtime/src/index.ts')
// 视图同步的契约（浏览器安全：只引 chord 与 typebox）—— 渲染端的 chat-ui syncClient 只取这一个子路径，
// 不经包入口（入口会把 pi-* 整个拖进来）。主进程那边必须排在裸包别名之前（Vite 按前缀匹配）
const viewContracts = resolve(__dirname, '../../packages/agent-runtime/src/sync/viewContracts.ts')
// Guest 运行环境（Unkernel）专用轻量入口（零 web-tree-sitter / diff / yaml）
const agentRuntimeGuest = resolve(__dirname, '../../packages/agent-runtime/src/guestEntry.ts')

/**
 * 将运行在 Unkernel Guest Linux 内的 `guestRuntimeWorker.ts` 单独打成零外部依赖的单文件
 * `out/main/guestRuntimeWorker.js`（避免与主进程共享 Rollup chunk 而带入 diff / yaml / web-tree-sitter）。
 * dev 与 build 模式均在 `writeBundle` 自动产出。
 */
function bundleGuestRuntimeWorker(): Plugin {
  return {
    name: 'shuvix-bundle-guest-runtime-worker',
    async writeBundle() {
      await esbuild({
        entryPoints: [resolve(__dirname, 'src/main/services/runtimeEnv/guestRuntimeWorker.ts')],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node24',
        minify: true,
        outfile: resolve(__dirname, 'out/main/guestRuntimeWorker.js'),
        alias: {
          '@shuvix/agent-runtime/guest': agentRuntimeGuest,
          '@shuvix/chat-protocol': chatProtocol
        },
        external: ['bufferutil', 'utf-8-validate']
      })
    }
  }
}
// 目录别名（非 index.ts 文件）：让裸包与子路径（/settings/*、/themes.css）都能解析
const appShell = resolve(__dirname, '../../packages/app-shell/src')
const atomicEditorSrc = resolve(__dirname, '../../packages/atomic-editor/src')
// 子路径别名须在裸包别名之前——Vite 前缀匹配，否则 '@shuvix/atomic-editor' 会吞掉 '/code-languages'
const atomicEditorAlias = {
  '@shuvix/atomic-editor/code-languages': resolve(atomicEditorSrc, 'code-languages.ts'),
  '@shuvix/atomic-editor/styles.css': resolve(atomicEditorSrc, 'styles/inline-preview.css'),
  '@shuvix/atomic-editor': resolve(atomicEditorSrc, 'index.ts')
}

export default defineConfig({
  main: {
    plugins: [bundleGuestRuntimeWorker()],
    resolve: {
      alias: {
        '@shuvix/chat-protocol': chatProtocol,
        '@shuvix/agent-runtime/sync/viewContracts': viewContracts,
        '@shuvix/agent-runtime/guest': agentRuntimeGuest,
        '@shuvix/agent-runtime': agentRuntime,
        // 组件页面的主题令牌（services/widget/widgetTheme.ts）：只放行这一个文件的原文，不让主进程引到 app-shell 的界面代码
        '@shuvix/app-shell/themes.css?raw': resolve(appShell, 'themes.css') + '?raw'
      }
    },
    build: {
      // pi-ai / pi-durable / chord 1.0 是纯 ESM（exports 无 require 条件），
      // 必须内联打包，否则 Electron CJS require 会报 ERR_PACKAGE_PATH_NOT_EXPORTED。
      // 三者因此都记为 devDependencies（裁决 Q19；pi-ai 于 P4-08b 跟进）：生产依赖会被 electron-builder
      // 连同依赖树抄进 asar —— chord 依赖的 esbuild（带原生二进制，只给 chord/bundler 用）、pi-ai 依赖的
      // openai / @anthropic-ai/sdk / @google/genai / @aws-sdk 等 SDK（已内联进 out/main）运行时都用不到。
      // @shuvix/agent-runtime 经别名解析为源码内联，无需在此列出。
      externalizeDeps: {
        exclude: [
          '@earendil-works/pi-ai',
          '@earendil-works/pi-durable',
          '@earendil-works/pi-codemode',
          '@earendil-works/pi-schema',
          '@earendil-works/chord',
          '@marcbachmann/cel-js',
          // 知识库（OKF）依赖：okf-minisearch 纯 ESM 必须内联；core-okf 是 agent-runtime 的依赖
          // （工作区 devDependency 的依赖不会被 electron-builder 收进 asar），同样内联
          '@equationalapplications/core-okf',
          'okf-minisearch',
          // 上下文 BPE token 计数（仅按需导入 encoding/o200k_base，agent-runtime 依赖，内联进 out/main）
          'gpt-tokenizer',
          // 组件宿主（widgetHost 入口）的 QuickJS：singlefile 变体把 wasm 内联在 JS 里，整个打进 out/main/widgetHost.js，
          // 运行时不用再找 .wasm 文件（同样记为 devDependencies，不进 asar）
          'quickjs-emscripten-core',
          '@jitl/quickjs-singlefile-cjs-release-sync',
          '@jitl/quickjs-ffi-types'
        ]
      },
      rollupOptions: {
        output: {
          // 主入口第一行 JS 的时刻：rollup 会把所有外部依赖的 require 提升到 bundle 最前，
          // intro 排在它们之前 —— 启动诊断据此把「require 外部依赖」那段也计进时间线
          // （读取方：src/main/utils/stallWatchdog/launchTiming.ts）
          intro: (chunk) =>
            chunk.isEntry && chunk.name === 'index'
              ? 'globalThis.__SHUVIX_MAIN_T0__ = performance.now();'
              : ''
        },
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          sqlWorker: resolve(__dirname, 'src/main/services/pglite/sqlWorker.ts'),
          // 主线程卡顿看门狗的 worker（由 utils/stallWatchdog/watchdog.ts 启动）
          stallWatchdogWorker: resolve(__dirname, 'src/main/utils/stallWatchdog/worker.ts'),
          // CLI 入口：通过 ELECTRON_RUN_AS_NODE=1 在 Electron 内以 node 模式运行；
          // 产物 out/main/cli.js，由 resources/cli/shuvix-cli{,.cmd} shim 触发
          cli: resolve(__dirname, 'src/cli/index.ts'),
          // 组件宿主：所有 SQLite 组件的 QuickJS 沙箱与数据库连接所在的子进程（services/widget/api/widgetRuntime.ts 拉起）
          widgetHost: resolve(__dirname, 'src/main/services/widget/api/widgetHost.ts'),
          // 持久化代码模式（pi-durable/codemode）的 QuickJS worker 线程入口
          codemodeWorker: resolve(__dirname, 'src/main/services/codemode/worker.ts'),
          // 实验性 Unkernel 运行环境宿主子进程（ELECTRON_RUN_AS_NODE=1）
          unkernelHost: resolve(__dirname, 'src/main/services/runtimeEnv/unkernelHost.ts')
        }
      }
    }
  },
  preload: {
    resolve: {
      alias: {
        '@shuvix/chat-protocol': chatProtocol
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shuvix/chat-protocol': chatProtocol,
        '@shuvix/agent-runtime/sync/viewContracts': viewContracts,
        '@shuvix/chat-ui': chatUi,
        '@shuvix/app-shell': appShell,
        ...atomicEditorAlias
      }
    },
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        // 两个页面：桌面窗口（index.html，要 preload）与浏览器里的 web 客户端（web.html，server mode phase C ——
        // 主进程的网络服务把 out/renderer/web.html 与它的资源给局域网里的浏览器）。资源路径是相对的（base './'），
        // 经 http 从 `/` 取同样解析得对
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          web: resolve(__dirname, 'src/renderer/web.html')
        }
      }
    },
    server: {
      host: '127.0.0.1'
    }
  }
})
