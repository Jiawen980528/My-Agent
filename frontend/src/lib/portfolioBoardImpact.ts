export type PortfolioBoardMeta = {
  name?: string | null
  code?: string | null
  source?: string | null
}

export type PortfolioBoardImpact = {
  board?: PortfolioBoardMeta | null
  rows?: Array<{ datetime?: string; time?: string; close?: number | null; amount?: number | null }>
  flow?: Array<{ datetime?: string; time?: string; main_yi?: number | null; big_yi?: number | null; super_yi?: number | null }>
  flow_status?: string
  flow_source?: string | null
  source?: string | null
  provider?: string | null
  last_market_time?: string | null
  market_date?: string | null
  status?: string
  market?: { status?: 'ok' | 'unavailable'; score?: number | null; label?: string | null; up?: number; down?: number; flat?: number; limit_up?: number; limit_down?: number; source?: string | null; generated_at?: string | null; reason?: string | null; notice?: string | null }
  members?: Array<{ symbol?: string; name?: string; price?: number | null; pct?: number | null; turnover?: number | null; volume_ratio?: number | null }>
  leaders?: Array<{ symbol?: string; name?: string; price?: number | null; pct?: number | null; turnover?: number | null; volume_ratio?: number | null }>
  members_status?: string
  members_source?: string | null
  limit?: { status?: 'ok' | 'unavailable'; limit_up?: number | null; broken?: number | null; seal_rate?: number | null; reason?: string | null }
  notice?: string | null
}

type JsonObject = Record<string, any>

async function getJson<T extends JsonObject>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: 'include' })
  const body = await response.json().catch(() => ({})) as T
  if (!response.ok) throw new Error(body.detail || `请求失败 ${response.status}`)
  return body
}

/**
 * 读取持仓关联板块的统一数据面。
 * 曲线/成分行情优先走主应用的 TickFlow/Fuyao 路由；资金流是独立口径，
 * 只在接口真实返回时展示，不把涨跌幅伪装成资金流。
 */
export async function fetchPortfolioBoardImpact(
  board: PortfolioBoardMeta | null | undefined,
): Promise<PortfolioBoardImpact> {
  const code = String(board?.code || '').trim().toUpperCase()
  const name = String(board?.name || '').trim()
  if (!code) return { status: 'unavailable', board: board || null, notice: '该持仓尚未绑定可核验板块代码' }

  const isIndex = /\d{6}\.(?:TI|SH|SZ)$/i.test(code)
  const base = '/quant/api/myagent'
  const period = isIndex ? 'daily' : '1m'
  const curveUrl = `${base}/fund-flow/sector-kline?sector=${encodeURIComponent(code)}&name=${encodeURIComponent(name)}&period=${period}`
  const memberUrl = `${base}/fund-flow/sector-member-quotes?sector=${encodeURIComponent(code)}&name=${encodeURIComponent(name)}&limit=30`
  const flowUrl = /^BK\d{4}$/.test(code) ? `${base}/fund-flow/live?sector=${encodeURIComponent(code)}` : ''
  const [curve, members, flow, market] = await Promise.allSettled([
    getJson<JsonObject>(curveUrl),
    isIndex ? Promise.resolve<JsonObject>({ items: [], source: '指数无行业/概念成分列表' }) : getJson<JsonObject>(memberUrl),
    flowUrl ? getJson<JsonObject>(flowUrl) : Promise.resolve<JsonObject>({ status: 'unavailable', rows: [], source: '该关联项不是资金流板块代码' }),
    getJson<JsonObject>('/quant/api/overview/market'),
  ])
  const curveData = curve.status === 'fulfilled' ? curve.value : {}
  const memberData = members.status === 'fulfilled' ? members.value : {}
  const flowData = flow.status === 'fulfilled' ? flow.value : {}
  const marketData = market.status === 'fulfilled' ? market.value : {}
  const quotes = (memberData.quotes || {}) as Record<string, JsonObject>
  const mappedMembers = ((memberData.items || []) as JsonObject[]).map(item => {
    const quote = quotes[String(item.symbol || '').toUpperCase()] || {}
    return { ...item, price: quote.price ?? quote.last_price ?? null, pct: quote.change_pct ?? quote.pct ?? null, turnover: quote.turnover ?? null, volume_ratio: quote.volume_ratio ?? null }
  })
  const leaders = [...mappedMembers].sort((a, b) => Number(b.pct ?? -Infinity) - Number(a.pct ?? -Infinity)).slice(0, 5)
  const rows = Array.isArray(curveData.rows) ? curveData.rows : []
  const flowRows = Array.isArray(flowData.rows) ? flowData.rows : []
  return {
    board: { code, name: curveData.name || name || code, source: board?.source || null },
    rows,
    flow: flowRows,
    flow_status: flowData.status === 'ok' && flowRows.length ? 'ok' : 'unavailable',
    flow_source: flowData.source || null,
    source: curveData.source || (curve.status === 'rejected' ? '板块曲线暂不可用' : null),
    provider: curveData.provider || null,
    last_market_time: curveData.latest_time || rows.at(-1)?.datetime || rows.at(-1)?.time || null,
    market_date: curveData.latest_time?.slice?.(0, 10) || null,
    members: mappedMembers,
    leaders,
    members_status: mappedMembers.length ? 'ok' : String(memberData.notice || '板块成分行情暂不可用'),
    members_source: memberData.quote_source || memberData.source || null,
    market: market.status === 'fulfilled' && marketData.breadth
      ? {
          status: 'ok',
          score: marketData.emotion?.score ?? null,
          label: marketData.emotion?.label ?? null,
          up: marketData.breadth?.up,
          down: marketData.breadth?.down,
          flat: marketData.breadth?.flat,
          limit_up: marketData.limit?.limit_up,
          limit_down: marketData.limit?.limit_down,
          source: marketData.source || '统一市场总览',
          generated_at: marketData.as_of || null,
        }
      : { status: 'unavailable', reason: '市场总览暂不可用' },
    limit: market.status === 'fulfilled' && marketData.limit
      ? {
          status: 'ok',
          limit_up: marketData.limit.limit_up,
          broken: marketData.limit.broken,
          seal_rate: marketData.limit.seal_rate,
        }
      : { status: 'unavailable', reason: '涨停/炸板统计暂不可用' },
    notice: curveData.notice || memberData.notice || null,
    status: curve.status === 'fulfilled' ? 'ok' : 'unavailable',
  }
}
