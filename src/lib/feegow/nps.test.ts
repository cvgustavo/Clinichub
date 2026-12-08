import { describe, expect, it } from 'vitest'
import { npsDue } from './nps'

describe('npsDue', () => {
  it('is due 10 hours after the appointment, not before', () => {
    const start = new Date(2026, 11, 17, 13, 0, 0)
    expect(npsDue('2026-12-17', '13:00:00', new Date(start.getTime() + 9 * 60 * 60 * 1000))).toBe(
      false,
    )
    expect(npsDue('2026-12-17', '13:00:00', new Date(start.getTime() + 10 * 60 * 60 * 1000))).toBe(
      true,
    )
  })

  it('does not send a day and a half later', () => {
    const start = new Date(2026, 11, 17, 8, 0, 0)
    expect(npsDue('2026-12-17', '08:00', new Date(start.getTime() + 40 * 60 * 60 * 1000))).toBe(
      false,
    )
  })
})
