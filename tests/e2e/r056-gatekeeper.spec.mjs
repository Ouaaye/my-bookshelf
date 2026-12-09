import { test, expect } from '@playwright/test';
import { gotoApp } from './helpers.mjs';

test.describe('R056 加书守门员（GET /api/books/gatekeep）', () => {
  test('三态文案、候选展示、setInputFiles 触发与超 8 条截断提示', async ({ page }) => {
    let capturedQueries = [];
    await page.route('**/api/books/gatekeep*', async (route) => {
      const url = new URL(route.request().url());
      const name = url.searchParams.get('name') || '';
      const size = url.searchParams.get('size');
      capturedQueries.push({ name, size });

      if (name.includes('已有样本')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              verdict: 'exists',
              parsed: { title: '已有样本', author: '作者甲' },
              matches: [
                {
                  id: 'mock-book-1',
                  title: '已有样本正本',
                  author: '作者甲',
                  hashState: 'not_local',
                  size: 12345,
                  sizeEqual: true,
                  reason: 'same-key'
                }
              ],
              matchTotal: 11,
              checkedAt: '2026-12-04T00:00:00.000Z'
            }
          })
        });
      }

      if (name.includes('疑似样本')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              verdict: 'suspected',
              parsed: { title: '疑似样本导读', author: '作者乙' },
              matches: [
                {
                  id: 'mock-book-2',
                  title: '疑似样本原著',
                  author: '作者乙',
                  hashState: 'verified',
                  size: 9876,
                  sizeEqual: false,
                  reason: 'title-like'
                }
              ],
              matchTotal: 1,
              checkedAt: '2026-12-04T00:00:00.000Z'
            }
          })
        });
      }

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            verdict: 'free',
            parsed: { title: '全新书名', author: null },
            matches: [],
            matchTotal: 0,
            checkedAt: '2026-12-04T00:00:00.000Z'
          }
        })
      });
    });

    await gotoApp(page);
    await page.getByRole('button', { name: '加书检查' }).click();
    const modal = page.locator('#gatekeepModal');
    await expect(modal).toBeVisible();

    const nameInput = page.locator('#gatekeepNameInput');
    const checkBtn = page.locator('#btnGatekeepCheck');

    await nameInput.fill('已有样本 - 作者甲.epub');
    await checkBtn.click();
    await expect(modal.locator('.gatekeep-verdict-title')).toHaveText('书架里已有');
    await expect(modal.locator('.gatekeep-match-item')).toHaveCount(1);
    await expect(modal.locator('.gatekeep-match-title')).toHaveText('已有样本正本');
    await expect(modal.locator('.gatekeep-hash-badge')).toContainText('仅在线未下载');
    await expect(modal.locator('.gatekeep-size-badge')).toHaveText('字节数相同');
    await expect(modal.locator('.gatekeep-overflow')).toHaveText('另有 10 条未列出');

    await nameInput.fill('疑似样本导读 - 作者乙.pdf');
    await checkBtn.click();
    await expect(modal.locator('.gatekeep-verdict-title')).toHaveText('疑似重复，确认一下');
    await expect(modal.locator('.gatekeep-match-title')).toHaveText('疑似样本原著');
    await expect(modal.locator('.gatekeep-overflow')).toHaveCount(0);

    await nameInput.fill('全新书名.epub');
    await checkBtn.click();
    await expect(modal.locator('.gatekeep-verdict-title')).toHaveText('可以放心加');
    await expect(modal.locator('.gatekeep-match-item')).toHaveCount(0);

    const filePayload = Buffer.from('gatekeep-file-test-bytes');
    await page.locator('#gatekeepFileInput').setInputFiles({
      name: '已有样本 - 作者甲.epub',
      mimeType: 'application/epub+zip',
      buffer: filePayload
    });
    await expect(modal.locator('.gatekeep-verdict-title')).toHaveText('书架里已有');
    const lastReq = capturedQueries[capturedQueries.length - 1];
    expect(lastReq.name).toBe('已有样本 - 作者甲.epub');
    expect(lastReq.size).toBe(String(filePayload.length));
  });

  test('点击候选条目复用详情入口并关闭守门员弹窗', async ({ page }) => {
    await gotoApp(page);
    const firstBookId = await page.locator('#bookList [data-id]').first().getAttribute('data-id');
    expect(firstBookId).toBeTruthy();

    await page.route('**/api/books/gatekeep*', async (route) => {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            verdict: 'exists',
            parsed: { title: '跳转测试', author: null },
            matches: [
              {
                id: firstBookId,
                title: '跳转目标书',
                author: '测试作者',
                hashState: 'verified',
                size: 1024,
                sizeEqual: false,
                reason: 'same-key'
              }
            ],
            matchTotal: 1,
            checkedAt: '2026-12-04T00:00:00.000Z'
          }
        })
      });
    });

    await page.getByRole('button', { name: '加书检查' }).click();
    await page.locator('#gatekeepNameInput').fill('跳转测试.epub');
    await page.locator('#btnGatekeepCheck').click();
    await page.locator('#gatekeepModal .gatekeep-match-item').first().click();

    await expect(page.locator('#gatekeepModal')).toBeHidden();
    await expect(page.locator('section.view[data-view="detail"]')).toHaveClass(/active/);
    await expect(page.locator('#detailBody')).toContainText('内容校验');
  });
});
