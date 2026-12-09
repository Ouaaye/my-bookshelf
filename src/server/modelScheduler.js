'use strict';

// 模型调度：进程级单消费者 FIFO，并发限制在 provider 入口（不在 UI）。
// 本地只剩 qwen3:8b / bge-m3，qwen3-fast 已砍。keep_alive:0 用完即卸。
// 模型不可用时返回明确降级，不许把失败当「没有重复」。

const http = require('http');

const OLLAMA = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
const MODELS = { embed: 'bge-m3', chat: 'qwen3:8b' };
// 批量期间把模型留驻（秒），批末统一 keep_alive:0 卸载；单本仍即用即卸。
const EMBED_BATCH_KEEP_ALIVE = 600;

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(OLLAMA + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 120000
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('ollama 响应非 JSON: ' + buf.slice(0, 80))); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('ollama 超时')); });
    req.on('error', reject);
    req.end(data);
  });
}

class Scheduler {
  constructor() {
    this.queue = [];
    this.running = false;
    this.cancelFlag = false;
  }

  enqueue(task) {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      this._drain();
    });
  }

  async _drain() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length) {
      const { task, resolve, reject } = this.queue.shift();
      if (this.cancelFlag) { reject(new Error('canceled')); continue; }
      try { resolve(await task()); }
      catch (e) { reject(e); }
    }
    this.running = false;
  }

  cancelAll() { this.cancelFlag = true; }
  reset() { this.cancelFlag = false; }

  // 任一模型调用后卸掉，释放显存
  async unload(model) {
    try {
      await post('/api/generate', { model, keep_alive: 0 });
    } catch (_) { /* 卸载失败不阻塞，但模型状态里会记 */ }
  }

  async _embedOnce(text, keepAlive) {
    let r;
    try {
      r = await post('/api/embed', { model: MODELS.embed, input: text, keep_alive: keepAlive });
    } catch (e) {
      const err = new Error('MODEL_UNAVAILABLE: ' + e.message);
      err.code = 'MODEL_UNAVAILABLE';
      throw err;
    }
    const vec = r.embeddings?.[0] || r.embedding;
    if (!Array.isArray(vec)) { const e = new Error('MODEL_UNAVAILABLE: 无 embedding'); e.code = 'MODEL_UNAVAILABLE'; throw e; }
    return vec;
  }

  _canceled() {
    const e = new Error('canceled');
    e.code = 'CANCELED';
    return e;
  }

  async embed(text) {
    return this.enqueue(async () => {
      try {
        return await this._embedOnce(text, 0);
      } finally {
        await this.unload(MODELS.embed);
      }
    });
  }

  // 批量：一个队列任务、一次加载、逐本 embed 期间模型留驻，批末（含异常/取消）统一卸载。
  // onItem(i) 在每本 embed 前调用，供调用方上报进度或抛错取消。
  async embedBatch(texts, opts = {}) {
    const list = Array.from(texts || []);
    if (!list.length) return [];
    return this.enqueue(async () => {
      const out = [];
      try {
        for (let i = 0; i < list.length; i++) {
          if (this.cancelFlag) throw this._canceled();
          if (opts.onItem) opts.onItem(i);
          out.push(await this._embedOnce(list[i], EMBED_BATCH_KEEP_ALIVE));
        }
        return out;
      } finally {
        await this.unload(MODELS.embed);
      }
    });
  }

  status() {
    return { queueLength: this.queue.length, running: this.running, models: MODELS };
  }
}

const scheduler = new Scheduler();
module.exports = { Scheduler, scheduler, MODELS, OLLAMA };
