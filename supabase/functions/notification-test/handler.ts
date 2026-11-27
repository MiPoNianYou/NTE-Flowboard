import { jsonResponse, optionsResponse } from '../_shared/http.ts'
import { buildTestPayload } from '../_shared/messages.ts'
import type { PushPayload, SubscriptionRow } from '../_shared/types.ts'
import { NOTIFICATION_TEST_DELAY_MS } from '../../../src/shared/notifications/notificationTestTiming.ts'

interface HandlerResult<T = unknown> {
  data: T | null
  error: unknown | null
}

export interface NotificationTestDependencies {
  requireUser(request: Request): Promise<{ id: string }>
  claimCooldown(userId: string): Promise<HandlerResult<boolean>>
  findSubscription(userId: string): Promise<HandlerResult<SubscriptionRow>>
  createDelivery(input: {
    subscriptionId: string
    deliveryKey: string
    scheduledFor: string
    expiresAt: string
  }): Promise<HandlerResult<{ id: string }>>
  deleteSubscription(subscriptionId: string): Promise<{ error: unknown | null }>
  updateDelivery(
    deliveryId: string,
    status: 'success' | 'permanent-failure',
    errorCode: string | null,
  ): Promise<void>
  sendWebPush(
    subscription: SubscriptionRow,
    payload: PushPayload,
    ttlSeconds: number,
  ): Promise<Response>
  isExpiredPushResponse(response: Response): boolean
  now(): Date
  delay(milliseconds: number): Promise<void>
}

export function createNotificationTestHandler(
  dependencies: NotificationTestDependencies,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method === 'OPTIONS') return optionsResponse()
    if (request.method !== 'POST') return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405)

    try {
      const user = await dependencies.requireUser(request)
      const { data: claimed, error: claimError } = await dependencies.claimCooldown(user.id)
      if (claimError) throw claimError
      if (!claimed) return jsonResponse({ error: 'TEST_COOLDOWN' }, 429)

      const { data: subscription, error } = await dependencies.findSubscription(user.id)
      if (error) throw error
      if (!subscription) throw new Error('SUBSCRIPTION_NOT_FOUND')
      const scheduledFor = dependencies.now()
      const expiresAt = new Date(scheduledFor.getTime() + 60_000)
      const { data: delivery, error: deliveryError } = await dependencies.createDelivery({
        subscriptionId: subscription.id,
        deliveryKey: `test:${scheduledFor.toISOString()}`,
        scheduledFor: scheduledFor.toISOString(),
        expiresAt: expiresAt.toISOString(),
      })
      if (deliveryError) throw deliveryError
      if (!delivery) throw new Error('DELIVERY_NOT_CREATED')

      await dependencies.delay(NOTIFICATION_TEST_DELAY_MS)
      const response = await dependencies.sendWebPush(
        subscription,
        buildTestPayload(subscription.locale, expiresAt, subscription),
        60,
      )
      if (dependencies.isExpiredPushResponse(response)) {
        await dependencies.updateDelivery(
          delivery.id,
          'permanent-failure',
          `PUSH_${response.status}`,
        )
        await dependencies.deleteSubscription(subscription.id)
        return jsonResponse({ error: 'SUBSCRIPTION_EXPIRED' }, 410)
      }
      if (!response.ok) {
        await dependencies.updateDelivery(
          delivery.id,
          'permanent-failure',
          `PUSH_${response.status}`,
        )
        return jsonResponse({ error: `PUSH_${response.status}` }, 502)
      }
      await dependencies.updateDelivery(delivery.id, 'success', null)
      return jsonResponse({ ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'UNKNOWN_ERROR'
      return jsonResponse({ error: message }, message === 'AUTH_REQUIRED' ? 401 : 500)
    }
  }
}
