# HTTP 路由清单

**Base**：`http://127.0.0.1:8752/api/`　**同源**：Node 自托管静态 + API，不另起端口。
**鉴权**：除注明免 token 的，全部带 `Authorization: Bearer <token>`；危险写接口另校 `Origin`。
**响应**：统一 `{ok, data}` / `{ok, error:{code,message,detail}}`，见 `errors.md`。

## 0. 健康与设置

### `GET /api/health` 【免 token】
- 响应：`{ status: "ok", version, role: "primary"|"secondary", readerDataDirectory, port }`
- 响应头带 `X-BookShelf-Token`，前端从这读 token 缓存到内存。
- 用途：前端探活 + 拿 token；服务没起时给提示页。

### `GET /api/settings` 【免 token，只读】
- 响应：`{ BOOK_DIR, readerDataDirectory, readingPartnerDir, readerBaseUrl, port, role, deviceId, cacheLimit, cacheUsed, models: {qwen3:8b, bge-m3, loaded} }`
- 只返回配置，**不回传任何 key**（云端 key 第一版只留空配置位，不出现在响应里）。
- 副机也读自己的本地 config，快照状态附 `snapshot: { loaded, lastSyncAt }`。

### `PATCH /api/settings` 【token + 危险写校验】
- 入参：可改 **`BOOK_DIR`** / `readerDataDirectory` / **`readingPartnerDir`**（D47）/ `readerBaseUrl` / `role` / `cacheLimit` / `statuses` / `statusMigration` / **`scanExtensions`**。
- `scanExtensions`（D42 入库白名单）：数组，每项小写带点扩展名（`^\.[a-z0-9]{1,10}$`）、非空、去重；默认见 config schema（epub/pdf/mobi/azw3/fb2/md/txt/docx/rtf/html）。非法值 `BAD_REQUEST` 不落库；合法值落库后**下次扫描生效**，不即时重写账本。
- **两个路径都是用户在「首次绑定引导 / 设置」里自己选的**，默认值（`%USERPROFILE%\OneDrive\Book`、`%USERPROFILE%\OneDrive\my-reading-data`）只是开箱兜底，不是不可改。`--root` / `--reader-root` 仅供沙箱测试，优先级高于配置，不写回 config.json。
- `role: secondary` 时本路由返回 `READ_ONLY_MODE`。
- 改 **`BOOK_DIR`** 前先校验：路径存在且为目录、能枚举、不在系统盘根/用户目录根、与 `readerDataDirectory` 不重叠。失败**不覆盖原绑定**，返回 `BAD_REQUEST` + detail 说明。改完重置扫描状态（旧快照作废），前端引导下一步触发首次元数据扫描。
- 改 `readerDataDirectory` 前先校验（目录存在、有 `database/books`、能枚举解析），失败**不覆盖原绑定**，返回 `READER_UNAVAILABLE`。
- 改 `readingPartnerDir`（D47，「阅读伙伴」产出目录）前先校验：路径存在且为目录、能枚举、不是盘符根目录、且**不与 `BOOK_DIR` 或 `readerDataDirectory` 重叠**（落进书库会污染 D42 白名单语义，落进金库会顶撞「金库只读」红线）。失败**不覆盖原绑定**，返回 `BAD_REQUEST` + detail 说明。该目录**纯只读**：书架只 `readdir` + `stat` 文件名与 mtime/size，绝不读文件内容、绝不写回改名删除。
- 三个目录的当前值都要能从 `GET /api/settings` 读回，前端设置页回显用户选的路径。
- `readerBaseUrl` 默认 `http://127.0.0.1:5500/`；阅读器没启动不代它起服务。
- 变更接口带 `clientRequestId` 幂等。

## 1. `/api/books`

### `GET /api/books` 【免 token】
- 查询参数（一次返回一屏数据，**禁止前端 N+1**）：
  - `q`：书名 / 作者 / 标签模糊搜索
  - `statusId`：状态筛选（可逗号分隔多个）
  - `categoryIds`：分类筛选（逗号分隔，模糊匹配）
  - `tags`：标签筛选
  - `hashState`：内容状态筛选
  - `progressMin` / `progressMax`：阅读进度区间（0-100）
  - `sort`：`title` / `author` / `mtime` / `createdAt` / `progress`，前缀 `-` 倒序
  - `page`（默认 1）/ `pageSize`（默认 50，上限 200）
