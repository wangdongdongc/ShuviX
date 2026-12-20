/**
 * pi-ai `CredentialStore` over the host's provider rows.
 *
 * Keyed by pi provider id (builtin slug / custom row id — `rowForProviderId`; a builtin row's
 * legacy uuid id is not an address, A6). One credential per provider, derived from two columns:
 *
 *  - **OAuth wins over the API key.** Both configured means the user signed in to use the
 *    subscription; a refresh failure surfaces as an error (pi's ModelsError "oauth") instead of
 *    silently billing the API key — "subscription today, API credits tomorrow" is much harder to
 *    notice than a re-login prompt.
 *  - `delete` (logout) clears the OAuth record only; the API key stays and takes over again.
 *
 * Writes are serialized per provider id (`modify` / `delete` share one chain): xAI rotates the
 * refresh token, so two concurrent refreshes would invalidate each other — pi's `Models` runs
 * refreshes inside `modify` precisely so this chain can order them. The chain is per process;
 * the desktop has exactly one.
 */
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  OAuthCredential
} from '@earendil-works/pi-ai'
import {
  piProviderIdOf,
  rowForProviderId,
  type ProviderCredentialPort,
  type ProviderRow
} from './port'
import { parseOAuthCredentialJson } from '@shuvix/chat-protocol/providerIdentity'

