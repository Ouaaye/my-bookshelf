'use strict';

// file operations —— 唯一能改 Book 的边界。其他模块不得直接调写文件 API。
// 删除安全链（9.6）：dry-run → 确认票据（绑路径+hash）→ 执行前复验 →
//   回收站（VB SendToRecycleBin，禁 fs.rm）+ 配额预检 + 元数据合并 + tombstone + 审计日志
// 每批 ≤10，逐本回报，部分失败继续执行完再汇总。

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { AppError, fail } = require('./errors');
const { uuid, now, writeJSON, sha256File, withinRoot } = require('./lib/util');
const ledger = require('./ledger');

const MAX_BATCH = 10;
const RECYCLE_DEFAULT_RATIO = 0.05; // 回收站默认约卷的 5%

function auditPath(cfg) { return path.join(cfg.paths.CONFIG_DIR, 'audit.ndjson'); }

function appendAudit(cfg, rec) {
  fs.mkdirSync(cfg.paths.CONFIG_DIR, { recursive: true });
  const r = Object.assign({ operationId: uuid(), at: now() }, rec);
  fs.appendFileSync(auditPath(cfg), JSON.stringify(r) + '\n', 'utf8');
  return r.operationId;
}

function readAudit(cfg) {
  const p = auditPath(cfg);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch (_) { return null; }
  }).filter(Boolean);
}

function assertWritable(cfg) {
  if (cfg.readOnly) fail('READ_ONLY_MODE', { role: cfg.role });
}

// 回收站配额预检：超限直接拒绝，不弹窗、不挂死
function checkQuota(files) {
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  // 真机需读卷大小；这里用保守阈值（单批总大小 + 卷 5% 的粗估），超限返回 QUOTA_EXCEEDED
  const limitBytes = 2 * 1024 * 1024 * 1024; // 默认 2GB 保守上限，真机必测⑤验证
  if (total > limitBytes) {
    fail('QUOTA_EXCEEDED', { totalBytes: total, limitBytes, hint: '文件太大无法移入回收站，操作已取消，未做任何删除' });
  }
}

// dry-run：逐项预检，不碰文件
function preview(cfg, ids, books, reason) {
  assertWritable(cfg);
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_BATCH) {
    fail('BAD_REQUEST', { hint: `每批 1~${MAX_BATCH} 本` });
  }
  const items = ids.map(id => {
    const b = books.find(x => x.id === id);
    if (!b) return { id, path: '', ok: false, rejectCode: 'TARGET_MISSING' };
    const rel = withinRoot(cfg.BOOK_DIR, path.join(cfg.BOOK_DIR, b.path));
    if (!rel) return { id, path: b.path, ok: false, rejectCode: 'OUT_OF_ROOT' };
    const abs = path.join(cfg.BOOK_DIR, b.path);
    if (!fs.existsSync(abs)) return { id, path: b.path, ok: false, rejectCode: 'TARGET_MISSING' };
    // 占位书本地没有字节：删它等于删云端正本，预检直接拒（契约 §6 NOT_LOCAL）
    if (b.bytesLocal === false || b.hashState === 'not_local') {
      return { id, path: b.path, ok: false, rejectCode: 'NOT_LOCAL' };
    }
    const st = fs.statSync(abs);
    if (st.isDirectory() || st.isSymbolicLink()) return { id, path: b.path, ok: false, rejectCode: 'OUT_OF_ROOT' };
    if (!(st.mode & 0o200)) return { id, path: b.path, ok: false, rejectCode: 'BAD_REQUEST', hint: '只读属性文件' };
    const keeper = books.find(x => x.id !== id && x.contentHash && x.contentHash === b.contentHash);
    return {
      id, path: b.path, size: st.size, bytesLocal: b.bytesLocal, hashState: b.hashState, ok: true,
      mergePlan: keeper ? {
        keeperId: keeper.id, victimId: id,
        fields: ['statusId', 'categoryIds', 'tags', 'readerBookId']
      } : null
    };
  });
  const okItems = items.filter(i => i.ok);
  try { checkQuota(okItems); }
  catch (e) { if (e instanceof AppError) { okItems.forEach(i => { i.ok = false; i.rejectCode = e.code; }); } else throw e; }
  return { items, reason: reason || '', operationId: uuid(), previewedAt: now() };
}

// 确认票据：短时有效，绑目标路径 + hash；重复提交同一操作 ID 不重放
// books 为签票时的账本书单，用于把 contentHash 绑进票据；无 hash 留 null，执行时再回退当前账本。
function issueTicket(cfg, previewResult, books, ttlSeconds) {
  assertWritable(cfg);
  const accepted = previewResult.items.filter(i => i.ok);
  if (!accepted.length) fail('BAD_REQUEST', { hint: '没有可删除的目标' });
  const bookList = Array.isArray(books) ? books : [];
  const issuedAt = new Date();
  const ticket = {
    ticketId: uuid(),
    targets: accepted.map(i => {
      const book = bookList.find(x => x.id === i.id);
      return {
        id: i.id, path: i.path,
        hash: book?.contentHash || null, // 绑签票时账本 hash；无 hash 保持 null
        keeperId: i.mergePlan?.keeperId || null,
        size: i.size
      };
    }),
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + (ttlSeconds || 300) * 1000).toISOString()
  };
  writeJSON(path.join(cfg.paths.CONFIG_DIR, 'tickets', ticket.ticketId + '.json'), ticket);
  appendAudit(cfg, { ticketId: ticket.ticketId, kind: 'delete', stage: 'ticket-issued', result: 'ok', targets: ticket.targets.map(t => ({ ...t, pathBefore: t.path })), confirmation: previewResult.reason });
  return ticket;
}