- 响应：`{ items: <Book[]>, total, page, pageSize, facets: { statusId:{...}, hashState:{...}, categories:{...}, tags:{...}, ledgerLoaded } }`
- **入库白名单软隐藏（D42）**：`format` 为 `unknown`（扩展名不在 `scanExtensions` 白名单）的存量账本条目默认不进 `items`/`total`/`facets` 计数；账本文件不删，白名单改回即恢复。新扫描不入库白名单外文件。
- **facets 两套口径（D43，12-04 调度预裁）**：
  - `facets.statusId` / `facets.hashState`：**随当前筛选集**（沿用既有语义，改一个字就算破坏契约测试）。
  - `facets.categories` / `facets.tags`：**全局口径**——按整份可见账本（已过 D42 软隐藏、不含 tombstone）统计，**不受** `q / statusId / categoryIds / tags / hashState / progressMin / progressMax` 任何筛选影响；键为账本里的分类名 / 标签名原样字符串，值为命中本数；一本书内同一名称重复只计一次（按书去重），一书多标签各计一次；本数为 0 的名称**不输出该键**。供侧栏分类与标签显示全局 total，禁止前端从当前页 `items` 自行推算。
  - 副机 `ledgerLoaded: false` 时两键照常按可见文件视图统计，`ledgerLoaded` 继续承担「未拿到主机账本」语义，不得显示成「没有分类」。
- 副机：路径 / UUID 合并文件视图与快照账本，标签区标「未拿到主机账本」时 `facets.ledgerLoaded: false`，**不得显示成「没有状态」**。

### `GET /api/books/gatekeep` 【免 token，只读判定】（D46，12-04 调度预裁）
- 用途：加书守门员——用户手上有个文件（浏览器拖文件或手打文件名），即时告诉他人要不要再加。**只查询，不写任何东西**。
- 入参（query）：
  - `name`：必填，文件名原文（含扩展名），trim 后 1~300 字符。浏览器拖文件只拿得到 `File.name` / `File.size`，**不接受路径**。
  - `size`：可选，非负整数（字节）。**只作提示，不参与判定**。
- 判定域：与 `GET /api/books` 同一份可见账本（已过 D42 `format=unknown` 软隐藏、不含 tombstone）。
- 判定链（顺序即优先级）：服务端 `parseFilename(name)`（D44 唯一解析入口，禁止前端复刻）→ ① 任一可见书的 `titleAuthorKey` 与解析结果完全相等 → `verdict: "exists"`；② 否则 title / author 小写双向子串命中 → `"suspected"`；③ 都没命中 → `"free"`。
- 响应：`{ verdict: "exists"|"suspected"|"free", parsed: { title, author }, matches: [{ id, title, author, hashState, size, sizeEqual, reason }], matchTotal, checkedAt }`
  - `matches` 排序＝精确键命中优先 → `sizeEqual` 优先 → title 字典序，**最多 8 条**；`matchTotal` 是真实命中总数，两者不等即代表被截断，前端不得把 8 条说成「就这些」。
  - `reason` 封闭词表：`same-key` / `title-like` / `author-like`。前端按词出中文，不匹配整段文案（同 `errors.md` 约束）。
  - `verdict: "free"` 时 `matches` 为 `[]`、`matchTotal` 为 `0`。
- **零副作用铁律**：不调 embedding、不建 job、不写账本、不 `stat`/`open` `name`（它只是字符串）、不碰真书库与阅读器金库。响应耗时只随账本规模增长。
- 错误：`name` 缺失 / 空白 / 超 300 字符 → `BAD_REQUEST`（`detail.field: "name"`）；`size` 非非负整数 → `BAD_REQUEST`（`detail.field: "size"`）。**不新增错误码**。
- 实现约束：路由必须注册在 `GET /api/books/:id` 的正则之前，否则 `gatekeep` 会被当成书 id 打回 `TARGET_MISSING`。副机可用（与 `GET /api/books` 同样先刷快照）。
- 与 `POST /api/duplicates/scan` 的分工：本路由是「单本即时轻判定」（纯字符串比对，同步返回）；那条是全库三层含向量的异步 job，出分组候选。两者互不替代。

