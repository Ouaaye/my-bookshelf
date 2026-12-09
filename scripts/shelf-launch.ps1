#Requires -Version 5.1
<#
  My-BookShelf 书架启动入口（工单11）

  固定路径、零参数：双击 `scripts\shelf-launch.cmd` 或由 ReadNest spawn 调用。
  唯一约定常量是端口 8752（端口即 origin，撞占绝不换端口）。

  退出码：
    0  就绪（新起或复用已在运行的本服务）
    1  8752 被非本服务占用（不改端口）
    2  启动未就绪（含 15 秒超时、找不到 node 等启动失败）
#>

$ErrorActionPreference = 'Stop'

$port = 8752
$healthUrl = "http://127.0.0.1:$port/api/health"
$startTimeoutSeconds = 15
$pollMilliseconds = 400

$repoRoot = Split-Path -Parent -Path $PSScriptRoot
$serverScript = Join-Path $repoRoot 'src\server\index.js'

$appDataDir = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
$logDir = Join-Path $appDataDir 'MyBookShelf'
$logPath = Join-Path $logDir 'launcher.log'

function Write-Step([string]$message) {
    Write-Host "[shelf-launch] $message"
}

# 只认 health 的自有字段（status/role/port），不新造协议：
#   ours    = 200 且 ok:true 且 data.status = 'ok'
#   foreign = 有 HTTP 响应但不像本服务
#   down    = 连不上（端口空闲，或服务还没起来）
function Invoke-HealthProbe {
    param([string]$Url)

    $result = [pscustomobject]@{ State = 'down'; HttpStatus = 0; Data = $null; Detail = '' }
    $body = ''

    try {
        $request = [System.Net.HttpWebRequest]::Create($Url)
        $request.Method = 'GET'
        $request.Timeout = 2000
        $request.ReadWriteTimeout = 2000
        $request.Proxy = $null
        $request.KeepAlive = $false

        $response = $request.GetResponse()
        try {
            $result.HttpStatus = [int]$response.StatusCode
            $reader = New-Object System.IO.StreamReader($response.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally {
            $response.Close()
        }
    } catch [System.Net.WebException] {
        $webError = $_.Exception
        if ($webError.Response) {
            $result.State = 'foreign'
            try { $result.HttpStatus = [int]$webError.Response.StatusCode } catch { }
            $result.Detail = "health 返回 HTTP $($result.HttpStatus)"
        } else {
            $result.State = 'down'
            $result.Detail = "连接失败：$($webError.Status)"
        }
        return $result
    } catch {
        $result.State = 'down'
        $result.Detail = "连接失败：$($_.Exception.Message)"
        return $result
    }

    if ($result.HttpStatus -ne 200) {
        $result.State = 'foreign'
        $result.Detail = "health 返回 HTTP $($result.HttpStatus)"
        return $result
    }

    $payload = $null
    try { $payload = $body | ConvertFrom-Json } catch { }
    if ($null -eq $payload -or $payload.ok -ne $true -or $null -eq $payload.data -or $payload.data.status -ne 'ok') {
        $result.State = 'foreign'
        $result.Detail = 'health 响应不是本服务（缺少 ok:true / data.status:ok）'
        return $result
    }

    $result.State = 'ours'
    $result.Data = $payload.data
    return $result
}

# 用 netstat 的 LISTENING 行取占用者 PID；取不到就问一次连接，绝不猜。
function Get-PortListenerIds {
    param([int]$Port)

    $ids = @()
    try { $lines = & netstat -ano -p tcp 2>$null } catch { return $ids }
    foreach ($line in $lines) {
        if ($line -match '^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$') {
            if ([int]$Matches[1] -eq $Port) { $ids += [int]$Matches[2] }
        }
    }
    return @($ids | Sort-Object -Unique)
}

function Get-ProcessDescription {
    param([int]$ProcessId)

    $name = ''
    $commandLine = ''
    try { $name = (Get-Process -Id $ProcessId -ErrorAction Stop).ProcessName } catch { }
    try {
        $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction Stop
        if ($cim.CommandLine) { $commandLine = $cim.CommandLine }
        if (-not $name -and $cim.Name) { $name = $cim.Name }
    } catch { }
    if (-not $name) { $name = 'unknown' }
    if (-not $commandLine) { $commandLine = '（命令行不可读，可能权限不足）' }
    return [pscustomobject]@{ Id = $ProcessId; Name = $name; CommandLine = $commandLine }
}

function Write-PortOccupants {
    param([int[]]$ProcessIds)

    if (-not $ProcessIds -or $ProcessIds.Count -eq 0) {
        Write-Host '[shelf-launch] 未能取得占用者 PID（netstat 无匹配行）'
        return
    }
    foreach ($procId in $ProcessIds) {
        $info = Get-ProcessDescription -ProcessId $procId
        Write-Host "[shelf-launch] 占用者 PID=$($info.Id) 进程=$($info.Name)"
        Write-Host "[shelf-launch] 命令行：$($info.CommandLine)"
    }
}

function Write-LogTail {
    param([string]$Path, [int]$LineCount = 8)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    try {
        $tail = Get-Content -LiteralPath $Path -Encoding UTF8 -Tail $LineCount
        foreach ($line in $tail) { Write-Host "    $line" }
    } catch { }
}

Write-Step "书架启动入口启动（固定端口 $port）"

$probe = Invoke-HealthProbe -Url $healthUrl

if ($probe.State -eq 'ours') {
    Write-Step "复用已在运行的服务：http://127.0.0.1:$port/（role=$($probe.Data.role)）"
    exit 0
}

if ($probe.State -eq 'foreign') {
    Write-Step "端口 $port 已被占用，且不是本服务：$($probe.Detail)"
    Write-PortOccupants -ProcessIds @(Get-PortListenerIds -Port $port)
    Write-Step "不换端口（端口即 origin）。请先释放 8752 后重试。"
    exit 1
}

$listenerIds = @(Get-PortListenerIds -Port $port)
if ($listenerIds.Count -gt 0) {
    # 端口已被监听但 health 没应答：本机服务偶发慢应答也会走到这里，
    # 所以再补探两次，避免把「自己正在忙」误判成「别人占了端口」。
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        Start-Sleep -Milliseconds 500
        $probe = Invoke-HealthProbe -Url $healthUrl
        if ($probe.State -eq 'ours') {
            Write-Step "复用已在运行的服务：http://127.0.0.1:$port/（role=$($probe.Data.role)）"
            exit 0
        }
    }
    Write-Step "端口 $port 无 health 响应，但已被占用：$($probe.Detail)"
    Write-PortOccupants -ProcessIds $listenerIds
    Write-Step "不换端口（端口即 origin）。请先释放 8752 后重试。"
    exit 1
}

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    Write-Step '找不到 node 可执行文件（PATH 里没有），无法启动服务。'
    exit 2
}
if (-not (Test-Path -LiteralPath $serverScript)) {
    Write-Step "找不到服务入口：$serverScript"
    exit 2
}

