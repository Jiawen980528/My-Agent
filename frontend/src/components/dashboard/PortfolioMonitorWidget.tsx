import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { createPortal } from 'react-dom'
import * as echarts from 'echarts'
import { api } from '@/lib/api'
import { resampleMinutes } from '@/lib/minuteResample'
import type { ExternalMarketContext, KlineRow, MinuteKlineRow } from '@/lib/api'
import { getPageScale } from '@/lib/pageZoom'
import { setUiPref } from '@/lib/uiPrefs'
import { usePreferences } from '@/lib/useSharedQueries'
import { startReviewGeneration, isReviewGenerating } from '@/lib/reviewStore'
import { useReviewState } from '@/lib/useReviewStore'
import { fetchPortfolioBoardImpact } from '@/lib/portfolioBoardImpact'

const API = '/quant/api/myagent/quant'
const PUBLIC_API = '/quant/api/myagent'
type Bar = { datetime: string; open?: number | null; close: number; high: number; low: number; volume?: number; amount?: number | null }
type Holding = { symbol: string; name: string; holding_source?: string | null; is_recorded_holding?: boolean; quantity?: number | null;
  price?: number | null; prev_close?: number | null; change_pct?: number | null; market_timestamp?: string | number | null;
  board?: { name: string; code: string } | null }
type Board = { board?: { name: string; code: string }; rows: Bar[]; flow?: { datetime: string; main_yi: number }[];
  flow_status?: string; source?: string; last_market_time?: string }
type LinkedBoardCurve = { name?: string; rows?: { time: string; close: number; high?: number; low?: number; volume?: number }[]; source?: string; latest_time?: string }
type LinkedBoardFlow = { rows?: { time?: string; main?: number }[]; source?: string; latest_time?: string }
type MinuteQuality = { row_count: number; duplicate_timestamps: number; sorted: boolean; valid: boolean }
type News = { items: { title: string; url: string; source: string; published_at?: string; sector_names: string[];
  bias: string }[] }
type Trade = { fingerprint: string; trade_date: string; trade_time: string; symbol: string; side: 'buy' | 'sell';
  quantity: number; price: string; commission: string; cash_flow: string; source: string; verified: boolean }
type History = { trades: Trade[]; account_snapshot: { total_assets: string; position_value: string;
  cash_available: string; total_pnl: string; day_pnl: string; source: string; verified: number } | null;
  trade_summary: { trade_count: number; total_fees: string; realised_t_pnl: string; method: string; notice: string;
    items: { symbol: string; buy_quantity: number; sell_quantity: number; net_quantity: number; matched_quantity: number;
      unmatched_buy_quantity: number; unmatched_sell_quantity: number; realised_t_pnl: string; total_fees: string }[] };
  notice: string }
type PortfolioSnapshot = { items: Holding[]; source: string; account_source?: string | null; account_verified?: boolean; available_cash?: number; day_risk_used?: number; account?: { source?: string; verified?: boolean; available_cash?: number; day_risk_used?: number } }
type MarketOverviewBrief = {
  as_of?: string | null
  quote_status?: { source?: string | null; quote_age_ms?: number | null; is_trading_hours?: boolean }
  indices?: { symbol: string; name: string; last_price?: number | null; change_pct?: number | null }[]
  breadth?: { up?: number; down?: number; flat?: number; avg_pct?: number | null }
  arms?: { value?: number | null; status?: 'ok' | 'unavailable'; advances?: number; declines?: number }
  limit?: { limit_up?: number; broken?: number; limit_down?: number; max_boards?: number; seal_rate?: number | null }
}
type BoardMemberQuote = { price?: number | null; change_pct?: number | null; signal_limit_up?: boolean; signal_broken_limit_up?: boolean }
type BoardMemberQuotes = { items?: { symbol: string; name: string; labels?: string[] }[]; quotes?: Record<string, BoardMemberQuote>; quote_source?: string; notice?: string }
type TickFlowStatus = { connected?: boolean; source?: string | null; as_of?: string | null; message?: string | null }
type StrictDecision = { action: string; rating: string; reasons?: string[]; warnings?: string[]; basis?: string[]; suggested_qty?: number; max_risk_yuan?: number; trigger_price?: number | null; invalidation_price?: number | null; account_verified?: boolean; account_source?: string; account_mode?: string; research_only?: boolean; valid_until?: string; evidence?: { context_missing?: string[]; technical?: Record<string, number | null>; news_context?: { count?: number; positive?: number; negative?: number; pending?: number } } }
type Replay = { actual_vs_no_trade: string; realised_t_pnl: string; extra_position_effect: string;
  max_drawdown_yuan: string; max_drawdown_pct_of_snapshot_assets: string | null; hindsight_optimal_pnl: string;
  hindsight_quantity: number | null;
  fill_validation: { checked: number; within_range: number }; notice: string;
  items: { symbol: string; source?: string; minute_count: number; actual_vs_no_trade: string | null;
    realised_t_pnl: string; extra_position_effect: string | null; hindsight_optimal_pnl: string | null }[] }
type Panel = 'chart' | 'board' | 'flow' | 'news' | 'signal'
type LayoutMode = 'side' | 'strip' | 'grid'
type ChartPeriod = '1m' | '5m' | '15m' | '30m' | '60m' | '1d' | '1w'
export type BoardSearchOption = { code: string; name: string; pct?: number | null }
const PANEL_LABEL: Record<Panel, string> = { chart: '个股分时', board: '关联板块', flow: '资金流向', news: '关联新闻', signal: '做T观察' }
const defaults: Record<Panel, boolean> = { chart: true, board: true, flow: true, news: true, signal: true }

/** Resolve a board name/code against both remote search results and local options. */
export function resolveBoardSearchOption(rawValue: string, remote: BoardSearchOption[], local: BoardSearchOption[]) {
  const raw = rawValue.trim()
  if (!raw) return undefined
  const code = raw.match(/(?:BK\d{4}|\d{6}(?:\.(?:TI|SH|SZ))?)/i)?.[0]?.toUpperCase()
  const normalizedCode = code && /^\d{6}$/.test(code) ? `${code}.TI` : code
  const candidates = [...remote, ...local]
    .filter((option, index, all) => all.findIndex(item => item.code === option.code) === index)
  return candidates.find(option => option.code.toUpperCase() === normalizedCode || option.name === raw || raw.includes(option.code))
    || candidates.find(option => option.name.includes(raw) || raw.includes(option.name))
}

/**
 * The API owns board search semantics (including compound Chinese terms).
 * Keep this helper deliberately presentation-only so a valid remote result is
 * never discarded by a stricter client-side substring check.
 */
export function visibleBoardSearchMatches(rawValue: string, remote: BoardSearchOption[], limit = 8) {
  return rawValue.trim() ? remote.slice(0, limit) : []
}

function usableBoardName(name?: string | null) {
  const text = String(name || '').trim()
  return Boolean(text) && !/(季报|年报|中报|首亏|预亏|预增|扭亏|公告|减持|增持|重组|摘帽)/.test(text)
}

