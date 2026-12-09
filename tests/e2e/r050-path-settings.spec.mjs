import { test, expect } from '@playwright/test';
import path from 'node:path';
import { seed, getBooks, gotoApp } from './helpers.mjs';

// R050：设置页路径徽章、当前生效值、改 BOOK_DIR 前确认弹窗，以及分类/标签 pill 重置页码。
// 断言只绑公开契约与用户可见 DOM，不碰 app.js 内部状态。
test.describe('R050 路径设置页与筛选页码重置', () => {
  let api;
  let originalSettings;

  test.beforeAll(async () => {
    const s = await seed();
    api = s.api;
    const res = await api.get('/api/settings');
    originalSettings = res.json.data;
  });

  test.afterEach(async () => {
    if (!api || !originalSettings) return;
    const cur = await api.get('/api/settings');
    const now = cur.json?.data || {};
    if (
      now.BOOK_DIR !== originalSettings.BOOK_DIR ||
      now.readerDataDirectory !== originalSettings.readerDataDirectory ||
      now.readerBaseUrl !== originalSettings.readerBaseUrl
    ) {
      const restored = await api.patch('/api/settings', {
        BOOK_DIR: originalSettings.BOOK_DIR,
        readerDataDirectory: originalSettings.readerDataDirectory,
        readerBaseUrl: originalSettings.readerBaseUrl,
        clientRequestId: 'r050-restore-' + Date.now()
      });
      if (restored.status !== 200 || !restored.json?.ok) {
        throw new Error('还原路径设置失败：' + JSON.stringify(restored.json));
      }
    }
  });

  test('设置页显示两枚真实校验徽章、当前生效值与 ReadNest 深链说明', async ({ page }) => {
    const booksRes = await api.get('/api/books?pageSize=1');
    const bookTotal = booksRes.json.data.total;
    const readerRes = await api.post('/api/reader/validate', {});
    const readerData = readerRes.json.data;

    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();

    const bookBadge = page.locator('#bookDirBadge');
    await expect(bookBadge).toBeVisible();
    await expect(bookBadge).toContainText(`✓ 已生效 · ${bookTotal} 本`);

    const readerBadge = page.locator('#readerDirBadge');
    await expect(readerBadge).toBeVisible();
    if (readerData.available) {
      const expectedInvalid = readerData.invalidCount ? ` · 异常 ${readerData.invalidCount} 条` : '';
      await expect(readerBadge).toHaveText(`✓ 可用 · ${readerData.bookCount} 本${expectedInvalid}`);
    } else {
      await expect(readerBadge).toContainText('✕ 不可用');
    }

    await expect(page.locator('#bookDirEffective')).toContainText(`当前生效：${originalSettings.BOOK_DIR}`);
    await expect(page.locator('#readerDirEffective')).toContainText(`当前生效：${originalSettings.readerDataDirectory}`);
    await expect(page.locator('#readerBaseEffective')).toContainText(`当前生效：${originalSettings.readerBaseUrl}`);
    await expect(page.locator('#settingsBody')).toContainText('仅用于生成深链，书架不代理阅读器内容');
    await expect(page.locator('#settingsBody')).not.toContainText('浏览选目录');
  });

  test('改 BOOK_DIR 后徽章转待保存，点保存弹确认：取消不发 PATCH 且保留输入，确认才生效', async ({ page }) => {
    const altBookDir = path.join(originalSettings.BOOK_DIR, '01-文学');
    let patchCalls = 0;
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() === 'PATCH') patchCalls += 1;
      await route.continue();
    });

    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();

    const bookInput = page.locator('#setBookDir');
    await expect(bookInput).toHaveValue(originalSettings.BOOK_DIR);

    await bookInput.fill(altBookDir);
    await expect(page.locator('#bookDirBadge')).toHaveText('待保存');
    await expect(page.locator('#bookDirEffective')).toContainText(`当前生效：${originalSettings.BOOK_DIR}`);

    await page.locator('#setPathsSave').click();
    await expect(page.locator('#modal')).toBeVisible();
    await expect(page.locator('#modalBody')).toContainText('下次扫描');
    await expect(page.locator('#modalBody')).toContainText('不删不改');
    await expect(page.locator('#modalBody')).toContainText('只读');

    await page.locator('#modalCancel').click();
    await expect(page.locator('#modal')).toBeHidden();
    expect(patchCalls, '取消确认后不应发送 PATCH /api/settings').toBe(0);
    await expect(bookInput).toHaveValue(altBookDir);
    await expect(page.locator('#bookDirEffective')).toContainText(`当前生效：${originalSettings.BOOK_DIR}`);

    await page.locator('#setPathsSave').click();
    await expect(page.locator('#modal')).toBeVisible();
    await page.locator('#modalOk').click();

    await expect(page.locator('#modal')).toBeHidden();
    await expect(page.locator('#bookDirEffective')).toContainText(`当前生效：${altBookDir}`);
    await expect(page.locator('#bookDirBadge')).toContainText('✓ 已生效 ·');
    expect(patchCalls, '确认后应发送一次 PATCH /api/settings').toBe(1);
  });

  test('无效 BOOK_DIR 确认保存被后端拒绝后显示可见反馈，且当前生效值不变', async ({ page }) => {
    const invalidDir = path.join(originalSettings.BOOK_DIR, '__r050_nonexistent_dir__');

    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();

    await page.locator('#setBookDir').fill(invalidDir);
    await expect(page.locator('#bookDirBadge')).toHaveText('待保存');

    await page.locator('#setPathsSave').click();
    await expect(page.locator('#modal')).toBeVisible();
    await page.locator('#modalOk').click();

    await expect(page.locator('#modal')).toBeHidden();
    await expect(page.locator('#setPathsMsg')).toContainText('保存失败');
    await expect(page.locator('#bookDirEffective')).toContainText(`当前生效：${originalSettings.BOOK_DIR}`);
    await expect(page.locator('#setBookDir')).toHaveValue(invalidDir);
  });

  test('切到第 2 页后点分类或标签 pill，回到第 1 页且列表非空', async ({ page }) => {
    const books = await getBooks(api);
    const target = books[0];
    expect(target, '沙箱应至少有一本书').toBeTruthy();
    const origCategories = Array.isArray(target.categoryIds) ? target.categoryIds.slice() : [];
    const origTags = Array.isArray(target.tags) ? target.tags.slice() : [];
    const patched = await api.patch('/api/books/' + encodeURIComponent(target.id), {
      _rev: target._rev,
      categoryIds: origCategories.includes('R050分类') ? origCategories : [...origCategories, 'R050分类'],
      tags: origTags.includes('R050标签') ? origTags : [...origTags, 'R050标签'],
      clientRequestId: 'r050-pill-setup-' + Date.now()
    });
    expect(patched.status, '给测试书补分类和标签应成功').toBe(200);

    try {
      await page.route('**/api/books*', async (route) => {
        const url = new URL(route.request().url());
        const hasFilter = url.searchParams.has('categoryIds') || url.searchParams.has('tags');
        if (hasFilter) {
          await route.continue();
          return;
        }
        const res = await route.fetch();
        const json = await res.json();
        if (json && json.ok && json.data) {
          json.data.total = 60;
          if (url.searchParams.get('page') === '2' && (!json.data.items || json.data.items.length === 0)) {
            json.data.items = [patched.json.data];
          }
        }
        await route.fulfill({ response: res, json });
      });

      await gotoApp(page);
      await expect(page.locator('#pager')).toContainText('1 / 2');

      await page.locator('#nextPage').click();
      await expect(page.locator('#listCount')).toContainText('第 2 页');
      await expect(page.locator('#pager')).toContainText('2 / 2');

      const catPill = page.locator('#categoryFilter .tag-pill', { hasText: 'R050分类' });
      await expect(catPill).toBeVisible();
      await catPill.click();
      await expect(page.locator('#listCount')).toContainText('第 1 页');
      await expect(page.locator('#pager')).toContainText('1 / 1');
      await expect(page.locator('#bookList .book-row').first()).toBeVisible();

      // 取消分类筛选，切到第 2 页后再验证标签 pill 同样重置回第 1 页
      await catPill.click();
      await expect(page.locator('#pager')).toContainText('1 / 2');
      await page.locator('#nextPage').click();
      await expect(page.locator('#listCount')).toContainText('第 2 页');

      const tagPill = page.locator('#tagFilter .tag-pill', { hasText: 'R050标签' });
      await expect(tagPill).toBeVisible();
      await tagPill.click();
      await expect(page.locator('#listCount')).toContainText('第 1 页');
      await expect(page.locator('#pager')).toContainText('1 / 1');
      await expect(page.locator('#bookList .book-row').first()).toBeVisible();
    } finally {
      const latest = (await getBooks(api)).find((b) => b.id === target.id);
      if (latest) {
        await api.patch('/api/books/' + encodeURIComponent(target.id), {
          _rev: latest._rev,
          categoryIds: origCategories,
          tags: origTags,
          clientRequestId: 'r050-pill-restore-' + Date.now()
        });
      }
    }
  });
});
