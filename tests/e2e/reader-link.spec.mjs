import { test, expect } from '@playwright/test';
import { seed, getBooks, gotoApp, waitJob, showCards } from './helpers.mjs';

// R036 阅读器人工关联：详情页的确认、取消、解绑与刷新持久。
// 断言只绑用户可见行为（状态文案/按钮）与公开 HTTP 结果，不碰私有函数。
test.describe('阅读器人工关联', () => {
  let api;
  let suggestedBook;
  let freeBook;

  const getBook = async (id) => (await api.get('/api/books/' + encodeURIComponent(id))).json.data;
  const openDetail = async (page, id) => {
    await gotoApp(page);
    await showCards(page);
    await page.locator(`#bookList .book-card[data-id="${id}"]`).click();
    await expect(page.locator('#dReaderLink')).toBeVisible();
  };
  const ensureUnlinked = async (id) => {
    const cur = await getBook(id);
    if (!cur.readerBookId && cur.linkState === 'unmatched') return cur;
    const r = await api.post('/api/books/' + encodeURIComponent(id) + '/link', {
      readerBookId: null, _rev: cur._rev, clientRequestId: 'e2e-link-reset-' + Date.now()
    });
    if (!r.json?.ok) throw new Error('解绑 reset 失败：' + JSON.stringify(r.json));
    return r.json.data;
  };
  const ensureLinked = async (id, readerBookId) => {
    const cur = await getBook(id);
    if (cur.readerBookId === readerBookId && cur.linkState === 'confirmed') return cur;
    const r = await api.post('/api/books/' + encodeURIComponent(id) + '/link', {
      readerBookId, _rev: cur._rev, clientRequestId: 'e2e-link-setup-' + Date.now()
    });
    if (!r.json?.ok) throw new Error('关联 setup 失败：' + JSON.stringify(r.json));
    return r.json.data;
  };

  test.beforeAll(async () => {
    const s = await seed();
    api = s.api;
    const books = await getBooks(api);
    suggestedBook = books.find((b) => b.title === '深空信标');
    freeBook = books.find((b) => b.title === '深空信标II 静默边界');
    expect(suggestedBook, 'fixture 里应有《深空信标》').toBeTruthy();
    expect(freeBook, 'fixture 里应有《深空信标II 静默边界》').toBeTruthy();
  });

  test('建议候选只展示不落库，扫描后仍是未确认', async ({ page }) => {
    const before = await getBook(suggestedBook.id);
    expect(before.linkState).toBe('suggested');
    expect(before.readerBookId).toBe('rb-002');

    await openDetail(page, suggestedBook.id);
    await expect(page.locator('#dLinkStateText')).toHaveText('建议关联（未确认）');
    await expect(page.locator('#dLinkCandidate')).toHaveValue('rb-002');

    const scan = await api.post('/api/scans', { mode: 'metadata' });
    expect(scan.json?.ok, '重扫应能提交：' + JSON.stringify(scan.json)).toBe(true);
    await waitJob(api, scan.json.data.jobId);

    const after = await getBook(suggestedBook.id);
    expect(after.linkState).toBe('suggested');
    expect(after.linkEvidence?.kind).not.toBe('user-confirmed');
    await page.reload();
    await openDetail(page, suggestedBook.id);
    await expect(page.locator('#dLinkStateText')).toHaveText('建议关联（未确认）');
  });

  test('选择候选并确认后关联，刷新仍保持', async ({ page }) => {
    await ensureUnlinked(freeBook.id);
    await openDetail(page, freeBook.id);
    await expect(page.locator('#dLinkStateText')).toHaveText('未关联');

    await page.selectOption('#dLinkCandidate', 'rb-003');
    await page.locator('#dLinkConfirm').click();
    await expect(page.locator('#modal')).toBeVisible();
    await page.locator('#modalOk').click();
    await expect(page.locator('#dLinkStateText')).toHaveText('已关联');

    const linked = await getBook(freeBook.id);
    expect(linked.linkState).toBe('confirmed');
    expect(linked.readerBookId).toBe('rb-003');
    expect(linked.linkEvidence?.kind).toBe('user-confirmed');
    expect(linked.linkEvidence?.action).toBe('link');

    await page.reload();
    await openDetail(page, freeBook.id);
    await expect(page.locator('#dLinkStateText')).toHaveText('已关联');
  });

  test('取消确认不写入账本', async ({ page }) => {
    const before = await ensureUnlinked(freeBook.id);
    await openDetail(page, freeBook.id);
    await page.selectOption('#dLinkCandidate', 'rb-003');
    await page.locator('#dLinkConfirm').click();
    await expect(page.locator('#modal')).toBeVisible();
    await page.locator('#modalCancel').click();

    await expect(page.locator('#dLinkStateText')).toHaveText('未关联');
    const after = await getBook(freeBook.id);
    expect(after._rev).toBe(before._rev);
    expect(after.linkState).toBe('unmatched');
    expect(after.readerBookId).toBeNull();
  });

  test('解绑后重新扫描不会自动连回', async ({ page }) => {
    await ensureLinked(freeBook.id, 'rb-003');
    await openDetail(page, freeBook.id);
    await expect(page.locator('#dLinkStateText')).toHaveText('已关联');

    await page.locator('#dLinkUnbind').click();
    await expect(page.locator('#modal')).toBeVisible();
    await page.locator('#modalOk').click();
    await expect(page.locator('#dLinkStateText')).toHaveText('未关联');

    for (const mode of ['metadata', 'local-hash']) {
      const scan = await api.post('/api/scans', { mode });
      expect(scan.json?.ok, mode + ' 重扫应能提交：' + JSON.stringify(scan.json)).toBe(true);
      await waitJob(api, scan.json.data.jobId);
    }

    const after = await getBook(freeBook.id);
    expect(after.linkState).toBe('unmatched');
    expect(after.readerBookId).toBeNull();
    expect(after.linkEvidence?.kind).toBe('user-confirmed');
    expect(after.linkEvidence?.action).toBe('unlink');

    await page.reload();
    await openDetail(page, freeBook.id);
    await expect(page.locator('#dLinkStateText')).toHaveText('未关联');
  });
});
