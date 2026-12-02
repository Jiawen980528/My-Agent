/**
 * 看板组件注册表 — 每个可摆放组件的类型、标签、图标、尺寸约束与渲染。
 *
 * render(ctx, item?) 输出该组件的完整卡片(自带边框/标题, 与抽离前视觉一致);
 * DashboardGrid 负责定位/拖拽/缩放壳, 不感知具体组件内部。
 */
import type { CSSProperties } from 'react'
import type { ReactNode } from 'react'
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { ArrowUpRight, BarChart3, BellRing, Bot, Flame, Gauge, LineChart, Link2, Sparkles, Target, TrendingUp, TrendingDown, Coins, Repeat } from 'lucide-react'
import { api, type AlertEvent, type MarketSnapshotRow, type OverviewMarket } from '@/lib/api'
import { fmtBigNum } from '@/lib/format'
import { cn } from '@/lib/cn'
import type { DimensionMembersTarget } from '@/components/DimensionMembersDialog'
import { SealedBadge } from '@/components/SealedBadge'
import { scoreColor, fmtPrice, fmtStockPct, pctClass, compactCount, SectionTitle, MiniMetric, KpiCell } from './shared'
import { EmotionScoreConfigDialog } from './EmotionScoreConfigDialog'
import {
  IndexTickerList, BreadthBar, DistributionBars, EmotionRadar, LadderMini, StockList, HotRankCard, MonitorWidget,
  stockListNav, rankNav,
} from './widgets'
import type { DashboardItem, WidgetType } from './layout'
import { ExternalLinkWidget } from './ExternalLinkWidget'
import { FundFlowPanel } from '@/components/FundFlowPanel'
import { HoldingsWidget, RecommendationWidget, SectorWatchWidget, SectorObserverWidget, MarketNewsWidget } from './MyAgentWidgets'
import { PortfolioMonitorWidget } from './PortfolioMonitorWidget'
import { PageWidget } from './PageWidget'
import { MarketOverviewWidget } from './MarketOverviewWidget'
import { startReviewGeneration, isReviewGenerating } from '@/lib/reviewStore'
import { useReviewState } from '@/lib/useReviewStore'
import { auctionResultPct } from './auctionUnits'

