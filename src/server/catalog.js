'use strict';

// 扫描结果 → 账本主档（阶段① 只写「文件层」字段，绝不碰人的字段）
// 契约：contract\api.md §1 GET /api/books、contract\schemas\book.schema.json
//
// 三条硬约束（照 AGENTS.md §3 + 红线）：
//   1. 只新建缺失条目；已有条目只更新 size/mtime/ino/format/bytesLocal/hashState。
//   2. title / author / statusId / categoryIds / tags 一律不覆盖（titleSource: manual 更不许动）。
//   3. 文件夹线索只进 suggestedCategories（source: folder），**永不自动落 categoryIds**。

const path = require('path');
const crypto = require('crypto');
const ledger = require('./ledger');
const { parseFilename } = require('./duplicate');
const { now } = require('./lib/util');

const FILE_FIELDS = ['size', 'mtime', 'ino', 'format'];

function folderHint(relPath) {
  const seg = String(relPath).split(/[\\/]/).filter(Boolean);
  if (seg.length < 2) return null; // 直接躺在根目录的书没有文件夹线索
  return seg[0];
}

// 分类来源（contract\vocabulary.md）：folder = 文件夹线索 / 状态导入建议，manual = 人改的。
// 建议来源只用于「新加的分类怎么标」；已存在的来源一律保留，manual 不会被自动流程改写。
function folderSourceCategoryIds(book) {
  const ids = new Set();
  const hint = folderHint(book && book.path);
  if (hint) ids.add(hint);
  for (const s of (book && book.suggestedCategories) || []) {
    if (s && s.source === 'folder' && s.categoryId) ids.add(s.categoryId);
  }
  return ids;
}

/**
 * 计算新的 categoryProvenance：保留仍存在的旧分类来源，给新分类标 folder/manual，
 * 已移除的分类不再出现（等于清掉）。只在用户 PATCH categoryIds 时调用。
 */
function nextCategoryProvenance(prev, nextCategoryIds, book, at) {
  const prevIds = new Set((prev && prev.categoryIds) || []);
  const prevProv = (prev && prev.categoryProvenance) || {};
  const folderIds = folderSourceCategoryIds(book);
  const out = {};
  for (const id of nextCategoryIds || []) {
    const kept = prevIds.has(id) && prevProv[id];
    out[id] = kept
      ? { source: kept.source, at: kept.at }
      : { source: folderIds.has(id) ? 'folder' : 'manual', at };
  }
  return out;
}

// ---- 状态导入建议（R032） ----
// suggestedStatus 唯一来源是阅读器 JSON 的 readingStatus（D20：.ts 缓存文件名已作废，禁止解析）。
// 只产出建议，不写账本；确认权在用户。
const READING_STATUS_ALIASES = {
  '阅读完': 'read', '读完': 'read', '已读完': 'read',
  '阅读中': 'reading', '在读': 'reading',
  '想阅读': 'want', '想读': 'want',
  '值得重读': 'reread', '重读': 'reread'
};

// readingStatus 是阅读器的文案，账本存的是 statusId；先按状态表的 name 精确匹配（尊重用户改名），
// 再退到默认四档别名。都对不上就留空，不编造。
function statusForReadingStatus(statusDefs, readingStatus) {
  if (typeof readingStatus !== 'string' || !readingStatus.trim()) return null;
  const text = readingStatus.trim();
  const defs = Array.isArray(statusDefs) ? statusDefs : [];
  const exact = defs.find(s => s && s.name === text);
  if (exact) return exact.id;
  const canonical = READING_STATUS_ALIASES[text];
  if (canonical && defs.some(s => s && s.id === canonical)) return canonical;
  return null;
}

/**
 * 生成状态导入建议（job 结果，不写账本）。
 * - suggestedStatus：阅读器 readingStatus → statusId；只对已关联（confirmed/suggested）的书出建议。
 * - suggestedCategories：文件夹线索（folderHint），与 categoryProvenance 的 folder 来源一致。
 */
function buildStatusSuggestions(cfg, books, readerBooks) {
  const readerById = new Map((readerBooks || []).map(rb => [rb.bookId, rb]));
  const items = [];
  for (const b of books || []) {
    if (!b || b.tombstone) continue;
    let suggestedStatus = null;
    let readerBookId = null;
    if (b.readerBookId && (b.linkState === 'confirmed' || b.linkState === 'suggested')) {
      const rb = readerById.get(b.readerBookId);
      if (rb) {
        readerBookId = b.readerBookId;
        suggestedStatus = statusForReadingStatus(cfg.statuses, rb.readingStatus);
      }
    }
    const hint = folderHint(b.path);
    const suggestedCategories = hint ? [{ categoryId: hint, source: 'folder' }] : [];
    if (!suggestedStatus && !suggestedCategories.length) continue;
    items.push({
      bookId: b.id,
      path: b.path,
      title: b.title || null,
      author: b.author || null,
      readerBookId,
      suggestedStatus,
      suggestedStatusSource: suggestedStatus ? 'reader-readingStatus' : null,
      suggestedCategories
    });
  }
  return {
    items,
    total: items.length,
    withStatus: items.filter(i => i.suggestedStatus).length,
    withCategories: items.filter(i => i.suggestedCategories.length).length,
    readerAvailable: !!readerBooks
  };
}

