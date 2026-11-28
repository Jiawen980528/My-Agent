const app = getApp()
function request(path, options = {}) {
  return new Promise((resolve, reject) => wx.request({ url: `${app.globalData.apiBase}${path}`, credentials: 'include', ...options, success: res => res.statusCode >= 200 && res.statusCode < 300 ? resolve(res.data) : reject(new Error(res.data?.detail || `请求失败 ${res.statusCode}`)), fail: reject }))
}
module.exports = { request }
