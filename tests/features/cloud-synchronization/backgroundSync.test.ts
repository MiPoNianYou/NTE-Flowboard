import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { createBrowserBackgroundSyncAdapter } from '../../../src/features/cloud-synchronization/backgroundSync'
import type {
  BackgroundSyncAppliedResult,
  BackgroundSyncPendingChange,
} from '../../../src/features/cloud-synchronization/backgroundSyncProtocol'
import { registerAppServiceWorker } from '../../../src/shared/platform/appServiceWorker'
import { applyChecklistTransition } from '../../../src/features/checklist/model/checklistTransitions'
import { DEFAULT_CHECKLIST_DATA } from '../../../src/features/checklist/model/defaultData'
import type { ChecklistPendingOperation } from '../../../src/features/checklist/checklistContracts'

vi.mock('../../../src/shared/platform/appServiceWorker', () => ({
  registerAppServiceWorker: vi.fn(),
}))

function seedLegacyState(
  lastResult: BackgroundSyncAppliedResult | null,
  pending: BackgroundSyncPendingChange | null = null,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('flowboard-background', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('sync')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const transaction = database.transaction('sync', 'readwrite')
      transaction.objectStore('sync').put({ pending, lastResult }, 'current')
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
      database.close()
    }
  })
}

describe('browser background sync adapter', () => {
  let originalIndexedDb: typeof indexedDB | undefined
  let originalDescriptor: PropertyDescriptor | undefined

  beforeEach(() => {
    originalIndexedDb = globalThis.indexedDB
    originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: new IDBFactory(),
    })
  })

  afterEach(() => {
    if (originalIndexedDb) {
      Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        value: originalIndexedDb,
      })
    } else {
      Reflect.deleteProperty(globalThis, 'indexedDB')
    }
    if (originalDescriptor) {
      Object.defineProperty(navigator, 'serviceWorker', originalDescriptor)
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker')
    }
    vi.clearAllMocks()
  })

  it('does not write credentials when Background Sync is unsupported', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({} as ServiceWorkerRegistration)
    const open = vi.fn()
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: { open },
    })
    const adapter = createBrowserBackgroundSyncAdapter()

    const result = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations: [],
    })

    expect(result.registration).toBe('unsupported')
    expect(open).not.toHaveBeenCalled()
  })

  it('persists a cloned pending change when Background Sync is ready', async () => {
    const register = vi.fn().mockResolvedValue(undefined)
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const data = structuredClone(DEFAULT_CHECKLIST_DATA)
    const operations: ChecklistPendingOperation[] = [
      {
        version: 7,
        transition: {
          kind: 'edit-item',
          cycle: 'daily',
          id: data.daily[0].id,
          text: 'Updated task',
          tags: ['focus'],
        },
      },
    ]
    const expectedData = structuredClone(data)
    const expectedOperations = structuredClone(operations)

    const result = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data,
      expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
      operationVersion: 8,
      operations,
    })

    data.daily[0].text = 'Changed after staging'
    operations.push({
      version: 8,
      transition: { kind: 'remove-item', cycle: 'daily', id: data.daily[0].id },
    })

    expect(result.registration).toBe('ready')
    expect(register).toHaveBeenCalledWith('flowboard-cloud-sync')
    expect(await adapter.load()).toEqual({
      pending: {
        id: result.changeId,
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        data: expectedData,
        expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
        operationVersion: 8,
        operations: expectedOperations,
        status: 'pending',
        queuedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      },
      lastResult: null,
    })
  })

  it('persists foreground tracking before registration even when scheduling fails', async () => {
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const updatedAt = '2026-10-31T12:01:00.000Z'
    const reader = createBrowserBackgroundSyncAdapter()
    const visibleBeforeRegister = vi.fn()
    const register = vi.fn(async () => {
      visibleBeforeRegister((await reader.load()).pending?.id)
      throw new DOMException('Background Sync denied', 'NotAllowedError')
    })
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register },
    } as unknown as ServiceWorkerRegistration)

    const adapter = createBrowserBackgroundSyncAdapter()
    const staged = await adapter.stage({
      config,
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations: [],
      foregroundWrite: true,
    })

    expect(staged).toMatchObject({ registration: 'blocked', persisted: true })
    expect(visibleBeforeRegister).toHaveBeenCalledWith(staged.changeId)
    await expect(adapter.acknowledge(config, staged.changeId, updatedAt, true)).resolves.toBe(
      'acknowledged',
    )
    await expect(reader.load()).resolves.toMatchObject({ pending: null })
  })

  it('records a snapshot-only conflict and replaces it without dropping the snapshot', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
      operationVersion: 8,
      operations: [],
    })
    const pendingBeforeConflict = (await adapter.load()).pending

    await expect(
      adapter.recordConflict(
        { projectId: 'project', anonKey: 'publishable-key' },
        'different-change',
        '2026-10-31T12:05:00.000Z',
      ),
    ).resolves.toBe(false)
    await expect(adapter.load()).resolves.toEqual({
      pending: pendingBeforeConflict,
      lastResult: null,
    })

    await expect(
      adapter.recordConflict(
        { projectId: 'project', anonKey: 'publishable-key' },
        staged.changeId,
        '2026-10-31T12:05:00.000Z',
      ),
    ).resolves.toBe(true)
    await expect(adapter.load()).resolves.toEqual({
      pending: { ...pendingBeforeConflict!, status: 'conflict' },
      lastResult: {
        status: 'conflict',
        changeId: staged.changeId,
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        updatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 8,
      },
    })
    const replacementData = structuredClone(DEFAULT_CHECKLIST_DATA)
    replacementData.daily[0].text = 'Updated local recovery snapshot'
    const replacementId = await adapter.replacePending(
      { projectId: 'project', anonKey: 'publishable-key' },
      staged.changeId,
      {
        data: replacementData,
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 9,
      },
    )

    expect(replacementId).toEqual(expect.any(String))
    expect(replacementId).not.toBe(staged.changeId)
    await expect(adapter.load()).resolves.toEqual({
      pending: {
        ...pendingBeforeConflict!,
        id: replacementId,
        data: replacementData,
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 9,
        status: 'pending',
        queuedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      },
      lastResult: null,
    })
  })

  it('does not replace operation-bearing pending work', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const data = structuredClone(DEFAULT_CHECKLIST_DATA)
    const operations: ChecklistPendingOperation[] = [
      {
        version: 2,
        transition: {
          kind: 'edit-item',
          cycle: 'daily',
          id: data.daily[0].id,
          text: 'Updated task',
          tags: [],
        },
      },
    ]
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data,
      expectedUpdatedAt: null,
      operationVersion: 2,
      operations,
    })
    const pendingBeforeRecovery = await adapter.load()

    const config = { projectId: 'project', anonKey: 'publishable-key' }
    await expect(adapter.recordConflict(config, staged.changeId, null)).resolves.toBe(false)
    await expect(
      adapter.replacePending(config, staged.changeId, {
        data: structuredClone(DEFAULT_CHECKLIST_DATA),
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 3,
      }),
    ).resolves.toBeNull()

    await expect(adapter.load()).resolves.toEqual(pendingBeforeRecovery)
  })

  it('replaces a snapshot-only pending change with a new id without registering Background Sync', async () => {
    const register = vi.fn().mockResolvedValue(undefined)
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
      operationVersion: 8,
      operations: [],
    })
    const replacementData = structuredClone(DEFAULT_CHECKLIST_DATA)
    replacementData.daily[0].text = 'Replacement snapshot'

    const replacementId = await adapter.replacePending(
      { projectId: 'project', anonKey: 'publishable-key' },
      staged.changeId,
      {
        data: replacementData,
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 9,
      },
    )

    expect(replacementId).toEqual(expect.any(String))
    expect(replacementId).not.toBe(staged.changeId)
    expect(register).toHaveBeenCalledOnce()
    await expect(adapter.load()).resolves.toMatchObject({
      pending: {
        id: replacementId,
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        data: replacementData,
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 9,
        operations: [],
        status: 'pending',
      },
      lastResult: null,
    })
  })

  it('persists a recovery snapshot after its previous pending change was acknowledged', async () => {
    const register = vi.fn().mockResolvedValue(undefined)
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
      operationVersion: 8,
      operations: [],
    })
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    await expect(
      adapter.acknowledge(config, staged.changeId, '2026-10-31T12:05:00.000Z'),
    ).resolves.toBe('acknowledged')

    const recoveryData = structuredClone(DEFAULT_CHECKLIST_DATA)
    recoveryData.daily[0].text = 'Edit made during acknowledgement'
    const recoveryChangeId = await adapter.replacePending(config, staged.changeId, {
      data: recoveryData,
      expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
      operationVersion: 9,
    })

    expect(recoveryChangeId).toEqual(expect.any(String))
    expect(recoveryChangeId).not.toBe(staged.changeId)
    expect(register).toHaveBeenCalledOnce()
    await expect(adapter.load()).resolves.toMatchObject({
      pending: {
        id: recoveryChangeId,
        data: recoveryData,
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 9,
        operations: [],
        status: 'pending',
      },
      lastResult: null,
    })
  })

  it('does not overwrite a newer snapshot-only pending change during recovery persistence', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
      operationVersion: 8,
      operations: [],
    })
    const newerData = structuredClone(DEFAULT_CHECKLIST_DATA)
    newerData.daily[0].text = 'Newer tab snapshot'
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const newerChangeId = await adapter.replacePending(config, staged.changeId, {
      data: newerData,
      expectedUpdatedAt: '2026-10-31T12:06:00.000Z',
      operationVersion: 10,
    })
    const staleData = structuredClone(DEFAULT_CHECKLIST_DATA)
    staleData.daily[0].text = 'Stale recovery snapshot'
    const stateBeforeStaleReplacement = await adapter.load()

    await expect(
      adapter.replacePending(config, staged.changeId, {
        data: staleData,
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 9,
      }),
    ).resolves.toBeNull()
    await expect(adapter.load()).resolves.toEqual(stateBeforeStaleReplacement)
    expect(stateBeforeStaleReplacement.pending).toMatchObject({
      id: newerChangeId,
      data: newerData,
      expectedUpdatedAt: '2026-10-31T12:06:00.000Z',
      operationVersion: 10,
    })
  })

  it('preserves operation-bearing pending changes during recovery persistence', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const operations: ChecklistPendingOperation[] = [
      {
        version: 1,
        transition: { kind: 'remove-item', cycle: 'daily', id: 'task' },
      },
    ]
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations,
    })
    const operationState = await adapter.load()

    await expect(
      adapter.replacePending(
        { projectId: 'project', anonKey: 'publishable-key' },
        staged.changeId,
        {
          data: structuredClone(DEFAULT_CHECKLIST_DATA),
          expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
          operationVersion: 2,
        },
      ),
    ).resolves.toBeNull()
    await expect(adapter.load()).resolves.toEqual(operationState)
    expect(staged.changeId).toEqual(expect.any(String))
  })

  it('preserves pending and result when a change id uses a different project config', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const differentConfig = { projectId: 'other-project', anonKey: 'other-key' }
    const staged = await adapter.stage({
      config,
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations: [],
    })
    await expect(
      adapter.recordConflict(config, staged.changeId, '2026-10-31T12:05:00.000Z'),
    ).resolves.toBe(true)
    const stateBeforeMismatchedReplacement = await adapter.load()

    await expect(
      adapter.replacePending(differentConfig, staged.changeId, {
        data: structuredClone(DEFAULT_CHECKLIST_DATA),
        expectedUpdatedAt: '2026-10-31T12:05:00.000Z',
        operationVersion: 2,
      }),
    ).resolves.toBeNull()
    await expect(adapter.load()).resolves.toEqual(stateBeforeMismatchedReplacement)
  })

  it('keeps newer pending work when an older staged change is acknowledged', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const staged = await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
      operationVersion: 8,
      operations: [],
    })

    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const stateBeforeStaleAcknowledge = await adapter.load()
    await expect(
      adapter.acknowledge(config, 'older-change', '2026-10-31T12:05:00.000Z'),
    ).resolves.toBe('newer-pending')
    await expect(adapter.load()).resolves.toEqual(stateBeforeStaleAcknowledge)

    await expect(
      adapter.acknowledge(config, staged.changeId, '2026-10-31T12:06:00.000Z'),
    ).resolves.toBe('acknowledged')
    await expect(adapter.load()).resolves.toEqual({
      pending: null,
      lastResult: {
        status: 'applied',
        changeId: staged.changeId,
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'publishable-key',
        updatedAt: '2026-10-31T12:06:00.000Z',
        operationVersion: 8,
      },
    })
  })

  it('acknowledges the exact applied result when its timestamp differs', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const staged = await adapter.stage({
      config,
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
      operationVersion: 1,
      operations: [],
    })
    const workerUpdatedAt = '2026-10-31T12:01:00.000Z'

    await expect(adapter.acknowledge(config, staged.changeId, workerUpdatedAt)).resolves.toBe(
      'acknowledged',
    )
    const workerResult = await adapter.load()
    await expect(
      adapter.acknowledge(config, staged.changeId, '2026-10-31T12:00:59.000Z'),
    ).resolves.toBe('acknowledged')
    await expect(adapter.load()).resolves.toEqual(workerResult)
  })

  it('acknowledges an older foreground attempt after another page consumes the newer result', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const otherPage = createBrowserBackgroundSyncAdapter()
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const firstBase = '2026-10-31T12:00:00.000Z'
    const firstAppliedAt = '2026-10-31T12:01:00.000Z'
    const secondAppliedAt = '2026-10-31T12:02:00.000Z'
    const stage = (
      page: typeof adapter,
      text: string,
      version: number,
      expectedUpdatedAt: string,
    ) => {
      const data = structuredClone(DEFAULT_CHECKLIST_DATA)
      const item = data.daily[0]
      item.text = text
      return page.stage({
        config,
        data,
        expectedUpdatedAt,
        operationVersion: version,
        operations: [
          {
            version,
            transition: { kind: 'edit-item', cycle: 'daily', id: item.id, text, tags: item.tags },
          },
        ],
        foregroundWrite: true,
      })
    }

    const { changeId: firstId } = await stage(adapter, 'First edit', 1, firstBase)
    const firstState = await otherPage.load([firstId], config)
    expect(firstState.inFlightChangeIds).toEqual([firstId])
    expect(firstState.uncertainChanges).toMatchObject([
      { id: firstId, expectedUpdatedAt: firstBase, operationVersion: 1 },
    ])
    const { changeId: secondId } = await stage(otherPage, 'Second edit', 7, firstAppliedAt)
    await expect(otherPage.acknowledge(config, secondId, secondAppliedAt)).resolves.toBe(
      'acknowledged',
    )
    await expect(otherPage.clearResult(config, secondId)).resolves.toBe(true)
    await expect(adapter.load([firstId, secondId], config)).resolves.toMatchObject({
      pending: null,
      lastResult: null,
      inFlightChangeIds: [firstId],
      appliedResults: [{ changeId: secondId, updatedAt: secondAppliedAt, operationVersion: 7 }],
    })

    await expect(adapter.acknowledge(config, firstId, firstAppliedAt)).resolves.toBe('acknowledged')
    const state = await otherPage.load([firstId, secondId], config)
    expect(state).toMatchObject({
      pending: null,
      lastResult: null,
      appliedResults: [
        { changeId: firstId, updatedAt: firstAppliedAt, operationVersion: 1 },
        { changeId: secondId, updatedAt: secondAppliedAt, operationVersion: 7 },
      ],
    })
    expect(state.inFlightChangeIds).toBeUndefined()
    expect(state.uncertainChanges).toBeUndefined()
  })

  it.each(['not-applied', 'uncertain', 'disconnect'] as const)(
    'settles a foreground attempt after %s',
    async (outcome) => {
      vi.mocked(registerAppServiceWorker).mockResolvedValue({
        sync: { register: vi.fn().mockResolvedValue(undefined) },
      } as unknown as ServiceWorkerRegistration)
      const adapter = createBrowserBackgroundSyncAdapter()
      const otherPage = createBrowserBackgroundSyncAdapter()
      const config = { projectId: 'project', anonKey: 'publishable-key' }
      const data = structuredClone(DEFAULT_CHECKLIST_DATA)
      const item = data.daily[0]
      item.isCompleted = true
      const { changeId } = await adapter.stage({
        config,
        data,
        expectedUpdatedAt: '2026-10-31T12:00:00.000Z',
        operationVersion: 1,
        operations: [
          {
            version: 1,
            transition: {
              kind: 'set-item-completed',
              cycle: 'daily',
              id: item.id,
              isCompleted: true,
            },
          },
        ],
        foregroundWrite: true,
      })
      const initial = await otherPage.load([changeId], config)
      expect(initial.pending?.id).toBe(changeId)
      expect(initial.inFlightChangeIds).toEqual([changeId])
      expect(initial.uncertainChanges).toEqual([initial.pending])

      if (outcome === 'disconnect') {
        await otherPage.clear(config)
        await adapter.settleAttempt?.(config, changeId, 'uncertain')
        await expect(
          adapter.acknowledge(config, changeId, '2026-10-31T12:01:00.000Z'),
        ).resolves.toBe('missing')
        await expect(otherPage.load([changeId], config)).resolves.toEqual({
          pending: null,
          lastResult: null,
        })
        if (!initial.pending) throw new Error('Missing first foreground change')
        const { changeId: replacementId } = await adapter.stage({ ...initial.pending, config })
        const { pending: replacement } = await otherPage.load()
        expect(replacement).toMatchObject({ id: replacementId, predecessors: [{ changeId }] })
        await expect(
          adapter.acknowledge(config, changeId, '2026-10-31T12:01:00.000Z', true),
        ).resolves.toBe('missing')
        await expect(otherPage.load([changeId], config)).resolves.toEqual({
          pending: replacement,
          lastResult: null,
        })
        return
      }

      await adapter.settleAttempt?.(config, changeId, outcome)
      await expect(otherPage.load([changeId], config)).resolves.toEqual({
        pending: initial.pending,
        lastResult: null,
        ...(outcome === 'uncertain' && { uncertainChanges: [initial.pending] }),
      })
    },
  )

  it('does not clear a result with another change id or target', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const differentConfig = { projectId: 'other-project', anonKey: 'other-key' }
    const staged = await adapter.stage({
      config,
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations: [],
    })
    await adapter.acknowledge(config, staged.changeId, '2026-10-31T12:01:00.000Z')
    const appliedResult = await adapter.load()

    await expect(adapter.clearResult(config, 'another-change')).resolves.toBe(false)
    await expect(adapter.clearResult(differentConfig, staged.changeId)).resolves.toBe(false)
    await expect(adapter.load()).resolves.toEqual(appliedResult)
  })

  it.each(['clearResult', 'unrelated stage', 'change-id clear'] as const)(
    'retains a legacy applied receipt after %s until the target is disconnected',
    async (mutation) => {
      vi.mocked(registerAppServiceWorker).mockResolvedValue({
        sync: { register: vi.fn().mockResolvedValue(undefined) },
      } as unknown as ServiceWorkerRegistration)
      const adapter = createBrowserBackgroundSyncAdapter()
      const otherPage = createBrowserBackgroundSyncAdapter()
      const config = { projectId: 'project', anonKey: 'publishable-key' }
      const receipt: BackgroundSyncAppliedResult = {
        status: 'applied',
        changeId: 'legacy-change',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: config.anonKey,
        updatedAt: '2026-10-31T12:01:00.000Z',
        operationVersion: 1,
      }
      await seedLegacyState(receipt)
      await expect(otherPage.load([receipt.changeId], config)).resolves.toEqual({
        pending: null,
        lastResult: null,
        appliedResults: [receipt],
      })
      await seedLegacyState(null)

      if (mutation === 'clearResult') {
        await expect(adapter.clearResult(config, receipt.changeId)).resolves.toBe(true)
      } else if (mutation === 'unrelated stage') {
        await adapter.stage({
          config,
          data: structuredClone(DEFAULT_CHECKLIST_DATA),
          expectedUpdatedAt: receipt.updatedAt,
          operationVersion: 1,
          operations: [{ version: 1, transition: { kind: 'update-settings', partial: {} } }],
        })
      } else {
        await adapter.clear(config, receipt.changeId)
      }

      await expect(otherPage.load([receipt.changeId], config)).resolves.toMatchObject({
        lastResult: null,
        appliedResults: [receipt],
      })
      await seedLegacyState(receipt)
      await otherPage.clear(config)
      await expect(adapter.load([receipt.changeId], config)).resolves.toEqual({
        pending: null,
        lastResult: null,
      })
    },
  )

  it('recovers an imported batch after an unrelated page replaces the current queue', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const base = '2026-10-31T12:00:00.000Z'
    const updatedAt = '2026-10-31T12:01:00.000Z'
    const data = structuredClone(DEFAULT_CHECKLIST_DATA)
    const oldPending: BackgroundSyncPendingChange = {
      id: 'old-change',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: config.anonKey,
      data,
      expectedUpdatedAt: base,
      operationVersion: 1,
      operations: [{ version: 1, transition: { kind: 'update-settings', partial: {} } }],
      status: 'pending',
      queuedAt: base,
    }
    await seedLegacyState(null, oldPending)
    const recoveryPage = createBrowserBackgroundSyncAdapter()
    await expect(recoveryPage.load([], config)).resolves.toMatchObject({
      pending: { ...oldPending, legacy: true },
    })
    await seedLegacyState(null)

    const editingPage = createBrowserBackgroundSyncAdapter()
    const newer = await editingPage.stage({
      config,
      data,
      expectedUpdatedAt: base,
      operationVersion: 1,
      operations: [],
    })
    await expect(editingPage.load([], config)).resolves.toMatchObject({
      pending: { id: newer.changeId },
      backlog: [{ ...oldPending, legacy: true }],
    })
    await editingPage.acknowledge(config, newer.changeId, updatedAt)

    const reopened = createBrowserBackgroundSyncAdapter()
    await expect(reopened.load([], config)).resolves.toMatchObject({
      pending: null,
      backlog: [{ ...oldPending, legacy: true }],
    })
    await expect(reopened.acknowledge(config, oldPending.id, updatedAt)).resolves.toBe(
      'acknowledged',
    )
    const acknowledged = await reopened.load([oldPending.id], config)
    expect(acknowledged).toMatchObject({
      pending: null,
      appliedResults: [{ changeId: oldPending.id, updatedAt, operationVersion: 1 }],
    })
    expect(acknowledged.backlog ?? []).toEqual([])
  })

  it('keeps independent receipts through staging and only clears the requested work', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const source = createBrowserBackgroundSyncAdapter()
    const otherPage = createBrowserBackgroundSyncAdapter()
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const otherConfig = { projectId: 'project', anonKey: 'other-key' }
    const updatedAt = '2026-10-31T12:01:00.000Z'
    const stage = (adapter: typeof source, target: typeof config) =>
      adapter.stage({
        config: target,
        data: structuredClone(DEFAULT_CHECKLIST_DATA),
        expectedUpdatedAt: null,
        operationVersion: 1,
        operations: [{ version: 1, transition: { kind: 'update-settings', partial: {} } }],
      })

    const { changeId: sourceId } = await stage(source, config)
    await source.acknowledge(config, sourceId, updatedAt)
    const { changeId: otherId } = await stage(otherPage, otherConfig)
    await otherPage.acknowledge(otherConfig, otherId, updatedAt)
    const { changeId: pendingId } = await stage(otherPage, config)
    const changeIds = [sourceId, otherId]

    await source.clear(config, sourceId)
    await expect(source.load(changeIds)).resolves.toMatchObject({ pending: { id: pendingId } })
    await source.clear(config, pendingId)
    await expect(source.clearResult(otherConfig, sourceId)).resolves.toBe(false)
    await expect(source.load(changeIds)).resolves.toMatchObject({
      pending: null,
      lastResult: null,
      appliedResults: [{ changeId: sourceId }, { changeId: otherId }],
    })

    await source.clear(config)
    await expect(source.load(changeIds)).resolves.toMatchObject({
      appliedResults: [{ changeId: otherId }],
    })
    await expect(otherPage.clearResult(otherConfig, otherId)).resolves.toBe(true)
    await expect(otherPage.clearResult(otherConfig, otherId)).resolves.toBe(true)
    await expect(source.load(changeIds)).resolves.toMatchObject({
      appliedResults: [{ changeId: otherId }],
    })
    await otherPage.clear(otherConfig)
    await expect(source.load(changeIds)).resolves.toEqual({ pending: null, lastResult: null })
  })

  describe('independently staged changes', () => {
    const config = { projectId: 'project', anonKey: 'publishable-key' }
    const updatedAt = '2026-10-31T12:01:00.000Z'
    const legacyOperation: ChecklistPendingOperation = {
      version: 1,
      transition: { kind: 'update-settings', partial: { serverRegion: 'europe' } },
    }
    const legacyBatch: BackgroundSyncPendingChange = {
      id: 'late-legacy-change',
      supabaseUrl: 'https://project.supabase.co',
      publishableKey: config.anonKey,
      data: applyChecklistTransition(DEFAULT_CHECKLIST_DATA, legacyOperation.transition),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations: [legacyOperation],
      status: 'pending',
      queuedAt: '2026-10-31T12:00:00.000Z',
    }

    beforeEach(() => {
      vi.mocked(registerAppServiceWorker).mockResolvedValue({
        sync: { register: vi.fn().mockResolvedValue(undefined) },
      } as unknown as ServiceWorkerRegistration)
    })

    async function stageAddition(
      adapter: ReturnType<typeof createBrowserBackgroundSyncAdapter>,
      target: typeof config,
      itemId: string,
      foregroundWrite?: true,
    ) {
      const operation: ChecklistPendingOperation = {
        version: 1,
        transition: {
          kind: 'add-item',
          cycle: 'daily',
          item: {
            id: itemId,
            text: itemId,
            isCompleted: false,
            isHidden: false,
            order: 0,
            tags: [],
          },
        },
      }
      const operations = [operation]
      const { changeId } = await adapter.stage({
        config: target,
        data: applyChecklistTransition(DEFAULT_CHECKLIST_DATA, operation.transition),
        expectedUpdatedAt: null,
        operationVersion: 1,
        operations,
        foregroundWrite,
      })
      return { id: changeId, operations }
    }

    it('recovers three unsent batches in staging order after reopening', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        const first = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'first')
        vi.setSystemTime(Date.now() + 1)
        const second = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'second')
        vi.setSystemTime(Date.now() + 1)
        const third = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'third')
        const reopened = createBrowserBackgroundSyncAdapter()

        await expect(reopened.load([], config)).resolves.toMatchObject({
          pending: third,
          backlog: [first, second],
        })

        await reopened.acknowledge(config, first.id, updatedAt)

        await expect(reopened.load([first.id, second.id], config)).resolves.toMatchObject({
          pending: third,
          backlog: [second],
          appliedResults: [{ changeId: first.id, updatedAt, operationVersion: 1 }],
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('prepares only the target queue head after a batch moves out of current', async () => {
      await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'first')
      await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'second')
      await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'third')
      const reopened = createBrowserBackgroundSyncAdapter()
      const { backlog: [first, second] = [], pending: third } = await reopened.load([], config)
      if (!first || !second || !third) throw new Error('Missing staged batches')
      await expect(
        reopened.prepareQueuedWrite?.(config, third, third.data, updatedAt),
      ).resolves.toBe(false)

      const current = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'fourth')
      const batchIds = [first.id, second.id, third.id, current.id]
      for (const batch of [second, third]) {
        await expect(
          reopened.prepareQueuedWrite?.(config, batch, batch.data, updatedAt),
        ).resolves.toBe(false)
      }
      const blocked = await reopened.load(batchIds, config)
      expect(blocked).toMatchObject({ pending: current, backlog: [first, second, third] })
      expect(blocked.inFlightChangeIds ?? []).toEqual([])

      const backlog = [first, second, third]
      for (const [index, batch] of backlog.entries()) {
        await expect(
          reopened.prepareQueuedWrite?.(config, batch, batch.data, updatedAt),
        ).resolves.toBe(true)
        await expect(reopened.load(batchIds, config)).resolves.toMatchObject({
          pending: current,
          backlog: [{ ...batch, expectedUpdatedAt: updatedAt }, ...backlog.slice(index + 1)],
          inFlightChangeIds: [batch.id],
        })
        await expect(reopened.acknowledge(config, batch.id, updatedAt, true)).resolves.toBe(
          'newer-pending',
        )
      }
      const settled = await reopened.load(batchIds, config)
      expect(settled).toMatchObject({ pending: current })
      expect(settled.backlog ?? []).toEqual([])
      expect(settled.appliedResults?.map(({ changeId }) => changeId)).toEqual(batchIds.slice(0, 3))
    })

    it('archives a late legacy batch after existing independent batches before the old page clears it', async () => {
      const existingPage = createBrowserBackgroundSyncAdapter()
      const first = await stageAddition(existingPage, config, 'first')
      const current = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'current')
      await seedLegacyState(null, legacyBatch)
      const upgraded = await existingPage.load([], config)
      await seedLegacyState(null)

      const reopened = createBrowserBackgroundSyncAdapter()
      const expected = { pending: current, backlog: [first, { ...legacyBatch, legacy: true }] }
      await expect(reopened.load([], config)).resolves.toMatchObject(expected)
      expect(upgraded).toMatchObject(expected)
    })

    it.each(['current', 'backlog'] as const)(
      'consumes a late legacy receipt after the batch in %s is prepared and its retry is not applied',
      async (location) => {
        const otherCurrent =
          location === 'backlog'
            ? await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'current')
            : null
        await seedLegacyState(null, legacyBatch)
        const page = createBrowserBackgroundSyncAdapter()
        const imported = await page.load([], config)
        const original = location === 'backlog' ? imported.backlog?.[0] : imported.pending
        if (!original) throw new Error('Missing imported batch')
        expect(original).toMatchObject({ id: legacyBatch.id, legacy: true })

        await expect(
          page.prepareQueuedWrite?.(config, original, original.data, original.expectedUpdatedAt),
        ).resolves.toBe(true)
        await page.settleAttempt?.(config, original.id, 'not-applied')
        const prepared = await page.load([], config)
        const queued = location === 'backlog' ? prepared.backlog?.[0] : prepared.pending
        expect(queued).toMatchObject({ id: legacyBatch.id, status: 'pending' })

        const receipt: BackgroundSyncAppliedResult = {
          status: 'applied',
          changeId: legacyBatch.id,
          supabaseUrl: legacyBatch.supabaseUrl,
          publishableKey: config.anonKey,
          updatedAt,
          operationVersion: legacyBatch.operationVersion,
        }
        await seedLegacyState(receipt)
        const settled = await page.load([], config)
        expect(settled).toMatchObject({ pending: otherCurrent, appliedResults: [receipt] })
        expect(settled.backlog ?? []).toEqual([])
        expect(settled.uncertainChanges ?? []).toEqual([])
        await seedLegacyState(null)

        const reopened = createBrowserBackgroundSyncAdapter()
        await expect(reopened.load([legacyBatch.id], config)).resolves.toMatchObject({
          pending: otherCurrent,
          appliedResults: [receipt],
        })
      },
    )

    it('makes a replaced foreground batch retryable when its write was not applied', async () => {
      const firstPage = createBrowserBackgroundSyncAdapter()
      const first = await stageAddition(firstPage, config, 'first', true)
      const second = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'second')
      const observer = createBrowserBackgroundSyncAdapter()

      await expect(observer.load([first.id], config)).resolves.toMatchObject({
        pending: second,
        inFlightChangeIds: [first.id],
      })

      await firstPage.settleAttempt?.(config, first.id, 'not-applied')

      const reopened = createBrowserBackgroundSyncAdapter()
      const restored = await reopened.load([], config)
      expect(restored).toMatchObject({
        pending: second,
        backlog: [first],
      })
      const archived = restored.backlog?.[0]
      if (!archived) throw new Error('Missing retryable archived batch')
      const settled = await reopened.load([first.id], config)
      expect(settled.inFlightChangeIds ?? []).toEqual([])
      expect(settled.uncertainChanges ?? []).toEqual([])

      await expect(
        reopened.prepareQueuedWrite?.(config, archived, archived.data, archived.expectedUpdatedAt),
      ).resolves.toBe(true)
      await expect(observer.load([first.id], config)).resolves.toMatchObject({
        pending: second,
        inFlightChangeIds: [first.id],
      })
      await reopened.acknowledge(config, first.id, updatedAt, true)

      const acknowledged = await reopened.load([first.id], config)
      expect(acknowledged).toMatchObject({
        pending: second,
        appliedResults: [{ changeId: first.id, updatedAt, operationVersion: 1 }],
      })
      expect(acknowledged.backlog ?? []).toEqual([])
    })

    it('isolates acknowledgement and clearing by project and publishable key', async () => {
      const otherProject = { ...config, projectId: 'other-project' }
      const otherKey = { ...config, anonKey: 'other-key' }
      const first = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'first')
      const projectBatch = await stageAddition(
        createBrowserBackgroundSyncAdapter(),
        otherProject,
        'other-project',
      )
      const keyBatch = await stageAddition(createBrowserBackgroundSyncAdapter(), otherKey, 'key')
      const current = await stageAddition(createBrowserBackgroundSyncAdapter(), config, 'current')
      const reopened = createBrowserBackgroundSyncAdapter()

      await expect(reopened.load([], config)).resolves.toMatchObject({
        pending: current,
        backlog: [first],
      })

      await reopened.acknowledge(config, projectBatch.id, updatedAt)
      await reopened.acknowledge(config, keyBatch.id, updatedAt)
      const beforeClear = await reopened.load([projectBatch.id, keyBatch.id], config)
      expect(beforeClear).toMatchObject({
        pending: current,
        backlog: [first],
      })
      expect(beforeClear.appliedResults ?? []).toEqual([])

      await reopened.clear(config)

      const disconnected = await reopened.load([], config)
      expect(disconnected.pending).toBeNull()
      expect(disconnected.backlog ?? []).toEqual([])
      await expect(reopened.load([], otherProject)).resolves.toMatchObject({
        backlog: [projectBatch],
      })
      await expect(reopened.load([], otherKey)).resolves.toMatchObject({ backlog: [keyBatch] })
    })
  })

  it('clears staged changes through the adapter', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    await adapter.stage({
      config: { projectId: 'project', anonKey: 'publishable-key' },
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations: [],
    })

    await adapter.clear()

    await expect(adapter.load()).resolves.toEqual({ pending: null, lastResult: null })
  })

  it('clears only changes that match the disconnected project', async () => {
    vi.mocked(registerAppServiceWorker).mockResolvedValue({
      sync: { register: vi.fn().mockResolvedValue(undefined) },
    } as unknown as ServiceWorkerRegistration)
    const adapter = createBrowserBackgroundSyncAdapter()
    const otherConfig = { projectId: 'other-project', anonKey: 'other-key' }

    await adapter.stage({
      config: otherConfig,
      data: structuredClone(DEFAULT_CHECKLIST_DATA),
      expectedUpdatedAt: null,
      operationVersion: 1,
      operations: [],
    })
    await adapter.clear({ projectId: 'project', anonKey: 'publishable-key' })

    await expect(adapter.load()).resolves.toMatchObject({
      pending: {
        supabaseUrl: 'https://other-project.supabase.co',
        publishableKey: 'other-key',
      },
    })

    await adapter.clear(otherConfig)

    await expect(adapter.load()).resolves.toEqual({ pending: null, lastResult: null })
  })

  it('notifies listeners when the service worker reports a result', () => {
    const serviceWorker = new EventTarget()
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    })
    const adapter = createBrowserBackgroundSyncAdapter()
    const listener = vi.fn()
    const unsubscribe = adapter.subscribeResults(listener)

    serviceWorker.dispatchEvent(
      new MessageEvent('message', { data: { type: 'flowboard-background-sync-result' } }),
    )
    serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'other' } }))
    unsubscribe()
    serviceWorker.dispatchEvent(
      new MessageEvent('message', { data: { type: 'flowboard-background-sync-result' } }),
    )

    expect(listener).toHaveBeenCalledOnce()
  })
})
