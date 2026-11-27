import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { NotificationPublicConfig } from '../../../src/features/notifications/notificationConfig'
import type { NotificationSyncPayload } from '../../../src/features/notifications/notificationService'
import { createNotificationSubscriptionHandler } from '../../../supabase/functions/notification-subscription/handler'
import {
  deleteNotificationSubscription,
  ensureAnonymousSession,
  findNotificationServiceWorker,
  getNotificationClient,
  getNotificationPermission,
  isNotificationBrowserSupported,
  requestNotificationPermission,
  resetNotificationClient,
  sendNotificationTest,
  serializePushSubscription,
  subscribeToNotifications,
  syncNotificationSubscription,
  syncNotificationServiceWorkerState,
} from '../../../src/features/notifications/notificationService'

const mockSupabase = vi.hoisted(() => ({
  createClient: vi.fn(),
  getSession: vi.fn(),
  signInAnonymously: vi.fn(),
  invoke: vi.fn(),
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: mockSupabase.createClient,
}))

const notificationConfig: NotificationPublicConfig = {
  enabled: true,
  supabaseUrl: 'https://project.supabase.co',
  supabasePublishableKey: 'publishable-key',
  vapidPublicKey: 'AQID',
}

const syncPayload: NotificationSyncPayload = {
  subscription: {
    endpoint: 'https://push.example/device-1',
    keys: { p256dh: 'public-key', auth: 'auth-key' },
  },
  preferences: { beforeResetEnabled: true, resetEnabled: false, leadHours: 3 },
  stats: {
    daily: {
      visibleTotal: 8,
      incomplete: 2,
      cycleStartedAt: '2026-08-08T21:00:00.000Z',
    },
    weekly: {
      visibleTotal: 5,
      incomplete: 1,
      cycleStartedAt: '2026-08-02T21:00:00.000Z',
    },
    monthly: {
      visibleTotal: 3,
      incomplete: 0,
      cycleStartedAt: '2026-07-31T21:00:00.000Z',
    },
  },
  serverRegion: 'asia',
  locale: 'en-US',
  revisions: {
    beforeReset: '11111111-1111-4111-8111-111111111111',
    reset: '22222222-2222-4222-8222-222222222222',
  },
}

const notificationClient = {
  auth: {
    getSession: mockSupabase.getSession,
    signInAnonymously: mockSupabase.signInAnonymously,
  },
  functions: { invoke: mockSupabase.invoke },
} as unknown as SupabaseClient

function installBrowserSupport() {
  const requestPermission = vi.fn().mockResolvedValue('granted')
  vi.stubGlobal('Notification', { permission: 'default', requestPermission })
  vi.stubGlobal('PushManager', class {})
  const getRegistration = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration, register: vi.fn() },
  })
  return { getRegistration, requestPermission }
}