// 阅读器候选索引：只按「书名 + 作者」给建议，镜像 hash 命中才算 confirmed
function buildReaderIndex(readerBooks) {
  const byKey = new Map();
  const all = readerBooks || [];
  for (const rb of all) {
    const key = (rb.title || '') + '\u0000' + (rb.author || '');
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(rb);
  }
  return { byKey, all };
}

function linkReader(entry, readerIndex, contentHash) {
  if (!readerIndex || !readerIndex.byKey) return;
  if (entry.linkState === 'confirmed' || entry.linkState === 'conflict') return; // 人工/既成事实不动
  // 人工明确解绑是一条持久决定：重新扫描、算 hash 都不得把同一候选自动连回去。
  // 要恢复关联只能再走 POST /api/books/:id/link（用户显式操作）。
  if (entry.linkEvidence && entry.linkEvidence.kind === 'user-confirmed'
    && entry.linkEvidence.action === 'unlink') return;
  const key = (entry.title || '') + '\u0000' + (entry.author || '');
  const hits = readerIndex.byKey.get(key) || [];
  const at = now();
  if (contentHash) {
    const exact = readerIndex.all.find(rb => rb.mirror && rb.mirror.available && rb.mirror.sha256 === contentHash);
    if (exact) {
      entry.readerBookId = exact.bookId;
      entry.linkState = 'confirmed';
      entry.linkEvidence = { kind: 'mirror-hash', detail: 'database/files/' + exact.bookId, at };
      return;
    }
  }
  if (hits.length === 1) {
    entry.readerBookId = hits[0].bookId;
    entry.linkState = 'suggested';
    entry.linkEvidence = { kind: 'title-author', detail: '书名 + 作者候选（未确认）', at };
  } else if (hits.length > 1) {
    entry.readerBookId = null;
    entry.linkState = 'ambiguous';
    entry.linkEvidence = { kind: 'title-author', detail: `${hits.length} 个同名同作者候选，待选`, at };
  } else {
    entry.linkState = entry.linkState || 'unmatched';
    entry.linkEvidence = entry.linkEvidence || { kind: 'none', detail: '', at };
  }
}

// ---- 一条阅读器记录只能被一条书架条目持有 ----
// 为什么必须唯一：阅读进度、章节、笔记只有一份。两本重复本同时 confirmed 会让
// 进度双写、删书合并时不知道该听谁的、深链也不知道跳哪一本。
// 判定顺序（越靠前越优先当赢家）：
//   1. 本地有字节 > 仅在线占位（占位书连打开都做不到，别占着）
//   2. 内容已校验 > 其它三态（hash 已确认，证据最硬）
//   3. 路径短（更可能是正本，重复本常带 (1)/(z-lib.org) 尾巴）
//   4. 建档早（先入库的是原始条目）
//   5. id 兜底，保证结果稳定可复现
function claimRank(b) {
  return [
    b.linkEvidence && b.linkEvidence.kind === 'user-confirmed' && b.linkEvidence.action === 'link' ? 0 : 1,
    b.bytesLocal ? 0 : 1,
    b.hashState === 'verified' ? 0 : 1,
    (b.path || '').length,
    b.createdAt || '',
    b.id || ''
  ];
}

function compareClaim(a, b) {
  const A = claimRank(a), B = claimRank(b);
  for (let i = 0; i < A.length; i++) {
    if (A[i] < B[i]) return -1;
    if (A[i] > B[i]) return 1;
  }
  return 0;
}

