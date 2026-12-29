# prun 一键安装脚本（Windows PowerShell）
# 支持多镜像源自动回退、零 GitHub API 限流发现与 SHA-256 完整性校验。
#
# 可选环境变量：
#   $env:PRUN_VERSION        指定安装版本 tag（例如 v0.1.0），默认 latest
#   $env:PRUN_INSTALL_DIR    安装目录，默认 "$env:LOCALAPPDATA\prun\bin"
#   $env:PRUN_UPDATE_MIRROR  自定义镜像前缀（逗号分隔）
#   $env:PRUN_UPDATE_DIRECT  设为 "1" 强制仅走 GitHub 官方直连

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 的进度条会显著拖慢 Invoke-WebRequest 下载；统一关闭进度显示。
$ProgressPreference = 'SilentlyContinue'

$Repo = if ($env:PRUN_REPO) { $env:PRUN_REPO } else { 'xiaojueshi/prun' }
$InstallDir = if ($env:PRUN_INSTALL_DIR) { $env:PRUN_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'prun\bin' }
$RequestedVersion = if ($env:PRUN_VERSION) { $env:PRUN_VERSION } else { 'latest' }
$Asset = 'prun-windows-x64.zip'

function Get-Mirrors {
  if ($env:PRUN_UPDATE_DIRECT -eq '1' -or $env:PRUN_UPDATE_DIRECT -eq 'true') {
    return @('direct')
  }
  if ($env:PRUN_UPDATE_MIRROR) {
    $list = @()
    foreach ($item in $env:PRUN_UPDATE_MIRROR.Split(',')) {
      $trimmed = $item.Trim().TrimEnd('/')
      if ($trimmed) { $list += $trimmed }
    }
    $list += 'direct'
    return $list
  }
  return @(
    'direct',
    'https://gh-proxy.org',
    'https://gh-proxy.com',
    'https://hk.gh-proxy.com'
  )
}

function ConvertTo-Text([object]$Content) {
  # Windows PowerShell 5.1 对 application/octet-stream 响应的 .Content 是 byte[]；
  # PowerShell 7 则是 string，需分别处理，否则 -split 会把字节数组按数值拆分导致解析失败。
  if ($Content -is [byte[]]) { return [System.Text.Encoding]::UTF8.GetString($Content) }
  if ($null -eq $Content) { return '' }
  return [string]$Content
}

function Build-MirroredUrl([string]$RawUrl, [string]$Mirror) {
  if ($Mirror -eq 'direct') { return $RawUrl }
  if ($Mirror.Contains('{url}')) { return $Mirror.Replace('{url}', $RawUrl) }
  return "$($Mirror.TrimEnd('/'))/$RawUrl"
}

if ($RequestedVersion -eq 'latest') {
  $SumsRawUrl = "https://github.com/$Repo/releases/latest/download/SHA256SUMS.txt"
  $AssetRawUrl = "https://github.com/$Repo/releases/latest/download/$Asset"
} else {
  $Tag = if ($RequestedVersion.StartsWith('v')) { $RequestedVersion } else { "v$RequestedVersion" }
  $SumsRawUrl = "https://github.com/$Repo/releases/download/$Tag/SHA256SUMS.txt"
  $AssetRawUrl = "https://github.com/$Repo/releases/download/$Tag/$Asset"
}

$Mirrors = Get-Mirrors
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("prun-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
  $ExpectedSha = $null
  $WorkingMirror = $null

  Write-Host "正在获取 prun (windows-x64, $RequestedVersion) 校验清单…"
  foreach ($m in $Mirrors) {
    $url = Build-MirroredUrl $SumsRawUrl $m
    try {
      $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 15
      $contentText = ConvertTo-Text $resp.Content
      foreach ($line in ($contentText -split "`r?`n")) {
        if ($line -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
          $fileName = [System.IO.Path]::GetFileName($Matches[2].Trim())
          if ($fileName -eq $Asset) {
            $ExpectedSha = $Matches[1].ToLowerInvariant()
            $WorkingMirror = $m
            break
          }
        }
      }
      if ($ExpectedSha) { break }
    } catch {
      continue
    }
  }

  if (-not $ExpectedSha) {
    throw "无法从任何镜像源获取 $Asset 的 SHA256SUMS.txt，请检查网络或设置 `$env:PRUN_UPDATE_DIRECT='1'"
  }

  $DownloadMirrors = @($WorkingMirror) + ($Mirrors | Where-Object { $_ -ne $WorkingMirror })
  $ArchivePath = Join-Path $TempDir $Asset
  $Downloaded = $false

  foreach ($m in $DownloadMirrors) {
    $url = Build-MirroredUrl $AssetRawUrl $m
    Write-Host "正在通过 $m 下载 $Asset…"
    try {
      Invoke-WebRequest -Uri $url -OutFile $ArchivePath -UseBasicParsing -TimeoutSec 180
      $actualSha = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($actualSha -eq $ExpectedSha) {
        $Downloaded = $true
        break
      }
      Write-Warning "来自 $m 的安装包 SHA-256 不匹配，切换下一个镜像重试…"
      Remove-Item -Path $ArchivePath -Force -ErrorAction SilentlyContinue
    } catch {
      Remove-Item -Path $ArchivePath -Force -ErrorAction SilentlyContinue
      continue
    }
  }

  if (-not $Downloaded) {
    throw "下载或校验 $Asset 失败"
  }

  Write-Host "SHA-256 校验通过（$($ExpectedSha.Substring(0, 12))…），正在安装到 $InstallDir\prun.exe…"
  $ExtractDir = Join-Path $TempDir 'extract'
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractDir -Force

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $TargetExe = Join-Path $InstallDir 'prun.exe'
  $OldExe = "$TargetExe.old"
  if (Test-Path $OldExe) { Remove-Item -Path $OldExe -Force -ErrorAction SilentlyContinue }
  if (Test-Path $TargetExe) { Move-Item -Path $TargetExe -Destination $OldExe -Force }
  Copy-Item -Path (Join-Path $ExtractDir 'prun.exe') -Destination $TargetExe -Force
  Remove-Item -Path $OldExe -Force -ErrorAction SilentlyContinue

  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $UserPath -or -not ($UserPath.Split(';') -contains $InstallDir)) {
    $NewPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
    [Environment]::SetEnvironmentVariable('Path', $NewPath, 'User')
    Write-Host "已将 $InstallDir 添加到当前用户 PATH（重新打开终端后生效）"
  }

  $ver = & $TargetExe --version
  if ($LASTEXITCODE -ne 0 -or -not $ver) {
    throw "安装后自检失败：$TargetExe --version 返回异常（exit=$LASTEXITCODE），请确认安装包与系统架构匹配"
  }
  Write-Host "安装成功：$ver -> $TargetExe"
} finally {
  Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
