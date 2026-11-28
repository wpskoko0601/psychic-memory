# -*- coding: utf-8 -*-
"""复权因子全量刷新（adj-refresh-0.1.0，2026-11-05 双轨前置）。

与 `backfill_adj_factors.py` 的差别
----------------------------------
回填脚本只跑「库里没有的票」，且对已有票整段 `INSERT OR REPLACE`。双轨要每天
把 4,344 只刷新到当日，需要两件事：
  1. **只写差异**：新日期 = inserted、值变了 = updated、其余不写。这样重跑同一天
     天然是「新增 0 / 改动 0」，写放大从 400 万行降到「每票 1 行」；
  2. **可度量**：耗时、成功/失败、失败原因、刷新后的覆盖率与新鲜度落
     `adj_refresh_log`，供 9 条门槛自动评估（scripts/shadow_gate.py）。

纪律
----
  · 只写 `adj_factor` / `adj_refresh_log`，**不写 `signal_quote`**（池口径红线）；
  · 取数失败如实分类（none_empty / hfq_empty / exception），不静默按 1.0 落库；
  · 网络并发只在线程里做，SQLite 写入全部在主线程（连接不跨线程）。
"""
from __future__ import annotations

import datetime as dt
import json
import sqlite3
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor, as_completed
from typing import Dict, List, Optional, Sequence

from quant.data import adjust_factor_source as afs

__all__ = ["VERSION", "ensure_schema", "refresh_codes", "latest_log"]