function cockpitPct(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`
}

/** 渲染上下文: 数据切片与交互回调(由 Dashboard 页提供, 组件不自取数据) */
export interface WidgetCtx {
  data: OverviewMarket
  score: number
  hasDepth: boolean
  sealedReady: boolean
  isSealedDegrade: boolean
  /** 来源榜当前选中的 symbol (StockPreviewDialog 高亮), source 如 'gain' | 'concept' | 'alert' */
  activeSymbol: (source: string) => string | undefined
  openStock: (source: string, symbol: string, name?: string, navList?: { symbol: string; name?: string }[]) => void
  openDimension: (t: DimensionMembersTarget) => void
  openAlert: (ev: AlertEvent, navList?: { symbol: string; name?: string }[]) => void
}

export interface WidgetDef {
  id: WidgetType
  label: string
  icon: typeof Flame
  minW: number
  minH: number
  /** 默认尺寸(添加新实例时), 布局默认坐标在 DEFAULT_LAYOUT */
  defW: number
  defH: number
  render: (ctx: WidgetCtx, item: DashboardItem) => ReactNode
}

function sectionCard(children: ReactNode, opts: { className?: string; style?: CSSProperties } = {}): ReactNode {
  return (
    <section
      style={opts.style}
      className={`h-full overflow-hidden rounded-card border border-border bg-surface/80 p-1.5 shadow-[0_1px_2px_hsl(var(--border)/0.4)] backdrop-blur-sm transition-shadow hover:shadow-[0_2px_8px_hsl(var(--border)/0.5)] ${opts.className ?? ''}`}
    >
      {children}
    </section>
  )
}

/** 情绪雷达卡片 — 自带评分口径配置入口 (齿轮 → 对话框)。
 *  单独成组件是因为对话框开关是卡片级状态, 不放进全局 WidgetCtx。 */
function EmotionRadarCard({ ctx }: { ctx: WidgetCtx }) {
  const [configOpen, setConfigOpen] = useState(false)
  return (
    <>
      {sectionCard(
        <>
          <SectionTitle
            icon={Sparkles}
            title="情绪雷达"
            hint={`情绪评分 ${ctx.score}`}
            onConfig={() => setConfigOpen(true)}
            configTitle="配置情绪评分的计算方式"
          />
          <EmotionRadar radar={ctx.data.radar} score={ctx.score} />
        </>,
        { style: { borderColor: `${scoreColor(ctx.score)}40` } },
      )}
      {configOpen && <EmotionScoreConfigDialog onClose={() => setConfigOpen(false)} />}
    </>
  )
}

/** 首屏市场驾驶舱：把用户最先要判断的“市场/情绪/竞价/版本”放在同一张卡内。
 * 这里只消费已有真实快照和竞价接口；没有数据时明确显示不可用，不用 0 替代。 */
function MarketCockpitWidget({ ctx }: { ctx: WidgetCtx }) {
  const auction = useQuery({
    queryKey: ['dashboard-cockpit-auction', ctx.data.as_of ?? 'latest'],
    queryFn: () => api.auctionBenchmark(ctx.data.as_of ?? undefined),
    refetchInterval: 60_000,
    staleTime: 30_000,
  })
  const volume = useQuery({
    queryKey: ['dashboard-cockpit-volume', ctx.data.as_of ?? 'latest'],
    queryFn: () => api.marketVolumeForecast(ctx.data.as_of ?? undefined),
    refetchInterval: 60_000,
    staleTime: 30_000,
  })
  const forecastReview = useQuery({
    queryKey: ['dashboard-cockpit-forecast-review'],
    queryFn: async () => {
      const response = await fetch('/quant/api/myagent/forecast-review', { credentials: 'include' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json() as Promise<{
        summary?: { resolved?: number; success_rate?: number | null; pending?: number }
        items?: Array<{
          id?: string
          trade_date?: string
          source?: string
          status?: 'pending' | 'hit' | 'miss'
          forecast_amount?: number
          actual_amount?: number
        }>
      }>
    },
    staleTime: 60_000,
  })
  const predictionHistory = useQuery({
    queryKey: ['dashboard-prediction-history'],
    queryFn: () => api.quantPredictions({ limit: 5 }),
    staleTime: 60_000,
    refetchInterval: 60_000,
  })
  const aiStatus = useQuery({
    queryKey: ['dashboard-cockpit-ai-status'],
    queryFn: api.strategyAiStatus,
    staleTime: 5 * 60_000,
  })
  const review = useReviewState()
  const aiGenerating = isReviewGenerating()
  const avg = Number(ctx.data.breadth.avg_pct)
  const direction = ctx.data.breadth.total <= 0 ? '等待真实快照'
    : avg >= 0.5 && ctx.data.breadth.up > ctx.data.breadth.down * 1.5 ? '偏强 · 反弹观察'
      : avg <= -0.5 && ctx.data.breadth.down > ctx.data.breadth.up * 1.2 ? '偏弱 · 防守优先'
        : '震荡 · 等待确认'
  const directionCls = direction.includes('强') ? 'text-bull' : direction.includes('弱') ? 'text-bear' : 'text-warning'
  const auctionItems = (auction.data?.items ?? []).filter(item => Number.isFinite(Number(item.auction_pct)))
  const avgAuction = auctionItems.length ? auctionItems.reduce((sum, item) => sum + Number(item.auction_pct), 0) / auctionItems.length : null
  const day0Values = auctionItems.map(item => auctionResultPct('day0_pct', item.day0_pct)).filter((value): value is number => value != null)
  const d1Values = auctionItems.map(item => auctionResultPct('d1_pct', item.d1_pct)).filter((value): value is number => value != null)
  const versionRows = [
    { label: '竞价强度', values: auctionItems.map(item => auctionResultPct('auction_pct', item.auction_pct)).filter((value): value is number => value != null) },
    { label: '当日收盘', values: day0Values },
    { label: '次日收盘', values: d1Values },
  ].map(item => ({ ...item, avg: item.values.length ? item.values.reduce((s, v) => s + v, 0) / item.values.length : null }))
    .map(item => ({ ...item, positiveRate: item.values.length ? item.values.filter(value => value > 0).length / item.values.length * 100 : null }))
    .filter(item => item.avg != null)
    .sort((a, b) => (b.avg ?? -Infinity) - (a.avg ?? -Infinity))
  const sectors = [
    ...ctx.data.industry_rank.leading.map(item => ({ ...item, kind: 'industry' as const })),
    ...ctx.data.concept_rank.leading.map(item => ({ ...item, kind: 'concept' as const })),
  ]
    .filter((item, index, rows) => rows.findIndex(row => row.name === item.name) === index)
    .sort((a, b) => b.avg_pct - a.avg_pct).slice(0, 4)
  const volumeStatus = volume.data?.status === 'ok'
    ? `全天 ${fmtBigNum(volume.data.forecast_amount ?? 0)} · ${cockpitPct(volume.data.current_vs_prior_pct)} / ${cockpitPct(volume.data.current_vs_historical_median_pct)}`
    : volume.data?.status === 'partial'
      ? (volume.data.coverage_notice ?? `分钟分区覆盖不足（${volume.data.covered_symbol_count ?? '—'}/${volume.data.symbol_count ?? '—'}），不作为全市场预测`)
      : (volume.data?.reason ?? '等待真实分钟成交额样本')
  const aiStatusText = aiStatus.isLoading ? '读取配置…' : aiStatus.data?.configured ? `${aiStatus.data.provider ?? 'AI'} 已配置` : '未配置，使用规则指引'
  const aiPreview = review.content.trim().replace(/[#*_`]/g, '').replace(/\s+/g, ' ').slice(0, 260)
  const ruleAnalysis = direction.includes('弱')
    ? `当前偏弱，先防守观察：上涨 ${ctx.data.breadth.up} 只、下跌 ${ctx.data.breadth.down} 只，市场广度尚未改善。反弹只有在量能同步、指数重新站回关键位置且强势板块扩散后才升级判断。`
    : direction.includes('强')
      ? `当前偏强，重点确认量价是否同步：上涨 ${ctx.data.breadth.up} 只、下跌 ${ctx.data.breadth.down} 只。靠近压力位不追高，若量能回落或强势板块快速收缩，信号降级为等待。`
      : `当前处于震荡状态：上涨 ${ctx.data.breadth.up} 只、下跌 ${ctx.data.breadth.down} 只。暂不把单一板块上涨当作反转，等待广度、量能和指数方向至少两项同步确认。`
  const historyItems = (forecastReview.data?.items ?? []).slice(0, 3)
  const predictionItems = (predictionHistory.data?.items ?? []).slice(0, 4)
  const historyStatus = (status?: string) => status === 'hit' ? '命中' : status === 'miss' ? '偏离' : '待复盘'
  const historyTone = (status?: string) => status === 'hit' ? 'text-bull' : status === 'miss' ? 'text-bear' : 'text-warning'
  const historyContext = historyItems.length
    ? `最近历史样本：${historyItems.map(item => `${item.trade_date ?? '未知日期'} ${historyStatus(item.status)}${item.source ? `(${item.source})` : ''}`).join('；')}`
    : '暂无可引用的历史样本'
  const runAiGuide = () => {
    if (aiGenerating) return
    void startReviewGeneration(undefined, `请基于当前真实市场快照生成简短的看板操作指引：市场状态${direction}，情绪${ctx.data.emotion.score}，上涨${ctx.data.breadth.up}、下跌${ctx.data.breadth.down}，成交额${fmtBigNum(ctx.data.amount.total)}，竞价样本均值${avgAuction == null ? '不可用' : `${avgAuction.toFixed(2)}%`}。${historyContext}。说明观察条件、支撑压力确认和不操作条件；只使用当前可见真实数据，历史复盘只能作为证据，不得自动下单或虚构信号。`)
  }
  return sectionCard(
    <div className="flex min-h-0 flex-col">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5"><Sparkles className="h-4 w-4 text-accent" /><div><h2 className="text-sm font-semibold">市场驾驶舱</h2><p className="text-[10px] text-muted">先判断市场环境，再看竞价和板块；个股详情点击右侧我的个股</p></div></div>
        <span className="text-[10px] text-muted">{ctx.data.as_of ?? '最新交易日'} · {ctx.data.quote_status?.is_trading_hours ? '交易中' : '非交易时段'}</span>
      </div>
      <div className="grid min-h-0 items-start gap-2 lg:grid-cols-[220px_minmax(260px,1fr)_minmax(280px,1.2fr)]">
        <div className="rounded border border-accent/30 bg-accent/5 p-1.5"><div className="mb-0.5 flex items-center justify-between"><b className="text-xs">情绪雷达</b><span className={cn('font-mono text-xs font-semibold', directionCls)}>{ctx.data.emotion.score}</span></div><EmotionRadar radar={ctx.data.radar} score={ctx.data.emotion.score} /></div>
        <div className="space-y-1.5 rounded border border-border bg-elevated/30 p-2">
          <div className="flex items-center justify-between"><b className="text-xs">当前市场判断</b><span className={cn('text-xs font-semibold', directionCls)}>{direction}</span></div>
          <div className="grid grid-cols-2 gap-1.5">
            <MiniMetric label="上涨 / 下跌" value={ctx.data.breadth.total ? `${ctx.data.breadth.up} / ${ctx.data.breadth.down}` : '不可用'} cls={ctx.data.breadth.up >= ctx.data.breadth.down ? 'text-bull' : 'text-bear'} />
            <MiniMetric label="涨停 / 跌停" value={ctx.data.breadth.total ? `${ctx.data.limit.limit_up} / ${ctx.data.limit.limit_down}` : '不可用'} cls="text-foreground" />
            <MiniMetric label="市场成交额" value={ctx.data.amount.total ? fmtBigNum(ctx.data.amount.total) : '不可用'} cls="text-accent" />
            <MiniMetric label="阿姆斯/TRIN" value={ctx.data.arms?.value == null ? '不可用' : ctx.data.arms.value.toFixed(2)} cls={ctx.data.arms?.value != null && ctx.data.arms.value >= 1 ? 'text-bear' : 'text-bull'} />
          </div>
          <div className="rounded bg-base/60 p-1.5 text-[10px] text-secondary"><div className="flex items-center justify-between gap-2"><span><Bot className="mr-1 inline h-3 w-3 text-accent" />AI指引：{direction.includes('弱') ? '不把盘中反抽当反转，等待指数站回关键均线和广度改善。' : direction.includes('强') ? '关注量能是否同步放大，靠近压力位不盲目追高。' : '保持等待，观察支撑/压力、量能和板块同步性。'}</span><button type="button" onClick={runAiGuide} disabled={aiGenerating} className="shrink-0 rounded border border-accent/50 px-1.5 py-0.5 text-accent disabled:opacity-50">{aiGenerating ? '生成中…' : '生成AI指引'}</button></div>{aiPreview && <p className="mt-1 border-t border-border/50 pt-1 text-secondary">{aiPreview}{review.content.length > 260 ? '…' : ''}</p>}{review.error && <p className="mt-1 text-warning">AI暂不可用：{review.error}</p>}</div>
          <Link to="/review" className="inline-flex items-center gap-1 text-[10px] text-accent hover:underline">查看完整AI分析与历史复盘 <ArrowUpRight className="h-3 w-3" /></Link>
        </div>
        <div className="space-y-1.5 rounded border border-border bg-elevated/30 p-2">
          <div className="flex items-center justify-between"><b className="text-xs">预测版本与集合竞价</b><span className="text-[9px] text-muted">同一时点独立记录</span></div>
          <div className="grid grid-cols-3 gap-1">
            <span className="rounded bg-base/60 p-1 text-[9px]">量化模型<br /><b className={volume.data?.status === 'ok' ? 'text-accent' : 'text-warning'}>{volume.data?.status === 'ok' ? fmtBigNum(volume.data.forecast_amount ?? 0) : volume.data?.status === 'partial' ? '覆盖不足' : '不可用'}</b><br /><span className="text-muted">{volume.data?.status === 'ok' ? '全天量能预测' : volume.data?.status === 'partial' ? `${volume.data.covered_symbol_count ?? '—'}/${volume.data.symbol_count ?? '—'}只` : volume.data?.reason ? '能力未启用' : '缺少真实样本'}</span></span>
            <span className="rounded bg-base/60 p-1 text-[9px]">本地AI<br /><b className={aiStatus.data?.configured ? 'text-accent' : 'text-warning'}>{aiStatus.data?.configured ? (aiStatus.data.provider ?? 'AI') : '规则降级'}</b><br /><span className="text-muted">{aiStatusText}</span></span>
            <span className="rounded bg-base/60 p-1 text-[9px]">公共事实<br /><b className="text-accent">{ctx.data.as_of ?? '—'}</b><br /><span className="text-muted">实时行情/板块快照</span></span>
          </div>
          <div className="flex items-center justify-between text-[10px]"><span>竞价样本均值</span><b className={cn('font-mono', avgAuction == null ? 'text-muted' : avgAuction >= 0 ? 'text-bull' : 'text-bear')}>{avgAuction == null ? '不可用' : `${avgAuction >= 0 ? '+' : ''}${avgAuction.toFixed(2)}%`}</b></div>
          <div className="rounded bg-base/60 p-1.5 text-[10px]"><div className="mb-1 flex items-center justify-between"><b>三个预测版本对照</b><span className="text-muted">同一批真实竞价样本 · 均值排序</span></div>{versionRows.length ? versionRows.map((item, index) => <div key={item.label} className="grid grid-cols-[1fr_auto_auto] items-center gap-2 border-t border-border/40 py-0.5 first:border-0"><span>{item.label}{index === 0 ? <span className="ml-1 rounded bg-accent/15 px-1 text-[9px] text-accent">当前最强</span> : null}</span><b className={cn('font-mono', (item.avg ?? 0) >= 0 ? 'text-bull' : 'text-bear')}>{(item.avg ?? 0) >= 0 ? '+' : ''}{(item.avg ?? 0).toFixed(2)}%</b><span className="text-[9px] text-muted">正收益 {item.positiveRate == null ? '—' : `${item.positiveRate.toFixed(0)}%`} · {item.values.length}样本</span></div>) : <div className="text-muted">样本不足，不能比较版本</div>}</div>
          <div className="rounded bg-base/60 p-1.5 text-[10px]"><div className="flex items-center justify-between"><span>今日量能预测</span><b className={volume.data?.status === 'ok' ? 'text-accent' : 'text-warning'}>{volume.data?.status === 'ok' ? fmtBigNum(volume.data.forecast_amount ?? 0) : volume.data?.status === 'partial' ? '覆盖不足' : '不可用'}</b></div><div className="mt-0.5 text-muted">较最近可用交易日 {volume.data?.status === 'ok' ? cockpitPct(volume.data?.current_vs_prior_pct) : '—'} · 较历史中位数 {volume.data?.status === 'ok' ? cockpitPct(volume.data?.current_vs_historical_median_pct) : '—'}</div><div className="mt-0.5 text-secondary">{volumeStatus}</div></div>
          <div className="rounded bg-base/60 p-1.5 text-[10px]"><div className="flex items-center justify-between"><span>历史经验</span><span className="text-muted">量能复盘 {forecastReview.data?.summary?.resolved ?? 0} 次 · 命中率 {forecastReview.data?.summary?.success_rate == null ? '样本不足' : `${forecastReview.data.summary.success_rate}%`} · 预测快照 {predictionHistory.data?.items?.length ?? 0} 条</span></div>{historyItems.length ? <div className="mt-1 space-y-0.5 border-t border-border/50 pt-1">{historyItems.map(item => <div key={item.id ?? `${item.trade_date}-${item.source}`} className="flex items-center justify-between gap-2"><span className="truncate text-muted">量能 · {item.trade_date ?? '未知日期'} · {item.source ?? '未标注'}{item.forecast_amount == null ? '' : ` · 预测 ${fmtBigNum(item.forecast_amount)}`}</span><span className={cn('shrink-0', historyTone(item.status))}>{historyStatus(item.status)}{item.actual_amount == null ? '' : ` ${fmtBigNum(item.actual_amount)}`}</span></div>)}</div> : <div className="mt-1 border-t border-border/50 pt-1 text-muted">暂无量能复盘样本；收盘后可在复盘页录入实际结果。</div>}{predictionItems.length ? <div className="mt-1 space-y-0.5 border-t border-border/50 pt-1">{predictionItems.map(item => <div key={item.id} className="flex items-center justify-between gap-2"><span className="truncate text-muted">预测 · {item.target_name || item.target_key} · {item.horizon}</span><span className={cn('shrink-0', item.status === '已复盘' ? 'text-bull' : 'text-warning')}>{item.status === '已复盘' ? '已复盘' : '待复盘'}</span></div>)}</div> : <div className="mt-1 text-muted">暂无个股/板块预测快照；可到“行情推演”建立历史截点预测。</div>}</div>
          <div className="border-t border-border/60 pt-1 text-[10px]"><div className="mb-0.5 flex items-center justify-between"><b>当前强势板块与板块个股</b><span className="text-muted">点板块看完整成分 · 点个股看详情</span></div>{sectors.length ? sectors.map(item => <div key={`${item.kind}:${item.name}`} className="py-0.5"><div className="flex items-center justify-between gap-2"><button type="button" onClick={() => item.source_field && ctx.openDimension({ kind: item.kind, value: item.name, sourceField: item.source_field, date: ctx.data.as_of ?? undefined })} className="min-w-0 truncate text-left hover:text-accent"><span>{item.name}</span> <span className="text-muted">{item.count}只</span></button><span className={cn('shrink-0 font-mono', item.avg_pct >= 0 ? 'text-bull' : 'text-bear')}>{item.avg_pct >= 0 ? '+' : ''}{item.avg_pct.toFixed(2)}%</span></div><div className="mt-0.5 flex min-w-0 flex-wrap gap-x-2 gap-y-0.5 pl-1 text-[9px] text-muted">{item.members?.slice(0, 3).map(member => member.symbol ? <Link key={member.symbol} to={`/stock-analysis?symbol=${encodeURIComponent(member.symbol)}`} className="hover:text-accent">{member.name ?? member.symbol} {member.change_pct == null ? '—' : `${member.change_pct >= 0 ? '+' : ''}${member.change_pct.toFixed(2)}%`}</Link> : null) ?? <span>成分明细待接口返回</span>}</div></div>) : <span className="text-muted">板块数据暂不可用</span>}</div>
          <div className="text-[9px] text-muted">竞价接口：{auction.data?.state === 'ok' ? '已接入真实历史样本' : auction.isLoading ? '读取中…' : '暂无真实样本'}；点击下方竞价卡查看个股。</div>
        </div>
      </div>
      <div className="mt-2 rounded border border-accent/30 bg-accent/5 p-2 text-[10px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5"><Bot className="h-3.5 w-3.5 text-accent" /><b>{aiPreview ? 'AI分析结果' : '实时分析与操作指引'}</b><span className="text-muted">{aiPreview ? aiStatusText : '基于当前真实快照的规则分析，点击生成AI补充观点'}</span></div>
          <button type="button" onClick={runAiGuide} disabled={aiGenerating} className="rounded border border-accent/50 px-2 py-0.5 text-accent disabled:opacity-50">{aiGenerating ? '生成中…' : aiPreview ? '重新分析' : '生成AI分析'}</button>
        </div>
        <p className="mt-1 leading-5 text-secondary">{aiPreview || ruleAnalysis}{aiPreview && review.content.length > 260 ? '…' : ''}</p>
        <div className="mt-1 grid gap-1 border-t border-border/50 pt-1 text-muted sm:grid-cols-3">
          <span>观察依据：广度 {ctx.data.breadth.total ? `${ctx.data.breadth.up}/${ctx.data.breadth.down}` : '不可用'} · 情绪 {ctx.data.emotion.score}</span>
          <span>量能：{volume.data?.status === 'ok' ? volumeStatus : '真实量能样本不足，不做推断'}</span>
          <span>失效条件：指数、量能与强势板块不能同步确认</span>
        </div>
        {review.error && <p className="mt-1 text-warning">AI暂不可用：{review.error}</p>}
      </div>
    </div>,
  )
}

