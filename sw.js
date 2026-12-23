// 離線用：第一次打開時把整個 App 存起來；之後有網路就拿最新版（並順便更新存檔），沒網路就用存下來的那份。
// 只處理這個網站自己的檔案；讀貼文、下載影片不經過這裡。
const CACHE = 'vdl-20261223_P0';
const FILES = ['./', './index.html', './boot.js', './app.js', './app.css', './vendor/mediabunny.min.mjs', './manifest.json', './app-icon-180.png', './app-icon-192.png', './app-icon-512.png'];
const NET_TIMEOUT = 4000;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('vdl-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!url.href.startsWith(self.registration.scope)) return;
  if (url.pathname.endsWith('/version.json')) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = async () => (await cache.match(req, { ignoreSearch: true })) ||
      (req.mode === 'navigate' ? cache.match('./') : undefined);
    const net = fetch(req, { cache: 'no-cache' }).then(res => {
      // 分享參數可能含貼文網址，不寫進離線快取。
      if (res.ok && !url.search) cache.put(req, res.clone()).catch(() => {});
      return res;
    });
    net.catch(() => {});
    const timeout = new Promise(r => setTimeout(r, NET_TIMEOUT));
    try {
      const res = await Promise.race([net, timeout]);
      if (res) return res;
      const c = await cached();
      return c || await net;
    } catch (err) {
      const c = await cached();
      if (c) return c;
      throw err;
    }
  })());
});
