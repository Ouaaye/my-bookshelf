'use strict';

// 异步 job：提交拿 jobId → 1s 轮询 → 完事取结果。落盘 + 检查点 + 重启恢复。
// 契约：contract\job-protocol.md

const fs = require('fs');
const path = require('path');
const { uuid, now, writeJSON } = require('./lib/util');
const { AppError } = require('./errors');

// 终态词表与 contract/job-protocol.md 的 status 枚举对齐
const TERMINAL_STATUSES = new Set(['done', 'failed', 'canceled']);

class JobManager {
  constructor(cfg, options) {
    this.cfg = cfg;
    this.dir = cfg.paths.JOBS_DIR;
    // 落盘实现可注入：白盒要确定性地制造 EPERM 失败，不能靠真实文件锁
    this.write = typeof options?.writeJSON === 'function' ? options.writeJSON : writeJSON;
    fs.mkdirSync(this.dir, { recursive: true });
    this.inFlight = new Map();
    // 写盘失败原因的内存镜像：job 对象不驻内存，GET /api/jobs/:id 只能靠这张表看到降级状态
    this.saveErrors = new Map();
    this.recover();
  }

  path(id) { return path.join(this.dir, id + '.json'); }

  // 重启恢复：running 的 job 有检查点就保留待续，否则标 failed + INTERRUPTED
  recover() {
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch (_) { continue; }
      if (j.status === 'running') {
        if (j.checkpoint) {
          j.status = 'queued';
          j.error = { code: 'INTERRUPTED', message: '服务重启，从检查点续跑' };
        } else {
          j.status = 'failed';
          j.error = { code: 'INTERRUPTED', message: '服务重启，无检查点，标记失败' };
        }
        j.updatedAt = now();
        // 恢复期一次写盘失败不应让服务起不来：留在内存态，后续 save 会再试
        try { this.write(this.path(j.jobId), j); } catch (_) {}
      }
    }
  }

  create(type, meta) {
    const job = {
      jobId: 'job_' + uuid().slice(0, 8),
      type,
      status: 'queued',
      progress: { done: 0, total: -1, percent: 0, current: '' },
      result: null,
      error: null,
      createdAt: now(),
      updatedAt: now(),
      meta: meta || {}
    };
    this.write(this.path(job.jobId), job);
    return job;
  }

  get(id) {
    const p = this.path(id);
    if (!fs.existsSync(p)) throw new AppError('NOT_FOUND', { jobId: id });
    const diskJob = JSON.parse(fs.readFileSync(p, 'utf8'));
    const failure = this.saveErrors.get(id);
    // 对外视图只带协议字段：path/cause 留在 ndjson 与内存里，免 token 路由不透本机目录
    return {
      ...diskJob,
      saveError: failure
        ? {
          code: failure.code,
          message: failure.message,
          at: failure.at,
          operation: failure.operation,
          attempts: failure.attempts
        }
        : null
    };
  }

  save(job) {
    job.updatedAt = now();
    // 先清旧失败原因再落盘：否则恢复成功的那次写会把上一轮 saveError 带进磁盘，
    // 之后若没有新的 save（如 run 的终态保存），GET /api/jobs/:id 会读到假失败态。
    delete job.saveError;
    try {
      this.write(this.path(job.jobId), job);
      this.saveErrors.delete(job.jobId);
      job.saveError = null;
      return true;
    } catch (e) {
      this.recordSaveFailure(job, e);
      return false;
    }
  }

  // 一次作业写盘失败不许带走整个后端进程：把失败原因留在作业对象上（GET /api/jobs/:id 可见），
  // 同时独立追加一行到审计记录。审计本身再失败只吞掉，不能反过来炸进程。
  recordSaveFailure(job, e) {
    const detail = (e && e.detail) || {};
    const reason = {
      code: (e && e.code) || 'INTERNAL',
      message: 'job 记录写盘失败：' + String((e && e.message) || e),
      at: now(),
      operation: detail.operation || 'writeJSON',
      cause: detail.cause || null,
      path: detail.path || null,
      attempts: detail.attempts || null
    };
    job.saveError = reason;
    this.saveErrors.set(job.jobId, reason);
    try {
      const auditFile = path.join(this.dir, 'job-save-errors.ndjson');
      fs.appendFileSync(auditFile, JSON.stringify({ jobId: job.jobId, type: job.type, ...reason }) + '\n', 'utf8');
    } catch (_) { /* 审计写不了也不能再抛 */ }
  }

  progress(job, done, total, current) {
    job.progress = {
      done, total,
      percent: total > 0 ? Math.round(done / total * 1000) / 10 : 0,
      current: current || ''
    };
    this.save(job);
  }

  checkpoint(job, data) {
    job.checkpoint = Object.assign({ at: now() }, data);
    this.save(job);
  }

  async run(job, fn) {
    job.status = 'running';
    this.save(job); // 单次失败已降级记录，不阻断执行
    this.inFlight.set(job.jobId, { canceled: false });
    try {
      const result = await fn(job, () => this.inFlight.get(job.jobId)?.canceled);
      job.status = 'done';
      job.result = result ?? null;
      delete job.checkpoint;
    } catch (e) {
      job.status = 'failed';
      job.error = { code: e.code || 'INTERNAL', message: e.message };
    } finally {
      job.updatedAt = now();
      if (!this.save(job)) {
        // 终态都没落盘：对调用方如实标失败，不假装成功
        job.status = 'failed';
        job.error = { code: 'INTERNAL', message: job.saveError?.message || 'job 记录写盘失败', detail: { stage: 'save' } };
      }
      // 终态清理：saveErrors 只反映在飞作业的写盘降级，作业结束后不驻留内存。
      // 作业对象上的 saveError 保持原样（run 的调用方仍能看到本次失败原因）。
      if (TERMINAL_STATUSES.has(job.status)) this.saveErrors.delete(job.jobId);
      this.inFlight.delete(job.jobId);
    }
    return job;
  }

  cancel(id) {
    const j = this.get(id);
    if (!this.inFlight.has(id)) return j; // 已结束
    this.inFlight.get(id).canceled = true;
    return j;
  }
}

module.exports = { JobManager };
