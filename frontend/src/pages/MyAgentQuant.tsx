import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { openStockPreview } from '@/extensions/stockPreview'

const API = '/quant/api/myagent/quant'
type Scan = { id: number; model_name: string; match_count: number; generated_at: string; criteria: Record<string, unknown> }
type Holding = { symbol: string; name: string; sector: string; quantity: number; cost: number; price?: number; profit?: number; profit_pct?: number; holding_source?: string | null; is_recorded_holding?: boolean; board?: { name?: string | null } | null }
type Sector = { sector: string; theme: string; anchors: string[]; watch: string[] }
type TickflowStatus = { connected?: boolean; source?: string; message?: string }
type AIStatus = { api_key_configured?: boolean; model?: string }
type Tab = 'history' | 'holdings' | 'sectors' | 'guide'
async function get<T>(path: string): Promise<T> {
  const r = await fetch(`${API}${path}`, { credentials: 'include' })
  const d = await r.json()
  if (!r.ok) throw Error(d.detail || `请求失败 ${r.status}`)
  return d
}

export function MyAgentQuant() {
  const [tab, setTab] = useState<Tab>('holdings')
  const [history, setHistory] = useState<Scan[]>([])
  const [selected, setSelected] = useState<any>(null)
  const [holdings, setHoldings] = useState<Holding[]>([])
  const [sectors, setSectors] = useState<Sector[]>([])
  const [sector, setSector] = useState('')
  const [members, setMembers] = useState<any[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [tickflow, setTickflow] = useState<TickflowStatus | null>(null)
  const [ai, setAi] = useState<AIStatus | null>(null)
  useEffect(() => {
    setError(''); setBusy(true)
    const work = tab === 'history' ? get<{items: Scan[]}>('/history').then(d => setHistory(d.items))
      : tab === 'holdings' ? get<{items: Holding[]}>('/portfolio/snapshot').then(d => setHoldings(d.items.filter(item => item.is_recorded_holding === true).map(item => ({ ...item, sector: item.sector || item.board?.name || '待绑定' }))))
      : tab === 'sectors' ? get<{items: Sector[]}>('/sectors').then(d => setSectors(d.items))
      : Promise.resolve()
    work.catch(e => setError(e.message)).finally(() => setBusy(false))
  }, [tab])
  useEffect(() => {
    let disposed = false
    Promise.allSettled([
      get<TickflowStatus>('/tickflow/status'),
      fetch('/quant/api/myagent/config', { credentials: 'include' }).then(async response => {
        const body = await response.json() as AIStatus
        if (!response.ok) throw Error('AI状态读取失败')
        return body
      }),
    ]).then(([tickflowResult, aiResult]) => {
      if (disposed) return
      if (tickflowResult.status === 'fulfilled') setTickflow(tickflowResult.value)
      if (aiResult.status === 'fulfilled') setAi(aiResult.value)
    })
    return () => { disposed = true }
  }, [])
  async function openScan(id: number) { try { setError(''); setSelected(await get<any>(`/history/${id}`)) } catch (e) { setError((e as Error).message) } }
  async function openSector(name: string) { try { setError(''); setSector(name); const d = await get<{items: any[]}>(`/sector/${encodeURIComponent(name)}`); setMembers(d.items) } catch (e) { setError((e as Error).message) } }
  return <div className="h-full overflow-auto bg-base p-3 text-foreground">
    <div className="mb-3 rounded-card border border-border bg-surface p-3"><div className="flex flex-wrap items-start justify-between gap-3"><div><h1 className="text-base font-semibold">MyAgent 个人量化中心</h1><p className="mt-1 text-xs text-muted">以手工持仓为核心，连接看盘、推演、推荐、复盘和暗黑模拟盘；缺失数据会明确标注，不用模拟行情补齐。</p></div><div className="flex flex-wrap gap-1.5 text-[10px]"><span className={`rounded px-2 py-1 ${tickflow?.connected ? 'bg-bull/10 text-bull' : 'bg-warning/10 text-warning'}`}>TickFlow：{tickflow?.connected ? '已连接' : '未确认'}</span><span className={`rounded px-2 py-1 ${ai?.api_key_configured ? 'bg-accent/10 text-accent' : 'bg-warning/10 text-warning'}`}>AI：{ai?.api_key_configured ? (ai.model || '可用') : '未配置/未确认'}</span><span className="rounded bg-accent/10 px-2 py-1 text-accent">交易：仅模拟</span></div></div><div className="mt-3 flex flex-wrap gap-1.5"><Link to="/portfolio-terminal" className="rounded-btn border border-accent/50 px-2.5 py-1.5 text-xs text-accent">我的持仓终端</Link><Link to="/decision-guide" className="rounded-btn border border-border px-2.5 py-1.5 text-xs text-muted hover:text-foreground">行情推演</Link><Link to="/recommendations" className="rounded-btn border border-border px-2.5 py-1.5 text-xs text-muted hover:text-foreground">今日推荐</Link><Link to="/paper" className="rounded-btn border border-border px-2.5 py-1.5 text-xs text-muted hover:text-foreground">暗黑模拟盘</Link><Link to="/review" className="rounded-btn border border-border px-2.5 py-1.5 text-xs text-muted hover:text-foreground">AI复盘</Link></div></div>
    <nav className="mb-3 flex flex-wrap gap-2">{([['history','筛选历史'],['holdings','持仓跟踪'],['sectors','板块库'],['guide','模型说明']] as const).map(([key,label]) => <button key={key} onClick={() => setTab(key)} className={`rounded-btn border px-3 py-1.5 text-xs ${tab === key ? 'border-accent bg-accent/15 text-accent' : 'border-border bg-surface text-muted'}`}>{label}</button>)}<Link to="/pick-model" className="rounded-btn border border-border bg-surface px-3 py-1.5 text-xs text-accent">打开拾贝模型</Link><Link to="/fund-flow" className="rounded-btn border border-border bg-surface px-3 py-1.5 text-xs text-accent">查看资金流向</Link></nav>
    {error && <p className="mb-3 rounded border border-danger/40 p-2 text-xs text-danger">{error}</p>}{busy && <p className="text-xs text-muted">加载中…</p>}
    {tab === 'history' && <><div className="grid gap-2 md:grid-cols-2">{history.map(x => <button key={x.id} onClick={() => openScan(x.id)} className="rounded-card border border-border bg-surface p-3 text-left hover:border-accent"><b>{x.model_name}</b><span className="ml-3 text-accent">{x.match_count} 只</span><div className="mt-1 text-xs text-muted">{x.generated_at} · 地量 {String(x.criteria.baseline_days || '—')} 日 · 换手 ≤ {String(x.criteria.max_avg_turnover || '—')}%</div></button>)}</div>{!history.length && !busy && <p className="text-xs text-muted">暂无历史记录；在拾贝模型运行扫描后会自动保存。</p>}{selected && <section className="mt-3 rounded-card border border-border bg-surface p-3"><div className="mb-2 flex justify-between"><b>历史结果 #{selected.id} · {selected.match_count} 只</b><button onClick={() => setSelected(null)}>关闭</button></div><div className="max-h-80 overflow-auto text-xs">{(selected.result?.items || []).map((x: any) => <div key={x.symbol} className="flex gap-4 border-t border-border p-2"><span className="w-32">{x.name} {x.symbol}</span><span>{x.entry_status}</span><span>评分 {x.score}</span><span>{x.latest_date}</span></div>)}</div></section>}</>}
    {tab === 'holdings' && <><div className="mb-2 flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-muted">这里读取 MyAgent 保存的持仓；TickFlow 自选和券商账户是另外的数据源。点击个股可打开实时分时/K线悬浮窗口。</p><Link to="/portfolio-terminal" className="rounded border border-accent/60 px-2 py-1 text-[11px] text-accent">录入 / 截图识别持仓</Link></div><div className="grid gap-2 md:grid-cols-2">{holdings.map(x => <button key={x.symbol} type="button" onClick={() => openStockPreview({ symbol: x.symbol, name: x.name, navList: holdings.map(item => ({ symbol: item.symbol, name: item.name })) })} className="rounded-card border border-border bg-surface p-3 text-left hover:border-accent"><div className="flex items-center justify-between gap-2"><b>{x.name} <span className="text-muted">{x.symbol}</span></b><span className="text-[11px] text-accent">查看实时K线</span></div><div className="mt-2 grid grid-cols-2 gap-2 text-xs"><span>板块 {x.sector || '待绑定'}</span><span>数量 {x.quantity}</span><span>成本 {x.cost}</span><span>现价 {x.price ?? '—'}</span><span>浮盈亏 {x.profit ?? '—'}</span><span>收益率 {x.profit_pct ?? '—'}%</span></div></button>)}</div>{!holdings.length && !busy && <p className="text-xs text-muted">暂无 MyAgent 持仓，请点击上方“录入 / 截图识别持仓”。</p>}</>}
    {tab === 'sectors' && <><div className="grid gap-2 md:grid-cols-3">{sectors.map(x => <button key={x.sector} onClick={() => openSector(x.sector)} className="rounded-card border border-border bg-surface p-3 text-left hover:border-accent"><b>{x.sector}</b><p className="text-xs text-muted">{x.theme}</p><p className="mt-2 text-xs">中军：{x.anchors.join('、')}</p><p className="mt-1 text-xs text-muted">观察：{x.watch.slice(0,5).join('、')}</p></button>)}</div>{sector && <section className="mt-3 rounded-card border border-border bg-surface p-3"><b>{sector} · 个股行情</b><div className="mt-2 grid gap-1 md:grid-cols-4">{members.map(x => <div key={x.symbol} className="border border-border p-2 text-xs">{x.name} {x.symbol}<span className="ml-2">{x.price} / {x.pct}%</span></div>)}</div></section>}</>}
    {tab === 'guide' && <div className="grid gap-3 md:grid-cols-2">{[
      ['拾贝初筛','长期地量；这段时间每个交易日的换手率都低于上限；放量前总市值低于上限。长期低量不强制阴跌，放量不作为初筛硬门槛。'],
      ['异动和回踩','打开候选后核查最近数日放量、形态、MA15/MA45、回踩缩量及小 K 线。A/B/C 是研究优先级，不代表可以买入。'],
      ['持仓做 T','先看板块联动和个股跟随；卖点结合分时均线与卖盘压力。没有可靠五档和账户同步时，仅提供条件式观察。'],
      ['数据说明','公开行情可能延迟，筛选历史按扫描时点保存。实时成交、盘口和账户持仓需由已连接的数据源提供。'],
    ].map(([title,body]) => <article key={title} className="rounded-card border border-border bg-surface p-4"><h2 className="mb-2 font-semibold">{title}</h2><p className="text-xs leading-6 text-muted">{body}</p></article>)}</div>}
  </div>
}