// 每轮扫描/hash 之后跑一次：赢家 confirmed，其余降 conflict（保留 readerBookId 好让人看见冲突）。
// 赢家被删掉后，剩下那一条自动恢复 confirmed（不会永久卡在冲突）。
function enforceReaderSingleClaim(cfg) {
  // 只处理真正的占用（confirmed/conflict）。suggested/ambiguous 只是候选，
  // 不能因为排序靠前就被单占对账升级成 confirmed——确认权在用户。
  const all = ledger.list(cfg);
  const entries = all.filter(b => !b.tombstone && b.readerBookId
    && (b.linkState === 'confirmed' || b.linkState === 'conflict'));
  // 自动恢复只针对「赢家被删（tombstone）」：人工解绑占用者不等于把冲突本判给谁，
  // 剩下那条要继续等用户明确改认，不能被单占对账顺手提成 confirmed。
  const deletedClaims = new Set(all.filter(b => b.tombstone && b.readerBookId).map(b => b.readerBookId));
  const groups = new Map();
  for (const b of entries) {
    if (!groups.has(b.readerBookId)) groups.set(b.readerBookId, []);
    groups.get(b.readerBookId).push(b);
  }
  const at = now();
  let kept = 0, demoted = 0, restored = 0;
  for (const [, list] of groups) {
    if (list.length === 1) {
      const only = list[0];
      if (only.linkState === 'conflict' && deletedClaims.has(only.readerBookId)) {
        ledger.upsert(cfg, {
          id: only.id,
          linkState: 'confirmed',
          linkEvidence: { kind: 'single-claim', detail: '唯一持有该阅读器记录', at }
        }, only._rev);
        restored++;
      }
      continue;
    }
    const sorted = list.slice().sort(compareClaim);
    const winner = sorted[0];
    for (const b of sorted) {
      const isWinner = b.id === winner.id;
      const want = isWinner ? 'confirmed' : 'conflict';
      if (b.linkState === want) {
        if (isWinner) continue;
        if (b.linkEvidence && b.linkEvidence.conflictWith === winner.id) continue;
      }
      const evidence = isWinner
        ? { kind: 'single-claim', detail: '唯一持有该阅读器记录（其余重复本已降为冲突）', at }
        : { kind: 'multi-claim', detail: `同一阅读器记录已被「${winner.path}」占用`, conflictWith: winner.id, at };
      ledger.upsert(cfg, { id: b.id, linkState: want, linkEvidence: evidence }, b._rev);
      if (isWinner) kept++; else demoted++;
    }
  }
  return { kept, demoted, restored };
}

// 同路径已有 entry 的 hashState 怎么变：
//   占位 → not_local（清 hash）；本地有字节且 size/mtime 未变 → 保留原状态；
//   变了 → 有旧 hash 标 stale（待重算），没旧 hash 标 unverified（未校验，不得说「未变」）
function nextHashState(prev, f) {
  if (!f.bytesLocal) return { hashState: 'not_local', contentHash: null };
  // 阶段② 刚算完的 hash 由 job 直接带过来，信它（算完已做过 stat 复验）
  if (f.contentHash && f.hashState) return { hashState: f.hashState, contentHash: f.contentHash };
  const unchanged = prev.size === f.size && prev.mtime === f.mtime;
  if (prev.contentHash && unchanged && prev.hashState === 'verified') {
    return { hashState: 'verified', contentHash: prev.contentHash };
  }
  if (prev.contentHash) return { hashState: 'stale', contentHash: prev.contentHash };
  return { hashState: 'unverified', contentHash: null };
}

/**
 * @param {object} cfg
 * @param {Array}  files        scanner.scan() 的 files
 * @param {Array}  readerBooks  readerVault.listBooks() 结果（可为 null）
 * @returns {{created:number, updated:number, unchanged:number, total:number}}
 */
