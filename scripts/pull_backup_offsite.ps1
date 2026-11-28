# 异地备份：把服务器当日整库备份拉回本机（2026-11-27）
#
# 为什么要有它：
#   服务器 `data/backup/` 里 7 份整库副本全在同一块盘上——盘坏了、机器没了，
#   "备份"和主库一起消失。这里用专用密钥（无口令、只对 ubuntu 用户）把最新一份拉到
#   本机 D 盘，形成真正意义上的异地副本。
#
# 做法：
#   1) ssh 问服务器"最新一份备份叫什么、sha256 是多少"；
#   2) scp 拉到 .partial；
#   3) 本机算 sha256 比对（不一致就删掉、不落盘，避免"看起来有备份其实是坏的"）；
#   4) 通过校验才改名入库，按日期保留 N 份（默认 4 周）。
#
# 为什么用 cmd /c 调 ssh、scp：
#   PowerShell 不关闭子进程 stdin 时，Windows 的 ssh/scp 会一直挂着不返回；
#   走 cmd 并在命令行末尾显式 `< NUL` 就能稳定结束（本机实测唯一可靠写法）。
#
# 用法（计划任务每周日 21:30；也可手动跑）：
#   pwsh -NoProfile -ExecutionPolicy Bypass -File D:\量化系统\scripts\pull_backup_offsite.ps1
#
# 退出码：0 成功 / 1 失败（失败只写日志，不重试、不阻塞任何东西）

param(
  [string]$RemoteHost = "42.192.53.169",
  [string]$RemoteUser = "ubuntu",
  [string]$Key        = "D:\量化系统_备份\.ssh\id_ed25519_quant_backup",
  [string]$RemoteDir  = "/opt/quant/data/backup",
  [string]$LocalDir   = "D:\量化系统_备份\db",
  [int]$Keep = 4,
  [int]$MaxAgeDays = 7      # 本机已有 N 天内副本就不再拉（异地周频足够，省带宽）
)

$ErrorActionPreference = "Stop"
$sshExe = "C:\Windows\System32\OpenSSH\ssh.exe"
$cmdExe = "C:\Windows\System32\cmd.exe"
$scpExe = "C:\Windows\System32\OpenSSH\scp.exe"
$log = Join-Path (Split-Path $LocalDir -Parent) "pull.log"

function Write-Log([string]$msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
  New-Item -ItemType Directory -Force -Path (Split-Path $log -Parent) | Out-Null
  Add-Content -Path $log -Value $line -Encoding utf8
  Write-Output $line
}

function Fail([string]$msg) {
  Write-Log "失败：$msg"
  exit 1
}

