param(
  [switch]$Strict
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$errors = [System.Collections.Generic.List[string]]::new()
$warnings = [System.Collections.Generic.List[string]]::new()

function Write-Check {
  param(
    [ValidateSet('OK', 'WARN', 'ERROR', 'INFO')]
    [string]$Status,
    [string]$Message
  )
  $color = switch ($Status) {
    'OK' { 'Green' }
    'WARN' { 'Yellow' }
    'ERROR' { 'Red' }
    default { 'Cyan' }
  }
  Write-Host ("[{0}] {1}" -f $Status, $Message) -ForegroundColor $color
  if ($Status -eq 'WARN') { $warnings.Add($Message) }
  if ($Status -eq 'ERROR') { $errors.Add($Message) }
}

function Read-DotEnv {
  param([string]$Path)
  $values = @{}
  if (-not (Test-Path -LiteralPath $Path)) { return $values }
  foreach ($line in Get-Content -LiteralPath $Path -Encoding UTF8) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
    $separator = $trimmed.IndexOf('=')
    if ($separator -le 0) { continue }
    $name = $trimmed.Substring(0, $separator).Trim()
    $value = $trimmed.Substring($separator + 1).Trim().Trim('"').Trim("'")
    $values[$name] = $value
  }
  return $values
}

function Resolve-Executable {
  param([string]$ConfiguredValue)
  if (-not $ConfiguredValue) { return $null }
  if (Test-Path -LiteralPath $ConfiguredValue -PathType Leaf) {
    return (Resolve-Path -LiteralPath $ConfiguredValue).Path
  }
  $command = Get-Command $ConfiguredValue -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  return $null
}

function Test-ListeningPort {
  param([int]$Port)
  try {
    if ([bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop)) {
      return $true
    }
  } catch {
    # 普通权限或精简 Windows 环境可能无法读取 Get-NetTCPConnection，继续使用本机 TCP 探测。
  }

  $client = [System.Net.Sockets.TcpClient]::new()
  try {
    $connectTask = $client.ConnectAsync('127.0.0.1', $Port)
    if (-not $connectTask.Wait(750)) { return $false }
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

Set-Location $projectRoot
Write-Check INFO ("项目目录：{0}" -f $projectRoot)

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Write-Check ERROR '未找到 Node.js。请安装 Node.js 20 或更高版本。'
} else {
  $nodeVersion = (& $nodeCommand.Source --version).Trim()
  $nodeMajor = [int]($nodeVersion.TrimStart('v').Split('.')[0])
  if ($nodeMajor -lt 20) {
    Write-Check ERROR ("Node.js 版本过低：{0}；需要 20+。" -f $nodeVersion)
  } else {
    Write-Check OK ("Node.js {0}" -f $nodeVersion)
  }
}

$npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCommand) { $npmCommand = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npmCommand) {
  Write-Check ERROR '未找到 npm。请修复或重新安装 Node.js。'
} else {
  try {
    $npmVersion = (& $npmCommand.Source --version).Trim()
    Write-Check OK ("npm {0}（使用 {1}）" -f $npmVersion, $npmCommand.Source)
  } catch {
    Write-Check ERROR ("npm 无法运行：{0}" -f $_.Exception.Message)
  }
}

$envFile = Join-Path $projectRoot '.env'
$envValues = Read-DotEnv $envFile
if (Test-Path -LiteralPath $envFile) {
  Write-Check OK '.env 已存在（不会显示任何密钥值）。'
} else {
  Write-Check WARN '.env 不存在。先执行 Copy-Item .env.example .env。'
}

$asrProvider = if ($envValues.ContainsKey('ASR_PROVIDER')) { $envValues['ASR_PROVIDER'] } else { 'mock' }
$llmProvider = if ($envValues.ContainsKey('LLM_PROVIDER')) { $envValues['LLM_PROVIDER'] } else { 'mock' }
Write-Check INFO ("Provider：ASR={0}，LLM={1}" -f $asrProvider, $llmProvider)

$libraryEnabledValue = if ($envValues.ContainsKey('MILESTONE_LIBRARY_ENABLED')) {
  $envValues['MILESTONE_LIBRARY_ENABLED']
} else {
  'true'
}
$libraryEnabled = $libraryEnabledValue -notmatch '^(?:false|0|no|off)$'
$libraryDirectory = if ($envValues['MILESTONE_LIBRARY_DIR']) {
  $envValues['MILESTONE_LIBRARY_DIR']
} else {
  'D:/Milestone'
}
if (-not $libraryEnabled) {
  Write-Check INFO 'Milestone 外部学习资料扫描已通过环境变量关闭。'
} elseif (-not (Test-Path -LiteralPath $libraryDirectory -PathType Container)) {
  Write-Check WARN ("Milestone 外部学习资料目录不存在：{0}；本次只会加载项目内知识库。" -f $libraryDirectory)
} else {
  try {
    $libraryFileCount = @(Get-ChildItem -LiteralPath $libraryDirectory -Recurse -File -Force -ErrorAction Stop).Count
    Write-Check OK ("Milestone 外部资料目录可读：{0}（{1} 个文件；启动时仍会做隐私和用途过滤）" -f $libraryDirectory, $libraryFileCount)
  } catch {
    Write-Check WARN ("Milestone 外部资料目录无法完整扫描：{0}" -f $_.Exception.Message)
  }
}

