'use strict';

// contract\errors.md 的固定错误码表。前端按 code 出文案，不匹配 message。
const CODES = {
  REV_CONFLICT: { http: 409, message: 'ledger revision conflict' },
  TARGET_MISSING: { http: 404, message: 'target file missing' },
  HASH_CHANGED: { http: 409, message: 'file hash changed since preview' },
  OUT_OF_ROOT: { http: 400, message: 'path outside book root' },
  NOT_LOCAL: { http: 409, message: 'only online placeholder, no local bytes' },
  READER_UNAVAILABLE: { http: 503, message: 'reader data not ready' },
  QUOTA_EXCEEDED: { http: 409, message: 'recycle bin quota exceeded' },
  READ_ONLY_MODE: { http: 403, message: 'running in read-only mode' },
  BAD_REQUEST: { http: 400, message: 'bad request' },
  UNAUTHORIZED: { http: 401, message: 'token missing or invalid' },
  FORBIDDEN_ORIGIN: { http: 403, message: 'origin not allowed' },
  NOT_FOUND: { http: 404, message: 'route not found' },
  MODEL_UNAVAILABLE: { http: 503, message: 'local model unavailable' },
  INTERRUPTED: { http: 500, message: 'job interrupted by restart' },
  INTERNAL: { http: 500, message: 'internal error' }
};

class AppError extends Error {
  constructor(code, detail, message) {
    super(message || CODES[code]?.message || code);
    this.code = code;
    this.http = CODES[code]?.http || 500;
    this.detail = detail || {};
  }
  toEnvelope() {
    return { ok: false, error: { code: this.code, message: this.message, detail: this.detail } };
  }
}

function fail(code, detail, message) { throw new AppError(code, detail, message); }
function ok(data) { return { ok: true, data }; }
function isAppError(e) { return e instanceof AppError; }
function wrap(e) {
  if (isAppError(e)) return e;
  // 业务模块抛的普通 Error 若自带合法 code（如路径校验），按该 code 映射，别降级成 INTERNAL
  if (e && typeof e.code === 'string' && Object.prototype.hasOwnProperty.call(CODES, e.code)) {
    return new AppError(e.code, { name: e.name, hint: String(e.message || e).slice(0, 200) });
  }
  return new AppError('INTERNAL', { name: e?.name, hint: String(e?.message || e).slice(0, 200) });
}

module.exports = { CODES, AppError, fail, ok, isAppError, wrap };
