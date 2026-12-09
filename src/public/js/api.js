/*
 * api.js — 前端数据层，双 adapter（http / mock）
 *
 * 契约来源：contract\api.md、contract\errors.md、contract\job-protocol.md
 * 两个 adapter 的函数签名与返回结构完全一致，切换只换 createApi({ adapter })。
 * 前端不需要后端在跑就能全量开发：mock adapter 读 tests\fixtures\mock-api\ 的固定响应。
 *
 * 返回统一信封：{ ok: true, data } 或 { ok: false, error: { code, message, detail } }
 * 前端按 error.code 出文案，不匹配 message 字符串。
 */

(function (global) {
  'use strict';

  // 同源相对路径：页面由 8752 自己托管，走相对路径就不会因端口/主机名不同而跨域
  var BASE = '/api';
  var TOKEN = null; // 从 /api/health 响应头 X-BookShelf-Token 读，缓存内存，不落 localStorage

  function buildQuery(params) {
    if (!params) return '';
    var pairs = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v === undefined || v === null || v === '') return;
      pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    return pairs.length ? '?' + pairs.join('&') : '';
  }

  function request(method, path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (TOKEN) headers['Authorization'] = 'Bearer ' + TOKEN;
    // 危险写接口靠 Origin 校验；同源 fetch 浏览器自动带 Origin，这里不伪造
    return fetch(BASE + path, {
      method: method,
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).catch(function (e) {
      // 服务没起 / 网络断：也按契约信封返回，前端按 code 出文案，不抛裸异常
      return { json: function () { return { ok: false, error: { code: 'INTERNAL', message: 'service unreachable', detail: { hint: String(e && e.message || e) } } }; }, headers: { get: function () { return null; } } };
    }).then(function (res) {
      if (method === 'GET' && path === '/health') {
        var t = res.headers.get('X-BookShelf-Token');
        if (t) TOKEN = t;
      }
      return res.json();
    });
  }

  // 所有写路由都要 Bearer token，token 只能从 /api/health 的响应头拿。
  // 所以第一次被叫起来时先探一次 health，拿到就缓存在内存里（不落 localStorage）。
  var tokenPromise = null;
  function ensureToken() {
    if (TOKEN) return Promise.resolve(TOKEN);
    if (!tokenPromise) {
      tokenPromise = request('GET', '/health').then(function () { tokenPromise = null; return TOKEN; },
        function () { tokenPromise = null; return null; });
    }
    return tokenPromise;
  }
  function authed(method, path, opts) {
    return ensureToken().then(function () { return request(method, path, opts); });
  }

  // ---------- HTTP adapter ----------
  function httpAdapter() {
    return {
      health: function () { return request('GET', '/health'); },
      settings: function () { return request('GET', '/settings'); },
      updateSettings: function (patch, clientRequestId) {
        return authed('PATCH', '/settings', { body: Object.assign({ clientRequestId: clientRequestId }, patch) });
      },
      listBooks: function (query) { return request('GET', '/books' + buildQuery(query)); },
      gatekeep: function (name, size) {
        var query = { name: name };
        if (size !== undefined && size !== null && size !== '') query.size = size;
        return request('GET', '/books/gatekeep' + buildQuery(query));
      },
      getBook: function (id) { return request('GET', '/books/' + encodeURIComponent(id)); },
      patchBook: function (id, patch, rev, clientRequestId) {
        return authed('PATCH', '/books/' + encodeURIComponent(id), {
          body: Object.assign({ _rev: rev, clientRequestId: clientRequestId }, patch)
        });
      },
      openBook: function (id, withApp) {
        return authed('POST', '/books/' + encodeURIComponent(id) + '/open', { body: { with: withApp } });
      },
      // R036 人工关联：readerBookId 传 null 表示明确解绑
      linkBook: function (id, readerBookId, rev, clientRequestId) {
        return authed('POST', '/books/' + encodeURIComponent(id) + '/link', {
          body: { readerBookId: readerBookId, _rev: rev, clientRequestId: clientRequestId }
        });
      },
      verifyBook: function (id) {
        return authed('POST', '/books/' + encodeURIComponent(id) + '/verify', { body: {} });
      },
      startScan: function (mode, clientRequestId) {
        return authed('POST', '/scans', { body: { mode: mode, clientRequestId: clientRequestId } });
      },
      currentScan: function () { return request('GET', '/scans/current'); },
      listDuplicates: function () { return request('GET', '/duplicates'); },
      scanDuplicates: function (clientRequestId) {
        return authed('POST', '/duplicates/scan', { body: { clientRequestId: clientRequestId } });
      },
      readerStatus: function () { return request('GET', '/reader/status'); },
      readerBooks: function () { return request('GET', '/reader/books'); },
      readerProgress: function (readerBookId) {
        return request('GET', '/reader/' + encodeURIComponent(readerBookId) + '/progress');
      },
      readerNotes: function (readerBookId) {
        return request('GET', '/reader/' + encodeURIComponent(readerBookId) + '/notes');
      },
      // 第 22 条路由：POST /api/reader/validate（R005 漏在 adapter 外，R006 补）
      readerValidate: function () {
        return authed('POST', '/reader/validate', { body: {} });
      },
      partnerOutputs: function () { return request('GET', '/partner/outputs'); },
      getJob: function (jobId) { return request('GET', '/jobs/' + encodeURIComponent(jobId)); },
      cancelJob: function (jobId) {
        return authed('POST', '/jobs/' + encodeURIComponent(jobId) + '/cancel', { body: {} });
      },
      deletePreview: function (ids, reason) {
        return authed('POST', '/operations/delete/preview', { body: { ids: ids, reason: reason } });
      },
      deleteExecute: function (ticketId, clientRequestId) {
        return authed('POST', '/operations/delete/execute', {
          body: { ticketId: ticketId, clientRequestId: clientRequestId }
        });
      },
      operationHistory: function () { return request('GET', '/operations/history'); }
    };
  }

  // ---------- Mock adapter ----------
  // 固定响应文件放 tests\fixtures\mock-api\，签名与 http 完全一致。
  // 浏览器直接打开 src/public/index.html 时 fetch 本地文件会被 CORS 拦，
  // 所以 mock 数据用 <script> 注入 global.__MOCK_API__（见 src/public/index.html），
  // 或经 http adapter 起一个静态服务时走 fetch。这里两种都支持。
  function mockAdapter(mockData) {
    var m = mockData || global.__MOCK_API__ || {};
    function ok(name) {
      return Promise.resolve(m[name] !== undefined ? m[name] : {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'mock response missing: ' + name, detail: {} }
      });
    }
    return {
      health: function () { return ok('health'); },
      settings: function () { return ok('settings'); },
      updateSettings: function () { return ok('settings'); },
      listBooks: function () { return ok('books'); },
      gatekeep: function () { return ok('gatekeep'); },
      getBook: function () { return ok('book'); },
      patchBook: function () { return ok('book'); },
      openBook: function () { return ok('open'); },
      linkBook: function () { return ok('book'); },
      verifyBook: function () { return ok('job'); },
      startScan: function () { return ok('job'); },
      currentScan: function () { return ok('scan'); },
      listDuplicates: function () { return ok('duplicates'); },
      scanDuplicates: function () { return ok('job'); },
      readerStatus: function () { return ok('readerStatus'); },
      readerBooks: function () { return ok('readerBooks'); },
      readerProgress: function () { return ok('readerProgress'); },
      readerNotes: function () { return ok('readerNotes'); },
      readerValidate: function () { return ok('readerStatus'); },
      partnerOutputs: function () { return ok('partnerOutputs'); },
      getJob: function () { return ok('job'); },
      cancelJob: function () { return ok('job'); },
      deletePreview: function () { return ok('deletePreview'); },
      deleteExecute: function () { return ok('deleteExecute'); },
      operationHistory: function () { return ok('operationHistory'); }
    };
  }

  function createApi(opts) {
    opts = opts || {};
    var adapter = opts.adapter === 'mock' ? mockAdapter(opts.mockData) : httpAdapter();
    return adapter;
  }

  var api = { createApi: createApi, httpAdapter: httpAdapter, mockAdapter: mockAdapter };
  global.BookShelfApi = api;
  // Node 下也能 require 跑自测；浏览器走 <script> 挂 window
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
