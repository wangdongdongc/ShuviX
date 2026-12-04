/**
 * e2e 隔离实例引导（由 harness/launch.ts spawn；不要直接运行）。
 *
 * 把 userData 重定向到一次性目录后加载正式主进程产物 —— 与用户自己的运行实例
 * （真实 HOME / userData / cli.sock）完全隔离。产物路径相对本文件：apps/desktop/out/。
 *
 * 另外把两个 **OS 级模态** 换成可脚本化的桩（见下）：`contextMenu:popup`（侧栏的行/组头
 * 动作如今都只在那份菜单里）与 `skill:pickExternalDir`（添加外部技能目录的第一步）。
 * 两者都起 OS 级嵌套 runloop，是 e2e 唯一驱动不了的东西。
 *
 * 再加一道保险：`dialog.showOpenDialog` / `showOpenDialogSync` 一律回「取消」，并把每次请求记进
 * `<userData>/e2e-native-dialogs.log`（见 NATIVE_DIALOG_LOG）—— e2e 永远不该在开发者的屏幕上弹出
 * 原生「打开文件」框（它同样起 OS 级模态，CDP 关不掉），spec 可以断这个文件是空的。
 * 这只挡得住**主进程 JS** 发起的框；页面里 `<input type=file>` 自己弹的框走 Chromium 的 C++ 路径，
 * 由产品的 agentGuards 与 spec 自己的 `interceptFileChoosers`（browserFixtures.ts）挡。
 *
 * 同理 `shell.openExternal` 换成记录器（见 EXTERNAL_OPEN_LOG）：e2e 永远不该在开发者的机器上打开
 * 系统浏览器（订阅登录会自动打开验证页 / 授权页），spec 读这个文件断言「打开了哪个地址」。
 * `shell.openPath` / `shell.showItemInFolder` 也一样（见 SHELL_OPEN_LOG）：「在文件管理器中打开 / 显示」
 * 不该在开发者的屏幕上弹出 Finder，spec 读这个文件断言主进程「打开了哪个路径」（或什么也没打开）。
 * 窗口的建出 / 显示 / 聚焦 / 关闭也记一份（见 WINDOW_LOG，只记不改）：「这扇窗从没出现在用户面前」只有主进程看得到。
 *
 * 最后，实例**不能活过 harness**（instanceGuards.cjs 记着那次把磁盘写满的事故）：stdout / stderr 管道
 * 断了、或 launcher 进程没了，就不再写控制台、直接退出；本文件追加的每个文件都有上限。
 */
const electron = require('electron')
const { app, dialog, ipcMain } = electron
const { join } = require('path')
const {
  createBoundedAppender,
  isBrokenPipe,
  launcherPidFromEnv,
  watchLauncher
} = require('./instanceGuards.cjs')
const userData = process.env.SHUVIX_VERIFY_USERDATA
if (userData) app.setPath('userData', userData)

/**
 * 后台静默模式（默认开启；传 `SHUVIX_E2E_FOREGROUND=1` 可恢复前台弹出以便肉眼调试）：
 *   1. macOS 隐藏 Dock 图标（Accessory 策略），进程启动时不激活、不跳 Dock、不抢焦点；
 *   2. `BrowserWindow.prototype.show` 改为 `showInactive()`，`focus` / `moveTop` / `app.focus` 静默忽略，
 *      窗口正常绘制（launch.ts 已带 `--disable-backgrounding-occluded-windows`）但绝不抢占 OS 焦点；
 *   3. 维护进程内的虚拟焦点窗口供 `win.isFocused()` / `BrowserWindow.getFocusedWindow()` 查询，
 *      确保依赖主进程焦点判定的逻辑（如浏览器前台判定、通知抑制）行为与前台一致。
 */