### `GET /api/books/:id` 【免 token】
- 响应：单个 `Book`（合并账本字段 + hashState + linkState）。
- 书详情需要阅读器数据时另调 `/api/reader/:readerBookId/*`，失败返回 `READER_UNAVAILABLE`，书本身照常显示。

### `PATCH /api/books/:id` 【token】
- 可改：`statusId` / `categoryIds` / `tags` / `title` / `author` / `titleSource` / `openWith` / `rating` / `isbn`。
- 带 `_rev`，不匹配返回 `REV_CONFLICT`。带 `clientRequestId` 幂等。
- `titleSource: manual` 的 `title` / `author` **任何自动流程不许覆盖**（本路由是人改的，允许）。
- 副机返回 `READ_ONLY_MODE`。

### `POST /api/books/:id/link` 【token，主机账本写入】
- 入参：`{ readerBookId: string|null, _rev: integer, clientRequestId: string }`。字符串必须非空且存在于当前只读阅读器书目；null 表示明确解绑。本路由只改本地账本，不写阅读器金库。
- 成功返回更新后的 `Book`；沿用写路由的 token、Origin、幂等与 `_rev` 乐观锁。副机返回 `READ_ONLY_MODE`；过期版本返回 `REV_CONFLICT`；书不存在或已 tombstone 返回 `NOT_FOUND`。
- 关联：阅读器不可用返回 `READER_UNAVAILABLE`，不存在的 readerBookId 或非法字段返回 `BAD_REQUEST`。目标若已被其他非 tombstone 条目 confirmed 占用，返回 `BAD_REQUEST`，`detail.conflictWith` 为占用者书架 id；拒绝时双方账本均不改。需先明确解绑占用者，才能改认，禁止暗中抢占。
- 关联成功写 `readerBookId`、`linkState: confirmed`、`linkEvidence: {kind: user-confirmed, action: link, detail, at}`。解绑写 `readerBookId: null`、`linkState: unmatched`、`linkEvidence: {kind: user-confirmed, action: unlink, detail, at}`；解绑不依赖阅读器可用。
- 人工决定在重新扫描、hash 与单占对账后仍保留；明确解绑不得又自动连回同一候选。后续可再次通过本路由明确关联。未确认候选不能因单占对账升级 confirmed。
- 候选复用 `GET /api/reader/books`，页面显示阅读器 id、书名与作者供选择；本路由不新增读路由、不导入笔记、不更改书籍状态或分类。

### `POST /api/books/:id/open` 【token】
- 入参：`{ with: "reader" | "weread-web" }`
- `reader` 且 `bytesLocal: false` → `NOT_LOCAL`。
- `weread-web` 返回深链 `?book=<书ID>&ch=<章>&note=<笔记ID>`，前端跳转；未启动提示「阅读器未启动」，不代起服务。

### `POST /api/books/:id/verify` 【token + 危险写校验】
- 触发 `full-verify` job（③ 完整校验，才允许 hydrate 占位文件 / 读元数据）。
- 响应 `{jobId}`。副机返回 `READ_ONLY_MODE`。

## 2. `/api/scans`

### `POST /api/scans` 【token + 危险写校验】
- 入参：`{ mode: "metadata" | "local-hash" | "full" }`，`full` 显式触发才 hydrate。
- 响应 `{jobId}`。副机返回 `READ_ONLY_MODE`（副机不跑本地内容校验 job）。
- `metadata` 阶段禁 `open`；`local-hash` 是 hash 唯一入口。
- 文件名解析回填（D44）：`metadata` 阶段对 `titleSource: "filename"` 的存量条目，按当前解析规则重算 `title` / `author`，与账本现值不同才写，走既有 patch/`updated` 通道；`titleSource: "manual"` 与 `"metadata"` 的 `title` / `author` 一律不动。回填不新增字段、不新增路由、不影响 `hashState` 四态与查重键口径。

