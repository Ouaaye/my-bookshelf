import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

const BOOK_DIR = path.resolve('tests/fixtures/book');

// 三条硬交互规则里的两条：写冲突要明确提示、危险操作要二次确认并列完整路径
test.describe('危险操作与写冲突', () => {
  test.beforeAll(async () => { await seed(); });

  test('写冲突给契约文案，不静默失败', async ({ page }) => {
    await gotoApp(page);
    await showCards(page);
    await page.locator('#bookList .book-card').first().click();
    await expect(page.locator('#dSave')).toBeVisible();

    // 拦 PATCH 回一个 409，验前端怎么处理（不用真去制造并发）
    await page.route('**/api/books/*', async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'REV_CONFLICT', message: '版本冲突', detail: { expectedRev: 1, actualRev: 2 } }
        })
      });
    });

    await page.locator('#dSave').click();
    await expect(page.locator('#toast')).toContainText('这本书刚被改过，请重载后再改');
    await expect(page.locator('#toast')).toHaveClass(/err/);
  });

  test('删除重复本：二次确认列完整路径，取消后文件一个字节没动', async ({ page }) => {
    const { api } = await seed();
    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="duplicates"]').click();
    await page.locator('#btnDupScan').click();

    const group = page.locator('.dup-group').first();
    await expect(group).toBeVisible({ timeout: 30_000 });
    await group.locator('[data-delgroup]').click();

    const modal = page.locator('#modal');
    await expect(modal).toBeVisible();
    const body = page.locator('#modalBody');
    await expect(body).toContainText('保留本');
    await expect(body).toContainText(/01-文学[\\/][^\n]+\.epub/);
    await expect(page.locator('#modalOk')).toHaveText('确认删除');

    await page.locator('#modalCancel').click();
    await expect(modal).toBeHidden();

    // 取消 = 不执行：账本里还在，磁盘上也还在
    const books = await getBooks(api);
    const victim = books.find((b) => b.path.includes('z-lib.org'));
    expect(victim, '重复本应仍在账本里').toBeTruthy();
    expect(fs.existsSync(path.join(BOOK_DIR, victim.path)), '重复本文件应仍在磁盘上').toBe(true);
  });
});
