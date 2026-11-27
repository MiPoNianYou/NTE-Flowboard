import { describe, expect, it, vi } from 'vitest'
import {
  createNotificationSubscriptionHandler,
  type NotificationSubscriptionDependencies,
} from '../../supabase/functions/notification-subscription/handler'
import {
  createNotificationTestHandler,
  type NotificationTestDependencies,
} from '../../supabase/functions/notification-test/handler'
import {
  createNotificationDispatchHandler,
  type NotificationDispatchDependencies,
} from '../../supabase/functions/notification-dispatch/handler'
import type { ScheduledNotification } from '../../supabase/functions/_shared/schedule'
import type { SubscriptionRow } from '../../supabase/functions/_shared/types'
import { NOTIFICATION_TEST_DELAY_MS } from '../../src/shared/notifications/notificationTestTiming'

const now = new Date('2026-08-09T15:01:00.000Z')

function dependencies(
  overrides: Partial<NotificationSubscriptionDependencies> = {},
): NotificationSubscriptionDependencies {
  return {
    requireUser: vi.fn().mockResolvedValue({ id: 'user-1' }),
    deleteUserSubscriptions: vi.fn().mockResolvedValue({ error: null }),
    removeEndpointForOtherUsers: vi.fn().mockResolvedValue({ error: null }),
    upsertSubscription: vi.fn().mockResolvedValue({ error: null }),
    now: () => new Date(now),
    ...overrides,
  }
}

