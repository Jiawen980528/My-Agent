const { request, upload } = require('../../utils/api')

function codeOnly(value) { return String(value || '').replace(/\D/g, '').slice(0, 6) }

Page({
  data: {
    items: [], source: '', error: '', busy: false, ocrBusy: false, candidates: [],
    code: '', name: '', quantity: '', cost: '', selected: '', holdingSource: 'manual', selectedHolding: null, minuteRows: [], minuteSource: '', minuteError: '',
  },
  onLoad(options) { if (options && options.symbol) this.setData({ selected: decodeURIComponent(options.symbol) }) },
  onShow() { this.onHide(); this.load(); this.refreshTimer = setInterval(() => this.load(), 30000) },
  onHide() { if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null } },
  load() {
    this.setData({ error: '' })
    request('/quant/portfolio/snapshot')
      .then(data => {
        const items = (data.items || []).filter(item => item.is_recorded_holding === true)
        const selectedHolding = items.find(item => item.symbol === this.data.selected) || this.data.selectedHolding
        this.setData({ items, selectedHolding, source: data.source || '来源未标注' })
        if (selectedHolding?.symbol) this.loadMinute(selectedHolding.symbol)
      })
      .catch(error => this.setData({ error: error.message || '持仓暂不可用' }))
  },
  openHolding(event) {
    const item = this.data.items.find(row => row.symbol === event.currentTarget.dataset.symbol)
    if (!item) return
    this.setData({ selected: item.symbol, selectedHolding: item, minuteRows: [], minuteError: '' })
    this.loadMinute(item.symbol)
  },
  loadMinute(symbol) {
    request(`/quant/portfolio/minute/${encodeURIComponent(symbol)}`)
      .then(data => {
        const rows = (data.rows || []).filter(row => Number.isFinite(Number(row.close))).slice(-240)
        this.setData({ minuteRows: rows, minuteSource: data.source || '来源未标注', minuteError: rows.length ? '' : '当前没有可用的真实分钟数据' })
        if (rows.length) this.drawMinute(rows)
      })
      .catch(error => this.setData({ minuteRows: [], minuteSource: '', minuteError: error.message || '实时分时暂不可用' }))
  },
  drawMinute(rows) {
    const values = rows.map(row => Number(row.close))
    const min = Math.min(...values); const max = Math.max(...values); const span = max - min || 1
    const ctx = wx.createCanvasContext('holdingMinute', this); const width = 690; const height = 220
    ctx.setStrokeStyle('#60a5fa'); ctx.setFillStyle('#60a5fa22'); ctx.setLineWidth(3); ctx.beginPath()
    values.forEach((value, index) => { const x = values.length === 1 ? width / 2 : index / (values.length - 1) * width; const y = 14 + (max - value) / span * (height - 36); if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y) })
    ctx.stroke(); ctx.draw()
  },
  onFieldInput(event) { this.setData({ [event.currentTarget.dataset.field]: event.detail.value, holdingSource: 'manual' }) },
  openDecision() { wx.navigateTo({ url: '/pages/decision/index' }) },
  chooseCandidate(event) {
    const item = this.data.candidates[event.currentTarget.dataset.index]
    if (!item) return
    this.setData({ selected: item.symbol || item.code, code: codeOnly(item.symbol || item.code), name: item.name || '', holdingSource: 'screenshot' })
  },
  chooseScreenshot() {
    if (this.data.ocrBusy) return
    wx.chooseMedia({ count: 1, mediaType: ['image'], sourceType: ['album', 'camera'], success: result => {
      const filePath = result.tempFiles?.[0]?.tempFilePath
      if (!filePath) return
      this.setData({ ocrBusy: true, error: '', candidates: [] })
      upload('/watchlist/import-image', filePath)
        .then(data => {
          const candidates = (data.candidates || []).filter(item => item.matched && item.symbol)
          this.setData({ candidates, ocrBusy: false, error: candidates.length ? '' : '没有识别到可确认的证券代码，请换一张清晰截图。' })
        })
        .catch(error => this.setData({ ocrBusy: false, error: error.message || '截图识别失败' }))
    } })
  },
  save() {
    const code = codeOnly(this.data.code)
    const quantity = Number(this.data.quantity)
    const cost = Number(this.data.cost)
    if (!/^\d{6}$/.test(code) || !this.data.name.trim() || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(cost) || cost < 0) {
      return this.setData({ error: '请确认六位代码、名称、数量和成本价；识别结果也必须人工确认。' })
    }
    this.setData({ busy: true, error: '' })
    request(`/quant/holdings/${code}`, { method: 'PUT', data: { symbol: code, name: this.data.name.trim(), quantity, cost, source: this.data.holdingSource || 'manual' } })
      .then(() => { wx.showToast({ title: '已保存' }); this.setData({ busy: false, code: '', name: '', quantity: '', cost: '', candidates: [], selected: '', holdingSource: 'manual' }); this.load() })
      .catch(error => this.setData({ busy: false, error: error.message || '保存失败' }))
  },
})
