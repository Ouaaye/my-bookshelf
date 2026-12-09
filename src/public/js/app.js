/* 前端六视图主逻辑（9.13.2）
 * 数据层：src/public/js/api.js（http / mock 双 adapter，切 ?mock=1 用 mock）
 * 契约：contract\api.md、contract\vocabulary.md、contract\errors.md
 * 三条硬规则：危险操作二次确认并列完整路径；not_local 灰标不得显示「不存在」；REV_CONFLICT 明确提示+重载入口。
 */
(function () {
  'use strict';

  const api = window.BookShelfApi.createApi({ adapter: window.__MOCK__ ? 'mock' : 'http' });
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const {
    esc, ERROR_TEXT, HASH_TEXT, LINK_TEXT, categoryProvenanceHtml, coverColorClass,
    statusToneClass, renderSourceTags, renderListTags, progressPercent, formatLabel, buildFolderGroups
  } = window.BookShelfPresentation;

  // 状态四档是「数据」不是枚举（vocabulary.md）：id 存账本，name 给人看。后端不出定义才退回默认。
  const STATUS_DEFAULT = [
    { id: 'want', name: '想读' }, { id: 'reading', name: '在读' },
    { id: 'read', name: '读过' }, { id: 'reread', name: '值得重读' }
  ];

  const state = {
    view: 'shelf', listMode: 'list', books: [], total: 0, page: 1, pageSize: 50,
    q: '', statusId: '', categories: [], tags: [], hashStates: [], progress: '',
    selectedId: null, statuses: [], dupGroups: [], selectedKeepers: {},
    settings: null, scan: null, binding: { step: 1, bookDir: '', readerDir: '', suggestions: [], scanJobId: '' },
    verifyJobs: {}, verifyJobStates: {},
    folderBooks: null, folderBooksLoadedAt: 0, folderLedgerKey: null, folderSelectedKey: null,
    partnerOutputs: null, partnerOutputsByBook: new Map()
  };
  const STATUS_CONFLICT_DISMISS_KEY = 'mbs.statusConflictDismissed';
  const {
    renderVerifyIndicatorHtml, renderHashStatusInnerHtml, registerVerifyJob, restoreVerifyJobs, stopVerifyPolling
  } = window.BookShelfVerifyJobs.create({
    api, state, $, $$, toast, loadScanStrip, invalidateFolderCache, loadBooks, loadFolders, renderDetail
  });
  const {
    getBookPartnerOutputs, loadPartnerOutputs, openPartnerOutputsModal,
    openGatekeepModal, closeGatekeepModal, runGatekeepCheck
  } = window.BookShelfShelfDialogs.create({ api, state, $, $$, toast, infoModal, showView });

  // 真冲突「以书架为准」拒绝态：只记 bookId -> 被拒的 suggestedStatus（不含书名/路径/隐私）；
  // suggestedStatus 变化时按值比对自动失效。
  function loadDismissedStatusConflicts() {
    const clean = {};
    try {
      const raw = localStorage.getItem(STATUS_CONFLICT_DISMISS_KEY);
      if (!raw) return clean;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.keys(parsed).forEach(bookId => {
          const val = parsed[bookId];
          if (typeof bookId === 'string' && bookId && typeof val === 'string' && val) {
            clean[bookId] = val;
          }
        });
      }
    } catch (_) {}
    return clean;
  }

  function persistDismissedStatusConflicts(map) {
    const payload = {};
    Object.keys(map || {}).forEach(bookId => {
      const val = map[bookId];
      if (typeof bookId === 'string' && bookId && typeof val === 'string' && val) {
        payload[bookId] = val;
      }
    });
    try {
      if (Object.keys(payload).length) localStorage.setItem(STATUS_CONFLICT_DISMISS_KEY, JSON.stringify(payload));
      else localStorage.removeItem(STATUS_CONFLICT_DISMISS_KEY);
    } catch (_) {}
  }

  function isStatusConflictDismissed(bookId, suggestedStatus) {
    if (!bookId || !suggestedStatus) return false;
    const map = loadDismissedStatusConflicts();
    return map[bookId] === suggestedStatus;
  }

  function dismissStatusConflict(bookId, suggestedStatus) {
    if (!bookId || !suggestedStatus) return;
    const map = loadDismissedStatusConflicts();
    map[bookId] = suggestedStatus;
    persistDismissedStatusConflicts(map);
  }

  function clearDismissedStatusConflict(bookId) {
    if (!bookId) return;
    const map = loadDismissedStatusConflicts();
    if (Object.prototype.hasOwnProperty.call(map, bookId)) {
      delete map[bookId];
      persistDismissedStatusConflicts(map);
    }
  }

  function toast(msg, isErr) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (isErr ? ' err' : '');
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { t.hidden = true; }, 3200);
  }

  // 后端不可达/离线时给一条常驻提示，不许静默白屏
  function showBackendBanner(show, text) {
    const el = $('#backendBanner');
    if (!el) return;
    if (text) el.textContent = text;
    el.hidden = !show;
  }

  function handleErr(e) {
    const err = e?.error || e || {};
    const code = err.code || 'INTERNAL';
    toast(`[${code}] ${ERROR_TEXT[code] || err.message || '操作失败'}`, true);
    if (code === 'REV_CONFLICT') {
      const b = $('#modalBody');
      if (b && $('#modal').hidden === false) b.insertAdjacentHTML('beforeend', '<p class="muted">请关掉弹窗，重载这本书再改。</p>');
    }
  }

  function showView(name) {
    state.view = name;
    $$('.view').forEach(v => v.classList.toggle('active', v.dataset.view === name));
    $$('#viewtabs .tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
    if (name === 'shelf') loadBooks();
    if (name === 'folders') loadFolders();
    if (name === 'duplicates') loadDuplicates();
    if (name === 'history') loadHistory();
    if (name === 'settings') loadSettings();
    if (name === 'detail' && state.selectedId) renderDetail(state.selectedId);
  }

  function confirmModal(title, bodyHtml, onOk, okText) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = bodyHtml;
    $('#modalOk').textContent = okText || '确认';
    $('#modalCancel').hidden = false;
    $('#modal').hidden = false;
    const resetButtons = () => {
      const okBtn = $('#modalOk');
      const cancelBtn = $('#modalCancel');
      okBtn.replaceWith(okBtn.cloneNode(true));
      cancelBtn.replaceWith(cancelBtn.cloneNode(true));
    };
    resetButtons();
    const act = (yes) => {
      $('#modal').hidden = true;
      resetButtons();
      if (yes) onOk();
    };
    $('#modalOk').addEventListener('click', () => act(true), { once: true });
    $('#modalCancel').addEventListener('click', () => act(false), { once: true });
  }

  function infoModal(title, bodyHtml, closeText) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = bodyHtml;
    $('#modalOk').textContent = closeText || '知道了';
    $('#modalCancel').hidden = true;
    $('#modal').hidden = false;
    const resetButtons = () => {
      const okBtn = $('#modalOk');
      const cancelBtn = $('#modalCancel');
      okBtn.replaceWith(okBtn.cloneNode(true));
      cancelBtn.replaceWith(cancelBtn.cloneNode(true));
    };
    resetButtons();
    const close = () => {
      $('#modal').hidden = true;
      $('#modalCancel').hidden = false;
      resetButtons();
    };
    $('#modalOk').addEventListener('click', close, { once: true });
    $('#modalCancel').addEventListener('click', close, { once: true });
  }

  // ---------- 顶栏四态 ----------
  async function loadScanStrip() {
    try {
      const r = await api.currentScan();
      if (!r.ok) return;
      const prevLastScanAt = state.scan ? state.scan.lastScanAt : null;
      state.scan = r.data;
      if (prevLastScanAt !== null && r.data.lastScanAt && r.data.lastScanAt !== prevLastScanAt) {
        invalidateFolderCache();
      }
      const c = r.data.counts || {};
      for (const k of ['verified', 'stale', 'unverified', 'not_local']) {
        const el = $(`.chip[data-hs="${k}"] b`);
        if (el) el.textContent = c[k] ?? 0;
      }
      $('#scanMsg').textContent = r.data.lastScanAt
        ? `上次扫描 ${new Date(r.data.lastScanAt).toLocaleString('zh-CN')}`
        : '未扫描';
    } catch (_) {}
  }

  function statusName(id) {
    const hit = (state.statuses || []).find(s => s.id === id);
    return hit ? hit.name : (STATUS_DEFAULT.find(s => s.id === id)?.name || id);
  }

  // ---------- 书架主视图 ----------
  async function loadBooks() {
    const q = {};
    if (state.q) q.q = state.q;
    if (state.statusId) q.statusId = state.statusId;
    if (state.categories.length) q.categoryIds = state.categories.join(',');
    if (state.tags.length) q.tags = state.tags.join(',');
    if (state.hashStates.length) q.hashState = state.hashStates.join(',');
    if (state.progress) {
      const [lo, hi] = state.progress.split('-');
      if (lo !== undefined) q.progressMin = lo;
      if (hi !== undefined) q.progressMax = hi;
    }
    q.page = state.page; q.pageSize = state.pageSize;
    try {
      const r = await api.listBooks(q);
      if (!r.ok) throw r;
      state.books = r.data.items;
      state.total = r.data.total;
      const nextLedgerKey = String(r.data.facets && r.data.facets.ledgerLoaded);
      if (state.folderLedgerKey !== null && state.folderLedgerKey !== nextLedgerKey) {
        invalidateFolderCache();
      }
      state.folderLedgerKey = nextLedgerKey;
      renderFacets(r.data.facets);
      renderBookList();
      $('#listCount').textContent = `共 ${state.total} 本 · 第 ${state.page} 页`;
    } catch (e) { handleErr(e); }
  }

  function renderFacets(facets) {
    const cols = $('#statusCols');
    const st = state.statusId;
    let html = `<button class="status-pill ${st ? '' : 'active'}" data-st="">全部</button>`;
    const defs = (state.statuses && state.statuses.length) ? state.statuses : STATUS_DEFAULT;
    for (const d of defs) {
      const count = facets?.statusId?.[d.id] || 0;
      html += `<button class="status-pill ${st === d.id ? 'active' : ''}" data-st="${esc(d.id)}">${esc(d.name)} ${count}</button>`;
    }
    cols.innerHTML = html;
    $$('.status-pill', cols).forEach(b => b.addEventListener('click', () => { state.statusId = b.dataset.st; state.page = 1; loadBooks(); }));

    // 副机拿不到主机账本时明说，不许显示成「没有状态」
    $('#ledgerNote').hidden = !(facets && facets.ledgerLoaded === false);
    $('#ledgerNote').textContent = '未拿到主机账本，当前仅展示本地文件视图；状态、分类与标签等待主机快照。';

    const catEntries = sortedFacetEntries(facets?.categories);
    $('#categoryFilter').innerHTML = catEntries.length
      ? catEntries.map(([name, count]) => `<button class="tag-pill ${state.categories.includes(name) ? 'active' : ''}" data-cat="${esc(name)}">${esc(name)} <span class="num">${count}</span></button>`).join('')
      : '<span class="muted">无</span>';
    $$('#categoryFilter .tag-pill').forEach(b => b.addEventListener('click', () => { toggle(state.categories, b.dataset.cat); state.page = 1; loadBooks(); }));

    const tagEntries = sortedFacetEntries(facets?.tags);
    $('#tagFilter').innerHTML = tagEntries.length
      ? tagEntries.map(([name, count]) => `<button class="tag-pill ${state.tags.includes(name) ? 'active' : ''}" data-tag="${esc(name)}">${esc(name)} <span class="num">${count}</span></button>`).join('')
      : '<span class="muted">无</span>';
    $$('#tagFilter .tag-pill').forEach(b => b.addEventListener('click', () => { toggle(state.tags, b.dataset.tag); state.page = 1; loadBooks(); }));
  }

  function sortedFacetEntries(map) {
    if (!map || typeof map !== 'object') return [];
    return Object.entries(map)
      .filter(([name, count]) => name && typeof count === 'number' && count > 0)
      .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }
  function toggle(arr, v) { const i = arr.indexOf(v); i >= 0 ? arr.splice(i, 1) : arr.push(v); }

  // 顶部四态 chip = 单选切换（与左侧状态栏一致：点新的一项即替换旧选中）；
  // 再点已选中的同一项 = 取消回全量。用 aria-pressed 同时向读屏和测试暴露选中态。
  function chipPressed(el, on) {
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', String(on));
  }
  function syncChipPressed() {
    $$('.scan-strip .chip[data-hs]').forEach(el => {
      chipPressed(el, state.hashStates.includes(el.dataset.hs));
    });
  }
  $$('.scan-strip .chip[data-hs]').forEach(el => {
    chipPressed(el, state.hashStates.includes(el.dataset.hs));
    el.addEventListener('click', () => {
      const hs = el.dataset.hs;
      const wasOn = state.hashStates.includes(hs);
      state.hashStates = wasOn ? [] : [hs];
      syncChipPressed();
      state.page = 1;
      loadBooks();
    });
  });

  function renderBookList() {
    const box = $('#bookList');
    const shell = $('#bookListShell');
    const head = $('#bookListHead');
    renderBookItemsInto(state.books, box, shell, head, '<div class="empty">没有符合条件的书。点「首次绑定」开始。</div>');
    const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
    $('#pager').innerHTML = `<button class="btn-ghost btn-small" id="prevPage" ${state.page <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="muted">${state.page} / ${pages}</span>
      <button class="btn-ghost btn-small" id="nextPage" ${state.page >= pages ? 'disabled' : ''}>下一页</button>`;
    $('#prevPage')?.addEventListener('click', () => { state.page--; loadBooks(); });
    $('#nextPage')?.addEventListener('click', () => { state.page++; loadBooks(); });
  }

  function renderBookItemsInto(books, box, shell, head, emptyHtml) {
    box.classList.toggle('book-grid', state.listMode === 'grid');
    box.classList.toggle('book-list-view', state.listMode === 'list');
    if (shell) shell.classList.toggle('is-table', state.listMode === 'list' && books.length > 0);
    // 列头只在列表视图出现，挂到 bookList 前一个兄弟位，不进 bookList 免得被 innerHTML 覆盖
    if (head) head.hidden = state.listMode !== 'list' || !books.length;
    if (!books.length) { box.innerHTML = emptyHtml; return; }
    box.innerHTML = books.map(b => {
      const notLocal = b.hashState === 'not_local';
      // bytesLocal 是契约里「本地是否有完整字节」的正源；字段缺失时才退回 hashState 推导
      const isLocal = typeof b.bytesLocal === 'boolean' ? b.bytesLocal : b.hashState !== 'not_local';
      const titleText = b.title || '（未命名）';
      const authorText = b.author || '作者未知';
      const coverCls = coverColorClass(titleText);
      const tone = statusToneClass(b.statusId);
      const stLabel = b.statusId
        ? statusName(b.statusId)
        : (b.suggestedStatus ? `建议：${statusName(b.suggestedStatus)}` : '未标记');
      const pct = progressPercent(b);
      const pctWidth = pct === null ? 0 : pct;
      const pctLabel = pct === null ? '—' : `${pct}%`;
      const progressTone = pct === 100 ? (b.statusId === 'read' ? ' is-read' : ' is-done') : '';
      const hashStatusInnerHtml = renderHashStatusInnerHtml(b);
      // 卡片换行铺全量；列表列窄，只显 2 个其余折叠成 +N
      const tagsHtml = state.listMode === 'list' ? renderListTags(b, 2) : renderSourceTags(b);
      const fmt = formatLabel(b.format);
      const fmtHtml = fmt ? `<span class="fmt-badge">${esc(fmt)}</span>` : '';
      const localBadgeHtml = isLocal ? '<span class="lm">本地</span>' : '';
      const localMarkHtml = isLocal ? '<span class="local-mark"><i aria-hidden="true"></i>本地</span>' : '';
      const partnerOutputs = getBookPartnerOutputs(b.id);
      const hasPartnerOutputs = partnerOutputs.length > 0;
      const rowOutputHtml = hasPartnerOutputs
        ? `<button type="button" class="tout" data-partner-output="${esc(b.id)}" data-book-title="${esc(titleText)}" data-output-state="ready">阅读产出 ${partnerOutputs.length} 份 ›</button>`
        : '<span class="tout none" data-output-state="placeholder">—</span>';
      const cardOutputHtml = hasPartnerOutputs
        ? `<div class="book-output" data-layer="output" data-output-state="ready"><button type="button" class="has-output" data-partner-output="${esc(b.id)}" data-book-title="${esc(titleText)}"><i class="oi" aria-hidden="true"></i>阅读产出 ${partnerOutputs.length} 份<span class="oa" aria-hidden="true">›</span></button></div>`
        : '<div class="book-output no-output" data-layer="output" data-output-state="placeholder" aria-hidden="true"></div>';
      const tip = [esc(titleText), '作者：' + esc(b.author || '未知'), esc(b.path)].join('&#10;');
      if (state.listMode === 'list') {
        return `<article class="book-row ${notLocal ? 'notlocal' : ''}" data-id="${esc(b.id)}" data-hash-state="${esc(b.hashState || '')}" data-cover-color="${coverCls}" tabindex="0" role="button" title="${tip}">
          <span class="tbk"><i class="tmini ${coverCls}" aria-hidden="true"></i><span class="tname"><span class="row-title">${esc(titleText)}</span>${localBadgeHtml}${fmtHtml}</span></span>
          <span class="row-author">${esc(b.author || '—')}</span>
          <span class="row-status"><i class="tstatus ${tone}" data-status-tone="${tone}">${esc(stLabel)}</i></span>
          <span class="row-progress"><span class="ttrack"><i class="${progressTone}" style="width:${pctWidth}%"></i></span><span class="tpct">${pctLabel}</span></span>
          <span class="row-check" data-hash-state="${esc(b.hashState || '')}">${hashStatusInnerHtml}</span>
          <span class="row-tags">${tagsHtml || '<span class="muted-dash">—</span>'}</span>
          <span class="row-output">${rowOutputHtml}</span>
        </article>`;
      }
      return `<article class="book-card ${notLocal ? 'notlocal' : ''}" data-id="${esc(b.id)}" data-hash-state="${esc(b.hashState || '')}" data-cover-color="${coverCls}" title="${tip}">
        <div class="cover ${coverCls}" data-layer="cover">
          ${b.statusId ? `<span class="badge ${tone}" data-status-tone="${tone}">${esc(statusName(b.statusId))}</span>` : (b.suggestedStatus ? `<span class="badge none" data-status-tone="suggested">建议：${esc(statusName(b.suggestedStatus))}</span>` : '')}
          ${localMarkHtml}
          <span class="ctitle">${esc(titleText)}</span>
          <span class="cauthor">${esc(authorText)}</span>
        </div>
        <div class="book-body">
          <div class="book-info" data-layer="info">
            <div class="book-title-row"><p class="book-title">${esc(titleText)}</p>${fmtHtml}</div>
            <p class="book-author">${esc(authorText)}</p>
            <div class="progress"><i class="${progressTone}" style="width:${pctWidth}%"></i></div>
            <div class="book-meta"><span>${pctLabel}</span><span class="st" data-hash-state="${esc(b.hashState || '')}">${hashStatusInnerHtml}</span></div>
          </div>
          <div class="tags" data-layer="tags">${tagsHtml}</div>
          ${cardOutputHtml}
        </div>
      </article>`;
    }).join('');
    $$('[data-partner-output]', box).forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openPartnerOutputsModal(btn.dataset.partnerOutput, btn.dataset.bookTitle);
      });
      btn.addEventListener('keydown', e => { e.stopPropagation(); });
    });
    $$('.book-card, .book-row', box).forEach(c => {
      const open = () => { state.selectedId = c.dataset.id; showView('detail'); };
      c.addEventListener('click', open);
      if (c.classList.contains('book-row')) c.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    });
  }

  // ---------- 文件夹视角 ----------
  let folderLoadPromise = null;

  function invalidateFolderCache() {
    state.folderBooks = null;
    state.folderBooksLoadedAt = 0;
  }

  async function fetchAllVisibleBooks() {
    if (Array.isArray(state.folderBooks)) return state.folderBooks;
    if (folderLoadPromise) return folderLoadPromise;
    folderLoadPromise = (async () => {
      const allBooks = [];
      let page = 1;
      const pageSize = 200;
      for (;;) {
        const res = await api.listBooks({ page, pageSize });
        if (!res.ok) throw res;
        const items = Array.isArray(res.data && res.data.items) ? res.data.items : [];
        const total = typeof (res.data && res.data.total) === 'number' ? res.data.total : items.length;
        const nextLedgerKey = String(res.data && res.data.facets && res.data.facets.ledgerLoaded);
        state.folderLedgerKey = nextLedgerKey;
        allBooks.push(...items);
        if (allBooks.length >= total || items.length === 0) break;
        page += 1;
      }
      state.folderBooks = allBooks;
      state.folderBooksLoadedAt = Date.now();
      return allBooks;
    })();
    try {
      return await folderLoadPromise;
    } finally {
      folderLoadPromise = null;
    }
  }

  function renderFolderBreadcrumb(selectedGroup) {
    const nav = $('#folderBreadcrumb');
    if (!nav) return;
    if (!selectedGroup) {
      nav.innerHTML = '<button type="button" class="btn-ghost btn-small" id="btnFolderToShelf">返回书架</button>';
      $('#btnFolderToShelf')?.addEventListener('click', () => showView('shelf'));
      return;
    }
    nav.innerHTML = `<button type="button" class="btn-ghost btn-small" id="btnFolderToShelf">书架</button>
      <span class="folder-crumb-sep" aria-hidden="true">/</span>
      <button type="button" class="btn-ghost btn-small" id="btnFolderCrumbRoot">文件夹</button>
      <span class="folder-crumb-sep" aria-hidden="true">/</span>
      <span class="folder-crumb-current">${esc(selectedGroup.label)}</span>`;
    $('#btnFolderToShelf')?.addEventListener('click', () => showView('shelf'));
    $('#btnFolderCrumbRoot')?.addEventListener('click', () => {
      state.folderSelectedKey = null;
      renderFoldersView();
    });
  }

  function renderFolderStatusBadges(group) {
    const defs = (state.statuses && state.statuses.length) ? state.statuses : STATUS_DEFAULT;
    const knownIds = new Set(defs.map(d => d.id));
    const parts = [];
    for (const def of defs) {
      const count = group.statusCounts[def.id] || 0;
      const dotStyle = def.color ? ` style="background:${esc(def.color)}"` : '';
      parts.push(`<span class="folder-status-badge" data-status-id="${esc(def.id)}"><i class="folder-status-dot" aria-hidden="true"${dotStyle}></i>${esc(def.name)} <span class="num">${count}</span></span>`);
    }
    Object.keys(group.statusCounts).forEach(stId => {
      if (knownIds.has(stId)) return;
      const count = group.statusCounts[stId] || 0;
      parts.push(`<span class="folder-status-badge" data-status-id="${esc(stId)}"><i class="folder-status-dot" aria-hidden="true"></i>${esc(statusName(stId))} <span class="num">${count}</span></span>`);
    });
    parts.push(`<span class="folder-status-badge is-unmarked" data-status-id="__unmarked__">未标记 <span class="num">${group.unmarkedCount}</span></span>`);
    return parts.join('');
  }

  function renderFoldersView() {
    const groupsBox = $('#folderGroups');
    const booksPane = $('#folderBooksPane');
    const fallbackNote = $('#folderFallbackNote');
    if (!groupsBox || !booksPane) return;
    const books = Array.isArray(state.folderBooks) ? state.folderBooks : [];
    const bookDir = state.settings && state.settings.BOOK_DIR ? state.settings.BOOK_DIR : '';
    const { groups, usedFallback } = buildFolderGroups(books, bookDir);
    if (fallbackNote) fallbackNote.hidden = !(books.length > 0 && usedFallback);

    const selectedGroup = state.folderSelectedKey
      ? groups.find(g => g.key === state.folderSelectedKey) || null
      : null;
    if (state.folderSelectedKey && !selectedGroup) state.folderSelectedKey = null;

    renderFolderBreadcrumb(selectedGroup);

    if (!groups.length) {
      groupsBox.hidden = false;
      booksPane.hidden = true;
      groupsBox.innerHTML = '<div class="empty">当前账本还没有书目，请先扫描书库。</div>';
      return;
    }

    if (selectedGroup) {
      groupsBox.hidden = true;
      booksPane.hidden = false;
      const titleEl = $('#folderSelectedTitle');
      const countEl = $('#folderSelectedCount');
      if (titleEl) titleEl.textContent = selectedGroup.label;
      if (countEl) countEl.textContent = `共 ${selectedGroup.books.length} 本`;
      renderBookItemsInto(
        selectedGroup.books,
        $('#folderBookList'),
        $('#folderBookListShell'),
        $('#folderBookListHead'),
        '<div class="empty">该文件夹下暂无书目。</div>'
      );
      return;
    }

    groupsBox.hidden = false;
    booksPane.hidden = true;
    groupsBox.innerHTML = groups.map(group => `<button type="button" class="folder-card" data-folder-key="${esc(group.key)}" data-folder-label="${esc(group.label)}">
      <div class="folder-card-head">
        <span class="folder-name">${esc(group.label)}</span>
        <span class="folder-total">共 <span class="num">${group.books.length}</span> 本</span>
      </div>
      <div class="folder-status-counts">${renderFolderStatusBadges(group)}</div>
    </button>`).join('');
    $$('.folder-card', groupsBox).forEach(card => {
      card.addEventListener('click', () => {
        state.folderSelectedKey = card.dataset.folderKey;
        renderFoldersView();
      });
    });
  }

  async function loadFolders(forceRefresh) {
    if (forceRefresh) invalidateFolderCache();
    try {
      if (!state.settings) {
        const settingsRes = await api.settings();
        if (settingsRes.ok) {
          state.settings = settingsRes.data;
          state.statuses = settingsRes.data.statuses || state.statuses;
        }
      }
      await fetchAllVisibleBooks();
      if (state.view === 'folders') renderFoldersView();
    } catch (e) { handleErr(e); }
  }

  // ---------- 书详情 ----------
  // 阅读器人工关联区：五态都可理解、有对应操作。候选来自 /api/reader/books（只读），
  // 写入只走 POST /api/books/:id/link；建议/候选本身不会自动落库。
  function renderReaderLink(b, available, readerBooks, conflictBook) {
    const linkState = b.linkState || 'unmatched';
    const current = b.readerBookId ? readerBooks.find(x => x.bookId === b.readerBookId) : null;
    const currentText = b.readerBookId
      ? (current
        ? `${current.title || '（未知书名）'} · ${current.author || '作者未知'} · ${b.readerBookId}`
        : `${b.readerBookId}（阅读器里找不到这条记录）`)
      : '无';
    const options = readerBooks.map(rb => `<option value="${esc(rb.bookId)}" ${rb.bookId === b.readerBookId ? 'selected' : ''}>${esc(rb.title || '（未知书名）')} · ${esc(rb.author || '作者未知')} · ${esc(rb.bookId)}</option>`).join('');
    let occupant = '';
    if (conflictBook) {
      occupant = conflictBook.readerBookId
        ? `<p class="muted">占用者：${esc(conflictBook.title || '（未命名）')}（${esc(conflictBook.id)}），当前关联 ${esc(conflictBook.readerBookId)}。需先解绑占用者，再回到本书改认。</p>
          <button class="btn-ghost btn-small" id="dLinkUnbindHolder">解绑占用者</button>`
        : '<p class="muted">占用者已释放阅读器记录，可直接关联所选。</p>';
    } else if (linkState === 'conflict') {
      occupant = '<p class="muted">占用者记录已不可读；先解绑占用者再改认。</p>';
    }
    const canLink = available && readerBooks.length > 0;
    return `<div class="detail-section" id="dReaderLink">
      <h3>阅读器关联</h3>
      <p class="muted">关联状态：<span id="dLinkStateText">${LINK_TEXT[linkState] || esc(linkState)}</span>　当前记录：${esc(currentText)}</p>
      ${!available ? '<p class="muted">阅读器数据未就绪：可以解绑当前关联，暂不能确认或改认。</p>' : ''}
      ${available && !readerBooks.length ? '<p class="muted">阅读器书目为空，暂无可选记录。</p>' : ''}
      ${occupant}
      <div class="detail-field"><label>阅读器记录（书名 · 作者 · id）</label>
        <select id="dLinkCandidate" ${canLink ? '' : 'disabled'}>
          <option value="">（选择一条阅读器记录）</option>${options}
        </select></div>
      <div class="btn-row">
        ${b.readerBookId ? '<button class="btn-ghost" id="dLinkUnbind">解绑</button>' : ''}
        <button class="btn-primary" id="dLinkConfirm" ${canLink ? '' : 'disabled'}>${linkState === 'confirmed' ? '改认到所选' : '关联所选'}</button>
      </div>
      <p class="muted">建议关联不会自动落库；选择一条记录后点按钮才会写入。</p>
    </div>`;
  }

  function bindReaderLink(bookId, b, readerBooks, conflictBook) {
    const candidate = () => $('#dLinkCandidate')?.value || '';
    const label = (readerBookId) => {
      const rb = readerBooks.find(x => x.bookId === readerBookId);
      return rb
        ? `${rb.title || '（未知书名）'} · ${rb.author || '作者未知'}（${readerBookId}）`
        : readerBookId;
    };
    const applyLink = (readerBookId) => {
      confirmModal('确认阅读器关联',
        `把《${esc(b.title || '（未命名）')}》关联到阅读器记录 ${esc(label(readerBookId))}？`,
        async () => {
          const u = await api.linkBook(bookId, readerBookId, b._rev, crypto.randomUUID());
          if (!u.ok) return handleErr(u);
          toast('已关联');
          renderDetail(bookId);
        }, '确认关联');
    };
    $('#dLinkConfirm')?.addEventListener('click', () => {
      const target = candidate();
      if (!target) return toast('请先选择一条阅读器记录', true);
      applyLink(target);
    });
    $('#dLinkUnbind')?.addEventListener('click', () => {
      confirmModal('解绑阅读器记录',
        `确定解绑《${esc(b.title || '（未命名）')}》与 ${esc(b.readerBookId || '')} 的关联？解绑后重新扫描也不会自动连回。`,
        async () => {
          const u = await api.linkBook(bookId, null, b._rev, crypto.randomUUID());
          if (!u.ok) return handleErr(u);
          toast('已解绑');
          renderDetail(bookId);
        }, '确认解绑');
    });
    $('#dLinkUnbindHolder')?.addEventListener('click', () => {
      if (!conflictBook) return;
      confirmModal('解绑占用者',
        `确定解绑占用者《${esc(conflictBook.title || '（未命名）')}》的阅读器关联？解绑后回到本书改认。`,
        async () => {
          const u = await api.linkBook(conflictBook.id, null, conflictBook._rev, crypto.randomUUID());
          if (!u.ok) return handleErr(u);
          toast('已解绑占用者，请在本页改认');
          renderDetail(bookId);
        }, '确认解绑');
    });
  }

  async function renderDetail(id) {
    try {
      const r = await api.getBook(id);
      if (!r.ok) throw r;
      const b = r.data;
      const rs = await api.readerStatus();
      const readerAvailable = !!(rs.ok && rs.data && rs.data.available);
      let readerBooks = [];
      if (readerAvailable) {
        const rbs = await api.readerBooks();
        if (rbs.ok && Array.isArray(rbs.data)) readerBooks = rbs.data;
      }
      let conflictBook = null;
      if (b.linkState === 'conflict' && b.linkEvidence && b.linkEvidence.conflictWith) {
        const occ = await api.getBook(b.linkEvidence.conflictWith);
        if (occ.ok) conflictBook = occ.data;
      }
      let readerHtml = '<p class="muted">阅读器数据未就绪，不影响标注。</p>';
      let readerProgressData = null;
      if (b.readerBookId) {
        try {
          const [pr, nr] = await Promise.all([api.readerProgress(b.readerBookId), api.readerNotes(b.readerBookId)]);
          if (pr.ok && nr.ok) {
            readerProgressData = pr.data;
            readerHtml = `<p class="muted">进度：第 ${pr.data.chapter} 章 · ${pr.data.percent}%　关联状态：${LINK_TEXT[b.linkState] || b.linkState}</p>
              <h3>笔记（只读，共 ${nr.data.length} 条）</h3>` +
              (nr.data.length ? nr.data.map(n => `<div class="note-item"><div class="n-ch">第 ${n.chapter} 章 · ${n.kind === 'highlight' ? '划线' : '笔记'}</div>${esc(n.content)}</div>`).join('') : '<p class="muted">暂无笔记</p>');
          }
        } catch (_) {}
      }
      const statusDefs = (state.statuses && state.statuses.length) ? state.statuses : STATUS_DEFAULT;
      const notLocal = b.hashState === 'not_local';
      const linkedReaderBook = (readerAvailable && b.linkState === 'confirmed' && b.readerBookId)
        ? (readerBooks.find(x => x.bookId === b.readerBookId) || null)
        : null;
      const progressInfo = readerProgressData || (linkedReaderBook && linkedReaderBook.progress) || null;
      const hasProgress = progressInfo && progressInfo.chapter != null && progressInfo.percent != null;
      const readerFactHtml = linkedReaderBook
        ? `<div class="status-panel-value" id="dReaderFactStatus">${esc(linkedReaderBook.readingStatus || '阅读器未标注')}</div>
           <div class="status-panel-meta" id="dReaderFactProgress">${hasProgress ? `第 ${esc(progressInfo.chapter)} 章 · ${esc(progressInfo.percent)}%` : '暂无阅读进度'}</div>`
        : `<div class="status-panel-value muted" id="dReaderFactStatus">${!readerAvailable ? '阅读器数据不可用' : (b.linkState !== 'confirmed' || !b.readerBookId ? '未关联阅读器' : '阅读器数据不可用')}</div>`;
      const shelfTone = statusToneClass(b.statusId);
      const shelfBadgeText = b.statusId ? statusName(b.statusId) : '未标记';
      const suggestionOnlyHtml = (!b.statusId && b.suggestedStatus)
        ? `<div class="status-panel-meta" id="dStatusSuggestion">建议：${esc(statusName(b.suggestedStatus))}</div>`
        : '';
      const isRealConflict = Boolean(b.statusId && b.suggestedStatus && b.statusId !== b.suggestedStatus);
      const showConflictBar = isRealConflict && !isStatusConflictDismissed(b.id, b.suggestedStatus);
      const conflictBarHtml = showConflictBar
        ? `<div class="status-conflict-bar" id="dStatusConflict">
            <div class="status-conflict-text">状态不一致：阅读器建议「${esc(statusName(b.suggestedStatus))}」，当前书架标记为「${esc(statusName(b.statusId))}」。请选择处理方式（不会自动修改）：</div>
            <div class="btn-row status-conflict-actions">
              <button class="btn-primary btn-small" id="dConflictUseReader">以阅读器为准</button>
              <button class="btn-ghost btn-small" id="dConflictKeepShelf">以书架为准</button>
              <button class="btn-ghost btn-small" id="dConflictKeepBoth">都保留</button>
            </div>
          </div>`
        : '';
      $('#detailBody').innerHTML = `<div class="detail-card">
        <div class="detail-head"><div>
          <div class="detail-title">${esc(b.title || '（未命名）')}</div>
          <div class="muted">${esc(b.author || '作者未知')} · ${b.titleSource ? (b.titleSource === 'filename' ? '来自文件名' : b.titleSource === 'manual' ? '手动修改' : '来自书籍元数据') : '—'}</div>
        </div><button class="btn-ghost" id="backList">返回书架</button></div>
        ${notLocal ? '<p class="muted">这本书只有在线占位，本地没有字节。照常可打标签和状态，不能本地打开或算 hash。</p>' : ''}
        <div class="status-compare" id="dStatusCompare">
          <div class="status-panel status-panel-reader" id="dReaderFact">
            <div class="status-panel-head">
              <span class="status-panel-title">阅读事实</span>
              <span class="status-source-tag">来自阅读器，只读</span>
            </div>
            ${readerFactHtml}
          </div>
          <div class="status-panel status-panel-shelf" id="dShelfStatus">
            <div class="status-panel-head">
              <span class="status-panel-title">归类标记</span>
              <span class="status-source-tag">以书架为准</span>
            </div>
            <div class="status-panel-value"><span class="tstatus ${shelfTone}" data-status-tone="${shelfTone}" id="dShelfStatusBadge">${esc(shelfBadgeText)}</span></div>
            ${suggestionOnlyHtml}
          </div>
        </div>
        ${conflictBarHtml}
        <div class="detail-grid">
          <div class="detail-field"><label>阅读状态</label><select id="dStatus"><option value="">（无）</option>${statusDefs.map(s => `<option value="${esc(s.id)}" ${s.id === b.statusId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></div>
          <div class="detail-field"><label>标题（手动改后不被自动覆盖）</label><input id="dTitle" value="${esc(b.title || '')}"></div>
          <div class="detail-field"><label>作者</label><input id="dAuthor" value="${esc(b.author || '')}"></div>
          <div class="detail-field"><label>分类（逗号分隔）</label><input id="dCats" value="${esc((b.categoryIds || []).join(', '))}">
            <div class="cat-prov-list" id="dCatProv">${categoryProvenanceHtml(b)}</div></div>
          <div class="detail-field"><label>标签（逗号分隔）</label><input id="dTags" value="${esc((b.tags || []).join(', '))}"></div>
          <div class="detail-field"><label>内容校验</label><div>${HASH_TEXT[b.hashState] || esc(b.hashState)}</div><div class="detail-verify-status" id="dVerifyStatus">${renderVerifyIndicatorHtml(b.id)}</div></div>
        </div>
        <div class="btn-row">
          <button class="btn-primary" id="dSave">保存修改</button>
          <span class="muted">打开方式：</span>
          <button class="btn-ghost" id="dOpenReader">本地阅读软件</button>
          <button class="btn-ghost" id="dOpenWeb">ReadNest</button>
          <button class="btn-ghost" id="dVerify">完整校验</button>
        </div>
        ${renderReaderLink(b, readerAvailable, readerBooks, conflictBook)}
        <div class="detail-section">${readerHtml}</div>
      </div>`;
      $('#backList').addEventListener('click', () => showView('shelf'));
      bindReaderLink(id, b, readerBooks, conflictBook);
      $('#dConflictUseReader')?.addEventListener('click', async () => {
        try {
          const u = await api.patchBook(id, { statusId: b.suggestedStatus }, b._rev, crypto.randomUUID());
          if (!u.ok) throw u;
          clearDismissedStatusConflict(id);
          invalidateFolderCache();
          toast('已按阅读器状态更新书架标记');
          await loadBooks();
          await renderDetail(id);
        } catch (e) {
          handleErr(e);
          if ((e.error || e).code === 'REV_CONFLICT') renderDetail(id);
        }
      });
      $('#dConflictKeepShelf')?.addEventListener('click', () => {
        dismissStatusConflict(id, b.suggestedStatus);
        $('#dStatusConflict')?.remove();
        toast('已保留书架标记，本条建议不再提示');
      });
      $('#dConflictKeepBoth')?.addEventListener('click', () => {
        $('#dStatusConflict')?.remove();
        toast('已保留两边状态，未改动任何数据');
      });
      $('#dSave').addEventListener('click', async () => {
        const nextTitle = $('#dTitle').value.trim();
        const nextAuthor = $('#dAuthor').value.trim();
        const titleChanged = nextTitle !== (b.title || '') || nextAuthor !== (b.author || '');
        const patch = {
          statusId: $('#dStatus').value || null,
          title: nextTitle, author: nextAuthor,
          categoryIds: $('#dCats').value.split(',').map(s => s.trim()).filter(Boolean),
          tags: $('#dTags').value.split(',').map(s => s.trim()).filter(Boolean)
        };
        // 只有人真改了书名/作者才标 manual —— 否则一次随手保存会把整本书锁成「手动修改」
        if (titleChanged) patch.titleSource = 'manual';
        try {
          const u = await api.patchBook(id, patch, b._rev, crypto.randomUUID());
          if (!u.ok) throw u;
          invalidateFolderCache();
          toast('已保存'); renderDetail(id);
        } catch (e) { handleErr(e); if ((e.error || e).code === 'REV_CONFLICT') renderDetail(id); }
      });
      $('#dOpenReader').addEventListener('click', async () => {
        const r = await api.openBook(id, 'reader');
        if (!r.ok) return handleErr(r);
        // 后端不代启动进程：把路径交给你自己双击/右键打开
        toast('本地文件：' + (r.data.localPath || ''));
      });
      $('#dOpenWeb').addEventListener('click', async () => {
        const r = await api.openBook(id, 'weread-web');
        if (!r.ok) return handleErr(r);
        const url = r.data.url || r.data.deepLink;
        const w = window.open(url, '_blank');
        if (!w) toast('阅读器未启动或弹窗被拦，请手动打开 ' + url, true);
      });
      $('#dVerify').addEventListener('click', async () => {
        const r = await api.verifyBook(id);
        if (!r.ok) return handleErr(r);
        if (r.data && r.data.jobId) registerVerifyJob(id, r.data.jobId);
        toast('正在下载并校验，完成后右上角通知');
      });
    } catch (e) { handleErr(e); }
  }

  // ---------- 重复候选 ----------
  async function loadDuplicates() {
    try {
      const r = await api.listDuplicates();
      if (!r.ok) throw r;
      state.dupGroups = r.data;
      if (!r.data.length) { $('#dupList').innerHTML = '<div class="empty">没有重复候选。可点「重新查重」跑一遍。</div>'; return; }
      $('#dupList').innerHTML = r.data.map((g, gi) => `<div class="dup-group">
        <h3>${esc(g.kind)} <span class="kind-badge">${g.confidence != null ? (g.confidence === 1 ? '字节完全相同' : g.confidence.toFixed(2)) : ''}</span></h3>
        <p class="muted">${esc(g.evidence || '')}</p>
        ${g.items.map((it, ii) => `<label class="dup-item">
          <input class="keep-radio" type="radio" name="keep-${gi}" data-gi="${gi}" data-id="${esc(it.id)}" ${ii === 0 ? 'checked' : ''}>
          <span>${esc(it.title || '')} ${esc(it.author || '')}</span>
          <span class="dup-path">${esc(it.path)}</span>
          <span class="tag-mini">保留本</span>
        </label>`).join('')}
        <div class="btn-row"><button class="btn-danger btn-small" data-delgroup="${gi}">删除其余本</button></div>
      </div>`).join('');
      $$('.keep-radio').forEach(x => x.addEventListener('change', () => {
        const gi = +x.dataset.gi;
        state.selectedKeepers[gi] = x.dataset.id;
      }));
      $$('[data-delgroup]').forEach(b => b.addEventListener('click', () => startDelete(+b.dataset.delgroup)));
    } catch (e) { handleErr(e); }
  }

  async function startDelete(gi) {
    const g = state.dupGroups[gi];
    const keeper = state.selectedKeepers[gi] || g.items[0].id;
    const victims = g.items.filter(i => i.id !== keeper).map(i => i.id);
    if (!victims.length) return toast('这组没有其他可删的书');
    if (victims.length > 10) return toast('每批最多 10 本', true);
    try {
      const pv = await api.deletePreview(victims, '重复候选确认删除');
      if (!pv.ok) throw pv;
      const items = pv.data.items || [];
      const bad = items.filter(i => !i.ok);
      const paths = items.map(i => `${i.ok ? '可删' : '拒绝(' + i.rejectCode + ')'}: ${i.path}`).join('\n');
      if (!items.some(i => i.ok)) {
        return toast('预检全部拒绝：' + (bad[0]?.rejectCode || '未知原因'), true);
      }
      confirmModal('二次确认：删除重复本',
        `<p>保留本：<b>${esc(g.items.find(i => i.id === keeper)?.path || keeper)}</b></p>
         <p>以下 ${items.length} 本将移入回收站（每本都显示完整路径）：</p>
         <div class="path-list">${esc(paths)}</div>
         ${bad.length ? '<p class="muted">有目标被预检拒绝，本次只删可删项。</p>' : ''}
         <p class="muted">删除走回收站，元数据会合并进保留本。真删实测必须死鬼在场。</p>`,
        async () => {
          // 票据由 preview 阶段签发（绑路径 + hash），execute 只认 ticketId，不认 operationId
          if (!pv.data.ticketId) return toast('后端没有签发确认票据，已中止', true);
          const ex = await api.deleteExecute(pv.data.ticketId, crypto.randomUUID());
          if (!ex.ok) return handleErr(ex);
          invalidateFolderCache();
          const done = ex.data.items.filter(i => i.result === 'ok').length;
          toast(`删除完成：成功 ${done} / ${ex.data.items.length}${ex.data.replayed ? '（幂等重放，未重复删除）' : ''}`);
          state.selectedKeepers = {};
          loadDuplicates(); loadBooks();
        }, '确认删除');
    } catch (e) { handleErr(e); }
  }

  // ---------- 操作历史 ----------
  async function loadHistory() {
    try {
      const r = await api.operationHistory();
      if (!r.ok) throw r;
      if (!r.data.length) { $('#historyList').innerHTML = '<div class="empty">暂无操作记录。</div>'; return; }
      $('#historyList').innerHTML = `<table class="audit"><thead><tr><th>时间</th><th>操作</th><th>目标</th><th>结果</th><th>阶段</th></tr></thead><tbody>` +
        r.data.map(a => `<tr><td>${esc(new Date(a.at).toLocaleString('zh-CN'))}</td><td>${esc(a.kind)}</td>
          <td>${esc((a.targets || []).map(t => t.pathBefore || t.id).join('; '))}</td>
          <td class="${a.result === 'ok' ? 'result-ok' : 'result-fail'}">${esc(a.result)}</td><td>${esc(a.stage)}</td></tr>`).join('') + '</tbody></table>';
    } catch (e) { handleErr(e); }
  }

  // ---------- 设置 ----------
  async function loadSettings() {
    try {
      const [r, booksRes, partnerData] = await Promise.all([
        api.settings(),
        api.listBooks({ page: 1, pageSize: 1 }),
        loadPartnerOutputs()
      ]);
      if (!r.ok) throw r;
      state.settings = r.data;
      const s = r.data;
      const bookTotal = booksRes && booksRes.ok && typeof booksRes.data?.total === 'number'
        ? booksRes.data.total
        : (typeof state.total === 'number' ? state.total : 0);
      let readerValidation = null;
      $('#settingsBody').innerHTML = `
        <div class="settings-card"><h3>书库与阅读器（你自己选）</h3>
          <div class="field">
            <div class="field-head">
              <label for="setBookDir">书库目录 BOOK_DIR</label>
              <span id="bookDirBadge" class="path-badge neutral" data-badge-state="neutral">未校验</span>
            </div>
            <input id="setBookDir" type="text" value="${esc(s.BOOK_DIR)}">
            <div class="path-effective" id="bookDirEffective">当前生效：${esc(s.BOOK_DIR || '未设置')}</div>
            <div class="hint">默认路径只是兜底；点保存后校验：目录存在、能枚举、不与阅读器目录重叠。</div>
          </div>
          <div class="field">
            <div class="field-head">
              <label for="setReaderDir">阅读器数据目录</label>
              <span id="readerDirBadge" class="path-badge neutral" data-badge-state="neutral">未校验</span>
            </div>
            <div class="path-input-row">
              <input id="setReaderDir" type="text" value="${esc(s.readerDataDirectory)}">
              <button class="btn-ghost" type="button" id="setReaderInlineCheck">校验</button>
            </div>
            <div class="path-effective" id="readerDirEffective">当前生效：${esc(s.readerDataDirectory || '未设置')}</div>
            <div class="hint">书架只读该目录，绝不写回。</div>
          </div>
          <div class="field">
            <div class="field-head">
              <label for="setPartnerDir">阅读伙伴产出目录</label>
              <span id="partnerDirBadge" class="path-badge neutral" data-badge-state="neutral">未校验</span>
            </div>
            <input id="setPartnerDir" type="text" value="${esc(s.readingPartnerDir || '')}">
            <div class="path-effective" id="partnerDirEffective">当前生效：${esc(s.readingPartnerDir || '未设置')}</div>
            <div class="hint">只读扫描 03/04/06/07 子目录的 Markdown 产出，绝不读文件内容、绝不写回。</div>
          </div>
          <div class="field">
            <div class="field-head">
              <label for="setReaderBase">ReadNest 地址</label>
              <span class="path-badge neutral">仅生成深链</span>
            </div>
            <input id="setReaderBase" type="text" value="${esc(s.readerBaseUrl)}">
            <div class="path-effective" id="readerBaseEffective">当前生效：${esc(s.readerBaseUrl || '未设置')}</div>
            <div class="hint">仅用于生成深链，书架不代理阅读器内容。</div>
          </div>
          <div class="path-actions">
            <button class="btn-primary" id="setPathsSave">保存路径</button>
            <span class="hint" style="margin-top:0">改动书库目录前会弹确认，列出影响范围</span>
          </div>
          <p class="path-msg muted" id="setPathsMsg"></p>
        </div>
        <div class="settings-card"><h3>扫描文件类型</h3>
          <div class="hint">只扫描白名单内的扩展名，使用小写、带点格式；用逗号或空格分隔。改动下次扫描生效。</div>
          <div class="field" style="margin-top:12px"><label for="setScanExtensions">scanExtensions</label><input id="setScanExtensions" type="text" value="${esc((s.scanExtensions || []).join(', '))}"></div>
          <button class="btn-primary" id="setScanExtensionsSave">保存扫描白名单</button>
          <p class="muted" id="setScanExtensionsMsg"></p>
        </div>
        <div class="settings-card"><h3>阅读状态（自己定义）</h3>
          <div class="hint">四档只是默认值，可以改名、改色、加档；删档时正用着它的书必须先选一个去处，不会变孤儿。</div>
          <div id="statusEditor" style="margin-top:12px"></div>
          <div class="btn-row" style="margin-top:12px">
            <button class="btn-ghost" id="stAdd">+ 新增一档</button>
            <button class="btn-primary" id="stSave">保存状态表</button>
          </div>
          <p class="muted" id="stMsg"></p>
        </div>
        <div class="settings-card"><h3>设备角色</h3>
          <div class="field"><label>role</label><select id="setRole"><option value="primary" ${s.role === 'primary' ? 'selected' : ''}>主机（可写）</option><option value="secondary" ${s.role === 'secondary' ? 'selected' : ''}>副机（只读快照）</option></select></div>
          <p id="snapshotStatus" class="muted">快照状态：${s.snapshot?.loaded ? '已加载快照' : (s.role === 'secondary' ? '未拿到主机账本' : '尚未推送快照')}</p>
          <p id="snapshotSyncAt" class="muted">最近同步：${esc(s.snapshot?.lastSyncAt || '暂无')}</p>
          <div class="hint">两台电脑不双写。主副切换人工 checklist：</div>
          <ol id="roleChecklist"><li>主机推快照，确认最近同步时间。</li><li>副机刷新，确认已拿到主机账本。</li><li>核对计数与状态、分类、标签。</li><li>切角色前停写，停止原主机后再人工恢复账本、切换角色。</li></ol>
          <button class="btn-primary" id="setRoleSave">保存角色</button>
        </div>
        <div class="settings-card"><h3>缓存与模型</h3>
          <p class="muted">cache 用量：${((s.cacheUsed || 0) / 1048576).toFixed(1)} MB / ${((s.cacheLimit || 0) / 1048576).toFixed(0)} MB</p>
          <div class="hint">超限只提示清理，系统不自动删。</div>
          <div class="field" style="margin-top:12px"><label>AI 分类</label>
            <select id="setAiCategory" disabled><option>第一版不启用</option></select>
            <div class="hint">第一版只做规则+文件夹线索+手动；AI 建议只存 suggestedCategories，永不自动写入分类。</div>
          </div>
          <p class="muted">本地模型：qwen3:8b / bge-m3（串行、用完即卸，仅查重语义层用）。</p>
          <p class="muted">服务：http://127.0.0.1:${s.port}/ · 端口被占不换端口</p>
        </div>
        <div class="settings-card"><h3>内容校验</h3>
          <p class="muted">元数据扫描只记文件属性，不算 hash；「内容未校验」要单独跑一次本地内容校验才会变「已校验」。</p>
          <div class="btn-row">
            <button class="btn-ghost" id="setHashScan">本地内容校验（算 hash）</button>
            <button class="btn-ghost" id="setReaderCheck">校验阅读器目录</button>
          </div>
          <p class="muted" id="setReaderMsg"></p>
        </div>`;

      function setBadge(el, tone, text) {
        if (!el) return;
        el.className = 'path-badge ' + tone;
        el.dataset.badgeState = tone;
        el.textContent = text;
      }

      function updateBookDirBadge() {
        const inputVal = $('#setBookDir').value.trim();
        const effectiveVal = (s.BOOK_DIR || '').trim();
        if (inputVal !== effectiveVal) {
          setBadge($('#bookDirBadge'), 'pending', '待保存');
          return;
        }
        if (bookTotal > 0) {
          setBadge($('#bookDirBadge'), 'ok', `✓ 已生效 · ${bookTotal} 本`);
        } else {
          setBadge($('#bookDirBadge'), 'neutral', '已生效 · 0 本');
        }
      }

      function updateReaderDirBadge() {
        const inputVal = $('#setReaderDir').value.trim();
        const effectiveVal = (s.readerDataDirectory || '').trim();
        if (inputVal !== effectiveVal) {
          setBadge($('#readerDirBadge'), 'pending', '待保存');
          return;
        }
        if (!readerValidation) {
          setBadge($('#readerDirBadge'), 'neutral', '未校验');
          return;
        }
        if (readerValidation.available) {
          const invalidSuffix = readerValidation.invalidCount ? ` · 异常 ${readerValidation.invalidCount} 条` : '';
          setBadge($('#readerDirBadge'), 'ok', `✓ 可用 · ${readerValidation.bookCount} 本${invalidSuffix}`);
        } else {
          setBadge($('#readerDirBadge'), 'err', `✕ 不可用 · ${readerValidation.reason || '未知原因'}`);
        }
      }

      function updatePartnerDirBadge() {
        const inputVal = $('#setPartnerDir').value.trim();
        const effectiveVal = (s.readingPartnerDir || '').trim();
        if (inputVal !== effectiveVal) {
          setBadge($('#partnerDirBadge'), 'pending', '待保存');
          return;
        }
        if (!partnerData) {
          setBadge($('#partnerDirBadge'), 'neutral', '未校验');
          return;
        }
        if (partnerData.available) {
          const unmatchedSuffix = partnerData.unmatchedCount ? ` · 未匹配 ${partnerData.unmatchedCount} 份` : '';
          setBadge($('#partnerDirBadge'), 'ok', `✓ 可用 · ${partnerData.total} 份已匹配${unmatchedSuffix}`);
        } else {
          setBadge($('#partnerDirBadge'), 'err', `✕ 未绑定 / 读不到 · ${partnerData.reason || '目录不可用'}`);
        }
      }

      async function runReaderValidate(showError) {
        const res = await api.readerValidate();
        if (!res.ok) {
          readerValidation = null;
          updateReaderDirBadge();
          if (showError) handleErr(res);
          return;
        }
        const d = res.data || {};
        readerValidation = d;
        updateReaderDirBadge();
        const msgEl = $('#setReaderMsg');
        if (msgEl) {
          msgEl.textContent = d.available
            ? `阅读器目录可用：${d.bookCount} 本，异常 ${d.invalidCount} 条`
            : `阅读器目录不可用：${d.reason || '未知原因'}（书架功能照常用）`;
        }
      }

      updateBookDirBadge();
      updateReaderDirBadge();
      updatePartnerDirBadge();
      $('#setBookDir').addEventListener('input', updateBookDirBadge);
      $('#setReaderDir').addEventListener('input', updateReaderDirBadge);
      $('#setPartnerDir').addEventListener('input', updatePartnerDirBadge);

      async function commitPathsSave(patch) {
        const msgEl = $('#setPathsMsg');
        if (msgEl) { msgEl.className = 'path-msg muted'; msgEl.textContent = ''; }
        const res = await api.updateSettings(patch, crypto.randomUUID());
        if (!res.ok) {
          const detail = res.error?.detail?.hint || res.error?.detail?.reason || res.error?.message || ERROR_TEXT[res.error?.code] || '路径校验未通过';
          if (msgEl) {
            msgEl.className = 'path-msg err';
            msgEl.textContent = `保存失败：${detail}`;
          }
          return handleErr(res);
        }
        invalidateFolderCache();
        toast('路径已保存并校验通过');
        await loadSettings();
      }

      $('#setPathsSave').addEventListener('click', async () => {
        const patch = {
          BOOK_DIR: $('#setBookDir').value.trim(),
          readerDataDirectory: $('#setReaderDir').value.trim(),
          readerBaseUrl: $('#setReaderBase').value.trim()
        };
        const partnerInput = $('#setPartnerDir').value.trim();
        if (partnerInput !== (s.readingPartnerDir || '').trim()) {
          patch.readingPartnerDir = partnerInput;
        }
        if (patch.BOOK_DIR !== (s.BOOK_DIR || '').trim()) {
          const bodyHtml = `
            <p>即将更换书库目录：</p>
            <div class="path-list">原路径：${esc(s.BOOK_DIR || '未设置')}<br>新路径：${esc(patch.BOOK_DIR || '（空）')}</div>
            <ul>
              <li>下次扫描将切换到新目录，不会自动重扫；</li>
              <li>现有账本不删不改，也不会自动迁移；</li>
              <li>书单列表将按新目录的扫描结果展示；</li>
              <li>书库目录保持只读，绝不改动原文件。</li>
            </ul>`;
          confirmModal('确认更换书库目录？', bodyHtml, () => { commitPathsSave(patch); }, '确认保存');
          return;
        }
        await commitPathsSave(patch);
      });
      $('#setScanExtensionsSave').addEventListener('click', async () => {
        const value = $('#setScanExtensions').value.trim().split(/[\s,]+/).filter(Boolean);
        const r = await api.updateSettings({ scanExtensions: value }, crypto.randomUUID());
        if (!r.ok) {
          const detail = r.error?.detail?.hint || r.error?.detail?.field || '输入不符合契约';
          $('#setScanExtensionsMsg').textContent = `保存失败：${detail}`;
          return handleErr(r);
        }
        $('#setScanExtensionsMsg').textContent = '已保存，下次扫描生效。';
        await loadSettings();
      });
      $('#setRoleSave').addEventListener('click', async () => {
        const r = await api.updateSettings({ role: $('#setRole').value }, crypto.randomUUID());
        if (!r.ok) return handleErr(r);
        toast('角色已保存'); loadSettings();
      });
      $('#setHashScan').addEventListener('click', async () => {
        const r = await api.startScan('local-hash', crypto.randomUUID());
        if (!r.ok) return handleErr(r);
        toast('本地内容校验已排队，完成后刷新看四态');
      });
      $('#setReaderInlineCheck').addEventListener('click', () => runReaderValidate(true));
      $('#setReaderCheck').addEventListener('click', () => runReaderValidate(true));
      runReaderValidate(false);

      // ---- 阅读状态编辑：改名 / 改色 / 加档 / 删档（在用的书必须先选去处） ----
      const usage = s.statusUsage || {};
      const originIds = new Set((s.statuses || []).map(x => x.id));
      const draft = (s.statuses || []).map(x => ({ id: x.id, name: x.name, color: x.color || '#4F46E5' }));
      const migrations = {}; // 被删 id -> 迁移目标（null = 清空状态）

      function rerenderStatus() {
        const host = $('#statusEditor');
        if (!draft.length) { host.innerHTML = '<p class="muted">至少要留一档。</p>'; return; }
        host.innerHTML = draft.map((st, i) => `
          <div class="st-row" data-i="${i}">
            <input type="color" class="st-color" value="${esc(st.color)}" style="width:40px;height:32px;padding:0;border:0;background:none">
            <input type="text" class="st-name" value="${esc(st.name)}" maxlength="20">
            <span class="muted">${originIds.has(st.id) ? (usage[st.id] || 0) + ' 本在用' : '新档'}</span>
            <button class="btn-ghost st-del" data-i="${i}">删除</button>
          </div>`).join('');
        $$('.st-name', host).forEach(el => el.addEventListener('input', () => { draft[+el.closest('.st-row').dataset.i].name = el.value; }));
        $$('.st-color', host).forEach(el => el.addEventListener('input', () => { draft[+el.closest('.st-row').dataset.i].color = el.value; }));
        $$('.st-del', host).forEach(el => el.addEventListener('click', () => {
          const i = +el.dataset.i; const st = draft[i]; const n = usage[st.id] || 0;
          if (!n) { draft.splice(i, 1); rerenderStatus(); return; }
          const others = draft.filter((_, k) => k !== i);
          el.closest('.st-row').innerHTML = `<div style="grid-column:1/-1;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span>「${esc(st.name)}」还有 <b>${n}</b> 本在用，删掉后这些书迁到：</span>
            <select class="st-mig">${others.map(o => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join('')}<option value="__clear__">（清空，变成无状态）</option></select>
            <button class="btn-primary st-mig-ok">确认删除</button>
            <button class="btn-ghost st-mig-cancel">取消</button>
          </div>`;
          const row = el.closest('.st-row');
          row.querySelector('.st-mig-ok').addEventListener('click', () => {
            const v = row.querySelector('.st-mig').value;
            migrations[st.id] = v === '__clear__' ? null : v;
            draft.splice(i, 1); rerenderStatus();
          });
          row.querySelector('.st-mig-cancel').addEventListener('click', rerenderStatus);
        }));
      }
      rerenderStatus();

      $('#stAdd').addEventListener('click', () => {
        const palette = ['#4F46E5', '#EA580C', '#0F6E56', '#7C3AED', '#B45309', '#0369A1', '#BE123C', '#4D7C0F'];
        draft.push({ id: 's-' + Math.random().toString(16).slice(2, 10), name: '新状态', color: palette[draft.length % palette.length] });
        rerenderStatus();
      });

      $('#stSave').addEventListener('click', async () => {
        const payload = draft.map(x => ({ id: x.id, name: String(x.name || '').trim(), color: x.color }));
        if (payload.some(x => !x.name)) { $('#stMsg').textContent = '状态名不能为空。'; return; }
        const migration = {};
        for (const id of originIds) {
          if (!payload.some(x => x.id === id) && Object.prototype.hasOwnProperty.call(migrations, id)) {
            migration[id] = migrations[id];
          }
        }
        const r = await api.updateSettings({ statuses: payload, statusMigration: migration }, crypto.randomUUID());
        if (!r.ok) return handleErr(r);
        const m = r.data.statusMigration || {};
        const msg = m.migrated ? `已保存，${m.migrated} 本书的状态已迁移。` : '已保存。';
        toast('阅读状态已更新');
        state.statuses = payload.map(x => ({ id: x.id, name: x.name, color: x.color }));
        invalidateFolderCache();
        await loadSettings();            // 重渲染会把提示冲掉，所以回执放在它后面
        $('#stMsg').textContent = msg;
        loadBooks();
      });

    } catch (e) { handleErr(e); }
  }

  // ---------- 首次绑定引导 ----------
  function renderBindStep() {
    const box = $('#bindBody');
    const b = state.binding;
    if (b.step === 1) {
      box.innerHTML = `<div class="bind-step"><h3>第 1 步 · 选书库目录</h3>
        <p class="muted">选你自己的 OneDrive 书库文件夹（默认只是兜底）。</p>
        <input type="text" id="bindBookDir" value="${esc(b.bookDir)}" placeholder="C:\Users\...\OneDrive\Book">
        <div class="btn-row"><button class="btn-primary" id="bindStep1Ok">校验并继续</button></div></div>`;
      $('#bindStep1Ok').addEventListener('click', () => { b.bookDir = $('#bindBookDir').value.trim(); b.step = 2; renderBindStep(); });
    } else if (b.step === 2) {
      box.innerHTML = `<div class="bind-step"><h3>第 2 步 · 选阅读器数据目录</h3>
        <p class="muted">书架只读这个目录里的 books/*.json 与镜像。</p>
        <input type="text" id="bindReaderDir" value="${esc(b.readerDir)}" placeholder="C:\Users\...\OneDrive\my-reading-data">
        <div class="btn-row"><button class="btn-primary" id="bindStep2Ok">校验并继续</button></div></div>`;
      $('#bindStep2Ok').addEventListener('click', async () => {
        b.readerDir = $('#bindReaderDir').value.trim();
        try {
          const r = await api.updateSettings({ BOOK_DIR: b.bookDir, readerDataDirectory: b.readerDir }, crypto.randomUUID());
          if (!r.ok) throw r;
          const s = await api.startScan('metadata', crypto.randomUUID());
          if (!s.ok) throw s;
          b.scanJobId = s.data.jobId;
          b.step = 3; renderBindStep(); pollBindScan();
        } catch (e) { handleErr(e); }
      });
    } else if (b.step === 3) {
      box.innerHTML = `<div class="bind-step"><h3>第 3 步 · 首次扫描</h3>
        <p class="muted" id="bindScanMsg">扫描中，请稍候…</p>
        <div class="btn-row" id="bindCounts">
          <span class="chip">已校验 <b id="bindCountVerified">0</b></span>
          <span class="chip">待重算 <b id="bindCountStale">0</b></span>
          <span class="chip">未校验 <b id="bindCountUnverified">0</b></span>
          <span class="chip">仅在线 <b id="bindCountNotLocal">0</b></span>
        </div></div>`;
    } else if (b.step === 4) {
      const sc = (state.scan && state.scan.counts) || {};
      box.innerHTML = `<div class="bind-step"><h3>第 4 步 · 状态导入建议（确认才落库）</h3>
        <p class="muted" id="bindScanSummary">扫描完成：已校验 ${sc.verified ?? 0} / 待重算 ${sc.stale ?? 0} / 未校验 ${sc.unverified ?? 0} / 仅在线 ${sc.not_local ?? 0}</p>
        <p class="muted">建议只来自阅读器 JSON 的 readingStatus 与文件夹线索（不再解析 .ts 缓存文件名）。不勾选确认就不会写进账本。</p>
        <div class="suggest-list">${b.suggestions.length ? b.suggestions.map((s, i) => `<label class="suggest-item">
          <input type="checkbox" data-sg="${i}" data-book="${esc(s.bookId)}" ${s.suggestedStatus ? 'checked' : ''}>
          <span>${esc(s.title || '（未命名）')}</span>
          <span class="muted">${s.suggestedStatus ? `建议状态：${esc(statusName(s.suggestedStatus))}` : '无状态建议'}</span>
          <span class="muted">${s.suggestedCategories && s.suggestedCategories.length ? `文件夹线索：${esc(s.suggestedCategories.map(c => c.categoryId).join('、'))}` : ''}</span></label>`).join('') : '<p class="muted" id="bindEmpty">当前没有可导入的状态建议。</p>'}</div>
        <div class="btn-row"><button class="btn-primary" id="bindFinish">确认选中的建议并完成</button>
          <button class="btn-ghost" id="bindSkip">跳过，不写账本</button></div></div>`;
      $('#bindFinish').addEventListener('click', async () => {
        const picked = $$('input[data-sg]:checked', box).map(x => b.suggestions[+x.dataset.sg]).filter(x => x && x.suggestedStatus);
        if (!picked.length) { toast('没有勾选任何建议，账本未改。'); return; }
        let written = 0;
        const failures = [];
        for (const s of picked) {
          try {
            const cur = await api.getBook(s.bookId);
            if (!cur.ok) throw cur;
            const u = await api.patchBook(s.bookId, { statusId: s.suggestedStatus }, cur.data._rev, crypto.randomUUID());
            if (!u.ok) throw u;
            written++;
          } catch (e) { failures.push({ title: s.title, err: e }); }
        }
        if (failures.length) {
          handleErr(failures[0].err);
          toast(`已写入 ${written} 本，${failures.length} 本失败，可回书架重试`, true);
        } else {
          toast(`绑定完成，已确认 ${written} 本建议状态。`);
        }
        invalidateFolderCache();
        await loadBooks();
        showView('shelf');
      });
      $('#bindSkip').addEventListener('click', () => {
        toast('已跳过，账本未改。'); showView('shelf');
      });
    }
  }

  // 第 3 步：轮询 GET /api/scans/current 的四态计数，扫完（running=false）再进第 4 步。
  // 不建议只盯第 2 步那个 metadata job：四态计数才是用户要看的收敛结果。
  function renderBindCounts(counts) {
    const c = counts || {};
    const set = (sel, v) => { const el = $(sel); if (el) el.textContent = v ?? 0; };
    set('#bindCountVerified', c.verified);
    set('#bindCountStale', c.stale);
    set('#bindCountUnverified', c.unverified);
    set('#bindCountNotLocal', c.not_local);
  }

  async function pollBindScan() {
    const b = state.binding;
    for (let i = 0; i < 120; i++) {
      if (state.view !== 'bind' || b.step !== 3) return;
      try {
        const r = await api.currentScan();
        if (r.ok) {
          renderBindCounts(r.data.counts);
          const msg = $('#bindScanMsg');
          if (msg && r.data.lastScanAt) msg.textContent = `已扫 ${r.data.files ?? 0} 个文件，等待扫描收尾…`;
          if (!r.data.running) {
            state.scan = r.data; // 第 4 步的收尾摘要用这一次轮询拿到的真实四态计数，不是启动时那份
            await b_suggestions_from_scan(r.data.statusImport);
            return;
          }
        }
      } catch (_) {}
      await new Promise(res => setTimeout(res, 1000));
    }
    toast('扫描超时，可在书架页手动刷新', true);
  }

  // 第 4 步数据：直接读后端 status-import job 的结果；job 还没落地就退回 books 视图里合并的建议。
  async function b_suggestions_from_scan(importPtr) {
    const b = state.binding;
    let items = null;
    const jobId = importPtr && importPtr.jobId ? importPtr.jobId : '';
    if (jobId) {
      try {
        const j = await api.getJob(jobId);
        if (j.ok && j.data.status === 'done' && j.data.result && Array.isArray(j.data.result.items)) {
          items = j.data.result.items;
        }
      } catch (_) {}
    }
    if (!items) {
      try {
        const r = await api.listBooks({ pageSize: 200 });
        if (r.ok) {
          items = r.data.items
            .filter(x => x.suggestedStatus || (x.suggestedCategories && x.suggestedCategories.length))
            .map(x => ({
              bookId: x.id, title: x.title, author: x.author,
              suggestedStatus: x.suggestedStatus || null,
              suggestedCategories: x.suggestedCategories || []
            }));
        }
      } catch (_) {}
    }
    b.suggestions = items || [];
    b.scanJobId = jobId;
    b.step = 4; renderBindStep();
  }

  // ---------- 事件接线 ----------
  $('#viewtabs').addEventListener('click', e => {
    const t = e.target.closest('.tab');
    if (t) showView(t.dataset.view);
  });
  $('.view-switch').addEventListener('click', e => {
    const b = e.target.closest('.vs-btn');
    if (!b || b.dataset.mode === state.listMode) return;
    state.listMode = b.dataset.mode;
    try { localStorage.setItem('mbs.listMode', state.listMode); } catch (_) {}
    $$('.vs-btn', $('.view-switch')).forEach(x => {
      const on = x.dataset.mode === state.listMode;
      x.classList.toggle('active', on);
      x.setAttribute('aria-pressed', String(on));
    });
    renderBookList();
    if (state.view === 'folders') renderFoldersView();
  });
  try { state.listMode = localStorage.getItem('mbs.listMode') === 'grid' ? 'grid' : 'list'; } catch (_) {}
  // 列表在左、卡片在右：静态标记保持原样，初始化时把列表按钮移到最前，视觉与 tab 顺序一致
  const vsList = $('.vs-btn[data-mode="list"]', $('.view-switch'));
  if (vsList) $('.view-switch').prepend(vsList);
  $$('.vs-btn', $('.view-switch')).forEach(x => {
    const on = x.dataset.mode === state.listMode;
    x.classList.toggle('active', on);
    x.setAttribute('aria-pressed', String(on));
  });
  $('#btnSettings').addEventListener('click', () => showView('settings'));
  $('#btnGatekeep')?.addEventListener('click', () => openGatekeepModal());
  $('#btnGatekeepClose')?.addEventListener('click', () => closeGatekeepModal());
  $('#gatekeepModal')?.addEventListener('click', e => {
    if (e.target === $('#gatekeepModal')) closeGatekeepModal();
  });
  $('#gatekeepForm')?.addEventListener('submit', e => {
    e.preventDefault();
    runGatekeepCheck($('#gatekeepNameInput')?.value, null);
  });
  $('#gatekeepFileInput')?.addEventListener('change', e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const input = $('#gatekeepNameInput');
    if (input) input.value = file.name;
    runGatekeepCheck(file.name, typeof file.size === 'number' ? file.size : null);
    e.target.value = '';
  });
  const gatekeepDropzone = $('#gatekeepDropzone');
  if (gatekeepDropzone) {
    gatekeepDropzone.addEventListener('dragover', e => {
      e.preventDefault();
      gatekeepDropzone.classList.add('dragover');
    });
    gatekeepDropzone.addEventListener('dragleave', () => {
      gatekeepDropzone.classList.remove('dragover');
    });
    gatekeepDropzone.addEventListener('drop', e => {
      e.preventDefault();
      gatekeepDropzone.classList.remove('dragover');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      const input = $('#gatekeepNameInput');
      if (input) input.value = file.name;
      runGatekeepCheck(file.name, typeof file.size === 'number' ? file.size : null);
    });
  }
  $('#btnBind').addEventListener('click', () => { state.binding.step = 1; showView('bind'); renderBindStep(); });
  $('#btnBindBack').addEventListener('click', () => showView('shelf'));
  $('#btnFolderToShelf')?.addEventListener('click', () => showView('shelf'));
  $('#btnFolderBack')?.addEventListener('click', () => { state.folderSelectedKey = null; renderFoldersView(); });
  $('#globalSearch').addEventListener('input', e => { state.q = e.target.value.trim(); state.page = 1; if (state.view === 'shelf') loadBooks(); });
  $('#progressFilter').addEventListener('change', e => { state.progress = e.target.value; state.page = 1; loadBooks(); });
  $('#btnRefresh').addEventListener('click', async () => {
    const r = await api.startScan('metadata', crypto.randomUUID());
    if (!r.ok) return handleErr(r);
    invalidateFolderCache();
    toast('扫描已开始，稍后刷新看四态计数');
  });
  $('#btnDupScan').addEventListener('click', async () => {
    const r = await api.scanDuplicates(crypto.randomUUID());
    if (!r.ok) return handleErr(r);
    toast('查重已开始，稍后刷新看候选');
    // 语义层（bge）降级时必须说出来：不许把「模型没跑」显示成「没有重复」
    const jobId = r.data.jobId;
    for (let i = 0; i < 20; i++) {
      await new Promise(res => setTimeout(res, 1000));
      const j = await api.getJob(jobId);
      if (j.ok && (j.data.status === 'done' || j.data.status === 'failed')) {
        if (j.data.status === 'failed') toast('查重失败：' + (j.data.error?.message || '未知原因'), true);
        else if (j.data.result?.degraded) toast('语义查重已降级（本地模型不可用），只出了字节/标题层候选', true);
        if (state.view === 'duplicates') loadDuplicates();
        return;
      }
    }
  });

  async function boot() {
    // 先探活拿 token（写在 /api/health 响应头里），否则后面所有写路由都会 401
    const h = await api.health();
    if (!h.ok) {
      showBackendBanner(true, '后端未连接：当前只显示离线页面壳，数据操作暂不可用。');
      toast('[INTERNAL] 后端没起或不可达，请先跑 node src/server/index.js', true);
    } else {
      showBackendBanner(false);
    }
    try {
      const s = await api.settings();
      if (s.ok) {
        state.statuses = s.data.statuses || [];
        state.settings = s.data;
      }
    } catch (_) {}
    await loadScanStrip();
    await loadPartnerOutputs();
    await loadBooks();
    restoreVerifyJobs();
    // 启动收尾不许抢用户的跳转：这期间用户可能已经点了别的标签
    if (state.view === 'shelf') showView('shelf');
    // 给自动化测试一个明确的「初始化完成」信号，别让它靠 sleep 猜
    document.documentElement.dataset.appReady = '1';
  }

  window.addEventListener('beforeunload', stopVerifyPolling);
  window.addEventListener('pagehide', stopVerifyPolling);

  // 断网/恢复时同步横幅；恢复后重新探活，后端仍不可达就不撤提示
  window.addEventListener('offline', () => {
    showBackendBanner(true, '后端未连接：当前处于离线状态，仅显示页面壳，数据操作暂不可用。');
  });
  window.addEventListener('online', async () => {
    const h = await api.health();
    showBackendBanner(!h.ok, '后端未连接：当前只显示离线页面壳，数据操作暂不可用。');
  });

  // 同源相对路径注册（不硬编码端口）；失败不影响页面正常使用
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  boot();
})();
