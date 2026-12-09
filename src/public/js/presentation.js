(function () {
  'use strict';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const ERROR_TEXT = {
    REV_CONFLICT: '这本书刚被改过，请重载后再改',
    TARGET_MISSING: '目标文件已不在原位置',
    HASH_CHANGED: '文件在执行前发生了变化，操作已取消',
    OUT_OF_ROOT: '路径超出书库范围，操作已拒绝',
    NOT_LOCAL: '这本书只有在线占位，本地没有文件',
    READER_UNAVAILABLE: '阅读器数据未就绪，书架功能照常用',
    QUOTA_EXCEEDED: '文件太大无法移入回收站，操作已取消，未做任何删除',
    READ_ONLY_MODE: '当前是只读设备，不能修改',
    BAD_REQUEST: '参数不对', UNAUTHORIZED: '登录失效，请刷新', INTERNAL: '出了点问题'
  };
  const HASH_TEXT = { verified: '内容已校验', stale: '内容已变化待校验', unverified: '内容未校验', not_local: '仅在线未下载' };
  const HASH_SHORT_TEXT = { verified: '已校验', stale: '待重算', unverified: '未校验', not_local: '仅在线未下载' };
  const HASH_DOT_CLASS = { verified: 'v', stale: 's', unverified: '', not_local: 'n' };
  const LINK_TEXT = { confirmed: '已关联', suggested: '建议关联（未确认）', ambiguous: '多个候选待选', conflict: '关联冲突待裁决', unmatched: '未关联' };
  const CATEGORY_SOURCE_TEXT = { folder: '来自文件夹', manual: '手动修改', ai: 'AI 建议' };
  const STATUS_TONE_IDS = new Set(['want', 'reading', 'read', 'reread']);

  // 每个分类的来源标记（contract\vocabulary.md categoryProvenance）：folder/manual 的文案固定；
  // 老账本可能没有来源记录，如实说「来源未记录」，不硬猜成手动。
  function categoryProvenanceHtml(b) {
    const ids = b.categoryIds || [];
    if (!ids.length) return '<span class="muted">未分类</span>';
    const prov = b.categoryProvenance || {};
    return ids.map(id => {
      const source = prov[id] && prov[id].source;
      const label = CATEGORY_SOURCE_TEXT[source] || '来源未记录';
      return `<span class="tag-mini cat-prov" data-cat="${esc(id)}">${esc(id)} · ${label}</span>`;
    }).join(' ');
  }

  function coverColorClass(title) {
    const text = String(title || '');
    let hash = 0;
    for (let index = 0; index < text.length; index++) {
      hash = ((hash * 31) + text.charCodeAt(index)) >>> 0;
    }
    return 'c' + ((hash % 8) + 1);
  }

  function statusToneClass(statusId) {
    if (!statusId) return 'none';
    return STATUS_TONE_IDS.has(statusId) ? statusId : 'custom';
  }

  // 标签三源（contract\vocabulary.md categoryProvenance）：manual 实心 / folder 虚线+文件徽标 / reader 斜纹。
  // 先归一成 [{label, source}] 再去重保序，卡片与列表共用同一份数据，避免两处各写一套。
  function sourceTagItems(book) {
    const items = [];
    const seen = new Set();
    const prov = book.categoryProvenance || {};
    const pushCategory = (label, source) => {
      if (!label || seen.has('cat:' + label)) return;
      seen.add('cat:' + label);
      items.push({ label, source: source === 'folder' || source === 'reader' ? source : 'manual' });
    };
    for (const categoryId of (book.categoryIds || [])) {
      const source = prov[categoryId] && prov[categoryId].source;
      pushCategory(categoryId, source);
    }
    for (const sug of (book.suggestedCategories || [])) {
      const categoryId = typeof sug === 'string' ? sug : (sug && sug.categoryId);
      const source = typeof sug === 'object' && sug ? sug.source : 'folder';
      if (source === 'reader') continue;
      if (source === 'folder') pushCategory(categoryId, 'folder');
    }
    for (const tag of (book.tags || [])) {
      if (!tag || seen.has('tag:' + tag) || seen.has('cat:' + tag)) continue;
      seen.add('tag:' + tag);
      items.push({ label: tag, source: 'manual' });
    }
    return items;
  }

  const TAG_SOURCE_BADGE = { folder: '文件', reader: '阅读器' };
  function tagPillHtml(item) {
    const cls = item.source === 'folder' ? 'tg folder' : item.source === 'reader' ? 'tg reader' : 'tg';
    const badge = TAG_SOURCE_BADGE[item.source];
    // 文本包一层 .tgl：列表列窄时靠它在标签内部出省略号，而不是把整个标签切掉
    return `<i class="${cls}" data-tag-source="${esc(item.source)}"><span class="tgl">${esc(item.label)}</span>${badge ? `<span class="src">${badge}</span>` : ''}</i>`;
  }

  // 卡片：换行铺开全部标签
  function renderSourceTags(book) {
    return sourceTagItems(book).map(tagPillHtml).join('');
  }

  // 列表：列宽有限，最多显示 max 个，其余折叠成 +N 并在悬停里列出——不静默裁掉信息
  function renderListTags(book, max = 2) {
    const items = sourceTagItems(book);
    if (!items.length) return '';
    const shown = items.slice(0, max).map(tagPillHtml).join('');
    if (items.length <= max) return shown;
    const rest = items.slice(max).map(t => t.label).join('、');
    return `${shown}<i class="tg tg-more" title="还有 ${items.length - max} 个：${esc(rest)}">+${items.length - max}</i>`;
  }

  function progressPercent(book) {
    if (typeof book.progress !== 'number' || Number.isNaN(book.progress)) return null;
    return Math.max(0, Math.min(100, Math.round(book.progress)));
  }

  // 只显示四种已支持格式，unknown / 空值不上徽章（契约：format 按扩展名判断）
  const FORMAT_LABEL = { epub: 'EPUB', pdf: 'PDF', mobi: 'MOBI', azw3: 'AZW3' };
  function formatLabel(format) {
    return FORMAT_LABEL[String(format || '').toLowerCase()] || '';
  }

  function normalizeSlashPath(rawPath) {
    return String(rawPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  }

  function isAbsoluteSlashPath(normPath) {
    return /^[a-zA-Z]:\//.test(normPath) || normPath.startsWith('/');
  }

  function resolveBookFolder(bookPath, bookDir) {
    const normPath = normalizeSlashPath(bookPath);
    const normRoot = normalizeSlashPath(bookDir);
    const lastSlash = normPath.lastIndexOf('/');
    const dirPath = lastSlash >= 0 ? normPath.slice(0, lastSlash) : '';

    if (normRoot) {
      const lowerPath = normPath.toLowerCase();
      const lowerRoot = normRoot.toLowerCase();
      if (lowerPath === lowerRoot || lowerPath.startsWith(lowerRoot + '/')) {
        const relFile = normPath.slice(normRoot.length).replace(/^\/+/, '');
        const relSlash = relFile.lastIndexOf('/');
        const relDir = relSlash >= 0 ? relFile.slice(0, relSlash) : '';
        const label = relDir || '根目录';
        return { key: label.toLowerCase(), label, fallback: false };
      }
      if (!isAbsoluteSlashPath(normPath)) {
        const relFile = normPath.replace(/^\.\/+/, '');
        const relSlash = relFile.lastIndexOf('/');
        const relDir = relSlash >= 0 ? relFile.slice(0, relSlash) : '';
        const label = relDir || '根目录';
        return { key: label.toLowerCase(), label, fallback: false };
      }
    }

    const segments = dirPath.split('/').filter(Boolean);
    const parentName = segments.length ? segments[segments.length - 1] : '根目录';
    return { key: parentName.toLowerCase(), label: parentName, fallback: true };
  }

  function buildFolderGroups(books, bookDir) {
    const groupMap = new Map();
    let usedFallback = !normalizeSlashPath(bookDir);
    for (const book of books) {
      const info = resolveBookFolder(book.path, bookDir);
      if (info.fallback) usedFallback = true;
      let group = groupMap.get(info.key);
      if (!group) {
        group = { key: info.key, label: info.label, books: [], statusCounts: {}, unmarkedCount: 0 };
        groupMap.set(info.key, group);
      }
      group.books.push(book);
      if (book.statusId) {
        group.statusCounts[book.statusId] = (group.statusCounts[book.statusId] || 0) + 1;
      } else {
        group.unmarkedCount += 1;
      }
    }
    const groups = Array.from(groupMap.values()).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
    return { groups, usedFallback };
  }

  window.BookShelfPresentation = {
    esc, ERROR_TEXT, HASH_TEXT, HASH_SHORT_TEXT, HASH_DOT_CLASS, LINK_TEXT, categoryProvenanceHtml,
    coverColorClass, statusToneClass, renderSourceTags, renderListTags, progressPercent, formatLabel, buildFolderGroups
  };
})();
