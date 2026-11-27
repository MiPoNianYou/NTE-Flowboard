import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { IDBFactory, IDBKeyRange as FakeIDBKeyRange } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChecklistController } from '../../src/features/checklist/model/checklistController'
import { DEFAULT_CHECKLIST_DATA } from '../../src/features/checklist/model/defaultData'
import { createChecklistStorageAdapter } from '../../src/features/checklist/persistence/storage'
import {
  createBrowserBackgroundSyncAdapter,
  type BackgroundSyncStoredState,
} from '../../src/features/cloud-synchronization/backgroundSync'
import type {
  CloudSyncCursor,
  CloudSyncRuntimeEvent,
  CloudSynchronizationRemoteAdapter,
} from '../../src/features/cloud-synchronization/cloudSyncContracts'
import { createBrowserCloudSynchronizationRuntime } from '../../src/features/cloud-synchronization/cloudSyncLifecycle'
import { createCloudSynchronization } from '../../src/features/cloud-synchronization/cloudSynchronization'
import { syncNotificationServiceWorkerState } from '../../src/features/notifications/notificationService'
import type { ChecklistData } from '../../src/shared/data/checklistData'
import { parseChecklistData } from '../../src/shared/data/dataParsing'
import { CHECKLIST_STORAGE_KEY } from '../../src/shared/platform/storage/storageKeys'
import { MS } from '../../src/shared/platform/timing'
import { BACKGROUND_SYNC_RESPONSE_FIXTURES } from '../features/cloud-synchronization/backgroundSyncProtocol.fixtures'
import {
  findAppServiceWorker,
  registerAppServiceWorker,
} from '../../src/shared/platform/appServiceWorker'

vi.mock('../../src/shared/platform/appServiceWorker', () => ({
  findAppServiceWorker: vi.fn(),
  registerAppServiceWorker: vi.fn(),
}))

const NOTIFICATION_DB_NAME = 'flowboard-notifications'
const BACKGROUND_DB_NAME = 'flowboard-background-v2'
const LEGACY_BACKGROUND_DB_NAME = 'flowboard-background'

let originalIndexedDB: PropertyDescriptor | undefined
let originalKeyRange: PropertyDescriptor | undefined
let originalCrypto: PropertyDescriptor | undefined
let originalLocks: PropertyDescriptor | undefined
let originalServiceWorker: PropertyDescriptor | undefined
let originalNotification: PropertyDescriptor | undefined
let originalPushManager: PropertyDescriptor | undefined

beforeEach(() => {
  originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  originalKeyRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange')
  originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
  originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  originalNotification = Object.getOwnPropertyDescriptor(globalThis, 'Notification')
  originalPushManager = Object.getOwnPropertyDescriptor(globalThis, 'PushManager')
})

afterEach(() => {
  restoreProperty(globalThis, 'indexedDB', originalIndexedDB)
  restoreProperty(globalThis, 'IDBKeyRange', originalKeyRange)
  restoreProperty(globalThis, 'crypto', originalCrypto)
  restoreProperty(navigator, 'locks', originalLocks)
  restoreProperty(navigator, 'serviceWorker', originalServiceWorker)
  restoreProperty(globalThis, 'Notification', originalNotification)
  restoreProperty(globalThis, 'PushManager', originalPushManager)
  vi.clearAllMocks()
})

type WorkerHandler = (event: Record<string, unknown>) => void
type TestLockCallback = (lock: Lock) => unknown

interface WorkerHarnessOptions {
  clients?: Record<string, unknown>
  fetch?: typeof globalThis.fetch
  indexedDB?: IDBFactory
  locks?: ReturnType<typeof createLockHarness>
}

interface WorkerHarness {
  dispatch: (type: string, event?: Record<string, unknown>) => Promise<void>
  indexedDB: IDBFactory
  showNotification: ReturnType<typeof vi.fn>
}

function createLockHarness() {
  let queue: Promise<unknown> = Promise.resolve()
  const grant = vi.fn<(name: string, mode: LockMode) => void>()
  const request = vi.fn(
    (name: string, options: LockOptions | TestLockCallback, callback?: TestLockCallback) => {
      const mode = typeof options === 'function' ? 'exclusive' : (options.mode ?? 'exclusive')
      const onGranted = typeof options === 'function' ? options : callback!
      const result = queue.then(() => {
        grant(name, mode)
        return onGranted({ name, mode })
      })
      queue = result.catch(() => undefined)
      return result
    },
  )
  return { request, grant }
}

function createWorkerHarness(options: WorkerHarnessOptions = {}): WorkerHarness {
  const handlers: Record<string, WorkerHandler[]> = {}
  const showNotification = vi.fn().mockResolvedValue(undefined)
  const clients = options.clients ?? {}
  const fetch = options.fetch ?? vi.fn()
  const indexedDB = options.indexedDB ?? new IDBFactory()
  const context = {
    AbortSignal,
    clients,
    fetch,
    IDBKeyRange: FakeIDBKeyRange,
    indexedDB,
    navigator: { locks: options.locks },
    Promise,
    self: {
      addEventListener: (type: string, handler: WorkerHandler) => {
        handlers[type] ??= []
        handlers[type].push(handler)
      },
      registration: {
        scope: 'https://flowboard.example/',
        showNotification,
      },
    },
  }

  runInNewContext(readFileSync('public/flowboard-sw.js', 'utf8'), context)

  return {
    indexedDB,
    showNotification,
    async dispatch(type, event = {}) {
      const pending: Promise<unknown>[] = []
      const dispatchedEvent = {
        ...event,
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise)
        },
      }

      for (const handler of handlers[type] ?? []) handler(dispatchedEvent)
      await Promise.all(pending)
    },
  }
}

function openDatabase(
  indexedDB: IDBFactory,
  name: string,
  storeName: string,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName)) {
        request.result.createObjectStore(storeName)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function readValue(
  indexedDB: IDBFactory,
  name: string,
  storeName: string,
  key: string,
): Promise<unknown> {
  const database = await openDatabase(indexedDB, name, storeName)
  return new Promise((resolve, reject) => {
    const request = database.transaction(storeName).objectStore(storeName).get(key)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function inspectDatabaseSchema(
  indexedDB: IDBFactory,
  name: string,
): Promise<{ version: number; stores: string[] }> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => {
      const database = request.result
      const schema = { version: database.version, stores: Array.from(database.objectStoreNames) }
      database.close()
      resolve(schema)
    }
    request.onerror = () => reject(request.error)
  })
}

function restoreProperty(target: object, key: string, descriptor: PropertyDescriptor | undefined) {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor)
  } else {
    Reflect.deleteProperty(target, key)
  }
}

async function writeValue(
  indexedDB: IDBFactory,
  name: string,
  storeName: string,
  key: string,
  value: unknown,
): Promise<void> {
  const database = await openDatabase(indexedDB, name, storeName)
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(storeName, 'readwrite')
    transaction.objectStore(storeName).put(value, key)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
  })
}