if (-not (Test-Path -LiteralPath $logDir)) {
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
}

# 日志：追加写（不覆盖历史），并在写盘前逐行滤掉服务启动时打印的 `token:` 行——
# 运行期 token 只该留在 runtime-token 文件里，绝不进日志。
# 用独立 PowerShell 包装进程做过滤：cmd 的 `| findstr` 会整块缓冲，超时排查时日志还是空的。
# 用 Start-Process（ShellExecute）给包装进程一个独立控制台：启动器/调用方窗口关掉不会连带杀掉服务。
function Start-ServerWithLogFilter {
    param([string]$NodePath, [string]$ServerPath, [string]$LogPath, [string]$WorkingDir)

    $quoteSingle = { param($v) $v.Replace("'", "''") }
    $inner = @"
`$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
`$ErrorActionPreference = 'Continue'
& '$(& $quoteSingle $NodePath)' '$(& $quoteSingle $ServerPath)' 2>&1 | ForEach-Object {
  `$line = `$_.ToString()
  if (`$line -notmatch '^token:' -and `$line -notmatch '^System\.Management\.Automation\.RemoteException$') {
    [System.IO.File]::AppendAllText('$(& $quoteSingle $LogPath)', `$line + "`r`n", [System.Text.UTF8Encoding]::new(`$false))
  }
}
"@

    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($inner))
    return Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @(
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', $encoded
    ) -WorkingDirectory $WorkingDir -WindowStyle Hidden -PassThru
}

$launcherProcess = $null
try {
    Add-Content -LiteralPath $logPath -Encoding UTF8 -Value ("[{0}] shelf-launch 启动 node src/server/index.js" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
    $launcherProcess = Start-ServerWithLogFilter -NodePath $nodeCommand.Source -ServerPath $serverScript -LogPath $logPath -WorkingDir $repoRoot
} catch {
    Write-Step "拉起服务失败：$($_.Exception.Message)"
    Write-Step "日志：$logPath"
    Write-LogTail -Path $logPath
    exit 2
}

Write-Step "已在后台启动（工作目录=$repoRoot），等待 health 就绪（最多 $startTimeoutSeconds 秒）"

$deadline = (Get-Date).AddSeconds($startTimeoutSeconds)
$exitedEarly = $false
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds $pollMilliseconds

    $probe = Invoke-HealthProbe -Url $healthUrl
    if ($probe.State -eq 'ours') {
        Write-Step "就绪：http://127.0.0.1:$port/（role=$($probe.Data.role)）"
        Write-Step "日志：$logPath"
        exit 0
    }

    if ($launcherProcess -and $launcherProcess.HasExited) {
        $exitedEarly = $true
        break
    }
}

# 启动进程已退出：先分清是「端口被别人抢了」还是「自己没起来」。
$listenerIds = @(Get-PortListenerIds -Port $port)
if ($listenerIds.Count -gt 0) {
    Write-Step "端口 $port 被占用，启动失败："
    Write-PortOccupants -ProcessIds $listenerIds
    Write-Step "不换端口（端口即 origin）。日志：$logPath"
    exit 1
}

if ($exitedEarly) {
    Write-Step '服务进程启动后立即退出（日志末尾如下）：'
} else {
    Write-Step "服务在 $startTimeoutSeconds 秒内没有就绪（日志末尾如下）："
}
Write-LogTail -Path $logPath
Write-Step "日志：$logPath"
exit 2
