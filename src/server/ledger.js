'use strict';

// 账本：按书拆 JSON，放 %APPDATA%\MyBookShelf\ledger\，不上 SQLite。
// 契约：contract\schemas\ledger.schema.json、book.schema.json
// 原子写 + _rev 乐观锁 + 意图日志 + tombstone 合并 + _meta.json（deviceId + role）

const fs = require('fs');
const path = require('path');
const { AppError, fail } = require('./errors');
const { uuid, now, atomicWrite, writeJSON } = require('./lib/util');

const SCHEMA_VERSION = 1;
const changeListeners = new WeakMap();

function onChange(cfg, listener) { changeListeners.set(cfg, listener); }
function changed(cfg) { changeListeners.get(cfg)?.(); }

function booksDir(cfg) { return path.join(cfg.paths.LEDGER_DIR, 'books'); }
function metaPath(cfg) { return path.join(cfg.paths.LEDGER_DIR, '_meta.json'); }
function intentsPath(cfg) { return path.join(cfg.paths.LEDGER_DIR, 'intents.ndjson'); }
function bookFile(cfg, id) { return path.join(booksDir(cfg), id + '.json'); }

function ensureLedger(cfg) {
  fs.mkdirSync(booksDir(cfg), { recursive: true });
  const mp = metaPath(cfg);
  if (!fs.existsSync(mp)) {
    writeJSON(mp, {
      schemaVersion: SCHEMA_VERSION,
      deviceId: cfg.deviceId,
      deviceName: require('os').hostname(),
      role: cfg.role,
      lastSnapshotAt: null
    });
  }
}

function readMeta(cfg) {
  try { return JSON.parse(fs.readFileSync(metaPath(cfg), 'utf8')); }
  catch (e) { fail('INTERNAL', { hint: '_meta.json 读失败: ' + e.message }); }
}

function assertWritable(cfg) {
  if (cfg.readOnly) fail('READ_ONLY_MODE', { role: cfg.role, hint: '副机只读，账本写路由全部拒绝' });
}

// 换机认回：路径命中 → 内容 hash → 归一化书名+作者 → 人工。占位书只能靠路径。
// 路径命中只沿用 UUID，内容是否变化由 hashState 四态说。
function findByPath(cfg, relPath) {
  ensureLedger(cfg);
  for (const name of fs.readdirSync(booksDir(cfg))) {
    if (!name.endsWith('.json')) continue;
    let b;
    try { b = JSON.parse(fs.readFileSync(path.join(booksDir(cfg), name), 'utf8')); }
    catch (_) { continue; }
    if (b.path === relPath) return b;
  }
  return null;
}

function findByHash(cfg, hash) {
  if (!hash) return null;
  ensureLedger(cfg);
  for (const name of fs.readdirSync(booksDir(cfg))) {
    if (!name.endsWith('.json')) continue;
    let b;
    try { b = JSON.parse(fs.readFileSync(path.join(booksDir(cfg), name), 'utf8')); }
    catch (_) { continue; }
    if (b.contentHash === hash) return b;
  }
  return null;
}

function get(cfg, id) {
  ensureLedger(cfg);
  const f = bookFile(cfg, id);
  if (!fs.existsSync(f)) fail('TARGET_MISSING', { id });
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { fail('INTERNAL', { hint: `账本 ${id} 解析失败: ${e.message}` }); }
}

function list(cfg) {
  ensureLedger(cfg);
  const out = [];
  for (const name of fs.readdirSync(booksDir(cfg))) {
    if (!name.endsWith('.json')) continue;
    try { out.push(JSON.parse(fs.readFileSync(path.join(booksDir(cfg), name), 'utf8'))); }
    catch (e) { /* 坏文件跳过，不静默当没有：计数在 scan 阶段报 */ }
  }
  return out;
}

// upsert：新建或带 _rev 更新。_rev 不匹配 → REV_CONFLICT
function upsert(cfg, book, expectedRev) {
  assertWritable(cfg);
  ensureLedger(cfg);
  const id = book.id || uuid();
  let prev = null;
  const f = bookFile(cfg, id);
  if (fs.existsSync(f)) {
    prev = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (expectedRev !== undefined && expectedRev !== prev._rev) {
      fail('REV_CONFLICT', { id, expectedRev, actualRev: prev._rev });
    }
  } else if (expectedRev !== undefined && expectedRev !== 0) {
    fail('REV_CONFLICT', { id, expectedRev, actualRev: 0 });
  }
  const t = now();
  const next = Object.assign({}, prev || {}, book, {
    id,
    _rev: (prev ? prev._rev : 0) + 1,
    schemaVersion: SCHEMA_VERSION,
    createdAt: prev ? prev.createdAt : t,
    updatedAt: t
  });
  writeJSON(f, next);
  changed(cfg);
  return next;
}

