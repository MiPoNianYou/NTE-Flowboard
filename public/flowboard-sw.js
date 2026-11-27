const NOTIFICATION_DB_NAME = 'flowboard-notifications'
const NOTIFICATION_DB_VERSION = 1
const NOTIFICATION_STATE_STORE = 'state'
const NOTIFICATION_STATE_KEY = 'current'
const BACKGROUND_DB_NAME = 'flowboard-background-v2'
const BACKGROUND_DB_VERSION = 1
const BACKGROUND_STATE_STORE = 'sync'
const BACKGROUND_STATE_KEY = 'current'
const BACKGROUND_APPLIED_KEY_PREFIX = 'applied'
const BACKGROUND_BACKLOG_KEY_PREFIX = 'backlog'
const BACKGROUND_PARKED_LEGACY_KEY = 'legacy-recovery'
const CLOUD_SYNC_TAG = 'flowboard-cloud-sync'
const CLOUD_SYNC_REQUEST_TIMEOUT = 30_000
const NOTIFICATION_TYPES = ['before-reset', 'reset', 'test']
const NOTIFICATION_LOCALES = ['zh-CN', 'en-US']
const NOTIFICATION_CYCLES = ['daily', 'weekly', 'monthly']

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'notification-state') return
  event.waitUntil(saveNotificationState(event.data.state))
})

