// R051 验收（绑定公开 HTTP GET /api/books 的 facets.categories/tags 与侧栏可见 DOM 行为）：
// 侧栏分类/标签 pill 显示全局本数且与 seed() 账本一致、切筛选后计数不跳变、点击 pill 可筛选并回到第 1 页。
import { test, expect } from '@playwright/test';
import { gotoApp, seed, getBooks } from './helpers.mjs';

function computeGlobalCounts(books, field) {
  const counts = new Map();
  for (const book of books) {
    const values = Array.isArray(book[field]) ? book[field] : [];
    for (const name of new Set(values)) {
      if (typeof name === 'string' && name) {
        counts.set(name, (counts.get(name) || 0) + 1);
      }
    }
  }
  return counts;
}

test.describe('R051 侧栏分类与标签全局计数', () => {
  test('侧栏显示全局本数、切筛选不跳变、点选筛选并回到第 1 页', async ({ page }) => {
    const { api } = await seed();
    const initialBooks = await getBooks(api);
    expect(initialBooks.length).toBeGreaterThanOrEqual(2);

    const b1 = initialBooks[0];
    const b2 = initialBooks[1];
    const orig1 = { statusId: b1.statusId, categoryIds: b1.categoryIds || [], tags: b1.tags || [] };
    const orig2 = { statusId: b2.statusId, categoryIds: b2.categoryIds || [], tags: b2.tags || [] };

    const sharedCat = 'R051全局分类';
    const singleCat = 'R051单本分类';
    const sharedTag = 'R051全局标签';
    const singleTag = 'R051单本标签';

    const patch1 = await api.patch('/api/books/' + encodeURIComponent(b1.id), {
      _rev: b1._rev,
      statusId: 'reading',
      categoryIds: [sharedCat, singleCat],
      tags: [sharedTag, singleTag],
      clientRequestId: 'r051-e2e-b1-' + Date.now()
    });
    const patch2 = await api.patch('/api/books/' + encodeURIComponent(b2.id), {
      _rev: b2._rev,
      statusId: 'want',
      categoryIds: [sharedCat],
      tags: [sharedTag],
      clientRequestId: 'r051-e2e-b2-' + Date.now()
    });
    expect(patch1.status).toBe(200);
    expect(patch2.status).toBe(200);

    try {
      const latestBooks = await getBooks(api);
      const expectedCats = computeGlobalCounts(latestBooks, 'categoryIds');
      const expectedTags = computeGlobalCounts(latestBooks, 'tags');

      // 模拟多页场景以验证点选分类/标签 pill 时复位到第 1 页
      await page.route('**/api/books*', async (route) => {
        const url = new URL(route.request().url());
        const hasFacetFilter = url.searchParams.has('categoryIds')
          || url.searchParams.has('tags')
          || url.searchParams.has('statusId');
        if (hasFacetFilter) {
          await route.continue();
          return;
        }
        const res = await route.fetch();
        const json = await res.json();
        if (json && json.ok && json.data) {
          json.data.total = 60;
          if (url.searchParams.get('page') === '2' && (!json.data.items || json.data.items.length === 0)) {
            json.data.items = [patch1.json.data];
          }
        }
        await route.fulfill({ response: res, json });
      });

      await gotoApp(page);

      const sharedCatPill = page.locator(`#categoryFilter .tag-pill[data-cat="${sharedCat}"]`);
      const singleCatPill = page.locator(`#categoryFilter .tag-pill[data-cat="${singleCat}"]`);
      const sharedTagPill = page.locator(`#tagFilter .tag-pill[data-tag="${sharedTag}"]`);
      const singleTagPill = page.locator(`#tagFilter .tag-pill[data-tag="${singleTag}"]`);

      await expect(sharedCatPill).toBeVisible();
      await expect(sharedCatPill.locator('.num')).toHaveText(String(expectedCats.get(sharedCat)));
      await expect(singleCatPill.locator('.num')).toHaveText(String(expectedCats.get(singleCat)));
      await expect(sharedTagPill.locator('.num')).toHaveText(String(expectedTags.get(sharedTag)));
      await expect(singleTagPill.locator('.num')).toHaveText(String(expectedTags.get(singleTag)));

      // 切状态筛选后，侧栏分类/标签全局本数不跳变
      const readingBtn = page.locator('#statusCols .status-pill[data-st="reading"]');
      await readingBtn.click();
      await expect(readingBtn).toHaveClass(/active/);
      await expect(sharedCatPill.locator('.num')).toHaveText(String(expectedCats.get(sharedCat)));
      await expect(singleCatPill.locator('.num')).toHaveText(String(expectedCats.get(singleCat)));
      await expect(sharedTagPill.locator('.num')).toHaveText(String(expectedTags.get(sharedTag)));
      await expect(singleTagPill.locator('.num')).toHaveText(String(expectedTags.get(singleTag)));

      // 恢复「全部」，翻到第 2 页后点分类 pill，应筛选并回到第 1 页且计数不变
      await page.locator('#statusCols .status-pill[data-st=""]').click();
      await expect(page.locator('#pager')).toContainText('1 / 2');
      await page.locator('#nextPage').click();
      await expect(page.locator('#listCount')).toContainText('第 2 页');

      await singleCatPill.click();
      await expect(singleCatPill).toHaveClass(/active/);
      await expect(page.locator('#listCount')).toContainText('共 1 本 · 第 1 页');
      await expect(sharedCatPill.locator('.num')).toHaveText(String(expectedCats.get(sharedCat)));
      await expect(sharedTagPill.locator('.num')).toHaveText(String(expectedTags.get(sharedTag)));
    } finally {
      const current = await getBooks(api);
      const cur1 = current.find((x) => x.id === b1.id);
      const cur2 = current.find((x) => x.id === b2.id);
      if (cur1) {
        await api.patch('/api/books/' + encodeURIComponent(cur1.id), {
          _rev: cur1._rev,
          statusId: orig1.statusId,
          categoryIds: orig1.categoryIds,
          tags: orig1.tags,
          clientRequestId: 'r051-e2e-restore1-' + Date.now()
        });
      }
      if (cur2) {
        await api.patch('/api/books/' + encodeURIComponent(cur2.id), {
          _rev: cur2._rev,
          statusId: orig2.statusId,
          categoryIds: orig2.categoryIds,
          tags: orig2.tags,
          clientRequestId: 'r051-e2e-restore2-' + Date.now()
        });
      }
    }
  });
});
