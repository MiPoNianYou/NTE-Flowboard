import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import type { ChecklistData } from '../../../src/shared/data/checklistData'
import { parseChecklistData } from '../../../src/shared/data/dataParsing'
import {
  createCloudSynchronization,
  type CloudSynchronization,
  type CloudSynchronizationMetadataAdapter,
  type CloudSynchronizationRemoteAdapter,
  type CloudSynchronizationRuntime,
} from '../../../src/features/cloud-synchronization/cloudSynchronization'
import type {
  ChecklistPendingOperation,
  ChecklistSynchronizationPort,
} from '../../../src/features/checklist/checklistContracts'
import { createChecklistController } from '../../../src/features/checklist/model/checklistController'
import { DEFAULT_CHECKLIST_DATA } from '../../../src/features/checklist/model/defaultData'
import {
  createChecklistStorageAdapter,
  type ChecklistRevision,
} from '../../../src/features/checklist/persistence/storage'
import { MS } from '../../../src/shared/platform/timing'
import {
  createBrowserBackgroundSyncAdapter,
  type BackgroundSyncAdapter,
  type BackgroundSyncStoredState,
} from '../../../src/features/cloud-synchronization/backgroundSync'
import { SyncError } from '../../../src/features/cloud-synchronization/supabaseRemoteAdapter'
import type {
  CloudPushResult,
  CloudSyncCursor,
  CloudSyncRuntimeEvent,
} from '../../../src/features/cloud-synchronization/cloudSyncContracts'
import { CHECKLIST_STORAGE_KEY } from '../../../src/shared/platform/storage/storageKeys'
import * as supabaseRemote from '../../../src/features/cloud-synchronization/supabaseRemoteAdapter'
import * as appServiceWorker from '../../../src/shared/platform/appServiceWorker'

const supabaseRemoteMocks = vi.hoisted(() => ({
  validateConfig: vi.fn(async () => ({ ok: true as const })),
  detectConditionalWriteCapability: vi.fn(async () => true),
  pullData: vi.fn(async () => null),
  pushData: vi.fn(async () => ({
    outcome: 'applied' as const,
    updatedAt: '2026-08-04T12:00:00.000Z',
  })),
  subscribeToChanges: vi.fn(() => () => undefined),
  resetClient: vi.fn(),
  classifySyncError: vi.fn((error: unknown) =>
    error instanceof Error ? error.message : String(error),
  ),
  isRetryableError: vi.fn((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'INVALID_DATA') return false
    const message = error instanceof Error ? error.message.toLowerCase() : String(error)
    return ![
      'invalid api key',
      'permission denied',
      'does not exist',
      'invalid cloud data',
      'invalid_data',
    ].some((marker) => message.includes(marker))
  }),
}))

vi.mock(
  '../../../src/features/cloud-synchronization/supabaseRemoteAdapter',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('../../../src/features/cloud-synchronization/supabaseRemoteAdapter')
      >()
    return {
      ...original,
      ...supabaseRemoteMocks,
      createSupabaseRemoteAdapter: () => ({
        validate: supabaseRemoteMocks.validateConfig,
        supportsConditionalWrite: supabaseRemoteMocks.detectConditionalWriteCapability,
        pull: supabaseRemoteMocks.pullData,
        push: supabaseRemoteMocks.pushData,
        subscribe: supabaseRemoteMocks.subscribeToChanges,
        reset: supabaseRemoteMocks.resetClient,
        classifyError: supabaseRemoteMocks.classifySyncError,
        isRetryableError: supabaseRemoteMocks.isRetryableError,
      }),
    }
  },
)

const config = { projectId: 'project', anonKey: 'key' }
const remoteData: ChecklistData = {
  ...structuredClone(DEFAULT_CHECKLIST_DATA),
  daily: [
    {
      id: 'remote',
      text: 'Remote task',
      isCompleted: false,
      isHidden: false,
      order: 1,
      tags: [],
    },
  ],
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

function createMetadata(
  initialConfig: typeof config | null = config,
  initialCursor: CloudSyncCursor | null = initialConfig
    ? { projectId: initialConfig.projectId, lastSeenAt: null, lastSuccessfulSyncAt: null }
    : null,
): CloudSynchronizationMetadataAdapter {
  let storedConfig = initialConfig
  let cursor = initialCursor
  return {
    loadConfig: vi.fn(() => storedConfig),
    saveConfig: vi.fn((next) => {
      storedConfig = next
    }),
    clearConfig: vi.fn((expectedConfig) => {
      if (
        expectedConfig &&
        (!storedConfig ||
          storedConfig.projectId !== expectedConfig.projectId ||
          storedConfig.anonKey !== expectedConfig.anonKey)
      ) {
        return false
      }
      storedConfig = null
      cursor = null
      return true
    }),
    loadCursor: vi.fn(() => cursor),
    saveCursor: vi.fn((value) => {
      cursor = value
      return true
    }),
  }
}

function createRuntime() {
  let online: (() => void) | null = null
  let visibility: (() => void) | null = null
  let crossTab: ((event: CloudSyncRuntimeEvent) => void) | null = null
  let hidden = false
  const runtime: CloudSynchronizationRuntime = {
    setTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: (timer) => clearTimeout(timer),
    setInterval: (callback, delay) => setInterval(callback, delay),
    clearInterval: (timer) => clearInterval(timer),
    isDocumentHidden: () => hidden,
    subscribeOnline: (listener) => {
      online = listener
      return () => {
        online = null
      }
    },
    subscribeVisibility: (listener) => {
      visibility = listener
      return () => {
        visibility = null
      }
    },
    subscribeCrossTab: (listener) => {
      crossTab = listener
      return () => {
        crossTab = null
      }
    },
    broadcast: vi.fn(),
    now: () => new Date('2026-08-04T12:00:00.000Z'),
  }
  return {
    runtime,
    triggerOnline: () => online?.(),
    triggerCrossTab: (
      event: CloudSyncRuntimeEvent = {
        type: 'sync-updated',
        updatedAt: '2026-08-04T12:00:00.000Z',
      },
    ) => crossTab?.(event),
    setHidden: (value: boolean) => {
      hidden = value
      visibility?.()
    },
  }
}

function createRemote(
  overrides: Partial<CloudSynchronizationRemoteAdapter> = {},
): CloudSynchronizationRemoteAdapter {
  return {
    validate: vi.fn(async () => ({ ok: true as const })),
    supportsConditionalWrite: vi.fn(async () => true),
    pull: vi.fn(async () => null),
    push: vi.fn(async () => ({
      outcome: 'applied' as const,
      updatedAt: '2026-08-04T12:00:00.000Z',
    })),
    subscribe: vi.fn(() => () => undefined),
    reset: vi.fn(),
    classifyError: vi.fn((error) => (error instanceof Error ? error.message : String(error))),
    isRetryableError: vi.fn(() => true),
    ...overrides,
  }
}

function createPort(
  overrides: Partial<ChecklistSynchronizationPort> = {},
): ChecklistSynchronizationPort {
  return {
    applyRemoteSnapshot: vi.fn(async () => ({ outcome: 'applied' as const, skippedOperations: 0 })),
    onBeforeExternalReplay: vi.fn(() => () => undefined),
    captureSnapshot: vi.fn(() => ({ data: remoteData, operationVersion: 1, operations: [] })),
    acknowledgeOperationsThrough: vi.fn(),
    restorePendingOperations: vi.fn(),
    ...overrides,
  }
}

function getPendingOperationVersion(port: ChecklistSynchronizationPort): number | null {
  return port
    .captureSnapshot()
    .operations.reduce<number | null>(
      (highest, operation) => Math.max(highest ?? 0, operation.version),
      null,
    )
}

function createBackground(overrides: Partial<BackgroundSyncAdapter> = {}): BackgroundSyncAdapter {
  return {
    getRegistrationState: vi.fn(async () => 'ready' as const),
    subscribeResults: vi.fn(() => () => undefined),
    load: vi.fn(async () => ({ pending: null, lastResult: null })),
    adoptPending: vi.fn(async () => undefined),
    stage: vi.fn(async () => ({
      changeId: crypto.randomUUID(),
      registration: 'ready' as const,
    })),
    acknowledge: vi.fn(async () => 'acknowledged' as const),
    recordConflict: vi.fn(async () => true),
    replacePending: vi.fn(async (_config, changeId) => changeId),
    clearResult: vi.fn(async () => true),
    clear: vi.fn(async () => undefined),
    ...overrides,
  }
}

function seedLegacySyncState(
  state: Pick<BackgroundSyncStoredState, 'pending' | 'lastResult'>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('flowboard-background', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('sync')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const transaction = database.transaction('sync', 'readwrite')
      transaction.objectStore('sync').put(state, 'current')
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
      database.close()
    }
  })
}

async function openRecoveryPage(
  initialData: ChecklistData,
  remote: CloudSynchronizationRemoteAdapter,
  metadata: CloudSynchronizationMetadataAdapter,
) {
  const controller = createChecklistController({
    initialData,
    adapter: createChecklistStorageAdapter({ createDefaultData: () => initialData }),
  })
  await controller.start()
  const synchronization = createCloudSynchronization({
    initialData: controller.getSnapshot(),
    syncPort: controller.syncPort,
    remote,
    background: createBrowserBackgroundSyncAdapter(),
    metadata,
    runtime: createRuntime().runtime,
  })
  const reportEdits = () =>
    synchronization.updateLocalData(
      controller.getSnapshot(),
      getPendingOperationVersion(controller.syncPort),
    )
  reportEdits()
  const stopReporting = controller.subscribe(reportEdits)
  synchronization.start()
  return {
    controller,
    synchronization,
    close: () => {
      synchronization.stop()
      stopReporting()
      controller.stop()
    },
  }
}