const e2eForeground = process.env.SHUVIX_E2E_FOREGROUND === '1'
if (!e2eForeground) {
  if (process.platform === 'darwin' && app.dock && typeof app.dock.hide === 'function') {
    app.dock.hide()
  }

  const { BrowserWindow } = electron
  const origShow = BrowserWindow.prototype.show
  const origShowInactive = BrowserWindow.prototype.showInactive
  const origIsFocused = BrowserWindow.prototype.isFocused
  const origGetFocusedWindow = BrowserWindow.getFocusedWindow.bind(BrowserWindow)

  /** @type {import('electron').BrowserWindow | null} */
  let virtualFocusedWindow = null

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
  function setVirtualFocus(win) {
    if (!win || win.isDestroyed()) return
    try {
      if (win.isFocusable()) virtualFocusedWindow = win
    } catch {
      /* 销毁竞态 */
    }
  }

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 同上
  function clearVirtualFocus(win) {
    if (virtualFocusedWindow === win) virtualFocusedWindow = null
  }

  app.on('browser-window-created', (_event, win) => {
    // 后台模式下：取消置顶 + 窗口级全透明 + 鼠标事件穿透，窗口完全不可见且不拦鼠标，
    // 同时保留 isVisible() / 几何布局 / Chromium 绘制与截图能力
    try {
      if (win.isAlwaysOnTop()) win.setAlwaysOnTop(false)
      if (typeof win.setOpacity === 'function') win.setOpacity(0)
      if (typeof win.setIgnoreMouseEvents === 'function') win.setIgnoreMouseEvents(true)
    } catch {
      /* 忽略 */
    }
    win.on('hide', () => clearVirtualFocus(win))
    win.on('minimize', () => clearVirtualFocus(win))
    win.on('closed', () => clearVirtualFocus(win))
  })

  BrowserWindow.prototype.show = function showInBackground() {
    setVirtualFocus(this)
    try {
      if (typeof this.setOpacity === 'function') this.setOpacity(0)
      if (typeof this.setIgnoreMouseEvents === 'function') this.setIgnoreMouseEvents(true)
    } catch {
      /* 忽略 */
    }
    if (typeof origShowInactive === 'function') {
      return origShowInactive.call(this)
    }
    return origShow.call(this)
  }

  BrowserWindow.prototype.focus = function focusInBackground() {
    if (!this.isDestroyed() && this.isVisible()) {
      setVirtualFocus(this)
    }
  }

  BrowserWindow.prototype.moveTop = function moveTopInBackground() {
    // 后台模式不把窗口拉到最前
  }

  BrowserWindow.prototype.isFocused = function isFocusedInBackground() {
    if (this.isDestroyed() || !this.isVisible() || this.isMinimized()) return false
    return virtualFocusedWindow === this || origIsFocused.call(this)
  }

  BrowserWindow.getFocusedWindow = function getFocusedWindowInBackground() {
    if (
      virtualFocusedWindow &&
      !virtualFocusedWindow.isDestroyed() &&
      virtualFocusedWindow.isVisible() &&
      !virtualFocusedWindow.isMinimized()
    ) {
      return virtualFocusedWindow
    }
    return origGetFocusedWindow()
  }

  if (typeof app.focus === 'function') {
    app.focus = () => {
      // 后台模式不激活 OS 级应用焦点
    }
  }
}

/**
 * 探针专用：按打包后的目录形状跑（`SHUVIX_E2E_STAGED_RESOURCES` = 摆好的 Resources 目录，见 live/packagedStage.ts）。
 * 手册、技能的绝对路径写在提示词里，agent 会顺着它往上走：开发态走到的是整份源码，测不出用户真实碰到的样子。
 * `app.isPackaged` 是不可重定义的 getter，所以交给产品代码的是一个说「已打包」的 `app` 视图。
 */
