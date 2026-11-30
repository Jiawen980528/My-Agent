// Change this value whenever the shell or dashboard bundle is redeployed.
// A versioned cache prevents an older PWA install from keeping the previous
// simplified dashboard after a successful server deployment.
const CACHE = 'myagent-quant-shell-v2'
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(['/quant/', '/quant/manifest.webmanifest'])).then(() => self.skipWaiting())) })
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE && key.startsWith('myagent-quant-shell-')).map(key => caches.delete(key)))).then(() => self.clients.claim()))
})
self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET' || new URL(request.url).pathname.includes('/api/')) return
  event.respondWith(fetch(request).then(response => { const copy = response.clone(); caches.open(CACHE).then(cache => cache.put(request, copy)); return response }).catch(() => caches.match(request).then(cached => cached || caches.match('/quant/'))))
})

