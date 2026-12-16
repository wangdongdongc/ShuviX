export function spawn(): never {
  throw new Error('node-pty is unavailable in headless mode')
}

export const autoUpdater = {
  on: () => autoUpdater,
  checkForUpdates: async () => null,
  checkForUpdatesAndNotify: async () => null,
  downloadUpdate: async () => [],
  quitAndInstall: () => {},
  autoDownload: false,
  autoInstallOnAppQuit: false
}

export class DebUpdater {}

export default { spawn, autoUpdater, DebUpdater }