const stagedResources = process.env.SHUVIX_E2E_STAGED_RESOURCES
if (stagedResources) {
  Object.defineProperty(process, 'resourcesPath', { value: stagedResources, configurable: true })
  const appView = new Proxy(app, {
    get(target, key) {
      if (key === 'isPackaged') return true
      if (key === 'getAppPath') return () => join(stagedResources, 'app.asar.unpacked')
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  const electronView = new Proxy(electron, {
    get: (target, key) => (key === 'app' ? appView : Reflect.get(target, key))
  })
  const Module = require('module')
  const originalLoad = Module._load
  Module._load = function (request, ...rest) {
    return request === 'electron' ? electronView : originalLoad.call(this, request, ...rest)
  }
}

/** 本文件往 userData 里追加的所有记录都走它：每个文件到 5 MB 封顶（见 instanceGuards.cjs） */
const appendBounded = createBoundedAppender()

/** harness 已经不在的判定落地后写的记录（在 userData 下；一行：时间 + 原因）—— 取证与 spec 用 */
const HARNESS_GONE_LOG = 'e2e-harness-gone.log'

/** 已判定 harness 不在、正在退出：此后不再写控制台，也不再记录任何东西 */
let harnessGone = false

/** 把 stdout / stderr 的 write 换成空操作（照样回调，免得有人等回调）：管道那头已经没人了 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
function silenceStdio() {
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 同上
  const swallow = (_chunk, encoding, cb) => {
    const done = typeof encoding === 'function' ? encoding : cb
    if (typeof done === 'function') process.nextTick(done)
    return true
  }
  for (const stream of [process.stdout, process.stderr]) {
    try {
      stream.write = swallow
    } catch {
      /* 换不上也照样退出 */
    }
  }
}

/**
 * harness 不在了（管道断了 / launcher 没了）：静音控制台、记一行原因、立刻退出。
 *
 * `app.exit` 不走 before-quit —— 没人等这个实例的数据。Chromium 的原生收尾在窗口上屏后 ~15 秒内
 * 可能要等 GPU（见下面 JS_EXITED_MARKER），所以 5 秒后还没走完就 SIGKILL 自己：GPU / 渲染子进程
 * 会随主进程的 IPC 通道断开而退出。
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
function leaveBecauseHarnessGone(reason) {
  if (harnessGone) return
  harnessGone = true
  silenceStdio()
  if (userData)
    appendBounded(join(userData, HARNESS_GONE_LOG), `${new Date().toISOString()} ${reason}\n`)
  setTimeout(() => {
    try {
      process.kill(process.pid, 'SIGKILL')
    } catch {
      /* 已经在退 */
    }
  }, 5000).unref()
  try {
    app.exit(0)
  } catch {
    process.exit(0)
  }
}

/** stdout / stderr 是否已经坏了（对端关闭后流被销毁） */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
function stdioBroken() {
  return [process.stdout, process.stderr].some((s) => s.destroyed || s.writable === false)
}

/**
 * 常驻的 stdio 'error' 监听 —— 事故的第一环就断在这里。Node 的 console 只在写调用期间挂一个临时
 * 'error' 监听，异步到达的 EPIPE 没人接就成了 uncaughtException；有了这个监听它就到不了那一步。
 * 管道断了 = harness 不在；别的 stdio 错误记一条（有上限）就算了，不能让它变成未捕获异常。
 */
for (const [name, stream] of [
  ['stdout', process.stdout],
  ['stderr', process.stderr]
]) {
  stream.on('error', (err) => {
    if (isBrokenPipe(err)) {
      leaveBecauseHarnessGone(`${name} pipe closed (${err.code})`)
    } else if (userData && !harnessGone) {
      appendBounded(
        join(userData, 'e2e-uncaught.log'),
        `[e2e] ${name} error: ${(err && err.stack) || err}\n\n`
      )
    }
  })
}

// 什么都不打日志时也要发现 launcher 没了：父进程 pid 变了，或 harness 传进来的 launcher pid 不在了
watchLauncher({
  launcherPid: launcherPidFromEnv(process.env),
  onGone: (reason) => leaveBecauseHarnessGone(reason)
})

/** 原生「打开文件」框请求的记录文件名（在 userData 下；每行一个请求：方法名 + 选项 JSON） */
const NATIVE_DIALOG_LOG = 'e2e-native-dialogs.log'

