const { request } = require('../../utils/api')
Page({
  data: { items: [], executions: [], summary: { reviewed: 0, wins: 0, pnl: 0, items: [] }, error: '' },
  onShow() { this.load() },
  load() {
    this.setData({ error: '' })
    Promise.all([
      request('/api/quant/predictions?limit=50'),
      request('/api/quant/executions?limit=50'),
      request('/api/quant/executions/summary'),
    ]).then(([predictions, executions, summary]) => this.setData({
      items: predictions.items || [], executions: executions.items || [],
      summary: { ...summary, hitRate: summary.reviewed ? (summary.wins / summary.reviewed * 100).toFixed(1) : '—' },
    })).catch(error => this.setData({ error: error.message || '预测记录暂不可用' }))
  },
  reviewExecution(event) {
    const id = event.currentTarget.dataset.id
    wx.showActionSheet({ itemList: ['成功', '失败', '持平', '未知'], success: action => {
      const result = ['win', 'loss', 'flat', 'unknown'][action.tapIndex]
      wx.showModal({ title: '录入实际盈亏', editable: true, placeholderText: '可选，例如 35.6', success: modal => {
        if (!modal.confirm) return
        request(`/api/quant/executions/${id}/review`, { method: 'POST', data: { result, pnl: modal.content || null, note: '小程序人工复盘' } })
          .then(() => { wx.showToast({ title: '已保存' }); this.load() })
          .catch(error => wx.showToast({ title: error.message || '保存失败', icon: 'none' }))
      } })
    } })
  },
  reviewPrediction(event) {
    const id = event.currentTarget.dataset.id
    wx.showActionSheet({ itemList: ['命中', '未命中', '持平', '未知'], success: action => {
      const result = ['hit', 'miss', 'flat', 'unknown'][action.tapIndex]
      wx.showModal({ title: '录入实际价格（可选）', editable: true, placeholderText: '例如 1.285', success: modal => {
        if (!modal.confirm) return
        request(`/api/quant/predictions/${id}/review`, { method: 'POST', data: { actual_result: { result, observed_at: new Date().toISOString(), observed_price: modal.content || null, note: '小程序人工复盘' } } })
          .then(() => { wx.showToast({ title: '已保存' }); this.load() })
          .catch(error => wx.showToast({ title: error.message || '保存失败', icon: 'none' }))
      } })
    } })
  },
})
