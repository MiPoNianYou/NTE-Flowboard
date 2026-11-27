import { adminClient, requireUser } from '../_shared/supabase.ts'
import { createNotificationSubscriptionHandler } from './handler.ts'

const handler = createNotificationSubscriptionHandler({
  requireUser,
  deleteUserSubscriptions: async (userId) =>
    await adminClient.from('notification_subscriptions').delete().eq('user_id', userId),
  removeEndpointForOtherUsers: async (endpoint, userId) =>
    await adminClient
      .from('notification_subscriptions')
      .delete()
      .eq('endpoint', endpoint)
      .neq('user_id', userId),
  upsertSubscription: async (row) =>
    await adminClient.from('notification_subscriptions').upsert(row, { onConflict: 'user_id' }),
  now: () => new Date(),
})

Deno.serve(handler)
