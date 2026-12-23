import { registerPlugin } from '@capacitor/core'
import type { IosBackgroundNativePort } from './iosBackground'

/** 仅在 `Capacitor.isNativePlatform()` 为真时创建；预览与单测由宿主传入空实现端口。 */
export function createIosBackgroundNativePort(): IosBackgroundNativePort {
  return registerPlugin<IosBackgroundNativePort>('ShuviXBackground')
}
