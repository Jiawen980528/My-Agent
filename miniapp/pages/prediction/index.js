const { request } = require('../../utils/api')
Page({ data: { items: [], error: '' }, onShow() { this.load() }, load() { this.setData({ error: '' }); request('/api/quant/predictions?limit=50').then(data => this.setData({ items: data.items || [] })).catch(error => this.setData({ error: error.message || '预测记录暂不可用' })) } })
