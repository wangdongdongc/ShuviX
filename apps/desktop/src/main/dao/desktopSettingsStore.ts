import { SettingsStore } from '@shuvix/app-storage'

/** Settings are unavailable until the shared schema migration has completed successfully. */
export class DesktopSettingsStore extends SettingsStore {
  private ready = false
  private failure: unknown

  private assertReady(): void {
    if (this.failure !== undefined) throw this.failure
    if (!this.ready) throw new Error('Desktop settings are not ready')
  }

  markReady(): void {
    this.ready = true
  }

  markFailed(error: unknown): void {
    this.failure = error
    this.ready = false
  }

  override getAll(): Record<string, string> {
    this.assertReady()
    return super.getAll()
  }

  override getAllOptimistic(): Record<string, string> {
    this.assertReady()
    return super.getAllOptimistic()
  }

  override get(key: string): string | undefined {
    this.assertReady()
    return super.get(key)
  }

  override getOptimistic(key: string): string | undefined {
    this.assertReady()
    return super.getOptimistic(key)
  }

  override set(key: string, value: string, beforeWrite?: () => Promise<unknown>): Promise<void> {
    try {
      this.assertReady()
      return super.set(key, value, beforeWrite)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  override remove(key: string, beforeWrite?: () => Promise<unknown>): Promise<void> {
    try {
      this.assertReady()
      return super.remove(key, beforeWrite)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  override update(
    key: string,
    merge: (current: string | undefined) => string,
    beforeWrite?: () => Promise<unknown>
  ): Promise<void> {
    try {
      this.assertReady()
      return super.update(key, merge, beforeWrite)
    } catch (error) {
      return Promise.reject(error)
    }
  }
}
