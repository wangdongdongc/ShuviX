import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { installNodeHttpFetchIfNeeded } from './nodeHttpFetch'

installNodeHttpFetchIfNeeded()

if (!process.versions.chrome) {
  Object.defineProperty(process.versions, 'chrome', {
    value: '137.0.0.0',
    enumerable: true,
    configurable: true
  })
}

if (!process.resourcesPath) {
  Object.defineProperty(process, 'resourcesPath', {
    value: process.env.SHUVIX_RESOURCES_PATH || join(__dirname, '../resources'),
    enumerable: true,
    configurable: true
  })
}

const dataRoot = process.env.SHUVIX_DATA_DIR || join(homedir(), '.shuvix')
const userDataDir = process.env.SHUVIX_USER_DATA_DIR || join(dataRoot, 'userData')
mkdirSync(userDataDir, { recursive: true })

class AppShim extends EventEmitter {
  isPackaged = process.env.SHUVIX_HEADLESS_PACKAGED !== '0'
  userAgentFallback =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36'
  private readyPromise = Promise.resolve()
  commandLine = {
    appendSwitch: () => {},
    appendArgument: () => {},
    hasSwitch: () => false,
    getSwitchValue: () => ''
  }

  whenReady(): Promise<void> {
    return this.readyPromise
  }

  isReady(): boolean {
    return true
  }

  getPath(name: string): string {
    switch (name) {
      case 'home':
        return homedir()
      case 'temp':
        return tmpdir()
      case 'userData':
      case 'appData':
        return userDataDir
      case 'logs':
        return join(userDataDir, 'logs')
      case 'documents':
        return join(homedir(), 'Documents')
      case 'downloads':
        return join(homedir(), 'Downloads')
      case 'desktop':
        return join(homedir(), 'Desktop')
      default:
        return userDataDir
    }
  }

  setPath(): void {}

  getAppPath(): string {
    return process.env.SHUVIX_APP_PATH || process.cwd()
  }

  getName(): string {
    return 'ShuviX'
  }

  getVersion(): string {
    return process.env.SHUVIX_VERSION || '0.1.0-headless'
  }

  getLocale(): string {
    return process.env.SHUVIX_LOCALE || 'zh-CN'
  }

  requestSingleInstanceLock(): boolean {
    return true
  }

  setAsDefaultProtocolClient(): boolean {
    return false
  }

  quit(): void {
    this.emit('before-quit', { preventDefault: () => {} })
    process.exit(0)
  }

  exit(code = 0): void {
    process.exit(code)
  }

  focus(): void {}
  relaunch(): void {}
  disableHardwareAcceleration(): void {}
  getAppMetrics(): unknown[] {
    return []
  }
  setAppUserModelId(): void {}
  dock = {
    hide: () => {},
    show: () => Promise.resolve(),
    setBadge: () => {},
    bounce: () => 0
  }
}

export const app = new AppShim()

class IpcMainShim extends EventEmitter {
  private handlers = new Map<string, (...args: unknown[]) => unknown>()

  handle(channel: string, listener: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, listener)
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel)
  }
}

export const ipcMain = new IpcMainShim()

export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8')
}

export const nativeTheme = Object.assign(new EventEmitter(), {
  themeSource: 'dark' as 'system' | 'light' | 'dark',
  shouldUseDarkColors: true,
  shouldUseHighContrastColors: false,
  shouldUseInvertedColorScheme: false
})

const emptyImage = {
  isEmpty: () => true,
  getSize: () => ({ width: 0, height: 0 }),
  resize: () => emptyImage,
  toPNG: () => Buffer.alloc(0),
  toJPEG: () => Buffer.alloc(0),
  toDataURL: () => ''
}

export const nativeImage = {
  createEmpty: () => emptyImage,
  createFromPath: () => emptyImage,
  createFromBuffer: () => emptyImage,
  createFromDataURL: () => emptyImage
}

export class BrowserWindow extends EventEmitter {
  static getAllWindows(): BrowserWindow[] {
    return []
  }
  static fromWebContents(): BrowserWindow | null {
    return null
  }
  static getFocusedWindow(): BrowserWindow | null {
    return null
  }
  webContents = Object.assign(new EventEmitter(), {
    id: 0,
    send: () => {},
    isDestroyed: () => true,
    setWindowOpenHandler: () => {}
  })
  isDestroyed(): boolean {
    return true
  }
  close(): void {}
  destroy(): void {}
  show(): void {}
  hide(): void {}
  focus(): void {}
}

export class WebContentsView extends EventEmitter {
  webContents = new BrowserWindow().webContents
}

export const webContents = {
  getAllWebContents: () => [],
  fromId: () => undefined
}

const dummySession = Object.assign(new EventEmitter(), {
  protocol: { handle: () => {}, registerFileProtocol: () => {} },
  webRequest: { onBeforeSendHeaders: () => {}, onHeadersReceived: () => {} },
  cookies: { get: async () => [], set: async () => {}, remove: async () => {} },
  setPermissionRequestHandler: () => {},
  setPermissionCheckHandler: () => {},
  clearStorageData: async () => {},
  clearCache: async () => {},
  getUserAgent: () => app.userAgentFallback,
  setUserAgent: () => {}
})

export const session = {
  defaultSession: dummySession,
  fromPartition: () => dummySession
}

export const protocol = {
  registerSchemesAsPrivileged: () => {},
  handle: () => {},
  registerFileProtocol: () => {}
}

export const shell = {
  openExternal: async () => {},
  openPath: async () => '',
  showItemInFolder: () => {},
  trashItem: async () => {}
}

export const dialog = {
  showOpenDialog: async () => ({ canceled: true, filePaths: [] as string[] }),
  showSaveDialog: async () => ({ canceled: true, filePath: undefined as string | undefined }),
  showMessageBox: async () => ({ response: 0, checkboxChecked: false })
}

export const Menu = {
  buildFromTemplate: () => ({ popup: () => {} }),
  setApplicationMenu: () => {}
}

export class Notification extends EventEmitter {
  static isSupported(): boolean {
    return false
  }
  show(): void {}
  close(): void {}
}

export const screen = Object.assign(new EventEmitter(), {
  getPrimaryDisplay: () => ({
    workAreaSize: { width: 1280, height: 800 },
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    scaleFactor: 2
  }),
  getAllDisplays: () => [],
  getDisplayMatching: () => ({
    workAreaSize: { width: 1280, height: 800 },
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    scaleFactor: 2
  })
})

export const net = {
  fetch: globalThis.fetch.bind(globalThis),
  isOnline: () => true
}

export const clipboard = {
  writeText: () => {},
  readText: () => '',
  writeImage: () => {},
  readImage: () => emptyImage,
  write: () => {},
  clear: () => {}
}

export class ClipboardItem {
  constructor(public readonly data: unknown) {}
}

export const autoUpdater = Object.assign(new EventEmitter(), {
  setFeedURL: () => {},
  checkForUpdates: () => {},
  quitAndInstall: () => {}
})

export default {
  app,
  ipcMain,
  safeStorage,
  nativeTheme,
  nativeImage,
  BrowserWindow,
  WebContentsView,
  webContents,
  session,
  protocol,
  shell,
  dialog,
  Menu,
  Notification,
  screen,
  net,
  clipboard,
  ClipboardItem,
  autoUpdater
}
