'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AppError } = require('../errors');

function uuid() { return crypto.randomUUID(); }
function now() { return new Date().toISOString(); }

// Windows 上杀软/索引器/并发读会短暂占用目标文件，rename 抛 EPERM/EBUSY 属常态。
// 这类错误隔几十毫秒就消失，所以做有限次退避重试；其他错误（磁盘满、路径非法）立即失败。
const RETRYABLE_WRITE_CODES = new Set(['EPERM', 'EBUSY']);

function blockFor(ms) {
  if (!(ms > 0)) return;
  // 同步等待，不烧 CPU；atomicWrite 是同步 API，不能改成 Promise 连累所有调用点
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function backoffDelay(options, attempt) {
  const base = Number.isFinite(options.delayMs) && options.delayMs >= 0 ? options.delayMs : 15;
  const cap = Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0 ? options.maxDelayMs : 400;
  return Math.min(base * Math.pow(2, attempt), cap);
}

// 原子写：同目录写临时文件再 rename，失败清理临时文件。
// options 只给白盒与调用方做确定性注入：retries / delayMs / wait / writeFile / rename。
function atomicWrite(file, text, options) {
  const opts = options || {};
  const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : 5;
  const wait = typeof opts.wait === 'function' ? opts.wait : blockFor;
  const writeFile = typeof opts.writeFile === 'function' ? opts.writeFile : fs.writeFileSync;
  const rename = typeof opts.rename === 'function' ? opts.rename : fs.renameSync;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  for (let attempt = 0; ; attempt++) {
    try {
      writeFile(tmp, text, 'utf8');
      rename(tmp, file);
      return;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      const retryable = e && RETRYABLE_WRITE_CODES.has(e.code);
      if (!retryable || attempt >= retries) {
        // 可识别：isAppError + detail.operation 判定；不新增公开错误码，底层 code 留在 detail
        throw new AppError('INTERNAL', {
          operation: 'atomicWrite',
          cause: e && e.code ? e.code : 'UNKNOWN',
          path: file,
          attempts: attempt + 1
        });
      }
      wait(backoffDelay(opts, attempt));
    }
  }
}
function writeJSON(file, obj, options) { atomicWrite(file, JSON.stringify(obj, null, 2), options); }

// 路径必须落在 root 内（防穿越），返回相对路径
function withinRoot(root, target) {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(target);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + path.sep)) return null;
  return path.relative(absRoot, absTarget);
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', c => h.update(c));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

// hash 竞态复检：算完再 stat 一次，size/mtime/ino 变了就丢弃
function statFingerprint(st) {
  return [st.size, st.mtimeMs, st.ino].join('|');
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = { uuid, now, atomicWrite, writeJSON, withinRoot, sha256File, statFingerprint, sleep };
