'use strict';

// 阶段② 本地内容校验 job —— hash 唯一入口。
// 查重模块和打开路径只消费本模块结果，绝不自己算 hash。
// 算完 hash 再 stat 一次，size/mtime/ino 不一致就丢弃该 hash 并标 stale。

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { batchAttributes, isPlaceholderByAttrs } = require('./scanner');
const { sha256File, statFingerprint } = require('./lib/util');

// 只由显式 full 调用。读完整文件让 Cloud Files provider 下载全部字节；不改变 pin 策略。
// 子进程超时可终止阻塞的云读取，避免一个离线文件挂住整批 job。
function hydrate(absPath) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      const e = new Error('占位下载仅支持 Windows');
      e.code = 'HYDRATE_UNSUPPORTED';
      return reject(e);
    }
    const script = [
      '$ErrorActionPreference="Stop"',
      '$p=$env:MYBOOKSHELF_HYDRATE_PATH',
      '$s=$null',
      'try {',
      '  $s=[System.IO.File]::OpenRead($p)',
      '  $buffer=New-Object byte[] 1048576',
      '  while ($s.Read($buffer,0,$buffer.Length) -gt 0) {}',
      '} finally { if ($s) { $s.Dispose() } }',
      // 普通沙箱文件的 Offline 位不会像云文件一样自行清除；仅在完整读取成功后清它。
      '$a=[System.IO.File]::GetAttributes($p)',
      '[System.IO.File]::SetAttributes($p, ($a -band (-bnot 4096)))'
    ].join('\n');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 120000, maxBuffer: 1024 * 1024,
      env: { ...process.env, MYBOOKSHELF_HYDRATE_PATH: absPath }
    }, (err) => {
      if (!err) return resolve();
      const e = new Error(err.killed ? '占位下载超过 120 秒' : '占位下载失败: ' + err.message);
      e.code = err.killed ? 'HYDRATE_TIMEOUT' : 'HYDRATE_FAILED';
      reject(e);
    });
  });
}

async function compute(cfg, file, onProgress, options = {}) {
  const absPath = path.join(cfg.BOOK_DIR, file.path);
  let hydrated = false, hydrateAttempted = false;
  let bytesLocal = false;
  try {
    const attrs = await batchAttributes([absPath]);
    const st = fs.statSync(absPath);
    bytesLocal = st.size > 0 && !isPlaceholderByAttrs(attrs.get(absPath));
    // Windows 属性查询失败时不信旧快照，不冒险触发下载。
    if (process.platform === 'win32' && !attrs.has(absPath)) bytesLocal = false;
    if (!bytesLocal && options.full === true) {
      hydrateAttempted = true;
      await hydrate(absPath);
      const afterAttrs = await batchAttributes([absPath]);
      bytesLocal = fs.statSync(absPath).size > 0
        && afterAttrs.has(absPath) && !isPlaceholderByAttrs(afterAttrs.get(absPath));
      hydrated = bytesLocal;
    }
    if (!bytesLocal) return {
      id: file.path, hashState: 'not_local', contentHash: null, bytesLocal: false,
      skipped: true, outcome: 'not_local', hydrateAttempted, hydrated
    };
    const before = fs.statSync(absPath);
    const beforeSig = statFingerprint(before);
    const hash = await sha256File(absPath);
    const after = fs.statSync(absPath);
    const afterSig = statFingerprint(after);
    if (beforeSig !== afterSig) {
      return { id: file.path, hashState: 'stale', contentHash: null, bytesLocal: true,
        outcome: 'skipped', hydrated, hydrateAttempted, reason: 'stat changed during hash' };
    }
    if (onProgress) onProgress(file.path);
    return { id: file.path, hashState: 'verified', contentHash: hash, bytesLocal: true,
      outcome: hydrated ? 'hydrated' : 'hashed', hydrated, hydrateAttempted,
      size: after.size, mtime: after.mtime.toISOString(), ino: String(after.ino) };
  } catch (e) {
    return { id: file.path, hashState: bytesLocal ? 'unverified' : 'not_local',
      contentHash: null, bytesLocal, outcome: 'failed', hydrated, hydrateAttempted,
      error: { code: e.code || 'HASH_FAILED', message: e.message } };
  }
}

async function runLocalHashJob(cfg, files, onProgress, options = {}) {
  const out = [];
  let done = 0;
  for (const f of files) {
    out.push(await compute(cfg, f, null, options));
    done++;
    if (onProgress) onProgress(done, files.length, f.path);
  }
  return out;
}

module.exports = { compute, runLocalHashJob };
