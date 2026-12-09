import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

// R053：完整校验下载进行态与完成通知（工单12，纯前端消费既有 job 协议）。
// 断言只绑公开 HTTP 响应与可见 DOM（指示元素、右上角完成卡片、可见错误文案、刷新恢复、去重），
// 不绑 state 内部变量名、私有函数名或文件组织，不用 setTimeout 硬等。
test.describe('R053 完整校验下载进行态与完成通知', () => {
  let api;
  let target;

  test.beforeAll(async () => {
    const seeded = await seed();
    api = seeded.api;
    const books = await getBooks(api);
    target = books.find((b) => b.hashState === 'not_local') || books[0];
    expect(target, '沙箱应至少有一本书').toBeTruthy();
  });

  test('点完整校验显示进行态（转圈→进度），done 后右上角弹「书籍下载成功」卡片', async ({ page }) => {
    const jobId = 'job_r053_done_1';
    let pollCount = 0;

    await page.route(`**/api/books/${encodeURIComponent(target.id)}/verify`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: { jobId, status: 'queued' } }
      });
    });

    await page.route('**/api/jobs/**', async (route) => {
      const url = route.request().url();
      if (!url.includes(jobId)) return route.continue();
      pollCount += 1;
      if (pollCount === 1) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            ok: true,
            data: {
              jobId,
              type: 'full-verify',
              status: 'queued',
              progress: { done: 0, total: -1, percent: 0, current: '' },
              result: null,
              error: null
            }
          }
        });
      }
      if (pollCount === 2) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            ok: true,
            data: {
              jobId,
              type: 'full-verify',
              status: 'running',
              progress: { done: 6, total: 10, percent: 60, current: '' },
              result: null,
              error: null
            }
          }
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          ok: true,
          data: {
            jobId,
            type: 'full-verify',
            status: 'done',
            progress: { done: 10, total: 10, percent: 100, current: '' },
            result: { bookId: target.id, hashState: 'verified' },
            error: null
          }
        }
      });
    });

    await gotoApp(page);
    await page.locator(`#bookList .book-row[data-id="${target.id}"]`).click();
    await expect(page.locator('#dVerify')).toBeVisible();
    await page.locator('#dVerify').click();

    // 详情页立即可见进行中指示
    await expect(page.locator('#dVerifyStatus .verify-indicator')).toHaveCount(1);
    await expect(page.locator('#dVerifyStatus .verify-indicator')).toBeVisible();

    // localStorage 里不得出现书名或书库路径（进行中状态本身已由上面的可见指示断言兜住）
    const needles = [target.title, target.path].filter((s) => typeof s === 'string' && s.length > 0);
    expect(needles.length, '书名与路径至少一项可用于隐私断言').toBeGreaterThan(0);
    const leaked = await page.evaluate((list) => {
      const values = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        const value = localStorage.getItem(key);
        if (typeof value === 'string') values.push(value);
      }
      return values.filter((value) => list.some((needle) => value.includes(needle)));
    }, needles);
    expect(leaked, 'localStorage 不得出现书名或书库路径').toEqual([]);

    // 返回书架列表查看进行中指示
    await page.locator('#backList').click();
    const rowIndicator = page.locator(`#bookList .book-row[data-id="${target.id}"] .verify-indicator`);
    await expect(rowIndicator).toBeVisible();

    // 等待进入 running 带确定进度（60%）
    await expect(rowIndicator).toContainText('60%', { timeout: 6000 });

    // 等待 done 后右上角弹出「书籍下载成功」卡片，且位置在视口右上方
    const tipCard = page.locator('#tipCard');
    await expect(tipCard).toBeVisible({ timeout: 6000 });
    await expect(tipCard).toContainText('书籍下载成功');
    const vp = page.viewportSize();
    const box = await tipCard.boundingBox();
    expect(box.x + box.width, '完成卡片应靠右').toBeGreaterThan(vp.width * 0.6);
    expect(box.y, '完成卡片应靠上').toBeLessThan(vp.height * 0.3);

    // 终态后进行中指示清除，刷新后也不应恢复
    await expect(page.locator(`#bookList .book-row[data-id="${target.id}"] .verify-indicator`)).toHaveCount(0);
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.appReady === '1', null, { timeout: 15_000 });
    const row = page.locator(`#bookList .book-row[data-id="${target.id}"]`);
    await expect(row).toBeVisible();
    await expect(row.locator('.verify-indicator')).toHaveCount(0);
  });

  test('failed 必须显式展示错误文案，不静默吞掉', async ({ page }) => {
    const jobId = 'job_r053_failed_1';
    let pollCount = 0;

    await page.route(`**/api/books/${encodeURIComponent(target.id)}/verify`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: { jobId, status: 'queued' } }
      });
    });

    await page.route('**/api/jobs/**', async (route) => {
      const url = route.request().url();
      if (!url.includes(jobId)) return route.continue();
      pollCount += 1;
      if (pollCount === 1) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            ok: true,
            data: {
              jobId,
              type: 'full-verify',
              status: 'running',
              progress: { done: 0, total: -1, percent: 0, current: '' },
              result: null,
              error: null
            }
          }
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          ok: true,
          data: {
            jobId,
            type: 'full-verify',
            status: 'failed',
            progress: { done: 0, total: -1, percent: 0, current: '' },
            result: null,
            error: { code: 'NOT_LOCAL', message: 'OneDrive hydrate timeout' }
          }
        }
      });
    });

    await gotoApp(page);
    await page.locator(`#bookList .book-row[data-id="${target.id}"]`).click();
    await page.locator('#dVerify').click();
    await page.locator('#backList').click();

    const toast = page.locator('#toast');
    await expect(toast).toBeVisible({ timeout: 6000 });
    await expect(toast).toContainText('NOT_LOCAL');
    await expect(toast).toContainText('OneDrive hydrate timeout');
    await expect(page.locator('#tipCard')).toBeHidden();
    await expect(page.locator(`#bookList .book-row[data-id="${target.id}"] .verify-indicator`)).toHaveCount(0);
  });

  test('刷新页面后从 localStorage 恢复轮询，进行中指示不丢（列表与卡片均可见）', async ({ page }) => {
    const jobId = 'job_r053_reload_1';
    let reloaded = false;

    await page.route(`**/api/books/${encodeURIComponent(target.id)}/verify`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: { jobId, status: 'queued' } }
      });
    });

    await page.route('**/api/jobs/**', async (route) => {
      const url = route.request().url();
      if (!url.includes(jobId)) return route.continue();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          ok: true,
          data: {
            jobId,
            type: 'full-verify',
            status: 'running',
            progress: reloaded
              ? { done: 3, total: 10, percent: 30, current: '' }
              : { done: 0, total: -1, percent: 0, current: '' },
            result: null,
            error: null
          }
        }
      });
    });

    await gotoApp(page);
    await page.locator(`#bookList .book-row[data-id="${target.id}"]`).click();
    await page.locator('#dVerify').click();
    await expect(page.locator('#dVerifyStatus .verify-indicator')).toBeVisible();

    reloaded = true;
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.appReady === '1', null, { timeout: 15_000 });

    const rowIndicator = page.locator(`#bookList .book-row[data-id="${target.id}"] .verify-indicator`);
    await expect(rowIndicator).toBeVisible();
    await expect(rowIndicator).toContainText('30%', { timeout: 6000 });

    // 切到卡片视图同样显示进行中指示
    await showCards(page);
    const cardIndicator = page.locator(`#bookList .book-card[data-id="${target.id}"] .verify-indicator`);
    await expect(cardIndicator).toHaveCount(1);
    await expect(cardIndicator).toContainText('30%');
  });

  test('连续触发两次完整校验，同一本书进行中指示只有一个', async ({ page }) => {
    const jobId = 'job_r053_dedup_1';

    await page.route(`**/api/books/${encodeURIComponent(target.id)}/verify`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: { jobId, status: 'queued' } }
      });
    });

    await page.route('**/api/jobs/**', async (route) => {
      const url = route.request().url();
      if (!url.includes(jobId)) return route.continue();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          ok: true,
          data: {
            jobId,
            type: 'full-verify',
            status: 'running',
            progress: { done: 0, total: -1, percent: 0, current: '' },
            result: null,
            error: null
          }
        }
      });
    });

    await gotoApp(page);
    await page.locator(`#bookList .book-row[data-id="${target.id}"]`).click();
    await page.locator('#dVerify').click();
    await page.locator('#dVerify').click();

    await expect(page.locator('#dVerifyStatus .verify-indicator')).toHaveCount(1);

    await page.locator('#backList').click();
    await expect(page.locator(`#bookList .book-row[data-id="${target.id}"] .verify-indicator`)).toHaveCount(1);

    await showCards(page);
    await expect(page.locator(`#bookList .book-card[data-id="${target.id}"] .verify-indicator`)).toHaveCount(1);
  });
});
