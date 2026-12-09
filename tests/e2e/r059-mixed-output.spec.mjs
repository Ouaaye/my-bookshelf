import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp } from './helpers.mjs';

// R059：e2e 绑到「有产出」夹具后，列表里必然同时存在「阅读产出按钮行」与「占位破折号行」。
// 断言只绑用户可见行为：同行高、点按钮出明细（类型中文名 / 文件名 / 绝对路径 / mtime）；
// 不绑内部函数、localStorage 键名，不用 setTimeout/waitForTimeout 硬等。
test.describe('R059 列表混合态：有产出按钮与无产出占位同高', () => {
  let api;
  let books;

  test.beforeAll(async () => {
    const seeded = await seed();
    api = seeded.api;
    books = await getBooks(api);
  });

  test('同一列表里两种行高相等，点按钮弹出类型/文件名/绝对路径/更新时间', async ({ page }) => {
    const outputsRes = await api.get('/api/partner/outputs');
    expect(outputsRes.json?.ok, 'GET /api/partner/outputs 应合法').toBe(true);
    const data = outputsRes.json.data;
    // 绑到有产出夹具后这两条前提不成立，说明夹具或被试环境跑偏了，得当场红，不能静默跳过
    expect(data.available, 'e2e 应绑定可用的有产出夹具').toBe(true);
    expect(data.items.length, '有产出夹具应至少命中一本书').toBeGreaterThan(0);
    expect(String(data.boundDirectory).replace(/\\/g, '/')).toContain('tests/fixtures/partner');

    const withOutput = data.items[0];
    const matchedIds = new Set(data.items.map((item) => item.bookId));
    const withoutBook = books.find((b) => !matchedIds.has(b.id));
    expect(withoutBook, '同一份夹具里应同时存在无产出的书').toBeTruthy();

    await gotoApp(page);
    await expect(page.locator('#bookList .book-row').first()).toBeVisible();

    const rowWith = page.locator(`#bookList .book-row[data-id="${withOutput.bookId}"]`);
    const rowWithout = page.locator(`#bookList .book-row[data-id="${withoutBook.id}"]`);
    await expect(rowWith).toBeVisible();
    await expect(rowWithout).toBeVisible();

    const btn = rowWith.locator('.row-output [data-partner-output][data-output-state="ready"]');
    const placeholder = rowWithout.locator('.row-output [data-output-state="placeholder"]');
    await expect(btn).toBeVisible();
    await expect(placeholder).toBeVisible();
    await expect(placeholder).toHaveText('—');
    await expect(btn).toContainText(`阅读产出 ${withOutput.outputs.length} 份`);

    // 行高相等：整行 + 行内产出盒都不许因为按钮/破折号而跳
    const heights = await Promise.all([
      rowWith.evaluate((el) => el.getBoundingClientRect().height),
      rowWithout.evaluate((el) => el.getBoundingClientRect().height)
    ]);
    expect(Math.round(heights[0]), '有产出行与无产出占位行整行高度应一致').toBe(Math.round(heights[1]));
    const boxHeights = await Promise.all([
      rowWith.locator('.row-output').evaluate((el) => el.getBoundingClientRect().height),
      rowWithout.locator('.row-output').evaluate((el) => el.getBoundingClientRect().height)
    ]);
    expect(Math.round(boxHeights[0]), '两种状态的行内产出盒高度应一致').toBe(Math.round(boxHeights[1]));

    // 点按钮出明细：类型中文名、文件名、绝对路径、mtime 都要在弹窗里（真实服务端产出，不走 mock）
    await btn.click();
    const modal = page.locator('#modal');
    await expect(modal).toBeVisible();
    await expect(page.locator('#modalTitle')).toContainText('阅读产出');
    const firstOutput = withOutput.outputs[0];
    const kindText = {
      summary: '阅读认知总结',
      history: '画像变化记录',
      state: '阅读状态快照',
      highlight: '原始划线笔记'
    }[firstOutput.kind];
    expect(kindText, '夹具产出 kind 应落在契约四种内').toBeTruthy();
    const item = page.locator('.partner-output-item').first();
    await expect(item.locator('.partner-output-kind')).toHaveText(kindText);
    await expect(item.locator('.partner-output-name')).toHaveText(firstOutput.name);
    await expect(item.locator('.partner-output-path')).toHaveText(firstOutput.absolutePath);
    await expect(item).toContainText('更新时间：');
    await expect(item).not.toContainText('Invalid Date');

    // 点开的是弹窗，不是跳详情页：当前仍是书架列表视图
    await expect(page.locator('section.view.active')).toHaveAttribute('data-view', 'shelf');
    await page.locator('#modalOk').click();
    await expect(modal).toBeHidden();
  });
});