VERSION = "adj-refresh-0.1.0"


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS adj_refresh_log (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            trade_date     TEXT NOT NULL,
            started_at     TEXT NOT NULL,
            finished_at    TEXT NOT NULL,
            elapsed_s      REAL NOT NULL,
            codes_target   INTEGER NOT NULL,
            ok_codes       INTEGER NOT NULL,
            fail_codes     INTEGER NOT NULL,
            inserted_rows  INTEGER NOT NULL,
            updated_rows   INTEGER NOT NULL,
            unchanged_rows INTEGER NOT NULL,
            fresh_codes    INTEGER NOT NULL,
            fail_json      TEXT NOT NULL DEFAULT '{}',
            version        TEXT NOT NULL
        )
        """
    )
    conn.commit()


def _max_dates(conn: sqlite3.Connection, codes: Sequence[str]) -> Dict[str, str]:
    """每只票库里已有的最新日期（一次 SQL，不全表读）。"""
    out: Dict[str, str] = {}
    codes = list(codes)
    for i in range(0, len(codes), 500):
        chunk = codes[i:i + 500]
        ph = ", ".join("?" * len(chunk))
        for code, mx in conn.execute(
                "SELECT code, MAX(date) FROM adj_factor WHERE code IN (%s) GROUP BY code" % ph,
                chunk):
            out[str(code)] = str(mx)
    return out


def _fetch_one(code: str, start: str, end: str, per_sleep: float):
    """单只票取数并算因子。返回 (ok, factors_or_reason)。"""
    try:
        none_map = afs.fetch_daily_close(code, start, end, "")
        if not none_map:
            return False, "none_empty"
        if per_sleep > 0:
            time.sleep(per_sleep)
        hfq_map = afs.fetch_daily_close(code, start, end, "hfq")
        if not hfq_map:
            return False, "hfq_empty"
        fac = afs.compute_adj_factors(none_map, hfq_map)
        if not fac:
            return False, "compute_empty"
        return True, fac
    except Exception as exc:                     # noqa: BLE001 - 单票失败不拖垮整批
        return False, "exception:%s" % type(exc).__name__


def refresh_codes(conn: sqlite3.Connection, codes: Sequence[str], *,
                  start: str, end: str, workers: int = 4,
                  per_sleep: float = 0.05,
                  only_stale: bool = False,
                  progress_every: int = 200) -> Dict:
    """把给定代码的复权因子刷新到 `end`，只写差异，并把结果记进 adj_refresh_log。

    only_stale=True 时只重取「库里最新日期 < end」的票（日常补最后一根用）。
    返回统计 dict（字段与 adj_refresh_log 对齐 + failReasons + 覆盖率/新鲜度）。
    """
    ensure_schema(conn)
    t0 = time.time()
    started_at = dt.datetime.now().replace(microsecond=0).isoformat()
    codes = sorted({str(c).strip().zfill(6) for c in codes if str(c).strip()})
    target = list(codes)

    if only_stale:
        mx = _max_dates(conn, target)
        target = [c for c in target if mx.get(c, "") < str(end)]
        print("[adj] only-stale：%d/%d 只需要重取" % (len(target), len(codes)))

    ok: Dict[str, Dict[str, float]] = {}
    fails: Dict[str, str] = {}
    if target:
        if int(workers) <= 1:
            # 【2026-11-05 实测】akshare 的 stock_zh_a_daily 走 py_mini_racer(V8)，
            #   同一进程内多线程并发会把 V8 初始化两次 → 直接 abort
            #   (partition_address_space.cc Check failed)。故并发必须用**多进程**，
            #   每个进程各自一份 V8；workers=1 时退化为串行。
            results = ((c, _fetch_one(c, start, end, per_sleep)) for c in target)
            for done, (code, (good, payload)) in enumerate(results, 1):
                if good:
                    ok[code] = payload
                else:
                    fails[code] = str(payload)
                if progress_every and done % progress_every == 0:
                    print("[adj] 取数 %d/%d，成功 %d 失败 %d，用时 %.0fs"
                          % (done, len(target), len(ok), len(fails), time.time() - t0))
        else:
            with ProcessPoolExecutor(max_workers=int(workers)) as pool:
                futs = {pool.submit(_fetch_one, c, start, end, per_sleep): c
                        for c in target}
                done = 0
                for fut in as_completed(futs):
                    code = futs[fut]
                    good, payload = fut.result()
                    if good:
                        ok[code] = payload
                    else:
                        fails[code] = str(payload)
                    done += 1
                    if progress_every and done % progress_every == 0:
                        print("[adj] 取数 %d/%d，成功 %d 失败 %d，用时 %.0fs"
                              % (done, len(target), len(ok), len(fails), time.time() - t0))

    # ---- 差异写入（主线程；只写 inserted/updated）----
    inserted = updated = unchanged = 0
    for code, fac in ok.items():
        old: Dict[str, float] = {}
        for d, f in conn.execute(
                "SELECT date, factor FROM adj_factor WHERE code = ?", (code,)):
            old[str(d)] = float(f)
        ins_rows = [(code, d, float(f), afs.ADJ_VERSION)
                    for d, f in fac.items() if d not in old]
        upd_rows = [(code, d, float(f), afs.ADJ_VERSION)
                    for d, f in fac.items()
                    if d in old and abs(old[d] - float(f)) > 1e-9]
        if ins_rows:
            conn.executemany(
                "INSERT INTO adj_factor (code, date, factor, version) VALUES (?, ?, ?, ?)",
                ins_rows)
            inserted += len(ins_rows)
        if upd_rows:
            conn.executemany(
                "INSERT OR REPLACE INTO adj_factor (code, date, factor, version) "
                "VALUES (?, ?, ?, ?)", upd_rows)
            updated += len(upd_rows)
        unchanged += len(fac) - len(ins_rows) - len(upd_rows)
    conn.commit()

    elapsed = round(time.time() - t0, 1)
    finished_at = dt.datetime.now().replace(microsecond=0).isoformat()
    fail_reasons = Counter(fails.values())
    fresh_codes = sum(1 for fac in ok.values() if max(fac) >= str(end))
    out = {
        "version": VERSION,
        "tradeDate": str(end),
        "startedAt": started_at,
        "finishedAt": finished_at,
        "elapsedSec": elapsed,
        "codesTarget": len(codes),
        "codesFetched": len(target),
        "okCodes": len(ok),
        "failCodes": len(fails),
        "insertedRows": inserted,
        "updatedRows": updated,
        "unchangedRows": unchanged,
        "freshCodes": fresh_codes,
        "freshRatio": round(fresh_codes / float(len(codes)), 6) if codes else 0.0,
        "failReasons": dict(fail_reasons),
        "failSample": sorted(fails.items())[:20],
        "workers": int(workers),
        "onlyStale": bool(only_stale),
    }

    # 刷新后的库内覆盖/新鲜度（按完整目标池算，不是只算本次取到的）
    cov = conn.execute(
        "SELECT COUNT(DISTINCT code) FROM adj_factor WHERE code IN (%s)"
        % ", ".join("?" * len(codes)), codes).fetchone()[0] if codes else 0
    fresh_db = conn.execute(
        "SELECT COUNT(*) FROM (SELECT code FROM adj_factor WHERE code IN (%s) "
        "GROUP BY code HAVING MAX(date) >= ?)" % ", ".join("?" * len(codes)),
        list(codes) + [str(end)]).fetchone()[0] if codes else 0
    out["adjCoverage"] = round(int(cov) / float(len(codes)), 6) if codes else 0.0
    out["adjFreshRatio"] = round(int(fresh_db) / float(len(codes)), 6) if codes else 0.0

    conn.execute(
        "INSERT INTO adj_refresh_log (trade_date, started_at, finished_at, elapsed_s, "
        "codes_target, ok_codes, fail_codes, inserted_rows, updated_rows, unchanged_rows, "
        "fresh_codes, fail_json, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (str(end), started_at, finished_at, elapsed, len(codes), len(ok), len(fails),
         inserted, updated, unchanged, fresh_codes,
         json.dumps(dict(fail_reasons), ensure_ascii=False), VERSION))
    conn.commit()
    out["logId"] = conn.execute(
        "SELECT MAX(id) FROM adj_refresh_log").fetchone()[0]
    return out


def latest_log(conn: sqlite3.Connection) -> Optional[sqlite3.Row]:
    try:
        return conn.execute(
            "SELECT * FROM adj_refresh_log ORDER BY id DESC LIMIT 1").fetchone()
    except sqlite3.Error:
        return None
