import { test, expect } from '@playwright/test';
import { seed, gotoApp } from './helpers.mjs';

// R043 三条 UI 断言：只绑用户可见结果，不绑内部类名/实现细节。
test.describe('书架 UI 一致性', () => {
  test.beforeAll(async () => { await seed(); });

  test('切卡片/列表两种显示方式，左侧筛选栏底色一致', async ({ page }) => {
    await gotoApp(page);
    const sidebarColor = () => page.evaluate(() => getComputedStyle(document.querySelector('.sidebar')).backgroundColor);
    const cardColor = await sidebarColor();

    // 默认就是列表；按钮顺序为列表在左、卡片在右
    await expect(page.locator('#bookList .book-row').first()).toBeVisible();
    await expect(page.locator('#bookList .book-card')).toHaveCount(0);
    const listBtn = page.getByRole('button', { name: '列表', exact: true });
    const cardBtn = page.getByRole('button', { name: '卡片', exact: true });
    await expect(listBtn).toHaveAttribute('aria-pressed', 'true');
    const listBox = await listBtn.boundingBox();
    const cardBox = await cardBtn.boundingBox();
    expect(listBox.x).toBeLessThan(cardBox.x);
    expect(await sidebarColor()).toBe(cardColor);

    await cardBtn.click();
    await expect(page.locator('#bookList .book-card').first()).toBeVisible();
    await expect(page.locator('#bookList .book-row')).toHaveCount(0);
    expect(await sidebarColor()).toBe(cardColor);
  });

  test('列表视图有列头，且与行内各列对齐', async ({ page }) => {
    await gotoApp(page);
    await page.getByRole('button', { name: '列表', exact: true }).click();
    await expect(page.locator('#bookList .book-row').first()).toBeVisible();

    const head = page.locator('.book-list-head');
    await expect(head).toBeVisible();
    const labels = ['书名', '作者', '状态', '进度', '内容校验', '标签（含来源）', '阅读产出'];
    for (const label of labels) await expect(head.getByText(label, { exact: true })).toBeVisible();

    // 列头每一列的水平区域应与首行对应列一致（居中列比较中心点，左对齐列比较左边界）
    const headCells = page.locator('.book-list-head > span');
    const rowCells = page.locator('#bookList .book-row').first().locator(':scope > span');
    await expect(headCells).toHaveCount(7);
    await expect(rowCells).toHaveCount(7);
    for (let i = 0; i < 7; i++) {
      const headBox = await headCells.nth(i).boundingBox();
      const cellBox = await rowCells.nth(i).boundingBox();
      expect(headBox && cellBox).toBeTruthy();
      expect(Math.abs(headBox.x - cellBox.x)).toBeLessThan(3);
      expect(Math.abs(headBox.width - cellBox.width)).toBeLessThan(3);
    }

    // 列头切回卡片视图后不干扰卡片布局
    await page.getByRole('button', { name: '卡片', exact: true }).click();
    await expect(page.locator('.book-list-head')).toBeHidden();
  });

  test('设置页阅读状态表「删除」按钮文字单行，且不挤压输入框', async ({ page }) => {
    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    await expect(page.locator('#statusEditor .st-row')).toHaveCount(4);

    const del = page.locator('#statusEditor .st-del').first();
    await expect(del).toHaveText('删除');
    const box = await del.boundingBox();
    expect(box.height).toBeLessThan(60);
    expect(box.width).toBeGreaterThanOrEqual(60);
    // 单行：文字盒子高度接近一行行高，而不是两行叠加
    const lineCount = await del.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    });
    expect(lineCount).toBe(1);

    // 4 行都保持同样形态，输入框仍有可用宽度
    for (let i = 0; i < 4; i++) {
      expect((await page.locator('#statusEditor .st-del').nth(i).boundingBox()).height).toBeLessThan(60);
      expect((await page.locator('#statusEditor .st-name').nth(i).boundingBox()).width).toBeGreaterThan(100);
    }
  });
});
