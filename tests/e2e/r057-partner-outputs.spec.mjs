import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp, showCards } from './helpers.mjs';

// R057（D47）：阅读伙伴产出入口（书卡/列表入口、modal 展示、无产出不塌陷、available:false 语义）。
// 断言只绑公开契约与可见 DOM，不碰私有函数名或内部状态。
test.describe('R057 阅读伙伴产出入口', () => {
  let api;
  let books;

  test.beforeAll(async () => {
    const s = await seed();
    api = s.api;
    books = await getBooks(api);
  });

  test('有产出的书卡与列表行显示「阅读产出 N 份」，点开展示明细且无产出卡片不塌陷', async ({ page }) => {
    expect(books.length, '沙箱书单至少需要 2 本书').toBeGreaterThanOrEqual(2);
    const withOutputBook = books[0];
    const withoutOutputBook = books.find((b) => b.id !== withOutputBook.id);

    const mockPayload = {
      ok: true,
      data: {
        available: true,
        reason: '',
        boundDirectory: 'C:\\mock-partner',
        scannedAt: '2026-12-04T08:00:00.000Z',
        total: 2,
        unmatchedCount: 1,
        items: [
          {
            bookId: withOutputBook.id,
            title: withOutputBook.title,
            outputs: [
              {
                kind: 'summary',
                name: `${withOutputBook.title}_阅读认知总结.md`,
                relativePath: `03-Book-Summary/${withOutputBook.title}_阅读认知总结.md`,
                absolutePath: `C:\\mock-partner\\03-Book-Summary\\${withOutputBook.title}_阅读认知总结.md`,
                mtime: '2026-12-04T06:30:00.000Z',
                size: 1280
              },
              {
                kind: 'history',
                name: `${withOutputBook.title}_画像变化记录.md`,
                relativePath: `04-History/${withOutputBook.title}_画像变化记录.md`,
                absolutePath: `C:\\mock-partner\\04-History\\${withOutputBook.title}_画像变化记录.md`,
                mtime: '2026-12-04T07:15:00.000Z',
                size: 640
              }
            ]
          }
        ]
      }
    };

    await page.route('**/api/partner/outputs', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockPayload) });
    });

    await gotoApp(page);

    // 列表视图：有产出的行出现入口，无产出的行保持占位
    const listRowWith = page.locator(`#bookList .book-row[data-id="${withOutputBook.id}"]`);
    const listRowWithout = page.locator(`#bookList .book-row[data-id="${withoutOutputBook.id}"]`);
    await expect(listRowWith).toBeVisible();
    const listBtn = listRowWith.locator('[data-partner-output]');
    await expect(listBtn).toBeVisible();
    await expect(listBtn).toContainText('阅读产出 2 份');
    await expect(listRowWithout.locator('[data-partner-output]')).toHaveCount(0);
    await expect(listRowWithout.locator('.row-output [data-output-state="placeholder"]')).toHaveText('—');

    // 点开列表行入口：弹出 modal，不跳到详情页
    await listBtn.click();
    await expect(page.locator('#modal')).toBeVisible();
    await expect(page.locator('#modalTitle')).toContainText('阅读产出');
    await expect(page.locator('#modalBody')).toContainText('阅读认知总结');
    await expect(page.locator('#modalBody')).toContainText('画像变化记录');
    await expect(page.locator('#modalBody')).toContainText(`${withOutputBook.title}_阅读认知总结.md`);
    await expect(page.locator('#modalBody')).toContainText(`C:\\mock-partner\\03-Book-Summary\\${withOutputBook.title}_阅读认知总结.md`);
    await expect(page.locator('#modalBody')).toContainText('双击打开');
    await expect(page.locator('section.view.active')).toHaveAttribute('data-view', 'shelf');

    await page.locator('#modalBody [data-partner-show-path]').first().click();
    await expect(page.locator('#toast')).toBeVisible();
    await expect(page.locator('#toast')).toContainText('本地文件：');
    await expect(page.locator('#toast')).toContainText(`${withOutputBook.title}_阅读认知总结.md`);

    await page.locator('#modalOk').click();
    await expect(page.locator('#modal')).toBeHidden();

    // 切到卡片视图：有产出书卡显示入口，无产出书卡无入口且产出层占位不塌陷
    await showCards(page);
    const cardWith = page.locator(`#bookList .book-card[data-id="${withOutputBook.id}"]`);
    const cardWithout = page.locator(`#bookList .book-card[data-id="${withoutOutputBook.id}"]`);
    await expect(cardWith.locator('[data-partner-output]')).toContainText('阅读产出 2 份');
    await expect(cardWithout.locator('[data-partner-output]')).toHaveCount(0);

    const placeholderBox = await cardWithout.locator('[data-layer="output"]').boundingBox();
    expect(placeholderBox, '无产出书卡仍应保留产出层占位').toBeTruthy();
    expect(placeholderBox.height, '无产出书卡产出层占位高度不应塌陷为 0').toBeGreaterThanOrEqual(20);

    // 点开卡片产出入口
    await cardWith.locator('[data-partner-output]').click();
    await expect(page.locator('#modal')).toBeVisible();
    await expect(page.locator('#modalBody')).toContainText(`${withOutputBook.title}_画像变化记录.md`);
    await page.locator('#modalOk').click();
    await expect(page.locator('#modal')).toBeHidden();
  });

  test('available:false 时全站不显示产出入口，设置页显示未绑定/读不到而非「0 份」', async ({ page }) => {
    const unavailablePayload = {
      ok: true,
      data: {
        available: false,
        reason: '测试目录不存在',
        boundDirectory: 'C:\\missing-partner',
        scannedAt: '2026-12-04T08:00:00.000Z',
        total: 0,
        unmatchedCount: 0,
        items: []
      }
    };

    await page.route('**/api/partner/outputs', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(unavailablePayload) });
    });

    await gotoApp(page);
    await expect(page.locator('#bookList [data-partner-output]')).toHaveCount(0);

    await showCards(page);
    await expect(page.locator('#bookList [data-partner-output]')).toHaveCount(0);
    await expect(page.locator('#bookList')).not.toContainText('阅读产出 0 份');

    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    const partnerBadge = page.locator('#partnerDirBadge');
    await expect(partnerBadge).toBeVisible();
    await expect(partnerBadge).toContainText('未绑定 / 读不到');
    await expect(partnerBadge).toContainText('测试目录不存在');
    await expect(partnerBadge).not.toContainText('0 份');
    await expect(page.locator('#setPartnerDir')).toBeVisible();
    await expect(page.locator('#partnerDirEffective')).toContainText('当前生效：');
  });
});
