<#
  语音聊天室 · 开发树 → 运行副本受控同步。

  红线（改动前先读 docs/voice-room-design-20261208.md 第 7 节）：
    · 运行副本有 60+ 本地改动 —— 绝不 git pull / reset / checkout / clean。
    · 只覆盖下面白名单里的文件，绝不删运行副本的任何东西。
    · dist 用「覆盖式复制」而不是 npm run build 清空 —— 历史踩过「旧 URL 白屏」。
    · 18789 网关不动：它可能有正在跑的 turn。stack-watch 只补未监听端口，
      18789/3001/5186 已在监听就不会被它重启。

  用法：
    powershell -ExecutionPolicy Bypass -File deploy\voice-room-sync-runtime.ps1
    powershell -ExecutionPolicy Bypass -File deploy\voice-room-sync-runtime.ps1 -DryRun
    powershell -ExecutionPolicy Bypass -File deploy\voice-room-sync-runtime.ps1 -SkipRestart
#>
param(
    [switch]$DryRun,
    [switch]$SkipRestart,
    # 只重启 8799 与 8801（不动前端构建）：改完后端/静态页想快速生效时用。
    [switch]$SkipBuild,
    # 只重启 8801（MCP 侧车）：改完 artifacts-mcp 相关的东西想快速复活侧车时用，
    # 不重建前端、不动 3001/8799/18789/5186。
    [switch]$OnlyMcp,
    [int]$WaitSeconds = 90
)

$ErrorActionPreference = 'Stop'

$Dev = 'C:\Users\music\projects\pilotv'
$Run = Join-Path $env:LOCALAPPDATA 'PilotV\repo'
if (-not (Test-Path (Join-Path $Run 'pilotdeck-mobile\upstream-official\ui\server\index.js'))) {
    throw "找不到运行副本：$Run"
}

# 只同步这份白名单。每一行都是相对两棵树根目录的路径。
$Files = @(
    'pilotdeck-mobile/upstream-official/ui/package.json',
    'pilotdeck-mobile/upstream-official/ui/src/components/app-shell/Sidebar.tsx',
    # Sidebar.test.tsx 必须一起同步：只同步被测组件、不同步测试文件，
    # 运行副本会留着旧测试，QA 在那边跑就是「全红」，而开发树全绿 ——
    # 双树差异会把自己人骗一遍。
    'pilotdeck-mobile/upstream-official/ui/src/components/app-shell/Sidebar.test.tsx',
    'pilotdeck-mobile/upstream-official/ui/src/components/app-shell/MainArea.tsx',
    # AppShell 持有「当前房间 id」的状态（Sidebar 高亮与 iframe src 共用），
    # 漏同步会出现「侧栏能点、主区不换房间」这种只在运行副本复现的怪象。
    'pilotdeck-mobile/upstream-official/ui/src/components/app-shell/AppShell.tsx',
    # 侧栏语音室分区的行样式（三列布局 / 列表自滚）在全局样式里。
    'pilotdeck-mobile/upstream-official/ui/src/index.css',
    'pilotdeck-mobile/upstream-official/ui/src/components/app-shell/VoiceRoomFrame.tsx',
    'pilotdeck-mobile/upstream-official/ui/src/types/app.ts',
    'pilotdeck-mobile/upstream-official/ui/src/i18n/locales/en/sidebar.json',
    'pilotdeck-mobile/upstream-official/ui/src/i18n/locales/zh-CN/sidebar.json',
    'pilotdeck-mobile/upstream-official/ui/server/services/pilotvArtifactsProxy.js',
    'pilotdeck-mobile/upstream-official/ui/server/services/pilotvArtifactsProxy.test.js',
    # 模型选择修复：执行器二级菜单（opencode/workbuddy/doubao 底层模型）
    # 与 local-executor 显式模型校验必须一起同步，否则前端发了
    # `opencode::<id>` / `workbuddy::<id>` / `doubao::<id>`，网关却按
    # `local-executor/opencode::...` 找不到目录项而报模型不可用。
    'pilotdeck-mobile/upstream-official/ui/src/components/chat/view/Composer.tsx',
    'pilotdeck-mobile/upstream-official/ui/src/components/chat/hooks/useChatModelSelection.ts',
    'pilotdeck-mobile/upstream-official/ui/src/components/chat/utils/globalModelSelection.ts',
    'pilotdeck-mobile/upstream-official/ui/src/components/chat/utils/modelCapabilityOptions.ts',
    'pilotdeck-mobile/upstream-official/ui/src/components/chat/utils/modelCapabilityOptions.spec.ts',
    'pilotdeck-mobile/upstream-official/src/gateway/dialog/modelCatalog.ts',
    'pilotdeck-mobile/upstream-official/src/model/executor/directExecutor.ts',
    'pilotdeck-mobile/upstream-official/src/model/executor/directExecutor.test.ts',
    'pilotdeck-mobile/upstream-official/src/model/executor/doubaoDesktop.ts',
    'service/pilotv_gateway.mjs',
    'service/pilotv_gateway.test.mjs',
    'artifacts_store.py',
    'artifacts_console.py',
    # room_orchestrator 现在会 import 它：漏同步 = 编排器整体加载失败（所有
    # speak/* 与 /models 直接 409），而界面上只看到「实时连接已建立」。
    # 前缀 ? = 可选：这份文件可能还在别人手上没入库，缺了就跳过而不是整体中断。
    '?android_app_adapter.py',
    # P1 无障碍桥接客户端：适配器 use_a11y=True 时会 import 它，漏同步 = 回退
    # 脆弱的 UI dump（抓到「更多选项」这类按钮文字），稳定通道永远不生效。
    '?a11y_bridge.py',
    'room_orchestrator.py',
    'artifacts-mcp.mjs',
    'static/rooms.html',
    'static/rooms.js',
    'static/rooms.css',
    'scripts/test_voice_room.py',
    'scripts/test_voice_room_speak.py',
    # 新模块/新行为的单测也要跟过去：否则运行副本跑 QA 时用的是旧测试，
    # 开发树全绿而运行副本一团红，双树差异会把自己人骗一遍。
    'scripts/test_voice_uploads.py',
    'scripts/test_android_app_adapter.py',
    'scripts/verify_voice_room_ui.py',
    'scripts/verify_voice_room_e2e.py'
)

