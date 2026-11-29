const { request, requestCore } = require('../../utils/api')
const app = getApp()
Page({
  data: { token: '', status: '未验证', statusClass: 'muted', market: null, marketError: '', marketBars: [], marketCurveSource: '', marketCurveError: '', holdings: [], holdingsSource: '', holdingsError: '' },
  onShow() {
    this.onHide()
    const token = app.globalData.getToken()
    this.setData({ token })
    if (token) {
      this.loadMarket(); this.loadMarketCurve(); this.loadHoldings()
      this.refreshTimer = setInterval(() => { this.loadMarket(); this.loadMarketCurve(); this.loadHoldings() }, 30000)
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
      .then(() => { this.setData({ status: '已连接，可读取研究数据', statusClass: 'success' }); this.loadMarket(); this.loadMarketCurve(); this.loadHoldings() })
      .catch(error => this.setData({ status: error.message || '令牌无效或服务不可用', statusClass: 'error' }))
  },
  loadMarket() {
    request('/quant/sentiment')
      .then(data => this.setData({ market: data.current || null, marketError: '' }))
      .catch(error => this.setData({ marketError: error.message || '市场情绪暂不可用' }))
  },
  loadMarketCurve() {
    requestCore('/kline/minute?symbol=000001.SH&live=1')
      .then(data => {
        const bars = (data.rows || []).filter(row => Number.isFinite(Number(row.close))).slice(-240)
        this.setData({ marketBars: bars, marketCurveSource: data.source || '来源未标注', marketCurveError: bars.length ? '' : '当前没有可用的真实分钟数据' })
        this.drawMarketCurve(bars)
      })
      .catch(error => this.setData({ marketBars: [], marketCurveSource: '', marketCurveError: error.message || '实时曲线暂不可用' }))
  },
  drawMarketCurve(bars) {
    if (!bars.length) return
    const ctx = wx.createCanvasContext('marketCurve', this)
    const width = 690; const height = 180
    const values = bars.map(row => Number(row.close)).filter(Number.isFinite)
    const min = Math.min(...values); const max = Math.max(...values); const span = max - min || 1
    ctx.setStrokeStyle('#4aa3ff'); ctx.setLineWidth(2); ctx.beginPath()
    values.forEach((value, index) => {
      const x = values.length === 1 ? width / 2 : index / (values.length - 1) * width
      const y = 12 + (max - value) / span * (height - 24)
      if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
    })
    ctx.stroke(); ctx.draw()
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
  clearToken() { app.globalData.clearToken(); this.setData({ token: '', status: '已清除令牌', statusClass: 'muted', market: null, marketBars: [], marketCurveSource: '', marketCurveError: '', holdings: [], holdingsSource: '', marketError: '', holdingsError: '' }) },
})
