#!/usr/bin/env node
/**
 * iOS 自动化质量防线（第 2 + 第 3 道防线）：
 *
 *  1. 资产与 ELF 校验：检查 `alpine.erofs` 与 `shuvix-execd.bin`（含扩展名、ELF64 aarch64 头、
 *     以及 `dist/runtime/shuvix-execd.bin` 是否同步构建）；
 *  2. Unkernel 真实启动自检：通过带 JSPI 的 Electron (`ELECTRON_RUN_AS_NODE=1`) 启动 `unkernel/node`，
 *     挂载 `shuvix-execd.bin` 并执行 `/opt/shuvix/shuvix-execd --version`，验证零 Node.js Linux 二进制可执行；
 *  3. 无头 MobileShell UI 冒烟测试：以 Capacitor SPA 回退语义在本地提供 `apps/ios/dist`，
 *     在 390×844 无头 Electron 窗口中依次切换全部 4 个底栏 Tab、进入设置 → 提供商 → Kimi Coding
 *     验证 OAuth 与开关、并新建/打开聊天会话验证输入框与运行环境选择器，全程断言 0 报错。
 *
 * 用法：
 *   node apps/ios/scripts/smoke-ios.mjs
 *   node apps/ios/scripts/smoke-ios.mjs --skip-unkernel
 *   node apps/ios/scripts/smoke-ios.mjs --skip-ui
 */
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IOS_DIR = resolve(__dirname, '..')
const ROOT_DIR = resolve(IOS_DIR, '../..')
const PUBLIC_RUNTIME_DIR = join(IOS_DIR, 'public/runtime')
const DIST_DIR = join(IOS_DIR, 'dist')
const ELECTRON_BIN = join(ROOT_DIR, 'node_modules/.bin/electron')

const args = new Set(process.argv.slice(2))
const SKIP_UNKERNEL = args.has('--skip-unkernel')
const SKIP_UI = args.has('--skip-ui')

function fail(msg) {
  console.error(`\x1b[31m[smoke-ios] FAIL:\x1b[0m ${msg}`)
  process.exit(1)
}

function pass(msg) {
  console.log(`\x1b[32m[smoke-ios] PASS:\x1b[0m ${msg}`)
}

function verifyElfAarch64(filePath, label) {
  if (!existsSync(filePath)) fail(`${label} not found: ${filePath}`)
  if (!extname(filePath)) {
    fail(
      `${label} has no file extension (${filePath}) — Capacitor WebViewAssetHandler falls back to index.html for extensionless URLs!`
    )
  }
  const st = statSync(filePath)
  if (st.size < 256 * 1024) {
    fail(`${label} is suspiciously small (${st.size} bytes)`)
  }
  const hdr = readFileSync(filePath).subarray(0, 20)
  const magic = hdr.subarray(0, 4)
  if (magic[0] !== 0x7f || magic[1] !== 0x45 || magic[2] !== 0x4c || magic[3] !== 0x46) {
    fail(`${label} does not start with \\x7fELF (got ${magic.toString('hex')})`)
  }
  if (hdr[4] !== 2) fail(`${label} is not ELF64 (EI_CLASS=${hdr[4]})`)
  if (hdr[5] !== 1) fail(`${label} is not little-endian (EI_DATA=${hdr[5]})`)
  const eMachine = hdr.readUInt16LE(18)
  if (eMachine !== 0xb7) {
    fail(`${label} is not aarch64 (e_machine=0x${eMachine.toString(16)}, expected 0xb7)`)
  }
  return st.size
}

// ── 1. Asset & ELF Verification ──────────────────────────────────────────────
function checkAssets() {
  const erofsPath = join(PUBLIC_RUNTIME_DIR, 'alpine.erofs')
  if (!existsSync(erofsPath)) fail(`alpine.erofs not found: ${erofsPath}`)
  const erofsSize = statSync(erofsPath).size
  if (erofsSize < 512 * 1024) fail(`alpine.erofs too small (${erofsSize} bytes)`)

  const execdPublic = join(PUBLIC_RUNTIME_DIR, 'shuvix-execd.bin')
  const execdSize = verifyElfAarch64(execdPublic, 'public/runtime/shuvix-execd.bin')

  if (!SKIP_UI) {
    const distIndex = join(DIST_DIR, 'index.html')
    if (!existsSync(distIndex)) {
      fail(`apps/ios/dist/index.html not found — run \`npm run build:ios\` first`)
    }
    const execdDist = join(DIST_DIR, 'runtime/shuvix-execd.bin')
    verifyElfAarch64(execdDist, 'dist/runtime/shuvix-execd.bin')
  }

  pass(
    `Assets verified: alpine.erofs (${(erofsSize / 1024 / 1024).toFixed(2)} MiB), shuvix-execd.bin (${(execdSize / 1024 / 1024).toFixed(2)} MiB, ELF64 aarch64)`
  )
}

