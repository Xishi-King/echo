param(
  [switch]$InitializeOnly
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $projectRoot

$npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCommand) { $npmCommand = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npmCommand) {
  throw '未找到 npm。请先安装 Node.js 20+，再重新运行本脚本。'
}

$envFile = Join-Path $projectRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) {
  Copy-Item -LiteralPath (Join-Path $projectRoot '.env.example') -Destination $envFile
  Write-Host '已从 .env.example 创建 .env。当前默认使用 Mock ASR 和本地课程回答器。' -ForegroundColor Yellow
}

if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'node_modules'))) {
  Write-Host '正在安装 npm 依赖……' -ForegroundColor Cyan
  & $npmCommand.Source install
  if ($LASTEXITCODE -ne 0) { throw 'npm install 失败。' }
}

Write-Host '正在生成 Prisma 客户端并初始化 SQLite……' -ForegroundColor Cyan
& $npmCommand.Source run db:setup
if ($LASTEXITCODE -ne 0) { throw '数据库初始化失败。' }

Write-Host '正在检查并重建课程知识索引……' -ForegroundColor Cyan
& $npmCommand.Source run kb:reindex
if ($LASTEXITCODE -ne 0) { throw '知识库索引失败。' }

Write-Host '正在检查环境……' -ForegroundColor Cyan
& (Join-Path $PSScriptRoot 'check-environment.ps1')
if ($LASTEXITCODE -ne 0) { throw '环境检查发现阻断性错误。' }

Write-Host ''
if ($InitializeOnly) {
  Write-Host '初始化与检查完成；按 -InitializeOnly 要求不启动常驻服务。' -ForegroundColor Green
  exit 0
}

Write-Host '启动开发服务。按 Ctrl+C 可安全停止机器人。' -ForegroundColor Green
& $npmCommand.Source run dev
exit $LASTEXITCODE
