'use strict';

// 阶段① 元数据扫描：目录枚举 + stat/lstat + 一次 PowerShell 批量取 OneDrive 属性位。
// 铁律：禁 open 文件内容、禁魔术字节嗅探、格式只按扩展名。
// 阶段② 本地内容校验（算 hash）在 fingerprint.js，本模块不碰。

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { withinRoot } = require('./lib/util');

const FORMATS = {
  '.epub': 'epub', '.pdf': 'pdf', '.mobi': 'mobi', '.azw3': 'azw3',
  '.txt': 'txt', '.docx': 'docx', '.fb2': 'fb2', '.rtf': 'rtf', '.html': 'html', '.md': 'md'
};
const DEFAULT_SCAN_EXTENSIONS = ['.epub', '.pdf', '.mobi', '.azw3', '.fb2', '.md', '.txt', '.docx', '.rtf', '.html'];

// 一次 PowerShell 批量取 Attributes 判 OneDrive 占位（不触发下载）。
// 属性位 bit 0x40000 = FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS（仅在线占位）等。
// 取不到就全部按「未知」处理，不猜、不 hydrate。
function batchAttributes(files) {
  return new Promise((resolve) => {
    if (!files.length || process.platform !== 'win32') return resolve(new Map());
    const script = [
      '$ErrorActionPreference="SilentlyContinue"',
      'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}',
      '$paths = @(' + files.map(f => "'" + f.replace(/'/g, "''") + "'").join(',') + ')',
      // 只回传索引与属性位，不回显中文路径：输出恒为 ASCII，不受控制台代码页(936/65001)影响。
      'for ($n = 0; $n -lt $paths.Count; $n++) {',
      '  $i = Get-Item -LiteralPath $paths[$n] -Force',
      '  if ($i) { "$n`t$([int]$i.Attributes)" }',
      '}'
    ].join('\n');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { maxBuffer: 32 * 1024 * 1024, timeout: 120000 }, (err, stdout) => {
        const m = new Map();
        if (err && !stdout) return resolve(m);
        for (const line of String(stdout).split(/\r?\n/)) {
          const idx = line.indexOf('\t');
          if (idx < 0) continue;
          const n = parseInt(line.slice(0, idx), 10);
          const attrs = parseInt(line.slice(idx + 1), 10);
          if (Number.isNaN(n) || Number.isNaN(attrs) || !files[n]) continue;
          m.set(files[n], attrs);
        }
        resolve(m);
      });
  });
}

const RECALL_BITS = 0x00400000 | 0x00040000 | 0x00001000; // RecallOnDataAccess / RecallOnOpen / Offline (Unpinned 本身不表示缺字节)

function isPlaceholderByAttrs(attrs) {
  if (attrs == null) return false; // 取不到属性位 → 不猜，按本地处理（真机必测⑥验证准确性）
  return (attrs & RECALL_BITS) !== 0;
}

function formatByExt(name, scanExtensions) {
  const ext = path.extname(name).toLowerCase();
  const allowed = Array.isArray(scanExtensions) ? scanExtensions : DEFAULT_SCAN_EXTENSIONS;
  return allowed.includes(ext)
    ? (FORMATS[ext] || ext.slice(1)) : 'unknown';
}

// 扫描根目录（只枚举 + stat，不 open 内容）
async function scan(cfg, onProgress) {
  const root = cfg.BOOK_DIR;
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    const e = new Error('BOOK_DIR 不存在或不是目录: ' + root);
    e.code = 'OUT_OF_ROOT';
    throw e;
  }
  const files = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!ent.isFile()) continue;
      const rel = withinRoot(root, full);
      if (!rel) continue; // 路径穿越防御
      const st = fs.statSync(full); // 只用 stat，不 open
      files.push({
        path: rel,
        absPath: full,
        size: st.size,
        mtime: st.mtime.toISOString(),
        ino: String(st.ino),
        format: formatByExt(ent.name, cfg.scanExtensions), // 只按扩展名
        name: ent.name
      });
    }
  }
  walk(root);
  const accepted = files.filter(f => (cfg.scanExtensions || []).includes(path.extname(f.name).toLowerCase()));
  if (onProgress) onProgress({ done: accepted.length, total: accepted.length, current: '' });

  // 一次批量取属性位（本机非 win32 或沙箱里拿不到就空 Map）
  const attrs = await batchAttributes(accepted.map(f => f.absPath));

  const out = accepted.map(f => {
    const a = attrs.has(f.absPath) ? attrs.get(f.absPath) : null;
    const placeholder = f.size === 0 || isPlaceholderByAttrs(a);
    return {
      path: f.path, size: f.size, mtime: f.mtime, ino: f.ino, format: f.format,
      bytesLocal: !placeholder,
      hashState: placeholder ? 'not_local' : 'unverified', // 还未算 hash → unverified，不得显示「内容未变」
      attributes: a,
      _absPath: f.absPath // 内部用，不落账本
    };
  });

  const counts = { verified: 0, stale: 0, unverified: 0, not_local: 0 };
  for (const f of out) counts[f.hashState]++;
  return { files: out, counts, scannedAt: new Date().toISOString(), root };
}

module.exports = { scan, batchAttributes, isPlaceholderByAttrs, formatByExt, FORMATS };
