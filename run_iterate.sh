#!/usr/bin/env bash
# 每周六常规迭代（「自动迭代」的第一条入口：按时体检，不看告警脸色）
# 事件触发那条走 scripts/iterate_dispatch.py（由 prod_health 降级登记请求）。
# 失败一律保守：auto_iterate 自己会把正式目录恢复到冠军备份，线上模型不受影响。
set -uo pipefail
cd "$(dirname "$0")" || exit 1
TS=$(date +%Y%m%d)
mkdir -p logs
LOG="logs/iterate_$TS.log"
echo "===== run_iterate $(date +%Y-%m-%dT%H:%M:%S) =====" >> "$LOG"
.venv/bin/python scripts/auto_iterate.py --once >> "$LOG" 2>&1
RC=$?
echo "[run_iterate] rc=$RC $(date +%Y-%m-%dT%H:%M:%S)" >> "$LOG"
if [ "$RC" -ne 0 ]; then
  .venv/bin/python scripts/notify.py --title "合纵量化自动迭代失败" \
      --body "rc=$RC，详见 logs/iterate_$TS.log；已保留冠军模型" >> "$LOG" 2>&1 || true
fi
exit "$RC"
