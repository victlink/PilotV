# PilotV 全栈看护：五组件端口探活，死了/没起来的自动拉起。
#
# 为什么需要它（2026-12-07 现场）：
#   3001 Web/API 进程静默死亡后无人拉起，5186 反代转发 3001 得 ECONNREFUSED，
#   UI 报 PD_CONFIG_STATUS_UNAVAILABLE，用户以为整个 PilotV 坏了。实际上
#   start-windows.ps1 只做「一次性启动」，没有持续看护；而它依赖的计划任务
#   PilotV-Watchdog / PilotV-Startup 都处于 Disabled。
#
# 本脚本覆盖的五个组件（与 start-windows.ps1 的进程拓扑一致）：
#   8799  成果台 API（.venv python service/serve_artifacts.py，含房间编排器）
#   18789 Agent 网关（upstream-official，node --import tsx src/cli/pilotdeck.ts server）
#   3001  Web/API 服务（upstream-official/ui，node --import tsx server/index.js）
#   5186  前端 + 反向代理（service/pilotv_gateway.mjs，转发 /api、/ws 到 3001）
#   8801  成果台 MCP 侧车（artifacts-mcp.mjs，房间成员回写转录用）
#
# 与现有看护的关系：
#   - 网关 18789 另有 agent-supervisor.mjs（detached + healthz + backoff，
#     18790 单实例锁）。本脚本对 18789 只做「端口死了就拉起」的粗粒度兜底，
#     不重复做健康判定——细粒度恢复交给 supervisor，两者并存不冲突：
#     supervisor 在时它负责重启，supervisor 不在时本脚本兜底。
#   - 本脚本是 start-windows.ps1 的「看护版」：探活逻辑相同（端口 TCP 探测），
#     但死了会补拉，且带 512MB 日志轮转。
#
# 用法：
#   powershell -File service\stack-watch.ps1        检查并补齐（静默，供计划任务用）
#   powershell -File service\stack-watch.ps1 -Status 只看状态不拉起
#   环境变量：PILOTDECK_NODE 可指定 node 运行时（默认 tools\node-v24*，再退 PATH）。
#
# 部署：计划任务 PilotV-StackWatch 每 5 分钟经 .run\stackwatch-hidden.vbs 无窗口调用。
# 日志：.run\stackwatch.log（自身运行记录，轮转 512KB x 3）

[CmdletBinding()]
param(
    [switch]$Status
)

$ErrorActionPreference = 'SilentlyContinue'

# --- 路径与端口（与 start-windows.ps1 保持一致） ----------------------------
# 本脚本位于 <repo>\service\，仓库根要再上溯一层。
# 不用 $PSScriptRoot：-File 方式下个别宿主里可能为空，路径会塌缩成 AppData。
$ScriptDir = $PSScriptRoot
if (-not $ScriptDir) {
    $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
if (-not $ScriptDir) {
    $ScriptDir = Join-Path $env:LOCALAPPDATA 'PilotV\repo\service'
}
$Root = Split-Path -Parent $ScriptDir
$RunDir = Join-Path $Root '.run'
$Upstream = Join-Path $Root 'pilotdeck-mobile\upstream-official'
$UiDir = Join-Path $Upstream 'ui'
$CmdExe = Join-Path $env:SystemRoot 'System32\cmd.exe'

$ArtifactsPort = 8799
$AgentPort = 18789
$WebPort = 3001
$UiPort = 5186
$McpPort = 8801

$Python = Join-Path $Root '.venv\Scripts\python.exe'
$ArtifactsTokenFile = Join-Path $env:USERPROFILE '.pilotdeck\artifacts-token'
$TlsDir = Join-Path $env:USERPROFILE '.pilotdeck\tls'

New-Item -ItemType Directory -Force -Path $RunDir | Out-Null

function Write-Log([string]$Message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path (Join-Path $RunDir 'stackwatch.log') -Value $line -Encoding UTF8
}

# --- 日志轮转：超过 512KB 滚动一份，保留 3 份 ------------------------------
function Ensure-RotatedLog([string]$LogPath) {
    if (-not (Test-Path -LiteralPath $LogPath)) { return }
    $file = Get-Item -LiteralPath $LogPath
    if ($file.Length -le 512KB) { return }
    for ($i = 2; $i -ge 1; $i--) {
        $src = if ($i -eq 1) { $LogPath } else { "$LogPath.$($i - 1)" }
        if (Test-Path -LiteralPath $src) { Move-Item -LiteralPath $src -Destination "$LogPath.$i" -Force }
    }
}

# --- node 运行时解析：PILOTDECK_NODE > tools\node-v24* > PATH --------------
function Resolve-NodeExe {
    $nodeExe = $env:PILOTDECK_NODE
    if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe)) {
        $nodeExe = Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE 'tools') -Directory -Filter 'node-v24*' -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            ForEach-Object { Join-Path $_.FullName 'node.exe' } |
            Where-Object { Test-Path -LiteralPath $_ } |
            Select-Object -First 1
    }
    if (-not $nodeExe) { $nodeExe = 'node' }
    return $nodeExe
}