### `GET /api/scans/current` 【免 token】
- 响应：最近一次扫描快照 + 四态计数 `{verified, stale, unverified, not_local}` + 当前 jobId。

## 3. `/api/duplicates`

### `GET /api/duplicates` 【免 token】
- 响应：分组候选清单 `[{ groupId, items:[{id, path, title, author}], kind: "identical"|"same-work"|"related", confidence, evidence }]`
- `kind` 三类：字节完全相同 / 疑似同一作品 / 仅相关作品。
- 归一化后仅差数字 / 卷次 → 标 `same-series-different-volume`，**不是重复**；两个作者明显不同 → 降 `related`。
- **只出候选清单，不决定合并或删除**。

### `POST /api/duplicates/scan` 【token】
- 触发 `duplicate-scan` job，响应 `{jobId}`。bge 输入只有「标题 + 作者」。

## 4. `/api/reader`

### `GET /api/reader/status` 【免 token】
- 响应：`{ available, reason, bookCount, invalidCount, boundDirectory }`
- 校验失败：`available: false`，书架核心功能继续可用。

### `GET /api/reader/books` 【免 token】
- 响应：阅读器书目视图数组（只读 `database/books/*.json`，**不信 `shelf-index.json`**）。

### `GET /api/reader/:readerBookId/progress` 【免 token】
- 响应：章节进度 / 最后阅读位置，用于深链 `ch` 参数。

### `GET /api/reader/:readerBookId/notes` 【免 token】
- 响应：笔记 / 划线数组，**过滤 `isDeleted` 自己数，不信 `noteCount`**。
- 笔记**不进账本也不进缓存**，每次从冷数据现读。

### `POST /api/reader/validate` 【token】
- 重新校验绑定目录，响应 `{jobId}` 或直接结果。失败不覆盖原绑定。

> 阅读器目录全程只读：以上路由没有任何 POST/PATCH 写到该目录。

## 5. `/api/jobs`

### `GET /api/jobs/:id` 【免 token】
- 见 `job-protocol.md`，前端 1s 轮询。

### `POST /api/jobs/:id/cancel` 【token】
- 协作式取消，下一本处理前检查标志位；正在跑的模型调用要终止底层请求。

## 6. `/api/operations`（全部 danger）

### `POST /api/operations/delete/preview` 【token + Origin】
- 入参：`{ ids: ["<uuid>"], reason? }`，每批 ≤10，超量 `BAD_REQUEST`。
- 逐项返回预检结果：`{ id, path, size, bytesLocal, hashState, ok, rejectCode? }`
- 预检项：路径仍在 Book 根内、文件仍在、hash 未变、保留本可读且 hash 未变、元数据迁移方案、回收站配额。
- 失败项给 `QUOTA_EXCEEDED` / `OUT_OF_ROOT` / `TARGET_MISSING` / `HASH_CHANGED` / `NOT_LOCAL`，**不弹窗、不挂死**。

### `POST /api/operations/delete/execute` 【token + Origin + 确认票据】
- 入参：`{ ticketId, clientRequestId }`。
- 票据：短时有效，绑目标路径 + hash，重复提交同一操作 ID 不重放。
- 执行前复验（路径 / hash / 保留本 / 迁移方案），任一不过整批拒绝。
- 执行：只走 Windows Shell / VB `SendToRecycleBin`，**禁 `fs.rm`**，不用 `InvokeVerb('delete')`（中文 Windows verb 叫「删除」，写死英文必炸）。
- 逐本回报，每批 ≤10，部分失败继续执行完再汇总，票据只重放失败项，**不把部分成功包装成整体成功**。
- 先写审计日志（本地 ndjson）再改账本：victim 的 `statusId / categoryIds / tags / readerBookId` 合并进 keeper，留 tombstone + `mergedInto`。

