import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { SectorObserverWidget } from '@/components/dashboard/MyAgentWidgets'

type Observer = { history?: Array<{ id: number; trade_date: string; phase: string; captured_at: string; payload?: { advice?: string; top_sector?: { sector?: string; avg_pct?: number }; holding_top?: { sector?: string; avg_pct?: number }; sectors?: Array<{ sector: string; avg_pct: number; holding_related: boolean }> } }>; stats?: { close_samples: number; holding_sector_positive_rate: number | null } }

async function getObserver(): Promise<Observer> {
  const response = await fetch('/quant/api/myagent/quant/sector-observer?limit=240', { credentials: 'include' })
  const body = await response.json()
  if (!response.ok) throw new Error(body.detail || `请求失败 ${response.status}`)
  return body
}

export function SectorObserver() {
  const query = useQuery({ queryKey: ['myagent-sector-observer-page'], queryFn: getObserver, refetchInterval: 30_000 })
  const history = query.data?.history || []
  return <main className="mx-auto max-w-[1500px] p-3 text-foreground">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><div><Link to="/" className="inline-flex items-center gap-1 text-xs text-muted hover:text-accent"><ArrowLeft className="h-3.5 w-3.5" />返回看板</Link><h1 className="mt-2 text-lg font-semibold">板块风向与持仓哨兵</h1><p className="mt-1 text-xs text-muted">每天记录开盘、盘中、尾盘的板块强弱，并把你的持仓主线与硬科技观察池做同一时间点比较。</p></div><button type="button" onClick={() => void query.refetch()} className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 text-xs text-muted hover:text-accent"><RefreshCw className="h-3.5 w-3.5" />刷新</button></div>
    <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"><div className="min-h-[380px]"><SectorObserverWidget /></div><section className="rounded-card border border-border bg-surface p-3"><h2 className="text-sm font-semibold">历史统计口径</h2><p className="mt-1 text-xs text-muted">只有真实接口成功返回的板块快照才会写入。尾盘样本不足时，成功率显示“样本不足”，不把日内上涨直接当成预测命中。</p><div className="mt-3 grid grid-cols-2 gap-2 text-xs"><span className="rounded bg-elevated p-2">尾盘样本<br /><b>{query.data?.stats?.close_samples ?? '—'}</b></span><span className="rounded bg-elevated p-2">持仓主线收红率<br /><b>{query.data?.stats?.holding_sector_positive_rate == null ? '样本不足' : `${query.data.stats.holding_sector_positive_rate.toFixed(1)}%`}</b></span></div><h2 className="mt-4 text-sm font-semibold">逐阶段记录</h2><div className="mt-2 max-h-[420px] overflow-auto">{history.map(row => <div key={row.id} className="border-b border-border/60 py-2 text-xs"><div className="flex justify-between gap-2"><b>{row.trade_date} · {row.phase}</b><span className="text-muted">{row.captured_at}</span></div><div className="mt-1 text-secondary">最强：{row.payload?.top_sector?.sector || '—'} {row.payload?.top_sector?.avg_pct == null ? '' : `${row.payload.top_sector.avg_pct >= 0 ? '+' : ''}${row.payload.top_sector.avg_pct.toFixed(2)}%`} · 持仓主线：{row.payload?.holding_top?.sector || '未绑定'} {row.payload?.holding_top?.avg_pct == null ? '' : `${row.payload.holding_top.avg_pct >= 0 ? '+' : ''}${row.payload.holding_top.avg_pct.toFixed(2)}%`}</div><div className="mt-1 text-muted">{row.payload?.advice || '—'}</div></div>)}{!history.length && <p className="py-6 text-center text-xs text-muted">尚未形成历史快照；开盘后会按阶段自动记录。</p>}</div></section></div>
  </main>
}