/** 记下一次原生框请求（选项里可能挂着窗口对象，序列化失败就只记方法名） */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
function recordNativeDialog(method, args) {
  if (!userData) return
  const opts = args.find((a) => a && typeof a === 'object' && !a.webContents)
  let detail = ''
  try {
    detail = JSON.stringify(opts ?? null)
  } catch {
    detail = '(unserializable options)'
  }
  // 记不下来（或到了上限）也不能让调用方失败：appendBounded 从不抛
  appendBounded(join(userData, NATIVE_DIALOG_LOG), `${method} ${detail}\n`)
}

/**
 * 主进程未捕获的异常：Electron 缺省弹「A JavaScript error occurred in the main process」原生框 ——
 * 又一个 OS 级模态（spec 挂在那，框留在开发者屏幕上，而失败原因只在框里）。隔离实例改为把它记进
 * `<userData>/e2e-uncaught.log`（每条一段 stack）并打到 stderr，spec 可以断这个文件不存在 / 为空。
 * 挂上这个监听器 Electron 就不再弹框：它的缺省处理只在没有别的监听器时才弹。
 *
 * 记录器自己绝不能成环：harness 已不在就什么都不做；一个写坏掉的 stdio 得到的 EPIPE（上面的常驻监听
 * 本该先接住，这里兜底）不算异常而是 harness 不在了；正在记录时又来一条（记录途中的写触发的）直接丢掉；
 * 文件本身有上限。
 */
const UNCAUGHT_LOG = 'e2e-uncaught.log'
let recordingUncaught = false
process.on('uncaughtException', (err) => {
  if (harnessGone) return
  if (isBrokenPipe(err) && stdioBroken()) {
    leaveBecauseHarnessGone(`stdio pipe closed (${err.code}, surfaced as an uncaught exception)`)
    return
  }
  if (recordingUncaught) return
  recordingUncaught = true
  try {
    const stack = (err && err.stack) || String(err)
    if (!stdioBroken()) process.stderr.write(`[e2e] uncaught exception in main: ${stack}\n`)
    // 记不下来也只能这样了：stderr 那一行还在实例输出里
    if (userData) appendBounded(join(userData, UNCAUGHT_LOG), `${stack}\n\n`)
  } finally {
    recordingUncaught = false
  }
})

/**
 * 交给系统打开的地址的记录文件名（在 userData 下；每行一个地址）。
 *
 * 主进程里通往系统浏览器的只有 `shell.openExternal`（externalOpen/gate.ts 的 openExternally，调用时才
 * 取 `electron.shell.openExternal`，所以在加载产物之前换掉就够了）。换成记录器：地址照样过产品自己的
 * 闸（routeExternalUrl 的裁决都还在），只是最后那一步不真的交给系统 —— 订阅登录会自动打开验证页 /
 * 授权页，跑一次 e2e 不该在开发者屏幕上弹出浏览器，更不该打开真的 auth.openai.com。
 */
const EXTERNAL_OPEN_LOG = 'e2e-external-open.log'
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
async function recordExternalOpen(url) {
  if (!userData) return
  // 记不下来（或到了上限）也不能让调用方失败：appendBounded 从不抛
  appendBounded(join(userData, EXTERNAL_OPEN_LOG), `${String(url)}\n`)
}
electron.shell.openExternal = recordExternalOpen
// 换不上（某个 Electron 版本把 shell 冻住了）就别往下跑：宁可实例起不来，也不能真的打开浏览器
if (electron.shell.openExternal !== recordExternalOpen) {
  process.stderr.write('[e2e] could not stub shell.openExternal; refusing to start\n')
  process.exit(1)
}

/**
 * 交给系统文件管理器的路径的记录文件名（在 userData 下；每行一个：方法名 + 路径）。主进程里通往 Finder /
 * 资源管理器的只有 `shell.openPath`（打开目录）与 `shell.showItemInFolder`（在文件夹中显示），调用时才取
 * `electron.shell` 上的方法，所以在加载产物之前换掉就够了。`openPath` 照它的约定回空串（= 成功）。
 */
