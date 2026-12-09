'use strict';

// HTTP 层：参数校验、鉴权与来源检查、路径边界、错误映射、job 查询。不承载业务逻辑。
// 契约：contract\api.md（22 条路由）

const http = require('http');
const fs = require('fs');
const path = require('path');
const cfgLib = require('./config');
const { fail, ok, wrap } = require('./errors');
const { json, readBody, checkWriteGuards, idempotent, serveStatic } = require('./httpSupport');
const { BOOK_OPEN_WITH, parseProgressBound, parseHashStateFilter, assertBookPatchFields, parseGatekeepSize } = require('./bookRequest');
const { now, uuid, sha256File } = require('./lib/util');
const ledger = require('./ledger');
const catalog = require('./catalog');
const scanner = require('./scanner');
const fingerprint = require('./fingerprint');
const duplicate = require('./duplicate');
const readerVault = require('./readerVault');
const partnerVault = require('./partnerVault');
const fileOps = require('./fileOps');
const statuses = require('./statuses');
const { JobManager } = require('./jobManager');
const { scheduler } = require('./modelScheduler');

let cfg = cfgLib.loadConfig();
let TOKEN = null;
let jobs = null;
let snapshot = { files: [], counts: { verified: 0, stale: 0, unverified: 0, not_local: 0 }, scannedAt: null };
let dupGroups = null;
let scanTimer = null;
let lastJobId = null; // GET /api/scans/current 的「当前 jobId」
let statusImportJobId = null; // 首次扫描后自动排队的 status-import job
let statusSuggestions = null; // status-import 结果（只在内存，不进账本）
let firstScanHandled = false; // 本次绑定是否已经排过 status-import（重启/改 BOOK_DIR 后重置）
// GET /api/books 支持的排序字段（contract\api.md §1）；前缀 - 表示倒序
const BOOK_SORT_FIELDS = ['title', 'author', 'mtime', 'createdAt', 'progress'];

let snapshotState = { loaded: false, lastSyncAt: null };
let secondaryEntries = [];
let snapshotPushTimer = null;

function scheduleSnapshotPush() {
  clearTimeout(snapshotPushTimer);
  if (cfg.readOnly || !jobs) return;
  snapshotPushTimer = setTimeout(() => {
    if (cfg.readOnly) return;
    // 定时器里的异常没人接：写盘失败只降级记日志，绝不让后端进程退出
    try {
      const job = jobs.create('snapshot-push', { trigger: 'ledger-change' });
      jobs.run(job, () => {
        ledger.assertWritable(cfg);
        const result = ledger.exportSnapshot(cfg);
        snapshotState = { loaded: true, lastSyncAt: result.lastSyncAt };
        return result;
      });
    } catch (e) {
      console.error('snapshot-push 排队失败（已降级，服务继续）：', e && e.message);
    }
  }, 2000);
  snapshotPushTimer.unref();
}

async function refreshSecondary() {
  const imported = ledger.importSnapshot(cfg);
  snapshotState = { loaded: imported.loaded, lastSyncAt: imported.meta?.lastSnapshotAt || null };
  secondaryEntries = imported.books;
  try {
    const result = await scanner.scan(cfg);
    snapshot = { files: result.files, counts: result.counts, scannedAt: result.scannedAt };
  } catch (_) {
    snapshot = { files: [], counts: {}, scannedAt: null };
  }
}

function dirSize(dir) {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const st = fs.statSync(path.join(dir, name));
      total += st.isDirectory() ? dirSize(path.join(dir, name)) : st.size;
    }
  } catch (_) { /* 目录还没建就按 0 报 */ }
  return total;
}

// ---- 业务组装：账本书目 = 账本字段 + 扫描 hash 状态 ----
// tombstone 不进书单（删掉的书不能当幽灵留在架上）
function currentBooks() {
  if (cfg.readOnly) return catalog.mergeSnapshot(snapshot.files, secondaryEntries);
  const entries = ledger.list(cfg).filter(b => !b.tombstone);
  const byPath = snapshot.files.length ? new Map(snapshot.files.map(f => [f.path, f])) : null;
  const suggestionById = statusSuggestions && Array.isArray(statusSuggestions.items)
    ? new Map(statusSuggestions.items.map(it => [it.bookId, it]))
    : null;
  return entries.map(b => {
    const f = byPath ? byPath.get(b.path) : null;
    const sg = suggestionById ? suggestionById.get(b.id) : null;
    // 状态导入建议只在这里合并展示，绝不写账本：用户确认才走 PATCH
    const merged = Object.assign({}, b, {
      suggestedStatus: sg ? sg.suggestedStatus : null,
      suggestedCategories: sg ? sg.suggestedCategories : (b.suggestedCategories || [])
    });
    if (!f) return merged;
    return Object.assign(merged, { hashState: b.hashState || f.hashState, bytesLocal: f.bytesLocal });
  }).filter(b => b.format !== 'unknown');
}

