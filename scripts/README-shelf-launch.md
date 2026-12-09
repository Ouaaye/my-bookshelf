# 书架启动入口（shelf-launch）

ReadNest「打开外部书架」的绑定目标。固定路径、零参数，不传阅读数据、不感知 ReadNest 生命周期、不开浏览器（页面由 ReadNest `openExternal` 打开）。

## 入口路径

| 平台调用方式 | 路径 |
| --- | --- |
| 双击 / `cmd /c` | `scripts\shelf-launch.cmd` |
| 直接调用 PowerShell | `scripts\shelf-launch.ps1` |

两者参数相同（无参数），退出码相同。`shelf-launch.cmd` 只是薄壳：优先 `pwsh.exe`（PowerShell 7），探不到可运行版本时回退 `powershell.exe`（5.1），`-NoProfile -ExecutionPolicy Bypass -File` 转调同目录 ps1 并原样透传退出码。

**编码约定（红线）**：`shelf-launch.ps1` 存 **UTF-8 with BOM**；脚本内读文件一律显式 `-Encoding UTF8`。Windows PowerShell 5.1 读无 BOM 的 UTF-8 会把中文读成乱码，随后静默失败。

## 三退出码（ReadNest 侧对接口径）

| 退出码 | 含义 | 调用方应做 |
| --- | --- | --- |
| `0` | 就绪：要么新起了服务，要么复用了已在跑的本服务 | 直接打开 `http://127.0.0.1:8752/` |
| `1` | 端口 8752 被**别的**进程占用（或占用者不像本服务），本入口绝不换端口 | 提示用户端口冲突，不重试 |
| `2` | 启动未就绪：15 秒内 health 没通、找不到 `node`、服务入口缺失或启动即退 | 提示用户看 `launcher.log`，不重试 |

`exit 1` 时脚本会把占用者 **PID、进程名、命令行**打到标准输出；命令行读不到（权限不足）时明写「命令行不可读」，不猜。

## 判定流程

1. `GET http://127.0.0.1:8752/api/health` → 200 且响应体 `ok:true`、`data.status === 'ok'` → 判定本服务在跑，**exit 0**（复用）。
2. health 有 HTTP 响应但不像本服务，或 health 连不上但 `netstat` 显示 8752 有 LISTENING → 报占用者后 **exit 1**。
3. 8752 空闲 → `node src/server/index.js` 后台拉起（工作目录=仓库根，stdout/stderr **追加**到 `%APPDATA%\MyBookShelf\launcher.log`），每 400ms 轮询 health，最多 15 秒：
   - health 变 `ok` → **exit 0**
   - 启动进程已退且端口被别人抢走 → 报占用者 **exit 1**
   - 超时或启动即退 → 打日志末尾 **exit 2**

可识别性只绑既有 `/api/health` 自有字段（`status` / `role` / `port`），不新造协议、不改 `contract/`。

## health 响应字段口径

```http
GET http://127.0.0.1:8752/api/health
```

```json
{
  "ok": true,
  "data": {
    "status": "ok",
    "version": "0.1.0",
    "role": "primary",
    "readerDataDirectory": "C:\\Users\\...\\OneDrive\\my-reading-data",
    "port": 8752
  }
}
```

- `status`：就绪标记，本入口只认 `"ok"`。
- `role`：`primary` / `secondary`（副机只读）。
- `port`：契约固定 8752。

## 日志

`%APPDATA%\MyBookShelf\launcher.log`，每次启动追加一段，不覆盖历史。目录不存在时由脚本创建。写盘前会滤掉服务启动时打印的 `token:` 行（运行期 token 只留在 `runtime-token` 文件，不进日志）。

## 注意

- 端口 8752 **即 origin**，撞占不换端口；服务端自身撞端口也自退（`src/server/index.js` 的 `EADDRINUSE` 分支）。
- 服务常驻：关闭 ReadNest 不关书架服务，下次调用走「复用」分支秒回 `0`。
- 本入口不启动浏览器、不代理、不读阅读数据；`Invoke-HealthProbe` 显式清空 `Proxy`，避免本机代理把 `127.0.0.1` 也带上。
