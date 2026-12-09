import { test, expect } from '@playwright/test';
import { gotoApp, openApi } from './helpers.mjs';

// 用户可见行为：设置页展示 HTTP 返回的快照状态、时间和人工切换步骤。
test('R033 设置页快照状态与主副切换 checklist', async ({ page }) => {
  const api = await openApi();
  try {
    await gotoApp(page);
    const response = page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'GET');
    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    await expect(page.locator('#snapshotStatus')).toBeVisible();
    const settings = (await (await response).json()).data;
    await expect(page.locator('#snapshotStatus')).toContainText(settings.snapshot.loaded ? '已加载快照' : '尚未推送快照');
    await expect(page.locator('#snapshotSyncAt')).toContainText(settings.snapshot.lastSyncAt || '暂无');
    const checklist = page.locator('#roleChecklist');
    await expect(checklist.locator('li')).toHaveCount(4);
    for (const text of ['主机推快照', '副机刷新', '核对计数', '切角色前停写']) {
      await expect(checklist).toContainText(text);
    }
  } finally {
    await api.close();
  }
});

// 用户可见降级行为：缺快照绝不冒充「没有状态」，无需改真实服务角色。
test('R033 副机缺快照展示未拿到主机账本', async ({ page }) => {
  await page.route('**/api/settings', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.role = 'secondary';
    body.data.snapshot = { loaded: false, lastSyncAt: null };
    await route.fulfill({ response, json: body });
  });
  await page.route('**/api/books?*', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.facets.ledgerLoaded = false;
    await route.fulfill({ response, json: body });
  });
  await gotoApp(page);
  await expect(page.locator('#ledgerNote')).toBeVisible();
  await expect(page.locator('#ledgerNote')).toContainText('未拿到主机账本');
  await page.locator('#viewtabs .tab[data-view="settings"]').click();
  await expect(page.locator('#snapshotStatus')).toContainText('未拿到主机账本');
  await expect(page.locator('#snapshotSyncAt')).toContainText('暂无');
});