describe('notificationService', () => {
  beforeEach(() => {
    mockSupabase.createClient.mockReturnValue(notificationClient)
    mockSupabase.getSession.mockResolvedValue({
      data: { session: { user: { id: 'anonymous-user' } } },
      error: null,
    })
    mockSupabase.invoke.mockResolvedValue({ data: null, error: null })
  })

  afterEach(() => {
    resetNotificationClient()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined })
  })

  it('detects unsupported and supported browsers', async () => {
    expect(isNotificationBrowserSupported()).toBe(false)
    expect(getNotificationPermission()).toBe('unsupported')

    const { requestPermission } = installBrowserSupport()
    expect(isNotificationBrowserSupported()).toBe(true)
    expect(getNotificationPermission()).toBe('default')
    await expect(requestNotificationPermission()).resolves.toBe('granted')
    expect(requestPermission).toHaveBeenCalledOnce()
  })

  it('finds an existing registration and creates a subscription with the VAPID key', async () => {
    const { getRegistration } = installBrowserSupport()
    const pushSubscription = { endpoint: 'https://push.example/subscription' }
    const subscribe = vi.fn().mockResolvedValue(pushSubscription)
    const registration = {
      pushManager: { getSubscription: vi.fn().mockResolvedValue(null), subscribe },
    } as unknown as ServiceWorkerRegistration
    getRegistration.mockResolvedValue(registration)

    await expect(findNotificationServiceWorker()).resolves.toBe(registration)
    await expect(subscribeToNotifications(registration, 'AQID')).resolves.toBe(pushSubscription)
    expect(subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: expect.any(ArrayBuffer),
    })
  })

  it('serializes only complete push subscriptions', () => {
    const valid = {
      toJSON: () => ({
        endpoint: 'https://push.example/subscription',
        expirationTime: 123,
        keys: { p256dh: 'p256dh', auth: 'auth' },
      }),
    } as unknown as PushSubscription
    expect(serializePushSubscription(valid)).toEqual({
      endpoint: 'https://push.example/subscription',
      keys: { p256dh: 'p256dh', auth: 'auth' },
    })
    expect(() =>
      serializePushSubscription({ toJSON: () => ({}) } as unknown as PushSubscription),
    ).toThrow('NOTIFICATION_SUBSCRIPTION_INVALID')
  })

  it('sends the revision fields expected by the service worker', async () => {
    const { getRegistration } = installBrowserSupport()
    const postMessage = vi.fn()
    getRegistration.mockResolvedValue({ active: { postMessage } })

    await syncNotificationServiceWorkerState({
      enabled: true,
      beforeResetEnabled: true,
      resetEnabled: true,
      subscriptionId: 'https://push.example/subscription',
      revisions: { beforeReset: 'before-reset-1', reset: 'reset-1' },
    })

    expect(postMessage).toHaveBeenCalledWith({
      type: 'notification-state',
      state: {
        enabled: true,
        beforeResetEnabled: true,
        resetEnabled: true,
        subscriptionId: 'https://push.example/subscription',
        beforeResetRevision: 'before-reset-1',
        resetRevision: 'reset-1',
      },
    })
  })

  it('creates one isolated Supabase client and anonymous session', async () => {
    expect(getNotificationClient(notificationConfig)).toBe(
      getNotificationClient(notificationConfig),
    )

    const signInAnonymously = vi.fn().mockResolvedValue({ error: null })
    const client = {
      auth: {
        getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
        signInAnonymously,
      },
    } as unknown as SupabaseClient
    await ensureAnonymousSession(client)
    expect(signInAnonymously).toHaveBeenCalledOnce()
  })

  it('invokes subscription upsert with the complete sync payload', async () => {
    await expect(
      syncNotificationSubscription(notificationConfig, syncPayload),
    ).resolves.toBeUndefined()

    expect(mockSupabase.invoke).toHaveBeenCalledExactlyOnceWith('notification-subscription', {
      body: { action: 'upsert', ...syncPayload },
    })
  })

  it('sends an upsert payload accepted by the Edge Function', async () => {
    let requestBody: unknown
    mockSupabase.invoke.mockImplementationOnce(async (_name, options) => {
      requestBody = options.body
      return { data: null, error: null }
    })
    await syncNotificationSubscription(notificationConfig, syncPayload)

    const upsertSubscription = vi.fn().mockResolvedValue({ error: null })
    const handler = createNotificationSubscriptionHandler({
      requireUser: vi.fn().mockResolvedValue({ id: 'user-1' }),
      deleteUserSubscriptions: vi.fn().mockResolvedValue({ error: null }),
      removeEndpointForOtherUsers: vi.fn().mockResolvedValue({ error: null }),
      upsertSubscription,
      now: () => new Date('2026-08-09T15:01:00.000Z'),
    })
    const response = await handler(
      new Request('https://functions.test/notification-subscription', {
        method: 'POST',
        body: JSON.stringify(requestBody),
      }),
    )

    expect(response.status).toBe(200)
    expect(upsertSubscription).toHaveBeenCalledOnce()
  })

  it('propagates subscription upsert invocation errors', async () => {
    const error = new Error('subscription invoke failed')
    mockSupabase.invoke.mockResolvedValueOnce({ data: null, error })

    await expect(syncNotificationSubscription(notificationConfig, syncPayload)).rejects.toBe(error)
  })

  it('invokes subscription deletion with the delete action', async () => {
    await expect(deleteNotificationSubscription(notificationConfig)).resolves.toBeUndefined()

    expect(mockSupabase.invoke).toHaveBeenCalledExactlyOnceWith('notification-subscription', {
      body: { action: 'delete' },
    })
  })

  it('propagates subscription deletion invocation errors', async () => {
    const error = new Error('delete invoke failed')
    mockSupabase.invoke.mockResolvedValueOnce({ data: null, error })

    await expect(deleteNotificationSubscription(notificationConfig)).rejects.toBe(error)
  })

  it('invokes notification tests with an empty request body', async () => {
    await expect(sendNotificationTest(notificationConfig)).resolves.toBeUndefined()

    expect(mockSupabase.invoke).toHaveBeenCalledExactlyOnceWith('notification-test', {
      body: {},
    })
  })

  it('propagates notification test invocation errors', async () => {
    const error = new Error('test invoke failed')
    mockSupabase.invoke.mockResolvedValueOnce({ data: null, error })

    await expect(sendNotificationTest(notificationConfig)).rejects.toBe(error)
  })
})
