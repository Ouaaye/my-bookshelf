(function () {
  'use strict';

  const { esc, ERROR_TEXT, HASH_TEXT, HASH_SHORT_TEXT, HASH_DOT_CLASS } = window.BookShelfPresentation;
  const VERIFY_JOBS_KEY = 'mbs.verifyJobs';

  function create({ api, state, $, $$, toast, loadScanStrip, invalidateFolderCache, loadBooks, loadFolders, renderDetail }) {
    let verifyPollTimer = null;
    let verifyPollInFlight = false;

    function loadPersistedVerifyJobs() {
      const clean = {};
      try {
        const raw = localStorage.getItem(VERIFY_JOBS_KEY);
        if (!raw) return clean;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.keys(parsed).forEach(bookId => {
            const jobId = parsed[bookId];
            if (typeof bookId === 'string' && bookId && typeof jobId === 'string' && jobId) {
              clean[bookId] = jobId;
            }
          });
        }
      } catch (_) {}
      return clean;
    }

    function persistVerifyJobs() {
      const payload = {};
      Object.keys(state.verifyJobs).forEach(bookId => {
        const jobId = state.verifyJobs[bookId];
        if (typeof bookId === 'string' && bookId && typeof jobId === 'string' && jobId) {
          payload[bookId] = jobId;
        }
      });
      try {
        if (Object.keys(payload).length) localStorage.setItem(VERIFY_JOBS_KEY, JSON.stringify(payload));
        else localStorage.removeItem(VERIFY_JOBS_KEY);
      } catch (_) {}
    }

    function showTipCard(msg) {
      const el = $('#tipCard');
      if (!el) return;
      el.textContent = msg;
      el.hidden = false;
      clearTimeout(showTipCard._t);
      showTipCard._t = setTimeout(() => { el.hidden = true; }, 4200);
    }

    function formatVerifyError(errObj) {
      const err = errObj && typeof errObj === 'object' ? errObj : {};
      const code = err.code || 'INTERNAL';
      const base = ERROR_TEXT[code] || '完整校验失败';
      const msg = typeof err.message === 'string' ? err.message.trim() : '';
      const detail = msg && msg !== base ? `${base}：${msg}` : (ERROR_TEXT[code] || msg || '完整校验失败');
      return `[${code}] ${detail}`;
    }

    function renderVerifyIndicatorHtml(bookId) {
      if (!state.verifyJobs[bookId]) return '';
      const info = state.verifyJobStates[bookId] || { status: 'queued', progress: null };
      const prog = info.progress && typeof info.progress === 'object' ? info.progress : null;
      const total = prog && typeof prog.total === 'number' ? prog.total : -1;
      if (total > 0) {
        const rawPct = typeof prog.percent === 'number'
          ? prog.percent
          : Math.round(((prog.done || 0) / total) * 100);
        const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
        return `<span class="verify-indicator" data-verify-state="${esc(info.status || 'running')}" data-verify-mode="determinate">`
          + `<span class="verify-progress-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>`
          + `<span>下载校验中 ${pct}%</span></span>`;
      }
      const label = info.status === 'queued' ? '排队校验中…' : '下载校验中…';
      return `<span class="verify-indicator" data-verify-state="${esc(info.status || 'queued')}" data-verify-mode="indeterminate">`
        + `<i class="verify-spinner" aria-hidden="true"></i><span>${label}</span></span>`;
    }

    function renderHashStatusInnerHtml(book) {
      const activeHtml = renderVerifyIndicatorHtml(book.id);
      if (activeHtml) return activeHtml;
      const dotCls = HASH_DOT_CLASS[book.hashState] ?? '';
      const hashLabel = HASH_SHORT_TEXT[book.hashState] || HASH_TEXT[book.hashState] || String(book.hashState || '');
      return `<i class="dot ${dotCls}" aria-hidden="true"></i>${esc(hashLabel)}`;
    }

    function syncVerifyIndicatorForBook(bookId) {
      const book = state.books.find(item => item.id === bookId)
        || (Array.isArray(state.folderBooks) ? state.folderBooks.find(item => item.id === bookId) : null);
      ['#bookList', '#folderBookList'].forEach(sel => {
        const box = $(sel);
        if (!box || !book) return;
        const items = $$('.book-row, .book-card', box);
        items.forEach(node => {
          if (node.dataset.id !== bookId) return;
          const slot = node.classList.contains('book-row') ? $('.row-check', node) : $('.book-meta .st', node);
          if (slot) slot.innerHTML = renderHashStatusInnerHtml(book);
        });
      });
      if (state.view === 'detail' && state.selectedId === bookId) {
        const detailSlot = $('#dVerifyStatus');
        if (detailSlot) detailSlot.innerHTML = renderVerifyIndicatorHtml(bookId);
      }
    }

    function clearVerifyJob(bookId) {
      delete state.verifyJobs[bookId];
      delete state.verifyJobStates[bookId];
      persistVerifyJobs();
      syncVerifyIndicatorForBook(bookId);
      if (!Object.keys(state.verifyJobs).length) stopVerifyPolling();
    }

    function stopVerifyPolling() {
      if (verifyPollTimer !== null) {
        clearTimeout(verifyPollTimer);
        verifyPollTimer = null;
      }
    }

    function scheduleVerifyPoll(delayMs) {
      stopVerifyPolling();
      if (!Object.keys(state.verifyJobs).length) return;
      verifyPollTimer = setTimeout(pollVerifyJobsOnce, delayMs);
    }

    async function pollVerifyJobsOnce() {
      verifyPollTimer = null;
      const entries = Object.entries(state.verifyJobs);
      if (!entries.length || verifyPollInFlight) return;
      verifyPollInFlight = true;
      let needReloadShelf = false;
      let needReloadDetailId = null;
      try {
        for (const [bookId, jobId] of entries) {
          if (state.verifyJobs[bookId] !== jobId) continue;
          const res = await api.getJob(jobId);
          if (state.verifyJobs[bookId] !== jobId) continue;
          if (!res.ok) {
            const errCode = res.error && res.error.code;
            if (errCode && errCode !== 'INTERNAL') {
              clearVerifyJob(bookId);
              toast(formatVerifyError(res.error), true);
            }
            continue;
          }
          const job = res.data || {};
          const status = job.status;
          if (status === 'done') {
            clearVerifyJob(bookId);
            showTipCard('书籍下载成功');
            needReloadShelf = true;
            if (state.view === 'detail' && state.selectedId === bookId) needReloadDetailId = bookId;
          } else if (status === 'failed') {
            clearVerifyJob(bookId);
            toast(formatVerifyError(job.error), true);
          } else if (status === 'canceled') {
            clearVerifyJob(bookId);
          } else {
            state.verifyJobStates[bookId] = {
              jobId,
              status: status || 'running',
              progress: job.progress || null
            };
            syncVerifyIndicatorForBook(bookId);
          }
        }
        if (needReloadShelf) {
          await loadScanStrip();
          invalidateFolderCache();
          if (state.view === 'shelf') await loadBooks();
          if (state.view === 'folders') await loadFolders(true);
        }
        if (needReloadDetailId && state.view === 'detail' && state.selectedId === needReloadDetailId) {
          await renderDetail(needReloadDetailId);
        }
      } finally {
        verifyPollInFlight = false;
        if (Object.keys(state.verifyJobs).length) scheduleVerifyPoll(1000);
      }
    }

    function registerVerifyJob(bookId, jobId) {
      if (!bookId || !jobId) return;
      state.verifyJobs[bookId] = jobId;
      state.verifyJobStates[bookId] = { jobId, status: 'queued', progress: null };
      persistVerifyJobs();
      syncVerifyIndicatorForBook(bookId);
      if (!verifyPollInFlight && verifyPollTimer === null) {
        scheduleVerifyPoll(1000);
      }
    }

    function restoreVerifyJobs() {
      const saved = loadPersistedVerifyJobs();
      const ids = Object.keys(saved);
      if (!ids.length) return;
      ids.forEach(bookId => {
        state.verifyJobs[bookId] = saved[bookId];
        if (!state.verifyJobStates[bookId]) {
          state.verifyJobStates[bookId] = { jobId: saved[bookId], status: 'running', progress: null };
        }
      });
      ids.forEach(syncVerifyIndicatorForBook);
      scheduleVerifyPoll(1000);
    }

    return { renderVerifyIndicatorHtml, renderHashStatusInnerHtml, registerVerifyJob, restoreVerifyJobs, stopVerifyPolling };
  }

  window.BookShelfVerifyJobs = { create };
})();
