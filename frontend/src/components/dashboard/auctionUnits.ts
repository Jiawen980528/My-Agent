/** Fuyao 竞价结果字段统一为百分数，供看板比较与展示。 */
export type AuctionResultKey = 'auction_pct' | 'day0_pct' | 'd1_pct'

export function auctionResultPct(key: AuctionResultKey, value: unknown): number | null {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return null
  return key === 'auction_pct' ? numeric : numeric * 100
}

