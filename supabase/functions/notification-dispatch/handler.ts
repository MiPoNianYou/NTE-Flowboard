import { jsonResponse, optionsResponse } from '../_shared/http.ts'
import {
  getNotificationDeliveryKey,
  getScheduledNotifications as defaultGetScheduledNotifications,
  reconcileCycleUpdates as defaultReconcileCycleUpdates,
  type ScheduledNotification,
} from '../_shared/schedule.ts'
import { buildScheduledPayload } from '../_shared/messages.ts'
import type { SubscriptionRow } from '../_shared/types.ts'

const CONCURRENCY = 20
const MAX_DELIVERY_ATTEMPTS = 3

interface OperationResult<T> {
  data: T | null
  error: unknown | null
}

interface DeliveryClaim {
  delivery_id: string
  claimed_attempt_count: number
}

export interface NotificationDispatchDependencies {
  getCronSecret(): string | undefined
  getSystemConfig(): Promise<OperationResult<{ delivery_enabled: boolean }>>
  listSubscriptions(afterId: string): Promise<OperationResult<SubscriptionRow[]>>
  updateSubscription(
    id: string,
    updates: Record<string, number | string>,
  ): Promise<{ error: unknown | null }>
  claimDelivery(input: {
    subscriptionId: string
    deliveryKey: string
    notificationType: ScheduledNotification['type']
    scheduledFor: string
    expiresAt: string
  }): Promise<OperationResult<DeliveryClaim[] | null>>
  deleteSubscription(id: string): Promise<{ error: unknown | null }>
  updateDelivery(
    id: string,
    status: 'success' | 'retry' | 'permanent-failure',
    errorCode: string | null,
  ): Promise<void>
  sendWebPush(
    subscription: SubscriptionRow,
    payload: ReturnType<typeof buildScheduledPayload>,
    ttlSeconds: number,
  ): Promise<Response>
  isExpiredPushResponse(response: Response): boolean
  now(): Date
  getScheduledNotifications: typeof defaultGetScheduledNotifications
  reconcileCycleUpdates: typeof defaultReconcileCycleUpdates
}

export function createNotificationDispatchHandler(
  dependencies: NotificationDispatchDependencies,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method === 'OPTIONS') return optionsResponse()
    if (request.method !== 'POST') return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405)

    const expectedSecret = dependencies.getCronSecret()
    if (!expectedSecret || request.headers.get('x-cron-secret') !== expectedSecret) {
      return jsonResponse({ error: 'AUTH_REQUIRED' }, 401)
    }

    try {
      const now = dependencies.now()
      const { data: systemConfig, error: configError } = await dependencies.getSystemConfig()
      if (configError || !systemConfig) throw configError ?? new Error('SYSTEM_CONFIG_UNAVAILABLE')

      let processed = 0
      let sent = 0
      let afterId = '00000000-0000-0000-0000-000000000000'
      for (;;) {
        const { data, error } = await dependencies.listSubscriptions(afterId)
        if (error) throw error
        const subscriptions = data ?? []
        if (subscriptions.length === 0) break
        afterId = subscriptions[subscriptions.length - 1]!.id

        for (let index = 0; index < subscriptions.length; index += CONCURRENCY) {
          const batch = subscriptions.slice(index, index + CONCURRENCY)
          const results = await Promise.all(
            batch.map((subscription) =>
              processSubscription(subscription, now, systemConfig.delivery_enabled, dependencies),
            ),
          )
          sent += results.reduce((total, count) => total + count, 0)
          processed += batch.length
        }
      }
      return jsonResponse({ ok: true, processed, sent })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'UNKNOWN_ERROR'
      return jsonResponse({ error: message }, 500)
    }
  }
}

async function processSubscription(
  subscription: SubscriptionRow,
  now: Date,
  deliveryEnabled: boolean,
  dependencies: NotificationDispatchDependencies,
): Promise<number> {
  const cycleUpdates = dependencies.reconcileCycleUpdates(subscription, now)
  if (Object.keys(cycleUpdates).length > 0) {
    const { error } = await dependencies.updateSubscription(subscription.id, cycleUpdates)
    if (error) throw error
  }
  if (!deliveryEnabled) return 0

  let sent = 0
  for (const notification of dependencies.getScheduledNotifications(subscription, now)) {
    sent += await deliver(subscription, notification, now, dependencies)
  }
  return sent
}

async function deliver(
  subscription: SubscriptionRow,
  notification: ScheduledNotification,
  now: Date,
  dependencies: NotificationDispatchDependencies,
): Promise<number> {
  const claims: Array<{
    deliveryId: string
    attemptCount: number
    cycle: (typeof notification.cycles)[number]
  }> = []

  for (const cycle of notification.cycles) {
    const scheduledFor = notification.cycleScheduledAt[cycle] ?? notification.scheduledFor
    const expiresAt = notification.cycleExpiresAt[cycle] ?? notification.expiresAt
    const { data, error } = await dependencies.claimDelivery({
      subscriptionId: subscription.id,
      deliveryKey: getNotificationDeliveryKey(notification, cycle),
      notificationType: notification.type,
      scheduledFor: scheduledFor.toISOString(),
      expiresAt: expiresAt.toISOString(),
    })
    if (error) throw error
    const claim = data?.[0]
    if (claim) {
      claims.push({
        deliveryId: claim.delivery_id,
        attemptCount: claim.claimed_attempt_count,
        cycle,
      })
    }
  }

  if (claims.length === 0) return 0

  const claimedNotification = { ...notification, cycles: claims.map(({ cycle }) => cycle) }
  try {
    const ttlSeconds = Math.max(
      1,
      Math.max(
        ...claims.map(({ cycle }) => {
          const expiresAt = notification.cycleExpiresAt[cycle] ?? notification.expiresAt
          return (expiresAt.getTime() - now.getTime()) / 1000
        }),
      ),
    )
    const payload = buildScheduledPayload(claimedNotification, subscription.locale, subscription)
    const response = await dependencies.sendWebPush(subscription, payload, ttlSeconds)
    if (dependencies.isExpiredPushResponse(response)) {
      await Promise.all(
        claims.map(({ deliveryId }) =>
          dependencies.updateDelivery(deliveryId, 'permanent-failure', `PUSH_${response.status}`),
        ),
      )
      await dependencies.deleteSubscription(subscription.id)
      return 0
    }
    if (!response.ok) {
      await Promise.all(
        claims.map(({ deliveryId, attemptCount }) =>
          dependencies.updateDelivery(
            deliveryId,
            attemptCount >= MAX_DELIVERY_ATTEMPTS ? 'permanent-failure' : 'retry',
            `PUSH_${response.status}`,
          ),
        ),
      )
      return 0
    }
    await Promise.all(
      claims.map(({ deliveryId }) => dependencies.updateDelivery(deliveryId, 'success', null)),
    )
    return 1
  } catch (error) {
    await Promise.all(
      claims.map(({ deliveryId, attemptCount }) =>
        dependencies.updateDelivery(
          deliveryId,
          attemptCount >= MAX_DELIVERY_ATTEMPTS ? 'permanent-failure' : 'retry',
          error instanceof Error ? error.name : 'PUSH_ERROR',
        ),
      ),
    )
    return 0
  }
}
