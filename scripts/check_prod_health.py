#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""生产模型健康检查（2026-11-16）。

读 signal_accuracy.json + config.yaml「生产模型健康」段，
在干净段（config 里 signal_accuracy.clean_window.clean_start）内，
连续 N 天满足任一降级条件 → 写入 signal_run.note 标记 "prod_model_degraded"，
orchestrator 后续步骤读到会按配置降级动作处理。

退出码：0=健康/未达阈值 / 1=已降级 / 2=配置/数据问题 / 3=内部错误。
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(ROOT, "data", "quant_data.db")
ACCURACY_JSON = os.path.join(ROOT, "data", "signal_accuracy.json")


def load_cfg():
    try:
        import yaml
        with open(os.path.join(ROOT, "config.yaml"), encoding="utf-8") as f:
            return yaml.safe_load(f)
    except Exception:
        return {}


def get_clean_start() -> str | None:
    """取干净段起始日。优先读 signal_accuracy.json，回退 config.yaml。"""
    try:
        with open(ACCURACY_JSON, encoding="utf-8") as f:
            j = json.load(f)
            return j.get("clean_window", {}).get("clean_start")
    except Exception:
        pass
    cfg = load_cfg()
    return cfg.get("信号准确度", {}).get("clean_window", {}).get("clean_start")


def eval_health():
    """评估生产模型 A 健康度。返回 (degraded, reasons_list, details_dict)。"""
    clean_start = get_clean_start()
    if not clean_start:
        return False, ["无干净段起始日（signal_accuracy.json / config.yaml 均无）"], {}

    cfg = load_cfg()
    health = cfg.get("生产模型健康", {})
    if not health.get("开启", True):
        return False, ["生产模型健康检查已关闭（配置 生产模型健康.开启=false）"], {}

    window = int(health.get("检查窗口交易日", 10))
    consec_excess = int(health.get("连续超额非正天数", 5))
    consec_hit = int(health.get("连续命中率低天数", 5))
    hit_threshold = float(health.get("命中率低阈值", 0.30))
    t_threshold = float(health.get("t统计量绝对值阈值", 1.5))

    try:
        with open(ACCURACY_JSON, encoding="utf-8") as f:
            acc = json.load(f)
    except Exception as e:
        return False, [f"读 signal_accuracy.json 失败：{e}"], {}

    h5 = acc.get("horizons", {}).get("5", {})
    variant_a = h5.get("A", {})
    if not variant_a:
        return False, ["signal_accuracy.json 里没有 5 日口径 A 版数据"], {}

    # 取 recent 数组，按日期过滤 >= clean_start
    recents = variant_a.get("recent", [])
    if not recents:
        return False, ["recent 数组为空"], {}

    # 只保留干净段内的
    clean_recs = [r for r in recents if r.get("trade_date", "") >= clean_start]
    if not clean_recs:
        return False, [f"干净段 {clean_start} 起无 recent 记录"], {}

    # 取最近 window 个交易日（recent 已按时间倒序？实测是正序，取后 window 个）
    clean_recs.sort(key=lambda x: x.get("trade_date", ""))
    window_recs = clean_recs[-window:]

    # 统计连续天数
    consec_excess_count = 0
    consec_hit_count = 0
    for r in window_recs:
        excess = r.get("excess", 0)
        hit = r.get("hit_rate", 0)
        t_val = r.get("rank_ic_t", r.get("ic_t", 0))
        if excess <= 0 and abs(t_val) < t_threshold:
            consec_excess_count += 1
        else:
            consec_excess_count = 0
        if hit < hit_threshold:
            consec_hit_count += 1
        else:
            consec_hit_count = 0

    reasons = []
    if consec_excess_count >= consec_excess:
        reasons.append(f"连续 {consec_excess_count} 天 5日超额≤0 且 |t|<{t_threshold}（阈值 {consec_excess} 天）")
    if consec_hit_count >= consec_hit:
        reasons.append(f"连续 {consec_hit_count} 天 命中率<{hit_threshold:.0%}（阈值 {consec_hit} 天）")

    degraded = bool(reasons)
    details = {
        "clean_start": clean_start,
        "window_days": window,
        "window_recs": len(window_recs),
        "consec_excess_count": consec_excess_count,
        "consec_hit_count": consec_hit_count,
        "thresholds": {
            "consec_excess": consec_excess,
            "consec_hit": consec_hit,
            "hit_threshold": hit_threshold,
            "t_threshold": t_threshold,
        },
        "recents_checked": [{"date": r.get("trade_date"), "excess": r.get("excess"),
                             "hit": r.get("hit_rate"), "t": r.get("rank_ic_t", r.get("ic_t"))}
                            for r in window_recs],
    }
    return degraded, reasons, details


def mark_degraded(day: str, reasons: list[str]):
    """在 signal_run 表里把当天的 is_decision=1 那行 note 标记 prod_model_degraded。"""
    try:
        conn = sqlite3.connect(DB)
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT run_id FROM signal_run WHERE trade_date=? AND is_decision=1 ORDER BY created_at DESC LIMIT 1",
            (day,)).fetchone()
        if not row:
            return False, f"当天 {day} 没有 is_decision=1 的 run"
        run_id = row["run_id"]
        note_suffix = " | prod_model_degraded: " + "; ".join(reasons)
        # 追加到现有 note
        conn.execute(
            "UPDATE signal_run SET note = COALESCE(note, '') || ? WHERE run_id=?",
            (note_suffix, run_id))
        conn.commit()
        conn.close()
        return True, f"已标记 run_id={run_id}"
    except Exception as e:
        return False, f"标记失败：{e}"


def main() -> int:
    today = datetime.now().strftime("%Y-%m-%d")
    degraded, reasons, details = eval_health()
    print(f"[prod_health] 清洁段起 {details.get('clean_start', 'N/A')} 窗口 {details.get('window_days', 'N/A')}d 记录 {details.get('window_recs', 'N/A')} 条")
    print(f"[prod_health] 连续超额非正 {details.get('consec_excess_count', 0)} / 阈值 {details.get('thresholds',{}).get('consec_excess', '?')}")
    print(f"[prod_health] 连续命中率低 {details.get('consec_hit_count', 0)} / 阈值 {details.get('thresholds',{}).get('consec_hit', '?')}")

    if degraded:
        ok, msg = mark_degraded(today, reasons)
        if not ok:
            print(f"[prod_health] 降级标记失败：{msg}")
            return 3
        print(f"[prod_health] 降级触发：{'; '.join(reasons)} → {msg}")
        return 1
    print("[prod_health] 健康（未达降级阈值）")
    return 0


if __name__ == "__main__":
    sys.exit(main())