describe('Flowboard service worker notifications', () => {
  it('persists notification state and filters scheduled pushes at the worker boundary', async () => {
    const worker = createWorkerHarness()
    const state = {
      enabled: true,
      beforeResetEnabled: true,
      resetEnabled: true,
      subscriptionId: 'subscription-1',
      beforeResetRevision: 'before-reset-1',
      resetRevision: 'reset-1',
    }
    const payload = {
      title: 'NTE Flowboard',
      body: 'unused',
      tag: 'flowboard-before-reset',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      issuedAt: new Date().toISOString(),
      notificationType: 'before-reset',
      subscriptionId: 'subscription-1',
      ruleRevisions: { beforeReset: 'before-reset-1', reset: 'reset-1' },
      locale: 'zh-CN',
      cycles: ['daily', 'weekly'],
    }

    await worker.dispatch('message', { data: { type: 'notification-state', state } })
    expect(
      await readValue(worker.indexedDB, NOTIFICATION_DB_NAME, 'state', 'current'),
    ).toMatchObject(state)

    await worker.dispatch('push', { data: { json: () => payload } })
    expect(worker.showNotification).toHaveBeenCalledWith('NTE Flowboard', {
      body: '每日和每周还有未完成事项，请在重置前完成',
      tag: 'flowboard-before-reset',
      renotify: false,
      data: { url: 'https://flowboard.example/' },
    })

    for (const nextState of [
      { ...state, enabled: false },
      { ...state, subscriptionId: 'subscription-2' },
      { ...state, beforeResetRevision: 'before-reset-2' },
    ]) {
      await worker.dispatch('message', {
        data: { type: 'notification-state', state: nextState },
      })
      await worker.dispatch('push', { data: { json: () => payload } })
    }

    expect(worker.showNotification).toHaveBeenCalledOnce()
  })

  it('renotifies test pushes when notification state is unavailable', async () => {
    const worker = createWorkerHarness({
      indexedDB: {
        open: () => {
          throw new Error('IndexedDB unavailable')
        },
      } as unknown as IDBFactory,
    })
    const payload = {
      title: 'NTE Flowboard',
      body: 'Test notification delivered.',
      tag: 'flowboard-test',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      issuedAt: new Date().toISOString(),
      notificationType: 'test',
      subscriptionId: 'subscription-1',
      ruleRevisions: { beforeReset: 'before-reset-1', reset: 'reset-1' },
      locale: 'en-US',
      cycles: [],
    }

    await worker.dispatch('push', { data: { json: () => payload } })
    await worker.dispatch('push', { data: { json: () => payload } })

    expect(worker.showNotification).toHaveBeenCalledTimes(2)
    expect(worker.showNotification).toHaveBeenNthCalledWith(
      2,
      'NTE Flowboard',
      expect.objectContaining({ tag: 'flowboard-test', renotify: true }),
    )
  })

  it('rejects malformed notification payloads at the worker boundary', async () => {
    const worker = createWorkerHarness()
    const validPayload = {
      title: 'NTE Flowboard',
      body: 'unused',
      tag: 'flowboard-before-reset',
      expiresAt: '2026-08-09T16:00:00.000Z',
      issuedAt: '2026-08-09T15:00:00.000Z',
      notificationType: 'before-reset',
      locale: 'en-US',
      subscriptionId: 'subscription-1',
      ruleRevisions: { beforeReset: 'before-reset-1', reset: 'reset-1' },
      cycles: ['daily'],
    }
    const invalidPayloads: unknown[] = [
      null,
      'not-an-object',
      [validPayload],
      { ...validPayload, notificationType: 'unknown' },
      { ...validPayload, locale: 'fr-FR' },
      { ...validPayload, cycles: ['yearly'] },
      { ...validPayload, expiresAt: '2026-02-30T16:00:00.000Z' },
      { ...validPayload, issuedAt: '2026-08-09' },
      { ...validPayload, cycleExpiresAt: { daily: 'not-a-date' } },
      { ...validPayload, cycleExpiresAt: [] },
    ]

    for (const payload of invalidPayloads) {
      await worker.dispatch('push', { data: { json: () => payload } })
    }

    expect(worker.showNotification).not.toHaveBeenCalled()
  })

  it('accepts a legacy scheduled push without locale and defaults to Chinese', async () => {
    const worker = createWorkerHarness()
    await worker.dispatch('message', {
      data: {
        type: 'notification-state',
        state: {
          enabled: true,
          beforeResetEnabled: true,
          resetEnabled: true,
          subscriptionId: 'subscription-1',
          beforeResetRevision: 'before-reset-1',
          resetRevision: 'reset-1',
        },
      },
    })

    const payload = {
      title: 'NTE Flowboard',
      body: 'unused',
      tag: 'flowboard-before-reset',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      issuedAt: new Date().toISOString(),
      notificationType: 'before-reset',
      subscriptionId: 'subscription-1',
      ruleRevisions: { beforeReset: 'before-reset-1', reset: 'reset-1' },
      cycles: ['daily'],
    }

    await worker.dispatch('push', { data: { json: () => payload } })

    expect(worker.showNotification).toHaveBeenCalledWith('NTE Flowboard', {
      body: '每日还有未完成事项，请在重置前完成',
      tag: 'flowboard-before-reset',
      renotify: false,
      data: { url: 'https://flowboard.example/' },
    })
  })

  it('processes a cloud sync event and persists the conditional result', async () => {
    const indexedDB = new IDBFactory()
    const serviceWorker = new EventTarget()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker })
    const register = vi.fn().mockResolvedValue(undefined)
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register },
    } as unknown as ServiceWorkerRegistration)
    const postMessage = vi.fn((data: unknown) => {
      serviceWorker.dispatchEvent(new MessageEvent('message', { data }))
    })
    const clients = {
      matchAll: vi.fn().mockResolvedValue([{ postMessage }]),
    }
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ outcome: 'applied', updated_at: '2026-08-05T02:00:00.000Z' }],
    })
    const worker = createWorkerHarness({ indexedDB, clients, fetch })
    const adapter = createBrowserBackgroundSyncAdapter()
    const listener = vi.fn()
    const unsubscribe = adapter.subscribeResults(listener)
    const data = structuredClone(DEFAULT_CHECKLIST_DATA)
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data,
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      operations: [],
    })

    expect(staged.registration).toBe('ready')
    expect(register).toHaveBeenCalledWith('flowboard-cloud-sync')
    expect(await inspectDatabaseSchema(indexedDB, BACKGROUND_DB_NAME)).toEqual({
      version: 1,
      stores: ['sync'],
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(fetch).toHaveBeenCalledWith(
      'https://project.supabase.co/rest/v1/rpc/upsert_sync_if_unchanged',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          apikey: 'publishable-key',
          Authorization: 'Bearer publishable-key',
        }),
        body: JSON.stringify({
          p_data: JSON.stringify(data, null, 2),
          p_expected_updated_at: '2026-08-05T01:00:00.000Z',
        }),
      }),
    )
    await expect(adapter.load()).resolves.toEqual({
      pending: null,
      lastResult: {
        status: 'applied',
        changeId: staged.changeId,
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        updatedAt: '2026-08-05T02:00:00.000Z',
        operationVersion: 2,
      },
    })
    expect(postMessage).toHaveBeenCalledWith({
      type: 'flowboard-background-sync-result',
      result: { status: 'applied', updatedAt: '2026-08-05T02:00:00.000Z' },
    })
    expect(listener).toHaveBeenCalledOnce()
    unsubscribe()

    await worker.dispatch('sync', { tag: 'unrelated-sync' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('keeps a new page’s edit out of a second sync by the previous worker', async () => {
    const indexedDB = new IDBFactory()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    const register = vi.fn().mockResolvedValue(undefined)
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register },
    } as unknown as ServiceWorkerRegistration)
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const target = {
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: config.anonKey,
    }
    const initialUpdatedAt = '2026-08-05T01:00:00.000000Z'
    const reorderedUpdatedAt = '2026-08-05T01:00:00.000900Z'
    const editedUpdatedAt = '2026-08-05T01:00:00.001000Z'
    const initialData = {
      ...structuredClone(DEFAULT_CHECKLIST_DATA),
      daily: structuredClone(DEFAULT_CHECKLIST_DATA.daily.slice(0, 3)),
    }
    const [firstItem, secondItem, thirdItem] = initialData.daily
    const reorderedIds = [firstItem.id, thirdItem.id, secondItem.id]
    const reorderedData = {
      ...initialData,
      daily: [firstItem, thirdItem, secondItem].map((item, index) => ({
        ...item,
        order: index + 1,
      })),
    }
    const legacyPending = {
      ...target,
      id: 'previous-worker-reorder',
      data: reorderedData,
      expectedUpdatedAt: initialUpdatedAt,
      operationVersion: 1,
      operations: [
        {
          version: 1,
          transition: {
            kind: 'reorder-item',
            cycle: 'daily',
            activeId: secondItem.id,
            overId: thirdItem.id,
          },
        },
      ],
      status: 'pending',
      queuedAt: initialUpdatedAt,
    } satisfies NonNullable<BackgroundSyncStoredState['pending']>
    await writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
      pending: legacyPending,
      lastResult: null,
    } satisfies BackgroundSyncStoredState)

    let cloud = { data: initialData, updatedAt: initialUpdatedAt }
    const writeCloud = vi.fn((data: ChecklistData, expectedUpdatedAt: string | null) => {
      if (expectedUpdatedAt !== cloud.updatedAt) {
        return { outcome: 'conflict', updatedAt: cloud.updatedAt } as const
      }
      cloud = {
        data: structuredClone(data),
        updatedAt: cloud.updatedAt === initialUpdatedAt ? reorderedUpdatedAt : editedUpdatedAt,
      }
      return { outcome: 'applied', updatedAt: cloud.updatedAt } as const
    })
    const readLegacy = () =>
      readValue(
        indexedDB,
        LEGACY_BACKGROUND_DB_NAME,
        'sync',
        'current',
      ) as Promise<BackgroundSyncStoredState>
    const dispatchLegacySync = async (holdReply?: () => Promise<void>) => {
      const { pending: sent } = await readLegacy()
      if (!sent || sent.status === 'conflict') return
      const result = writeCloud(sent.data, sent.expectedUpdatedAt)
      expect(result.outcome).toBe('applied')
      await holdReply?.()
      const { pending: current } = await readLegacy()
      if (
        !current ||
        current.supabaseUrl !== sent.supabaseUrl ||
        current.publishableKey !== sent.publishableKey
      ) {
        return
      }
      await writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
        pending:
          current.id === sent.id ? null : { ...current, expectedUpdatedAt: result.updatedAt },
        lastResult: {
          status: 'applied',
          changeId: sent.id,
          supabaseUrl: sent.supabaseUrl,
          publishableKey: sent.publishableKey,
          updatedAt: result.updatedAt,
          operationVersion: sent.operationVersion,
        },
      } satisfies BackgroundSyncStoredState)
    }

    const background = createBrowserBackgroundSyncAdapter()
    let releaseReply!: () => void
    const heldReply = new Promise<void>((resolve) => {
      releaseReply = resolve
    })
    const replyReached = vi.fn(() => heldReply)
    const firstSync = dispatchLegacySync(replyReached)
    const editedData = structuredClone(initialData)
    editedData.daily[0].isCompleted = true
    const stageEdit = () =>
      background.stage({
        config,
        data: editedData,
        expectedUpdatedAt: initialUpdatedAt,
        operationVersion: 1,
        operations: [
          {
            version: 1,
            transition: {
              kind: 'set-item-completed',
              cycle: 'daily',
              id: firstItem.id,
              isCompleted: true,
            },
          },
        ],
      })
    const staged = await (async () => {
      try {
        await vi.waitFor(() => expect(replyReached).toHaveBeenCalledOnce())
        expect(cloud.updatedAt).toBe(reorderedUpdatedAt)
        return await stageEdit()
      } finally {
        releaseReply()
        await firstSync
      }
    })()
    expect(staged.registration).toBe('ready')
    expect(register).toHaveBeenCalledExactlyOnceWith('flowboard-cloud-sync')

    await dispatchLegacySync()

    expect(cloud.data.daily.map(({ id }) => id)).toEqual(reorderedIds)
    expect(writeCloud).toHaveBeenCalledOnce()
    const preservedPending = (await background.load()).pending
    expect(preservedPending).toMatchObject({
      id: staged.changeId,
      data: editedData,
      expectedUpdatedAt: initialUpdatedAt,
    })
    expect(await readLegacy()).toMatchObject({
      pending: null,
      lastResult: { status: 'applied', changeId: legacyPending.id, updatedAt: reorderedUpdatedAt },
    })

    const legacyDatabase = await openDatabase(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync')
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = legacyDatabase.transaction('sync', 'readwrite')
        transaction.objectStore('sync').clear()
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      })
    } finally {
      legacyDatabase.close()
    }
    expect(await readLegacy()).toBeUndefined()
    expect((await background.load()).pending).toEqual(preservedPending)

    const controller = createChecklistController({
      initialData,
      adapter: createChecklistStorageAdapter(),
    })
    await controller.start()
    let cursor: CloudSyncCursor = {
      projectId: config.projectId,
      lastSeenAt: initialUpdatedAt,
      lastSuccessfulSyncAt: null,
    }
    const pull = vi.fn(async () => structuredClone(cloud))
    const synchronization = createCloudSynchronization({
      initialData: controller.getSnapshot(),
      syncPort: controller.syncPort,
      remote: {
        validate: async () => ({ ok: true }),
        supportsConditionalWrite: async () => true,
        pull,
        push: async (_config, data, options) => {
          const checklist = parseChecklistData(data)
          if (!checklist) throw new Error('Invalid checklist in page write')
          return writeCloud(checklist, options?.expectedUpdatedAt ?? null)
        },
        subscribe: () => null,
        reset: () => undefined,
        classifyError: String,
        isRetryableError: () => false,
      },
      background: createBrowserBackgroundSyncAdapter(),
      metadata: {
        loadConfig: () => config,
        saveConfig: () => undefined,
        clearConfig: () => true,
        loadCursor: () => cursor,
        saveCursor: (next) => {
          cursor = next
          return true
        },
      },
      runtime: createBrowserCloudSynchronizationRuntime(),
    })
    try {
      synchronization.start()
      await vi.waitFor(() => {
        expect(cursor.lastSeenAt).toBe(editedUpdatedAt)
        expect(controller.syncPort.captureSnapshot().operations).toEqual([])
        expect(synchronization.getSnapshot().syncStatus).toBe('connected')
      })
      expect(pull).toHaveBeenCalled()
      expect(cloud.data.daily.map(({ id }) => id)).toEqual(reorderedIds)
      expect(cloud.data.daily.find(({ id }) => id === firstItem.id)?.isCompleted).toBe(true)
      expect(writeCloud).toHaveBeenCalledTimes(2)
      expect(writeCloud).toHaveBeenNthCalledWith(2, expect.anything(), reorderedUpdatedAt)
      await expect(background.load()).resolves.toMatchObject({ pending: null })
    } finally {
      synchronization.stop()
      controller.stop()
    }
  })

  it.each([
    { source: 'a delayed worker notification', mode: 'worker' },
    { source: 'a pull after the newer receipt is consumed', mode: 'cross-tab' },
    { source: 'an older snapshot in the same millisecond as the receipt', mode: 'stale-pull' },
    { source: 'storage delivered first and then an unrelated edit', mode: 'storage-edit' },
    { source: 'another edit staged in the same tab before confirmation', mode: 'same-tab' },
    { source: 'a delayed notification while another tab has queued an edit', mode: 'in-flight' },
    { source: 'Realtime before the committed worker reply', mode: 'before-reply' },
    { source: 'Realtime before the previous worker reply', mode: 'previous-worker' },
    {
      source: 'an edit staged before the previous worker reply',
      mode: 'previous-worker-with-pending',
    },
    {
      source: 'another tab staging after the previous worker records an applied result',
      mode: 'staged-after-previous-worker-result',
    },
    {
      source: 'an independent edit before a delayed previous worker reply',
      mode: 'previous-worker-peer-edit',
    },
    {
      source: 'an independent edit before a delayed previous worker reply with another tab queued',
      mode: 'previous-worker-peer-and-tab-edit',
    },
    {
      source: 'another tab staging before the first pull and previous worker reply',
      mode: 'previous-worker-tab-edit-before-pull',
    },
    { source: 'restoring an unsent pre-upgrade queue', mode: 'pre-upgrade-unsent' },
    { source: 'restoring a pre-upgrade queue with a matching snapshot', mode: 'pre-upgrade-match' },
    {
      source: 'a new edit while an older snapshot waits for manual recovery',
      mode: 'pre-upgrade-manual-snapshot',
    },
    {
      source: 'a recovery snapshot saved again before another tab stages an edit',
      mode: 'pre-upgrade-replaced-manual-snapshot',
    },
    {
      source: 'direct recovery of a legacy snapshot with a task missing from the current Checklist',
      mode: 'pre-upgrade-direct-manual-snapshot',
    },
    {
      source: 'a recovery snapshot kept separate from a completion of another tab’s edit',
      mode: 'pre-upgrade-replaced-manual-snapshot-cross-tab-completion',
    },
    {
      source: 'a recovery snapshot retried after the conflicting remote row is deleted',
      mode: 'pre-upgrade-replaced-manual-snapshot-null-conflict',
    },
    {
      source: 'a storage event after another tab completes the protected reorder snapshot',
      mode: 'pre-upgrade-reorder-recovered-by-another-tab',
    },
    { source: 'restoring a pre-upgrade queue after an independent edit', mode: 'pre-upgrade-peer' },
    {
      source: 'reopening after three tabs add items with storage events during an upgrade conflict',
      mode: 'pre-upgrade-peer-multitab-with-storage',
    },
    {
      source:
        'reopening after three tabs add items without storage events during an upgrade conflict',
      mode: 'pre-upgrade-peer-multitab-without-storage',
    },
    {
      source: 'reopening after three tabs add items and startup closes during queue hydration',
      mode: 'pre-upgrade-peer-multitab-close-on-hydrate',
    },
    {
      source: 'reopening after three tabs add items and the first replay write conflicts',
      mode: 'pre-upgrade-peer-multitab-cas-conflict',
    },
    {
      source: 'restoring a pre-upgrade queue rebased by a different receipt',
      mode: 'pre-upgrade-rebased',
    },
    {
      source: 'restoring a pre-upgrade queue whose replay differs at the same timestamp',
      mode: 'pre-upgrade-rebased-without-receipt',
    },
    { source: 'Realtime after the worker loses the committed reply', mode: 'lost-reply' },
    {
      source: 'a peer edit after the worker loses the committed reply body',
      mode: 'lost-reply-with-peer',
    },
    {
      source: 'two lost worker replies when only the first batch matches',
      mode: 'two-lost-replies',
    },
    {
      source: 'an edit after reopening with an unresolved worker reply',
      mode: 'reopen-after-lost-reply',
    },
    {
      source: 'an edit after confirming only the first of two unknown batches',
      mode: 'reopen-after-partial-confirmation',
    },
    {
      source: 'an edit when only completions remain uncertain after confirming the reorder',
      mode: 'reopen-with-unknown-completion',
    },
    {
      source: 'a new edit while startup reads another tab’s queue',
      mode: 'cold-start',
    },
    { source: 'a shared worker receipt read by the source tab last', mode: 'source-last' },
    { source: 'a shared worker receipt read by the adopting tab last', mode: 'adopter-last' },
    {
      source: 'a foreground edit queued behind another tab’s reorder',
      mode: 'resume-shared-queue-foreground',
    },
    {
      source: 'reconnecting an open tab with an edit queued behind another tab’s reorder',
      mode: 'resume-shared-queue-online',
    },
    {
      source: 'manual sync from a tab with an empty journal and a shared reorder',
      mode: 'resume-shared-queue-manual',
    },
    {
      source: 'a terminal Worker error before manually retrying the shared queue',
      mode: 'resume-shared-queue-terminal-error',
    },
    { source: 'a foreground CAS acknowledged after an unrelated stage', mode: 'foreground-cas' },
    {
      source: 'a pull before an acknowledged foreground CAS reply after an unrelated stage',
      mode: 'foreground-cas-pull-first',
    },
    {
      source: 'a shared replay read waiting for the foreground receipt',
      mode: 'foreground-cas-with-lock',
    },
    {
      source: 'a shared replay read after the foreground page stops',
      mode: 'foreground-cas-stopped',
    },
    { source: 'a reopened page after two consecutive worker uploads', mode: 'reopen' },
    {
      source: 'a reopened page with the second worker upload still queued',
      mode: 'reopen-pending',
    },
  ])('keeps a completed reorder on $source', async ({ mode }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const indexedDB = new IDBFactory()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    const locks = createLockHarness()
    const stagesEditBeforeLegacyReply = mode === 'previous-worker-with-pending'
    const stagesAfterLegacyReceipt = mode === 'staged-after-previous-worker-result'
    const queuesAnotherTabBeforeFirstPull = mode === 'previous-worker-tab-edit-before-pull'
    const queuesAnotherTabBeforeLegacyReply =
      mode === 'previous-worker-peer-and-tab-edit' || queuesAnotherTabBeforeFirstPull
    const hasPeerEditBeforeLegacyReply =
      mode === 'previous-worker-peer-edit' || queuesAnotherTabBeforeLegacyReply
    const usesLegacyWorker =
      mode === 'previous-worker' ||
      stagesEditBeforeLegacyReply ||
      stagesAfterLegacyReceipt ||
      hasPeerEditBeforeLegacyReply
    const restoresLegacyQueue = mode.startsWith('pre-upgrade-')
    const reopensAfterSavingRecovery = mode.startsWith('pre-upgrade-replaced-manual-snapshot')
    const recoversSnapshotDirectly = mode === 'pre-upgrade-direct-manual-snapshot'
    const snapshotHasExclusiveTask =
      recoversSnapshotDirectly || mode === 'pre-upgrade-replaced-manual-snapshot'
    const settlesRecoveryAcrossTabs = mode === 'pre-upgrade-reorder-recovered-by-another-tab'
    const completesPeerEditDuringRecovery =
      mode === 'pre-upgrade-replaced-manual-snapshot-cross-tab-completion'
    const deletesRemoteAfterRecoveryConflict =
      mode === 'pre-upgrade-replaced-manual-snapshot-null-conflict'
    const stagesEditsInThreeTabs = mode.startsWith('pre-upgrade-peer-multitab-')
    const reopensAfterLostReply = mode === 'reopen-after-lost-reply'
    const reopensAfterPartialConfirmation = mode === 'reopen-after-partial-confirmation'
    const reopensWithUnknownCompletion = mode === 'reopen-with-unknown-completion'
    const hasTwoUnknownReplies =
      mode === 'two-lost-replies' || reopensAfterPartialConfirmation || reopensWithUnknownCompletion
    const losesFetchReply = mode === 'lost-reply' || hasTwoUnknownReplies || reopensAfterLostReply
    const losesWorkerReply = losesFetchReply || mode === 'lost-reply-with-peer'
    const waitsForWorkerReply = mode === 'before-reply' || losesWorkerReply
    const resumesSharedQueue = mode.startsWith('resume-shared-queue-')
    const hasConsecutiveReorders =
      waitsForWorkerReply || usesLegacyWorker || restoresLegacyQueue || resumesSharedQueue
    const sharesReceipt = mode === 'source-last' || mode === 'adopter-last'
    const pullsBeforeForegroundReply = mode === 'foreground-cas-pull-first'
    const stopsBeforeForegroundReply = mode === 'foreground-cas-stopped'
    const waitsForForegroundReceipt =
      mode === 'foreground-cas-with-lock' || stopsBeforeForegroundReply
    const foregroundCas =
      mode === 'foreground-cas' || pullsBeforeForegroundReply || waitsForForegroundReceipt
    const startsCold = mode === 'cold-start' || sharesReceipt || foregroundCas
    const reopensBeforeNextUpload = mode === 'reopen-pending'
    const reopensPage = mode === 'reopen' || reopensBeforeNextUpload
    const withPageLocks =
      hasConsecutiveReorders || reopensPage || sharesReceipt || waitsForForegroundReceipt
    if (stagesEditBeforeLegacyReply) {
      Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
    }
    if (withPageLocks || foregroundCas) {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: withPageLocks ? locks : undefined,
      })
    }
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)

    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const initialData = {
      ...structuredClone(DEFAULT_CHECKLIST_DATA),
      daily: structuredClone(DEFAULT_CHECKLIST_DATA.daily.slice(0, hasConsecutiveReorders ? 3 : 2)),
    }
    const initialUpdatedAt = '2026-08-05T00:59:59.000000Z'
    const reorderedUpdatedAt = '2026-08-05T01:00:00.000900Z'
    const editedUpdatedAt = '2026-08-05T01:00:00.001000Z'
    let cloud = { data: initialData, updatedAt: initialUpdatedAt }
    let cloudRowExists = true
    let nextRestartMicroseconds = 2_000
    const messages: unknown[] = []
    const writeCloud = vi.fn((data: ChecklistData, expectedUpdatedAt: string | null) => {
      const currentUpdatedAt = cloudRowExists ? cloud.updatedAt : null
      if (expectedUpdatedAt !== currentUpdatedAt) {
        return { outcome: 'conflict', updatedAt: currentUpdatedAt } as const
      }
      let updatedAt =
        currentUpdatedAt === initialUpdatedAt || currentUpdatedAt === null
          ? reorderedUpdatedAt
          : editedUpdatedAt
      if (
        (stagesEditsInThreeTabs || completesPeerEditDuringRecovery) &&
        cloud.updatedAt >= editedUpdatedAt
      ) {
        const fractionalSeconds = String(nextRestartMicroseconds++).padStart(6, '0')
        updatedAt = `2026-08-05T01:00:00.${fractionalSeconds}Z`
      }
      cloud = {
        data: structuredClone(data),
        updatedAt,
      }
      cloudRowExists = true
      return { outcome: 'applied', updatedAt: cloud.updatedAt } as const
    })
    const writeFromWorker: typeof globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        p_data: string
        p_expected_updated_at: string | null
      }
      const { outcome, updatedAt } = writeCloud(
        JSON.parse(body.p_data) as ChecklistData,
        body.p_expected_updated_at,
      )
      return new Response(JSON.stringify([{ outcome, updated_at: updatedAt }]))
    }
    const fetch = vi.fn(writeFromWorker)
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      locks:
        waitsForWorkerReply || reopensPage || sharesReceipt || resumesSharedQueue
          ? locks
          : undefined,
      clients: {
        matchAll: async () => [{ postMessage: (data: unknown) => messages.push(data) }],
      },
    })
    const pull = vi.fn(async () => (cloudRowExists ? structuredClone(cloud) : null))
    const remote: CloudSynchronizationRemoteAdapter = {
      validate: async () => ({ ok: true }),
      supportsConditionalWrite: async () => true,
      pull,
      push: vi.fn(async (_config, data, options) => {
        if (mode !== 'same-tab' && mode !== 'cold-start' && !withPageLocks && !foregroundCas) {
          throw new Error('Unexpected page write')
        }
        const checklist = parseChecklistData(data)
        if (!checklist) throw new Error('Invalid checklist in page write')
        return writeCloud(checklist, options?.expectedUpdatedAt ?? null)
      }),
      subscribe: () => null,
      reset: () => undefined,
      classifyError: String,
      isRetryableError: () => false,
    }

    async function startTab({
      holdStartupReplay,
      lastSeenAt = initialUpdatedAt,
    }: { holdStartupReplay?: () => Promise<void>; lastSeenAt?: string } = {}) {
      const serviceWorker = new EventTarget()
      const storageEvents = new EventTarget()
      const activate = () => {
        Object.defineProperty(navigator, 'serviceWorker', {
          configurable: true,
          value: serviceWorker,
        })
      }
      const controller = createChecklistController({
        initialData: structuredClone(initialData),
        adapter: createChecklistStorageAdapter(),
      })
      const addEventListener = window.addEventListener.bind(window)
      const storageListener = vi
        .spyOn(window, 'addEventListener')
        .mockImplementation((type, listener, options) => {
          if (type === 'storage') {
            storageEvents.addEventListener(type, listener, options)
          } else {
            addEventListener(type, listener, options)
          }
        })
      try {
        await controller.start()
      } finally {
        storageListener.mockRestore()
      }
      const background = createBrowserBackgroundSyncAdapter()
      if (holdStartupReplay) {
        const loadForReplay = background.loadForReplay!
        vi.spyOn(background, 'loadForReplay').mockImplementationOnce(async (...args) => {
          const stored = await loadForReplay(...args)
          await holdStartupReplay()
          return stored
        })
      }
      const onCrossTab = vi.fn<(event: CloudSyncRuntimeEvent) => void>()
      const onRealtime = vi.fn<() => void>()
      let cursor: CloudSyncCursor = {
        projectId: config.projectId,
        lastSeenAt,
        lastSuccessfulSyncAt: null,
      }
      const synchronization = createCloudSynchronization({
        initialData: controller.getSnapshot(),
        syncPort: controller.syncPort,
        remote: {
          ...remote,
          subscribe: (_config, listener) => {
            if (!hasConsecutiveReorders && !sharesReceipt) return null
            onRealtime.mockImplementation(listener)
            return () => onRealtime.mockReset()
          },
        },
        background,
        metadata: {
          loadConfig: () => config,
          saveConfig: () => undefined,
          clearConfig: () => true,
          loadCursor: () => cursor,
          saveCursor: (next) => {
            cursor = next
            return true
          },
        },
        runtime: {
          ...createBrowserCloudSynchronizationRuntime(),
          subscribeCrossTab: (listener) => {
            onCrossTab.mockImplementation(listener)
            return () => onCrossTab.mockReset()
          },
        },
      })
      const unsubscribe = controller.subscribe(() => {
        const { data, operations } = controller.syncPort.captureSnapshot()
        const pendingOperationVersion = operations.reduce<number | null>(
          (latest, operation) => Math.max(latest ?? 0, operation.version),
          null,
        )
        void Promise.resolve().then(() => {
          synchronization.updateLocalData(data, pendingOperationVersion)
        })
      })
      synchronization.updateLocalData(controller.getSnapshot(), null)
      const start = () => {
        activate()
        synchronization.start()
      }
      if (!holdStartupReplay) start()
      return {
        start,
        controller,
        background,
        synchronization,
        onCrossTab,
        onRealtime,
        getCursor: () => cursor,
        deliver: (data: unknown) =>
          serviceWorker.dispatchEvent(new MessageEvent('message', { data })),
        deliverStorage: () =>
          storageEvents.dispatchEvent(
            new StorageEvent('storage', {
              key: CHECKLIST_STORAGE_KEY,
              newValue: localStorage.getItem(CHECKLIST_STORAGE_KEY),
            }),
          ),
        stop: () => {
          activate()
          synchronization.stop()
          unsubscribe()
          controller.stop()
        },
      }
    }

    const [firstItem, secondItem, thirdItem] = initialData.daily
    const reorderedIds = hasConsecutiveReorders
      ? [firstItem.id, thirdItem.id, secondItem.id]
      : [secondItem.id, firstItem.id]
    const dailyIds = (data: ChecklistData) => data.daily.map((item) => item.id)
    const isFirstItemCompleted = (data: ChecklistData) =>
      data.daily.find(({ id }) => id === firstItem.id)?.isCompleted === true
    const completeFirstItemInCloud = () => {
      const data = structuredClone(cloud.data)
      data.daily.find(({ id }) => id === firstItem.id)!.isCompleted = true
      expect(writeCloud(data, reorderedUpdatedAt)).toEqual({
        outcome: 'applied',
        updatedAt: editedUpdatedAt,
      })
      return data
    }

    if (
      mode === 'pre-upgrade-manual-snapshot' ||
      recoversSnapshotDirectly ||
      reopensAfterSavingRecovery ||
      settlesRecoveryAcrossTabs
    ) {
      const target = {
        supabaseUrl: `https://${config.projectId}.supabase.co`,
        publishableKey: config.anonKey,
      }
      const snapshotOnlyId = 'only-in-legacy-recovery-snapshot'
      const snapshotOnlyText = 'Manual recovery only'
      const manualItems = [{ ...firstItem, text: snapshotOnlyText }]
      if (settlesRecoveryAcrossTabs) manualItems.push(...initialData.daily.slice(1))
      const manualSnapshot = {
        ...target,
        id: 'pre-upgrade-manual-snapshot',
        data: {
          ...initialData,
          daily: snapshotHasExclusiveTask
            ? [
                ...initialData.daily,
                { ...firstItem, id: snapshotOnlyId, text: 'Saved before the upgrade', order: 3 },
              ]
            : manualItems,
        },
        expectedUpdatedAt: null,
        operationVersion: 1,
        operations: [],
        status: 'conflict',
        queuedAt: initialUpdatedAt,
      } satisfies NonNullable<BackgroundSyncStoredState['pending']>
      const conflict = {
        ...target,
        changeId: manualSnapshot.id,
        operationVersion: manualSnapshot.operationVersion,
        status: 'conflict',
        updatedAt: initialUpdatedAt,
      }
      const saveLegacySnapshot = () =>
        writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
          pending: manualSnapshot,
          lastResult: conflict,
        })
      if (settlesRecoveryAcrossTabs || recoversSnapshotDirectly) await saveLegacySnapshot()
      const editingTab = await startTab()
      let batchId: string
      try {
        await vi.waitFor(() => {
          expect(editingTab.synchronization.getSnapshot().syncStatus).toBe('connected')
        })
        if (!settlesRecoveryAcrossTabs && !recoversSnapshotDirectly) await saveLegacySnapshot()
        await expect(editingTab.background.load([], config)).resolves.toMatchObject({
          pending: { ...manualSnapshot, legacy: true },
          lastResult: conflict,
        })
        if (recoversSnapshotDirectly) {
          const expectedIds = [...dailyIds(initialData), snapshotOnlyId]
          await vi.waitFor(() => {
            expect(editingTab.synchronization.getSnapshot().recoveryStatus).toBe('conflict')
          })
          expect(dailyIds(editingTab.controller.getSnapshot())).not.toContain(snapshotOnlyId)
          await expect(editingTab.synchronization.recoverPending()).resolves.toEqual({ ok: true })
          expect(writeCloud).toHaveBeenCalledOnce()
          expect(writeCloud.mock.calls[0][1]).toBe(initialUpdatedAt)
          const settled = await editingTab.background.load([], config)
          expect(settled.pending).toBeNull()
          expect(settled.backlog ?? []).toEqual([])
          expect.soft(dailyIds(cloud.data)).toEqual(expectedIds)
          await editingTab.controller.flush()
          editingTab.stop()

          const reopened = await startTab({ lastSeenAt: cloud.updatedAt })
          try {
            await vi.waitFor(() => {
              expect(reopened.synchronization.getSnapshot()).toMatchObject({
                syncStatus: 'connected',
                recoveryStatus: 'none',
              })
            })
            expect(dailyIds(reopened.controller.getSnapshot())).toEqual(expectedIds)
            expect(writeCloud).toHaveBeenCalledOnce()
          } finally {
            reopened.stop()
          }
          return
        }
        if (settlesRecoveryAcrossTabs) {
          const sourceTab = editingTab
          sourceTab.controller.reorderItem('daily', firstItem.id, secondItem.id)
          sourceTab.controller.reorderItem('daily', secondItem.id, thirdItem.id)
          const recoveryId = await vi.waitFor(async () => {
            const { pending } = await sourceTab.background.load([], config)
            expect(pending).toMatchObject({ manualRecovery: true, operations: [] })
            expect(dailyIds(pending!.data)).toEqual(reorderedIds)
            return pending!.id
          })
          await sourceTab.controller.flush()

          const completingTab = await startTab()
          try {
            await vi.waitFor(() => {
              expect(completingTab.synchronization.getSnapshot()).toMatchObject({
                recoveryStatus: 'conflict',
                recoveryRemoteUpdatedAt: initialUpdatedAt,
              })
            })
            await expect(completingTab.synchronization.recoverPending()).resolves.toEqual({
              ok: true,
            })
            await completingTab.controller.flush()
            expect(dailyIds(cloud.data)).toEqual(reorderedIds)
            expect(cloud.data.daily.find(({ id }) => id === firstItem.id)?.text).toBe(
              snapshotOnlyText,
            )
            expect(writeCloud).toHaveBeenCalledOnce()
            expect(writeCloud.mock.calls[0][1]).toBe(initialUpdatedAt)
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toHaveLength(2)
            await expect(sourceTab.background.load([recoveryId], config)).resolves.toMatchObject({
              appliedResults: [{ changeId: recoveryId, updatedAt: reorderedUpdatedAt }],
            })

            const observedOrders: string[][] = []
            const unsubscribe = sourceTab.controller.subscribe(() => {
              observedOrders.push(dailyIds(sourceTab.controller.getSnapshot()))
            })
            try {
              sourceTab.deliverStorage()
              await vi.waitFor(() => expect(observedOrders.length).toBeGreaterThan(0))
              expect(observedOrders).toEqual(observedOrders.map(() => reorderedIds))
              expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
              await sourceTab.controller.flush()
              expect(writeCloud).toHaveBeenCalledOnce()
            } finally {
              unsubscribe()
            }
          } finally {
            completingTab.stop()
            sourceTab.stop()
          }

          const reopened = await startTab({ lastSeenAt: reorderedUpdatedAt })
          try {
            await vi.waitFor(() => {
              expect(reopened.synchronization.getSnapshot()).toMatchObject({
                syncStatus: 'connected',
                recoveryStatus: 'none',
              })
            })
            expect(dailyIds(reopened.controller.getSnapshot())).toEqual(reorderedIds)
            reopened.controller.toggleItem('daily', firstItem.id)
            await vi.advanceTimersByTimeAsync(0)
            await expect(reopened.synchronization.syncNow()).resolves.toEqual({ ok: true })
            expect(writeCloud).toHaveBeenCalledTimes(2)
            expect(dailyIds(cloud.data)).toEqual(reorderedIds)
            expect(isFirstItemCompleted(cloud.data)).toBe(true)
          } finally {
            reopened.stop()
          }
          return
        }
        if (reopensAfterSavingRecovery) {
          const recoveryTab = await startTab()
          let reopenedTab: Awaited<ReturnType<typeof startTab>> | undefined
          const recoveryEdit = 'edit-during-manual-recovery'
          const ordinaryEdit = 'ordinary-edit-in-the-other-tab'
          const isOrdinaryEditCompleted = (data: ChecklistData) =>
            data.daily.find(({ id }) => id === ordinaryEdit)?.isCompleted === true
          try {
            await vi.waitFor(() => {
              expect(recoveryTab.synchronization.getSnapshot().recoveryStatus).toBe('conflict')
            })
            if (snapshotHasExclusiveTask) {
              expect(dailyIds(recoveryTab.controller.getSnapshot())).not.toContain(snapshotOnlyId)
            }
            recoveryTab.controller.addItem('daily', {
              ...secondItem,
              id: recoveryEdit,
              text: recoveryEdit,
            })
            const replacement = await vi.waitFor(async () => {
              const { pending } = await recoveryTab.background.load([], config)
              expect(pending?.id).not.toBe(manualSnapshot.id)
              expect(pending?.operations).toEqual([])
              expect(dailyIds(pending!.data)).toContain(recoveryEdit)
              return pending!
            })
            await recoveryTab.controller.flush()
            editingTab.deliverStorage()
            await vi.waitFor(() => {
              expect(dailyIds(editingTab.controller.getSnapshot())).toContain(recoveryEdit)
            })
            editingTab.controller.addItem('daily', {
              ...secondItem,
              id: ordinaryEdit,
              text: ordinaryEdit,
            })
            const staged = await vi.waitFor(async () => {
              const { pending, backlog } = await editingTab.background.load([], config)
              const ordinary = [pending, ...(backlog ?? [])].find(
                (batch) => batch?.operations.length === 1,
              )
              expect(ordinary?.operations.map(({ transition }) => transition.kind)).toEqual([
                'add-item',
              ])
              expect(dailyIds(ordinary!.data)).toEqual(
                expect.arrayContaining([recoveryEdit, ordinaryEdit]),
              )
              return ordinary!
            })
            await editingTab.controller.flush()
            let completionId: string | undefined
            if (completesPeerEditDuringRecovery) {
              recoveryTab.deliverStorage()
              await vi.waitFor(() => {
                expect(dailyIds(recoveryTab.controller.getSnapshot())).toContain(ordinaryEdit)
              })
              recoveryTab.controller.toggleItem('daily', ordinaryEdit)
              completionId = await vi.waitFor(async () => {
                const { pending, backlog } = await recoveryTab.background.load([], config)
                expect(pending).toMatchObject({ id: replacement.id, data: replacement.data })
                expect(backlog).toEqual([
                  expect.objectContaining({ id: staged.id }),
                  expect.objectContaining({
                    operations: [
                      expect.objectContaining({
                        transition: {
                          kind: 'set-item-completed',
                          cycle: 'daily',
                          id: ordinaryEdit,
                          isCompleted: true,
                        },
                      }),
                    ],
                  }),
                ])
                return backlog![1].id
              })
              await recoveryTab.controller.flush()
            }
            expect(writeCloud).not.toHaveBeenCalled()
            recoveryTab.stop()
            editingTab.stop()

            let reopened = await startTab()
            reopenedTab = reopened
            await vi.waitFor(() => {
              expect(reopened.synchronization.getSnapshot().syncStatus).toBe('connected')
            })
            const stored = await reopened.background.load([], config)
            const batches = [stored.pending, ...(stored.backlog ?? [])]
            expect(batches).toContainEqual(
              expect.objectContaining({ id: replacement.id, data: replacement.data }),
            )
            expect(batches).toContainEqual(
              expect.objectContaining({ id: staged.id, operations: staged.operations }),
            )
            if (completionId) expect(batches[batches.length - 1]?.id).toBe(completionId)
            expect(reopened.synchronization.getSnapshot().recoveryStatus).not.toBe('none')
            await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
            expect(writeCloud).not.toHaveBeenCalled()
            expect(dailyIds(reopened.controller.getSnapshot())).toEqual(
              expect.arrayContaining([recoveryEdit, ordinaryEdit]),
            )

            const recoveryBaselines: Array<string | null> = [initialUpdatedAt]
            if (deletesRemoteAfterRecoveryConflict) {
              const conflictUpdatedAt = '2026-08-05T01:00:00.000800Z'
              cloud = { ...cloud, updatedAt: conflictUpdatedAt }
              await expect(reopened.synchronization.recoverPending()).resolves.toMatchObject({
                ok: false,
              })
              expect(reopened.synchronization.getSnapshot()).toMatchObject({
                recoveryStatus: 'conflict',
                recoveryRemoteUpdatedAt: conflictUpdatedAt,
              })
              cloudRowExists = false
              await expect(reopened.synchronization.recoverPending()).resolves.toMatchObject({
                ok: false,
              })
              expect(reopened.synchronization.getSnapshot()).toMatchObject({
                recoveryStatus: 'conflict',
                recoveryRemoteUpdatedAt: null,
              })
              reopened.stop()
              reopened = await startTab({ lastSeenAt: conflictUpdatedAt })
              reopenedTab = reopened
              await vi.waitFor(() => {
                expect(reopened.synchronization.getSnapshot()).toMatchObject({
                  syncStatus: 'connected',
                  recoveryStatus: 'conflict',
                  recoveryRemoteUpdatedAt: null,
                })
              })
              await expect(reopened.background.load([], config)).resolves.toMatchObject({
                pending: {
                  id: replacement.id,
                  expectedUpdatedAt: manualSnapshot.expectedUpdatedAt,
                },
                lastResult: { changeId: replacement.id, status: 'conflict', updatedAt: null },
                backlog: [{ id: staged.id }],
              })
              recoveryBaselines.push(conflictUpdatedAt, null)
            }

            await expect(reopened.synchronization.recoverPending()).resolves.toEqual({ ok: true })
            const recoveredIds = [...dailyIds(replacement.data), ordinaryEdit]
            const expectedWrites = [
              ...recoveryBaselines.map((expectedUpdatedAt) => ({
                daily: dailyIds(replacement.data),
                expectedUpdatedAt,
                completed: false,
              })),
              { daily: recoveredIds, expectedUpdatedAt: reorderedUpdatedAt, completed: false },
              ...(completionId
                ? [{ daily: recoveredIds, expectedUpdatedAt: editedUpdatedAt, completed: true }]
                : []),
            ]
            await vi.waitFor(async () => {
              expect(writeCloud).toHaveBeenCalledTimes(expectedWrites.length)
              expect(reopened.synchronization.getSnapshot().recoveryStatus).toBe('none')
              expect(dailyIds(reopened.controller.getSnapshot())).toEqual(recoveredIds)
              const resolved = await reopened.background.load([], config)
              expect(resolved.pending).toBeNull()
              expect(resolved.backlog ?? []).toEqual([])
            })
            expect(
              writeCloud.mock.calls.map(([data, expectedUpdatedAt]) => ({
                daily: dailyIds(data),
                expectedUpdatedAt,
                completed: isOrdinaryEditCompleted(data),
              })),
            ).toEqual(expectedWrites)
            expect(dailyIds(cloud.data)).toEqual(recoveredIds)
            const expectedRetainedIds = [
              ...dailyIds(initialData),
              snapshotOnlyId,
              recoveryEdit,
              ordinaryEdit,
            ]
            if (snapshotHasExclusiveTask) {
              expect.soft(dailyIds(cloud.data).sort()).toEqual(expectedRetainedIds.sort())
            }
            await reopened.controller.flush()
            expect(reopened.getCursor().lastSeenAt).toBe(cloud.updatedAt)
            reopened.stop()

            const settled = await startTab({ lastSeenAt: cloud.updatedAt })
            reopenedTab = settled
            await vi.waitFor(() => {
              expect(settled.synchronization.getSnapshot()).toMatchObject({
                syncStatus: 'connected',
                recoveryStatus: 'none',
              })
            })
            expect(dailyIds(settled.controller.getSnapshot())).toEqual(recoveredIds)
            if (snapshotHasExclusiveTask) {
              expect(dailyIds(settled.controller.getSnapshot()).sort()).toEqual(
                expectedRetainedIds.sort(),
              )
            }
            expect(isOrdinaryEditCompleted(settled.controller.getSnapshot())).toBe(
              Boolean(completionId),
            )
            expect(writeCloud).toHaveBeenCalledTimes(expectedWrites.length)
          } finally {
            reopenedTab?.stop()
            recoveryTab.stop()
          }
          return
        }
        editingTab.controller.reorderItem('daily', firstItem.id, secondItem.id)
        editingTab.controller.reorderItem('daily', secondItem.id, thirdItem.id)
        batchId = await vi.waitFor(async () => {
          const { pending } = await editingTab.background.load([], config)
          expect(pending?.operations).toHaveLength(2)
          return pending!.id
        })

        await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
        expect(fetch).toHaveBeenCalledOnce()
        expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
          p_expected_updated_at: initialUpdatedAt,
        })
        expect(dailyIds(cloud.data)).toEqual(reorderedIds)
        expect(cloud.data.daily.find(({ id }) => id === firstItem.id)?.text).toBe(firstItem.text)
        expect(cloud.updatedAt).toBe(reorderedUpdatedAt)
        await editingTab.controller.flush()
      } finally {
        editingTab.stop()
      }
      const reopenedTab = await startTab({ lastSeenAt: reorderedUpdatedAt })
      try {
        await vi.waitFor(() => {
          expect(reopenedTab.synchronization.getSnapshot()).toMatchObject({
            recoveryStatus: 'conflict',
            recoveryRemoteUpdatedAt: initialUpdatedAt,
          })
        })
        const stored = await reopenedTab.background.load([batchId], config)
        expect(stored).toMatchObject({
          pending: { ...manualSnapshot, legacy: true },
          lastResult: conflict,
          appliedResults: [{ changeId: batchId, updatedAt: reorderedUpdatedAt }],
        })
        await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
        expect(fetch).toHaveBeenCalledOnce()
        expect(remote.push).not.toHaveBeenCalled()
      } finally {
        reopenedTab.stop()
      }
      return
    }

    if (restoresLegacyQueue) {
      const isUnsent = mode === 'pre-upgrade-unsent'
      const hasPeerEdit = mode === 'pre-upgrade-peer' || stagesEditsInThreeTabs
      const hasForeignReceipt = mode === 'pre-upgrade-rebased'
      const lacksRebaseReceipt = mode === 'pre-upgrade-rebased-without-receipt'
      const pendingWouldBeUnsafe = hasPeerEdit || hasForeignReceipt || lacksRebaseReceipt
      const previousChecklist = createChecklistController({
        initialData: structuredClone(initialData),
        adapter: createChecklistStorageAdapter(),
      })
      await previousChecklist.start()
      previousChecklist.reorderItem('daily', firstItem.id, secondItem.id)
      previousChecklist.reorderItem('daily', secondItem.id, thirdItem.id)
      const pending = {
        ...previousChecklist.syncPort.captureSnapshot(),
        id: 'pre-upgrade-reorder',
        supabaseUrl: `https://${config.projectId}.supabase.co`,
        publishableKey: config.anonKey,
        expectedUpdatedAt:
          hasForeignReceipt || lacksRebaseReceipt ? reorderedUpdatedAt : initialUpdatedAt,
        status: 'pending',
        queuedAt: initialUpdatedAt,
      } satisfies NonNullable<BackgroundSyncStoredState['pending']>
      await previousChecklist.flush()
      previousChecklist.stop()
      expect(pending.operations).toHaveLength(2)
      expect(dailyIds(pending.data)).toEqual(reorderedIds)
      await writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
        pending,
        lastResult: hasForeignReceipt
          ? {
              status: 'applied',
              changeId: 'pre-upgrade-foreign-batch',
              supabaseUrl: pending.supabaseUrl,
              publishableKey: pending.publishableKey,
              updatedAt: reorderedUpdatedAt,
              operationVersion: 1,
            }
          : null,
      } satisfies BackgroundSyncStoredState)

      if (!isUnsent) {
        const remoteData = structuredClone(hasForeignReceipt ? initialData : pending.data)
        if (lacksRebaseReceipt) remoteData.daily[0].isCompleted = true
        expect(writeCloud(remoteData, initialUpdatedAt)).toEqual({
          outcome: 'applied',
          updatedAt: reorderedUpdatedAt,
        })
      }
      if (hasPeerEdit) completeFirstItemInCloud()
      const cloudBeforeRestore = structuredClone(cloud)

      const reopenedTab = await startTab()
      const openedTabs = [reopenedTab]
      try {
        await vi.waitFor(() => {
          expect(reopenedTab.synchronization.getSnapshot().syncStatus).toBe('connected')
          if (!pendingWouldBeUnsafe)
            expect(reopenedTab.getCursor().lastSeenAt).toBe(reorderedUpdatedAt)
        })
        await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

        if (pendingWouldBeUnsafe) {
          expect(cloud).toEqual(cloudBeforeRestore)
          expect(remote.push).not.toHaveBeenCalled()
          expect(reopenedTab.getCursor()).toEqual({
            projectId: config.projectId,
            lastSeenAt: initialUpdatedAt,
            lastSuccessfulSyncAt: null,
          })
          expect(reopenedTab.synchronization.getSnapshot()).toMatchObject({
            backgroundSyncStatus: 'conflict',
            hasPendingLocalChanges: true,
          })
          expect(reopenedTab.controller.syncPort.captureSnapshot().operations).toEqual(
            pending.operations,
          )
          expect((await reopenedTab.background.load()).pending).toMatchObject({
            ...pending,
            legacy: true,
          })
          if (stagesEditsInThreeTabs) {
            const receivesStorageEvents = mode === 'pre-upgrade-peer-multitab-with-storage'
            const closesDuringHydration = mode === 'pre-upgrade-peer-multitab-close-on-hydrate'
            const conflictsDuringReplay = mode === 'pre-upgrade-peer-multitab-cas-conflict'
            const editIds = [
              'addition-from-first-tab',
              'addition-from-second-tab',
              'addition-from-third-tab',
            ]
            for (const _editId of editIds.slice(1)) {
              const tab = await startTab()
              openedTabs.push(tab)
              await vi.waitFor(() => {
                expect(tab.synchronization.getSnapshot().backgroundSyncStatus).toBe('conflict')
              })
            }
            for (const [tabIndex, tab] of openedTabs.entries()) {
              const editId = editIds[tabIndex]
              tab.controller.addItem('daily', { ...secondItem, id: editId, text: editId })
              await vi.waitFor(async () => {
                const staged = (await tab.background.load([], config)).pending
                expect(staged?.operations).toContainEqual(
                  expect.objectContaining({
                    transition: expect.objectContaining({
                      kind: 'add-item',
                      item: expect.objectContaining({ id: editId }),
                    }),
                  }),
                )
              })
              await tab.controller.flush()
              if (receivesStorageEvents) {
                for (const otherTab of openedTabs.filter((entry) => entry !== tab)) {
                  otherTab.deliverStorage()
                  await vi.waitFor(() => {
                    expect(dailyIds(otherTab.controller.getSnapshot())).toContain(editId)
                  })
                }
              }
            }
            for (const [tabIndex, tab] of openedTabs.entries()) {
              const visibleEdits = dailyIds(tab.controller.getSnapshot()).filter((itemId) =>
                editIds.includes(itemId),
              )
              expect(visibleEdits.sort()).toEqual(
                receivesStorageEvents ? [...editIds].sort() : [editIds[tabIndex]],
              )
              tab.stop()
            }
            expect(cloud).toEqual(cloudBeforeRestore)
            expect(remote.push).not.toHaveBeenCalled()

            await writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
              pending: null,
              lastResult: {
                status: 'applied',
                changeId: pending.id,
                supabaseUrl: pending.supabaseUrl,
                publishableKey: pending.publishableKey,
                updatedAt: reorderedUpdatedAt,
                operationVersion: pending.operationVersion,
              },
            } satisfies BackgroundSyncStoredState)

            const queuedBeforeRestart = await reopenedTab.background.load([], config)
            let releaseStartupReplay!: () => void
            const heldStartupReplay = new Promise<void>((resolve) => {
              releaseStartupReplay = resolve
            })
            const holdStartupReplay = vi.fn(() => heldStartupReplay)
            const firstRestart = await startTab(
              closesDuringHydration ? { holdStartupReplay } : undefined,
            )
            openedTabs.push(firstRestart)
            if (closesDuringHydration) {
              firstRestart.start()
              const opening = firstRestart.synchronization.syncNow()
              try {
                await vi.waitFor(() => expect(holdStartupReplay).toHaveBeenCalledOnce())
              } finally {
                firstRestart.stop()
                releaseStartupReplay()
              }
              await expect(opening).resolves.toEqual({ ok: false, error: 'cancelled' })
              expect(remote.push).not.toHaveBeenCalled()
              expect(cloud).toEqual(cloudBeforeRestore)
              await expect(firstRestart.background.load([], config)).resolves.toEqual(
                queuedBeforeRestart,
              )
            } else if (conflictsDuringReplay) {
              const peerEdit = structuredClone(cloud.data)
              peerEdit.daily.find(({ id }) => id === thirdItem.id)!.isCompleted = true
              vi.mocked(remote.push).mockImplementationOnce(async (_config, data, options) => {
                expect(writeCloud(peerEdit, cloudBeforeRestore.updatedAt).outcome).toBe('applied')
                const checklist = parseChecklistData(data)
                if (!checklist) throw new Error('Invalid checklist in page write')
                const result = writeCloud(checklist, options?.expectedUpdatedAt ?? null)
                expect(result.outcome).toBe('conflict')
                return result
              })

              await expect(firstRestart.synchronization.syncNow()).resolves.toMatchObject({
                ok: false,
              })
              expect(firstRestart.synchronization.getSnapshot()).toMatchObject({
                syncStatus: 'connected',
                backgroundSyncStatus: 'conflict',
                hasPendingLocalChanges: true,
              })
              expect(remote.push).toHaveBeenCalledOnce()
              expect(cloud.data).toEqual(peerEdit)
              const afterConflict = await firstRestart.background.load([], config)
              const journal = ({
                id,
                operations,
              }: NonNullable<BackgroundSyncStoredState['pending']>) => ({ id, operations })
              expect(afterConflict.pending && journal(afterConflict.pending)).toEqual(
                queuedBeforeRestart.pending && journal(queuedBeforeRestart.pending),
              )
              expect(afterConflict.backlog?.map(journal)).toEqual(
                queuedBeforeRestart.backlog?.map(journal),
              )
              expect(afterConflict.inFlightChangeIds ?? []).toEqual([])
              firstRestart.stop()
            } else {
              await expect(firstRestart.synchronization.syncNow()).resolves.toEqual({ ok: true })
              expect(dailyIds(firstRestart.controller.getSnapshot()).slice(0, 3)).toEqual(
                reorderedIds,
              )
              expect(dailyIds(firstRestart.controller.getSnapshot()).slice(3).sort()).toEqual(
                [...editIds].sort(),
              )
              expect(dailyIds(cloud.data).slice(0, 3)).toEqual(reorderedIds)
              expect(dailyIds(cloud.data).slice(3).sort()).toEqual([...editIds].sort())
              expect(isFirstItemCompleted(cloud.data)).toBe(true)
              const settled = await firstRestart.background.load([], config)
              expect(settled.pending).toBeNull()
              expect(settled.backlog ?? []).toEqual([])
              await firstRestart.controller.flush()
              firstRestart.stop()
            }

            const secondRestart = await startTab()
            openedTabs.push(secondRestart)
            await expect(secondRestart.synchronization.syncNow()).resolves.toEqual({ ok: true })
            expect(dailyIds(cloud.data).slice(0, 3)).toEqual(reorderedIds)
            expect(isFirstItemCompleted(cloud.data)).toBe(true)
            if (conflictsDuringReplay) {
              expect(cloud.data.daily.find(({ id }) => id === thirdItem.id)?.isCompleted).toBe(true)
            }
            expect(dailyIds(secondRestart.controller.getSnapshot())).toEqual(dailyIds(cloud.data))
            expect(dailyIds(cloud.data).slice(3).sort()).toEqual([...editIds].sort())
            const settled = await secondRestart.background.load([], config)
            expect(settled.pending).toBeNull()
            expect(settled.backlog ?? []).toEqual([])
          }
          if (hasForeignReceipt) {
            reopenedTab.controller.toggleItem('daily', firstItem.id)
            const continued = await vi.waitFor(async () => {
              const { pending: next } = await reopenedTab.background.load()
              expect(next?.operations.map(({ transition }) => transition.kind)).toEqual([
                'reorder-item',
                'reorder-item',
                'set-item-completed',
              ])
              return next
            })
            await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
            await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

            expect(fetch).not.toHaveBeenCalled()
            expect(remote.push).not.toHaveBeenCalled()
            expect(cloud).toEqual(cloudBeforeRestore)
            expect((await reopenedTab.background.load()).pending?.operations).toEqual(
              continued?.operations,
            )
            expect(reopenedTab.synchronization.getSnapshot()).toMatchObject({
              backgroundSyncStatus: 'conflict',
              hasPendingLocalChanges: true,
            })
          }
        } else {
          expect(dailyIds(cloud.data)).toEqual(reorderedIds)
          expect(isFirstItemCompleted(cloud.data)).toBe(false)
          expect(cloud.updatedAt).toBe(reorderedUpdatedAt)
          expect(dailyIds(reopenedTab.controller.getSnapshot())).toEqual(reorderedIds)
          expect(reopenedTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          await expect(
            createBrowserBackgroundSyncAdapter().load([pending.id], config),
          ).resolves.toMatchObject({ pending: null })
          if (isUnsent) {
            expect(remote.push).toHaveBeenCalledExactlyOnceWith(
              config,
              expect.anything(),
              expect.objectContaining({ expectedUpdatedAt: initialUpdatedAt }),
            )
          } else {
            expect(remote.push).not.toHaveBeenCalled()
          }
        }
      } finally {
        for (const tab of openedTabs) tab.stop()
      }
      return
    }

    if (resumesSharedQueue) {
      const hasArchivedError = mode === 'resume-shared-queue-terminal-error'
      const sourceTab = await startTab()
      const editingTab = await startTab()
      try {
        await vi.waitFor(() => {
          expect(sourceTab.synchronization.getSnapshot().syncStatus).toBe('connected')
          expect(editingTab.synchronization.getSnapshot().syncStatus).toBe('connected')
        })
        sourceTab.controller.reorderItem('daily', firstItem.id, secondItem.id)
        sourceTab.controller.reorderItem('daily', secondItem.id, thirdItem.id)
        const reorderBatch = await vi.waitFor(async () => {
          const { pending } = await sourceTab.background.load([], config)
          expect(pending?.operations).toHaveLength(2)
          return pending!
        })
        if (mode === 'resume-shared-queue-manual') {
          await sourceTab.controller.flush()
          sourceTab.stop()
          expect(dailyIds(editingTab.controller.getSnapshot())).toEqual(dailyIds(initialData))
          expect(editingTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          expect(remote.push).not.toHaveBeenCalled()

          const push = vi.mocked(remote.push)
          const writeFromPage = push.getMockImplementation()!
          push.mockImplementationOnce(async (...args) => {
            await expect(
              editingTab.background.load([reorderBatch.id], config),
            ).resolves.toMatchObject({
              pending: { id: reorderBatch.id },
              inFlightChangeIds: [reorderBatch.id],
            })
            expect(editingTab.controller.syncPort.captureSnapshot().operations).toEqual([])
            return writeFromPage(...args)
          })

          await expect(editingTab.synchronization.syncNow()).resolves.toEqual({ ok: true })
          expect(editingTab.getCursor().lastSeenAt).toBe(reorderedUpdatedAt)
          expect(dailyIds(editingTab.controller.getSnapshot())).toEqual(reorderedIds)
          expect(editingTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          expect(dailyIds(cloud.data)).toEqual(reorderedIds)
          await expect(
            editingTab.background.load([reorderBatch.id], config),
          ).resolves.toMatchObject({
            pending: null,
            appliedResults: [
              { changeId: reorderBatch.id, status: 'applied', updatedAt: reorderedUpdatedAt },
            ],
          })

          await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
          await expect(editingTab.synchronization.syncNow()).resolves.toEqual({ ok: true })
          expect(push).toHaveBeenCalledExactlyOnceWith(
            config,
            expect.anything(),
            expect.objectContaining({ expectedUpdatedAt: initialUpdatedAt }),
          )
          return
        }
        if (hasArchivedError) {
          fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
          await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
          expect(fetch).toHaveBeenCalledOnce()
          await expect(sourceTab.background.load([], config)).resolves.toMatchObject({
            pending: reorderBatch,
            lastResult: { status: 'error', changeId: reorderBatch.id },
          })
        }

        const addedItemId = 'addition-from-open-tab'
        editingTab.controller.addItem('daily', {
          ...secondItem,
          id: addedItemId,
          text: addedItemId,
          order: 0,
        })
        await vi.waitFor(async () => {
          expect(await editingTab.background.load([], config)).toMatchObject({
            pending: {
              data: { daily: editingTab.controller.getSnapshot().daily },
              operations: [{ transition: { kind: 'add-item', item: { id: addedItemId } } }],
            },
            backlog: [reorderBatch],
          })
        })
        await sourceTab.controller.flush()
        sourceTab.stop()
        expect(remote.push).not.toHaveBeenCalled()
        expect(cloud.updatedAt).toBe(initialUpdatedAt)
        expect(dailyIds(editingTab.controller.getSnapshot())).toEqual([
          ...dailyIds(initialData),
          addedItemId,
        ])

        if (mode === 'resume-shared-queue-online') {
          window.dispatchEvent(new Event('online'))
        } else {
          await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
        }
        if (hasArchivedError) {
          await vi.waitFor(() => {
            expect(editingTab.synchronization.getSnapshot().backgroundSyncStatus).toMatch(
              /^(error|conflict)$/,
            )
          })
          await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
          await expect(editingTab.background.load([], config)).resolves.toMatchObject({
            pending: {
              operations: [{ transition: { kind: 'add-item', item: { id: addedItemId } } }],
            },
            backlog: [reorderBatch],
            backlogResults: [{ status: 'error', changeId: reorderBatch.id }],
          })
          expect(remote.push).not.toHaveBeenCalled()
          expect(cloud.updatedAt).toBe(initialUpdatedAt)
          expect(editingTab.synchronization.getSnapshot()).toMatchObject({
            syncStatus: 'connected',
            backgroundSyncStatus: 'error',
            hasPendingLocalChanges: true,
          })

          await expect(editingTab.synchronization.syncNow()).resolves.toEqual({ ok: true })
        }
        const expectedIds = [...reorderedIds, addedItemId]
        await vi.waitFor(() => {
          expect(editingTab.getCursor().lastSeenAt).toBe(editedUpdatedAt)
          expect(editingTab.synchronization.getSnapshot()).toMatchObject({
            syncStatus: 'connected',
            hasPendingLocalChanges: false,
          })
          expect(dailyIds(editingTab.controller.getSnapshot())).toEqual(expectedIds)
        })
        await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
        const settled = await editingTab.background.load([], config)
        expect(settled.pending).toBeNull()
        expect(settled.backlog ?? []).toEqual([])
        expect(dailyIds(cloud.data)).toEqual(expectedIds)
        expect(
          vi.mocked(remote.push).mock.calls.map(([, data, options]) => ({
            expectedUpdatedAt: options?.expectedUpdatedAt,
            itemIds: parseChecklistData(data)?.daily.map(({ id }) => id),
          })),
        ).toEqual([
          { expectedUpdatedAt: initialUpdatedAt, itemIds: reorderedIds },
          { expectedUpdatedAt: reorderedUpdatedAt, itemIds: expectedIds },
        ])
      } finally {
        sourceTab.stop()
        editingTab.stop()
      }
      return
    }

    const sourceTab = await startTab()
    let resumeStartupReplay!: () => void
    const heldStartupReplay = new Promise<void>((resolve) => {
      resumeStartupReplay = resolve
    })
    const holdStartupReplay = vi.fn(() => heldStartupReplay)
    const otherTab = await startTab(startsCold ? { holdStartupReplay } : undefined)

    const expectUnresolvedAfterReopen = async (tab: Awaited<ReturnType<typeof startTab>>) => {
      const { operations } = tab.controller.syncPort.captureSnapshot()
      const lastSeenAt = tab.getCursor().lastSeenAt ?? initialUpdatedAt
      const queued = await vi.waitFor(async () => {
        const pending = (await tab.background.load()).pending
        expect(pending?.operations).toEqual(operations)
        return pending!
      })
      expect(queued.expectedUpdatedAt).toBe(initialUpdatedAt)
      const expectedCloud = structuredClone(cloud)
      await tab.controller.flush()
      tab.stop()

      const reopenedTab = await startTab({ lastSeenAt })
      try {
        await vi.advanceTimersByTimeAsync(0)
        await vi.waitFor(() => {
          expect(reopenedTab.synchronization.getSnapshot().syncStatus).toBe('connected')
        })
        expect(dailyIds(cloud.data)).toEqual(dailyIds(expectedCloud.data))
        expect(cloud).toEqual(expectedCloud)
        expect(remote.push).not.toHaveBeenCalled()
        expect(reopenedTab.getCursor().lastSeenAt).toBe(lastSeenAt)
        expect(reopenedTab.synchronization.getSnapshot()).toMatchObject({
          backgroundSyncStatus: 'conflict',
          hasPendingLocalChanges: true,
        })
        expect(reopenedTab.controller.syncPort.captureSnapshot().operations).toEqual(
          queued.operations,
        )
        expect(dailyIds(reopenedTab.controller.getSnapshot())).toEqual(dailyIds(queued.data))
        expect(isFirstItemCompleted(reopenedTab.controller.getSnapshot())).toBe(true)
        expect((await reopenedTab.background.load()).pending).toEqual(queued)
      } finally {
        reopenedTab.stop()
      }
    }

    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.waitFor(() => {
        expect(sourceTab.synchronization.getSnapshot().syncStatus).toBe('connected')
        if (!startsCold) {
          expect(otherTab.synchronization.getSnapshot().syncStatus).toBe('connected')
        }
      })
      sourceTab.controller.reorderItem('daily', firstItem.id, secondItem.id)
      if (hasConsecutiveReorders) {
        sourceTab.controller.reorderItem('daily', secondItem.id, thirdItem.id)
      }
      await vi.waitFor(async () => {
        const operationCount = hasConsecutiveReorders ? 2 : 1
        expect((await sourceTab.background.load()).pending?.operations).toHaveLength(operationCount)
      })
      if (startsCold) {
        let resumeSourceWrite!: () => void
        const heldSourceWrite = new Promise<void>((resolve) => {
          resumeSourceWrite = resolve
        })
        const push = vi.mocked(remote.push)
        let resumeStartupPull!: () => void
        const heldStartupPull = new Promise<void>((resolve) => {
          resumeStartupPull = resolve
        })
        const startupPull = vi.fn(async () => {
          await heldStartupPull
          return structuredClone(cloud)
        })
        try {
          let sourceSync: ReturnType<typeof sourceTab.synchronization.syncNow> | undefined
          if (foregroundCas) {
            const writeFromPage = push.getMockImplementation()!
            push.mockImplementationOnce(async (...args) => {
              const result = await writeFromPage(...args)
              await heldSourceWrite
              return result
            })
            sourceSync = sourceTab.synchronization.syncNow()
            await vi.waitFor(() => {
              expect(push).toHaveBeenCalledOnce()
              expect(cloud.updatedAt).toBe(reorderedUpdatedAt)
            })
          }
          if (!waitsForForegroundReceipt) {
            pull.mockImplementationOnce(startupPull)
            otherTab.start()
            await vi.advanceTimersByTimeAsync(0)
            await vi.waitFor(() => expect(holdStartupReplay).toHaveBeenCalledOnce())
            if (mode === 'cold-start') {
              otherTab.controller.toggleItem('daily', firstItem.id)
              await vi.advanceTimersByTimeAsync(0)
              await otherTab.background.load()
            }
            resumeStartupReplay()
            await vi.waitFor(() => expect(startupPull).toHaveBeenCalledOnce())
          }

          if (sourceSync) {
            const { pending: sourceChange } = await sourceTab.background.load()
            if (!sourceChange) throw new Error('Missing staged foreground write')
            if (!waitsForForegroundReceipt) {
              expect(otherTab.controller.syncPort.captureSnapshot().operations).toEqual(
                sourceChange.operations,
              )
            }
            expect(dailyIds(cloud.data)).toEqual(reorderedIds)

            const peerData = structuredClone(cloud.data)
            peerData.daily.find(({ id }) => id === firstItem.id)!.isCompleted = true
            const peer = createBrowserBackgroundSyncAdapter()
            const { changeId: peerId } = await peer.stage({
              config,
              data: peerData,
              expectedUpdatedAt: reorderedUpdatedAt,
              operationVersion: 1,
              operations: [
                {
                  version: 1,
                  transition: {
                    kind: 'set-item-completed',
                    cycle: 'daily',
                    id: firstItem.id,
                    isCompleted: true,
                  },
                },
              ],
            })
            const { pending: peerPending } = await peer.load()
            expect(peerPending?.id).toBe(peerId)
            expect(peerPending?.predecessors).toBeUndefined()

            expect(writeCloud(peerData, reorderedUpdatedAt)).toEqual({
              outcome: 'applied',
              updatedAt: editedUpdatedAt,
            })
            if (pullsBeforeForegroundReply) {
              resumeStartupPull()
              await vi.waitFor(() => {
                expect(otherTab.synchronization.getSnapshot().syncStatus).toBe('connected')
              })
              expect(push).toHaveBeenCalledOnce()
              expect(otherTab.getCursor().lastSeenAt).toBe(initialUpdatedAt)
              expect(otherTab.controller.syncPort.captureSnapshot().operations).toEqual(
                sourceChange.operations,
              )
              expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
            }

            const tag = 'flowboard-cloud-sync'
            const grantedLocks = locks.grant.mock.calls.length
            const replay = waitsForForegroundReceipt
              ? peer.loadForReplay!([sourceChange.id], config)
              : null
            if (replay) {
              expect(locks.request).toHaveBeenLastCalledWith(
                tag,
                { mode: 'shared' },
                expect.any(Function),
              )
              expect(locks.grant).toHaveBeenLastCalledWith(tag, 'exclusive')
              await vi.advanceTimersByTimeAsync(0)
              expect(locks.grant).toHaveBeenCalledTimes(grantedLocks)
            }
            if (stopsBeforeForegroundReply) sourceTab.synchronization.stop()
            resumeSourceWrite()
            await expect(sourceSync).resolves.toEqual(
              stopsBeforeForegroundReply ? { ok: false, error: 'cancelled' } : { ok: true },
            )
            expect((await sourceTab.background.load()).pending).toEqual(peerPending)
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual(
              stopsBeforeForegroundReply ? sourceChange.operations : [],
            )
            if (replay) {
              await expect(replay).resolves.toMatchObject({
                pending: peerPending,
                appliedResults: [{ changeId: sourceChange.id, updatedAt: reorderedUpdatedAt }],
              })
              expect(locks.grant).toHaveBeenLastCalledWith(tag, 'shared')
              expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
              expect(push).toHaveBeenCalledOnce()
              return
            }
            if (pullsBeforeForegroundReply) {
              otherTab.onCrossTab({ type: 'sync-updated', updatedAt: reorderedUpdatedAt })
            } else {
              resumeStartupPull()
            }
            await vi.waitFor(() => {
              expect(otherTab.synchronization.getSnapshot().syncStatus).toBe('connected')
              expect(otherTab.getCursor().lastSeenAt).toBe(editedUpdatedAt)
              expect(otherTab.controller.syncPort.captureSnapshot().operations).toEqual([])
            })
            expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
            expect(otherTab.controller.getSnapshot()).toEqual(peerData)
            expect(push).toHaveBeenCalledOnce()
            return
          }
          await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
          expect(messages).toHaveLength(1)
          if (sharesReceipt) {
            const sourceLast = mode === 'source-last'
            const first = sourceLast ? otherTab : sourceTab
            const last = sourceLast ? sourceTab : otherTab
            const captured = sourceTab.controller.syncPort.captureSnapshot().operations
            expect(captured).toHaveLength(1)
            expect(otherTab.controller.syncPort.captureSnapshot().operations).toEqual(captured)
            expect(dailyIds(cloud.data)).toEqual(reorderedIds)

            first.deliver(messages[0])
            await vi.waitFor(() => {
              expect(first.controller.syncPort.captureSnapshot().operations).toEqual([])
            })
            await first.background.load()
            expect(last.controller.syncPort.captureSnapshot().operations).toEqual(captured)

            const peerData = structuredClone(cloud.data)
            peerData.daily.find(({ id }) => id === firstItem.id)!.isCompleted = true
            expect(writeCloud(peerData, reorderedUpdatedAt)).toEqual({
              outcome: 'applied',
              updatedAt: editedUpdatedAt,
            })
            resumeStartupPull()
            if (sourceLast) {
              await vi.waitFor(() => expect(otherTab.getCursor().lastSeenAt).toBe(editedUpdatedAt))
              sourceTab.onRealtime()
              await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
            }
            await vi.waitFor(() => {
              expect(last.getCursor().lastSeenAt).toBe(editedUpdatedAt)
              expect(last.synchronization.getSnapshot().syncStatus).toBe('connected')
              expect(last.controller.syncPort.captureSnapshot().operations).toEqual([])
            })
            expect(last.controller.getSnapshot()).toEqual(peerData)
            expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
            expect(remote.push).not.toHaveBeenCalled()
            return
          }
          otherTab.deliver(messages[0])
          await vi.advanceTimersByTimeAsync(0)
          await otherTab.background.load()

          const unconfirmed = otherTab.controller.syncPort.captureSnapshot().operations
          expect(unconfirmed.map(({ transition }) => transition.kind)).toEqual([
            ...(dailyIds(cloud.data)[0] === firstItem.id ? ['reorder-item'] : []),
            ...(!isFirstItemCompleted(cloud.data) ? ['set-item-completed'] : []),
          ])
        } finally {
          resumeSourceWrite()
          resumeStartupReplay()
          resumeStartupPull()
        }

        await vi.waitFor(() => {
          expect(otherTab.synchronization.getSnapshot().syncStatus).toBe('connected')
          expect(dailyIds(cloud.data)).toEqual(reorderedIds)
          expect(isFirstItemCompleted(cloud.data)).toBe(true)
          expect(otherTab.controller.syncPort.captureSnapshot().operations).toEqual([])
        })
        expect(dailyIds(otherTab.controller.getSnapshot())).toEqual(reorderedIds)
        expect(isFirstItemCompleted(otherTab.controller.getSnapshot())).toBe(true)
        return
      }
      if (usesLegacyWorker) {
        const readLegacyState = async () =>
          ((await readValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current')) as
            BackgroundSyncStoredState | undefined) ?? { pending: null, lastResult: null }
        const { pending, lastResult } = await sourceTab.background.load()
        if (!pending) throw new Error('Missing pending change for the previous worker')
        expect(lastResult).toBeNull()
        await writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
          pending,
          lastResult: null,
        } satisfies BackgroundSyncStoredState)
        await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
          pending: null,
          lastResult: null,
        } satisfies BackgroundSyncStoredState)
        const commit = writeCloud(pending.data, pending.expectedUpdatedAt)
        expect(commit).toEqual({ outcome: 'applied', updatedAt: reorderedUpdatedAt })
        expect(dailyIds(cloud.data)).toEqual(reorderedIds)
        const result = { status: 'applied', updatedAt: commit.updatedAt } as const
        const publishLegacyReceipt = () =>
          writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
            pending: null,
            lastResult: {
              ...result,
              changeId: pending.id,
              supabaseUrl: pending.supabaseUrl,
              publishableKey: pending.publishableKey,
              operationVersion: pending.operationVersion,
            },
          } satisfies BackgroundSyncStoredState)

        if (stagesAfterLegacyReceipt) {
          await publishLegacyReceipt()
          const committedCloud = structuredClone(cloud)
          otherTab.controller.toggleItem('daily', firstItem.id)
          const peerPending = await vi.waitFor(async () => {
            const next = await otherTab.background.load()
            expect(next.pending?.operations.map(({ transition }) => transition.kind)).toEqual([
              'set-item-completed',
            ])
            return next.pending
          })
          expect((await readLegacyState()).lastResult).toMatchObject({
            changeId: pending.id,
            status: 'applied',
            updatedAt: reorderedUpdatedAt,
          })

          sourceTab.onRealtime()
          await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
          await vi.waitFor(() => {
            expect(sourceTab.getCursor().lastSeenAt).not.toBe(initialUpdatedAt)
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          })
          expect(cloud).toEqual(committedCloud)
          expect(sourceTab.controller.getSnapshot()).toEqual(committedCloud.data)
          expect(sourceTab.getCursor().lastSeenAt).toBe(reorderedUpdatedAt)
          expect((await otherTab.background.load()).pending).toEqual(peerPending)
          expect(remote.push).not.toHaveBeenCalled()
          return
        }

        if (hasPeerEditBeforeLegacyReply) {
          const cursorBeforePeerEdit = sourceTab.getCursor()
          const peerData = completeFirstItemInCloud()
          let foreignPending: typeof pending | null = null
          const expectProtectedBeforeReply = async () => {
            expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
            expect(sourceTab.getCursor()).toEqual(cursorBeforePeerEdit)
            expect(sourceTab.synchronization.getSnapshot()).toMatchObject({
              backgroundSyncStatus: 'conflict',
              hasPendingLocalChanges: true,
            })
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual(
              pending.operations,
            )
            expect((await readLegacyState()).pending).toEqual(pending)
            if (foreignPending) {
              expect((await otherTab.background.load()).pending).toEqual(foreignPending)
            }
            expect(remote.push).not.toHaveBeenCalled()
          }
          const stageOtherTab = async () => {
            otherTab.controller.toggleItem('daily', secondItem.id)
            foreignPending = await vi.waitFor(async () => {
              const { pending: foreign } = await otherTab.background.load()
              expect(foreign?.id).not.toBe(pending.id)
              expect(foreign?.operations).toEqual(
                otherTab.controller.syncPort.captureSnapshot().operations,
              )
              return foreign
            })
            otherTab.stop()
          }
          const pullBeforeLegacyReply = async () => {
            const pullCount = pull.mock.calls.length
            sourceTab.onRealtime()
            await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
            await vi.waitFor(() => {
              expect(pull.mock.calls.length).toBeGreaterThan(pullCount)
              expect(sourceTab.synchronization.getSnapshot().syncStatus).toBe('connected')
            })
            await expectProtectedBeforeReply()
          }
          if (queuesAnotherTabBeforeFirstPull) await stageOtherTab()
          await pullBeforeLegacyReply()
          if (queuesAnotherTabBeforeLegacyReply && !queuesAnotherTabBeforeFirstPull) {
            await stageOtherTab()
            await pullBeforeLegacyReply()
          }

          await publishLegacyReceipt()
          sourceTab.deliver({ type: 'flowboard-background-sync-result', result })
          await vi.waitFor(() => {
            expect(sourceTab.getCursor().lastSeenAt).toBe(editedUpdatedAt)
            expect(sourceTab.controller.getSnapshot()).toEqual(peerData)
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
            expect(sourceTab.synchronization.getSnapshot()).toMatchObject({
              syncError: null,
              hasPendingLocalChanges: false,
            })
          })
          expect((await readLegacyState()).pending).toBeNull()
          if (foreignPending) {
            expect((await otherTab.background.load()).pending).toEqual(foreignPending)
          }
          expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
          expect(remote.push).not.toHaveBeenCalled()
          return
        }

        const captureOperationsAtWrite = vi.fn()
        let editedOperations: typeof pending.operations = []
        if (stagesEditBeforeLegacyReply) {
          sourceTab.controller.toggleItem('daily', firstItem.id)
          await vi.waitFor(async () => {
            const { pending: successor } = await sourceTab.background.load()
            expect(successor?.operations).toHaveLength(3)
            expect(successor && isFirstItemCompleted(successor.data)).toBe(true)
          })
          editedOperations = sourceTab.controller.syncPort.captureSnapshot().operations.slice(-1)
          const push = vi.mocked(remote.push)
          const writeFromPage = push.getMockImplementation()!
          push.mockImplementationOnce((...args) => {
            captureOperationsAtWrite(sourceTab.controller.syncPort.captureSnapshot().operations)
            return writeFromPage(...args)
          })
        }

        sourceTab.onRealtime()
        await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
        await vi.waitFor(() => {
          expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          expect(sourceTab.getCursor().lastSeenAt).not.toBe(initialUpdatedAt)
        })
        expect(dailyIds(cloud.data)).toEqual(reorderedIds)

        if ((await readLegacyState()).pending?.id === pending.id) {
          await publishLegacyReceipt()
        }
        sourceTab.deliver({ type: 'flowboard-background-sync-result', result })
        await vi.advanceTimersByTimeAsync(0)
        await sourceTab.background.load()
        expect(dailyIds(cloud.data)).toEqual(reorderedIds)
        expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
        if (stagesEditBeforeLegacyReply) {
          await vi.waitFor(() => expect(sourceTab.getCursor().lastSeenAt).toBe(editedUpdatedAt))
          expect(isFirstItemCompleted(cloud.data)).toBe(true)
          expect(isFirstItemCompleted(sourceTab.controller.getSnapshot())).toBe(true)
          expect(captureOperationsAtWrite).toHaveBeenCalledExactlyOnceWith(editedOperations)
          expect(remote.push).toHaveBeenCalledExactlyOnceWith(
            config,
            expect.anything(),
            expect.objectContaining({ expectedUpdatedAt: reorderedUpdatedAt }),
          )
        } else {
          expect(sourceTab.getCursor().lastSeenAt).toBe(reorderedUpdatedAt)
          expect(remote.push).not.toHaveBeenCalled()
        }
        return
      }
      if (reopensPage) {
        let finishRequest!: () => void
        const reply = new Promise<void>((resolve) => {
          finishRequest = resolve
        })
        fetch.mockImplementationOnce(async (input, init) => {
          const response = await writeFromWorker(input, init)
          await reply
          return response
        })
        const syncing = worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
        try {
          await vi.waitFor(() => expect(cloud.updatedAt).toBe(reorderedUpdatedAt))
          expect(dailyIds(cloud.data)).toEqual(reorderedIds)
          sourceTab.controller.toggleItem('daily', firstItem.id)
          await vi.waitFor(async () => {
            const pending = (await sourceTab.background.load()).pending
            expect(pending?.operations).toHaveLength(2)
            expect(pending && isFirstItemCompleted(pending.data)).toBe(true)
          })
          sourceTab.stop()
          otherTab.stop()
        } finally {
          finishRequest()
          await syncing
        }
        if (reopensBeforeNextUpload) {
          expect(isFirstItemCompleted(cloud.data)).toBe(false)
          expect((await sourceTab.background.load()).pending).not.toBeNull()
        } else {
          await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
        }

        const reopenedTab = await startTab()
        try {
          await vi.waitFor(() => expect(reopenedTab.getCursor().lastSeenAt).toBe(editedUpdatedAt))
          expect(dailyIds(reopenedTab.controller.getSnapshot())).toEqual(reorderedIds)
          expect(dailyIds(cloud.data)).toEqual(reorderedIds)
          expect(isFirstItemCompleted(reopenedTab.controller.getSnapshot())).toBe(true)
          expect(isFirstItemCompleted(cloud.data)).toBe(true)
          expect(reopenedTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          expect(fetch).toHaveBeenCalledTimes(reopensBeforeNextUpload ? 1 : 2)
          if (reopensBeforeNextUpload) {
            expect(remote.push).toHaveBeenCalledExactlyOnceWith(
              config,
              expect.anything(),
              expect.objectContaining({ expectedUpdatedAt: reorderedUpdatedAt }),
            )
          } else {
            expect(remote.push).not.toHaveBeenCalled()
          }
        } finally {
          reopenedTab.stop()
        }
        return
      }
      if (waitsForWorkerReply) {
        const pending = (await sourceTab.background.load()).pending!
        const changeId = pending.id
        let finishRequest!: () => void
        const delayedResponse = new Promise<void>((resolve) => {
          finishRequest = resolve
        })
        fetch.mockImplementationOnce(async (input, init) => {
          const response = await writeFromWorker(input, init)
          await delayedResponse
          if (losesFetchReply) {
            throw new TypeError('Simulated lost response')
          }
          if (mode === 'lost-reply-with-peer') {
            vi.spyOn(response, 'json').mockRejectedValueOnce(new TypeError('Simulated lost body'))
          }
          return response
        })
        const syncing = worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
        const workerResult = syncing.catch((error: unknown) => error)
        try {
          await vi.waitFor(() => expect(cloud.updatedAt).toBe(reorderedUpdatedAt))
          expect(dailyIds(cloud.data)).toEqual(reorderedIds)
          const committedCloud = structuredClone(cloud)
          const tag = 'flowboard-cloud-sync'
          expect(locks.grant).toHaveBeenCalledWith(tag, 'exclusive')
          expect(await sourceTab.background.load([changeId], config)).toMatchObject({
            inFlightChangeIds: [changeId],
          })
          expect(messages).toEqual([])

          if (hasTwoUnknownReplies) {
            finishRequest()
            expect(await workerResult).toMatchObject({ message: 'Background sync request failed' })
            if (reopensAfterPartialConfirmation) {
              sourceTab.controller.reorderItem('daily', firstItem.id, thirdItem.id)
            } else {
              const completedItem = reopensWithUnknownCompletion ? secondItem : firstItem
              sourceTab.controller.toggleItem('daily', completedItem.id)
            }
            const successor = await vi.waitFor(async () => {
              const next = (await sourceTab.background.load()).pending
              expect(next?.id).not.toBe(changeId)
              expect(next?.operations).toHaveLength(pending.operations.length + 1)
              return next!
            })
            fetch.mockImplementationOnce(async (input, init) => {
              await writeFromWorker(input, init)
              throw new TypeError('Simulated lost response')
            })
            await expect(worker.dispatch('sync', { tag })).rejects.toThrow(
              'Background sync request failed',
            )
            const changeIds = [changeId, successor.id]
            const attempted = await sourceTab.background.load(changeIds, config)
            expect(attempted.uncertainChanges?.map(({ id }) => id)).toEqual(changeIds)
            expect(cloud).toEqual(committedCloud)

            await expect(sourceTab.synchronization.syncNow()).resolves.toMatchObject({ ok: false })
            const reconciled = await sourceTab.background.load(changeIds, config)
            expect(reconciled.pending).toMatchObject({ id: successor.id, data: successor.data })
            expect(reconciled.uncertainChanges?.map(({ id }) => id)).toEqual([successor.id])
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual(
              successor.operations.slice(pending.operations.length),
            )
            expect(sourceTab.getCursor().lastSeenAt).toBe(initialUpdatedAt)
            expect(cloud).toEqual(committedCloud)
            expect(remote.push).not.toHaveBeenCalled()
            expect(fetch).toHaveBeenCalledTimes(2)
            expect(messages).toEqual([])
            if (reopensAfterPartialConfirmation || reopensWithUnknownCompletion) {
              sourceTab.controller.toggleItem('daily', firstItem.id)
              otherTab.stop()
              await expectUnresolvedAfterReopen(sourceTab)
            }
            return
          }

          if (reopensAfterLostReply) {
            finishRequest()
            expect(await workerResult).toMatchObject({ message: 'Background sync request failed' })
            const peerData = structuredClone(committedCloud.data)
            peerData.daily.find(({ id }) => id === firstItem.id)!.text = 'Title edited on a peer'
            expect(writeCloud(peerData, reorderedUpdatedAt)).toEqual({
              outcome: 'applied',
              updatedAt: editedUpdatedAt,
            })
            await sourceTab.controller.flush()
            sourceTab.stop()
            otherTab.stop()

            const reopenedTab = await startTab({ lastSeenAt: editedUpdatedAt })
            try {
              await vi.advanceTimersByTimeAsync(0)
              await vi.waitFor(() => {
                expect(reopenedTab.synchronization.getSnapshot().backgroundSyncStatus).toBe(
                  'conflict',
                )
              })
              expect(reopenedTab.controller.syncPort.captureSnapshot().operations).toEqual(
                pending.operations,
              )
              expect(remote.push).not.toHaveBeenCalled()
              reopenedTab.controller.toggleItem('daily', firstItem.id)
              await expectUnresolvedAfterReopen(reopenedTab)
            } finally {
              reopenedTab.stop()
            }
            return
          }

          const commitPeerEdit = () => {
            const data = structuredClone(committedCloud.data)
            data.daily.find(({ id }) => id === firstItem.id)!.isCompleted = true
            expect(writeCloud(data, reorderedUpdatedAt)).toEqual({
              outcome: 'applied',
              updatedAt: editedUpdatedAt,
            })
            return data
          }
          if (mode === 'lost-reply-with-peer') {
            finishRequest()
            expect(await workerResult).toMatchObject({
              message: 'Background sync result is unknown',
            })
            const peerData = commitPeerEdit()
            await expect(sourceTab.synchronization.syncNow()).resolves.toMatchObject({ ok: false })

            const expectConflictPreserved = async () => {
              expect(sourceTab.synchronization.getSnapshot()).toMatchObject({
                backgroundSyncStatus: 'conflict',
                hasPendingLocalChanges: true,
              })
              expect((await sourceTab.background.load()).pending).toEqual(pending)
              expect(sourceTab.getCursor().lastSeenAt).toBe(initialUpdatedAt)
              expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual(
                pending.operations,
              )
              expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
              expect(remote.push).not.toHaveBeenCalled()
            }
            await expectConflictPreserved()

            const pullCount = pull.mock.calls.length
            sourceTab.onRealtime()
            sourceTab.onCrossTab({ type: 'sync-updated', updatedAt: editedUpdatedAt })
            window.dispatchEvent(new Event('online'))
            await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE + MS.PUSH_DEBOUNCE)
            await vi.waitFor(() => expect(pull.mock.calls.length).toBeGreaterThan(pullCount))
            await expectConflictPreserved()
            expect(fetch).toHaveBeenCalledOnce()
            expect(messages).toEqual([])
            return
          }

          const pullCount = pull.mock.calls.length
          const lockRequests = locks.request.mock.calls.length
          const lockGrants = locks.grant.mock.calls.length
          sourceTab.onRealtime()
          await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
          await vi.waitFor(() => {
            expect(locks.request.mock.calls[lockRequests]).toEqual([
              tag,
              expect.objectContaining({ mode: 'shared' }),
              expect.any(Function),
            ])
          })
          await expect(pull.mock.results[pullCount].value).resolves.toEqual(committedCloud)
          expect(locks.grant).toHaveBeenCalledTimes(lockGrants)
          expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
          expect(cloud).toEqual(committedCloud)
          expect(remote.push).not.toHaveBeenCalled()
          expect(messages).toEqual([])

          if (mode === 'lost-reply') {
            finishRequest()
            expect(await workerResult).toMatchObject({ message: 'Background sync request failed' })
            await vi.waitFor(() => {
              expect(sourceTab.getCursor().lastSeenAt).not.toBe(initialUpdatedAt)
              expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
            })
            expect(dailyIds(cloud.data)).toEqual(reorderedIds)
            expect(cloud).toEqual(committedCloud)
            expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
            expect(sourceTab.getCursor().lastSeenAt).toBe(reorderedUpdatedAt)
            expect(fetch).toHaveBeenCalledOnce()
            expect(remote.push).not.toHaveBeenCalled()
            expect(messages).toEqual([])
            return
          }

          const peerData = commitPeerEdit()
          sourceTab.onRealtime()
          await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
          expect(messages).toEqual([])

          finishRequest()
          await syncing
          expect(messages).toHaveLength(1)
          sourceTab.deliver(messages[0])
          await vi.waitFor(async () => {
            const stored = await sourceTab.background.load([changeId], config)
            expect(stored.appliedResults).toMatchObject([
              { changeId, updatedAt: reorderedUpdatedAt },
            ])
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
            expect(sourceTab.getCursor().lastSeenAt).toBe(editedUpdatedAt)
          })
          expect(locks.grant.mock.calls[lockGrants]).toEqual([tag, 'shared'])
          expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
          expect(isFirstItemCompleted(sourceTab.controller.getSnapshot())).toBe(true)
          expect(cloud).toEqual({ data: peerData, updatedAt: editedUpdatedAt })
          expect(fetch).toHaveBeenCalledOnce()
          expect(remote.push).not.toHaveBeenCalled()
        } finally {
          finishRequest()
          await workerResult
        }
        return
      }
      if (mode === 'in-flight') {
        const sourcePending = (await sourceTab.background.load()).pending!
        let finishRequest!: () => void
        const delayedResponse = new Promise<void>((resolve) => {
          finishRequest = resolve
        })
        fetch.mockImplementationOnce(async (input, init) => {
          await delayedResponse
          return writeFromWorker(input, init)
        })
        const syncing = worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
        try {
          await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
          otherTab.controller.toggleItem('daily', firstItem.id)
          await vi.waitFor(async () => {
            const pending = (await otherTab.background.load()).pending
            expect(pending && isFirstItemCompleted(pending.data)).toBe(true)
          })
          const otherPending = (await otherTab.background.load()).pending!
          const readBackground = vi.spyOn(sourceTab.background, 'load')
          sourceTab.deliver({
            type: 'flowboard-background-sync-result',
            result: { status: 'applied', updatedAt: initialUpdatedAt },
          })
          await vi.waitFor(() => {
            expect(readBackground.mock.calls[0]?.[0]).toEqual([sourcePending.id])
          })
          expect(await readBackground.mock.results[0].value).toMatchObject({
            inFlightChangeIds: [sourcePending.id],
          })
          expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual(
            sourcePending.operations,
          )
          expect((await sourceTab.background.load()).pending).toEqual(otherPending)

          finishRequest()
          await syncing
          expect(messages).toHaveLength(1)
          sourceTab.deliver(messages[0])
          await vi.waitFor(() => {
            expect(sourceTab.getCursor().lastSeenAt).toBe(reorderedUpdatedAt)
            expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          })
          const stored = await sourceTab.background.load([sourcePending.id])
          expect(stored.appliedResults).toMatchObject([
            { changeId: sourcePending.id, updatedAt: reorderedUpdatedAt },
          ])
          expect(stored.pending).toEqual(otherPending)

          await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
          expect(fetch).toHaveBeenCalledTimes(2)
          expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
            p_expected_updated_at: initialUpdatedAt,
          })
          expect(messages[1]).toEqual({
            type: 'flowboard-background-sync-result',
            result: { status: 'conflict', updatedAt: reorderedUpdatedAt },
          })
          expect((await otherTab.background.load()).pending).toMatchObject({
            id: otherPending.id,
            status: 'conflict',
          })
          expect(otherTab.controller.syncPort.captureSnapshot().operations).toEqual(
            otherPending.operations,
          )
          expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
          expect(dailyIds(cloud.data)).toEqual(reorderedIds)
          expect(isFirstItemCompleted(cloud.data)).toBe(false)
          expect(remote.push).not.toHaveBeenCalled()
        } finally {
          finishRequest()
          await syncing
        }
        return
      }
      await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
      expect(dailyIds(cloud.data)).toEqual(reorderedIds)
      expect(messages).toHaveLength(1)

      if (mode === 'same-tab') {
        sourceTab.controller.toggleItem('daily', firstItem.id)
        await vi.waitFor(async () => {
          const pending = (await sourceTab.background.load()).pending
          expect(pending?.operations.map(({ version }) => version)).toEqual([1, 2])
        })
        expect(sourceTab.getCursor().lastSeenAt).toBe(initialUpdatedAt)
        sourceTab.deliver(messages[0])
        await vi.waitFor(() => {
          expect(sourceTab.getCursor().lastSeenAt).toBe(editedUpdatedAt)
          expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
        })
        expect(isFirstItemCompleted(cloud.data)).toBe(true)
        expect(isFirstItemCompleted(sourceTab.controller.getSnapshot())).toBe(true)
        expect(dailyIds(cloud.data)).toEqual(reorderedIds)
        expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
        expect(remote.push).toHaveBeenCalledOnce()
        expect(fetch).toHaveBeenCalledOnce()
        return
      }

      otherTab.deliver(messages[0])
      await vi.waitFor(() => {
        expect(dailyIds(otherTab.controller.getSnapshot())).toEqual(reorderedIds)
        expect(otherTab.getCursor().lastSeenAt).toBe(reorderedUpdatedAt)
      })
      if (mode === 'storage-edit') {
        sourceTab.deliverStorage()
        otherTab.deliverStorage()
        otherTab.controller.toggleItem('daily', firstItem.id)
        await vi.waitFor(async () => {
          const pending = (await otherTab.background.load()).pending
          expect(pending && isFirstItemCompleted(pending.data)).toBe(true)
        })
        await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
        expect(isFirstItemCompleted(cloud.data)).toBe(true)
        expect(dailyIds(cloud.data)).toEqual(reorderedIds)
        sourceTab.deliver(messages[0])
        await vi.waitFor(() => {
          expect(sourceTab.getCursor().lastSeenAt).toBe(cloud.updatedAt)
          expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
        })
        expect(isFirstItemCompleted(sourceTab.controller.getSnapshot())).toBe(true)
        expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
        expect(dailyIds(otherTab.controller.getSnapshot())).toEqual(reorderedIds)
        expect(remote.push).not.toHaveBeenCalled()
        expect(fetch).toHaveBeenCalledTimes(2)
        return
      }

      otherTab.controller.toggleItem('daily', secondItem.id)
      await vi.waitFor(async () => {
        expect((await otherTab.background.load()).pending?.data.daily[0].isCompleted).toBe(true)
      })
      await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
      expect(messages).toHaveLength(2)
      expect(cloud.data.daily[0]).toMatchObject({ id: secondItem.id, isCompleted: true })

      if (mode === 'worker') {
        sourceTab.deliver(messages[0])
      } else {
        otherTab.deliver(messages[1])
        await vi.waitFor(() => {
          expect(otherTab.controller.syncPort.captureSnapshot().operations).toEqual([])
          expect(otherTab.getCursor().lastSeenAt).toBe(cloud.updatedAt)
        })
        await otherTab.background.load()
        if (mode === 'stale-pull') {
          expect(sourceTab.getCursor().lastSeenAt).toBe(initialUpdatedAt)
          pull.mockResolvedValueOnce({
            data: initialData,
            updatedAt: '2026-08-05T09:00:00.000100+08:00',
          })
        }
        sourceTab.onCrossTab({ type: 'sync-updated', updatedAt: cloud.updatedAt })
      }

      await vi.waitFor(() => {
        const { daily } = sourceTab.controller.getSnapshot()
        expect(daily.find((item) => item.id === secondItem.id)?.isCompleted).toBe(true)
        expect(sourceTab.getCursor().lastSeenAt).toBe(cloud.updatedAt)
      })
      expect(dailyIds(sourceTab.controller.getSnapshot())).toEqual(reorderedIds)
      expect(sourceTab.controller.syncPort.captureSnapshot().operations).toEqual([])
      expect(remote.push).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      sourceTab.stop()
      otherTab.stop()
    }
  })

  it.each(BACKGROUND_SYNC_RESPONSE_FIXTURES)(
    'keeps the worker result aligned with the protocol fixture: $name',
    async ({ body, expected }) => {
      const indexedDB = new IDBFactory()
      const fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => body,
      })
      const worker = createWorkerHarness({
        indexedDB,
        fetch,
        clients: { matchAll: vi.fn().mockResolvedValue([]) },
      })
      const pending = {
        id: 'fixture-change',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        data: { daily: [] },
        expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
        operationVersion: 2,
        operations: [],
        status: 'pending',
        queuedAt: '2026-08-05T01:00:00.000Z',
      }
      await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
        pending,
        lastResult: null,
      })

      await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

      const state = await readValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')
      if (expected.status === 'applied') {
        expect(state).toMatchObject({
          pending: null,
          lastResult: expect.objectContaining(expected),
        })
      } else {
        expect(state).toMatchObject({
          pending: { ...pending, status: 'conflict' },
          lastResult: expect.objectContaining(expected),
        })
      }
    },
  )

  it('preserves the previous worker’s receipt when a newer upload completes', async () => {
    const indexedDB = new IDBFactory()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const target = {
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: config.anonKey,
    }
    const legacyReceipt = {
      ...target,
      status: 'applied',
      changeId: 'legacy-change',
      updatedAt: '2026-08-05T01:00:00.000900Z',
      operationVersion: 1,
    } as const
    const data = structuredClone(DEFAULT_CHECKLIST_DATA)
    const item = data.daily[0]
    item.isCompleted = true
    const pending = {
      ...target,
      id: 'newer-change',
      data,
      expectedUpdatedAt: legacyReceipt.updatedAt,
      operationVersion: 2,
      operations: [
        {
          version: 2,
          transition: {
            kind: 'set-item-completed',
            cycle: 'daily',
            id: item.id,
            isCompleted: true,
          },
        },
      ],
      status: 'pending',
      queuedAt: legacyReceipt.updatedAt,
    } as const
    const updatedAt = '2026-08-05T01:00:00.001000Z'
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(JSON.stringify([{ outcome: 'applied', updated_at: updatedAt }])),
    )
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending,
      lastResult: null,
    })
    await writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
      pending: null,
      lastResult: legacyReceipt,
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      p_expected_updated_at: legacyReceipt.updatedAt,
    })
    const adapter = createBrowserBackgroundSyncAdapter()
    await expect(adapter.load([legacyReceipt.changeId], config)).resolves.toMatchObject({
      pending: null,
      lastResult: { status: 'applied', changeId: pending.id, updatedAt },
      appliedResults: [legacyReceipt],
    })
    await writeValue(indexedDB, LEGACY_BACKGROUND_DB_NAME, 'sync', 'current', {
      pending: null,
      lastResult: null,
    })
    await expect(
      createBrowserBackgroundSyncAdapter().load([legacyReceipt.changeId], config),
    ).resolves.toMatchObject({ appliedResults: [legacyReceipt] })
  })

  it('persists the notification state sent by the real client service', async () => {
    const indexedDB = new IDBFactory()
    const serviceWorker = new EventTarget()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker })
    Object.defineProperty(globalThis, 'Notification', { configurable: true, value: class {} })
    Object.defineProperty(globalThis, 'PushManager', { configurable: true, value: class {} })
    const worker = createWorkerHarness({ indexedDB })
    let delivery: Promise<void> | undefined
    const postMessage = vi.fn((data: unknown) => {
      delivery = worker.dispatch('message', { data })
    })
    vi.mocked(findAppServiceWorker).mockResolvedValue({
      active: { postMessage },
    } as unknown as ServiceWorkerRegistration)
    const state = {
      enabled: true,
      beforeResetEnabled: true,
      resetEnabled: false,
      subscriptionId: 'subscription-1',
      revisions: { beforeReset: 'before-reset-3', reset: 'reset-4' },
    }

    await syncNotificationServiceWorkerState(state)

    expect(postMessage).toHaveBeenCalledWith({
      type: 'notification-state',
      state: {
        enabled: true,
        beforeResetEnabled: true,
        resetEnabled: false,
        subscriptionId: 'subscription-1',
        beforeResetRevision: 'before-reset-3',
        resetRevision: 'reset-4',
      },
    })
    await delivery
    expect(await inspectDatabaseSchema(indexedDB, NOTIFICATION_DB_NAME)).toEqual({
      version: 1,
      stores: ['state'],
    })
    expect(await readValue(indexedDB, NOTIFICATION_DB_NAME, 'state', 'current')).toEqual({
      enabled: true,
      beforeResetEnabled: true,
      resetEnabled: false,
      subscriptionId: 'subscription-1',
      beforeResetRevision: 'before-reset-3',
      resetRevision: 'reset-4',
    })
  })

  it('keeps a newer queued change when a same-target sync response races with it', async () => {
    const indexedDB = new IDBFactory()
    const originalPending = {
      id: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      data: { daily: [] },
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      status: 'pending',
    }
    const newerPending = {
      ...originalPending,
      id: 'change-2',
    }
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending: originalPending,
      lastResult: null,
    })

    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
        pending: newerPending,
        lastResult: null,
      })
      return new Response(
        JSON.stringify([{ outcome: 'applied', updated_at: '2026-08-05T02:00:00.000Z' }]),
        { headers: { 'Content-Type': 'application/json' } },
      )
    })
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(await readValue(worker.indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')).toEqual({
      pending: newerPending,
      lastResult: null,
    })
  })

  it('holds the worker current while an ordinary same-target batch awaits replay', async () => {
    const indexedDB = new IDBFactory()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const expectedUpdatedAt = '2026-08-05T01:00:00.000Z'
    const [firstItem, secondItem] = DEFAULT_CHECKLIST_DATA.daily
    const stageCompletion = (id: string) =>
      createBrowserBackgroundSyncAdapter().stage({
        config,
        data: {
          ...DEFAULT_CHECKLIST_DATA,
          daily: DEFAULT_CHECKLIST_DATA.daily.map((item) =>
            item.id === id ? { ...item, isCompleted: true } : item,
          ),
        },
        expectedUpdatedAt,
        operationVersion: 1,
        operations: [
          {
            version: 1,
            transition: { kind: 'set-item-completed', cycle: 'daily', id, isCompleted: true },
          },
        ],
      })
    const first = await stageCompletion(firstItem.id)
    const second = await stageCompletion(secondItem.id)
    const background = createBrowserBackgroundSyncAdapter()
    const staged = await background.load([], config)
    expect(staged).toMatchObject({
      pending: { id: second.changeId, status: 'pending' },
      backlog: [{ id: first.changeId, status: 'pending' }],
    })
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      return new Response(
        JSON.stringify([{ outcome: 'applied', updated_at: '2026-08-05T02:00:00.000Z' }]),
      )
    })
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(fetch).not.toHaveBeenCalled()
    await expect(background.load([], config)).resolves.toEqual(staged)

    const [archived] = staged.backlog ?? []
    const reopened = createBrowserBackgroundSyncAdapter()
    await expect(
      reopened.prepareQueuedWrite?.(config, archived, archived.data, expectedUpdatedAt),
    ).resolves.toBe(true)
    await expect(reopened.load([], config)).resolves.toMatchObject({
      inFlightChangeIds: [first.changeId],
    })
    await reopened.settleAttempt?.(config, first.changeId, 'not-applied')

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(fetch).not.toHaveBeenCalled()
    await expect(createBrowserBackgroundSyncAdapter().load([], config)).resolves.toEqual(staged)
  })

  it.each([
    { action: 'replacing the queue', disconnected: false },
    { action: 'replacing the queue and disconnecting', disconnected: true },
  ])('handles an older in-flight worker success after $action', async ({ disconnected }) => {
    const indexedDB = new IDBFactory()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: FakeIDBKeyRange })
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const controller = createChecklistController({
      initialData: structuredClone(DEFAULT_CHECKLIST_DATA),
      adapter: createChecklistStorageAdapter(),
    })
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const expectedUpdatedAt = '2026-08-05T01:00:00.000Z'
    const updatedAt = '2026-08-05T02:00:00.000Z'
    const [firstItem, secondItem] = DEFAULT_CHECKLIST_DATA.daily

    controller.reorderItem('daily', firstItem.id, secondItem.id)
    const first = await adapter.stage({
      config,
      expectedUpdatedAt,
      ...controller.syncPort.captureSnapshot(),
    })

    let finishRequest!: () => void
    const response = new Promise<Response>((resolve) => {
      finishRequest = () =>
        resolve(new Response(JSON.stringify([{ outcome: 'applied', updated_at: updatedAt }])))
    })
    const fetch = vi.fn<typeof globalThis.fetch>(() => response)
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: async () => [] },
    })
    const syncing = worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
      controller.toggleItem('daily', firstItem.id)
      const second = await adapter.stage({
        config,
        expectedUpdatedAt,
        ...controller.syncPort.captureSnapshot(),
      })
      const changeIds = [first.changeId, second.changeId]
      const beforeResponse = await adapter.load(changeIds)
      expect(beforeResponse.pending?.id).toBe(second.changeId)
      expect(beforeResponse.pending?.expectedUpdatedAt).toBe(expectedUpdatedAt)
      expect(beforeResponse.appliedResults ?? []).toEqual([])

      if (disconnected) {
        await adapter.clear(config)
        expect(await adapter.load(changeIds)).toEqual({ pending: null, lastResult: null })
      }
      finishRequest()
      await syncing

      const afterResponse = await adapter.load(changeIds)
      if (disconnected) {
        expect(afterResponse.pending).toBeNull()
        expect(afterResponse.lastResult).toBeNull()
        expect(afterResponse.appliedResults ?? []).toEqual([])
        expect(afterResponse).not.toMatchObject({
          inFlightChangeIds: expect.arrayContaining([first.changeId]),
        })
      } else {
        expect(afterResponse.pending).toEqual({
          ...beforeResponse.pending,
          expectedUpdatedAt: updatedAt,
        })
        expect(afterResponse.lastResult).toEqual(beforeResponse.lastResult)
        expect(afterResponse.appliedResults).toEqual([
          {
            status: 'applied',
            changeId: first.changeId,
            supabaseUrl: 'https://project.supabase.co',
            publishableKey: config.anonKey,
            updatedAt,
            operationVersion: 1,
          },
        ])
        expect(beforeResponse).toHaveProperty('inFlightChangeIds', [first.changeId])
      }
    } finally {
      finishRequest()
      await syncing
      controller.stop()
    }
  })

  it('keeps a pending change retryable when an applied response has no valid timestamp', async () => {
    const indexedDB = new IDBFactory()
    const pending = {
      id: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      data: { daily: [] },
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      status: 'pending',
    }
    const fetch = vi.fn()
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending,
      lastResult: null,
    })

    for (const updatedAt of [null, undefined, 'not-a-timestamp']) {
      const row =
        updatedAt === undefined
          ? { outcome: 'applied' }
          : { outcome: 'applied', updated_at: updatedAt }
      fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [row],
      })

      await expect(worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })).rejects.toThrow(
        'Background sync result is unknown',
      )

      expect(await readValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')).toEqual({
        pending,
        lastResult: null,
      })
    }
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('preserves a pending change after a non-retryable HTTP error and stops retrying it', async () => {
    const indexedDB = new IDBFactory()
    const pending = {
      id: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      data: { daily: [] },
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      operations: [],
      status: 'pending',
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 401 }))
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending,
      lastResult: null,
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })
    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(fetch).toHaveBeenCalledOnce()
    expect(await readValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')).toEqual({
      pending,
      lastResult: {
        status: 'error',
        changeId: 'change-1',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        updatedAt: null,
        operationVersion: 2,
      },
    })
  })

  it('releases the replay lock and retries a pending change after a fetch rejection', async () => {
    const indexedDB = new IDBFactory()
    const locks = createLockHarness()
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
    const pending = {
      id: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      data: { daily: [] },
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      operations: [],
      status: 'pending',
    }
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ outcome: 'applied', updated_at: '2026-08-05T02:00:00.000Z' }],
      })
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      locks,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending,
      lastResult: null,
    })

    await expect(worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })).rejects.toThrow(
      'Background sync request failed',
    )
    await expect(
      createBrowserBackgroundSyncAdapter().loadForReplay?.([pending.id]),
    ).resolves.toEqual({
      pending,
      lastResult: null,
    })
    expect(locks.grant.mock.calls).toEqual([
      ['flowboard-cloud-sync', 'exclusive'],
      ['flowboard-cloud-sync', 'shared'],
    ])

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await readValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')).toEqual({
      pending: null,
      lastResult: {
        status: 'applied',
        changeId: 'change-1',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        updatedAt: '2026-08-05T02:00:00.000Z',
        operationVersion: 2,
      },
    })
  })

  it('does not let an older error mark a newer queued target', async () => {
    const indexedDB = new IDBFactory()
    const originalPending = {
      id: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      data: { daily: [] },
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      operations: [],
      status: 'pending',
    }
    const newerPending = { ...originalPending, id: 'change-2', operationVersion: 3 }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
        pending: newerPending,
        lastResult: null,
      })
      return new Response(null, { status: 401 })
    })
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending: originalPending,
      lastResult: null,
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(await readValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')).toEqual({
      pending: newerPending,
      lastResult: null,
    })
  })

  it('does not let an in-flight result clear a snapshot-only conflict lock', async () => {
    const indexedDB = new IDBFactory()
    const pending = {
      id: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      data: { daily: [] },
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      operations: [],
      status: 'pending',
    }
    const conflict = {
      ...pending,
      status: 'conflict',
    }
    const conflictResult = {
      status: 'conflict',
      changeId: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      updatedAt: '2026-08-05T02:00:00.000Z',
      operationVersion: 2,
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
        pending: conflict,
        lastResult: conflictResult,
      })
      return new Response(
        JSON.stringify([{ outcome: 'applied', updated_at: '2026-08-05T03:00:00.000Z' }]),
        { headers: { 'Content-Type': 'application/json' } },
      )
    })
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending,
      lastResult: null,
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(await readValue(worker.indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')).toEqual({
      pending: conflict,
      lastResult: conflictResult,
    })
  })

  it('keeps the existing merge behavior for a conflict with operations', async () => {
    const indexedDB = new IDBFactory()
    const pending = {
      id: 'change-1',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'publishable-key',
      data: { daily: [] },
      expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
      operationVersion: 2,
      operations: [],
      status: 'pending',
    }
    const conflict = {
      ...pending,
      operations: [{ version: 1 }],
      status: 'conflict',
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
        pending: conflict,
        lastResult: null,
      })
      return new Response(
        JSON.stringify([{ outcome: 'applied', updated_at: '2026-08-05T03:00:00.000Z' }]),
        { headers: { 'Content-Type': 'application/json' } },
      )
    })
    const worker = createWorkerHarness({
      indexedDB,
      fetch,
      clients: { matchAll: vi.fn().mockResolvedValue([]) },
    })
    await writeValue(indexedDB, BACKGROUND_DB_NAME, 'sync', 'current', {
      pending,
      lastResult: null,
    })

    await worker.dispatch('sync', { tag: 'flowboard-cloud-sync' })

    expect(await readValue(worker.indexedDB, BACKGROUND_DB_NAME, 'sync', 'current')).toEqual({
      pending: null,
      lastResult: {
        status: 'applied',
        changeId: 'change-1',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        updatedAt: '2026-08-05T03:00:00.000Z',
        operationVersion: 2,
      },
    })
  })
})
