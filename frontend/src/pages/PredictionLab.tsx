import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type ExecutionLineType, type ExecutionSide, type PredictionTargetKind, type QuantExecutionRecord, type QuantPredictionSnapshot, type QuantShadowPreview } from '@/lib/api'

const kinds: Array<{ value: PredictionTargetKind; label: string }> = [
  { value: 'stock', label: '个股' }, { value: 'etf', label: 'ETF' }, { value: 'index', label: '指数' },
  { value: 'industry', label: '行业板块' }, { value: 'concept', label: '概念板块' }, { value: 'region', label: '地域板块' }, { value: 'market', label: '全市场' },
]
const lines: Array<{ value: ExecutionLineType; label: string }> = [
  { value: 'shadow', label: '持仓影子模拟' }, { value: 'ordinary_simulation', label: '普通模拟盘' }, { value: 'real', label: '真实操作记录' },
]

function dateTime(value: string) { return value ? value.replace('T', ' ') : '—' }
function labelOf(kind: PredictionTargetKind) { return kinds.find(item => item.value === kind)?.label || kind }
function localDateTimeInput(value = new Date()) {
  // datetime-local has no timezone. Format the browser's local wall clock
  // explicitly; using toISOString().slice(0, 16) would shift China users by
  // eight hours and change the historical prediction cutoff.
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

export function PredictionLab() {
  const [kind, setKind] = useState<PredictionTargetKind>('stock')
  const [target, setTarget] = useState('')
  const [targetName, setTargetName] = useState('')
  const [cutoff, setCutoff] = useState(() => localDateTimeInput())
  const [horizon, setHorizon] = useState('次日收盘')
  const [model, setModel] = useState('DeepSeek / Qwen（按配置选择）')
  const [prediction, setPrediction] = useState('')
  const [source, setSource] = useState('TickFlow优先；缺失项按实际数据源标记')
  const [items, setItems] = useState<QuantPredictionSnapshot[]>([])
  const [predictionSummary, setPredictionSummary] = useState<{ reviewed: number; hits: number; hit_rate: number | null }>({ reviewed: 0, hits: 0, hit_rate: null })
  const [executions, setExecutions] = useState<QuantExecutionRecord[]>([])
  const [executionSummary, setExecutionSummary] = useState<{ reviewed: number; wins: number; pnl: number; items: Array<{ line_type: ExecutionLineType; reviewed: number; wins: number; losses: number; hit_rate: number | null; pnl: number }> }>({ reviewed: 0, wins: 0, pnl: 0, items: [] })
  const [line, setLine] = useState<ExecutionLineType>('shadow')
  const [side, setSide] = useState<ExecutionSide>('hold')
  const [quantity, setQuantity] = useState('0')
  const [price, setPrice] = useState('')
  const [decisionAt, setDecisionAt] = useState(() => localDateTimeInput())
  const [executionAt, setExecutionAt] = useState('')
  const [executionNote, setExecutionNote] = useState('仅记录/模拟，不自动下单')
  const [lastPredictionId, setLastPredictionId] = useState<number | null>(null)
  const [executionReviewId, setExecutionReviewId] = useState<number | null>(null)
  const [executionReviewResult, setExecutionReviewResult] = useState('unknown')
  const [executionReviewPnl, setExecutionReviewPnl] = useState('')
  const [executionReviewNote, setExecutionReviewNote] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [aiBusy, setAiBusy] = useState(false)
  const [reviewId, setReviewId] = useState<number | null>(null)
  const [reviewText, setReviewText] = useState('')
  const [predictionReviewResult, setPredictionReviewResult] = useState('unknown')
  const [predictionObservedAt, setPredictionObservedAt] = useState(() => localDateTimeInput())
  const [predictionObservedPrice, setPredictionObservedPrice] = useState('')
  const [historicalContext, setHistoricalContext] = useState<Record<string, unknown> | null>(null)
  const [shadowPreview, setShadowPreview] = useState<QuantShadowPreview | null>(null)
  const [shadowBusy, setShadowBusy] = useState(false)

  const load = async () => {
    try {
      const [p, e, s, ps] = await Promise.all([api.quantPredictions({ limit: 100 }), api.quantExecutions({ limit: 100 }), api.quantExecutionSummary(), api.quantPredictionSummary()])
      setItems(p.items || []); setExecutions(e.items || []); setExecutionSummary(s); setPredictionSummary(ps)
    } catch (error) { setMessage(error instanceof Error ? error.message : '历史记录读取失败') }
  }
  const refreshShadow = async () => {
    setShadowBusy(true)
    try { setShadowPreview(await api.quantShadowPreview()); setMessage('已刷新持仓影子基线；当前只读，不生成交易记录') }
    catch (error) { setMessage(error instanceof Error ? error.message : '持仓影子基线读取失败') }
    finally { setShadowBusy(false) }
  }
  useEffect(() => {
    void load()
    void refreshShadow()
    const timer = window.setInterval(() => { void refreshShadow() }, 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const savePrediction = async () => {
    if (!target.trim()) { setMessage('请输入代码、名称或板块标识'); return }
    setBusy(true); setMessage('')
    try {
      const saved = await api.quantPredictionCreate({
        target_kind: kind, target_key: target.trim(), target_name: targetName.trim() || target.trim(),
        cutoff_at: new Date(cutoff).toISOString(), horizon, generated_at: new Date().toISOString(),
        model_name: model, model_version: 'configured',
        source_manifest: { declared: source, rule: '只使用 cutoff_at 之前可取得的数据；未来事件仅作为概率情景，不回填实际结果' },
        input_snapshot: { target_kind: kind, target_key: target.trim(), cutoff_at: cutoff, horizon, historical_context: historicalContext },
        prediction: { text: prediction.trim(), status: prediction.trim() ? '用户/AI待确认' : '待生成', generated_from: 'research_workbench' },
      })
      setLastPredictionId(saved.id)
      setMessage('预测快照已保存，未使用未来真实数据'); setPrediction(''); await load()
    } catch (error) { setMessage(error instanceof Error ? error.message : '预测快照保存失败') }
    finally { setBusy(false) }
  }
  const generateAI = async () => {
    if (!target.trim()) { setMessage('先输入预测对象'); return }
    setAiBusy(true); setMessage('正在锁定截点前数据，再让 AI 生成草稿…')
    try {
      const context = await api.quantPredictionContext({ target_kind: kind, target_key: target.trim(), cutoff_at: new Date(cutoff).toISOString() })
      let enrichedContext: Record<string, unknown> = context as unknown as Record<string, unknown>
      if (['industry', 'concept', 'region'].includes(kind)) {
        try {
          const catalogResponse = await fetch(`/quant/api/myagent/fund-flow/sectors?q=${encodeURIComponent(target.trim())}&limit=10`, { credentials: 'include' })
          const catalog = await catalogResponse.json() as { items?: Array<{ code?: string; name?: string; kind?: string }> }
          const board = (catalog.items || []).find(item => String(item.name || '').includes(target.trim())) || catalog.items?.[0]
          if (board?.code) {
            const boardResponse = await fetch(`/quant/api/myagent/fund-flow/sector-kline?sector=${encodeURIComponent(board.code)}&name=${encodeURIComponent(board.name || target.trim())}&period=daily&days=120`, { credentials: 'include' })
            const boardData = await boardResponse.json() as { rows?: Array<{ time?: string; date?: string; close?: number; pct?: number; amount?: number }>; source?: string; provider?: string; notice?: string }
            if (boardResponse.ok) {
              const cutoffIso = new Date(cutoff).toISOString()
              const rows = (boardData.rows || []).filter(row => String(row.time || row.date || '').replace(' ', 'T') <= cutoffIso).slice(-60)
              enrichedContext = { ...enrichedContext, board_context: { code: board.code, name: board.name || target.trim(), provider: boardData.provider, source: boardData.source, rows, notice: boardData.notice, future_data_excluded: true } }
            }
          }
        } catch {
          enrichedContext = { ...enrichedContext, board_context: { unavailable: true, notice: '板块目录或历史曲线暂不可用，未用当前数据替代' } }
        }
      }
      setHistoricalContext(enrichedContext)
      const response = await fetch('/quant/api/myagent/chat', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: `请做一份严格的历史截点研究预测草稿。对象类型：${labelOf(kind)}；对象：${target.trim()} ${targetName.trim()}; 截止时间：${cutoff}; 预测周期：${horizon}。下面是服务端按截点过滤的上下文 JSON，只能使用其中已存在的数据；未来新闻只能写成概率情景，不能把未来真实结果当作输入：\n${JSON.stringify(enrichedContext)}\n请输出：方向（上涨/震荡/下跌/无法判断）、预测区间或条件、关键支撑压力、量价和板块依据、风险失效条件、数据缺失项、置信度。不要给出自动下单指令，数据不足就明确写不足。` }),
      })
      const body = await response.json() as { reply?: string; detail?: string }
      if (!response.ok) throw new Error(body.detail || `AI请求失败 ${response.status}`)
      setPrediction(body.reply || 'AI未返回可保存的预测文本'); setMessage('AI草稿已填入，请核对后再保存预测快照')
    } catch (error) { setMessage(error instanceof Error ? error.message : 'AI预测生成失败') }
    finally { setAiBusy(false) }
  }
  const addExecution = async () => {
    if (!target.trim()) { setMessage('先填写标的代码'); return }
    const parsedQuantity = Number(quantity)
    if (!Number.isInteger(parsedQuantity) || parsedQuantity < 0) { setMessage('数量必须是非负整数'); return }
    if (side !== 'hold' && parsedQuantity === 0) { setMessage('买入、卖出或做T记录需要填写数量'); return }
    setBusy(true)
    try {
      await api.quantExecutionCreate({
        line_type: line, prediction_id: lastPredictionId, symbol: target.trim(), side,
        quantity: parsedQuantity, decision_at: new Date(decisionAt).toISOString(),
        execution_at: executionAt ? new Date(executionAt).toISOString() : null,
        price: price.trim() || null, source: line === 'real' ? 'manual_real_feedback' : 'research_workbench',
        verified: false, note: executionNote.trim() || '仅记录/模拟，不自动下单',
      })
      setMessage('已记录到对应数据线；真实操作仍需你手工提供时间、价格和数量'); await load()
    } catch (error) { setMessage(error instanceof Error ? error.message : '执行记录保存失败') }
    finally { setBusy(false) }
  }
  const review = async (id: number) => {
    try { await api.quantPredictionReview(id, { result: predictionReviewResult, note: reviewText.trim(), observed_at: new Date(predictionObservedAt).toISOString(), observed_price: predictionObservedPrice.trim() || null, reviewed_at: new Date().toISOString() }); setReviewId(null); setReviewText(''); setPredictionReviewResult('unknown'); setPredictionObservedPrice(''); setMessage('预测已标记为已复盘并计入预测准确率'); await load() }
    catch (error) { setMessage(error instanceof Error ? error.message : '复盘保存失败') }
  }
  const reviewExecution = async (id: number) => {
    try {
      await api.quantExecutionReview(id, { result: executionReviewResult, pnl: executionReviewPnl.trim() || null, note: executionReviewNote.trim() })
      setExecutionReviewId(null); setExecutionReviewPnl(''); setExecutionReviewNote(''); setMessage('执行记录已复盘并计入对应数据线成功率'); await load()
    } catch (error) { setMessage(error instanceof Error ? error.message : '执行复盘保存失败') }
  }
  const stats = useMemo(() => {
    const reviewed = items.filter(item => item.status === '已复盘').length
    const pending = items.length - reviewed
    return { reviewed, pending, executions: executions.length }
  }, [items, executions])

  return <div className="mx-auto max-w-[1500px] space-y-3 p-3 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-lg font-semibold">每日行情推演与预测复盘</h1><p className="mt-1 text-xs text-muted">历史预测严格按截点数据记录；三条数据线只做研究与模拟，不会自动下单。</p></div>
      <div className="flex gap-2 text-xs"><Link className="rounded border border-border px-2 py-1 hover:bg-elevated" to="/recommendations">个股/ETF推荐</Link><Link className="rounded border border-border px-2 py-1 hover:bg-elevated" to="/portfolio-terminal">我的持仓</Link></div>
    </div>
    <section className="grid gap-3 lg:grid-cols-[minmax(0,1.2fr)_minmax(320px,.8fr)]">
      <div className="rounded-card border border-border bg-surface p-3">
        <div className="mb-3 flex items-center justify-between"><h2 className="font-semibold">创建预测快照</h2><span className="text-[11px] text-muted">截止时间决定可用数据边界</span></div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-xs text-muted">对象类型<select value={kind} onChange={e => setKind(e.target.value as PredictionTargetKind)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground">{kinds.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
          <label className="text-xs text-muted">代码/板块标识<input value={target} onChange={e => setTarget(e.target.value)} placeholder="如 159558.SZ / 半导体材料设备" className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label>
          <label className="text-xs text-muted">显示名称<input value={targetName} onChange={e => setTargetName(e.target.value)} placeholder="可选" className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label>
          <label className="text-xs text-muted">预测截点<input type="datetime-local" value={cutoff} onChange={e => setCutoff(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label>
          <label className="text-xs text-muted">预测周期<select value={horizon} onChange={e => setHorizon(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground"><option>未来5分钟</option><option>当日收盘</option><option>次日收盘</option><option>未来一周</option><option>未来一个月</option></select></label>
          <label className="text-xs text-muted">AI模型<select value={model} onChange={e => setModel(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground"><option>DeepSeek / Qwen（按配置选择）</option><option>DeepSeek</option><option>Qwen</option><option>规则引擎基线（无AI）</option></select></label>
        </div>
        <label className="mt-2 block text-xs text-muted">预测结论/依据（可先保存空白，待AI或你补充）<textarea value={prediction} onChange={e => setPrediction(e.target.value)} rows={3} placeholder="方向、区间、情景、支撑压力、失效条件……" className="mt-1 w-full rounded border border-border bg-base p-2 text-foreground" /></label>
        <label className="mt-2 block text-xs text-muted">数据来源说明<input value={source} onChange={e => setSource(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label>
        <div className="mt-3 flex flex-wrap items-center gap-2"><button disabled={busy || aiBusy} onClick={() => void generateAI()} className="rounded-btn border border-accent/60 px-3 py-2 text-xs text-accent disabled:opacity-50">{aiBusy ? 'AI生成中…' : 'AI生成草稿'}</button><button disabled={busy || aiBusy} onClick={() => void savePrediction()} className="rounded-btn bg-accent px-3 py-2 text-xs text-white disabled:opacity-50">保存预测快照</button><span className="text-[11px] text-muted">AI只生成可编辑草稿；未来新闻只能作为概率情景，复盘会与实际结果分开统计</span></div>
        {historicalContext && <div className="mt-2 rounded border border-bull/30 bg-bull/5 px-2 py-1.5 text-[10px]"><div className="flex flex-wrap gap-x-3 gap-y-1"><span>服务端截点：{String(historicalContext.cutoff_at_normalized || historicalContext.cutoff_at || cutoff)}</span><span>来源：{String(historicalContext.source || '不可用')}</span><span>行情条数：{Array.isArray(historicalContext.bars) ? historicalContext.bars.length : 0}</span><span className="text-bull">未来数据已排除：{historicalContext.future_data_excluded === true ? '是' : '待确认'}</span></div>{Array.isArray(historicalContext.warnings) && historicalContext.warnings.length > 0 && <div className="mt-1 text-warning">缺失/限制：{historicalContext.warnings.join('；')}</div>}</div>}
      </div>
      <div className="rounded-card border border-border bg-surface p-3"><h2 className="font-semibold">三条数据线</h2><div className="mt-2 grid gap-2 sm:grid-cols-3 lg:grid-cols-1">{lines.map(item => <button key={item.value} onClick={() => setLine(item.value)} className={`rounded border p-2 text-left text-xs ${line === item.value ? 'border-accent bg-accent/10' : 'border-border'}`}><div className="font-semibold">{item.label}</div><div className="mt-1 text-muted">{item.value === 'shadow' ? '基于真实持仓，仅模拟建议动作' : item.value === 'ordinary_simulation' ? '独立策略的纸面交易' : '你手工反馈的真实成交记录'}</div></button>)}</div><div className="mt-3 grid gap-2 sm:grid-cols-2"><label className="text-xs text-muted">动作<select value={side} onChange={e => setSide(e.target.value as ExecutionSide)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground"><option value="hold">观察/不操作</option><option value="buy">买入建议</option><option value="sell">卖出建议</option><option value="t_buy">做T买回</option><option value="t_sell">做T卖出</option></select></label><label className="text-xs text-muted">数量<input type="number" min="0" step="1" value={quantity} onChange={e => setQuantity(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label><label className="text-xs text-muted">决策时间<input type="datetime-local" value={decisionAt} onChange={e => setDecisionAt(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label><label className="text-xs text-muted">实际操作时间（可选）<input type="datetime-local" value={executionAt} onChange={e => setExecutionAt(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label><label className="text-xs text-muted">价格（可选）<input value={price} onChange={e => setPrice(e.target.value)} placeholder="如 1.285" className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label><label className="text-xs text-muted sm:col-span-2">备注<input value={executionNote} onChange={e => setExecutionNote(e.target.value)} className="mt-1 w-full rounded border border-border bg-base px-2 py-2 text-foreground" /></label></div><button disabled={busy} onClick={() => void addExecution()} className="mt-3 w-full rounded border border-accent/60 px-3 py-2 text-xs text-accent">记录“{lines.find(item => item.value === line)?.label}”的{side === 'hold' ? '观察' : side}动作</button><div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs"><div className="rounded bg-base p-2"><b className="block text-base">{stats.pending}</b><span className="text-muted">待复盘</span></div><div className="rounded bg-base p-2"><b className="block text-base">{stats.reviewed}</b><span className="text-muted">已复盘</span></div><div className="rounded bg-base p-2"><b className="block text-base">{stats.executions}</b><span className="text-muted">执行记录</span></div></div></div>
    </section>
    <section className="rounded-card border border-border bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><h2 className="font-semibold">持仓影子基线（只读）</h2><p className="mt-1 text-xs text-muted">按已确认持仓读取实时行情，作为后续影子模拟的输入；没有核验价格时明确不可评估。</p></div>
        <button disabled={shadowBusy} onClick={() => void refreshShadow()} className="rounded border border-accent/60 px-2 py-1 text-xs text-accent">{shadowBusy ? '读取中…' : '刷新影子基线'}</button>
      </div>
      {shadowPreview && <><div className="mt-2 text-[11px] text-muted">来源：{shadowPreview.source} · {shadowPreview.generated_at} · {shadowPreview.notice}</div><div className="mt-2 grid gap-2 md:grid-cols-2 xl:grid-cols-4">{shadowPreview.items.map(item => <button key={item.symbol} onClick={() => { setTarget(item.symbol); setTargetName(item.name); setLine('shadow'); setSide('hold') }} className="rounded border border-border/70 bg-base/40 p-2 text-left text-xs hover:border-accent/70"><div className="flex justify-between gap-2"><b>{item.name}</b><span className={item.data_ok ? 'text-warning' : 'text-muted'}>{item.action}</span></div><div className="mt-1 font-mono text-muted">{item.symbol} · 数量 {item.quantity}</div><div className="mt-1">现价 {item.price == null ? '—' : item.price} · 成本 {item.cost}</div><div className="mt-1">浮盈亏 {item.unrealized_pnl == null ? '—' : `${item.unrealized_pnl} (${item.unrealized_pnl_pct}%)`}</div><div className="mt-1 text-[11px] text-muted">{item.reason}</div></button>)}</div>{shadowPreview.items.length === 0 && <div className="mt-3 rounded border border-dashed border-border p-4 text-center text-xs text-muted">暂无已确认持仓；不会读取暗黑模拟盘。</div>}</>}
      {!shadowPreview && <div className="mt-3 rounded border border-dashed border-border p-4 text-center text-xs text-muted">点击刷新，读取当前已确认持仓。此页面不会自动下单。</div>}
    </section>
    {message && <div className="rounded border border-accent/40 bg-accent/10 px-3 py-2 text-xs text-accent">{message}</div>}
    <section className="rounded-card border border-border bg-surface p-3"><div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-semibold">历史预测与复盘</h2><p className="mt-1 text-xs text-muted">预测准确率独立统计，不等同于执行盈亏；已复盘 {predictionSummary.reviewed} 条 · 命中率 {predictionSummary.hit_rate == null ? '样本不足' : `${predictionSummary.hit_rate}%`}</p></div><button onClick={() => void load()} className="rounded border border-border px-2 py-1 text-xs">刷新</button></div><div className="mt-2 space-y-2">{items.length === 0 && <div className="rounded border border-dashed border-border p-5 text-center text-xs text-muted">还没有预测快照。创建后会在这里保留截点、来源、模型和复盘结果。</div>}{items.map(item => <article key={item.id} className="rounded border border-border/70 bg-base/40 p-3 text-xs"><div className="flex flex-wrap items-start justify-between gap-2"><div><b>{item.target_name}</b><span className="ml-2 text-muted">{labelOf(item.target_kind)} · {item.target_key}</span><div className="mt-1 text-muted">截点 {dateTime(item.cutoff_at)} · {item.horizon} · 生成 {dateTime(item.generated_at)}</div></div><span className={`rounded px-2 py-1 ${item.status === '已复盘' ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'}`}>{item.status}</span></div><div className="mt-2 whitespace-pre-wrap text-secondary">{String(item.prediction?.text || '尚未填写预测结论')}</div><div className="mt-2 text-[11px] text-muted">模型：{item.model_name} · 来源：{String(item.source_manifest?.declared || '未声明')}</div>{item.status !== '已复盘' && (reviewId === item.id ? <div className="mt-2 grid gap-2 sm:grid-cols-[auto_auto_1fr_auto]"><select value={predictionReviewResult} onChange={e => setPredictionReviewResult(e.target.value)} className="rounded border border-border bg-surface px-2 py-1.5"><option value="hit">命中</option><option value="miss">未命中</option><option value="flat">持平/震荡</option><option value="unknown">未知</option></select><input type="datetime-local" value={predictionObservedAt} onChange={e => setPredictionObservedAt(e.target.value)} title="实际观察时间" className="rounded border border-border bg-surface px-2 py-1.5" /><input value={predictionObservedPrice} onChange={e => setPredictionObservedPrice(e.target.value)} placeholder="实际价格（可选）" className="rounded border border-border bg-surface px-2 py-1.5" /><input value={reviewText} onChange={e => setReviewText(e.target.value)} placeholder="实际走势、原因或备注" className="min-w-0 rounded border border-border bg-surface px-2 py-1.5" /><button onClick={() => void review(item.id)} className="rounded bg-accent px-2 py-1 text-white">保存复盘</button></div> : <button onClick={() => setReviewId(item.id)} className="mt-2 rounded border border-accent/60 px-2 py-1 text-accent">录入真实结果并复盘</button>)}</article>)}</div></section>
    <section className="rounded-card border border-border bg-surface p-3"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">最近执行记录与成功率</h2><span className="text-xs text-muted">已复盘 {executionSummary.reviewed} 条 · 命中率 {executionSummary.reviewed ? `${(executionSummary.wins / executionSummary.reviewed * 100).toFixed(1)}%` : '样本不足'} · 累计结果 {executionSummary.pnl >= 0 ? '+' : ''}{executionSummary.pnl}</span></div><div className="mt-2 flex flex-wrap gap-2 text-[11px]">{executionSummary.items.map(item => <span key={item.line_type} className="rounded bg-elevated px-2 py-1">{lines.find(row => row.value === item.line_type)?.label || item.line_type}：{item.reviewed ? `${item.hit_rate}%（${item.reviewed}条）` : '样本不足'} · {item.pnl >= 0 ? '+' : ''}{item.pnl}</span>)}</div><div className="mt-2 overflow-x-auto"><table className="w-full min-w-[760px] text-left text-xs"><thead className="text-muted"><tr><th className="p-2">数据线</th><th className="p-2">标的</th><th className="p-2">动作</th><th className="p-2">数量/价格</th><th className="p-2">决策/操作时间</th><th className="p-2">结果</th><th className="p-2">复盘</th></tr></thead><tbody>{executions.map(item => <tr key={item.id} className="border-t border-border/60"><td className="p-2">{lines.find(row => row.value === item.line_type)?.label || item.line_type}</td><td className="p-2 font-mono">{item.symbol}</td><td className="p-2">{item.side}</td><td className="p-2">{item.quantity}{item.price ? ` · ${item.price}` : ''}</td><td className="p-2">{dateTime(item.decision_at)}{item.execution_at ? ` / ${dateTime(item.execution_at)}` : ''}</td><td className="p-2">{item.outcome ? `${item.outcome.result || '—'}${item.outcome.pnl ? ` · ${item.outcome.pnl}` : ''}` : '待复盘'}</td><td className="p-2">{item.outcome ? <span className="text-success">已复盘</span> : executionReviewId === item.id ? <div className="flex min-w-[260px] flex-wrap gap-1"><select value={executionReviewResult} onChange={e => setExecutionReviewResult(e.target.value)} className="rounded border border-border bg-base px-1 py-1"><option value="win">命中/成功</option><option value="loss">未命中/失败</option><option value="flat">持平</option><option value="unknown">未知</option></select><input value={executionReviewPnl} onChange={e => setExecutionReviewPnl(e.target.value)} placeholder="盈亏" className="w-20 rounded border border-border bg-base px-1 py-1" /><button onClick={() => void reviewExecution(item.id)} className="rounded bg-accent px-2 py-1 text-white">保存</button></div> : <button onClick={() => setExecutionReviewId(item.id)} className="rounded border border-accent/60 px-2 py-1 text-accent">录入结果</button>}</td></tr>)}</tbody></table>{executions.length === 0 && <div className="p-4 text-center text-xs text-muted">暂无记录</div>}</div></section>
  </div>
}