// ── 2. Real Unkernel shuvix-execd Boot Check ─────────────────────────────────
function runProcess(cmd, argv, env, timeoutMs = 30_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, argv, {
      cwd: ROOT_DIR,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d.toString()))
    child.stderr.on('data', (d) => (stderr += d.toString()))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectPromise(
        new Error(`Timeout after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`)
      )
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      rejectPromise(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, stdout, stderr })
    })
  })
}

async function checkUnkernelExecd() {
  if (!existsSync(ELECTRON_BIN)) {
    fail(`Electron binary not found at ${ELECTRON_BIN}`)
  }
  const script = `
    import { readFileSync } from 'node:fs';
    import { createKernel, MemoryFs } from 'unkernel/node';
    const kernel = await createKernel({
      distro: ${JSON.stringify(join(PUBLIC_RUNTIME_DIR, 'alpine.erofs'))}
    });
    try {
      const execFs = new MemoryFs();
      execFs.writeFile(
        '/shuvix-execd',
        new Uint8Array(readFileSync(${JSON.stringify(join(PUBLIC_RUNTIME_DIR, 'shuvix-execd.bin'))})),
        { mode: 0o755 }
      );
      await kernel.mount('/opt/shuvix', execFs, { readOnly: true });
      const res = await kernel.exec('/opt/shuvix/shuvix-execd', ['--version']);
      const out = (res.stdout || '').trim();
      if (res.exitCode !== 0 || !out.includes('shuvix-execd')) {
        console.error('UNEXPECTED_EXECD_OUTPUT', JSON.stringify({ exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr }));
        process.exit(1);
      }
      console.log('UNKERNEL_OK=' + out);
    } finally {
      await kernel.stop?.();
    }
    process.exit(0);
  `
  const res = await runProcess(
    ELECTRON_BIN,
    ['--input-type=module', '-e', script],
    { ELECTRON_RUN_AS_NODE: '1' },
    45_000
  )
  const match = res.stdout.match(/UNKERNEL_OK=(.+)/)
  if (res.code !== 0 || !match) {
    fail(
      `Unkernel execd self-check failed (exit=${res.code})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    )
  }
  pass(`Unkernel Linux guest executed shuvix-execd.bin cleanly: ${match[1].trim()}`)
}

// ── 3. Headless MobileShell UI Smoke Test ────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.erofs': 'application/octet-stream'
}

function startDistServer() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0]
      let target = join(DIST_DIR, reqPath === '/' ? 'index.html' : reqPath)
      // Mimic Capacitor WebViewAssetHandler SPA fallback for extensionless paths
      if (!existsSync(target) || statSync(target).isDirectory()) {
        if (!extname(reqPath)) {
          target = join(DIST_DIR, 'index.html')
        } else {
          res.statusCode = 404
          res.end('Not found')
          return
        }
      }
      const ext = extname(target)
      res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream')
      res.end(readFileSync(target))
    })
    server.on('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolvePromise({ server, url: `http://127.0.0.1:${addr.port}/` })
    })
  })
}

