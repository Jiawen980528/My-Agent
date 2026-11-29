const { request } = require('../../utils/api')

function pct(value) { return value == null || !Number.isFinite(Number(value)) ? '--' : `${Number(value) >= 0 ? '+' : ''}${Number(value).toFixed(2)}%` }
function price(value) { return value == null || !Number.isFinite(Number(value)) ? '--' : Number(value).toFixed(3) }

Page({
  data: { items: [], source: '', updatedAt: '', error: '', busy: false },
  onShow() { this.onHide(); this.load(); this.refreshTimer = setInterval(() => this.load(), 30000) },
  onHide() { if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null } },
  load() {
    if (this.data.busy) return
    this.setData({ busy: true, error: '' })
    Promise.all([request('/quant/portfolio/snapshot'), request('/quant/portfolio/minute-batch')])
      .then(([snapshot, minute]) => {
        const barsBySymbol = minute.data || {}
        const items = (snapshot.items || []).filter(item => item.is_recorded_holding === true).map(item => {
          const bars = (barsBySymbol[item.symbol] || []).filter(row => Number.isFinite(Number(row.close)))
          const closes = bars.map(row => Number(row.close))
          const last = closes[closes.length - 1] || Number(item.price)
          const ma5 = closes.length >= 5 ? closes.slice(-5).reduce((a, b) => a + b, 0) / 5 : null
          const ma20 = closes.length >= 20 ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20 : null
          const lows = bars.slice(-20).map(row => Number(row.low)).filter(Number.isFinite)
          const highs = bars.slice(-20).map(row => Number(row.high)).filter(Number.isFinite)
          const support = lows.length ? Math.min(...lows) : null
          const resistance = highs.length ? Math.max(...highs) : null
          const trend = last == null || ma5 == null ? '数据不足' : last >= ma5 && (ma20 == null || last >= ma20) ? '偏强' : last < ma5 && (ma20 == null || last < ma20) ? '偏弱' : '震荡'
          const nearSupport = support && last && (last - support) / last <= 0.008
          const nearResistance = resistance && last && (resistance - last) / last <= 0.008
          const action = trend === '偏强' ? (nearResistance ? '冲高靠近压力·等待确认' : '持有·观察回踩') : trend === '偏弱' ? (nearSupport ? '接近支撑·反T观察' : '暂不操作') : trend === '震荡' ? (nearSupport ? '支撑企稳后观察' : nearResistance ? '压力位不追高' : '区间等待') : '数据不足·等待'
          return { ...item, last, trend, action, support, resistance, supportText: price(support), resistanceText: price(resistance), changeText: pct(item.change_pct), priceText: price(last), bars: bars.length, dataReady: bars.length >= 5 }
        })
        this.setData({ items, source: snapshot.source || minute.source || '来源未标注', updatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }), busy: false })
      })
      .catch(error => this.setData({ busy: false, error: error.message || '持仓推演暂不可用' }))
  },
  openHolding(event) { const symbol = event.currentTarget.dataset.symbol; if (symbol) wx.navigateTo({ url: `/pages/holdings/index?symbol=${encodeURIComponent(symbol)}` }) },
})