### `GET /api/operations/history` 【免 token】
- 响应：审计日志数组（时间 / 操作 ID / 目标 / 结果 / 失败阶段），对应「操作历史」页。

## 7. `/api/partner`（D47，只读接入「阅读伙伴」产出）

### `GET /api/partner/outputs` 【免 token，只读】
- 用途：给书卡/列表行的「阅读产出 N 份 ›」入口供数。**整份返回**，前端按 `bookId` 建映射，禁止从当前页或当前筛选集自行推算（同 R054 口径）。
- 数据来源：`readingPartnerDir`（见 §0）下四个子目录 `03-Book-Summary` / `04-History` / `06-State` / `07-Highlights` 里的 `*.md`，**只 `readdir` + `stat`，绝不读文件内容**。其余顶层项（`00-README.md`、`01-Skill`、`02-Portrait`、`05-Index`）**不在扫描范围**——那是 skill 自己的定义与索引，计入会让份数虚高。
- 产出键切分：文件名按**第一个 `_`** 切，前段为书名键、后段为文档类型名；不含 `_` 的 md（如 `单书认知总结模板.md`、`划线笔记模板.md`）**一律不算产出**，模板因此天然被排除，不需要额外词表。
- 匹配规则（三档，按序短路，全在服务端做，前端不得复刻归一化）：① 产出键与账本 `title` 逐字符相等；② `normalize(fullHalf(键)) === normalize(fullHalf(title))`；③ **仅「键 ⊆ title」的单向包含**（归一化后键长 ≥2），**不做反向包含**（短书名会大面积误挂）。作者不参与匹配（产出文件名里没有作者）。判定域＝`currentBooks()` 可见集（已过 D42 软隐藏、不含 tombstone）。一个产出键命中多本（真库实测：同名 mobi+epub、系列名前缀、双语副标题三种形态都会多命中）时，**命中的每本书都挂同一份产出**。
- 响应：`{ available, reason, boundDirectory, scannedAt, total, items: [{ bookId, title, outputs: [{ kind, name, relativePath, absolutePath, mtime, size }] }], unmatchedCount }`
  - `kind` 封闭四值：`summary` / `history` / `state` / `highlight`，一一对应上面四个子目录；前端按词出中文，不匹配整段文案。
  - `total` = 挂到可见书上的产出份数之和；`unmatchedCount` = 切出了键但没匹配到任何可见书的产出份数（供设置页提示，**不得**记到某本书头上）。
  - **`available: false` 是「目录没绑 / 读不到」，不是「没有产出」**：此时 `items` 为 `[]`、`total` 为 0，前端不得渲染成「0 份产出」（同 §3.10 占位书不得显示成「不存在」的语义纪律）。书架其余功能照常。
  - `absolutePath` 由服务端用 `readingPartnerDir` + 相对路径拼好返回；前端沿用「把路径显示给人、由人自己双击打开」的既有做法（同 `POST /api/books/:id/open` 本地分支的 `localPath` + `launched: false`）。**本契约不提供打开产出文件的端点，不接受用户传入路径去起进程。**
- 零副作用：不建 job、不写账本、不进快照、不写产出目录；同步轻扫描直接返回。**不新增错误码**。

## 8. 写路由权限速查

| 路由 | token | Origin | readOnly 拒绝 | 确认票据 |
| --- | --- | --- | --- | --- |
| `PATCH /settings` | 是 | 是 | 是 | 否 |
| `PATCH /books/:id` | 是 | 否 | 是 | 否 |
| `POST /books/:id/link` | 是 | 否 | 是 | 否 |
| `POST /books/:id/open` | 是 | 否 | 是 | 否 |
| `POST /books/:id/verify` | 是 | 是 | 是 | 否 |
| `POST /scans` | 是 | 是 | 是 | 否 |
| `POST /duplicates/scan` | 是 | 否 | 是 | 否 |
| `POST /jobs/:id/cancel` | 是 | 否 | 是 | 否 |
| `POST /operations/*` | 是 | 是 | 是 | execute 要 |
| 所有 `GET` | 否 | 否 | 否 | 否 |
