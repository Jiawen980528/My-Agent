const { request } = require('../../utils/api')
Page({ data: { items: [] }, onShow() { this.load() }, load() { request('/quant/portfolio/snapshot').then(data => this.setData({ items: data.items || [] })).catch(() => wx.showToast({ title: '持仓暂不可用', icon: 'none' })) } })
