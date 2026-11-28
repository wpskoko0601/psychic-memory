#!/usr/bin/env bash
# 每日收盘后刷新估值/财务快照（daily_fundamental）——模型 56 个特征里的估值/财务那半边
# 背景：2026-11-26 查线上库，daily_fundamental 停在 11-20、daily_basic 停在 11-17，
#      技术面是当日的、估值面是五天前的，模型预测实际在拿旧快照配新行情。
# 独立于日更链跑（akshare 逐只抓约 15 分钟，塞进 17:05 的窗口会和名单抢时间）。
set -uo pipefail
cd "$(dirname "$0")" || exit 1
TS=$(date +%Y%m%d)
mkdir -p logs
LOG="logs/fundamental_$TS.log"
echo "===== fetch_fundamental $(date -Iseconds) =====" >> "$LOG"
.venv/bin/python scripts/fetch_fundamental.py --date "$(date +%F)" >> "$LOG" 2>&1
RC=$?
echo "[fundamental] rc=$RC $(date -Iseconds)" >> "$LOG"
exit "$RC"