async function json<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: 'include' })
  const body = await response.json()
  if (!response.ok) throw new Error(body.detail || `HTTP ${response.status}`)
  return body as T
}
function marketDay() {
  const day = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }))
  while (day.getDay() === 0 || day.getDay() === 6) day.setDate(day.getDate() - 1)
  return day.toLocaleDateString('en-CA')
}
function tradingNow() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }))
  const m = now.getHours() * 60 + now.getMinutes()
  return now.getDay() > 0 && now.getDay() < 6 && ((m >= 570 && m <= 690) || (m >= 780 && m <= 900))
}
const pct = (n?: number | null) => n == null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(2)}%`
const price = (n?: number | null) => n == null ? '—' : n.toFixed(3)
const dateOf = (s: string) => s.slice(0, 10)
function quoteDate(item?: Holding) {
  const t = item?.market_timestamp
  if (typeof t === 'number') return new Date(t).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })
  return typeof t === 'string' ? t.slice(0, 10) : ''
}
function isWeekday(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const weekday = new Date(`${day}T12:00:00+08:00`).getDay()
  return weekday > 0 && weekday < 6
}
function loadVisible(): Record<Panel, boolean> {
  try { return { ...defaults, ...JSON.parse(localStorage.getItem('portfolio-terminal-visible') || '{}') } }
  catch { return defaults }
}
function loadObject<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) || '') as T } catch { return fallback }
}
function previousWeekdays(day: string, count: number): string[] {
  const date = new Date(`${day}T12:00:00+08:00`)
  const out: string[] = []
  while (out.length < count) {
    date.setDate(date.getDate() - 1)
    if (date.getDay() !== 0 && date.getDay() !== 6) out.push(date.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }))
  }
  return out
}

function weeklyRows(rows: { date: string; open: number; high: number; low: number; close: number; volume?: number }[]): Bar[] {
  const grouped = new Map<string, Bar>()
  for (const row of rows) {
    const date = String(row.date || '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    const parsed = new Date(`${date}T12:00:00+08:00`)
    const weekday = parsed.getUTCDay()
    const monday = new Date(parsed)
    monday.setUTCDate(monday.getUTCDate() - (weekday === 0 ? 6 : weekday - 1))
    const key = monday.toISOString().slice(0, 10)
    const existing = grouped.get(key)
    if (!existing) grouped.set(key, { datetime: key, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume })
    else {
      existing.high = Math.max(existing.high, row.high)
      existing.low = Math.min(existing.low, row.low)
      existing.close = row.close
      existing.volume = (existing.volume || 0) + (row.volume || 0)
    }
  }
  return [...grouped.values()].sort((a, b) => a.datetime.localeCompare(b.datetime))
}

function TimeChart({ rows, title, color, height, multiDay = false, previousCloses = {}, trades = [] }: {
  rows: Bar[]; title: string; color: string; height: number; multiDay?: boolean;
  previousCloses?: Record<string, number | null>; trades?: Trade[]
}) {
  const ref = useRef<HTMLDivElement>(null)
  const zoomRef = useRef<{ start: number; end: number } | null>(null)
  const [expanded, setExpanded] = useState(false)
  const effectiveHeight = expanded ? Math.max(620, window.innerHeight - 150) : height
  useEffect(() => { zoomRef.current = null }, [title])
  useEffect(() => {
    if (!ref.current || !rows.length) return
    const chart = echarts.init(ref.current)
    const labels = rows.map(row => row.datetime.slice(0, 16))
    const prices = rows.map(row => Number(row.close))
    chart.setOption({
      animation: false, backgroundColor: 'transparent',
      grid: [{ left: 55, right: 18, top: 12, bottom: 65 }, { left: 55, right: 18, top: effectiveHeight - 42, bottom: 28 }],
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'cross', label: { backgroundColor: '#223047' } },
        backgroundColor: '#101a2a', borderColor: '#4b5b76', textStyle: { color: '#e8eef8', fontSize: 12 },
        formatter: (params: unknown) => {
          const first = Array.isArray(params) ? params[0] as { dataIndex?: number } : null
          const i = first?.dataIndex
          const row = i == null ? null : rows[i]
          if (!row) return ''
          const reference = previousCloses[dateOf(row.datetime)] ?? rows.slice(0, i).reverse()
            .find(previous => dateOf(previous.datetime) !== dateOf(row.datetime))?.close
          const delta = reference ? row.close - reference : null
          const change = reference ? delta! / reference * 100 : null
          const volume = row.volume == null ? '—' : Number(row.volume).toLocaleString('zh-CN')
          const amount = row.amount == null ? '—' : Number(row.amount).toLocaleString('zh-CN', { maximumFractionDigits: 0 })
          return `<b>${row.datetime.slice(0, 16)}</b><br/>最新 ${row.close.toFixed(3)}<br/>涨跌 ${delta == null ? '—' : delta.toFixed(3)} · 涨幅 ${pct(change)}<br/>最高 ${row.high.toFixed(3)} · 最低 ${row.low.toFixed(3)}<br/>成交量 ${volume}<br/>成交额 ${amount}`
        },
      },
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      xAxis: [
        { type: 'category', data: labels, boundaryGap: false, axisLabel: { color: '#9ca3af', formatter: (v: string) => multiDay ? v.slice(5, 16) : v.slice(11, 16), hideOverlap: true }, axisLine: { lineStyle: { color: '#394354' } } },
        { type: 'category', gridIndex: 1, data: labels, boundaryGap: false, axisLabel: { show: false } },
      ],
      yAxis: [{ type: 'value', scale: true, axisLabel: { color: '#9ca3af' }, splitLine: { lineStyle: { color: '#273243' } } },
        { type: 'value', gridIndex: 1, scale: true, axisLabel: { show: false }, splitLine: { show: false } }],
      dataZoom: [{ type: 'inside', xAxisIndex: [0, 1], start: zoomRef.current?.start ?? (multiDay ? 75 : 0), end: zoomRef.current?.end ?? 100, zoomOnMouseWheel: true, moveOnMouseWheel: true },
        { type: 'slider', xAxisIndex: [0, 1], bottom: 0, height: 17, start: zoomRef.current?.start ?? (multiDay ? 75 : 0), end: zoomRef.current?.end ?? 100 }],
      series: [{ name: '价格', type: 'line', data: prices, showSymbol: false, lineStyle: { width: 2, color }, itemStyle: { color }, areaStyle: { color, opacity: 0.08 }, connectNulls: false,
        markPoint: { symbolSize: 24, data: trades.filter(trade => labels.includes(`${trade.trade_date} ${trade.trade_time}`))
          .map(trade => ({ name: trade.side === 'buy' ? '买入' : '卖出',
            coord: [`${trade.trade_date} ${trade.trade_time}`, Number(trade.price)],
            value: trade.side === 'buy' ? '买' : '卖',
            itemStyle: { color: trade.side === 'buy' ? '#ef5350' : '#24ba91' },
            label: { color: '#fff', fontSize: 11, fontWeight: 'bold' },
            tooltip: { formatter: `${trade.trade_time} ${trade.side === 'buy' ? '买入' : '卖出'} ${trade.quantity} @${trade.price} · 手续费 ${trade.commission} · ${trade.verified ? '已核验' : '用户记录待核对'}` },
          })) } },
        { name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: rows.map(row => row.volume || 0), itemStyle: { color: '#4b647d' }, barMaxWidth: 3 }],
    })
    chart.on('datazoom', () => {
      const zoom = (chart.getOption() as { dataZoom?: { start?: number; end?: number }[] }).dataZoom?.[0]
      if (zoom?.start != null && zoom.end != null) zoomRef.current = { start: zoom.start, end: zoom.end }
    })
    const resize = new ResizeObserver(() => chart.resize())
    resize.observe(ref.current)
    return () => { resize.disconnect(); chart.dispose() }
  }, [rows, color, effectiveHeight, multiDay, previousCloses, trades])
  if (!rows.length) return <div style={{ height }} className="flex items-center justify-center text-xs text-muted">{title}暂无该日真实分钟数据</div>
  return <div className={expanded ? 'fixed inset-4 z-[1000] rounded-lg border border-border bg-base p-3 shadow-2xl' : 'relative w-full'}>
    <div className="mb-1 flex items-center justify-between text-[11px] text-muted">
      <span>{title} · 鼠标滚轮缩放，拖动底部滑块浏览</span>
      <button type="button" onClick={() => setExpanded(value => !value)} className="rounded border border-border px-2 py-0.5 text-accent hover:bg-elevated">
        {expanded ? '退出放大' : '放大查看'}
      </button>
    </div>
    <div ref={ref} role="img" aria-label={`${title}可缩放分时图`} style={{ height: effectiveHeight }} className="w-full" />
  </div>
}

function Detail({ item, day, latestBars, minuteSource, news, visible, trades, linkedBoardCode, linkedBoardName: persistedBoardName, boardOptions, onLinkedBoardChange }: {
  item: Holding; day: string; latestBars: Bar[]; minuteSource?: string; news: News['items']; visible: Record<Panel, boolean>; trades: Trade[]
  linkedBoardCode?: string; linkedBoardName?: string; boardOptions: { code: string; name: string; pct?: number | null }[]; onLinkedBoardChange: (code: string, name?: string) => void
}) {
  const [flowScope, setFlowScope] = useState<'linked' | 'market'>('linked')
  const [chartPeriod, setChartPeriod] = useState<ChartPeriod>('1m')
  const [boardSearch, setBoardSearch] = useState('')
  const [boardChoiceError, setBoardChoiceError] = useState('')
  const boardListId = `linked-board-${item.symbol.replace(/\W/g, '-')}`
  const boardSearchQuery = useQuery({
    queryKey: ['linked-board-search', boardSearch.trim()],
    queryFn: () => json<{ items: { code: string; name: string; pct?: number | null }[] }>(`${PUBLIC_API}/fund-flow/sectors?q=${encodeURIComponent(boardSearch.trim())}&limit=20`),
    enabled: boardSearch.trim().length >= 1, staleTime: 60_000,
  })
  const boardSuggestions = useMemo(() => {
    const remote = boardSearchQuery.data?.items || []
    if (remote.length) return remote.slice(0, 8)
    const query = boardSearch.trim().toLowerCase()
    return boardOptions.filter(option => `${option.name} ${option.code}`.toLowerCase().includes(query)).slice(0, 8)
  }, [boardSearch, boardSearchQuery.data?.items, boardOptions])
  useEffect(() => {
    const selected = boardOptions.find(option => option.code === linkedBoardCode)
    const name = selected?.name || persistedBoardName
    setBoardSearch(name && linkedBoardCode ? `${name} (${linkedBoardCode})` : '')
    setBoardChoiceError('')
    // 搜索结果可能来自完整远程目录，而不是前端缓存的首批目录；
    // 不能因为本地目录没有该代码就清空用户刚选中的真实板块。
  }, [item.symbol, linkedBoardCode, persistedBoardName, boardOptions])
  const applyBoardSearch = () => {
    const raw = boardSearch.trim()
    if (!raw) { onLinkedBoardChange(''); setBoardChoiceError(''); return }
    // 搜索结果来自统一板块目录，不一定已经出现在“当前持仓板块”列表。
    // 应用时必须同时匹配远程搜索结果，否则输入名称虽能搜到，下方仍会提示未找到。
    const match = resolveBoardSearchOption(raw, boardSearchQuery.data?.items || [], boardOptions)
    if (!match) { setBoardChoiceError('未找到该板块，请输入名称、BK 代码或同花顺指数代码'); return }
    onLinkedBoardChange(match.code, match.name); setBoardSearch(`${match.name} (${match.code})`); setBoardChoiceError('')
  }
  const isLatest = day === (quoteDate(item) || marketDay())
  const selectedMinute = useQuery({ queryKey: ['portfolio-selected-minute', item.symbol, day],
    queryFn: () => json<{ rows: Bar[]; source: string }>(`${API}/portfolio/minute/${item.symbol}?trade_date=${day}`),
    enabled: !isLatest || !latestBars.length, staleTime: 60_000, refetchInterval: isLatest && !latestBars.length && tradingNow() ? 60_000 : false })
  const board = useQuery({ queryKey: ['portfolio-board-widget', item.symbol, day],
    queryFn: async () => {
      const legacy = await json<Board>(`${API}/portfolio/board/${item.symbol}?trade_date=${day}`)
      // 当前交易日的关联板块曲线统一走 TickFlow/Fuyao 适配层；历史日期保留
      // 原接口的真实历史结果，避免把“当前板块成分快照”混入历史回放。
      if (!isLatest || !legacy.board?.code) return legacy
      try {
        const impact = await fetchPortfolioBoardImpact({ name: legacy.board.name, code: legacy.board.code, source: legacy.source })
        const rows = (impact.rows || []).map(row => ({
          datetime: row.datetime || row.time || '',
          open: row.close ?? null,
          close: row.close ?? 0,
          high: row.close ?? 0,
          low: row.close ?? 0,
          volume: undefined,
          amount: row.amount ?? null,
        })).filter(row => row.datetime && Number.isFinite(Number(row.close)))
        const flow = (impact.flow || []).map(row => ({ datetime: row.datetime || row.time || '', main_yi: row.main_yi ?? 0 }))
        return {
          ...legacy,
          board: impact.board ? { name: impact.board.name || legacy.board.name, code: impact.board.code || legacy.board.code } : legacy.board,
          rows: rows.length ? rows : legacy.rows,
          flow: flow.length ? flow : legacy.flow,
          flow_status: impact.flow_status || legacy.flow_status,
          source: rows.length ? (impact.source || legacy.source) : legacy.source,
          last_market_time: rows.length ? (impact.last_market_time || legacy.last_market_time) : legacy.last_market_time,
        }
      } catch {
        // 统一板块服务不可用时保留旧接口的真实结果，并由来源文字提示回退。
        return legacy
      }
    },
    staleTime: 30_000, refetchInterval: isLatest && tradingNow() ? 60_000 : false })
  const fuyaoBoard = Boolean(linkedBoardCode && /\.TI$/i.test(linkedBoardCode))
  const linkedBoardPeriod = fuyaoBoard || chartPeriod === '1d' || chartPeriod === '1w' ? 'daily' : chartPeriod
  const linkedBoardName = boardOptions.find(option => option.code === linkedBoardCode)?.name || persistedBoardName || item.board?.name || ''
  const linkedBoard = useQuery({ queryKey: ['portfolio-linked-board-widget', linkedBoardCode, day, linkedBoardPeriod], queryFn: () =>
    json<{ name: string; rows: { time: string; close: number; high: number; low: number; volume: number }[]; source: string; latest_time: string }>(
      `${PUBLIC_API}/fund-flow/sector-kline?sector=${encodeURIComponent(linkedBoardCode || '')}&name=${encodeURIComponent(linkedBoardName)}&period=${linkedBoardPeriod}`),
    enabled: !!linkedBoardCode, staleTime: 30_000, refetchInterval: isLatest && tradingNow() ? 60_000 : false })
  const selectedFlow = useQuery({ queryKey: ['portfolio-selected-flow', flowScope, linkedBoardCode],
    queryFn: () => json<{ rows: { time: string; main: number }[]; source: string; latest_time: string }>(
      `${PUBLIC_API}/fund-flow/live${flowScope === 'linked' && linkedBoardCode ? `?sector=${encodeURIComponent(linkedBoardCode)}` : ''}`),
    enabled: flowScope === 'market' || !!linkedBoardCode, staleTime: 30_000,
    refetchInterval: isLatest && tradingNow() ? 60_000 : false })
  const marketOverview = useQuery({ queryKey: ['portfolio-market-overview', day],
    queryFn: () => json<MarketOverviewBrief>('/quant/api/overview/market'),
    staleTime: 30_000, refetchInterval: isLatest && tradingNow() ? 30_000 : false })
  const history = useQuery({ queryKey: ['portfolio-minute-range', item.symbol],
    queryFn: () => api.klineMinuteRange(item.symbol, 20), staleTime: 60_000 })
  const dailyHistory = useQuery({ queryKey: ['portfolio-daily-range', item.symbol],
    queryFn: () => api.klineDaily(item.symbol, 260), enabled: chartPeriod === '1d' || chartPeriod === '1w', staleTime: 5 * 60_000 })
  const [requestedDays, setRequestedDays] = useState(1)
  const requestedDates = useMemo(() => previousWeekdays(day, requestedDays - 1), [day, requestedDays])
  const fetchedHistory = useQuery({ queryKey: ['portfolio-history-days', item.symbol, day, requestedDays],
    queryFn: async () => {
      const available = new Set((history.data?.sessions || []).map(session => session.date))
      const sessions: { date: string; rows: Bar[] }[] = []
      let failed = 0
      for (const date of requestedDates) {
        if (available.has(date)) continue
        try {
          const result = await json<{ rows: Bar[] }>(`${API}/portfolio/minute/${item.symbol}?trade_date=${date}`)
          if (result.rows.length) sessions.push({ date, rows: result.rows })
        } catch { failed++ }
      }
      return { sessions, failed }
    },
    enabled: requestedDays > 1 && history.isSuccess, staleTime: 5 * 60_000 })
  const stockRows = isLatest && latestBars.length ? latestBars : selectedMinute.data?.rows || []
  const sessions = history.data?.sessions || []
  const previousCloses = useMemo(() => {
    const byDate: Record<string, number | null> = {}
    for (const session of sessions) byDate[session.date] = session.prev_close
    if (isLatest && item.prev_close != null) byDate[day] = item.prev_close
    return byDate
  }, [sessions, isLatest, item.prev_close, day])
  const historyRows = useMemo(() => {
    const byDate = new Map<string, Bar[]>()
    for (const session of sessions) byDate.set(session.date, session.rows)
    for (const session of fetchedHistory.data?.sessions || []) byDate.set(session.date, session.rows)
    if (stockRows.length) byDate.set(day, stockRows)
    const selectedDates = new Set([day, ...requestedDates])
    return [...byDate].filter(([date]) => selectedDates.has(date)).sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([, rows]) => rows)
  }, [sessions, fetchedHistory.data?.sessions, stockRows, day, requestedDates])
  const chartRows = useMemo(() => {
    if (chartPeriod === '1d') return (dailyHistory.data?.rows || []).map(row => ({ datetime: row.date, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume }))
    if (chartPeriod === '1w') return weeklyRows(dailyHistory.data?.rows || [])
    const sourceRows = chartPeriod === '1m' ? historyRows : stockRows
    if (chartPeriod === '1m') return sourceRows
    const period = Number(chartPeriod.slice(0, -1))
    const input: MinuteKlineRow[] = sourceRows.map(row => ({ datetime: row.datetime, open: row.close, high: row.high, low: row.low, close: row.close, volume: row.volume || 0, amount: row.amount ?? null }))
    return resampleMinutes(input, period).map(row => ({ datetime: row.date, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume }))
  }, [chartPeriod, dailyHistory.data?.rows, historyRows, stockRows])
  const latestTechnical = dailyHistory.data?.rows?.at(-1) as (KlineRow & Record<string, unknown>) | undefined
  const technicalItems = latestTechnical ? [
    ['RSI14', latestTechnical.rsi_14, (value: unknown) => Number(value).toFixed(1)],
    ['MACD柱', latestTechnical.macd_hist, (value: unknown) => Number(value).toFixed(3)],
    ['KDJ-J', latestTechnical.kdj_j, (value: unknown) => Number(value).toFixed(1)],
    ['布林位置', latestTechnical.boll_position, (value: unknown) => `${(Number(value) * 100).toFixed(1)}%`],
    ['ATR%', latestTechnical.atr_pct, (value: unknown) => `${(Number(value) * 100).toFixed(2)}%`],
    ['量比', latestTechnical.vol_ratio_5d, (value: unknown) => `${Number(value).toFixed(2)}x`],
  ] as const : []
  const technicalRegime = latestTechnical && [latestTechnical.close, latestTechnical.ma20, latestTechnical.ma60].every(value => Number.isFinite(Number(value)))
    ? Number(latestTechnical.close) >= Number(latestTechnical.ma20) && Number(latestTechnical.ma20) >= Number(latestTechnical.ma60)
      ? { label: '偏牛结构', cls: 'text-bull' }
      : Number(latestTechnical.close) <= Number(latestTechnical.ma20) && Number(latestTechnical.ma20) <= Number(latestTechnical.ma60)
        ? { label: '偏熊结构', cls: 'text-bear' }
        : { label: '均线震荡', cls: 'text-warning' }
    : { label: '不可用', cls: 'text-muted' }
  const autoBoardName = usableBoardName(board.data?.board?.name) ? board.data?.board?.name : usableBoardName(item.board?.name) ? item.board?.name : undefined
  const boardName = linkedBoard.data?.name || autoBoardName || '关联行业板块待绑定'
  const boardCode = linkedBoardCode || board.data?.board?.code || ''
  const boardMembers = useQuery({ queryKey: ['portfolio-board-members', boardCode, boardName],
    queryFn: () => json<BoardMemberQuotes>(`${PUBLIC_API}/fund-flow/sector-member-quotes?sector=${encodeURIComponent(boardCode)}&name=${encodeURIComponent(boardName)}&limit=100`),
    enabled: !!boardCode, staleTime: 5 * 60_000, refetchInterval: isLatest && tradingNow() ? 60_000 : false })
  const boardRows = linkedBoardCode
    ? chartPeriod === '1w'
      ? weeklyRows((linkedBoard.data?.rows || []).map(row => ({ date: row.time, open: row.close, high: row.high, low: row.low, close: row.close, volume: row.volume })))
      : (linkedBoard.data?.rows || []).map(row => ({ ...row, datetime: row.time }))
    : chartPeriod === '1m' && autoBoardName ? (board.data?.rows || []) : []
  const flow = linkedBoardCode ? undefined : board.data?.flow?.at(-1)
  const relatedNews = usableBoardName(boardName) ? news.filter(row => row.sector_names?.some(name => name === boardName || name.includes(boardName) || boardName.includes(name))).slice(0, 5) : []
  const last = stockRows.at(-1), first = stockRows[0], bLast = boardRows.at(-1), bFirst = boardRows[0]
  const stockMove = first && last ? (last.close / first.close - 1) * 100 : null
  const boardMove = bFirst && bLast ? (bLast.close / bFirst.close - 1) * 100 : null
  const recent = stockRows.slice(-20)
  const nearHigh = !!last && recent.length > 0 && last.close >= Math.max(...recent.map(row => row.high)) * .998
  const observation = !last ? '数据不足，暂无做T观察' : boardMove == null ? '板块分钟行情未取得，暂不判断联动'
    : stockMove != null && stockMove > 0 && boardMove > 0 && nearHigh ? '个股与板块同步走强，接近近20分钟高点；留意回落风险'
      : stockMove != null && stockMove < 0 && boardMove < 0 ? '个股与板块同步走弱；等待企稳确认'
        : '个股与板块未形成同步突破；等待下一分钟确认'
  const marketReason = marketOverview.data?.breadth && marketOverview.data.breadth.up != null && marketOverview.data.breadth.down != null
    ? `市场上涨 ${marketOverview.data.breadth.up}、下跌 ${marketOverview.data.breadth.down}${marketOverview.data.limit ? `，涨停 ${marketOverview.data.limit.limit_up ?? 0}、炸板 ${marketOverview.data.limit.broken ?? 0}` : ''}`
    : '市场广度和涨跌停数据未取得'
  const impact = !last
    ? { label: '无法判断', tone: 'text-muted', reasons: ['分钟行情不足'] }
    : boardMove == null
      ? { label: '无法判断', tone: 'text-muted', reasons: ['关联板块分钟行情不可用'] }
      : stockMove != null && stockMove > 0 && boardMove > 0 && !nearHigh
        ? { label: '偏利好', tone: 'text-bull', reasons: ['个股与板块同步走强', marketReason, selectedFlow.data?.rows?.length ? '资金流有可核对记录' : '资金流数据未取得'] }
        : stockMove != null && stockMove < 0 && boardMove < 0
          ? { label: '风险偏高', tone: 'text-bear', reasons: ['个股与板块同步走弱', marketReason, '需等待支撑和量价确认'] }
          : { label: '观望', tone: 'text-warning', reasons: [nearHigh ? '个股接近近端高点，警惕冲高回落' : '个股与板块未形成同步突破', marketReason, selectedFlow.data?.rows?.length ? '资金流可继续观察' : '资金流数据未取得'] }
  const averageVolume = recent.length > 1 ? recent.slice(0, -1).reduce((sum, row) => sum + Number(row.volume || 0), 0) / (recent.length - 1) : 0
  const memberRows = (boardMembers.data?.items || []).map(member => ({ member, quote: boardMembers.data?.quotes?.[member.symbol] })).filter(row => row.quote?.change_pct != null)
  const leader = [...memberRows].sort((a, b) => Number(b.quote?.change_pct) - Number(a.quote?.change_pct))[0]
  const memberAvg = memberRows.length ? memberRows.reduce((sum, row) => sum + Number(row.quote?.change_pct || 0), 0) / memberRows.length : null
  const memberBroken = memberRows.filter(row => row.quote?.signal_broken_limit_up === true).length
  const impactFactors = [
    { label: '个股/板块', value: boardMove == null || stockMove == null ? '数据缺失' : `${pct(stockMove)} / ${pct(boardMove)}` },
    { label: '量价', value: !last || !averageVolume ? '数据缺失' : `${nearHigh ? '接近近端高点' : '未接近高点'} · 量比 ${(Number(last.volume || 0) / averageVolume).toFixed(2)}x` },
    { label: '资金', value: selectedFlow.data?.rows?.length ? `已取得 · ${selectedFlow.data.source}` : '数据缺失' },
    { label: '新闻', value: relatedNews.length ? `${relatedNews.length} 条可核对` : '暂无可核对新闻' },
    { label: '龙头/炸板', value: leader
      ? `${leader.member.name} ${pct(leader.quote?.change_pct)} · 炸板 ${memberBroken}`
      : '板块成分报价未取得' },
    { label: '涨停/炸板', value: marketOverview.data?.limit
      ? `${marketOverview.data.limit.limit_up ?? 0} / ${marketOverview.data.limit.broken ?? 0} · 最高连板 ${marketOverview.data.limit.max_boards ?? 0}`
      : '市场数据未取得' },
    { label: '成分情绪', value: memberAvg == null ? '板块成分报价未取得' : `均值 ${pct(memberAvg)} · ${memberRows.length} 只` },
    { label: '指数环境', value: marketOverview.data?.indices?.length
      ? marketOverview.data.indices.filter(index => index.change_pct != null).slice(0, 3).map(index => `${index.name} ${pct(index.change_pct)}`).join(' · ')
      : '市场数据未取得' },
  ]
  return <div className="min-w-0 space-y-1.5">
    <header className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-base/70 px-2 py-1">
      <div><b className="text-sm">{item.name}</b><span className="ml-2 text-xs text-muted">{item.symbol}</span>
        <span className="ml-2 text-xs text-accent">{price(item.price)}</span>
        <span className={`ml-2 text-xs ${Number(item.change_pct) >= 0 ? 'text-bull' : 'text-bear'}`}>{pct(item.change_pct)}</span></div>
      <div className="flex flex-wrap items-center justify-end gap-1"><label className="text-xs text-muted">关联板块
          <span className="relative ml-1 inline-block"><input aria-label={`${item.name}关联板块搜索`} list={boardListId} value={boardSearch} onChange={event => { setBoardSearch(event.target.value); setBoardChoiceError('') }} onKeyDown={event => { if (event.key === 'Enter') applyBoardSearch() }} placeholder="输入名称或板块/指数代码" className="w-52 rounded border border-border bg-base px-1 py-0.5 text-[11px]" />
          {!!boardSearch.trim() && !!boardSuggestions.length && <span className="absolute left-0 top-full z-50 mt-1 block max-h-48 w-72 overflow-auto rounded border border-border bg-surface p-1 shadow-2xl">{boardSuggestions.map(option => <button type="button" key={option.code} onClick={() => { setBoardSearch(`${option.name} (${option.code})`); onLinkedBoardChange(option.code, option.name); setBoardChoiceError('') }} className="block w-full px-2 py-1 text-left text-[11px] hover:bg-elevated"><b>{option.name}</b><span className="ml-2 font-mono text-muted">{option.code}</span>{option.pct != null && <span className={`float-right ${option.pct >= 0 ? 'text-bull' : 'text-bear'}`}>{option.pct > 0 ? '+' : ''}{option.pct}%</span>}</button>)}</span>}
        </span><datalist id={boardListId}>{boardOptions.map(option => <option key={option.code} value={`${option.name} (${option.code})`} />)}</datalist></label>
        <button type="button" onClick={applyBoardSearch} className="rounded border border-border px-1.5 py-0.5 text-[11px] text-accent">应用</button>
        <button type="button" onClick={() => { setBoardSearch(''); onLinkedBoardChange(''); setBoardChoiceError('') }} className="px-1 text-[11px] text-muted">自动</button>
        <span className="text-[11px] text-muted">{item.holding_source ? `已录入 ${item.quantity ?? '—'} 股/份` : item.holding_source !== undefined ? '持仓未核实' : '监控标的 · 持仓未核实'}</span>
        {boardChoiceError && <span className="basis-full text-right text-[10px] text-danger">{boardChoiceError}</span>}</div>
    </header>
    {visible.chart && <section className="rounded border border-border bg-base/50 p-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1 px-1 text-xs"><b>{chartPeriod === '1d' || chartPeriod === '1w' ? '个股K线' : '个股分时'} · {day}</b>
        <div className="flex flex-wrap items-center gap-1"><span className="text-muted">周期</span>{(['1m', '5m', '15m', '30m', '60m', '1d', '1w'] as const).map(period =>
          <button key={period} type="button" onClick={() => setChartPeriod(period)} className={`rounded px-1 py-0.5 ${chartPeriod === period ? 'bg-accent/20 text-accent' : 'text-muted hover:bg-elevated'}`}>{period === '1d' ? '日K' : period === '1w' ? '周K' : period}</button>)}
          {chartPeriod === '1m' && <><span className="ml-1 text-muted">历史范围</span>{([1, 5, 10, 20] as const).map(n =>
            <button key={n} type="button" onClick={() => setRequestedDays(n)} className={`rounded px-1 py-0.5 ${requestedDays === n ? 'bg-accent/20 text-accent' : 'text-muted hover:bg-elevated'}`}>{n}日</button>)}</>}</div></div>
      <TimeChart rows={chartRows} title={`${item.name} · ${chartPeriod}`} color="#5aaaff" height={260} multiDay={chartPeriod === '1m' && historyRows.length > stockRows.length} previousCloses={previousCloses} trades={chartPeriod === '1m' ? trades : []} />
      <p className="px-1 text-[11px] text-muted">滚轮缩放 · 拖动下方时间条浏览 · 鼠标悬停看具体信息 · {chartPeriod === '1m' ? `已有 ${new Set(historyRows.map(row => dateOf(row.datetime))).size} 个交易日 · 选中日 ${stockRows.length} 根` : `${chartRows.length} 根真实${chartPeriod === '1d' ? '日K' : chartPeriod === '1w' ? '周K' : chartPeriod}数据`} · {chartRows.at(-1)?.datetime || '暂无时间'} · {chartPeriod === '1d' || chartPeriod === '1w' ? (dailyHistory.data?.source || '来源未标注') : (isLatest ? (minuteSource || selectedMinute.data?.source || '来源未标注') : (selectedMinute.data?.source || minuteSource || '读取中'))}</p>
      {(chartPeriod === '1d' || chartPeriod === '1w') && <div className="grid grid-cols-3 gap-1 rounded border border-border/70 bg-elevated/35 p-1.5 text-[10px] sm:grid-cols-7">
        <div className="rounded bg-base/50 px-1.5 py-1"><span className="text-muted">牛熊结构</span><br /><b className={technicalRegime.cls}>{technicalRegime.label}</b></div>
        {technicalItems.map(([label, raw, format]) => <div key={label} className="rounded bg-base/50 px-1.5 py-1"><span className="text-muted">{label}</span><br /><b className="font-mono">{raw == null || !Number.isFinite(Number(raw)) ? '不可用' : format(raw)}</b></div>)}
        {!technicalItems.length && <span className="col-span-full text-muted">当前日K未返回技术指标，不能用价格曲线替代指标。</span>}
      </div>}
      {(chartPeriod === '1d' || chartPeriod === '1w') && dailyHistory.isError && <p className="px-1 text-[11px] text-warning">日K/周K读取失败，请检查当前数据源权限。</p>}
      {history.isError && <p className="px-1 text-[11px] text-warning">跨日缓存读取失败；仍可按日期查看单日。</p>}
      {fetchedHistory.isFetching && <p className="px-1 text-[11px] text-accent">正在按数据源权限补取历史分钟K…</p>}
      {!!fetchedHistory.data?.failed && <p className="px-1 text-[11px] text-warning">{fetchedHistory.data.failed} 个候选日期读取失败，曲线仅展示成功取得的真实数据。</p>}
    </section>}
    {visible.board && <section className="rounded border border-border bg-base/50 p-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1 px-1 text-xs"><b>{boardName} · {fuyaoBoard || chartPeriod === '1d' || chartPeriod === '1w' ? '板块日K' : '板块分时'}</b><span className="text-muted">{linkedBoard.data?.source || board.data?.source || '数据源待确认'}</span></div>
      <TimeChart rows={boardRows} title={boardName} color="#e3a54d" height={150} />
      <p className="px-1 text-[11px] text-muted">区间涨跌 {pct(boardMove)} · {linkedBoard.data?.latest_time || board.data?.last_market_time || '暂无时间'}；{linkedBoardCode ? `自选板块 ${linkedBoardCode}` : autoBoardName ? '自动关联行业板块' : '请先选择真实行业/指数板块'}{fuyaoBoard ? ' · 扶摇当前仅提供板块日K' : ''}</p>
      {linkedBoard.isError && <p className="px-1 text-[11px] text-warning">板块行情暂不可用：{linkedBoard.error instanceof Error ? linkedBoard.error.message : '数据源未返回曲线'}。当前不使用个股K线替代板块曲线。</p>}
      {board.isError && !linkedBoardCode && <p className="px-1 text-[11px] text-warning">自动关联板块读取失败：{board.error instanceof Error ? board.error.message : '数据源未返回曲线'}。</p>}
    </section>}
    <div className="grid gap-1.5 lg:grid-cols-2">
      {visible.flow && <section className="rounded border border-border bg-base/50 p-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-1"><b>资金流向</b><select aria-label="资金流向范围" value={flowScope} onChange={event => setFlowScope(event.target.value as 'linked' | 'market')} className="rounded border border-border bg-base px-1 py-0.5"><option value="linked">关联板块</option><option value="market">全市场</option></select></div>
        <p className="mt-1">主力净流 {selectedFlow.data?.latest_time?.slice(0, 10) === day && selectedFlow.data.rows.length
          ? `${selectedFlow.data.rows.at(-1)!.main.toFixed(2)} 亿` : flowScope === 'linked' && !linkedBoardCode && flow ? `${flow.main_yi.toFixed(2)} 亿` : '数据源未接入或该日期无数据'}</p>
        <p className="text-[11px] text-muted">{selectedFlow.data?.source || board.data?.source || '独立资金流供应商'} · {selectedFlow.data?.latest_time || flow?.datetime || '暂无更新时间'}</p>
        <Link to="/fund-flow" className="text-accent">查看完整资金走势 ↗</Link></section>}
      {visible.signal && <section className="rounded border border-border bg-base/50 p-2 text-xs"><b>做T观察</b>
        <p className="mt-1">{observation}</p><p className="text-[11px] text-muted">依据截至 {last?.datetime || '—'} 的分钟价和板块走势；下一分钟可能失效。非买卖指令。</p></section>}
    </div>
    <section className="rounded border border-border bg-base/50 p-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2"><b>持仓影响评估</b><span className={`font-medium ${impact.tone}`}>{impact.label}</span></div>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted"><span>个股区间 {pct(stockMove)}</span><span>板块区间 {pct(boardMove)}</span><span>关联板块 {boardName}</span><span>新闻 {relatedNews.length ? `${relatedNews.length} 条` : '暂无'}</span></div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-muted sm:grid-cols-3">{impactFactors.map(factor => <span key={factor.label}><b className="text-secondary">{factor.label}：</b>{factor.value}</span>)}</div>
      <p className="mt-1 text-[11px] text-secondary">依据：{impact.reasons.join('；')}。该结论只描述当前数据对手工持仓的影响，不替代交易决定。</p>
    </section>
    {visible.news && <section className="rounded border border-border bg-base/50 p-2 text-xs"><b>{boardName} · 关联新闻</b>
      {relatedNews.length ? relatedNews.map(row => <a key={row.url} href={row.url} target="_blank" rel="noopener noreferrer"
        className="mt-1 block truncate text-accent" title={row.title}>{row.bias} · {row.title} · {row.source}</a>)
        : <p className="mt-1 text-muted">暂无可核对的板块关联新闻</p>}</section>}
  </div>
}

function BoardDetail({ code, day, news, visible, onSelectSymbol }: { code: string; day: string; news: News['items']; visible: Record<Panel, boolean>; onSelectSymbol: (symbol: string) => void }) {
  const fuyaoBoard = /\.TI$/i.test(code)
  const quote = useQuery({ queryKey: ['portfolio-custom-board', code], queryFn: () =>
    json<{ name: string; rows: { time: string; close: number; high: number; low: number; volume: number }[]; source: string; latest_time: string }>(
      `${PUBLIC_API}/fund-flow/sector-kline?sector=${encodeURIComponent(code)}&period=${fuyaoBoard ? 'daily' : '1m'}`),
    refetchInterval: tradingNow() ? 60_000 : false })
  const flow = useQuery({ queryKey: ['portfolio-custom-board-flow', code], queryFn: () =>
    json<{ rows: { time: string; main: number }[]; source: string; latest_time: string }>(`${PUBLIC_API}/fund-flow/live?sector=${code}`),
    refetchInterval: tradingNow() ? 60_000 : false })
  const rows = useMemo(() => (quote.data?.rows || []).map(row => ({ ...row, datetime: row.time })), [quote.data?.rows])
  const boardName = quote.data?.name || code
  const members = useQuery({ queryKey: ['portfolio-custom-board-members', code, boardName], queryFn: () =>
    json<{ items: { symbol: string; name: string; labels?: string[] }[]; total: number; source: string; notice?: string; quotes?: Record<string, { price?: number | null; change_pct?: number | null }> ; quote_source?: string }>(
      `${PUBLIC_API}/fund-flow/sector-member-quotes?sector=${encodeURIComponent(code)}&name=${encodeURIComponent(boardName)}&limit=100`),
    staleTime: 30 * 60_000 })
  const availableDay = quote.data?.latest_time?.slice(0, 10)
  const shownRows = day === availableDay ? rows : []
  const relatedNews = news.filter(row => row.sector_names?.some(name => name === boardName || name.includes(boardName) || boardName.includes(name))).slice(0, 5)
  return <div className="min-w-0 space-y-1.5">
    <header className="rounded border border-border bg-base/70 px-2 py-1 text-sm font-semibold">{boardName} <span className="ml-1 font-mono text-xs text-muted">{code}</span></header>
    {visible.board && <section className="rounded border border-border bg-base/50 p-2">
      <div className="flex justify-between text-xs"><b>{fuyaoBoard ? '板块日K' : '板块分时'}</b><span className="text-muted">{quote.data?.source || '读取中'}</span></div>
      <TimeChart rows={shownRows} title={boardName} color="#e3a54d" height={350} />
      <p className="text-[11px] text-muted">数据时点 {quote.data?.latest_time || '—'} · {fuyaoBoard ? '扶摇当前提供板块日K，不能用分钟K替代。' : '当前公开接口只提供最近 120 根分钟K；所选历史日无数据时明确留空。'}</p>
      {quote.isError && <p className="text-xs text-danger">板块行情读取失败，请核对代码或数据源。</p>}
    </section>}
    {visible.flow && <section className="rounded border border-border bg-base/50 p-2 text-xs">
      <b>板块资金流向</b><p className="mt-1">主力净流 {day === flow.data?.latest_time?.slice(0, 10) && flow.data?.rows?.length
        ? `${flow.data.rows.at(-1)!.main.toFixed(2)} 亿` : '该日期数据不可用'}</p>
      <p className="text-[11px] text-muted">{flow.data?.source || '资金流数据源未接入'} · {flow.data?.latest_time || '—'}</p>
    </section>}
    <section className="rounded border border-border bg-base/50 p-2 text-xs">
      <div className="flex items-center justify-between gap-2"><b>板块成分股</b><span className="text-[10px] text-muted">{members.data?.source || '读取中'}</span></div>
      {members.data?.items?.length ? <div className="mt-1 max-h-48 overflow-auto"><table className="w-full text-[11px]"><thead className="text-muted"><tr><th className="px-1 py-1 text-left">股票</th><th className="px-1 py-1 text-left">代码</th><th className="px-1 py-1 text-right">最新</th><th className="px-1 py-1 text-right">涨跌</th><th className="px-1 py-1 text-left">标签</th></tr></thead><tbody>{members.data.items.map(item => { const quote = members.data?.quotes?.[item.symbol]; const change = quote?.change_pct; return <tr key={item.symbol} className="border-t border-border/50 hover:bg-elevated"><td className="px-1 py-1"><button type="button" onClick={() => onSelectSymbol(item.symbol)} className="text-left text-accent hover:underline">{item.name}</button></td><td className="px-1 py-1 font-mono text-muted">{item.symbol}</td><td className="px-1 py-1 text-right font-mono">{quote?.price == null ? '—' : price(quote.price)}</td><td className={`px-1 py-1 text-right ${change == null ? 'text-muted' : change >= 0 ? 'text-bull' : 'text-bear'}`}>{change == null ? '—' : pct(change)}</td><td className="px-1 py-1 text-muted">{item.labels?.slice(0, 2).join('、') || '—'}</td></tr>})}</tbody></table></div>
        : <p className="mt-1 text-muted">{members.isLoading ? '正在读取真实成分映射…' : members.data?.notice || '暂无可核对的成分映射'}</p>}
      {members.isError && <p className="mt-1 text-warning">成分映射读取失败；不会用行情推测成分股。</p>}
      {members.data?.quote_source && <p className="mt-1 text-[10px] text-muted">行情来源：{members.data.quote_source}；无权限时价格和涨跌显示为“—”。</p>}
    </section>
    {visible.news && <section className="rounded border border-border bg-base/50 p-2 text-xs"><b>关联新闻</b>
      {relatedNews.length ? relatedNews.map(row => <a key={row.url} href={row.url} target="_blank" rel="noopener noreferrer" className="mt-1 block truncate text-accent">{row.bias} · {row.title} · {row.source}</a>)
        : <p className="mt-1 text-muted">暂无可核对的关联新闻</p>}</section>}
  </div>
}

function HoldingsOverview({ items, minuteData, source, day, linkedBoards, linkedBoardNames, onSelect }: {
  items: Holding[]; minuteData: Record<string, Bar[]>; source?: string; day: string;
  linkedBoards: Record<string, string>; linkedBoardNames: Record<string, string>; onSelect: (symbol: string) => void
}) {
  return <section className="space-y-2 rounded border border-border bg-base/40 p-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><b className="text-sm">持仓实时总览</b><p className="text-[11px] text-muted">每个标的独立分时图 · 点击卡片进入详情 · {source || '真实分钟行情'}</p></div>
      <span className="text-[11px] text-muted">共 {items.length} 个监控标的</span>
    </div>
    <div className="grid gap-2 xl:grid-cols-2">
      {items.map(item => {
        const rows = minuteData[item.symbol] || []
        return <HoldingOverviewCard key={item.symbol} item={item} rows={rows} source={source} day={day}
          linkedBoardCode={linkedBoards[item.symbol]} linkedBoardName={linkedBoardNames[item.symbol]} onSelect={onSelect} />
      })}
      {!items.length && <p className="p-3 text-xs text-muted">暂无持仓或监控标的</p>}
    </div>
  </section>
}

function HoldingOverviewCard({ item, rows, source, day, linkedBoardCode, linkedBoardName, onSelect }: {
  item: Holding; rows: Bar[]; source?: string; day: string; linkedBoardCode?: string; linkedBoardName?: string;
  onSelect: (symbol: string) => void
}) {
  const board = useQuery({
    queryKey: ['portfolio-overview-board', item.symbol, day],
    queryFn: () => json<Board>(`${API}/portfolio/board/${item.symbol}?trade_date=${day}`),
    enabled: !linkedBoardCode,
    staleTime: 60_000,
    refetchInterval: tradingNow() ? 60_000 : false,
  })
  const linkedCurve = useQuery({
    queryKey: ['portfolio-overview-linked-board', linkedBoardCode, linkedBoardName, day],
    queryFn: () => json<LinkedBoardCurve>(`${PUBLIC_API}/fund-flow/sector-kline?sector=${encodeURIComponent(linkedBoardCode || '')}&name=${encodeURIComponent(linkedBoardName || '')}&period=${/\.TI$/i.test(linkedBoardCode || '') ? 'daily' : '1m'}`),
    enabled: !!linkedBoardCode,
    staleTime: 60_000,
    refetchInterval: tradingNow() ? 60_000 : false,
  })
  const linkedFlow = useQuery({
    queryKey: ['portfolio-overview-linked-flow', linkedBoardCode],
    queryFn: () => json<LinkedBoardFlow>(`${PUBLIC_API}/fund-flow/live?sector=${encodeURIComponent(linkedBoardCode || '')}`),
    enabled: !!linkedBoardCode && !/\.TI$/i.test(linkedBoardCode || ''),
    staleTime: 60_000,
    refetchInterval: tradingNow() ? 60_000 : false,
  })
  const boardCode = linkedBoardCode || board.data?.board?.code || item.board?.code || ''
  const boardName = linkedBoardName || board.data?.board?.name || item.board?.name || ''
  const members = useQuery({
    queryKey: ['portfolio-overview-board-members', boardCode, boardName],
    queryFn: () => json<BoardMemberQuotes>(`${PUBLIC_API}/fund-flow/sector-member-quotes?sector=${encodeURIComponent(boardCode)}&name=${encodeURIComponent(boardName)}&limit=100`),
    enabled: !!boardCode,
    staleTime: 5 * 60_000,
    refetchInterval: tradingNow() ? 60_000 : false,
  })
  const linkedFlowAmount = linkedFlow.data?.rows?.at(-1)?.main
  const fallbackFlowAmount = board.data?.flow?.at(-1)?.main_yi
  const flowAmount = linkedBoardCode ? linkedFlowAmount : fallbackFlowAmount
  const boardRows: Bar[] = linkedBoardCode
    ? (linkedCurve.data?.rows || []).map(row => ({ datetime: row.time, close: Number(row.close), high: Number(row.high ?? row.close), low: Number(row.low ?? row.close), volume: Number(row.volume || 0) }))
    : (board.data?.rows || [])
  const boardFirst = Number(boardRows[0]?.close)
  const boardLast = Number(boardRows.at(-1)?.close)
  const boardPct = Number.isFinite(boardFirst) && boardFirst > 0 && Number.isFinite(boardLast)
    ? (boardLast / boardFirst - 1) * 100 : null
  const leaderRows = (members.data?.items || []).map(member => ({ member, quote: members.data?.quotes?.[member.symbol] }))
    .filter(row => row.quote?.change_pct != null)
  const leader = [...leaderRows].sort((a, b) => Number(b.quote?.change_pct) - Number(a.quote?.change_pct))[0]
  const last = rows.at(-1)
  return <div role="button" tabIndex={0} onClick={() => onSelect(item.symbol)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') onSelect(item.symbol) }} className="min-w-0 cursor-pointer rounded border border-border bg-surface p-1.5 text-left hover:border-accent/70">
    <div className="mb-1 flex items-center justify-between gap-2"><span className="truncate text-xs font-semibold">{item.name}</span><span className={Number(item.change_pct) >= 0 ? 'text-bull' : 'text-bear'}>{pct(item.change_pct)}</span></div>
    <div className="mb-1 flex justify-between text-[10px] text-muted"><span>{item.symbol}</span><span>最新 {last ? price(last.close) : price(item.price)} · {last?.datetime || '暂无分钟数据'}</span></div>
    <TimeChart rows={rows} title={item.name} color={Number(item.change_pct) >= 0 ? '#24ba91' : '#5aaaff'} height={155} />
    <div className="mt-1 grid gap-x-2 gap-y-0.5 text-[10px] text-muted sm:grid-cols-2">
      <span className="truncate"><b className="text-secondary">板块：</b>{boardName || '未取得关联板块'}</span>
      <span><b className="text-secondary">板块涨跌：</b>{pct(boardPct)}</span>
      <span><b className="text-secondary">主力流：</b>{flowAmount == null ? '不可用' : `${Number(flowAmount).toFixed(2)} 亿`}</span>
      <span className="truncate"><b className="text-secondary">龙头：</b>{leader ? `${leader.member.name} ${pct(leader.quote?.change_pct)}` : '不可用'}</span>
    </div>
    <p className="mt-1 text-[9px] text-muted">板块/龙头数据按真实接口独立读取 · {members.data?.quote_source || linkedCurve.data?.source || board.data?.source || source || '来源待确认'}</p>
  </div>
}

function DecisionGuidePanel({ items, day, minuteData, source, aiText, aiBusy, externalText, news, onAiReview }: { items: Holding[]; day: string; minuteData: Record<string, Bar[]>; source?: string; aiText?: string; aiBusy: boolean; externalText?: string; news: News['items']; onAiReview: () => void }) {
  const guides = items.map(item => {
    const rows = minuteData[item.symbol] || []
    const closes = rows.map(row => Number(row.close)).filter(Number.isFinite)
    const last = closes.at(-1)
    const first = closes[0]
    const ma5 = closes.length >= 5 ? closes.slice(-5).reduce((sum, value) => sum + value, 0) / 5 : null
    const ma20 = closes.length >= 20 ? closes.slice(-20).reduce((sum, value) => sum + value, 0) / 20 : null
    const support = rows.length ? Math.min(...rows.slice(-20).map(row => Number(row.low))) : null
    const resistance = rows.length ? Math.max(...rows.slice(-20).map(row => Number(row.high))) : null
    const peak = rows.length ? Math.max(...rows.slice(-20).map(row => Number(row.high))) : null
    const pullbackPct = peak && last ? (last / peak - 1) * 100 : null
    const pullback = rows.length >= 5 && pullbackPct != null && pullbackPct <= -0.4 && last != null && ma5 != null && last < ma5
    const change = first && last ? (last / first - 1) * 100 : null
    const trend = last == null || ma5 == null ? '数据不足' : last >= ma5 && (ma20 == null || last >= ma20) ? '短线偏强' : last < ma5 && (ma20 == null || last < ma20) ? '短线偏弱' : '震荡观察'
    const rangeWidth = support && resistance ? (resistance / support - 1) * 100 : null
    const nearSupport = support != null && last != null && last <= support * 1.015
    const nearResistance = resistance != null && last != null && last >= resistance * .985
    const action = last == null ? '暂不可判断' : pullback ? '冲高回落·等待确认' : trend === '震荡观察' && nearSupport && (rangeWidth ?? 0) >= 0.8 ? '震荡靠近支撑·做T观察' : trend === '震荡观察' && nearResistance && (rangeWidth ?? 0) >= 0.8 ? '震荡靠近压力·做T观察' : support != null && last <= support * 1.01 ? '接近支撑·等待确认' : resistance != null && last >= resistance * .99 ? '接近压力·防追高' : trend === '短线偏强' ? '持有·观察回踩' : trend === '短线偏弱' ? '暂不操作' : '区间中部·等待边界'
    const advice = pullback
      ? `不追买；跌破支撑 ${price(support)} 且板块同步走弱才考虑减仓/反T，重新站回均价线并放量才考虑回补`
      : trend === '震荡观察' && nearSupport && (rangeWidth ?? 0) >= 0.8
        ? `有底仓且有可卖份额：等待支撑 ${price(support)} 止跌确认后再考虑轻仓正T；无底仓不在中间价追买`
        : trend === '震荡观察' && nearResistance && (rangeWidth ?? 0) >= 0.8
          ? `有底仓：靠近压力 ${price(resistance)} 且量能不足时才观察反T；突破并放量则不做反T`
      : support != null && last != null && last <= support * 1.01
        ? '只观察支撑是否企稳，未出现止跌确认前不加仓'
        : resistance != null && last != null && last >= resistance * .99
          ? '不在压力位追高，等待突破放量或回踩确认'
          : '等待多周期和板块同步确认，暂无强制操作'
    return { item, last, change, support, resistance, rangeWidth, trend, action, advice, pullbackPct, time: rows.at(-1)?.datetime }
  })
  const strictDecisions = useQuery({
    // Minute bars can update the current candle's high/low/close without
    // changing its timestamp. Include those values in the key so support,
    // resistance and the operation reminder are recomputed immediately
    // instead of waiting for a new candle.
    queryKey: ['portfolio-strict-decisions', day, items.map(item => item.symbol).join(','), guides.map(row => `${row.time ?? ''}:${row.last ?? ''}:${row.support ?? ''}:${row.resistance ?? ''}`).join('|')],
    queryFn: async () => {
      const get = async <T,>(url: string): Promise<T | null> => { try { return await json<T>(url) } catch { return null } }
      const [market, forecast, snapshot, history, defensiveCatalog, external] = await Promise.all([
        get<MarketOverviewBrief>('/quant/api/overview/market'),
        get<Record<string, unknown>>(`/quant/api/myagent/market-volume-forecast?trade_date=${day}`),
        get<{ account?: Record<string, unknown>; account_source?: string; account_verified?: boolean; available_cash?: number; day_risk_used?: number }>(`${API}/portfolio/snapshot`),
        get<{ trades?: unknown[] }>(`${API}/terminal/history?trade_date=${day}`),
        get<{ items?: { code: string; name: string }[] }>('/quant/api/myagent/fund-flow/sectors?q=%E9%93%B6%E8%A1%8C&limit=20'),
        get<ExternalMarketContext>('/quant/api/external-market/context'),
      ])
      const defensive = defensiveCatalog?.items?.find(item => item.name === '银行' || item.name.includes('银行'))
      const defensiveSeries = defensive?.code ? await get<{ rows?: { close?: number }[] }>(`/quant/api/myagent/fund-flow/sector-kline?sector=${encodeURIComponent(defensive.code)}&name=${encodeURIComponent(defensive.name || '')}&period=${/\.TI$/i.test(defensive.code) ? 'daily' : '1m'}`) : null
      const defensiveRows = defensiveSeries?.rows || []
      const defensiveFirst = Number(defensiveRows[0]?.close), defensiveLast = Number(defensiveRows.at(-1)?.close)
      const defensivePct = Number.isFinite(defensiveFirst) && defensiveFirst > 0 && Number.isFinite(defensiveLast) ? (defensiveLast / defensiveFirst - 1) * 100 : null
      const periodSummary = (values: number[]) => values.length >= 2 ? { observations: values.length, trend: values.at(-1)! > values[0] ? 'up' : values.at(-1)! < values[0] ? 'down' : 'flat', first: values[0], last: values.at(-1) } : null
      const result: Record<string, StrictDecision | null> = {}
      await Promise.all(items.map(async item => {
        const rows = minuteData[item.symbol] || []
        const closes = rows.map(row => Number(row.close)).filter(Number.isFinite)
        const localGuide = guides.find(row => row.item.symbol === item.symbol)
        const board = await get<{ rows?: { close?: number }[]; board?: { name?: string; code?: string } }>(`${API}/portfolio/board/${encodeURIComponent(item.symbol)}?trade_date=${day}`)
        const boardRows = board?.rows || []
        const boardFirst = Number(boardRows[0]?.close), boardLast = Number(boardRows.at(-1)?.close)
        const boardPct = Number.isFinite(boardFirst) && boardFirst > 0 && Number.isFinite(boardLast) ? (boardLast / boardFirst - 1) * 100 : null
        const daily = await get<{ rows?: { close?: number; rsi_14?: number | null; macd_hist?: number | null; kdj_j?: number | null; boll_position?: number | null; atr_pct?: number | null; vol_ratio_5d?: number | null }[] }>(`/quant/api/kline/daily?symbol=${encodeURIComponent(item.symbol)}&days=60`)
        const dailyRows = daily?.rows || []
        const dailyValues = dailyRows.map(row => Number(row.close)).filter(Number.isFinite)
        const latestDaily = dailyRows.at(-1)
        const boardName = board?.board?.name || ''
        const relatedNews = boardName ? news.filter(row => row.sector_names?.some(name => name === boardName || name.includes(boardName) || boardName.includes(name))) : []
        const newsContext = relatedNews.reduce((summary, row) => {
          summary.count += 1
          if (row.bias === '可能利好') summary.positive += 1
          else if (row.bias === '可能利空') summary.negative += 1
          else summary.pending += 1
          return summary
        }, { count: 0, positive: 0, negative: 0, pending: 0 })
        const bucket = (minutes: number) => { const map = new Map<number, number>(); rows.forEach(row => { const match = String(row.datetime).match(/(\d{2}):(\d{2})/); if (match) map.set(Math.floor((Number(match[1]) * 60 + Number(match[2])) / minutes), Number(row.close)) }); return [...map.values()] }
        const body = {
          strict_context: true,
          freshness: { market_time: rows.at(-1)?.datetime || null, stale: !rows.length },
          quote: { price: closes.at(-1) ?? item.price, support: localGuide?.support, resistance: localGuide?.resistance },
          market: { pct: market?.breadth?.avg_pct ?? null, turnover_ratio: forecast?.status === 'ok' && Number(forecast.forecast_amount) > 0 ? Number(forecast.current_cumulative_amount || 0) / Number(forecast.forecast_amount) : null },
          board: boardPct == null ? {} : { pct: boardPct, name: board?.board?.name, code: board?.board?.code },
          market_breadth: market?.breadth ? { up_count: market.breadth.up, down_count: market.breadth.down, flat_count: market.breadth.flat, arms: market.arms || null } : {},
          defensive: defensivePct == null ? {} : { name: defensive?.name, code: defensive?.code, pct: defensivePct },
          multi_period: { daily: periodSummary(dailyValues), minute_60: periodSummary(bucket(60)), minute_15: periodSummary(bucket(15)), minute_5: periodSummary(bucket(5)) },
          technical: latestDaily ? { rsi_14: latestDaily.rsi_14, macd_hist: latestDaily.macd_hist, kdj_j: latestDaily.kdj_j, boll_position: latestDaily.boll_position, atr_pct: latestDaily.atr_pct, vol_ratio_5d: latestDaily.vol_ratio_5d } : {},
          news_context: newsContext.count ? { ...newsContext, notice: '标题关键词初判，需核对原文' } : {},
          account: { ...(snapshot?.account || {}), source: snapshot?.account?.source || snapshot?.account_source || 'unavailable', mode: snapshot?.account_verified === true ? 'broker' : 'manual', verified: snapshot?.account_verified === true, available_cash: snapshot?.account?.available_cash ?? snapshot?.available_cash, day_risk_used: snapshot?.account?.day_risk_used ?? snapshot?.day_risk_used },
          trades_today: history?.trades || [], turnover_forecast: forecast || {}, external_market: external || { status: 'unavailable', rows: [], source: 'unavailable', generated_at: new Date().toISOString() }, risk_budget: 5000,
        }
        try { const response = await fetch('/quant/api/myagent/decision/assist', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); result[item.symbol] = await response.json() as StrictDecision } catch { result[item.symbol] = null }
      }))
      return result
    },
    enabled: items.length > 0 && !!day,
    refetchInterval: () => tradingNow() ? 30_000 : false,
    staleTime: 20_000,
  })
  const activeGuide = guides.find(row => /做T|冲高回落|接近支撑|接近压力/.test(row.action))
  const reminder = activeGuide
    ? `${activeGuide.item.name}：${activeGuide.action}`
    : guides.length ? '当前没有触发操作条件，等待价格靠近支撑/压力或重新站回均价线' : '暂无分钟数据，无法生成实时提醒'
  return <aside className="min-w-0 rounded border border-border bg-base/50 p-2 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-1"><div><b>实时操作建议</b><span className="ml-2 text-[10px] text-muted">短线有效期 15 分钟 · 外围：{externalText || '不可用'}</span></div><div className="flex items-center gap-2"><span className="text-[10px] text-muted">规则实时更新</span><button type="button" onClick={onAiReview} disabled={aiBusy} className="rounded border border-accent/50 px-1.5 py-0.5 text-[10px] text-accent disabled:opacity-50">{aiBusy ? 'AI分析中…' : 'AI复核'}</button></div></div>
    <div className={`mt-1 rounded border px-1.5 py-1.5 ${activeGuide ? 'border-warning/50 bg-warning/10' : 'border-border bg-surface'}`}>
      <div className="flex items-center justify-between gap-2"><b className={activeGuide ? 'text-warning' : 'text-secondary'}>{activeGuide ? '实时提醒' : '当前判断'}</b><span className="text-[10px] text-muted">每30秒刷新</span></div>
      <div className="mt-0.5 leading-relaxed text-secondary">{reminder}</div>
    </div>
    <p className="py-1 text-[10px] text-muted">识别冲高回落、支撑/压力和板块联动；建议是条件式观察，不自动下单。</p>
    <div className="space-y-1">{guides.map(row => <div key={row.item.symbol} className="rounded border border-border/60 bg-surface px-1.5 py-1">
      <div className="flex justify-between gap-1"><b className="truncate">{row.item.name}</b><span className={row.action.includes('持有') ? 'text-bull' : row.action.includes('暂') || row.action.includes('压力') ? 'text-warning' : 'text-accent'}>{row.action}</span></div>
      <div className="mt-0.5 flex justify-between text-[10px] text-muted"><span>{row.item.symbol} · {row.trend} · {row.change == null ? '—' : pct(row.change)}</span><span>最新 {row.last == null ? price(row.item.price) : price(row.last)}</span></div>
      <div className="mt-0.5 grid grid-cols-3 gap-1 text-[10px] text-muted"><span>支撑 {row.support == null ? '—' : price(row.support)}</span><span>压力 {row.resistance == null ? '—' : price(row.resistance)}</span><span>区间 {row.rangeWidth == null ? '—' : `${row.rangeWidth.toFixed(2)}%`}</span></div>
      <div className="mt-1 rounded bg-elevated/60 px-1.5 py-1 text-[10px] leading-relaxed text-secondary"><b className="text-foreground">技术观察：</b>{row.advice}{row.pullbackPct != null && <span className="ml-1 text-muted">（距近端高点 {row.pullbackPct.toFixed(2)}%）</span>}</div>
      {(() => { const decision = strictDecisions.data?.[row.item.symbol]; const newsSummary = decision?.evidence?.news_context; return <div className="mt-1 rounded border border-warning/30 bg-warning/5 px-1.5 py-1 text-[10px] leading-relaxed"><div className="flex flex-wrap items-center justify-between gap-1"><b>严格决策：{decision?.rating || (strictDecisions.isLoading ? '计算中' : '不可用')}</b><span>{decision?.action || 'WAIT'} · 有效至 {decision?.valid_until?.slice(11, 16) || '—'}</span></div><div className="mt-0.5">{decision?.reasons?.join('；') || (strictDecisions.isError ? '决策接口暂不可用' : '等待真实市场、板块、量能和账户上下文')}</div>{decision?.warnings?.length ? <div className="mt-0.5 text-warning">情绪/新闻提示：{decision.warnings.join('；')}</div> : null}{newsSummary?.count ? <div className="mt-0.5 text-muted">关联新闻：利好 {newsSummary.positive || 0} · 利空 {newsSummary.negative || 0} · 待判断 {newsSummary.pending || 0}（标题初判，需核对原文）</div> : null}{decision?.evidence?.context_missing?.length ? <div className="mt-0.5 text-muted">缺少：{decision.evidence.context_missing.join('、')}</div> : null}<div className="mt-0.5 text-muted">建议数量 {decision?.suggested_qty ?? 0} · 最大风险 ¥{Number(decision?.max_risk_yuan || 0).toFixed(2)} · 仅研究，不自动下单</div></div> })()}
    </div>)}</div>
    {aiText && <div className="mt-1 rounded border border-accent/30 bg-accent/5 px-1.5 py-1 text-[10px] leading-relaxed text-secondary"><b className="text-accent">AI复核：</b>{aiText}</div>}
    <p className="mt-1 text-[10px] text-muted">数据源 {source || '—'} · 更新时间 {guides.map(row => row.time).filter(Boolean).sort().at(-1) || '—'} · 仅供研究，不自动下单。</p>
  </aside>
}

export function PortfolioMonitorWidget() {
  const { data: preferences } = usePreferences()
  const splitRef = useRef<HTMLDivElement>(null)
  const [paneWidths, setPaneWidths] = useState(() => loadObject('portfolio-terminal-pane-widths', { left: 175, right: 260 }))
  const resizePane = (side: 'left' | 'right', event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    const start = paneWidths[side]
    handle.setPointerCapture(event.pointerId)
    const move = (moveEvent: PointerEvent) => {
      const containerWidth = splitRef.current?.clientWidth || 900
      const delta = (moveEvent.clientX - startX) / getPageScale() * (side === 'left' ? 1 : -1)
      setPaneWidths(current => ({ ...current, [side]: Math.round(Math.max(side === 'left' ? 145 : 210,
        Math.min(containerWidth - current[side === 'left' ? 'right' : 'left'] - 280, start + delta))) }))
    }
    const stop = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', stop)
      handle.removeEventListener('lostpointercapture', stop)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('lostpointercapture', stop)
  }
  useEffect(() => { setUiPref('portfolio-terminal-pane-widths', JSON.stringify(paneWidths)) }, [paneWidths])
  const snapshot = useQuery({ queryKey: ['portfolio-widget-snapshot'],
    queryFn: () => json<PortfolioSnapshot>(`${API}/portfolio/snapshot`),
    refetchInterval: () => tradingNow() ? 15_000 : false,
    refetchOnWindowFocus: true })
  const externalMarket = useQuery({
    queryKey: ['portfolio-external-market-context'],
    queryFn: () => json<ExternalMarketContext>('/quant/api/external-market/context'),
    refetchInterval: () => tradingNow() ? 180_000 : false,
    staleTime: 120_000,
  })
  const items = useMemo(() => snapshot.data?.items || [], [snapshot.data?.items])
  const review = useReviewState()
  const aiBusy = isReviewGenerating()
  const [selected, setSelected] = useState('')
  const [selectedBoard, setSelectedBoard] = useState('')
  const [viewMode, setViewMode] = useState<'detail' | 'overview'>(() => loadObject('portfolio-terminal-view', 'detail'))
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() => loadObject('portfolio-terminal-layout', 'side'))
  const [linkedBoards, setLinkedBoards] = useState<Record<string, string>>(() => loadObject('portfolio-terminal-linked-boards', {}))
  const [linkedBoardNames, setLinkedBoardNames] = useState<Record<string, string>>(() => loadObject('portfolio-terminal-linked-board-names', {}))
  const [extraSymbols, setExtraSymbols] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('portfolio-terminal-extra-symbols') || '[]') }
    catch { return [] }
  })
  const [symbolInput, setSymbolInput] = useState('')
  const [symbolError, setSymbolError] = useState('')
  const [extraSymbolNames, setExtraSymbolNames] = useState<Record<string, string>>(() => loadObject('portfolio-terminal-extra-symbol-names', {}))
  const [boardInput, setBoardInput] = useState('')
  const [boardError, setBoardError] = useState('')
  const [extraBoards, setExtraBoards] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('portfolio-terminal-extra-boards') || '[]') }
    catch { return [] }
  })
  const symbolMatches = useQuery({
    queryKey: ['portfolio-instrument-search', symbolInput.trim()],
    queryFn: () => api.instrumentSearch(symbolInput.trim(), 12, 'stock,etf,index'),
    enabled: symbolInput.trim().length >= 1,
    staleTime: 60_000,
  })
  const sectorCatalog = useQuery({ queryKey: ['fund-flow-sector-catalog'], queryFn: () =>
    json<{ items: { code: string; name: string; pct?: number | null }[]; source: string }>(`${PUBLIC_API}/fund-flow/sectors?limit=1200`), staleTime: 10 * 60_000 })
  const tickflowStatus = useQuery({ queryKey: ['portfolio-tickflow-status'], queryFn: () =>
    json<TickFlowStatus>(`${PUBLIC_API}/quant/tickflow/status`), staleTime: 30_000, refetchInterval: 30_000 })
  // 目录可能超过一次返回上限；搜索时必须走后端目录检索，不能只在前端缓存的
  // 前 1200 条里筛选，否则扶摇同花顺板块会出现“明明存在但搜不到”。
  const boardSearch = useQuery({
    queryKey: ['fund-flow-sector-search', boardInput.trim()],
    queryFn: () => json<{ items: { code: string; name: string; pct?: number | null }[]; source: string }>(
      `${PUBLIC_API}/fund-flow/sectors?q=${encodeURIComponent(boardInput.trim())}&limit=50`,
    ),
    enabled: boardInput.trim().length >= 1,
    staleTime: 5 * 60_000,
  })
  const boardOptions = useMemo(() => sectorCatalog.data?.items || [], [sectorCatalog.data?.items])
  const boardMatches = useMemo(() => {
    const query = boardInput.trim().toLowerCase()
    if (!query) return []
    // 后端负责完整目录检索和复合中文词拆分（例如“半导体设备材料”
    // 可能返回“半导体设备”和“半导体材料”）。这里不能再用完整 query
    // 做二次 substring 过滤，否则会把后端已经命中的结果全部删掉。
    return visibleBoardSearchMatches(boardInput, boardSearch.data?.items || [])
  }, [boardInput, boardSearch.data?.items])
  const allItems = useMemo<Holding[]>(() => [
    ...items,
    ...extraSymbols
      .filter(symbol => !items.some(item => item.symbol === symbol))
      .map(symbol => ({ symbol, name: extraSymbolNames[symbol] || symbol + ' · 名称待核对' })),
  ], [items, extraSymbols, extraSymbolNames])
  const previouslySelected = allItems.find(item => item.symbol === selected)
  const reportedDay = items.map(quoteDate).filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort().at(-1) || ''
  // Public close snapshots are fetched on weekends too; their fetch timestamp
  // is not a trading-day timestamp. Never request a Saturday/Sunday minute
  // partition merely because the snapshot was refreshed then.
  const latestDay = isWeekday(reportedDay) ? reportedDay : marketDay()
  const [pickedDay, setPickedDay] = useState('')
  const day = pickedDay || latestDay
  const [hindsightQuantity, setHindsightQuantity] = useState(20000)
  const minute = useQuery({ queryKey: ['portfolio-widget-minute', latestDay],
    queryFn: () => json<{ data: Record<string, Bar[]>; source: string; freshness?: Record<string, { market_time?: string | null; received_at?: string | null; age_seconds?: number | null; stale?: boolean }>; quality?: Record<string, MinuteQuality>; missing_symbols?: string[]; complete?: boolean }>(`${API}/portfolio/minute-batch?trade_date=${latestDay}`),
    enabled: !!items.length,
    refetchInterval: () => tradingNow() ? 15_000 : false,
    refetchOnWindowFocus: true })
  const news = useQuery({ queryKey: ['myagent-quant-news'], queryFn: () => json<News>(`${API}/news`), refetchInterval: 180_000 })
  const tradeHistory = useQuery({ queryKey: ['portfolio-terminal-history', day],
    queryFn: () => json<History>(`${API}/terminal/history?trade_date=${day}`), staleTime: 60_000 })
  const tradeReplay = useQuery({ queryKey: ['portfolio-terminal-replay', day, hindsightQuantity],
    queryFn: () => json<Replay>(`${API}/terminal/replay?trade_date=${day}&hindsight_quantity=${hindsightQuantity}`),
    enabled: !!tradeHistory.data?.trades.length, staleTime: 5 * 60_000 })
  const [visible, setVisible] = useState(loadVisible)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  // 默认只围绕用户已确认的真实/手工持仓给出操作建议。
  // 额外监控标的仍保留在“全部监控”中，但不能因为用户临时搜索/添加了标的，
  // 就自动混入个人持仓的 AI 复核和买卖/T 提醒。
  const [listMode, setListMode] = useState<'all' | 'recorded'>(() => {
    try {
      return localStorage.getItem('portfolio-terminal-list-mode') === 'all' ? 'all' : 'recorded'
    } catch { return 'recorded' }
  })
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    document.addEventListener('click', close)
    document.addEventListener('keydown', close)
    return () => { document.removeEventListener('click', close); document.removeEventListener('keydown', close) }
  }, [menu])
  const toggle = (key: Panel) => {
    const next = { ...visible, [key]: !visible[key] }
    setVisible(next)
    setUiPref('portfolio-terminal-visible', JSON.stringify(next))
    setMenu(null)
  }
  // 新接口提供明确的 is_recorded_holding 时严格使用它；旧服务/旧缓存没有
  // 该字段，继续按 holding_source 是否存在兼容读取，避免升级后持仓工作区空白。
  // 这只影响独立持仓工作区；看板小窗和推荐页仍要求新快照的确认状态。
  const hasExplicitHoldingStatus = allItems.some(item => item.is_recorded_holding !== undefined)
  const recordedItems = allItems.filter(item => hasExplicitHoldingStatus
    ? item.is_recorded_holding === true || item.holding_source != null
    : item.holding_source !== undefined)
  const shown = listMode === 'recorded' ? recordedItems : allItems
  const active = shown.find(item => item.symbol === selected) || shown[0] || (listMode === 'all' ? previouslySelected : undefined)
  const chooseListMode = (mode: 'all' | 'recorded') => {
    setListMode(mode)
    setUiPref('portfolio-terminal-list-mode', JSON.stringify(mode))
  }
  const freshnessRows = Object.values(minute.data?.freshness || {})
  const latestFreshness = freshnessRows.find(row => row.market_time) || freshnessRows[0]
  const qualityRows = Object.values(minute.data?.quality || {})
  const badQuality = qualityRows.some(row => row.valid === false) || minute.data?.complete === false
  const usableMinuteData = badQuality ? {} : (minute.data?.data || {})
  const dataState = minute.isError ? '连接失败' : minute.isLoading ? '读取中' : badQuality ? `数据不完整${minute.data?.missing_symbols?.length ? `（缺 ${minute.data.missing_symbols.length} 只）` : ''}` : latestFreshness?.stale ? '已收盘/缓存' : latestFreshness?.market_time ? '行情可用' : '无时间戳'
  const externalText = externalMarket.data?.rows?.filter(row => row.status === 'ok').map(row => `${row.name} ${row.change_pct == null ? '—' : `${row.change_pct >= 0 ? '+' : ''}${row.change_pct.toFixed(2)}%`}`).join(' · ') || '公共外围行情不可用'
  const runAiReview = () => {
    if (aiBusy) return
    const context = shown.map(item => {
      const rows = usableMinuteData[item.symbol] || []
      const last = rows.at(-1)?.close ?? item.price
      const peak = rows.length ? Math.max(...rows.slice(-20).map(row => Number(row.high))) : null
      const pullback = peak && last ? ((last / peak - 1) * 100).toFixed(2) : '—'
      return `${item.name}(${item.symbol}) 最新${last ?? '—'}，近20根高点回落${pullback}%`
    }).join('；')
    void startReviewGeneration(undefined, `请基于真实行情、板块联动和外围背景复核我的持仓实时操作建议。外围背景（公共行情，可能延迟）：${externalText}。重点识别冲高回落：${context}。对每只标的明确说明现在是观察、持有、减仓、正T或反T观察，给出触发价格、数量依据、止损/失效条件和数据时间。没有足够数据就明确说无法判断，不要编造资金流或交易信号。`)
  }
  const aiText = review.content.trim().replace(/[#*_`]/g, '').replace(/\s+/g, ' ').slice(0, 520)
  const chooseView = (mode: 'detail' | 'overview') => { setViewMode(mode); setUiPref('portfolio-terminal-view', JSON.stringify(mode)) }
  const chooseLayout = (mode: LayoutMode) => { setLayoutMode(mode); setUiPref('portfolio-terminal-layout', JSON.stringify(mode)) }
  const setLinkedBoard = (symbol: string, code: string, name?: string) => {
    const next = { ...linkedBoards }
    const nextNames = { ...linkedBoardNames }
    if (code) next[symbol] = code
    else { delete next[symbol]; delete nextNames[symbol] }
    if (code && name) nextNames[symbol] = name
    setLinkedBoards(next)
    setLinkedBoardNames(nextNames)
    setUiPref('portfolio-terminal-linked-boards', JSON.stringify(next))
    setUiPref('portfolio-terminal-linked-board-names', JSON.stringify(nextNames))
  }
  useEffect(() => {
    const remote = preferences?.ui_prefs
    if (!remote) return
    const visibleRemote = remote.portfolio_terminal_visible
    if (visibleRemote && typeof visibleRemote === 'object' && !Array.isArray(visibleRemote)) {
      setVisible(current => ({ ...current, ...(visibleRemote as Partial<Record<Panel, boolean>>) }))
    }
    const decodeString = (value: unknown) => {
      if (typeof value !== 'string') return value
      try { return JSON.parse(value) as unknown } catch { return value }
    }
    const remoteView = decodeString(remote.portfolio_terminal_view)
    const remoteLayout = decodeString(remote.portfolio_terminal_layout)
    if (remoteView === 'detail' || remoteView === 'overview') setViewMode(remoteView)
    if (remoteLayout === 'side' || remoteLayout === 'strip' || remoteLayout === 'grid') setLayoutMode(remoteLayout)
    const linked = remote.portfolio_terminal_linked_boards
    if (linked && typeof linked === 'object' && !Array.isArray(linked)) setLinkedBoards(linked as Record<string, string>)
    const linkedNames = remote.portfolio_terminal_linked_board_names
    if (linkedNames && typeof linkedNames === 'object' && !Array.isArray(linkedNames)) setLinkedBoardNames(linkedNames as Record<string, string>)
    const symbols = remote.portfolio_terminal_extra_symbols
    if (Array.isArray(symbols)) setExtraSymbols(symbols.filter((value): value is string => typeof value === 'string'))
    const symbolNames = remote.portfolio_terminal_extra_symbol_names
    if (symbolNames && typeof symbolNames === 'object' && !Array.isArray(symbolNames)) {
      setExtraSymbolNames(Object.fromEntries(Object.entries(symbolNames).filter(([, value]) => typeof value === 'string')))
    }
    const boards = remote.portfolio_terminal_extra_boards
    if (Array.isArray(boards)) setExtraBoards(boards.filter((value): value is string => typeof value === 'string'))
    const widths = remote.portfolio_terminal_pane_widths
    if (widths && typeof widths === 'object' && !Array.isArray(widths)) {
      const value = widths as { left?: unknown; right?: unknown }
      const left = Number(value.left), right = Number(value.right)
      if (Number.isFinite(left) && Number.isFinite(right)) setPaneWidths({ left, right })
    }
  }, [preferences?.ui_prefs])
  const addSymbol = (inputValue = symbolInput) => {
    const raw = inputValue.trim()
    const match = symbolMatches.data?.results?.find(result => result.symbol === raw.toUpperCase().replace(/\.SS$/, '.SH') || result.code === raw || result.name === raw)
    const symbol = (match?.symbol || raw).toUpperCase().replace(/\.SS$/, '.SH')
    if (!/^\d{6}\.(SH|SZ|BJ)$/.test(symbol)) {
      setSymbolError('请输入代码或先从名称搜索结果中选择，例如“半导体ETF”')
      return
    }
    if (!allItems.some(item => item.symbol === symbol)) {
      const next = [...extraSymbols, symbol]
      setExtraSymbols(next)
      setUiPref('portfolio-terminal-extra-symbols', JSON.stringify(next))
    }
    if (match?.name) {
      const names = { ...extraSymbolNames, [symbol]: match.name }
      setExtraSymbolNames(names)
      setUiPref('portfolio-terminal-extra-symbol-names', JSON.stringify(names))
    }
    setSelected(symbol); setSelectedBoard(''); setSymbolInput(''); setSymbolError(''); setMenu(null)
  }
  const addBoard = (inputValue = boardInput) => {
    const raw = inputValue.trim()
    const directCode = raw.toUpperCase()
    const normalizedDirect = /^\d{6}$/.test(directCode) ? `${directCode}.TI` : directCode
    const matched = [...(boardSearch.data?.items || []), ...(sectorCatalog.data?.items || [])]
      .find(item => item.code.toUpperCase() === normalizedDirect || item.name === raw)
    // Eastmoney 使用 BKxxxx；扶摇同花顺行业/概念目录可能使用 88xxxx/其它
    // 合法指数代码，必须以目录匹配结果为准，不能把代码格式硬编码成 BK。
    const code = matched?.code || (/^(?:BK\d{4}|\d{6}\.(?:TI|SH|SZ))$/.test(normalizedDirect) ? normalizedDirect : boardMatches[0]?.code)
    if (!code) { setBoardError('请输入板块名称或代码，例如“半导体芯片”、931743 或 BK1036'); return }
    if (!extraBoards.includes(code)) {
      const next = [...extraBoards, code]
      setExtraBoards(next)
      setUiPref('portfolio-terminal-extra-boards', JSON.stringify(next))
    }
    setSelectedBoard(code); setBoardInput(''); setBoardError(''); setMenu(null)
  }
  return <section className="relative h-full overflow-auto rounded-card border border-border bg-surface p-2 text-foreground"
    onContextMenu={event => { event.preventDefault(); setMenu({ x: Math.max(8, Math.min(event.clientX, innerWidth - 220)), y: Math.max(8, Math.min(event.clientY, innerHeight - 440)) }) }}>
    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-1">
      <div><h2 className="text-sm font-semibold">持仓看盘工作区</h2><p className="text-[11px] text-muted">左侧切换标的 · 右键选择显示内容 · {minute.data?.source || '分钟行情读取中'} · <span className={dataState === '行情可用' ? 'text-bull' : 'text-warning'}>{dataState}</span>{latestFreshness?.market_time ? ` · ${latestFreshness.market_time}` : ''}{badQuality ? ' · 已停止使用异常分钟数据' : ''}</p>
        <p className={`text-[10px] ${tickflowStatus.data?.connected ? 'text-bull' : 'text-warning'}`}>TickFlow：{tickflowStatus.data?.connected ? `已连接${tickflowStatus.data.source ? ` · ${tickflowStatus.data.source}` : ''}` : (tickflowStatus.data?.message || '未连接，实时/分钟数据不可用')}</p></div>
      <div className="flex flex-wrap items-center justify-end gap-1 text-xs"><button type="button" onClick={() => chooseView('detail')} className={`rounded border border-border px-2 py-0.5 ${viewMode === 'detail' ? 'bg-accent/20 text-accent' : 'text-muted'}`}>个股详情</button>
        <button type="button" onClick={() => chooseView('overview')} className={`rounded border border-border px-2 py-0.5 ${viewMode === 'overview' ? 'bg-accent/20 text-accent' : 'text-muted'}`}>持仓实时总览</button>
        <input aria-label="交易日期" type="date" value={day} max={latestDay} onChange={e => setPickedDay(e.target.value)} className="rounded border border-border bg-base px-1 py-0.5" />
        <button type="button" onClick={() => setPickedDay('')} className="text-accent">最新交易日</button>
        <Link to="/myagent-quant" className="text-accent">管理持仓</Link></div>
    </div>
    {snapshot.data && <div className="mb-1.5 rounded border border-border bg-base/40 px-2 py-1 text-[11px]">
      <span className="text-muted">监控标的来源：</span><b>{snapshot.data.source || '未标注'}</b> · <span className="text-muted">已录入持仓 {recordedItems.length}/{items.length}</span> · {snapshot.data.account_verified ? <span className="text-bull">券商实时账户已核验（{snapshot.data.account_source || 'broker'}）</span> : <span className="text-warning">券商账户未核验，数量/成本不代表实时账户同步</span>}
    </div>}
    {tradeHistory.data?.account_snapshot && <div className="mb-1.5 rounded border border-warning/50 bg-warning/5 px-2 py-1 text-[11px]">
      <b>{day} 历史账户截图 · 待与券商核对</b>　总资产 ¥{tradeHistory.data.account_snapshot.total_assets}　持仓 ¥{tradeHistory.data.account_snapshot.position_value}
      　现金 ¥{tradeHistory.data.account_snapshot.cash_available}　当日盈亏 ¥{tradeHistory.data.account_snapshot.day_pnl}
    </div>}
    {(snapshot.isError || minute.isError) && <p className="text-xs text-danger">行情读取失败：{String((snapshot.error || minute.error) instanceof Error ? (snapshot.error || minute.error)?.message : '请重试')}</p>}
    {viewMode === 'overview' && <HoldingsOverview items={shown} minuteData={usableMinuteData} source={minute.data?.source} day={day} linkedBoards={linkedBoards} linkedBoardNames={linkedBoardNames} onSelect={symbol => { setSelected(symbol); chooseView('detail') }} />}
    {viewMode === 'detail' && <>
    <div className="mb-1 flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-base/40 px-2 py-1 text-[11px]">
      <span className="text-muted">详情布局</span><div className="flex gap-1"><button type="button" onClick={() => chooseLayout('side')} className={`rounded px-2 py-0.5 ${layoutMode === 'side' ? 'bg-accent/20 text-accent' : 'text-muted hover:bg-elevated'}`}>左侧列表</button><button type="button" onClick={() => chooseLayout('strip')} className={`rounded px-2 py-0.5 ${layoutMode === 'strip' ? 'bg-accent/20 text-accent' : 'text-muted hover:bg-elevated'}`}>横向长条</button><button type="button" onClick={() => chooseLayout('grid')} className={`rounded px-2 py-0.5 ${layoutMode === 'grid' ? 'bg-accent/20 text-accent' : 'text-muted hover:bg-elevated'}`}>网格总览</button></div>
    </div>
    {layoutMode === 'grid' && <HoldingsOverview items={shown} minuteData={usableMinuteData} source={minute.data?.source} day={day} linkedBoards={linkedBoards} linkedBoardNames={linkedBoardNames} onSelect={symbol => { setSelected(symbol); chooseLayout('side') }} />}
    {layoutMode !== 'grid' && <div ref={splitRef} className={layoutMode === 'side' ? 'portfolio-detail-split grid gap-y-2 md:gap-x-0' : 'space-y-2'}
      style={layoutMode === 'side' ? { '--portfolio-left': `${paneWidths.left}px`, '--portfolio-right': `${paneWidths.right}px` } as React.CSSProperties : undefined}>
      {layoutMode === 'strip' && <div className="flex gap-1 overflow-x-auto rounded border border-border bg-base/50 p-1">{shown.map(item => <button key={item.symbol} type="button" onClick={() => { setSelected(item.symbol); setSelectedBoard('') }} className={`min-w-44 rounded border border-border px-2 py-1 text-left hover:bg-elevated ${active?.symbol === item.symbol ? 'bg-accent/15' : ''}`}><div className="flex justify-between gap-1 text-xs"><b className="truncate">{item.name}</b><span className={Number(item.change_pct) >= 0 ? 'text-bull' : 'text-bear'}>{pct(item.change_pct)}</span></div><div className="text-[10px] text-muted">{item.symbol} · {price(item.price)}</div></button>)}</div>}
      {layoutMode === 'side' && <aside className="min-w-0 rounded border border-border bg-base/50 p-1">
        <div className="flex gap-1 border-b border-border p-1 text-[11px]"><button type="button" onClick={() => chooseListMode('recorded')} className={listMode === 'recorded' ? 'text-accent' : 'text-muted'}>已录持仓 {recordedItems.length}</button><button type="button" onClick={() => chooseListMode('all')} className={listMode === 'all' ? 'text-accent' : 'text-muted'}>全部监控 {allItems.length}</button></div>
        <div className="max-h-[650px] overflow-auto">{shown.map(item => <button key={item.symbol} type="button" onClick={() => { setSelected(item.symbol); setSelectedBoard('') }}
          className={`block w-full border-b border-border/50 px-1.5 py-1 text-left hover:bg-elevated ${active?.symbol === item.symbol ? 'bg-accent/15' : ''}`}>
          <span className="flex justify-between gap-1 text-xs"><b className="truncate">{item.name}</b><span className={Number(item.change_pct) >= 0 ? 'text-bull' : 'text-bear'}>{pct(item.change_pct)}</span></span>
          <span className="flex justify-between text-[10px] text-muted"><span>{item.symbol}</span><span>{price(item.price)}</span></span>
        </button>)}
        {!!extraBoards.length && <div className="border-t border-border p-1 text-[11px] font-semibold text-muted">自选板块</div>}
        {extraBoards.map(code => <button type="button" key={code} onClick={() => setSelectedBoard(code)}
          className={`block w-full px-1.5 py-1 text-left text-xs hover:bg-elevated ${selectedBoard === code ? 'bg-accent/15 text-accent' : ''}`}>{code} · 板块行情</button>)}</div>
        {!shown.length && <p className="p-2 text-xs text-muted">暂无已录入持仓</p>}
      </aside>}
      {layoutMode === 'side' && <div role="separator" aria-label="拖动调整持仓列表宽度" aria-orientation="vertical" title="拖动调整持仓列表宽度"
        onPointerDown={event => resizePane('left', event)} className="portfolio-split-handle cursor-ew-resize touch-none bg-border/60 hover:bg-accent active:bg-accent" />}
      {selectedBoard ? <BoardDetail code={selectedBoard} day={day} news={news.data?.items || []} visible={visible} onSelectSymbol={symbol => { setSelected(symbol); setSelectedBoard('') }} />
        : active ? <Detail item={active} day={day} latestBars={usableMinuteData[active.symbol] || []} minuteSource={minute.data?.source} news={news.data?.items || []} visible={visible}
          trades={(tradeHistory.data?.trades || []).filter(trade => trade.symbol === active.symbol)} linkedBoardCode={linkedBoards[active.symbol] || ''} linkedBoardName={linkedBoardNames[active.symbol] || ''} boardOptions={boardOptions} onLinkedBoardChange={(code, name) => setLinkedBoard(active.symbol, code, name)} />
        : <p className="p-4 text-xs text-muted">暂无监控标的</p>}
      {layoutMode === 'side' && <div role="separator" aria-label="拖动调整策略栏宽度" aria-orientation="vertical" title="拖动调整策略栏宽度"
        onPointerDown={event => resizePane('right', event)} className="portfolio-split-handle cursor-ew-resize touch-none bg-border/60 hover:bg-accent active:bg-accent" />}
      {layoutMode === 'side' && <DecisionGuidePanel items={shown} day={latestDay} minuteData={usableMinuteData} source={minute.data?.source} aiText={aiText} aiBusy={aiBusy} externalText={externalText} news={news.data?.items || []} onAiReview={runAiReview} />}
    </div>}</>}
    <section className="mt-2 rounded border border-border bg-base/50 p-2 text-xs">
      <div className="flex justify-between gap-2"><b>{day} 操作时间线 · {tradeHistory.data?.trades.length ?? 0} 笔</b><span className="text-muted">用户提供/手工记录，非券商实时成交</span></div>
      {tradeHistory.data?.trade_summary && <div className="mt-1 grid gap-1 sm:grid-cols-3">
        <div className="rounded bg-surface px-2 py-1">已配对做T净收益 <b className={Number(tradeHistory.data.trade_summary.realised_t_pnl) >= 0 ? 'text-bull' : 'text-bear'}>¥{tradeHistory.data.trade_summary.realised_t_pnl}</b></div>
        <div className="rounded bg-surface px-2 py-1">交易费用 <b>¥{tradeHistory.data.trade_summary.total_fees}</b></div>
        <div className="rounded bg-surface px-2 py-1">未配对净增仓 <b>{tradeHistory.data.trade_summary.items.reduce((sum, row) => sum + row.unmatched_buy_quantity, 0)}</b> 股/份</div>
      </div>}
      {tradeHistory.data?.trade_summary && <p className="mt-1 text-[10px] text-muted">{tradeHistory.data.trade_summary.method}；{tradeHistory.data.trade_summary.notice}</p>}
      {tradeReplay.data && <div className="mt-1 border-t border-border/50 pt-1">
        <div className="mb-1 flex flex-wrap items-center gap-2 rounded bg-surface px-2 py-1">
          <span>事后理论模拟：</span><label className="flex items-center gap-1">每只标的低点买入/高点卖出
            <input aria-label="理论模拟数量" type="number" min={1} step={100} value={hindsightQuantity}
              onChange={e => setHindsightQuantity(Math.max(1, Number(e.target.value) || 1))}
              className="w-24 rounded border border-border bg-base px-1 py-0.5 text-right" /> 股</label>
          <span className="text-[10px] text-muted">按每只复盘标的分别计算，已扣买卖手续费</span>
        </div>
        <div className="grid gap-1 sm:grid-cols-4">
        <div className="rounded bg-surface px-2 py-1">相对完全不交易 <b className={Number(tradeReplay.data.actual_vs_no_trade) >= 0 ? 'text-bull' : 'text-bear'}>¥{tradeReplay.data.actual_vs_no_trade}</b></div>
        <div className="rounded bg-surface px-2 py-1">额外加仓影响 <b className={Number(tradeReplay.data.extra_position_effect) >= 0 ? 'text-bull' : 'text-bear'}>¥{tradeReplay.data.extra_position_effect}</b></div>
        <div className="rounded bg-surface px-2 py-1">增量策略最大回撤 <b>¥{tradeReplay.data.max_drawdown_yuan}</b>{tradeReplay.data.max_drawdown_pct_of_snapshot_assets && <span className="text-muted"> · {tradeReplay.data.max_drawdown_pct_of_snapshot_assets}%</span>}</div>
        <div className="rounded bg-surface px-2 py-1">事后理论最优（低买高卖） <b>¥{tradeReplay.data.hindsight_optimal_pnl}</b></div>
        </div>
      </div>}
      {tradeReplay.data && <p className="mt-1 text-[10px] text-muted">分钟价校验 {tradeReplay.data.fill_validation.within_range}/{tradeReplay.data.fill_validation.checked} 笔落在当分钟高低区间；{tradeReplay.data.notice}</p>}
      {tradeReplay.isError && <p className="mt-1 text-[10px] text-warning">分钟复盘数据暂不可用，成交账本仍已保留。</p>}
      {tradeHistory.isError && <p className="mt-1 text-warning">交易记录暂不可用</p>}
      <div className="mt-1 max-h-32 overflow-auto">{(tradeHistory.data?.trades || []).map(trade => <div key={trade.fingerprint}
        className="flex flex-wrap gap-x-3 border-t border-border/40 py-1 font-mono">
        <span>{trade.trade_time}</span><span>{trade.symbol}</span><b className={trade.side === 'buy' ? 'text-bull' : 'text-bear'}>{trade.side === 'buy' ? '买入' : '卖出'}</b>
        <span>{trade.quantity} × ¥{trade.price}</span><span>佣金 ¥{trade.commission}</span><span className="text-muted">{trade.verified ? '已核验' : '待核对'}</span>
      </div>)}</div>
      {!tradeHistory.isLoading && !tradeHistory.data?.trades.length && !tradeHistory.isError && <p className="mt-1 text-muted">当日无已记录成交</p>}
    </section>
    {menu && createPortal(<div role="menu" style={{ left: menu.x, top: menu.y }} className="fixed z-[10000] max-h-[90vh] w-52 overflow-auto rounded border border-border bg-surface p-1.5 text-xs shadow-2xl" onClick={e => e.stopPropagation()}>
      <div className="px-2 py-1 font-semibold">显示内容</div>
      {(Object.keys(PANEL_LABEL) as Panel[]).map(key => <button role="menuitemcheckbox" aria-checked={visible[key]} type="button" key={key} onClick={() => toggle(key)}
        className="block w-full rounded px-2 py-1 text-left hover:bg-elevated">{visible[key] ? '☑' : '□'} {PANEL_LABEL[key]}</button>)}
      <div className="mt-1 border-t border-border px-2 py-1 font-semibold">添加个股 / ETF / 指数</div>
      <div className="flex gap-1 px-1"><input aria-label="添加证券代码" value={symbolInput} onChange={e => setSymbolInput(e.target.value)}
        onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') addSymbol() }} placeholder="输入名称或代码" className="min-w-0 w-full rounded border border-border bg-base px-1" />
        <button type="button" onClick={() => addSymbol()} className="text-accent">添加</button></div>
      {!!symbolInput.trim() && !!symbolMatches.data?.results?.length && <div className="mt-1 max-h-32 overflow-auto rounded border border-border bg-base">
        {symbolMatches.data.results.map(result => <button type="button" key={`${result.symbol}-${result.asset_type || ''}`} onClick={() => addSymbol(result.symbol)}
          className="block w-full px-2 py-1 text-left hover:bg-elevated"><b>{result.name || result.symbol}</b><span className="ml-1 font-mono text-[10px] text-muted">{result.symbol}</span><span className="float-right text-[10px] text-muted">{result.asset_type || 'stock'}</span></button>)}
      </div>}
      {symbolError && <p className="px-2 text-danger">{symbolError}</p>}
      <div className="mt-1 border-t border-border px-2 py-1 font-semibold">添加板块</div>
      <div className="flex gap-1 px-1"><input aria-label="搜索板块名称或代码" value={boardInput} onChange={e => { setBoardInput(e.target.value); setBoardError('') }}
        onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') addBoard() }} placeholder="搜索板块名称或 BK1036" className="min-w-0 w-full rounded border border-border bg-base px-1" />
        <button type="button" onClick={() => addBoard()} className="text-accent">添加</button></div>
      {!!boardMatches.length && <div className="mt-1 max-h-32 overflow-auto rounded border border-border bg-base">
        {boardMatches.map(item => <button type="button" key={item.code} onClick={() => { setBoardInput(item.name); setBoardError(''); addBoard(item.name) }}
          className="block w-full px-2 py-1 text-left hover:bg-elevated"><b>{item.name}</b><span className="ml-1 font-mono text-[10px] text-muted">{item.code}</span>{item.pct != null && <span className={`float-right text-[10px] ${item.pct >= 0 ? 'text-bull' : 'text-bear'}`}>{item.pct > 0 ? '+' : ''}{item.pct}%</span>}</button>)}
      </div>}
      {boardError && <p className="px-2 text-danger">{boardError}</p>}
      <div className="mt-1 border-t border-border px-2 py-1 font-semibold">选择关联板块</div>
      <div className="max-h-28 overflow-auto">{items.filter(item => item.board).map(item => <button key={item.symbol} type="button"
        className="block w-full truncate px-2 py-1 text-left hover:bg-elevated" onClick={() => { setSelected(item.symbol); setSelectedBoard(''); setMenu(null) }}>
        {item.board?.name} · {item.symbol}</button>)}</div>
      <p className="px-2 text-[10px] text-muted">新标的可查看真实分钟K；未绑定板块时显示不可用。目录来源：{boardSearch.data?.source || sectorCatalog.data?.source || '读取中…'}。</p>
      <button type="button" onClick={() => setMenu(null)} className="w-full px-2 py-1 text-left text-accent">关闭</button>
    </div>, document.body)}
  </section>
}