// 阅读器金库读不到不许把整轮扫描带崩：书照样扫，关联先空着。
// 镜像 hash 由这里补算（只读），否则 confirmed 永远升不上去（readerVault 自己不碰 hash）。
const mirrorHashCache = new Map(); // path -> { size, mtime, sha256 }
async function safeReaderBooks() {
  let books;
  try {
    const st = readerVault.validate(cfg.readerDataDirectory);
    if (!st.available) return null;
    books = readerVault.listBooks(cfg.readerDataDirectory);
  } catch (_) { return null; }
  for (const rb of books) {
    const mp = rb.mirror && rb.mirror.available ? rb.mirror.path : null;
    if (!mp || !rb.mirror.sha256) {
      if (!mp) continue;
      try {
        const st = fs.statSync(mp);
        const key = st.size + '|' + st.mtimeMs;
        const hit = mirrorHashCache.get(mp);
        if (hit && hit.key === key) { rb.mirror.sha256 = hit.sha256; continue; }
        const sha = await sha256File(mp);
        mirrorHashCache.set(mp, { key, sha256: sha });
        rb.mirror.sha256 = sha;
      } catch (_) { /* 镜像读不到就留 null，只出候选 */ }
    }
  }
  return books;
}

async function doMetadataScan(job, isCanceled) {
  const result = await scanner.scan(cfg, (p) => {
    if (isCanceled && isCanceled()) throw new Error('canceled');
    jobs.progress(job, p.done, p.total, p.current);
  });
  snapshot = { files: result.files, counts: result.counts, scannedAt: result.scannedAt };
  // 扫描结果落账本主档（只写文件层字段），否则前端拿不到书
  const rec = catalog.reconcile(cfg, result.files, await safeReaderBooks());
  // 账本里「已校验」不能被一次元数据扫描抹成「未校验」：
  // scanner 只懂文件属性，hash 结论以账本为准，否则顶栏和书卡会互相打架
  const byPath = new Map(ledger.list(cfg).filter(b => !b.tombstone).map(b => [b.path, b]));
  const counts = { verified: 0, stale: 0, unverified: 0, not_local: 0 };
  for (const f of snapshot.files) {
    const e = byPath.get(f.path);
    if (e && e.hashState) f.hashState = e.hashState;
    counts[f.hashState]++;
  }
  snapshot.counts = counts;
  jobs.checkpoint(job, { scannedAt: result.scannedAt, count: result.files.length, reconcile: rec });
  return { counts, scannedAt: result.scannedAt, reconcile: rec };
}

async function doLocalHash(job, isCanceled, full = false, targets = snapshot.files) {
  const results = await fingerprint.runLocalHashJob(cfg, targets, (d, t, cur) => {
    if (isCanceled && isCanceled()) throw new Error('canceled');
    jobs.progress(job, d, t, cur);
  }, { full });
  const byPath = new Map(snapshot.files.map(f => [f.path, f]));
  for (const r of results) {
    const f = byPath.get(r.id);
    if (f) {
      for (const k of ['hashState', 'contentHash', 'bytesLocal', 'size', 'mtime', 'ino']) {
        if (r[k] !== undefined) f[k] = r[k];
      }
    }
  }
  // hash 落账本 + 顺手把镜像 hash 命中的关联升成 confirmed
  catalog.reconcile(cfg, snapshot.files, await safeReaderBooks());
  // 四态计数跟着 hash 结果重算——前端顶栏读的就是这个
  const counts = { verified: 0, stale: 0, unverified: 0, not_local: 0 };
  for (const f of snapshot.files) counts[f.hashState]++;
  snapshot.counts = counts;
  return { updated: results.filter(r => r.hashState === 'verified').length, counts, items: results };
}

// status-import（契约 job-protocol）：首次 metadata 扫描完成后自动排队。
// suggestedStatus 唯一来源是阅读器 JSON 的 readingStatus；suggestedCategories 来自文件夹线索。
// 结果只放内存 + job.result，**不写账本**：用户确认才走 PATCH /api/books/:id。
async function afterScanStatusSuggestions() {
  const readerBooks = await safeReaderBooks();
  const result = catalog.buildStatusSuggestions(
    cfg,
    ledger.list(cfg).filter(b => !b.tombstone),
    readerBooks
  );
  statusSuggestions = Object.assign({}, result, { at: now() });
  if (!firstScanHandled) {
    firstScanHandled = true;
    const job = jobs.create('status-import', { trigger: 'first-scan' });
    statusImportJobId = job.jobId;
    statusSuggestions.jobId = job.jobId;
    await jobs.run(job, async () => result);
  }
}