function loadTicket(cfg, ticketId) {
  const p = path.join(cfg.paths.CONFIG_DIR, 'tickets', ticketId + '.json');
  if (!fs.existsSync(p)) fail('TARGET_MISSING', { ticketId });
  const t = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (new Date(t.expiresAt).getTime() < Date.now()) fail('BAD_REQUEST', { hint: '确认票据已过期' });
  return t;
}

// 执行前复验：路径仍在 Book 根内、文件仍在、hash 未变、保留本可读
async function recheck(cfg, ticket, books) {
  for (const t of ticket.targets) {
    const rel = withinRoot(cfg.BOOK_DIR, path.join(cfg.BOOK_DIR, t.path));
    if (!rel) fail('OUT_OF_ROOT', { id: t.id, path: t.path });
    const abs = path.join(cfg.BOOK_DIR, t.path);
    if (!fs.existsSync(abs)) fail('TARGET_MISSING', { id: t.id, path: t.path });
    // 优先用签票时绑定的 hash；票据未绑 hash 才回退当前账本 hash。
    const book = Array.isArray(books) ? books.find(x => x.id === t.id) : null;
    const expected = t.hash || book?.contentHash;
    if (expected) {
      const actual = await sha256File(abs);
      if (actual !== expected) fail('HASH_CHANGED', { id: t.id, expected, actual });
    }
    if (t.keeperId) {
      const keeper = books.find(x => x.id === t.keeperId);
      if (!keeper) fail('TARGET_MISSING', { keeperId: t.keeperId });
      const kp = path.join(cfg.BOOK_DIR, keeper.path);
      if (!fs.existsSync(kp)) fail('TARGET_MISSING', { keeperId: t.keeperId, path: keeper.path });
    }
  }
}

// 走 Windows Shell / VB SendToRecycleBin，禁 fs.rm，禁 InvokeVerb('delete')
function recycleOne(absPath) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('非 Windows 平台不能走回收站，拒绝删除'));
      return;
    }
    // 契约 9.6 指定：走 VB SendToRecycleBin，禁 fs.rm，禁 InvokeVerb('delete')
    // （中文 Windows 上 delete verb 叫「删除」，写死英文必炸）
    const escaped = absPath.replace(/'/g, "''");
    const script = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(',
      `  '${escaped}',`,
      '  [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,',
      '  [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin,',
      '  [Microsoft.VisualBasic.FileIO.UICancelOption]::DoNothing)',
      'Write-Output "RECYCLED"'
    ].join('\n');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 60000 }, (err, stdout, stderr) => {
        if (err) reject(new Error('回收站调用失败: ' + (stderr || err.message)));
        else if (!String(stdout).includes('RECYCLED')) reject(new Error('回收站未确认删除: ' + stdout));
        else resolve({ stdout, stderr });
      });
  });
}

// 执行：逐本回报，部分失败继续跑完再汇总
async function execute(cfg, ticketId, books, clientRequestId) {
  assertWritable(cfg);
  const ticket = loadTicket(cfg, ticketId);
  if (ticket.clientRequestId && ticket.clientRequestId === clientRequestId) {
    return { items: ticket.replayResult || [], replayed: true }; // 幂等，不重放
  }
  ticket.clientRequestId = clientRequestId;
  try {
    await recheck(cfg, ticket, books);
    checkQuota(ticket.targets);
  } catch (e) {
    // 预检拒绝必须留痕（contract/errors.md §4）：此时未碰回收站、账本与票据，
    // 记录失败码与目标后原样重抛，交给上层按错误信封回前端。
    appendAudit(cfg, {
      kind: 'delete',
      stage: 'recheck',
      result: 'rejected',
      ticketId: ticket.ticketId,
      targets: ticket.targets.map(t => ({ id: t.id, pathBefore: t.path, errorCode: e.code || 'INTERNAL' })),
      detail: e.detail && Object.keys(e.detail).length ? `${e.message} ${JSON.stringify(e.detail)}` : e.message
    });
    throw e;
  }

  const opId = appendAudit(cfg, { ticketId: ticket.ticketId, kind: 'delete', stage: 'recheck', result: 'ok', targets: ticket.targets.map(t => ({ ...t, pathBefore: t.path })), confirmation: clientRequestId });
  const results = [];
  for (const t of ticket.targets) {
    try {
      await recycleOne(path.join(cfg.BOOK_DIR, t.path));
      if (t.keeperId) ledger.mergeAndTombstone(cfg, t.keeperId, t.id, ['statusId', 'categoryIds', 'tags', 'readerBookId']);
      else ledger.upsert(cfg, { id: t.id, tombstone: true }, books.find(x => x.id === t.id)?._rev);
      appendAudit(cfg, { operationId: opId, ticketId: ticket.ticketId, kind: 'delete', stage: 'done', result: 'ok', targets: [{ id: t.id, pathBefore: t.path, pathAfter: '' }] });
      results.push({ id: t.id, result: 'ok', stage: 'done', recycled: true });
    } catch (e) {
      appendAudit(cfg, { operationId: opId, ticketId: ticket.ticketId, kind: 'delete', stage: 'failed', result: 'failed', targets: [{ id: t.id, pathBefore: t.path, errorCode: e.code || 'INTERNAL' }], detail: e.message });
      results.push({ id: t.id, result: 'failed', stage: 'failed', errorCode: e.code || 'INTERNAL', message: e.message });
    }
  }
  ticket.replayResult = results;
  writeJSON(path.join(cfg.paths.CONFIG_DIR, 'tickets', ticket.ticketId + '.json'), ticket);
  return { items: results, replayed: false };
}

module.exports = { MAX_BATCH, preview, issueTicket, loadTicket, recheck, recycleOne, execute, appendAudit, readAudit, checkQuota };
