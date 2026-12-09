# My-BookShelf 接口契约（R002 骨架）

这是**地基**，后端 `server\` 和前端 `web\` 都按本目录实现。方案口径以 `docs\书架管理系统-方案讨论存档.html` 第九节（含 9.13）为准；本目录只把它翻译成可执行的接口定义，不改方案。

## 目录

| 文件 | 内容 |
| --- | --- |
| `api.md` | HTTP 路由清单：路径 / 方法 / 入参 / 响应 / 权限 / 错误码 |
| `errors.md` | 错误信封 + 固定错误码表 + 前端文案映射 |
| `job-protocol.md` | 异步 job 协议：提交 / 1s 轮询 / 落盘检查点 / 重启恢复 |
| `vocabulary.md` | 状态词表：`hashState` / `bytesLocal` / `linkState` / `titleSource` / 前端文案一一对应 |
| `schemas/book.schema.json` | 书对象（扫描视图 + 账本合并后的完整书目） |
| `schemas/ledger.schema.json` | 账本单书文件 + `_meta.json` |
| `schemas/config.schema.json` | `%APPDATA%\MyBookShelf\config.json` |
| `schemas/reader.schema.json` | 阅读器只读视图：书目 / 进度 / 笔记 / 匹配结果 |
| `schemas/operation.schema.json` | 删除预览票据 / 审计日志条目 |

## 铁律（契约层不可让渡）

1. **三个对象不混**：「扫描到的文件」「账本里的书」「阅读器里的书」是三个对象。UUID、路径、内容 hash、`readerBookId` 各有语义，**路径不是主键**。
2. **hash 只有一个入口**：本地内容校验 job（阶段②）。查重、打开路径只消费 hash 状态，不自己算。
3. **扫描禁 `open`**：阶段①只 `stat` / `lstat` + 目录枚举 + 一次 PowerShell 批量取 OneDrive 属性位；格式只按扩展名，禁魔术字节嗅探。
4. **只出建议不自动落库**：查重候选、状态导入建议、分类建议都只产出 `suggested*`，用户确认才写。
5. **金库只读**：阅读器数据目录绝不写回、绝不删；`readerBaseUrl` 只做展示跳转，不代它起服务。
6. **副机 `readOnly`**：所有写路由服务端返回 `READ_ONLY_MODE`，不靠前端灰按钮。
7. **同源固定端口**：`http://127.0.0.1:8752/`，Node 自托管静态 + `/api/`，端口被占判已有实例并退出，不换端口。

## 两处本轮拍板的默认值（死鬼可推翻）

- **`bytesLocal`**：布尔 `true` / `false`。`true` = 本地有完整字节（可算 hash、可本地打开）；`false` = 仅在线占位（`not_local`）。与 `hashState` 正交——`hashState` 说校验到哪一步，`bytesLocal` 说字节在不在本地。
- **`linkState`**：沿用第八节五态 `confirmed / suggested / ambiguous / conflict / unmatched`，与 `hashState` 同理正交。

## 本地鉴权方案（9.8 第 2 项，本轮定）

- 服务启动时生成一次性随机 token（32 字节 hex），写进 `%APPDATA%\MyBookShelf\runtime-token`（权限仅当前用户），打印到启动日志；**不进 git、不进账本**。
- 前端从同源 `/api/health` 的响应头 `X-BookShelf-Token` 读取并缓存到内存，之后所有请求带 `Authorization: Bearer <token>`。
- 必须带 token 的路由：`/api/settings`（PATCH）、`/api/books/:id`（PATCH）、`/api/scans`（POST）、`/api/duplicates`（POST）、`/api/jobs`（所有写）、`/api/operations`（所有）。只读 `GET` 与 `/api/health` 免 token。
- **危险写接口**（`/api/operations/*`、`/api/scans` 的 hydrate）：除 token 外还要校验 `Origin` 为 `http://127.0.0.1:8752`、角色非 `readOnly`、删除类还要确认票据。前端藏按钮不算授权。

## 根目录可覆盖（9.8 第 9 项）

`BOOK_DIR` 与 `readerDataDirectory` 走 `config.json`，启动时可被 CLI `--root` / `--reader-root` 覆盖，指向 `tests\fixtures\` 的沙箱目录。真库路径永不硬编码在业务代码里。

## 前端双 adapter（9.8 第 10 项）

`web/js/api.js` 导出两个 adapter：`http`（走上面路由）与 `mock`（读 `tests\fixtures\mock-api\` 的固定响应）。前端不需要后端在跑就能全量开发；两个 adapter 的函数签名与返回结构完全一致，切 adapter 只换初始化参数。
