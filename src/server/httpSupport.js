'use strict';

const fs = require('fs');
const path = require('path');
const { AppError, fail } = require('./errors');

const idempotency = new Map(); // clientRequestId -> response，进程内幂等

function json(res, status, body, extraHeaders) {
  const data = JSON.stringify(body);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store'
  }, extraHeaders || {}));
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => {
      buf += c;
      if (buf.length > 8 * 1024 * 1024) { reject(new AppError('BAD_REQUEST', { hint: 'body 太大' })); req.destroy(); }
    });
    req.on('end', () => {
      if (!buf) return resolve({});
      try { resolve(JSON.parse(buf)); } catch (e) { reject(new AppError('BAD_REQUEST', { hint: 'JSON 解析失败' })); }
    });
    req.on('error', reject);
  });
}

function requireToken(req, token) {
  if (!token) return;
  const h = req.headers.authorization || '';
  if (h !== 'Bearer ' + token) fail('UNAUTHORIZED', { hint: 'token 缺失或无效' });
}
function requireOrigin(req) {
  const o = req.headers.origin;
  if (o && o !== 'http://127.0.0.1:8752' && o !== 'http://localhost:8752') {
    fail('FORBIDDEN_ORIGIN', { origin: o });
  }
}
function checkWriteGuards(req, danger, token, cfg) {
  requireToken(req, token);
  if (danger) requireOrigin(req);
  if (cfg.readOnly) fail('READ_ONLY_MODE', { role: cfg.role });
}

function idempotent(clientRequestId, fn) {
  if (!clientRequestId) return fn();
  if (idempotency.has(clientRequestId)) {
    // 重复提交：回放首次结果，但必须显式标 replayed，不能把「什么都没做」说成「又做了一遍」
    return Promise.resolve(idempotency.get(clientRequestId)).then(r => {
      const clone = JSON.parse(JSON.stringify(r));
      if (clone && clone.data && Object.prototype.hasOwnProperty.call(clone.data, 'replayed')) clone.data.replayed = true;
      return clone;
    });
  }
  return Promise.resolve(fn()).then(r => { idempotency.set(clientRequestId, r); return r; });
}

const STATIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json; charset=utf-8' };

// mock 数据（tests\fixtures\mock-api\）不在 src\public\ 下，但 ?mock=1 需要前端能通过 http 取到它。
// 只放行这一个文件，别把整个 tests\ 目录漏出去。
const STATIC_ALIASES = new Map([
  ['/tests/fixtures/mock-api/responses.js', path.join(__dirname, '..', '..', 'tests', 'fixtures', 'mock-api', 'responses.js')]
]);

function serveStatic(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1:8752');
  let rel = decodeURIComponent(u.pathname);
  if (rel === '/' || rel === '/index.html') rel = '/index.html';
  const alias = STATIC_ALIASES.get(rel);
  const file = alias || path.join(STATIC, rel);
  if (!alias && !file.startsWith(STATIC + path.sep) && file !== path.join(STATIC, 'index.html')) {
    return json(res, 400, new AppError('OUT_OF_ROOT').toEnvelope());
  }
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, new AppError('NOT_FOUND', { path: rel }).toEnvelope());
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

module.exports = { json, readBody, checkWriteGuards, idempotent, serveStatic };
