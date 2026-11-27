export const NOTIFICATION_CYCLES = ['daily', 'weekly', 'monthly'] as const

export type NotificationCycle = (typeof NOTIFICATION_CYCLES)[number]
