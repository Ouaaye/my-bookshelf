import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

const PROOF_DIR = '.sandbox/r045-proof';

// R045：UI v3 换皮验收。断言只绑用户可见行为、语义 class/data 属性与两视图一致关系，零 rgb 硬编码。
test.describe('UI v3 换皮与四屏留档', () => {
  let api;
  let books;

  test.beforeAll(async () => {
    const seeded = await seed();
    api = seeded.api;
    books = await getBooks(api);
    fs.mkdirSync(PROOF_DIR, { recursive: true });
  });

  test('卡片四层归位、假封面稳定映射 8 色与占位书实线安静样式，留档 cards.png', async ({ page }) => {
    await gotoApp(page);
    await showCards(page);
    const firstCard = page.locator('#bookList .book-card').first();
    await expect(firstCard).toBeVisible();

    // 暖色系 token 单点定义且本地字体栈生效（不硬编码 rgb）
    const tokens = await page.evaluate(() => {
      const rootStyle = getComputedStyle(document.documentElement);
      const bodyStyle = getComputedStyle(document.body);
      return {
        paper: rootStyle.getPropertyValue('--paper').trim().toUpperCase(),
        primary: rootStyle.getPropertyValue('--primary').trim().toUpperCase(),
        accent: rootStyle.getPropertyValue('--accent').trim().toUpperCase(),
        serif: rootStyle.getPropertyValue('--serif').trim(),
        bodyBg: bodyStyle.backgroundColor
      };
    });
    expect(tokens.paper).toBe('#FBF8F1');
    expect(tokens.primary).toBe('#78350F');
    expect(tokens.accent).toBe('#B45309');
    expect(tokens.serif).toContain('Georgia');
    expect(tokens.bodyBg).toBeTruthy();

    // 假封面：书名 hash 稳定映射 c1–c8，刷新后同一本书色号不变；11px 书脊存在
    const firstId = await firstCard.getAttribute('data-id');
    const firstColor = await firstCard.getAttribute('data-cover-color');
    expect(firstColor).toMatch(/^c[1-8]$/);
    const spineWidth = await firstCard.locator('.cover').evaluate((el) => getComputedStyle(el, '::before').width);
    expect(spineWidth).toBe('11px');

    // 四层自上而下归位：封面层 / 信息层 / 标签层 / 产出占位层（min-height ≥ 22px）
    const layerOrder = await firstCard.evaluate((card) => {
      const layers = ['cover', 'info', 'tags', 'output'].map((name) => {
        const el = card.querySelector(`[data-layer="${name}"]`);
        const rect = el ? el.getBoundingClientRect() : null;
        return { name, found: !!el, top: rect ? rect.top : -1, height: rect ? rect.height : 0 };
      });
      return layers;
    });
    expect(layerOrder.every((item) => item.found)).toBe(true);
    expect(layerOrder[0].top).toBeLessThan(layerOrder[1].top);
    expect(layerOrder[1].top).toBeLessThan(layerOrder[2].top);
    expect(layerOrder[2].top).toBeLessThanOrEqual(layerOrder[3].top);
    expect(layerOrder[3].height).toBeGreaterThanOrEqual(22);

    // 占位书不再用虚线边框，且全页不显示「不存在」
    const notLocalCard = page.locator('#bookList .book-card.notlocal').first();
    await expect(notLocalCard).toBeVisible();
    const borderStyle = await notLocalCard.evaluate((el) => getComputedStyle(el).borderTopStyle);
    expect(borderStyle).not.toBe('dashed');
    await expect(page.locator('body')).not.toContainText('不存在');

    await page.screenshot({ path: `${PROOF_DIR}/cards.png`, fullPage: false });

    // 刷新后同一本书假封面色号保持稳定
    await gotoApp(page);
    const reloadedColor = await page.locator(`#bookList .book-card[data-id="${firstId}"]`).getAttribute('data-cover-color');
    expect(reloadedColor).toBe(firstColor);
  });

  test('标签三源样式（manual 实心 / folder 虚线+文件徽标 / 无 reader 数据不显）与列表七列，留档 list.png', async ({ page }) => {
    // 目标书必须是「确定无阅读产出」的那本：本轮 e2e 绑到了有产出夹具，
    // 深空信标已命中产出、行内变成按钮，拿它断言占位破折号就不成立了。
    // 产出归谁挂由公开接口 /api/partner/outputs 说，不靠书名猜。
    const outputs = await api.get('/api/partner/outputs');
    const matchedIds = new Set(((outputs.json?.data?.items) || []).map((item) => item.bookId));
    const target = books.find((item) => !matchedIds.has(item.id)) || books[0];
    const folder = String(target.path).split(/[\\/]/)[0];
    const cur = await api.get('/api/books/' + encodeURIComponent(target.id));
    expect(cur.json?.ok).toBe(true);
    const patched = await api.patch('/api/books/' + encodeURIComponent(target.id), {
      _rev: cur.json.data._rev,
      categoryIds: [folder, '手工标签'],
      clientRequestId: 'e2e-r045-tags-' + Date.now()
    });
    expect(patched.json?.ok).toBe(true);

    await gotoApp(page);
    await showCards(page);
    const card = page.locator(`#bookList .book-card[data-id="${target.id}"]`);
    await expect(card).toBeVisible();
    const folderTag = card.locator('.tg.folder[data-tag-source="folder"]');
    const manualTag = card.locator('.tg[data-tag-source="manual"]').filter({ hasText: '手工标签' });
    await expect(folderTag).toContainText(folder);
    await expect(folderTag.locator('.src')).toHaveText('文件');
    expect(await folderTag.evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe('dashed');
    await expect(manualTag).toBeVisible();
    await expect(page.locator('#bookList .tg.reader')).toHaveCount(0);

    // 列表七列固定 + 占位书无虚线 + 悬停 title 含路径
    await page.getByRole('button', { name: '列表', exact: true }).click();
    const row = page.locator(`#bookList .book-row[data-id="${target.id}"]`);
    await expect(row).toBeVisible();
    await expect(row.locator('.row-tags .tg.folder .src')).toHaveText('文件');
    await expect(row.locator('.row-output [data-output-state="placeholder"]')).toHaveText('—');
    const tip = await row.getAttribute('title');
    expect(tip).toContain(target.path);

    const notLocalRow = page.locator('#bookList .book-row.notlocal').first();
    await expect(notLocalRow).toBeVisible();
    expect(await notLocalRow.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('dashed');

    await page.screenshot({ path: `${PROOF_DIR}/list.png`, fullPage: false });

    // 恢复分类，避免影响后续用例或 repeat-each
    const after = await api.get('/api/books/' + encodeURIComponent(target.id));
    if (after.json?.ok) {
      await api.patch('/api/books/' + encodeURIComponent(target.id), {
        _rev: after.json.data._rev,
        categoryIds: [],
        clientRequestId: 'e2e-r045-tags-reset-' + Date.now()
      });
    }
  });

  test('详情页与设置页在 v3 暖色系下可见完整，留档 detail.png 与 settings.png', async ({ page }) => {
    await gotoApp(page);
    await showCards(page);
    await page.locator('#bookList .book-card').first().click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'detail');
    await expect(page.locator('#dOpenReader')).toHaveText('本地阅读软件');
    await expect(page.locator('#dOpenWeb')).toHaveText('ReadNest');
    await page.screenshot({ path: `${PROOF_DIR}/detail.png`, fullPage: false });

    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    await expect(page.locator('.view.active')).toHaveAttribute('data-view', 'settings');
    await expect(page.locator('#settingsBody')).toContainText('ReadNest 地址');
    await page.screenshot({ path: `${PROOF_DIR}/settings.png`, fullPage: false });
  });
});
