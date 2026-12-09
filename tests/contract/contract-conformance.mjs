// 契约符合性自测（D16）：每条路由按 contract\api.md 发一遍，
// 核对响应信封、错误码、状态词表、关键业务断言。只在沙箱跑，不碰真库真金库。
// 跑法：先起 server（--root tests/fixtures/book --reader-root tests/fixtures/reader），
//      再 node test/contract-conformance.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const BASE = 'http://127.0.0.1:8752';
let TOKEN = null;
let pass = 0, fail = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; failures.push({ name, detail }); console.log('FAIL ' + name + (detail ? ' → ' + JSON.stringify(detail) : '')); }
}

function req(method, path, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (TOKEN && !opts.noToken) headers.Authorization = 'Bearer ' + TOKEN;
    if (opts.origin) headers.Origin = opts.origin;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request(BASE + path, { method, headers }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        let json;
        try { json = JSON.parse(buf); } catch (_) { json = { raw: buf }; }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function envelope(r) {
  return r.json && typeof r.json === 'object' && typeof r.json.ok === 'boolean' &&
    (r.json.ok ? 'data' in r.json : !!(r.json.error && r.json.error.code && r.json.error.message));
}

const main = async () => {
  // 0. health + token
  const h = await req('GET', '/api/health', null, { noToken: true });
  check('GET /api/health 信封合法', envelope(h));
  TOKEN = h.headers['x-bookshelf-token'];
  check('health 响应头带 token', !!TOKEN);
  check('health port 写死 8752', h.json.data?.port === 8752);
  check('health role 合法', ['primary', 'secondary'].includes(h.json.data?.role));

  // settings
  const s = await req('GET', '/api/settings', null, { noToken: true });
  check('GET /api/settings 只读可用', envelope(s) && !!s.json.data?.BOOK_DIR);
  check('settings 不回传 key', !('cloudApiKey' in (s.json.data || {})));
  check('settings 回显两个用户可选路径', !!(s.json.data.BOOK_DIR && s.json.data.readerDataDirectory));

  // role 枚举校验：非法值必须在写入前拒绝，且不能污染原配置
  const origRole = s.json.data?.role;
  const badRole = await req('PATCH', '/api/settings',
    { role: 'invalid-role', clientRequestId: 'conf-role-bad-' + Date.now() },
    { origin: 'http://127.0.0.1:8752' });
  check('PATCH /api/settings 非法 role → 400 BAD_REQUEST',
    badRole.status === 400 && badRole.json.error?.code === 'BAD_REQUEST'
    && badRole.json.error?.detail?.field === 'role');
  const afterBadRole = await req('GET', '/api/settings', null, { noToken: true });
  check('非法 role 被拒后原 role 不变', afterBadRole.json.data?.role === origRole);

  // 字段类型与格式校验（R019）：非法 readerBaseUrl / cacheLimit 必须在写入前拒绝，原值不变
  const origFields = (await req('GET', '/api/settings', null, { noToken: true })).json.data || {};
  const badBase = await req('PATCH', '/api/settings',
    { readerBaseUrl: 'not-a-url', clientRequestId: 'conf-base-bad-' + Date.now() },
    { origin: 'http://127.0.0.1:8752' });
  check('PATCH /api/settings 非法 readerBaseUrl → 400 BAD_REQUEST',
    badBase.status === 400 && badBase.json.error?.code === 'BAD_REQUEST'
    && badBase.json.error?.detail?.field === 'readerBaseUrl');
  const nonHttpBase = await req('PATCH', '/api/settings',
    { readerBaseUrl: 'ftp://127.0.0.1/', clientRequestId: 'conf-base-ftp-' + Date.now() },
    { origin: 'http://127.0.0.1:8752' });
  check('PATCH /api/settings 非 HTTP(S) readerBaseUrl → 400 BAD_REQUEST',
    nonHttpBase.status === 400 && nonHttpBase.json.error?.code === 'BAD_REQUEST'
    && nonHttpBase.json.error?.detail?.field === 'readerBaseUrl');
  const badLimit = await req('PATCH', '/api/settings',
    { cacheLimit: 1.5, clientRequestId: 'conf-limit-float-' + Date.now() },
    { origin: 'http://127.0.0.1:8752' });
  check('PATCH /api/settings 非整数 cacheLimit → 400 BAD_REQUEST',
    badLimit.status === 400 && badLimit.json.error?.code === 'BAD_REQUEST'
    && badLimit.json.error?.detail?.field === 'cacheLimit');
  const stringLimit = await req('PATCH', '/api/settings',
    { cacheLimit: '1024', clientRequestId: 'conf-limit-string-' + Date.now() },
    { origin: 'http://127.0.0.1:8752' });
  check('PATCH /api/settings 字符串 cacheLimit → 400 BAD_REQUEST',
    stringLimit.status === 400 && stringLimit.json.error?.code === 'BAD_REQUEST'
    && stringLimit.json.error?.detail?.field === 'cacheLimit');
  const afterBadFields = await req('GET', '/api/settings', null, { noToken: true });
  check('非法 readerBaseUrl/cacheLimit 被拒后原值不变',
    afterBadFields.json.data?.readerBaseUrl === origFields.readerBaseUrl
    && afterBadFields.json.data?.cacheLimit === origFields.cacheLimit);

  // R047（D42）：scanExtensions 入库白名单——合法值落库并 GET 回显，非法值 400 且不落库
  {
    const DEFAULT_SCAN_EXTENSIONS = ['.epub', '.pdf', '.mobi', '.azw3', '.fb2', '.md', '.txt', '.docx', '.rtf', '.html'];
    const extBase = (await req('GET', '/api/settings', null, { noToken: true })).json.data?.scanExtensions;
    check('settings 带 scanExtensions 默认白名单 10 项',
      JSON.stringify(extBase) === JSON.stringify(DEFAULT_SCAN_EXTENSIONS), extBase);
    const customExts = ['.epub', '.pdf', '.md'];
    const legalExt = await req('PATCH', '/api/settings',
      { scanExtensions: customExts, clientRequestId: 'conf-ext-legal-' + Date.now() },
      { origin: 'http://127.0.0.1:8752' });
    const echoExt = await req('GET', '/api/settings', null, { noToken: true });
    check('PATCH scanExtensions 合法值落库并 GET 回显',
      envelope(legalExt) && JSON.stringify(legalExt.json.data?.updated?.scanExtensions) === JSON.stringify(customExts)
      && JSON.stringify(echoExt.json.data?.scanExtensions) === JSON.stringify(customExts),
      { patch: legalExt.json.data?.updated?.scanExtensions, echo: echoExt.json.data?.scanExtensions });
    const resetExt = await req('PATCH', '/api/settings',
      { scanExtensions: DEFAULT_SCAN_EXTENSIONS, clientRequestId: 'conf-ext-reset-' + Date.now() },
      { origin: 'http://127.0.0.1:8752' });
    check('PATCH scanExtensions 可恢复默认白名单并回显',
      envelope(resetExt)
      && JSON.stringify((await req('GET', '/api/settings', null, { noToken: true })).json.data?.scanExtensions)
      === JSON.stringify(DEFAULT_SCAN_EXTENSIONS));
    const badExtCases = [
      { label: '大写', value: ['.EPUB'] },
      { label: '无点', value: ['epub'] },
      { label: '超长', value: ['.abcdefghijk'] },
      { label: '空数组', value: [] },
      { label: '非数组', value: '.epub' },
      { label: '重复项', value: ['.epub', '.epub'] },
      { label: '空字符串', value: [''] }
    ];
    for (const c of badExtCases) {
      const badExt = await req('PATCH', '/api/settings',
        { scanExtensions: c.value, clientRequestId: 'conf-ext-bad-' + c.label + '-' + Date.now() + '-' + Math.random() },
        { origin: 'http://127.0.0.1:8752' });
      check('PATCH scanExtensions ' + c.label + ' → 400 BAD_REQUEST（detail 带字段）',
        badExt.status === 400 && badExt.json.error?.code === 'BAD_REQUEST'
        && badExt.json.error?.detail?.field === 'scanExtensions', badExt.json.error);
    }
    const afterBadExts = (await req('GET', '/api/settings', null, { noToken: true })).json.data?.scanExtensions;
    check('非法 scanExtensions 全部被拒后原值不变（仍为默认白名单）',
      JSON.stringify(afterBadExts) === JSON.stringify(DEFAULT_SCAN_EXTENSIONS), afterBadExts);
  }

  // 鉴权
  const noTok = await req('POST', '/api/scans', { mode: 'metadata' }, { noToken: true });
  check('写路由无 token → 401 UNAUTHORIZED', noTok.status === 401 && noTok.json.error.code === 'UNAUTHORIZED');

  // 只读路由
  const books = await req('GET', '/api/books', null, { noToken: true });
  check('GET /api/books 信封 + 分页字段', envelope(books) && typeof books.json.data.total === 'number' && typeof books.json.data.page === 'number');
  // 扫描前先记下每本的状态：后面验「status-import 未确认不写」要跟这个基线比，
  // 不能假设账本干净（同沙箱连跑两遍时上一遍的用例会改过状态）
  const statusBeforeScan = new Map((books.json.data.items || []).map(b => [b.id, b.statusId ?? null]));
  const validHash = ['verified', 'stale', 'unverified', 'not_local'];
  check('hashState 词表合法', books.json.data.items.every(b => validHash.includes(b.hashState)));
  const reader = await req('GET', '/api/reader/books', null, { noToken: true });
  check('GET /api/reader/books 可用', envelope(reader) && reader.json.data.length === 3);
  check('rb-003 不被 shelf-index 漏掉', reader.json.data.some(b => b.bookId === 'rb-003'));
  check('rb-001 笔记自己数=2（不信 noteCount=99）', reader.json.data.find(b => b.bookId === 'rb-001')?.noteCount === 2);

  const status = await req('GET', '/api/reader/status', null, { noToken: true });
  check('GET /api/reader/status 可用', status.json.data?.available === true);

  // 用户选路径校验（D17）
  const root = new URL('../fixtures/', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
  const badRoot = await req('PATCH', '/api/settings', { BOOK_DIR: 'C:\\' }, { origin: 'http://127.0.0.1:8752' });
  check('拒绝盘根 → BAD_REQUEST', badRoot.json.error?.code === 'BAD_REQUEST');
  const overlap = await req('PATCH', '/api/settings', { BOOK_DIR: root + 'reader' }, { origin: 'http://127.0.0.1:8752' });
  check('拒绝书库与阅读器重叠 → BAD_REQUEST', overlap.json.error?.code === 'BAD_REQUEST');

  // danger 来源校验
  const badOrigin = await req('POST', '/api/operations/delete/preview', { ids: [] }, { origin: 'http://evil.com' });
  check('错 Origin → 403 FORBIDDEN_ORIGIN', badOrigin.status === 403 && badOrigin.json.error.code === 'FORBIDDEN_ORIGIN');
  const batch = await req('POST', '/api/operations/delete/preview', { ids: Array.from({ length: 11 }, (_, i) => 'x' + i) }, { origin: 'http://127.0.0.1:8752' });
  check('删书每批 ≤10', batch.json.error?.code === 'BAD_REQUEST');

  // job 提交 + 轮询
  const scan = await req('POST', '/api/scans', { mode: 'metadata' }, { origin: 'http://127.0.0.1:8752' });
  check('POST /api/scans 返回 jobId', envelope(scan) && !!scan.json.data.jobId);
  const jid = scan.json.data.jobId;
  const jr = await req('GET', '/api/jobs/' + jid, null, { noToken: true });
  check('GET /api/jobs/:id 信封合法', envelope(jr) && !!jr.json.data.progress);
  check('job 进度字段齐全', ['done', 'total', 'percent'].every(k => k in jr.json.data.progress));
  check('R064 GET /api/jobs/:id 正常作业 saveError 为 null 且信封字段存在',
    Object.prototype.hasOwnProperty.call(jr.json.data, 'saveError') && jr.json.data.saveError === null,
    { saveError: jr.json.data.saveError });
  check('R074 GET /api/jobs/:id 视图含 meta 键且为对象',
    Object.prototype.hasOwnProperty.call(jr.json.data, 'meta') && jr.json.data.meta !== null
    && typeof jr.json.data.meta === 'object' && !Array.isArray(jr.json.data.meta),
    { meta: jr.json.data.meta });

  // 错误码表（8 固定业务码）
  const codes = ['REV_CONFLICT', 'TARGET_MISSING', 'HASH_CHANGED', 'OUT_OF_ROOT', 'NOT_LOCAL', 'READER_UNAVAILABLE', 'QUOTA_EXCEEDED', 'READ_ONLY_MODE'];
  const errSrc = await import('node:fs').then(fs => fs.readFileSync(new URL('../../src/server/errors.js', import.meta.url), 'utf8'));
  check('8 个固定业务码全在错误表', codes.every(c => errSrc.includes(c)));

  // 审计 stage 契约与 execute 失败分支对齐（R012）：schema 必须认 failed，代码必须照写 failed
  const fsMod = await import('node:fs');
  const opSchema = JSON.parse(fsMod.readFileSync(new URL('../../contract/schemas/operation.schema.json', import.meta.url), 'utf8'));
  const stageEnum = opSchema?.$defs?.audit?.properties?.stage?.enum || [];
  check('operation.schema 的 audit.stage 含 failed', stageEnum.includes('failed'), stageEnum);
  check('operation.schema 保留既有审计 stage 七档',
    ['preview', 'ticket-issued', 'recheck', 'recycle', 'merge', 'ledger-write', 'done'].every(s => stageEnum.includes(s)), stageEnum);
  const auditProps = opSchema?.$defs?.audit?.properties || {};
  const auditRequired = opSchema?.$defs?.audit?.required || [];
  check('operation.schema 的 audit.ticketId 为可选 string',
    auditProps.ticketId?.type === 'string' && !auditRequired.includes('ticketId'), auditProps.ticketId);
  const fileOpsSrc = fsMod.readFileSync(new URL('../../src/server/fileOps.js', import.meta.url), 'utf8');
  const failedAudit = fileOpsSrc.split(/\r?\n/).filter(l => l.includes('appendAudit(') && /stage:\s*'failed'/.test(l));
  check('fileOps execute 失败分支仍写 audit stage: failed',
    failedAudit.length === 1 && /result:\s*'failed'/.test(failedAudit[0]), failedAudit);

  // ---------------- R006 新增：M4 集成联调断言 ----------------
  // 1) 第 22 条路由：POST /api/reader/validate（R005 的 adapter 漏了它）
  const rv = await req('POST', '/api/reader/validate', {});
  check('POST /api/reader/validate 可用', envelope(rv) && rv.json.data?.available === true);

  // 2) 等元数据扫描 job 跑完，再核「扫描结果落账本」
  const waitJob = async (id, ms = 20000) => {
    const t0 = Date.now();
    for (;;) {
      const r = await req('GET', '/api/jobs/' + id, null, { noToken: true });
      if (r.json.data?.status === 'done' || r.json.data?.status === 'failed') return r.json.data;
      if (Date.now() - t0 > ms) return r.json.data;
      await new Promise(res => setTimeout(res, 300));
    }
  };
  const doneJob = await waitJob(jid);
  check('元数据扫描 job 跑到 done', doneJob?.status === 'done', doneJob?.status);
  // R071：cancel 与 GET 同形状——对已结束作业取消，直接回当前视图（不改状态、不另造字段）
  {
    const cancelDone = await req('POST', '/api/jobs/' + jid + '/cancel', {},
      { origin: 'http://127.0.0.1:8752' });
    check('R071 POST /api/jobs/:id/cancel 对已结束作业返回与 GET 同形状的视图',
      envelope(cancelDone) && cancelDone.status === 200
      && Object.prototype.hasOwnProperty.call(cancelDone.json.data, 'saveError')
      && cancelDone.json.data.saveError === null
      && cancelDone.json.data.jobId === doneJob.jobId
      && cancelDone.json.data.status === doneJob.status,
      { status: cancelDone.status, data: cancelDone.json.data && {
        jobId: cancelDone.json.data.jobId, status: cancelDone.json.data.status,
        saveError: cancelDone.json.data.saveError } });
    const getDone = await req('GET', '/api/jobs/' + jid, null, { noToken: true });
    check('R071 cancel 响应与 GET 的字段集合一致',
      JSON.stringify(Object.keys(cancelDone.json.data || {}).sort())
        === JSON.stringify(Object.keys(getDone.json.data || {}).sort()),
      { cancel: Object.keys(cancelDone.json.data || {}), get: Object.keys(getDone.json.data || {}) });
  }
  const after = await req('GET', '/api/books?pageSize=200', null, { noToken: true });
  const items = after.json.data?.items || [];
  check('扫描结果落进账本（书单非空）', items.length > 0, { total: after.json.data?.total });
  check('书名/作者来自文件名解析', items.some(b => b.title === '星河挽歌' && b.titleSource === 'filename'));
  check('占位书 hashState=not_local 且 bytesLocal=false',
    items.some(b => b.hashState === 'not_local' && b.bytesLocal === false));
  check('分类只进 suggestedCategories，不自动落 categoryIds',
    items.filter(b => b.title === '占位书').every(b => (b.categoryIds || []).length === 0)
    && items.some(b => (b.suggestedCategories || []).some(s => s.source === 'folder')));
  // R036：未算 hash、没有人工确认前，同书名同作者的多条只能停在 suggested，
  // 单占对账只处理 confirmed/conflict 的实际占用，不能把候选按排序提成 confirmed。
  const preHashClaims = items.filter(b => b.readerBookId === 'rb-001');
  check('R036 未确认候选不被单占对账升级（仍是 suggested）',
    preHashClaims.length >= 2 && preHashClaims.every(b => b.linkState === 'suggested'),
    preHashClaims.map(b => ({ title: b.title, linkState: b.linkState, readerBookId: b.readerBookId })));

  // 2-b) R032：首次 metadata 扫描完成后自动排队 status-import；
  // 建议只进 job 结果 / books 视图，未确认一律不写账本（statusId 仍为空）。
  {
    const cur0 = await req('GET', '/api/scans/current', null, { noToken: true });
    const ptr = cur0.json.data?.statusImport;
    check('首次扫描完成后自动排队 status-import（scans/current 给出 jobId）',
      !!ptr?.jobId, cur0.json.data);
    let importJob = null;
    if (ptr?.jobId) {
      importJob = await waitJob(ptr.jobId, 20000);
      check('status-import job type/status 合法',
        importJob?.type === 'status-import' && importJob?.status === 'done',
        { type: importJob?.type, status: importJob?.status, error: importJob?.error });
    } else {
      check('status-import job type/status 合法', false, '没有 statusImport.jobId');
    }
    const sugItems = importJob?.result?.items || [];
    check('status-import 结果带 items / total',
      Array.isArray(importJob?.result?.items) && typeof importJob?.result?.total === 'number',
      importJob?.result && { total: importJob.result.total });
    const linkedSug = sugItems.find(it => it.readerBookId === 'rb-001');
    check('suggestedStatus 唯一来源 readingStatus（阅读完 → read）',
      linkedSug?.suggestedStatus === 'read' && linkedSug?.suggestedStatusSource === 'reader-readingStatus',
      linkedSug);
    check('suggestedCategories 来自文件夹线索（source: folder）',
      sugItems.some(it => (it.suggestedCategories || []).some(c => c.source === 'folder')),
      sugItems.slice(0, 3));

    const afterImport = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data?.items || [];
    const driftedStatus = afterImport.filter(b => statusBeforeScan.has(b.id) && (b.statusId ?? null) !== statusBeforeScan.get(b.id));
    check('未确认：status-import 不改任何书的 statusId',
      afterImport.length > 0 && driftedStatus.length === 0,
      driftedStatus.map(b => ({ id: b.id, before: statusBeforeScan.get(b.id), after: b.statusId })));
    const suggInView = afterImport.find(b => b.id === linkedSug?.bookId);
    check('books 视图合并展示 suggestedStatus（只展示，不落库）',
      suggInView?.suggestedStatus === 'read'
      && (suggInView?.statusId ?? null) === (statusBeforeScan.get(suggInView?.id) ?? null), suggInView && {
        suggestedStatus: suggInView.suggestedStatus, statusId: suggInView.statusId, before: statusBeforeScan.get(suggInView.id)
      });

    if (suggInView) {
      const baselineStatus = statusBeforeScan.get(suggInView.id) ?? null;
      const confirm = await req('PATCH', '/api/books/' + encodeURIComponent(suggInView.id),
        { _rev: suggInView._rev, statusId: suggInView.suggestedStatus, clientRequestId: 'conf-status-import-' + Date.now() });
      check('确认建议走 PATCH /api/books/:id 才落库',
        envelope(confirm) && confirm.json.data?.statusId === 'read');
      const revert = await req('PATCH', '/api/books/' + encodeURIComponent(suggInView.id),
        { _rev: confirm.json.data?._rev, statusId: baselineStatus, clientRequestId: 'conf-status-import-revert-' + Date.now() });
      check('建议状态可回退到导入前状态（不锁死）',
        envelope(revert) && (revert.json.data?.statusId ?? null) === baselineStatus);
    } else {
      check('确认建议走 PATCH /api/books/:id 才落库', false, '没有 rb-001 对应书');
      check('建议状态可回退到导入前状态（不锁死）', false, '同上');
    }
  }

  // 3) 筛选参数真的生效（契约 §1）
  // 按 fixture 路径定位，别按书名：本文件后面会把《深空信标》标题改成「深空信标（校订）」，
  // 复用同一账本再跑时按书名找会假红。
  const bookByPath = (list, needle) => list.find(b => String(b.path).includes(needle));
  const catTarget = bookByPath(items, '深空信标 - 陆星河');
  if (catTarget) {
    const pt = await req('PATCH', '/api/books/' + encodeURIComponent(catTarget.id),
      { _rev: catTarget._rev, categoryIds: ['文学'], tags: ['联调'], clientRequestId: 'conf-cat-' + Date.now() });
    check('PATCH /api/books/:id 可按 _rev 改分类/标签', envelope(pt) && pt.json.data._rev === catTarget._rev + 1);
    const byCat = await req('GET', '/api/books?categoryIds=' + encodeURIComponent('文学'), null, { noToken: true });
    check('categoryIds 筛选生效', (byCat.json.data?.items || []).some(b => b.id === catTarget.id));
    const byTag = await req('GET', '/api/books?tags=' + encodeURIComponent('联调'), null, { noToken: true });
    check('tags 筛选生效', (byTag.json.data?.items || []).some(b => b.id === catTarget.id));
    const staleRev = await req('PATCH', '/api/books/' + encodeURIComponent(catTarget.id),
      { _rev: catTarget._rev, tags: ['过期 rev'], clientRequestId: 'conf-rev-' + Date.now() });
    check('旧 _rev → REV_CONFLICT（不静默覆盖）', staleRev.status === 409 && staleRev.json.error?.code === 'REV_CONFLICT');
  } else {
    check('PATCH /api/books/:id 可按 _rev 改分类/标签', false, 'fixture 里没有 02-技术/深空信标 - 陆星河.epub');
    check('categoryIds 筛选生效', false, '同上');
    check('tags 筛选生效', false, '同上');
    check('旧 _rev → REV_CONFLICT（不静默覆盖）', false, '同上');
  }
  const byHs = await req('GET', '/api/books?hashState=not_local', null, { noToken: true });
  check('hashState 筛选生效', (byHs.json.data?.items || []).every(b => b.hashState === 'not_local'));
  const badHs = await req('GET', '/api/books?hashState=bogus', null, { noToken: true });
  check('hashState 未知值 → 400 BAD_REQUEST，detail 带原值与合法词表',
    badHs.status === 400 && badHs.json.error?.code === 'BAD_REQUEST'
    && badHs.json.error?.detail?.field === 'hashState'
    && badHs.json.error?.detail?.value === 'bogus'
    && JSON.stringify(badHs.json.error?.detail?.allowed) === JSON.stringify(validHash));
  const mixedHs = await req('GET', '/api/books?hashState=verified,bogus', null, { noToken: true });
  check('hashState 合法值混非法值 → 400 BAD_REQUEST（不静默返回空列表）',
    mixedHs.status === 400 && mixedHs.json.error?.code === 'BAD_REQUEST'
    && mixedHs.json.error?.detail?.field === 'hashState'
    && mixedHs.json.error?.detail?.value === 'verified,bogus');
  const emptyHs = await req('GET', '/api/books?hashState=', null, { noToken: true });
  const emptyTokenHs = await req('GET', '/api/books?hashState=not_local,', null, { noToken: true });
  check('hashState 空字符串 / 空 token → 400 BAD_REQUEST',
    emptyHs.status === 400 && emptyHs.json.error?.code === 'BAD_REQUEST'
    && emptyHs.json.error?.detail?.field === 'hashState' && emptyHs.json.error?.detail?.value === ''
    && emptyTokenHs.status === 400 && emptyTokenHs.json.error?.code === 'BAD_REQUEST');
  const byHsVerified = await req('GET', '/api/books?hashState=verified', null, { noToken: true });
  const multiHs = await req('GET', '/api/books?hashState=not_local,verified', null, { noToken: true });
  check('hashState 合法多值筛选生效（结果等于两态并集）',
    envelope(multiHs)
    && (multiHs.json.data?.items || []).every(b => ['not_local', 'verified'].includes(b.hashState))
    && multiHs.json.data.total === (byHs.json.data?.total || 0) + (byHsVerified.json.data?.total || 0));
  const byProg = await req('GET', '/api/books?progressMin=0&progressMax=100', null, { noToken: true });
  check('progressMin/Max 筛选生效', envelope(byProg) && typeof byProg.json.data?.total === 'number');
  const badProg = await req('GET', '/api/books?progressMin=abc', null, { noToken: true });
  check('progressMin 非数字 → BAD_REQUEST', badProg.json.error?.code === 'BAD_REQUEST');
  const negProg = await req('GET', '/api/books?progressMin=-1', null, { noToken: true });
  check('progressMin 负数 → 400 BAD_REQUEST',
    negProg.status === 400 && negProg.json.error?.code === 'BAD_REQUEST' && negProg.json.error?.detail?.field === 'progressMin');
  const overProg = await req('GET', '/api/books?progressMax=101', null, { noToken: true });
  check('progressMax 超过 100 → 400 BAD_REQUEST',
    overProg.status === 400 && overProg.json.error?.code === 'BAD_REQUEST' && overProg.json.error?.detail?.field === 'progressMax');
  const reversedProg = await req('GET', '/api/books?progressMin=80&progressMax=20', null, { noToken: true });
  check('progressMin 大于 progressMax → 400 BAD_REQUEST',
    reversedProg.status === 400 && reversedProg.json.error?.code === 'BAD_REQUEST'
    && reversedProg.json.error?.detail?.hint?.includes('不能大于'));
  const emptyProg = await req('GET', '/api/books?progressMin=', null, { noToken: true });
  check('progressMin 空字符串 → 400 BAD_REQUEST',
    emptyProg.status === 400 && emptyProg.json.error?.code === 'BAD_REQUEST' && emptyProg.json.error?.detail?.field === 'progressMin');

  // R025：sort 白名单（未知字段与单独 "-" 拒绝，合法 -progress 倒序仍可用）
  const badSort = await req('GET', '/api/books?sort=bogus', null, { noToken: true });
  check('未知 sort 字段 → 400 BAD_REQUEST',
    badSort.status === 400 && badSort.json.error?.code === 'BAD_REQUEST'
    && badSort.json.error?.detail?.field === 'sort'
    && String(badSort.json.error?.detail?.hint || '').includes('progress'));
  const dashSort = await req('GET', '/api/books?sort=-', null, { noToken: true });
  check('单独 "-" 的 sort → 400 BAD_REQUEST',
    dashSort.status === 400 && dashSort.json.error?.code === 'BAD_REQUEST'
    && dashSort.json.error?.detail?.field === 'sort');
  const descProgSort = await req('GET', '/api/books?pageSize=200&sort=-progress', null, { noToken: true });
  const descProgValues = (descProgSort.json.data?.items || []).map(b => b.progress).filter(v => typeof v === 'number');
  check('合法 -progress 倒序仍可用',
    descProgSort.status === 200 && envelope(descProgSort)
    && descProgValues.length >= 2
    && descProgValues.every((v, i) => i === 0 || descProgValues[i - 1] >= v));

  // R027：PATCH rating 必须是 0-5 的有限数字（允许小数）；非法值拒绝且不写账本
  const ratingTarget = bookByPath(items, '深空信标 - 陆星河') || items[0];
  if (ratingTarget) {
    const ratingBase = await req('GET', '/api/books/' + encodeURIComponent(ratingTarget.id), null, { noToken: true });
    const seededRating = await req('PATCH', '/api/books/' + encodeURIComponent(ratingTarget.id),
      { _rev: ratingBase.json.data._rev, rating: 3, clientRequestId: 'conf-rating-seed-' + Date.now() });
    check('PATCH rating 合法基线 3 写入成功', envelope(seededRating) && seededRating.json.data?.rating === 3);
    const ratingRev = seededRating.json.data?._rev;

    const negativeRating = await req('PATCH', '/api/books/' + encodeURIComponent(ratingTarget.id),
      { _rev: ratingRev, rating: -1, clientRequestId: 'conf-rating-neg-' + Date.now() });
    check('PATCH rating 负数 → 400 BAD_REQUEST（detail 带原值与范围）',
      negativeRating.status === 400 && negativeRating.json.error?.code === 'BAD_REQUEST'
      && negativeRating.json.error?.detail?.field === 'rating'
      && negativeRating.json.error?.detail?.value === -1
      && String(negativeRating.json.error?.detail?.hint || '').includes('0-5'));

    const overRating = await req('PATCH', '/api/books/' + encodeURIComponent(ratingTarget.id),
      { _rev: ratingRev, rating: 6, clientRequestId: 'conf-rating-over-' + Date.now() });
    check('PATCH rating 超过 5 → 400 BAD_REQUEST（detail 带原值与范围）',
      overRating.status === 400 && overRating.json.error?.code === 'BAD_REQUEST'
      && overRating.json.error?.detail?.field === 'rating'
      && overRating.json.error?.detail?.value === 6
      && String(overRating.json.error?.detail?.hint || '').includes('0-5'));

    const stringRating = await req('PATCH', '/api/books/' + encodeURIComponent(ratingTarget.id),
      { _rev: ratingRev, rating: '4.5', clientRequestId: 'conf-rating-str-' + Date.now() });
    check('PATCH rating 字符串 → 400 BAD_REQUEST（detail 带原值与范围）',
      stringRating.status === 400 && stringRating.json.error?.code === 'BAD_REQUEST'
      && stringRating.json.error?.detail?.field === 'rating'
      && stringRating.json.error?.detail?.value === '4.5'
      && String(stringRating.json.error?.detail?.hint || '').includes('0-5'));

    const afterBadRating = await req('GET', '/api/books/' + encodeURIComponent(ratingTarget.id), null, { noToken: true });
    check('非法 rating 被拒后原评分与 _rev 不变',
      afterBadRating.json.data?.rating === 3 && afterBadRating.json.data?._rev === ratingRev);

    const decimalRating = await req('PATCH', '/api/books/' + encodeURIComponent(ratingTarget.id),
      { _rev: ratingRev, rating: 4.5, clientRequestId: 'conf-rating-dec-' + Date.now() });
    check('PATCH rating 合法小数 4.5 写入成功', envelope(decimalRating) && decimalRating.json.data?.rating === 4.5);
    const readBackRating = await req('GET', '/api/books/' + encodeURIComponent(ratingTarget.id), null, { noToken: true });
    check('rating 4.5 读回一致', readBackRating.json.data?.rating === 4.5);
  } else {
    check('PATCH rating 合法基线 3 写入成功', false, '书单为空，无书可写评分');
    check('PATCH rating 负数 → 400 BAD_REQUEST（detail 带原值与范围）', false, '同上');
    check('PATCH rating 超过 5 → 400 BAD_REQUEST（detail 带原值与范围）', false, '同上');
    check('PATCH rating 字符串 → 400 BAD_REQUEST（detail 带原值与范围）', false, '同上');
    check('非法 rating 被拒后原评分与 _rev 不变', false, '同上');
    check('PATCH rating 合法小数 4.5 写入成功', false, '同上');
    check('rating 4.5 读回一致', false, '同上');
  }

  // R028：PATCH 写入字段按 book.schema.json 校验（枚举/唯一字符串数组/字符串/可空字符串）；
  // 非法值一律 400 且不写账本，合法组合仍可写入。
  const schemaTarget = bookByPath(items, '深空信标 - 陆星河') || items[0];
  const schemaFields = ['titleSource', 'openWith', 'categoryIds', 'tags', 'isbn', 'title', 'author', 'statusId'];
  const sameBookFields = (a, b, fields) => fields.every(k => JSON.stringify(a?.[k]) === JSON.stringify(b?.[k]));
  if (schemaTarget) {
    const schemaBase = await req('GET', '/api/books/' + encodeURIComponent(schemaTarget.id), null, { noToken: true });
    const schemaBefore = schemaBase.json.data;
    const schemaRev = schemaBefore?._rev;

    const badTitleSource = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id),
      { _rev: schemaRev, titleSource: 'guess', clientRequestId: 'conf-schema-ts-' + Date.now() });
    check('PATCH titleSource 非法枚举 → 400 BAD_REQUEST（detail 带字段/原值/约束）',
      badTitleSource.status === 400 && badTitleSource.json.error?.code === 'BAD_REQUEST'
      && badTitleSource.json.error?.detail?.field === 'titleSource'
      && badTitleSource.json.error?.detail?.value === 'guess'
      && String(badTitleSource.json.error?.detail?.hint || '').includes('filename'));

    const badOpenWith = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id),
      { _rev: schemaRev, openWith: 'kindle', clientRequestId: 'conf-schema-ow-' + Date.now() });
    check('PATCH openWith 非法枚举 → 400 BAD_REQUEST（detail 带字段/原值/约束）',
      badOpenWith.status === 400 && badOpenWith.json.error?.code === 'BAD_REQUEST'
      && badOpenWith.json.error?.detail?.field === 'openWith'
      && badOpenWith.json.error?.detail?.value === 'kindle'
      && String(badOpenWith.json.error?.detail?.hint || '').includes('weread-web'));

    const badCategories = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id),
      { _rev: schemaRev, categoryIds: '文学', clientRequestId: 'conf-schema-cat-' + Date.now() });
    check('PATCH categoryIds 非数组 → 400 BAD_REQUEST（detail 带字段/原值/约束）',
      badCategories.status === 400 && badCategories.json.error?.code === 'BAD_REQUEST'
      && badCategories.json.error?.detail?.field === 'categoryIds'
      && badCategories.json.error?.detail?.value === '文学'
      && String(badCategories.json.error?.detail?.hint || '').includes('字符串数组'));

    const duplicateTags = ['联调', '联调'];
    const badTags = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id),
      { _rev: schemaRev, tags: duplicateTags, clientRequestId: 'conf-schema-tag-' + Date.now() });
    check('PATCH tags 重复项 → 400 BAD_REQUEST（detail 带字段/原值/约束）',
      badTags.status === 400 && badTags.json.error?.code === 'BAD_REQUEST'
      && badTags.json.error?.detail?.field === 'tags'
      && JSON.stringify(badTags.json.error?.detail?.value) === JSON.stringify(duplicateTags)
      && String(badTags.json.error?.detail?.hint || '').includes('唯一'));

    const badIsbn = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id),
      { _rev: schemaRev, isbn: 9787536692930, clientRequestId: 'conf-schema-isbn-' + Date.now() });
    check('PATCH isbn 非字符串 → 400 BAD_REQUEST（detail 带字段/原值/约束）',
      badIsbn.status === 400 && badIsbn.json.error?.code === 'BAD_REQUEST'
      && badIsbn.json.error?.detail?.field === 'isbn'
      && badIsbn.json.error?.detail?.value === 9787536692930
      && String(badIsbn.json.error?.detail?.hint || '').includes('字符串'));

    const badTitle = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id),
      { _rev: schemaRev, title: 42, clientRequestId: 'conf-schema-title-' + Date.now() });
    check('PATCH title 非字符串/非 null → 400 BAD_REQUEST（detail 带字段/原值/约束）',
      badTitle.status === 400 && badTitle.json.error?.code === 'BAD_REQUEST'
      && badTitle.json.error?.detail?.field === 'title'
      && badTitle.json.error?.detail?.value === 42
      && String(badTitle.json.error?.detail?.hint || '').includes('字符串或 null'));

    const badStatus = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id),
      { _rev: schemaRev, statusId: 123, clientRequestId: 'conf-schema-status-' + Date.now() });
    check('PATCH statusId 非字符串/非 null → 400 BAD_REQUEST（detail 带字段/原值/约束）',
      badStatus.status === 400 && badStatus.json.error?.code === 'BAD_REQUEST'
      && badStatus.json.error?.detail?.field === 'statusId'
      && badStatus.json.error?.detail?.value === 123
      && String(badStatus.json.error?.detail?.hint || '').includes('字符串或 null'));

    const afterBadFields = await req('GET', '/api/books/' + encodeURIComponent(schemaTarget.id), null, { noToken: true });
    check('非法字段全部被拒后账本字段与 _rev 不变',
      afterBadFields.json.data?._rev === schemaRev
      && sameBookFields(afterBadFields.json.data, schemaBefore, schemaFields));

    const legalPatch = {
      _rev: schemaRev,
      titleSource: 'manual',
      openWith: 'weread-web',
      categoryIds: ['文学', '小说'],
      tags: ['联调', '精读'],
      isbn: '9787536692930',
      title: '深空信标（校订）',
      author: null,
      statusId: schemaBefore.statusId,
      clientRequestId: 'conf-schema-legal-' + Date.now()
    };
    const legal = await req('PATCH', '/api/books/' + encodeURIComponent(schemaTarget.id), legalPatch);
    check('PATCH 合法组合字段写入成功',
      envelope(legal) && legal.json.data?._rev === schemaRev + 1
      && sameBookFields(legal.json.data, legalPatch, ['titleSource', 'openWith', 'categoryIds', 'tags', 'isbn', 'title', 'author']));

    const readBack = await req('GET', '/api/books/' + encodeURIComponent(schemaTarget.id), null, { noToken: true });
    check('合法组合字段读回一致',
      readBack.json.data?._rev === schemaRev + 1
      && sameBookFields(readBack.json.data, legalPatch, ['titleSource', 'openWith', 'categoryIds', 'tags', 'isbn', 'title', 'author']));
  } else {
    check('PATCH titleSource 非法枚举 → 400 BAD_REQUEST（detail 带字段/原值/约束）', false, '书单为空，无书可写');
    check('PATCH openWith 非法枚举 → 400 BAD_REQUEST（detail 带字段/原值/约束）', false, '同上');
    check('PATCH categoryIds 非数组 → 400 BAD_REQUEST（detail 带字段/原值/约束）', false, '同上');
    check('PATCH tags 重复项 → 400 BAD_REQUEST（detail 带字段/原值/约束）', false, '同上');
    check('PATCH isbn 非字符串 → 400 BAD_REQUEST（detail 带字段/原值/约束）', false, '同上');
    check('PATCH title 非字符串/非 null → 400 BAD_REQUEST（detail 带字段/原值/约束）', false, '同上');
    check('PATCH statusId 非字符串/非 null → 400 BAD_REQUEST（detail 带字段/原值/约束）', false, '同上');
    check('非法字段全部被拒后账本字段与 _rev 不变', false, '同上');
    check('PATCH 合法组合字段写入成功', false, '同上');
    check('合法组合字段读回一致', false, '同上');
  }

  // R035：PATCH categoryIds 同步写 categoryProvenance —— 形状、folder/manual 判定、
  // 移除清理、非 categoryIds PATCH 不碰、既有来源（尤其 manual）不被自动流程改写、reconcile 不覆盖。
  {
    const provTarget = bookByPath(items, '占位书');
    const isIso = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
    const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!provTarget) {
      for (const name of ['R035 清空 categoryIds 时 provenance 一起清空',
        'R035 PATCH 后每个分类都有 {source, at} 且 at 为 ISO8601',
        'R035 文件夹线索一致记 folder、其余记 manual',
        'R035 不改 categoryIds 的 PATCH 不动 provenance',
        'R035 既有分类来源保留（manual 不被改写）',
        'R035 移除分类同步清 provenance、新分类记 manual',
        'R035 扫描 reconcile 不覆盖 categoryIds/categoryProvenance']) {
        check(name, false, 'fixture 里没有 03-占位/占位书 - 云端只有.epub');
      }
    } else {
      const provBase = (await req('GET', '/api/books/' + encodeURIComponent(provTarget.id), null, { noToken: true })).json.data;
      const folder = String(provBase.path).split(/[\\/]/)[0];
      const reset = await req('PATCH', '/api/books/' + encodeURIComponent(provTarget.id),
        { _rev: provBase._rev, categoryIds: [], clientRequestId: 'conf-prov-reset-' + Date.now() });
      check('R035 清空 categoryIds 时 provenance 一起清空',
        envelope(reset) && sameJson(reset.json.data?.categoryProvenance, {}));

      const added = await req('PATCH', '/api/books/' + encodeURIComponent(provTarget.id),
        { _rev: reset.json.data?._rev, categoryIds: [folder, '自定义分类'], clientRequestId: 'conf-prov-add-' + Date.now() });
      const prov1 = added.json.data?.categoryProvenance || {};
      check('R035 PATCH 后每个分类都有 {source, at} 且 at 为 ISO8601',
        envelope(added)
        && sameJson(Object.keys(prov1).sort(), [folder, '自定义分类'].sort())
        && isIso(prov1[folder]?.at) && isIso(prov1['自定义分类']?.at),
        prov1);
      check('R035 文件夹线索一致记 folder、其余记 manual',
        prov1[folder]?.source === 'folder' && prov1['自定义分类']?.source === 'manual', prov1);

      const touchedTags = await req('PATCH', '/api/books/' + encodeURIComponent(provTarget.id),
        { _rev: added.json.data?._rev, tags: ['prov-untouched'], clientRequestId: 'conf-prov-tags-' + Date.now() });
      check('R035 不改 categoryIds 的 PATCH 不动 provenance',
        envelope(touchedTags) && sameJson(touchedTags.json.data?.categoryProvenance, prov1));

      const resaved = await req('PATCH', '/api/books/' + encodeURIComponent(provTarget.id),
        { _rev: touchedTags.json.data?._rev, categoryIds: [folder, '自定义分类'], clientRequestId: 'conf-prov-keep-' + Date.now() });
      check('R035 既有分类来源保留（manual 不被改写）',
        envelope(resaved) && sameJson(resaved.json.data?.categoryProvenance, prov1));

      const removed = await req('PATCH', '/api/books/' + encodeURIComponent(provTarget.id),
        { _rev: resaved.json.data?._rev, categoryIds: ['自定义分类', '新分类'], clientRequestId: 'conf-prov-remove-' + Date.now() });
      const prov2 = removed.json.data?.categoryProvenance || {};
      check('R035 移除分类同步清 provenance、新分类记 manual',
        envelope(removed)
        && !(folder in prov2)
        && sameJson(prov2['自定义分类'], prov1['自定义分类'])
        && prov2['新分类']?.source === 'manual' && isIso(prov2['新分类']?.at),
        prov2);

      const rescan = await req('POST', '/api/scans', { mode: 'metadata' }, { origin: 'http://127.0.0.1:8752' });
      if (rescan.json.data?.jobId) await waitJob(rescan.json.data.jobId, 60000);
      const afterScan = (await req('GET', '/api/books/' + encodeURIComponent(provTarget.id), null, { noToken: true })).json.data;
      check('R035 扫描 reconcile 不覆盖 categoryIds/categoryProvenance',
        rescan.json.data?.jobId
        && sameJson(afterScan?.categoryIds, removed.json.data?.categoryIds)
        && sameJson(afterScan?.categoryProvenance, prov2),
        afterScan && { categoryIds: afterScan.categoryIds, categoryProvenance: afterScan.categoryProvenance });
      // 收尾复位：本节开头断言过《占位书》分类为空，别把污染留给后面的用例
      await req('PATCH', '/api/books/' + encodeURIComponent(provTarget.id),
        { _rev: afterScan?._rev, categoryIds: [], clientRequestId: 'conf-prov-cleanup-' + Date.now() });
    }
  }

  // 4) 状态四档是数据不是枚举
  check('settings 返回 statuses 四档', Array.isArray(s.json.data?.statuses) && s.json.data.statuses.length === 4
    && s.json.data.statuses.every(x => x.id && x.name));

  // 4-a) 一条阅读记录只能被一本持有：重复本抢同一 readerBookId 时，只留一个 confirmed
  const hsJob = await req('POST', '/api/scans', { mode: 'local-hash' }, { origin: 'http://127.0.0.1:8752' });
  if (envelope(hsJob) && hsJob.json.data?.jobId) await waitJob(hsJob.json.data.jobId, 60000);
  const claimItems = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data?.items || [];
  const claims = new Map();
  for (const b of claimItems) {
    if (!b.readerBookId) continue;
    if (!claims.has(b.readerBookId)) claims.set(b.readerBookId, []);
    claims.get(b.readerBookId).push(b);
  }
  const shared = [...claims.entries()].filter(([, g]) => g.length > 1);
  if (shared.length) {
    const [rid, g] = shared[0];
    const winners = g.filter(b => b.linkState === 'confirmed');
    const losers = g.filter(b => b.linkState !== 'confirmed');
    check('重复本抢同一阅读记录 → 只有一个 confirmed', winners.length === 1, { rid, states: g.map(b => b.linkState) });
    check('被抢的那本降 conflict 并指向赢家',
      losers.length >= 1 && losers.every(b => b.linkState === 'conflict' && b.linkEvidence?.conflictWith === winners[0]?.id));
  } else {
    check('重复本抢同一阅读记录 → 只有一个 confirmed', false, '沙箱里没有两本抢同一 readerBookId');
    check('被抢的那本降 conflict 并指向赢家', false, '同上');
  }

  // 4-b) 阅读状态可增删改名改色；删在用档必须给迁移目标，不留孤儿
  const stBase = (await req('GET', '/api/settings', null, { noToken: true })).json.data || {};
  const stList = stBase.statuses || [];
  check('settings 带 statusUsage（删档前要知道几本在用）', stBase.statusUsage && typeof stBase.statusUsage === 'object');
  const sFirst = stList[0], sSecond = stList[1];
  const stBook = claimItems[0];
  if (sFirst && sSecond && stBook) {
    const pb = await req('PATCH', '/api/books/' + encodeURIComponent(stBook.id),
      { _rev: stBook._rev, statusId: sFirst.id, clientRequestId: 'conf-st-1-' + Date.now() });
    check('书可以打上阅读状态', envelope(pb) && pb.json.data.statusId === sFirst.id);
    const renamed = await req('PATCH', '/api/settings', {
      statuses: stList.map((x, i) => (i === 0 ? { id: x.id, name: x.name + '改', color: '#123456' } : x)),
      clientRequestId: 'conf-st-2-' + Date.now()
    });
    check('状态表可改名 / 改色', envelope(renamed) && renamed.json.data.updated.statuses[0].name === sFirst.name + '改'
      && renamed.json.data.updated.statuses[0].color === '#123456');
    const noMig = await req('PATCH', '/api/settings', {
      statuses: stList.filter(x => x.id !== sFirst.id), clientRequestId: 'conf-st-3-' + Date.now()
    });
    check('删在用状态不给迁移 → 400 STATUS_IN_USE',
      noMig.status === 400 && noMig.json.error?.detail?.reason === 'STATUS_IN_USE');
    const withMig = await req('PATCH', '/api/settings', {
      statuses: stList.filter(x => x.id !== sFirst.id),
      statusMigration: { [sFirst.id]: sSecond.id },
      clientRequestId: 'conf-st-4-' + Date.now()
    });
    const moved = await req('GET', '/api/books/' + encodeURIComponent(stBook.id), null, { noToken: true });
    check('删档带迁移 → 书被搬走，不留孤儿',
      envelope(withMig) && withMig.json.data.statusMigration?.migrated >= 1 && moved.json.data?.statusId === sSecond.id);
    await req('PATCH', '/api/settings', { statuses: stList, clientRequestId: 'conf-st-5-' + Date.now() });
    check('状态表可恢复原样（增删可逆）',
      (await req('GET', '/api/settings', null, { noToken: true })).json.data?.statuses?.length === stList.length);
  } else {
    check('书可以打上阅读状态', false, '缺状态或书');
    check('状态表可改名 / 改色', false, '同上');
    check('删在用状态不给迁移 → 400 STATUS_IN_USE', false, '同上');
    check('删档带迁移 → 书被搬走，不留孤儿', false, '同上');
    check('状态表可恢复原样（增删可逆）', false, '同上');
  }

  // 4-c) R036 人工关联：确认 / 改认 / 解绑 / 占用拒绝 / 版本锁 / 幂等 / 鉴权
  {
    const fresh = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data?.items || [];
    // 书名可能被前面的 PATCH 测试改过，按 fixture 路径认书更稳。
    const target = bookByPath(fresh, '深空信标 - 陆星河');
    const other = bookByPath(fresh, '深空信标II 静默边界');
    const isIso = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
    if (target && other) {
      const linkPath = (bookId) => '/api/books/' + encodeURIComponent(bookId) + '/link';
      const noTok = await req('POST', linkPath(target.id),
        { readerBookId: 'rb-002', _rev: target._rev, clientRequestId: 'conf-link-auth-' + Date.now() },
        { noToken: true });
      check('R036 link 缺 token → UNAUTHORIZED', noTok.status === 401 && noTok.json.error?.code === 'UNAUTHORIZED');

      const missing = await req('POST', linkPath(target.id),
        { _rev: target._rev, clientRequestId: 'conf-link-missing-' + Date.now() });
      check('R036 link 缺 readerBookId → 400 BAD_REQUEST',
        missing.status === 400 && missing.json.error?.code === 'BAD_REQUEST'
        && missing.json.error?.detail?.field === 'readerBookId');

      const empty = await req('POST', linkPath(target.id),
        { readerBookId: '', _rev: target._rev, clientRequestId: 'conf-link-empty-' + Date.now() });
      check('R036 link 空字符串 readerBookId → 400 BAD_REQUEST',
        empty.status === 400 && empty.json.error?.code === 'BAD_REQUEST'
        && empty.json.error?.detail?.field === 'readerBookId');

      const badRev = await req('POST', linkPath(target.id),
        { readerBookId: 'rb-002', _rev: '1', clientRequestId: 'conf-link-revtype-' + Date.now() });
      check('R036 link 非整数 _rev → 400 BAD_REQUEST',
        badRev.status === 400 && badRev.json.error?.code === 'BAD_REQUEST'
        && badRev.json.error?.detail?.field === '_rev');

      const staleRev = await req('POST', linkPath(target.id),
        { readerBookId: 'rb-002', _rev: target._rev - 1, clientRequestId: 'conf-link-stale-' + Date.now() });
      check('R036 link 过期 _rev → 409 REV_CONFLICT',
        staleRev.status === 409 && staleRev.json.error?.code === 'REV_CONFLICT');

      const ghost = await req('POST', linkPath(target.id),
        { readerBookId: 'rb-not-exist', _rev: target._rev, clientRequestId: 'conf-link-ghost-' + Date.now() });
      check('R036 link 不存在的阅读器记录 → 400 BAD_REQUEST',
        ghost.status === 400 && ghost.json.error?.code === 'BAD_REQUEST'
        && ghost.json.error?.detail?.field === 'readerBookId');

      // 确认建议：深空信标 → rb-002（此前是 suggested，不自动落库）
      const confirmId = 'conf-link-confirm-' + Date.now();
      const confirmed = await req('POST', linkPath(target.id),
        { readerBookId: 'rb-002', _rev: target._rev, clientRequestId: confirmId });
      const linked = confirmed.json.data;
      check('R036 人工确认建议 → confirmed + user-confirmed 证据',
        envelope(confirmed) && linked?.linkState === 'confirmed' && linked?.readerBookId === 'rb-002'
        && linked?.linkEvidence?.kind === 'user-confirmed' && linked?.linkEvidence?.action === 'link'
        && isIso(linked?.linkEvidence?.at), linked && { linkState: linked.linkState, evidence: linked.linkEvidence });
      const revAfterConfirm = linked?._rev;

      // 幂等：同一 clientRequestId 回放首次结果，不再升版本
      const replay = await req('POST', linkPath(target.id),
        { readerBookId: 'rb-002', _rev: target._rev, clientRequestId: confirmId });
      check('R036 link 同 clientRequestId 幂等（版本不再升）',
        replay.json.data?._rev === revAfterConfirm && replay.json.data?.updatedAt === linked?.updatedAt,
        { first: revAfterConfirm, replay: replay.json.data?._rev });

      // 目标被 confirmed 占用 → 拒绝且双方账本不变
      const otherBefore = (await req('GET', '/api/books/' + encodeURIComponent(other.id), null, { noToken: true })).json.data;
      const occupied = await req('POST', linkPath(other.id),
        { readerBookId: 'rb-002', _rev: otherBefore._rev, clientRequestId: 'conf-link-occupied-' + Date.now() });
      check('R036 目标已被 confirmed 占用 → 400 + detail.conflictWith',
        occupied.status === 400 && occupied.json.error?.code === 'BAD_REQUEST'
        && occupied.json.error?.detail?.conflictWith === target.id, occupied.json.error);
      const otherAfter = (await req('GET', '/api/books/' + encodeURIComponent(other.id), null, { noToken: true })).json.data;
      const targetAfter = (await req('GET', '/api/books/' + encodeURIComponent(target.id), null, { noToken: true })).json.data;
      check('R036 占用拒绝时双方账本均不改',
        otherAfter._rev === otherBefore._rev && otherAfter.linkState === otherBefore.linkState
        && otherAfter.readerBookId === otherBefore.readerBookId
        && targetAfter._rev === revAfterConfirm && targetAfter.linkState === 'confirmed');

      // 明确解绑：null 不受阅读器可用性影响，写持久证据
      const unbound = await req('POST', linkPath(target.id),
        { readerBookId: null, _rev: targetAfter._rev, clientRequestId: 'conf-link-unbind-' + Date.now() });
      check('R036 人工解绑 → unmatched + 持久证据',
        envelope(unbound) && unbound.json.data.linkState === 'unmatched'
        && unbound.json.data.readerBookId === null
        && unbound.json.data.linkEvidence?.kind === 'user-confirmed'
        && unbound.json.data.linkEvidence?.action === 'unlink', unbound.json.data && unbound.json.data.linkEvidence);

      // 重新扫描不得把明确解绑的词条自动连回
      const rescan = await req('POST', '/api/scans', { mode: 'metadata' }, { origin: 'http://127.0.0.1:8752' });
      if (envelope(rescan) && rescan.json.data?.jobId) await waitJob(rescan.json.data.jobId, 60000);
      const afterRescan = (await req('GET', '/api/books/' + encodeURIComponent(target.id), null, { noToken: true })).json.data;
      check('R036 明确解绑后重扫仍 unmatched（不自动连回）',
        afterRescan.linkState === 'unmatched' && afterRescan.readerBookId === null
        && afterRescan.linkEvidence?.action === 'unlink',
        { linkState: afterRescan.linkState, readerBookId: afterRescan.readerBookId, evidence: afterRescan.linkEvidence });
    } else {
      for (const name of [
        'R036 link 缺 token → UNAUTHORIZED',
        'R036 link 缺 readerBookId → 400 BAD_REQUEST',
        'R036 link 空字符串 readerBookId → 400 BAD_REQUEST',
        'R036 link 非整数 _rev → 400 BAD_REQUEST',
        'R036 link 过期 _rev → 409 REV_CONFLICT',
        'R036 link 不存在的阅读器记录 → 400 BAD_REQUEST',
        'R036 人工确认建议 → confirmed + user-confirmed 证据',
        'R036 link 同 clientRequestId 幂等（版本不再升）',
        'R036 目标已被 confirmed 占用 → 400 + detail.conflictWith',
        'R036 占用拒绝时双方账本均不改',
        'R036 人工解绑 → unmatched + 持久证据',
        'R036 明确解绑后重扫仍 unmatched（不自动连回）'
    ]) check(name, false, '缺 02-技术/深空信标 - 陆星河.epub 或 深空信标II 静默边界 - 陆星河.epub');
    }
  }

  // 5) scans/current 带 jobId（前端轮询要用）
  const cur = await req('GET', '/api/scans/current', null, { noToken: true });
  check('scans/current 有 jobId + counts', envelope(cur) && 'jobId' in cur.json.data && !!cur.json.data.counts);

  // 6) 删除两段式：preview 必须签票据，execute 只认 ticketId
  const notLocalBook = items.find(b => b.hashState === 'not_local');
  if (notLocalBook) {
    const pv2 = await req('POST', '/api/operations/delete/preview', { ids: [notLocalBook.id] }, { origin: 'http://127.0.0.1:8752' });
    check('占位书删除预检 → NOT_LOCAL 拒绝', pv2.json.data?.items?.[0]?.rejectCode === 'NOT_LOCAL');
  } else {
    check('占位书删除预检 → NOT_LOCAL 拒绝', false, 'fixture 里没有 not_local 书');
  }
  const victim = items.find(b => b.path.includes('z-lib.org'));
  if (victim) {
    const pv3 = await req('POST', '/api/operations/delete/preview', { ids: [victim.id], reason: 'conformance' }, { origin: 'http://127.0.0.1:8752' });
    check('preview 签发 ticketId（不是裸 operationId）',
      envelope(pv3) && !!pv3.json.data.ticketId && pv3.json.data.operationId !== pv3.json.data.ticketId);
    const wrong = await req('POST', '/api/operations/delete/execute',
      { ticketId: pv3.json.data.operationId, clientRequestId: 'conf-wrong-' + Date.now() }, { origin: 'http://127.0.0.1:8752' });
    check('拿 operationId 冒充 ticketId → TARGET_MISSING', wrong.json.error?.code === 'TARGET_MISSING');
  } else {
    check('preview 签发 ticketId（不是裸 operationId）', false, 'fixture 里没有重复本');
    check('拿 operationId 冒充 ticketId → TARGET_MISSING', false, 'fixture 里没有重复本');
  }

  // 7) 深链三件套：?book=&ch=&note=（值来自金库，不是拿进度瞎猜）
  const linked = items.find(b => b.readerBookId === 'rb-001');
  if (linked) {
    const op = await req('POST', '/api/books/' + encodeURIComponent(linked.id) + '/open', { with: 'weread-web' });
    const dl = op.json.data?.deepLink || '';
    check('weread-web 深链含 book/ch/note', /^\?book=rb-001&ch=\d+&note=n-001-/.test(dl), dl);
    check('深链同时给绝对 url（前端直接 window.open）', String(op.json.data?.url || '').startsWith('http'));
    const opLocal = await req('POST', '/api/books/' + encodeURIComponent(linked.id) + '/open', { with: 'reader' });
    check('本地打开只回路径、不代启动进程', envelope(opLocal) && !!opLocal.json.data.localPath && opLocal.json.data.launched === false);
    // with 枚举校验：未知值 / 空字符串 / 非字符串都必须在分支前拒绝，且不返回任何打开载荷
    const badWiths = [
      { label: '未知值', value: 'kindle' },
      { label: '空字符串', value: '' },
      { label: '非字符串', value: 123 }
    ];
    for (const c of badWiths) {
      const badWith = await req('POST', '/api/books/' + encodeURIComponent(linked.id) + '/open', { with: c.value });
      check('open with ' + c.label + ' → 400 BAD_REQUEST（detail 带字段/原值/枚举，不回打开载荷）',
        badWith.status === 400 && badWith.json.error?.code === 'BAD_REQUEST'
        && badWith.json.error?.detail?.field === 'with'
        && badWith.json.error?.detail?.value === c.value
        && String(badWith.json.error?.detail?.hint || '').includes('weread-web')
        && !('data' in badWith.json));
    }
  } else {
    check('weread-web 深链含 book/ch/note', false, '没有关联到 rb-001 的书');
    check('深链同时给绝对 url（前端直接 window.open）', false, '同上');
    check('本地打开只回路径、不代启动进程', false, '同上');
    for (const label of ['未知值', '空字符串', '非字符串']) {
      check('open with ' + label + ' → 400 BAD_REQUEST（detail 带字段/原值/枚举，不回打开载荷）', false, '没有关联到 rb-001 的书');
    }
  }
  const nl = items.find(b => b.hashState === 'not_local');
  if (nl) {
    const badOpen = await req('POST', '/api/books/' + encodeURIComponent(nl.id) + '/open', { with: 'reader' });
    check('占位书本地打开 → NOT_LOCAL（不是「不存在」）', badOpen.json.error?.code === 'NOT_LOCAL');
  }

  // 8) ?mock=1 静态可达：mock 响应脚本必须能通过 http 取到，否则 mock 模式在服务下失效
  const mockRes = await new Promise((resolve) => {
    http.get(BASE + '/tests/fixtures/mock-api/responses.js', r => {
      let n = 0;
      r.on('data', c => { n += c.length; });
      r.on('end', () => resolve({ status: r.statusCode, bytes: n }));
    }).on('error', () => resolve({ status: 0, bytes: 0 }));
  });
  check('?mock=1 的 mock 脚本静态可达（不再 400 OUT_OF_ROOT）', mockRes.status === 200 && mockRes.bytes > 500, mockRes);

  // 9) job 提交幂等（R020）：同 clientRequestId 回放首次 jobId，不重复 create/run
  const scanId = 'conf-idem-scan-' + Date.now();
  const scanA = await req('POST', '/api/scans', { mode: 'metadata', clientRequestId: scanId });
  const scanA2 = await req('POST', '/api/scans', { mode: 'metadata', clientRequestId: scanId });
  check('同一扫描 clientRequestId 两次 → 同一 jobId',
    envelope(scanA) && envelope(scanA2) && !!scanA.json.data.jobId && scanA.json.data.jobId === scanA2.json.data.jobId,
    { first: scanA.json.data?.jobId, second: scanA2.json.data?.jobId });
  const scanOther = await req('POST', '/api/scans', { mode: 'metadata', clientRequestId: scanId + '-other' });
  check('不同扫描 clientRequestId → 仍新建 job',
    envelope(scanOther) && !!scanOther.json.data.jobId && scanOther.json.data.jobId !== scanA.json.data.jobId,
    { first: scanA.json.data?.jobId, other: scanOther.json.data?.jobId });

  const verifyBook = items.find(b => b.bytesLocal) || items[0];
  let verifyJobId = null;
  if (verifyBook) {
    const verifyId = 'conf-idem-verify-' + Date.now();
    const verifyA = await req('POST', '/api/books/' + encodeURIComponent(verifyBook.id) + '/verify', { clientRequestId: verifyId });
    const verifyB = await req('POST', '/api/books/' + encodeURIComponent(verifyBook.id) + '/verify', { clientRequestId: verifyId });
    verifyJobId = verifyA.json.data?.jobId || null;
    check('同一 verify clientRequestId 两次 → 同一 jobId',
      envelope(verifyA) && envelope(verifyB) && !!verifyA.json.data.jobId && verifyA.json.data.jobId === verifyB.json.data.jobId,
      { first: verifyA.json.data?.jobId, second: verifyB.json.data?.jobId });
  } else {
    check('同一 verify clientRequestId 两次 → 同一 jobId', false, '书单为空，无书可校验');
  }

  const dupId = 'conf-idem-dup-' + Date.now();
  const dupA = await req('POST', '/api/duplicates/scan', { clientRequestId: dupId });
  const dupB = await req('POST', '/api/duplicates/scan', { clientRequestId: dupId });
  check('同一 duplicates clientRequestId 两次 → 同一 jobId',
    envelope(dupA) && envelope(dupB) && !!dupA.json.data.jobId && dupA.json.data.jobId === dupB.json.data.jobId,
    { first: dupA.json.data?.jobId, second: dupB.json.data?.jobId });

  // 10) R031：bge 批量 embed —— N 本未缓存只发 N 次 embed，整批只卸载 1 次。
  // 断言只绑 Ollama provider HTTP 协议（/api/embed、/api/generate keep_alive）与降级结果，
  // 不绑私有函数名或内部文件组织。
  {
    const embedRequests = [];
    const unloadRequests = [];
    let mockFail = false;
    const mock = http.createServer((mreq, mres) => {
      let buf = '';
      mreq.on('data', c => { buf += c; });
      mreq.on('end', () => {
        let body = {};
        try { body = JSON.parse(buf || '{}'); } catch (_) {}
        const reply = (status, payload) => {
          mres.writeHead(status, { 'Content-Type': 'application/json' });
          mres.end(JSON.stringify(payload));
        };
        if (mreq.url === '/api/embed') {
          embedRequests.push(body);
          if (mockFail) return reply(500, { error: 'mock model down' });
          const vec = new Array(8).fill(0);
          vec[embedRequests.length % 8] = 1;
          return reply(200, { embeddings: [vec] });
        }
        if (mreq.url === '/api/generate') {
          unloadRequests.push(body);
          return reply(200, { done: true });
        }
        reply(404, {});
      });
    });
    await new Promise(r => mock.listen(0, '127.0.0.1', r));
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbs-r031-'));
    const prevBase = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:' + mock.address().port;
    const requireSrc = createRequire(import.meta.url);
    const { scheduler, MODELS } = requireSrc('../../src/server/modelScheduler.js');
    const duplicate = requireSrc('../../src/server/duplicate.js');
    const cfg = { paths: { CACHE_DIR: cacheDir } };
    const titles = ['批量一号', '批量二号', '批量三号', '批量四号', '批量五号'];
    const books = titles.map((t, i) => ({ id: 'r031-' + i, path: 'x/' + t + '.epub', title: t, author: '作者' + i }));
    try {
      await duplicate.findDuplicates(cfg, books);
      check('R031 批量：N 本未缓存 → embed 请求数 = N', embedRequests.length === titles.length, { embed: embedRequests.length });
      check('R031 批量：整批只 1 次卸载（keep_alive:0，模型 bge-m3）',
        unloadRequests.length === 1 && unloadRequests[0].keep_alive === 0 && unloadRequests[0].model === MODELS.embed,
        unloadRequests);
      check('R031 批量：批内 embed 不以 keep_alive:0 即卸',
        embedRequests.every(r => r.keep_alive !== 0), embedRequests.map(r => r.keep_alive));

      await duplicate.findDuplicates(cfg, books);
      check('R031 缓存命中：再跑不重复 embed、不多卸载',
        embedRequests.length === titles.length && unloadRequests.length === 1,
        { embed: embedRequests.length, unload: unloadRequests.length });

      const beforeFail = { embed: embedRequests.length, unload: unloadRequests.length };
      mockFail = true;
      const degraded = await duplicate.findDuplicates(cfg, [{ id: 'r031-fail', path: 'x/新书.epub', title: '未缓存新书', author: '作者' }]);
      mockFail = false;
      check('R031 模型不可用 → 明确降级 MODEL_UNAVAILABLE（不说「没有重复」）',
        degraded.degraded?.code === 'MODEL_UNAVAILABLE' && !!degraded.degraded?.reason, degraded.degraded);
      check('R031 异常路径仍执行最终卸载',
        embedRequests.length === beforeFail.embed + 1 && unloadRequests.length === beforeFail.unload + 1,
        { embed: embedRequests.length, unload: unloadRequests.length });

      const singleBefore = { embed: embedRequests.length, unload: unloadRequests.length };
      const vec = await scheduler.embed('单本仍可用');
      check('R031 单本 embed 接口保留可用（1 次 embed + 1 次卸载）',
        Array.isArray(vec) && embedRequests.length === singleBefore.embed + 1 && unloadRequests.length === singleBefore.unload + 1);

      scheduler.reset();
      const beforeCancel = { embed: embedRequests.length, unload: unloadRequests.length };
      const pending = scheduler.embedBatch(['取消一号', '取消二号', '取消三号']);
      scheduler.cancelAll();
      let cancelErr = null;
      try { await pending; } catch (e) { cancelErr = e; }
      scheduler.reset();
      check('R031 批内取消 → 抛 CANCELED 且仍执行一次最终卸载',
        cancelErr?.code === 'CANCELED' && unloadRequests.length === beforeCancel.unload + 1,
        { code: cancelErr?.code, unload: unloadRequests.length - beforeCancel.unload });
    } finally {
      mock.close();
      if (prevBase === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = prevBase;
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  }

  // 10-b) job 公开行为：服务端模型不可达时 duplicate-scan 明确降级，不伪装成「没有重复」。
  // 契约隔离服务默认 OLLAMA_BASE_URL=http://127.0.0.1:9（scripts/run-contract-service.mjs）。
  const degradePost = await req('POST', '/api/duplicates/scan', { clientRequestId: 'conf-dup-degrade-' + Date.now() });
  if (degradePost.json.data?.jobId) {
    const degradeJob = await waitJob(degradePost.json.data.jobId, 120000);
    check('R031 duplicate-scan 模型不可用 → job.result.degraded.code = MODEL_UNAVAILABLE',
      degradeJob?.status === 'done' && degradeJob.result?.degraded?.code === 'MODEL_UNAVAILABLE',
      degradeJob?.result?.degraded || degradeJob?.status);
  } else {
    check('R031 duplicate-scan 模型不可用 → job.result.degraded.code = MODEL_UNAVAILABLE', false, degradePost.json);
  }

  // 收尾：等非模型 job 落地再退出，免得与下一遍的扫描在账本上互相踩（duplicates 会等模型，不阻塞）
  for (const id of [scanA.json.data?.jobId, scanOther.json.data?.jobId, verifyJobId]) {
    if (id) await waitJob(id, 15000);
  }

  // R034：只断言公开 scans/verify/job 和 Book 状态；属性与锁仅构造沙箱输入。
  if (process.platform === 'win32') {
    const fixtureRoot = path.resolve('tests/fixtures/book');
    if (path.resolve(s.json.data.BOOK_DIR) !== fixtureRoot) throw new Error('R034 只允许沙箱 fixture');
    const localBook = (await req('GET', '/api/books?pageSize=200')).json.data.items.find(b => b.bytesLocal);
    const fixturePath = path.resolve(fixtureRoot, localBook.path);
    if (!fixturePath.startsWith(fixtureRoot + path.sep)) throw new Error('R034 fixture 越界');
    const setOffline = () => execFileSync('attrib.exe', ['+O', fixturePath]);
    const scanMode = async mode => {
      const posted = await req('POST', '/api/scans', { mode });
      return waitJob(posted.json.data.jobId, 60000);
    };
    let lock;
    try {
      setOffline();
      await scanMode('metadata');
      const metadataBook = (await req('GET', '/api/books/' + localBook.id)).json.data;
      check('R034 metadata 保留 Offline 占位，清除旧 hash',
        metadataBook.hashState === 'not_local' && !metadataBook.bytesLocal && !metadataBook.contentHash);
      const local = await scanMode('local-hash');
      const skipped = local.result?.items?.find(i => i.id === localBook.path);
      check('R034 local-hash 跳过占位，无 hydrate 尝试',
        local.status === 'done' && skipped?.skipped && skipped.hashState === 'not_local' && !skipped.hydrateAttempted, skipped);
      const full = await scanMode('full');
      const hydrated = full.result?.items?.find(i => i.id === localBook.path);
      check('R034 full 是 full-verify，逐本报告 hydrated 与 hashed',
        full.status === 'done' && full.type === 'full-verify' && hydrated?.outcome === 'hydrated'
        && hydrated.hydrateAttempted && hydrated.hydrated && /^[a-f0-9]{64}$/.test(hydrated.contentHash)
        && full.result.items.some(i => i.outcome === 'hashed'), hydrated);
      const fullBook = (await req('GET', '/api/books/' + localBook.id)).json.data;
      check('R034 hydrate 后 Book 字节/hash 状态同步落库',
        fullBook.bytesLocal && fullBook.hashState === 'verified' && fullBook.contentHash === hydrated?.contentHash);
      setOffline();
      // 不重扫：verify 必须重新检查属性，不能信旧的 bytesLocal=true。
      const singlePost = await req('POST', '/api/books/' + localBook.id + '/verify', {});
      const single = await waitJob(singlePost.json.data.jobId, 60000);
      check('R034 单本 verify 检查当前占位，hydrate 后 hash 与原字节一致',
        single.status === 'done' && single.result?.outcome === 'hydrated'
        && single.result.contentHash === hydrated?.contentHash, single.result);
      setOffline();
      lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '$s=[IO.File]::Open($env:MYBOOKSHELF_LOCK_PATH,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None); try { [Console]::WriteLine("locked"); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null } finally { $s.Dispose() }'],
      { env: { ...process.env, MYBOOKSHELF_LOCK_PATH: fixturePath }, stdio: ['pipe', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('沙箱锁初始化超时')), 10000);
        lock.once('error', e => { clearTimeout(timer); reject(e); });
        lock.once('exit', code => { clearTimeout(timer); reject(new Error('沙箱锁提前退出: ' + code)); });
        lock.stdout.once('data', () => { clearTimeout(timer); resolve(); });
      });
      const failedBatch = await scanMode('full');
      const failedFile = failedBatch.result?.items?.find(i => i.id === localBook.path);
      check('R034 hydrate 失败逐本回报，其余文件继续 hash，job 不整批失败',
        failedBatch.status === 'done' && failedFile?.outcome === 'failed'
        && failedFile.hydrateAttempted && failedFile.error?.code === 'HYDRATE_FAILED'
        && failedBatch.result.items.some(i => i.outcome === 'hashed'), failedFile);
      check('R034 零字节占位 full 后仍 not_local，不伪报 hydrated',
        failedBatch.result?.items?.some(i => i.outcome === 'not_local' && i.skipped && !i.hydrated));
    } finally {
      if (lock && lock.exitCode === null) {
        const exited = new Promise(resolve => lock.once('exit', resolve));
        lock.stdin.end('\n');
        await exited;
      }
      execFileSync('attrib.exe', ['-O', fixturePath]);
      await scanMode('local-hash');
    }
  }

  // R047（D42）：format=unknown 的存量账本条目软隐藏——不进 items/total/facets，
  // 账本文件不删不动；白名单加回该扩展名并重扫后恢复可见。
  {
    const DEFAULT_SCAN_EXTENSIONS = ['.epub', '.pdf', '.mobi', '.azw3', '.fb2', '.md', '.txt', '.docx', '.rtf', '.html'];
    const r047AuditDir = fs.readdirSync(path.resolve('.sandbox/audit'))
      .map(name => path.resolve('.sandbox/audit', name))
      .find(dir => fs.existsSync(path.join(dir, 'runtime-token'))
        && fs.readFileSync(path.join(dir, 'runtime-token'), 'utf8') === TOKEN);
    if (!r047AuditDir) throw new Error('R047 软隐藏用例必须由 scripts/run-contract-service.mjs 启动隔离服务');
    const seedId = 'r047-unknown-seed';
    const seedFile = path.join(r047AuditDir, 'ledger', 'books', seedId + '.json');
    const seedAt = new Date().toISOString();
    fs.writeFileSync(seedFile, JSON.stringify({
      id: seedId, path: path.join('01-文学', '封面.jpg'), format: 'unknown', title: '封面', author: null,
      titleSource: 'filename', hashState: 'unverified', contentHash: null, bytesLocal: true,
      statusId: null, categoryIds: [], categoryProvenance: {}, tags: [], suggestedCategories: [],
      readerBookId: null, linkState: 'unmatched', linkEvidence: { kind: 'none', detail: '', at: seedAt },
      openWith: 'reader', size: 1, mtime: seedAt, ino: '0', _rev: 1, schemaVersion: 1,
      createdAt: seedAt, updatedAt: seedAt
    }));
    const hiddenList = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data;
    check('R047 软隐藏：unknown 存量条目不进 items',
      !(hiddenList.items || []).some(b => b.id === seedId), hiddenList.total);
    const hiddenFacetSum = Object.values(hiddenList.facets?.hashState || {}).reduce((a, n) => a + n, 0);
    check('R047 软隐藏：total 与 facets 计数不含 unknown 存量条目',
      hiddenList.total === hiddenList.items.length && hiddenFacetSum === hiddenList.total,
      { total: hiddenList.total, facetSum: hiddenFacetSum });
    check('R047 软隐藏：账本文件不删不动', fs.existsSync(seedFile));

    const allowJpg = await req('PATCH', '/api/settings',
      { scanExtensions: DEFAULT_SCAN_EXTENSIONS.concat('.jpg'), clientRequestId: 'conf-ext-jpg-' + Date.now() },
      { origin: 'http://127.0.0.1:8752' });
    const restoreScan = await req('POST', '/api/scans', { mode: 'metadata' }, { origin: 'http://127.0.0.1:8752' });
    if (restoreScan.json.data?.jobId) await waitJob(restoreScan.json.data.jobId, 60000);
    const restoredList = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data;
    const restoredSeed = (restoredList.items || []).find(b => b.id === seedId);
    check('R047 白名单加回 .jpg 并重扫后条目恢复可见',
      envelope(allowJpg) && !!restoredSeed, { patchStatus: allowJpg.status, found: !!restoredSeed });
    check('R047 恢复后 format 按真实扩展名更新（不再是 unknown）',
      restoredSeed?.format === 'jpg', restoredSeed && restoredSeed.format);

    // 收尾（只在沙箱）：白名单复位默认，清掉本用例种入/重扫产生的 jpg 账本条目，再重扫回默认口径
    await req('PATCH', '/api/settings',
      { scanExtensions: DEFAULT_SCAN_EXTENSIONS, clientRequestId: 'conf-ext-clean-' + Date.now() },
      { origin: 'http://127.0.0.1:8752' });
    const booksDir = path.join(r047AuditDir, 'ledger', 'books');
    for (const name of fs.readdirSync(booksDir)) {
      const fp = path.join(booksDir, name);
      try {
        const entry = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (String(entry.path || '').toLowerCase().endsWith('.jpg')) fs.unlinkSync(fp);
      } catch (_) { /* 坏文件跳过 */ }
    }
    const cleanScan = await req('POST', '/api/scans', { mode: 'metadata' }, { origin: 'http://127.0.0.1:8752' });
    if (cleanScan.json.data?.jobId) await waitJob(cleanScan.json.data.jobId, 60000);
  }

  // R051（D43）：GET /api/books facets 双口径——categories/tags 全局统计不受筛选影响，
  // statusId/hashState 仍随当前筛选集，同书同名去重、一书多标签各 +1、0 不输出、unknown 不计入。
  {
    const r051AuditDir = fs.readdirSync(path.resolve('.sandbox/audit'))
      .map(name => path.resolve('.sandbox/audit', name))
      .find(dir => fs.existsSync(path.join(dir, 'runtime-token'))
        && fs.readFileSync(path.join(dir, 'runtime-token'), 'utf8') === TOKEN);
    if (!r051AuditDir) throw new Error('R051 用例必须由 scripts/run-contract-service.mjs 启动隔离服务');
    const allBefore = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data;
    const booksBefore = allBefore.items || [];
    check('R051 前置：沙箱至少有 2 本可见书用于双口径验证', booksBefore.length >= 2, booksBefore.length);
    const b1 = booksBefore[0];
    const b2 = booksBefore[1];
    const orig1 = { statusId: b1.statusId, categoryIds: b1.categoryIds || [], tags: b1.tags || [] };
    const orig2 = { statusId: b2.statusId, categoryIds: b2.categoryIds || [], tags: b2.tags || [] };
    const catShared = 'R051共享分类';
    const catOnly1 = 'R051独有分类';
    const tagMultiA = 'R051标签A';
    const tagMultiB = 'R051标签B';
    const ghostName = 'R051不存在的名称';
    const unknownId = 'r051-unknown-facet-seed';
    const unknownFile = path.join(r051AuditDir, 'ledger', 'books', unknownId + '.json');
    const unknownCat = 'R051隐藏分类';
    const unknownTag = 'R051隐藏标签';
    const dupId = 'r051-dup-facet-seed';
    const dupFile = path.join(r051AuditDir, 'ledger', 'books', dupId + '.json');
    const dupCat = 'R051同书重复分类';
    const dupTag = 'R051同书重复标签';
    const seedAt = new Date().toISOString();
    try {
      const p1 = await req('PATCH', '/api/books/' + encodeURIComponent(b1.id), {
        _rev: b1._rev,
        statusId: 'reading',
        categoryIds: [catShared, catOnly1],
        tags: [tagMultiA, tagMultiB],
        clientRequestId: 'r051-b1-' + Date.now()
      }, { origin: 'http://127.0.0.1:8752' });
      const p2 = await req('PATCH', '/api/books/' + encodeURIComponent(b2.id), {
        _rev: b2._rev,
        statusId: 'want',
        categoryIds: [catShared],
        tags: [tagMultiA],
        clientRequestId: 'r051-b2-' + Date.now()
      }, { origin: 'http://127.0.0.1:8752' });
      check('R051 准备数据：两本书分类与标签写入成功', p1.status === 200 && p2.status === 200, { p1: p1.status, p2: p2.status });

      // 种入一条 format=unknown 的存量账本，确认 D42 软隐藏下不进 facets.categories/tags
      fs.writeFileSync(unknownFile, JSON.stringify({
        id: unknownId, path: path.join('01-文学', 'r051-hidden.jpg'), format: 'unknown', title: 'r051隐藏项', author: null,
        titleSource: 'filename', hashState: 'unverified', contentHash: null, bytesLocal: true,
        statusId: 'reading', categoryIds: [unknownCat, catShared], categoryProvenance: {}, tags: [unknownTag, tagMultiA],
        suggestedCategories: [], readerBookId: null, linkState: 'unmatched', linkEvidence: { kind: 'none', detail: '', at: seedAt },
        openWith: 'reader', size: 1, mtime: seedAt, ino: '0', _rev: 1, schemaVersion: 1,
        createdAt: seedAt, updatedAt: seedAt
      }));
      // 种入一条同书含重复分类/标签的存量账本，验证按书去重只计一次
      fs.writeFileSync(dupFile, JSON.stringify({
        id: dupId, path: path.join('01-文学', 'r051-dup.epub'), format: 'epub', title: 'r051重复测试书', author: null,
        titleSource: 'filename', hashState: 'unverified', contentHash: null, bytesLocal: true,
        statusId: 'want', categoryIds: [dupCat, dupCat], categoryProvenance: {}, tags: [dupTag, dupTag],
        suggestedCategories: [], readerBookId: null, linkState: 'unmatched', linkEvidence: { kind: 'none', detail: '', at: seedAt },
        openWith: 'reader', size: 1, mtime: seedAt, ino: '0', _rev: 1, schemaVersion: 1,
        createdAt: seedAt, updatedAt: seedAt
      }));

      const base = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data;
      const baseCats = base.facets?.categories || {};
      const baseTags = base.facets?.tags || {};
      check('R051 按书去重与多标签计数：共享分类=2、独有分类=1、同书重复=1、标签A=2、标签B=1',
        baseCats[catShared] === 2 && baseCats[catOnly1] === 1
          && baseCats[dupCat] === 1 && baseTags[dupTag] === 1
          && baseTags[tagMultiA] === 2 && baseTags[tagMultiB] === 1,
        { categories: baseCats, tags: baseTags });
      check('R051 0本不输出键：账本里不存在的名称不出现在 categories/tags',
        !Object.prototype.hasOwnProperty.call(baseCats, ghostName)
          && !Object.prototype.hasOwnProperty.call(baseTags, ghostName),
        { categories: baseCats, tags: baseTags });
      check('R051 D42联动：format=unknown 存量条目不进 categories/tags',
        !Object.prototype.hasOwnProperty.call(baseCats, unknownCat)
          && !Object.prototype.hasOwnProperty.call(baseTags, unknownTag)
          && baseCats[catShared] === 2 && baseTags[tagMultiA] === 2,
        { categories: baseCats, tags: baseTags });

      const sameMap = (a, b) => JSON.stringify(Object.entries(a || {}).sort()) === JSON.stringify(Object.entries(b || {}).sort());
      const filterQueries = [
        'q=' + encodeURIComponent(tagMultiB),
        'statusId=reading',
        'hashState=' + encodeURIComponent(b1.hashState || 'verified'),
        'categoryIds=' + encodeURIComponent(catOnly1),
        'tags=' + encodeURIComponent(tagMultiB),
        'progressMin=99'
      ];
      let allFiltersStable = true;
      let anyTotalChanged = false;
      let anyStatusFacetChanged = false;
      let anyHashFacetChanged = false;
      const filterDetails = [];
      for (const qs of filterQueries) {
        const filtered = (await req('GET', '/api/books?pageSize=200&' + qs, null, { noToken: true })).json.data;
        const catsSame = sameMap(filtered.facets?.categories, baseCats);
        const tagsSame = sameMap(filtered.facets?.tags, baseTags);
        if (!catsSame || !tagsSame) allFiltersStable = false;
        if (filtered.total < base.total) anyTotalChanged = true;
        if (!sameMap(filtered.facets?.statusId, base.facets?.statusId)) anyStatusFacetChanged = true;
        if (!sameMap(filtered.facets?.hashState, base.facets?.hashState)) anyHashFacetChanged = true;
        filterDetails.push({ qs, total: filtered.total, baseTotal: base.total, catsSame, tagsSame });
      }
      check('R051 全局口径：带 q/statusId/hashState/categoryIds/tags/progressMin 筛选时 categories/tags 不变且筛选集确实缩小',
        allFiltersStable && anyTotalChanged, filterDetails);
      check('R051 旧口径不破：facets.statusId 与 facets.hashState 仍随筛选集变化',
        anyStatusFacetChanged && anyHashFacetChanged,
        { anyStatusFacetChanged, anyHashFacetChanged });
    } finally {
      if (fs.existsSync(unknownFile)) fs.unlinkSync(unknownFile);
      if (fs.existsSync(dupFile)) fs.unlinkSync(dupFile);
      const latestList = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data.items || [];
      const cur1 = latestList.find(x => x.id === b1.id);
      const cur2 = latestList.find(x => x.id === b2.id);
      if (cur1) {
        await req('PATCH', '/api/books/' + encodeURIComponent(cur1.id), {
          _rev: cur1._rev, statusId: orig1.statusId, categoryIds: orig1.categoryIds, tags: orig1.tags,
          clientRequestId: 'r051-restore1-' + Date.now()
        }, { origin: 'http://127.0.0.1:8752' });
      }
      if (cur2) {
        await req('PATCH', '/api/books/' + encodeURIComponent(cur2.id), {
          _rev: cur2._rev, statusId: orig2.statusId, categoryIds: orig2.categoryIds, tags: orig2.tags,
          clientRequestId: 'r051-restore2-' + Date.now()
        }, { origin: 'http://127.0.0.1:8752' });
      }
    }
  }

  // R033：公开 HTTP/job 契约 + 沙箱快照产物。通过 runtime token 确认隔离目录，拒绝碰真实配置。
  const auditRoot = path.resolve('.sandbox/audit');
  const auditDir = fs.readdirSync(auditRoot).map(name => path.join(auditRoot, name))
    .find(dir => fs.existsSync(path.join(dir, 'runtime-token'))
      && fs.readFileSync(path.join(dir, 'runtime-token'), 'utf8') === TOKEN);
  if (!auditDir) throw new Error('R033 必须由 scripts/run-contract-service.mjs 启动隔离服务');

  // R052（D44）：metadata 扫描对 filename 存量条目回填新规则解析结果，manual 来源原样不动。
  {
    const initialBooks = (await req('GET', '/api/books?pageSize=200')).json.data.items;
    const fnTarget = initialBooks.find(b => String(b.path || '').includes('星河挽歌 - 林晚舟 (z-lib.org).epub'));
    const manualTarget = initialBooks.find(b => String(b.path || '').includes('深空信标 - 陆星河.epub'));
    if (!fnTarget || !manualTarget) {
      check('R052 存量回填与 manual 保护契约前置样本存在', false, { fn: !!fnTarget, manual: !!manualTarget });
    } else {
      const fnBookFile = path.join(auditDir, 'ledger', 'books', fnTarget.id + '.json');
      const origFnJson = fs.readFileSync(fnBookFile, 'utf8');
      const origManual = { title: manualTarget.title, author: manualTarget.author, titleSource: manualTarget.titleSource };
      try {
        const dirtyRecord = JSON.parse(origFnJson);
        dirtyRecord.title = '星河挽歌 (z-lib.org) (2018, xjdcn)';
        dirtyRecord.author = null;
        dirtyRecord.titleSource = 'filename';
        fs.writeFileSync(fnBookFile, JSON.stringify(dirtyRecord, null, 2), 'utf8');

        const patchManual = await req('PATCH', '/api/books/' + encodeURIComponent(manualTarget.id), {
          _rev: manualTarget._rev,
          title: '深空信标-人工定名',
          author: '陆星河-手改',
          titleSource: 'manual'
        });
        check('R052 预置 manual 条目通过 PATCH 落库', envelope(patchManual) && patchManual.json.data.titleSource === 'manual');

        const scanJob = await req('POST', '/api/scans', { mode: 'metadata' }, { origin: 'http://127.0.0.1:8752' });
        check('R052 触发 metadata 扫描回填返回 jobId', envelope(scanJob) && !!scanJob.json.data.jobId);
        let jobDone = false;
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          const jr = await req('GET', '/api/jobs/' + encodeURIComponent(scanJob.json.data.jobId));
          if (jr.json.data?.status === 'done') { jobDone = true; break; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        check('R052 metadata 扫描回填 job 完成', jobDone);

        const afterBooks = (await req('GET', '/api/books?pageSize=200')).json.data.items;
        const afterFn = afterBooks.find(b => b.id === fnTarget.id);
        const afterManual = afterBooks.find(b => b.id === manualTarget.id);
        check('R052 filename 存量脏条目扫描后被回填为新规则 title/author',
          afterFn?.title === '星河挽歌' && afterFn?.author === '林晚舟' && afterFn?.titleSource === 'filename',
          afterFn);
        check('R052 manual 条目扫描后 title/author/titleSource 原样不动',
          afterManual?.title === '深空信标-人工定名' && afterManual?.author === '陆星河-手改' && afterManual?.titleSource === 'manual',
          afterManual);
      } finally {
        fs.writeFileSync(fnBookFile, origFnJson, 'utf8');
        const latestBooks = (await req('GET', '/api/books?pageSize=200')).json.data.items;
        const latestManual = latestBooks.find(b => b.id === manualTarget.id);
        if (latestManual) {
          await req('PATCH', '/api/books/' + encodeURIComponent(manualTarget.id), {
            _rev: latestManual._rev,
            title: origManual.title,
            author: origManual.author,
            titleSource: origManual.titleSource
          });
        }
      }
    }
  }

  // R056（D46）：加书守门员 GET /api/books/gatekeep 契约（路由不被 :id 吞、三态、参数校验、sizeEqual、零副作用）
  {
    const booksBeforeRes = await req('GET', '/api/books?pageSize=200');
    const booksBefore = booksBeforeRes.json.data;
    const scanBefore = (await req('GET', '/api/scans/current')).json.data;
    const ledgerBooksDir = path.join(auditDir, 'ledger', 'books');
    const ledgerFilesBefore = fs.readdirSync(ledgerBooksDir).filter(name => name.endsWith('.json')).length;
    const jobsDir = path.join(auditDir, 'jobs');
    const jobsBefore = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).length : 0;

    const sampleBook = booksBefore.items.find(b => b.path && b.title && typeof b.size === 'number');
    const sampleFilename = sampleBook ? path.basename(sampleBook.path) : '深空信标 - 陆星河.epub';

    const existsRes = await req('GET', '/api/books/gatekeep?name=' + encodeURIComponent(sampleFilename), null, { noToken: true });
    check('R056 路由未被 /api/books/:id 吞，返回 200 且带 verdict 与 checkedAt',
      existsRes.status === 200 && envelope(existsRes) && typeof existsRes.json.data?.verdict === 'string' && !!existsRes.json.data?.checkedAt,
      existsRes.json);
    check('R056 已有书文件名原样传入判 exists 且 matches 含该书 id 与 reason=same-key',
      existsRes.json.data?.verdict === 'exists'
      && Array.isArray(existsRes.json.data?.matches)
      && existsRes.json.data.matches.some(item => item.id === sampleBook?.id && item.reason === 'same-key'),
      existsRes.json.data);

    const suspectedName = `${sampleBook.title} 导读 - 陌生作者.epub`;
    const suspectedRes = await req('GET', '/api/books/gatekeep?name=' + encodeURIComponent(suspectedName), null, { noToken: true });
    check('R056 键不等但书名子串命中判 suspected',
      suspectedRes.status === 200 && envelope(suspectedRes)
      && suspectedRes.json.data?.verdict === 'suspected'
      && suspectedRes.json.data.matches.some(item => item.id === sampleBook.id && item.reason === 'title-like'),
      suspectedRes.json.data);

    const freeName = '完全不存在的虚构书名XYZ98765 - 虚构作者ABC.epub';
    const freeRes = await req('GET', '/api/books/gatekeep?name=' + encodeURIComponent(freeName), null, { noToken: true });
    check('R056 不相关书名判 free 且 matches=[]、matchTotal=0',
      freeRes.status === 200 && envelope(freeRes)
      && freeRes.json.data?.verdict === 'free'
      && Array.isArray(freeRes.json.data?.matches)
      && freeRes.json.data.matches.length === 0
      && freeRes.json.data.matchTotal === 0,
      freeRes.json.data);

    const sizeMatchRes = await req('GET', `/api/books/gatekeep?name=${encodeURIComponent(sampleFilename)}&size=${sampleBook.size}`, null, { noToken: true });
    const sizeDiffRes = await req('GET', `/api/books/gatekeep?name=${encodeURIComponent(sampleFilename)}&size=${sampleBook.size + 12345}`, null, { noToken: true });
    const freeSameSizeRes = await req('GET', `/api/books/gatekeep?name=${encodeURIComponent(freeName)}&size=${sampleBook.size}`, null, { noToken: true });
    const matchedWithSameSize = sizeMatchRes.json.data?.matches?.find(item => item.id === sampleBook.id);
    const matchedWithDiffSize = sizeDiffRes.json.data?.matches?.find(item => item.id === sampleBook.id);
    check('R056 sizeEqual 仅在字节数相等项为 true 且不改变 verdict',
      matchedWithSameSize?.sizeEqual === true
      && matchedWithDiffSize?.sizeEqual === false
      && sizeDiffRes.json.data?.verdict === 'exists'
      && freeSameSizeRes.json.data?.verdict === 'free',
      { matchedWithSameSize, matchedWithDiffSize, freeVerdict: freeSameSizeRes.json.data?.verdict });

    const missingNameRes = await req('GET', '/api/books/gatekeep', null, { noToken: true });
    const blankNameRes = await req('GET', '/api/books/gatekeep?name=%20%20%20', null, { noToken: true });
    const longNameRes = await req('GET', '/api/books/gatekeep?name=' + encodeURIComponent('a'.repeat(301)), null, { noToken: true });
    check('R056 name 缺失/纯空白/超 300 字符均返回 400 BAD_REQUEST 且 detail.field=name',
      [missingNameRes, blankNameRes, longNameRes].every(
        r => r.status === 400 && r.json?.error?.code === 'BAD_REQUEST' && r.json?.error?.detail?.field === 'name'
      ),
      { missing: missingNameRes.json, blank: blankNameRes.json, long: longNameRes.json });

    const negSizeRes = await req('GET', '/api/books/gatekeep?name=test.epub&size=-1', null, { noToken: true });
    const floatSizeRes = await req('GET', '/api/books/gatekeep?name=test.epub&size=12.5', null, { noToken: true });
    check('R056 size 负数或小数返回 400 BAD_REQUEST 且 detail.field=size',
      [negSizeRes, floatSizeRes].every(
        r => r.status === 400 && r.json?.error?.code === 'BAD_REQUEST' && r.json?.error?.detail?.field === 'size'
      ),
      { neg: negSizeRes.json, float: floatSizeRes.json });

    const emptySizeRes = await req('GET', '/api/books/gatekeep?name=test.epub&size=', null, { noToken: true });
    check('R058 size 空串返回 400 BAD_REQUEST 且 detail.field=size',
      emptySizeRes.status === 400 && emptySizeRes.json?.error?.code === 'BAD_REQUEST' && emptySizeRes.json?.error?.detail?.field === 'size',
      emptySizeRes.json);

    const booksAfter = (await req('GET', '/api/books?pageSize=200')).json.data;
    const scanAfter = (await req('GET', '/api/scans/current')).json.data;
    const ledgerFilesAfter = fs.readdirSync(ledgerBooksDir).filter(name => name.endsWith('.json')).length;
    const jobsAfter = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).length : 0;
    const revsSame = booksBefore.total === booksAfter.total
      && booksBefore.items.length === booksAfter.items.length
      && booksBefore.items.every(before => {
        const after = booksAfter.items.find(x => x.id === before.id);
        return after && after._rev === before._rev;
      });
    check('R056 零副作用：books total/_rev、current job、账本文件数均不变',
      revsSame && scanBefore.jobId === scanAfter.jobId && ledgerFilesBefore === ledgerFilesAfter && jobsBefore === jobsAfter,
      {
        totalBefore: booksBefore.total,
        totalAfter: booksAfter.total,
        scanJobBefore: scanBefore.jobId,
        scanJobAfter: scanAfter.jobId,
        ledgerFilesBefore,
        ledgerFilesAfter,
        jobsBefore,
        jobsAfter
      });
  }

  // R057（D47）：readingPartnerDir 配置绑定 + GET /api/partner/outputs 只读契约测试
  {
    const fixturePartnerDir = path.resolve('tests/fixtures/partner');
    const snapshotFilesRecursive = (dirPath) => {
      const rows = [];
      const walk = (cur) => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) {
            const st = fs.statSync(full);
            rows.push(`${path.relative(dirPath, full)}|${st.mtimeMs}|${st.size}`);
          }
        }
      };
      walk(dirPath);
      return rows.sort();
    };

    const settingsBefore = (await req('GET', '/api/settings', null, { noToken: true })).json.data;
    check('R057 GET /api/settings 包含 readingPartnerDir 字段',
      typeof settingsBefore.readingPartnerDir === 'string',
      { readingPartnerDir: settingsBefore.readingPartnerDir });

    // R062（D58）：全新沙箱未绑定产出目录时，公开契约要求 available=false、items=[]，不得渲染成「0 份产出」
    const unboundOutputs = await req('GET', '/api/partner/outputs', null, { noToken: true });
    check('R062 未绑定 readingPartnerDir 时 GET /api/partner/outputs 返回 200、available=false、items=[]',
      settingsBefore.readingPartnerDir === ''
      && unboundOutputs.status === 200 && envelope(unboundOutputs)
      && unboundOutputs.json.data?.available === false
      && Array.isArray(unboundOutputs.json.data?.items) && unboundOutputs.json.data.items.length === 0,
      { status: unboundOutputs.status, data: unboundOutputs.json.data });

    const origPartnerDir = settingsBefore.readingPartnerDir;
    const badMissing = await req('PATCH', '/api/settings', {
      readingPartnerDir: path.join(auditDir, '__r057_nonexistent_partner__')
    });
    const afterMissing = (await req('GET', '/api/settings', null, { noToken: true })).json.data.readingPartnerDir;
    check('R057 PATCH /api/settings 传不存在目录返回 400 BAD_REQUEST 且原绑定不变',
      badMissing.status === 400
      && badMissing.json.error?.code === 'BAD_REQUEST'
      && afterMissing === origPartnerDir,
      { status: badMissing.status, error: badMissing.json.error, afterMissing });

    const badOverlapBook = await req('PATCH', '/api/settings', {
      readingPartnerDir: settingsBefore.BOOK_DIR
    });
    const afterOverlapBook = (await req('GET', '/api/settings', null, { noToken: true })).json.data.readingPartnerDir;
    check('R057 PATCH /api/settings 与 BOOK_DIR 重叠返回 400 BAD_REQUEST 且不覆盖',
      badOverlapBook.status === 400
      && badOverlapBook.json.error?.code === 'BAD_REQUEST'
      && afterOverlapBook === origPartnerDir,
      { status: badOverlapBook.status, error: badOverlapBook.json.error, afterOverlapBook });

    const badOverlapReader = await req('PATCH', '/api/settings', {
      readingPartnerDir: settingsBefore.readerDataDirectory
    });
    const afterOverlapReader = (await req('GET', '/api/settings', null, { noToken: true })).json.data.readingPartnerDir;
    check('R057 PATCH /api/settings 与 readerDataDirectory 重叠返回 400 BAD_REQUEST 且不覆盖',
      badOverlapReader.status === 400
      && badOverlapReader.json.error?.code === 'BAD_REQUEST'
      && afterOverlapReader === origPartnerDir,
      { status: badOverlapReader.status, error: badOverlapReader.json.error, afterOverlapReader });

    const bindOk = await req('PATCH', '/api/settings', { readingPartnerDir: fixturePartnerDir });
    const settingsBound = (await req('GET', '/api/settings', null, { noToken: true })).json.data;
    check('R057 PATCH /api/settings 绑定沙箱真实产出目录成功且 GET 可读回',
      bindOk.status === 200 && envelope(bindOk)
      && settingsBound.readingPartnerDir === fixturePartnerDir,
      { status: bindOk.status, bound: settingsBound.readingPartnerDir });

    const partnerFilesBefore = snapshotFilesRecursive(fixturePartnerDir);
    const booksBefore = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data;
    const jobsBefore = fs.readdirSync(path.join(auditDir, 'jobs')).length;

    const outputsRes = await req('GET', '/api/partner/outputs', null, { noToken: true });
    const data = outputsRes.json.data || {};
    const boundPrefix = fixturePartnerDir.toLowerCase() + path.sep;
    const allOutputs = (data.items || []).flatMap(it => it.outputs || []);
    const pathsValid = allOutputs.every(o =>
      typeof o.relativePath === 'string' && o.relativePath.includes('/')
      && typeof o.absolutePath === 'string'
      && path.resolve(o.absolutePath).toLowerCase().startsWith(boundPrefix)
      && path.resolve(o.absolutePath) === path.resolve(fixturePartnerDir, o.relativePath)
      && ['summary', 'history', 'state', 'highlight'].includes(o.kind)
    );
    const baiNianItems = (data.items || []).filter(it => it.title === '星河挽歌');
    const sanTiItem = (data.items || []).find(it => it.title.startsWith('深空信标') && !it.title.includes('静默边界'));
    const sanTi2Item = (data.items || []).find(it => it.title === '深空信标II 静默边界');
    check('R057 GET /api/partner/outputs 免 token 返回 available=true、多本同挂、路径合法且 kind 封闭',
      outputsRes.status === 200 && envelope(outputsRes)
      && data.available === true
      && data.boundDirectory === fixturePartnerDir
      && typeof data.scannedAt === 'string'
      && pathsValid
      && baiNianItems.length >= 2
      && baiNianItems.every(it => it.outputs.length === 2 && it.outputs.map(o => o.kind).join(',') === 'summary,history')
      && sanTiItem?.outputs.length === 1 && sanTiItem.outputs[0].kind === 'state'
      && sanTi2Item?.outputs.length === 2 && sanTi2Item.outputs.map(o => o.kind).join(',') === 'state,highlight',
      { total: data.total, unmatchedCount: data.unmatchedCount, items: (data.items || []).map(i => ({ title: i.title, kinds: i.outputs.map(o => o.kind) })) });

    const hasTemplateOrIgnored = allOutputs.some(o =>
      o.name.includes('模板') || o.relativePath.startsWith('01-Skill') || o.name === '00-README.md'
    );
    check('R057 模板与非扫描目录既不进 items 也不计入 unmatchedCount，仅未匹配键进 unmatchedCount',
      !hasTemplateOrIgnored
      && data.unmatchedCount === 3
      && data.total === allOutputs.length,
      { total: data.total, unmatchedCount: data.unmatchedCount, hasTemplateOrIgnored });

    const emptyPartnerDir = path.join(auditDir, 'empty-partner-dir');
    fs.mkdirSync(emptyPartnerDir, { recursive: true });
    const bindEmpty = await req('PATCH', '/api/settings', { readingPartnerDir: emptyPartnerDir });
    const emptyOutputsRes = await req('GET', '/api/partner/outputs', null, { noToken: true });
    const emptyData = emptyOutputsRes.json.data || {};
    check('R057 空目录不含四子目录时返回 available=false、items=[]、total=0 且带 reason',
      bindEmpty.status === 200
      && emptyOutputsRes.status === 200 && envelope(emptyOutputsRes)
      && emptyData.available === false
      && Array.isArray(emptyData.items) && emptyData.items.length === 0
      && emptyData.total === 0
      && typeof emptyData.reason === 'string' && emptyData.reason.length > 0,
      emptyData);

    await req('PATCH', '/api/settings', { readingPartnerDir: fixturePartnerDir });

    const partnerFilesAfter = snapshotFilesRecursive(fixturePartnerDir);
    const booksAfter = (await req('GET', '/api/books?pageSize=200', null, { noToken: true })).json.data;
    const jobsAfter = fs.readdirSync(path.join(auditDir, 'jobs')).length;
    const revsUnchanged = booksBefore.total === booksAfter.total
      && booksBefore.items.every(beforeItem => {
        const afterItem = booksAfter.items.find(x => x.id === beforeItem.id);
        return afterItem && afterItem._rev === beforeItem._rev;
      });
    check('R057 零副作用：fixture 产出目录文件与 mtime 不变、账本 total/_rev 不变、无新增 job',
      JSON.stringify(partnerFilesBefore) === JSON.stringify(partnerFilesAfter)
      && revsUnchanged
      && jobsBefore === jobsAfter,
      {
        filesSame: JSON.stringify(partnerFilesBefore) === JSON.stringify(partnerFilesAfter),
        revsUnchanged,
        jobsBefore,
        jobsAfter
      });
  }

  const snapDir = path.join(auditDir, 'ledger-snapshot');
  fs.mkdirSync(path.join(snapDir, 'books'), { recursive: true });
  // 预置已删除条目及旧快照幽灵：验证下一次写变更触发对账，而不是只追加。
  const deadId = 'r033-deleted-fixture';
  fs.writeFileSync(path.join(auditDir, 'ledger/books', deadId + '.json'), JSON.stringify({
    id: deadId, path: 'deleted.epub', tombstone: true, _rev: 1
  }));
  fs.writeFileSync(path.join(snapDir, 'books', 'obsolete.json'), JSON.stringify({ id: 'obsolete' }));
  const beforeSnap = (await req('GET', '/api/books?pageSize=200')).json.data.items;
  const targetSnap = beforeSnap[0];
  const snapTag = 'r033-snapshot-' + Date.now();
  await req('PATCH', '/api/books/' + targetSnap.id, { _rev: targetSnap._rev, tags: [snapTag] });
  const deadlineSnap = Date.now() + 15000;
  let pushed = null;
  while (Date.now() < deadlineSnap) {
    const records = fs.readdirSync(path.join(auditDir, 'jobs')).map(name => {
      try { return JSON.parse(fs.readFileSync(path.join(auditDir, 'jobs', name), 'utf8')); } catch (_) { return {}; }
    });
    pushed = records.find(j => j.type === 'snapshot-push' && j.status === 'done'
      && fs.existsSync(path.join(snapDir, 'books', targetSnap.id + '.json'))
      && fs.existsSync(path.join(snapDir, 'books', deadId + '.json'))
      && JSON.parse(fs.readFileSync(path.join(snapDir, 'books', targetSnap.id + '.json'), 'utf8')).tags?.includes(snapTag));
    if (pushed) break;
    await new Promise(resolve => setTimeout(resolve, 100)); // 轮询产物条件，非固定等待
  }
  check('R033 主机写后自动 snapshot-push job 完成', !!pushed);
  check('R033 对账镜像清除旧文件，删除条目保留 tombstone',
    !fs.existsSync(path.join(snapDir, 'books', 'obsolete.json'))
      && JSON.parse(fs.readFileSync(path.join(snapDir, 'books', deadId + '.json'), 'utf8')).tombstone === true);
  const primarySnap = (await req('GET', '/api/settings')).json.data.snapshot;
  check('R033 主机 settings 报真实推送时间', primarySnap.loaded && !!primarySnap.lastSyncAt);
  await req('PATCH', '/api/settings', { role: 'secondary' });
  const secondaryBooks = (await req('GET', '/api/books?pageSize=200')).json.data;
  check('R033 副机路径合并保留主机 UUID 与标签，无幽灵书', secondaryBooks.facets.ledgerLoaded
    && secondaryBooks.items.some(b => b.id === targetSnap.id && b.tags.includes(snapTag))
    && !secondaryBooks.items.some(b => b.id === deadId));
  check('R033 副机 settings 报快照实际时间',
    (await req('GET', '/api/settings')).json.data.snapshot.lastSyncAt === primarySnap.lastSyncAt);
  for (const [method, endpoint] of [
    ['PATCH', '/api/settings'], ['PATCH', '/api/books/' + targetSnap.id],
    ['POST', '/api/books/' + targetSnap.id + '/link'],
    ['POST', '/api/scans'], ['POST', '/api/books/' + targetSnap.id + '/verify'],
    ['POST', '/api/duplicates/scan'], ['POST', '/api/reader/validate'],
    ['POST', '/api/operations/delete/preview'], ['POST', '/api/operations/delete/execute'],
    ['POST', '/api/jobs/any/cancel']
  ]) {
    const denied = await req(method, endpoint, {});
    check('R033 副机拒写 ' + method + ' ' + endpoint, denied.json.error?.code === 'READ_ONLY_MODE');
  }
  fs.renameSync(path.join(snapDir, '_meta.json'), path.join(snapDir, '_meta.unavailable'));
  const unavailable = (await req('GET', '/api/books?pageSize=200')).json.data;
  check('R033 缺快照仍有本地文件视图，ledgerLoaded=false',
    unavailable.facets.ledgerLoaded === false && unavailable.items.length > 0
      && unavailable.items.every(b => b.statusId === null && !b.tags.includes(snapTag)));
  const bookSchema = JSON.parse(fs.readFileSync(new URL('../../contract/schemas/book.schema.json', import.meta.url), 'utf8'));
  const minimumRev = bookSchema.properties._rev.minimum;
  check('R033 GET /api/books 缺快照 Book._rev 满足公开 schema 整数最小值',
    unavailable.facets.ledgerLoaded === false && unavailable.items.length > 0
      && unavailable.items.every(book => Number.isInteger(book._rev) && book._rev >= minimumRev),
    { minimum: minimumRev, revisions: unavailable.items.map(book => book._rev) });
  check('R033 缺快照 settings.loaded=false',
    (await req('GET', '/api/settings')).json.data.snapshot.loaded === false);
  fs.renameSync(path.join(snapDir, '_meta.unavailable'), path.join(snapDir, '_meta.json'));
  check('R033 刷新后恢复快照账本', (await req('GET', '/api/books')).json.data.facets.ledgerLoaded === true);
  const secondaryGatekeep = await req('GET', '/api/books/gatekeep?name=' + encodeURIComponent('完全不存在的虚构书名XYZ.epub'), null, { noToken: true });
  check('R056 副机只读模式下 GET /api/books/gatekeep 免 token 正常返回 200',
    secondaryGatekeep.status === 200 && envelope(secondaryGatekeep) && secondaryGatekeep.json.data?.verdict === 'free',
    secondaryGatekeep.json);
  const secondaryPartner = await req('GET', '/api/partner/outputs', null, { noToken: true });
  check('R057 副机只读模式下 GET /api/partner/outputs 免 token 正常返回 200',
    secondaryPartner.status === 200 && envelope(secondaryPartner) && secondaryPartner.json.data?.available === true,
    secondaryPartner.json);

  console.log(`\n契约符合性自测: ${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log('失败项:', JSON.stringify(failures, null, 2));
  process.exit(fail ? 1 : 0);
};

main().catch(e => { console.error('自测崩了:', e); process.exit(1); });