function Test-Port([int]$Port) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $c.Connect('127.0.0.1', $Port)
        $c.Close()
        return $true
    } catch { return $false }
}

function Wait-Port([int]$Port, [int]$Millis) {
    $steps = [Math]::Ceiling($Millis / 500)
    for ($i = 0; $i -lt $steps; $i++) {
        if (Test-Port $Port) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return (Test-Port $Port)
}

# cmd /c 包装 + 输出重定向：进程脱离启动器存活（与 start-windows.ps1 同语义，
# 也是 12/1 那批 cmd 包装进程能连续存活 6 天的同款起法）。
# 不用 [Process]::Start 直接起：子进程会随 PowerShell 会话退出而死；
# 也不用 .NET 异步重定向：ContinueWith 的日志泵同样挂在启动器进程上。
function Start-Svc([string]$Exe, [string]$ArgLine, [string]$WorkDir, [string]$LogName) {
    $log = Join-Path $RunDir $LogName
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $CmdExe
    $psi.Arguments = '/c ""' + $Exe + '" ' + $ArgLine + ' >> "' + $log + '" 2>&1"'
    $psi.WorkingDirectory = $WorkDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    return [System.Diagnostics.Process]::Start($psi)
}

function Resolve-FrontendHost {
    # 与 start-windows.ps1 的 Get-FrontendUrl 同逻辑：MagicDNS 名优先（TLS 证书按域名签发）
    $frontHost = ''
    try {
        $tsExe = Join-Path ${env:ProgramFiles} 'Tailscale\tailscale.exe'
        if (Test-Path $tsExe) {
            $json = & $tsExe status --json 2>$null | ConvertFrom-Json
            $frontHost = ($json.Self.DNSName -as [string]).TrimEnd('.')
        }
    } catch { $frontHost = '' }
    if (-not $frontHost) { $frontHost = '127.0.0.1' }
    return $frontHost
}

# --- 环境准备（与 start-windows.ps1 同口径） -------------------------------
$NodeExe = Resolve-NodeExe
if (Test-Path -LiteralPath $NodeExe) {
    $env:Path = (Split-Path -Parent $NodeExe) + ';' + $env:Path
}
if (Test-Path -LiteralPath $ArtifactsTokenFile) {
    $env:PILOTV_ARTIFACTS_TOKEN = (Get-Content $ArtifactsTokenFile -Raw).Trim()
} else {
    Write-Log "WARN: 缺少成果台令牌文件 $ArtifactsTokenFile，成果台将以无令牌模式启动（仅限回环绑定时安全）"
}
$env:PILOTV_ROOM_ORCHESTRATOR = '1'
$env:PILOTV_ROOM_GATEWAY_WS = "ws://127.0.0.1:$AgentPort/ws"
$env:PILOTV_ROOM_DELIVERY_BUDGET = '20'
# adb 绝对路径：android_app 成员点名时由 ADB 适配器调用（存在才设，否则回退 PATH）
$adbExe = Join-Path $env:LOCALAPPDATA 'Android\platform-tools\adb.exe'
if (Test-Path -LiteralPath $adbExe) { $env:PILOTV_ADB_BIN = $adbExe }
$env:SERVER_PORT = "$WebPort"
$env:HOST = '0.0.0.0'
$env:PILOTDECK_DISABLE_LOCAL_AUTH = '0'
$env:PILOTDECK_GATEWAY_URL = "ws://127.0.0.1:$AgentPort/ws"
$env:UI_PORT = "$UiPort"
$env:PROXY_HOST = '127.0.0.1'
$env:PILOTDECK_BACKEND = "127.0.0.1:$WebPort"
$env:PILOTV_DIST = Join-Path $UiDir 'dist'
$env:PILOTV_DEVICES = Join-Path $UiDir 'public\devices.json'
$env:PILOTV_ARTIFACTS_TARGET = "http://127.0.0.1:$ArtifactsPort"
$env:PILOTV_ARTIFACTS_PER_DEVICE = '1'
$env:PILOTV_WEKNORA_PORT = '8080'
$env:PILOTDECK_SRC = $Upstream
$env:ARTIFACTS_API = "http://127.0.0.1:$ArtifactsPort"
$env:ARTIFACTS_PORT = "$McpPort"
# TLS 证书（存在才设置；网关据此走 HTTPS，安卓 PWA 需要安全上下文）
$TlsCert = Join-Path $TlsDir 'pilotv-fullchain.pem'
$TlsKey = Join-Path $TlsDir 'pilotv-key.pem'
if ((Test-Path -LiteralPath $TlsCert) -and (Test-Path -LiteralPath $TlsKey)) {
    $env:PILOTV_TLS_CERT = $TlsCert
    $env:PILOTV_TLS_KEY = $TlsKey
}

$actions = @()

# --- 1. 成果台 8799 --------------------------------------------------------
if (Test-Port $ArtifactsPort) {
    $actions += "8799 成果台: 运行中"
} else {
    $p = Start-Svc $Python "service/serve_artifacts.py --host 0.0.0.0 --port $ArtifactsPort --token-file `"$ArtifactsTokenFile`"" $Root 'artifacts.log'
    $started = Wait-Port $ArtifactsPort 20000
    $actions += "8799 成果台: $(if ($started) { '已拉起' } else { '拉起超时，见 .run\artifacts.log' })"
}

# --- 2. Agent 网关 18789 ---------------------------------------------------
# 只兜「端口死了」这种粗粒度故障；健康判定与重启策略归 agent-supervisor.mjs。
if (Test-Port $AgentPort) {
    $actions += "18789 Agent网关: 运行中"
} else {
    $p = Start-Svc $NodeExe "--import tsx src/cli/pilotdeck.ts server --port $AgentPort" $Upstream 'agent.log'
    $started = Wait-Port $AgentPort 90000
    $actions += "18789 Agent网关: $(if ($started) { '已拉起' } else { '拉起超时，见 .run\agent.log' })"
}

# --- 3. Web/API 3001 -------------------------------------------------------
if (Test-Port $WebPort) {
    $actions += "3001 Web/API: 运行中"
} else {
    $p = Start-Svc $NodeExe '--import tsx server/index.js' $UiDir 'web.log'
    $started = Wait-Port $WebPort 90000
    $actions += "3001 Web/API: $(if ($started) { '已拉起' } else { '拉起超时，见 .run\web.log' })"
}

# --- 4. 前端 + 反代 5186 ---------------------------------------------------
# 网关用 devices.local.json.lock 记 PID；强杀后残留锁会让下次启动误判。先清。
if (Test-Port $UiPort) {
    $actions += "5186 前端网关: 运行中"
} else {
    $lockFile = Join-Path $Root 'service\data\devices.local.json.lock'
    if (Test-Path -LiteralPath $lockFile) {
        $lockPid = (Get-Content -LiteralPath $lockFile -Raw).Trim()
        $owner = Get-Process -Id $lockPid -ErrorAction SilentlyContinue
        if (-not $owner -or $owner.ProcessName -notmatch 'node') {
            Remove-Item -LiteralPath $lockFile -Force
            $actions += "5186 前端网关: 清理残留锁（PID $lockPid）"
        }
    }
    $p = Start-Svc $NodeExe 'service/pilotv_gateway.mjs' $Root 'gateway.log'
    $started = Wait-Port $UiPort 20000
    $frontHost = Resolve-FrontendHost
    $scheme = if ($env:PILOTV_TLS_CERT) { 'https' } else { 'http' }
    $actions += "5186 前端网关: $(if ($started) { "已拉起 ${scheme}://${frontHost}:$UiPort" } else { '拉起超时，见 .run\gateway.log' })"
}

# --- 5. MCP 侧车 8801 ------------------------------------------------------
if (Test-Port $McpPort) {
    $actions += "8801 MCP侧车: 运行中"
} else {
    $p = Start-Svc $NodeExe 'artifacts-mcp.mjs' $Root 'mcp.log'
    $started = Wait-Port $McpPort 20000
    $actions += "8801 MCP侧车: $(if ($started) { '已拉起' } else { '拉起超时，见 .run\mcp.log' })"
}

# --- 轮转自身与组件日志（防 .run 目录无限增长） ----------------------------
foreach ($name in 'stackwatch.log', 'artifacts.log', 'agent.log', 'web.log', 'gateway.log', 'mcp.log') {
    Ensure-RotatedLog (Join-Path $RunDir $name)
}

# --- 输出与日志 ------------------------------------------------------------
if ($Status) {
    foreach ($line in $actions) { Write-Output $line }
} else {
    foreach ($line in $actions) { Write-Log $line }
}
exit 0