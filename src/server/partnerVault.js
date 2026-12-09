'use strict';

const fs = require('fs');
const path = require('path');
const { normalize, fullHalf } = require('./duplicate');

const OUTPUT_SUBDIRS = [
  { dir: '03-Book-Summary', kind: 'summary' },
  { dir: '04-History', kind: 'history' },
  { dir: '06-State', kind: 'state' },
  { dir: '07-Highlights', kind: 'highlight' }
];

const KIND_ORDER = {
  summary: 0,
  history: 1,
  state: 2,
  highlight: 3
};

function extractBookKey(filename) {
  if (typeof filename !== 'string') return null;
  if (!filename.toLowerCase().endsWith('.md')) return null;
  const sepIndex = filename.indexOf('_');
  if (sepIndex <= 0) return null;
  const key = filename.slice(0, sepIndex).trim();
  return key || null;
}

function scanOutputs(root) {
  const scannedAt = new Date().toISOString();
  const boundDirectory = typeof root === 'string' ? root : '';
  if (!boundDirectory.trim()) {
    return { available: false, reason: '未配置阅读伙伴产出目录', boundDirectory, scannedAt, entries: [] };
  }
  let absRoot;
  try {
    absRoot = path.resolve(boundDirectory);
    const rootStat = fs.statSync(absRoot);
    if (!rootStat.isDirectory()) {
      return { available: false, reason: 'readingPartnerDir 不是目录', boundDirectory: absRoot, scannedAt, entries: [] };
    }
    fs.readdirSync(absRoot);
  } catch (err) {
    return { available: false, reason: err.message, boundDirectory: absRoot || boundDirectory, scannedAt, entries: [] };
  }

  const entries = [];
  let foundSubdirs = 0;
  for (const sub of OUTPUT_SUBDIRS) {
    const subPath = path.join(absRoot, sub.dir);
    let subStat;
    try {
      subStat = fs.statSync(subPath);
    } catch (_) {
      continue;
    }
    if (!subStat.isDirectory()) continue;
    foundSubdirs += 1;
    let names;
    try {
      names = fs.readdirSync(subPath);
    } catch (err) {
      return { available: false, reason: `${sub.dir} 无法读取: ${err.message}`, boundDirectory: absRoot, scannedAt, entries: [] };
    }
    for (const name of names) {
      const bookKey = extractBookKey(name);
      if (!bookKey) continue;
      const absFile = path.join(subPath, name);
      let fileStat;
      try {
        fileStat = fs.statSync(absFile);
      } catch (_) {
        continue;
      }
      if (!fileStat.isFile()) continue;
      entries.push({
        bookKey,
        kind: sub.kind,
        name,
        relativePath: `${sub.dir}/${name}`,
        absolutePath: absFile,
        mtime: fileStat.mtime.toISOString(),
        size: fileStat.size
      });
    }
  }

  if (foundSubdirs === 0) {
    return {
      available: false,
      reason: '目录中未找到阅读伙伴产出子目录（03-Book-Summary / 04-History / 06-State / 07-Highlights）',
      boundDirectory: absRoot,
      scannedAt,
      entries: []
    };
  }

  return { available: true, reason: '', boundDirectory: absRoot, scannedAt, entries };
}

function matchTier(bookKey, bookTitle) {
  const rawKey = String(bookKey || '');
  const rawTitle = String(bookTitle || '');
  if (!rawKey || !rawTitle) return null;
  if (rawKey === rawTitle) return 'exact';
  const normKey = normalize(fullHalf(rawKey));
  const normTitle = normalize(fullHalf(rawTitle));
  if (!normKey || !normTitle) return null;
  if (normKey === normTitle) return 'normalized';
  if (normKey.length >= 2 && normTitle.includes(normKey)) return 'substring';
  return null;
}

function matchOutputs(entries, books) {
  const visibleBooks = Array.isArray(books) ? books : [];
  const prepared = visibleBooks.map(book => ({
    book,
    rawTitle: String(book.title || ''),
    normTitle: normalize(fullHalf(book.title || ''))
  }));

  const grouped = new Map();
  let total = 0;
  let unmatchedCount = 0;

  for (const entry of entries || []) {
    const rawKey = String(entry.bookKey || '');
    if (!rawKey) continue;
    const normKey = normalize(fullHalf(rawKey));
    const matchedBooks = [];

    for (const item of prepared) {
      if (!item.rawTitle) continue;
      let hit = false;
      if (rawKey === item.rawTitle) {
        hit = true;
      } else if (normKey && item.normTitle && normKey === item.normTitle) {
        hit = true;
      } else if (normKey.length >= 2 && item.normTitle && item.normTitle.includes(normKey)) {
        hit = true;
      }
      if (hit) matchedBooks.push(item.book);
    }

    if (!matchedBooks.length) {
      unmatchedCount += 1;
      continue;
    }

    const outputItem = {
      kind: entry.kind,
      name: entry.name,
      relativePath: entry.relativePath,
      absolutePath: entry.absolutePath,
      mtime: entry.mtime,
      size: entry.size
    };
    for (const book of matchedBooks) {
      let bucket = grouped.get(book.id);
      if (!bucket) {
        bucket = { bookId: book.id, title: book.title || '', outputs: [] };
        grouped.set(book.id, bucket);
      }
      bucket.outputs.push(outputItem);
      total += 1;
    }
  }

  const items = Array.from(grouped.values()).map(item => {
    item.outputs.sort((left, right) => {
      const leftOrder = KIND_ORDER[left.kind] ?? 99;
      const rightOrder = KIND_ORDER[right.kind] ?? 99;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return String(left.name).localeCompare(String(right.name));
    });
    return item;
  });
  items.sort((left, right) => String(left.title).localeCompare(String(right.title)) || String(left.bookId).localeCompare(String(right.bookId)));

  return { total, items, unmatchedCount };
}

function listOutputs(root, books) {
  const scan = scanOutputs(root);
  if (!scan.available) {
    return {
      available: false,
      reason: scan.reason,
      boundDirectory: scan.boundDirectory,
      scannedAt: scan.scannedAt,
      total: 0,
      items: [],
      unmatchedCount: 0
    };
  }
  const matched = matchOutputs(scan.entries, books);
  return {
    available: true,
    reason: '',
    boundDirectory: scan.boundDirectory,
    scannedAt: scan.scannedAt,
    total: matched.total,
    items: matched.items,
    unmatchedCount: matched.unmatchedCount
  };
}

module.exports = {
  OUTPUT_SUBDIRS,
  extractBookKey,
  scanOutputs,
  matchTier,
  matchOutputs,
  listOutputs
};
