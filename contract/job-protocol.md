# 异步 job 协议

## 总览

耗时操作走 job：**提交拿 `jobId` → 轮询进度 → 完事取结果**。不用 SSE（本地单用户，SSE 断线状态机不值当），**固定 1s 轮询**（9.12 已拍板）。

## 提交

```
POST /api/<group>/<action>
Authorization: Bearer <token>
Content-Type: application/json

{ ...业务参数, "clientRequestId": "<uuid>" }

→ 200 { "ok": true, "data": { "jobId": "job_xxx", "status": "queued" } }
```

- `clientRequestId` 幂等：同一个 ID 重复提交返回同一个 `jobId`，不重跑。
- 提交即落盘一个 job 记录，之后才入队。进程级**单消费者 FIFO**，并发限制在 provider 入口，不在 UI。

## 轮询

```
GET /api/jobs/:id

→ 200 { "ok": true, "data": {
  "jobId": "job_xxx",
  "type": "local-hash" | "full-verify" | "duplicate-scan" | "status-import" | "snapshot-push",
  "status": "queued | running | done | failed | canceled",
  "progress": { "done": 42, "total": 300, "percent": 14, "current": "书名…" },
  "result": null | <完成后才有>,
  "error": null | { "code": "...", "message": "..." },
  "saveError": null | { "code": "...", "message": "...", "at": "...", "operation": "...", "attempts": 1 },
  "meta": { "mode": "metadata" },
  "createdAt": "...", "updatedAt": "..."
} }
```

- `meta` 是提交作业时带的轻量上下文，随作业视图原样返回；当前六个提交点由服务端固定填入，实测取值只有 `trigger` / `bookId` / `mode` / `scheduled`，不含路径与书单等隐私内容。此为现状描述，不构成对调用方的白名单约束。
- 前端固定 1s 轮询，`status` 进 `done` / `failed` / `canceled` 即停。
- `progress` 的 `done`/`total` 是整数，`percent` 保留一位小数；不确定总量时 `total: -1`、`percent: 0`，前端显示转圈而不是进度条。
- `saveError` 是 job 记录**写盘降级**的对外可见状态：① 只有某一笔状态变更写盘失败、盘面仍是旧态时才非 `null`，正常作业恒为 `null`；② 之后一旦恢复写盘成功立即回 `null`（不留假失败态）；③ 对外视图固定只含 `code` / `message` / `at` / `operation` / `attempts`，**不含 `path` / `cause`**（本机目录与底层错误码只留在服务器侧）；④ 只在内存，跨进程重启不保留——完整明细在服务器侧 `%APPDATA%\MyBookShelf\jobs\job-save-errors.ndjson`，不经 HTTP 暴露。

## job 类型与触发

| type | 触发 | 产物 | 注意 |
| --- | --- | --- | --- |
| `metadata-scan` | 启动 / 每 30 分钟 / 手动 | 文件快照：路径 / 大小 / mtime / ino / 格式 / 占位状态 | **禁 `open`**，禁嗅探；一次 PowerShell 批量取属性位 |
| `local-hash` | `metadata-scan` 完成后自动排队 | 对本地已有字节算 SHA-256 → `verified` | **hash 唯一入口**；占位跳过不 hydrate；算完再 `stat` 复验，size/mtime/ino 变了丢弃并标 `stale` |
| `full-verify` | 用户**显式**触发（单本 / 批量 / 查重候选） | 才下载占位文件、读正文样本 | 样本进 `cache\`；格式元数据读取也属此处可选动作 |
| `duplicate-scan` | 手动触发 | 三层候选清单 | 只出候选，不合并不删；bge 每本算一次存 `cache\`，两两余弦纯 CPU |
| `status-import` | 首次扫描完成后自动排队 | `suggestedStatus` / `suggestedCategories` | 预览确认才落库；未确认一律不写 |
| `snapshot-push` | 主机账本变更后防抖几秒 | 单向推快照到 OneDrive | 对账镜像，不是只追加；副机不跑 |

## 落盘与恢复

- job 记录写 `%APPDATA%\MyBookShelf\jobs\<jobId>.json`，每个状态变更原子写。
- 服务启动时扫描所有 `status: running` 的 job：能续的续（有检查点），不能续的标 `failed` + `error.code: INTERRUPTED`，**绝不静默当成成功**。
- 长时间 job（扫描 / 查重）每处理 N 本写一次检查点 `checkpoint: { lastId, processed }`，重启从检查点续。
- 取消：`POST /api/jobs/:id/cancel`，协作式取消——下一本处理前检查标志位，正在跑的模型调用要终止底层请求（provider 入口负责）。
- 取消的响应体与 `GET /api/jobs/:id` **同形状**（同一份作业视图）：`200 { "ok": true, "data": { "jobId", "type", "status", "progress", "result", "error", "saveError", "meta", "createdAt", "updatedAt" } }`。因此 `saveError` **也随 cancel 响应返回**，语义与轮询段一致（正常作业恒为 `null`，对外只含 `code` / `message` / `at` / `operation` / `attempts`）；它是「与 GET 同源」的加性字段，不是取消专用字段，取消本身不额外产生或改写它。对已结束的作业调 cancel 直接回当前视图不改状态；不存在的 `jobId` 与 GET 一样回 `NOT_FOUND`。

## 模型串行（查重 / 分类共用）

- 进程级单消费者 FIFO，**并发限制在 provider 入口**。
- 本地模型只剩 `qwen3:8b` / `bge-m3`（`qwen3-fast` 已砍），用完即卸 `keep_alive: 0`。
- 模型不可用返回明确降级状态（job `failed` + `READER_UNAVAILABLE` 不适用时用 `MODEL_UNAVAILABLE`），**不许把失败当「没有重复」**。

## cache 约束

- 派生数据（embedding / 扫描结果 / 正文样本）放 `cache\`，可重建、不进账本。
- 上限 **200MB**，超限提示用户清理，**不自动删**（9.12）。
- embedding 缓存键必须含**模型名 + 模型版本 + 归一化输入**；模型换了自动失效。
