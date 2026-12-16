import { describe, expect, it } from 'vitest'
import scheduledDateTime from './scheduledDateTime.js'

const { toMysqlUtc } = scheduledDateTime

describe('Indian follow-up time conversion', () => {
  it('treats a timezone-less datetime-local value as Asia/Kolkata time', () => {
    expect(toMysqlUtc('2026-09-02T16:00')).toBe('2026-09-02 10:30:00')
  })

  it('preserves an explicit ISO instant sent by the browser', () => {
    expect(toMysqlUtc('2026-09-02T10:30:00.000Z')).toBe('2026-09-02 10:30:00')
  })

  it('rejects invalid follow-up dates', () => {
    expect(() => toMysqlUtc('not-a-date')).toThrow('Enter a valid follow-up date and time')
  })
})
