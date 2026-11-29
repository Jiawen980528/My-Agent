const { request } = require('../../utils/api')
const app = getApp()
Page({
  data: { token: '', status: '未验证', statusClass: 'muted', market: null, marketError: '', holdings: [], holdingsSource: '', holdingsError: '' },
  onShow() {
    this.onHide()
    const token = app.globalData.getToken()
    this.setData({ token })
    if (token) {
      this.loadMarket(); this.loadHoldings()
      this.refreshTimer = setInterval(() => { this.loadMarket(); this.loadHoldings() }, 30000)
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
      .then(() => { this.setData({ status: '已连接，可读取研究数据', statusClass: 'success' }); this.loadMarket(); this.loadHoldings() })
      .catch(error => this.setData({ status: error.message || '令牌无效或服务不可用', statusClass: 'error' }))
  },
  loadMarket() {
    request('/quant/sentiment')
      .then(data => this.setData({ market: data.current || null, marketError: '' }))
      .catch(error => this.setData({ marketError: error.message || '市场情绪暂不可用' }))
  },
  loadHoldings() {
    request('/quant/portfolio/snapshot')
      .then(data => this.setData({
        holdings: (data.items || [])
          .filter(item => item.is_recorded_holding === true || item.holding_source)
          .slice(0, 7),
        holdingsSource: data.source || '来源未标注',
        holdingsError: '',
      }))
      .catch(error => this.setData({ holdingsError: error.message || '我的个股暂不可用' }))
  },
  clearToken() { app.globalData.clearToken(); this.setData({ token: '', status: '已清除令牌', statusClass: 'muted', market: null, holdings: [], holdingsSource: '', marketError: '', holdingsError: '' }) },
})
