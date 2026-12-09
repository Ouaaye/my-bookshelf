(function () {
  'use strict';

  const { esc, ERROR_TEXT, HASH_TEXT, HASH_DOT_CLASS } = window.BookShelfPresentation;

  const GATEKEEP_VERDICT_TEXT = {
    exists: '书架里已有',
    suspected: '疑似重复，确认一下',
    free: '可以放心加'
  };
  const GATEKEEP_REASON_TEXT = {
    'same-key': '书名作者一致',
    'title-like': '书名相近',
    'author-like': '作者相近'
  };
  const PARTNER_KIND_TEXT = {
    summary: '阅读认知总结',
    history: '画像变化记录',
    state: '阅读状态快照',
    highlight: '原始划线笔记'
  };

  function create({ api, state, $, $$, toast, infoModal, showView }) {
    function getBookPartnerOutputs(bookId) {
      if (!state.partnerOutputs || !state.partnerOutputs.available) return [];
      return state.partnerOutputsByBook.get(bookId) || [];
    }

    async function loadPartnerOutputs() {
      try {
        const r = await api.partnerOutputs();
        if (!r || !r.ok || !r.data) {
          state.partnerOutputs = { available: false, reason: r?.error?.detail?.reason || r?.error?.message || '无法读取阅读伙伴目录', items: [], total: 0, unmatchedCount: 0 };
          state.partnerOutputsByBook = new Map();
          return state.partnerOutputs;
        }
        state.partnerOutputs = r.data;
        const map = new Map();
        if (r.data.available && Array.isArray(r.data.items)) {
          r.data.items.forEach(item => {
            if (item && item.bookId && Array.isArray(item.outputs) && item.outputs.length) {
              map.set(item.bookId, item.outputs);
            }
          });
        }
        state.partnerOutputsByBook = map;
        return state.partnerOutputs;
      } catch (e) {
        state.partnerOutputs = { available: false, reason: String(e && e.message || e), items: [], total: 0, unmatchedCount: 0 };
        state.partnerOutputsByBook = new Map();
        return state.partnerOutputs;
      }
    }

    function openPartnerOutputsModal(bookId, bookTitle) {
      const outputs = getBookPartnerOutputs(bookId);
      if (!outputs.length) return;
      const listHtml = outputs.map((item, idx) => {
        const kindLabel = PARTNER_KIND_TEXT[item.kind] || item.kind || '阅读产出';
        const mtimeLabel = item.mtime ? new Date(item.mtime).toLocaleString('zh-CN') : '—';
        return `<div class="partner-output-item" data-partner-kind="${esc(item.kind || '')}">
          <div class="partner-output-head">
            <span class="partner-output-kind">${esc(kindLabel)}</span>
            <span class="partner-output-name">${esc(item.name || '')}</span>
          </div>
          <div class="partner-output-path">${esc(item.absolutePath || item.relativePath || '')}</div>
          <div class="partner-output-foot">
            <span>更新时间：${esc(mtimeLabel)}</span>
            <button type="button" class="btn-ghost btn-small" data-partner-show-path="${idx}">显示本地路径</button>
          </div>
        </div>`;
      }).join('');
      const bodyHtml = `
        <p class="partner-modal-note">以下为「阅读伙伴」只读产出入口，书架不内嵌渲染或编辑 Markdown；请按下方路径自行用本机 Markdown 工具双击打开。</p>
        <div class="partner-output-list">${listHtml}</div>`;
      infoModal(`阅读产出 · ${bookTitle || '未命名'}`, bodyHtml, '关闭');
      $$('[data-partner-show-path]', $('#modalBody')).forEach(btn => {
        btn.addEventListener('click', () => {
          const item = outputs[Number(btn.dataset.partnerShowPath)];
          if (item && item.absolutePath) toast('本地文件：' + item.absolutePath);
        });
      });
    }

    function openGatekeepModal() {
      const modal = $('#gatekeepModal');
      if (!modal) return;
      modal.hidden = false;
      $('#gatekeepNameInput')?.focus();
    }

    function closeGatekeepModal() {
      const modal = $('#gatekeepModal');
      if (modal) modal.hidden = true;
    }

    function renderGatekeepResult(data) {
      const box = $('#gatekeepResult');
      if (!box) return;
      const verdict = data && data.verdict ? data.verdict : 'free';
      const verdictText = GATEKEEP_VERDICT_TEXT[verdict] || GATEKEEP_VERDICT_TEXT.free;
      const matches = Array.isArray(data && data.matches) ? data.matches : [];
      const matchTotal = typeof data?.matchTotal === 'number' ? data.matchTotal : matches.length;
      const parsedTitle = data?.parsed?.title || '';
      const parsedAuthor = data?.parsed?.author || '';
      const parsedSummary = parsedTitle
        ? `解析结果：${esc(parsedTitle)}${parsedAuthor ? ' · ' + esc(parsedAuthor) : ''}`
        : '';

      const listHtml = matches.length
        ? `<div class="gatekeep-matches">${matches.map(item => {
            const hashLabel = HASH_TEXT[item.hashState] || String(item.hashState || '');
            const dotCls = HASH_DOT_CLASS[item.hashState] ?? '';
            const reasonLabel = GATEKEEP_REASON_TEXT[item.reason] || '';
            return `<button type="button" class="gatekeep-match-item" data-book-id="${esc(item.id)}">
              <div class="gatekeep-match-main">
                <span class="gatekeep-match-title">${esc(item.title || '(无书名)')}</span>
                <span class="gatekeep-match-author">${esc(item.author || '未知作者')}</span>
              </div>
              <div class="gatekeep-match-badges">
                <span class="gatekeep-hash-badge hash-${esc(item.hashState || 'unverified')}"><i class="dot ${dotCls}" aria-hidden="true"></i>${esc(hashLabel)}</span>
                ${reasonLabel ? `<span class="gatekeep-reason-badge">${esc(reasonLabel)}</span>` : ''}
                ${item.sizeEqual ? '<span class="gatekeep-size-badge">字节数相同</span>' : ''}
              </div>
            </button>`;
          }).join('')}</div>`
        : '';

      const hiddenCount = Math.max(0, matchTotal - matches.length);
      const overflowHtml = hiddenCount > 0
        ? `<div class="gatekeep-overflow">另有 ${hiddenCount} 条未列出</div>`
        : '';

      box.innerHTML = `<div class="gatekeep-verdict verdict-${esc(verdict)}" data-verdict="${esc(verdict)}">
        <div class="gatekeep-verdict-title">${esc(verdictText)}</div>
        ${parsedSummary ? `<div class="gatekeep-parsed">${parsedSummary}</div>` : ''}
      </div>${listHtml}${overflowHtml}`;

      $$('.gatekeep-match-item', box).forEach(btn => {
        btn.addEventListener('click', () => {
          const bookId = btn.dataset.bookId;
          if (!bookId) return;
          closeGatekeepModal();
          state.selectedId = bookId;
          showView('detail');
        });
      });
    }

    async function runGatekeepCheck(rawName, fileSize) {
      const box = $('#gatekeepResult');
      const trimmed = String(rawName || '').trim();
      if (!trimmed) {
        if (box) box.innerHTML = '<div class="gatekeep-error">请先输入文件名或选择一个文件</div>';
        return;
      }
      if (box) box.innerHTML = '<div class="muted">正在检查书架…</div>';
      const res = await api.gatekeep(trimmed, fileSize);
      if (!res.ok) {
        const errCode = res.error?.code || 'INTERNAL';
        const errText = ERROR_TEXT[errCode] || errCode;
        if (box) box.innerHTML = `<div class="gatekeep-error">[${esc(errCode)}] ${esc(errText)}</div>`;
        return;
      }
      renderGatekeepResult(res.data);
    }

    return { getBookPartnerOutputs, loadPartnerOutputs, openPartnerOutputsModal, openGatekeepModal, closeGatekeepModal, runGatekeepCheck };
  }

  window.BookShelfShelfDialogs = { create };
})();
