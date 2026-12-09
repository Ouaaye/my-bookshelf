'use strict';

const { fail } = require('./errors');

// progressMin/progressMax 边界：缺省取默认值，其余必须是非空有限数字且在 0-100 内。
function parseProgressBound(raw, fallback, field) {
  if (raw === null) return fallback;
  const text = raw.trim();
  const value = Number(text);
  if (text === '' || !Number.isFinite(value) || value < 0 || value > 100) {
    fail('BAD_REQUEST', { field, value: raw, hint: field + ' 必须是 0-100 的有限数字' });
  }
  return value;
}

// hashState 四态（contract\vocabulary.md）：缺省不筛选；出现时逗号多值，空 token / 未知值一律 400。
const HASH_STATES = ['verified', 'stale', 'unverified', 'not_local'];
function parseHashStateFilter(raw) {
  if (raw === null) return null;
  const tokens = raw.split(',').map(t => t.trim());
  if (tokens.some(t => !HASH_STATES.includes(t))) {
    fail('BAD_REQUEST', {
      field: 'hashState',
      value: raw,
      allowed: HASH_STATES,
      hint: 'hashState 仅支持 ' + HASH_STATES.join(' / ') + '（逗号分隔多值）'
    });
  }
  return tokens;
}

// PATCH /api/books/:id 的写入字段按 contract\schemas\book.schema.json 校验；
// 非法值必须在写账本前拒绝，避免半合法 patch 落库。
const BOOK_TITLE_SOURCES = ['filename', 'metadata', 'manual'];
const BOOK_OPEN_WITH = ['reader', 'weread-web'];
function assertBookPatchFields(body) {
  for (const field of ['title', 'author', 'statusId']) {
    const value = body[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      fail('BAD_REQUEST', { field, value, hint: field + ' 必须是字符串或 null' });
    }
  }
  if (body.titleSource !== undefined && !BOOK_TITLE_SOURCES.includes(body.titleSource)) {
    fail('BAD_REQUEST', {
      field: 'titleSource',
      value: body.titleSource,
      hint: 'titleSource 只能是 ' + BOOK_TITLE_SOURCES.join(' / ')
    });
  }
  if (body.openWith !== undefined && !BOOK_OPEN_WITH.includes(body.openWith)) {
    fail('BAD_REQUEST', {
      field: 'openWith',
      value: body.openWith,
      hint: 'openWith 只能是 ' + BOOK_OPEN_WITH.join(' / ')
    });
  }
  for (const field of ['categoryIds', 'tags']) {
    const value = body[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      fail('BAD_REQUEST', { field, value, hint: field + ' 必须是字符串数组' });
    }
    if (new Set(value).size !== value.length) {
      fail('BAD_REQUEST', { field, value, hint: field + ' 元素必须唯一，不能重复' });
    }
  }
  if (body.isbn !== undefined && typeof body.isbn !== 'string') {
    fail('BAD_REQUEST', { field: 'isbn', value: body.isbn, hint: 'isbn 必须是字符串' });
  }
}

function parseGatekeepSize(rawSize) {
  let parsedSize = null;
  if (rawSize !== null) {
    if (!/^\d+$/.test(rawSize.trim())) {
      fail('BAD_REQUEST', {
        field: 'size',
        value: rawSize,
        hint: 'size 必须是非负整数（字节）'
      });
    }
    parsedSize = Number(rawSize.trim());
    if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
      fail('BAD_REQUEST', {
        field: 'size',
        value: rawSize,
        hint: 'size 必须是非负整数（字节）'
      });
    }
  }
  return parsedSize;
}

module.exports = { BOOK_OPEN_WITH, parseProgressBound, parseHashStateFilter, assertBookPatchFields, parseGatekeepSize };
