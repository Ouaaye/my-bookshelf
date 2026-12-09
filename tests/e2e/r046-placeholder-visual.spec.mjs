import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

const PROOF_DIR = '.sandbox/r046-proof';

// R046：占位视觉 v3.1。断言只绑用户可见结果（默认视图、边框观感、绿标、格式徽章、禁用词），
// 不绑 rgb、不绑内部函数名。
test.describe('占位视觉 v3.1：取消虚线、本地正向标记、默认列表', () => {
  let api;
  let books;

  test.beforeAll(async () => {
    const seeded = await seed();
    api = seeded.api;
    books = await getBooks(api);
    fs.mkdirSync(PROOF_DIR, { recursive: true });
  });

  test('默认就是列表视图，切换按钮列表在左、卡片在右', async ({ page }) => {
    await gotoApp(page);
    await expect(page.locator('#bookList .book-row').first()).toBeVisible();
    await expect(page.locator('#bookList .book-card')).toHaveCount(0);

    const listBtn = page.getByRole('button', { name: '列表', exact: true });
    const cardBtn = page.getByRole('button', { name: '卡片', exact: true });
    await expect(listBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(cardBtn).toHaveAttribute('aria-pressed', 'false');
    const listBox = await listBtn.boundingBox();
    const cardBox = await cardBtn.boundingBox();
    expect(listBox.x, '列表按钮应在卡片按钮左边').toBeLessThan(cardBox.x);

    await page.screenshot({ path: `${PROOF_DIR}/list-v3.1.png`, fullPage: false });
  });

  test('占位书卡片与行都没有虚线，本地书有绿标、占位书没有', async ({ page }) => {
    const local = books.find((b) => b.bytesLocal === true);
    const notLocal = books.find((b) => b.bytesLocal === false || b.hashState === 'not_local');
    expect(local, '沙箱应有本地书').toBeTruthy();
    expect(notLocal, '沙箱应有占位书').toBeTruthy();

    // 列表视图：本地书名后有绿标，占位书没有；行无虚线 outline
    await gotoApp(page);
    const localRow = page.locator(`#bookList .book-row[data-id="${local.id}"]`);
    const notLocalRow = page.locator(`#bookList .book-row[data-id="${notLocal.id}"]`);
    await expect(localRow.locator('.tname .lm')).toHaveText('本地');
    await expect(notLocalRow.locator('.tname .lm')).toHaveCount(0);
    expect(await notLocalRow.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('dashed');
    await expect(page.locator('body')).not.toContainText('不存在');

    // 卡片视图：本地书封面左上角绿标可见，占位书无绿标；卡片无虚线边框
    await showCards(page);
    const localCard = page.locator(`#bookList .book-card[data-id="${local.id}"]`);
    const notLocalCard = page.locator(`#bookList .book-card[data-id="${notLocal.id}"]`);
    const localMark = localCard.locator('.cover .local-mark');
    await expect(localMark).toBeVisible();
    await expect(localMark).toHaveText('本地');
    await expect(notLocalCard.locator('.cover .local-mark')).toHaveCount(0);
    expect(await notLocalCard.evaluate((el) => getComputedStyle(el).borderTopStyle)).not.toBe('dashed');
    await expect(page.locator('body')).not.toContainText('不存在');

    await page.screenshot({ path: `${PROOF_DIR}/cards-v3.1.png`, fullPage: false });
  });

  test('格式徽章按 format 直读：epub 显示 EPUB，unknown 不显示', async ({ page }) => {
    // 用真实响应改一本为未知格式，验证 unknown 不上徽章；不碰 fixture 与后端
    const target = books.find((b) => b.format === 'epub');
    expect(target, '沙箱应有 epub 书').toBeTruthy();
    await page.route('**/api/books?*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const item of body.data.items) {
        if (item.id === target.id) item.format = 'unknown';
      }
      await route.fulfill({ response, json: body });
    });

    await gotoApp(page);
    const unknownRow = page.locator(`#bookList .book-row[data-id="${target.id}"]`);
    await expect(unknownRow.locator('.fmt-badge')).toHaveCount(0);
    await expect(page.locator('#bookList .book-row .fmt-badge').first()).toHaveText('EPUB');

    await showCards(page);
    const unknownCard = page.locator(`#bookList .book-card[data-id="${target.id}"]`);
    await expect(unknownCard.locator('.fmt-badge')).toHaveCount(0);
    await expect(page.locator('#bookList .book-card .fmt-badge').first()).toHaveText('EPUB');
  });
});
