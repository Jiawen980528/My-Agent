const CACHE = 'myagent-quant-shell-v1'
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(['/quant/', '/quant/manifest.webmanifest'])).then(() => self.skipWaiting())) })
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()) })
self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET' || new URL(request.url).pathname.includes('/api/')) return
  event.respondWith(fetch(request).then(response => { const copy = response.clone(); caches.open(CACHE).then(cache => cache.put(request, copy)); return response }).catch(() => caches.match(request).then(cached => cached || caches.match('/quant/'))))
})
