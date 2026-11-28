const { request } = require('../../utils/api')
Page({
  data: { items: [], error: '' },
  onShow() { this.load() },
  load() {
    this.setData({ error: '' })
    request('/api/quant/recommendation-snapshots?limit=50')
      .then(data => this.setData({ items: data.items || [] }))
      .catch(error => this.setData({ error: error.message || '推荐记录暂不可用' }))
  },
  openWeb() { wx.setClipboardData({ data: 'https://agent.xdailab.com/quant/recommendations' }) },
})
