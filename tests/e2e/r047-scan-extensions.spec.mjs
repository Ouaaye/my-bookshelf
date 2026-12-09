import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp } from './helpers.mjs';

// R047（D42）：设置页可编辑 scanExtensions，保存走 PATCH、回显按 GET；
// 列表口径只显示白名单内文件，脏样本（jpg/exe/xlsx/pdf.jpg）不出现。
const DEFAULT_SCAN_EXTENSIONS = ['.epub', '.pdf', '.mobi', '.azw3', '.fb2', '.md', '.txt', '.docx', '.rtf', '.html'];

async function openSettings(page) {
  await gotoApp(page);
  await page.locator('#viewtabs .tab[data-view="settings"]').click();
  await expect(page.locator('#setScanExtensions')).toBeVisible();
}

async function patchScanExtensions(api, list) {
  const r = await api.patch('/api/settings', {
    scanExtensions: list,
    clientRequestId: 'e2e-scan-ext-' + Date.now() + '-' + Math.random()
  });
  if (!r.json || !r.json.ok) throw new Error('PATCH scanExtensions 失败：' + JSON.stringify(r.json));
}

test.describe('R047 扫描白名单设置', () => {
  let api;

  test.beforeAll(async () => {
    const s = await seed();
    api = s.api;
  });

  test.afterEach(async () => {
    if (api) await patchScanExtensions(api, DEFAULT_SCAN_EXTENSIONS);
  });

  test('设置页编辑白名单：保存走 PATCH，回显按 GET', async ({ page }) => {
    await openSettings(page);
    await expect(page.locator('#setScanExtensions')).toHaveValue(/\.epub/);

    await page.locator('#setScanExtensions').fill('.epub .pdf');
    await page.locator('#setScanExtensionsSave').click();

    // 保存成功后页面会重新 GET 渲染设置页：输入框出现后端实际落库值
    await expect(page.locator('#setScanExtensions')).toHaveValue('.epub, .pdf');
    const s = await api.get('/api/settings');
    expect(s.json.data.scanExtensions).toEqual(['.epub', '.pdf']);
  });

  test('非法白名单不落库，界面显示后端 detail', async ({ page }) => {
    await openSettings(page);
    await page.locator('#setScanExtensions').fill('.EPUB');
    await page.locator('#setScanExtensionsSave').click();

    await expect(page.locator('#setScanExtensionsMsg')).toContainText('保存失败');
    await expect(page.locator('#setScanExtensionsMsg')).toContainText('小写');
    const s = await api.get('/api/settings');
    expect(s.json.data.scanExtensions).toEqual(DEFAULT_SCAN_EXTENSIONS);
  });

  test('列表视图不含白名单外的脏样本文件', async ({ page }) => {
    const books = await getBooks(api);
    for (const suffix of ['.jpg', '.exe', '.xlsx']) {
      expect(books.some((b) => String(b.path).toLowerCase().endsWith(suffix)), `账本里不应有 ${suffix}`).toBe(false);
    }

    await gotoApp(page);
    const list = page.locator('#bookList');
    await expect(list.locator('.book-row').first()).toBeVisible();
    await expect(list).not.toContainText('安装程序');
    await expect(list).not.toContainText('误判');
    await expect(list).not.toContainText('封面');
  });
});
