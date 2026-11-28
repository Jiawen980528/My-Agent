const { request } = require('../../utils/api')
Page({ data: { items: [] }, onShow() { this.load() }, load() { request('/quant/predictions?limit=50').then(data => this.setData({ items: data.items || [] })).catch(() => wx.showToast({ title: '预测记录暂不可用', icon: 'none' })) } })
