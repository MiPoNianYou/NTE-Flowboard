export const BACKGROUND_SYNC_RESPONSE_FIXTURES = [
  {
    name: 'applied response',
    body: [{ outcome: 'applied', updated_at: '2026-08-05T02:00:00.000Z' }],
    expected: { status: 'applied', updatedAt: '2026-08-05T02:00:00.000Z' },
  },
  {
    name: 'conflict response',
    body: [{ outcome: 'conflict', updated_at: null }],
    expected: { status: 'conflict', updatedAt: null },
  },
] as const

export const INVALID_BACKGROUND_SYNC_RESPONSES = [
  null,
  [],
  [{ outcome: 'ignored', updated_at: '2026-08-05T02:00:00.000Z' }],
  [{ outcome: 'applied' }],
  [{ outcome: 'applied', updated_at: null }],
  [{ outcome: 'conflict', updated_at: 'not-a-timestamp' }],
] as const
