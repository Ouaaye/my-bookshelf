import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

// 方案3：分类来源要让人看得见。folder 来自文件夹线索，manual 是人改的。
// 断言只绑用户可见行为：详情页标记文案、保存后刷新仍可见、设置页 AI 控件置灰。
test.describe('分类来源追踪与展示', () => {
  let api;
  let target;
  let folder;

  test.beforeAll(async () => {
    const s = await seed();
    api = s.api;
    const books = await getBooks(api);
    target = books.find((b) => b.title === '深空信标');
    expect(target, 'fixture 里应有《深空信标》').toBeTruthy();
    folder = String(target.path).split(/[\\/]/)[0];
  });

  // 每例从空分类开始，PATCH 会一并清 provenance，repeat-each 也不受上一次影响
  async function resetCategories() {
    const cur = await api.get('/api/books/' + encodeURIComponent(target.id));
    expect(cur.json?.ok).toBe(true);
    const r = await api.patch('/api/books/' + encodeURIComponent(target.id), {
      _rev: cur.json.data._rev,
      categoryIds: [],
      clientRequestId: 'e2e-catprov-reset-' + Date.now()
    });
    expect(r.json?.ok, '重置分类应成功：' + JSON.stringify(r.json)).toBe(true);
  }

  test('详情页展示分类来源，保存后刷新仍可见', async ({ page }) => {
    await resetCategories();
    await gotoApp(page);
    await showCards(page);
    await page.locator(`#bookList .book-card[data-id="${target.id}"]`).click();
    await expect(page.locator('#dCatProv')).toContainText('未分类');

    await page.locator('#dCats').fill(`${folder}, 手工书单`);
    await page.locator('#dSave').click();

    const folderBadge = page.locator(`#dCatProv .cat-prov[data-cat="${folder}"]`);
    const manualBadge = page.locator('#dCatProv .cat-prov[data-cat="手工书单"]');
    await expect(folderBadge).toContainText('来自文件夹');
    await expect(manualBadge).toContainText('手动修改');

    // 真刷新一次：来源是落账本的，不是只改界面
    await gotoApp(page);
    await showCards(page);
    await page.locator(`#bookList .book-card[data-id="${target.id}"]`).click();
    await expect(page.locator(`#dCatProv .cat-prov[data-cat="${folder}"]`)).toContainText('来自文件夹');
    await expect(page.locator('#dCatProv .cat-prov[data-cat="手工书单"]')).toContainText('手动修改');
  });

  test('设置页 AI 分类是置灰控件，并写明第一版只做规则+文件夹线索+手动', async ({ page }) => {
    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    const ai = page.locator('#setAiCategory');
    await expect(ai).toBeVisible();
    await expect(ai).toBeDisabled();
    await expect(page.locator('.settings-card').filter({ has: ai }))
      .toContainText('第一版只做规则+文件夹线索+手动');
  });
});
