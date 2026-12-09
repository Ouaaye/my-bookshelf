# 状态词表（前端文案一一对应）

词表是契约：后端只吐下面这些词，前端按词出固定文案。**「内容未校验」和「内容未变」必须是两个词**，不许合并显示。

## hashState（内容校验到哪一步，四态）

| 值 | 含义 | 前端文案 | 能做什么 |
| --- | --- | --- | --- |
| `verified` | 本地有字节，hash 已算且与账本一致 | 「内容已校验」 | 全部功能 |
| `stale` | 本地有字节，元数据变化导致旧 hash 失效，待重算 | 「内容已变化，待校验」 | 标注 / 看笔记；查重等重算 |
| `unverified` | 本地有字节，但还没算过 hash（job 未跑到） | 「内容未校验」 | 标注 / 看笔记；**不得显示成「内容未变」** |
| `not_local` | 仅在线占位、本地无字节 | 「仅在线，未下载」灰标 | 标注 / 看笔记进度 / web 打开（有镜像）；不能算 hash、正文查重、本地打开原文件 |

## bytesLocal（字节在不在本地，布尔）

| 值 | 前端文案 |
| --- | --- |
| `true` | 「本地完整」 |
| `false` | 「仅在线占位」 |

与 `hashState` **正交**：标签 / 状态 / 分类挂 UUID，与字节是否在本地无关。`not_local` 的书照常可打「想读」标签。UI 不得把 `not_local` 显示成「不存在」或「无状态」。

## linkState（阅读器关联，五态，第八节）

| 值 | 触发 | 前端文案 | 是否落库 |
| --- | --- | --- | --- |
| `confirmed` | 用户确认，或原书镜像 hash 精确命中 | 「已关联」 | 稳定关联落库 |
| `suggested` | 书名 / 作者 / 元数据给出高可信候选 | 「建议关联（未确认）」 | **不自动落库** |
| `ambiguous` | 多个阅读器记录或多个书库文件都可能匹配 | 「多个候选，待选」 | 否，人工选择 |
| `conflict` | 一条记录已关联多个对象 | 「关联冲突，待裁决」 | 停止自动写入 |
| `unmatched` | 没有可靠候选 | 「未关联」 | 两边记录都保留，不强行关联 |

优先级：镜像 hash 精确 > 书名 + 作者候选 > 只留候选。缺镜像时只能出候选。

**单占硬规则（11-29 落地）**：一个 `readerBookId` 在同一时刻**只能有一条书架条目处于 `confirmed`**——阅读进度、章节、笔记只有一份，两本同时 confirmed 会导致进度双写、删书合并不知听谁、深链不知跳哪本。
- 多条抢同一记录时按顺序选赢家：本地有字节 > 内容已校验 > 路径短（重复本常带 `(1)` / `z-lib.org` 尾巴）> 建档早 > id。
- 败者降 `conflict`，保留 `readerBookId` 以便前端看见冲突，`linkEvidence.conflictWith` 指向赢家 `id`。
- 赢家被删（tombstone）后，剩下那条**自动恢复 `confirmed`**，不会永久卡在冲突。

数据不全 ≠ 没关联：镜像缺失 / `shelf-index.json` 漏书，显示「数据未备份 / 不完整」，**不得显示成「这本书没有关联」**。

**人工关联补遗（2026-12-02，R036 调度裁决）**：通过 `POST /api/books/:id/link` 确认/选择/改认，或传 null 解绑。`linkEvidence.kind=user-confirmed` 搭配 `action=link|unlink` 持久记录人工决定，自动流程不得覆盖；unlink 保持 unmatched，不因再次扫描自动连回。已有 confirmed 占用者不得被另一条人工请求暗中替换，须先明确解绑。单占对账只处理已 confirmed/conflict 的实际占用，suggested/ambiguous 不因排序升级；有效人工确认优先保留，剩余自动占用仍沿原排序选赢家。没有人工决定的既有冲突，在赢家 tombstone 后仍按原规则恢复。

## titleSource（书名作者来源，9.13.1）

| 值 | 含义 | 前端标记 |
| --- | --- | --- |
| `filename` | 第一版默认，从文件名解析 | 「来自文件名」 |
| `metadata` | ③ 完整校验时读了真实元数据 | 「来自书籍元数据」 |
| `manual` | 人改过 | 「手动修改」，**任何自动流程不许覆盖** |

猜不到就留空，不编造。

## statusId（阅读状态，四档可自定义）

想读 / 在读 / 读过 / 值得重读。定义做成**数据**（`statuses[]`，可增删改名改色），不是枚举常量；删除某档必须指定迁移目标，不留孤儿。

接口形状（11-29 落地）：

```json
// GET /api/settings
"statuses": [{ "id": "want", "name": "想读", "color": "#4F46E5" }],
"statusUsage": { "want": 12, "reading": 3 }

// PATCH /api/settings
{ "statuses": [...], "statusMigration": { "want": "reading", "reread": null } }
```

- `id` 是账本里存的值，只许 `[A-Za-z0-9_-]{1,40}`；一旦有书在用就当主键，别随手改（要改等于删旧档 + 建新档 + 迁移）。
- `name` 是文案，≤20 字符，必填；`color` 非 `#RRGGBB` 时按调色板兜底，不报错。
- 删档时若还有书在用且没给迁移目标 → `BAD_REQUEST` + `detail.reason = STATUS_IN_USE`，列出 `id/count`。
- 迁移目标必须是现存档位或 `null`（清空成「无状态」）；目标不存在 → `STATUS_MIGRATION_TARGET_INVALID`。
- 至少保留一档（`STATUSES_EMPTY`），否则书架没法分栏。

**状态初值从哪来（11-29 死鬼拍板）**：**不再读阅读器目录里的 `.ts` 缓存文件名**。那批 `.ts` 是以前一个状态管理软件留下的孤儿文件，里面的 `[阅读完][阅读中][想阅读]` 不可靠，不许当数据源绑进项目。初值只来自：① 用户手动标；② 阅读器 JSON 的 `readingStatus`（只出建议、人工确认才落库，此项尚未实现，排 R007 之后）。

## categoryProvenance（分类来源）

`{ <categoryId>: { source: "folder" | "ai" | "manual", at: ISO8601 } }`

- `folder`：文件夹线索或状态导入建议。
- `ai`：第一版置灰，AI 建议单独存 `suggestedCategories`，**永不直接落 `categoryIds`**。
- `manual`：人改的，自动流程不许覆盖。

## openWith（打开方式）

| 值 | 含义 |
| --- | --- |
| `reader` | 本地阅读软件（占位书无字节时禁用） |
| `weread-web` | 本地 weread-web，深链 `?book=<书ID>&ch=<章>&note=<笔记ID>` |

阅读器没启动时提示「阅读器未启动」，不报错、不代它起服务。

## 设备角色 role

`primary`（主机，唯一写者） / `secondary`（副机，`readOnly`）。`_meta.json` 用 `deviceId` + `role`，角色切换人工 checklist，第一版不双写。

## 阶段状态（handoff 用，非 API）

六态：`PLAN_APPROVED` / `AUDIT_PENDING` / `CHANGES_REQUESTED` / `REBUTTAL` / `DONE` / `NEED_HUMAN_DECISION`。定义与迁移见 `AGENTS.md` §7.1，当前值在 `handoff\STATE.md`。
