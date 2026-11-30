import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, RefreshCw, Target } from 'lucide-react'
import { Link } from 'react-router-dom'
import { openStockPreview } from '@/extensions/stockPreview'

const API = '/quant/api/myagent/quant'
const MYAGENT_ROOT = '/quant/api/myagent'
type Candidate = { symbol: string; name: string; sector?: string; price?: number; pct?: number; score?: number; priority?: string; entry_status?: string; pattern?: string; volume_multiple?: number; max_turnover?: number; latest_date?: string; quote_source?: string; reasons?: string[]; opposing_evidence?: string[] }
type HoldingLink = { symbol?: string; name?: string; sector?: string; quantity?: number; cost?: number; holding_source?: string | null; is_recorded_holding?: boolean; board?: { name?: string | null } | null }
type WatchLink = { symbol?: string; name?: string; sector?: string }
type PoolLink = { symbol?: string; name?: string; theme?: string; status?: string; config?: { symbols?: unknown } }
type LotLink = { symbol?: string; qty?: number; cost_price?: number }
type TickflowStatus = { connected?: boolean; source?: string; message?: string }
type AIStatus = { api_key_configured?: boolean; model?: string; providers?: Array<{ label?: string; configured?: boolean }> }
type LegacySummary = {
  available?: boolean
  label?: string
  recommendations?: { records?: number; latest?: Array<{ date?: string; created_at?: string; stage?: string; source?: string; item_count?: number; paper_status?: string; paper_symbol?: string | null }>; paper_status?: Record<string, number>; paper_symbols?: number }
  reviews?: { days?: number; summary?: Array<{ date?: string; tracked?: number; wins?: number; win_rate?: number; average_pct?: number; best_pct?: number; worst_pct?: number }> }
  research_pool?: { items?: number; sources?: Array<[string, number]>; themes?: Array<[string, number]> }
  ai_reports?: { count?: number; symbols?: string[] }
  warnings?: string[]
}
type ScanResult = { items?: Candidate[]; count?: number; universe_count?: number; data_source?: string; generated_at?: string; history_id?: number }
type Snapshot = { id: number | string; generated_at?: string; generatedAt?: string; recommendation_slot?: '集合竞价' | '盘中' | '轮动' | '未标注' | string; period: string; valid_until?: string; validUntil?: string; scan_id?: number; historyId?: number; symbols: string[]; status: '待复盘' | '已复盘'; data_source?: string; payload?: Candidate[]; review?: { observations?: Array<{ symbol?: string; observed_return_pct?: number | null }>; note?: string } | null }
type RecommendationScope = 'holdings' | 'market' | 'research-pool'
const periodOptions = [
  { value: '盘中观察', label: '盘中观察', hint: '只用于当前交易时段的观察，不代表收盘预测' },
  { value: '当日收盘', label: '当日收盘', hint: '等待收盘数据后复盘当天表现' },
  { value: '次日跟踪', label: '次日跟踪', hint: '记录候选，下一交易日再核对，不自动下单' },
]

function actionFor(item: Candidate) {
  switch (item.entry_status) {
    case '回踩观察': return { label: '观察回踩确认', detail: '回到均线附近且缩量、板块不转弱后再复核；不追高。', invalid: '放量跌破支撑或板块同步转弱' }
    case '等待回踩': return { label: '等待，不追高', detail: '异动刚发生，等价格和分时均线重新确认。', invalid: '继续冲高但量价背离' }
    case '均线附近': return { label: '继续观察', detail: '只说明价格接近均线，不等于买入条件成立。', invalid: '有效跌破均线且成交放大' }
    case '持续跟踪': return { label: '跟踪，不操作', detail: '保留在观察池，等待板块和资金确认。', invalid: '板块相对强度转弱' }
    default: return { label: '暂不操作', detail: '当前只有初筛结果，缺少进场确认。', invalid: '数据源失效或样本过期' }
  }
}

