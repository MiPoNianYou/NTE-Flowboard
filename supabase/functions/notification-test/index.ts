import { adminClient, requireUser } from '../_shared/supabase.ts'
import { isExpiredPushResponse, sendWebPush } from '../_shared/webPush.ts'
import { updateNotificationDelivery } from '../_shared/deliveries.ts'
import { createNotificationTestHandler } from './handler.ts'

const handler = createNotificationTestHandler({
  requireUser,
  claimCooldown: async (userId) =>
    await adminClient.rpc('claim_notification_test', { p_user_id: userId }),
  findSubscription: async (userId) => {
    const { data, error } = await adminClient
      .from('notification_subscriptions')
      .select('*')
      .eq('user_id', userId)
      .single()
    return { data, error }
  },
  createDelivery: async ({ subscriptionId, deliveryKey, scheduledFor, expiresAt }) => {
    const { data, error } = await adminClient
      .from('notification_deliveries')
      .insert({
        subscription_id: subscriptionId,
        delivery_key: deliveryKey,
        notification_type: 'test',
        scheduled_for: scheduledFor,
        expires_at: expiresAt,
        status: 'sending',
      })
      .select('id')
      .single()
    return { data, error }
  },
  deleteSubscription: async (subscriptionId) =>
    await adminClient.from('notification_subscriptions').delete().eq('id', subscriptionId),
  updateDelivery: updateNotificationDelivery,
  sendWebPush,
  isExpiredPushResponse,
  now: () => new Date(),
  delay: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
})

Deno.serve(handler)