async function route(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1:8752');
  const p = u.pathname;
  const m = req.method;
  const q = u.searchParams;
  if (cfg.readOnly && m === 'GET' && (p === '/api/settings' || p.startsWith('/api/books') || p === '/api/partner/outputs')) {
    await refreshSecondary();
  }
  const books = currentBooks();

  // 0. health / settings
  if (m === 'GET' && p === '/api/health') {
    return json(res, 200, ok({ status: 'ok', version: '0.1.0', role: cfg.role, readerDataDirectory: cfg.readerDataDirectory, port: 8752 }),
      { 'X-BookShelf-Token': TOKEN || '' });
  }
  if (m === 'GET' && p === '/api/settings') {
    return json(res, 200, ok({
      BOOK_DIR: cfg.BOOK_DIR, readerDataDirectory: cfg.readerDataDirectory,
      readingPartnerDir: cfg.readingPartnerDir,
      readerBaseUrl: cfg.readerBaseUrl, port: cfg.port, role: cfg.role,
      deviceId: cfg.deviceId, cacheLimit: cfg.cacheLimit,
      scanExtensions: cfg.scanExtensions,
      cacheUsed: dirSize(cfg.paths.CACHE_DIR),
      // 状态四档是数据不是枚举（vocabulary.md）：前端按 id 存、按 name 显示
      statuses: cfg.statuses,
      statusUsage: cfg.readOnly ? books.reduce((usage, b) => {
        if (b.statusId) usage[b.statusId] = (usage[b.statusId] || 0) + 1;
        return usage;
      }, {}) : statuses.usage(cfg),
      models: { 'qwen3:8b': 'available', 'bge-m3': 'available', loaded: scheduler.status().running },
      snapshot: snapshotState,
      scan: snapshot.scannedAt
    }));
  }

  return readBody(req).then(body => {
    // PATCH settings（用户选书库 / 阅读器目录）
    if (m === 'PATCH' && p === '/api/settings') {
      checkWriteGuards(req, true, TOKEN, cfg);
      return idempotent(body.clientRequestId, () => {
        if (body.role !== undefined && !['primary', 'secondary'].includes(body.role)) {
          fail('BAD_REQUEST', { field: 'role', value: body.role, hint: 'role 非法，只能是 primary 或 secondary' });
        }
        // readerBaseUrl 必须是可解析的绝对 HTTP(S) URL；cacheLimit 必须是整数（字节）
        if (body.readerBaseUrl !== undefined) {
          let parsedBase = null;
          if (typeof body.readerBaseUrl === 'string') {
            try { parsedBase = new URL(body.readerBaseUrl); } catch (_) { parsedBase = null; }
          }
          if (!parsedBase || !['http:', 'https:'].includes(parsedBase.protocol)) {
            fail('BAD_REQUEST', { field: 'readerBaseUrl', value: body.readerBaseUrl, hint: 'readerBaseUrl 必须是绝对 HTTP(S) URL' });
          }
        }
        if (body.cacheLimit !== undefined
          && !(typeof body.cacheLimit === 'number' && Number.isInteger(body.cacheLimit))) {
          fail('BAD_REQUEST', { field: 'cacheLimit', value: body.cacheLimit, hint: 'cacheLimit 必须是整数（字节数）' });
        }
        if (body.scanExtensions !== undefined) {
          if (!Array.isArray(body.scanExtensions) || body.scanExtensions.length === 0
            || body.scanExtensions.some(ext => typeof ext !== 'string' || !/^\.[a-z0-9]{1,10}$/.test(ext))) {
            fail('BAD_REQUEST', { field: 'scanExtensions', value: body.scanExtensions, hint: 'scanExtensions 必须是非空的小写带点扩展名数组' });
          }
          if (new Set(body.scanExtensions).size !== body.scanExtensions.length) {
            fail('BAD_REQUEST', { field: 'scanExtensions', value: body.scanExtensions, hint: 'scanExtensions 不允许重复项' });
          }
        }
        const patch = {};
        if (body.BOOK_DIR !== undefined) {
          patch.BOOK_DIR = cfgLib.validateBookDir(body.BOOK_DIR, body.readerDataDirectory || cfg.readerDataDirectory);
        }
        if (body.readerDataDirectory !== undefined) {
          const v = readerVault.validate(body.readerDataDirectory);
          if (!v.available) fail('READER_UNAVAILABLE', { reason: v.reason });
          patch.readerDataDirectory = path.resolve(body.readerDataDirectory);
        }
        if (body.readingPartnerDir !== undefined) {
          patch.readingPartnerDir = cfgLib.validatePartnerDir(
            body.readingPartnerDir,
            patch.BOOK_DIR || cfg.BOOK_DIR,
            patch.readerDataDirectory || cfg.readerDataDirectory
          );
        }
        for (const k of ['readerBaseUrl', 'role', 'cacheLimit', 'scanExtensions']) if (body[k] !== undefined) patch[k] = body[k];

        // 阅读状态表：可增删改名改色；删档时在用的书必须先安置（statusMigration）
        let migration = null;
        if (body.statuses !== undefined) {
          const nextStatuses = statuses.normalize(body.statuses);
          const plan = statuses.planMigration(cfg, nextStatuses, body.statusMigration);
          migration = Object.assign({ orphans: plan.orphans }, statuses.applyMigration(cfg, plan.moves));
          migration.used = plan.used;
          patch.statuses = nextStatuses;
        }

        Object.assign(cfg, patch);
        cfg.readOnly = cfg.role === 'secondary';
        if (cfg.readOnly) {
          clearTimeout(snapshotPushTimer);
          snapshotState = { loaded: false, lastSyncAt: null };
        }
        cfgLib.saveConfig(cfg);
        // 重复保存同一书库（引导第 2 步会再 PATCH 一次）不算换根：重置会把四态计数清空，不是用户意图
        const bookDirChanged = patch.BOOK_DIR && path.resolve(patch.BOOK_DIR) !== path.resolve(cfg.BOOK_DIR || '');
        if (bookDirChanged) {
          // 换了书库 = 新的首次绑定：旧快照与旧建议都作废，下一轮 metadata 扫描重新排 status-import
          snapshot = { files: [], counts: { verified: 0, stale: 0, unverified: 0, not_local: 0 }, scannedAt: null };
          statusSuggestions = null;
          statusImportJobId = null;
          firstScanHandled = false;
        }
        return ok({ updated: patch, statusMigration: migration });
      });
    }

    // books
    if (m === 'GET' && p === '/api/books') {
      let items = books.slice();
      const term = q.get('q');
      if (term) {
        const t = term.toLowerCase();
        items = items.filter(b => (b.title || '').toLowerCase().includes(t)
          || (b.author || '').toLowerCase().includes(t)
          || (b.tags || []).some(x => String(x).toLowerCase().includes(t)));
      }
      const st = q.get('statusId');
      if (st) {
        const want = st.split(',').map(s => s.trim()).filter(Boolean);
        items = items.filter(b => want.includes(b.statusId));
      }
      const wantHashStates = parseHashStateFilter(q.get('hashState'));
      if (wantHashStates) {
        items = items.filter(b => wantHashStates.includes(b.hashState));
      }
      // 分类 / 标签：模糊匹配（多值逗号分隔，命中任一即算）
      const cats = q.get('categoryIds');
      if (cats) {
        const want = cats.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        items = items.filter(b => (b.categoryIds || []).some(c => want.some(w => String(c).toLowerCase().includes(w))));
      }
      const tags = q.get('tags');
      if (tags) {
        const want = tags.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        items = items.filter(b => (b.tags || []).some(t => want.some(w => String(t).toLowerCase().includes(w))));
      }
      // 阅读进度区间（0-100，缺 progress 的书按 0 算，不进区间就不显示）
      const pmin = q.get('progressMin'), pmax = q.get('progressMax');
      if (pmin !== null || pmax !== null) {
        const lo = parseProgressBound(pmin, 0, 'progressMin');
        const hi = parseProgressBound(pmax, 100, 'progressMax');
        if (lo > hi) fail('BAD_REQUEST', { field: 'progressMin', hint: 'progressMin 不能大于 progressMax' });
        items = items.filter(b => typeof b.progress === 'number' && b.progress >= lo && b.progress <= hi);
      }
      const rawSort = q.get('sort');
      const sort = rawSort || 'title';
      const desc = sort.startsWith('-');
      const key = desc ? sort.slice(1) : sort;
      if (!BOOK_SORT_FIELDS.includes(key)) {
        fail('BAD_REQUEST', {
          field: 'sort',
          value: rawSort,
          hint: 'sort 仅支持 ' + BOOK_SORT_FIELDS.join(' / ') + '，前缀 - 表示倒序'
        });
      }
      items.sort((a, b) => {
        const av = a[key] ?? '', bv = b[key] ?? '';
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * (desc ? -1 : 1);
        return (String(av) < String(bv) ? -1 : String(av) > String(bv) ? 1 : 0) * (desc ? -1 : 1);
      });
      const page = Math.max(1, parseInt(q.get('page'), 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(q.get('pageSize'), 10) || 50));
      // 副机拿不到主机账本必须显式说「未拿到」，不能显示成「没有状态」
      const categories = Object.create(null);
      const tagCounts = Object.create(null);
      for (const b of books) {
        if (Array.isArray(b.categoryIds) && b.categoryIds.length) {
          for (const name of new Set(b.categoryIds)) {
            if (typeof name === 'string' && name) categories[name] = (categories[name] || 0) + 1;
          }
        }
        if (Array.isArray(b.tags) && b.tags.length) {
          for (const name of new Set(b.tags)) {
            if (typeof name === 'string' && name) tagCounts[name] = (tagCounts[name] || 0) + 1;
          }
        }
      }
      const facets = { statusId: {}, hashState: {}, categories, tags: tagCounts, ledgerLoaded: !cfg.readOnly || snapshotState.loaded };
      for (const b of items) {
        facets.statusId[b.statusId || 'none'] = (facets.statusId[b.statusId || 'none'] || 0) + 1;
        facets.hashState[b.hashState || 'unverified'] = (facets.hashState[b.hashState || 'unverified'] || 0) + 1;
      }
      return ok({ items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, pageSize, facets });
    }
    if (m === 'GET' && p === '/api/books/gatekeep') {
      const rawName = q.get('name');
      const trimmedName = rawName === null ? '' : rawName.trim();
      if (!trimmedName || trimmedName.length > 300) {
        fail('BAD_REQUEST', {
          field: 'name',
          value: rawName,
          hint: 'name 必填且 trim 后长度须在 1~300 字符之间'
        });
      }
      const parsedSize = parseGatekeepSize(q.get('size'));
      const result = duplicate.gatekeep(books, trimmedName, parsedSize);
      return ok(Object.assign({}, result, { checkedAt: now() }));
    }
    let mm;
    if (m === 'GET' && (mm = p.match(/^\/api\/books\/([^/]+)$/))) {
      const b = books.find(x => x.id === decodeURIComponent(mm[1]));
      if (!b) fail('TARGET_MISSING', { id: mm[1] });
      return ok(b);
    }
    if (m === 'PATCH' && (mm = p.match(/^\/api\/books\/([^/]+)$/))) {
      checkWriteGuards(req, false, TOKEN, cfg);
      const id = decodeURIComponent(mm[1]);
      return idempotent(body.clientRequestId, () => {
        const cur = ledger.get(cfg, id); // 不存在直接 TARGET_MISSING
        // 评分按 schema 约束为 0-5 的有限数字（允许小数）；非法值必须在写入前拒绝。
        if (body.rating !== undefined
          && (typeof body.rating !== 'number' || !Number.isFinite(body.rating) || body.rating < 0 || body.rating > 5)) {
          fail('BAD_REQUEST', { field: 'rating', value: body.rating, hint: 'rating 必须是 0-5 的有限数字（可为小数）' });
        }
        assertBookPatchFields(body);
        const allowed = ['statusId', 'categoryIds', 'tags', 'title', 'author', 'titleSource', 'openWith', 'rating', 'isbn'];
        const patch = {};
        for (const k of allowed) if (body[k] !== undefined) patch[k] = body[k];
        // 分类来源跟着 categoryIds 一起变：新分类按文件夹线索标 folder，其余 manual；
        // 移除的分类清掉来源，不改 categoryIds 的 PATCH 完全不动 provenance。
        if (body.categoryIds !== undefined) {
          patch.categoryProvenance = catalog.nextCategoryProvenance(cur, body.categoryIds, cur, now());
        }
        // patch 必须带 id，否则 upsert 当新书生成新 UUID → 永远 REV_CONFLICT（R004 同款坑）
        patch.id = cur.id;
        return ok(ledger.upsert(cfg, patch, body._rev));
      });
    }
    // R036 人工关联：确认 / 改认 / 解绑只写本地账本，阅读器金库全程只读。
    // 契约：contract\api.md §1 POST /api/books/:id/link、vocabulary.md 人工关联补遗。
    if (m === 'POST' && (mm = p.match(/^\/api\/books\/([^/]+)\/link$/))) {
      checkWriteGuards(req, false, TOKEN, cfg);
      const id = decodeURIComponent(mm[1]);
      if (!Object.prototype.hasOwnProperty.call(body, 'readerBookId')) {
        fail('BAD_REQUEST', { field: 'readerBookId', hint: '必带 readerBookId（null 表示明确解绑）' });
      }
      const link = body.readerBookId;
      if (link !== null && (typeof link !== 'string' || !link.trim())) {
        fail('BAD_REQUEST', { field: 'readerBookId', value: link, hint: 'readerBookId 必须是非空字符串或 null' });
      }
      if (!Number.isInteger(body._rev)) {
        fail('BAD_REQUEST', { field: '_rev', value: body._rev, hint: '_rev 必须是整数' });
      }
      if (typeof body.clientRequestId !== 'string' || !body.clientRequestId.trim()) {
        fail('BAD_REQUEST', { field: 'clientRequestId', hint: 'clientRequestId 必填' });
      }
      return idempotent(body.clientRequestId, () => {
        let cur;
        try { cur = ledger.get(cfg, id); } catch (e) {
          if (e.code === 'TARGET_MISSING') fail('NOT_FOUND', { id });
          throw e;
        }
        if (cur.tombstone) fail('NOT_FOUND', { id });
        const at = now();
        if (link === null) {
          const next = ledger.upsert(cfg, {
            id: cur.id,
            readerBookId: null,
            linkState: 'unmatched',
            linkEvidence: { kind: 'user-confirmed', action: 'unlink', detail: '用户明确解绑', at }
          }, body._rev);
          catalog.enforceReaderSingleClaim(cfg);
          return ok(ledger.get(cfg, next.id));
        }
        const st = readerVault.validate(cfg.readerDataDirectory);
        if (!st.available) fail('READER_UNAVAILABLE', { reason: st.reason });
        let rb;
        try {
          rb = readerVault.listBooks(cfg.readerDataDirectory).find(x => x.bookId === link);
        } catch (e) {
          fail('READER_UNAVAILABLE', { reason: String(e && e.message || e).slice(0, 200) });
        }
        if (!rb) fail('BAD_REQUEST', { field: 'readerBookId', value: link, hint: '该阅读器记录不存在' });
        // 一个 readerBookId 同时只能有一条 confirmed；已有占用者必须先明确解绑，禁止暗中抢占。
        const holder = ledger.list(cfg).find(b => !b.tombstone && b.id !== cur.id
          && b.readerBookId === link && b.linkState === 'confirmed');
        if (holder) {
          fail('BAD_REQUEST', {
            field: 'readerBookId', value: link, conflictWith: holder.id,
            hint: '该记录已被其他条目确认关联，请先解绑占用者'
          });
        }
        const next = ledger.upsert(cfg, {
          id: cur.id,
          readerBookId: link,
          linkState: 'confirmed',
          linkEvidence: {
            kind: 'user-confirmed', action: 'link',
            detail: `人工确认：${rb.title || ''} ${rb.author || ''}`.trim(), at
          }
        }, body._rev);
        catalog.enforceReaderSingleClaim(cfg);
        return ok(ledger.get(cfg, next.id));
      });
    }
    if (m === 'POST' && (mm = p.match(/^\/api\/books\/([^/]+)\/open$/))) {
      checkWriteGuards(req, false, TOKEN, cfg);
      const b = books.find(x => x.id === decodeURIComponent(mm[1]));
      if (!b) fail('TARGET_MISSING', { id: mm[1] });
      // with 提供时必须严格命中枚举；否则未知值会越过两个分支误回本地路径
      if (body.with !== undefined && !BOOK_OPEN_WITH.includes(body.with)) {
        fail('BAD_REQUEST', {
          field: 'with',
          value: body.with,
          hint: 'with 只能是 ' + BOOK_OPEN_WITH.join(' / ')
        });
      }
      const withApp = body.with || b.openWith || 'reader';
      if (withApp === 'reader' && !b.bytesLocal) fail('NOT_LOCAL', { id: b.id });
      if (withApp === 'weread-web') {
        // 深链三件套：?book=<阅读器书ID>&ch=<章>&note=<笔记ID>，值从金库只读拉
        const rbId = b.readerBookId;
        if (!rbId) fail('BAD_REQUEST', { id: b.id, hint: '这本书还没有关联阅读器记录，无法拼深链' });
        let ch = 1, note = '';
        try { ch = readerVault.getProgress(cfg.readerDataDirectory, rbId).chapter || 1; } catch (_) {}
        try {
          const ns = readerVault.getNotes(cfg.readerDataDirectory, rbId);
          if (ns.length) note = ns[0].noteId;
        } catch (_) {}
        const deepLink = `?book=${encodeURIComponent(rbId)}&ch=${ch}&note=${encodeURIComponent(note)}`;
        const base = String(cfg.readerBaseUrl || '').replace(/\/+$/, '/');
        return ok({
          deepLink,
          url: base + deepLink,
          readerBaseUrl: cfg.readerBaseUrl,
          linkState: b.linkState || 'unmatched',
          // 阅读器没起时前端提示「阅读器未启动」，后端不代它起服务
          hint: '阅读器未启动时请自行启动 weread-web'
        });
      }
      // 本地阅读软件：只回可交给系统默认程序的绝对路径，不代用户启动进程
      return ok({ localPath: path.join(cfg.BOOK_DIR, b.path), launched: false });
    }
    if (m === 'POST' && (mm = p.match(/^\/api\/books\/([^/]+)\/verify$/))) {
      checkWriteGuards(req, true, TOKEN, cfg);
      const b = books.find(x => x.id === decodeURIComponent(mm[1]));
      if (!b) fail('TARGET_MISSING', { id: mm[1] });
      return idempotent(body.clientRequestId, () => {
        const job = jobs.create('full-verify', { bookId: b.id });
        jobs.run(job, async (j) => {
          const f = snapshot.files.find(x => path.join(cfg.BOOK_DIR, x.path) === path.join(cfg.BOOK_DIR, b.path));
          if (!f) fail('TARGET_MISSING', { id: b.id });
          const result = await doLocalHash(j, null, true, [f]);
          return result.items[0];
        });
        return ok({ jobId: job.jobId, status: 'queued' });
      });
    }

    // scans
    if (m === 'POST' && p === '/api/scans') {
      checkWriteGuards(req, true, TOKEN, cfg);
      const mode = body.mode || 'metadata';
      if (!['metadata', 'local-hash', 'full'].includes(mode)) fail('BAD_REQUEST', { hint: 'mode 非法' });
      return idempotent(body.clientRequestId, () => {
        const job = jobs.create(mode === 'metadata' ? 'metadata-scan' : mode === 'full' ? 'full-verify' : 'local-hash', { mode });
        lastJobId = job.jobId;
        jobs.run(job, async (j, canceled) => {
          if (mode === 'metadata') {
            const r = await doMetadataScan(j, canceled);
            await afterScanStatusSuggestions();
            return r;
          }
          const s = await doMetadataScan(j, canceled);
          const h = await doLocalHash(j, canceled, mode === 'full');
          await afterScanStatusSuggestions();
          return Object.assign(s, h);
        });
        return ok({ jobId: job.jobId, status: 'queued' });
      });
    }
    if (m === 'GET' && p === '/api/scans/current') {
      let running = false;
      if (lastJobId) { try { running = jobs.get(lastJobId).status === 'running'; } catch (_) {} }
      let statusImport = null;
      if (statusImportJobId) {
        try {
          const j = jobs.get(statusImportJobId);
          statusImport = { jobId: j.jobId, status: j.status, total: statusSuggestions ? statusSuggestions.total : (j.result && j.result.total) || 0 };
        } catch (_) { statusImport = null; }
      }
      return ok({
        lastScanAt: snapshot.scannedAt,
        counts: snapshot.counts,
        files: snapshot.files.length,
        jobId: lastJobId,
        running,
        // 四个计数之外只补「建议 job 在谁手上」，前端第 3 步扫完用它找第 4 步的预览
        statusImport
      });
    }

    // duplicates
    if (m === 'GET' && p === '/api/duplicates') return ok(dupGroups ? dupGroups.groups : []);
    if (m === 'POST' && p === '/api/duplicates/scan') {
      checkWriteGuards(req, false, TOKEN, cfg);
      return idempotent(body.clientRequestId, () => {
        const job = jobs.create('duplicate-scan', {});
        jobs.run(job, async (j, canceled) => {
          const r = await duplicate.findDuplicates(cfg, books, (d, t, cur) => {
            if (canceled && canceled()) throw new Error('canceled');
            jobs.progress(j, d, t, cur);
          });
          dupGroups = r;
          return { groups: r.groups.length, degraded: r.degraded };
        });
        return ok({ jobId: job.jobId, status: 'queued' });
      });
    }

    // reader（只读）
    if (m === 'GET' && p === '/api/reader/status') return ok(readerVault.validate(cfg.readerDataDirectory));
    if (m === 'GET' && p === '/api/reader/books') return ok(readerVault.listBooks(cfg.readerDataDirectory));
    if (m === 'POST' && p === '/api/reader/validate') {
      checkWriteGuards(req, false, TOKEN, cfg);
      return ok(readerVault.validate(cfg.readerDataDirectory));
    }
    if (m === 'GET' && (mm = p.match(/^\/api\/reader\/([^/]+)\/(progress|notes)$/))) {
      const id = decodeURIComponent(mm[1]);
      return ok(mm[2] === 'progress' ? readerVault.getProgress(cfg.readerDataDirectory, id) : readerVault.getNotes(cfg.readerDataDirectory, id));
    }

    // partner（D47 只读接入「阅读伙伴」产出，免 token）
    if (m === 'GET' && p === '/api/partner/outputs') {
      return ok(partnerVault.listOutputs(cfg.readingPartnerDir, books));
    }

    // jobs
    if (m === 'GET' && (mm = p.match(/^\/api\/jobs\/([^/]+)$/))) return ok(jobs.get(decodeURIComponent(mm[1])));
    if (m === 'POST' && (mm = p.match(/^\/api\/jobs\/([^/]+)\/cancel$/))) {
      checkWriteGuards(req, false, TOKEN, cfg);
      return ok(jobs.cancel(decodeURIComponent(mm[1])));
    }

    // operations（全部 danger）
    if (m === 'POST' && p === '/api/operations/delete/preview') {
      checkWriteGuards(req, true, TOKEN, cfg);
      // 契约：preview → 确认票据 → execute(ticketId)。票据必须在 preview 这一步签发，
      // 否则前端拿着 operationId 去 execute 永远 TARGET_MISSING（R006 修）。
      const preview = fileOps.preview(cfg, body.ids || [], books, body.reason);
      if (preview.items.some(i => i.ok)) {
        const ticket = fileOps.issueTicket(cfg, preview, books, 300);
        preview.ticketId = ticket.ticketId;
        preview.expiresAt = ticket.expiresAt;
      }
      return ok(preview);
    }
    if (m === 'POST' && p === '/api/operations/delete/execute') {
      checkWriteGuards(req, true, TOKEN, cfg);
      return idempotent(body.clientRequestId, () => fileOps.execute(cfg, body.ticketId, books, body.clientRequestId));
    }
    if (m === 'GET' && p === '/api/operations/history') return ok(fileOps.readAudit(cfg));

    fail('NOT_FOUND', { method: m, path: p });
  }).then(data => json(res, 200, data)).catch(e => {
    const err = wrap(e);
    json(res, err.http, err.toEnvelope());
  });
}

