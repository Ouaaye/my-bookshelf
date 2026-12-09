# My-BookShelf

给 OneDrive 书库做一个外部书架管理系统。书库正本在 `%USERPROFILE%\OneDrive\Book`（约 300 本），**只读扫描，不主动改动书籍文件**；确认删除/改名时才写回，走回收站，OneDrive 同步上云。

## 功能

- 查重：hash 精确 + bge-m3 语义相似，最终确认权在人，绝不自动删
- 阅读状态：想读 / 在读 / 读过 / 值得重读（可自定义）
- 分类：文件夹只当线索，本地模型出建议，一本书可挂多类，支持模糊筛选
- 挂阅读器数据：从 `my-reading-data` 只读拉取笔记与进度，按深链跳回阅读器
- 阅读器目录绑定：设置中可绑定本地冷数据文件夹，默认 `%USERPROFILE%\OneDrive\my-reading-data`，书架只读
- 两种打开方式：本地阅读软件 / 本地 weread-web
- PWA：Chrome 装成桌面应用

## 目录

```
src/server/    后端核心（入口 index.js）—— 扫描/查重/账本/模型调度/删除写回
src/public/    前端 UI（入口 index.html）—— 按接口契约调 API，由 src/server 同源托管
tests/contract/  契约对账 + 金库只读白名单（node 直跑）
tests/e2e/     端到端测试（Playwright，真浏览器 + 真后端 + 沙箱账本）
tests/legacy/  旧 CDP 自测（兜底，不再加断言）
tests/fixtures/  沙箱假书库 + 假金库，删书链路只在这里跑
contract/      接口契约 —— 地基，先定才写业务代码
```

`src/server/index.js` 是唯一入口：它同时提供 HTTP API 与静态托管 `src/public/`，保证前端同源调用、没有跨域配置。
`contract/` 是与前后端无关的接口事实来源，业务代码与测试都按它对齐。

## 测试怎么跑

```bash
npm install                 # 首次：装 @playwright/test（用系统 Chrome，不下载浏览器）
npm run test:contract       # 接口契约对账（纯 HTTP，需要先起服务）
npm run test:whitebox       # 阅读器金库只读白名单
npm run test:e2e            # 端到端：自己起服务 + 起 Chrome，跑完自己收摊
npm run test:all            # 上面三套串起来
```

- 起后端手动调试：`node src/server/index.js --root tests\fixtures\book --reader-root tests\fixtures\reader --data-dir .sandbox/manual`（**别省略 `--data-dir`**，否则账本写进真 `%APPDATA%`）。
- 契约测试先另开终端运行 `node scripts/run-contract-service.mjs`，它会在 `.sandbox/audit/<时间戳>/` 建全新隔离账本；就绪后运行 `npm run test:contract`。
- 端到端测试**自己管服务**：起在 `8752`（契约端口，不换），账本用 `--data-dir .sandbox/e2e` 隔离，跑完杀掉。跑之前别在 8752 上开着别的实例，否则它会直接报端口占用——这是故意的，免得测到一半打到真账本上。
- 失败会自动留 `test-results/<用例名>/` 里的截图 + trace，`npx playwright show-trace <trace.zip>` 可以逐帧回放。
- 必测六条（真删、真回收站、显存、配额）**不在自动化里**，需在真机上人工验收。

## 设计要点

关键取舍：

- **账本落本地** `%APPDATA%\MyBookShelf\` 下按书拆 JSON（不上 SQLite），OneDrive 只收只读快照；两台电脑走主副机，不双写。
- **查重三层**：sha256 → 归一化精确键 → 每本一次向量余弦（bge 只吃标题+作者）；砍掉 `qwen3-fast`。
- **第一版 AI 分类置灰**（规则 + 文件夹线索 + 手动）；云端 key 只留配置位、默认空。
- **开工前必测由三条扩到六条**：加深链定位、回收站配额、OneDrive 占位属性。

- 阅读器冷数据目录由用户在设置中显式绑定，默认 `%USERPROFILE%\OneDrive\my-reading-data`；书架只读该目录，不依赖阅读器开发服务器或浏览器 IndexedDB。
- 进度通道 1s 轮询（不用 SSE）；副机快照启动读 + 手动刷新；缓存上限 200MB，超限提示清理、不自动删；`_meta.json` 用 `deviceId` + `role: primary|secondary`。

## 数据安全

- 账本、API key、真实书单不进 git（见 `.gitignore`）
- 阅读器冷数据目录只读，绝不写回
- 删除一律走回收站，每批最多 10 本，人工勾选确认后才动
- 删书实测必须先人工验收