function parseOAuth(json: string | undefined): OAuthCredential | undefined {
  return parseOAuthCredentialJson(json) as OAuthCredential | undefined
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** Stop waiting when the signal aborts; the abandoned operation is still observed. */
function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return operation
  if (signal.aborted) {
    void operation.catch(() => {})
    return Promise.reject(abortReason(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

interface PortCredentialLifecycle {
  chains: Map<string, Promise<void>>
  epochs: Map<string, number>
  refreshChains: Map<string, Promise<void>>
}

/**
 * Shared lifecycle per host credential port identity. Every CredentialStore created over
 * the same port (e.g. an old and a rebuilt model registry) shares actual-write ordering and
 * OAuth generation invalidation, without holding the lock during network refresh calls.
 */
const portLifecycles = new WeakMap<object, PortCredentialLifecycle>()

function lifecycleOf(port: ProviderCredentialPort): PortCredentialLifecycle {
  const key = port as unknown as object
  let lifecycle = portLifecycles.get(key)
  if (!lifecycle) {
    lifecycle = { chains: new Map(), epochs: new Map(), refreshChains: new Map() }
    portLifecycles.set(key, lifecycle)
  }
  return lifecycle
}

export interface CoordinatedCredentialStore extends CredentialStore {
  /**
   * Login-write path with an explicit admission boundary. Cancelling while queued prevents
   * the write entirely; once `onAdmitted` fires the task ignores further signal aborts and
   * resolves/rejects with the real write outcome. Generic `modify` keeps its pinned
   * refresh/rotation cancellation semantics.
   */
  modifyCoordinated(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: {
      signal?: AbortSignal
      onAdmitted?: () => void
    }
  ): Promise<Credential | undefined>
}

export function createDbCredentialStore(port: ProviderCredentialPort): CoordinatedCredentialStore {
  const chains = new Map<string, Promise<unknown>>()
  const lifecycle = lifecycleOf(port)

  const trackChain = <T>(providerId: string, queued: Promise<T>): void => {
    const tail = queued.catch(() => {})
    chains.set(providerId, tail)
    void tail.then(() => {
      if (chains.get(providerId) === tail) chains.delete(providerId)
    })
  }

  const trackSharedWrite = <T>(providerId: string, task: () => Promise<T>): Promise<T> => {
    const previous = lifecycle.chains.get(providerId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    lifecycle.chains.set(providerId, tail)
    void tail.then(() => {
      if (lifecycle.chains.get(providerId) === tail) lifecycle.chains.delete(providerId)
    })
    return run
  }

  const trackRefresh = <T>(providerId: string, task: () => Promise<T>): Promise<T> => {
    const previous = lifecycle.refreshChains.get(providerId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    lifecycle.refreshChains.set(providerId, tail)
    void tail.then(() => {
      if (lifecycle.refreshChains.get(providerId) === tail) {
        lifecycle.refreshChains.delete(providerId)
      }
    })
    return run
  }

  const currentCredential = (providerId: string): Credential | undefined => {
    try {
      return credentialOf(requireRow(providerId))
    } catch {
      return undefined
    }
  }

  const epochOf = (providerId: string): number => lifecycle.epochs.get(providerId) ?? 0
  const bumpEpoch = (providerId: string): void => {
    lifecycle.epochs.set(providerId, epochOf(providerId) + 1)
  }

  /** Serialize per provider id; the chain is never released before the active task settles. */
  const enqueue = <T>(
    providerId: string,
    task: () => Promise<T>,
    options?: AuthOperationOptions
  ): Promise<T> => {
    const signal = options?.signal
    const previous = chains.get(providerId) ?? Promise.resolve()
    const queued = (async () => {
      await previous.catch(() => {})
      signal?.throwIfAborted()
      return task()
    })()
    trackChain(providerId, queued)
    return raceWithAbort(queued, signal)
  }

  const rowOf = (providerId: string): ProviderRow | undefined =>
    rowForProviderId(port.listProviders(), providerId)

  const requireRow = (providerId: string): ProviderRow => {
    const row = rowOf(providerId)
    if (!row) throw new Error(`No provider row for credential id ${providerId}`)
    return row
  }

  /** The credential a row currently holds (live: no caching anywhere). */
  const credentialOf = (row: ProviderRow): Credential | undefined => {
    const oauth = parseOAuth(port.readOAuth(row.id))
    if (oauth) return oauth
    const key = row.apiKey?.trim()
    return key ? { type: 'api_key', key } : undefined
  }

  const persistNext = async (
    providerId: string,
    row: ProviderRow,
    next: Credential
  ): Promise<Credential | undefined> => {
    if (next.type === 'oauth') {
      const json = JSON.stringify(next)
      let before: string | undefined
      try {
        before = port.readOAuth(row.id)
      } catch {
        before = undefined
      }
      await port.saveOAuth(row.id, json)
      if (before !== json) bumpEpoch(providerId)
    } else {
      if (!port.saveApiKey) {
        throw new Error('This credential store cannot write API keys')
      }
      await port.saveApiKey(row.id, next.key ?? '')
    }
    // What a subsequent read() returns (OAuth still wins over a freshly written key, A4).
    // A read failure after the confirmed write must not report the write itself as failed.
    try {
      return credentialOf(requireRow(providerId))
    } catch {
      return next
    }
  }

  const runModifyTask = async (
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    signal?: AbortSignal
  ): Promise<Credential | undefined> => {
    requireRow(providerId)
    const epoch = epochOf(providerId)
    return await trackRefresh(providerId, async () => {
      if (signal?.aborted) throw abortReason(signal)
      if (epochOf(providerId) !== epoch) {
        // Another store already confirmed a newer OAuth generation while this refresh was
        // waiting. Return the confirmed current credential instead of another network round.
        return currentCredential(providerId)
      }
      const next = await fn(currentCredential(providerId))
      // Deliberately no abort check here: a credential `fn` produced (a rotated refresh
      // token above all) is persisted even when the caller gave up meanwhile — dropping it
      // would leave only an invalidated token behind and force a re-login.
      if (next === undefined) return currentCredential(providerId)
      if (next.type === 'oauth') {
        return await trackSharedWrite(providerId, async () => {
          if (epochOf(providerId) !== epoch) {
            // A confirmed OAuth state change (logout, new sign-in, another rotation) superseded
            // this refresh. Fulfil the CredentialStore contract by returning the current
            // post-write credential, never the discarded token.
            return currentCredential(providerId)
          }
          return await persistNext(providerId, requireRow(providerId), next)
        })
      }
      return await trackSharedWrite(providerId, async () =>
        persistNext(providerId, requireRow(providerId), next)
      )
    })
  }

  return {
    async read(providerId, options) {
      options?.signal?.throwIfAborted()
      const row = rowOf(providerId)
      return row ? credentialOf(row) : undefined
    },

    async list(options): Promise<readonly CredentialInfo[]> {
      options?.signal?.throwIfAborted()
      const rows = port.listProviders()
      const out: CredentialInfo[] = []
      for (const row of rows) {
        const providerId = piProviderIdOf(row)
        // A row shadowed by another answering to the same id is not addressable.
        if (!providerId || rowForProviderId(rows, providerId) !== row) continue
        const credential = credentialOf(row)
        if (credential) out.push({ providerId, type: credential.type })
      }
      return out
    },

    modify(providerId, fn, options) {
      return enqueue(providerId, () => runModifyTask(providerId, fn, options?.signal), options)
    },

    modifyCoordinated(providerId, fn, options) {
      const signal = options?.signal
      const previous = chains.get(providerId) ?? Promise.resolve()
      let admitted = false
      const queued = (async () => {
        await previous.catch(() => {})
        if (signal?.aborted) throw abortReason(signal)
        return await trackSharedWrite(providerId, async () => {
          if (signal?.aborted) throw abortReason(signal)
          admitted = true
          options?.onAdmitted?.()
          const row = requireRow(providerId)
          const next = await fn(credentialOf(row))
          if (next === undefined) return credentialOf(requireRow(providerId))
          return await persistNext(providerId, row, next)
        })
      })()
      trackChain(providerId, queued)
      if (!signal) return queued
      return new Promise<Credential | undefined>((resolve, reject) => {
        let settled = false
        const cleanup = (): void => {
          signal.removeEventListener('abort', onAbort)
        }
        const onAbort = (): void => {
          if (settled || admitted) return
          settled = true
          cleanup()
          reject(abortReason(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted && !admitted) onAbort()
        queued.then(
          (value) => {
            if (settled) return
            settled = true
            cleanup()
            resolve(value)
          },
          (error: unknown) => {
            if (settled) return
            settled = true
            cleanup()
            reject(error)
          }
        )
      })
    },

    delete(providerId, options) {
      return enqueue(
        providerId,
        async () => {
          await trackSharedWrite(providerId, async () => {
            await port.clearOAuth(requireRow(providerId).id)
            bumpEpoch(providerId)
          })
        },
        options
      )
    }
  }
}
