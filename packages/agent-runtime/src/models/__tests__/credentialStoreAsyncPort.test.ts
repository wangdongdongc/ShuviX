import { describe, expect, it } from 'vitest'
import { createDbCredentialStore } from '../credentialStore'
import { builtinRow, fakePort, oauthCredential, storeOAuth } from './fakePort'

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function observe<T>(promise: Promise<T>): {
  settled: () => boolean
  value: () => T | undefined
  error: () => unknown
  done: Promise<void>
} {
  let settled = false
  let value: T | undefined
  let error: unknown
  const done = promise.then(
    (next) => {
      settled = true
      value = next
    },
    (reason) => {
      settled = true
      error = reason
    }
  )
  return {
    settled: () => settled,
    value: () => value,
    error: () => error,
    done
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('createDbCredentialStore · async credential port await semantics', () => {
  it('modify awaits a pending saveOAuth and queued delete does not run until it settles; resolve then read new value', async () => {
    const port = fakePort([builtinRow('xai', { apiKey: 'sk-old' })], [], { saveApiKey: true })
    const saveGate = deferred<void>()
    const clearGate = deferred<void>()
    const order: string[] = []
    port.saveOAuth = async (id, json) => {
      order.push('saveOAuth:start')
      await saveGate.promise
      order.push('saveOAuth:end')
      port.oauth.set(id, json)
    }
    port.clearOAuth = async (id) => {
      order.push('clearOAuth:start')
      await clearGate.promise
      order.push('clearOAuth:end')
      port.oauth.delete(id)
    }
    const store = createDbCredentialStore(port)

    const modify = observe(
      store.modify('xai', async () => oauthCredential({ access: 'new-access' }))
    )
    await tick()
    expect(modify.settled()).toBe(false)
    expect(order).toEqual(['saveOAuth:start'])
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'sk-old' })

    const deleting = observe(store.delete('xai'))
    await tick()
    expect(modify.settled()).toBe(false)
    expect(deleting.settled()).toBe(false)
    expect(order).toEqual(['saveOAuth:start'])

    saveGate.resolve()
    await modify.done
    expect(modify.error()).toBeUndefined()
    expect(modify.value()).toMatchObject({ type: 'oauth', access: 'new-access' })
    await tick()
    expect(order).toEqual(['saveOAuth:start', 'saveOAuth:end', 'clearOAuth:start'])
    expect(await store.read('xai')).toMatchObject({ type: 'oauth', access: 'new-access' })
    expect(deleting.settled()).toBe(false)

    clearGate.resolve()
    await deleting.done
    expect(deleting.error()).toBeUndefined()
    expect(order).toEqual([
      'saveOAuth:start',
      'saveOAuth:end',
      'clearOAuth:start',
      'clearOAuth:end'
    ])
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'sk-old' })
  })

  it('modify rejects when pending saveOAuth rejects; no fake success and the next serialized task still runs', async () => {
    const port = fakePort([builtinRow('xai', { apiKey: 'sk-old' })], [], { saveApiKey: true })
    const saveGate = deferred<void>()
    let saveAttempts = 0
    port.saveOAuth = async () => {
      saveAttempts += 1
      await saveGate.promise
    }
    const store = createDbCredentialStore(port)

    const modify = observe(store.modify('xai', async () => oauthCredential({ access: 'never' })))
    await tick()
    expect(modify.settled()).toBe(false)
    saveGate.reject(new Error('save oauth failed'))
    await modify.done
    expect(modify.settled()).toBe(true)
    expect(modify.value()).toBeUndefined()
    expect(modify.error()).toBeInstanceOf(Error)
    expect((modify.error() as Error).message).toContain('save oauth failed')
    expect(saveAttempts).toBe(1)
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'sk-old' })

    const next = await store.modify('xai', async () => ({ type: 'api_key', key: 'sk-next' }))
    expect(next).toEqual({ type: 'api_key', key: 'sk-next' })
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'sk-next' })
  })

  it('modify awaits a pending saveApiKey and rejects without mutating the row when saveApiKey rejects', async () => {
    const port = fakePort([builtinRow('xai', { apiKey: 'sk-old' })], [], { saveApiKey: true })
    const saveGate = deferred<void>()
    port.saveApiKey = async (id, key) => {
      await saveGate.promise
      const row = port.rows.find((candidate) => candidate.id === id)
      if (row) row.apiKey = key
    }
    const store = createDbCredentialStore(port)

    const modify = observe(store.modify('xai', async () => ({ type: 'api_key', key: 'sk-new' })))
    await tick()
    expect(modify.settled()).toBe(false)
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'sk-old' })
    saveGate.resolve()
    await modify.done
    expect(modify.error()).toBeUndefined()
    expect(modify.value()).toEqual({ type: 'api_key', key: 'sk-new' })
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'sk-new' })

    const rejectingPort = fakePort([builtinRow('xai', { apiKey: 'sk-still-old' })], [], {
      saveApiKey: true
    })
    rejectingPort.saveApiKey = async () => {
      throw new Error('save api key failed')
    }
    const rejectingStore = createDbCredentialStore(rejectingPort)
    const rejected = observe(
      rejectingStore.modify('xai', async () => ({ type: 'api_key', key: 'sk-not-written' }))
    )
    await rejected.done
    expect(rejected.error()).toBeInstanceOf(Error)
    expect((rejected.error() as Error).message).toContain('save api key failed')
    expect(await rejectingStore.read('xai')).toEqual({ type: 'api_key', key: 'sk-still-old' })
    // The serialized chain still accepts the next task after a rejection.
    rejectingPort.saveApiKey = async (id, key) => {
      const row = rejectingPort.rows.find((candidate) => candidate.id === id)
      if (row) row.apiKey = key
    }
    expect(
      await rejectingStore.modify('xai', async () => ({ type: 'api_key', key: 'sk-recovered' }))
    ).toEqual({ type: 'api_key', key: 'sk-recovered' })
  })

  it('delete awaits pending clearOAuth, rejects on clearOAuth rejection, and keeps OAuth on failure', async () => {
    const port = fakePort([builtinRow('xai', { apiKey: 'sk-old' })])
    storeOAuth(port, 'xai', {
      type: 'oauth',
      access: 'old-access',
      refresh: 'old-refresh',
      expires: 1
    })
    const clearGate = deferred<void>()
    port.clearOAuth = async (id) => {
      await clearGate.promise
      port.oauth.delete(id)
    }
    const store = createDbCredentialStore(port)

    const deleting = observe(store.delete('xai'))
    await tick()
    expect(deleting.settled()).toBe(false)
    expect(await store.read('xai')).toMatchObject({ type: 'oauth', access: 'old-access' })
    clearGate.resolve()
    await deleting.done
    expect(deleting.error()).toBeUndefined()
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'sk-old' })

    const rejectingPort = fakePort([builtinRow('xai', { apiKey: 'sk-old' })])
    storeOAuth(rejectingPort, 'xai', {
      type: 'oauth',
      access: 'keep-access',
      refresh: 'keep-refresh',
      expires: 1
    })
    const rejectGate = deferred<void>()
    rejectingPort.clearOAuth = async () => {
      await rejectGate.promise
    }
    const rejectingStore = createDbCredentialStore(rejectingPort)
    const rejectedDelete = observe(rejectingStore.delete('xai'))
    await tick()
    expect(rejectedDelete.settled()).toBe(false)
    rejectGate.reject(new Error('clear oauth failed'))
    await rejectedDelete.done
    expect(rejectedDelete.error()).toBeInstanceOf(Error)
    expect((rejectedDelete.error() as Error).message).toContain('clear oauth failed')
    expect(await rejectingStore.read('xai')).toMatchObject({
      type: 'oauth',
      access: 'keep-access'
    })
    // A queued modify after the rejected delete still runs on a healthy chain.
    expect(
      await rejectingStore.modify('xai', async (current) => {
        expect(current).toMatchObject({ type: 'oauth', access: 'keep-access' })
        return oauthCredential({ access: 'after-rejection' })
      })
    ).toMatchObject({ type: 'oauth', access: 'after-rejection' })
  })
})
