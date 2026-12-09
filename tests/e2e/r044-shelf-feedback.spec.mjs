import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

const PROOF_DIR = '.sandbox/r044-proof';

// R044：死鬼真机反馈五件。断言只绑用户可见结果（颜色/单行/列宽/可见文案），不绑内部实现。
test.describe('列表视图配色与打开方式', () => {
  test.beforeAll(async () => {
    await seed();
    fs.mkdirSync(PROOF_DIR, { recursive: true });
  });

  test('列表行统一底色（与卡片一致），占位行不整行换底；书名与作者单行省略，完整路径进悬停 title', async ({ page }) => {
    await gotoApp(page);
    await showCards(page);
    const cardBg = await page.locator('#bookList .book-card').first().evaluate((el) => getComputedStyle(el).backgroundColor);
    await page.getByRole('button', { name: '列表', exact: true }).click();
    await expect(page.locator('#bookList .book-row').first()).toBeVisible();

    const rows = page.locator('#bookList .book-row');
    const count = await rows.count();
    expect(count).toBeGreaterThan(1);
    const colors = await rows.evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
    expect(new Set(colors).size, '所有列表行（含占位行）应同底色').toBe(1);
    expect(colors[0], '列表行底色应与卡片表面底色一致').toBe(cardBg);

    // 单行省略：书名与作者都不换行，且行高不随文本长度变化
    const singleLine = await rows.first().evaluate((row) => {
      const out = {};
      for (const cls of ['row-title', 'row-author']) {
        const el = row.querySelector('.' + cls);
        const cs = getComputedStyle(el);
        out[cls] = {
          whiteSpace: cs.whiteSpace,
          overflow: cs.overflow,
          textOverflow: cs.textOverflow,
          lineHeight: parseFloat(cs.lineHeight),
          height: el.getBoundingClientRect().height
        };
      }
      return out;
    });
    for (const cls of ['row-title', 'row-author']) {
      expect(singleLine[cls].whiteSpace, cls + ' 应 nowrap').toBe('nowrap');
      expect(singleLine[cls].textOverflow, cls + ' 应 ellipsis').toBe('ellipsis');
      expect(singleLine[cls].height, cls + ' 应单行').toBeLessThanOrEqual(singleLine[cls].lineHeight * 1.5);
    }
    const heights = await rows.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(new Set(heights.map((h) => Math.round(h))).size, '行高不应因长文本变化').toBe(1);

    // 完整路径只进悬停 title，不再作为独立文字柱占列宽
    const tip = await rows.first().getAttribute('title');
    expect(tip).toBeTruthy();
    expect(tip.split('\n').length).toBeGreaterThanOrEqual(3);

    await page.screenshot({ path: PROOF_DIR + '/list-view.png', fullPage: false });
  });

  test('详情页打开方式两项：本地阅读软件 / ReadNest；占位书点本地阅读软件提示 NOT_LOCAL', async ({ page }) => {
    const { api } = await seed();
    const notLocal = (await getBooks(api)).find((b) => b.hashState === 'not_local');
    expect(notLocal, '沙箱应有占位书').toBeTruthy();

    await gotoApp(page);
    await showCards(page);
    await page.locator(`#bookList .book-card[data-id="${notLocal.id}"]`).click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'detail');

    await expect(page.locator('#dOpenReader')).toHaveText('本地阅读软件');
    await expect(page.locator('#dOpenWeb')).toHaveText('ReadNest');
    await expect(page.locator('.view.active')).not.toContainText('weread-web');

    await page.screenshot({ path: PROOF_DIR + '/detail-open-options.png', fullPage: false });

    await page.locator('#dOpenReader').click();
    await expect(page.locator('#toast')).toContainText('NOT_LOCAL');
    await expect(page.locator('#toast')).toContainText('在线占位');

    // 设置页地址标签也改成 ReadNest，全页不再出现旧名字
    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    await expect(page.locator('.view.active')).toContainText('ReadNest 地址');
    await expect(page.locator('.view.active')).not.toContainText('weread-web');
  });
});
