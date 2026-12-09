import { test, expect } from '@playwright/test';
import { gotoApp, showCards } from './helpers.mjs';

// 演示模式：不连后端也能看界面（mock 脚本由页面按 ?mock=1 注入）
test('?mock=1 走 mock 数据，界面照样可用', async ({ page }) => {
  await gotoApp(page, '/?mock=1');
  await expect(page.locator('#bookList .book-row').first()).toBeVisible();
  await expect(page.locator('#bookList')).toContainText('仅在线未下载');
  await showCards(page);
  await expect(page.locator('#bookList .book-card').first()).toBeVisible();
  await expect(page.locator('body')).not.toContainText('不存在');
});
