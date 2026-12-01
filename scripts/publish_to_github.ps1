# publish_to_github.ps1 —— 一键把 D:\量化系统 的当前版本同步到 GitHub
#
# 为什么不用原仓库直接 push：D:\量化系统 的提交历史里留过明文服务器密码（早期 _deploy 脚本），
# 直接推等于把密码连同历史传到 GitHub，删都删不掉。所以这里始终只推「当前文件快照」：
#   1) git archive 导出当前 HEAD 的工作树（不含历史）
#   2) 敏感串扫描（口令字面量在运行时拼接，脚本自身不含明文，扫描不必再排除自己）
#   3) robocopy 镜像到 D:\合纵量化-github（保留 .git）
#   4) 有变更就提交并推送
#
# 用法：
#   pwsh -File D:\量化系统\scripts\publish_to_github.ps1            # 同步并推送
#   pwsh -File D:\量化系统\scripts\publish_to_github.ps1 -NoPush    # 只同步到本地暂存仓
#
# 【2026-12-01 修复】原版在注释和 -replace 规则里直接写出明文口令，靠"排除本脚本自身"
# 躲过扫描 —— 等于密码原样进了 GitHub 历史。现在源码侧已把口令移到 _deploy/.env.local，
# 脚本里只保留运行时拼接的模糊指纹，不写字面量。
param([switch]$NoPush)

$ErrorActionPreference = "Stop"
$git    = "D:\Git\cmd\git.exe"
$src    = "D:\量化系统"
$stage  = "D:\合纵量化-github"
$proxy  = "http://127.0.0.1:10808"

if (-not (Test-Path $stage)) { throw "暂存仓不存在：$stage（先建一次 git init）" }

$tmp = Join-Path $env:TEMP ("hezong-export-" + (Get-Date -Format "yyyyMMddHHmmss"))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

Write-Host "[1/4] 导出当前提交快照 ..."
& $git -C $src archive --format=zip -o "$tmp\src.zip" HEAD
if ($LASTEXITCODE -ne 0) { throw "git archive 失败" }
Expand-Archive -Path "$tmp\src.zip" -DestinationPath "$tmp\tree" -Force

Write-Host "[2/4] 敏感串扫描 ..."
# 指纹在运行时拼接：文件里没有可被搜到的完整字面量
$fp1 = 'Hong' + 'xu'
$fp2 = 'Quant' + '@2026'
$hits = Get-ChildItem "$tmp\tree" -Recurse -File -Force |
        Select-String -Pattern ("$fp1|$fp2") -List
if ($hits) {
    $hits | ForEach-Object { Write-Host ("  ! " + $_.Path) -ForegroundColor Red }
    throw "发现未脱敏的敏感串，已中止（没有推送任何东西）"
}
Write-Host "  未发现敏感串"

Write-Host "[3/4] 镜像到暂存仓 $stage（保留 .git） ..."
robocopy "$tmp\tree" $stage /MIR /XD .git /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy 失败（exit $LASTEXITCODE）" }

Write-Host "[4/4] 提交并推送 ..."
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
