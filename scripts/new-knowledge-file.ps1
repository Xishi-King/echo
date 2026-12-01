param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('M1', 'M2', 'M3', 'M4', 'M5')]
    [string]$Level,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$Lesson,

    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$FileName,

    [ValidateSet('text', 'vocabulary', 'grammar', 'expression', 'translation', 'homework', 'free-talk')]
    [string]$Type = 'text',

    [string]$Section = 'lesson-overview',

    [string[]]$Tags = @()
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$knowledgeRoot = Join-Path $projectRoot 'knowledge'
$baseName = if ($FileName.EndsWith('.md', [System.StringComparison]::OrdinalIgnoreCase)) {
    $FileName.Substring(0, $FileName.Length - 3)
} else {
    $FileName
}

if ($baseName -notmatch '^[a-z0-9][a-z0-9-]*$') {
    throw 'FileName 只能使用小写英文字母、数字和短横线，例如 asking-for-clarification.md。'
}

$targetDirectory = Join-Path $knowledgeRoot $Level
$targetPath = Join-Path $targetDirectory ($baseName + '.md')
if (Test-Path -LiteralPath $targetPath) {
    throw "文件已存在，不会覆盖：$targetPath"
}

[System.IO.Directory]::CreateDirectory($targetDirectory) | Out-Null

function ConvertTo-YamlDoubleQuotedValue {
    param([string]$Value)
    return $Value.Replace('\', '\\').Replace('"', '\"')
}

$lessonValue = ConvertTo-YamlDoubleQuotedValue $Lesson
$allTags = @($Lesson, $Level) + $Tags | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique
$tagLines = ($allTags | ForEach-Object {
    '  - "' + (ConvertTo-YamlDoubleQuotedValue $_.Trim()) + '"'
}) -join "`n"

$template = @"
---
level: $Level
lesson: "$lessonValue"
section: $Section
type: $Type
version: 1
active: false
sourceKind: curated
priority: 1
tags:
$tagLines
---

# $Lesson

## Definition / 中文释义

Part of speech: 请填写词性。

English definition: 请粘贴经过确认的英文释义。

Chinese meaning: 请填写经过确认的中文意思。

## Pronunciation and word family / 发音与词形

American pronunciation: 请填写经过确认的美式音标。

Main stress: 请填写重音位置。

Related verb: 请填写相关动词；没有时删除这一行。

Related verb meaning: 请填写相关动词的中文意思；没有时删除这一行。

## Example / 例句

English example: 请填写经过确认的课程例句。

Chinese translation: 请填写例句中文翻译。

Usage: 请填写课程资料支持的用法；没有时删除这一行。

## Useful expression / 重点表达

Expression: 请填写课程中的重点短语；没有时删除这一小节。

Meaning: 请填写短语的意思。

Course expression: 请填写课程中的原句或搭配。

## Grammar / 语法

Grammar rule: 请填写经过确认的语法规则；没有时删除这一小节。

Pattern: 请填写句型结构。

Grammar example: 请填写语法例句。

## Course text / 课程正文

Course text: 请按原有段落粘贴经过确认的课程正文。较长正文请拆成多个文件或小节。

## Free Talk / 口语练习

Prompt: 请填写经过确认的 Free Talk 题目；没有时删除这一小节。

## Homework / 作业

Homework: 只有课程已明确规定时才填写；否则删除整个作业小节。
"@

[System.IO.File]::WriteAllText(
    $targetPath,
    $template,
    [System.Text.UTF8Encoding]::new($false)
)

Write-Host '[OK] 已创建知识文件模板：' -ForegroundColor Green
Write-Host $targetPath
Write-Host '模板默认 active: false。填写并核对内容后改成 active: true，再运行 npm run kb:reindex。' -ForegroundColor Yellow
