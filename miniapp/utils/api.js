const app = getApp()
function request(path, options = {}) {
  const header = Object.assign({}, options.header || {})
  const token = app.globalData.getToken()
  if (token) header.Authorization = `Bearer ${token}`
  return new Promise((resolve, reject) => wx.request({
    url: `${app.globalData.apiBase}${path}`,
    ...options,
    header,
    success: res => {
      if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data)
      else if (res.statusCode === 401) reject(Object.assign(new Error('需要先配置访问令牌'), { code: 401 }))
      else reject(new Error(res.data?.detail || `请求失败 ${res.statusCode}`))
    },
    fail: reject,
  }))
}
function requestCore(path, options = {}) {
  const header = Object.assign({}, options.header || {})
  const token = app.globalData.getToken()
  if (token) header.Authorization = `Bearer ${token}`
  return new Promise((resolve, reject) => wx.request({
    url: `${app.globalData.apiRoot}${path}`,
    ...options,
    header,
    success: res => {
      if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data)
      else if (res.statusCode === 401) reject(Object.assign(new Error('需要先配置访问令牌'), { code: 401 }))
      else reject(new Error(res.data?.detail || `请求失败 ${res.statusCode}`))
    },
    fail: reject,
  }))
}
function upload(path, filePath, options = {}) {
  const token = app.globalData.getToken()
  const header = Object.assign({}, options.header || {})
  if (token) header.Authorization = `Bearer ${token}`
  return new Promise((resolve, reject) => wx.uploadFile({
    url: `${app.globalData.apiRoot}${path}`,
    filePath,
    name: options.name || 'file',
    header,
    formData: options.formData || {},
    success: res => {
      let body
      try { body = JSON.parse(res.data || '{}') } catch (_) { body = {} }
      if (res.statusCode >= 200 && res.statusCode < 300) resolve(body)
      else if (res.statusCode === 401) reject(Object.assign(new Error('需要先配置访问令牌'), { code: 401 }))
      else reject(new Error(body.detail || `上传失败 ${res.statusCode}`))
    },
    fail: reject,
  }))
}
module.exports = { request, requestCore, upload }
