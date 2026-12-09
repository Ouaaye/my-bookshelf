'use strict';

// ============================================================
// 阅读器金库 adapter —— 只读，绝不写回、绝不删、绝不重命名
// 契约：docs\阅读器数据契约.md、contract\schemas\reader.schema.json
// 源码白名单测试（tests/contract/readerVault-whitebox.mjs）扫本文件：
//   出现写 API（writeFile/unlink/rename/rm/...）就红。这是机制兜底，不是靠自觉。
// ============================================================

const fs = require('fs');
const path = require('path');
const { fail } = require('./errors');

const READ_APIS_OK = 'readFile,readdir,stat,access,createReadStream,existsSync';

function bookDir(root) { return path.join(root, 'database', 'books'); }
function filesDir(root) { return path.join(root, 'database', 'files'); }

// 绑定校验（四条）：路径存在且为目录 / 有 books 目录 / 能枚举解析 / 返回计数
function validate(root) {
  const result = { available: false, reason: '', bookCount: 0, invalidCount: 0, boundDirectory: root };
  try {
    const st = fs.statSync(root);
    if (!st.isDirectory()) { result.reason = 'readerDataDirectory 不是目录'; return result; }
    const bd = bookDir(root);
    if (!fs.existsSync(bd) || !fs.statSync(bd).isDirectory()) { result.reason = '缺少 database/books 目录'; return result; }
    const scan = enumerate(bd);
    result.bookCount = scan.books.length;
    result.invalidCount = scan.invalid.length;
    result.available = true;
  } catch (e) {
    result.reason = e.message;
  }
  return result;
}

// 枚举 books/*.json，自己数有效条目，不信 shelf-index.json
function enumerate(dir) {
  const books = [];
  const invalid = [];
  const names = fs.readdirSync(dir);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      const raw = fs.readFileSync(file, 'utf8');
      const obj = JSON.parse(raw);
      if (!obj || typeof obj.bookId !== 'string' || typeof obj.title !== 'string') {
        invalid.push({ file: name, reason: '缺 bookId/title' });
        continue;
      }
      books.push(obj);
    } catch (e) {
      invalid.push({ file: name, reason: e.message });
    }
  }
  return { books, invalid };
}

// 笔记数：过滤 isDeleted，自己数，不信 noteCount
function countNotes(book) {
  if (!Array.isArray(book.notes)) return 0;
  return book.notes.filter(n => n && n.isDeleted !== true).length;
}

function visibleNotes(book) {
  if (!Array.isArray(book.notes)) return [];
  return book.notes
    .filter(n => n && n.isDeleted !== true)
    .map(n => ({
      noteId: n.noteId,
      chapter: n.chapter,
      content: n.content,
      kind: n.kind === 'highlight' ? 'highlight' : 'note',
      createdAt: n.createdAt || null
    }));
}

function progressView(book) {
  const p = book.progress || {};
  return {
    chapter: Number.isInteger(p.chapter) ? p.chapter : 0,
    position: p.position ?? null,
    percent: typeof p.percent === 'number' ? p.percent : 0
  };
}

// 完整性：缺失 ≠ 不存在
function integrityView(root, book, indexBookIds) {
  const mf = mirrorPath(root, book.bookId);
  const mirrorMissing = !mf;
  const indexMissing = indexBookIds ? !indexBookIds.has(book.bookId) : false;
  const parseError = false; // 解析失败的条目不进 books 数组，计入 invalidCount
  let display = '完整';
  if (mirrorMissing || indexMissing) display = '数据未备份';
  if (parseError) display = '数据不完整';
  return { mirrorMissing, indexMissing, parseError, display };
}

function mirrorPath(root, bookId) {
  // 只做只读存在性检查：database/files/<bookId>.* 任一扩展名
  let names;
  try { names = fs.readdirSync(filesDir(root)); } catch (_) { return null; }
  const hit = names.find(n => n.startsWith(bookId + '.') || n === bookId);
  return hit ? path.join(filesDir(root), hit) : null;
}

// 只读列出书目视图。shelf-index.json 只用来标 indexMissing，绝不作为书目真相。
function listBooks(root) {
  const st = validate(root);
  if (!st.available) fail('READER_UNAVAILABLE', { reason: st.reason });
  const bd = bookDir(root);
  const scan = enumerate(bd);
  let indexIds = null;
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(root, 'database', 'shelf-index.json'), 'utf8'));
    if (Array.isArray(idx.books)) indexIds = new Set(idx.books.map(b => b.bookId).filter(Boolean));
  } catch (_) { /* 索引缺失或坏，只标完整性，不当真相 */ }

  return scan.books.map(b => ({
    bookId: b.bookId,
    title: b.title,
    author: b.author ?? null,
    readingStatus: b.readingStatus ?? null,
    progress: progressView(b),
    mirror: (() => {
      const mp = mirrorPath(root, b.bookId);
      return mp ? { path: mp, sha256: null, available: true } : { path: null, sha256: null, available: false };
    })(),
    notes: visibleNotes(b),
    noteCount: countNotes(b),
    integrity: integrityView(root, b, indexIds)
  }));
}

function getBook(root, readerBookId) {
  const all = listBooks(root);
  const hit = all.find(b => b.bookId === readerBookId);
  if (!hit) fail('TARGET_MISSING', { readerBookId });
  return hit;
}

function getProgress(root, readerBookId) {
  return getBook(root, readerBookId).progress;
}

function getNotes(root, readerBookId) {
  return getBook(root, readerBookId).notes;
}

// 状态导入建议源（R032）：只读 readingStatus，原样返回，不由本模块猜 statusId。
// 金库只读：这里只有 readFileSync，白名单测试会继续盯着。
function getReadingStatus(root, readerBookId) {
  return getBook(root, readerBookId).readingStatus;
}

// 五态匹配证据：只产生候选，confirm 权在死鬼
// keeperHash 来自本地内容校验 job（阶段②）的结果，本模块不自己算 hash
function matchCandidates(root, shelfb, readerBooks) {
  const out = [];
  for (const rb of readerBooks || []) {
    let state = 'unmatched';
    let evidence = { kind: 'none', detail: '', at: new Date().toISOString() };
    if (rb.mirror && rb.mirror.available && rb.mirror.sha256 && shelfb.contentHash && rb.mirror.sha256 === shelfb.contentHash) {
      state = 'confirmed';
      evidence = { kind: 'mirror-hash', detail: '镜像 hash 精确命中', at: evidence.at };
    } else if (rb.title === shelfb.title && rb.author && shelfb.author && rb.author === shelfb.author) {
      state = 'suggested';
      evidence = { kind: 'title-author', detail: '书名 + 作者候选', at: evidence.at };
    } else if (rb.title === shelfb.title) {
      state = 'suggested';
      evidence = { kind: 'title-only', detail: '仅书名候选，需人工', at: evidence.at };
    }
    out.push({ readerBookId: rb.bookId, linkState: state, linkEvidence: evidence });
  }
  return out;
}

module.exports = {
  validate, enumerate, listBooks, getBook, getProgress, getNotes,
  getReadingStatus,
  countNotes, visibleNotes, progressView, integrityView, mirrorPath,
  matchCandidates, READ_APIS_OK
};