# 远端执行一条命令（stdin 接 NUL，确保不挂起）
function Invoke-Remote([string]$cmd) {
  $out = & $sshExe -n -i $Key -o BatchMode=yes -o StrictHostKeyChecking=no `
         -o UserKnownHostsFile=NUL -o ConnectTimeout=20 "$RemoteUser@$RemoteHost" $cmd 2>$null
  if ($LASTEXITCODE -ne 0) { throw (@($out) -join " ") }
  return @($out | Where-Object { $_ -is [string] -and $_ -ne "" })
}

New-Item -ItemType Directory -Force -Path $LocalDir | Out-Null

# 1) 最新备份 + 指纹
try {
  $list = Invoke-Remote "ls -1t $RemoteDir/quant_data_*.db.gz 2>/dev/null | head -1"
} catch {
  Fail "取不到远端备份列表：$_"
}
$remote = [string](@($list) | Select-Object -First 1)
if ($remote) { $remote = $remote.Trim() }
if (-not $remote) { Fail "远端 $RemoteDir 里没有 quant_data_*.db.gz（每日备份步骤应产出）" }
$name = ($remote -split "/")[-1]

$sha = [string]((Invoke-Remote "sha256sum '$remote' | cut -d' ' -f1") | Select-Object -First 1)
$sha = $sha.Trim()
if (-not $sha -or $sha.Length -ne 64) { Fail "取不到 $name 的 sha256：$sha" }
Write-Log "远端最新备份 $name，sha256=$($sha.Substring(0,16))…"

# 0) 周频闸门：本机已有 MaxAgeDays 天内的副本 → 本次不拉（开机即触发的启动项不该天天传 240MB）
if ($MaxAgeDays -gt 0) {
  $have = @(Get-ChildItem -Path $LocalDir -Filter "quant_data_*.gz" | Sort-Object Name -Descending)
  if ($have.Count -gt 0) {
    $newest = ($have[0].BaseName -replace 'quant_data_', '' -replace '\.db', '')
    if ($newest -match '^(\d{4})(\d{2})(\d{2})$') {
      $d = [datetime]::ParseExact($matches[1] + $matches[2] + $matches[3], 'yyyyMMdd', $null)
      if (((Get-Date).Date - $d.Date).TotalDays -lt $MaxAgeDays) {
        Write-Log "本机已有 $($have[0].Name)（$([int]((Get-Date).Date - $d.Date).TotalDays) 天前），未到周频阈值 $MaxAgeDays 天，跳过"
        exit 0
      }
    }
  }
}

$target = Join-Path $LocalDir $name
if (Test-Path $target) {
  $have = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLower()
  if ($have -eq $sha.ToLower()) {
    Write-Log "本机已有同一天且校验一致的副本，跳过下载：$name"
  } else {
    Write-Log "本机同名文件校验不一致，删除重下：$name"
    Remove-Item -LiteralPath $target -Force
  }
}

# 2) 下载到 .partial 并校验
if (-not (Test-Path $target)) {
  $partial = "$target.partial"
  if (Test-Path $partial) { Remove-Item -LiteralPath $partial -Force }
  $t0 = Get-Date
  # 【2026-11-27 实测】Windows 自带 scp(8.1p1) 与服务器新版 OpenSSH 的 sftp 协商会**挂死在 0 字节**
  #   （ssh 能连、scp 不动，Start-Process 与 cmd 都一样）。改用 ssh 执行 cat + 字节重定向：
  #   Start-Process 的 -RedirectStandardOutput 是原始字节复制，实测 sha256 逐字节一致。
  $catArgs = @("-n", "-i", $Key, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
               "-o", "UserKnownHostsFile=NUL", "-o", "ConnectTimeout=20",
               "$RemoteUser@$RemoteHost", "cat '$remote'")
  $proc = Start-Process -FilePath $sshExe -ArgumentList $catArgs -NoNewWindow -Wait -PassThru `
          -RedirectStandardOutput $partial `
          -RedirectStandardError (Join-Path $LocalDir "pull.err")
  if ($proc.ExitCode -ne 0 -or -not (Test-Path $partial)) {
    $errTail = ""
    try { $errTail = (Get-Content (Join-Path $LocalDir "pull.err") -Tail 3) -join " | " } catch { }
    Fail "远端取文件失败（rc=$($proc.ExitCode)）$errTail"
  }
  $mb = [math]::Round((Get-Item -LiteralPath $partial).Length / 1MB, 1)
  $sec = [math]::Round(((Get-Date) - $t0).TotalSeconds, 0)
  Write-Log "已下载 $name（$mb MB / $sec 秒），校验中"

  $got = (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash.ToLower()
  if ($got -ne $sha.ToLower()) {
    Remove-Item -LiteralPath $partial -Force
    Fail "sha256 不一致（远端 $($sha.Substring(0,16))… / 本机 $($got.Substring(0,16))…），已丢弃"
  }
  Move-Item -LiteralPath $partial -Destination $target -Force
  Write-Log "校验通过，落盘 $target"
}

# 3) 保留 N 份（只动 quant_data_*.db）
$all = @(Get-ChildItem -Path $LocalDir -Filter "quant_data_*" | Sort-Object Name -Descending)
if ($all.Count -gt $Keep) {
  $all | Select-Object -Skip $Keep | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Force
    Write-Log "清理旧副本 $($_.Name)"
  }
}

$now = @(Get-ChildItem -Path $LocalDir -Filter "quant_data_*")
$gb = 0.0
if ($now.Count -gt 0) {
  $gb = [math]::Round((($now | Measure-Object Length -Sum).Sum) / 1GB, 2)
}
Write-Log "完成：本机现有 $($now.Count) 份异地副本，合计 $gb GB"
exit 0
