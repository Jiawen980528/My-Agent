import { Link, NavLink, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, Calculator, ImagePlus, LayoutDashboard, Loader2, Plus, Save } from 'lucide-react'
import { api, type WatchlistImportCandidate } from '@/lib/api'
import { setUiPref } from '@/lib/uiPrefs'
import { usePreferences } from '@/lib/useSharedQueries'
import { openStockPreview } from '@/extensions/stockPreview'
import { fetchPortfolioBoardImpact, type PortfolioBoardImpact } from '@/lib/portfolioBoardImpact'

type Holding = { symbol: string; name: string; sector?: string; quantity: number; cost: number; price?: number; pct?: number; profit?: number; profit_pct?: number; holding_source?: string | null; is_recorded_holding?: boolean; board?: BoardOption | null }
type ExternalRow = { symbol: string; name: string; last?: number | null; change_pct?: number | null; status?: string; as_of?: string | null }
type ExternalContext = { status?: string; rows?: ExternalRow[]; source?: string; generated_at?: string; notice?: string }
type HoldingBoardImpact = PortfolioBoardImpact & {
  board?: { name?: string | null; code?: string | null; source?: string | null } | null
  rows?: Array<{ datetime?: string; close?: number | null; amount?: number | null }>
  flow?: Array<{ datetime?: string; main_yi?: number | null; big_yi?: number | null; super_yi?: number | null }>
  flow_status?: string
  source?: string | null
  provider?: string | null
  last_market_time?: string | null
  market_date?: string | null
  status?: string
  market?: { status?: 'ok' | 'unavailable'; score?: number | null; label?: string | null; up?: number; down?: number; flat?: number; limit_up?: number; limit_down?: number; source?: string | null; generated_at?: string | null; reason?: string | null; notice?: string | null }
  members?: Array<{ symbol?: string; name?: string; price?: number | null; pct?: number | null; turnover?: number | null; volume_ratio?: number | null }>
  members_status?: string
  members_source?: string | null
  leaders?: Array<{ symbol?: string; name?: string; price?: number | null; pct?: number | null; turnover?: number | null; volume_ratio?: number | null }>
  limit?: { status?: 'ok' | 'unavailable'; limit_up?: number | null; broken?: number | null; seal_rate?: number | null; reason?: string | null }
}
type BoardOption = { code: string; name: string; pct?: number | null }
type BoardImpactSummary = { label: '偏利好' | '观望' | '风险偏高'; tone: 'bull' | 'warning' | 'bear'; reasons: string[] }

/** 持仓库允许保存六位纯代码，但详情/K线查询必须使用完整交易所代码。 */
function qualifiedSymbol(value: string) {
  const raw = String(value || '').trim().toUpperCase().replace('.SS', '.SH')
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(raw)) return raw
  if (!/^\d{6}$/.test(raw)) return raw
  return `${raw}.${raw.startsWith('4') || raw.startsWith('8') || raw.startsWith('9') ? 'BJ' : raw.startsWith('5') || raw.startsWith('6') ? 'SH' : 'SZ'}`
}

function symbolCode(value: string) {
  return qualifiedSymbol(value).split('.')[0]
}

async function readJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: 'include' })
  const body = await response.json()
  if (!response.ok) throw new Error(body.detail || `请求失败 ${response.status}`)
  return body as T
}

function num(value: string | number | null | undefined) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseLinkedBoards(value: unknown): Record<string, BoardOption> {
  try {
    const raw = typeof value === 'string' ? JSON.parse(value || '{}') : value
    if (!raw || typeof raw !== 'object') return {}
    return Object.fromEntries(Object.entries(raw).filter(([, value]) => {
      const item = value as Partial<BoardOption> | null
      return Boolean(item && typeof item.code === 'string' && typeof item.name === 'string')
    })) as Record<string, BoardOption>
  } catch {
    return {}
  }
}

function readLinkedBoards(): Record<string, BoardOption> {
  try { return parseLinkedBoards(window.localStorage.getItem('portfolio-terminal-linked-boards')) } catch { return {} }
}

