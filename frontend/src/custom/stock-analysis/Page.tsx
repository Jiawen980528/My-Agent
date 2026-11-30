import { useState, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Sparkles, LineChart, History as HistoryIcon, Loader2, ExternalLink, Bell, AlertTriangle } from 'lucide-react'
import { PageHeader } from '@/components/PageHeader'
import { EmptyState } from '@/components/EmptyState'
import { StockFinancialSearch } from '@/components/financials/StockFinancialSearch'
import { StockPreviewDialog } from '@/components/StockPreviewDialog'
import { LastStockChip } from '@/components/LastStockChip'
import { AnalysisKChart, type PriceLevel, type LevelType } from '@/components/stock-analysis/AnalysisKChart'
import { PriceAlertDialog } from '@/components/stock-analysis/PriceAlertDialog'
import { MiniIntraday } from '@/components/stock-table/MiniIntraday'
import { api } from '@/lib/api'
import { useLastStock } from '@/lib/useLastStock'
import { QK } from '@/lib/queryKeys'
import { toast } from '@/components/Toast'
import {
  startAnalysis, findTodayReport, useHistoryReports,
  deleteReport, openHistoryReport, loadHistory,
} from '@/lib/stockAnalysisStore'

/**
 * 个股分析页 —— 日 K + 关键价位(压力/支撑/密集区/枢轴/前高前低)+ AI 四维分析。
 *
 * 与财务分析页的区别:
 *  - 以【行情 + 关键价位】为视觉主体(专用日 K 图表,不复用个股对话框图表)
 *  - AI 分析输出客观技术状态与风险提示(非买卖建议、非财务质量评级)
 *  - 报告胶囊用蓝色系,与财务分析(紫色)并存
 */