function KpiWidget({ ctx }: { ctx: WidgetCtx }) {
  const { data, hasDepth, isSealedDegrade, sealedReady } = ctx
  const [selectedMetric, setSelectedMetric] = useState<number | null>(null)
  const [selectedBucket, setSelectedBucket] = useState('')
  const [metricSearch, setMetricSearch] = useState('')
  const [visibleCount, setVisibleCount] = useState(200)
  const snapshot = useQuery({ queryKey: ['market-snapshot'], queryFn: api.marketSnapshot, enabled: selectedMetric != null, staleTime: 30_000 })
  const strongUp = data.breadth.strong_up ?? 0
  const strongDown = data.breadth.strong_down ?? 0
  const names = ['个股涨 / 平 / 跌', '强势 / 弱势', '涨停 / 跌停', '最高连板', '成交额', '换手 / 量比']
  const buckets = selectedMetric === 0 ? ['上涨', '平盘', '下跌'] : selectedMetric === 1 ? ['强势≥3%', '弱势≤-3%']
    : selectedMetric === 2 ? ['涨停', '跌停', '炸板'] : selectedMetric === 3 ? [`${data.limit.max_boards || 0}板`]
      : selectedMetric === 4 ? ['成交额排行'] : ['高换手≥5%', '放量≥1.5倍']
  const activeBucket = selectedBucket || buckets[0]
  const metricRows = useMemo(() => {
    if (selectedMetric == null) return []
    const rows = [...(snapshot.data?.rows || [])]
    const value = (row: MarketSnapshotRow, key: string) => Number(row[key] ?? 0)
    let filtered = rows.filter(row => {
      const change = Number(row.change_pct ?? 0)
      if (selectedMetric === 0) return activeBucket === '上涨' ? change > 0 : activeBucket === '下跌' ? change < 0 : change === 0
      if (selectedMetric === 1) return activeBucket.startsWith('强势') ? change >= .03 : change <= -.03
      if (selectedMetric === 2) return activeBucket === '涨停' ? Boolean(row.signal_limit_up) || value(row, 'consecutive_limit_ups') > 0
        : activeBucket === '跌停' ? Boolean(row.signal_limit_down) : Boolean(row.signal_broken_limit_up)
      if (selectedMetric === 3) return value(row, 'consecutive_limit_ups') === data.limit.max_boards
      if (selectedMetric === 5) return activeBucket.startsWith('高换手') ? value(row, 'turnover_rate') >= 5 : value(row, 'vol_ratio_5d') >= 1.5
      return true
    })
    const query = metricSearch.trim().toLowerCase()
    if (query) filtered = filtered.filter(row => `${row.symbol} ${row.name || ''}`.toLowerCase().includes(query))
    const key = selectedMetric === 4 ? 'amount' : selectedMetric === 5 && activeBucket.startsWith('高换手') ? 'turnover_rate'
      : selectedMetric === 5 ? 'vol_ratio_5d' : selectedMetric === 3 ? 'consecutive_limit_ups' : 'change_pct'
    return filtered.sort((a, b) => activeBucket === '下跌' || activeBucket.startsWith('弱势') || activeBucket === '跌停'
      ? value(a, key) - value(b, key) : value(b, key) - value(a, key))
  }, [selectedMetric, activeBucket, snapshot.data?.rows, metricSearch, data.limit.max_boards])
  const openMetric = (index: number) => { setSelectedMetric(index); setSelectedBucket(''); setMetricSearch(''); setVisibleCount(200) }
  return (
    <div className="grid h-full grid-cols-3 gap-1 xl:grid-cols-6">
      {selectedMetric != null && <div role="dialog" aria-label="市场指标成分明细" className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/75 p-3" onClick={() => setSelectedMetric(null)}><div className="flex max-h-[88vh] w-full max-w-5xl flex-col rounded-card border border-border bg-surface p-3 text-sm shadow-2xl" onClick={event => event.stopPropagation()}>
        <div className="flex flex-wrap items-center justify-between gap-2"><div><b>{names[selectedMetric]} · 股票明细</b><span className="ml-2 text-xs text-muted">数据日 {snapshot.data?.as_of || data.as_of || '—'} · 共 {metricRows.length} 只</span></div><button type="button" onClick={() => setSelectedMetric(null)} className="rounded border border-border px-2 py-1">关闭</button></div>
        <div className="mt-2 flex flex-wrap items-center gap-1">{buckets.map(bucket => <button key={bucket} type="button" onClick={() => { setSelectedBucket(bucket); setVisibleCount(200) }} className={`rounded border px-2 py-1 text-xs ${activeBucket === bucket ? 'border-accent bg-accent/15 text-accent' : 'border-border text-muted'}`}>{bucket}</button>)}<input value={metricSearch} onChange={event => { setMetricSearch(event.target.value); setVisibleCount(200) }} placeholder="搜索股票名称或代码" className="ml-auto min-w-48 rounded border border-border bg-base px-2 py-1 text-xs" /></div>
        <div className="mt-2 min-h-0 flex-1 overflow-auto rounded border border-border"><table className="w-full min-w-[720px] text-xs"><thead className="sticky top-0 z-10 bg-elevated text-muted"><tr>{['股票','最新','涨跌幅','成交额','换手率','量比','连板'].map(label => <th key={label} className="px-2 py-2 text-left">{label}</th>)}</tr></thead><tbody>{metricRows.slice(0, visibleCount).map(row => <tr key={row.symbol} onClick={() => { setSelectedMetric(null); ctx.openStock(selectedMetric === 4 ? 'amount' : selectedMetric === 5 ? 'active' : Number(row.change_pct) < 0 ? 'loss' : 'gain', row.symbol, row.name || undefined, metricRows.map(item => ({ symbol: item.symbol, name: item.name || undefined }))) }} className="cursor-pointer border-t border-border/60 hover:bg-elevated"><td className="px-2 py-1.5"><b>{row.name || row.symbol}</b><span className="ml-2 font-mono text-muted">{row.symbol}</span></td><td className="px-2 py-1.5 font-mono">{fmtPrice(row.close)}</td><td className={`px-2 py-1.5 font-mono ${pctClass(row.change_pct)}`}>{fmtStockPct(row.change_pct)}</td><td className="px-2 py-1.5 font-mono">{fmtBigNum(Number(row.amount || 0))}</td><td className="px-2 py-1.5 font-mono">{row.turnover_rate == null ? '—' : `${Number(row.turnover_rate).toFixed(2)}%`}</td><td className="px-2 py-1.5 font-mono">{row.vol_ratio_5d == null ? '—' : Number(row.vol_ratio_5d).toFixed(2)}</td><td className="px-2 py-1.5 font-mono">{Number(row.consecutive_limit_ups || 0) || '—'}</td></tr>)}</tbody></table>{snapshot.isLoading && <p className="p-8 text-center text-muted">正在读取全市场股票明细…</p>}{!snapshot.isLoading && !metricRows.length && <p className="p-8 text-center text-muted">该分类暂无股票</p>}</div>
        {visibleCount < metricRows.length && <button type="button" onClick={() => setVisibleCount(count => count + 300)} className="mt-2 rounded border border-border py-1 text-xs text-accent">继续显示（剩余 {metricRows.length - visibleCount} 只）</button>}
      </div></div>}
      <KpiCell onClick={() => openMetric(0)} label="个股涨 / 平 / 跌" value={<><span className="text-bull">{data.breadth.up}</span><span className="text-muted">/</span><span className="text-muted">{data.breadth.flat}</span><span className="text-muted">/</span><span className="text-bear">{data.breadth.down}</span></>} sub={`上涨率 ${data.breadth.up_pct.toFixed(1)}% · 点击看股票`} />
      <KpiCell onClick={() => openMetric(1)} label="强势 / 弱势" value={<><span className="text-bull">{strongUp}</span><span className="text-muted">/</span><span className="text-bear">{strongDown}</span></>} sub="涨跌 ≥3% · 点击看股票" />
      <KpiCell onClick={() => openMetric(2)} label={<span className="inline-flex items-center gap-1">涨停 / 跌停<SealedBadge degraded={isSealedDegrade} hasDepth={hasDepth} isHistorical={false} sealedReady={sealedReady} sealedCountsUp={{ real: data.limit.limit_up, fake: data.limit.fake_up ?? 0, pending: 0 }} sealedCountsDown={{ real: data.limit.limit_down, fake: data.limit.fake_down ?? 0, pending: 0 }} rawUp={data.limit.limit_up + (data.limit.fake_up ?? 0)} rawDown={data.limit.limit_down + (data.limit.fake_down ?? 0)} invalidateKeys={['overview-market', 'limit-ladder']} /></span>} value={<><span className="text-bull">{data.limit.limit_up}</span><span className="text-muted">/</span><span className="text-bear">{data.limit.limit_down}</span></>} sub={`封板率 ${(data.limit.seal_rate ?? 0).toFixed(0)}% · 点击看股票`} />
      <KpiCell onClick={() => openMetric(3)} label="最高连板" value={`${data.limit.max_boards || 0}板`} sub={(() => {
        const top = data.limit.tiers.find(t => t.boards === data.limit.max_boards)
        const stocks = top?.stocks ?? []
        if (stocks.length > 0 && stocks.length <= 3) return stocks.map(s => s.name || s.symbol).join(' · ')
        return `梯队 ${data.limit.tiers.length}`
      })()} tone="accent" />
      <KpiCell onClick={() => openMetric(4)} label="成交额" value={fmtBigNum(data.amount.total)} sub={`均额 ${fmtBigNum(data.amount.avg)} · 点击看排行`} />
      <KpiCell onClick={() => openMetric(5)} label="换手 / 量比" value={`${fmtPrice(data.activity.avg_turnover, 1)}% / ${fmtPrice(data.activity.vol_ratio, 2)}`} sub={`高换手 ${data.activity.high_turnover} · 点击看股票`} tone="accent" />
    </div>
  )
}

