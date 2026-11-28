const { request } = require('../../utils/api')
const app = getApp()
Page({
  data: { token: '', status: '未验证', statusClass: 'muted', market: null, marketError: '' },
  onShow() { this.setData({ token: app.globalData.getToken() }) },
  onTokenInput(event) { this.setData({ token: event.detail.value }) },
  saveToken() {
    const token = String(this.data.token || '').trim()
    if (!token) return this.setData({ status: '请输入访问令牌', statusClass: 'error' })
    app.globalData.setToken(token)
    this.setData({ status: '验证中…', statusClass: 'muted' })
    request('/api/quant/tickflow/status')
      .then(() => { this.setData({ status: '已连接，可读取研究数据', statusClass: 'success' }); this.loadMarket() })
      .catch(error => this.setData({ status: error.message || '令牌无效或服务不可用', statusClass: 'error' }))
  },
  loadMarket() {
    request('/api/quant/sentiment')
      .then(data => this.setData({ market: data.current || null, marketError: '' }))
      .catch(error => this.setData({ marketError: error.message || '市场情绪暂不可用' }))
  },
  clearToken() { app.globalData.clearToken(); this.setData({ token: '', status: '已清除令牌', statusClass: 'muted' }) },
})
