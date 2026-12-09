import { test, expect } from '@playwright/test';
import { seed, getBooks, setBookStatus, restoreStatuses, gotoApp, showCards } from './helpers.mjs';

// 设置页：状态表可自己改（改名 / 加档 / 删在用档必须先选迁移），以及深链三件套
test.describe('状态自定义与深链', () => {
  let api;

  test.beforeAll(async () => {
    const s = await seed();
    api = s.api;
  });

  test.afterEach(async () => {
    if (api) await restoreStatuses(api);
  });

  test('状态表渲染四档，并显示每档「几本在用」', async ({ page }) => {
    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    const editor = page.locator('#statusEditor');
    await expect(editor.locator('.st-row')).toHaveCount(4);
    await expect(editor).toContainText('本在用');
    await expect(editor.locator('.st-name').first()).toHaveValue('想读');
  });

  test('改名保存后后端真的变了，不是只改界面', async ({ page }) => {
    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    const firstName = page.locator('#statusEditor .st-name').first();
    await expect(firstName).toHaveValue('想读');
    await firstName.fill('想读·改');
    await page.locator('#stSave').click();

    await expect(page.locator('#stMsg')).toContainText('已保存');
    const s = await api.get('/api/settings');
    expect(s.json.data.statuses[0].name).toBe('想读·改');
  });

  test('删正在使用的档：必须先选迁移目标，取消则原样不动', async ({ page }) => {
    const books = await getBooks(api);
    const target = books.find((b) => b.title === '深空信标') || books[0];
    await setBookStatus(api, target.id, 'want');

    await gotoApp(page);
    await page.locator('#viewtabs .tab[data-view="settings"]').click();
    await expect(page.locator('#statusEditor .st-row')).toHaveCount(4);
    // 状态名在 input 的 value 里（不是文本节点），按属性找行；用 nth 保位置，
    // 因为点删除后这行的 innerHTML 会被整块换成「选迁移目标」，属性选择器就失效了
    const rowCount = await page.locator('#statusEditor .st-row').count();
    let wantIdx = -1;
    for (let i = 0; i < rowCount; i++) {
      if ((await page.locator('#statusEditor .st-row').nth(i).locator('.st-name').inputValue()) === '想读') { wantIdx = i; break; }
    }
    expect(wantIdx, '状态表里应有一档叫「想读」').toBeGreaterThanOrEqual(0);
    const wantRow = page.locator('#statusEditor .st-row').nth(wantIdx);
    await expect(wantRow).toContainText('1 本在用');
    await wantRow.locator('.st-del').click();

    // 不直接删，而是就地变成「迁到哪一档」的选择
    const mig = wantRow.locator('.st-mig');
    await expect(mig).toBeVisible();
    await expect(mig.locator('option[value="__clear__"]')).toHaveCount(1);
    await expect(wantRow).toContainText('还有');

    await wantRow.locator('.st-mig-cancel').click();
    await expect(page.locator('#statusEditor .st-row')).toHaveCount(4);
    const s = await api.get('/api/settings');
    expect(s.json.data.statuses.map((x) => x.id)).toContain('want');
  });

  test('深链 ?book&ch&note：书号章节笔记都带上，基址取配置', async ({ page }) => {
    const books = await getBooks(api);
    const linked = books.find((b) => b.linkState === 'confirmed');
    expect(linked, '沙箱里应有已关联的书').toBeTruthy();

    await gotoApp(page);
    await showCards(page);
    await page.locator(`#bookList .book-card[data-id="${linked.id}"]`).click();
    await expect(page.locator('#dOpenWeb')).toBeVisible();

    // 拦 window.open，只读它被喂了什么 URL（不真去开外部地址）
    await page.evaluate(() => {
      window.__opened = [];
      window.open = (u) => { window.__opened.push(u); return null; };
    });
    await page.locator('#dOpenWeb').click();

    const opened = () => page.evaluate(() => (window.__opened || [])[0]);
    await expect.poll(opened, { message: '点 weread-web 打开后应喂给 window.open 一条深链' }).toBeTruthy();
    const url = String(await opened());
    expect(url).toMatch(/[?&]book=[^&]+&ch=\d+&note=/);
    expect(url.startsWith('http://127.0.0.1:5500/'), `深链基址应取配置：${url}`).toBe(true);
    expect(url).toContain('book=' + linked.readerBookId);
  });
});
