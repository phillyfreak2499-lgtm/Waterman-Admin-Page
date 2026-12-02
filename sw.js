/* Install the complete release before handing any tablet its new shell. */
const BUILD = '2026-12-02-assistant-manager-calendar';
const CACHE = 'ops-deck-' + BUILD;
const ENTRY = './index.html?v=' + BUILD;
const SCRIPTS = ['./nightly.js?v=' + BUILD, './app.js?v=' + BUILD];
const SHELL = [ENTRY, ...SCRIPTS, './icon-192.png', './icon-512.png',
  './icon-maskable-512.png', './manifest.webmanifest'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL.map(path => new Request(path, {cache:'reload'})));
    const html = await (await cache.match(ENTRY)).text();
    if(!SCRIPTS.every(path => html.includes('src="' + path.slice(2) + '"'))){
      throw Error('The published deck and scripts have different versions.');
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('ops-deck-') && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if(event.data?.type === 'ops-deck-build'){
    event.source?.postMessage({type:'ops-deck-build', build:BUILD});
  }
});

const root = new URL('./', self.registration.scope);
const entryPath = new URL('index.html', root).pathname;
const assets = new Set(SHELL.map(path => new URL(path, root).href));
self.addEventListener('fetch', event => {
  const req = event.request;
  if(req.method !== 'GET') return;
  const url = new URL(req.url);
  if(url.origin !== root.origin) return;
  const deckPage = req.mode === 'navigate' && (url.pathname === root.pathname || url.pathname === entryPath);
  if(!deckPage && !assets.has(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return await cache.match(deckPage ? ENTRY : req) || fetch(req);
  })());
});