export function Recommendations() {
  const [result, setResult] = useState<ScanResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [period, setPeriod] = useState('盘中观察')
  const [recommendationSlot, setRecommendationSlot] = useState<'集合竞价' | '盘中' | '轮动'>('盘中')
  const [snapshots, setSnapshots] = useState<Snapshot[]>([])
  const [aiLoading, setAiLoading] = useState(false)
  const [aiReply, setAiReply] = useState('')
  const [aiSymbol, setAiSymbol] = useState('')
  const [scope, setScope] = useState<RecommendationScope>('holdings')
  const [candidateSearch, setCandidateSearch] = useState('')
  const [quoteUpdatedAt, setQuoteUpdatedAt] = useState('')
  const [quoteNotice, setQuoteNotice] = useState('')
  const [holdings, setHoldings] = useState<HoldingLink[]>([])
  const [watchlist, setWatchlist] = useState<WatchLink[]>([])
  const [researchPools, setResearchPools] = useState<PoolLink[]>([])
  const [lots, setLots] = useState<LotLink[]>([])
  const [linkNotice, setLinkNotice] = useState('正在读取持仓、自选、持仓提醒与研究股票池…')
  const [tickflowStatus, setTickflowStatus] = useState<TickflowStatus | null>(null)
  const [aiStatus, setAiStatus] = useState<AIStatus | null>(null)
  const [legacySummary, setLegacySummary] = useState<LegacySummary | null>(null)
  useEffect(() => {
    fetch(`${API}/tickflow/status`, { credentials: 'include' })
      .then(async response => { const body = await response.json() as TickflowStatus; if (!response.ok) throw new Error('TickFlow状态读取失败'); return body })
      .then(setTickflowStatus)
      .catch(() => setTickflowStatus({ connected: false, message: 'TickFlow状态暂不可用' }))
  }, [])
  useEffect(() => {
    fetch(`${API}/legacy-summary`, { credentials: 'include' })
      .then(async response => { const body = await response.json() as LegacySummary; if (!response.ok) throw new Error('历史归档读取失败'); return body })
      .then(setLegacySummary)
      .catch(() => setLegacySummary(null))
  }, [])
  useEffect(() => {
    fetch(`${MYAGENT_ROOT}/config`, { credentials: 'include' })
      .then(async response => { const body = await response.json() as AIStatus; if (!response.ok) throw new Error('AI状态读取失败'); return body })
      .then(setAiStatus)
      .catch(() => setAiStatus({ api_key_configured: false }))
  }, [])
  useEffect(() => {
    let disposed = false
    const loadLinks = async () => {
      const [holdingResult, watchResult, poolResult, lotResult] = await Promise.allSettled([
        fetch(`${API}/portfolio/snapshot`, { credentials: 'include' }).then(async response => { const body = await response.json() as { items?: HoldingLink[]; detail?: string }; if (!response.ok) throw new Error(body.detail || '持仓读取失败'); return (body.items || []).filter(item => item.is_recorded_holding === true).map(item => ({ ...item, sector: item.sector || item.board?.name || '' })) }),
        fetch('/api/watchlist', { credentials: 'include' }).then(async response => { const body = await response.json() as { symbols?: WatchLink[]; detail?: string }; if (!response.ok) throw new Error(body.detail || '自选读取失败'); return body.symbols || [] }),
        fetch(`${API}/research-pool`, { credentials: 'include' }).then(async response => { const body = await response.json() as { items?: PoolLink[]; detail?: string }; if (!response.ok) throw new Error(body.detail || '研究股票池读取失败'); return body.items || [] }),
        fetch('/api/lots', { credentials: 'include' }).then(async response => { const body = await response.json() as { lots?: LotLink[]; detail?: string }; if (!response.ok) throw new Error(body.detail || '持仓提醒读取失败'); return body.lots || [] }),
      ])
      if (disposed) return
      const holdingItems = holdingResult.status === 'fulfilled' ? holdingResult.value : []
      const watchItems = watchResult.status === 'fulfilled' ? watchResult.value : []
      const poolItems = poolResult.status === 'fulfilled' ? poolResult.value : []
      const lotItems = lotResult.status === 'fulfilled' ? lotResult.value : []
      setHoldings(holdingItems); setWatchlist(watchItems); setResearchPools(poolItems); setLots(lotItems)
      const notices = [holdingResult.status === 'fulfilled' ? `持仓 ${holdingItems.length} 条` : '持仓不可用', lotResult.status === 'fulfilled' ? `提醒批次 ${lotItems.length} 条` : '提醒批次不可用', watchResult.status === 'fulfilled' ? `自选 ${watchItems.length} 条` : '自选不可用', poolResult.status === 'fulfilled' ? `研究股票池 ${poolItems.length} 条` : '研究股票池不可用']
      if (holdingItems.length === 0) {
        // 没有已确认持仓时，默认“仅我的持仓”会把真实扫描结果全部过滤掉，
        // 用户打开页面会误以为没有推荐。只在仍处于初始持仓范围时切到全市场，
        // 用户随后仍可手动切回“仅我的持仓”。
        setScope(current => current === 'holdings' ? 'market' : current)
        notices.push('未确认持仓，已展示全市场候选')
      }
      setLinkNotice(notices.join(' · '))
    }
    void loadLinks()
    return () => { disposed = true }
  }, [])
  useEffect(() => {
    fetch(`${API}/recommendation-snapshots?limit=2000`, { credentials: 'include' })
      .then(async response => { const body = await response.json() as { items?: Snapshot[]; detail?: string }; if (!response.ok) throw new Error(body.detail || '推荐复盘记录读取失败'); return body })
      .then(body => setSnapshots(body.items || []))
      .catch(cause => setError(cause instanceof Error ? cause.message : '推荐复盘记录读取失败'))
  }, [])
  useEffect(() => {
    // 首次打开推荐页先恢复最近一次真实扫描，避免已有研究结果因为
    // 页面刷新而显示成空白；这里只读取历史结果，不自动创建新快照。
    fetch(`${API}/history?limit=1`, { credentials: 'include' })
      .then(async response => {
        const body = await response.json() as { items?: Array<{ id?: number; result?: ScanResult }> ; detail?: string }
        if (!response.ok) throw new Error(body.detail || '历史扫描读取失败')
        return body.items?.[0]
      })
      .then(async latest => {
        if (!latest?.id) return
        const response = await fetch(`${API}/history/${latest.id}`, { credentials: 'include' })
        const body = await response.json() as { result?: ScanResult; detail?: string }
        if (!response.ok) throw new Error(body.detail || '历史扫描详情读取失败')
        if (!body.result) return
        setResult({ ...body.result, history_id: latest.id })
      })
      .catch(() => { /* 没有历史扫描时保持明确空态，不生成虚假推荐 */ })
  }, [])
  useEffect(() => {
    if (!result?.items?.length) return
    let disposed = false
    const refreshQuotes = async () => {
      try {
        const response = await fetch(`${API}/quotes?symbols=${result.items?.map(item => item.symbol).join(',')}`, { credentials: 'include' })
        const body = await response.json() as { items?: Array<{ code?: string; symbol?: string; price?: number; change_pct?: number; pct?: number }>; source?: string }
        if (!response.ok) throw new Error('实时行情暂不可用')
        const quotes = new Map((body.items || []).map(item => [String(item.code || item.symbol || '').replace(/\D/g, ''), item]))
        if (disposed) return
        const normalize = (value: string) => value.replace(/\D/g, '').slice(-6)
        setResult(current => current ? { ...current, items: (current.items || []).map(item => { const quote = quotes.get(normalize(item.symbol)); return quote ? { ...item, price: quote.price, pct: quote.change_pct ?? quote.pct, quote_source: body.source } : item }) } : current)
        setQuoteUpdatedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
        setQuoteNotice(body.source || '实时行情')
      } catch { if (!disposed) setQuoteNotice('实时行情暂不可用，显示扫描时数据') }
    }
    void refreshQuotes()
    const timer = window.setInterval(() => void refreshQuotes(), 30000)
    return () => { disposed = true; window.clearInterval(timer) }
  }, [result?.history_id])
  const [criteria, setCriteria] = useState({ baseline_days: 60, max_avg_turnover: 1.5, recent_days: 5, volume_multiple: 2, max_market_cap_yi: 100 })
  const scan = async () => {
    setLoading(true); setError('')
    try {
      // 全市场 TickFlow 批量扫描可能跨越多个限流窗口，使用后台任务
      // 避免浏览器/反向代理在同步等待期间超时；默认复用服务端短缓存。
      const response = await fetch(`${API}/scan/start`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...criteria, force: false }) })
      const body = await response.json() as { job_id?: string; status?: string; detail?: string }
      if (!response.ok) throw new Error(body.detail || `扫描失败 ${response.status}`)
      if (!body.job_id) throw new Error('扫描任务未创建')
      for (let attempt = 0; attempt < 360; attempt += 1) {
        await new Promise(resolve => window.setTimeout(resolve, 1000))
        const jobResponse = await fetch(`${API}/scan/job/${body.job_id}`, { credentials: 'include' })
        const job = await jobResponse.json() as { status?: string; result?: ScanResult; error?: string; detail?: string }
        if (!jobResponse.ok) throw new Error(job.detail || `扫描任务读取失败 ${jobResponse.status}`)
        if (job.status === 'complete' && job.result) { setResult(job.result); return }
        if (job.status === 'failed') throw new Error(job.error || '扫描失败')
      }
      throw new Error('扫描时间超过6分钟，任务仍在后台运行；可稍后刷新历史结果')
    } catch (cause) { setError(cause instanceof Error ? cause.message : '扫描失败') } finally { setLoading(false) }
  }
  const normalizeCode = (value?: string) => String(value || '').replace(/\D/g, '').slice(-6)
  const holdingCodes = useMemo(() => new Set(holdings.map(row => normalizeCode(row.symbol)).filter(Boolean)), [holdings])
  const researchPoolCodes = useMemo(() => new Set(researchPools.flatMap(pool => {
    const direct = pool.symbol ? [normalizeCode(pool.symbol)] : []
    const configured = Array.isArray(pool.config?.symbols) ? (pool.config.symbols as unknown[]).map(symbol => normalizeCode(String(symbol))) : []
    return [...direct, ...configured].filter(Boolean)
  })), [researchPools])
  const items = useMemo(() => {
    const sorted = [...(result?.items || [])].sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
    const filtered = scope === 'holdings'
      ? sorted.filter(item => holdingCodes.has(normalizeCode(item.symbol)))
      : scope === 'research-pool'
        ? sorted.filter(item => researchPoolCodes.has(normalizeCode(item.symbol)))
        : sorted
    const query = candidateSearch.trim().toLowerCase()
    const searched = query
      ? filtered.filter(item => [item.symbol, item.name, item.sector, item.pattern].some(value => String(value || '').toLowerCase().includes(query)))
      : filtered
    return searched.slice(0, 5)
  }, [result, scope, holdingCodes, researchPoolCodes, candidateSearch])
  const linkFor = (item: Candidate) => {
    const code = normalizeCode(item.symbol)
    const holdingMatches = holdings.filter(row => normalizeCode(row.symbol) === code)
    const watchMatches = watchlist.filter(row => normalizeCode(row.symbol) === code)
    const sector = String(item.sector || '').trim()
    const sectorMatches = sector ? holdings.filter(row => String(row.sector || '').trim() === sector) : []
    const poolMatches = researchPools.filter(pool => normalizeCode(pool.symbol) === code || (Array.isArray(pool.config?.symbols) && (pool.config?.symbols as unknown[]).some(symbol => normalizeCode(String(symbol)) === code)))
    const lotMatches = lots.filter(row => normalizeCode(row.symbol) === code)
    return { holdingMatches, watchMatches, sectorMatches, poolMatches, lotMatches }
  }
  const linkStats = useMemo(() => {
    const linked = items.map(item => linkFor(item))
    return {
      holdings: linked.filter(row => row.holdingMatches.length > 0).length,
      pools: linked.filter(row => row.poolMatches.length > 0).length,
      watchlist: linked.filter(row => row.watchMatches.length > 0).length,
      sectors: linked.filter(row => row.sectorMatches.length > 0).length,
      lots: linked.filter(row => row.lotMatches.length > 0).length,
    }
  }, [items, holdings, watchlist, researchPools, lots])
  const selectedPeriod = periodOptions.find(item => item.value === period) || periodOptions[0]
  const latestSnapshot = snapshots[0]
  const canSaveFinal = items.length >= 3 && items.length <= 5
  const reviewSummary = (snapshot: Snapshot) => {
    const values = (snapshot.review?.observations || []).map(item => Number(item.observed_return_pct)).filter(value => Number.isFinite(value))
    if (!values.length) return ''
    const average = values.reduce((sum, value) => sum + value, 0) / values.length
    const positive = values.filter(value => value > 0).length
    return `真实表现均值 ${average >= 0 ? '+' : ''}${average.toFixed(2)}% · 上涨 ${positive}/${values.length}`
  }
  const reviewStats = useMemo(() => {
    const observations = snapshots.flatMap(snapshot => snapshot.status === '已复盘' ? (snapshot.review?.observations || []) : [])
    const values = observations.map(item => Number(item.observed_return_pct)).filter(value => Number.isFinite(value))
    const positive = values.filter(value => value > 0).length
    const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
    return { snapshots: snapshots.filter(snapshot => snapshot.status === '已复盘').length, count: values.length, positive, ratio: values.length ? positive / values.length * 100 : null, average }
  }, [snapshots])
  const periodStats = useMemo(() => periodOptions.map(option => {
    const observations = snapshots
      .filter(snapshot => snapshot.status === '已复盘' && snapshot.period === option.value)
      .flatMap(snapshot => snapshot.review?.observations || [])
    const values = observations.map(item => Number(item.observed_return_pct)).filter(value => Number.isFinite(value))
    const positive = values.filter(value => value > 0).length
    return {
      ...option,
      count: values.length,
      positive,
      ratio: values.length ? positive / values.length * 100 : null,
      average: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    }
  }), [snapshots])
  const slotStats = useMemo(() => (['集合竞价', '盘中', '轮动', '未标注'] as const).map(slot => {
    const observations = snapshots
      .filter(snapshot => snapshot.status === '已复盘' && (snapshot.recommendation_slot || '未标注') === slot)
      .flatMap(snapshot => snapshot.review?.observations || [])
    const values = observations.map(item => Number(item.observed_return_pct)).filter(value => Number.isFinite(value))
    const positive = values.filter(value => value > 0).length
    return { slot, count: values.length, positive, ratio: values.length ? positive / values.length * 100 : null, average: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null }
  }).filter(stat => stat.count > 0), [snapshots])
  const sectorStats = useMemo(() => {
    const groups = new Map<string, { count: number; positive: number; total: number }>()
    for (const snapshot of snapshots) {
      if (snapshot.status !== '已复盘') continue
      const payload = snapshot.payload || []
      const names = new Map(payload.map(item => [String(item.symbol || '').replace(/\D/g, '').slice(-6), String(item.sector || '').trim() || '未识别板块']))
      for (const observation of snapshot.review?.observations || []) {
        const value = Number(observation.observed_return_pct)
        if (!Number.isFinite(value)) continue
        const code = String(observation.symbol || '').replace(/\D/g, '').slice(-6)
        const sector = names.get(code) || '未识别板块'
        const current = groups.get(sector) || { count: 0, positive: 0, total: 0 }
        current.count += 1
        current.positive += value > 0 ? 1 : 0
        current.total += value
        groups.set(sector, current)
      }
    }
    return [...groups.entries()]
      .map(([sector, value]) => ({ sector, ...value, ratio: value.count ? value.positive / value.count * 100 : null, average: value.count ? value.total / value.count : null }))
      .sort((a, b) => b.count - a.count || b.positive - a.positive)
      .slice(0, 6)
  }, [snapshots])
  const sourceStats = useMemo(() => {
    const groups = new Map<string, { count: number; positive: number; total: number }>()
    for (const snapshot of snapshots) {
      if (snapshot.status !== '已复盘') continue
      const source = String(snapshot.data_source || '').trim() || '未标注来源'
      for (const observation of snapshot.review?.observations || []) {
        const value = Number(observation.observed_return_pct)
        if (!Number.isFinite(value)) continue
        const current = groups.get(source) || { count: 0, positive: 0, total: 0 }
        current.count += 1
        current.positive += value > 0 ? 1 : 0
        current.total += value
        groups.set(source, current)
      }
    }
    return [...groups.entries()]
      .map(([source, value]) => ({ source, ...value, ratio: value.count ? value.positive / value.count * 100 : null, average: value.count ? value.total / value.count : null }))
      .sort((a, b) => b.count - a.count || b.positive - a.positive)
      .slice(0, 6)
  }, [snapshots])
  const reviewTrend = useMemo(() => snapshots
    .filter(snapshot => snapshot.status === '已复盘')
    .map(snapshot => {
      const values = (snapshot.review?.observations || []).map(item => Number(item.observed_return_pct)).filter(value => Number.isFinite(value))
      const positive = values.filter(value => value > 0).length
      const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
      return { id: snapshot.id, period: snapshot.period, generated: snapshot.generated_at || snapshot.generatedAt || '—', count: values.length, positive, ratio: values.length ? positive / values.length * 100 : null, average }
    })
    .filter(row => row.count > 0)
    .slice(0, 10), [snapshots])
  const saveSnapshot = async () => {
    if (!result || !items.length) return
    const validUntil = period === '次日跟踪' ? '下一交易日收盘后' : period === '当日收盘' ? '今日收盘后' : '本次盘中观察结束'
    setError('')
    try {
      const response = await fetch(`${API}/recommendation-snapshots`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scan_id: result.history_id, recommendation_slot: recommendationSlot, period, valid_until: validUntil, generated_at: result.generated_at || new Date().toISOString(), data_source: result.data_source || '未标注', symbols: items.map(item => item.symbol), payload: items }) })
      const body = await response.json() as { detail?: string }
      if (!response.ok) throw new Error(body.detail || `保存失败 ${response.status}`)
      const refreshed = await fetch(`${API}/recommendation-snapshots?limit=2000`, { credentials: 'include' })
      const list = await refreshed.json() as { items?: Snapshot[] }
      setSnapshots(list.items || [])
    } catch (cause) { setError(cause instanceof Error ? cause.message : '推荐快照保存失败') }
  }
  const reviewSnapshot = async (snapshot: Snapshot) => {
    if (snapshot.status === '已复盘') return
    setError('')
    try {
      const quoteResponse = await fetch(`${API}/quotes?symbols=${snapshot.symbols.join(',')}`, { credentials: 'include' })
      const quoteBody = await quoteResponse.json() as { items?: Array<{ symbol?: string; code?: string; price?: number; change_pct?: number; pct?: number }>; source?: string; detail?: string }
      if (!quoteResponse.ok) throw new Error(quoteBody.detail || `实时行情读取失败 ${quoteResponse.status}`)
      const quotes = new Map((quoteBody.items || []).map(item => [String(item.code || item.symbol || '').replace(/\D/g, ''), item]))
      const observedAt = new Date().toISOString()
      const observations = snapshot.symbols.map(symbol => {
        const code = symbol.replace(/\D/g, '')
        const quote = quotes.get(code)
        const original = (snapshot.payload || []).find(item => item.symbol === code)
        const entry = Number(original?.price || 0)
        const current = Number(quote?.price || 0)
        return { symbol: code, name: original?.name || '', observed_price: current || null, reference_price: entry || null, observed_return_pct: entry > 0 && current > 0 ? Number(((current / entry - 1) * 100).toFixed(3)) : null, change_pct: quote?.change_pct ?? quote?.pct ?? null, observed_at: observedAt, source: quoteBody.source || '未标注' }
      })
      if (observations.every(item => item.observed_price == null)) throw new Error('当前没有读取到可用于复盘的真实行情，未改变快照状态')
      const response = await fetch(`${API}/recommendation-snapshots/${snapshot.id}/review`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ observations, note: '使用复盘时刻真实行情记录表现；未将表现直接解释为策略命中率。' }) })
      const body = await response.json() as { detail?: string }
      if (!response.ok) throw new Error(body.detail || `复盘保存失败 ${response.status}`)
      // The review response is intentionally compact. Reload the authoritative
      // snapshot list so observed returns and the aggregate success-rate panel
      // cannot remain stale after a successful review.
      const refreshed = await fetch(`${API}/recommendation-snapshots?limit=2000`, { credentials: 'include' })
      const list = await refreshed.json() as { items?: Snapshot[]; detail?: string }
      if (!refreshed.ok) throw new Error(list.detail || `复盘结果读取失败 ${refreshed.status}`)
      setSnapshots(list.items || [])
    } catch (cause) { setError(cause instanceof Error ? cause.message : '推荐复盘失败') }
  }
  const askAI = async (item: Candidate) => {
    setAiLoading(true); setAiSymbol(item.symbol); setAiReply('')
    try {
      const [indexesResult, sentimentResult, flowResult, externalResult] = await Promise.allSettled([
        fetch(`${API}/indexes`, { credentials: 'include' }).then(response => response.ok ? response.json() : null),
        fetch(`${API}/sentiment`, { credentials: 'include' }).then(response => response.ok ? response.json() : null),
        fetch(`${API}/fund-flow`, { credentials: 'include' }).then(response => response.ok ? response.json() : null),
        fetch('/quant/api/external-market/context', { credentials: 'include' }).then(response => response.ok ? response.json() : null),
      ])
      const context = {
        candidate: item,
        recommendation_period: period,
        scan_generated_at: result?.generated_at || null,
        scan_source: result?.data_source || null,
        market_indexes: indexesResult.status === 'fulfilled' ? indexesResult.value : null,
        market_sentiment: sentimentResult.status === 'fulfilled' ? sentimentResult.value : null,
        fund_flow: flowResult.status === 'fulfilled' ? flowResult.value : null,
        external_market: externalResult.status === 'fulfilled' ? externalResult.value : null,
        context_notice: '仅使用接口实际返回的数据；缺失项必须标记为不可用。',
      }
      const response = await fetch(`${API}/ai`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: item.symbol, name: item.name, question: `请复核这只候选是否值得继续观察：综合大盘指数、市场情绪、板块、资金流和美股/外围背景（仅使用实际返回的数据），重点说明当前缺失的数据、触发条件和失效条件，不要给出确定买卖指令。`, context }) })
      const body = await response.json() as { reply?: string; detail?: string }
      if (!response.ok) throw new Error(body.detail || `AI复核失败 ${response.status}`)
      setAiReply(body.reply || 'AI没有返回可用文字。')
    } catch (cause) { setAiReply(cause instanceof Error ? cause.message : 'AI复核失败') } finally { setAiLoading(false) }
  }
  return <div className="h-full overflow-auto bg-base p-3 text-foreground">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-surface p-3">
      <div><div className="flex items-center gap-2 text-sm font-semibold"><Target className="h-4 w-4 text-accent" />今日推荐 · 规则候选</div><p className="mt-1 text-[11px] text-muted">最多展示 5 只。它是可追溯的研究候选，不是几分钟后或全天必然走势，也不会自动下单。</p></div>
      <div className="flex items-center gap-2"><Link to="/screener?asset_type=etf" className="rounded-btn border border-warning/50 px-3 py-2 text-xs text-warning hover:bg-warning/10">板块ETF选股</Link><Link to="/research-pool" className="rounded-btn border border-border px-3 py-2 text-xs text-accent hover:bg-elevated">我的股票池</Link><Link to="/pick-model" className="rounded-btn border border-border px-3 py-2 text-xs text-accent hover:bg-elevated">拾贝对照</Link><button type="button" onClick={scan} disabled={loading} className="inline-flex items-center gap-1 rounded-btn bg-accent px-3 py-2 text-xs text-white disabled:opacity-50"><RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />{loading ? '扫描中…' : '生成今日候选'}</button></div>
    </div>
    <div className={`mb-3 flex flex-wrap items-center gap-2 rounded-card border p-2 text-[11px] ${tickflowStatus?.connected ? 'border-success/30 bg-success/5 text-success' : 'border-warning/40 bg-warning/5 text-warning'}`}><span><b>行情能力：</b>{tickflowStatus?.connected ? `TickFlow 已连接${tickflowStatus.source ? ` · ${tickflowStatus.source}` : ''}` : (tickflowStatus?.message || 'TickFlow 未连接，实时/分钟数据不可用；页面不会用模拟数据补足。')}</span>{!tickflowStatus?.connected && <Link to="/settings?tab=data-sources" className="rounded border border-warning/50 px-2 py-1 text-warning underline-offset-2 hover:underline">前往配置 TickFlow</Link>}</div>
    <div className={`mb-3 flex flex-wrap items-center gap-2 rounded-card border p-2 text-[11px] ${aiStatus?.api_key_configured ? 'border-accent/30 bg-accent/5 text-accent' : 'border-border bg-surface text-muted'}`}><span><b>AI复核：</b>{aiStatus?.api_key_configured ? `已配置${aiStatus.model ? ` · ${aiStatus.model}` : ''}` : '未配置，规则引擎仍可运行；AI复核按钮会保持不可用提示。'}</span>{!aiStatus?.api_key_configured && <Link to="/settings?tab=ai" className="rounded border border-accent/50 px-2 py-1 text-accent underline-offset-2 hover:underline">前往配置 AI</Link>}</div>
    {legacySummary?.available && <div className="mb-3 rounded-card border border-warning/40 bg-warning/5 p-3 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-semibold text-warning">{legacySummary.label || '历史归档（只读）'}</span><span className="text-muted">已评估，未启用旧自动模拟逻辑</span></div>
      <div className="mt-2 grid gap-2 sm:grid-cols-4">
        <div className="rounded border border-border bg-surface p-2"><div className="text-muted">历史推荐</div><b>{legacySummary.recommendations?.records ?? 0}</b> 条</div>
        <div className="rounded border border-border bg-surface p-2"><div className="text-muted">模拟触发记录</div><b>{legacySummary.recommendations?.paper_status?.submitted ?? 0}</b> 次</div>
        <div className="rounded border border-border bg-surface p-2"><div className="text-muted">研究池</div><b>{legacySummary.research_pool?.items ?? 0}</b> 条</div>
        <div className="rounded border border-border bg-surface p-2"><div className="text-muted">AI报告</div><b>{legacySummary.ai_reports?.count ?? 0}</b> 份</div>
      </div>
      <div className="mt-2 grid gap-3 lg:grid-cols-[1fr_1fr]">
        <div><div className="font-semibold">历史复盘概览</div><div className="mt-1 space-y-1 text-muted">{(legacySummary.reviews?.summary || []).slice(0, 4).map(item => <div key={item.date}> {item.date}：跟踪 {item.tracked ?? '—'} · 表面胜率 {item.win_rate ?? '—'}% · 平均 {item.average_pct == null ? '—' : `${item.average_pct >= 0 ? '+' : ''}${item.average_pct}%`}</div>)}</div></div>
        <div><div className="font-semibold">最近历史触发</div><div className="mt-1 space-y-1 text-muted">{(legacySummary.recommendations?.latest || []).slice(0, 4).map((item, index) => <div key={`${item.created_at || item.date}-${index}`}>{item.created_at || item.date || '—'} · {item.stage || '—'} · {item.paper_status || '未模拟'}{item.paper_symbol ? ` · ${item.paper_symbol}` : ''}</div>)}</div></div>
      </div>
      {!!legacySummary.warnings?.length && <div className="mt-2 space-y-1 border-t border-warning/20 pt-2 text-warning">{legacySummary.warnings.map(warning => <div key={warning}>⚠ {warning}</div>)}</div>}
    </div>}
    <div className="mb-3 rounded-card border border-accent/30 bg-accent/5 p-3 text-[11px]"><div className="flex flex-wrap items-center justify-between gap-2"><b>推荐范围</b><span className="text-muted">只影响当前候选展示和保存快照，不改变底层扫描</span></div><div className="mt-2 flex flex-wrap gap-2">{([['holdings','仅我的持仓','只给已录入持仓生成操作观察'],['market','全市场候选','用于单独搜索可研究标的'],['research-pool','研究池重合','只看与你的题材/拾贝研究池重合的候选']] as const).map(([value,label,hint]) => <button key={value} type="button" title={hint} onClick={() => setScope(value)} className={`rounded border px-2.5 py-1.5 ${scope === value ? 'border-accent bg-accent/15 text-accent' : 'border-border text-muted hover:text-foreground'}`}>{label}</button>)}</div><p className="mt-2 text-muted">当前：{scope === 'holdings' ? '仅我的持仓；非持仓候选不会进入买卖/做T提醒。' : scope === 'research-pool' ? '研究池重合；仍需在持仓页确认是否属于你的实际持仓。' : '全市场研究；不会自动变成持仓操作建议。'}</p></div>
    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-card border border-border bg-surface p-3 text-[11px]"><label className="min-w-[220px] flex-1 text-muted">搜索当前扫描候选<input value={candidateSearch} onChange={event => setCandidateSearch(event.target.value)} placeholder="输入代码、名称、板块或形态" className="mt-1 h-8 w-full rounded border border-border bg-elevated px-2 text-xs text-foreground" /></label><span className="text-muted">只在当前扫描结果中搜索；最多展示前 5 条</span>{candidateSearch && <button type="button" onClick={() => setCandidateSearch('')} className="rounded border border-border px-2 py-1 text-muted">清除</button>}</div>
    <div className="mb-3 grid gap-3 rounded-card border border-border bg-surface p-3 md:grid-cols-[1fr_auto]">
      <div><div className="text-xs font-semibold">本次推荐时段</div><div className="mt-2 flex flex-wrap gap-2">{(['集合竞价', '盘中', '轮动'] as const).map(slot => <button key={slot} type="button" onClick={() => setRecommendationSlot(slot)} className={`rounded border px-2.5 py-1.5 text-[11px] ${recommendationSlot === slot ? 'border-accent bg-accent/15 text-accent' : 'border-border text-muted'}`}>{slot}</button>)}</div><div className="mt-3 text-xs font-semibold">本次推荐周期</div><div className="mt-2 flex flex-wrap gap-2">{periodOptions.map(option => <button key={option.value} type="button" onClick={() => setPeriod(option.value)} className={`rounded border px-2.5 py-1.5 text-[11px] ${period === option.value ? 'border-accent bg-accent/15 text-accent' : 'border-border text-muted'}`}>{option.label}</button>)}</div><p className="mt-2 text-[11px] text-muted">{selectedPeriod.hint}；时段和周期会写入不可变推荐快照。</p></div>
      <div className="flex items-end"><div className="text-right"><button type="button" onClick={saveSnapshot} disabled={!result || !canSaveFinal} className="rounded-btn border border-accent/60 px-3 py-2 text-xs text-accent disabled:opacity-40">保存最终推荐快照</button><div className="mt-1 text-[10px] text-muted">需 3–5 只真实候选；不足时只保留研究候选，不补虚假标的</div></div></div>
    </div>
    <div className="mb-3 grid grid-cols-2 gap-2 rounded-card border border-border bg-surface p-3 md:grid-cols-5">{([['baseline_days','长期地量天数'],['max_avg_turnover','换手上限%'],['recent_days','异动窗口天数'],['volume_multiple','放量倍数'],['max_market_cap_yi','市值上限亿']] as const).map(([key, label]) => <label key={key} className="grid gap-1 text-[11px] text-muted">{label}<input type="number" value={criteria[key]} onChange={e => setCriteria({ ...criteria, [key]: Number(e.target.value) })} className="h-8 rounded border border-border bg-elevated px-2 text-xs text-foreground" /></label>)}</div>
    {error && <div className="mb-3 flex items-center gap-2 rounded border border-danger/30 bg-danger/10 p-2 text-xs text-danger"><AlertTriangle className="h-4 w-4" />{error}</div>}
    {result && <div className="mb-2 flex flex-wrap gap-3 text-[11px] text-muted"><span>生成于 {result.generated_at || '未标注'}</span><span>数据源：{result.data_source || '未标注'}</span><span>全市场样本 {result.universe_count ?? '—'} · 原始候选 {result.count ?? 0} · 当前范围展示 {items.length}/5</span><span className={canSaveFinal ? 'text-bull' : 'text-warning'}>{canSaveFinal ? '已满足最终推荐 3–5 只' : '当前仅研究候选，未形成最终推荐'}</span>{result.history_id != null && <span>记录 #{result.history_id}</span>}{quoteUpdatedAt && <span>行情更新 {quoteUpdatedAt} · {quoteNotice}</span>}<span>关联：{linkNotice}</span></div>}
    {result && <div className="mb-3 rounded-card border border-border bg-surface p-3 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2"><b>候选重合对照</b><span className="text-muted">只统计当前真实返回的候选，不代表独立命中率</span></div>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
        <span className="rounded border border-warning/30 bg-warning/5 px-2 py-1">当前持仓 <b>{linkStats.holdings}/{items.length}</b></span>
        <span className="rounded border border-success/30 bg-success/5 px-2 py-1">上传研究池 <b>{linkStats.pools}/{items.length}</b></span>
        <span className="rounded border border-accent/30 bg-accent/5 px-2 py-1">自选 <b>{linkStats.watchlist}/{items.length}</b></span>
        <span className="rounded border border-border px-2 py-1">同板块持仓 <b>{linkStats.sectors}/{items.length}</b></span>
        <span className="rounded border border-border px-2 py-1">提醒批次 <b>{linkStats.lots}/{items.length}</b></span>
      </div>
      <p className="mt-2 text-muted">拾贝模型对照：当前推荐页与“拾贝模型”页面调用同一个扫描接口，因此两者重合属于同源结果，不能当作独立验证。独立成功率只看保存后的真实行情复盘。</p>
    </div>}
    {(aiLoading || aiReply) && <div className="mb-3 rounded-card border border-accent/40 bg-accent/5 p-3"><div className="flex items-center justify-between gap-2 text-xs font-semibold">AI复核 · {aiSymbol}<span className="text-[10px] font-normal text-muted">研究辅助，不自动下单</span></div><p className="mt-2 whitespace-pre-wrap text-[11px] leading-5 text-muted">{aiLoading ? '正在结合候选条件和当前可用数据分析…' : aiReply}</p></div>}
    <div className="mb-3 rounded-card border border-border bg-surface p-3 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-semibold">推荐复盘</span><span className="text-muted">当前快照：{latestSnapshot ? `${latestSnapshot.period} · ${latestSnapshot.status}` : '尚未保存'}</span></div>
      <p className="mt-1 text-muted">保存后只记录当时的候选、生成时间和数据源；收盘或下一交易日再用真实行情核对。下方“观察正收益率”只统计已经用真实行情复盘的样本，不等同于稳定策略命中率。</p>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4"><span className="rounded border border-border/60 bg-elevated/40 px-2 py-1">已复盘快照 <b>{reviewStats.snapshots}</b></span><span className="rounded border border-border/60 bg-elevated/40 px-2 py-1">真实样本 <b>{reviewStats.count}</b></span><span className="rounded border border-border/60 bg-elevated/40 px-2 py-1">正收益 <b>{reviewStats.count ? `${reviewStats.positive}/${reviewStats.count}` : '—'}</b></span><span className="rounded border border-border/60 bg-elevated/40 px-2 py-1">观察正收益率 <b>{reviewStats.ratio == null ? '—' : `${reviewStats.ratio.toFixed(1)}%`}</b>{reviewStats.average != null && <small className="ml-1 text-muted">均值 {reviewStats.average >= 0 ? '+' : ''}{reviewStats.average.toFixed(2)}%</small>}</span></div>
      <div className="mt-2 grid gap-1.5 sm:grid-cols-3">
        {periodStats.map(stat => <div key={stat.value} className="rounded border border-border/60 bg-base/40 px-2 py-1.5 text-[10px]">
          <div className="flex items-center justify-between gap-2"><b>{stat.label}</b><span className="text-muted">{stat.count ? `${stat.positive}/${stat.count} 上涨` : '暂无真实样本'}</span></div>
          <div className="mt-0.5 text-muted">上涨率 {stat.ratio == null ? '—' : `${stat.ratio.toFixed(1)}%`} · 均值 {stat.average == null ? '—' : `${stat.average >= 0 ? '+' : ''}${stat.average.toFixed(2)}%`}</div>
        </div>)}
      </div>
      {!!sectorStats.length && <div className="mt-2 rounded border border-border/60 bg-base/40 p-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><b>按板块/题材归因</b><span className="text-[10px] text-muted">只统计已用真实行情复盘的样本；不是独立策略胜率</span></div>
        <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
          {sectorStats.map(stat => <div key={stat.sector} className="rounded border border-border/60 bg-surface px-2 py-1.5 text-[10px]">
            <div className="flex items-center justify-between gap-2"><b className="truncate" title={stat.sector}>{stat.sector}</b><span className="text-muted">样本 {stat.count}</span></div>
            <div className="mt-0.5 text-muted">上涨率 {stat.ratio == null ? '—' : `${stat.ratio.toFixed(1)}%`} · 均值 {stat.average == null ? '—' : `${stat.average >= 0 ? '+' : ''}${stat.average.toFixed(2)}%`}</div>
          </div>)}
        </div>
      </div>}
      {!!sourceStats.length && <div className="mt-2 rounded border border-border/60 bg-base/40 p-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><b>按来源/模型归因</b><span className="text-[10px] text-muted">仅统计真实复盘样本；同一来源不代表独立验证</span></div>
        <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
          {sourceStats.map(stat => <div key={stat.source} className="rounded border border-border/60 bg-surface px-2 py-1.5 text-[10px]">
            <div className="flex items-center justify-between gap-2"><b className="truncate" title={stat.source}>{stat.source}</b><span className="text-muted">样本 {stat.count}</span></div>
            <div className="mt-0.5 text-muted">上涨率 {stat.ratio == null ? '—' : `${stat.ratio.toFixed(1)}%`} · 均值 {stat.average == null ? '—' : `${stat.average >= 0 ? '+' : ''}${stat.average.toFixed(2)}%`}</div>
          </div>)}
        </div>
      </div>}
      {!!slotStats.length && <div className="mt-2 rounded border border-border/60 bg-base/40 p-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><b>按推荐时段归因</b><span className="text-[10px] text-muted">推荐价到复盘价的真实表现；未含手续费、成交约束和隔夜风险</span></div>
        <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
          {slotStats.map(stat => <div key={stat.slot} className="rounded border border-border/60 bg-surface px-2 py-1.5 text-[10px]"><div className="flex items-center justify-between gap-2"><b>{stat.slot}</b><span className="text-muted">样本 {stat.count}</span></div><div className="mt-0.5 text-muted">上涨率 {stat.ratio == null ? '—' : `${stat.ratio.toFixed(1)}%`} · 均值 {stat.average == null ? '—' : `${stat.average >= 0 ? '+' : ''}${stat.average.toFixed(2)}%`}</div></div>)}
        </div>
      </div>}
      {!!reviewTrend.length && <div className="mt-2 rounded border border-border/60 bg-base/40 p-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><b>成功率历史趋势</b><span className="text-[10px] text-muted">每行一次已复盘快照 · 仅真实行情样本</span></div>
        <div className="mt-1.5 space-y-1.5">{reviewTrend.map(row => <div key={row.id} className="grid grid-cols-[88px_72px_1fr_88px] items-center gap-2 text-[10px]">
          <span className="truncate text-muted" title={row.generated}>{row.generated === '—' ? '—' : row.generated.slice(0, 10)}</span><span className="truncate">{row.period}</span>
          <div className="h-1.5 overflow-hidden rounded bg-border/60"><div className="h-full rounded bg-accent" style={{ width: `${Math.max(0, Math.min(100, row.ratio || 0))}%` }} /></div>
          <span className="text-right font-mono">{row.ratio == null ? '—' : `${row.ratio.toFixed(1)}%`} · {row.average == null ? '—' : `${row.average >= 0 ? '+' : ''}${row.average.toFixed(2)}%`}</span>
        </div>)}</div>
      </div>}
      {!!snapshots.length && <div className="mt-2 grid gap-1 text-muted">{snapshots.slice(0, 3).map(snapshot => <div key={snapshot.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-1"><span>{snapshot.generated_at || snapshot.generatedAt || '—'} · {snapshot.period} · {snapshot.symbols.join('、')}{reviewSummary(snapshot) && <span className="ml-2 text-foreground">{reviewSummary(snapshot)}</span>}</span><span className="flex items-center gap-2">{snapshot.status} · 有效至 {snapshot.valid_until || snapshot.validUntil || '—'}{snapshot.status === '待复盘' && <button type="button" onClick={() => reviewSnapshot(snapshot)} className="rounded border border-accent/60 px-1.5 py-0.5 text-accent">用当前真实行情复盘</button>}</span></div>)}</div>}
    </div>
    {!result && !loading && <div className="rounded-card border border-dashed border-border bg-surface p-10 text-center text-xs text-muted">点击“生成今日候选”后才读取真实扫描结果。</div>}
    {result && !items.length && <div className="rounded-card border border-warning/30 bg-warning/5 p-6 text-center text-xs text-warning">当前范围没有候选。{scope === 'holdings' ? '这不代表全市场没有候选；可切换“全市场候选”，但非持仓标的不会进入你的持仓操作提醒。' : '请检查数据时间、TickFlow/公开行情权限和筛选条件；不会用虚构标的补足。'}</div>}
    {!!items.length && <div className="grid gap-2">{items.map((item, index) => { const action = actionFor(item); const links = linkFor(item); return <article key={item.symbol} className="rounded-card border border-border bg-surface p-3"><div className="flex flex-wrap items-start justify-between gap-2"><div><span className="mr-2 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">#{index + 1}</span><b>{item.name}</b><span className="ml-2 font-mono text-[11px] text-muted">{item.symbol}</span><div className="mt-1 text-[11px] text-muted">板块 {item.sector || '未识别'} · 生成日 {item.latest_date || '—'}</div></div><div className="flex items-end gap-2 text-right"><div><b className="font-mono">{item.price == null ? '—' : Number(item.price).toFixed(2)}</b><div className={Number(item.pct) >= 0 ? 'text-bull' : 'text-bear'}>{item.pct == null ? '—' : `${Number(item.pct) >= 0 ? '+' : ''}${Number(item.pct).toFixed(2)}%`}</div></div><button type="button" onClick={() => openStockPreview({ symbol: item.symbol, name: item.name, navList: items.map(candidate => ({ symbol: candidate.symbol, name: candidate.name })) })} className="rounded border border-accent/60 px-2 py-1 text-[11px] text-accent hover:bg-accent/10">实时K线</button></div></div><div className="mt-2 flex flex-wrap gap-1.5 text-[10px]"><span className={`rounded border px-1.5 py-0.5 ${links.holdingMatches.length ? 'border-warning/50 bg-warning/10 text-warning' : 'border-border text-muted'}`}>{links.holdingMatches.length ? `同标的持仓 ${links.holdingMatches[0].quantity ?? 0} 股` : '非当前持仓'}</span><span className={`rounded border px-1.5 py-0.5 ${links.lotMatches.length ? 'border-orange-400/50 bg-orange-400/10 text-orange-300' : 'border-border text-muted'}`}>{links.lotMatches.length ? `提醒批次 ${links.lotMatches.length} 个` : '无提醒批次'}</span><span className={`rounded border px-1.5 py-0.5 ${links.watchMatches.length ? 'border-accent/50 bg-accent/10 text-accent' : 'border-border text-muted'}`}>{links.watchMatches.length ? '已在自选' : '未在自选'}</span><span className={`rounded border px-1.5 py-0.5 ${links.sectorMatches.length ? 'border-blue-400/50 bg-blue-400/10 text-blue-300' : 'border-border text-muted'}`}>{links.sectorMatches.length ? `同板块持仓 ${links.sectorMatches.length} 只` : '无同板块持仓'}</span><span className={`rounded border px-1.5 py-0.5 ${links.poolMatches.length ? 'border-success/50 bg-success/10 text-success' : 'border-border text-muted'}`}>{links.poolMatches.length ? `研究池命中 ${links.poolMatches.length} 个` : researchPools.length ? '未命中研究池' : '研究池未配置'}</span></div><div className="mt-2 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4"><span>评分 <b className="text-accent">{item.score ?? '—'}</b></span><span>优先级 <b>{item.priority || '—'}</b></span><span>阶段 <b>{item.entry_status || '—'}</b></span><span>放量 <b>{item.volume_multiple == null ? '—' : `${item.volume_multiple}x`}</b></span></div><div className="mt-2 rounded border border-accent/20 bg-accent/5 p-2 text-[11px]"><div className="font-semibold">推荐依据（算法实际返回）</div>{item.reasons?.length ? <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted">{item.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : <div className="mt-1 text-muted">旧扫描记录未保存明细依据</div>}{!!item.opposing_evidence?.length && <><div className="mt-2 font-semibold text-warning">反向证据</div><ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted">{item.opposing_evidence.map(reason => <li key={reason}>{reason}</li>)}</ul></>}<div className="mt-2 border-t border-border/50 pt-2">条件式操作：<b className="text-accent">{action.label}</b><div className="mt-1 text-muted">触发依据：{action.detail}</div><div className="mt-1 text-muted">信号失效：{action.invalid}</div></div></div><p className="mt-2 text-[11px] text-muted">技术候选需进一步核对板块、资金、情绪和个股数据；缺少确认项时只观察，不生成下单动作。</p><button type="button" onClick={() => askAI(item)} className="mt-2 rounded border border-accent/60 px-2 py-1 text-[11px] text-accent">AI复核这只候选</button></article>})}</div>}
  </div>
}
