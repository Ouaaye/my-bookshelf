# 错误信封与错误码

## 信封（所有 `/api/` 响应统一）

```jsonc
// 成功
{ "ok": true, "data": <任意> }

// 失败
{ "ok": false, "error": { "code": "错误码", "message": "英文短描述", "detail": { } } }
```

`message` 给人看，`code` 给程序看。**前端按 `code` 出中文文案，不匹配 `message` 字符串**——`message` 措辞随时可能改，`code` 是契约。

## 固定错误码（一批，不增不改则走裁决）

| code | HTTP | 触发 | 前端文案 |
| --- | --- | --- | --- |
| `REV_CONFLICT` | 409 | 账本 `_rev` 不匹配（别人改过） | 「这本书刚被改过，请重载后再改」，给重载按钮，不静默失败 |
| `TARGET_MISSING` | 404 | 删除/打开目标文件已不在 | 「目标文件已不在原位置」，列路径 |
| `HASH_CHANGED` | 409 | 删除执行前复验 hash 与票据不符 | 「文件在执行前发生了变化，操作已取消」 |
| `OUT_OF_ROOT` | 400 | 路径穿越 Book 根 / 目录递归 | 「路径超出书库范围，操作已拒绝」 |
| `NOT_LOCAL` | 409 | 对占位文件请求本地打开 / 内容校验 | 「这本书只有在线占位，本地没有文件」，**不得显示成「不存在」** |
| `READER_UNAVAILABLE` | 503 | 阅读器数据目录没绑 / 校验失败 / 读不到 | 「阅读器数据未就绪」，核心书架功能照常用 |
| `QUOTA_EXCEEDED` | 409 | 回收站配额预检超限 | 「文件太大无法移入回收站，操作已取消，未做任何删除」 |
| `READ_ONLY_MODE` | 403 | 副机上的任何写路由 | 「当前是只读设备，不能修改」，不灰按钮蒙混 |

## 通用错误（非业务码，前端兜底）

| code | HTTP | 含义 |
| --- | --- | --- |
| `BAD_REQUEST` | 400 | 参数校验失败，`detail` 给字段级错误 |
| `UNAUTHORIZED` | 401 | token 缺失或无效 |
| `FORBIDDEN_ORIGIN` | 403 | 危险写接口的 `Origin` 不在白名单 |
| `NOT_FOUND` | 404 | 路由不存在 |
| `INTERNAL` | 500 | 未捕获异常，`detail` 带 traceId，**不回传栈** |

## 错误码使用约束

1. 一个错误场景只用一个固定 code，不许前端拿 `message` 做 `includes()` 判断。
2. `HASH_CHANGED` 与 `REV_CONFLICT` 不同：前者是**文件内容**变了（删书复验），后者是**账本记录**被并发改了。
3. `NOT_LOCAL` 与 `READER_UNAVAILABLE` 不同：前者是这本书没下载，后者是整套阅读器数据不可用。
4. 删除类错误在审计日志里必须留一条 `result: rejected` 记录（见 `operation.schema.json`）。
