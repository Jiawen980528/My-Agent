import { describe, expect, it } from 'vitest'
import { auctionResultPct } from './auctionUnits'

describe('auctionResultPct', () => {
  it('keeps auction percentage values unchanged', () => {
    expect(auctionResultPct('auction_pct', 9.97)).toBe(9.97)
  })

  it('converts daily and next-day decimal returns to percentages', () => {
    expect(auctionResultPct('day0_pct', 0.0997)).toBeCloseTo(9.97, 8)
    expect(auctionResultPct('d1_pct', -0.025)).toBeCloseTo(-2.5, 8)
  })

  it('returns null for missing or non-finite values', () => {
    expect(auctionResultPct('d1_pct', null)).toBeNull()
    expect(auctionResultPct('d1_pct', 'not-a-number')).toBeNull()
  })
})