function request(body?: unknown, method = 'POST'): Request {
  return new Request('https://functions.test/notification-subscription', {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

function upsertBody() {
  return {
    action: 'upsert',
    subscription: {
      endpoint: 'https://push.example/device-1',
      keys: { p256dh: 'public-key', auth: 'auth-key' },
    },
    serverRegion: 'asia',
    locale: 'en-US',
    preferences: { beforeResetEnabled: true, resetEnabled: false, leadHours: 3 },
    revisions: {
      beforeReset: '11111111-1111-4111-8111-111111111111',
      reset: '22222222-2222-4222-8222-222222222222',
    },
    stats: {
      daily: { visibleTotal: 8, incomplete: 1, cycleStartedAt: '2026-08-08T21:00:00.000Z' },
      weekly: { visibleTotal: 6, incomplete: 2, cycleStartedAt: '2026-08-02T21:00:00.000Z' },
      monthly: { visibleTotal: 3, incomplete: 0, cycleStartedAt: '2026-07-31T21:00:00.000Z' },
    },
  }
}

const subscription: SubscriptionRow = {
  id: 'subscription-1',
  user_id: 'user-1',
  endpoint: 'https://push.example/device-1',
  p256dh: 'public-key',
  auth_key: 'auth-key',
  server_region: 'asia',
  locale: 'en-US',
  before_reset_revision: '11111111-1111-4111-8111-111111111111',
  reset_revision: '22222222-2222-4222-8222-222222222222',
  created_at: '2026-01-01T00:00:00.000Z',
  before_reset_enabled: true,
  reset_enabled: true,
  lead_hours: 3,
  daily_visible_total: 8,
  daily_incomplete: 1,
  daily_cycle_started_at: '2026-08-08T21:00:00.000Z',
  weekly_visible_total: 6,
  weekly_incomplete: 2,
  weekly_cycle_started_at: '2026-08-02T21:00:00.000Z',
  monthly_visible_total: 3,
  monthly_incomplete: 0,
  monthly_cycle_started_at: '2026-07-31T21:00:00.000Z',
}

function testDependencies(
  overrides: Partial<NotificationTestDependencies> = {},
): NotificationTestDependencies {
  return {
    requireUser: vi.fn().mockResolvedValue({ id: 'user-1' }),
    claimCooldown: vi.fn().mockResolvedValue({ data: true, error: null }),
    findSubscription: vi.fn().mockResolvedValue({ data: subscription, error: null }),
    createDelivery: vi.fn().mockResolvedValue({ data: { id: 'delivery-1' }, error: null }),
    deleteSubscription: vi.fn().mockResolvedValue({ error: null }),
    updateDelivery: vi.fn().mockResolvedValue(undefined),
    sendWebPush: vi.fn().mockResolvedValue(new Response(null, { status: 201 })),
    isExpiredPushResponse: vi.fn((response) => response.status === 404 || response.status === 410),
    now: () => new Date(now),
    delay: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

const scheduledNotification: ScheduledNotification = {
  type: 'before-reset',
  cycles: ['daily'],
  counts: { daily: 2 },
  scheduledFor: now,
  expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
  cycleScheduledAt: { daily: now },
  cycleExpiresAt: { daily: new Date(now.getTime() + 60 * 60 * 1000) },
}

function dispatchDependencies(
  overrides: Partial<NotificationDispatchDependencies> = {},
): NotificationDispatchDependencies {
  return {
    getCronSecret: () => 'cron-secret',
    getSystemConfig: vi.fn().mockResolvedValue({ data: { delivery_enabled: true }, error: null }),
    listSubscriptions: vi
      .fn()
      .mockResolvedValueOnce({ data: [subscription], error: null })
      .mockResolvedValue({ data: [], error: null }),
    updateSubscription: vi.fn().mockResolvedValue({ error: null }),
    claimDelivery: vi.fn().mockResolvedValue({
      data: [{ delivery_id: 'delivery-1', claimed_attempt_count: 1 }],
      error: null,
    }),
    deleteSubscription: vi.fn().mockResolvedValue({ error: null }),
    updateDelivery: vi.fn().mockResolvedValue(undefined),
    sendWebPush: vi.fn().mockResolvedValue(new Response(null, { status: 201 })),
    isExpiredPushResponse: vi.fn((response) => response.status === 404 || response.status === 410),
    now: () => new Date(now),
    getScheduledNotifications: vi.fn().mockReturnValue([scheduledNotification]),
    reconcileCycleUpdates: vi.fn().mockReturnValue({}),
    ...overrides,
  }
}

function cronRequest(secret = 'cron-secret'): Request {
  return new Request('https://functions.test/notification-dispatch', {
    method: 'POST',
    headers: { 'x-cron-secret': secret },
  })
}

describe('notification subscription handler', () => {
  it('answers preflight requests and rejects unsupported methods', async () => {
    const deps = dependencies()
    const handler = createNotificationSubscriptionHandler(deps)

    const preflight = await handler(request(undefined, 'OPTIONS'))
    const unsupported = await handler(request(undefined, 'GET'))

    expect(preflight.status).toBe(200)
    expect(unsupported.status).toBe(405)
    expect(deps.requireUser).not.toHaveBeenCalled()
  })

  it('returns unauthorized without touching subscription storage', async () => {
    const deps = dependencies({
      requireUser: vi.fn().mockRejectedValue(new Error('AUTH_REQUIRED')),
    })

    const response = await createNotificationSubscriptionHandler(deps)(
      request({ action: 'delete' }),
    )

    expect(response.status).toBe(401)
    expect(deps.deleteUserSubscriptions).not.toHaveBeenCalled()
    expect(deps.removeEndpointForOtherUsers).not.toHaveBeenCalled()
    expect(deps.upsertSubscription).not.toHaveBeenCalled()
  })

  it('returns stable server errors for subscription storage failures', async () => {
    const storageFailure = new Error('sensitive database detail')
    const cases = [
      {
        deps: dependencies({
          deleteUserSubscriptions: vi.fn().mockResolvedValue({ error: storageFailure }),
        }),
        request: request({ action: 'delete' }),
      },
      {
        deps: dependencies({
          removeEndpointForOtherUsers: vi.fn().mockResolvedValue({ error: storageFailure }),
        }),
        request: request(upsertBody()),
      },
      {
        deps: dependencies({
          upsertSubscription: vi.fn().mockResolvedValue({ error: storageFailure }),
        }),
        request: request(upsertBody()),
      },
    ]

    for (const testCase of cases) {
      const response = await createNotificationSubscriptionHandler(testCase.deps)(testCase.request)

      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'INTERNAL_ERROR' })
    }
  })

  it('returns a stable client error for malformed JSON', async () => {
    const response = await createNotificationSubscriptionHandler(dependencies())(
      new Request('https://functions.test/notification-subscription', {
        method: 'POST',
        body: '{',
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'INVALID_JSON' })
  })

  it('deletes only the signed-in user subscriptions', async () => {
    const deps = dependencies()

    const response = await createNotificationSubscriptionHandler(deps)(
      request({ action: 'delete' }),
    )

    expect(response.status).toBe(200)
    expect(deps.deleteUserSubscriptions).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(deps.removeEndpointForOtherUsers).not.toHaveBeenCalled()
    expect(deps.upsertSubscription).not.toHaveBeenCalled()
  })

  it('rejects invalid subscription data before writing', async () => {
    const deps = dependencies()

    const response = await createNotificationSubscriptionHandler(deps)(
      request({ ...upsertBody(), subscription: { endpoint: 'http://not-secure.example' } }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'INVALID_SUBSCRIPTION' })
    expect(deps.removeEndpointForOtherUsers).not.toHaveBeenCalled()
    expect(deps.upsertSubscription).not.toHaveBeenCalled()
  })

  it.each(['3', true, null])('rejects non-number lead hours: %p', async (leadHours) => {
    const deps = dependencies()
    const body = upsertBody()
    const response = await createNotificationSubscriptionHandler(deps)(
      request({ ...body, preferences: { ...body.preferences, leadHours } }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'INVALID_PREFERENCES' })
    expect(deps.removeEndpointForOtherUsers).not.toHaveBeenCalled()
    expect(deps.upsertSubscription).not.toHaveBeenCalled()
  })

  it.each([
    ['visibleTotal', '8'],
    ['visibleTotal', true],
    ['visibleTotal', null],
    ['incomplete', '1'],
    ['incomplete', false],
    ['incomplete', null],
    ['cycleStartedAt', 123],
    ['cycleStartedAt', false],
    ['cycleStartedAt', null],
  ] as const)('rejects invalid stats field %s: %p', async (field, value) => {
    const deps = dependencies()
    const body = upsertBody()
    const response = await createNotificationSubscriptionHandler(deps)(
      request({
        ...body,
        stats: {
          ...body.stats,
          daily: { ...body.stats.daily, [field]: value },
        },
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'INVALID_STATS' })
    expect(deps.removeEndpointForOtherUsers).not.toHaveBeenCalled()
    expect(deps.upsertSubscription).not.toHaveBeenCalled()
  })

  it('removes an endpoint owned by another user and stores a complete subscription row', async () => {
    const deps = dependencies()

    const response = await createNotificationSubscriptionHandler(deps)(request(upsertBody()))

    expect(response.status).toBe(200)
    expect(deps.removeEndpointForOtherUsers).toHaveBeenCalledExactlyOnceWith(
      'https://push.example/device-1',
      'user-1',
    )
    expect(deps.upsertSubscription).toHaveBeenCalledExactlyOnceWith({
      user_id: 'user-1',
      endpoint: 'https://push.example/device-1',
      p256dh: 'public-key',
      auth_key: 'auth-key',
      server_region: 'asia',
      locale: 'en-US',
      before_reset_revision: '11111111-1111-4111-8111-111111111111',
      reset_revision: '22222222-2222-4222-8222-222222222222',
      before_reset_enabled: true,
      reset_enabled: false,
      lead_hours: 3,
      daily_visible_total: 8,
      daily_incomplete: 1,
      daily_cycle_started_at: '2026-08-08T21:00:00.000Z',
      weekly_visible_total: 6,
      weekly_incomplete: 2,
      weekly_cycle_started_at: '2026-08-02T21:00:00.000Z',
      monthly_visible_total: 3,
      monthly_incomplete: 0,
      monthly_cycle_started_at: '2026-07-31T21:00:00.000Z',
    })
  })
})

describe('notification test handler', () => {
  it('returns unauthorized without claiming a cooldown', async () => {
    const deps = testDependencies({
      requireUser: vi.fn().mockRejectedValue(new Error('AUTH_REQUIRED')),
    })

    const response = await createNotificationTestHandler(deps)(request({}))

    expect(response.status).toBe(401)
    expect(deps.claimCooldown).not.toHaveBeenCalled()
    expect(deps.sendWebPush).not.toHaveBeenCalled()
  })

  it('returns cooldown without creating a delivery or sending a push', async () => {
    const deps = testDependencies({
      claimCooldown: vi.fn().mockResolvedValue({ data: false, error: null }),
    })

    const response = await createNotificationTestHandler(deps)(request({}))

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: 'TEST_COOLDOWN' })
    expect(deps.findSubscription).not.toHaveBeenCalled()
    expect(deps.createDelivery).not.toHaveBeenCalled()
    expect(deps.sendWebPush).not.toHaveBeenCalled()
  })

  it('returns a server error when the subscription query has no data', async () => {
    const deps = testDependencies({
      findSubscription: vi.fn().mockResolvedValue({ data: null, error: null }),
    })

    const response = await createNotificationTestHandler(deps)(request({}))

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'SUBSCRIPTION_NOT_FOUND' })
    expect(deps.createDelivery).not.toHaveBeenCalled()
    expect(deps.sendWebPush).not.toHaveBeenCalled()
  })

  it('sends successfully without waiting in real time', async () => {
    const deps = testDependencies()

    const response = await createNotificationTestHandler(deps)(request({}))

    expect(response.status).toBe(200)
    expect(deps.delay).toHaveBeenCalledExactlyOnceWith(NOTIFICATION_TEST_DELAY_MS)
    expect(deps.sendWebPush).toHaveBeenCalledOnce()
    expect(deps.updateDelivery).toHaveBeenCalledExactlyOnceWith('delivery-1', 'success', null)
  })

  it('deletes expired subscriptions and records permanent failure', async () => {
    const deps = testDependencies({
      sendWebPush: vi.fn().mockResolvedValue(new Response(null, { status: 410 })),
    })

    const response = await createNotificationTestHandler(deps)(request({}))

    expect(response.status).toBe(410)
    expect(deps.updateDelivery).toHaveBeenCalledExactlyOnceWith(
      'delivery-1',
      'permanent-failure',
      'PUSH_410',
    )
    expect(deps.deleteSubscription).toHaveBeenCalledExactlyOnceWith('subscription-1')
  })

  it('records ordinary push failures and returns a gateway error', async () => {
    const deps = testDependencies({
      sendWebPush: vi.fn().mockResolvedValue(new Response(null, { status: 503 })),
    })

    const response = await createNotificationTestHandler(deps)(request({}))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: 'PUSH_503' })
    expect(deps.updateDelivery).toHaveBeenCalledExactlyOnceWith(
      'delivery-1',
      'permanent-failure',
      'PUSH_503',
    )
    expect(deps.deleteSubscription).not.toHaveBeenCalled()
  })
})

