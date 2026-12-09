import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp } from './helpers.mjs';

// R049：顶部内容状态 chip 点选筛选。断言只绑用户可见结果
// （列表行的 data-hash-state、chip 的 .on / aria-pressed、行数），不碰 app.js 内部状态。
test.describe('内容状态 chip 点选筛选', () => {
  test.beforeAll(async () => { await seed(); });

  test('点「仅在线」只剩占位行，点「已校验」替换选中，再点同一项取消恢复全量', async ({ page }) => {
    const { api } = await seed();
    const books = await getBooks(api);
    const total = books.length;
    const verifiedCount = books.filter((b) => b.hashState === 'verified').length;
    const notLocalCount = books.filter((b) => b.hashState === 'not_local').length;
    expect(notLocalCount, '沙箱应有占位书').toBeGreaterThan(0);
    expect(verifiedCount, '沙箱应有已校验书').toBeGreaterThan(0);

    await gotoApp(page);
    const rows = page.locator('#bookList .book-row');
    await expect(rows).toHaveCount(total);

    const onlyOnline = page.locator('.scan-strip .chip[data-hs="not_local"]');
    const verified = page.locator('.scan-strip .chip[data-hs="verified"]');
    await expect(onlyOnline).toHaveAttribute('aria-pressed', 'false');

    // 1) 只选「仅在线」
    await onlyOnline.click();
    await expect(onlyOnline).toHaveClass(/on/);
    await expect(onlyOnline).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(notLocalCount);
    await expect(page.locator('#bookList .book-row[data-hash-state="not_local"]')).toHaveCount(notLocalCount);
    await expect(page.locator('#bookList .book-row:not([data-hash-state="not_local"])')).toHaveCount(0);

    // 2) 点「已校验」= 单选替换：上一次选中自动熄灭，结果只含已校验
    await verified.click();
    await expect(verified).toHaveClass(/on/);
    await expect(verified).toHaveAttribute('aria-pressed', 'true');
    await expect(onlyOnline).toHaveAttribute('aria-pressed', 'false');
    await expect(onlyOnline).not.toHaveClass(/(^|\s)on(\s|$)/);
    await expect(rows).toHaveCount(verifiedCount);
    await expect(page.locator('#bookList .book-row[data-hash-state="verified"]')).toHaveCount(verifiedCount);
    await expect(page.locator('#bookList .book-row[data-hash-state="not_local"]')).toHaveCount(0);

    // 3) 再点同一项 = 取消回全量
    await verified.click();
    await expect(verified).toHaveAttribute('aria-pressed', 'false');
    await expect(verified).not.toHaveClass(/(^|\s)on(\s|$)/);
    await expect(rows).toHaveCount(total);
    await expect(page.locator('#bookList .book-row[data-hash-state="verified"]')).toHaveCount(verifiedCount);
  });

  test('chip 键盘可达：Tab 能聚焦，Enter / Space 切换并同步 aria-pressed', async ({ page }) => {
    const { api } = await seed();
    const total = (await getBooks(api)).length;

    await gotoApp(page);
    const rows = page.locator('#bookList .book-row');
    await expect(rows).toHaveCount(total);

    // 从页面顶部按 Tab，直到焦点落到某个内容状态 chip（不硬等，逐个键检查）
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    let focused = null;
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      focused = await page.evaluate(() => {
        const el = document.activeElement;
        return el && el.dataset ? el.dataset.hs || null : null;
      });
      if (focused) break;
    }
    expect(focused, 'Tab 应能聚焦到内容状态 chip').toBeTruthy();

    const active = page.locator(`.scan-strip .chip[data-hs="${focused}"]`);
    await expect(active).toBeFocused();
    await expect(active).toHaveAttribute('aria-pressed', 'false');

    // 触控目标 ≥38px、键盘焦点有可见轮廓（两者都是用户可见规格）
    const box = await active.boundingBox();
    expect(box.height, 'chip 触控高度应 ≥38px').toBeGreaterThanOrEqual(38);
    const focusRing = await active.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { width: parseFloat(cs.outlineWidth), style: cs.outlineStyle };
    });
    expect(focusRing.width, '键盘焦点应有可见轮廓宽度').toBeGreaterThan(0);
    expect(focusRing.style, '键盘焦点轮廓不应是 none').not.toBe('none');

    await page.keyboard.press('Enter');
    await expect(active).toHaveAttribute('aria-pressed', 'true');
    await expect(active).toHaveClass(/on/);
    await page.keyboard.press('Space');
    await expect(active).toHaveAttribute('aria-pressed', 'false');
    await expect(active).not.toHaveClass(/(^|\s)on(\s|$)/);
    await expect(rows).toHaveCount(total);
  });
});
