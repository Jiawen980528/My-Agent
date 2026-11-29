const { requestCore } = require('../../utils/api')

Page({
  data: {
    loading: false,
    error: '',
    initialized: false,
    overview: { holdings: [] },
    stats: { attribution: [] },
    nav: [],
    orders: [],
    fills: [],
    refreshedAt: '',
  },

  onShow() {
    this.load()
  },

  onHide() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
  },

  load() {
    if (this.data.loading) return
    this.setData({ loading: true, error: '' })
    const query = '?account=default'
    Promise.all([
      requestCore(`/paper/overview${query}`),
      requestCore(`/paper/stats${query}`),
      requestCore(`/paper/nav${query}`),
      requestCore(`/paper/orders${query}`),
      requestCore(`/paper/trades${query}`),
    ]).then(([overview, stats, nav, orders, trades]) => {
      const navRows = Array.isArray(nav.nav) ? nav.nav.slice(-5).reverse() : []
      const orderRows = Array.isArray(orders.orders) ? orders.orders.slice(0, 5) : []
      const fillRows = Array.isArray(trades.fills) ? trades.fills.slice(0, 5) : []
      this.setData({
        loading: false,
        initialized: overview.initialized === true,
        overview: { ...overview, holdings: Array.isArray(overview.holdings) ? overview.holdings : [] },
        stats: { ...stats, attribution: Array.isArray(stats.attribution) ? stats.attribution : [] },
        nav: navRows,
        orders: orderRows,
        fills: fillRows,
        refreshedAt: new Date().toLocaleTimeString(),
      })
      if (!this.refreshTimer) this.refreshTimer = setInterval(() => this.load(), 30000)
    }).catch(error => this.setData({ loading: false, error: error.message || '模拟盘数据暂不可用' }))
  },
})