describe('notification dispatch handler', () => {
  it('rejects absent and incorrect secrets before accessing storage', async () => {
    const absentSecret = dispatchDependencies({ getCronSecret: () => undefined })
    const wrongSecret = dispatchDependencies()

    const absentResponse = await createNotificationDispatchHandler(absentSecret)(cronRequest())
    const wrongResponse = await createNotificationDispatchHandler(wrongSecret)(
      cronRequest('wrong-secret'),
    )

    expect(absentResponse.status).toBe(401)
    expect(wrongResponse.status).toBe(401)
    for (const deps of [absentSecret, wrongSecret]) {
      expect(deps.getSystemConfig).not.toHaveBeenCalled()
      expect(deps.listSubscriptions).not.toHaveBeenCalled()
      expect(deps.claimDelivery).not.toHaveBeenCalled()
      expect(deps.sendWebPush).not.toHaveBeenCalled()
    }
  })

  it('reconciles subscription state while delivery is disabled without claiming or pushing', async () => {
    const deps = dispatchDependencies({
      getSystemConfig: vi
        .fn()
        .mockResolvedValue({ data: { delivery_enabled: false }, error: null }),
      reconcileCycleUpdates: vi.fn().mockReturnValue({ daily_incomplete: 8 }),
    })

    const response = await createNotificationDispatchHandler(deps)(cronRequest())

    expect(response.status).toBe(200)
    expect(deps.updateSubscription).toHaveBeenCalledExactlyOnceWith('subscription-1', {
      daily_incomplete: 8,
    })
    expect(deps.claimDelivery).not.toHaveBeenCalled()
    expect(deps.sendWebPush).not.toHaveBeenCalled()
  })

  it('treats a null subscription page as empty', async () => {
    const deps = dispatchDependencies({
      listSubscriptions: vi.fn().mockResolvedValue({ data: null, error: null }),
    })

    const response = await createNotificationDispatchHandler(deps)(cronRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, processed: 0, sent: 0 })
  })

  it('continues after a short page when another page still has subscriptions', async () => {
    const secondSubscription = { ...subscription, id: 'subscription-2' }
    const listSubscriptions = vi
      .fn()
      .mockResolvedValueOnce({ data: [subscription], error: null })
      .mockResolvedValueOnce({ data: [secondSubscription], error: null })
      .mockResolvedValueOnce({ data: [], error: null })
    const deps = dispatchDependencies({
      listSubscriptions,
      getScheduledNotifications: vi.fn().mockReturnValue([]),
    })

    const response = await createNotificationDispatchHandler(deps)(cronRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, processed: 2, sent: 0 })
    expect(listSubscriptions).toHaveBeenNthCalledWith(1, '00000000-0000-0000-0000-000000000000')
    expect(listSubscriptions).toHaveBeenNthCalledWith(2, 'subscription-1')
    expect(listSubscriptions).toHaveBeenNthCalledWith(3, 'subscription-2')
  })

  it('does not send when no delivery claim is granted', async () => {
    const deps = dispatchDependencies({
      claimDelivery: vi.fn().mockResolvedValue({ data: [], error: null }),
    })

    const response = await createNotificationDispatchHandler(deps)(cronRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, processed: 1, sent: 0 })
    expect(deps.sendWebPush).not.toHaveBeenCalled()
    expect(deps.updateDelivery).not.toHaveBeenCalled()
  })

  it('sends a claimed notification and marks its delivery successful', async () => {
    const deps = dispatchDependencies()

    const response = await createNotificationDispatchHandler(deps)(cronRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, processed: 1, sent: 1 })
    expect(deps.sendWebPush).toHaveBeenCalledOnce()
    expect(deps.updateDelivery).toHaveBeenCalledExactlyOnceWith('delivery-1', 'success', null)
  })

  it('deletes expired subscriptions and marks the delivery permanently failed', async () => {
    const deps = dispatchDependencies({
      sendWebPush: vi.fn().mockResolvedValue(new Response(null, { status: 410 })),
    })

    const response = await createNotificationDispatchHandler(deps)(cronRequest())

    expect(response.status).toBe(200)
    expect(deps.deleteSubscription).toHaveBeenCalledExactlyOnceWith('subscription-1')
    expect(deps.updateDelivery).toHaveBeenCalledExactlyOnceWith(
      'delivery-1',
      'permanent-failure',
      'PUSH_410',
    )
  })

  it.each([
    { attemptCount: 2, status: 'retry' },
    { attemptCount: 3, status: 'permanent-failure' },
  ] as const)(
    'uses $status for push failure at attempt $attemptCount',
    async ({ attemptCount, status }) => {
      const deps = dispatchDependencies({
        claimDelivery: vi.fn().mockResolvedValue({
          data: [{ delivery_id: 'delivery-1', claimed_attempt_count: attemptCount }],
          error: null,
        }),
        sendWebPush: vi.fn().mockResolvedValue(new Response(null, { status: 503 })),
      })

      const response = await createNotificationDispatchHandler(deps)(cronRequest())

      expect(response.status).toBe(200)
      expect(deps.updateDelivery).toHaveBeenCalledExactlyOnceWith('delivery-1', status, 'PUSH_503')
    },
  )
})
