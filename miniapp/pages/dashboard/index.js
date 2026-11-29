const { request, requestCore } = require('../../utils/api')
const app = getApp()
Page({
  data: { token: '', status: '未验证', statusClass: 'muted', market: null, marketError: '', marketBars: [], marketLeadingBars: [], marketLeadingCoverage: 0, hasLeadingLine: false, marketCurveSource: '', marketCurveError: '', holdings: [], holdingsSource: '', holdingsError: '', auction: null, auctionVersions: [], auctionError: '', forecastSummary: null, forecastItems: [], forecastError: '' },
  onShow() {
    this.onHide()
    const token = app.globalData.getToken()
    this.setData({ token })
    if (token) {
      this.loadMarket(); this.loadMarketCurve(); this.loadHoldings(); this.loadAuction(); this.loadForecast()
      this.refreshTimer = setInterval(() => { this.loadMarket(); this.loadMarketCurve(); this.loadHoldings(); this.loadAuction(); this.loadForecast() }, 30000)
    }
  },
  onHide() { if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null } },
  onTokenInput(event) { this.setData({ token: event.detail.value }) },
  saveToken() {
    const token = String(this.data.token || '').trim()
    if (!token) return this.setData({ status: '请输入访问令牌', statusClass: 'error' })
    app.globalData.setToken(token)
    this.setData({ status: '验证中…', statusClass: 'muted' })
    request('/quant/tickflow/status')
      .then(() => { this.setData({ status: '已连接，可读取研究数据', statusClass: 'success' }); this.loadMarket(); this.loadMarketCurve(); this.loadHoldings(); this.loadAuction(); this.loadForecast() })
      .catch(error => this.setData({ status: error.message || '令牌无效或服务不可用', statusClass: 'error' }))
  },
  loadMarket() {
    request('/quant/sentiment')
      .then(data => this.setData({ market: data.current || null, marketError: '' }))
      .catch(error => this.setData({ marketError: error.message || '市场情绪暂不可用' }))
  },
  loadAuction() {
    requestCore('/market-recap/auction-benchmark')
      .then(data => {
        const auction = data || {}
        auction.items = (auction.items || []).map(item => ({ ...item, tags_text: (item.tags || []).join(' · ') }))
        const defs = [['竞价强度', 'auction_pct'], ['当日收盘验证', 'day0_pct'], ['次日收盘验证', 'd1_pct']]
        const auctionVersions = defs.map(([label, key]) => {
          const values = auction.items.map(item => Number(item[key])).filter(value => Number.isFinite(value))
          if (!values.length) return { label, value: '—', detail: '暂无真实复盘样本', tone: 'muted' }
          const avg = values.reduce((sum, value) => sum + value, 0) / values.length
          const positive = values.filter(value => value > 0).length / values.length * 100
          return { label, value: `${avg >= 0 ? '+' : ''}${avg.toFixed(2)}%`, detail: `${values.length}个样本 · 正收益 ${positive.toFixed(0)}%`, tone: avg >= 0 ? 'up' : 'down' }
        })
        this.setData({ auction, auctionVersions, auctionError: '' })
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
  clearToken() { app.globalData.clearToken(); this.setData({ token: '', status: '已清除令牌', statusClass: 'muted', market: null, marketBars: [], marketLeadingBars: [], marketLeadingCoverage: 0, hasLeadingLine: false, marketCurveSource: '', marketCurveError: '', holdings: [], holdingsSource: '', marketError: '', holdingsError: '', auction: null, auctionVersions: [], auctionError: '', forecastSummary: null, forecastItems: [], forecastError: '' }) },
})