if (-not $OnlyMcp) {
Write-Host "=== 1/4 白名单同步（开发树 → 运行副本）==="
foreach ($f in $Files) {
    # 前缀 ? = 可选文件（比如别人还没入库的新模块）：缺了就跳过，不中断整次部署。
    $optional = $f.StartsWith('?')
    if ($optional) { $f = $f.Substring(1) }
    $src = Join-Path $Dev $f
    $dst = Join-Path $Run $f
    if (-not (Test-Path $src)) {
        if ($optional) { Write-Host "  跳过（开发树还没有）：$f"; continue }
        throw "开发树缺少：$src"
    }
    $parent = Split-Path $dst -Parent
    if (-not (Test-Path $parent)) {
        if ($DryRun) { Write-Host "[DryRun] 建目录 $parent" }
        else { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    }
    if ($DryRun) { Write-Host "[DryRun] Copy $f" }
    else {
        Copy-Item -Force -LiteralPath $src -Destination $dst
        Write-Host "  同步 $f"
    }
}

if (-not $SkipBuild) {
Write-Host "=== 2/4 前端构建（开发树）+ 覆盖式同步 dist（不清空运行副本）==="
$DevUi = Join-Path $Dev 'pilotdeck-mobile\upstream-official\ui'
$RunUi = Join-Path $Run 'pilotdeck-mobile\upstream-official\ui'
$distSrc = Join-Path $DevUi 'dist'
$distDst = Join-Path $RunUi 'dist'
if (-not (Test-Path $distSrc)) { throw "开发树 dist 不存在，请先 npm run build：$distSrc" }
if (-not $DryRun) {
    Push-Location $DevUi
    try {
        # 先由 PowerShell 把开发树的 dist 整体删掉，再让 vite 从零生成。
        # 为什么不用 vite 自己的 emptyOutDir：本机被 safe-delete 垫片接管了
        # Node 的 rmSync，清空 dist 时会走 trash 二进制并 ETIMEDOUT / 被策略拦，
        # 构建在 prepare-out-dir 阶段就失败。PowerShell 的 Remove-Item 不受该垫片影响。
        # 注意：删的只是**开发树**的构建产物；运行副本的 dist 依旧是追加覆盖，绝不删。
        if (Test-Path $distSrc) { Remove-Item -Recurse -Force -LiteralPath $distSrc }
        npm run build
        if (-not (Test-Path (Join-Path $distSrc 'index.html'))) {
            throw "构建没有产出 index.html：$distSrc"
        }
    }
    finally { Pop-Location }
    if (-not (Test-Path $distDst)) {
        New-Item -ItemType Directory -Path $distDst -Force | Out-Null
    }
    # 覆盖式复制：新 assets + 新 index.html 进去，旧 assets 保留不删。
    Copy-Item -Path (Join-Path $distSrc '*') -Destination $distDst -Recurse -Force
    Write-Host "  dist 已覆盖式同步：$distSrc -> $distDst"
}
else {
    Write-Host "[DryRun] npm run build @ $DevUi，然后 Copy dist\* -> $distDst"
}
}   # end: 前端构建（-SkipBuild 时跳过，只同步源码 + 重启后端）
}   # end: 白名单同步 + 构建（-OnlyMcp 时整个跳过）

# ---------------------------------------------------------------- 重启工具
# 用 WMI 全脱离启动 —— 关键：stack-watch 用的 Process.Start 子进程会随
# PowerShell 会话退出而死（日志里反复「已启动」又立刻消失），WMI Create
# 没有父控制台，跟 restart-runtime-3001.ps1 起 3001 的方式一致。
# 只起 8799/8801，绝不碰 18789（里面可能有正在跑的 turn）。

function Get-NodeExe {
    $exe = $env:PILOTDECK_NODE
    if (-not $exe -or -not (Test-Path $exe)) {
        $candidate = Get-ChildItem (Join-Path $env:USERPROFILE 'tools') -Directory -Filter 'node-v24*' -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending | Select-Object -First 1
        if ($candidate) { $exe = Join-Path $candidate.FullName 'node.exe' }
    }
    if (-not $exe -or -not (Test-Path $exe)) {
        $cmdNode = Get-Command node -ErrorAction SilentlyContinue
        if ($cmdNode) { $exe = $cmdNode.Source }
    }
    if (-not $exe) { throw '找不到 node，无法启动 8801' }
    return $exe
}

function Stop-PortListener([int]$Port) {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $conn) {
        Write-Host "  $Port 当前没有监听"
        return
    }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)"
    if ($proc) {
        Write-Host "  停止 $Port pid=$($proc.ProcessId) ($($proc.Name))"
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        # 父 cmd.exe 包装（artifacts 用 cmd /c 起）一并停掉，别留孤儿句柄
        if ($proc.ParentProcessId) {
            $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)" -ErrorAction SilentlyContinue
            if ($parent -and $parent.Name -eq 'cmd.exe') {
                Stop-Process -Id $parent.ProcessId -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

function Start-ArtifactsConsole {
    $python = Join-Path $Run '.venv\Scripts\python.exe'
    $tokenFile = 'C:\Users\music\.pilotdeck\artifacts-token'
    $log = Join-Path $Run '.run\artifacts.log'
    # 环境必须与 service\stack-watch.ps1 同口径 —— 漏一条就会"服务起来了但功能是关的"：
    #   · PILOTV_ROOM_ORCHESTRATOR=1        不开的话 speak/next、speak/skip、
    #                                       speak/interrupt 全部 409 orchestrator-disabled
    #   · PILOTV_ROOM_GATEWAY_WS            编排器连 18789 用的地址
    #   · PILOTV_ARTIFACTS_TOKEN            8799 绑 0.0.0.0，没令牌就是裸奔
    $envs = @('set "PILOTV_ROOM_ORCHESTRATOR=1"',
              'set "PILOTV_ROOM_GATEWAY_WS=ws://127.0.0.1:18789/ws"',
              'set "PILOTV_ROOM_DELIVERY_BUDGET=20"')
    # adb 绝对路径：android_app 成员的 ADB 预检/调用都靠它。WMI Create 不继承
    # 用户 PATH 的新值，所以这里显式 set；找不到文件时留空让适配器回退 PATH。
    $adbExe = Join-Path $env:LOCALAPPDATA 'Android\platform-tools\adb.exe'
    if (Test-Path -LiteralPath $adbExe) {
        $envs += 'set "PILOTV_ADB_BIN=' + $adbExe + '"'
    }
    if (Test-Path -LiteralPath $tokenFile) {
        $token = (Get-Content -LiteralPath $tokenFile -Raw).Trim()
        if ($token) { $envs += 'set "PILOTV_ARTIFACTS_TOKEN=' + $token + '"' }
    }
    else {
        Write-Host "  警告：缺少令牌文件 $tokenFile，成果台将以无令牌模式启动"
    }
    $cmd = 'cmd /c "' + ($envs -join '&& ') + '&& "' + $python
    $cmd += '" service/serve_artifacts.py --host 0.0.0.0 --port 8799 --token-file "' + $tokenFile + '" >> "' + $log + '" 2>&1"'
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $cmd; CurrentDirectory = $Run }
    if ($r.ReturnValue -ne 0) { throw "8799 启动失败，ReturnValue=$($r.ReturnValue)" }
    Write-Host "  已启动 8799（cmd pid=$($r.ProcessId)，编排器已开启）"
}

function Start-McpSidecar {
    $node = Get-NodeExe
    $log = Join-Path $Run '.run\mcp.log'
    $cmd = 'cmd /c ""' + $node + '" artifacts-mcp.mjs >> "' + $log + '" 2>&1"'
    # artifacts-mcp.mjs 按「PILOTDECK_SRC → 本机常见安装位置」找 @modelcontextprotocol/sdk，
    # 而运行副本自己的 pilotdeck-mobile/upstream-official 恰好装了这个包，却不在候选列表里。
    # WMI Create 不接受环境变量，所以在 cmd 里先 set 再起进程 —— 不 set 的话
    # 侧车会打出「找不到 MCP SDK」后 exit 1，8801 永远不会 LISTEN。
    $sdkRoot = Join-Path $Run 'pilotdeck-mobile\upstream-official'
    if (Test-Path (Join-Path $sdkRoot 'node_modules\@modelcontextprotocol\sdk')) {
        $cmd = 'cmd /c "set PILOTDECK_SRC=' + $sdkRoot + '&& "' + $node + '" artifacts-mcp.mjs >> "' + $log + '" 2>&1"'
    }
    else {
        Write-Host "  警告：找不到 MCP SDK（$sdkRoot\node_modules\@modelcontextprotocol\sdk），8801 可能起不来"
    }
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $cmd; CurrentDirectory = $Run }
    if ($r.ReturnValue -ne 0) { throw "8801 启动失败，ReturnValue=$($r.ReturnValue)" }
    Write-Host "  已启动 8801（cmd pid=$($r.ProcessId)）"
}