// 意图日志（append-only）：跨书操作（删除合并）可恢复
function appendIntent(cfg, intent) {
  assertWritable(cfg);
  ensureLedger(cfg);
  const rec = Object.assign({ operationId: uuid(), status: 'started', createdAt: now() }, intent);
  fs.appendFileSync(intentsPath(cfg), JSON.stringify(rec) + '\n', 'utf8');
  return rec;
}

function commitIntent(cfg, operationId) {
  assertWritable(cfg);
  const lines = fs.readFileSync(intentsPath(cfg), 'utf8').split('\n');
  let changed = false;
  const out = lines.map(line => {
    if (!line.trim()) return line;
    const r = JSON.parse(line);
    if (r.operationId === operationId && r.status === 'started') { r.status = 'committed'; changed = true; }
    return JSON.stringify(r);
  });
  if (changed) atomicWrite(intentsPath(cfg), out.join('\n'));
}

function readIntents(cfg) {
  if (!fs.existsSync(intentsPath(cfg))) return [];
  return fs.readFileSync(intentsPath(cfg), 'utf8').split('\n').filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch (_) { return { status: 'unknown', raw: l }; }
  });
}

// 合并 victim 的元数据到 keeper，留 tombstone + mergedInto。
// 物理删除不许顺带丢书架元数据——这是「删了重复本，状态跟着没了」的根因修复。
function mergeAndTombstone(cfg, keeperId, victimId, fields) {
  assertWritable(cfg);
  const keeper = get(cfg, keeperId);
  const victim = get(cfg, victimId);
  const allowed = ['statusId', 'categoryIds', 'tags', 'readerBookId'];
  const patch = {};
  for (const f of allowed) {
    if (!fields.includes(f)) continue;
    if (f === 'categoryIds' || f === 'tags') {
      patch[f] = Array.from(new Set([...(keeper[f] || []), ...(victim[f] || [])]));
    } else if (keeper[f] == null && victim[f] != null) {
      patch[f] = victim[f];
    }
  }
  const op = appendIntent(cfg, { kind: 'merge', targets: [keeperId, victimId] });
  // patch 必须带 id，否则 upsert 会当成新书生成新 UUID → REV_CONFLICT
  patch.id = keeperId;
  const nextKeeper = upsert(cfg, patch, keeper._rev);
  upsert(cfg, { id: victimId, tombstone: true, mergedInto: keeperId }, victim._rev);
  commitIntent(cfg, op.operationId);
  return nextKeeper;
}

// 快照推到 OneDrive（主机单向）：对账镜像，不是只追加，避免副机看到幽灵书
function exportSnapshot(cfg) {
  assertWritable(cfg);
  const dir = cfg.snapshotDir;
  const snapBooks = path.join(dir, 'books');
  fs.mkdirSync(snapBooks, { recursive: true });
  const entries = list(cfg);
  const keep = new Set(entries.map(b => b.id + '.json'));
  for (const name of fs.readdirSync(snapBooks)) {
    if (name.endsWith('.json') && !keep.has(name)) fs.unlinkSync(path.join(snapBooks, name));
  }
  for (const b of entries) writeJSON(path.join(snapBooks, b.id + '.json'), b);
  const meta = Object.assign({}, readMeta(cfg), {
    deviceId: cfg.deviceId, role: cfg.role, lastSnapshotAt: now()
  });
  writeJSON(path.join(dir, '_meta.json'), meta);
  return { books: entries.length, dir, lastSyncAt: meta.lastSnapshotAt };
}

// 副机从快照读账本（只读，不落盘到本机账本）
function importSnapshot(cfg) {
  const dir = cfg.snapshotDir;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, '_meta.json'), 'utf8'));
    if (meta.schemaVersion !== SCHEMA_VERSION || meta.role !== 'primary') return { loaded: false, books: [] };
    const bd = path.join(dir, 'books');
    const books = fs.readdirSync(bd).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(path.join(bd, name), 'utf8')));
    return { loaded: true, books, meta };
  } catch (_) {
    // 同步中缺文件、坏 JSON 或不可读，不能把半份快照报成已加载。
    return { loaded: false, books: [] };
  }
}

module.exports = {
  onChange, SCHEMA_VERSION, ensureLedger, readMeta, assertWritable,
  findByPath, findByHash, get, list, upsert,
  appendIntent, commitIntent, readIntents, mergeAndTombstone,
  exportSnapshot, importSnapshot, booksDir, bookFile
};
