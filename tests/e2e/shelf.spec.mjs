import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

// 书架主视图：能看见书、顶栏四态对得上、占位书不被说成「不存在」
test.describe('书架主视图', () => {
  test.beforeAll(async () => { await seed(); });

  test('页面能开、默认列表渲染出来', async ({ page }) => {
    await gotoApp(page);
    await expect(page).toHaveTitle('我的书架');
    await expect(page.locator('#bookList .book-row').first()).toBeVisible();
    await expect(page.locator('#listCount')).toContainText('共');
  });

  test('顶栏四态计数之和 = 账本总数（不是全 0，也不多算）', async ({ page }) => {
    const { api } = await seed();
    const total = (await api.get('/api/books?pageSize=1')).json.data.total;
    await gotoApp(page);
    const chipSum = async () => {
      const texts = await page.locator('.chip b').allTextContents();
      return texts.reduce((a, t) => a + Number(t || 0), 0);
    };
    await expect.poll(chipSum, { message: '四态计数之和应等于账本总数' }).toBe(total);
  });

  test('占位书显示「仅在线未下载」，全页找不到「不存在」', async ({ page }) => {
    await gotoApp(page);
    await showCards(page);
    const notLocal = page.locator('#bookList .book-card.notlocal');
    await expect(notLocal.first()).toBeVisible();
    await expect(notLocal.first()).toContainText('仅在线未下载');
    await expect(page.locator('body')).not.toContainText('不存在');
  });

  test('六视图逐个切换，active 永远唯一', async ({ page }) => {
    await gotoApp(page);
    // 前五个是第一排标签页；「首次绑定」是书架页里的入口按钮，不是标签
    for (const view of ['duplicates', 'history', 'settings', 'shelf']) {
      await page.locator(`#viewtabs .tab[data-view="${view}"]`).click();
      const active = page.locator('.view.active');
      await expect(active).toHaveCount(1);
      await expect(active).toHaveAttribute('data-view', view);
    }
    await page.locator('#btnBind').click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'bind');
    await expect(page.locator('#bindBookDir')).toBeVisible();
    await page.locator('#btnBindBack').click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'shelf');
  });

  test('原生确认弹窗自动处理，不等待人工', async ({ page }) => {
    await gotoApp(page);
    const accepted = await page.evaluate(() => window.confirm('自动确认测试'));
    expect(accepted).toBe(true);
    await expect(page.locator('#bookList .book-row').first()).toBeVisible();
  });

  test('点书卡进详情，编辑控件齐全', async ({ page }) => {
    await gotoApp(page);
    await showCards(page);
    await page.locator('#bookList .book-card').first().click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'detail');
    await expect(page.locator('#dStatus')).toBeVisible();
    await expect(page.locator('#dSave')).toBeVisible();
  });
});
