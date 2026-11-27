import { describe, expect, it } from 'vitest'
import { getResetSchedule, isResetDue } from '../../../src/shared/time/resetCalendar'
import type { ChecklistCycle, ServerRegion } from '../../../src/shared/data/checklistData'

const cases: Array<{
  cycle: ChecklistCycle
  region: ServerRegion
  now: string
  previousResetAt: string
  nextResetAt: string
}> = [
  {
    cycle: 'daily',
    region: 'asia',
    now: '2026-07-13T20:59:00.000Z',
    previousResetAt: '2026-07-12T21:00:00.000Z',
    nextResetAt: '2026-07-13T21:00:00.000Z',
  },
  {
    cycle: 'weekly',
    region: 'asia',
    now: '2026-07-12T21:00:00.000Z',
    previousResetAt: '2026-07-12T21:00:00.000Z',
    nextResetAt: '2026-07-19T21:00:00.000Z',
  },
  {
    cycle: 'monthly',
    region: 'asia',
    now: '2026-07-31T20:59:00.000Z',
    previousResetAt: '2026-06-30T21:00:00.000Z',
    nextResetAt: '2026-07-31T21:00:00.000Z',
  },
  {
    cycle: 'daily',
    region: 'america',
    now: '2026-03-08T08:59:00.000Z',
    previousResetAt: '2026-03-07T10:00:00.000Z',
    nextResetAt: '2026-03-08T09:00:00.000Z',
  },
  {
    cycle: 'weekly',
    region: 'america',
    now: '2026-11-02T09:30:00.000Z',
    previousResetAt: '2026-10-26T09:00:00.000Z',
    nextResetAt: '2026-11-02T10:00:00.000Z',
  },
  {
    cycle: 'daily',
    region: 'europe',
    now: '2026-03-29T02:59:00.000Z',
    previousResetAt: '2026-03-28T04:00:00.000Z',
    nextResetAt: '2026-03-29T03:00:00.000Z',
  },
  {
    cycle: 'daily',
    region: 'europe',
    now: '2026-10-25T03:59:00.000Z',
    previousResetAt: '2026-10-24T03:00:00.000Z',
    nextResetAt: '2026-10-25T04:00:00.000Z',
  },
]

describe('notification reset calendar', () => {
  it.each(cases)(
    'calculates the $cycle/$region schedule at $now',
    ({ cycle, region, now, previousResetAt: expectedPrevious, nextResetAt: expectedNext }) => {
      const { previousResetAt, nextResetAt } = getResetSchedule(cycle, region, new Date(now))

      expect(previousResetAt.toISOString()).toBe(expectedPrevious)
      expect(nextResetAt.toISOString()).toBe(expectedNext)
    },
  )

  it('marks a reset due only when the last reset is before the current boundary', () => {
    const schedule = getResetSchedule('daily', 'asia', new Date('2026-07-13T22:00:00.000Z'))

    expect(isResetDue('2026-07-13T20:59:59.999Z', schedule)).toBe(true)
    expect(isResetDue('2026-07-13T21:00:00.000Z', schedule)).toBe(false)
  })
})