export function StockAnalysis() {
  const [searchParams] = useSearchParams()
  const querySymbol = searchParams.get('symbol')?.trim() || ''
  const queryName = searchParams.get('name')?.trim() || ''
  const [symbol, setSymbol] = useState<string>(querySymbol)
  const [name, setName] = useState<string>(queryName)
  const [checking, setChecking] = useState(false)
  const [confirmReport, setConfirmReport] = useState<{ id: string; created_at: string; focus: string } | null>(null)
  const [previewSymbol, setPreviewSymbol] = useState<string | null>(null)
  const [showPriceAlerts, setShowPriceAlerts] = useState(false)
  const { last: lastStock, remember: rememberStock } = useLastStock('stock-analysis')

  // 进入页面立即加载历史报告(供右侧常驻列表)。store 内部有 historyLoaded 去重, 重复调用安全。
  useEffect(() => { loadHistory() }, [])

  // 自动恢复上次选中的股票(切走再回来不丢)。useLastStock 的 last 来自 localStorage, 同步可用。
  useEffect(() => {
    if (!querySymbol && !symbol && lastStock) {
      setSymbol(lastStock.symbol)
      setName(lastStock.name)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [querySymbol])

  useEffect(() => {
    if (!querySymbol) return
    setSymbol(querySymbol)
    if (queryName) setName(queryName)
    rememberStock(querySymbol, queryName)
  }, [querySymbol, queryName, rememberStock])

  const onSelect = (sym: string, nm: string) => {
    setSymbol(sym)
    setName(nm)
    setConfirmReport(null)
    setShowPriceAlerts(false)
    rememberStock(sym, nm)
  }

  const handleAnalyze = async () => {
    if (!symbol || checking) return
    setChecking(true)
    try {
      // 当日已分析过 → 二次确认(查看今日报告 / 重新分析)
      const today = await findTodayReport(symbol)
      if (today) {
        setConfirmReport({ id: today.id, created_at: today.created_at, focus: today.focus })
      } else {
        await doAnalysis()
      }
    } catch {
      await doAnalysis()
    } finally {
      setChecking(false)
    }
  }

  const doAnalysis = async () => {
    const r = await startAnalysis(symbol, name)
    if (r.error) toast(r.error, 'error')
  }

  return (
    <>
      <PageHeader
        title="个股分析"
        subtitle="日 K · 关键价位 · AI 四维分析(技术 / 基本面 / 财务 / 消息面)"
        right={
          <div className="flex items-center gap-2">
            <LastStockChip stock={lastStock} onSelect={onSelect} />
          </div>
        }
      />

      <div className="w-full px-8 py-6 space-y-6">
        {/* 搜索栏 */}
        <div className="flex items-center gap-3">
          <div className="w-72">
            <StockFinancialSearch onSelect={onSelect} assetTypes="stock,index" />
          </div>
          {symbol && (
            <>
              <button
                onClick={() => setPreviewSymbol(symbol)}
                title="查看个股日 K 详情"
                className="group flex items-center gap-2 text-sm rounded-md px-1.5 py-0.5 -mx-1.5 hover:bg-elevated transition-colors"
              >
                <span className="text-foreground font-medium group-hover:text-sky-300 transition-colors">{name || symbol}</span>
                <span className="text-[10px] font-mono text-muted">{symbol}</span>
                <ExternalLink className="h-3 w-3 text-muted opacity-0 group-hover:opacity-100 transition-opacity" />
              </button>
              <button
                onClick={handleAnalyze}
                disabled={checking}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn bg-gradient-to-r from-sky-500/25 to-blue-500/15 border border-sky-400/30 text-sky-300 text-xs font-medium hover:from-sky-500/35 hover:to-blue-500/25 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                AI 个股分析
              </button>
              <button
                onClick={() => setShowPriceAlerts(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-btn border border-sky-400/25 bg-sky-400/[0.08] text-sky-300 text-xs font-medium hover:border-sky-400/40 hover:bg-sky-400/[0.12] transition-all"
                title="设置价格点位提醒"
              >
                <Bell className="h-3.5 w-3.5" />
                点位提醒
              </button>
            </>
          )}
        </div>

        {/* 主体:左侧当前个股看板 + 右侧常驻历史报告 */}
        <div className="grid grid-cols-[1fr_288px] gap-6 items-start">
          <div className="min-w-0">
            {!symbol ? (
              <EmptyState
                icon={LineChart}
                title="选择一只股票开始分析"
                hint="搜索代码或名称,查看日 K 与关键价位,并可让 AI 进行技术面 / 基本面 / 财务面 / 消息面四维综合分析。"
              />
            ) : (
              <StockAnalysisBoard symbol={symbol} name={name} />
            )}
          </div>
          <HistorySidebar />
        </div>
      </div>

      {/* 二次确认:已有历史报告 */}
      {confirmReport && (
        <ConfirmModal
          report={confirmReport}
          onView={() => { openHistoryReport(confirmReport.id); setConfirmReport(null) }}
          onRedo={async () => { setConfirmReport(null); await doAnalysis() }}
          onClose={() => setConfirmReport(null)}
        />
      )}

      {/* 个股日 K 详情对话框(点击名称/代码打开) */}
      <StockPreviewDialog
        symbol={previewSymbol}
        name={previewSymbol === symbol ? name : undefined}
        triggerInfo={null}
        onClose={() => setPreviewSymbol(null)}
      />

      {showPriceAlerts && symbol && (
        <PriceAlertDialog
          key={symbol}
          symbol={symbol}
          name={name}
          onClose={() => setShowPriceAlerts(false)}
        />
      )}
    </>
  )
}

// ===== 分析看板:日 K + 关键价位 =====
function StockAnalysisBoard({ symbol, name }: { symbol: string; name?: string }) {
  const kline = useQuery({
    // QK 集中键 (start/end 空串 = 滚动最近窗口, 无日期边界)。收益: 键进集中
    // 管理, 且 useQuoteStream 的焦点股增量合并对无边界键生效 — 此前私拼 3 元
    // 键永远修补不到; 注意合并依赖 _focusSymbol (预览弹窗设置焦点), 看板单独
    // 打开时仍靠 60s staleTime 重拉, 与其他日K入口的键 (带真实日期) 不共享。
    queryKey: QK.kline(symbol, '', ''),
    queryFn: () => api.klineDaily(symbol, 250),
    enabled: !!symbol,
    staleTime: 60_000,
    placeholderData: (prev: any, prevQuery: any) =>
      (prevQuery?.queryKey as readonly unknown[] | undefined)?.[1] === symbol ? prev : undefined,
  })

  const levelsQ = useQuery({
    queryKey: QK.stockLevels(symbol),
    queryFn: () => api.stockAnalysisLevels(symbol, 250),
    enabled: !!symbol,
    staleTime: 60_000,
  })

  const minuteQ = useQuery({
    queryKey: ['stock-analysis-realtime-minute', symbol],
    queryFn: () => api.klineMinute(symbol, undefined, true),
    enabled: !!symbol,
    refetchInterval: 30_000,
    staleTime: 20_000,
  })

  const contextQ = useQuery({
    queryKey: ['stock-analysis-market-context', symbol],
    queryFn: async () => {
      const response = await fetch(`/quant/api/myagent/quant/portfolio/board/${encodeURIComponent(symbol)}`, { credentials: 'include' })
      if (!response.ok) throw new Error(`板块上下文请求失败 ${response.status}`)
      return response.json() as Promise<{
        board?: { name?: string; change_pct?: number | null; strength?: string | null }
        leader?: { name?: string; symbol?: string; change_pct?: number | null }
        market?: { score?: number | null; label?: string | null }
        source?: string
        status?: string
      }>
    },
    enabled: !!symbol,
    refetchInterval: 60_000,
    staleTime: 30_000,
  })

  const newsQ = useQuery({
    queryKey: ['stock-analysis-news', symbol, name],
    queryFn: async () => {
      const params = new URLSearchParams({ interval: '5', symbol })
      if (name) params.set('name', name)
      const response = await fetch(`/quant/api/myagent/quant/news?${params.toString()}`, { credentials: 'include' })
      if (!response.ok) throw new Error(`个股新闻请求失败 ${response.status}`)
      return response.json() as Promise<{ items?: Array<{ title: string; url: string; source?: string; published_at?: string; bias?: string; watch_reason?: string }>; status?: string; notice?: string; source?: string }>
    },
    enabled: !!symbol,
    refetchInterval: 180_000,
    staleTime: 120_000,
  })

  if (kline.isLoading) {
    return <div className="flex items-center justify-center py-20"><Loader2 className="h-5 w-5 animate-spin text-muted" /></div>
  }

  if (kline.isError) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="日 K 数据加载失败"
        hint="请检查网络或数据源配置后重试。"
      />
    )
  }

  const rows = kline.data?.rows ?? []
  if (rows.length === 0) {
    return <EmptyState icon={LineChart} title="暂无日 K 数据" hint="该标的尚未同步日 K,请先在数据页或自选页同步。" />
  }

  const levels = (levelsQ.data?.levels ?? {}) as Record<LevelType, PriceLevel[]>

  // 涨跌色:最后一根 K 线收 vs 前一根收(无前日则按开收判断)
  const last = rows[rows.length - 1]
  const prev = rows[rows.length - 2]
  const curClose = levelsQ.data?.close
  const isUp = prev ? (last.close >= prev.close) : (last.close >= last.open)
  const minuteRows = minuteQ.data?.rows ?? []
  const minuteLast = minuteRows.at(-1)
  const minutePrevClose = minuteQ.data?.prev_close ?? null
  const minutePct = minuteLast && minutePrevClose ? (minuteLast.close / minutePrevClose - 1) * 100 : null

  return (
    <div className="rounded-card border border-border/60 bg-surface/40 overflow-hidden">
      <div className="px-4 py-3 border-b border-border/40">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <LineChart className="h-4 w-4 text-sky-400 shrink-0" />
            <span className="text-sm font-medium text-foreground">关键价位分析</span>
          </div>
          <div className="flex items-baseline gap-2 shrink-0">
            <span className="text-[10px] text-muted">{rows.length} 个交易日</span>
            <span className="text-[10px] text-muted/60">·</span>
            <span className="text-[10px] text-muted">当前价</span>
            <span className={`text-[16px] leading-6 font-mono font-bold ${isUp ? 'text-bull' : 'text-bear'}`}>
              {curClose?.toFixed(2) ?? '—'}
            </span>
          </div>
        </div>
      </div>
      <div className="p-3">
        <section className="mb-3 grid grid-cols-2 gap-2 rounded-lg border border-border/40 bg-base/20 px-3 py-2 text-[10px] sm:grid-cols-4" aria-label="个股市场上下文">
          <div><span className="text-muted">关联板块</span><div className="mt-0.5 font-medium">{contextQ.data?.board?.name ?? '不可用'}</div><span className="text-muted">{contextQ.data?.board?.change_pct == null ? '—' : `${contextQ.data.board.change_pct >= 0 ? '+' : ''}${contextQ.data.board.change_pct.toFixed(2)}%`} · {contextQ.data?.board?.strength ?? '强弱待确认'}</span></div>
          <div><span className="text-muted">板块龙头</span><div className="mt-0.5 font-medium">{contextQ.data?.leader?.name ?? '不可用'}</div><span className="text-muted">{contextQ.data?.leader?.change_pct == null ? '—' : `${contextQ.data.leader.change_pct >= 0 ? '+' : ''}${contextQ.data.leader.change_pct.toFixed(2)}%`}</span></div>
          <div><span className="text-muted">市场情绪</span><div className="mt-0.5 font-medium">{contextQ.data?.market?.score == null ? '不可用' : contextQ.data.market.score}</div><span className="text-muted">{contextQ.data?.market?.label ?? '等待真实快照'}</span></div>
          <div><span className="text-muted">上下文来源</span><div className="mt-0.5 font-medium">{contextQ.data?.source ?? (contextQ.isLoading ? '读取中…' : '不可用')}</div><span className="text-muted">不以个股涨跌替代板块/资金数据</span></div>
        </section>
        <section className="mb-3 rounded-lg border border-border/40 bg-base/20 px-3 py-2" aria-label="实时分时">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2"><b className="text-[11px]">实时分时</b><span className="text-[10px] text-muted">30 秒刷新 · {minuteQ.data?.source === 'live' ? '实时源' : minuteQ.data?.source === 'local' ? '本地 TickFlow' : '等待真实数据'}</span></div>
            <div className="flex items-baseline gap-2 font-mono text-xs"><span>{minuteLast?.close == null ? '—' : minuteLast.close.toFixed(3)}</span><span className={minutePct == null ? 'text-muted' : minutePct >= 0 ? 'text-bull' : 'text-bear'}>{minutePct == null ? '—' : `${minutePct >= 0 ? '+' : ''}${minutePct.toFixed(2)}%`}</span><span className="text-[10px] text-muted">{minuteLast?.datetime ?? '暂无时间'}</span></div>
          </div>
          {minuteRows.length ? <div className="overflow-x-auto"><MiniIntraday rows={minuteRows} prevClose={minutePrevClose} changePct={minutePct == null ? null : minutePct / 100} width={760} height={150} volume /></div> : <div className="flex h-24 items-center justify-center text-[10px] text-muted">{minuteQ.isLoading ? '读取实时分时…' : '暂无真实分时数据；不会用日 K 插值替代'}</div>}
        </section>
        <section className="mb-3 rounded-lg border border-border/40 bg-base/20 px-3 py-2" aria-label="个股相关新闻">
          <div className="mb-1 flex items-center justify-between gap-2"><b className="text-[11px]">个股相关新闻</b><span className="text-[10px] text-muted">{newsQ.data?.source ?? '公开新闻'} · 标题初判</span></div>
          {newsQ.data?.items?.length ? <div className="space-y-1">{newsQ.data.items.slice(0, 4).map((item, index) => <a key={`${item.url}-${index}`} href={item.url} target="_blank" rel="noopener noreferrer" className="block rounded bg-surface/50 px-2 py-1 hover:bg-elevated"><div className="flex items-start justify-between gap-2"><span className="line-clamp-2 text-[10px]">{item.title}</span><span className={item.bias === '可能利好' ? 'shrink-0 text-bull' : item.bias === '可能利空' ? 'shrink-0 text-bear' : 'shrink-0 text-muted'}>{item.bias ?? '待判断'}</span></div><div className="mt-0.5 text-[9px] text-muted">{item.source ?? '来源未知'} · {item.published_at ?? '时间未知'}{item.watch_reason ? ` · ${item.watch_reason}` : ''}</div></a>)}</div> : <div className="py-2 text-center text-[10px] text-muted">{newsQ.isLoading ? '读取个股新闻…' : newsQ.data?.notice ?? '暂无命中个股新闻；可查看市场新闻页获取背景信息。'}</div>}
        </section>
        <AnalysisKChart
          rows={rows}
          levels={levels}
          series={levelsQ.data?.series}
          seriesDates={levelsQ.data?.dates}
          defaultLevelTypes={['sr', 'pivot', 'keltner_s']}
          height={480}
        />
        <TechnicalSummary row={last} series={levelsQ.data?.series} seriesDates={levelsQ.data?.dates} />
      </div>
    </div>
  )
}

/** 个股分析页的统一技术指标摘要；缺失数据保持“—”，不使用 0 伪造读数。 */
function TechnicalSummary({ row, series, seriesDates }: { row: any; series?: any; seriesDates?: string[] }) {
  const value = (candidate: unknown, digits = 2) => {
    const number = Number(candidate)
    return Number.isFinite(number) ? number.toFixed(digits) : '—'
  }
  const lastSeriesValue = (values?: unknown[]) => {
    if (!Array.isArray(values)) return null
    for (let index = values.length - 1; index >= 0; index -= 1) {
      const number = Number(values[index])
      if (Number.isFinite(number)) return number
    }
    return null
  }
  const boll = series?.boll
  const bollUpper = lastSeriesValue(boll?.upper)
  const bollMid = lastSeriesValue(boll?.mid)
  const bollLower = lastSeriesValue(boll?.lower)
  const kdjK = row?.kdj_k ?? row?.k
  const kdjD = row?.kdj_d ?? row?.d
  const kdjJ = row?.kdj_j ?? row?.j
  return (
    <section className="mt-3 rounded-lg border border-border/40 bg-base/20 px-3 py-2" aria-label="技术指标摘要">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <b className="text-[11px]">技术指标 · {row?.date || '最新交易日'}</b>
        <span className="text-[10px] text-muted">日线 · {seriesDates?.length ? `指标序列 ${seriesDates.length} 根` : '序列未返回'}</span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 text-[10px] sm:grid-cols-4">
        <div className="rounded border border-border/50 bg-surface/50 p-2"><span className="text-muted">MACD</span><div className="mt-1 font-mono">DIF {value(row?.macd_dif, 3)}</div><div className="font-mono">DEA {value(row?.macd_dea, 3)}</div><div className="font-mono">柱 {value(row?.macd_hist, 3)}</div></div>
        <div className="rounded border border-border/50 bg-surface/50 p-2"><span className="text-muted">KDJ</span><div className="mt-1 font-mono">K {value(kdjK, 1)}</div><div className="font-mono">D {value(kdjD, 1)}</div><div className="font-mono">J {value(kdjJ, 1)}</div></div>
        <div className="rounded border border-border/50 bg-surface/50 p-2"><span className="text-muted">RSI</span><div className="mt-1 font-mono">RSI6 {value(row?.rsi_6, 1)}</div><div className="font-mono">RSI14 {value(row?.rsi_14, 1)}</div><div className="font-mono">RSI24 {value(row?.rsi_24, 1)}</div></div>
        <div className="rounded border border-border/50 bg-surface/50 p-2"><span className="text-muted">BOLL</span><div className="mt-1 font-mono">上 {value(bollUpper)}</div><div className="font-mono">中 {value(bollMid)}</div><div className="font-mono">下 {value(bollLower)}</div></div>
      </div>
      <p className="mt-2 text-[10px] text-muted">指标来自当前日 K 与独立指标序列；数据不足时显示“—”，不会用普通涨跌幅替代技术指标。</p>
    </section>
  )
}

// ===== 左侧常驻:历史报告侧栏(所有股票,按时间倒序平铺) =====
function HistorySidebar() {
  const { reports, loaded } = useHistoryReports()

  return (
    <aside className="self-start sticky top-0">
      <div className="rounded-card border border-border/60 bg-surface/40 overflow-hidden">
        <div className="px-3 py-2.5 border-b border-border/40 flex items-center gap-2">
          <HistoryIcon className="h-3.5 w-3.5 text-sky-400 shrink-0" />
          <span className="text-xs font-medium text-foreground">历史报告</span>
          {loaded && reports.length > 0 && (
            <span className="ml-auto text-[10px] text-muted">{reports.length}</span>
          )}
        </div>

        {!loaded ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="h-4 w-4 animate-spin text-muted" />
          </div>
        ) : reports.length === 0 ? (
          <div className="px-3 py-10 text-center">
            <p className="text-xs text-muted">还没有任何个股分析报告</p>
            <p className="text-[10px] text-muted/60 mt-1">选一只股票,点「AI 个股分析」生成</p>
          </div>
        ) : (
          <div className="max-h-[calc(100vh-220px)] overflow-y-auto p-2 space-y-1.5">
            {reports.map(r => (
              <div
                key={r.id}
                className="group rounded-lg border border-border/40 bg-elevated/20 p-2.5 hover:border-border hover:bg-elevated/40 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    onClick={() => openHistoryReport(r.id)}
                    className="flex-1 text-left min-w-0"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-medium text-foreground truncate">{r.name || r.symbol}</span>
                      <span className="text-[10px] font-mono text-muted shrink-0">{r.symbol}</span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted">
                      <span>{fmtRelative(r.created_at)}</span>
                      {r.close != null && <span className="font-mono">价 {r.close.toFixed(2)}</span>}
                      {r.focus && <span className="text-sky-300/70 truncate">关注: {r.focus}</span>}
                    </div>
                    {r.summary && (
                      <div className="mt-1 text-[11px] text-muted truncate">{r.summary}</div>
                    )}
                  </button>
                  <button
                    onClick={() => { deleteReport(r.id); toast('已删除', 'success') }}
                    className="shrink-0 text-[10px] text-muted/60 hover:text-danger transition-colors px-1 py-0.5 opacity-0 group-hover:opacity-100"
                    title="删除"
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  )
}

// ===== 二次确认弹窗 =====
function ConfirmModal({ report, onView, onRedo, onClose }: {
  report: { id: string; created_at: string; focus: string }
  onView: () => void
  onRedo: () => void
  onClose: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4" onClick={onClose}>
      <div
        className="w-full max-w-sm bg-surface border border-border rounded-2xl p-5 shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 mb-2">
          <HistoryIcon className="h-4 w-4 text-sky-400" />
          <span className="text-sm font-medium text-foreground">该个股已有分析报告</span>
        </div>
        <p className="text-xs text-secondary leading-relaxed mb-1">
          最近一次报告生成于 <span className="text-foreground">{fmtRelative(report.created_at)}</span>。
        </p>
        {report.focus && <p className="text-xs text-muted mb-1">关注点: {report.focus}</p>}
        <p className="text-xs text-muted mb-4">可直接查看历史,或重新生成一份新报告。</p>
        <div className="flex gap-2">
          <button onClick={onView}
            className="flex-1 h-8 rounded-lg bg-elevated border border-border text-xs text-secondary hover:text-foreground transition-colors">
            查看历史
          </button>
          <button onClick={onRedo}
            className="flex-1 h-8 rounded-lg bg-gradient-to-r from-sky-500/20 to-blue-500/15 border border-sky-400/30 text-xs text-sky-300 hover:from-sky-500/30 transition-all">
            重新分析
          </button>
        </div>
      </div>
    </div>
  )
}

function fmtRelative(iso: string): string {
  try {
    const t = new Date(iso).getTime()
    const diff = Date.now() - t
    if (diff < 60_000) return '刚刚'
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
    if (diff < 7 * 86400_000) return `${Math.floor(diff / 86400_000)} 天前`
    return new Date(iso).toLocaleDateString('zh-CN')
  } catch { return iso }
}