const SHELL_OPEN_LOG = 'e2e-shell-open.log'
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
function recordShellOpen(method, path) {
  if (!userData) return
  appendBounded(join(userData, SHELL_OPEN_LOG), `${method} ${String(path)}\n`)
}
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
async function recordOpenPath(path) {
  recordShellOpen('openPath', path)
  return ''
}
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
function recordShowItemInFolder(path) {
  recordShellOpen('showItemInFolder', path)
}
electron.shell.openPath = recordOpenPath
electron.shell.showItemInFolder = recordShowItemInFolder
// 换不上就别往下跑：宁可实例起不来，也不能真的在开发者屏幕上打开 Finder
if (
  electron.shell.openPath !== recordOpenPath ||
  electron.shell.showItemInFolder !== recordShowItemInFolder
) {
  process.stderr.write(
    '[e2e] could not stub shell.openPath / showItemInFolder; refusing to start\n'
  )
  process.exit(1)
}

/**
 * 窗口事件的记录文件名（在 userData 下；每行一个 JSON：`{ id, event, … }`）。**只记、不改任何行为**：每扇
 * BrowserWindow 的建出（带着那一刻的 isVisible / isFocusable）、show、focus、closed，以及页面的顶层导航（url）。
 * 「一扇窗从没显示过、从没拿到过焦点」只有主进程看得到 —— CDP 的 /json 只证明 target 存在过，而 e2e 带着
 * `--disable-backgrounding-occluded-windows`，页面里的 visibilityState 也不作数。
 */
const WINDOW_LOG = 'e2e-windows.log'
app.on('browser-window-created', (_event, win) => {
  if (!userData) return
  const id = win.id
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- 纯 CommonJS，写不了类型标注
  function record(entry) {
    if (harnessGone) return
    appendBounded(join(userData, WINDOW_LOG), `${JSON.stringify({ id, ...entry })}\n`)
  }
  let visible = null
  let focusable = null
  try {
    visible = win.isVisible()
    focusable = win.isFocusable()
  } catch {
    /* 读不到就记 null */
  }
  record({ event: 'created', visible, focusable })
  win.on('show', () => record({ event: 'show' }))
  win.on('focus', () => record({ event: 'focus' }))
  win.on('closed', () => record({ event: 'closed' }))
  win.webContents.on('did-navigate', (_e, url) => record({ event: 'navigate', url: String(url) }))
})

dialog.showOpenDialog = async (...args) => {
  recordNativeDialog('showOpenDialog', args)
  return { canceled: true, filePaths: [] }
}
dialog.showOpenDialogSync = (...args) => {
  recordNativeDialog('showOpenDialogSync', args)
  return undefined
}

/**
 * 原生右键菜单桩 —— 侧栏动作（新建对话 / 新建 Bot 会话 / 项目配置 / 导出 / 删除…）收进
 * ⋮ 与右键的同一份菜单后，e2e 必须能驱动它；而 `Menu.popup` 起的是 OS 级嵌套 runloop：
 * CDP 既点不到那个菜单，弹出期间连渲染端的 eval 都递不进去（整条 spec 挂死）。
 *
 * 于是隔离实例把这一个 channel 换成本桩：菜单项写进渲染端的 `window.__E2E_MENU_ITEMS`
 * 供断言，返回值取自 `window.__E2E_MENU_PICK`（用例事先钉好，取走即清；没钉就是「取消」）。
 * 桩之上的链路全是正式实现 —— 组装 items 的是产品代码，收到 actionId 后干活的也是。
 *
 * 手法是拦 `ipcMain.handle`（而不是事后 removeHandler + 重注册）：注册时机由主进程决定，
 * 拦注册这一下才与它无关。渲染端读写走 `executeJavaScript`（主世界，与 CDP 的 eval 同一个
 * window），所以 pages.ts 里钉选择与读菜单都只用 `main.eval`。
 */
const origHandle = ipcMain.handle.bind(ipcMain)