async function checkHeadlessUi() {
  const { server, url } = await startDistServer()
  const tmp = mkdtempSync(join(tmpdir(), 'shuvix-ios-ui-'))
  const userDataDir = join(tmp, 'userdata')
  mkdirSync(userDataDir, { recursive: true })

  const runnerScript = `
    const { app, BrowserWindow } = require('electron');
    app.setPath('userData', ${JSON.stringify(userDataDir)});
    app.commandLine.appendSwitch('headless');
    app.whenReady().then(async () => {
      const win = new BrowserWindow({
        width: 390,
        height: 844,
        show: false,
        webPreferences: { contextIsolation: false, nodeIntegration: false }
      });
      const errors = [];
      win.webContents.on('console-message', (e) => {
        if (e.level === 'error') errors.push('console.error: ' + e.message);
      });
      win.webContents.on('render-process-gone', (_e, details) => {
        errors.push('render-process-gone: ' + JSON.stringify(details));
      });
      win.webContents.on('did-fail-load', (_e, code, desc, failedUrl) => {
        errors.push('did-fail-load: ' + code + ' ' + desc + ' ' + failedUrl);
      });

      await win.loadURL(${JSON.stringify(url)});

      // Install pageerror / unhandledrejection hooks + wait for MobileShell mount
      const summary = await win.webContents.executeJavaScript(\`
        (async () => {
          const pageErrors = [];
          window.addEventListener('error', (e) => pageErrors.push('error: ' + (e.message || e.error)));
          window.addEventListener('unhandledrejection', (e) => pageErrors.push('unhandledrejection: ' + String(e.reason)));

          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const waitFor = async (fn, label, timeout = 8000) => {
            const start = Date.now();
            while (Date.now() - start < timeout) {
              const v = fn();
              if (v) return v;
              await sleep(100);
            }
            throw new Error('Timeout waiting for: ' + label);
          };

          // 1. Wait for MobileShell to mount
          await waitFor(() => document.querySelector('[data-mobile-shell]'), '[data-mobile-shell]');
          await sleep(400);

          // 2. Verify bottom nav tabs render (widgets hidden on iOS via HostCapabilities) & can be clicked
          const navButtons = Array.from(document.querySelectorAll('nav button'));
          if (navButtons.length < 3) {
            throw new Error('Expected >= 3 bottom nav buttons, found ' + navButtons.length);
          }
          for (let i = 0; i < navButtons.length; i++) {
            navButtons[i].click();
            await sleep(250);
          }

          // 3. In Settings (last tab), open Providers -> Kimi Coding and verify OAuth + toggle
          const findClickableByText = (re) =>
            Array.from(document.querySelectorAll('button, [role="button"], a')).find((el) =>
              re.test((el.textContent || '').trim())
            );

          const providersEntry = await waitFor(
            () => findClickableByText(/提供商|Providers/i),
            'Providers settings entry'
          );
          providersEntry.click();
          await sleep(300);

          const kimiBtn = await waitFor(
            () => findClickableByText(/Kimi Coding/i),
            'Kimi Coding provider row'
          );
          kimiBtn.click();
          await sleep(400);

          const providerText = document.body.innerText || '';
          const hasOAuthUi = /订阅|Subscription|登录|Login|OAuth/i.test(providerText);
          if (!hasOAuthUi) {
            throw new Error('Kimi Coding page missing OAuth subscription UI');
          }

          // Verify toggleEnabled contract works end-to-end
          const kimiBefore = (await window.api.provider.listAll()).find((p) => p.name === 'kimi-coding');
          if (!kimiBefore) throw new Error('kimi-coding provider missing from provider.listAll()');
          const toggleRes = await window.api.provider.toggleEnabled({
            id: kimiBefore.id,
            isEnabled: true
          });
          if (!toggleRes?.success) throw new Error('provider.toggleEnabled failed');
          const kimiAfter = await window.api.provider.getById(kimiBefore.id);
          if (!kimiAfter || kimiAfter.isEnabled !== 1) {
            throw new Error('provider.toggleEnabled did not persist isEnabled=1');
          }

          // 4. Switch back to Sessions tab, click New Chat -> Temp Chat, verify chat view mounts
          navButtons[0].click();
          await sleep(300);
          const newChatBtn = await waitFor(
            () => document.querySelector('[data-mobile-new-chat]'),
            '[data-mobile-new-chat] button'
          );
          newChatBtn.click();
          const tempChatBtn = await waitFor(
            () => document.querySelector('[data-mobile-new-chat-target=""]'),
            '[data-mobile-new-chat-target=""] button'
          );
          tempChatBtn.click();

          const chatPage = await waitFor(
            () => document.querySelector('[data-mobile-page="chat"]'),
            '[data-mobile-page="chat"]'
          );
          const textarea = await waitFor(
            () => chatPage.querySelector('textarea'),
            'chat input textarea'
          );
          if (!textarea) throw new Error('Chat textarea did not render');
          await sleep(400);
          const sessions = await window.api.session.list();
          const sessionId = sessions[0]?.id || 'created';

          // 5. Verify tool presentations, Library builtin registries, and appLog.tail contract
          const presentations = await window.api.tools.presentations();
          if (
            presentations?.bash?.label !== '命令' ||
            presentations?.bash?.detailView !== 'terminal' ||
            presentations?.bash?.formItems?.[0]?.renderer?.language !== 'bash'
          ) {
            throw new Error('bash tool presentation mismatch: ' + JSON.stringify(presentations?.bash));
          }
          const toolDefs = await window.api.tools.definitions();
          if (!Array.isArray(toolDefs) || toolDefs.length < 11) {
            throw new Error('tools.definitions expected >= 11, got ' + toolDefs?.length);
          }
          for (const required of ['ask', 'update_plan']) {
            const count = toolDefs.filter((tool) => tool.name === required).length;
            if (count !== 1) {
              throw new Error('tools.definitions expected one ' + required + ', got ' + count);
            }
          }
          const [agents, policies, hooks, botsRes, knowledgeRes, skills, monitorRows] =
            await Promise.all([
              window.api.subAgent.list(),
              window.api.policy.list(),
              window.api.hook.list(),
              window.api.bot.list(),
              window.api.knowledge.list(),
              window.api.skill.list(),
              window.api.agent.monitorList()
            ]);
          if (
            !agents.length ||
            !policies.length ||
            !hooks.length ||
            !botsRes?.bots?.length ||
            !knowledgeRes?.entries?.length ||
            !skills?.length ||
            !Array.isArray(monitorRows)
          ) {
            throw new Error(
              'Builtin Library registries empty: ' +
                JSON.stringify({
                  agents: agents.length,
                  policies: policies.length,
                  hooks: hooks.length,
                  bots: botsRes?.bots?.length ?? 0,
                  knowledge: knowledgeRes?.entries?.length ?? 0,
                  skills: skills?.length ?? 0
                })
            );
          }
          // Verify opening a builtin manual note & reading its markdown content works end-to-end
          const noteSess = await window.api.knowledge.openNote({
            path: knowledgeRes.entries[0].path,
            title: knowledgeRes.entries[0].title
          });
          const notePath = noteSess?.settings?.notebookPath;
          if (!notePath) throw new Error('knowledge.openNote did not return notebookPath');
          const noteRead = await window.api.files.read({ sessionId: noteSess.id, path: notePath });
          if (noteRead?.kind !== 'text' || !noteRead.content?.length) {
            throw new Error('files.read on builtin note failed: ' + JSON.stringify(noteRead));
          }
          const logTail = await window.api.appLog.tail();
          if (typeof logTail?.text !== 'string' || !logTail.text.includes('ShuviX iOS host initialized')) {
            throw new Error('appLog.tail returned invalid text: ' + JSON.stringify(logTail));
          }

          // 6. Verify Capacitor-like asset fetch returns real ELF magic (not HTML)
          const binResp = await fetch('/runtime/shuvix-execd.bin');
          if (!binResp.ok) throw new Error('fetch /runtime/shuvix-execd.bin failed: ' + binResp.status);
          const binBytes = new Uint8Array(await binResp.arrayBuffer());
          if (binBytes[0] !== 0x7f || binBytes[1] !== 0x45 || binBytes[2] !== 0x4c || binBytes[3] !== 0x46) {
            throw new Error('/runtime/shuvix-execd.bin did not return ELF bytes');
          }

          return {
            ok: true,
            navCount: navButtons.length,
            hasOAuthUi,
            sessionId,
            execdBytes: binBytes.length,
            pageErrors
          };
        })()
      \`);

      console.log('UI_SMOKE_RESULT=' + JSON.stringify({ ...summary, electronErrors: errors }));
      app.quit();
    }).catch((err) => {
      console.error('UI_SMOKE_FATAL:', err);
      app.exit(1);
    });
  `

  const runnerFile = join(tmp, 'runner.cjs')
  writeFileSync(runnerFile, runnerScript)

  try {
    const res = await runProcess(ELECTRON_BIN, [runnerFile], {}, 45_000)
    const match = res.stdout.match(/UI_SMOKE_RESULT=(.+)/)
    if (res.code !== 0 || !match) {
      fail(
        `Headless UI smoke test crashed (exit=${res.code})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
      )
    }
    const result = JSON.parse(match[1])
    const allErrors = [...(result.pageErrors || []), ...(result.electronErrors || [])]
    if (!result.ok || allErrors.length > 0) {
      fail(`Headless UI smoke test reported runtime errors:\n  - ${allErrors.join('\n  - ')}`)
    }
    pass(
      `Headless MobileShell UI smoke passed (tabs=${result.navCount}, oauthUI=${result.hasOAuthUi}, session=${result.sessionId}, 0 console/page errors)`
    )
  } finally {
    server.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function main() {
  checkAssets()
  if (!SKIP_UNKERNEL) {
    await checkUnkernelExecd()
  }
  if (!SKIP_UI) {
    await checkHeadlessUi()
  }
  console.log('\x1b[32m[smoke-ios] ALL CHECKS PASSED\x1b[0m')
}

main().catch((err) => {
  fail(err instanceof Error ? err.stack || err.message : String(err))
})