function summarizeBoardImpact(data: HoldingBoardImpact | undefined): BoardImpactSummary {
  const rows = data?.rows || []
  const first = Number(rows[0]?.close)
  const last = Number(rows.at(-1)?.close)
  const boardPct = Number.isFinite(first) && first > 0 && Number.isFinite(last) ? (last / first - 1) * 100 : null
  const latestFlow = data?.flow?.at(-1)
  const mainFlow = latestFlow?.main_yi == null ? null : Number(latestFlow.main_yi)
  const marketScore = data?.market?.status === 'ok' && data.market.score != null ? Number(data.market.score) : null
  const reasons: string[] = []
  if (boardPct == null) reasons.push('板块涨跌缺少可核验曲线')
  else reasons.push(`板块区间 ${boardPct >= 0 ? '+' : ''}${boardPct.toFixed(2)}%`)
  if (data?.flow_status === 'ok' && mainFlow != null && Number.isFinite(mainFlow)) reasons.push(`主力最新 ${mainFlow >= 0 ? '+' : ''}${mainFlow.toFixed(3)} 亿`)
  else reasons.push('真实资金流暂不可用，未用涨跌替代')
  if (marketScore != null) reasons.push(`市场情绪 ${data?.market?.label || '—'} ${marketScore} · 涨跌 ${data?.market?.up ?? '—'}/${data?.market?.down ?? '—'}`)
  else reasons.push(`市场情绪暂不可用${data?.market?.reason ? `：${data.market.reason}` : ''}`)
  const leader = data?.leaders?.[0]
  if (leader?.name) reasons.push(`板块龙头 ${leader.name} ${leader.pct == null ? '—' : `${Number(leader.pct) >= 0 ? '+' : ''}${Number(leader.pct).toFixed(2)}%`}`)
  else reasons.push('板块龙头排名暂不可用')
  reasons.push(data?.limit?.status === 'ok' ? `板块涨停 ${data.limit.limit_up ?? 0} · 炸板 ${data.limit.broken ?? 0}` : `封板/炸板未接入：${data?.limit?.reason || '未返回真实字段'}`)
  if (boardPct != null && boardPct >= 0.5 && (mainFlow == null || mainFlow >= 0) && (marketScore == null || marketScore >= 45)) return { label: '偏利好', tone: 'bull', reasons }
  if (boardPct != null && boardPct <= -0.5 || mainFlow != null && mainFlow < 0 || marketScore != null && marketScore < 35) return { label: '风险偏高', tone: 'bear', reasons }
  return { label: '观望', tone: 'warning', reasons }
}