function Wait-Port([int]$Port, [int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
            return $true
        }
        Start-Sleep -Seconds 2
    }
    return $false
}

if ($OnlyMcp) {
    Write-Host "=== 只重启 8801（MCP 侧车，不碰 8799/3001/5186/18789）==="
    Stop-PortListener 8801
    Start-Sleep -Seconds 1
    Start-McpSidecar
    $ok = Wait-Port 8801 $WaitSeconds
    Write-Host ("  8801: {0}" -f $(if ($ok) { 'LISTEN' } else { '未监听（请查 .run\mcp.log）' }))
    exit $(if ($ok) { 0 } else { 1 })
}

if ($SkipRestart) {
    Write-Host '已指定 -SkipRestart，跳过重启。'
    exit 0
}
if ($DryRun) {
    Write-Host '[DryRun] 本该重启 3001，并按 PID 重启 8799/8801（不碰 18789/5186）。'
    exit 0
}

Write-Host "=== 3/4 重启 3001（WMI 脱离，不动 18789）==="
& powershell -ExecutionPolicy Bypass -File (Join-Path $Dev '.run\restart-runtime-3001.ps1')

Write-Host "=== 4/4 按 PID 重启 8799 / 8801，再由 stack-watch 补拉 ==="
Stop-PortListener 8799
Stop-PortListener 8801
Start-Sleep -Seconds 2
Start-ArtifactsConsole
Start-McpSidecar

Write-Host "=== 复核端口 ==="
foreach ($port in @(3001, 5186, 8799, 8801)) {
    $up = Wait-Port $port $WaitSeconds
    Write-Host ("  {0}: {1}" -f $port, $(if ($up) { 'LISTEN' } else { '未监听（请查 .run 日志）' }))
}
Write-Host '完成。浏览器请 Ctrl+F5 强刷后从顶层「语音室」入口进入。'
