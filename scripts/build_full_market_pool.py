# -*- coding: utf-8 -*-
"""全市场池代码表生成（full-market-pool-0.1.0，2026-11-17）。

预注册：reports/pool-switch-feasibility-20261105.md §3.1 / §3.5 第 1 步。
每天收盘后拉 sh_a / sz_a / hs_bjs 全市场快照，用当日名称+收盘价过四条准入
规则（北交→科创→ST→高价，与影子轨同一份 build_target_pool），写
`data/full_market_pool.json`（配置键 信号.全市场池文件 可改路径）。

**只写代码表文件，不碰任何库表、不改配置。** 决策链什么时候吃这份文件，
由 信号.标的池来源=full 决定 —— 那是切换日（9/9 门槛 × 连续 5 交易日）
才允许做的配置变更，本脚本每天跑只是为了切换日文件已就位且新鲜。

fail-closed（与影子轨 SpotTruncated 同一教训）：
  · 任一节点分页截断 / 空返回 → 不写文件（旧文件保留），退出 1；
  · 四规则剔完不足 --min-codes（默认 3,900 = 预注册健康闸下限）→ 不写，退出 1。
  池子缩水先归因取数，不拿半截快照当「市场变了」。

用法：
    python scripts/build_full_market_pool.py                    # 实时快照
    python scripts/build_full_market_pool.py --snapshot-file x.json  # 离线冒烟
    python scripts/build_full_market_pool.py --out data/full_market_pool.json

退出码：0 写成 / 1 取数不完整或池子过小（不写）/ 2 参数错误。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import shadow_pool as sp                            # noqa: E402
import quote_source as qs                           # noqa: E402

KEY_POOL_FILE = "信号.全市场池文件"
DEFAULT_POOL_REL = os.path.join("data", "full_market_pool.json")
DEFAULT_MIN_CODES = 3900        # 预注册 §3.1：健康闸意图池下限 3,900


def pool_file_path(cfg=None, explicit=None) -> str:
    if explicit:
        return os.path.abspath(explicit)
    cfg = cfg if cfg is not None else signal_env.load_cfg()
    raw = str(signal_env.cget(cfg, KEY_POOL_FILE, DEFAULT_POOL_REL))
    return raw if os.path.isabs(raw) else os.path.join(
        str(signal_env.PROJECT_ROOT), raw)


def build_payload(rows, day: str) -> dict:
    codes, names, dropped, total = sp.build_target_pool(rows)
    return {
        "version": "full-market-pool-0.1.0",
        "tradeDate": day,
        "generatedAt": dt.datetime.now().isoformat(timespec="seconds"),
        "source": "full-market-spot:sh_a+sz_a+hs_bjs",
        "rules": "北交所→科创板→ST→高价(>=100元)，首命中，与影子轨同口径",
        "total": total,
        "count": len(codes),
        "dropped": dropped,
        "codes": codes,
        "names": names,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="全市场池代码表生成（只写文件，不决策）")
    ap.add_argument("--snapshot-file", default=None, help="离线快照 JSON（rows 数组）")
    ap.add_argument("--out", default=None, help="输出路径（默认读配置 %s）" % KEY_POOL_FILE)
    ap.add_argument("--min-codes", type=int, default=DEFAULT_MIN_CODES,
                    help="剔完后的只数下限，低于不写（默认 3900）")
    ap.add_argument("--timeout", type=int, default=20)
    a = ap.parse_args(argv)

    day = dt.date.today().isoformat()
    if not a.snapshot_file:
        # 收盘就绪闸与影子轨同一口径：早于它拿到的「收盘价」还是盘中价，
        # 高价/ST 判定会失真，宁可跳过也不落假池。
        now = dt.datetime.now()
        hh, mm = qs.close_ready_hm()
        if (now.hour, now.minute) < (hh, mm):
            print("[fullpool] 未到收盘数据就绪时刻 %02d:%02d，跳过" % (hh, mm))
            return 0
        diag: dict = {}
        try:
            rows = sp.fetch_spot_snapshot(timeout=a.timeout, diag=diag)
        except sp.SpotTruncated as exc:
            print("[fullpool] 快照取数截断，不写文件：%s" % exc)
            return 1
        if diag.get("truncated"):
            print("[fullpool] 快照取数不完整，不写文件（旧表保留）：")
            for t in diag["truncated"]:
                print("[fullpool]   %s 第 %d 页：%s" % (t["node"], t["page"], t["reason"]))
            return 1
        if diag.get("emptyNodes"):
            print("[fullpool] 节点空返回：%s，不写文件" % "、".join(diag["emptyNodes"]))
            return 1
    else:
        rows = sp.load_snapshot_file(a.snapshot_file)
        diag = {}

    payload = build_payload(rows, day)
    if diag:
        payload["spotLedger"] = diag
    if payload["count"] < a.min_codes:
        print("[fullpool] 剔完仅 %d 只（< 下限 %d），不写文件（先查取数，再谈市场）"
              % (payload["count"], a.min_codes))
        return 1

    out = pool_file_path(explicit=a.out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False)
    os.replace(tmp, out)        # 原子替换：读方永远看到完整文件
    print("[fullpool] %s 全市场 %d → 四规则剔 %s → 入池 %d 只 → %s"
          % (day, payload["total"],
             json.dumps(payload["dropped"], ensure_ascii=False),
             payload["count"], out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())