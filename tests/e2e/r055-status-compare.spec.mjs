import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

// R055：详情页状态并列与真冲突三键裁决（工单6 / D45）。
// 断言只绑公开 HTTP 请求/响应与可见 DOM（并列两栏、来源标注、三键交互与拒绝态可见行为），
// 不绑私有函数名、内部变量或 localStorage 键名，不用 setTimeout 硬等。
test.describe('R055 详情页状态并列与真冲突三键裁决', () => {
  let api;
  let target;

  test.beforeAll(async () => {
    const seeded = await seed();
    api = seeded.api;
    const books = await getBooks(api);
    target = books[0];
    expect(target, '沙箱应至少有一本书').toBeTruthy();
  });

  async function openBookDetail(page, bookId) {
    await gotoApp(page);
    await showCards(page);
    await page.locator(`#bookList .book-card[data-id="${bookId}"]`).click();
    await expect(page.locator('#dStatusCompare')).toBeVisible();
  }

  async function mockReaderRoutes(page, readerBook) {
    await page.route('**/api/reader/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: { available: true, bookCount: 1, reason: null } }
      });
    });
    await page.route('**/api/reader/books', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: [readerBook] }
      });
    });
    await page.route(`**/api/reader/${encodeURIComponent(readerBook.bookId)}/progress`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: readerBook.progress }
      });
    });
    await page.route(`**/api/reader/${encodeURIComponent(readerBook.bookId)}/notes`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: { ok: true, data: [] }
      });
    });
  }

  test('并列两栏同时可见且各自带来源标注，阅读事实显示金库原值、书架栏显示 statusId 状态名', async ({ page }) => {
    const readerBook = {
      bookId: 'rb_r055_compare',
      title: target.title,
      author: target.author,
      readingStatus: '阅读中',
      progress: { chapter: 5, percent: 42 }
    };
    await mockReaderRoutes(page, readerBook);
    await page.route(`**/api/books/${encodeURIComponent(target.id)}`, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          ok: true,
          data: {
            ...target,
            linkState: 'confirmed',
            readerBookId: readerBook.bookId,
            statusId: 'read',
            suggestedStatus: 'reading'
          }
        }
      });
    });

    await openBookDetail(page, target.id);

    const readerPanel = page.locator('#dReaderFact');
    const shelfPanel = page.locator('#dShelfStatus');
    await expect(readerPanel).toBeVisible();
    await expect(shelfPanel).toBeVisible();
    await expect(readerPanel).toContainText('来自阅读器，只读');
    await expect(shelfPanel).toContainText('以书架为准');
    await expect(page.locator('#dReaderFactStatus')).toHaveText('阅读中');
    await expect(page.locator('#dReaderFactProgress')).toContainText('第 5 章 · 42%');
    await expect(page.locator('#dShelfStatusBadge')).toHaveText('读过');
  });

  test('真冲突点「以阅读器为准」发送正确 PATCH statusId 并更新页面书架标记', async ({ page }) => {
    const readerBook = {
      bookId: 'rb_r055_use_reader',
      title: target.title,
      author: target.author,
      readingStatus: '值得重读',
      progress: { chapter: 12, percent: 100 }
    };
    let currentBook = {
      ...target,
      _rev: 7,
      linkState: 'confirmed',
      readerBookId: readerBook.bookId,
      statusId: 'read',
      suggestedStatus: 'reread'
    };
    const patchBodies = [];

    await mockReaderRoutes(page, readerBook);
    await page.route(`**/api/books/${encodeURIComponent(target.id)}`, async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { ok: true, data: currentBook }
        });
      }
      if (method === 'PATCH') {
        const body = route.request().postDataJSON();
        patchBodies.push(body);
        currentBook = {
          ...currentBook,
          _rev: currentBook._rev + 1,
          statusId: body.statusId
        };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: { ok: true, data: currentBook }
        });
      }
      return route.continue();
    });

    await openBookDetail(page, target.id);
    await expect(page.locator('#dStatusConflict')).toBeVisible();
    await expect(page.locator('#dShelfStatusBadge')).toHaveText('读过');

    await page.getByRole('button', { name: '以阅读器为准', exact: true }).click();

    await expect(page.locator('#dShelfStatusBadge')).toHaveText('值得重读');
    await expect(page.locator('#dStatusConflict')).toHaveCount(0);
    expect(patchBodies.length).toBe(1);
    expect(patchBodies[0].statusId).toBe('reread');
    expect(patchBodies[0]._rev).toBe(7);
    expect(typeof patchBodies[0].clientRequestId).toBe('string');
    expect(patchBodies[0].clientRequestId.length).toBeGreaterThan(0);
  });

  test('真冲突点「以书架为准」后冲突条消失，重新进入详情页仍不出现', async ({ page }) => {
    const readerBook = {
      bookId: 'rb_r055_keep_shelf',
      title: target.title,
      author: target.author,
      readingStatus: '在读',
      progress: { chapter: 3, percent: 25 }
    };
    let patchCount = 0;

    await mockReaderRoutes(page, readerBook);
    await page.route(`**/api/books/${encodeURIComponent(target.id)}`, async (route) => {
      const method = route.request().method();
      if (method === 'PATCH') {
        patchCount += 1;
        return route.abort();
      }
      if (method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            ok: true,
            data: {
              ...target,
              linkState: 'confirmed',
              readerBookId: readerBook.bookId,
              statusId: 'read',
              suggestedStatus: 'reading'
            }
          }
        });
      }
      return route.continue();
    });

    await openBookDetail(page, target.id);
    await expect(page.locator('#dStatusConflict')).toBeVisible();

    await page.getByRole('button', { name: '以书架为准', exact: true }).click();
    await expect(page.locator('#dStatusConflict')).toHaveCount(0);
    await expect(page.locator('#dShelfStatusBadge')).toHaveText('读过');
    expect(patchCount).toBe(0);

    // 返回书架再重新进入详情页，拒绝态生效：该条冲突提示不再出现
    await page.locator('#backList').click();
    await expect(page.locator('#bookList .book-card').first()).toBeVisible();
    await page.locator(`#bookList .book-card[data-id="${target.id}"]`).click();
    await expect(page.locator('#dStatusCompare')).toBeVisible();
    await expect(page.locator('#dStatusConflict')).toHaveCount(0);
    await expect(page.locator('#dReaderFactStatus')).toHaveText('在读');
    await expect(page.locator('#dShelfStatusBadge')).toHaveText('读过');
  });

  test('真冲突点「都保留」不发起任何写请求且两栏继续并列展示', async ({ page }) => {
    const readerBook = {
      bookId: 'rb_r055_keep_both',
      title: target.title,
      author: target.author,
      readingStatus: '阅读中',
      progress: { chapter: 4, percent: 30 }
    };
    let patchCount = 0;

    await mockReaderRoutes(page, readerBook);
    await page.route(`**/api/books/${encodeURIComponent(target.id)}`, async (route) => {
      const method = route.request().method();
      if (method === 'PATCH') {
        patchCount += 1;
        return route.abort();
      }
      if (method === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          json: {
            ok: true,
            data: {
              ...target,
              linkState: 'confirmed',
              readerBookId: readerBook.bookId,
              statusId: 'want',
              suggestedStatus: 'reading'
            }
          }
        });
      }
      return route.continue();
    });

    await openBookDetail(page, target.id);
    await expect(page.locator('#dStatusConflict')).toBeVisible();

    await page.getByRole('button', { name: '都保留', exact: true }).click();
    await expect(page.locator('#dStatusConflict')).toHaveCount(0);
    await expect(page.locator('#dReaderFact')).toBeVisible();
    await expect(page.locator('#dShelfStatus')).toBeVisible();
    await expect(page.locator('#dReaderFactStatus')).toHaveText('阅读中');
    await expect(page.locator('#dShelfStatusBadge')).toHaveText('想读');
    expect(patchCount).toBe(0);
  });

  test('只有建议无 statusId 时保持「建议：X」展示且没有三键冲突条', async ({ page }) => {
    const readerBook = {
      bookId: 'rb_r055_suggest_only',
      title: target.title,
      author: target.author,
      readingStatus: '阅读中',
      progress: { chapter: 2, percent: 15 }
    };

    await mockReaderRoutes(page, readerBook);
    await page.route(`**/api/books/${encodeURIComponent(target.id)}`, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        json: {
          ok: true,
          data: {
            ...target,
            linkState: 'confirmed',
            readerBookId: readerBook.bookId,
            statusId: null,
            suggestedStatus: 'reading'
          }
        }
      });
    });

    await openBookDetail(page, target.id);
    await expect(page.locator('#dStatusSuggestion')).toHaveText('建议：在读');
    await expect(page.locator('#dStatusConflict')).toHaveCount(0);
    await expect(page.locator('#dReaderFactStatus')).toHaveText('阅读中');
    await expect(page.locator('#dShelfStatusBadge')).toHaveText('未标记');
  });
});
