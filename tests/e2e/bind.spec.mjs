import { test, expect } from '@playwright/test';
import path from 'node:path';
import { seed, getBooks, gotoApp } from './helpers.mjs';

// 首次绑定引导第 3/4 步（R032）：
//   第 3 步轮询 GET /api/scans/current 的四态计数直到扫描收尾；
//   第 4 步展示 status-import 建议，确认才逐本 PATCH 落库，取消不写。
const BOOK_DIR = path.resolve('tests/fixtures/book');
const READER_DIR = path.resolve('tests/fixtures/reader');

let api;
let originalStatuses = new Map();

async function rememberStatuses() {
  const books = await getBooks(api);
  originalStatuses = new Map(books.map((b) => [b.id, b.statusId ?? null]));
}

async function restoreStatuses() {
  const books = await getBooks(api);
  for (const b of books) {
    if (!originalStatuses.has(b.id)) continue;
    const want = originalStatuses.get(b.id);
    if ((b.statusId ?? null) === want) continue;
    const r = await api.patch('/api/books/' + encodeURIComponent(b.id), {
      _rev: b._rev,
      statusId: want,
      clientRequestId: 'e2e-bind-restore-' + Date.now() + '-' + b.id.slice(0, 4)
    });
    if (!r.json || !r.json.ok) throw new Error('还原书状态失败：' + JSON.stringify(r.json));
  }
}

// 走完第 1/2 步，进入第 3 步扫描；返回期间发出的 GET /api/scans/current 状态码列表
async function runBindToStep4(page) {
  const scanPolls = [];
  const bookPatches = [];
  page.on('response', (r) => {
    if (r.request().method() === 'GET' && r.url().includes('/api/scans/current')) scanPolls.push(r.status());
  });
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && /\/api\/books\/[^/]+$/.test(new URL(r.url()).pathname)) bookPatches.push(r.url());
  });

  await gotoApp(page);
  await page.locator('#btnBind').click();
  await expect(page.locator('#bindBookDir')).toBeVisible();
  await page.locator('#bindBookDir').fill(BOOK_DIR);
  await page.locator('#bindStep1Ok').click();
  await expect(page.locator('#bindReaderDir')).toBeVisible();
  await page.locator('#bindReaderDir').fill(READER_DIR);
  await page.locator('#bindStep2Ok').click();

  // 第 4 步出现 = 扫描收尾 + status-import 结果可取
  await expect(page.locator('#bindScanSummary')).toBeVisible({ timeout: 30_000 });
  return { scanPolls, bookPatches };
}

test.describe('首次绑定第 3/4 步', () => {
  test.beforeAll(async () => {
    const s = await seed();
    api = s.api;
    await rememberStatuses();
  });

  test.afterEach(async () => {
    if (api) await restoreStatuses();
  });

  test('第 3 步轮询四态计数，取消后账本一字不改', async ({ page }) => {
    const { scanPolls, bookPatches } = await runBindToStep4(page);

    // 四态计数展示的是 scans/current 的契约字段，不是首个 job 的百分比
    await expect(page.locator('#bindScanSummary')).toContainText(/已校验 \d+ \/ 待重算 \d+ \/ 未校验 \d+ \/ 仅在线 \d+/);
    expect(scanPolls.length, '第 3 步应至少轮询一次 GET /api/scans/current').toBeGreaterThan(0);
    expect(scanPolls.every((s) => s === 200), '每轮四态计数都应 200：' + scanPolls.join(',')).toBe(true);

    // 建议列表来自 readingStatus（星河挽歌 = 阅读完 → 读过）
    const readSug = page.locator('.suggest-item').filter({ hasText: '建议状态：读过' }).first();
    await expect(readSug).toBeVisible();

    const before = await getBooks(api);
    await page.locator('#bindSkip').click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'shelf');

    expect(bookPatches.length, '取消路径不许发任何 PATCH /api/books').toBe(0);
    const after = await getBooks(api);
    const changed = after.filter((b) => {
      const prev = before.find((x) => x.id === b.id);
      return prev && (prev.statusId ?? null) !== (b.statusId ?? null);
    });
    expect(changed, '取消后不应有书的状态被写入：' + JSON.stringify(changed.map((b) => b.title))).toEqual([]);
  });

  test('第 4 步确认只写勾选的那本，未勾选保持原样', async ({ page }) => {
    await runBindToStep4(page);

    const items = page.locator('.suggest-item');
    await expect(items.first()).toBeVisible();

    // 只留「读过」这条勾选，其余全部取消
    const checked = page.locator('.suggest-item input[data-sg]:checked');
    const total = await checked.count();
    expect(total, '默认应勾选至少一条状态建议').toBeGreaterThan(0);
    for (let i = 0; i < total; i++) await checked.first().uncheck();
    await expect(checked).toHaveCount(0);

    const target = page.locator('.suggest-item').filter({ hasText: '建议状态：读过' }).first();
    await target.locator('input[data-sg]').check();

    const before = await getBooks(api);
    await page.locator('#bindFinish').click();
    await expect(page.locator('#toast')).toContainText('已确认 1 本');
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'shelf');

    const after = await getBooks(api);
    const written = after.filter((b) => {
      const prev = before.find((x) => x.id === b.id);
      return prev && (prev.statusId ?? null) !== (b.statusId ?? null);
    });
    expect(written.length, '只有勾选的那一本被写：' + JSON.stringify(written.map((b) => b.title))).toBe(1);
    expect(written[0].statusId).toBe('read');
    expect(written[0].title).toContain('星河挽歌');
    for (const b of after) {
      const prev = before.find((x) => x.id === b.id);
      if (prev && prev.id === written[0].id) continue;
      expect(b.statusId ?? null, '未勾选的书状态不许变：' + b.title).toBe(prev.statusId ?? null);
    }
  });
});