function HoldingTools() {
  const qc = useQueryClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const [ocrBusy, setOcrBusy] = useState(false)
  const [ocrRows, setOcrRows] = useState<WatchlistImportCandidate[]>([])
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [quantity, setQuantity] = useState('')
  const [cost, setCost] = useState('')
  const [selectedCode, setSelectedCode] = useState('')
  const [holdingSource, setHoldingSource] = useState<'manual' | 'screenshot'>('manual')
  const [targetLoss, setTargetLoss] = useState('10')
  const [tPoints, setTPoints] = useState('1')
  const [selectedHolding, setSelectedHolding] = useState('')
  const holdings = useQuery({
    queryKey: ['myagent-portfolio-tools-holdings'],
    queryFn: () => readJson<{ items: Holding[] }>('/quant/api/myagent/quant/holdings'),
    refetchInterval: 30_000,
  })
  const snapshot = useQuery({
    queryKey: ['myagent-portfolio-tools-snapshot'],
    queryFn: () => api.portfolioSnapshot(),
    refetchInterval: 60_000,
    staleTime: 30_000,
  })
  const external = useQuery({
    queryKey: ['portfolio-terminal-external-market'],
    queryFn: () => readJson<ExternalContext>('/quant/api/external-market/context'),
    refetchInterval: 60_000,
    staleTime: 45_000,
  })
  const market = useQuery({
    queryKey: ['portfolio-terminal-market-overview'],
    queryFn: () => readJson<{ breadth?: { up?: number; down?: number; flat?: number }; as_of?: string }>('/quant/api/overview/market'),
    refetchInterval: 60_000,
    staleTime: 45_000,
  })
  const holdingRows = useMemo(() => {
    const byCode = new Map<string, Holding>()
    for (const item of holdings.data?.items || []) byCode.set(item.symbol.replace(/\D/g, '').slice(-6), item)
    for (const item of snapshot.data?.items || []) {
      // snapshot also contains the seven default monitoring symbols for charts.
      // They are not user holdings unless the read-only snapshot marks them as
      // a confirmed/manual record (quantity and cost alone are not enough).
      if (item.is_recorded_holding !== true) continue
      const code = item.symbol.replace(/\D/g, '').slice(-6)
      if (!byCode.has(code)) byCode.set(code, { symbol: item.symbol, name: item.name, quantity: Number(item.quantity || 0), cost: Number(item.cost || 0), price: item.price ?? undefined, pct: item.change_pct ?? undefined, profit: item.unrealized_pnl_estimate ?? item.pnl ?? undefined })
    }
    return [...byCode.values()]
  }, [holdings.data?.items, snapshot.data?.items])
  const current = holdingRows.find(item => item.symbol === selectedHolding) || holdingRows[0]
  const calc = useMemo(() => {
    const q = num(current?.quantity), c = num(current?.cost), p = num(current?.price)
    const loss = Math.max(0, num(targetLoss) || 0) / 100
    const points = Math.max(0, num(tPoints) || 0) / 100
    if (q == null || c == null || p == null || q <= 0 || c <= 0 || p <= 0) return null
    const lossYuan = Math.max(0, (c - p) * q)
    const currentLossPct = (p / c - 1) * 100
    const targetAvg = p / Math.max(0.0001, 1 - loss)
    const addQty = targetAvg > p && c > targetAvg ? Math.ceil((q * (c - targetAvg)) / (targetAvg - p)) : 0
    const tGainPerDay = p * q * points
    const recoveryDays = tGainPerDay > 0 ? Math.ceil(lossYuan / tGainPerDay) : null
    const reverseTGain = p * q * points
    return { lossYuan, currentLossPct, targetAvg, addQty, recoveryDays, reverseTGain }
  }, [current, targetLoss, tPoints])
  const externalSummary = useMemo(() => {
    const rows = (external.data?.rows || []).filter(row => row.status === 'ok' && row.change_pct != null)
    const positive = rows.filter(row => Number(row.change_pct) > 0).length
    const negative = rows.filter(row => Number(row.change_pct) < 0).length
    const nq = rows.find(row => row.symbol === 'NQ=F')
    const asia = rows.filter(row => ['^KS11', '^HSI', '^N225'].includes(row.symbol))
    return { rows, positive, negative, nq, asia }
  }, [external.data])
  const environmentText = externalSummary.rows.length === 0
    ? '外围数据暂不可用，不给出明天方向性结论。'
    : externalSummary.nq?.change_pct != null && Number(externalSummary.nq.change_pct) < -1
      ? '纳斯达克期货偏弱：明早若高开不追，优先等冲高回落确认；低开先观察是否有量能承接。'
      : externalSummary.nq?.change_pct != null && Number(externalSummary.nq.change_pct) > 1
        ? '纳斯达克期货偏强：高开不直接追，回踩不破再观察反T；低开若快速收复昨收才考虑持有。'
        : '外围信号分化或幅度有限：明天先看开盘15分钟和板块同步性，未确认前不做反T。'
  const breadth = market.data?.breadth
  const breadthText = breadth?.up != null && breadth?.down != null ? `A股宽度：涨 ${breadth.up} / 跌 ${breadth.down}` : 'A股宽度暂无'
  const pickOcrFile = async (file: File) => {
    setOcrBusy(true); setError(''); setOcrRows([])
    try {
      const result = await api.watchlistImportImage(file)
      const matched = result.candidates.filter(item => item.matched && item.symbol)
      setOcrRows(matched)
      if (!matched.length) setError('没有识别到可确认的证券代码，请上传清晰的持仓截图。')
    } catch (err) { setError((err as Error).message) } finally { setOcrBusy(false) }
  }
  const saveHolding = async (event: FormEvent) => {
    event.preventDefault(); setError('')
    const normalized = code.replace(/\D/g, '').slice(0, 6)
    if (!/^\d{6}$/.test(normalized) || !name.trim() || Number(quantity) <= 0 || Number(cost) < 0) {
      setError('请确认六位代码、名称、数量和成本价；截图识别后仍需人工确认数量和成本。'); return
    }
    setSaving(true)
    try {
      const response = await fetch(`/quant/api/myagent/quant/holdings/${normalized}`, { method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: normalized, name: name.trim(), quantity: Number(quantity), cost: Number(cost), source: holdingSource }) })
      const body = await response.json(); if (!response.ok) throw new Error(body.detail || `保存失败 ${response.status}`)
      setCode(''); setName(''); setQuantity(''); setCost(''); setOcrRows([]); setSelectedCode(''); setHoldingSource('manual')
      await qc.invalidateQueries({ queryKey: ['myagent-portfolio-tools-holdings'] })
      await qc.invalidateQueries({ queryKey: ['myagent-quant-holdings'] })
    } catch (err) { setError((err as Error).message) } finally { setSaving(false) }
  }
  const chooseOcr = (row: WatchlistImportCandidate) => { setCode(row.symbol?.split('.')[0] || row.code); setName(row.name || ''); setSelectedCode(row.symbol || row.code); setHoldingSource('screenshot') }
  return <section className="shrink-0 rounded-card border border-border bg-surface p-3 text-foreground">
    <div className="flex flex-wrap items-start justify-between gap-2"><div><h2 className="text-sm font-semibold">持仓录入与做T研究工具</h2><p className="mt-0.5 text-[11px] text-muted">截图只负责识别代码和名称，数量、成本必须人工确认；所有结果仅研究提醒，不自动下单。</p></div><div className="flex gap-1.5"><input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/bmp" className="hidden" onChange={e => { const file = e.target.files?.[0]; if (file) void pickOcrFile(file); e.currentTarget.value = '' }} /><button type="button" onClick={() => fileRef.current?.click()} disabled={ocrBusy} className="inline-flex items-center gap-1 rounded-btn border border-accent/50 px-2 py-1.5 text-[11px] text-accent disabled:opacity-50">{ocrBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5" />}上传截图识别</button></div></div>
    <div className="mt-2 rounded border border-border bg-base/40 p-2 text-[11px]"><div className="mb-1 text-muted">当前持仓（点击可带入计算器）</div>{holdingRows.length ? <div className="flex flex-wrap gap-1.5">{holdingRows.map(item => <button key={item.symbol} type="button" onClick={() => setSelectedHolding(item.symbol)} className={`rounded border px-2 py-1 ${current?.symbol === item.symbol ? 'border-accent bg-accent/15 text-accent' : 'border-border text-secondary'}`}>{item.name} {item.symbol} · {item.sector || '板块待确认'} · {item.quantity || '数量未录入'}股</button>)}</div> : <span className="text-warning">暂未读取到持仓，请先录入或刷新接口。</span>}</div>
    {ocrRows.length > 0 && <div className="mt-2 rounded border border-accent/30 bg-accent/5 p-2 text-[11px]"><div className="mb-1 font-medium">识别结果（点击一行带入录入表单）</div><div className="flex flex-wrap gap-1.5">{ocrRows.map(row => <button key={row.symbol || row.code} type="button" onClick={() => chooseOcr(row)} className={`rounded border px-2 py-1 ${selectedCode === (row.symbol || row.code) ? 'border-accent bg-accent/15 text-accent' : 'border-border text-secondary'}`}>{row.name || '未命名'} · {row.symbol || row.code}</button>)}</div></div>}
    <form onSubmit={saveHolding} className="mt-2 grid grid-cols-2 gap-1.5 lg:grid-cols-6"><input aria-label="持仓代码" value={code} onChange={e => { setCode(e.target.value); setHoldingSource('manual') }} placeholder="代码 600000" className="rounded-btn border border-border bg-base px-2 py-1.5 text-xs" /><input aria-label="持仓名称" value={name} onChange={e => { setName(e.target.value); setHoldingSource('manual') }} placeholder="名称" className="rounded-btn border border-border bg-base px-2 py-1.5 text-xs" /><input aria-label="持仓数量" value={quantity} onChange={e => setQuantity(e.target.value)} type="number" min="1" placeholder="数量" className="rounded-btn border border-border bg-base px-2 py-1.5 text-xs" /><input aria-label="持仓成本" value={cost} onChange={e => setCost(e.target.value)} type="number" min="0" step="0.001" placeholder="成本价" className="rounded-btn border border-border bg-base px-2 py-1.5 text-xs" /><button disabled={saving} className="inline-flex items-center justify-center gap-1 rounded-btn bg-accent px-2 py-1.5 text-xs text-white disabled:opacity-50">{saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}保存持仓</button><Link to="/portfolio-terminal" className="inline-flex items-center justify-center gap-1 rounded-btn border border-border px-2 py-1.5 text-xs text-muted"><Plus className="h-3.5 w-3.5" />刷新持仓</Link></form>
    <p className="mt-1 text-[10px] text-muted">当前保存来源：{holdingSource === 'screenshot' ? '截图识别后人工确认' : '手工录入'}</p>
    {error && <p className="mt-2 text-[11px] text-danger">{error}</p>}
    <div className="mt-3 grid gap-2 xl:grid-cols-3"><div className="rounded border border-border bg-base/40 p-2"><div className="flex items-center gap-1 text-xs font-medium"><Calculator className="h-3.5 w-3.5 text-accent" />回本 / 补仓计算</div><div className="mt-2 grid grid-cols-2 gap-1.5 text-[11px]"><select aria-label="计算标的" value={selectedHolding} onChange={e => setSelectedHolding(e.target.value)} className="rounded border border-border bg-base px-2 py-1.5"><option value="">选择持仓</option>{holdingRows.map(item => <option key={item.symbol} value={item.symbol}>{item.name} {item.symbol}</option>)}</select><input aria-label="目标最大亏损率" value={targetLoss} onChange={e => setTargetLoss(e.target.value)} type="number" min="0" max="99" step="0.5" placeholder="目标亏损率 %" className="rounded border border-border bg-base px-2 py-1.5" /></div>{calc ? <div className="mt-2 grid grid-cols-2 gap-1.5 text-[11px] text-secondary"><span>当前浮亏 <b className="text-bear">¥{calc.lossYuan.toFixed(2)} / {calc.currentLossPct.toFixed(2)}%</b></span><span>目标成本 <b>{calc.targetAvg.toFixed(3)}</b></span><span>需补仓约 <b className="text-warning">{calc.addQty.toLocaleString()} 股</b></span><span>说明 <b>{calc.addQty ? '按现价估算' : '无需或无法达到'}</b></span></div> : <p className="mt-2 text-[10px] text-muted">选择持仓且有实时价后计算；补仓不会消除本金风险。</p>}</div><div className="rounded border border-border bg-base/40 p-2"><div className="text-xs font-medium">每天做T回本估算</div><div className="mt-2 flex items-center gap-1.5 text-[11px]"><label>每日目标点数</label><input aria-label="每日做T点数" value={tPoints} onChange={e => setTPoints(e.target.value)} type="number" min="0" max="20" step="0.1" className="w-20 rounded border border-border bg-base px-2 py-1.5" />%</div>{calc ? <p className="mt-2 text-[11px] text-secondary">按当前持仓市值、未计手续费和滑点，理论约 <b className="text-accent">{calc.recoveryDays == null ? '—' : `${calc.recoveryDays} 个交易日`}</b>；满仓且不可卖时不成立。</p> : <p className="mt-2 text-[10px] text-muted">这是线性估算，不是收益承诺。</p>}</div><div className="rounded border border-border bg-base/40 p-2"><div className="text-xs font-medium">明日反T环境参考</div><p className="mt-1 text-[10px] text-muted">{breadthText} · 外盘可用 {externalSummary.rows.length} 项</p><p className="mt-2 text-[11px] text-secondary">{environmentText}</p><div className="mt-2 grid grid-cols-2 gap-1 text-[10px] text-muted"><span>外盘上涨 {externalSummary.positive}</span><span>外盘下跌 {externalSummary.negative}</span><span>反T理论点差 ¥{calc ? calc.reverseTGain.toFixed(2) : '—'}</span><span>数据时间 {external.data?.generated_at ? new Date(external.data.generated_at).toLocaleTimeString('zh-CN') : '—'}</span></div></div></div>
    <div className="mt-2 rounded border border-warning/30 bg-warning/5 p-2 text-[10px] leading-relaxed text-secondary"><b className="text-warning">次日预案：</b>高开：不追高，先看前15分钟是否放量突破；冲高回落且板块转弱，才进入反T观察。低开：先看是否收复昨收/均价线；不能收复或外盘继续走弱，优先不做T。平开震荡：只有接近压力、存在可卖底仓且预估价差覆盖费用时才观察。你目前满仓时，系统只会提示反T条件，不会提示正T或自动交易。</div>
  </section>
}

