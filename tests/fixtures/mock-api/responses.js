/*
 * mock-api 固定响应 — window.__MOCK_API__
 * 供 src/public/js/api.js 的 mock adapter 用，对应 contract\api.md 的路由。
 * 浏览器直接打开 src/public/index.html 时 <script src="...mock-api/responses.js"> 注入，
 * 不需要后端在跑。字段全部按 contract\schemas\ 填，错误码按 contract\errors.md。
 */
window.__MOCK_API__ = {
  health: {
    ok: true,
    data: { status: 'ok', version: '0.1.0', role: 'primary', readerDataDirectory: 'tests\\fixtures\\reader', port: 8752 }
  },
  settings: {
    ok: true,
    data: {
      BOOK_DIR: 'tests\\fixtures\\book',
      readerDataDirectory: 'tests\\fixtures\\reader',
      readerBaseUrl: 'http://127.0.0.1:5500/',
      port: 8752,
      role: 'primary',
      deviceId: 'mock-device-001',
      cacheLimit: 209715200,
      cacheUsed: 1048576,
      models: { 'qwen3:8b': 'available', 'bge-m3': 'available', loaded: null },
      statuses: [
        { id: 'want', name: '想读', color: '#4F46E5' },
        { id: 'reading', name: '在读', color: '#EA580C' },
        { id: 'read', name: '读过', color: '#0F6E56' },
        { id: 'reread', name: '值得重读', color: '#7C3AED' }
      ],
      statusUsage: { want: 1, reading: 0, read: 1, reread: 0 },
      snapshot: { loaded: true, lastSyncAt: '2026-11-29T02:55:00Z' }
    }
  },
  books: {
    ok: true,
    data: {
      items: [
        {
          id: 'bk-0001', path: '01-文学\\星河挽歌 - 林晚舟.epub', size: 260, mtime: '2026-11-29T02:56:00Z', ino: '1001',
          contentHash: '9b65830dcb6b56b3e3c125d3074964c214a1de373ffdc5e944723edffb3c17e5',
          hashState: 'verified', bytesLocal: true, format: 'epub', title: '星河挽歌', author: '林晚舟', titleSource: 'filename',
          statusId: 'read', categoryIds: ['文学'], categoryProvenance: { '文学': { source: 'folder', at: '2026-11-29T02:56:00Z' } },
          tags: ['拉美文学'], readerBookId: 'rb-001', linkState: 'confirmed', linkEvidence: { kind: 'mirror-hash', detail: 'database/files/rb-001.epub', at: '2026-11-29T02:56:00Z' },
          openWith: 'reader', progress: 100, _rev: 1, schemaVersion: 1, createdAt: '2026-11-29T02:56:00Z', updatedAt: '2026-11-29T02:56:00Z'
        },
        {
          id: 'bk-0002', path: '03-占位\\占位书 - 云端只有.epub', size: 0, mtime: '2026-11-29T02:56:00Z', ino: '1006',
          contentHash: null, hashState: 'not_local', bytesLocal: false, format: 'epub', title: '占位书', author: '云端只有', titleSource: 'filename',
          statusId: 'want', categoryIds: [], categoryProvenance: {}, tags: [], readerBookId: null, linkState: 'unmatched', linkEvidence: { kind: 'none', detail: '', at: '2026-11-29T02:56:00Z' },
          openWith: 'weread-web', progress: 0, _rev: 1, schemaVersion: 1, createdAt: '2026-11-29T02:56:00Z', updatedAt: '2026-11-29T02:56:00Z'
        }
      ],
      total: 2, page: 1, pageSize: 50,
      facets: { statusId: { read: 1, want: 1 }, hashState: { verified: 1, not_local: 1 }, ledgerLoaded: true }
    }
  },
  book: {
    ok: true,
    data: {
      id: 'bk-0001', path: '01-文学\\星河挽歌 - 林晚舟.epub', size: 260, mtime: '2026-11-29T02:56:00Z', ino: '1001',
      contentHash: '9b65830dcb6b56b3e3c125d3074964c214a1de373ffdc5e944723edffb3c17e5',
      hashState: 'verified', bytesLocal: true, format: 'epub', title: '星河挽歌', author: '林晚舟', titleSource: 'filename',
      statusId: 'read', categoryIds: ['文学'], categoryProvenance: { '文学': { source: 'folder', at: '2026-11-29T02:56:00Z' } },
      tags: ['拉美文学'], readerBookId: 'rb-001', linkState: 'confirmed', openWith: 'reader',
      progress: 100, _rev: 1, schemaVersion: 1, createdAt: '2026-11-29T02:56:00Z', updatedAt: '2026-11-29T02:56:00Z'
    }
  },
  open: {
    ok: true,
    data: {
      deepLink: '?book=rb-001&ch=7&note=n-001-2',
      url: 'http://127.0.0.1:5500/?book=rb-001&ch=7&note=n-001-2',
      readerBaseUrl: 'http://127.0.0.1:5500/',
      linkState: 'confirmed'
    }
  },
  scan: {
    ok: true,
    data: { lastScanAt: '2026-11-29T02:56:00Z', counts: { verified: 5, stale: 0, unverified: 0, not_local: 1 }, files: 6, jobId: 'job_mock_001', running: false }
  },
  job: {
    ok: true,
    data: {
      jobId: 'job_mock_001', type: 'local-hash', status: 'done',
      progress: { done: 5, total: 5, percent: 100, current: '' },
      result: { updated: 5 }, error: null,
      createdAt: '2026-11-29T02:56:00Z', updatedAt: '2026-11-29T02:56:10Z'
    }
  },
  duplicates: {
    ok: true,
    data: [
      {
        groupId: 'dup-001', kind: 'identical', confidence: 1,
        items: [
          { id: 'bk-0001', path: '01-文学\\星河挽歌 - 林晚舟.epub', title: '星河挽歌', author: '林晚舟' },
          { id: 'bk-0003', path: '01-文学\\星河挽歌 - 林晚舟 (z-lib.org).epub', title: '星河挽歌', author: '林晚舟' }
        ],
        evidence: 'sha256 完全相同'
      }
    ]
  },
  readerStatus: {
    ok: true,
    data: { available: true, reason: '', bookCount: 3, invalidCount: 0, boundDirectory: 'tests\\fixtures\\reader' }
  },
  readerBooks: {
    ok: true,
    data: [
      { bookId: 'rb-001', title: '星河挽歌', author: '林晚舟', readingStatus: '阅读完', progress: { chapter: 20, position: 12345, percent: 100 }, mirror: { path: 'database/files/rb-001.epub', sha256: '9b65830dcb6b56b3e3c125d3074964c214a1de373ffdc5e944723edffb3c17e5', available: true }, noteCount: 2, integrity: { mirrorMissing: false, indexMissing: false, parseError: false, display: '完整' } },
      { bookId: 'rb-003', title: '灯下尺规', author: '沈知白', readingStatus: '想阅读', progress: { chapter: 1, position: 100, percent: 3 }, mirror: { path: null, sha256: null, available: false }, noteCount: 1, integrity: { mirrorMissing: true, indexMissing: true, parseError: false, display: '数据未备份' } }
    ]
  },
  readerProgress: {
    ok: true,
    data: { bookId: 'rb-001', chapter: 20, position: 12345, percent: 100 }
  },
  readerNotes: {
    ok: true,
    data: [
      { noteId: 'n-001-1', chapter: 3, content: '多年以后，面对星图……', kind: 'highlight', isDeleted: false, createdAt: '2026-11-20T10:00:00Z' },
      { noteId: 'n-001-2', chapter: 7, content: '石板的预言', kind: 'note', isDeleted: false, createdAt: '2026-11-21T11:00:00Z' }
    ]
  },
  // 信封与真实后端一致：preview 返回 { items, operationId, ticketId }，不是裸数组
  deletePreview: {
    ok: true,
    data: {
      items: [
        { id: 'bk-0003', path: '01-文学\\星河挽歌 - 林晚舟 (z-lib.org).epub', size: 260, bytesLocal: true, hashState: 'verified', ok: true, mergePlan: { keeperId: 'bk-0001', victimId: 'bk-0003', fields: ['statusId', 'categoryIds', 'tags', 'readerBookId'] } }
      ],
      operationId: 'op_mock_preview_001',
      ticketId: 'tk_mock_001',
      reason: '重复候选确认删除',
      previewedAt: '2026-11-29T02:56:20Z'
    }
  },
  deleteExecute: {
    ok: true,
    data: { items: [{ id: 'bk-0003', result: 'ok', stage: 'done', recycled: true }], replayed: false }
  },
  operationHistory: {
    ok: true,
    data: [
      { operationId: 'op_mock_001', at: '2026-11-29T02:56:30Z', kind: 'delete', stage: 'done', result: 'ok', targets: [{ id: 'bk-0003', pathBefore: '01-文学\\星河挽歌 - 林晚舟 (z-lib.org).epub', pathAfter: '' }], confirmation: '死鬼勾选', detail: '沙箱 mock' }
    ]
  },
  partnerOutputs: {
    ok: true,
    data: {
      available: true,
      reason: '',
      boundDirectory: 'tests/fixtures/partner',
      scannedAt: '2026-12-04T00:00:00Z',
      total: 0,
      items: [],
      unmatchedCount: 0
    }
  }
};