function reconcile(cfg, files, readerBooks) {
  const entries = ledger.list(cfg).filter(b => !b.tombstone);
  const byPath = new Map(entries.map(b => [b.path, b]));
  const readerIndex = buildReaderIndex(readerBooks);

  let created = 0, updated = 0, unchanged = 0;

  for (const f of files) {
    const prev = byPath.get(f.path);
    if (!prev) {
      const parsed = parseFilename(path.basename(f.path));
      const entry = {
        path: f.path,
        size: f.size,
        mtime: f.mtime,
        ino: f.ino,
        format: f.format,
        contentHash: null,
        hashState: f.bytesLocal ? 'unverified' : 'not_local',
        bytesLocal: !!f.bytesLocal,
        title: parsed.title,
        author: parsed.author,
        titleSource: parsed.titleSource,
        statusId: null,
        categoryIds: [],
        categoryProvenance: {},
        tags: [],
        suggestedCategories: [],
        readerBookId: null,
        linkState: 'unmatched',
        linkEvidence: { kind: 'none', detail: '', at: now() },
        openWith: 'reader'
      };
      const hint = folderHint(f.path);
      if (hint) entry.suggestedCategories.push({ categoryId: hint, source: 'folder' });
      linkReader(entry, readerIndex, null);
      ledger.upsert(cfg, entry);
      created++;
      continue;
    }

    const patch = { id: prev.id };
    let dirty = false;
    for (const k of FILE_FIELDS) {
      if (prev[k] !== f[k]) { patch[k] = f[k]; dirty = true; }
    }
    if (prev.bytesLocal !== !!f.bytesLocal) { patch.bytesLocal = !!f.bytesLocal; dirty = true; }
    const hs = nextHashState(prev, f);
    if (hs.hashState !== prev.hashState || hs.contentHash !== prev.contentHash) {
      patch.hashState = hs.hashState;
      patch.contentHash = hs.contentHash;
      dirty = true;
    }
    if (prev.titleSource === 'filename') {
      const reparsed = parseFilename(path.basename(f.path));
      if (reparsed.title !== prev.title) {
        patch.title = reparsed.title;
        dirty = true;
      }
      if (reparsed.author !== prev.author) {
        patch.author = reparsed.author;
        dirty = true;
      }
    }

    // 关联只往上走：unmatched/ambiguous → suggested，suggested → confirmed（镜像 hash 命中才升）
    if (prev.linkState !== 'confirmed' && prev.linkState !== 'conflict') {
      const probe = Object.assign({}, prev);
      linkReader(probe, readerIndex, patch.contentHash || prev.contentHash);
      if (probe.linkState !== prev.linkState || probe.readerBookId !== prev.readerBookId) {
        patch.linkState = probe.linkState;
        patch.readerBookId = probe.readerBookId;
        patch.linkEvidence = probe.linkEvidence;
        dirty = true;
      }
    }

    if (dirty) { ledger.upsert(cfg, patch, prev._rev); updated++; }
    else unchanged++;
  }

  // 阅读器进度挂到已关联的书上（只读拉取，不写金库）
  if (readerBooks && readerBooks.length) {
    const byReaderId = new Map(readerBooks.map(rb => [rb.bookId, rb]));
    for (const b of ledger.list(cfg)) {
      if (!b.readerBookId || b.tombstone) continue;
      const rb = byReaderId.get(b.readerBookId);
      if (!rb || !rb.progress) continue;
      if (b.progress === rb.progress.percent) continue;
      ledger.upsert(cfg, { id: b.id, progress: rb.progress.percent, lastReadAt: b.lastReadAt || null }, b._rev);
      updated++;
    }
  }

  // 进度挂完再过一遍「一条阅读记录只归一本」，冲突与恢复都在这里收敛
  const claim = enforceReaderSingleClaim(cfg);
  return { created, updated, unchanged, total: files.length, claim };
}

// 服务重启后从账本把「四态计数 + 文件视图」重建回内存，前端顶栏不再空
function snapshotFromLedger(cfg) {
  const entries = ledger.list(cfg).filter(b => !b.tombstone && b.path);
  const counts = { verified: 0, stale: 0, unverified: 0, not_local: 0 };
  const files = entries.map(b => {
    const hashState = counts[b.hashState] === undefined ? 'unverified' : b.hashState;
    counts[hashState]++;
    return {
      path: b.path,
      size: b.size,
      mtime: b.mtime,
      ino: b.ino,
      format: b.format,
      bytesLocal: !!b.bytesLocal,
      hashState
    };
  });
  const scannedAt = entries.reduce((max, b) => (!max || (b.updatedAt && b.updatedAt > max) ? (b.updatedAt || max) : max), null);
  return { files, counts, scannedAt };
}

// 副机只合并内存视图：本地属性决定字节状态，主机快照决定 UUID 与人工字段。
function mergeSnapshot(files, entries) {
  const byPath = new Map(entries.map(b => [b.path, b]));
  const byId = new Map(entries.map(b => [b.id, b]));
  const result = new Map(entries.filter(b => !b.tombstone).map(b => [b.id, b]));
  for (const f of files) {
    const prev = byId.get(f.id) || byPath.get(f.path);
    if (prev?.tombstone) continue;
    const parsed = parseFilename(path.basename(f.path));
    const at = now();
    const key = crypto.createHash('sha256').update(f.path).digest('hex');
    const fileId = `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
    const base = prev || {
      id: fileId, title: parsed.title, author: parsed.author,
      titleSource: 'filename', statusId: null, categoryIds: [], tags: [],
      linkState: 'unmatched', readerBookId: null, _rev: 1, schemaVersion: ledger.SCHEMA_VERSION,
      createdAt: at, updatedAt: at, contentHash: null, openWith: 'reader',
      linkEvidence: { kind: 'none', detail: '', at }
    };
    const merged = Object.assign({}, base, {
      path: f.path, size: f.size, mtime: f.mtime, ino: f.ino, format: f.format,
      bytesLocal: f.bytesLocal
    }, nextHashState(base, f));
    result.set(base.id, merged);
  }
  return Array.from(result.values());
}

module.exports = {
  mergeSnapshot, reconcile, snapshotFromLedger, buildReaderIndex, linkReader, nextHashState, folderHint, enforceReaderSingleClaim, compareClaim,
  buildStatusSuggestions, statusForReadingStatus, folderSourceCategoryIds, nextCategoryProvenance
};
