// R054 验收（绑定公开 HTTP GET /api/books、GET /api/settings 与文件夹视角可见 DOM 行为）：
// ① 01-文学 / 02-技术 / 03-占位 三个分组出现且总本数、逐档状态计数、未标记数与账本推算一致；
// ② 点某文件夹只显示该组内的书且点书卡能进详情；
// ③ 切一个筛选（状态 chip）后文件夹视角分组与计数不变且说明文案可见；
// ④ 面包屑/返回能回到文件夹列表与书架；无 BOOK_DIR 时回落按父目录名分组并展示提示。
import { test, expect } from '@playwright/test';
import { gotoApp, seed, getBooks } from './helpers.mjs';

function normalizeSlash(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function relativeFolder(bookPath, bookDir) {
  const normPath = normalizeSlash(bookPath);
  const normRoot = normalizeSlash(bookDir);
  if (normRoot && normPath.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) {
    const rel = normPath.slice(normRoot.length).replace(/^\/+/, '');
    const idx = rel.lastIndexOf('/');
    return idx >= 0 ? rel.slice(0, idx) : '根目录';
  }
  const idx = normPath.lastIndexOf('/');
  const dir = idx >= 0 ? normPath.slice(0, idx) : '';
  const segs = dir.split('/').filter(Boolean);
  return segs.length ? segs[segs.length - 1] : '根目录';
}

function computeExpectedGroups(books, bookDir) {
  const map = new Map();
  for (const book of books) {
    const label = relativeFolder(book.path, bookDir);
    const key = label.toLowerCase();
    if (!map.has(key)) {
      map.set(key, { key, label, books: [], statusCounts: {}, unmarked: 0 });
    }
    const group = map.get(key);
    group.books.push(book);
    if (book.statusId) {
      group.statusCounts[book.statusId] = (group.statusCounts[book.statusId] || 0) + 1;
    } else {
      group.unmarked += 1;
    }
  }
  return map;
}

test.describe('R054 文件夹视角', () => {
  test('列出三个文件夹分组与逐档状态计数、点组筛书进详情、切筛选计数不变且可回书架', async ({ page }) => {
    const { api } = await seed();
    const settingsRes = await api.get('/api/settings');
    expect(settingsRes.status).toBe(200);
    const bookDir = settingsRes.json.data.BOOK_DIR;
    const statuses = settingsRes.json.data.statuses || [];
    expect(statuses.length).toBeGreaterThanOrEqual(4);

    const initialBooks = await getBooks(api);
    const litBooks = initialBooks.filter((b) => relativeFolder(b.path, bookDir) === '01-文学');
    const techBooks = initialBooks.filter((b) => relativeFolder(b.path, bookDir) === '02-技术');
    const placeBooks = initialBooks.filter((b) => relativeFolder(b.path, bookDir) === '03-占位');
    expect(litBooks.length).toBeGreaterThanOrEqual(2);
    expect(techBooks.length).toBeGreaterThanOrEqual(1);
    expect(placeBooks.length).toBeGreaterThanOrEqual(1);

    const mutated = [
      { book: litBooks[0], nextStatus: 'read' },
      { book: litBooks[1], nextStatus: 'reading' },
      { book: techBooks[0], nextStatus: 'want' },
      { book: placeBooks[0], nextStatus: null }
    ];
    const originals = mutated.map(({ book }) => ({ id: book.id, statusId: book.statusId ?? null }));

    for (let i = 0; i < mutated.length; i++) {
      const { book, nextStatus } = mutated[i];
      const res = await api.patch('/api/books/' + encodeURIComponent(book.id), {
        _rev: book._rev,
        statusId: nextStatus,
        clientRequestId: `r054-e2e-setup-${i}-${Date.now()}`
      });
      expect(res.status).toBe(200);
    }

    try {
      const latestBooks = await getBooks(api);
      const expectedGroups = computeExpectedGroups(latestBooks, bookDir);

      await gotoApp(page);

      // 切到文件夹视角，校验三个分组与总本数、逐档状态计数、未标记数
      await page.locator('#viewtabs .tab[data-view="folders"]').click();
      await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'folders');
      await expect(page.locator('#folderScopeNote')).toContainText('文件夹视角显示全部书目，不随筛选变化');
      await expect(page.locator('#folderFallbackNote')).toBeHidden();

      for (const folderLabel of ['01-文学', '02-技术', '03-占位']) {
        const expected = expectedGroups.get(folderLabel.toLowerCase());
        expect(expected).toBeTruthy();
        const card = page.locator(`#folderGroups .folder-card[data-folder-label="${folderLabel}"]`);
        await expect(card).toBeVisible();
        await expect(card.locator('.folder-total .num')).toHaveText(String(expected.books.length));
        for (const st of statuses) {
          const badge = card.locator(`.folder-status-badge[data-status-id="${st.id}"]`);
          await expect(badge).toContainText(st.name);
          await expect(badge.locator('.num')).toHaveText(String(expected.statusCounts[st.id] || 0));
        }
        await expect(card.locator('.folder-status-badge[data-status-id="__unmarked__"] .num'))
          .toHaveText(String(expected.unmarked));
      }

      // ② 点 02-技术 只显示该组内的书，且点击书卡能进入详情页
      const expectedTech = expectedGroups.get('02-技术');
      await page.locator('#folderGroups .folder-card[data-folder-label="02-技术"]').click();
      await expect(page.locator('#folderBooksPane')).toBeVisible();
      await expect(page.locator('#folderSelectedTitle')).toHaveText('02-技术');
      await expect(page.locator('#folderSelectedCount')).toHaveText(`共 ${expectedTech.books.length} 本`);

      const folderItems = page.locator('#folderBookList .book-row, #folderBookList .book-card');
      await expect(folderItems).toHaveCount(expectedTech.books.length);
      const visibleIds = await folderItems.evaluateAll((nodes) => nodes.map((n) => n.dataset.id).sort());
      expect(visibleIds).toEqual(expectedTech.books.map((b) => b.id).sort());

      await folderItems.first().click();
      await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'detail');
      await expect(page.locator('#detailBody .detail-title')).toBeVisible();

      // ③ 返回书架并切状态筛选（点状态 chip），再回到文件夹视角验证分组与计数不变且说明文案可见
      await page.locator('#backList').click();
      await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'shelf');
      const readingPill = page.locator('#statusCols .status-pill[data-st="reading"]');
      await readingPill.click();
      await expect(readingPill).toHaveClass(/active/);

      await page.locator('#viewtabs .tab[data-view="folders"]').click();
      await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'folders');
      await expect(page.locator('#folderScopeNote')).toBeVisible();
      await expect(page.locator('#folderScopeNote')).toContainText('文件夹视角显示全部书目，不随筛选变化');

      // 点面包屑「文件夹」回到分组列表，确认三个分组与总本数/逐档计数不受筛选影响
      await page.locator('#btnFolderCrumbRoot').click();
      await expect(page.locator('#folderGroups')).toBeVisible();
      for (const folderLabel of ['01-文学', '02-技术', '03-占位']) {
        const expected = expectedGroups.get(folderLabel.toLowerCase());
        const card = page.locator(`#folderGroups .folder-card[data-folder-label="${folderLabel}"]`);
        await expect(card).toBeVisible();
        await expect(card.locator('.folder-total .num')).toHaveText(String(expected.books.length));
        for (const st of statuses) {
          await expect(card.locator(`.folder-status-badge[data-status-id="${st.id}"] .num`))
            .toHaveText(String(expected.statusCounts[st.id] || 0));
        }
      }

      // ④ 面包屑/返回书架按钮能回到书架
      await page.locator('#btnFolderToShelf').click();
      await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'shelf');
    } finally {
      const current = await getBooks(api);
      for (let i = 0; i < originals.length; i++) {
        const orig = originals[i];
        const found = current.find((b) => b.id === orig.id);
        if (!found) continue;
        await api.patch('/api/books/' + encodeURIComponent(found.id), {
          _rev: found._rev,
          statusId: orig.statusId,
          clientRequestId: `r054-e2e-restore-${i}-${Date.now()}`
        });
      }
    }
  });

  test('未取到 BOOK_DIR 时回落按父目录名分组并展示提示，且分页取全量', async ({ page }) => {
    const { api } = await seed();
    const allBooks = await getBooks(api);
    expect(allBooks.length).toBeGreaterThanOrEqual(2);

    const requestedPages = [];
    await page.route('**/api/settings', async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      if (json && json.ok && json.data) {
        json.data.BOOK_DIR = '';
      }
      await route.fulfill({ response: res, json });
    });

    await page.route('**/api/books*', async (route) => {
      const url = new URL(route.request().url());
      const pageSize = Number(url.searchParams.get('pageSize') || '50');
      const pageNum = Number(url.searchParams.get('page') || '1');
      if (pageSize === 200) {
        requestedPages.push(pageNum);
        const half = Math.ceil(allBooks.length / 2);
        const slice = pageNum === 1 ? allBooks.slice(0, half) : allBooks.slice(half);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              items: slice,
              total: allBooks.length,
              page: pageNum,
              pageSize: 200,
              facets: { statusId: {}, hashState: {}, categories: {}, tags: {}, ledgerLoaded: true }
            }
          })
        });
        return;
      }
      await route.continue();
    });

    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="folders"]').click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'folders');
    await expect(page.locator('#folderFallbackNote')).toBeVisible();
    await expect(page.locator('#folderFallbackNote')).toContainText('按目录名分组（未取到书库根目录）');
    await expect(page.locator('#folderGroups .folder-card')).toHaveCount(3);
    expect(requestedPages).toEqual([1, 2]);
  });
});
