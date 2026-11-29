App({
  globalData: {
    apiRoot: 'https://agent.xdailab.com/quant/api',
    apiBase: 'https://agent.xdailab.com/quant/api/myagent',
    getToken() { return wx.getStorageSync('myagent_admin_token') || '' },
    setToken(token) { wx.setStorageSync('myagent_admin_token', token.trim()) },
    clearToken() { wx.removeStorageSync('myagent_admin_token') },
  },
})
