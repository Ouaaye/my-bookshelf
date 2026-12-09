'use strict';

// 阅读状态表（可增删改名改色）——契约 contract\vocabulary.md「statusId」。
// 硬规矩：删除某一档时，账本里正用着它的书必须显式迁到另一档或清空，
// 不许出现「书指着已经不存在的状态」这种孤儿。

const ledger = require('./ledger');
const { fail } = require('./errors');
const { uuid } = require('./lib/util');

const PALETTE = ['#4F46E5', '#EA580C', '#0F6E56', '#7C3AED', '#B45309', '#0369A1', '#BE123C', '#4D7C0F'];
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function bad(detail) { fail('BAD_REQUEST', detail); }

// 校验 + 清洗。id 是账本里存的值（一旦有书在用就当主键），name 是给人看的文案。
function normalize(input) {
  if (!Array.isArray(input)) bad({ reason: 'STATUSES_NOT_ARRAY' });
  if (!input.length) bad({ reason: 'STATUSES_EMPTY', hint: '至少保留一档，否则书架没法分栏' });
  const seen = new Set();
  return input.map((raw, i) => {
    if (!raw || typeof raw !== 'object') bad({ reason: 'STATUS_BAD_ITEM', index: i });
    const id = String(raw.id == null ? '' : raw.id).trim();
    const name = String(raw.name == null ? '' : raw.name).trim();
    if (!id) bad({ reason: 'STATUS_ID_EMPTY', index: i });
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) bad({ reason: 'STATUS_ID_INVALID', index: i, id, hint: '只许字母数字下划线短横，≤40 字符' });
    if (seen.has(id)) bad({ reason: 'STATUS_ID_DUPLICATE', id });
    seen.add(id);
    if (!name) bad({ reason: 'STATUS_NAME_EMPTY', index: i, id });
    if (name.length > 20) bad({ reason: 'STATUS_NAME_TOO_LONG', id, max: 20 });
    const color = COLOR_RE.test(String(raw.color || '')) ? String(raw.color) : PALETTE[i % PALETTE.length];
    return { id, name, color };
  });
}

// 每档被多少本书用着（前端删除前要拿这个数字问人）
function usage(cfg) {
  const out = {};
  for (const b of ledger.list(cfg)) {
    if (b.tombstone || !b.statusId) continue;
    out[b.statusId] = (out[b.statusId] || 0) + 1;
  }
  return out;
}

// 删除档位：在用的书必须给出迁移目标（null = 清空成「无状态」）。
// 先全量校验再动，避免迁一半失败留下半拉子。
function planMigration(cfg, newList, mapping) {
  const books = ledger.list(cfg).filter(b => !b.tombstone);
  const newIds = new Set(newList.map(s => s.id));
  const used = {};
  for (const b of books) {
    if (!b.statusId) continue;
    used[b.statusId] = (used[b.statusId] || 0) + 1;
  }
  const orphans = Object.keys(used).filter(id => !newIds.has(id));
  const map = mapping && typeof mapping === 'object' ? mapping : {};

  const missing = orphans.filter(id => !Object.prototype.hasOwnProperty.call(map, id));
  if (missing.length) {
    bad({
      reason: 'STATUS_IN_USE',
      hint: '这些状态还有书在用，删掉前必须先指定迁移目标（null 表示清空状态）',
      statuses: missing.map(id => ({ id, count: used[id] }))
    });
  }

  const invalid = [];
  for (const id of orphans) {
    const target = map[id];
    if (target !== null && (typeof target !== 'string' || !newIds.has(target))) {
      invalid.push({ id, target, hint: '迁移目标必须是现存的状态 id，或 null' });
    }
  }
  if (invalid.length) bad({ reason: 'STATUS_MIGRATION_TARGET_INVALID', items: invalid });

  // 迁移计划：bookId -> 新 statusId
  const moves = new Map();
  for (const b of books) {
    if (!b.statusId || newIds.has(b.statusId)) continue;
    moves.set(b.id, map[b.statusId]);
  }
  return { moves, orphans, used };
}

// 执行迁移并返回结果。cfg.statuses 由调用方在成功后写入并落盘。
function applyMigration(cfg, moves) {
  let migrated = 0;
  for (const [id, target] of moves) {
    const cur = ledger.get(cfg, id);
    if (cur.tombstone) continue;
    ledger.upsert(cfg, { id, statusId: target }, cur._rev);
    migrated++;
  }
  return { migrated };
}

// 新增档位时自动生成 id（前端也可以自己给，但撞了会被 normalize 拦下）
function newId(existing) {
  const ids = new Set((existing || []).map(s => s.id));
  let id;
  do { id = 's-' + uuid().slice(0, 8); } while (ids.has(id));
  return id;
}

module.exports = { normalize, usage, planMigration, applyMigration, newId, PALETTE };