self.addEventListener('push', (event) => {
  if (!event.data) return

  event.waitUntil(
    Promise.resolve(event.data.json()).then(async (payload) => {
      if (!isValidPayload(payload)) return

      const state = await loadNotificationState()
      if (!shouldShow(payload, state)) return

      const cycles = getVisibleCycles(payload)
      if (payload.notificationType !== 'test' && cycles.length === 0) return

      await self.registration.showNotification(payload.title, {
        body: buildBody(payload, cycles),
        tag: payload.tag,
        renotify: payload.notificationType === 'test',
        data: { url: self.registration.scope },
      })
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const existing = windows.find((client) => client.url.startsWith(self.registration.scope))
      if (existing) return existing.focus()
      return clients.openWindow(self.registration.scope)
    }),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(wakeBackgroundSync().catch(() => undefined))
})

self.addEventListener('sync', (event) => {
  if (event.tag === CLOUD_SYNC_TAG) event.waitUntil(runBackgroundSync())
})

async function wakeBackgroundSync() {
  const sync = self.registration.sync
  if (!sync || !(await findBackgroundChange())) return

  try {
    await sync.register(CLOUD_SYNC_TAG)
  } catch (error) {
    if (error?.name === 'InvalidAccessError') await runBackgroundSync()
  }
}

function runBackgroundSync() {
  const locks = globalThis.navigator?.locks
  return locks ? locks.request(CLOUD_SYNC_TAG, processBackgroundSync) : processBackgroundSync()
}

async function processBackgroundSync() {
  const pending = await findBackgroundChange({ claim: true })
  if (!pending) return

  const signal = globalThis.AbortSignal?.timeout?.(CLOUD_SYNC_REQUEST_TIMEOUT)
  let result
  try {
    result = await requestConditionalSync(pending, signal)
  } catch (error) {
    if (signal?.aborted || error?.retryable) {
      await saveBackgroundResult(pending, null)
      throw error
    }
    await saveBackgroundResult(pending, { status: 'error', updatedAt: null })
    return
  }

  await saveBackgroundResult(pending, result)
}

async function requestConditionalSync(pending, signal) {
  let response
  try {
    response = await fetch(`${pending.supabaseUrl}/rest/v1/rpc/upsert_sync_if_unchanged`, {
      method: 'POST',
      signal,
      headers: {
        apikey: pending.publishableKey,
        Authorization: `Bearer ${pending.publishableKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        p_data: JSON.stringify(pending.data, null, 2),
        p_expected_updated_at: pending.expectedUpdatedAt,
      }),
    })
  } catch (cause) {
    const error = new Error('Background sync request failed', { cause })
    error.retryable = true
    throw error
  }

  if (!response.ok) {
    const error = new Error(`Background sync failed with ${response.status}`)
    error.retryable = response.status === 408 || response.status === 429 || response.status >= 500
    throw error
  }

  try {
    const body = await response.json()
    const row = Array.isArray(body) ? body[0] : body
    if (
      !isRecord(row) ||
      !['applied', 'conflict'].includes(row.outcome) ||
      !('updated_at' in row) ||
      (row.outcome === 'applied'
        ? !isValidSyncTimestamp(row.updated_at)
        : row.updated_at !== null && !isValidSyncTimestamp(row.updated_at))
    ) {
      throw new Error('Background sync returned an invalid response')
    }
    return { status: row.outcome, updatedAt: row.updated_at }
  } catch (cause) {
    const error = new Error('Background sync result is unknown', { cause })
    error.retryable = true
    throw error
  }
}

function isValidSyncTimestamp(value) {
  if (typeof value !== 'string') return false
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/.exec(
      value,
    )
  if (!match) return false

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offset] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const second = Number(secondText)
  const daysInMonth =
    month === 2
      ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
        ? 29
        : 28
      : [4, 6, 9, 11].includes(month)
        ? 30
        : 31

  if (
    year === 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false
  }

  if (offset !== 'Z') {
    const offsetDigits = offset.slice(1).replace(':', '')
    const offsetHours = Number(offsetDigits.slice(0, 2))
    const offsetMinutes = offsetDigits.length > 2 ? Number(offsetDigits.slice(2)) : 0
    if (offsetHours > 15 || offsetMinutes > 59) return false
  }

  return Number.isFinite(Date.parse(value))
}

async function saveBackgroundResult(completed, result) {
  const entry = result && {
    ...result,
    changeId: completed.id,
    supabaseUrl: completed.supabaseUrl,
    publishableKey: completed.publishableKey,
    operationVersion: completed.operationVersion,
  }
  const database = await openBackgroundDatabase()
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(BACKGROUND_STATE_STORE, 'readwrite')
    const store = transaction.objectStore(BACKGROUND_STATE_STORE)
    const key = [BACKGROUND_APPLIED_KEY_PREFIX, completed.id]
    const claimed = store.get(key)
    const backlogKey = backgroundBacklogKey(completed)
    const archived = store.get(backlogKey)
    const request = store.get(BACKGROUND_STATE_KEY)
    request.onsuccess = () => {
      if (claimed.result?.status === 'in-flight') {
        if (entry?.status === 'applied') store.put(entry, key)
        else if (!entry || claimed.result.previousAttempt) {
          store.put({ ...claimed.result, status: 'uncertain' }, key)
        } else store.delete(key)
      }
      if (entry) {
        const backlog = archived.result
        if (Array.isArray(backlog)) {
          const index = backlog.findIndex(
            (record) =>
              isArchivedForTarget(record, completed) &&
              record.pending.id === completed.id &&
              record.pending.operationVersion === completed.operationVersion,
          )
          if (index !== -1) {
            if (entry.status === 'applied') backlog.splice(index, 1)
            else {
              const pending = backlog[index].pending
              backlog[index] = {
                pending: entry.status === 'conflict' ? { ...pending, status: 'conflict' } : pending,
                lastResult: entry,
              }
            }
            if (backlog.length) store.put(backlog, backlogKey)
            else store.delete(backlogKey)
          }
        }
        const state = normalizeBackgroundState(request.result)
        const next = mergeBackgroundResult(state, completed, entry)
        if (next !== state) {
          if (next.lastResult !== state.lastResult) retainAppliedReceipt(store, state.lastResult)
          store.put(next, BACKGROUND_STATE_KEY)
        }
      }
    }
    request.onerror = () => reject(request.error)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
    database.close()
  })

  if (!result) return
  const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true })
  windows.forEach((client) =>
    client.postMessage({ type: 'flowboard-background-sync-result', result }),
  )
}

function backgroundBacklogKey(target) {
  return [BACKGROUND_BACKLOG_KEY_PREFIX, target.supabaseUrl, target.publishableKey]
}

function isArchivedForTarget(record, target) {
  const pending = record?.pending
  return (
    typeof pending?.id === 'string' &&
    Array.isArray(pending.operations) &&
    pending.supabaseUrl === target.supabaseUrl &&
    pending.publishableKey === target.publishableKey
  )
}

function retainAppliedReceipt(store, result) {
  if (
    result?.status !== 'applied' ||
    typeof result.changeId !== 'string' ||
    typeof result.supabaseUrl !== 'string' ||
    typeof result.publishableKey !== 'string' ||
    !isValidSyncTimestamp(result.updatedAt) ||
    !Number.isSafeInteger(result.operationVersion) ||
    result.operationVersion < 0
  ) {
    return
  }
  const key = [BACKGROUND_APPLIED_KEY_PREFIX, result.changeId]
  const existing = store.get(key)
  existing.onsuccess = () => {
    if (existing.result?.status !== 'applied') store.put(result, key)
  }
}

function mergeBackgroundResult(state, completed, result) {
  const current = state.pending
  if (!current) return state

  if (
    current.supabaseUrl !== result.supabaseUrl ||
    current.publishableKey !== result.publishableKey
  ) {
    return state
  }
  if (current.id !== result.changeId) {
    const canContinue =
      result.status === 'applied' &&
      current.status === 'pending' &&
      current.expectedUpdatedAt === completed.expectedUpdatedAt &&
      current.predecessors?.some(
        (entry) =>
          entry.changeId === completed.id &&
          entry.operationVersion === completed.operationVersion &&
          entry.canAdvance === true,
      )
    return canContinue
      ? { ...state, pending: { ...current, expectedUpdatedAt: result.updatedAt } }
      : state
  }
  if (
    current.status === 'conflict' &&
    Array.isArray(current.operations) &&
    current.operations.length === 0
  ) {
    return state
  }

  return {
    pending:
      result.status === 'applied'
        ? null
        : result.status === 'conflict'
          ? { ...current, status: 'conflict' }
          : current,
    lastResult: result,
  }
}

function normalizeBackgroundState(value) {
  if (!value || typeof value !== 'object') return { pending: null, lastResult: null }
  return {
    pending: value.pending ?? null,
    lastResult: value.lastResult ?? null,
  }
}

function openBackgroundDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BACKGROUND_DB_NAME, BACKGROUND_DB_VERSION)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(BACKGROUND_STATE_STORE)) {
        request.result.createObjectStore(BACKGROUND_STATE_STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function findBackgroundChange({ claim = false } = {}) {
  const database = await openBackgroundDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(
      BACKGROUND_STATE_STORE,
      claim ? 'readwrite' : 'readonly',
    )
    const store = transaction.objectStore(BACKGROUND_STATE_STORE)
    const parked = store.get(BACKGROUND_PARKED_LEGACY_KEY)
    const request = store.get(BACKGROUND_STATE_KEY)
    let matched = null
    request.onsuccess = () => {
      const { pending, lastResult } = normalizeBackgroundState(request.result)
      if (
        !pending ||
        pending.status === 'conflict' ||
        pending.legacy === true ||
        pending.manualRecovery === true
      ) {
        return
      }
      if (
        lastResult?.status === 'error' &&
        lastResult.changeId === pending.id &&
        lastResult.supabaseUrl === pending.supabaseUrl &&
        lastResult.publishableKey === pending.publishableKey
      ) {
        return
      }
      const needsForegroundReplay = (record) =>
        isArchivedForTarget(record, pending) && record.pending.operations?.length > 0
      if (needsForegroundReplay(parked.result)) return

      const archived = store.get(backgroundBacklogKey(pending))
      archived.onsuccess = () => {
        if (
          Array.isArray(archived.result) &&
          archived.result.some(needsForegroundReplay)
        ) {
          return
        }
        if (claim && Array.isArray(pending.operations) && pending.operations.length > 0) {
          const key = [BACKGROUND_APPLIED_KEY_PREFIX, pending.id]
          const previous = store.get(key)
          previous.onsuccess = () => {
            const previousAttempt =
              previous.result?.status === 'uncertain' || previous.result?.status === 'in-flight'
            store.put(
              {
                status: 'in-flight',
                changeId: pending.id,
                supabaseUrl: pending.supabaseUrl,
                publishableKey: pending.publishableKey,
                pending: previousAttempt ? (previous.result.pending ?? pending) : pending,
                previousAttempt,
              },
              key,
            )
          }
        }
        matched = pending
      }
    }
    request.onerror = () => reject(request.error)
    transaction.oncomplete = () => resolve(matched)
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
    database.close()
  })
}

function isValidPayload(payload) {
  return Boolean(
    isRecord(payload) &&
    typeof payload.title === 'string' &&
    typeof payload.body === 'string' &&
    typeof payload.tag === 'string' &&
    typeof payload.expiresAt === 'string' &&
    typeof payload.issuedAt === 'string' &&
    NOTIFICATION_TYPES.includes(payload.notificationType) &&
    (payload.locale === undefined || NOTIFICATION_LOCALES.includes(payload.locale)) &&
    typeof payload.subscriptionId === 'string' &&
    isRecord(payload.ruleRevisions) &&
    typeof payload.ruleRevisions.beforeReset === 'string' &&
    typeof payload.ruleRevisions.reset === 'string' &&
    Array.isArray(payload.cycles) &&
    payload.cycles.every((cycle) => NOTIFICATION_CYCLES.includes(cycle)) &&
    isValidNotificationDate(payload.expiresAt) &&
    isValidNotificationDate(payload.issuedAt) &&
    (!('cycleExpiresAt' in payload) ||
      (isRecord(payload.cycleExpiresAt) &&
        Object.entries(payload.cycleExpiresAt).every(
          ([cycle, expiresAt]) =>
            NOTIFICATION_CYCLES.includes(cycle) && isValidNotificationDate(expiresAt),
        ))),
  )
}

function isValidNotificationDate(value) {
  return isValidSyncTimestamp(value)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shouldShow(payload, state) {
  if (payload.notificationType === 'test') return true
  if (!state.enabled || payload.subscriptionId !== state.subscriptionId) return false

  if (payload.notificationType === 'before-reset') {
    return (
      state.beforeResetEnabled && payload.ruleRevisions.beforeReset === state.beforeResetRevision
    )
  }

  return state.resetEnabled && payload.ruleRevisions.reset === state.resetRevision
}

function getVisibleCycles(payload) {
  const now = Date.now()
  return payload.cycles.filter((cycle) => {
    const expiresAt = payload.cycleExpiresAt?.[cycle] ?? payload.expiresAt
    return Date.parse(expiresAt) > now
  })
}

function buildBody(payload, cycles) {
  if (payload.notificationType === 'test') return payload.body

  const names =
    payload.locale === 'en-US'
      ? { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }
      : { daily: '每日', weekly: '每周', monthly: '每月' }
  const values = cycles.map((cycle) => names[cycle])
  if (payload.notificationType === 'before-reset') {
    return payload.locale === 'en-US'
      ? `${joinEnglish(values)} tasks are still incomplete. Finish them before the reset.`
      : `${joinChinese(values)}还有未完成事项，请在重置前完成`
  }
  return payload.locale === 'en-US'
    ? `${joinEnglish(values)} tasks have reset`
    : `${joinChinese(values)}事项已重置`
}

function joinChinese(values) {
  if (values.length <= 1) return values[0] ?? ''
  return values.length === 2
    ? values.join('和')
    : `${values.slice(0, -1).join('、')}和${values[values.length - 1]}`
}

function joinEnglish(values) {
  if (values.length <= 1) return values[0] ?? ''
  return values.length === 2
    ? values.join(' and ')
    : `${values.slice(0, -1).join(', ')}, and ${values[values.length - 1]}`
}

function openNotificationDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(NOTIFICATION_DB_NAME, NOTIFICATION_DB_VERSION)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(NOTIFICATION_STATE_STORE)) {
        request.result.createObjectStore(NOTIFICATION_STATE_STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function loadNotificationState() {
  try {
    const database = await openNotificationDatabase()
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(NOTIFICATION_STATE_STORE)
        .objectStore(NOTIFICATION_STATE_STORE)
        .get(NOTIFICATION_STATE_KEY)
      request.onsuccess = () => resolve(request.result ?? defaultNotificationState())
      request.onerror = () => reject(request.error)
    })
  } catch {
    return defaultNotificationState()
  }
}

async function saveNotificationState(state) {
  const database = await openNotificationDatabase()
  return new Promise((resolve, reject) => {
    const request = database
      .transaction(NOTIFICATION_STATE_STORE, 'readwrite')
      .objectStore(NOTIFICATION_STATE_STORE)
      .put({ ...defaultNotificationState(), ...state }, NOTIFICATION_STATE_KEY)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

function defaultNotificationState() {
  return {
    enabled: false,
    beforeResetEnabled: true,
    resetEnabled: true,
    subscriptionId: null,
    beforeResetRevision: '',
    resetRevision: '',
  }
}
