const { request, upload } = require('../../utils/api')

function codeOnly(value) { return String(value || '').replace(/\D/g, '').slice(0, 6) }

Page({
  data: {
    items: [], source: '', error: '', busy: false, ocrBusy: false, candidates: [],
    code: '', name: '', quantity: '', cost: '', selected: '', holdingSource: 'manual',
  },
  onShow() { this.onHide(); this.load(); this.refreshTimer = setInterval(() => this.load(), 30000) },
  onHide() { if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null } },
  load() {
    this.setData({ error: '' })
    request('/quant/portfolio/snapshot')
      .then(data => this.setData({ items: (data.items || []).filter(item => item.is_recorded_holding === true), source: data.source || '来源未标注' }))
      .catch(error => this.setData({ error: error.message || '持仓暂不可用' }))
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