// 端口被占：判已有实例，退出，不换端口
async function main() {
  TOKEN = cfgLib.issueRuntimeToken(cfg.paths.CONFIG_DIR);
  jobs = new JobManager(cfg);
  if (!cfg.readOnly) ledger.ensureLedger(cfg);
  // 重启后从账本把四态计数/文件视图重建回内存（R004 未闭合项①）
  if (cfg.readOnly) await refreshSecondary();
  else {
    snapshot = catalog.snapshotFromLedger(cfg);
    const existing = ledger.importSnapshot(cfg);
    snapshotState = { loaded: existing.loaded, lastSyncAt: existing.meta?.lastSnapshotAt || null };
  }
  ledger.onChange(cfg, scheduleSnapshotPush);
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/')) return route(req, res).catch(e => {
      const err = wrap(e); json(res, err.http, err.toEnvelope());
    });
    return serveStatic(req, res);
  });
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`端口 8752 已被占用——判定已有实例在跑，退出（不换端口）。可在浏览器打开 http://127.0.0.1:8752/`);
      process.exit(1);
    }
    console.error('服务启动失败:', e);
    process.exit(1);
  });
  server.listen(cfg.port, '127.0.0.1', () => {
    console.log(`My-BookShelf 已启动: http://127.0.0.1:${cfg.port}/`);
    console.log('BOOK_DIR:', cfg.BOOK_DIR);
    console.log('readerDataDirectory:', cfg.readerDataDirectory);
    console.log('role:', cfg.role);
  });
  if (cfg.scanIntervalMinutes > 0) {
    scanTimer = setInterval(() => {
      if (jobs && !cfg.readOnly) {
        try {
          const j = jobs.create('metadata-scan', { scheduled: true });
          jobs.run(j, jj => doMetadataScan(jj, null));
        } catch (e) {
          console.error('定时扫描排队失败（已降级，服务继续）：', e && e.message);
        }
      }
    }, cfg.scanIntervalMinutes * 60 * 1000);
    scanTimer.unref();
  }
}

if (require.main === module) main();
module.exports = { main, route, currentBooks, setSnapshot: (s) => { snapshot = s; }, getSnapshot: () => snapshot, setJobs: (j) => { jobs = j; } };
