// Service Worker：只缓存静态壳（HTML/CSS/JS/图标/manifest），绝不缓存 /api/ 响应。
// 网络优先、缓存兜底：在线时永远拿最新壳；断网时用离线壳打开页面，由 app.js 提示「后端未连接」。
// 注册方：src/public/js/app.js，同源相对路径 /sw.js（不硬编码端口，端口即 origin）。

'use strict';

const CACHE = 'mybookshelf-shell-v2';
const SHELL = [
  '/',
  '/index.html',
  '/css/app.css',
  '/js/api.js',
  '/js/presentation.js',
  '/js/verify-jobs.js',
  '/js/shelf-dialogs.js',
  '/js/app.js',
  '/img/icon.svg',
  '/img/icon-192.png',
  '/img/icon-512.png',
  '/manifest.webmanifest',
  '/tests/fixtures/mock-api/responses.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 账本/业务数据不进离线壳：/api/ 一律直接走网络，不读也不写缓存。
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, '/index.html'));
    return;
  }

  event.respondWith(networkFirst(request));
});

async function networkFirst(request, fallbackPath) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
    }
    return response;
  } catch (_) {
    const cached = await caches.match(request);
    if (cached) return cached;
    if (fallbackPath) {
      const shell = await caches.match(fallbackPath);
      if (shell) return shell;
    }
    throw _;
  }
}