function CompactHoldingsView() {
  const routerNavigate = useNavigate()
  const navigate = (to: string) => {
    if (to.startsWith('/stock-analysis')) {
      const url = new URL(to, window.location.origin)
      const symbol = url.searchParams.get('symbol') || ''
      const name = url.searchParams.get('name') || undefined
      if (symbol && openStockPreview({ symbol, name })) return
    }
    routerNavigate(to)
  }
  const preferences = usePreferences()
  const holdings = useQuery({
    queryKey: ['myagent-portfolio-compact-holdings'],
    queryFn: () => readJson<{ items: Holding[] }>('/quant/api/myagent/quant/holdings'),
    refetchInterval: 30_000,
  })
  const snapshot = useQuery({
    queryKey: ['myagent-portfolio-compact-snapshot'],
    queryFn: () => api.portfolioSnapshot(),
    refetchInterval: 30_000,
    staleTime: 15_000,
  })
  const [impactTarget, setImpactTarget] = useState<{ symbol: string; name: string } | null>(null)
  const [linkedBoards, setLinkedBoards] = useState<Record<string, BoardOption>>(() => readLinkedBoards())
  const [boardQuery, setBoardQuery] = useState('')
  const [boardSearch, setBoardSearch] = useState('')
  const selectedBoard = impactTarget ? linkedBoards[impactTarget.symbol] : undefined
  useEffect(() => {
    const remote = preferences.data?.ui_prefs?.portfolio_terminal_linked_boards
    if (remote != null) setLinkedBoards(parseLinkedBoards(remote))
  }, [preferences.data?.ui_prefs?.portfolio_terminal_linked_boards])
  const boardCatalog = useQuery({
    queryKey: ['myagent-portfolio-board-search', boardSearch],
    queryFn: () => readJson<{ items?: BoardOption[]; source?: string }>(`/quant/api/myagent/fund-flow/sectors?q=${encodeURIComponent(boardSearch)}&limit=20`),
    enabled: boardSearch.trim().length >= 2,
    staleTime: 10 * 60_000,
  })
  const boardImpact = useQuery({
    queryKey: ['myagent-portfolio-board-impact', impactTarget?.symbol || 'none', selectedBoard?.code || 'auto'],
    queryFn: () => fetchPortfolioBoardImpact(selectedBoard || rows.find(row => symbolCode(row.symbol) === symbolCode(impactTarget!.symbol))?.board),
    enabled: Boolean(impactTarget?.symbol),
    staleTime: 30_000,
    refetchInterval: 60_000,
  })
  const rows = useMemo(() => {
    const byCode = new Map<string, Holding>()
    for (const item of holdings.data?.items || []) byCode.set(symbolCode(item.symbol), { ...item, symbol: qualifiedSymbol(item.symbol) })
    for (const item of snapshot.data?.items || []) {
      if (item.is_recorded_holding !== true) continue
      const code = symbolCode(item.symbol)
      const previous = byCode.get(code)
      if (!previous) {
        byCode.set(code, {
          symbol: qualifiedSymbol(item.symbol), name: item.name, quantity: Number(item.quantity || 0),
          cost: Number(item.cost || 0), price: item.price ?? undefined, pct: item.change_pct ?? undefined,
          profit: item.unrealized_pnl_estimate ?? item.pnl ?? undefined,
          holding_source: item.holding_source ?? null,
          board: item.board ?? null,
        })
      } else {
        byCode.set(code, {
          ...previous,
          symbol: qualifiedSymbol(item.symbol),
          name: previous.name || item.name,
          price: item.price ?? previous.price,
          pct: item.change_pct ?? previous.pct,
          profit: item.unrealized_pnl_estimate ?? item.pnl ?? previous.profit,
          holding_source: previous.holding_source ?? item.holding_source ?? null,
          board: previous.board ?? item.board ?? null,
        })
      }
    }
    return [...byCode.values()]
  }, [holdings.data?.items, snapshot.data?.items])
  const totalPnl = rows.reduce((sum, row) => sum + (num(row.profit) || 0), 0)
  const chooseBoard = (board: BoardOption) => {
    if (!impactTarget) return
    const next = { ...linkedBoards, [impactTarget.symbol]: board }
    setLinkedBoards(next)
    setUiPref('portfolio-terminal-linked-boards', JSON.stringify(next))
    setBoardQuery('')
    setBoardSearch('')
  }
  return <section className="rounded-card border border-border bg-surface p-3 text-foreground">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-sm font-semibold">我的持仓</h2><p className="mt-0.5 text-[11px] text-muted">只显示核心持仓数据；点击个股查看实时分时和K线</p></div><div className="text-right text-[11px] text-muted">{rows.length} 只 · 浮盈亏 <b className={totalPnl >= 0 ? 'text-bull' : 'text-bear'}>{totalPnl >= 0 ? '+' : ''}{totalPnl.toFixed(2)}</b></div></div>
    {(holdings.isLoading || snapshot.isLoading) && <p className="py-8 text-center text-xs text-muted">读取持仓与行情…</p>}
    {holdings.error && <p className="py-8 text-center text-xs text-danger">持仓读取失败：{(holdings.error as Error).message}</p>}
    {!holdings.isLoading && !snapshot.isLoading && !holdings.error && !rows.length && <p className="py-8 text-center text-xs text-muted">暂无持仓，请在下方“录入与计算工具”中添加。</p>}
    {impactTarget && <section className="mt-2 rounded border border-accent/30 bg-accent/5 p-2 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><b>{impactTarget.name}</b><span className="ml-2 font-mono text-muted">{impactTarget.symbol}</span><span className="ml-2 text-accent">关联板块影响</span></div>
        <button type="button" onClick={() => setImpactTarget(null)} className="text-muted hover:text-foreground">关闭</button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="text-muted">当前板块：<b className="text-secondary">{selectedBoard?.name || boardImpact.data?.board?.name || '自动匹配'}</b>{selectedBoard?.code && <span className="ml-1 font-mono text-[10px] text-muted">{selectedBoard.code}</span>}</span>
        <input aria-label="搜索关联板块" value={boardQuery} onChange={event => setBoardQuery(event.target.value)} placeholder="搜索板块名称或代码" className="min-w-[180px] flex-1 rounded border border-border bg-base px-2 py-1 text-[11px]" />
        <button type="button" onClick={() => setBoardSearch(boardQuery.trim())} disabled={boardQuery.trim().length < 2} className="rounded border border-accent/50 px-2 py-1 text-accent disabled:opacity-50">搜索</button>
        {selectedBoard && <button type="button" onClick={() => { const next = { ...linkedBoards }; delete next[impactTarget.symbol]; setLinkedBoards(next); setUiPref('portfolio-terminal-linked-boards', JSON.stringify(next)) }} className="rounded border border-border px-2 py-1 text-muted">恢复自动</button>}
      </div>
      {boardSearch && <div className="mt-1 flex max-h-24 flex-wrap gap-1 overflow-auto rounded border border-border bg-base/60 p-1"><span className="w-full text-[10px] text-muted">{boardCatalog.isLoading ? '搜索中…' : boardCatalog.data?.source || '来源未标注'}</span>{(boardCatalog.data?.items || []).map(board => <button key={board.code} type="button" onClick={() => chooseBoard(board)} className="rounded border border-border px-2 py-1 text-left hover:border-accent hover:text-accent">{board.name}<span className="ml-1 font-mono text-[10px] text-muted">{board.code}</span></button>)}{!boardCatalog.isLoading && !(boardCatalog.data?.items || []).length && <span className="text-warning">未找到板块；可尝试完整名称、同花顺代码或关键词。</span>}</div>}
      {boardImpact.isLoading && <p className="mt-2 text-muted">读取真实板块行情与资金流…</p>}
      {boardImpact.error && <p className="mt-2 text-danger">板块数据读取失败：{(boardImpact.error as Error).message}</p>}
      {!boardImpact.isLoading && !boardImpact.error && boardImpact.data && <>
        {(() => { const summary = summarizeBoardImpact(boardImpact.data); return <div className="mt-2 rounded border border-border bg-base/60 p-2"><div className="flex flex-wrap items-center gap-2"><b>持仓影响</b><span className={`rounded px-2 py-0.5 ${summary.tone === 'bull' ? 'bg-bull/15 text-bull' : summary.tone === 'bear' ? 'bg-bear/15 text-bear' : 'bg-warning/15 text-warning'}`}>{summary.label}</span><span className="text-[10px] text-muted">仅研究提醒，不自动下单</span></div><div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-secondary">{summary.reasons.map(reason => <span key={reason}>· {reason}</span>)}</div></div> })()}
        <div className="mt-2 grid gap-1.5 sm:grid-cols-6">
          <span className="rounded bg-base/60 px-2 py-1.5">板块 <b>{boardImpact.data.board?.name || '未绑定'}</b><small className="ml-1 text-muted">{boardImpact.data.board?.code || ''}</small></span>
          <span className="rounded bg-base/60 px-2 py-1.5">最新板块价 <b>{boardImpact.data.rows?.at(-1)?.close == null ? '—' : Number(boardImpact.data.rows.at(-1)?.close).toFixed(3)}</b></span>
          <span className="rounded bg-base/60 px-2 py-1.5">资金状态 <b>{boardImpact.data.flow_status === 'ok' ? '可用' : '不可用'}</b></span>
          <span className="rounded bg-base/60 px-2 py-1.5">市场情绪 <b>{boardImpact.data.market?.status === 'ok' ? `${boardImpact.data.market.label || '—'} ${boardImpact.data.market.score ?? '—'}` : '不可用'}</b></span>
          <span className="rounded bg-base/60 px-2 py-1.5">板块龙头 <b>{boardImpact.data.leaders?.[0]?.name || '—'}</b><small className="ml-1 text-muted">{boardImpact.data.leaders?.[0]?.pct == null ? '' : `${Number(boardImpact.data.leaders[0].pct) >= 0 ? '+' : ''}${Number(boardImpact.data.leaders[0].pct).toFixed(2)}%`}</small></span>
          <span className="rounded bg-base/60 px-2 py-1.5">封板/炸板 <b>{boardImpact.data.limit?.status === 'ok' ? `${boardImpact.data.limit.limit_up ?? 0}/${boardImpact.data.limit.broken ?? 0}` : '未接入'}</b></span>
          <span className="rounded bg-base/60 px-2 py-1.5">数据时间 <b>{boardImpact.data.last_market_time || boardImpact.data.market_date || '—'}</b></span>
        </div>
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted"><span>来源：{boardImpact.data.source || '未标注'}</span><span>提供方：{boardImpact.data.provider || '未标注'}</span><span>{boardImpact.data.flow_status === 'ok' && boardImpact.data.flow?.length ? `主力最新 ${Number(boardImpact.data.flow.at(-1)?.main_yi || 0).toFixed(3)}亿 · 特大单 ${Number(boardImpact.data.flow.at(-1)?.super_yi || 0).toFixed(3)}亿` : '资金流无可用真实数据，未用涨跌替代'}</span></div>
        {!!boardImpact.data.members?.length && <div className="mt-2 overflow-x-auto rounded border border-border/70 bg-base/40"><div className="border-b border-border/60 px-2 py-1 text-[10px] text-muted">板块成分股实时快照 · {boardImpact.data.members_source || '来源未标注'} · 龙头按涨幅/换手排序</div><table className="w-full min-w-[560px] text-[10px]"><thead className="text-muted"><tr><th className="px-2 py-1 text-left font-normal">股票</th><th className="px-2 py-1 text-right font-normal">现价</th><th className="px-2 py-1 text-right font-normal">涨跌</th><th className="px-2 py-1 text-right font-normal">换手</th><th className="px-2 py-1 text-right font-normal">量比</th></tr></thead><tbody>{boardImpact.data.members.slice(0, 8).map(item => <tr key={item.symbol} className="border-t border-border/50"><td className="px-2 py-1"><b>{item.name || '—'}</b><span className="ml-1 font-mono text-muted">{item.symbol || ''}</span></td><td className="px-2 py-1 text-right font-mono">{item.price == null ? '—' : Number(item.price).toFixed(2)}</td><td className={`px-2 py-1 text-right font-mono ${Number(item.pct) >= 0 ? 'text-bull' : 'text-bear'}`}>{item.pct == null ? '—' : `${Number(item.pct) >= 0 ? '+' : ''}${Number(item.pct).toFixed(2)}%`}</td><td className="px-2 py-1 text-right font-mono">{item.turnover == null ? '—' : `${Number(item.turnover).toFixed(2)}%`}</td><td className="px-2 py-1 text-right font-mono">{item.volume_ratio == null ? '—' : Number(item.volume_ratio).toFixed(2)}</td></tr>)}</tbody></table></div>}
      </>}
    </section>}
    {rows.length > 0 && <div className="mt-2 overflow-x-auto"><table className="w-full min-w-[920px] text-xs"><thead className="border-y border-border text-[10px] text-muted"><tr><th className="px-2 py-2 text-left font-normal">个股</th><th className="px-2 py-2 text-left font-normal">关联板块</th><th className="px-2 py-2 text-right font-normal">数量</th><th className="px-2 py-2 text-right font-normal">成本</th><th className="px-2 py-2 text-right font-normal">现价 / 回本</th><th className="px-2 py-2 text-right font-normal">涨跌</th><th className="px-2 py-2 text-right font-normal">浮盈亏</th><th className="px-2 py-2 text-left font-normal">提醒</th><th className="px-2 py-2 text-left font-normal">操作</th></tr></thead><tbody>{rows.map(row => { const pct = num(row.pct); const profit = num(row.profit); const price = num(row.price); const recoveryPct = price != null && price > 0 && row.cost > 0 ? Math.max(0, (row.cost / price - 1) * 100) : null; const source = row.holding_source === 'screenshot' ? '截图确认' : row.holding_source === 'manual' ? '手工录入' : '来源待确认'; const alert = pct == null ? '等待行情' : pct <= -3 ? '弱势·等待确认' : pct >= 3 ? '冲高·不追' : '观察'; return <tr key={row.symbol} className="border-b border-border/60 hover:bg-elevated/40"><td className="px-2 py-2"><button type="button" onClick={() => navigate(`/stock-analysis?symbol=${encodeURIComponent(row.symbol)}&name=${encodeURIComponent(row.name)}`)} className="text-left hover:text-accent"><b>{row.name}</b><span className="ml-2 font-mono text-[10px] text-muted">{row.symbol}</span><span className="ml-2 text-[10px] text-accent">查看个股页</span><span className="ml-2 text-[10px] text-muted">· {source}</span></button></td><td className="px-2 py-2 text-left text-secondary">{row.sector || '待绑定'}</td><td className="px-2 py-2 text-right font-mono">{row.quantity.toLocaleString()}</td><td className="px-2 py-2 text-right font-mono">{row.cost.toFixed(3)}</td><td className="px-2 py-2 text-right font-mono"><span className="block">{price == null ? '—' : price.toFixed(3)}</span><small className="block text-[10px] text-muted">{recoveryPct == null ? '回本 —' : `回本还需 +${recoveryPct.toFixed(2)}%`}</small></td><td className={`px-2 py-2 text-right font-mono ${pct != null && pct >= 0 ? 'text-bull' : 'text-bear'}`}>{pct == null ? '—' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`}</td><td className={`px-2 py-2 text-right font-mono ${profit != null && profit >= 0 ? 'text-bull' : 'text-bear'}`}>{profit == null ? '—' : `${profit >= 0 ? '+' : ''}${profit.toFixed(2)}`}</td><td className="px-2 py-2 text-[11px] text-secondary">{alert}</td><td className="px-2 py-2"><button type="button" onClick={() => setImpactTarget({ symbol: row.symbol, name: row.name })} className="rounded border border-border px-2 py-1 text-[11px] text-accent hover:border-accent">板块影响</button></td></tr> })}</tbody></table></div>}
  </section>
}

/** 独立持仓实时工作区；看板中的同一组件仍保留。 */
export function PortfolioTerminal() {
  const status = useQuery({
    queryKey: ['myagent-tickflow-status'],
    queryFn: async () => {
      const response = await fetch('/quant/api/myagent/quant/tickflow/status', { credentials: 'include' })
      const body = await response.json() as { connected?: boolean; source?: string; as_of?: string | null; message?: string }
      if (!response.ok) throw new Error(body.message || `状态读取失败 ${response.status}`)
      return body
    },
    refetchInterval: 30_000,
  })
  const boardStatus = useQuery({
    queryKey: ['myagent-board-data-status'],
    queryFn: async () => {
      const response = await fetch('/quant/api/myagent/fund-flow/status', { credentials: 'include' })
      const body = await response.json() as { fuyao_configured?: boolean; board_history?: string; message?: string }
      if (!response.ok) throw new Error(body.message || `板块状态读取失败 ${response.status}`)
      return body
    },
    refetchInterval: 30_000,
  })
  const bridgeConnected = status.data?.connected === true
  const live = bridgeConnected && Boolean(status.data?.source && status.data.source !== 'unavailable')
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden bg-base p-2 text-foreground sm:p-3">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface px-3 py-2">
        <div className="flex items-center gap-2">
          <Link to="/" className="rounded-btn p-1.5 text-muted hover:bg-elevated hover:text-foreground" title="返回看板" aria-label="返回看板"><ArrowLeft className="h-4 w-4" /></Link>
          <div><h1 className="text-sm font-semibold">我的持仓 · 实时工作区</h1><p className="text-[11px] text-muted">手工/截图确认的持仓 · 只读行情 · 不连接券商、不自动下单</p></div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {[
            ['/portfolio-terminal', '实时持仓'],
            ['/paper', '暗盘模拟'],
            ['/review', '预测复盘'],
            ['/monitor', '提醒规则'],
          ].map(([to, label]) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) => `rounded-btn border px-2 py-1 text-xs transition-colors ${isActive ? 'border-accent/60 bg-accent/15 text-accent' : 'border-border text-muted hover:bg-elevated hover:text-foreground'}`}
            >
              {label}
            </NavLink>
          ))}
          <Link to="/" className="inline-flex items-center gap-1 rounded-btn border border-border px-2 py-1 text-xs text-accent hover:bg-elevated"><LayoutDashboard className="h-3.5 w-3.5" />看板布局</Link>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded border border-border bg-surface/70 px-3 py-1.5 text-[11px]">
        <span className={`h-2 w-2 rounded-full ${live ? 'bg-bull' : 'bg-warning'}`} />
        <span className={live ? 'text-bull' : 'text-warning'}>{live ? 'TickFlow 实时/分钟能力可用' : bridgeConnected ? 'TickFlow 桥接已连通，但实时/分钟能力未授权' : 'TickFlow 桥接不可用'}</span>
        <span className="text-muted">{status.data?.source || '状态读取中'}{status.data?.as_of ? ` · ${status.data.as_of}` : ''}</span>
        {!live && <Link to="/settings?tab=data-sources" className="ml-auto text-accent hover:underline">配置数据源</Link>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded border border-border bg-surface/70 px-3 py-1.5 text-[11px]">
        <span className={`h-2 w-2 rounded-full ${boardStatus.data?.fuyao_configured ? 'bg-bull' : 'bg-warning'}`} />
        <span className={boardStatus.data?.fuyao_configured ? 'text-bull' : 'text-warning'}>
          {boardStatus.data?.fuyao_configured ? '扶摇板块目录/历史曲线已配置' : '扶摇板块数据未配置'}
        </span>
        <span className="text-muted">{boardStatus.data?.message || '板块状态读取中'}</span>
        {!boardStatus.data?.fuyao_configured && <Link to="/settings?tab=data-sources" className="ml-auto text-accent hover:underline">配置扶摇</Link>}
      </div>
      <div className="min-h-0 flex-1 overflow-auto"><div className="space-y-2"><CompactHoldingsView /><details className="rounded-card border border-border bg-surface"><summary className="cursor-pointer px-3 py-2 text-xs font-medium text-secondary hover:text-foreground">录入持仓 / 截图识别 / 回本与补仓计算</summary><div className="p-2 pt-0"><HoldingTools /></div></details></div></div>
    </div>
  )
}