describe('createCloudSynchronization', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(supabaseRemote.validateConfig).mockReset().mockResolvedValue({ ok: true })
    vi.mocked(supabaseRemote.detectConditionalWriteCapability).mockReset().mockResolvedValue(true)
    vi.mocked(supabaseRemote.pullData).mockReset().mockResolvedValue(null)
    vi.mocked(supabaseRemote.pushData)
      .mockReset()
      .mockResolvedValue({ outcome: 'applied', updatedAt: '2026-08-04T12:00:00.000Z' })
    vi.mocked(supabaseRemote.subscribeToChanges)
      .mockReset()
      .mockReturnValue(() => undefined)
    vi.mocked(supabaseRemote.resetClient).mockReset()
  })

  it('starts from stored config and pulls after validation', async () => {
    const remote = createRemote()
    const runtime = createRuntime()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata: createMetadata(),
      runtime: runtime.runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.validate).toHaveBeenCalledWith('project', 'key')
    expect(remote.pull).toHaveBeenCalledOnce()
    expect(synchronization.getSnapshot().syncStatus).toBe('connected')
  })

  it.each(['online', 'manual'] as const)(
    'waits for the startup background queue before %s sync at the saved cursor',
    async (trigger) => {
      const savedAt = '2026-08-04T11:00:00.000Z'
      const appliedAt = '2026-08-04T12:00:00.000Z'
      const recoveredText = 'Recovered from the previous page'
      const recoveredData = structuredClone(remoteData)
      recoveredData.daily[0].text = recoveredText
      const stored: BackgroundSyncStoredState = {
        pending: {
          id: 'previous-page-queue',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: config.anonKey,
          data: recoveredData,
          expectedUpdatedAt: savedAt,
          operationVersion: 1,
          operations: [
            {
              version: 1,
              transition: {
                kind: 'edit-item',
                cycle: 'daily',
                id: 'remote',
                text: recoveredText,
                tags: [],
              },
            },
          ],
          status: 'pending',
          queuedAt: savedAt,
        },
        lastResult: null,
      }
      const heldRestore = createDeferred<BackgroundSyncStoredState>()
      const background = createBackground()
      const loadForReplay = vi.fn(background.load).mockImplementationOnce(() => heldRestore.promise)
      const metadata = createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: savedAt,
        lastSuccessfulSyncAt: null,
      })
      let cloud = { data: structuredClone(remoteData), updatedAt: savedAt }
      const remote = createRemote({
        pull: vi.fn(async () => structuredClone(cloud)),
        push: vi.fn<CloudSynchronizationRemoteAdapter['push']>(async (_config, data, options) => {
          if (options?.expectedUpdatedAt !== cloud.updatedAt) {
            return { outcome: 'conflict', updatedAt: cloud.updatedAt }
          }
          const checklist = parseChecklistData(data)
          if (!checklist) throw new Error('Invalid checklist in page write')
          cloud = { data: checklist, updatedAt: appliedAt }
          return { outcome: 'applied', updatedAt: appliedAt }
        }),
      })
      const runtime = createRuntime()
      const controller = createChecklistController({
        initialData: structuredClone(remoteData),
        adapter: createChecklistStorageAdapter(),
      })
      await controller.start()
      const synchronization = createCloudSynchronization({
        initialData: controller.getSnapshot(),
        syncPort: controller.syncPort,
        remote,
        background: { ...background, loadForReplay },
        metadata,
        runtime: runtime.runtime,
      })
      try {
        synchronization.start()
        await vi.advanceTimersByTimeAsync(0)
        expect(remote.supportsConditionalWrite).toHaveBeenCalledExactlyOnceWith(config)
        expect(loadForReplay).toHaveBeenCalledOnce()

        controller.toggleItem('daily', 'remote')
        synchronization.updateLocalData(
          controller.getSnapshot(),
          getPendingOperationVersion(controller.syncPort),
        )
        const manualSync = trigger === 'manual' ? synchronization.syncNow() : null
        if (trigger === 'online') runtime.triggerOnline()
        await vi.advanceTimersByTimeAsync(0)
        expect(remote.pull).not.toHaveBeenCalled()
        expect(remote.push).not.toHaveBeenCalled()

        heldRestore.resolve(stored)
        await vi.advanceTimersByTimeAsync(0)
        if (manualSync) await expect(manualSync).resolves.toEqual({ ok: true })

        const mergedItem = { text: recoveredText, isCompleted: true }
        expect(remote.pull).toHaveBeenCalledWith(config)
        expect(remote.push).toHaveBeenCalledExactlyOnceWith(
          config,
          expect.objectContaining({ daily: [expect.objectContaining(mergedItem)] }),
          { expectedUpdatedAt: savedAt },
        )
        expect(cloud.data.daily[0]).toMatchObject(mergedItem)
        expect(controller.getSnapshot().daily[0]).toMatchObject(mergedItem)
        expect(getPendingOperationVersion(controller.syncPort)).toBeNull()
        expect(metadata.loadCursor(config)?.lastSeenAt).toBe(appliedAt)
      } finally {
        synchronization.stop()
        controller.stop()
        heldRestore.resolve(stored)
      }
    },
  )

  it('syncs pending Checklist operations from stored config when no background change exists', async () => {
    const data = structuredClone(remoteData)
    data.daily[0].text = 'Pending local edit'
    const operations: ChecklistPendingOperation[] = [
      {
        version: 1,
        transition: {
          kind: 'edit-item',
          cycle: 'daily',
          id: 'remote',
          text: data.daily[0].text,
          tags: [],
        },
      },
    ]
    const port = createPort({
      captureSnapshot: vi.fn(() => ({ data, operationVersion: 1, operations })),
    })
    const remote = createRemote()
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: data,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(data, null)
    synchronization.start()
    synchronization.updateLocalData(data, 1)
    await vi.advanceTimersByTimeAsync(0)

    expect(background.load).toHaveBeenCalledOnce()
    expect(remote.pull).toHaveBeenCalledOnce()
    expect(remote.push).toHaveBeenCalledOnce()
    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        daily: expect.arrayContaining([expect.objectContaining({ text: 'Pending local edit' })]),
      }),
      { expectedUpdatedAt: null },
    )
    expect(port.acknowledgeOperationsThrough).toHaveBeenCalledWith(1)

    synchronization.stop()
  })

  it('preserves another project queue when stored config starts with local operations', async () => {
    const data = structuredClone(remoteData)
    data.daily[0].text = 'Pending local edit'
    const operations: ChecklistPendingOperation[] = [
      {
        version: 1,
        transition: {
          kind: 'edit-item',
          cycle: 'daily',
          id: 'remote',
          text: data.daily[0].text,
          tags: [],
        },
      },
    ]
    const port = createPort({
      captureSnapshot: vi.fn(() => ({ data, operationVersion: 1, operations })),
    })
    const remote = createRemote()
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'other-project',
          supabaseUrl: 'https://other-project.supabase.co',
          publishableKey: 'other-key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 1,
          operations,
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: data,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(data, null)
    synchronization.start()
    synchronization.updateLocalData(data, 1)
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.pull).toHaveBeenCalledOnce()
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.stage).not.toHaveBeenCalled()
    expect(background.clear).not.toHaveBeenCalled()
    expect(port.restorePendingOperations).not.toHaveBeenCalled()
    expect(port.acknowledgeOperationsThrough).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('preserved-other-project')

    synchronization.stop()
  })

  const firstImportCases: {
    name: string
    data: ChecklistData
    expected: 'import' | 'push'
  }[] = [
    {
      name: 'default checklist data',
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expected: 'import',
    },
    {
      name: 'only changed Checklist settings',
      data: {
        ...structuredClone(DEFAULT_CHECKLIST_DATA),
        settings: { ...DEFAULT_CHECKLIST_DATA.settings, shouldConfirmDelete: false },
      },
      expected: 'import',
    },
    {
      name: 'non-default checklist data',
      data: {
        ...structuredClone(DEFAULT_CHECKLIST_DATA),
        daily: [
          ...DEFAULT_CHECKLIST_DATA.daily,
          {
            id: 'local-task',
            text: 'Local task',
            isCompleted: false,
            isHidden: false,
            order: DEFAULT_CHECKLIST_DATA.daily.length + 1,
            tags: [],
          },
        ],
      },
      expected: 'push',
    },
  ]

  it.each(firstImportCases)(
    'uses the first-import policy for $name',
    async ({ data, expected }) => {
      const port = createPort({
        captureSnapshot: vi.fn(() => ({ data, operationVersion: 1, operations: [] })),
      })
      const remote = createRemote({
        pull: vi.fn(async () => ({ data: remoteData, updatedAt: '2026-08-04T11:00:00.000Z' })),
      })
      const synchronization = createCloudSynchronization({
        initialData: data,
        syncPort: port,
        remote,
        metadata: createMetadata(null, null),
        runtime: createRuntime().runtime,
      })

      await synchronization.configure(config.projectId, config.anonKey)

      if (expected === 'import') {
        expect(port.applyRemoteSnapshot).toHaveBeenCalledWith(remoteData)
        expect(remote.push).not.toHaveBeenCalled()
      } else {
        expect(port.applyRemoteSnapshot).not.toHaveBeenCalled()
        expect(remote.push).toHaveBeenCalledWith(
          config,
          expect.objectContaining({ daily: data.daily }),
          { expectedUpdatedAt: '2026-08-04T11:00:00.000Z' },
        )
      }
    },
  )

  it.each([
    ['older', '2026-08-04T10:00:00.000Z', false],
    ['equal', '2026-08-04T11:00:00.000Z', false],
    ['newer', '2026-08-04T12:00:00.000Z', true],
  ] as const)(
    'uses the saved cursor when reconnecting to the same project with %s remote data',
    async (_age, updatedAt, importsRemote) => {
      const localData = {
        ...structuredClone(DEFAULT_CHECKLIST_DATA),
        daily: [
          ...DEFAULT_CHECKLIST_DATA.daily,
          {
            id: 'local-task',
            text: 'Local task',
            isCompleted: false,
            isHidden: false,
            order: DEFAULT_CHECKLIST_DATA.daily.length + 1,
            tags: [],
          },
        ],
      }
      const initialCursor: CloudSyncCursor = {
        projectId: config.projectId,
        lastSeenAt: '2026-08-04T11:00:00.000Z',
        lastSuccessfulSyncAt: '2026-08-04T11:01:00.000Z',
      }
      const metadata = createMetadata(config, initialCursor)
      const port = createPort({
        captureSnapshot: vi.fn(() => ({ data: localData, operationVersion: 1, operations: [] })),
      })
      const remote = createRemote({
        pull: vi.fn(async () => ({ data: remoteData, updatedAt })),
      })
      const synchronization = createCloudSynchronization({
        initialData: localData,
        syncPort: port,
        remote,
        metadata,
        runtime: createRuntime().runtime,
      })

      await synchronization.configure(config.projectId, 'new-key')

      expect(metadata.saveCursor).toHaveBeenCalledWith(initialCursor)
      if (importsRemote) {
        expect(port.applyRemoteSnapshot).toHaveBeenCalledWith(remoteData)
        expect(remote.push).not.toHaveBeenCalled()
      } else {
        expect(port.applyRemoteSnapshot).not.toHaveBeenCalled()
        expect(remote.push).toHaveBeenCalledWith(
          { projectId: config.projectId, anonKey: 'new-key' },
          expect.objectContaining({ daily: localData.daily }),
          { expectedUpdatedAt: initialCursor.lastSeenAt },
        )
      }
    },
  )

  it('cancels stale validation when synchronization restarts', async () => {
    const staleValidation = createDeferred<{ ok: true }>()
    const operations = [
      {
        version: 2,
        transition: {
          kind: 'set-item-completed' as const,
          cycle: 'daily' as const,
          id: 'remote',
          isCompleted: true,
        },
      },
    ]
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'pending-1',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 2,
          operations,
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const port = createPort()
    const remote = createRemote({
      validate: vi
        .fn()
        .mockReturnValueOnce(staleValidation.promise)
        .mockResolvedValue({ ok: true }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(remote.validate).toHaveBeenCalledOnce()
    synchronization.stop()
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(port.restorePendingOperations).toHaveBeenCalledOnce()
    staleValidation.resolve({ ok: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(port.restorePendingOperations).toHaveBeenCalledOnce()
    synchronization.stop()
  })

  it('hydrates and acknowledges a background sync result sent to an open page', async () => {
    let notifyResult: (() => void) | undefined
    let data = structuredClone(remoteData)
    let operations: ChecklistPendingOperation[] = []
    const load = vi
      .fn()
      .mockResolvedValueOnce({ pending: null, lastResult: null })
      .mockResolvedValueOnce({
        pending: null,
        lastResult: {
          status: 'applied' as const,
          changeId: 'pending-1',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          updatedAt: '2026-08-04T13:00:00.000Z',
          operationVersion: 2,
        },
      })
    const background = createBackground({
      load,
      stage: vi.fn(async () => ({ changeId: 'pending-1', registration: 'ready' as const })),
      subscribeResults: vi.fn((listener) => {
        notifyResult = listener
        return () => undefined
      }),
    })
    const port = createPort({
      captureSnapshot: vi.fn(() => ({ data, operationVersion: 2, operations })),
      acknowledgeOperationsThrough: vi.fn((version) => {
        operations = operations.filter((operation) => operation.version > version)
      }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote: createRemote(),
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(data, null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    data = structuredClone(remoteData)
    data.daily[0] = { ...data.daily[0], text: 'Local edit' }
    operations = [
      {
        version: 2,
        transition: {
          kind: 'edit-item',
          cycle: 'daily',
          id: 'remote',
          text: 'Local edit',
          tags: [],
        },
      },
    ]
    synchronization.updateLocalData(data, 2)
    await vi.advanceTimersByTimeAsync(0)
    expect(background.stage).toHaveBeenCalledOnce()
    notifyResult?.()
    for (let index = 0; index < 5; index += 1) await Promise.resolve()

    expect(port.acknowledgeOperationsThrough).toHaveBeenCalledWith(2)
    expect(background.clearResult).toHaveBeenCalledOnce()
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: false,
      backgroundSyncStatus: 'ready',
    })
    synchronization.stop()
  })

  it('only pulls on startup when an applied receipt belongs to another page and no edits are pending', async () => {
    const updatedAt = '2026-08-04T13:00:00.000Z'
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: null,
        lastResult: {
          status: 'applied' as const,
          changeId: 'other-page-result',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          updatedAt,
          operationVersion: 2,
        },
      })),
    })
    const port = createPort()
    const remote = createRemote({ pull: vi.fn(async () => ({ data: remoteData, updatedAt })) })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: updatedAt,
        lastSuccessfulSyncAt: updatedAt,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.stop()

    expect(remote.pull).toHaveBeenCalledOnce()
    expect(remote.push).not.toHaveBeenCalled()
    expect(port.acknowledgeOperationsThrough).not.toHaveBeenCalled()
    expect(background.clearResult).not.toHaveBeenCalled()
  })

  it('keeps local edits and the applied receipt when another page reports the same operation version', async () => {
    let notifyResult: (() => void) | undefined
    let data = structuredClone(remoteData)
    let operations: ChecklistPendingOperation[] = []
    let lastResult: BackgroundSyncStoredState['lastResult'] = null
    let changeNumber = 0
    const port = createPort({
      applyRemoteSnapshot: vi.fn(async () => ({
        outcome: 'merged' as const,
        skippedOperations: 0,
      })),
      captureSnapshot: vi.fn(() => ({
        data,
        operationVersion: operations.reduce(
          (latest, operation) => Math.max(latest, operation.version),
          0,
        ),
        operations,
      })),
      acknowledgeOperationsThrough: vi.fn((version) => {
        operations = operations.filter((operation) => operation.version > version)
      }),
    })
    const background = createBackground({
      load: vi.fn(async () => ({ pending: null, lastResult })),
      stage: vi.fn(async () => ({
        changeId: `page-${++changeNumber}`,
        registration: 'ready' as const,
      })),
      clearResult: vi.fn(async (_config, changeId) => {
        if (lastResult?.changeId !== changeId) return false
        lastResult = null
        return true
      }),
      subscribeResults: vi.fn((listener) => {
        notifyResult = listener
        return () => undefined
      }),
    })
    const remote = createRemote({
      pull: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ data: remoteData, updatedAt: '2026-08-04T13:00:00.000Z' }),
    })
    const synchronization = createCloudSynchronization({
      initialData: data,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(data, null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    data = structuredClone(remoteData)
    data.daily[0] = { ...data.daily[0], text: 'Edited locally', isCompleted: true }
    operations = [
      {
        version: 1,
        transition: {
          kind: 'edit-item',
          cycle: 'daily',
          id: 'remote',
          text: 'Edited locally',
          tags: [],
        },
      },
      {
        version: 2,
        transition: { kind: 'set-item-completed', cycle: 'daily', id: 'remote', isCompleted: true },
      },
    ]
    synchronization.updateLocalData(data, 2)
    await vi.advanceTimersByTimeAsync(0)
    expect(background.stage).toHaveBeenCalledOnce()
    lastResult = {
      status: 'applied',
      changeId: 'other-page-result',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      updatedAt: '2026-08-04T12:59:00.000Z',
      operationVersion: 2,
    }
    notifyResult?.()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(port.acknowledgeOperationsThrough).toHaveBeenCalledOnce()
    expect(port.acknowledgeOperationsThrough).toHaveBeenCalledWith(2)
    expect(remote.pull).toHaveBeenCalledTimes(2)
    expect(remote.push).toHaveBeenCalledOnce()
    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        daily: [expect.objectContaining({ text: 'Edited locally', isCompleted: true })],
      }),
      expect.any(Object),
    )
    expect(operations).toEqual([])
    expect(background.clearResult).not.toHaveBeenCalledWith(config, 'other-page-result')
    expect(lastResult).toMatchObject({
      status: 'applied',
      changeId: 'other-page-result',
      operationVersion: 2,
    })
    synchronization.stop()
  })

  it.each([
    {
      name: 'does not rewrite a merge committed while a worker notification was in flight',
      notificationTiming: 'before-page-acknowledge',
    },
    {
      name: 'does not rewrite a merge acknowledged before worker hydration completes',
      notificationTiming: 'during-page-acknowledge',
    },
    {
      name: 'writes pending edits when the worker notification arrives before the page writes',
      notificationTiming: 'before-page-push',
    },
    {
      name: 'does not rewrite a merge when a queued push joins a worker-triggered sync',
      notificationTiming: 'with-queued-push',
    },
  ])('$name', async ({ notificationTiming }) => {
    const pageResponseInFlight = notificationTiming !== 'before-page-push'
    const waitForPageAcknowledge =
      notificationTiming === 'during-page-acknowledge' ? createDeferred<void>() : undefined
    const waitForPagePull =
      notificationTiming === 'with-queued-push' ? createDeferred<void>() : undefined
    const initialUpdatedAt = '2026-08-04T11:00:00.000Z'
    const workerUpdatedAt = '2026-08-04T11:00:01.000Z'
    const mergedUpdatedAt = '2026-08-04T11:00:02.000Z'
    const addedItem = {
      ...remoteData.daily[0],
      id: 'added',
      text: 'Added by another tab',
      order: 2,
    }
    const addedData = { ...remoteData, daily: [...remoteData.daily, addedItem] }
    const mergedData = {
      ...addedData,
      daily: [{ ...remoteData.daily[0], isCompleted: true }, addedItem],
    }
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: initialUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    const controller = createChecklistController({
      initialData: structuredClone(remoteData),
      adapter: createChecklistStorageAdapter({
        storage: localStorage,
        createWriterId: () => 'editor',
      }),
    })
    await controller.start()

    let cloud = { data: remoteData, updatedAt: initialUpdatedAt }
    const writes: Array<
      CloudPushResult & {
        source: 'worker' | 'page'
        data: ChecklistData
        expectedUpdatedAt: string | null
      }
    > = []
    const write = (
      source: 'worker' | 'page',
      data: ChecklistData,
      expectedUpdatedAt: string | null,
    ) => {
      const outcome = expectedUpdatedAt === cloud.updatedAt ? 'applied' : 'conflict'
      if (outcome === 'applied') {
        const updatedAt = new Date(Date.parse(cloud.updatedAt) + 1000).toISOString()
        cloud = { data: structuredClone(data), updatedAt }
      }
      const result = { outcome, updatedAt: cloud.updatedAt } as const
      writes.push({ source, data, expectedUpdatedAt, ...result })
      return result
    }
    const pageResponse = createDeferred<void>()
    let notifyRealtime: (() => void) | undefined
    const remote = createRemote({
      pull: vi.fn(async () => structuredClone(cloud)),
      push: vi.fn(async (_config, data, options) => {
        const result = write('page', data, options?.expectedUpdatedAt ?? null)
        if (pageResponseInFlight && writes.length === 2) await pageResponse.promise
        return result
      }),
      subscribe: vi.fn((_config, listener) => {
        notifyRealtime = listener
        return () => undefined
      }),
    })

    let pending: BackgroundSyncStoredState['pending'] = null
    let changeNumber = 0
    let notifyWorkerResult: (() => void) | undefined
    const background = createBackground({
      subscribeResults: vi.fn((listener) => {
        notifyWorkerResult = listener
        return () => undefined
      }),
      load: vi.fn(async () => ({ pending, lastResult: null })),
      stage: vi.fn(async ({ data, expectedUpdatedAt, operationVersion, operations }) => {
        pending = {
          id: `page-${++changeNumber}`,
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: config.anonKey,
          data,
          expectedUpdatedAt,
          operationVersion,
          operations,
          status: 'pending',
          queuedAt: initialUpdatedAt,
        }
        return { changeId: pending.id, registration: 'ready' as const }
      }),
      clear: vi.fn(async () => {
        if (waitForPageAcknowledge) await waitForPageAcknowledge.promise
        pending = null
      }),
      acknowledge: vi.fn(async (_config, changeId) => {
        if (!pending) return 'missing'
        if (pending.id !== changeId) return 'newer-pending'
        pending = null
        return 'acknowledged'
      }),
    })
    const synchronization = createCloudSynchronization({
      initialData: controller.getSnapshot(),
      syncPort: controller.syncPort,
      remote,
      background,
      metadata,
      runtime: createRuntime().runtime,
    })
    const unsubscribe = controller.subscribe(() => {
      const data = controller.getSnapshot()
      const operationVersion = getPendingOperationVersion(controller.syncPort)
      void Promise.resolve().then(() => synchronization.updateLocalData(data, operationVersion))
    })

    try {
      synchronization.updateLocalData(controller.getSnapshot(), null)
      synchronization.start()
      await vi.advanceTimersByTimeAsync(0)
      write('worker', addedData, initialUpdatedAt)
      if (waitForPagePull) {
        vi.mocked(remote.pull).mockImplementationOnce(async () => {
          await waitForPagePull.promise
          return structuredClone(cloud)
        })
        notifyRealtime?.()
        await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
        expect(synchronization.getSnapshot().syncStatus).toBe('syncing')
      }
      if (!pageResponseInFlight) {
        notifyRealtime?.()
        await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
        expect(metadata.loadCursor(config)?.lastSeenAt).toBe(workerUpdatedAt)
      }
      controller.toggleItem('daily', 'remote')
      await vi.advanceTimersByTimeAsync(0)
      expect((await background.load()).pending?.operations).toHaveLength(1)
      if (pageResponseInFlight) {
        if (waitForPagePull) {
          waitForPagePull.resolve(undefined)
          await vi.advanceTimersByTimeAsync(0)
        } else {
          notifyRealtime?.()
          await vi.advanceTimersByTimeAsync(MS.REALTIME_DEBOUNCE)
        }
        expect(writes[1]).toMatchObject({
          source: 'page',
          outcome: 'applied',
          updatedAt: mergedUpdatedAt,
        })
      } else {
        expect(writes).toHaveLength(1)
      }

      const clearCount = vi.mocked(background.clear).mock.calls.length
      if (waitForPageAcknowledge) {
        vi.mocked(background.load).mockImplementationOnce(async () => {
          const stored = { pending, lastResult: null }
          pageResponse.resolve(undefined)
          return stored
        })
      }
      notifyWorkerResult?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(background.clear).toHaveBeenCalledTimes(clearCount + 1)
      if (pageResponseInFlight) {
        expect((await background.load()).pending).toBeNull()
        pageResponse.resolve(undefined)
        await vi.advanceTimersByTimeAsync(0)
        expect(controller.syncPort.captureSnapshot().operations).toEqual([])
        if (waitForPageAcknowledge) {
          expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(false)
          waitForPageAcknowledge.resolve(undefined)
          await vi.advanceTimersByTimeAsync(0)
        }
      }

      await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
      expect(writes).toEqual([
        {
          source: 'worker',
          outcome: 'applied',
          expectedUpdatedAt: initialUpdatedAt,
          updatedAt: workerUpdatedAt,
          data: addedData,
        },
        {
          source: 'page',
          outcome: 'applied',
          expectedUpdatedAt: workerUpdatedAt,
          updatedAt: mergedUpdatedAt,
          data: mergedData,
        },
      ])
      expect(cloud).toEqual({ data: mergedData, updatedAt: mergedUpdatedAt })
      expect(controller.getSnapshot()).toEqual(mergedData)
      expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(false)
      expect(controller.syncPort.captureSnapshot().operations).toEqual([])
      expect((await background.load()).pending).toBeNull()
      expect(metadata.loadCursor(config)?.lastSeenAt).toBe(mergedUpdatedAt)
    } finally {
      waitForPagePull?.resolve(undefined)
      pageResponse.resolve(undefined)
      waitForPageAcknowledge?.resolve(undefined)
      unsubscribe()
      synchronization.stop()
      controller.stop()
    }
  })

  it('does not rewrite data already applied by the background before manual sync', async () => {
    let storedValue = JSON.stringify({
      data: structuredClone(remoteData),
      revision: '1:origin' as ChecklistRevision,
    })
    const storage = {
      getItem: () => storedValue,
      setItem: (_key: string, value: string) => {
        storedValue = value
      },
    } as unknown as Storage
    const controller = createChecklistController({
      initialData: structuredClone(remoteData),
      adapter: createChecklistStorageAdapter({ storage, createWriterId: () => 'editor' }),
    })
    await controller.start()

    let notifyResult: (() => void) | undefined
    const background = createBackground({
      stage: vi.fn(async () => ({ changeId: 'pending-1', registration: 'ready' as const })),
      load: vi
        .fn()
        .mockResolvedValueOnce({ pending: null, lastResult: null })
        .mockResolvedValueOnce({
          pending: null,
          lastResult: {
            status: 'applied' as const,
            changeId: 'pending-1',
            supabaseUrl: 'https://project.supabase.co',
            publishableKey: 'key',
            updatedAt: '2026-08-04T13:00:00.000Z',
            operationVersion: 1,
          },
        }),
      subscribeResults: vi.fn((listener) => {
        notifyResult = listener
        return () => undefined
      }),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: controller.getSnapshot(),
      syncPort: controller.syncPort,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    const unsubscribe = controller.subscribe(() => {
      const data = controller.getSnapshot()
      const operationVersion = getPendingOperationVersion(controller.syncPort)
      void Promise.resolve().then(() => synchronization.updateLocalData(data, operationVersion))
    })
    synchronization.updateLocalData(controller.getSnapshot(), null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    controller.editItem('daily', 'remote', 'Applied by worker', [])
    await vi.advanceTimersByTimeAsync(0)
    expect(getPendingOperationVersion(controller.syncPort)).toBe(1)
    expect(background.stage).toHaveBeenCalledOnce()
    notifyResult?.()
    await vi.advanceTimersByTimeAsync(700)
    expect(getPendingOperationVersion(controller.syncPort)).toBeNull()

    vi.mocked(remote.pull).mockResolvedValue({
      data: structuredClone(controller.getSnapshot()),
      updatedAt: '2026-08-04T13:00:00.000Z',
    })
    await expect(synchronization.syncNow()).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE * 2)

    expect(remote.push).not.toHaveBeenCalled()
    expect(getPendingOperationVersion(controller.syncPort)).toBeNull()
    expect(synchronization.getSnapshot()).toMatchObject({
      syncStatus: 'connected',
      hasPendingLocalChanges: false,
    })
    unsubscribe()
    synchronization.stop()
    controller.stop()
  })

  it.each([
    ['missing remote data', null],
    [
      'different remote data',
      {
        data: { ...remoteData, daily: [] },
        updatedAt: '2026-08-04T13:00:00.000Z',
      },
    ],
  ])('continues manual sync when there is %s', async (_label, pulled) => {
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData, null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockResolvedValue(pulled)

    await expect(synchronization.syncNow()).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledOnce()
    synchronization.stop()
  })

  it('pushes an unacknowledged operation even when the pulled data matches', async () => {
    const operations: ChecklistPendingOperation[] = []
    const port = createPort({
      captureSnapshot: vi.fn(() => ({ data: remoteData, operationVersion: 1, operations })),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData, null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    operations.push({
      version: 1,
      transition: {
        kind: 'edit-item',
        cycle: 'daily',
        id: 'remote',
        text: remoteData.daily[0].text,
        tags: [],
      },
    })
    expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(false)
    vi.mocked(remote.pull).mockResolvedValue({
      data: structuredClone(remoteData),
      updatedAt: '2026-08-04T13:00:00.000Z',
    })

    await expect(synchronization.syncNow()).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledOnce()
    expect(port.acknowledgeOperationsThrough).toHaveBeenCalledWith(1)
    synchronization.stop()
  })

  it('pushes a new edit made while the manual pull is in flight', async () => {
    const pulled = createDeferred<{ data: ChecklistData; updatedAt: string } | null>()
    let localData = structuredClone(remoteData)
    const operations: ChecklistPendingOperation[] = []
    const port = createPort({
      captureSnapshot: vi.fn(() => ({ data: localData, operationVersion: 1, operations })),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: localData,
      syncPort: port,
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(localData, null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockReturnValue(pulled.promise)

    const syncPromise = synchronization.syncNow()
    await Promise.resolve()
    localData = structuredClone(localData)
    localData.daily[0].text = 'Edited during pull'
    operations.push({
      version: 1,
      transition: {
        kind: 'edit-item',
        cycle: 'daily',
        id: 'remote',
        text: localData.daily[0].text,
        tags: [],
      },
    })
    synchronization.updateLocalData(localData, 1)
    pulled.resolve({ data: structuredClone(remoteData), updatedAt: '2026-08-04T13:00:00.000Z' })

    await expect(syncPromise).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ daily: [expect.objectContaining({ text: 'Edited during pull' })] }),
      expect.any(Object),
    )
    synchronization.stop()
  })

  it('keeps the write-capability error when manual sync data matches', async () => {
    const remote = createRemote({
      supportsConditionalWrite: vi.fn(async () => {
        throw new Error('capability probe failed')
      }),
      pull: vi.fn(async () => ({
        data: structuredClone(remoteData),
        updatedAt: '2026-08-04T13:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    await expect(synchronization.syncNow()).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })
    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('capability-unknown')
  })

  it('preserves another project queue when manual sync data matches', async () => {
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'other-project',
          supabaseUrl: 'https://other-project.supabase.co',
          publishableKey: 'other-key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 1,
          operations: [],
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData, null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockResolvedValue({
      data: structuredClone(remoteData),
      updatedAt: '2026-08-04T13:00:00.000Z',
    })

    await expect(synchronization.syncNow()).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.clear).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('preserved-other-project')
    synchronization.stop()
  })

  it('still pushes a merge when the resulting data matches the remote snapshot', async () => {
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: structuredClone(remoteData),
        updatedAt: '2026-08-04T13:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort({
        applyRemoteSnapshot: vi.fn(async () => ({
          outcome: 'merged' as const,
          skippedOperations: 0,
        })),
      }),
      remote,
      background: createBackground(),
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: '2026-08-04T12:00:00.000Z',
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    await expect(synchronization.syncNow()).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledOnce()
  })

  it('keeps the initial configuration write when remote data matches', async () => {
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: structuredClone(remoteData),
        updatedAt: '2026-08-04T13:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(null),
      runtime: createRuntime().runtime,
    })

    await expect(synchronization.configure('project', 'key')).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledOnce()
  })

  it('does not consume a background result from another project', async () => {
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: null,
        lastResult: {
          status: 'applied' as const,
          changeId: 'other-project-change',
          supabaseUrl: 'https://other-project.supabase.co',
          publishableKey: 'other-key',
          updatedAt: '2026-08-04T13:00:00.000Z',
          operationVersion: 2,
        },
      })),
    })
    const port = createPort()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote: createRemote(),
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(port.acknowledgeOperationsThrough).not.toHaveBeenCalled()
    expect(background.clearResult).not.toHaveBeenCalled()
    synchronization.stop()
  })

  it('returns the validation result from configure', async () => {
    const remote = createRemote({
      validate: vi.fn(async () => ({ ok: false, reason: 'auth' as const })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata: createMetadata(null),
      runtime: createRuntime().runtime,
    })

    const result = await synchronization.configure('bad', 'bad')

    expect(result).toEqual({ ok: false, error: expect.any(String) })
    expect(synchronization.getSnapshot()).toMatchObject({
      isConfigured: false,
      syncStatus: 'disconnected',
    })
  })

  it('applies only the most recently requested configuration', async () => {
    const firstValidation = createDeferred<{ ok: true }>()
    const secondValidation = createDeferred<{ ok: true }>()
    const remote = createRemote({
      validate: vi.fn((projectUrl) =>
        projectUrl === 'first-project' ? firstValidation.promise : secondValidation.promise,
      ),
    })
    const metadata = createMetadata(null)
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata,
      runtime: createRuntime().runtime,
    })

    const firstRequest = synchronization.configure('first-project', 'first-key')
    const secondRequest = synchronization.configure('second-project', 'second-key')
    secondValidation.resolve({ ok: true })

    await expect(secondRequest).resolves.toEqual({ ok: true })
    firstValidation.resolve({ ok: true })

    await expect(firstRequest).resolves.toEqual({ ok: false, error: 'cancelled' })
    expect(metadata.saveConfig).toHaveBeenCalledOnce()
    expect(metadata.saveConfig).toHaveBeenCalledWith({
      projectId: 'second-project',
      anonKey: 'second-key',
    })
  })

  it('does not hydrate or enqueue a manual sync after its session ends', async () => {
    const deferredCapability = createDeferred<boolean>()
    const remote = createRemote({
      supportsConditionalWrite: vi.fn(() => deferredCapability.promise),
    })
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    const syncPromise = synchronization.syncNow()
    synchronization.stop()
    deferredCapability.resolve(true)

    await expect(syncPromise).resolves.toEqual({ ok: false, error: 'cancelled' })
    expect(background.load).not.toHaveBeenCalled()
    expect(remote.pull).not.toHaveBeenCalled()
    expect(remote.push).not.toHaveBeenCalled()
  })

  it('cancels a manual sync if its session changes during the pull notification', async () => {
    const pulled = createDeferred<{ data: ChecklistData; updatedAt: string } | null>()
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockReturnValueOnce(pulled.promise)

    let restarted = false
    const unsubscribe = synchronization.subscribe(() => {
      if (!restarted && synchronization.getSnapshot().syncStatus === 'connected') {
        restarted = true
        synchronization.stop()
        synchronization.start()
      }
    })
    const syncPromise = synchronization.syncNow()
    await Promise.resolve()
    pulled.resolve({ data: structuredClone(remoteData), updatedAt: '2026-08-04T13:00:00.000Z' })

    await expect(syncPromise).resolves.toEqual({ ok: false, error: 'cancelled' })
    expect(restarted).toBe(true)
    expect(remote.push).not.toHaveBeenCalled()
    unsubscribe()
    synchronization.stop()
  })

  it('cancels an old foreground write when its lock is granted after restart', async () => {
    const grantLock = createDeferred<void>()
    const request = vi.fn(
      async (_name: string, _options: LockOptions, operation: () => Promise<unknown>) => {
        await grantLock.promise
        return operation()
      },
    )
    vi.stubGlobal('navigator', { locks: { request } })
    const remote = createRemote()
    const background = createBackground({ settleAttempt: vi.fn(async () => undefined) })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    try {
      synchronization.start()
      await vi.advanceTimersByTimeAsync(0)
      const sync = synchronization.syncNow()
      await vi.advanceTimersByTimeAsync(0)
      expect(request).toHaveBeenCalledWith(
        'flowboard-cloud-sync',
        { mode: 'exclusive' },
        expect.any(Function),
      )

      synchronization.stop()
      synchronization.start()
      grantLock.resolve()

      await expect(sync).resolves.toEqual({ ok: false, error: 'cancelled' })
      expect(background.stage).not.toHaveBeenCalled()
      expect(remote.push).not.toHaveBeenCalled()
    } finally {
      grantLock.resolve()
      synchronization.stop()
      vi.unstubAllGlobals()
    }
  })

  it.each(['during staging', 'after submission', 'in another tab'] as const)(
    'settles the foreground attempt when synchronization stops %s',
    async (stopPoint) => {
      const pendingStage = createDeferred<{ changeId: string; registration: 'ready' }>()
      const pendingReply = createDeferred<CloudPushResult>()
      const updatedAt = '2026-08-04T13:00:00.000Z'
      const changeId = 'foreground-stage'
      const remote = createRemote({ push: vi.fn(() => pendingReply.promise) })
      const background = createBackground({
        stage: vi.fn(() => pendingStage.promise),
        settleAttempt: vi.fn(async () => undefined),
      })
      const port = createPort()
      const { runtime } = createRuntime()
      const metadata = createMetadata()
      const synchronization = createCloudSynchronization({
        initialData: remoteData,
        syncPort: port,
        remote,
        background,
        metadata,
        runtime,
      })
      synchronization.start()
      await vi.advanceTimersByTimeAsync(0)
      vi.mocked(port.captureSnapshot).mockReturnValue({
        data: remoteData,
        operationVersion: 2,
        operations: [
          {
            version: 2,
            transition: {
              kind: 'set-item-completed',
              cycle: 'daily',
              id: 'remote',
              isCompleted: true,
            },
          },
        ],
      })
      const sync = synchronization.syncNow()
      await vi.advanceTimersByTimeAsync(0)
      expect(background.stage).toHaveBeenCalledWith(
        expect.objectContaining({ foregroundWrite: true }),
      )
      if (stopPoint !== 'during staging') {
        pendingStage.resolve({ changeId, registration: 'ready' })
        await vi.advanceTimersByTimeAsync(0)
        expect(remote.push).toHaveBeenCalledOnce()
      }

      if (stopPoint === 'in another tab') {
        await background.clear(config)
        metadata.clearConfig(config)
        vi.mocked(background.acknowledge).mockResolvedValue('missing')
      } else {
        synchronization.stop()
      }
      pendingStage.resolve({ changeId, registration: 'ready' })
      pendingReply.resolve({ outcome: 'applied', updatedAt })
      const result = await sync
      synchronization.stop()
      expect(result).toEqual({ ok: false, error: 'cancelled' })

      if (stopPoint === 'during staging') {
        expect(background.settleAttempt).toHaveBeenCalledExactlyOnceWith(
          config,
          changeId,
          'not-applied',
        )
        expect(background.acknowledge).not.toHaveBeenCalled()
        expect(remote.push).not.toHaveBeenCalled()
        expect(runtime.broadcast).not.toHaveBeenCalled()
      } else if (stopPoint === 'after submission') {
        expect(background.acknowledge).toHaveBeenCalledOnce()
        expect(runtime.broadcast).toHaveBeenCalledExactlyOnceWith({
          type: 'sync-updated',
          updatedAt,
        })
      } else {
        expect(background.acknowledge).toHaveBeenCalledExactlyOnceWith(
          config,
          changeId,
          updatedAt,
          true,
        )
        expect(runtime.broadcast).not.toHaveBeenCalled()
      }
      expect(port.acknowledgeOperationsThrough).not.toHaveBeenCalled()
      expect(metadata.saveCursor).not.toHaveBeenCalled()
    },
  )

  it('does not rewrite unchanged data when a read-only event joins queued manual sync', async () => {
    const initialPull = createDeferred<{ data: ChecklistData; updatedAt: string }>()
    const pulledData = {
      data: structuredClone(remoteData),
      updatedAt: '2026-08-04T13:00:00.000Z',
    }
    const remote = createRemote({
      pull: vi
        .fn<CloudSynchronizationRemoteAdapter['pull']>()
        .mockReturnValueOnce(initialPull.promise)
        .mockResolvedValue(pulledData),
    })
    const runtime = createRuntime()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: runtime.runtime,
    })
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(remote.pull).toHaveBeenCalledOnce()

    const syncPromise = synchronization.syncNow()
    runtime.triggerCrossTab()
    expect(remote.pull).toHaveBeenCalledOnce()
    initialPull.resolve(pulledData)

    const result = await syncPromise
    synchronization.stop()
    expect(result).toEqual({ ok: true })
    expect(remote.pull).toHaveBeenCalledTimes(2)
    expect(remote.push).not.toHaveBeenCalled()
  })

  it('does not retry a manual CAS conflict if the session changes during the conflict pull notification', async () => {
    const conflictPull = createDeferred<{ data: ChecklistData; updatedAt: string }>()
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull)
      .mockClear()
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(conflictPull.promise)
    vi.mocked(remote.push).mockResolvedValueOnce({
      outcome: 'conflict',
      updatedAt: '2026-08-04T13:00:00.000Z',
    })

    let restarted = false
    const unsubscribe = synchronization.subscribe(() => {
      const snapshot = synchronization.getSnapshot()
      if (!restarted && snapshot.syncStatus === 'connected' && snapshot.lastSyncTime !== null) {
        restarted = true
        synchronization.stop()
        synchronization.start()
      }
    })
    const syncPromise = synchronization.syncNow()
    await vi.advanceTimersByTimeAsync(0)
    expect(remote.pull).toHaveBeenCalledTimes(2)
    expect(remote.push).toHaveBeenCalledOnce()
    conflictPull.resolve({
      data: structuredClone(remoteData),
      updatedAt: '2026-08-04T13:00:00.000Z',
    })

    const result = await syncPromise
    unsubscribe()
    synchronization.stop()
    expect(restarted).toBe(true)
    expect(result).toEqual({ ok: false, error: 'cancelled' })
    expect(remote.push).toHaveBeenCalledOnce()
  })

  it('does not repeat a conflicted manual sync after its push debounce', async () => {
    const remote = createRemote({
      push: vi
        .fn()
        .mockResolvedValueOnce({ outcome: 'conflict', updatedAt: null })
        .mockResolvedValueOnce({ outcome: 'applied', updatedAt: '2026-08-04T12:01:00.000Z' }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const changedData = structuredClone(remoteData)
    changedData.daily[0].text = 'Manual sync before debounce'
    synchronization.updateLocalData(changedData)

    await expect(synchronization.syncNow()).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledTimes(2)
    const outcomes = await Promise.all(
      vi.mocked(remote.push).mock.results.map(({ value }) => value),
    )
    expect(outcomes.map(({ outcome }) => outcome)).toEqual(['conflict', 'applied'])

    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).toHaveBeenCalledTimes(2)
    synchronization.stop()
  })

  it('cancels a push debounce created while manual sync preflight is pending', async () => {
    const deferredCapability = createDeferred<boolean>()
    const remote = createRemote({
      supportsConditionalWrite: vi.fn().mockResolvedValue(false),
    })
    let checklistData = remoteData
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort({
        captureSnapshot: vi.fn(() => ({
          data: checklistData,
          operationVersion: 0,
          operations: [],
        })),
      }),
      remote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const pendingData = structuredClone(remoteData)
    pendingData.daily[0].text = 'Pending before preflight'
    checklistData = pendingData
    synchronization.updateLocalData(pendingData)
    remote.supportsConditionalWrite = vi.fn(() => deferredCapability.promise)

    const syncPromise = synchronization.syncNow()
    await Promise.resolve()
    const latestData = structuredClone(pendingData)
    latestData.daily[0].text = 'Edited during preflight'
    checklistData = latestData
    synchronization.updateLocalData(latestData)
    deferredCapability.resolve(true)

    await expect(syncPromise).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).toHaveBeenCalledOnce()
    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        daily: [expect.objectContaining({ text: 'Edited during preflight' })],
      }),
      expect.any(Object),
    )
    synchronization.stop()
  })

  it('clears sync state when configure switches to another project', async () => {
    const metadata = createMetadata()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      metadata,
      runtime: createRuntime().runtime,
    })

    await synchronization.configure('other-project', 'new-key')

    expect(metadata.saveCursor).toHaveBeenCalledWith({
      projectId: 'other-project',
      lastSeenAt: null,
      lastSuccessfulSyncAt: null,
    })
  })

  it('preserves sync state when configure uses the same canonical project', async () => {
    const initialCursor: CloudSyncCursor = {
      projectId: 'project',
      lastSeenAt: '2026-08-04T11:00:00.123456Z',
      lastSuccessfulSyncAt: '2026-08-04T11:01:00.000Z',
    }
    const metadata = createMetadata(config, initialCursor)
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      metadata,
      runtime: createRuntime().runtime,
    })

    await synchronization.configure('https://project.supabase.co/', 'new-key')

    expect(metadata.saveCursor).toHaveBeenCalledWith({
      projectId: 'https://project.supabase.co/',
      lastSeenAt: initialCursor.lastSeenAt,
      lastSuccessfulSyncAt: initialCursor.lastSuccessfulSyncAt,
    })
  })

  it('applies remote data through the Checklist controller seam and pushes a merge', async () => {
    const mergedData = {
      ...remoteData,
      daily: [{ ...remoteData.daily[0], text: 'Merged task' }],
    }
    const port = createPort({
      applyRemoteSnapshot: vi.fn(async () => ({
        outcome: 'merged' as const,
        skippedOperations: 0,
      })),
      captureSnapshot: vi.fn(() => ({ data: mergedData, operationVersion: 4, operations: [] })),
    })
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: remoteData,
        updatedAt: '2026-08-04T11:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(port.applyRemoteSnapshot).toHaveBeenCalledWith(remoteData)
    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ daily: mergedData.daily }),
      { expectedUpdatedAt: '2026-08-04T11:00:00.000Z' },
    )
    expect(port.acknowledgeOperationsThrough).toHaveBeenCalledWith(4)
  })

  it('suppresses the exact remote snapshot echo but keeps an equal local snapshot', async () => {
    let checklistData = structuredClone(DEFAULT_CHECKLIST_DATA)
    const port = createPort({
      applyRemoteSnapshot: vi.fn(async (data) => {
        checklistData = data
        return { outcome: 'applied' as const, skippedOperations: 0 }
      }),
      captureSnapshot: vi.fn(() => ({ data: checklistData, operationVersion: 1, operations: [] })),
    })
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: remoteData,
        updatedAt: '2026-08-04T11:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: checklistData,
      syncPort: port,
      remote,
      metadata: createMetadata(null, null),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(checklistData)

    await synchronization.configure(config.projectId, config.anonKey)
    synchronization.updateLocalData(checklistData)

    expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(false)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    expect(remote.push).not.toHaveBeenCalled()

    synchronization.updateLocalData(structuredClone(checklistData))

    expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(true)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    expect(remote.push).toHaveBeenCalledOnce()
  })

  it('does not push external checklist changes without local operations', async () => {
    const remote = createRemote()
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const externalData = structuredClone(remoteData)
    externalData.daily[0].text = 'Changed in another tab'
    synchronization.updateLocalData(externalData, null)

    expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(false)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.stage).not.toHaveBeenCalled()

    const localData = structuredClone(externalData)
    localData.daily[0].text = 'Edited in this tab'
    synchronization.updateLocalData(localData)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).toHaveBeenCalledOnce()
  })

  it('does not push a real Checklist storage update received from another tab', async () => {
    const initialSnapshot = {
      data: structuredClone(remoteData),
      revision: '1:origin' as ChecklistRevision,
    }
    let storedValue = JSON.stringify(initialSnapshot)
    const storage = {
      getItem: () => storedValue,
      setItem: (_key: string, value: string) => {
        storedValue = value
      },
    } as unknown as Storage
    const controller = createChecklistController({
      initialData: structuredClone(remoteData),
      adapter: createChecklistStorageAdapter({ storage, createWriterId: () => 'receiver' }),
    })
    await controller.start()

    const remote = createRemote()
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: controller.getSnapshot(),
      syncPort: controller.syncPort,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    const unsubscribe = controller.subscribe(() => {
      const data = controller.getSnapshot()
      const pendingOperationVersion = getPendingOperationVersion(controller.syncPort)
      void Promise.resolve().then(() =>
        synchronization.updateLocalData(data, pendingOperationVersion),
      )
    })
    synchronization.updateLocalData(controller.getSnapshot(), null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const externalData = structuredClone(remoteData)
    externalData.daily[0].text = 'Changed in another tab'
    storedValue = JSON.stringify({
      data: externalData,
      revision: '2:origin' as ChecklistRevision,
    })
    window.dispatchEvent(
      new StorageEvent('storage', { key: CHECKLIST_STORAGE_KEY, newValue: storedValue }),
    )

    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(controller.getSnapshot().daily[0].text).toBe('Changed in another tab')
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.stage).not.toHaveBeenCalled()

    unsubscribe()
    synchronization.stop()
    controller.stop()
  })

  it('does not queue another push when a storage merge replays the same pending operation', async () => {
    let storedValue = JSON.stringify({
      data: structuredClone(remoteData),
      revision: '1:origin' as ChecklistRevision,
    })
    const storage = {
      getItem: () => storedValue,
      setItem: (_key: string, value: string) => {
        storedValue = value
      },
    } as unknown as Storage
    const controller = createChecklistController({
      initialData: structuredClone(remoteData),
      adapter: createChecklistStorageAdapter({ storage, createWriterId: () => 'editor' }),
    })
    await controller.start()

    const pendingPush = createDeferred<{
      outcome: 'applied'
      updatedAt: string
    }>()
    const remote = createRemote({
      push: vi.fn(() => pendingPush.promise),
    })
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: controller.getSnapshot(),
      syncPort: controller.syncPort,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    const unsubscribe = controller.subscribe(() => {
      const data = controller.getSnapshot()
      const pendingOperationVersion = getPendingOperationVersion(controller.syncPort)
      void Promise.resolve().then(() =>
        synchronization.updateLocalData(data, pendingOperationVersion),
      )
    })
    synchronization.updateLocalData(controller.getSnapshot(), null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    controller.editItem('daily', 'remote', 'Edited locally', [])
    await Promise.resolve()
    expect(getPendingOperationVersion(controller.syncPort)).toBe(1)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    expect(remote.push).toHaveBeenCalledOnce()

    storedValue = JSON.stringify({
      data: structuredClone(remoteData),
      revision: '2:origin' as ChecklistRevision,
    })
    window.dispatchEvent(
      new StorageEvent('storage', { key: CHECKLIST_STORAGE_KEY, newValue: storedValue }),
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(getPendingOperationVersion(controller.syncPort)).toBe(1)
    expect(JSON.parse(storedValue).revision).toBe('3:editor')
    expect(remote.push).toHaveBeenCalledOnce()
    pendingPush.resolve({ outcome: 'applied', updatedAt: '2026-08-04T12:01:00.000Z' })

    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE * 2)

    expect(controller.getSnapshot().daily[0].text).toBe('Edited locally')
    expect(remote.push).toHaveBeenCalledOnce()
    expect(vi.mocked(remote.push).mock.calls[0]?.[1]).toMatchObject({
      daily: [expect.objectContaining({ text: 'Edited locally' })],
    })

    unsubscribe()
    synchronization.stop()
    controller.stop()
  })

  it('settles a conflict without another remote write when the worker applied the same operation', async () => {
    const initialUpdatedAt = '2026-08-04T12:00:00.000Z'
    const workerUpdatedAt = '2026-08-04T12:01:00.000Z'
    const conflictPullUpdatedAt = '2026-08-04T12:00:59.000Z'
    let storedValue = JSON.stringify({
      data: structuredClone(remoteData),
      revision: '1:origin' as ChecklistRevision,
    })
    const storage = {
      getItem: () => storedValue,
      setItem: (_key: string, value: string) => {
        storedValue = value
      },
    } as unknown as Storage
    const onConflict = vi.fn()
    const controller = createChecklistController({
      initialData: structuredClone(remoteData),
      adapter: createChecklistStorageAdapter({ storage, createWriterId: () => 'editor' }),
      onConflict,
    })
    await controller.start()

    let cloud = { data: structuredClone(remoteData), updatedAt: initialUpdatedAt }
    let backgroundState: BackgroundSyncStoredState = { pending: null, lastResult: null }
    let nextChangeId = 0
    let changeId: string | null = null
    let notifyWorkerResult: (() => void) | undefined
    let pagePushStarted = false
    let conflictPullCount = 0
    const background = createBackground({
      subscribeResults: vi.fn((listener) => {
        notifyWorkerResult = listener
        return () => undefined
      }),
      load: vi.fn(async () => structuredClone(backgroundState)),
      stage: vi.fn(async (input) => {
        changeId = `change-${++nextChangeId}`
        backgroundState = {
          pending: {
            id: changeId,
            supabaseUrl: 'https://project.supabase.co',
            publishableKey: config.anonKey,
            data: structuredClone(input.data),
            expectedUpdatedAt: input.expectedUpdatedAt,
            operationVersion: input.operationVersion,
            operations: structuredClone(input.operations),
            status: 'pending',
            queuedAt: initialUpdatedAt,
          },
          lastResult: null,
        }
        return { changeId, registration: 'ready' as const }
      }),
      acknowledge: vi.fn(async (_activeConfig, acknowledgedId, updatedAt) => {
        const pending = backgroundState.pending
        if (pending && pending.id === acknowledgedId) {
          backgroundState = {
            pending: null,
            lastResult: {
              status: 'applied',
              changeId: acknowledgedId,
              supabaseUrl: 'https://project.supabase.co',
              publishableKey: config.anonKey,
              updatedAt,
              operationVersion: pending.operationVersion,
            },
          }
          return 'acknowledged' as const
        }
        if (
          backgroundState.lastResult?.status === 'applied' &&
          backgroundState.lastResult.changeId === acknowledgedId
        ) {
          return 'acknowledged' as const
        }
        return backgroundState.pending || backgroundState.lastResult
          ? ('newer-pending' as const)
          : ('missing' as const)
      }),
      clearResult: vi.fn(async (_activeConfig, clearedId) => {
        if (backgroundState.lastResult?.changeId !== clearedId) return false
        backgroundState = { ...backgroundState, lastResult: null }
        return true
      }),
    })
    const remote = createRemote({
      pull: vi.fn(async () => {
        if (pagePushStarted) conflictPullCount += 1
        return structuredClone(
          conflictPullCount === 1 ? { ...cloud, updatedAt: conflictPullUpdatedAt } : cloud,
        )
      }),
      push: vi.fn(async (_activeConfig, _data, options) => {
        pagePushStarted = true
        expect(options?.expectedUpdatedAt).toBe(initialUpdatedAt)
        const pending = backgroundState.pending
        expect(pending).not.toBeNull()
        if (!pending) throw new Error('Expected the page snapshot to be staged')
        changeId = pending.id
        cloud = { data: structuredClone(pending.data), updatedAt: workerUpdatedAt }
        backgroundState = {
          pending: null,
          lastResult: {
            status: 'applied',
            changeId: pending.id,
            supabaseUrl: pending.supabaseUrl,
            publishableKey: pending.publishableKey,
            updatedAt: workerUpdatedAt,
            operationVersion: pending.operationVersion,
          },
        }
        return { outcome: 'conflict' as const, updatedAt: conflictPullUpdatedAt }
      }),
    })
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: initialUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    const synchronization = createCloudSynchronization({
      initialData: controller.getSnapshot(),
      syncPort: controller.syncPort,
      remote,
      background,
      metadata,
      runtime: createRuntime().runtime,
    })
    const unsubscribe = controller.subscribe(() => {
      const data = controller.getSnapshot()
      const operationVersion = getPendingOperationVersion(controller.syncPort)
      void Promise.resolve().then(() => synchronization.updateLocalData(data, operationVersion))
    })

    try {
      synchronization.updateLocalData(controller.getSnapshot(), null)
      synchronization.start()
      await vi.advanceTimersByTimeAsync(0)

      controller.addItem('daily', {
        id: 'same-operation',
        text: 'Added by this tab',
        isCompleted: false,
        isHidden: false,
        order: 0,
        tags: [],
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(controller.syncPort.captureSnapshot().operations).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

      expect(remote.push).toHaveBeenCalledOnce()
      expect(conflictPullCount).toBe(2)
      expect(
        controller.getSnapshot().daily.filter((item) => item.id === 'same-operation'),
      ).toHaveLength(1)
      expect(controller.syncPort.captureSnapshot().operations).toEqual([])
      expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(false)
      expect(metadata.loadCursor(config)?.lastSeenAt).toBe(workerUpdatedAt)
      expect(onConflict).not.toHaveBeenCalled()

      notifyWorkerResult?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(background.clearResult).toHaveBeenCalledWith(config, changeId)
      expect(backgroundState).toEqual({ pending: null, lastResult: null })
      expect(remote.push).toHaveBeenCalledOnce()
    } finally {
      unsubscribe()
      synchronization.stop()
      controller.stop()
    }
  })

  it('retries a conflict pull when it still needs to apply the local operation', async () => {
    let storedValue = JSON.stringify({
      data: structuredClone(remoteData),
      revision: '1:origin' as ChecklistRevision,
    })
    const storage = {
      getItem: () => storedValue,
      setItem: (_key: string, value: string) => {
        storedValue = value
      },
    } as unknown as Storage
    const controller = createChecklistController({
      initialData: structuredClone(remoteData),
      adapter: createChecklistStorageAdapter({ storage, createWriterId: () => 'editor' }),
    })
    await controller.start()

    const remote = createRemote()
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: controller.getSnapshot(),
      syncPort: controller.syncPort,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    const unsubscribe = controller.subscribe(() => {
      const data = controller.getSnapshot()
      const operationVersion = getPendingOperationVersion(controller.syncPort)
      void Promise.resolve().then(() => synchronization.updateLocalData(data, operationVersion))
    })
    synchronization.updateLocalData(controller.getSnapshot(), null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    vi.mocked(remote.pull)
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        data: structuredClone(remoteData),
        updatedAt: '2026-08-04T12:30:00.000Z',
      })
    vi.mocked(remote.push)
      .mockReset()
      .mockResolvedValueOnce({ outcome: 'conflict', updatedAt: null })
      .mockResolvedValueOnce({ outcome: 'applied', updatedAt: '2026-08-04T13:00:00.000Z' })

    controller.editItem('daily', 'remote', 'Edited in this tab', [])
    await vi.advanceTimersByTimeAsync(0)

    await expect(synchronization.syncNow()).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE * 2)

    expect(controller.getSnapshot().daily[0].text).toBe('Edited in this tab')
    expect(getPendingOperationVersion(controller.syncPort)).toBeNull()
    expect(remote.push).toHaveBeenCalledTimes(2)
    expect(background.stage).toHaveBeenCalledTimes(3)

    unsubscribe()
    synchronization.stop()
    controller.stop()
  })

  it('queues a follow-up when a newer local operation arrives during a push', async () => {
    let data = structuredClone(remoteData)
    let operationVersion = 0
    let operations: ChecklistPendingOperation[] = []
    const port = createPort({
      captureSnapshot: vi.fn(() => ({
        data,
        operationVersion,
        operations: structuredClone(operations),
      })),
      acknowledgeOperationsThrough: vi.fn((acknowledgedVersion) => {
        operations = operations.filter((operation) => operation.version > acknowledgedVersion)
      }),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(data, null)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const firstPush = createDeferred<{ outcome: 'applied'; updatedAt: string }>()
    vi.mocked(remote.push)
      .mockClear()
      .mockImplementation(() => firstPush.promise)
    data = structuredClone(data)
    data.daily[0].text = 'First local operation'
    operationVersion = 1
    operations = [
      {
        version: 1,
        transition: {
          kind: 'edit-item',
          cycle: 'daily',
          id: 'remote',
          text: data.daily[0].text,
          tags: [],
        },
      },
    ]
    synchronization.updateLocalData(data, 1)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    expect(remote.push).toHaveBeenCalledOnce()

    data = structuredClone(data)
    data.daily[0].text = 'Second local operation'
    operationVersion = 2
    operations.push({
      version: 2,
      transition: {
        kind: 'edit-item',
        cycle: 'daily',
        id: 'remote',
        text: data.daily[0].text,
        tags: [],
      },
    })
    synchronization.updateLocalData(data, 2)
    firstPush.resolve({ outcome: 'applied', updatedAt: '2026-08-04T12:01:00.000Z' })
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.push).toHaveBeenCalledTimes(2)
    expect(vi.mocked(remote.push).mock.calls[1]?.[1]).toMatchObject({
      daily: [expect.objectContaining({ text: 'Second local operation' })],
    })
    synchronization.stop()
  })

  it('registers a remote echo before checklist persistence completes', async () => {
    let checklistData = structuredClone(DEFAULT_CHECKLIST_DATA)
    const persistence = createDeferred<{
      outcome: 'applied'
      skippedOperations: number
    }>()
    const port = createPort({
      applyRemoteSnapshot: vi.fn((data) => {
        checklistData = data
        return persistence.promise
      }),
      captureSnapshot: vi.fn(() => ({ data: checklistData, operationVersion: 0, operations: [] })),
    })
    const background = createBackground()
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: remoteData,
        updatedAt: '2026-08-04T11:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: checklistData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: null,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(checklistData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    synchronization.updateLocalData(checklistData)

    expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(false)
    expect(background.stage).not.toHaveBeenCalled()
    expect(remote.push).not.toHaveBeenCalled()

    persistence.resolve({ outcome: 'applied', skippedOperations: 0 })
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: false,
      recoveryStatus: 'none',
      syncStatus: 'connected',
    })
    synchronization.stop()
  })

  it('does not stage an empty background snapshot for a local update without operations', async () => {
    let checklistData = structuredClone(remoteData)
    const background = createBackground()
    const port = createPort({
      captureSnapshot: vi.fn(() => ({ data: checklistData, operationVersion: 0, operations: [] })),
    })
    const synchronization = createCloudSynchronization({
      initialData: checklistData,
      syncPort: port,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(checklistData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    checklistData = structuredClone(checklistData)
    checklistData.daily[0].text = 'Untracked local snapshot'
    synchronization.updateLocalData(checklistData)

    expect(background.stage).not.toHaveBeenCalled()
    synchronization.stop()
  })

  it.each([
    ['ignored', vi.fn(async () => ({ outcome: 'ignored' as const, skippedOperations: 0 }))],
    ['rejected', vi.fn(async () => Promise.reject(new Error('Checklist stopped')))],
  ])(
    'does not swallow a later local change when remote apply is %s',
    async (_case, applyRemoteSnapshot) => {
      const port = createPort({ applyRemoteSnapshot })
      const synchronization = createCloudSynchronization({
        initialData: remoteData,
        syncPort: port,
        remote: createRemote({
          pull: vi.fn(async () => ({
            data: remoteData,
            updatedAt: '2026-08-04T11:00:00.000Z',
          })),
        }),
        metadata: createMetadata(),
        runtime: createRuntime().runtime,
      })
      synchronization.updateLocalData(remoteData)
      synchronization.start()
      await vi.advanceTimersByTimeAsync(0)

      const changed = structuredClone(remoteData)
      changed.daily[0].text = 'Local change after remote apply'
      synchronization.updateLocalData(changed)

      expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(true)
      synchronization.stop()
    },
  )

  it('pushes a local edit immediately after a successful remote apply', async () => {
    let checklistData = remoteData
    const port = createPort({
      applyRemoteSnapshot: vi.fn(async (data) => {
        checklistData = data
        return { outcome: 'applied' as const, skippedOperations: 0 }
      }),
      captureSnapshot: vi.fn(() => ({ data: checklistData, operationVersion: 0, operations: [] })),
    })
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: remoteData,
        updatedAt: '2026-08-04T11:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const localEdit = structuredClone(checklistData)
    localEdit.daily[0].text = 'Local edit after remote apply'
    checklistData = localEdit
    synchronization.updateLocalData(localEdit)

    expect(synchronization.getSnapshot().hasPendingLocalChanges).toBe(true)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        daily: [expect.objectContaining({ text: 'Local edit after remote apply' })],
      }),
      { expectedUpdatedAt: '2026-08-04T11:00:00.000Z' },
    )
    expect(remote.push).toHaveBeenCalledOnce()
    synchronization.stop()
  })

  it('coalesces a local change during a pull into one follow-up push', async () => {
    const pull = createDeferred<null>()
    const port = createPort()
    const remote = createRemote({
      pull: vi.fn(() => pull.promise),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const changed = structuredClone(remoteData)
    changed.daily[0].text = 'Local edit'
    vi.mocked(port.captureSnapshot).mockReturnValue({
      data: changed,
      operationVersion: 1,
      operations: [],
    })
    synchronization.updateLocalData(changed)
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    pull.resolve(null)
    for (let index = 0; index < 10; index += 1) await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.pull).toHaveBeenCalledOnce()
    expect(remote.push).toHaveBeenCalledOnce()
    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        daily: [expect.objectContaining({ id: 'remote', text: 'Local edit' })],
      }),
      { expectedUpdatedAt: null },
    )
    synchronization.stop()
  })

  it('does not retry a remote success when local state persistence fails', async () => {
    const metadata = createMetadata()
    vi.spyOn(metadata, 'saveCursor').mockReturnValue(false)
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata,
      runtime: createRuntime().runtime,
      background: createBackground(),
    })
    const result = await synchronization.syncNow()

    expect(result).toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledOnce()
    expect(synchronization.getSnapshot()).toMatchObject({
      syncStatus: 'connected',
      syncError: null,
    })
  })

  it('retries transient failures but leaves terminal failures idle', async () => {
    const transient = new Error('offline')
    const transientRemote = createRemote({
      pull: vi.fn().mockRejectedValueOnce(transient).mockResolvedValue(null),
    })
    const transientSync = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: transientRemote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    transientSync.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(MS.ERROR_RECOVERY)
    expect(transientRemote.pull).toHaveBeenCalledTimes(2)

    const terminalRemote = createRemote({
      pull: vi.fn(async () => {
        throw new Error('permission denied')
      }),
      isRetryableError: vi.fn(() => false),
    })
    const terminalSync = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: terminalRemote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    terminalSync.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(MS.ERROR_RECOVERY * 2)
    expect(terminalRemote.pull).toHaveBeenCalledOnce()
  })

  it('does not retry invalid cloud data through the default Supabase adapter', async () => {
    vi.mocked(supabaseRemote.pullData).mockRejectedValueOnce(
      new SyncError('Cloud data is invalid', 'INVALID_DATA'),
    )
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
      background: createBackground(),
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(supabaseRemote.pullData).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(MS.ERROR_RECOVERY)

    expect(supabaseRemote.pullData).toHaveBeenCalledOnce()
    synchronization.stop()
  })

  it('retries transient errors through the default Supabase adapter', async () => {
    vi.mocked(supabaseRemote.pullData)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(null)
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
      background: createBackground(),
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(supabaseRemote.pullData).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(MS.ERROR_RECOVERY)

    expect(supabaseRemote.pullData).toHaveBeenCalledTimes(2)
    synchronization.stop()
  })

  it('invalidates an in-flight pull when disconnected', async () => {
    const pull = createDeferred<{ data: ChecklistData; updatedAt: string }>()
    const port = createPort()
    const remote = createRemote({
      pull: vi.fn(() => pull.promise),
    })
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    await expect(synchronization.disconnect()).resolves.toEqual({ ok: true })
    pull.resolve({ data: remoteData, updatedAt: '2026-08-04T13:00:00.000Z' })
    await Promise.resolve()

    expect(port.applyRemoteSnapshot).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().syncStatus).toBe('disconnected')
  })

  it('routes online and cross-tab events through the same synchronization queue', async () => {
    const remote = createRemote()
    const runtime = createRuntime()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata: createMetadata(),
      runtime: runtime.runtime,
    })
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockClear()

    runtime.triggerOnline()
    runtime.triggerCrossTab()
    await Promise.resolve()
    await Promise.resolve()

    expect(remote.pull).toHaveBeenCalledOnce()
  })

  it('reloads a changed cloud configuration from a cross-tab event', async () => {
    const metadata = createMetadata()
    const runtime = createRuntime()
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata,
      runtime: runtime.runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockClear()

    metadata.saveConfig({ projectId: 'other-project', anonKey: 'other-key' })
    runtime.triggerCrossTab({ type: 'config-changed' })
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.pull).toHaveBeenCalledWith({
      projectId: 'other-project',
      anonKey: 'other-key',
    })
    expect(remote.pull).not.toHaveBeenCalledWith(config)
    expect(synchronization.getSnapshot().isConfigured).toBe(true)
    synchronization.stop()
  })

  it('disconnects when a cross-tab event clears the stored configuration', async () => {
    const metadata = createMetadata()
    const runtime = createRuntime()
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata,
      runtime: runtime.runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockClear()
    metadata.clearConfig()

    runtime.triggerCrossTab({ type: 'config-changed' })
    await vi.advanceTimersByTimeAsync(0)

    expect(synchronization.getSnapshot()).toMatchObject({
      isConfigured: false,
      syncStatus: 'disconnected',
    })
    expect(remote.pull).not.toHaveBeenCalled()
    synchronization.stop()
  })

  it('persists the latest local change immediately when safe background sync is available', async () => {
    const remote = createRemote({
      supportsConditionalWrite: vi.fn(async () => true),
    })
    const background = createBackground()
    const port = createPort()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const changed = structuredClone(remoteData)
    changed.daily[0].text = 'Persist before debounce'
    vi.mocked(port.captureSnapshot).mockReturnValue({
      data: changed,
      operationVersion: 2,
      operations: [
        {
          version: 2,
          transition: {
            kind: 'edit-item',
            cycle: 'daily',
            id: 'remote',
            text: 'Persist before debounce',
            tags: [],
          },
        },
      ],
    })

    synchronization.updateLocalData(changed)
    await Promise.resolve()
    await Promise.resolve()

    expect(background.stage).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        data: changed,
        expectedUpdatedAt: null,
        operationVersion: 2,
      }),
    )
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: true,
      backgroundSyncStatus: 'pending',
    })
  })

  it('uses the legacy foreground writer when conditional writes are known to be unavailable', async () => {
    const remote = createRemote({
      supportsConditionalWrite: vi.fn(async () => false),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).toHaveBeenCalledWith(config, expect.any(Object))
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: false,
      backgroundSyncStatus: 'upgrade-required',
      requiresDatabaseUpgrade: true,
    })
  })

  it('does not stage service-worker work while a database upgrade is required', async () => {
    const remote = createRemote({ supportsConditionalWrite: vi.fn(async () => false) })
    const background = createBackground()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(background.stage).not.toHaveBeenCalled()
  })

  it('stops retrying the legacy writer after the old RPC is confirmed missing', async () => {
    const remote = createRemote({
      supportsConditionalWrite: vi.fn(async () => false),
      push: vi.fn(async () => {
        throw new SyncError('Could not find upsert_sync', 'PGRST202')
      }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    const result = await synchronization.syncNow()

    expect(remote.push).toHaveBeenCalledOnce()
    expect(result).toEqual({ ok: false, error: '需要先升级同步数据库' })
    expect(synchronization.getSnapshot()).toMatchObject({
      syncStatus: 'connected',
      hasPendingLocalChanges: true,
      backgroundSyncStatus: 'upgrade-required',
    })
  })

  it('keeps an unavailable legacy writer locked after a later capability probe fails', async () => {
    const capabilityProbe = vi
      .fn<CloudSynchronizationRemoteAdapter['supportsConditionalWrite']>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('capability probe failed'))
      .mockResolvedValue(false)
    const remote = createRemote({
      supportsConditionalWrite: capabilityProbe,
      push: vi.fn(async () => {
        throw new SyncError('Could not find upsert_sync', 'PGRST202')
      }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    await synchronization.syncNow()
    await synchronization.syncNow()
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).toHaveBeenCalledOnce()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('upgrade-required')
  })

  it('waits for an online capability probe before retrying a legacy write', async () => {
    const deferredProbe = createDeferred<boolean>()
    const capabilityProbe = vi
      .fn<CloudSynchronizationRemoteAdapter['supportsConditionalWrite']>()
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(deferredProbe.promise)
    const remote = createRemote({ supportsConditionalWrite: capabilityProbe })
    const runtime = createRuntime()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: runtime.runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    vi.mocked(remote.push).mockClear()
    synchronization.updateLocalData(structuredClone(remoteData))

    runtime.triggerOnline()
    await Promise.resolve()

    expect(remote.push).not.toHaveBeenCalled()
    deferredProbe.resolve(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.push).toHaveBeenCalledWith(config, expect.any(Object))
  })

  it('does not reuse an in-flight capability probe after switching projects', async () => {
    const oldProjectProbe = createDeferred<boolean>()
    const capabilityProbe = vi
      .fn<CloudSynchronizationRemoteAdapter['supportsConditionalWrite']>()
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(oldProjectProbe.promise)
      .mockResolvedValueOnce(false)
    const remote = createRemote({ supportsConditionalWrite: capabilityProbe })
    const runtime = createRuntime()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: runtime.runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    runtime.triggerOnline()
    await Promise.resolve()

    const configurePromise = synchronization.configure('other-project', 'other-key')
    await expect(configurePromise).resolves.toEqual({ ok: true })

    expect(capabilityProbe).toHaveBeenCalledWith({
      projectId: 'other-project',
      anonKey: 'other-key',
    })

    oldProjectProbe.resolve(true)
    await configurePromise
  })

  it('keeps foreground writes disabled when capability probing cannot be verified', async () => {
    const remote = createRemote({
      supportsConditionalWrite: vi.fn(async () => {
        throw new Error('capability probe failed')
      }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: true,
      backgroundSyncStatus: 'capability-unknown',
      requiresDatabaseUpgrade: false,
    })
  })

  it('rehydrates queued operations before requiring a database upgrade', async () => {
    const operations = [
      {
        version: 4,
        transition: {
          kind: 'set-item-completed' as const,
          cycle: 'daily' as const,
          id: 'remote',
          isCompleted: true,
        },
      },
    ]
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'pending-legacy',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations,
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const port = createPort()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote: createRemote({ supportsConditionalWrite: vi.fn(async () => false) }),
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(port.restorePendingOperations).toHaveBeenCalledWith(operations)
    expect(background.clear).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('upgrade-required')
  })

  it('keeps a matching background error visible without automatically retrying', async () => {
    const operations = [
      {
        version: 4,
        transition: {
          kind: 'set-item-completed' as const,
          cycle: 'daily' as const,
          id: 'remote',
          isCompleted: true,
        },
      },
    ]
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'pending-error',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations,
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: {
          status: 'error' as const,
          changeId: 'pending-error',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          updatedAt: null,
          operationVersion: 4,
        },
      })),
    })
    const port = createPort()
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(port.restorePendingOperations).toHaveBeenCalledWith(operations)
    expect(background.clear).not.toHaveBeenCalled()
    expect(background.clearResult).not.toHaveBeenCalled()
    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: true,
      backgroundSyncStatus: 'error',
    })
  })

  it('retries a preserved operation queue only after a manual sync', async () => {
    const operations = [
      {
        version: 4,
        transition: {
          kind: 'set-item-completed' as const,
          cycle: 'daily' as const,
          id: 'remote',
          isCompleted: true,
        },
      },
    ]
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'pending-error',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations,
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: {
          status: 'error' as const,
          changeId: 'pending-error',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          updatedAt: null,
          operationVersion: 4,
        },
      })),
    })
    const remote = createRemote()
    const port = createPort({
      captureSnapshot: vi.fn(() => ({
        data: remoteData,
        operationVersion: 4,
        operations,
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    await expect(synchronization.syncNow()).resolves.toEqual({ ok: true })

    expect(background.stage).toHaveBeenCalled()
    expect(background.acknowledge).toHaveBeenCalledWith(
      config,
      expect.any(String),
      '2026-08-04T12:00:00.000Z',
    )
    expect(remote.push).toHaveBeenCalledOnce()
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: false,
      backgroundSyncStatus: 'ready',
    })
  })

  it('keeps a snapshot-only background error instead of clearing the queued data', async () => {
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'snapshot-error',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations: [],
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: {
          status: 'error' as const,
          changeId: 'snapshot-error',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          updatedAt: null,
          operationVersion: 4,
        },
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(background.clear).not.toHaveBeenCalled()
    expect(background.clearResult).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      backgroundSyncStatus: 'preserved-pending',
      recoveryStatus: 'pending',
      hasPendingLocalChanges: true,
    })
  })

  it('does not pull or accept runtime sync events while snapshot recovery is pending', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: { ...remoteData, daily: [] },
        updatedAt: '2026-08-04T13:00:00.000Z',
      })),
    })
    const runtime = createRuntime()
    const port = createPort()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background: createBackground({
        load: vi.fn(async () => ({ pending, lastResult: null })),
      }),
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: runtime.runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    runtime.triggerOnline()
    runtime.triggerCrossTab()
    runtime.setHidden(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(remote.pull).not.toHaveBeenCalled()
    expect(port.applyRemoteSnapshot).not.toHaveBeenCalled()
    await expect(synchronization.syncNow()).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'pending',
      hasPendingLocalChanges: true,
    })
    synchronization.stop()
  })

  it('does not write a snapshot when no recovery is pending', async () => {
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    await expect(synchronization.recoverPending()).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })

    expect(remote.push).not.toHaveBeenCalled()
  })

  it('rebuilds a snapshot-only queue with the saved cursor and resumes normal sync', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const remote = createRemote({
      push: vi.fn(async () => ({
        outcome: 'applied' as const,
        updatedAt: '2026-08-04T13:00:00.000Z',
      })),
    })
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })

    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ daily: remoteData.daily }),
      { expectedUpdatedAt: pending.expectedUpdatedAt },
    )
    expect(background.acknowledge).toHaveBeenCalledWith(
      config,
      pending.id,
      '2026-08-04T13:00:00.000Z',
    )
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'none',
      hasPendingLocalChanges: false,
      backgroundSyncStatus: 'ready',
    })
    synchronization.stop()
  })

  it('sends an edit separately when the reply to an unmarked recovery snapshot is delayed', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.stubGlobal('indexedDB', new IDBFactory())
    const registration = vi.spyOn(appServiceWorker, 'registerAppServiceWorker').mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const initialUpdatedAt = '2026-08-04T11:00:00.000Z'
    const recoveredUpdatedAt = '2026-08-04T13:00:00.000Z'
    const editedUpdatedAt = '2026-08-04T13:01:00.000Z'
    const recoveryData = structuredClone(remoteData)
    recoveryData.daily[0].text = 'Only in the recovery snapshot'
    let cloud = { data: structuredClone(remoteData), updatedAt: initialUpdatedAt }
    const reply = createDeferred<void>()
    const push = vi.fn<CloudSynchronizationRemoteAdapter['push']>(
      async (_config, data, options) => {
        if (options?.expectedUpdatedAt !== cloud.updatedAt) {
          return { outcome: 'conflict', updatedAt: cloud.updatedAt }
        }
        const firstWrite = cloud.updatedAt === initialUpdatedAt
        const updatedAt = firstWrite ? recoveredUpdatedAt : editedUpdatedAt
        cloud = { data: parseChecklistData(data)!, updatedAt }
        if (firstWrite) await reply.promise
        return { outcome: 'applied', updatedAt }
      },
    )
    const background = createBrowserBackgroundSyncAdapter()
    const controller = createChecklistController({
      initialData: recoveryData,
      adapter: createChecklistStorageAdapter({ createDefaultData: () => recoveryData }),
    })
    const synchronization = createCloudSynchronization({
      initialData: recoveryData,
      syncPort: controller.syncPort,
      remote: createRemote({ pull: async () => structuredClone(cloud), push }),
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: initialUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })
    let recovery: ReturnType<typeof synchronization.recoverPending> | undefined
    try {
      await background.stage({
        config,
        data: recoveryData,
        expectedUpdatedAt: initialUpdatedAt,
        operationVersion: 0,
        operations: [],
      })
      await controller.start()
      synchronization.updateLocalData(controller.getSnapshot(), null)
      synchronization.start()
      await vi.waitFor(() => {
        expect(synchronization.getSnapshot().recoveryStatus).toBe('pending')
      })
      recovery = synchronization.recoverPending()
      await vi.waitFor(() => expect(cloud.updatedAt).toBe(recoveredUpdatedAt))
      expect(cloud.data.daily).toEqual(recoveryData.daily)

      controller.toggleItem('daily', recoveryData.daily[0].id)
      synchronization.updateLocalData(
        controller.getSnapshot(),
        getPendingOperationVersion(controller.syncPort),
      )
      expect(controller.syncPort.captureSnapshot().operations).toHaveLength(1)
      expect(push).toHaveBeenCalledOnce()

      reply.resolve()
      await expect(recovery).resolves.toEqual({ ok: true })
      await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
      await vi.waitFor(() => {
        expect(cloud.updatedAt).toBe(editedUpdatedAt)
        expect(controller.syncPort.captureSnapshot().operations).toEqual([])
        expect(synchronization.getSnapshot()).toMatchObject({
          recoveryStatus: 'none',
          hasPendingLocalChanges: false,
        })
      })
      expect(push).toHaveBeenCalledTimes(2)
      expect(push).toHaveBeenNthCalledWith(
        2,
        config,
        expect.anything(),
        expect.objectContaining({ expectedUpdatedAt: recoveredUpdatedAt }),
      )
      expect(cloud.data.daily).toEqual([{ ...recoveryData.daily[0], isCompleted: true }])
      expect(controller.getSnapshot().daily).toEqual(cloud.data.daily)
    } finally {
      synchronization.stop()
      reply.resolve()
      await recovery
      controller.stop()
      registration.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  const recoveryEditTimings = ['continue', 'restart', 'edit-during-restart'] as const
  it.each(recoveryEditTimings)('persists late edits after a CAS receipt (%s)', async (mode) => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.stubGlobal('indexedDB', new IDBFactory())
    const registration = vi.spyOn(appServiceWorker, 'registerAppServiceWorker').mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const initialUpdatedAt = '2026-08-04T11:00:00.000Z'
    const recoveredUpdatedAt = '2026-08-04T13:00:00.000Z'
    const recoveryReady = createDeferred<void>()
    const writeStarted = createDeferred<void>()
    const reply = createDeferred<CloudPushResult>()
    const receiptBroadcast = createDeferred<void>()
    const firstEditSaved = createDeferred<void>()
    const finishFirstEdit = createDeferred<void>()
    const followUpPullFailed = createDeferred<void>()
    const editsDuringRestart = mode === 'edit-during-restart'
    const restartValidationStarted = createDeferred<void>()
    const finishRestartValidation = createDeferred<void>()
    const background = createBrowserBackgroundSyncAdapter()
    const readQueue = createBrowserBackgroundSyncAdapter().load
    const stage = background.stage
    background.stage = async (input) => {
      const staged = await stage(input)
      if (input.queueAfterRecovery) {
        firstEditSaved.resolve()
        await finishFirstEdit.promise
      }
      return staged
    }
    const readDurableOperations = async () => {
      const { pending, backlog = [] } = await readQueue([], config)
      return [pending, ...backlog].flatMap((batch) => batch?.operations ?? [])
    }
    let durableOperations: ChecklistPendingOperation[] = []
    let validationCalls = 0
    const remote = createRemote({
      validate: async () => {
        validationCalls += 1
        if (validationCalls === 2 && editsDuringRestart) {
          restartValidationStarted.resolve()
          await finishRestartValidation.promise
        }
        return { ok: true }
      },
      push: vi.fn(() => {
        writeStarted.resolve()
        return reply.promise
      }),
      pull: vi.fn(async () => {
        durableOperations = await readDurableOperations()
        throw new Error('Follow-up pull failed')
      }),
    })
    const controller = createChecklistController({
      initialData: remoteData,
      adapter: createChecklistStorageAdapter({ createDefaultData: () => remoteData }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: controller.syncPort,
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: initialUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: {
        ...createRuntime().runtime,
        broadcast: (event) => {
          if (event.type === 'sync-updated' && event.updatedAt === recoveredUpdatedAt) {
            receiptBroadcast.resolve()
          }
        },
      },
    })
    const updateLocalData = () =>
      synchronization.updateLocalData(
        controller.getSnapshot(),
        getPendingOperationVersion(controller.syncPort),
      )
    const unsubscribe = synchronization.subscribe(() => {
      const { recoveryStatus, syncError } = synchronization.getSnapshot()
      if (recoveryStatus === 'pending') recoveryReady.resolve()
      if (syncError === 'Follow-up pull failed') followUpPullFailed.resolve()
    })
    const appliedReply = { outcome: 'applied', updatedAt: recoveredUpdatedAt } as const
    let recovery: ReturnType<typeof synchronization.recoverPending> | undefined
    try {
      await background.stage({
        config,
        data: remoteData,
        expectedUpdatedAt: initialUpdatedAt,
        operationVersion: 0,
        operations: [],
      })
      await controller.start()
      updateLocalData()
      synchronization.start()
      await vi.advanceTimersByTimeAsync(0)
      await recoveryReady.promise

      recovery = synchronization.recoverPending()
      await writeStarted.promise
      if (editsDuringRestart) {
        synchronization.stop()
        synchronization.start()
        await vi.advanceTimersByTimeAsync(0)
        await restartValidationStarted.promise
      }
      controller.toggleItem('daily', 'remote')
      updateLocalData()
      await firstEditSaved.promise

      reply.resolve(appliedReply)
      await receiptBroadcast.promise
      expect((await readQueue([], config)).lastResult).toMatchObject({
        status: 'applied',
        updatedAt: recoveredUpdatedAt,
      })
      expect(synchronization.getSnapshot().recoveryStatus).toBe('pending')

      controller.addItem('daily', { ...remoteData.daily[0], id: 'late-during-recovery' })
      updateLocalData()
      if (mode === 'restart') {
        synchronization.stop()
        synchronization.start()
        await vi.advanceTimersByTimeAsync(0)
      }
      if (editsDuringRestart) {
        finishRestartValidation.resolve()
        await followUpPullFailed.promise
      }
      finishFirstEdit.resolve()

      await expect(recovery).resolves.toEqual({
        ok: false,
        error: mode === 'continue' ? 'Follow-up pull failed' : 'cancelled',
      })
      await followUpPullFailed.promise
      const expectDurableEdits = (operations: ChecklistPendingOperation[]) => {
        const durableByVersion = new Map(
          operations.map(({ version, transition }) => [version, transition]),
        )
        expect([...durableByVersion.values()]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'set-item-completed',
              id: 'remote',
              isCompleted: true,
            }),
            expect.objectContaining({
              kind: 'add-item',
              item: expect.objectContaining({ id: 'late-during-recovery' }),
            }),
          ]),
        )
      }
      if (editsDuringRestart) {
        await vi.waitFor(async () => expectDurableEdits(await readDurableOperations()))
      } else {
        expectDurableEdits(durableOperations)
      }
    } finally {
      unsubscribe()
      synchronization.stop()
      reply.resolve(appliedReply)
      finishRestartValidation.resolve()
      finishFirstEdit.resolve()
      await recovery
      controller.stop()
      registration.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("keeps a stale tab's edit when another tab finishes manual recovery", async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.stubGlobal('indexedDB', new IDBFactory())
    const registration = vi.spyOn(appServiceWorker, 'registerAppServiceWorker').mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    let lockTail: Promise<unknown> = Promise.resolve()
    const request = (_name: string, _options: LockOptions, operation: () => Promise<unknown>) => {
      const result = lockTail.then(operation)
      lockTail = result.catch(() => undefined)
      return result
    }
    vi.stubGlobal('navigator', { locks: { request } })
    const initialUpdatedAt = '2026-08-04T11:00:00.000Z'
    const recoveredUpdatedAt = '2026-08-04T13:00:00.000Z'
    const editedUpdatedAt = '2026-08-04T13:01:00.000Z'
    const writeStarted = createDeferred<void>()
    const reply = createDeferred<void>()
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: initialUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    let cloud = { data: structuredClone(remoteData), updatedAt: initialUpdatedAt }
    let allowPull = false
    const remote = createRemote({
      pull: async () => {
        if (!allowPull) throw new Error('Follow-up pull failed')
        return structuredClone(cloud)
      },
      push: async (_config, data, options) => {
        if (options?.expectedUpdatedAt !== cloud.updatedAt) {
          return { outcome: 'conflict', updatedAt: cloud.updatedAt }
        }
        const recovering = cloud.updatedAt === initialUpdatedAt
        const updatedAt = recovering ? recoveredUpdatedAt : editedUpdatedAt
        cloud = { data: parseChecklistData(data)!, updatedAt }
        if (recovering) {
          writeStarted.resolve()
          await reply.promise
        }
        return { outcome: 'applied', updatedAt }
      },
    })
    const openPage = async () => {
      const controller = createChecklistController({
        initialData: remoteData,
        adapter: createChecklistStorageAdapter({ createDefaultData: () => remoteData }),
      })
      await controller.start()
      const synchronization = createCloudSynchronization({
        initialData: controller.getSnapshot(),
        syncPort: controller.syncPort,
        remote,
        background: createBrowserBackgroundSyncAdapter(),
        metadata,
        runtime: createRuntime().runtime,
      })
      const reportEdits = () =>
        synchronization.updateLocalData(
          controller.getSnapshot(),
          getPendingOperationVersion(controller.syncPort),
        )
      reportEdits()
      controller.subscribe(reportEdits)
      synchronization.start()
      return {
        controller,
        synchronization,
        close: () => {
          synchronization.stop()
          controller.stop()
        },
      }
    }
    const background = createBrowserBackgroundSyncAdapter()
    const pages: Awaited<ReturnType<typeof openPage>>[] = []
    let recovery: ReturnType<CloudSynchronization['recoverPending']> | undefined
    const peerItem = { ...remoteData.daily[0], id: 'stale-tab-edit' }
    try {
      await background.stage({
        config,
        data: remoteData,
        expectedUpdatedAt: initialUpdatedAt,
        operationVersion: 0,
        operations: [],
      })
      const recoveringPage = await openPage()
      const stalePage = await openPage()
      pages.push(recoveringPage, stalePage)
      await vi.waitFor(() => {
        expect(recoveringPage.synchronization.getSnapshot().recoveryStatus).toBe('pending')
        expect(stalePage.synchronization.getSnapshot().recoveryStatus).toBe('pending')
      })

      recovery = recoveringPage.synchronization.recoverPending()
      await writeStarted.promise
      stalePage.controller.addItem('daily', peerItem)
      await stalePage.controller.flush()
      await vi.waitFor(async () => {
        const { pending, backlog = [] } = await background.load([], config)
        expect(pending).toMatchObject({ manualRecovery: true, operations: [] })
        expect(backlog.flatMap(({ operations }) => operations)).toContainEqual(
          expect.objectContaining({
            transition: expect.objectContaining({ kind: 'add-item', item: peerItem }),
          }),
        )
      })
      reply.resolve()
      await expect(recovery).resolves.toEqual({ ok: false, error: 'Follow-up pull failed' })
      await lockTail
      recoveringPage.close()
      stalePage.close()

      allowPull = true
      const reopened = await openPage()
      pages.push(reopened)
      expect(reopened.controller.getSnapshot().daily.map(({ id }) => id)).toContain(peerItem.id)
      await vi.waitFor(() => {
        expect(reopened.synchronization.getSnapshot().syncStatus).toBe('connected')
      })
      expect(reopened.controller.getSnapshot().daily.map(({ id }) => id)).toContain(peerItem.id)
      expect(cloud.data.daily.map(({ id }) => id)).toContain(peerItem.id)
    } finally {
      pages.forEach(({ close }) => close())
      reply.resolve()
      await recovery
      await lockTail
      registration.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  const reorderRecoveryScenarios = [
    'same receipt',
    'cold startup',
    'independent cloud edit',
    'peer edit first',
    'peer edit first and cold startup',
    'peer edit first after an independent cloud edit',
    'unhydrated peer edit first',
    'unhydrated peer edit first and cold startup',
    'unhydrated peer edit first after an independent cloud edit',
    'unhydrated peer edit first and lost reply',
    'unhydrated peer edit first and lost reply after an independent cloud edit',
    'unhydrated peer edit first and lost reply with a stale retry offer',
    'unhydrated peer edit first and lost reply with a concurrent retry conflict',
    'unhydrated peer edit first and lost reply with a failed retry pull',
  ] as const
  it.each(reorderRecoveryScenarios)(
    'reconciles a reorder saved before the recovery reply (%s)',
    async (scenario) => {
      vi.useRealTimers()
      vi.stubGlobal('indexedDB', new IDBFactory())
      const registration = vi
        .spyOn(appServiceWorker, 'registerAppServiceWorker')
        .mockResolvedValue({
          sync: { register: vi.fn().mockResolvedValue(undefined) },
        } as unknown as ServiceWorkerRegistration)
      const initialUpdatedAt = '2026-08-04T11:00:00.000Z'
      const recoveredUpdatedAt = '2026-08-04T13:00:00.000Z'
      const independentUpdatedAt = '2026-08-04T13:00:15.000Z'
      const peerUpdatedAt = '2026-08-04T13:00:30.000Z'
      const editedUpdatedAt = '2026-08-04T13:01:00.000Z'
      const retryConflictUpdatedAt = '2026-08-04T13:00:45.000Z'
      const initialData = {
        ...remoteData,
        daily: ['A', 'B', 'C'].map((id, order) => ({
          ...remoteData.daily[0],
          id,
          text: id,
          order: order + 1,
        })),
      }
      const dailyOrder = (data: ChecklistData) =>
        [...data.daily].sort((left, right) => left.order - right.order).map(({ id }) => id)
      const metadata = createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: initialUpdatedAt,
        lastSuccessfulSyncAt: null,
      })
      const writeStarted = createDeferred<void>()
      const reply = createDeferred<void>()
      const peerWriteStarted = createDeferred<void>()
      const peerReply = createDeferred<void>()
      const hasPeerEdit = scenario.includes('peer edit first')
      const losesPeerReply = scenario.includes('lost reply')
      const closesAfterPeerWrite =
        scenario.endsWith('peer edit first and cold startup') || losesPeerReply
      const hasIndependentEdit = scenario.endsWith('independent cloud edit')
      const hasUnhydratedPeer = scenario.startsWith('unhydrated peer edit first')
      const conflictsOnRetry = scenario.endsWith('concurrent retry conflict')
      const hasStaleRetryOffer = scenario.endsWith('stale retry offer')
      const hasFailedRetryPull = scenario.endsWith('failed retry pull')
      const background = createBrowserBackgroundSyncAdapter()
      let cloud = { data: structuredClone(initialData), updatedAt: initialUpdatedAt }
      let allowPull = scenario !== 'cold startup'
      const remote = createRemote({
        pull: async () => {
          if (!allowPull) throw new Error('Follow-up pull failed')
          return structuredClone(cloud)
        },
        push: vi.fn<CloudSynchronizationRemoteAdapter['push']>(async (_config, data, options) => {
          if (conflictsOnRetry && options?.expectedUpdatedAt === peerUpdatedAt) {
            cloud = {
              data: {
                ...cloud.data,
                daily: cloud.data.daily.map((item) =>
                  item.id === 'A' ? { ...item, text: 'A changed during retry' } : item,
                ),
              },
              updatedAt: retryConflictUpdatedAt,
            }
          }
          if (options?.expectedUpdatedAt !== cloud.updatedAt) {
            return { outcome: 'conflict', updatedAt: cloud.updatedAt }
          }
          const recovering = cloud.updatedAt === initialUpdatedAt
          const snapshot = parseChecklistData(data)!
          const writingPeerEdit =
            hasPeerEdit &&
            [recoveredUpdatedAt, independentUpdatedAt].includes(cloud.updatedAt) &&
            dailyOrder(snapshot).join('') === 'ABC'
          const updatedAt = recovering
            ? recoveredUpdatedAt
            : writingPeerEdit
              ? peerUpdatedAt
              : editedUpdatedAt
          cloud = { data: snapshot, updatedAt }
          if (recovering) {
            writeStarted.resolve()
            await reply.promise
          }
          if (writingPeerEdit && closesAfterPeerWrite) {
            peerWriteStarted.resolve()
            await peerReply.promise
            if (losesPeerReply) throw new Error('The connection closed without a result')
          }
          return { outcome: 'applied', updatedAt }
        }),
      })
      const readQueue = () => background.load([], config)
      const readOperations = async () => {
        const { pending, backlog = [] } = await readQueue()
        return [...backlog, pending].flatMap((batch) => batch?.operations ?? [])
      }
      const expectSavedReorder = async () => {
        expect(await readOperations()).toContainEqual(
          expect.objectContaining({
            transition: { kind: 'reorder-item', cycle: 'daily', activeId: 'B', overId: 'C' },
          }),
        )
      }
      const pages: Awaited<ReturnType<typeof openRecoveryPage>>[] = []
      let recovery: ReturnType<CloudSynchronization['recoverPending']> | undefined
      let lockTail: Promise<unknown> = Promise.resolve()
      try {
        let earlyPeer: Awaited<ReturnType<typeof openRecoveryPage>> | undefined
        if (hasUnhydratedPeer) {
          const request = (
            _name: string,
            _options: LockOptions,
            operation: () => Promise<unknown>,
          ) => {
            const result = lockTail.then(operation)
            lockTail = result.catch(() => undefined)
            return result
          }
          vi.stubGlobal('navigator', { locks: { request } })
          const connectedPage = await openRecoveryPage(initialData, remote, metadata)
          pages.push(connectedPage)
          await vi.waitFor(() => {
            expect(connectedPage.synchronization.getSnapshot()).toMatchObject({
              syncStatus: 'connected',
              recoveryStatus: 'none',
            })
          })
          earlyPeer = connectedPage
          await seedLegacySyncState({
            pending: {
              id: 'released-snapshot-only',
              supabaseUrl: 'https://project.supabase.co',
              publishableKey: config.anonKey,
              data: initialData,
              expectedUpdatedAt: initialUpdatedAt,
              operationVersion: 0,
              operations: [],
              status: 'pending',
              queuedAt: initialUpdatedAt,
            },
            lastResult: null,
          })
        } else {
          await background.stage({
            config,
            data: initialData,
            expectedUpdatedAt: initialUpdatedAt,
            operationVersion: 0,
            operations: [],
          })
        }
        const page = await openRecoveryPage(initialData, remote, metadata)
        pages.push(page)
        await vi.waitFor(() => {
          expect(page.synchronization.getSnapshot().recoveryStatus).toBe('pending')
        })
        const peer =
          earlyPeer ?? (hasPeerEdit ? await openRecoveryPage(initialData, remote, metadata) : null)
        if (peer && !earlyPeer) {
          pages.push(peer)
          await vi.waitFor(() => {
            expect(peer.synchronization.getSnapshot().recoveryStatus).toBe('pending')
          })
        }

        recovery = page.synchronization.recoverPending()
        await writeStarted.promise
        if (peer) {
          if (earlyPeer) expect(peer.synchronization.getSnapshot().recoveryStatus).toBe('none')
          peer.controller.toggleItem('daily', 'A')
          await peer.controller.flush()
          await vi.waitFor(async () => {
            expect((await readOperations()).map(({ transition }) => transition.kind)).toEqual([
              'set-item-completed',
            ])
          })
        }
        page.controller.reorderItem('daily', 'B', 'C')
        await page.controller.flush()
        await vi.waitFor(expectSavedReorder)
        expect(remote.push).toHaveBeenCalledOnce()
        expect(dailyOrder(page.controller.getSnapshot())).toEqual(['A', 'C', 'B'])
        expect(dailyOrder(cloud.data)).toEqual(['A', 'B', 'C'])

        if (hasIndependentEdit) {
          cloud = {
            data: {
              ...cloud.data,
              daily: hasPeerEdit
                ? cloud.data.daily.map((item) =>
                    item.id === 'A' ? { ...item, text: 'A changed remotely' } : item,
                  )
                : cloud.data.daily.map((item) => ({
                    ...item,
                    order: item.id === 'A' ? 3 : item.order - 1,
                  })),
            },
            updatedAt: independentUpdatedAt,
          }
        }
        reply.resolve()
        if (closesAfterPeerWrite) {
          await peerWriteStarted.promise
          expect(remote.push).toHaveBeenCalledTimes(2)
          expect(cloud.data.daily.find(({ id }) => id === 'A')?.isCompleted).toBe(true)
          pages.forEach(({ close }) => close())
          peerReply.resolve()
          await expect(recovery).resolves.toEqual({ ok: false, error: 'cancelled' })
          expect((await readOperations()).map(({ transition }) => transition.kind)).toEqual(
            losesPeerReply ? ['set-item-completed', 'reorder-item'] : ['reorder-item'],
          )
        } else if (hasIndependentEdit) {
          await expect(recovery).resolves.toMatchObject({ ok: false })
        } else if (scenario === 'same receipt' || hasPeerEdit) {
          await expect(recovery).resolves.toEqual({ ok: true })
        } else {
          await expect(recovery).resolves.toEqual({ ok: false, error: 'Follow-up pull failed' })
        }
        pages.forEach(({ close }) => close())

        allowPull = true
        const reopened = await openRecoveryPage(initialData, remote, metadata)
        pages.push(reopened)
        if (losesPeerReply) {
          await vi.waitFor(() => {
            expect(reopened.synchronization.getSnapshot()).toMatchObject({
              backgroundSyncStatus: 'conflict',
              retryQueuedOrder: expect.any(Function),
            })
          })
          await expect(reopened.synchronization.syncNow()).resolves.toMatchObject({ ok: false })
          expect(remote.push).toHaveBeenCalledTimes(2)
          expect(dailyOrder(cloud.data)).toEqual(['A', 'B', 'C'])
          expect(dailyOrder(reopened.controller.getSnapshot())).toEqual(['A', 'C', 'B'])
          await expectSavedReorder()

          if (hasFailedRetryPull) {
            allowPull = false
            const retry = reopened.synchronization.getSnapshot().retryQueuedOrder
            await retry?.()
            expect(reopened.synchronization.getSnapshot().retryQueuedOrder).toBeUndefined()
            expect(remote.push).toHaveBeenCalledTimes(2)
            await expectSavedReorder()

            allowPull = true
            await expect(reopened.synchronization.syncNow()).resolves.toMatchObject({ ok: false })
            expect(reopened.synchronization.getSnapshot().retryQueuedOrder).toBeTypeOf('function')
            expect(remote.push).toHaveBeenCalledTimes(2)
          }

          if (hasStaleRetryOffer) {
            cloud = {
              ...cloud,
              data: {
                ...cloud.data,
                daily: cloud.data.daily.map((item) =>
                  item.id === 'A' ? { ...item, text: 'A changed since the offer' } : item,
                ),
              },
              updatedAt: retryConflictUpdatedAt,
            }
            const staleRetry = reopened.synchronization.getSnapshot().retryQueuedOrder
            await staleRetry?.()
            expect(remote.push).toHaveBeenCalledTimes(2)
            await expectSavedReorder()
            await staleRetry?.()
            expect(remote.push).toHaveBeenCalledTimes(2)
            expect(reopened.synchronization.getSnapshot().retryQueuedOrder).toBeTypeOf('function')
          }
          await reopened.synchronization.getSnapshot().retryQueuedOrder?.()
          expect(
            vi.mocked(remote.push).mock.calls.map(([, , options]) => options?.expectedUpdatedAt),
          ).toEqual([
            initialUpdatedAt,
            hasIndependentEdit ? independentUpdatedAt : recoveredUpdatedAt,
            hasStaleRetryOffer ? retryConflictUpdatedAt : peerUpdatedAt,
          ])
          expect(cloud.data.daily.find(({ id }) => id === 'A')).toMatchObject({
            isCompleted: true,
            text: conflictsOnRetry
              ? 'A changed during retry'
              : hasStaleRetryOffer
                ? 'A changed since the offer'
                : hasIndependentEdit
                  ? 'A changed remotely'
                  : 'A',
          })
          if (conflictsOnRetry) {
            expect(dailyOrder(cloud.data)).toEqual(['A', 'B', 'C'])
            await expectSavedReorder()
          } else {
            expect(dailyOrder(cloud.data)).toEqual(['A', 'C', 'B'])
            const { pending, backlog = [] } = await readQueue()
            expect(pending).toBeNull()
            expect(backlog).toEqual([])
          }
          return
        }
        if (hasIndependentEdit) {
          await vi.waitFor(() => {
            expect(reopened.synchronization.getSnapshot().backgroundSyncStatus).toBe('conflict')
          })
          await expect(reopened.synchronization.syncNow()).resolves.toMatchObject({ ok: false })
          expect(remote.push).toHaveBeenCalledTimes(hasPeerEdit ? 2 : 1)
          expect(dailyOrder(cloud.data)).toEqual(hasPeerEdit ? ['A', 'B', 'C'] : ['B', 'C', 'A'])
          if (hasPeerEdit) {
            const calls = vi.mocked(remote.push).mock.calls
            expect(calls[calls.length - 1]?.[2]?.expectedUpdatedAt).toBe(independentUpdatedAt)
            expect(cloud.data.daily.find(({ id }) => id === 'A')).toMatchObject({
              isCompleted: true,
              text: 'A changed remotely',
            })
          }
          expect(dailyOrder(reopened.controller.getSnapshot())).toEqual(['A', 'C', 'B'])
          await expectSavedReorder()
        } else {
          await vi.waitFor(() => {
            expect(reopened.synchronization.getSnapshot().syncStatus).toBe('connected')
            expect(dailyOrder(cloud.data)).toEqual(['A', 'C', 'B'])
          })
          expect(dailyOrder(reopened.controller.getSnapshot())).toEqual(['A', 'C', 'B'])
          expect(remote.push).toHaveBeenCalledTimes(hasPeerEdit ? 3 : 2)
          const calls = vi.mocked(remote.push).mock.calls
          expect(calls[calls.length - 1]?.[2]?.expectedUpdatedAt).toBe(
            hasPeerEdit ? peerUpdatedAt : recoveredUpdatedAt,
          )
          if (hasPeerEdit) {
            expect(cloud.data.daily.find(({ id }) => id === 'A')?.isCompleted).toBe(true)
          }
          const { pending, backlog = [] } = await readQueue()
          expect(pending).toBeNull()
          expect(backlog).toEqual([])
        }
      } finally {
        pages.forEach(({ close }) => close())
        reply.resolve()
        peerReply.resolve()
        await recovery
        await lockTail
        registration.mockRestore()
        vi.unstubAllGlobals()
      }
    },
  )

  it('resumes a queued reorder after a later successful attempt for the same recovery', async () => {
    vi.useRealTimers()
    const indexedDB = new IDBFactory()
    vi.stubGlobal('indexedDB', indexedDB)
    const registration = vi.spyOn(appServiceWorker, 'registerAppServiceWorker').mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const initialUpdatedAt = '2026-08-04T11:00:00.000Z'
    const workerUpdatedAt = '2026-08-04T12:00:00.000Z'
    const recoveredUpdatedAt = '2026-08-04T13:00:00.000Z'
    const reorderedUpdatedAt = '2026-08-04T13:01:00.000Z'
    const initialData = {
      ...remoteData,
      daily: ['A', 'B', 'C'].map((id, order) => ({
        ...remoteData.daily[0],
        id,
        text: id,
        order: order + 1,
      })),
    }
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: initialUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    const recoveryCommitted = createDeferred<void>()
    const recoveryReply = createDeferred<void>()
    let cloud = { data: structuredClone(initialData), updatedAt: workerUpdatedAt }
    const push = vi.fn<CloudSynchronizationRemoteAdapter['push']>(
      async (_config, data, options) => {
        if (options?.expectedUpdatedAt !== cloud.updatedAt) {
          return { outcome: 'conflict', updatedAt: cloud.updatedAt }
        }
        const recovering = cloud.updatedAt === workerUpdatedAt
        const updatedAt = recovering ? recoveredUpdatedAt : reorderedUpdatedAt
        cloud = { data: parseChecklistData(data)!, updatedAt }
        if (recovering) {
          recoveryCommitted.resolve()
          await recoveryReply.promise
        }
        return { outcome: 'applied', updatedAt }
      },
    )
    const remote = createRemote({ pull: async () => structuredClone(cloud), push })
    const background = createBrowserBackgroundSyncAdapter()
    let page: Awaited<ReturnType<typeof openRecoveryPage>> | undefined
    let recovery: ReturnType<CloudSynchronization['recoverPending']> | undefined
    try {
      const { changeId } = await background.stage({
        config,
        data: initialData,
        expectedUpdatedAt: initialUpdatedAt,
        operationVersion: 0,
        operations: [],
      })
      page = await openRecoveryPage(initialData, remote, metadata)
      const { controller, synchronization } = page
      await vi.waitFor(() => {
        expect(synchronization.getSnapshot().recoveryStatus).toBe('pending')
      })
      await expect(synchronization.recoverPending()).resolves.toMatchObject({ ok: false })
      expect(synchronization.getSnapshot().recoveryRemoteUpdatedAt).toBe(workerUpdatedAt)
      recovery = synchronization.recoverPending()
      await recoveryCommitted.promise

      controller.reorderItem('daily', 'B', 'C')
      await controller.flush()
      await vi.waitFor(async () => {
        const { backlog = [] } = await background.load([], config)
        expect(
          backlog.flatMap(({ operations }) => operations).map(({ transition }) => transition.kind),
        ).toEqual(['reorder-item'])
      })

      const workerReceipt = {
        status: 'applied',
        changeId,
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: config.anonKey,
        updatedAt: workerUpdatedAt,
        operationVersion: 0,
      } as const
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('flowboard-background', 1)
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const database = request.result
          const transaction = database.transaction('sync', 'readwrite')
          transaction.oncomplete = () => {
            database.close()
            resolve()
          }
          transaction.onabort = () => reject(transaction.error)
          transaction
            .objectStore('sync')
            .put({ pending: null, lastResult: workerReceipt }, 'current')
        }
      })
      const observingTab = createBrowserBackgroundSyncAdapter()
      const { appliedResults } = await observingTab.load([changeId], config)
      expect(appliedResults).toContainEqual(workerReceipt)

      recoveryReply.resolve()
      await expect(recovery).resolves.toEqual({ ok: true })
      expect(push.mock.calls.map(([, , options]) => options?.expectedUpdatedAt)).toEqual([
        initialUpdatedAt,
        workerUpdatedAt,
        recoveredUpdatedAt,
      ])
      expect(cloud.updatedAt).toBe(reorderedUpdatedAt)
      expect(
        [...cloud.data.daily].sort((left, right) => left.order - right.order).map(({ id }) => id),
      ).toEqual(['A', 'C', 'B'])
      const { pending, backlog = [] } = await background.load([], config)
      expect(pending).toBeNull()
      expect(backlog).toEqual([])
    } finally {
      page?.close()
      recoveryReply.resolve()
      await recovery
      registration.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  const peerRecoveryStates = ['pending', 'already settled'] as const
  it.each(peerRecoveryStates)('stale tabs can retry recovery (%s)', async (ownerRecovery) => {
    vi.useRealTimers()
    vi.stubGlobal('indexedDB', new IDBFactory())
    const registration = vi.spyOn(appServiceWorker, 'registerAppServiceWorker').mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const initialUpdatedAt = '2026-08-04T11:00:00.000Z'
    const conflictUpdatedAt = '2026-08-04T12:00:00.000Z'
    const recoveredUpdatedAt = '2026-08-04T13:00:00.000Z'
    const editedUpdatedAt = '2026-08-04T13:01:00.000Z'
    const peerItem = { ...remoteData.daily[0], id: 'recovery-peer-edit', text: 'Peer edit' }
    const staleItem = { ...remoteData.daily[0], id: 'recovery-stale-edit', text: 'Stale edit' }
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: initialUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    let cloud = { data: structuredClone(remoteData), updatedAt: conflictUpdatedAt }
    const remote = createRemote({
      pull: async () => structuredClone(cloud),
      push: vi.fn<CloudSynchronizationRemoteAdapter['push']>(async (_config, data, options) => {
        if (options?.expectedUpdatedAt !== cloud.updatedAt) {
          return { outcome: 'conflict', updatedAt: cloud.updatedAt }
        }
        const updatedAt =
          cloud.updatedAt === conflictUpdatedAt ? recoveredUpdatedAt : editedUpdatedAt
        cloud = { data: parseChecklistData(data)!, updatedAt }
        return { outcome: 'applied', updatedAt }
      }),
    })
    const background = createBrowserBackgroundSyncAdapter()
    const readQueue = () => background.load([], config)
    const pages: Awaited<ReturnType<typeof openRecoveryPage>>[] = []
    try {
      const { changeId } = await background.stage({
        config,
        data: remoteData,
        expectedUpdatedAt: initialUpdatedAt,
        operationVersion: 0,
        operations: [],
      })
      expect(await background.recordConflict(config, changeId, conflictUpdatedAt)).toBe(true)
      const peerPage = await openRecoveryPage(remoteData, remote, metadata)
      const stalePage = await openRecoveryPage(remoteData, remote, metadata)
      pages.push(peerPage, stalePage)
      await vi.waitFor(() => {
        expect(peerPage.synchronization.getSnapshot().recoveryStatus).toBe('conflict')
        expect(stalePage.synchronization.getSnapshot().recoveryStatus).toBe('conflict')
      })

      peerPage.controller.addItem('daily', peerItem)
      await peerPage.controller.flush()
      await vi.waitFor(async () => {
        const { pending } = await readQueue()
        expect(pending?.data.daily).toContainEqual(expect.objectContaining({ id: peerItem.id }))
      })
      const ownerSettled = ownerRecovery === 'already settled'
      if (ownerSettled) {
        await expect(peerPage.synchronization.recoverPending()).resolves.toEqual({ ok: true })
        expect((await readQueue()).pending).toBeNull()
      }
      peerPage.close()

      const editor = ownerSettled ? await openRecoveryPage(remoteData, remote, metadata) : stalePage
      if (ownerSettled) {
        pages.push(editor)
        await vi.waitFor(() => {
          expect(editor.synchronization.getSnapshot().syncStatus).toBe('connected')
        })
      }
      editor.controller.addItem('daily', staleItem)
      await editor.controller.flush()
      await vi.waitFor(async () => {
        const { pending, backlog = [] } = await readQueue()
        expect([pending, ...backlog].flatMap((batch) => batch?.data.daily ?? [])).toContainEqual(
          expect.objectContaining({ id: staleItem.id }),
        )
        if (ownerSettled) {
          expect(pending?.operations[0]?.transition.kind).toBe('add-item')
        }
      })
      if (ownerSettled) editor.close()
      expect(remote.push).toHaveBeenCalledTimes(ownerSettled ? 1 : 0)
      await expect(stalePage.synchronization.recoverPending()).resolves.toEqual({ ok: true })
      if (ownerSettled) {
        await expect(stalePage.synchronization.syncNow()).resolves.toEqual({ ok: true })
      }
      expect(vi.mocked(remote.push).mock.calls[0]?.[2]?.expectedUpdatedAt).toBe(conflictUpdatedAt)
      expect(cloud.data.daily.map(({ id }) => id)).toEqual(
        expect.arrayContaining([peerItem.id, staleItem.id]),
      )
      const { pending, backlog = [] } = await readQueue()
      expect(pending).toBeNull()
      expect(backlog).toEqual([])
    } finally {
      pages.forEach(({ close }) => close())
      registration.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('keeps local data pending after a recovery response races with a local edit', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const deferredPush = createDeferred<{
      outcome: 'applied'
      updatedAt: string
    }>()
    let capturedData = remoteData
    let capturedOperationVersion = 1
    const changedData = structuredClone(remoteData)
    changedData.daily[0].text = 'Edited while recovering'
    const port = createPort({
      captureSnapshot: vi.fn(() => ({
        data: capturedData,
        operationVersion: capturedOperationVersion,
        operations: [],
      })),
    })
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
    })
    const remote = createRemote({
      push: vi.fn(() => deferredPush.promise),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const recoveryPromise = synchronization.recoverPending()
    await Promise.resolve()
    capturedData = changedData
    capturedOperationVersion = 2
    synchronization.updateLocalData(changedData)
    deferredPush.resolve({ outcome: 'applied', updatedAt: '2026-08-04T13:00:00.000Z' })

    await expect(recoveryPromise).resolves.toEqual({ ok: true })

    expect(background.replacePending).toHaveBeenCalledWith(
      config,
      expect.any(String),
      expect.objectContaining({
        data: changedData,
        expectedUpdatedAt: '2026-08-04T13:00:00.000Z',
        operationVersion: 2,
      }),
    )
    expect(background.acknowledge).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'pending',
      hasPendingLocalChanges: true,
    })
    synchronization.stop()
  })

  it('persists a local edit made while recovery acknowledges the old snapshot', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const deferredAcknowledge = createDeferred<'mismatch'>()
    let capturedData = remoteData
    let capturedOperationVersion = 4
    const changedData = structuredClone(remoteData)
    changedData.daily[0].text = 'Edited during recovery acknowledgement'
    const port = createPort({
      captureSnapshot: vi.fn(() => ({
        data: capturedData,
        operationVersion: capturedOperationVersion,
        operations: [],
      })),
    })
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
      acknowledge: vi.fn(() => deferredAcknowledge.promise),
      replacePending: vi
        .fn(async (_config, changeId) => changeId)
        .mockResolvedValueOnce('claimed-snapshot')
        .mockResolvedValueOnce('newer-snapshot'),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote: createRemote(),
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const recoveryPromise = synchronization.recoverPending()
    await vi.advanceTimersByTimeAsync(0)
    expect(background.acknowledge).toHaveBeenCalledOnce()

    capturedData = changedData
    capturedOperationVersion = 5
    synchronization.updateLocalData(changedData)
    deferredAcknowledge.resolve('mismatch')

    await expect(recoveryPromise).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(background.replacePending).toHaveBeenNthCalledWith(
      2,
      config,
      'claimed-snapshot',
      expect.objectContaining({
        data: changedData,
        expectedUpdatedAt: '2026-08-04T12:00:00.000Z',
        operationVersion: 5,
      }),
    )
    expect(port.acknowledgeOperationsThrough).toHaveBeenCalledWith(4)
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'pending',
      hasPendingLocalChanges: true,
    })
    synchronization.stop()
  })

  it('preserves a newer snapshot-only queue after a tab race', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const newerData = structuredClone(remoteData)
    newerData.daily[0].text = 'Newer tab snapshot'
    const newerPending = {
      ...pending,
      id: 'newer-tab-snapshot',
      data: newerData,
      operationVersion: 5,
    }
    let storedPending = pending
    const background = createBackground({
      load: vi.fn(async () => ({ pending: storedPending, lastResult: null })),
      replacePending: vi.fn(async (_config, changeId) =>
        changeId === storedPending.id ? storedPending.id : null,
      ),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort({
        captureSnapshot: vi.fn(() => ({ data: newerData, operationVersion: 5, operations: [] })),
      }),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    storedPending = newerPending
    synchronization.updateLocalData(newerData)
    await vi.advanceTimersByTimeAsync(0)

    expect(background.replacePending).toHaveBeenCalledWith(
      config,
      pending.id,
      expect.objectContaining({ data: newerData }),
    )
    expect(storedPending).toEqual(newerPending)
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'conflict',
      hasPendingLocalChanges: true,
    })

    await expect(synchronization.recoverPending()).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })
    expect(background.load).toHaveBeenCalledTimes(2)
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.acknowledge).not.toHaveBeenCalled()
    expect(storedPending).toEqual(newerPending)
    synchronization.stop()
  })

  it('pulls the latest remote state before releasing a stale recovery lock', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    let loadCount = 0
    const background = createBackground({
      load: vi.fn(async () => {
        loadCount += 1
        return loadCount === 1 ? { pending, lastResult: null } : { pending: null, lastResult: null }
      }),
    })
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: remoteData,
        updatedAt: '2026-08-04T12:30:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(synchronization.getSnapshot().recoveryStatus).toBe('pending')

    await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })

    expect(remote.pull).toHaveBeenCalledOnce()
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.replacePending).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      hasPendingLocalChanges: false,
      recoveryStatus: 'none',
      syncStatus: 'connected',
    })
    synchronization.stop()
  })

  it('keeps recovery locked when a different tab owns the shared pending queue', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const newerPending = { ...pending, id: 'newer-tab-snapshot' }
    let storedPending = pending
    const background = createBackground({
      load: vi.fn(async () => ({ pending: storedPending, lastResult: null })),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    storedPending = newerPending

    await expect(synchronization.recoverPending()).resolves.toMatchObject({ ok: false })

    expect(remote.pull).not.toHaveBeenCalled()
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.replacePending).not.toHaveBeenCalled()
    expect(storedPending).toEqual(newerPending)
    expect(synchronization.getSnapshot()).toMatchObject({ recoveryStatus: 'conflict' })
    synchronization.stop()
  })

  it('keeps recovery locked when pulling after a cleared queue fails', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    let loadCount = 0
    const background = createBackground({
      load: vi.fn(async () => {
        loadCount += 1
        return loadCount === 1 ? { pending, lastResult: null } : { pending: null, lastResult: null }
      }),
    })
    const remote = createRemote({
      pull: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
        data: remoteData,
        updatedAt: '2026-08-04T12:30:00.000Z',
      }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    await expect(synchronization.recoverPending()).resolves.toMatchObject({ ok: false })

    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'conflict',
      hasPendingLocalChanges: true,
      syncStatus: 'error',
      syncError: 'offline',
    })

    await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'none',
      syncStatus: 'connected',
      syncError: null,
    })
    synchronization.stop()
  })

  it('keeps recovery locked when another tab stages a queue during the pull', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const newerPending = { ...pending, id: 'other-tab-pending' }
    let loadCount = 0
    const background = createBackground({
      load: vi.fn(async () => {
        loadCount += 1
        if (loadCount === 1) return { pending, lastResult: null }
        if (loadCount === 2) return { pending: null, lastResult: null }
        return { pending: newerPending, lastResult: null }
      }),
    })
    const remote = createRemote({
      pull: vi.fn(async () => ({
        data: remoteData,
        updatedAt: '2026-08-04T12:30:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    await expect(synchronization.recoverPending()).resolves.toMatchObject({ ok: false })

    expect(remote.pull).toHaveBeenCalledOnce()
    expect(remote.push).not.toHaveBeenCalled()
    expect(background.replacePending).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({ recoveryStatus: 'conflict' })
    synchronization.stop()
  })

  it('keeps local edits made during a cleared-queue pull and syncs them after retry', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const pullStarted = createDeferred<void>()
    const firstPull = createDeferred<{ data: ChecklistData; updatedAt: string } | null>()
    let loadCount = 0
    const background = createBackground({
      load: vi.fn(async () => {
        loadCount += 1
        return loadCount === 1 ? { pending, lastResult: null } : { pending: null, lastResult: null }
      }),
      replacePending: vi.fn(async () => null),
    })
    let checklistData = structuredClone(remoteData)
    let operationVersion = 4
    let operations: ReturnType<ChecklistSynchronizationPort['captureSnapshot']>['operations'] = []
    const port = createPort({
      applyRemoteSnapshot: vi.fn(async () => ({
        outcome: 'merged' as const,
        skippedOperations: 0,
      })),
      captureSnapshot: vi.fn(() => ({ data: checklistData, operationVersion, operations })),
    })
    const remote = createRemote({
      pull: vi
        .fn()
        .mockImplementationOnce(() => {
          pullStarted.resolve()
          return firstPull.promise
        })
        .mockResolvedValue({ data: remoteData, updatedAt: '2026-08-04T12:30:00.000Z' }),
      push: vi.fn(async () => ({
        outcome: 'applied' as const,
        updatedAt: '2026-08-04T13:00:00.000Z',
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: checklistData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })
    synchronization.updateLocalData(checklistData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    const recovery = synchronization.recoverPending()
    await pullStarted.promise
    checklistData = structuredClone(remoteData)
    checklistData.daily[0].isCompleted = true
    operationVersion = 5
    operations = [
      {
        version: 5,
        transition: {
          kind: 'set-item-completed' as const,
          cycle: 'daily' as const,
          id: 'remote',
          isCompleted: true,
        },
      },
    ]
    synchronization.updateLocalData(checklistData)
    await vi.advanceTimersByTimeAsync(0)
    firstPull.resolve({ data: remoteData, updatedAt: '2026-08-04T12:30:00.000Z' })

    await expect(recovery).resolves.toMatchObject({ ok: false })
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'conflict',
      hasPendingLocalChanges: true,
    })
    expect(background.replacePending).toHaveBeenCalledOnce()
    expect(remote.push).not.toHaveBeenCalled()

    await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })

    expect(background.stage).toHaveBeenCalledOnce()
    expect(remote.push).toHaveBeenCalledOnce()
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'none',
      hasPendingLocalChanges: false,
    })
    synchronization.stop()
  })

  it('drains accepted recovery persistence before disconnect clears the queue', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const replacement = createDeferred<string | null>()
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
      replacePending: vi.fn(() => replacement.promise),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })
    const clear = vi.mocked(background.clear)

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const changedData = structuredClone(remoteData)
    changedData.daily[0].text = 'Edit before disconnect'
    synchronization.updateLocalData(changedData)
    await vi.advanceTimersByTimeAsync(0)
    expect(background.replacePending).toHaveBeenCalledOnce()

    const disconnectPromise = synchronization.disconnect()
    await Promise.resolve()
    expect(clear).not.toHaveBeenCalled()
    replacement.resolve(null)

    await expect(disconnectPromise).resolves.toEqual({ ok: true })
    expect(clear).toHaveBeenCalledOnce()
    expect(synchronization.getSnapshot().syncStatus).toBe('disconnected')
    synchronization.stop()
  })

  it('preserves accepted recovery persistence across stop and start', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const replacement = createDeferred<string | null>()
    let storedPending = pending
    let shouldDeferReplacement = true
    const background = createBackground({
      load: vi.fn(async () => ({ pending: storedPending, lastResult: null })),
      replacePending: vi.fn(async (_config, changeId, input) => {
        if (changeId !== storedPending.id) return null
        if (shouldDeferReplacement) {
          const replacementId = await replacement.promise
          if (replacementId) {
            storedPending = {
              ...storedPending,
              id: replacementId,
              data: input.data,
              expectedUpdatedAt: input.expectedUpdatedAt,
              operationVersion: input.operationVersion,
            }
          }
          shouldDeferReplacement = false
          return replacementId
        }
        storedPending = {
          ...storedPending,
          data: input.data,
          expectedUpdatedAt: input.expectedUpdatedAt,
          operationVersion: input.operationVersion,
        }
        return changeId
      }),
      acknowledge: vi.fn(async () => 'acknowledged' as const),
    })
    const remote = createRemote()
    let capturedData = remoteData
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort({
        captureSnapshot: vi.fn(() => ({ data: capturedData, operationVersion: 5, operations: [] })),
      }),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const changedData = structuredClone(remoteData)
    changedData.daily[0].text = 'Edit accepted before stop'
    capturedData = changedData
    synchronization.updateLocalData(changedData)
    await vi.advanceTimersByTimeAsync(0)
    expect(background.replacePending).toHaveBeenCalledOnce()

    synchronization.stop()
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(background.load).toHaveBeenCalledOnce()

    replacement.resolve('replacement-after-stop')
    await vi.advanceTimersByTimeAsync(0)
    expect(background.load).toHaveBeenCalledTimes(2)
    expect(storedPending).toMatchObject({
      id: 'replacement-after-stop',
      data: changedData,
    })

    await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ daily: changedData.daily }),
      { expectedUpdatedAt: pending.expectedUpdatedAt },
    )
    expect(background.acknowledge).toHaveBeenCalledWith(
      config,
      'replacement-after-stop',
      '2026-08-04T12:00:00.000Z',
    )
    synchronization.stop()
  })

  it('does not let an old recovery persistence error update a restarted session', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const replacement = createDeferred<string | null>()
    const secondValidation = createDeferred<{ ok: true }>()
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
      replacePending: vi.fn(() => replacement.promise),
    })
    const remote = createRemote({
      validate: vi
        .fn()
        .mockResolvedValueOnce({ ok: true })
        .mockReturnValueOnce(secondValidation.promise),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const changedData = structuredClone(remoteData)
    changedData.daily[0].text = 'Edit accepted before stop'
    synchronization.updateLocalData(changedData)
    await vi.advanceTimersByTimeAsync(0)
    expect(background.replacePending).toHaveBeenCalledOnce()

    synchronization.stop()
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    replacement.resolve(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(remote.validate).toHaveBeenCalledTimes(2)

    expect(synchronization.getSnapshot()).toMatchObject({
      syncStatus: 'connecting',
      syncError: null,
      recoveryStatus: 'pending',
      recoveryRemoteUpdatedAt: null,
      hasPendingLocalChanges: true,
    })

    synchronization.stop()
    secondValidation.resolve({ ok: true })
  })

  it('drains accepted recovery persistence before applying a new config', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const replacement = createDeferred<string | null>()
    const nextConfig = { projectId: 'https://next.supabase.co', anonKey: 'next-key' }
    let storedPending = pending
    let capturedData = remoteData
    const background = createBackground({
      load: vi.fn(async () => ({ pending: storedPending, lastResult: null })),
      replacePending: vi.fn(async (_config, changeId, input) => {
        const replacementId = await replacement.promise
        if (changeId === storedPending.id && replacementId) {
          storedPending = {
            ...storedPending,
            id: replacementId,
            data: input.data,
            expectedUpdatedAt: input.expectedUpdatedAt,
            operationVersion: input.operationVersion,
          }
        }
        return replacementId
      }),
    })
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: pending.expectedUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort({
        captureSnapshot: vi.fn(() => ({ data: capturedData, operationVersion: 5, operations: [] })),
      }),
      background,
      metadata,
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const changedData = structuredClone(remoteData)
    changedData.daily[0].text = 'Edit accepted before config change'
    capturedData = changedData
    synchronization.updateLocalData(changedData)
    await vi.advanceTimersByTimeAsync(0)
    expect(background.replacePending).toHaveBeenCalledOnce()

    const configurePromise = synchronization.configure(nextConfig.projectId, nextConfig.anonKey)
    await vi.advanceTimersByTimeAsync(0)
    expect(metadata.saveConfig).not.toHaveBeenCalledWith(nextConfig)

    replacement.resolve('replacement-before-config-change')
    await vi.advanceTimersByTimeAsync(0)
    await expect(configurePromise).resolves.toMatchObject({ ok: false, error: expect.any(String) })
    expect(metadata.saveConfig).toHaveBeenCalledWith(nextConfig)
    expect(storedPending).toMatchObject({
      id: 'replacement-before-config-change',
      data: changedData,
    })

    synchronization.stop()
  })

  it('does not save an old project cursor when recovery acknowledgement finishes after disconnect', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const deferredAcknowledge = createDeferred<'mismatch'>()
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
      acknowledge: vi.fn(() => deferredAcknowledge.promise),
    })
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: pending.expectedUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      background,
      metadata,
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const recoveryPromise = synchronization.recoverPending()
    await vi.advanceTimersByTimeAsync(0)
    expect(background.acknowledge).toHaveBeenCalledOnce()

    const disconnectPromise = synchronization.disconnect()
    deferredAcknowledge.resolve('mismatch')

    await expect(disconnectPromise).resolves.toEqual({ ok: true })
    await expect(recoveryPromise).resolves.toEqual({ ok: false, error: 'cancelled' })
    expect(metadata.saveCursor).not.toHaveBeenCalledWith(
      expect.objectContaining({ lastSeenAt: '2026-08-04T12:00:00.000Z' }),
    )
    expect(synchronization.getSnapshot().syncStatus).toBe('disconnected')
    synchronization.stop()
  })

  it('does not save an old-session cursor after recovery acknowledgement finishes', async () => {
    const pending = {
      id: 'snapshot-pending',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const deferredAcknowledge = createDeferred<'mismatch'>()
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
      acknowledge: vi.fn(() => deferredAcknowledge.promise),
    })
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: pending.expectedUpdatedAt,
      lastSuccessfulSyncAt: null,
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      background,
      metadata,
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    const recoveryPromise = synchronization.recoverPending()
    await vi.advanceTimersByTimeAsync(0)
    expect(background.acknowledge).toHaveBeenCalledOnce()

    synchronization.stop()
    synchronization.start()
    deferredAcknowledge.resolve('mismatch')

    await expect(recoveryPromise).resolves.toEqual({ ok: false, error: 'cancelled' })
    await vi.advanceTimersByTimeAsync(0)
    expect(metadata.saveCursor).not.toHaveBeenCalledWith(
      expect.objectContaining({ lastSeenAt: '2026-08-04T12:00:00.000Z' }),
    )
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'pending',
      hasPendingLocalChanges: true,
    })
    synchronization.stop()
  })

  it('does not treat an edit as confirmation of an imported legacy recovery conflict', async () => {
    vi.useRealTimers()
    vi.stubGlobal('indexedDB', new IDBFactory())
    const baseAt = '2026-08-04T11:00:00.000Z'
    const conflictAt = '2026-08-04T12:00:00.000Z'
    const appliedAt = '2026-08-04T13:00:00.000Z'
    const conflictId = 'deployed-worker-conflict'
    const independentItem = { ...remoteData.daily[0], id: 'independent-cloud-item', order: 2 }
    const localItem = { ...remoteData.daily[0], id: 'local-recovery-edit', order: 2 }
    const target = { supabaseUrl: 'https://project.supabase.co', publishableKey: config.anonKey }
    const metadata = createMetadata(config, {
      projectId: config.projectId,
      lastSeenAt: baseAt,
      lastSuccessfulSyncAt: null,
    })
    let cloud = {
      data: { ...remoteData, daily: [...remoteData.daily, independentItem] },
      updatedAt: conflictAt,
    }
    const push = vi.fn<CloudSynchronizationRemoteAdapter['push']>(
      async (_config, data, options) => {
        if (options?.expectedUpdatedAt !== cloud.updatedAt) {
          return { outcome: 'conflict', updatedAt: cloud.updatedAt }
        }
        cloud = { data: parseChecklistData(data)!, updatedAt: appliedAt }
        return { outcome: 'applied', updatedAt: appliedAt }
      },
    )
    const remote = createRemote({ pull: async () => structuredClone(cloud), push })
    let page: Awaited<ReturnType<typeof openRecoveryPage>> | undefined
    try {
      await seedLegacySyncState({
        pending: {
          id: conflictId,
          ...target,
          data: remoteData,
          expectedUpdatedAt: baseAt,
          operationVersion: 0,
          operations: [],
          status: 'conflict',
          queuedAt: baseAt,
        },
        lastResult: {
          status: 'conflict',
          changeId: conflictId,
          ...target,
          updatedAt: conflictAt,
          operationVersion: 0,
        },
      })
      const recoveryPage = await openRecoveryPage(remoteData, remote, metadata)
      page = recoveryPage
      const { controller, synchronization } = recoveryPage
      await vi.waitFor(() => {
        expect(synchronization.getSnapshot()).toMatchObject({
          recoveryStatus: 'conflict',
          recoveryRemoteUpdatedAt: conflictAt,
        })
      })
      controller.addItem('daily', localItem)
      await controller.flush()
      const background = createBrowserBackgroundSyncAdapter()
      await vi.waitFor(async () => {
        const { pending, backlog = [] } = await background.load([], config)
        expect(
          [pending, ...backlog].some((batch) =>
            batch?.data.daily.some(({ id }) => id === localItem.id),
          ),
        ).toBe(true)
      })
      if (synchronization.getSnapshot().recoveryStatus === 'pending') {
        await synchronization.recoverPending()
      }
      expect({
        attemptedBases: push.mock.calls.map(([, , options]) => options?.expectedUpdatedAt),
        remoteItems: cloud.data.daily.map(({ id }) => id),
        recoveryStatus: synchronization.getSnapshot().recoveryStatus,
      }).toEqual({
        attemptedBases: [],
        remoteItems: ['remote', independentItem.id],
        recoveryStatus: 'conflict',
      })
      expect(synchronization.getSnapshot().recoveryRemoteUpdatedAt).toBe(conflictAt)
      const stored = await background.load([], config)
      expect(stored.pending).toMatchObject({
        expectedUpdatedAt: baseAt,
        replacesRecoveryId: conflictId,
        status: 'conflict',
      })
      expect(stored.lastResult).toMatchObject({
        changeId: stored.pending?.id,
        operationVersion: stored.pending?.operationVersion,
        status: 'conflict',
        updatedAt: conflictAt,
      })

      await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })
      expect(push.mock.calls[0]?.[2]?.expectedUpdatedAt).toBe(conflictAt)
      expect(cloud.data.daily.map(({ id }) => id)).toContain(localItem.id)
    } finally {
      page?.close()
      vi.unstubAllGlobals()
    }
  })

  it('keeps a recovery conflict protected and allows an explicit retry with its cursor', async () => {
    const pending = {
      id: 'snapshot-conflict',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const remote = createRemote({
      push: vi
        .fn()
        .mockResolvedValueOnce({
          outcome: 'conflict' as const,
          updatedAt: '2026-08-04T12:30:00.000Z',
        })
        .mockResolvedValueOnce({
          outcome: 'applied' as const,
          updatedAt: '2026-08-04T13:00:00.000Z',
        }),
    })
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config, {
        projectId: config.projectId,
        lastSeenAt: pending.expectedUpdatedAt,
        lastSuccessfulSyncAt: null,
      }),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    await expect(synchronization.recoverPending()).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })
    expect(background.recordConflict).toHaveBeenCalledWith(
      config,
      pending.id,
      '2026-08-04T12:30:00.000Z',
    )
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'conflict',
      recoveryRemoteUpdatedAt: '2026-08-04T12:30:00.000Z',
      hasPendingLocalChanges: true,
    })

    await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenNthCalledWith(2, config, expect.any(Object), {
      expectedUpdatedAt: '2026-08-04T12:30:00.000Z',
    })
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'none',
      hasPendingLocalChanges: false,
    })
    synchronization.stop()
  })

  it('preserves a snapshot conflict and its remote timestamp across refresh', async () => {
    const conflictUpdatedAt = '2026-08-04T12:30:00.000Z'
    let pending: NonNullable<BackgroundSyncStoredState['pending']> = {
      id: 'snapshot-conflict',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
      operationVersion: 4,
      operations: [],
      status: 'conflict',
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    let lastResult: BackgroundSyncStoredState['lastResult'] = {
      status: 'conflict',
      changeId: pending.id,
      supabaseUrl: pending.supabaseUrl,
      publishableKey: pending.publishableKey,
      updatedAt: conflictUpdatedAt,
      operationVersion: pending.operationVersion,
    }
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult })),
      clearResult: vi.fn(async (_config, changeId) => {
        if (lastResult?.changeId !== changeId) return false
        lastResult = null
        return true
      }),
      replacePending: vi.fn(async (_config, changeId, input) => {
        if (pending.id !== changeId) return null
        pending = { ...pending, ...input, id: 'retried-snapshot', status: 'pending' }
        lastResult = null
        return pending.id
      }),
    })
    const remote = createRemote()
    const createSynchronization = () =>
      createCloudSynchronization({
        initialData: remoteData,
        syncPort: createPort(),
        remote,
        background,
        metadata: createMetadata(config, {
          projectId: config.projectId,
          lastSeenAt: '2026-08-04T11:00:00.000Z',
          lastSuccessfulSyncAt: null,
        }),
        runtime: createRuntime().runtime,
      })

    const firstPage = createSynchronization()
    firstPage.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(firstPage.getSnapshot()).toMatchObject({
      recoveryStatus: 'conflict',
      recoveryRemoteUpdatedAt: conflictUpdatedAt,
    })
    expect(lastResult).not.toBeNull()
    firstPage.stop()

    const refreshedPage = createSynchronization()
    refreshedPage.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(refreshedPage.getSnapshot()).toMatchObject({
      recoveryStatus: 'conflict',
      recoveryRemoteUpdatedAt: conflictUpdatedAt,
    })
    await expect(refreshedPage.recoverPending()).resolves.toEqual({ ok: true })

    expect(remote.push).toHaveBeenCalledWith(config, expect.any(Object), {
      expectedUpdatedAt: conflictUpdatedAt,
    })
    expect(background.replacePending).toHaveBeenCalledWith(
      config,
      'snapshot-conflict',
      expect.objectContaining({ expectedUpdatedAt: conflictUpdatedAt }),
    )
    refreshedPage.stop()
  })

  it('retries a recovery conflict when the latest remote timestamp is null', async () => {
    const pending = {
      id: 'snapshot-conflict',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: 'key',
      data: remoteData,
      expectedUpdatedAt: null,
      operationVersion: 4,
      operations: [],
      status: 'pending' as const,
      queuedAt: '2026-08-04T12:00:00.000Z',
    }
    const background = createBackground({
      load: vi.fn(async () => ({ pending, lastResult: null })),
    })
    const remote = createRemote({
      push: vi
        .fn()
        .mockResolvedValueOnce({ outcome: 'conflict' as const, updatedAt: null })
        .mockResolvedValueOnce({
          outcome: 'applied' as const,
          updatedAt: '2026-08-04T13:00:00.000Z',
        }),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(config),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    await expect(synchronization.recoverPending()).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })
    expect(background.recordConflict).toHaveBeenCalledWith(config, pending.id, null)
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'conflict',
      recoveryRemoteUpdatedAt: null,
    })

    await expect(synchronization.recoverPending()).resolves.toEqual({ ok: true })
    expect(remote.push).toHaveBeenCalledWith(config, expect.any(Object), {
      expectedUpdatedAt: null,
    })
    expect(synchronization.getSnapshot()).toMatchObject({
      recoveryStatus: 'none',
      recoveryRemoteUpdatedAt: null,
      hasPendingLocalChanges: false,
    })
    synchronization.stop()
  })

  it('does not consume a background error belonging to another project', async () => {
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'other-project-error',
          supabaseUrl: 'https://other-project.supabase.co',
          publishableKey: 'other-key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations: [],
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: {
          status: 'error' as const,
          changeId: 'other-project-error',
          supabaseUrl: 'https://other-project.supabase.co',
          publishableKey: 'other-key',
          updatedAt: null,
          operationVersion: 4,
        },
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(background.clear).not.toHaveBeenCalled()
    expect(background.clearResult).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('preserved-other-project')
  })

  it('preserves a different project queue without restoring or overwriting it', async () => {
    const operations = [
      {
        version: 4,
        transition: {
          kind: 'set-item-completed' as const,
          cycle: 'daily' as const,
          id: 'remote',
          isCompleted: true,
        },
      },
    ]
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'other-project',
          supabaseUrl: 'https://other-project.supabase.co',
          publishableKey: 'other-key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations,
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const port = createPort()
    const remote = createRemote({ supportsConditionalWrite: vi.fn(async () => false) })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(port.restorePendingOperations).not.toHaveBeenCalled()
    expect(background.clear).not.toHaveBeenCalled()
    expect(background.stage).not.toHaveBeenCalled()
    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('preserved-other-project')
  })

  it('preserves a matching queue without operations until the database is upgraded', async () => {
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'snapshot-only',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations: [],
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const remote = createRemote({ supportsConditionalWrite: vi.fn(async () => false) })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(background.clear).not.toHaveBeenCalled()
    expect(background.stage).not.toHaveBeenCalled()
    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('preserved-pending')
    expect(synchronization.getSnapshot().requiresDatabaseUpgrade).toBe(true)
  })

  it('keeps a preserved background queue when cloud sync is disconnected', async () => {
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'other-project',
          supabaseUrl: 'https://other-project.supabase.co',
          publishableKey: 'other-key',
          data: remoteData,
          expectedUpdatedAt: null,
          operationVersion: 4,
          operations: [],
          status: 'pending' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    await synchronization.disconnect()

    expect(background.clear).toHaveBeenCalledExactlyOnceWith(config)
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('inactive')
  })

  it('pulls and retries a conditional write conflict instead of overwriting cloud data', async () => {
    const newerRemote = {
      ...remoteData,
      daily: [{ ...remoteData.daily[0], text: 'Other device edit' }],
    }
    const remote = createRemote({
      supportsConditionalWrite: vi.fn(async () => true),
      pull: vi
        .fn()
        .mockResolvedValueOnce({ data: remoteData, updatedAt: '2026-08-04T11:00:00.000Z' })
        .mockResolvedValueOnce({ data: newerRemote, updatedAt: '2026-08-04T12:00:00.000Z' }),
      push: vi
        .fn()
        .mockResolvedValueOnce({
          outcome: 'conflict',
          updatedAt: '2026-08-04T12:00:00.000Z',
        })
        .mockResolvedValueOnce({
          outcome: 'applied',
          updatedAt: '2026-08-04T13:00:00.000Z',
        }),
    })
    const port = createPort({
      applyRemoteSnapshot: vi.fn(async () => ({
        outcome: 'merged' as const,
        skippedOperations: 0,
      })),
    })
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote,
      background: createBackground(),
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.updateLocalData(remoteData)
    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)

    expect(remote.push).toHaveBeenNthCalledWith(1, config, expect.any(Object), {
      expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
    })
    expect(port.applyRemoteSnapshot).toHaveBeenLastCalledWith(newerRemote)
    expect(remote.push).toHaveBeenNthCalledWith(2, config, expect.any(Object), {
      expectedUpdatedAt: '2026-08-04T12:00:00.000Z',
    })
  })

  it('restores persisted operations before resolving a background conflict', async () => {
    const operations = [
      {
        version: 3,
        transition: {
          kind: 'set-item-completed' as const,
          cycle: 'daily' as const,
          id: 'remote',
          isCompleted: true,
        },
      },
    ]
    const background = createBackground({
      load: vi.fn(async () => ({
        pending: {
          id: 'pending-1',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: remoteData,
          expectedUpdatedAt: '2026-08-04T11:00:00.000Z',
          operationVersion: 3,
          operations,
          status: 'conflict' as const,
          queuedAt: '2026-08-04T12:00:00.000Z',
        },
        lastResult: null,
      })),
    })
    const port = createPort()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: port,
      remote: createRemote({ supportsConditionalWrite: vi.fn(async () => true) }),
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(port.restorePendingOperations).toHaveBeenCalledWith(operations)
  })

  it('clears persisted background work before disconnecting cloud sync', async () => {
    const background = createBackground()
    const metadata = createMetadata()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      background,
      metadata,
      runtime: createRuntime().runtime,
    })

    await expect(synchronization.disconnect()).resolves.toEqual({ ok: true })

    expect(background.clear).toHaveBeenCalledExactlyOnceWith(config)
    expect(metadata.clearConfig).toHaveBeenCalledExactlyOnceWith(config)
    expect(synchronization.getSnapshot().backgroundSyncStatus).toBe('inactive')
  })

  it('keeps the connection after queue cleanup fails and allows retry', async () => {
    const clear = vi
      .fn()
      .mockRejectedValueOnce(new Error('IndexedDB unavailable'))
      .mockResolvedValue(undefined)
    const background = createBackground({ clear })
    const metadata = createMetadata()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote: createRemote(),
      background,
      metadata,
      runtime: createRuntime().runtime,
    })

    const firstResult = await synchronization.disconnect()

    expect(firstResult.ok).toBe(false)
    expect(metadata.clearConfig).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot()).toMatchObject({
      isConfigured: true,
      syncStatus: 'error',
      syncError: firstResult.ok ? null : firstResult.error,
    })

    await expect(synchronization.disconnect()).resolves.toEqual({ ok: true })

    expect(clear).toHaveBeenCalledTimes(2)
    expect(metadata.clearConfig).toHaveBeenCalledExactlyOnceWith(config)
    expect(synchronization.getSnapshot().isConfigured).toBe(false)
  })

  it('does not disconnect a newer configuration while queue cleanup is pending', async () => {
    const clear = createDeferred<void>()
    const background = createBackground({ clear: vi.fn(() => clear.promise) })
    const metadata = createMetadata()
    const runtime = createRuntime()
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata,
      runtime: runtime.runtime,
    })
    const nextConfig = { projectId: 'other-project', anonKey: 'other-key' }

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.mocked(remote.pull).mockClear()
    const disconnectResult = synchronization.disconnect()
    metadata.saveConfig(nextConfig)
    runtime.triggerCrossTab({ type: 'config-changed' })
    await vi.advanceTimersByTimeAsync(0)
    clear.resolve()

    await expect(disconnectResult).resolves.toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(metadata.clearConfig).not.toHaveBeenCalled()
    expect(metadata.loadConfig()).toEqual(nextConfig)
    expect(remote.pull).toHaveBeenCalledWith(nextConfig)
    expect(synchronization.getSnapshot().isConfigured).toBe(true)
    synchronization.stop()
  })

  it('does not start an old project push after its queue stage completes during disconnect', async () => {
    const stage = createDeferred<{ changeId: string; registration: 'ready' }>()
    const background = createBackground({
      stage: vi
        .fn()
        .mockResolvedValueOnce({ changeId: 'local-change', registration: 'ready' as const })
        .mockReturnValueOnce(stage.promise),
    })
    const remote = createRemote()
    const synchronization = createCloudSynchronization({
      initialData: remoteData,
      syncPort: createPort(),
      remote,
      background,
      metadata: createMetadata(),
      runtime: createRuntime().runtime,
    })

    synchronization.start()
    await vi.advanceTimersByTimeAsync(0)
    synchronization.updateLocalData(structuredClone(remoteData))
    await vi.advanceTimersByTimeAsync(MS.PUSH_DEBOUNCE)
    const disconnectResult = synchronization.disconnect()
    stage.resolve({ changeId: 'push-change', registration: 'ready' })

    await expect(disconnectResult).resolves.toEqual({ ok: true })
    await Promise.resolve()

    expect(remote.push).not.toHaveBeenCalled()
    expect(synchronization.getSnapshot().isConfigured).toBe(false)
    synchronization.stop()
  })
})