if ($asrProvider -eq 'tencent') {
  if (-not $envValues['TENCENT_SECRET_ID'] -or -not $envValues['TENCENT_SECRET_KEY']) {
    Write-Check ERROR 'ASR_PROVIDER=tencent，但腾讯云 SecretId/SecretKey 未完整填写。'
  } else {
    Write-Check OK '腾讯云 ASR 密钥项已填写（值已隐藏）。'
  }
}
if ($llmProvider -eq 'openai-compatible') {
  if (-not $envValues['LLM_API_KEY'] -or -not $envValues['LLM_MODEL']) {
    Write-Check ERROR 'LLM_PROVIDER=openai-compatible，但 API Key/模型名未完整填写。'
  } else {
    Write-Check OK '文字模型密钥和模型名已填写（值已隐藏）。'
  }
}

$ffmpegSetting = if ($envValues['FFMPEG_PATH']) { $envValues['FFMPEG_PATH'] } else { 'ffmpeg' }
$ffprobeSetting = if ($envValues['FFPROBE_PATH']) { $envValues['FFPROBE_PATH'] } else { 'ffprobe' }
$ffmpegResolved = Resolve-Executable $ffmpegSetting
$ffprobeResolved = Resolve-Executable $ffprobeSetting
if ($ffmpegResolved -and $ffprobeResolved) {
  Write-Check OK ("FFmpeg：{0}" -f $ffmpegResolved)
  Write-Check OK ("FFprobe：{0}" -f $ffprobeResolved)
} elseif ($asrProvider -eq 'tencent') {
  Write-Check ERROR '真实语音模式需要 FFmpeg 和 FFprobe；当前未找到。'
} else {
  Write-Check WARN '未找到 FFmpeg/FFprobe；Mock 语音可运行，真实腾讯云语音路线不可用。'
}

$databaseUrl = if ($envValues['DATABASE_URL']) { $envValues['DATABASE_URL'] } else { 'file:../data/milestone.db' }
if ($databaseUrl.StartsWith('file:')) {
  $databaseValue = $databaseUrl.Substring(5)
  $databasePath = if ([System.IO.Path]::IsPathRooted($databaseValue)) {
    [System.IO.Path]::GetFullPath($databaseValue)
  } else {
    [System.IO.Path]::GetFullPath((Join-Path (Join-Path $projectRoot 'prisma') $databaseValue))
  }
  if (Test-Path -LiteralPath $databasePath -PathType Leaf) {
    Write-Check OK ("SQLite 数据库：{0}" -f $databasePath)
  } else {
    Write-Check WARN ("SQLite 数据库尚未创建：{0}；运行 npm run db:setup。" -f $databasePath)
  }
} else {
  Write-Check ERROR '第一版只支持 file: 开头的 SQLite DATABASE_URL。'
}

$wsPort = if ($envValues['ONEBOT_WS_PORT']) { [int]$envValues['ONEBOT_WS_PORT'] } else { 6100 }
if (Test-ListeningPort $wsPort) {
  Write-Check WARN ("反向 WebSocket 端口 {0} 已被占用；可能是机器人已启动，也可能存在冲突。" -f $wsPort)
} else {
  Write-Check OK ("反向 WebSocket 端口 {0} 当前可用。" -f $wsPort)
}

$httpBase = if ($envValues['ONEBOT_HTTP_BASE_URL']) { $envValues['ONEBOT_HTTP_BASE_URL'] } else { 'http://127.0.0.1:3000' }
try {
  $httpUri = [Uri]$httpBase
  $httpPort = if ($httpUri.IsDefaultPort) { if ($httpUri.Scheme -eq 'https') { 443 } else { 80 } } else { $httpUri.Port }
  if (Test-ListeningPort $httpPort) {
    Write-Check OK ("NapCat HTTP API 端口 {0} 正在监听。" -f $httpPort)
  } else {
    Write-Check WARN ("NapCat HTTP API 端口 {0} 未监听；启动 NapCat 并启用 HTTP 服务端后再真机联调。" -f $httpPort)
  }
} catch {
  Write-Check ERROR 'ONEBOT_HTTP_BASE_URL 不是有效 URL。'
}

Write-Host ''
Write-Host ("检查完成：{0} 个错误，{1} 个警告。" -f $errors.Count, $warnings.Count)
if ($errors.Count -gt 0 -or ($Strict -and $warnings.Count -gt 0)) { exit 1 }
exit 0
