# publish_to_github.ps1 —— 一键把 D:\量化系统 的当前版本同步到 GitHub
#
# 为什么不用原仓库直接 push：D:\量化系统 的提交历史里留过明文服务器密码
# （REDACTED+0601，出现在早期的 _deploy 脚本里）。直接推等于把密码连同历史一起
# 传到 GitHub，删都删不掉。所以这里始终只推「当前文件快照」：
#   1) git archive 导出当前 HEAD 的工作树（不含历史）
#   2) 把 _deploy/*.py 里的明文密码替换成环境变量读取
#   3) 全树扫描 REDACTED / REDACTED，命中就中止
#   4) robocopy 镜像到 D:\合纵量化-github（保留 .git）
#   5) 有变更就提交并推送
#
# 用法：
#   pwsh -File D:\量化系统\scripts\publish_to_github.ps1            # 同步并推送
#   pwsh -File D:\量化系统\scripts\publish_to_github.ps1 -NoPush    # 只同步到本地暂存仓
#
param([switch]$NoPush)

$ErrorActionPreference = "Stop"
$git    = "D:\Git\cmd\git.exe"
$src    = "D:\量化系统"
$stage  = "D:\合纵量化-github"
$proxy  = "http://127.0.0.1:10808"

if (-not (Test-Path $stage)) { throw "暂存仓不存在：$stage（先建一次 git init）" }

$tmp = Join-Path $env:TEMP ("hezong-export-" + (Get-Date -Format "yyyyMMddHHmmss"))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

Write-Host "[1/5] 导出当前提交快照 ..."
& $git -C $src archive --format=zip -o "$tmp\src.zip" HEAD
if ($LASTEXITCODE -ne 0) { throw "git archive 失败" }
Expand-Archive -Path "$tmp\src.zip" -DestinationPath "$tmp\tree" -Force

Write-Host "[2/5] 脱敏（_deploy 脚本里的明文密码 → 环境变量） ..."
Get-ChildItem "$tmp\tree\_deploy" -Filter *.py -ErrorAction SilentlyContinue | ForEach-Object {
    $t = Get-Content $_.FullName -Raw
    $t = $t -replace 'PASS = "REDACTED\+0601"', 'PASS = os.environ.get("QUANT_SSH_PASS", "")'
    Set-Content -Path $_.FullName -Value $t -Encoding UTF8 -NoNewline
}

Write-Host "[3/5] 敏感串扫描 ..."
# 排除本脚本自身：它的注释和替换规则里必须写出待替换的字面量，否则扫自己必命中
$selfName = Split-Path -Leaf $PSCommandPath
$hits = Get-ChildItem "$tmp\tree" -Recurse -File -Force |
        Where-Object { $_.Name -ne $selfName } |
        Select-String -Pattern "REDACTED|REDACTED" -List
if ($hits) {
    $hits | ForEach-Object { Write-Host ("  ! " + $_.Path) -ForegroundColor Red }
    throw "发现未脱敏的敏感串，已中止（没有推送任何东西）"
}
Write-Host "  未发现敏感串"

Write-Host "[4/5] 镜像到暂存仓 $stage（保留 .git） ..."
robocopy "$tmp\tree" $stage /MIR /XD .git /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy 失败（exit $LASTEXITCODE）" }

Write-Host "[5/5] 提交并推送 ..."
Set-Location $stage
& $git add -A
$hasChange = (& $git status --porcelain | Measure-Object).Count -gt 0
if (-not $hasChange) {
    Write-Host "  与远端无差异，无需提交"
} else {
    $msg = "同步本地版本 " + (Get-Date -Format "yyyy-MM-dd HH:mm")
    & $git -c user.name="QuantSystem" -c user.email="quant@local" commit -m $msg | Out-Null
    if ($NoPush) {
        Write-Host "  已提交：$msg（-NoPush，未推送）"
    } else {
        $env:HTTPS_PROXY = $proxy; $env:HTTP_PROXY = $proxy
        & $git push origin main
        if ($LASTEXITCODE -ne 0) { throw "推送失败（检查代理 $proxy 和 gh 登录状态）" }
        Write-Host "  已推送：$msg"
    }
}

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "完成：https://github.com/wpskoko0601/psychic-memory"
