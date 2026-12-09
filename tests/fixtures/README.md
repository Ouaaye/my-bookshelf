# tests/fixtures — 沙箱假书库与假金库

**所有删书链路、hash 计算、扫描测试只在这里跑。** 真库 `%USERPROFILE%\OneDrive\Book` 与金库 `%USERPROFILE%\OneDrive\my-reading-data\` 只读，任何测试都不许指过去。

CLI 覆盖：`--root tests/fixtures/book`、`--reader-root tests/fixtures/reader`（对应 config 的 `BOOK_DIR` / `readerDataDirectory`）。

## 假书库 `book/`（5 本）

| 文件 | 用途 | 预期 |
| --- | --- | --- |
| `01-文学/星河挽歌 - 林晚舟.epub` | 正本，SHA-256 = `9b65830d…3c17e5` | `verified`（本地字节） |
| `01-文学/星河挽歌 - 林晚舟 (z-lib.org).epub` | **复制品，字节完全相同** | 与正本 hash 一致 → 查重第一层「字节完全相同」 |
| `01-文学/星河挽歌 - 顾青禾.epub` | 同名、作者明显不同 | 归一化键含作者 → 降「仅相关作品」，不是重复 |
| `02-技术/深空信标 - 陆星河.epub` + `深空信标II 静默边界 - 陆星河.epub` | 同系列分卷 | 仅差数字/卷次 → 「同系列不同卷」，不是重复 |
| `03-占位/占位书 - 云端只有.epub` | **0 字节，模拟 OneDrive 在线占位** | `not_local`、`bytesLocal: false`，不 hydrate、不算 hash；照常可标注 |

注意：沙箱无法真造 OneDrive 占位属性位（那是云端属性，需要 PowerShell 批量读取）。本桩用**零字节文件**模拟，测试里对 `03-占位/` 目录注入 `bytesLocal: false` 的假属性结果，走 `not_local` 分支。真属性判定的准确性属于必测⑥，需在真机单独验。

## 假金库 `reader/`（只读）

| 文件 | 用途 | 预期 |
| --- | --- | --- |
| `database/books/rb-001.json` | 《星河挽歌》，`noteCount: 99`、3 条笔记含 1 条 `isDeleted: true` | 书架自己数 = **2** 条，不信 99；过滤删除的 |
| `database/books/rb-002.json` | 《深空信标》，无镜像 | 只能出候选（`suggested`），不能自动 `confirmed` |
| `database/books/rb-003.json` | 《灯下尺规》，**shelf-index 故意漏掉** | 书架枚举 books/ 仍能看到 → 不信索引计数 |
| `database/files/rb-001.epub` | 原书镜像，hash 与星河挽歌正本一致 | 查重关联走 `confirmed`（最强证据） |
| `database/shelf-index.json` | 只列 rb-001、rb-002，漏 rb-003 | 复刻真库漏书坑，断言书架不依赖它 |

## 深链测试素材

`rb-001` 笔记 `n-001-2`（chapter 7）用于验证 `?book=rb-001&ch=7&note=n-001-2` 能定位到书 / 章 / 笔记。拿到 ID ≠ 跳得过去——这是必测③，得在真 weread-web 上实测。

## 必测覆盖对照

| 必测 | 沙箱能覆盖 | 仍需真机 |
| --- | --- | --- |
| ① 真删 + OneDrive 回收站恢复 | 沙箱跑通链路 | **是**，死鬼在场 |
| ② 五态对账拿 bookId | 部分（hash 命中的 confirmed） | 是 |
| ③ 深链定位 | 素材齐 | **是**，真 weread-web |
| ④ 模型串行显存 | 否 | **是** |
| ⑤ 回收站配额预检 | 部分（预检逻辑） | 是 |
| ⑥ OneDrive 占位属性 | 部分（0 字节桩） | **是**，PowerShell 真属性 |

## 红线

- 本目录可写（测试用），但**阅读器金库 `reader/` 对书架代码仍然是只读**——测试只准读它，任何写 API 出现就该被源码白名单测试拦下。
- 假书内容都是文本占位，不含真实书籍；扩展名只为测格式判断（按扩展名，禁读魔术字节）。
