const { request, requestCore } = require('../../utils/api')
const app = getApp()
function auctionResultPct(key, raw) {
  const value = Number(raw)
  if (!Number.isFinite(value)) return null
  // Fuyao 的竞价字段是百分数，日收盘/次日收盘字段是小数收益率。
  // 统一成百分数后再做版本比较，避免 0.02 被误当成 2%。
  if (key === 'auction_pct') return value
  return Math.abs(value) <= 1.5 ? value * 100 : value
}
Page({
  data: { token: '', status: '未验证', statusClass: 'muted', market: null, marketOverview: null, marketVolume: null, marketGuide: '', marketAmountText: '不可用', volumeForecastText: '不可用', volumePriorText: '—', volumeMedianText: '—', sectorSummaries: [], marketError: '', marketBars: [], marketLeadingBars: [], marketLeadingCoverage: 0, hasLeadingLine: false, marketCurveSource: '', marketCurveError: '', holdings: [], holdingsSource: '', holdingsError: '', auction: null, auctionVersions: [], auctionError: '', forecastSummary: null, forecastItems: [], forecastError: '' },
  onShow() {
    this.onHide()
    const token = app.globalData.getToken()
    this.setData({ token })
    if (token) this.startRefresh()
  },
  onHide() { if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null } },
  startRefresh() {
    this.onHide()
    this.loadMarket(); this.loadMarketCurve(); this.loadHoldings(); this.loadAuction(); this.loadForecast()
    this.refreshTimer = setInterval(() => { this.loadMarket(); this.loadMarketCurve(); this.loadHoldings(); this.loadAuction(); this.loadForecast() }, 30000)
  },
  onTokenInput(event) { this.setData({ token: event.detail.value }) },
  saveToken() {
    const token = String(this.data.token || '').trim()
    if (!token) return this.setData({ status: '请输入访问令牌', statusClass: 'error' })
    app.globalData.setToken(token)
    this.setData({ status: '验证中…', statusClass: 'muted' })
    request('/quant/tickflow/status')
      .then(() => { this.setData({ status: '已连接，可读取研究数据', statusClass: 'success' }); this.startRefresh() })
      .catch(error => this.setData({ status: error.message || '令牌无效或服务不可用', statusClass: 'error' }))
  },
  clearToken() {
    app.globalData.clearToken()
    this.onHide()
    this.setData({ token: '', status: '未验证', statusClass: 'muted', market: null, marketOverview: null, marketVolume: null, holdings: [], auction: null, forecastSummary: null, marketError: '', holdingsError: '', auctionError: '', forecastError: '' })
  },
  loadMarket() {
    const safe = promise => promise.then(value => ({ status: 'fulfilled', value })).catch(reason => ({ status: 'rejected', reason }))
    Promise.all([safe(request('/quant/sentiment')), safe(requestCore('/overview/market')), safe(requestCore('/myagent/market-volume-forecast'))])
      .then(results => {
        const sentiment = results[0].status === 'fulfilled' ? results[0].value : null
        const overview = results[1].status === 'fulfilled' ? results[1].value : null
        const volume = results[2].status === 'fulfilled' ? results[2].value : null
        if (!sentiment && !overview && !volume) throw (results[0].reason || results[1].reason || results[2].reason || new Error('市场数据暂不可用'))
        const breadth = overview?.breadth || {}
        const avg = Number(breadth.avg_pct)
        const up = Number(breadth.up || 0)
        const down = Number(breadth.down || 0)
        const guide = breadth.total == null ? '等待真实市场快照' : avg >= 0.5 && up > down * 1.5 ? '偏强：关注量能是否同步放大，靠近压力位不追高' : avg <= -0.5 && down > up * 1.2 ? '偏弱：反抽不当反转，等待支撑与市场宽度改善' : '震荡：等待支撑、压力、量能和板块同步确认'
        const leading = [...(overview?.industry_rank?.leading || []).slice(0, 2), ...(overview?.concept_rank?.leading || []).slice(0, 2)]
          .map(item => { const pct = Number(item.avg_pct); return { name: item.name, pctText: Number.isFinite(pct) ? `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%` : '—', membersText: (item.members || []).slice(0, 3).map(member => `${member.name || member.symbol} ${member.change_pct == null ? '—' : `${Number(member.change_pct) >= 0 ? '+' : ''}${Number(member.change_pct).toFixed(2)}%`}`).join(' · ') || '成分待返回' } })
        const amount = Number(overview?.amount?.total)
        const forecast = Number(volume?.forecast_amount)
        const prior = Number(volume?.current_vs_prior_pct)
        const median = Number(volume?.current_vs_historical_median_pct)
        this.setData({ market: sentiment?.current || null, marketOverview: overview || null, marketVolume: volume || null, marketGuide: overview ? guide : '市场总览暂不可用，保留可用的情绪数据', marketAmountText: Number.isFinite(amount) && amount > 0 ? `${(amount / 100000000).toFixed(2)}亿` : '不可用', volumeForecastText: Number.isFinite(forecast) && forecast > 0 ? `${(forecast / 100000000).toFixed(2)}亿` : '不可用', volumePriorText: Number.isFinite(prior) ? `${prior >= 0 ? '+' : ''}${prior.toFixed(1)}%` : '—', volumeMedianText: Number.isFinite(median) ? `${median >= 0 ? '+' : ''}${median.toFixed(1)}%` : '—', sectorSummaries: leading, marketError: '' })
      })
      .catch(error => this.setData({ marketError: error.message || '市场情绪暂不可用' }))
  },
  loadAuction() {
    requestCore('/market-recap/auction-benchmark')
      .then(data => {
        const auction = data || {}
        auction.items = (auction.items || []).map(item => ({ ...item, tags_text: (item.tags || []).join(' · ') }))
        const defs = [['竞价强度', 'auction_pct'], ['当日收盘验证', 'day0_pct'], ['次日收盘验证', 'd1_pct']]
        const auctionVersions = defs.map(([label, key]) => {
          const values = auction.items.map(item => auctionResultPct(key, item[key])).filter(value => value != null)
          if (!values.length) return { label, value: '—', detail: '暂无真实复盘样本', tone: 'muted' }
          const avg = values.reduce((sum, value) => sum + value, 0) / values.length
          const positive = values.filter(value => value > 0).length / values.length * 100
          return { label, value: `${avg >= 0 ? '+' : ''}${avg.toFixed(2)}%`, detail: `${values.length}个样本 · 正收益 ${positive.toFixed(0)}%`, tone: avg >= 0 ? 'up' : 'down', avg }
        }).sort((a, b) => (b.avg ?? -Infinity) - (a.avg ?? -Infinity))
        const strongestIndex = auctionVersions.findIndex(item => item.avg != null)
        const rankedVersions = auctionVersions.map((item, index) => ({ ...item, strongest: index === strongestIndex && item.avg != null }))
        this.setData({ auction, auctionVersions: rankedVersions, auctionError: '' })
      })
      .catch(error => this.setData({ auction: null, auctionError: error.message || '集合竞价数据暂不可用' }))
  },
  loadForecast() {
    requestCore('/myagent/forecast-review')
      .then(data => this.setData({ forecastSummary: data.summary || null, forecastItems: (data.items || []).slice(0, 3), forecastError: '' }))
      .catch(error => this.setData({ forecastSummary: null, forecastItems: [], forecastError: error.message || '历史预测复盘暂不可用' }))
  },
  loadMarketCurve() {
    requestCore('/index/minute?symbol=000001.SH')
      .then(data => {
        const bars = (data.rows || []).filter(row => Number.isFinite(Number(row.close))).slice(-240)
        const leading = (data.leading_rows || []).filter(row => Number.isFinite(Number(row.close))).slice(-240)
        const hasLeadingLine = leading.length > 0
        this.setData({ marketBars: bars, marketLeadingBars: leading, marketLeadingCoverage: Number(data.leading_coverage || 0), hasLeadingLine, marketCurveSource: data.source || '来源未标注', marketCurveError: bars.length ? '' : '当前没有可用的真实分钟数据' })
        this.drawMarketCurve(bars, leading)
      })
      .catch(error => this.setData({ marketBars: [], marketLeadingBars: [], marketLeadingCoverage: 0, hasLeadingLine: false, marketCurveSource: '', marketCurveError: error.message || '实时曲线暂不可用' }))
  },
  drawMarketCurve(bars, leading = []) {
    if (!bars.length) return
    const ctx = wx.createCanvasContext('marketCurve', this)
    const width = 690; const height = 180
    const values = bars.map(row => Number(row.close)).filter(Number.isFinite)
    const leadingByTime = new Map(leading.map(row => [String(row.datetime || '').slice(0, 16), Number(row.close)]))
    const leadingValues = bars.map(row => leadingByTime.get(String(row.datetime || '').slice(0, 16))).filter(Number.isFinite)
    const allValues = values.concat(leadingValues)
    const min = Math.min(...allValues); const max = Math.max(...allValues); const span = max - min || 1
    const drawLine = (series, color, widthPx) => {
      ctx.setStrokeStyle(color); ctx.setLineWidth(widthPx); ctx.beginPath()
      let started = false
      series.forEach((value, index) => {
        if (!Number.isFinite(value)) return
        const x = values.length === 1 ? width / 2 : index / (values.length - 1) * width
        const y = 12 + (max - value) / span * (height - 24)
        if (!started) { ctx.moveTo(x, y); started = true } else ctx.lineTo(x, y)
      })
      if (started) ctx.stroke()
    }
    drawLine(values, '#f4f7fb', 2)
    drawLine(bars.map(row => leadingByTime.get(String(row.datetime || '').slice(0, 16))), '#f3b34c', 2)
    // The reference line is only drawn from the server-provided real series;
    // it is never replaced by an average of the index bars.
    ctx.draw()
  },
  loadHoldings() {
    request('/quant/portfolio/snapshot')
      .then(data => this.setData({
        holdings: (data.items || [])
          .filter(item => item.is_recorded_holding === true)
          .slice(0, 7),
        holdingsSource: data.source || '来源未标注',
        holdingsError: '',
      }))
      .catch(error => this.setData({ holdingsError: error.message || '我的个股暂不可用' }))
  },
  clearToken() { app.globalData.clearToken(); this.setData({ token: '', status: '已清除令牌', statusClass: 'muted', market: null, marketOverview: null, marketVolume: null, marketGuide: '', marketAmountText: '不可用', volumeForecastText: '不可用', volumePriorText: '—', volumeMedianText: '—', sectorSummaries: [], marketBars: [], marketLeadingBars: [], marketLeadingCoverage: 0, hasLeadingLine: false, marketCurveSource: '', marketCurveError: '', holdings: [], holdingsSource: '', marketError: '', holdingsError: '', auction: null, auctionVersions: [], auctionError: '', forecastSummary: null, forecastItems: [], forecastError: '' }) },
})

