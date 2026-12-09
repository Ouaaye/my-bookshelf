import { request } from '@playwright/test';

export const BASE = 'http://127.0.0.1:8752';
const ORIGIN = BASE;
const autoDialogPages = new WeakSet();

function enableAutoDialogs(page) {
  if (autoDialogPages.has(page)) return;
  autoDialogPages.add(page);
  page.on('dialog', (dialog) => { dialog.accept().catch(() => {}); });
}

// 打开页面并等应用初始化完成（探活取 token → 设置 → 首屏），
// 别用固定 sleep 猜时间：app.js 初始化完会打 data-app-ready="1"
export async function gotoApp(page, url = '/') {
  enableAutoDialogs(page);
  await page.goto(url);
  await page.waitForFunction(() => document.documentElement.dataset.appReady === '1', null, { timeout: 15_000 });
}

// 默认视图是列表；需要看卡片时显式切过去，别假设首屏就是卡片
export async function showCards(page) {
  await page.getByRole('button', { name: '卡片', exact: true }).click();
  await page.locator('#bookList .book-card').first().waitFor({ state: 'visible' });
}

// PWA：等 service worker 安装完成并接管当前页。
// 离线用例必须先拿到控制权，否则 setOffline 后连页面壳都取不到。
export async function waitForServiceWorker(page) {
  return page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
      });
    }
    return { scope: reg.scope, controlled: !!navigator.serviceWorker.controller };
  });
}

// 后端要 Bearer token 才肯写：token 从 /api/health 响应头拿（和前端同一条路）
export async function openApi() {
  const ctx = await request.newContext({ baseURL: BASE });
  const h = await ctx.get('/api/health');
  if (!h.ok()) throw new Error('后端没起来：/api/health ' + h.status());
  const token = h.headers()['x-bookshelf-token'];
  if (!token) throw new Error('/api/health 没返回 X-BookShelf-Token');
  const write = (method) => async (path, data) => {
    const res = await ctx.fetch(path, {
      method,
      data,
      headers: { Authorization: 'Bearer ' + token, Origin: ORIGIN }
    });
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { status: res.status(), json };
  };
  return {
    ctx,
    token,
    get: async (path) => {
      const res = await ctx.get(path);
      let json = null;
      try { json = await res.json(); } catch (_) {}
      return { status: res.status(), json };
    },
    post: write('POST'),
    patch: write('PATCH'),
    close: () => ctx.dispose()
  };
}

export async function getBooks(api) {
  const r = await api.get('/api/books?pageSize=200');
  if (!r.json || !r.json.ok) throw new Error('拉书单失败：' + JSON.stringify(r.json));
  return r.json.data.items;
}

// job 轮询：Playwright 的 expect.poll 留给断言，这里只等终态
export async function waitJob(api, jobId, ms = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const r = await api.get('/api/jobs/' + encodeURIComponent(jobId));
    const d = r.json && r.json.data;
    if (d && (d.status === 'done' || d.status === 'failed' || d.status === 'canceled')) {
      if (d.status !== 'done') throw new Error(`job ${jobId} 结束状态 ${d.status}: ${JSON.stringify(d.error || d)}`);
      return d;
    }
    if (Date.now() - t0 > ms) throw new Error(`job ${jobId} 超时未结束`);
    await new Promise((res) => setTimeout(res, 250));
  }
}

// 播种：保证沙箱账本里有书、且算过 hash（查重第一层要用）。
// 幂等：已有数据就不重复扫。workers=1，一个进程只播种一次。
let seedPromise = null;
export function seed() {
  if (!seedPromise) seedPromise = runSeed();
  return seedPromise;
}

async function runSeed() {
  const api = await openApi();
  let books = await getBooks(api);

  if (!books.length) {
    const r = await api.post('/api/scans', { mode: 'metadata' });
    if (!r.json || !r.json.ok) throw new Error('元数据扫描没提交成功：' + JSON.stringify(r.json));
    await waitJob(api, r.json.data.jobId);
    books = await getBooks(api);
  }
  if (!books.some((b) => b.contentHash)) {
    const r = await api.post('/api/scans', { mode: 'local-hash' });
    if (!r.json || !r.json.ok) throw new Error('本地内容校验没提交成功：' + JSON.stringify(r.json));
    await waitJob(api, r.json.data.jobId);
    books = await getBooks(api);
  }
  if (!books.length) throw new Error('播种后书单仍为空，fixture 或扫描有问题');
  return { api, books };
}

// 把某一档状态塞给一本书，用于「删在用档必须迁移」的界面测试
export async function setBookStatus(api, bookId, statusId) {
  const books = await getBooks(api);
  const b = books.find((x) => x.id === bookId);
  if (!b) throw new Error('找不到书 ' + bookId);
  const r = await api.patch('/api/books/' + encodeURIComponent(bookId), {
    _rev: b._rev,
    statusId,
    clientRequestId: 'e2e-status-' + Date.now()
  });
  if (!r.json || !r.json.ok) throw new Error('设状态失败：' + JSON.stringify(r.json));
  return r.json.data;
}

// 测试会改状态表，跑完还原成四档默认值，避免污染下一轮
export const DEFAULT_STATUSES = [
  { id: 'want', name: '想读', color: '#4F46E5' },
  { id: 'reading', name: '在读', color: '#EA580C' },
  { id: 'read', name: '读过', color: '#0F6E56' },
  { id: 'reread', name: '值得重读', color: '#7C3AED' }
];

export async function restoreStatuses(api) {
  const cur = await api.get('/api/settings');
  const list = (cur.json && cur.json.data && cur.json.data.statuses) || [];
  const usage = (cur.json && cur.json.data && cur.json.data.statusUsage) || {};
  const keep = new Set(list.map((s) => s.id));
  // 被删掉的档里但凡有书在用，先迁到最先保留的那一档
  const target = DEFAULT_STATUSES.find((s) => keep.has(s.id)) || null;
  const migration = {};
  for (const id of Object.keys(usage)) {
    if (!keep.has(id)) migration[id] = target ? target.id : null;
  }
  const patched = await api.patch('/api/settings', {
    statuses: DEFAULT_STATUSES,
    statusMigration: migration,
    clientRequestId: 'e2e-restore-' + Date.now()
  });

  // teardown 不能静默失败：PATCH 被拒就立刻炸，别把脏状态留给下一个用例
  if (patched.status !== 200 || !patched.json || !patched.json.ok) {
    throw new Error(
      'restoreStatuses 还原失败：PATCH /api/settings ' + patched.status + ' ' + JSON.stringify(patched.json)
    );
  }

  // 回读确认四档默认真的落库了（id/name/color 全对），否则同样算还原失败
  const check = await api.get('/api/settings');
  const restored = (check.json && check.json.data && check.json.data.statuses) || [];
  const mismatch = [];
  if (restored.length !== DEFAULT_STATUSES.length) {
    mismatch.push('档数 ' + restored.length + ' != ' + DEFAULT_STATUSES.length);
  }
  for (let i = 0; i < DEFAULT_STATUSES.length; i++) {
    const want = DEFAULT_STATUSES[i];
    const got = restored[i] || {};
    for (const field of ['id', 'name', 'color']) {
      if (got[field] !== want[field]) {
        mismatch.push('第 ' + (i + 1) + ' 档 ' + field + ' ' + JSON.stringify(got[field]) + ' != ' + JSON.stringify(want[field]));
      }
    }
  }
  if (mismatch.length) {
    throw new Error('restoreStatuses 回读校验失败：' + mismatch.join('；') + '；实际 ' + JSON.stringify(restored));
  }
}
