import { adminClient } from '../_shared/supabase.ts'
import { getScheduledNotifications, reconcileCycleUpdates } from '../_shared/schedule.ts'
import { isExpiredPushResponse, sendWebPush } from '../_shared/webPush.ts'
import { updateNotificationDelivery } from '../_shared/deliveries.ts'
import { createNotificationDispatchHandler } from './handler.ts'

const handler = createNotificationDispatchHandler({
  getCronSecret: () => Deno.env.get('CRON_SECRET'),
  getSystemConfig: async () =>
    await adminClient
      .from('notification_system_config')
      .select('delivery_enabled')
      .eq('id', true)
      .single(),
  listSubscriptions: async (afterId) =>
    await adminClient
      .from('notification_subscriptions')
      .select('*')
      .order('id')
      .gt('id', afterId)
      .limit(500),
  updateSubscription: async (id, updates) =>
    await adminClient.from('notification_subscriptions').update(updates).eq('id', id),
  claimDelivery: async ({
    subscriptionId,
    deliveryKey,
    notificationType,
    scheduledFor,
    expiresAt,
  }) => {
    const { data, error } = await adminClient.rpc('claim_notification_delivery', {
      p_subscription_id: subscriptionId,
      p_delivery_key: deliveryKey,
      p_notification_type: notificationType,
      p_scheduled_for: scheduledFor,
      p_expires_at: expiresAt,
    })
    return { data, error }
  },
  deleteSubscription: async (id) =>
    await adminClient.from('notification_subscriptions').delete().eq('id', id),
  updateDelivery: updateNotificationDelivery,
  sendWebPush,
  isExpiredPushResponse,
  now: () => new Date(),
  getScheduledNotifications,
  reconcileCycleUpdates,
})

Deno.serve(handler)
