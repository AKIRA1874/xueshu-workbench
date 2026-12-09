$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$scriptPath = Join-Path $PSScriptRoot '..\scripts\install.ps1'
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
# 仅加载函数 AST；绝不执行安装脚本的入口或 exit。所有进程/安装器调用均由下面的 mock 接管。
foreach ($statement in $ast.EndBlock.Statements) {
  if ($statement -is [Management.Automation.Language.FunctionDefinitionAst]) {
    # AST 重建的脚本块没有源文件路径；显式保留被测脚本的 PSScriptRoot 语义。
    $sourceRoot = "'" + ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($scriptPath))).Replace("'", "''") + "'"
    . ([scriptblock]::Create($statement.Extent.Text.Replace('$PSScriptRoot', $sourceRoot)))
  }
}
$realBackupCopy = ${function:Invoke-BackupCopy}
$realDataPlan = ${function:Get-DataPlan}
$realStop = ${function:Stop-TargetProcesses}
$realVerifiedInstaller = ${function:Get-VerifiedInstaller}
$realTargetProcesses = ${function:Get-TargetProcesses}
$realManifest = ${function:Get-TreeManifest}
$root = Join-Path ([IO.Path]::GetTempPath()) ('heimao-install-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$savedAppData = $env:APPDATA
$savedLocalAppData = $env:LOCALAPPDATA
$env:APPDATA = Join-Path $root 'appdata'
$env:LOCALAPPDATA = Join-Path $root 'localappdata'
$script:passed = 0

function Assert-True($Value, [string]$Message) { if (-not $Value) { throw "断言失败：$Message" } }
function Assert-Throws([scriptblock]$Action, [string]$Pattern) {
  $errorText = ''
  try { & $Action } catch { $errorText = $_.Exception.Message }
  Assert-True ($errorText -match $Pattern) "预期错误 $Pattern，实际 $errorText"
}
function Test-Case([string]$Name, [scriptblock]$Action) {
  & $Action
  $script:passed++
  Write-Host "PASS $Name"
}
function Reset-Fixture {
  $script:InstallDir = Join-Path $root ('app-' + [guid]::NewGuid().ToString('N'))
  $script:BackupRoot = Join-Path $root ('backup-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $InstallDir
  $pointer = Join-Path $env:APPDATA '黑猫\data-path.txt'
  $null = New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($pointer)) -Force
  [IO.File]::WriteAllText($pointer, (Join-Path $root 'isolated-modern-data'))
  $script:Installer = Join-Path $root '黑猫-Setup-1.2.3.exe'
  [IO.File]::WriteAllText($Installer, 'synthetic installer - never executed')
  $script:InstallerSha256 = ''
  $script:NoInstall = $false
  $script:processes = @()
  $script:started = 0
  $script:stopped = 0
  $script:copyCode = 1
  $script:installerExit = 0
  $script:installedProduct = '黑猫'
  $script:installedVersion = '1.2.3'
  $script:skipExe = $false
  $script:identityProduct = '黑猫'
  $script:identityVersion = '1.2.3'
  Set-Item function:script:Get-VerifiedInstaller $realVerifiedInstaller
  Set-Item function:script:Get-DataPlan $realDataPlan
  Set-Item function:script:Stop-TargetProcesses $realStop
  Set-Item function:script:Get-TargetProcesses $realTargetProcesses
  Set-Item function:script:Get-TreeManifest $realManifest
  Set-Item function:script:Invoke-BackupCopy $mockBackupCopy
}
function Get-FileIdentity([string]$Path) {
  if ($Path -eq $script:Installer) { return [pscustomobject]@{ProductName=$script:identityProduct;ProductVersion=$script:identityVersion} }
  return [pscustomobject]@{ProductName=$script:installedProduct;ProductVersion=$script:installedVersion}
}
function Get-Process { return $script:processes }
function Start-Process {
  param($FilePath, $ArgumentList, [switch]$PassThru, [switch]$Wait)
  $script:started++
  Assert-True ($FilePath -eq $script:Installer) '只执行已验证的安装包'
  Assert-True ($ArgumentList[0] -eq '/S' -and $ArgumentList[1] -eq "/D=$script:InstallDir") 'NSIS /D 最后且包含完整目标路径'
  if (-not $script:skipExe) { [IO.File]::WriteAllText((Join-Path $script:InstallDir '黑猫.exe'), 'synthetic exe') }
  return [pscustomobject]@{ExitCode=$script:installerExit}
}
function Invoke-BackupCopy([string]$Source, [string]$Destination) {
  if ($script:copyCode -lt 8) { Get-ChildItem -LiteralPath $Source -Force | Copy-Item -Destination $Destination -Recurse -Force }
  return $script:copyCode
}
function New-FakeProcess([string]$Path, [bool]$Graceful = $true, [bool]$CanExit = $true) {
  $p = [pscustomobject]@{ Path=$Path; ProcessName='黑猫'; HasExited=$false; Graceful=$Graceful; CanExit=$CanExit; CloseCount=0; KillCount=0 }
  $p | Add-Member ScriptMethod CloseMainWindow { $this.CloseCount++; if ($this.Graceful) { $this.HasExited=$true }; return $this.Graceful }
  $p | Add-Member ScriptMethod WaitForExit { param($ms) return $this.HasExited }
  $p | Add-Member ScriptMethod Kill { $this.KillCount++; if ($this.CanExit) { $this.HasExited=$true } }
  return $p
}

$mockBackupCopy = ${function:Invoke-BackupCopy}

try {
  Test-Case 'PowerShell 语法解析且入口未运行' { Assert-True ($parseErrors.Count -eq 0 -and $null -eq $script:started) '只加载函数' }
  Test-Case '安装包缺失先失败，未访问进程或安装器' {
    Reset-Fixture
    $Installer = Join-Path $root 'missing.exe'
    function Get-TargetProcesses { throw '不应查询进程' }
    Assert-Throws { Invoke-BlackCatUpgrade } '安装包不存在'
    Assert-True ($started -eq 0) '未执行安装器'
  }
  Test-Case '安装包名称、产品资源、版本、SHA256 均校验' {
    Reset-Fixture
    $bad = Join-Path $root '学术工作台-Setup-1.2.3.exe'
    [IO.File]::WriteAllText($bad, 'old')
    Assert-Throws { Get-VerifiedInstaller $bad '' } '安装包名称'
    $script:identityProduct = '其他应用'
    Assert-Throws { Get-VerifiedInstaller $Installer '' } '产品名或版本'
    $script:identityProduct = '黑猫'; $script:identityVersion = '9.9.9'
    Assert-Throws { Get-VerifiedInstaller $Installer '' } '产品名或版本'
    $script:identityVersion = '1.2.3'
    Assert-Throws { Get-VerifiedInstaller $Installer ('0' * 64) } 'SHA256'
    $script:identityVersion = '1.2.3.0'
    $verified = Get-VerifiedInstaller $Installer ''
    Assert-True ($verified.Version -eq '1.2.3') 'Windows PE 的 .0 四段 ProductVersion 与安装包版本一致'
    $script:identityVersion = '1.2.3'
    $verified = Get-VerifiedInstaller $Installer (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash
    Assert-True ($verified.Version -eq '1.2.3') '有效包被接受'
  }
  Test-Case '默认发现按语义版本选择包，不使用旧产品名或修改时间' {
    Reset-Fixture
    $older = $Installer
    $script:Installer = Join-Path $root '黑猫-Setup-1.10.0.exe'
    [IO.File]::WriteAllText($Installer, 'synthetic-newer')
    $script:identityVersion = '1.10.0'
    function Get-ChildItem {
      param($LiteralPath, [switch]$File, $Filter)
      Assert-True ($Filter -eq '黑猫-Setup-*.exe') '只发现黑猫安装包'
      return @([pscustomobject]@{ Name='黑猫-Setup-1.2.3.exe'; BaseName='黑猫-Setup-1.2.3'; FullName=$older },
        [pscustomobject]@{ Name='黑猫-Setup-1.10.0.exe'; BaseName='黑猫-Setup-1.10.0'; FullName=$script:Installer })
    }
    $selected = Get-VerifiedInstaller '' ''
    Assert-True ($selected.Version -eq '1.10.0') '1.10.0 高于 1.2.3'
  }
  Test-Case '安装目录内安装包先拒绝，不关闭应用' {
    Reset-Fixture
    $Installer = Join-Path $InstallDir '黑猫-Setup-1.2.3.exe'
    [IO.File]::WriteAllText($Installer, 'synthetic installer')
    Assert-Throws { Invoke-BlackCatUpgrade } '安装包不能放在'
    Assert-True ($started -eq 0) '未执行安装'
  }
  Test-Case 'NoInstall 无旧 data 时跳过包校验与所有进程操作' {
    Reset-Fixture
    $NoInstall = $true; $Installer = 'missing'
    function Get-VerifiedInstaller { throw '不应校验安装包' }
    function Get-TargetProcesses { throw '不应查询进程' }
    function Stop-TargetProcesses { throw '不应停止进程' }
    Invoke-BlackCatUpgrade
    Assert-True ($started -eq 0 -and -not (Test-Path -LiteralPath $BackupRoot)) '不安装、不创建伪备份'
  }
  Test-Case '安装内历史 data 阻止覆盖安装且保留内容' {
    Reset-Fixture
    $legacy = Join-Path $InstallDir 'data'
    $null = New-Item -ItemType Directory -Path $legacy
    [IO.File]::WriteAllText((Join-Path $legacy 'fixture.txt'), 'synthetic-data')
    function Stop-TargetProcesses { throw '不应停止进程' }
    Assert-Throws { Invoke-BlackCatUpgrade } '历史 data，拒绝覆盖安装'
    Assert-True ($started -eq 0 -and (Test-Path -LiteralPath (Join-Path $legacy 'fixture.txt'))) '历史数据保留'
  }
  Test-Case '现有 exe 的产品标识错误时不关闭、不安装' {
    Reset-Fixture
    [IO.File]::WriteAllText((Join-Path $InstallDir '黑猫.exe'), 'unrelated synthetic exe')
    $script:installedProduct = 'other'
    function Stop-TargetProcesses { throw '不应关闭进程' }
    Assert-Throws { Invoke-BlackCatUpgrade } '目标 exe 产品标识不符'
    Assert-True ($started -eq 0) '未安装'
  }
  Test-Case '同名不同路径进程不入选；不可读路径安全失败' {
    Reset-Fixture
    $exe = Join-Path $InstallDir '黑猫.exe'
    $same = New-FakeProcess $exe
    $other = New-FakeProcess (Join-Path $root 'unrelated\黑猫.exe')
    $script:processes = @($same, $other)
    $selected = @(Get-TargetProcesses @($exe))
    Assert-True ($selected.Count -eq 1 -and $selected[0] -eq $same) '只选择完整目标路径'
    $other.Path = $null
    Assert-Throws { Get-TargetProcesses @($exe) } '路径不可读'
    Assert-True ($same.CloseCount -eq 0 -and $other.CloseCount -eq 0) '查询未停止任何进程'
  }
  Test-Case '目标进程按实例退出，其他同名实例未关闭' {
    Reset-Fixture
    $exe = Join-Path $InstallDir '黑猫.exe'
    $same = New-FakeProcess $exe $false
    $other = New-FakeProcess (Join-Path $root 'other\黑猫.exe')
    $script:processes = @($same, $other)
    function Get-TargetProcesses { param($Executables) $script:processes | Where-Object { -not $_.HasExited -and $_.Path -in $Executables } }
    Stop-TargetProcesses @($exe)
    Assert-True ($same.CloseCount -eq 1 -and $same.KillCount -eq 1 -and $other.CloseCount -eq 0 -and $other.KillCount -eq 0) '仅目标被关闭'
    $script:processes = @(New-FakeProcess $exe $false $false)
    Assert-Throws { Stop-TargetProcesses @($exe) } '未退出'
  }
  Test-Case 'NoInstall 活跃目标拒绝备份且不关闭' {
    Reset-Fixture
    $NoInstall = $true
    $null = New-Item -ItemType Directory -Path (Join-Path $InstallDir 'data')
    [IO.File]::WriteAllText((Join-Path $InstallDir '黑猫.exe'), 'synthetic exe')
    $p = New-FakeProcess (Join-Path $InstallDir '黑猫.exe')
    $script:processes = @($p)
    Assert-Throws { Invoke-BlackCatUpgrade } 'NoInstall 不关闭应用'
    Assert-True ($p.CloseCount -eq 0 -and $p.KillCount -eq 0 -and -not (Test-Path -LiteralPath $BackupRoot)) '没有关闭或备份'
  }
  Test-Case 'NoInstall 临时历史 data 备份有哈希校验结果且不还原' {
    Reset-Fixture
    $NoInstall = $true
    $legacy = Join-Path $InstallDir 'data'
    $null = New-Item -ItemType Directory -Path (Join-Path $legacy 'empty')
    [IO.File]::WriteAllText((Join-Path $legacy 'fixture.txt'), 'synthetic-content')
    Invoke-BlackCatUpgrade
    $backup = @(Get-ChildItem -LiteralPath $BackupRoot -Directory)
    Assert-True ($backup.Count -eq 1) '只有一份独立备份'
    $report = Get-Content -LiteralPath (Join-Path $backup[0].FullName 'backup-result.json') -Raw | ConvertFrom-Json
    Assert-True ($report.Status -eq 'verified' -and $report.Entries.Count -eq 2 -and $started -eq 0) '完成状态及文件目录均校验'
    Assert-True (([IO.File]::ReadAllText((Join-Path $legacy 'fixture.txt'))) -eq 'synthetic-content') '源内容不变'
  }
  Test-Case '真实 robocopy 仅复制隔离临时夹并校验空目录、隐藏文件' {
    Reset-Fixture
    $source = Join-Path $InstallDir 'data'
    $null = New-Item -ItemType Directory -Path (Join-Path $source 'empty')
    $hidden = Join-Path $source 'hidden.txt'
    [IO.File]::WriteAllText($hidden, 'synthetic-hidden-content')
    (Get-Item -LiteralPath $hidden).Attributes = [IO.FileAttributes]::Hidden
    Set-Item function:Invoke-BackupCopy $realBackupCopy
    try {
      $backup = Backup-LegacyData $source $BackupRoot
      Assert-True (Test-Path -LiteralPath (Join-Path $backup 'backup-result.json')) '真实复制后通过校验'
    } finally {
      function Invoke-BackupCopy([string]$Source, [string]$Destination) {
        if ($script:copyCode -lt 8) { Get-ChildItem -LiteralPath $Source -Force | Copy-Item -Destination $Destination -Recurse -Force }
        return $script:copyCode
      }
    }
  }
  Test-Case 'robocopy >=8 和内容不一致无成功标记，空数据可验证' {
    Reset-Fixture
    $source = Join-Path $InstallDir 'data'
    $null = New-Item -ItemType Directory -Path $source
    $script:copyCode = 8
    Assert-Throws { Backup-LegacyData $source $BackupRoot } 'robocopy 失败'
    Assert-True (@(Get-ChildItem -LiteralPath $BackupRoot -Recurse -Filter 'backup-result.json').Count -eq 0) '失败不报告成功'
    $script:copyCode = 0
    $emptyBackup = Backup-LegacyData $source $BackupRoot
    Assert-True (Test-Path -LiteralPath (Join-Path $emptyBackup 'backup-result.json')) '空目录可核验'
    [IO.File]::WriteAllText((Join-Path $source 'fixture.txt'), 'synthetic')
    function Invoke-BackupCopy { return 1 }
    Assert-Throws { Backup-LegacyData $source $BackupRoot } '内容校验失败'
  }
  Test-Case '指针仅解析路径，现代根与旧数据不发生还原覆盖' {
    Reset-Fixture
    $modern = Join-Path $root 'modern-data'
    $null = New-Item -ItemType Directory -Path $modern
    [IO.File]::WriteAllText((Join-Path $modern 'sentinel.txt'), 'modern-synthetic')
    $pointer = Join-Path $env:APPDATA '黑猫\data-path.txt'
    $null = New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($pointer)) -Force
    [IO.File]::WriteAllText($pointer, [char]0xFEFF + $modern)
    $plan = Get-DataPlan $InstallDir
    Assert-True ($plan.Active -eq $modern) 'BOM 指针与 paths.ts 一致'
    Invoke-BlackCatUpgrade
    Assert-True ($started -eq 1 -and ([IO.File]::ReadAllText((Join-Path $modern 'sentinel.txt'))) -eq 'modern-synthetic') '现代数据不变'
    Assert-True (([IO.File]::ReadAllText($pointer)).TrimStart([char]0xFEFF) -eq $modern) '指针不变'
    [IO.File]::WriteAllText($pointer, (Join-Path $InstallDir 'data'))
    Assert-True ((Get-DataPlan $InstallDir).Active -ne (Join-Path $InstallDir 'data')) '忽略安装内历史指针'
    [IO.File]::WriteAllText($pointer, 'relative-data')
    Assert-True ((Get-DataPlan $InstallDir).Active -ne 'relative-data') '相对指针回退'
    [IO.File]::WriteAllText($pointer, $root)
    Assert-Throws { Get-DataPlan $InstallDir } '重叠'
    Remove-Item -LiteralPath $pointer
  }
  Test-Case '无指针时使用显式配置的数据根' {
    Reset-Fixture
    $savedDefaultDataRoot = $env:XUESHU_DEFAULT_DATA_ROOT
    try {
      $configuredDataRoot = Join-Path $root 'configured-data'
      $env:XUESHU_DEFAULT_DATA_ROOT = $configuredDataRoot
      $pointer = Join-Path $env:APPDATA '黑猫\data-path.txt'
      Remove-Item -LiteralPath $pointer -Force
      $plan = Get-DataPlan $InstallDir
      Assert-True ($plan.Active -eq $configuredDataRoot) '安装脚本遵循显式默认数据根'
    } finally {
      $env:XUESHU_DEFAULT_DATA_ROOT = $savedDefaultDataRoot
    }
  }
  Test-Case '备份根不可与安装目录或现代根互相包含' {
    Reset-Fixture
    $NoInstall = $true
    $null = New-Item -ItemType Directory -Path (Join-Path $InstallDir 'data')
    foreach ($bad in @((Join-Path $InstallDir 'backup'), $root)) {
      $BackupRoot = $bad
      Assert-Throws { Invoke-BlackCatUpgrade } '互不包含'
    }
  }
  Test-Case '目录联接安全失败，不遍历联接目标' {
    Reset-Fixture
    $outside = Join-Path $root 'junction-target'
    $null = New-Item -ItemType Directory -Path $outside
    $link = Join-Path $InstallDir 'data'
    $null = New-Item -ItemType Junction -Path $link -Target $outside
    try { Assert-Throws { Get-TreeManifest $link } '目录联接' }
    finally { [IO.Directory]::Delete($link) }
  }
  Test-Case '独立数据指针不能通过目录联接指回安装树' {
    Reset-Fixture
    $link = Join-Path $root 'linked-modern-data'
    $null = New-Item -ItemType Junction -Path $link -Target $InstallDir
    $pointer = Join-Path $env:APPDATA '黑猫\data-path.txt'
    [IO.File]::WriteAllText($pointer, $link)
    try { Assert-Throws { Get-DataPlan $InstallDir } '目录联接' }
    finally { [IO.Directory]::Delete($link) }
  }
  Test-Case '安装器非零、缺失 exe、错误版本均失败；成功须验证目标 exe' {
    foreach ($scenario in @('exit', 'missing', 'version', 'product', 'ok')) {
      Reset-Fixture
      if ($scenario -eq 'exit') { $script:installerExit = 5 }
      if ($scenario -eq 'missing') { $script:skipExe = $true }
      if ($scenario -eq 'version') { $script:installedVersion = '0.0.1' }
      if ($scenario -eq 'product') { $script:installedProduct = 'other' }
      if ($scenario -eq 'ok') { Invoke-BlackCatUpgrade }
      else { Assert-Throws { Invoke-BlackCatUpgrade } '退出码|未找到|不一致' }
      Assert-True ($started -eq 1) '安装器只调用一次且全是 mock'
    }
  }
  Test-Case '脚本入口真实退出码：缺失安装包=1，NoInstall 无数据=0' {
    Reset-Fixture
    $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    try {
      $ErrorActionPreference = 'Continue' # Windows PowerShell 将原生 stderr 包装为非终止错误。
      & $ps -NoProfile -NonInteractive -File $scriptPath -Installer (Join-Path $root 'absent.exe') -InstallDir $InstallDir 2>$null | Out-Null
      $failureExit = $LASTEXITCODE
      & $ps -NoProfile -NonInteractive -File $scriptPath -NoInstall -InstallDir $InstallDir 2>$null | Out-Null
      $successExit = $LASTEXITCODE
    } finally { $ErrorActionPreference = 'Stop' }
    Assert-True ($failureExit -eq 1) '失败退出码为 1'
    Assert-True ($successExit -eq 0) 'NoInstall 无数据退出码为 0'
  }
  Write-Host "通过 $script:passed 项隔离测试；未执行真实安装器、未关闭真实进程、未备份真实数据。"
} finally {
  $env:APPDATA = $savedAppData
  $env:LOCALAPPDATA = $savedLocalAppData
  Remove-Item -LiteralPath $root -Recurse -Force
}
