[CmdletBinding()]
param(
  [string]$Installer = '',
  [string]$InstallDir = '',
  [string]$BackupRoot = '',
  [string]$InstallerSha256 = '',
  [switch]$NoInstall
)

# 黑猫 NSIS 升级。目标目录通过 -InstallDir 或 XUESHU_INSTALL_DIR 显式指定。
# 独立数据根由应用维护，绝不自动还原旧 data。
# -NoInstall 只备份安装目录内的历史 data，要求应用已自行退出，不会关闭任何进程。
# 历史 data 尚在安装目录内时拒绝安装：先用应用迁移并核验，再由用户归档该目录。
$ErrorActionPreference = 'Stop'
if (-not $InstallDir) { $InstallDir = [string]$env:XUESHU_INSTALL_DIR }
if (-not $InstallDir) { throw '请通过 -InstallDir 或 XUESHU_INSTALL_DIR 指定当前安装目录' }

function Get-AbsolutePath([string]$Value) {
  if ($Value -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)' -or $Value -match '["\r\n]') {
    throw "必须提供不含引号或换行的绝对路径：$Value"
  }
  $full = [IO.Path]::GetFullPath($Value)
  if ($full -eq [IO.Path]::GetPathRoot($full)) { return $full }
  return $full.TrimEnd('\', '/')
}

function Test-InsidePath([string]$Child, [string]$Parent) {
  return $Child.Equals($Parent, [StringComparison]::OrdinalIgnoreCase) -or
    $Child.StartsWith($Parent.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Assert-NoReparsePath([string]$Path) {
  $cursor = $Path
  while ($cursor) {
    if (Test-Path -LiteralPath $cursor) {
      $item = Get-Item -LiteralPath $cursor -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "拒绝符号链接或目录联接：$cursor"
      }
    }
    $parent = [IO.Path]::GetDirectoryName($cursor)
    if ($parent -eq $cursor) { break }
    $cursor = $parent
  }
}

function Get-FileIdentity([string]$Path) {
  return (Get-Item -LiteralPath $Path -Force).VersionInfo
}

function Get-VerifiedInstaller([string]$Requested, [string]$ExpectedHash) {
  if (-not $Requested) {
    $dist = Join-Path $PSScriptRoot '..\dist'
    $candidates = @(Get-ChildItem -LiteralPath $dist -File -Filter '黑猫-Setup-*.exe' |
      Where-Object { $_.Name -match '^黑猫-Setup-\d+\.\d+\.\d+\.exe$' } |
      Sort-Object { [version]($_.BaseName.Substring('黑猫-Setup-'.Length)) } -Descending)
    if ($candidates.Count -eq 0) { throw '找不到黑猫安装包，请用 -Installer 指定路径' }
    $Requested = $candidates[0].FullName
  }
  $package = Get-AbsolutePath $Requested
  Assert-NoReparsePath $package
  if (-not (Test-Path -LiteralPath $package -PathType Leaf)) { throw "安装包不存在：$package" }
  $name = [IO.Path]::GetFileName($package)
  if ($name -notmatch '^黑猫-Setup-(\d+\.\d+\.\d+)\.exe$') { throw '安装包名称不符合 黑猫-Setup-x.y.z.exe' }
  $version = $Matches[1]
  $identity = Get-FileIdentity $package
  if ($identity.ProductName -ne '黑猫' -or $identity.ProductVersion -notmatch ('^' + [regex]::Escape($version) + '(?:\.0)?$')) {
    throw '安装包产品名或版本资源与文件名不一致'
  }
  $hash = (Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash
  if ($ExpectedHash -and ($ExpectedHash -notmatch '^[a-fA-F0-9]{64}$' -or $hash -ne $ExpectedHash)) {
    throw '安装包 SHA256 不匹配'
  }
  Write-Host "安装包：$package；版本：$version；SHA256：$hash"
  # 版本资源用于防止选错包；需要可信来源认证时由调用者传入已知 SHA256。
  return [pscustomobject]@{ Path = $package; Version = $version; Hash = $hash }
}

function Get-DataPlan([string]$Target) {
  $appData = $env:APPDATA
  if (-not $appData) { $appData = [Environment]::GetFolderPath('ApplicationData') }
  $local = $env:LOCALAPPDATA
  if (-not $local) { $local = [Environment]::GetFolderPath('LocalApplicationData') }
  $pointer = Join-Path (Join-Path $appData '黑猫') 'data-path.txt'
  Assert-NoReparsePath $pointer
  $saved = ''
  if (Test-Path -LiteralPath $pointer -PathType Leaf) {
    if ((Get-Item -LiteralPath $pointer).Length -gt 32768) { throw '数据指针过大，拒绝继续' }
    $saved = [IO.File]::ReadAllText($pointer).TrimStart([char]0xFEFF).Trim()
  }
  $active = ''
  if ($saved) {
    try { $active = Get-AbsolutePath $saved } catch { $active = '' }
    if ($active -and (Test-InsidePath $active $Target)) { $active = '' }
  }
  if (-not $active) {
    $configuredDefault = [string]$env:XUESHU_DEFAULT_DATA_ROOT
    if ($configuredDefault) {
      try { $active = Get-AbsolutePath $configuredDefault } catch { $active = '' }
    }
    if (-not $active) { $active = Join-Path $local '黑猫\data' }
  }
  $active = Get-AbsolutePath $active
  Assert-NoReparsePath $active
  # 与 paths.ts 一致忽略安装目录内的旧指针；任何实际根与安装树重叠仍然安全失败。
  if ((Test-InsidePath $active $Target) -or (Test-InsidePath $Target $active)) {
    throw '独立数据根与安装目录重叠，拒绝安装或备份'
  }
  return [pscustomobject]@{ Pointer = $pointer; Active = $active; Legacy = (Join-Path $Target 'data') }
}

function Get-TargetExecutables([string]$Target) {
  foreach ($name in @('黑猫', '学术工作台')) {
    $path = Join-Path $Target ($name + '.exe')
    Assert-NoReparsePath $path
    if (Test-Path -LiteralPath $path -PathType Leaf) {
      if ((Get-FileIdentity $path).ProductName -ne $name) { throw "目标 exe 产品标识不符：$path" }
      $path
    }
  }
}

function Get-TargetProcesses([string[]]$Executables) {
  foreach ($process in @(Get-Process -ErrorAction Stop)) {
    if ($process.ProcessName -notin @('黑猫', '学术工作台')) { continue }
    try { $path = $process.Path } catch { throw '无法核验同名进程的 exe 路径，未关闭任何未确认的进程' }
    if (-not $path) { throw '同名进程的 exe 路径不可读，拒绝继续' }
    if ($Executables -contains $path) { $process }
  }
}

function Stop-TargetProcesses([string[]]$Executables) {
  $processes = @(Get-TargetProcesses $Executables)
  foreach ($process in $processes) {
    if ($process.HasExited) { continue }
    if ($Executables -notcontains $process.Path) { throw '目标进程路径发生变化，拒绝关闭' }
    $null = $process.CloseMainWindow()
    if (-not $process.WaitForExit(5000)) {
      if ($Executables -notcontains $process.Path) { throw '目标进程路径发生变化，拒绝强制关闭' }
      # 使用已核验的 Process 实例，避免按名称批量终止或按重用的 PID 误杀。
      $process.Kill()
      if (-not $process.WaitForExit(10000)) { throw '目标进程未退出，拒绝安装' }
    }
  }
  if (@(Get-TargetProcesses $Executables).Count -ne 0) { throw '目标进程仍在运行，拒绝安装' }
}

function Get-TreeManifest([string]$Root) {
  Assert-NoReparsePath $Root
  $queue = New-Object 'System.Collections.Generic.Queue[string]'
  $queue.Enqueue($Root)
  $entries = @()
  while ($queue.Count -gt 0) {
    foreach ($item in @(Get-ChildItem -LiteralPath $queue.Dequeue() -Force)) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '历史 data 包含链接，拒绝备份' }
      $relative = $item.FullName.Substring($Root.Length).TrimStart('\')
      if ($item.PSIsContainer) {
        $entries += "D|$relative"
        $queue.Enqueue($item.FullName)
      } else {
        $hash = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
        $entries += "F|$relative|$($item.Length)|$hash"
      }
    }
  }
  return @($entries | Sort-Object)
}

function Invoke-BackupCopy([string]$Source, [string]$Destination) {
  $robocopy = Join-Path $env:SystemRoot 'System32\robocopy.exe'
  & $robocopy $Source $Destination /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /SL /NFL /NDL /NJH /NJS /NP | Out-Null
  return $LASTEXITCODE
}

function Backup-LegacyData([string]$Source, [string]$Root) {
  $before = @(Get-TreeManifest $Source)
  $backup = Join-Path $Root ((Get-Date -Format 'yyyy-MM-dd-HHmmss-fff') + '-' + [guid]::NewGuid().ToString('N'))
  $destination = Join-Path $backup 'data'
  $null = New-Item -ItemType Directory -Path $destination
  Write-Host "历史 data 备份：$backup（无 backup-result.json 表示未完成）"
  $code = Invoke-BackupCopy $Source $destination
  if ($null -eq $code -or $code -lt 0 -or $code -ge 8) { throw "robocopy 失败，退出码：$code；未完成备份：$backup" }
  $after = @(Get-TreeManifest $Source)
  $copied = @(Get-TreeManifest $destination)
  if (($before -join "`n") -cne ($after -join "`n") -or ($before -join "`n") -cne ($copied -join "`n")) {
    throw "备份内容校验失败或源目录变化；未完成备份：$backup"
  }
  $result = [ordered]@{
    Status = 'verified'; Source = $Source; Backup = $destination; RobocopyExitCode = $code
    VerifiedAt = [DateTime]::UtcNow.ToString('o'); Entries = $copied
  }
  $pending = Join-Path $backup 'backup-result.pending.json'
  $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $pending -Encoding UTF8
  Move-Item -LiteralPath $pending -Destination (Join-Path $backup 'backup-result.json')
  Write-Host "备份校验通过：$($copied.Count) 个文件/目录条目；robocopy=$code"
  return $backup
}

function Invoke-BlackCatUpgrade {
  # 必须先验证安装包，才允许检查/关闭应用。NoInstall 完全跳过安装器及关闭逻辑。
  $package = $null
  if (-not $NoInstall) { $package = Get-VerifiedInstaller $Installer $InstallerSha256 }
  $target = Get-AbsolutePath $InstallDir
  if ($target.TrimEnd('\') -eq [IO.Path]::GetPathRoot($target).TrimEnd('\')) { throw '拒绝把盘符或共享根目录作为安装目录' }
  Assert-NoReparsePath $target
  $plan = Get-DataPlan $target
  Write-Host "独立数据根：$($plan.Active)（仅识别路径，不备份、不还原、不覆盖）"
  Write-Host "数据指针：$($plan.Pointer)（不修改）"
  if ($package -and (Test-InsidePath $package.Path $target)) { throw '安装包不能放在将被覆盖的安装目录内' }
  $executables = @(Get-TargetExecutables $target)
  $hasLegacy = Test-Path -LiteralPath $plan.Legacy
  if ($hasLegacy) {
    if (-not (Test-Path -LiteralPath $plan.Legacy -PathType Container)) { throw '历史 data 不是目录' }
    Assert-NoReparsePath $plan.Legacy
    if (-not $NoInstall) {
      throw '安装目录内仍有历史 data，拒绝覆盖安装。先自行退出应用并用 -NoInstall 备份，再通过应用迁移并核验数据；确认后由用户归档旧 data。脚本不会自动还原或删除它。'
    }
    if (@(Get-TargetProcesses $executables).Count) { throw '-NoInstall 不关闭应用；请先自行退出目标应用，再备份历史 data' }
    $root = $BackupRoot
    if (-not $root) { $root = $target + '-data-backup' }
    $root = Get-AbsolutePath $root
    Assert-NoReparsePath $root
    foreach ($protected in @($target, $plan.Active)) {
      if ((Test-InsidePath $root $protected) -or (Test-InsidePath $protected $root)) { throw '备份目录必须与安装目录和独立数据根互不包含' }
    }
    $null = Backup-LegacyData $plan.Legacy $root
  }
  if ($NoInstall) {
    if (-not $hasLegacy) { Write-Host '没有安装目录内的历史 data；未创建备份。独立数据根请使用应用内备份。' }
    Write-Host '-NoInstall 完成：未关闭应用，未运行安装器。'
    return
  }
  Stop-TargetProcesses $executables
  # 防止准备期间安装包被替换，或应用退出时新建了历史 data。
  if ((Get-FileHash -LiteralPath $package.Path -Algorithm SHA256).Hash -ne $package.Hash) { throw '安装包在校验后发生变化' }
  if (Test-Path -LiteralPath $plan.Legacy) { throw '安装前出现历史 data，拒绝覆盖' }
  $process = Start-Process -FilePath $package.Path -ArgumentList @('/S', "/D=$target") -PassThru -Wait
  if ($null -eq $process -or $null -eq $process.ExitCode -or $process.ExitCode -ne 0) {
    throw "安装器未成功完成，退出码：$($process.ExitCode)"
  }
  $exe = Join-Path $target '黑猫.exe'
  Assert-NoReparsePath $exe
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw '安装器退出后未找到目标 黑猫.exe' }
  $installed = Get-FileIdentity $exe
  if ($installed.ProductName -ne '黑猫' -or $installed.ProductVersion -notmatch ('^' + [regex]::Escape($package.Version) + '(?:\.0)?$')) { throw '安装后 exe 的产品名或版本与安装包不一致' }
  Write-Host "安装完成，版本 $($installed.ProductVersion)；独立数据根未作旧式还原。"
}

try {
  Invoke-BlackCatUpgrade
  exit 0
} catch {
  [Console]::Error.WriteLine("黑猫升级失败：$($_.Exception.Message)")
  exit 1
}