/** 桩的实现表：channel → 收下正式入参、回一个正式形状的应答 */
const STUBS = {
  /**
   * 菜单桩：items 记进 `window.__E2E_MENU_ITEMS`（最近一次），回 `window.__E2E_MENU_PICK`（取走即清）。
   *
   * 一次点击弹出**两层**菜单时（bot 组 ⋮ →「新对话」→ 再弹位置选择），单个 PICK 只够第一层：用例改钉
   * `window.__E2E_MENU_PICKS`（数组，按弹出先后逐个取走，取空为止），每一次弹出的 items 依次追加在
   * `window.__E2E_MENU_LOG` 里。两者都只在用例钉了才生效 —— 没钉的用例行为与以前一模一样。
   */
  'contextMenu:popup': async (event, request) => {
    const items = JSON.stringify((request && request.items) || [])
    const actionId = await event.sender.executeJavaScript(
      `(() => {
        window.__E2E_MENU_ITEMS = ${items}
        if (Array.isArray(window.__E2E_MENU_LOG)) window.__E2E_MENU_LOG.push(${items})
        if (Array.isArray(window.__E2E_MENU_PICKS) && window.__E2E_MENU_PICKS.length > 0) {
          return window.__E2E_MENU_PICKS.shift() ?? null
        }
        const pick = window.__E2E_MENU_PICK ?? null
        window.__E2E_MENU_PICK = null
        return pick
      })()`
    )
    return { actionId }
  },

  /**
   * 目录选择器桩（`dialog.showOpenDialog`）—— 「添加外部技能目录」的第一步。
   *
   * 同样是 OS 级模态：CDP 关不掉它，整条 spec 会挂死。用例事先把要「选」的绝对路径钉在
   * `window.__E2E_SKILL_DIR_PICK` 上（取走即清），没钉就等价于用户按了取消。
   *
   * **刻意保留这一步**而不是在 e2e 里直接调 `skill.addExternalDir` 绕过 UI：这个 IPC 之上
   * 还有「选完再取名」的第二步（SkillDirDialog），而重名被拒之后对话框要停在原地 ——
   * 绕过去就把那一整段流程测没了。
   */
  'skill:pickExternalDir': async (event) => {
    const path = await event.sender.executeJavaScript(
      `(() => {
        const picked = window.__E2E_SKILL_DIR_PICK ?? null
        window.__E2E_SKILL_DIR_PICK = null
        return picked
      })()`
    )
    return path ? { success: true, path } : { success: false, reason: 'canceled' }
  }
}

ipcMain.handle = (channel, listener) => {
  const stub = STUBS[channel]
  return stub ? origHandle(channel, stub) : origHandle(channel, listener)
}

/**
 * 主进程的 JS 退出流程走完的信号（launch.ts 的 stop() 认这一行）。
 *
 * 为什么需要：窗口首次上屏后约 15 秒内，Chromium 的收尾要等 GPU 那边的活干完才让进程退出 ——
 * 与 ShuviX 的代码无关（一个只开一个可见窗口的空 Electron 应用同样要等 ~14 秒；`--disable-gpu`
 * 则立刻退出）。真实用户不会在启动后十几秒内退出，e2e 实例却几乎都是：stop() 以前每次都白等满
 * 5 秒超时再 SIGKILL。Node 的 'exit' 事件在 before-quit / 关窗 / will-quit 全部跑完之后才来，
 * 应用自己的清理此时都已做完，剩下的只是 Chromium 的原生收尾 —— stop() 看到这一行就可以直接收走进程。
 *
 * 用 writeSync 而不是 process.stderr.write：macOS 上管道写是异步的，'exit' 回调里排进队列的写
 * 不保证能冲出去。
 */
const JS_EXITED_MARKER = '[e2e] main-process js exited\n'
process.on('exit', () => {
  try {
    require('fs').writeSync(2, JS_EXITED_MARKER)
  } catch {
    /* stderr 已关：stop() 退回到等进程自己退出 / 超时 SIGKILL */
  }
})

require('../../out/main/index.js')
