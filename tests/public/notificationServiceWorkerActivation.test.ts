import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'

const SYNC_TAG = 'flowboard-cloud-sync'
const DATABASE_NAME = 'flowboard-background-v2'
const UPDATED_AT = '2026-11-27T02:00:00Z'
const pending = {
  id: 'staged-after-update',
  supabaseUrl: 'https://project.supabase.co',
  publishableKey: 'publishable-key',
  data: { daily: [], weekly: [], monthly: [] },
  expectedUpdatedAt: '2026-11-27T01:00:00Z',
  operationVersion: 1,
  operations: [{ version: 1, transition: { kind: 'toggle-item', cycle: 'daily', id: 'task' } }],
  status: 'pending',
  queuedAt: '2026-11-27T01:59:00Z',
}

function createWorker() {
  const indexedDB = new IDBFactory()
  const register = vi.fn<(tag: string) => Promise<void>>().mockResolvedValue(undefined)
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async () => new Response(JSON.stringify([{ outcome: 'applied', updated_at: UPDATED_AT }])),
    )
  const requestLock = vi.fn((_name: string, run: () => Promise<unknown>) => run())
  const handlers = new Map<string, (event: Record<string, unknown>) => void>()
  runInNewContext(readFileSync('public/flowboard-sw.js', 'utf8'), {
    AbortSignal,
    clients: { matchAll: async () => [] },
    fetch,
    indexedDB,
    navigator: { locks: { request: requestLock } },
    self: {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) =>
        handlers.set(type, handler),
      registration: { sync: { register } },
    },
  })

  const processStore = async <Stored>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<Stored>,
  ): Promise<Stored> => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, 1)
      request.onupgradeneeded = () => request.result.createObjectStore('sync')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise((resolve, reject) => {
        const transaction = database.transaction('sync', mode)
        const request = action(transaction.objectStore('sync'))
        transaction.oncomplete = () => resolve(request.result)
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
      })
    } finally {
      database.close()
    }
  }

  return {
    register,
    fetch,
    requestLock,
    write: (value: unknown) => processStore('readwrite', (store) => store.put(value, 'current')),
    read: (key: IDBValidKey = 'current') =>
      processStore<unknown>('readonly', (store) => store.get(key)),
    async dispatch(type: string, event: Record<string, unknown> = {}) {
      const extended: Promise<unknown>[] = []
      handlers.get(type)?.({
        ...event,
        waitUntil: (promise: Promise<unknown>) => extended.push(promise),
      })
      await Promise.all(extended)
    },
  }
}

describe('Flowboard worker update', () => {
  it('registers existing pending work again when the new worker activates', async () => {
    const worker = createWorker()
    await worker.write({ pending, lastResult: null })

    await worker.dispatch('activate')

    expect(worker.register).toHaveBeenCalledExactlyOnceWith(SYNC_TAG)
    expect(worker.fetch).not.toHaveBeenCalled()
    expect(await worker.read()).toEqual({ pending, lastResult: null })

    await worker.dispatch('sync', { tag: SYNC_TAG })
    expect(worker.fetch).toHaveBeenCalledTimes(1)
    expect(await worker.read()).toMatchObject({ pending: null, lastResult: { status: 'applied' } })
  })

  it('tries a locked write when no same-origin window is available to register sync', async () => {
    const worker = createWorker()
    worker.register.mockRejectedValue(
      new DOMException('No same-origin window', 'InvalidAccessError'),
    )
    await worker.write({ pending, lastResult: null })

    await worker.dispatch('activate')

    expect(worker.register).toHaveBeenCalledExactlyOnceWith(SYNC_TAG)
    expect(worker.requestLock).toHaveBeenCalledExactlyOnceWith(SYNC_TAG, expect.any(Function))
    expect(worker.fetch).toHaveBeenCalledTimes(1)
    expect(await worker.read()).toMatchObject({ pending: null, lastResult: { status: 'applied' } })
  })

  it('retains pending work and its evidence when the endpoint is unreachable during activation', async () => {
    const worker = createWorker()
    worker.register.mockRejectedValue(
      new DOMException('No same-origin window', 'InvalidAccessError'),
    )
    worker.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await worker.write({ pending, lastResult: null })

    await worker.dispatch('activate')

    expect(worker.fetch).toHaveBeenCalledTimes(1)
    expect(await worker.read()).toEqual({ pending, lastResult: null })
    expect(await worker.read(['applied', pending.id])).toMatchObject({
      status: 'uncertain',
      pending,
    })
  })

  it('retains pending work when the browser denies background sync', async () => {
    const worker = createWorker()
    worker.register.mockRejectedValue(
      new DOMException('Background Sync disabled', 'NotAllowedError'),
    )
    await worker.write({ pending, lastResult: null })

    await worker.dispatch('activate')

    expect(worker.register).toHaveBeenCalledExactlyOnceWith(SYNC_TAG)
    expect(worker.fetch).not.toHaveBeenCalled()
    expect(await worker.read()).toEqual({ pending, lastResult: null })
  })

  it.each([
    ['no work', { pending: null, lastResult: null }],
    ['legacy work', { pending: { ...pending, legacy: true }, lastResult: null }],
    ['conflicting work', { pending: { ...pending, status: 'conflict' }, lastResult: null }],
    [
      'work with a final error',
      {
        pending,
        lastResult: {
          status: 'error',
          changeId: pending.id,
          supabaseUrl: pending.supabaseUrl,
          publishableKey: pending.publishableKey,
        },
      },
    ],
  ])('does not resume %s through activation or a sync event', async (_name, data) => {
    const worker = createWorker()
    await worker.write(data)

    await worker.dispatch('activate')
    await worker.dispatch('sync', { tag: SYNC_TAG })

    expect(worker.register).not.toHaveBeenCalled()
    expect(worker.fetch).not.toHaveBeenCalled()
    expect(await worker.read()).toEqual(data)
  })
})