function TrendWidget({ ctx }: { ctx: WidgetCtx }) {
  const { data } = ctx
  return (
    <div className="flex h-full flex-col">
      <div>
        <SectionTitle icon={LineChart} title="趋势强度" hint="均线/新高低" />
        <div className="grid grid-cols-3 gap-1.5">
          <MiniMetric label="站上MA5" value={`${data.trend.above_ma5_pct.toFixed(0)}%`} cls="text-accent" />
          <MiniMetric label="站上MA20" value={`${data.trend.above_ma20_pct.toFixed(0)}%`} cls="text-accent" />
          <MiniMetric label="站上MA60" value={`${data.trend.above_ma60_pct.toFixed(0)}%`} cls="text-accent" />
          <MiniMetric label="60日新高" value={`${compactCount(data.trend.new_high)}`} cls="text-bull" />
          <MiniMetric label="60日新低" value={`${compactCount(data.trend.new_low)}`} cls="text-bear" />
          <MiniMetric label="高低比" value={`${data.trend.new_high + data.trend.new_low > 0 ? Math.round(data.trend.new_high / (data.trend.new_high + data.trend.new_low) * 100) : 50}%`} cls={data.trend.new_high >= data.trend.new_low ? 'text-bull' : 'text-bear'} />
        </div>
      </div>
      <div className="mt-1.5 border-t border-border pt-1.5">
        <SectionTitle icon={Target} title="实用监控" hint="盘中观察" />
        <div className="grid grid-cols-3 gap-1.5">
          <MiniMetric label="炸板" value={`${data.limit.broken ?? 0}`} cls="text-warning" />
          <MiniMetric label="跌停" value={`${data.limit.limit_down ?? 0}`} cls="text-bear" />
          <MiniMetric label="站上MA60" value={`${data.trend.above_ma60_pct.toFixed(0)}%`} cls="text-accent" />
          <MiniMetric label="新高/新低" value={`${compactCount(data.trend.new_high)}/${compactCount(data.trend.new_low)}`} cls={data.trend.new_high >= data.trend.new_low ? 'text-bull' : 'text-bear'} />
          <MiniMetric label="高换手数" value={`${data.activity.high_turnover}`} cls="text-accent" />
          <MiniMetric label="放量占比" value={`${fmtPrice(data.activity.high_vol_ratio, 1)}%`} cls="text-accent" />
        </div>
      </div>
    </div>
  )
}

