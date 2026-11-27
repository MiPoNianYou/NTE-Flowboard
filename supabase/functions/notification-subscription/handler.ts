import { jsonResponse, optionsResponse } from '../_shared/http.ts'
import { NOTIFICATION_CYCLES } from '../_shared/cycles.ts'
import { getResetSchedule } from '../../../src/shared/time/resetCalendar.ts'
import type { Locale, NotificationStats, Region } from '../_shared/types.ts'

const LEAD_HOURS = [1, 3, 6, 12] as const

interface NotificationOperationResult {
  error: unknown | null
}

export interface NotificationSubscriptionDependencies {
  requireUser(request: Request): Promise<{ id: string }>
  deleteUserSubscriptions(userId: string): Promise<NotificationOperationResult>
  removeEndpointForOtherUsers(
    endpoint: string,
    userId: string,
  ): Promise<NotificationOperationResult>
  upsertSubscription(row: Record<string, unknown>): Promise<NotificationOperationResult>
  now(): Date
}

export function createNotificationSubscriptionHandler(
  dependencies: NotificationSubscriptionDependencies,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method === 'OPTIONS') return optionsResponse()
    if (request.method !== 'POST') return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405)

    let user: { id: string }
    try {
      user = await dependencies.requireUser(request)
    } catch (error) {
      if (error instanceof Error && error.message === 'AUTH_REQUIRED') {
        return jsonResponse({ error: 'AUTH_REQUIRED' }, 401)
      }
      return jsonResponse({ error: 'INTERNAL_ERROR' }, 500)
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ error: 'INVALID_JSON' }, 400)
    }
    if (!isRecord(body)) return jsonResponse({ error: 'INVALID_ACTION' }, 400)

    if (body.action === 'delete') {
      try {
        const { error } = await dependencies.deleteUserSubscriptions(user.id)
        if (error) return jsonResponse({ error: 'INTERNAL_ERROR' }, 500)
        return jsonResponse({ ok: true })
      } catch {
        return jsonResponse({ error: 'INTERNAL_ERROR' }, 500)
      }
    }
    if (body.action !== 'upsert') return jsonResponse({ error: 'INVALID_ACTION' }, 400)

    let endpoint: string
    let row: Record<string, unknown>
    try {
      const subscription = parseSubscription(body.subscription)
      endpoint = subscription.endpoint
      const region = parseRegion(body.serverRegion)
      const locale = parseLocale(body.locale)
      const preferences = parsePreferences(body.preferences)
      const revisions = parseRevisions(body.revisions)
      const stats = normalizeStats(body.stats, region, dependencies.now())

      row = {
        user_id: user.id,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth_key: subscription.keys.auth,
        server_region: region,
        locale,
        before_reset_revision: revisions.beforeReset,
        reset_revision: revisions.reset,
        before_reset_enabled: preferences.beforeResetEnabled,
        reset_enabled: preferences.resetEnabled,
        lead_hours: preferences.leadHours,
      }
      for (const cycle of NOTIFICATION_CYCLES) {
        row[`${cycle}_visible_total`] = stats[cycle].visibleTotal
        row[`${cycle}_incomplete`] = stats[cycle].incomplete
        row[`${cycle}_cycle_started_at`] = stats[cycle].cycleStartedAt
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('INVALID_')) {
        return jsonResponse({ error: error.message }, 400)
      }
      return jsonResponse({ error: 'INTERNAL_ERROR' }, 500)
    }

    try {
      const { error: endpointConflictError } = await dependencies.removeEndpointForOtherUsers(
        endpoint,
        user.id,
      )
      if (endpointConflictError) return jsonResponse({ error: 'INTERNAL_ERROR' }, 500)
      const { error } = await dependencies.upsertSubscription(row)
      if (error) return jsonResponse({ error: 'INTERNAL_ERROR' }, 500)
      return jsonResponse({ ok: true })
    } catch {
      return jsonResponse({ error: 'INTERNAL_ERROR' }, 500)
    }
  }
}

function parseSubscription(value: unknown) {
  const subscription = value as Record<string, unknown>
  const keys = subscription?.keys as Record<string, unknown>
  if (
    typeof subscription?.endpoint !== 'string' ||
    !subscription.endpoint.startsWith('https://') ||
    typeof keys?.p256dh !== 'string' ||
    typeof keys.auth !== 'string'
  ) {
    throw new Error('INVALID_SUBSCRIPTION')
  }
  return {
    endpoint: subscription.endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
  }
}

function parseRegion(value: unknown): Region {
  if (value === 'asia' || value === 'america' || value === 'europe') return value
  throw new Error('INVALID_REGION')
}

function parseLocale(value: unknown): Locale {
  if (value === 'zh-CN' || value === 'en-US') return value
  throw new Error('INVALID_LOCALE')
}

function parsePreferences(value: unknown) {
  if (!isRecord(value)) throw new Error('INVALID_PREFERENCES')
  const preferences = value
  if (
    typeof preferences.beforeResetEnabled !== 'boolean' ||
    typeof preferences.resetEnabled !== 'boolean' ||
    !isLeadHours(preferences.leadHours)
  ) {
    throw new Error('INVALID_PREFERENCES')
  }
  return {
    beforeResetEnabled: preferences.beforeResetEnabled,
    resetEnabled: preferences.resetEnabled,
    leadHours: preferences.leadHours,
  }
}

function parseRevisions(value: unknown) {
  const revisions = value as Record<string, unknown>
  if (!isUuid(revisions?.beforeReset) || !isUuid(revisions?.reset)) {
    throw new Error('INVALID_REVISIONS')
  }
  return { beforeReset: revisions.beforeReset, reset: revisions.reset }
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
}

function normalizeStats(value: unknown, region: Region, now: Date): NotificationStats {
  if (!isRecord(value)) throw new Error('INVALID_STATS')
  return Object.fromEntries(
    NOTIFICATION_CYCLES.map((cycle) => {
      const cycleStats = value[cycle]
      if (!isRecord(cycleStats) || typeof cycleStats.cycleStartedAt !== 'string') {
        throw new Error('INVALID_STATS')
      }
      const visibleTotal = parseCount(cycleStats.visibleTotal)
      const incomplete = Math.min(visibleTotal, parseCount(cycleStats.incomplete))
      const expectedCycle = getResetSchedule(cycle, region, now).previousResetAt.toISOString()
      return [
        cycle,
        {
          visibleTotal,
          incomplete: cycleStats.cycleStartedAt === expectedCycle ? incomplete : visibleTotal,
          cycleStartedAt: expectedCycle,
        },
      ]
    }),
  ) as NotificationStats
}

function parseCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new Error('INVALID_STATS')
  }
  return value
}

function isLeadHours(value: unknown): value is (typeof LEAD_HOURS)[number] {
  return typeof value === 'number' && LEAD_HOURS.includes(value as (typeof LEAD_HOURS)[number])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