/** 盘前竞价驾驶舱：只展示供应商返回的真实竞价结果，不把涨跌幅伪装成竞价量。 */
function AuctionBenchmarkWidget({ ctx }: { ctx: WidgetCtx }) {
  const date = ctx.data.as_of ?? undefined
  const benchmark = useQuery({
    queryKey: ['dashboard-auction-benchmark', date ?? 'latest'],
    queryFn: () => api.auctionBenchmark(date),
    refetchInterval: 60_000,
    staleTime: 30_000,
  })
  const configs = useQuery({
    queryKey: ['dashboard-auction-ext-configs'],
    queryFn: api.extDataList,
    staleTime: 60_000,
  })
  const auctionConfig = configs.data?.items?.find(item =>
    item.granularity_effective === 'intraday'
      && /竞价|auction/i.test(`${item.id} ${item.label}`),
  )
  const volumeField = auctionConfig?.fields.find(field => /量|额|vol|amount|match/i.test(`${field.name} ${field.label}`))
  const auctionVolume = useQuery({
    queryKey: ['dashboard-auction-volume', auctionConfig?.id, volumeField?.name, date ?? 'latest'],
    queryFn: () => api.extDataSeries(auctionConfig!.id, volumeField!.name, date, undefined, 5, 'intraday', true),
    enabled: !!auctionConfig && !!volumeField,
    staleTime: 30_000,
  })
  const items = (benchmark.data?.items ?? []).slice().sort((a, b) => Number(b.auction_pct ?? -Infinity) - Number(a.auction_pct ?? -Infinity))
  const sectorRows = useMemo(() => {
    const groups = new Map<string, { count: number; sum: number; symbols: string[] }>()
    for (const item of items) for (const tag of (item.tags ?? []).slice(0, 3)) {
      const row = groups.get(tag) ?? { count: 0, sum: 0, symbols: [] }
      row.count += 1
      row.sum += Number(item.auction_pct ?? 0)
      if (row.symbols.length < 3) row.symbols.push(item.name || item.thscode)
      groups.set(tag, row)
    }
    return [...groups.entries()].map(([name, row]) => ({ name, ...row, avg: row.sum / row.count })).sort((a, b) => b.avg - a.avg || b.count - a.count).slice(0, 3)
  }, [items])
  const benchmarkVersions = useMemo(() => {
    const build = (key: 'auction_pct' | 'day0_pct' | 'd1_pct', label: string, suffix: string) => {
      const values = items.map(item => auctionResultPct(key, item[key])).filter((value): value is number => value != null)
      if (!values.length) return { label, value: '—', average: null as number | null, detail: `暂无${suffix}复盘样本`, cls: 'text-muted' }
      const win = values.filter(value => value > 0).length / values.length * 100
      const avg = values.reduce((sum, value) => sum + value, 0) / values.length
      return { label, value: `${avg >= 0 ? '+' : ''}${avg.toFixed(2)}%`, average: avg, detail: `${values.length}个样本 · 正收益 ${win.toFixed(0)}%`, cls: avg >= 0 ? 'text-bull' : 'text-bear' }
    }
    return [
      build('auction_pct', '竞价强度', '竞价涨幅'),
      build('day0_pct', '当日收盘验证', '当日收益'),
      build('d1_pct', '次日收盘验证', '次日收益'),
    ]
  }, [items])
  const strongestVersion = benchmarkVersions
    .filter(item => item.average != null)
    .sort((a, b) => (b.average ?? -Infinity) - (a.average ?? -Infinity))[0]
  const volumeByDate = useMemo(() => {
    const out = new Map<string, number>()
    for (const series of Object.values(auctionVolume.data?.items ?? {})) for (const [ts, raw] of series) {
      const key = String(ts).slice(0, 10)
      const value = Number(raw)
      if (key && Number.isFinite(value)) out.set(key, (out.get(key) ?? 0) + value)
    }
    return [...out.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [auctionVolume.data?.items])
  const latestVolume = volumeByDate.at(-1)?.[1]
  const previousVolume = volumeByDate.at(-2)?.[1]
  const recentAvg = volumeByDate.length >= 3 ? volumeByDate.slice(0, -1).reduce((sum, [, value]) => sum + value, 0) / (volumeByDate.length - 1) : null
  const volumeText = latestVolume == null ? '未配置竞价量字段' : `${latestVolume.toLocaleString()} · 较昨日 ${previousVolume ? `${((latestVolume / previousVolume - 1) * 100).toFixed(1)}%` : '—'} · 较近${Math.max(0, volumeByDate.length - 1)}日均值 ${recentAvg ? `${((latestVolume / recentAvg - 1) * 100).toFixed(1)}%` : '—'}`
  return sectionCard(
    <div className="flex h-full min-h-0 flex-col">
      <SectionTitle icon={Flame} title="集合竞价与最强板块" hint={benchmark.data?.trade_date ?? date ?? '最新交易日'} />
      <div className="mb-1 rounded bg-elevated/45 px-2 py-1.5 text-[10px]">
        <div className="flex items-center justify-between"><span className="text-muted">竞价量能对比</span><span className={latestVolume == null ? 'text-warning' : 'text-accent'}>{latestVolume == null ? '不可用' : '真实扩展数据'}</span></div>
        <div className="mt-0.5 font-mono text-[10px] text-secondary">{volumeText}</div>
        {latestVolume == null && <div className="mt-0.5 text-[9px] text-muted">需在扩展数据配置中启用“集合竞价”时序表及匹配量/成交额字段；不会用涨跌幅替代成交量。</div>}
      </div>
      <div className="mb-1 rounded bg-elevated/30 px-2 py-1.5 text-[10px]">
        <div className="mb-1 flex items-center justify-between"><b>竞价口径对照</b><span className="text-muted">真实历史样本</span></div>
        <div className="grid grid-cols-3 gap-1">
          {benchmarkVersions.map(item => <div key={item.label} className="rounded bg-base/60 p-1"><div className="text-[9px] text-muted">{item.label}</div><div className={`font-mono text-xs ${item.cls}`}>{item.value}</div><div className="text-[9px] text-muted">{item.detail}</div></div>)}
        </div>
        <div className="mt-1 text-[9px] text-secondary">当前可比较的最强口径：{strongestVersion?.label ?? '暂无足够样本'}；不把样本内结果当作未来保证。</div>
      </div>
      <div className="mb-1.5 rounded bg-accent/5 px-2 py-1.5 text-[10px]">
        <div className="mb-1 flex items-center justify-between"><b>最强竞价板块</b><span className="text-muted">按竞价涨幅聚合</span></div>
        {sectorRows.length ? sectorRows.map(row => <div key={row.name} className="flex items-center justify-between gap-1 py-0.5"><span className="truncate">{row.name} <span className="text-muted">{row.count}只 · {row.symbols.join('、')}</span></span><span className="shrink-0 font-mono text-bull">{row.avg >= 0 ? '+' : ''}{row.avg.toFixed(2)}%</span></div>) : <div className="text-muted">暂无带板块标签的竞价数据</div>}
      </div>
      <div className="min-h-0 flex-1 space-y-1 overflow-auto">
        {items.slice(0, 6).map(item => <button key={item.thscode} type="button" onClick={() => ctx.openStock('auction', item.thscode, item.name ?? undefined, items.map(row => ({ symbol: row.thscode, name: row.name ?? undefined })))} className="grid w-full grid-cols-[1fr_auto] gap-2 rounded bg-elevated/35 px-2 py-1 text-left hover:bg-elevated/70"><span className="min-w-0"><span className="block truncate text-[10px] font-medium">{item.name || item.thscode}</span><span className="block truncate text-[9px] text-muted">{item.tags?.slice(0, 2).join(' · ') || item.thscode}</span></span><span className={`font-mono text-[10px] ${Number(item.auction_pct ?? 0) >= 0 ? 'text-bull' : 'text-bear'}`}>{item.auction_pct == null ? '—' : `${item.auction_pct >= 0 ? '+' : ''}${item.auction_pct.toFixed(2)}%`}</span></button>)}
        {!benchmark.isLoading && !items.length && <div className="py-4 text-center text-[10px] text-muted">{benchmark.data?.message ?? '暂无真实竞价风向标；请确认 Fuyao 竞价能力已配置。'}</div>}
      </div>
      <div className="mt-1 border-t border-border/50 pt-1 text-[9px] text-muted">来源：{benchmark.data?.state === 'ok' ? 'fuyao/同花顺竞价' : benchmark.data?.state ?? '读取中'} · 点击个股进入独立个股页</div>
    </div>,
  )
}

function MonitorSection({ ctx }: { ctx: WidgetCtx }) {
  return (
    <section className="h-full overflow-hidden rounded-card border border-border bg-surface/80 p-1.5 shadow-[0_1px_2px_hsl(var(--border)/0.4)] backdrop-blur-sm transition-shadow hover:shadow-[0_2px_8px_hsl(var(--border)/0.5)]">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <BellRing className="h-3.5 w-3.5 text-accent" />
          <h2 className="text-xs font-semibold text-foreground">监控中心</h2>
          <span className="font-mono text-[10px] text-muted">实时信号</span>
        </div>
        <Link to="/monitor" className="inline-flex items-center justify-center h-5 w-5 rounded text-muted hover:text-accent hover:bg-accent/10 transition-colors" title="进入监控中心">
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Link>
      </div>
      <div className="max-h-full overflow-y-auto">
        <MonitorWidget
          activeSymbol={ctx.activeSymbol('alert')}
          onStockClick={ctx.openAlert}
        />
      </div>
    </section>
  )
}

/** 外链渲染见 ExternalLinkWidget (registry ext-link 项) */

export const WIDGET_DEFS: WidgetDef[] = [
  {
    id: 'indices', label: '指数行情', icon: Gauge, minW: 4, minH: 2, defW: 12, defH: 2,
    render: ctx => <IndexTickerList fallback={ctx.data.indices} />,
  },
  {
    id: 'kpi', label: '大盘指标', icon: BarChart3, minW: 6, minH: 2, defW: 12, defH: 2,
    render: ctx => <KpiWidget ctx={ctx} />,
  },
  {
    id: 'market-cockpit', label: '市场驾驶舱', icon: Sparkles, minW: 8, minH: 14, defW: 12, defH: 14,
    render: ctx => <MarketCockpitWidget ctx={ctx} />,
  },
  {
    id: 'market-overview', label: '大盘走势与量能', icon: LineChart, minW: 8, minH: 14, defW: 12, defH: 20,
    render: ctx => <MarketOverviewWidget data={ctx.data} tradeDate={ctx.data.as_of ?? undefined} />,
  },
  {
    id: 'distribution', label: '涨跌分布 / 广度', icon: BarChart3, minW: 3, minH: 6, defW: 4, defH: 8,
    render: ctx => sectionCard(
      <>
        <SectionTitle icon={BarChart3} title="涨跌分布 / 广度" hint={`${ctx.data.breadth.total}只`} />
        <DistributionBars rows={ctx.data.distribution} />
        <div className="mt-2">
          <BreadthBar data={ctx.data.breadth} />
        </div>
        <div className="mt-2 grid grid-cols-2 gap-1.5">
          <MiniMetric label="平均涨跌" value={fmtStockPct(ctx.data.breadth.avg_pct)} cls={pctClass(ctx.data.breadth.avg_pct)} />
          <MiniMetric label="中位涨跌" value={fmtStockPct(ctx.data.breadth.median_pct)} cls={pctClass(ctx.data.breadth.median_pct)} />
        </div>
      </>,
    ),
  },
  {
    id: 'radar', label: '情绪雷达', icon: Sparkles, minW: 3, minH: 7, defW: 4, defH: 8,
    render: ctx => <EmotionRadarCard ctx={ctx} />,
  },
  {
    id: 'trend', label: '趋势强度 / 实用监控', icon: LineChart, minW: 3, minH: 6, defW: 4, defH: 8,
    render: ctx => sectionCard(<TrendWidget ctx={ctx} />),
  },
  {
    id: 'concept-rank', label: '概念热度', icon: Flame, minW: 3, minH: 6, defW: 6, defH: 8,
    render: ctx => (
      <HotRankCard title="概念热度" rank={ctx.data.concept_rank} configUrl="/concept-analysis"
        activeSymbol={ctx.activeSymbol('concept')}
        onStockClick={(symbol, name) => ctx.openStock('concept', symbol, name, rankNav(ctx.data.concept_rank))}
        onDimensionClick={ctx.openDimension} />
    ),
  },
  {
    id: 'industry-rank', label: '行业热度', icon: Flame, minW: 3, minH: 6, defW: 6, defH: 8,
    render: ctx => (
      <HotRankCard title="行业热度" rank={ctx.data.industry_rank} configUrl="/industry-analysis"
        activeSymbol={ctx.activeSymbol('industry')}
        onStockClick={(symbol, name) => ctx.openStock('industry', symbol, name, rankNav(ctx.data.industry_rank))}
        onDimensionClick={ctx.openDimension} />
    ),
  },
  {
    id: 'auction-benchmark', label: '集合竞价与最强板块', icon: Flame, minW: 3, minH: 7, defW: 4, defH: 10,
    render: ctx => <AuctionBenchmarkWidget ctx={ctx} />,
  },
  {
    id: 'gainers', label: '涨幅榜', icon: TrendingUp, minW: 2, minH: 7, defW: 3, defH: 10,
    render: ctx => (
      <StockList title="涨幅榜" rows={ctx.data.top_gainers} mode="gain"
        activeSymbol={ctx.activeSymbol('gain')}
        onStockClick={(symbol, name) => ctx.openStock('gain', symbol, name, stockListNav(ctx.data.top_gainers))} />
    ),
  },
  {
    id: 'losers', label: '跌幅榜', icon: TrendingDown, minW: 2, minH: 7, defW: 3, defH: 10,
    render: ctx => (
      <StockList title="跌幅榜" rows={ctx.data.top_losers} mode="loss"
        activeSymbol={ctx.activeSymbol('loss')}
        onStockClick={(symbol, name) => ctx.openStock('loss', symbol, name, stockListNav(ctx.data.top_losers))} />
    ),
  },
  {
    id: 'turnover', label: '成交额榜', icon: Coins, minW: 2, minH: 7, defW: 3, defH: 10,
    render: ctx => (
      <StockList title="成交额榜" rows={ctx.data.turnover_leaders} mode="amount"
        activeSymbol={ctx.activeSymbol('amount')}
        onStockClick={(symbol, name) => ctx.openStock('amount', symbol, name, stockListNav(ctx.data.turnover_leaders))} />
    ),
  },
  {
    id: 'activity', label: '活跃换手', icon: Repeat, minW: 2, minH: 7, defW: 3, defH: 10,
    render: ctx => (
      <StockList title="活跃换手" rows={ctx.data.active_leaders} mode="active"
        activeSymbol={ctx.activeSymbol('active')}
        onStockClick={(symbol, name) => ctx.openStock('active', symbol, name, stockListNav(ctx.data.active_leaders))} />
    ),
  },
  {
    id: 'ladder', label: '涨停梯队', icon: Flame, minW: 3, minH: 6, defW: 4, defH: 8,
    render: ctx => sectionCard(
      <>
        <SectionTitle icon={Flame} title="涨停梯队" hint={<span className="inline-flex items-center gap-1">{`涨停 ${ctx.data.limit.limit_up}`}{ctx.isSealedDegrade && <span className="text-[9px] px-1 rounded bg-yellow-500/10 text-yellow-600 dark:text-yellow-500">{ctx.hasDepth ? '未修正' : '降级'}</span>}</span>} />
        <LadderMini limit={ctx.data.limit} />
      </>,
    ),
  },
  {
    id: 'monitor', label: '监控中心', icon: BellRing, minW: 2, minH: 6, defW: 4, defH: 10,
    render: ctx => <MonitorSection ctx={ctx} />,
  },
  {
    id: 'fund-flow', label: '资金流向', icon: LineChart, minW: 6, minH: 9, defW: 6, defH: 13,
    render: () => <FundFlowPanel compact />,
  },
  {
    id: 'holdings', label: '我的个股', icon: BarChart3, minW: 3, minH: 8, defW: 4, defH: 10,
    render: () => <HoldingsWidget />,
  },
  {
    id: 'recommendations', label: '今日推荐 / 预测复盘', icon: Target, minW: 4, minH: 7, defW: 6, defH: 10,
    render: () => <RecommendationWidget />,
  },
  {
    id: 'portfolio-monitor', label: '持仓·分时·板块·新闻', icon: LineChart, minW: 6, minH: 12, defW: 12, defH: 22,
    render: () => <PortfolioMonitorWidget />,
  },
  {
    id: 'sector-watch', label: '关联板块异动', icon: BellRing, minW: 4, minH: 8, defW: 6, defH: 12,
    render: () => <SectorWatchWidget />,
  },
  {
    id: 'sector-observer', label: '板块风向与持仓哨兵', icon: Sparkles, minW: 4, minH: 9, defW: 6, defH: 13,
    render: () => <SectorObserverWidget />,
  },
  {
    id: 'market-news', label: '市场新闻', icon: BellRing, minW: 4, minH: 8, defW: 6, defH: 12,
    render: () => <MarketNewsWidget />,
  },
  {
    id: 'page-panel', label: '已有页面', icon: Link2, minW: 4, minH: 8, defW: 12, defH: 18,
    render: (_ctx, item) => <PageWidget path={item.p?.path ?? ''} />,
  },
  {
    id: 'ext-link', label: '外部链接', icon: Link2, minW: 2, minH: 5, defW: 6, defH: 10,
    render: (_ctx, item) => <ExternalLinkWidget title={item.p?.title ?? '外部链接'} url={item.p?.url ?? 'about:blank'} />,
  },
]

const _DEF_INDEX = new Map(WIDGET_DEFS.map(d => [d.id, d]))

export function widgetDef(id: WidgetType): WidgetDef | undefined {
  return _DEF_INDEX.get(id)
}

export function isKnownWidgetType(t: string): boolean {
  return _DEF_INDEX.has(t as WidgetType)
}

export function minSizeOf(t: WidgetType): { w: number; h: number } {
  const d = _DEF_INDEX.get(t)
  return { w: d?.minW ?? 2, h: d?.minH ?? 4 }
}

/** 默认布局 — 市场驾驶舱 + 我的个股小窗口。
 * 首屏展示情绪雷达、广度、板块强弱、竞价风向标和涨停梯队；
 * 个股K线与详细分析仍由独立个股页/点击预览承载，暗黑模拟盘不放进首页。
 * 坐标必须是竖直压实后的稳定形态(列内不留空隙), 否则 RGL 渲染时会自动上提,
 * 导致「恢复默认」的 JSON 等值判断永不成立、每次都落 blob 而非 null。 */
export const DEFAULT_LAYOUT: DashboardItem[] = [
  { i: 'indices', t: 'indices', x: 0, y: 0, w: 12, h: 2 },
  // 市场判断占左侧主区，右侧固定保留个人持仓实时小窗；个股详情仍在独立页面打开。
  { i: 'market-cockpit', t: 'market-cockpit', x: 0, y: 2, w: 8, h: 14 },
  { i: 'holdings', t: 'holdings', x: 8, y: 2, w: 4, h: 14 },
  { i: 'sector-observer', t: 'sector-observer', x: 8, y: 16, w: 4, h: 14 },
  { i: 'market-overview', t: 'market-overview', x: 0, y: 16, w: 8, h: 18 },
  { i: 'distribution', t: 'distribution', x: 8, y: 30, w: 4, h: 8 },
  { i: 'concept-rank', t: 'concept-rank', x: 0, y: 38, w: 4, h: 10 },
  { i: 'industry-rank', t: 'industry-rank', x: 4, y: 38, w: 4, h: 10 },
  { i: 'auction-benchmark', t: 'auction-benchmark', x: 8, y: 38, w: 4, h: 10 },
  { i: 'ladder', t: 'ladder', x: 0, y: 48, w: 4, h: 10 },
  { i: 'trend', t: 'trend', x: 4, y: 48, w: 4, h: 10 },
  // 首屏直接给出“怎么做”的证据链：当前推荐、AI状态、历史命中与待复盘样本。
  // 个股详情仍通过点击进入独立个股页，避免把看板挤成个股明细页。
  { i: 'recommendations', t: 'recommendations', x: 0, y: 58, w: 6, h: 12 },
  { i: 'kpi', t: 'kpi', x: 6, y: 58, w: 6, h: 2 },
]
