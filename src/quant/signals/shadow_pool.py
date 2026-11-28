# -*- coding: utf-8 -*-
"""双轨「影子全量」池（shadow-pool-0.1.0，2026-11-05）。

【它是什么】
池口径从「registry 权威池」（只数实测，见 pool_registry）切到「全市场四规则剔完」之前，
连续 5 个交易日跑一遍全量取数，**只记录、不决策**。本模块负责：

  1. 用当日实时快照（新浪 spot 三节点）按四条准入规则建目标池；
  2. 对目标池逐票取日线（新浪→腾讯），统计成功/失败/耗时/新鲜度；
  3. **写进独立的影子空间**：`shadow_run` + `shadow_quote` 两张新表；
  4. 统计复权覆盖/新鲜度（读 `adj_factor`，必要时触发 only-stale 刷新）。

【绝对红线（2026-11-05 甲方）】
`pool_registry._codes_daily` 读的是 `signal_quote` 最新信号日的全部代码。
所以本模块**绝不调用** `signal_store.save_quotes`、**绝不写** `signal_quote`：
影子数据全部落在 `shadow_quote`，registry 读不到，权威池不会被影子池的全量只数顶替
（两边只数都实测，见 pool_registry；这里不写死 —— 旧文案写的「278 变成 4,339」已漂）。
tests/test_shadow_isolation.py 用实测断言锁住这条。

【不参与决策】
`shadow_run` 不是 `signal_run`，没有 is_decision 字段可抢；本模块也不改
`latest_run`、不写 `signal_row`、不出名单。
"""
from __future__ import annotations

import datetime as dt
import http.client
import json
import os
import re
import time
import urllib.request
from typing import Dict, List, Optional, Sequence, Tuple

import quote_source as qs
import signal_env

VERSION = "shadow-pool-0.2.0"
DECISION_MODE = "shadow_full"          # 影子全量（区别于 shadow_top10）
DEFAULT_CACHE_REL = "data/cache/shadow"
KEY_ENABLED = "信号.双轨影子.开启"
KEY_CACHE_DIR = "信号.双轨影子.缓存目录"
KEY_KEEP_DAYS = "信号.双轨影子.缓存保留天数"
DEFAULT_KEEP_DAYS = 5
KEY_MIN_PASS_DAYS = "信号.双轨影子.最少连续通过天数"
DEFAULT_MIN_PASS_DAYS = 5

# 目标池规则（与 reports/pool-switch-feasibility-20261105.md 四条准入一致）
PRICE_CAP = 100.0
SPOT_NODES = ("sh_a", "sz_a", "hs_bjs")
SPOT_URL = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            "Market_Center.getHQNodeData?page=%d&num=%d&sort=symbol&asc=1"
            "&node=%s&symbol=&_s_r_a=init")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")


SCHEMA = """
CREATE TABLE IF NOT EXISTS shadow_run (
    shadow_id        TEXT PRIMARY KEY,
    trade_date       TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    decision_mode    TEXT NOT NULL,
    is_shadow        INTEGER NOT NULL DEFAULT 1,
    is_decision      INTEGER NOT NULL DEFAULT 0,
    pool_intent_count INTEGER NOT NULL,
    codes_ok         INTEGER NOT NULL,
    codes_fail       INTEGER NOT NULL,
    elapsed_s        REAL NOT NULL,
    quote_fresh_ratio REAL NOT NULL,
    adj_cov_ratio    REAL NOT NULL,
    adj_fresh_ratio  REAL NOT NULL,
    adj_elapsed_s    REAL NOT NULL DEFAULT 0,
    quote_rows       INTEGER NOT NULL DEFAULT 0,
    cache_bytes      INTEGER NOT NULL DEFAULT 0,
    status           TEXT NOT NULL,
    note             TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS shadow_quote (
    trade_date   TEXT NOT NULL,
    code         TEXT NOT NULL,
    name         TEXT,
    open         REAL,
    high         REAL,
    low          REAL,
    close        REAL,
    volume       REAL,
    amount       REAL,
    shadow_id    TEXT NOT NULL,
    source       TEXT,
    created_at   TEXT NOT NULL,
    PRIMARY KEY (trade_date, code)
);
"""


def ensure_schema(conn) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


def cfg_value(cfg: Optional[dict], key: str, default=None):
    return signal_env.cget(cfg if cfg is not None else signal_env.load_cfg(), key, default)


def is_enabled(cfg: Optional[dict] = None) -> bool:
    """双轨开关（配置键 信号.双轨影子.开启），默认开启。"""
    return signal_env.cget_bool(cfg if cfg is not None else signal_env.load_cfg(),
                                KEY_ENABLED, True)


def shadow_cache_dir(cfg: Optional[dict] = None) -> str:
    raw = str(cfg_value(cfg, KEY_CACHE_DIR, DEFAULT_CACHE_REL))
    p = raw if os.path.isabs(raw) else os.path.join(str(signal_env.PROJECT_ROOT), raw)
    return p


def _is_bj(code: str) -> bool:
    return str(code).startswith(("8", "4", "92"))


def _is_star(code: str) -> bool:
    return str(code).startswith("688")


def _is_st(name: str) -> bool:
    return ("ST" in str(name).upper()) or ("退" in str(name))


def _close_of(rec: dict) -> float:
    trade = float(rec.get("trade") or 0)
    return trade if trade > 0 else float(rec.get("settlement") or 0)


def build_target_pool(rows: Sequence[dict]) -> Tuple[List[str], Dict[str, str], Dict, int]:
    """按四条准入规则（北交→科创→ST→高价，首命中）建目标池。

    返回 (codes, names, dropped_counts, total)。
    """
    codes: List[str] = []
    names: Dict[str, str] = {}
    dropped = {"北交所": 0, "科创板": 0, "ST": 0, "高价": 0}
    total = 0
    for rec in rows or []:
        code = str(rec.get("code") or "").strip()
        if not code:
            continue
        total += 1
        name = str(rec.get("name") or "").strip()
        if _is_bj(code):
            dropped["北交所"] += 1
        elif _is_star(code):
            dropped["科创板"] += 1
        elif _is_st(name):
            dropped["ST"] += 1
        elif _close_of(rec) >= PRICE_CAP:
            dropped["高价"] += 1
        else:
            codes.append(code)
            names[code] = name
    return sorted(codes), names, dropped, total


class SpotTruncated(RuntimeError):
    """一页快照取不到可信结果。绝不把它当末页 —— 那会静默截断全市场。"""


def _spot_page(url: str, timeout: int, tries: int = 3) -> Tuple[List[dict], bool]:
    """取一页快照，返回 (rows, ended)。

    ended=True **只**在服务端明确回 `[]` 时成立（「没有更多了」）。
    空 body / `null` / 解析失败 / 网络异常都算**瞬时故障**：重试，重试仍失败就抛
    SpotTruncated。旧代码把这几种一律 `return []` 再 `break`，于是中途一次抖动
    就把后面几千只票丢掉，而调用方只看到「目标池变小了」。
    """
    last = "未取到任何响应"
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", "ignore").strip()
        except (OSError, ValueError, http.client.HTTPException) as exc:
            last = "网络失败：%s" % type(exc).__name__
        else:
            if raw == "[]":
                return [], True
            if not raw or raw == "null":
                last = "空响应（body=%r）" % raw[:20]
            else:
                try:
                    rows = json.loads(raw)
                except ValueError:
                    last = "JSON 解析失败"
                else:
                    if isinstance(rows, list):
                        return rows, False
                    last = "响应不是数组（%s）" % type(rows).__name__
        if i + 1 < tries:
            time.sleep(0.5 * (i + 1))
    raise SpotTruncated(last)


def fetch_spot_snapshot(timeout: int = 20, max_pages: int = 60,
                        diag: Optional[dict] = None) -> List[dict]:
    """拉全市场实时快照（sh_a / sz_a / hs_bjs 三个节点）。

    分页页长不能假设：服务端会把 num 截断到 100 行，所以首屏实测 page_len，
    再用 `len(rows) < page_len` 判断末页（与 stock_name_table 同一教训）。

    diag 传入一个 dict 时回填逐节点取数账本：
      nodes[node] = {rows, pages, ended}   每个节点拿到多少、翻了几页、是否见到末页
      truncated   = [{node, page, reason}] 没走完的节点（池子缩水的**取数侧**解释）
      emptyNodes  = [...]                  干净结束却一行都没有的节点
    调用方据此把「取数截断」与「市场真的变了」分开归因，不再一律报 pool_intent 不稳定。
    """
    out: Dict[str, dict] = {}
    ledger: Dict[str, dict] = {}
    truncated: List[dict] = []
    for node in SPOT_NODES:
        page_len = 200
        page = 1
        seen: set = set()
        ended = False
        while page <= max_pages:
            try:
                part, is_end = _spot_page(SPOT_URL % (page, page_len, node), timeout)
            except SpotTruncated as exc:
                truncated.append({"node": node, "page": page, "reason": str(exc)})
                break
            if is_end:
                ended = True
                break
            if page == 1 and 0 < len(part) < page_len:
                page_len = len(part)
            for r in part:
                code = str(r.get("code") or "").strip()
                if code:
                    seen.add(code)
                    if code not in out:
                        out[code] = r
            if len(part) < page_len:
                ended = True
                break
            page += 1
        else:
            truncated.append({"node": node, "page": page,
                              "reason": "翻到 max_pages=%d 仍未见末页" % max_pages})
        ledger[node] = {"rows": len(seen), "pages": page, "ended": ended}
    if diag is not None:
        diag["nodes"] = ledger
        diag["truncated"] = truncated
        diag["emptyNodes"] = [n for n, v in ledger.items() if v["ended"] and not v["rows"]]
        diag["total"] = len(out)
    return sorted(out.values(), key=lambda x: str(x.get("code")))


def load_snapshot_file(path: str) -> List[dict]:
    with open(path, encoding="utf-8") as fh:
        payload = json.load(fh)
    if isinstance(payload, dict):
        return list(payload.get("rows") or [])
    return list(payload)


def _stats_path(cache_dir: str, trade_date: str) -> str:
    return os.path.join(cache_dir, "shadow_stats_%s.json" % str(trade_date).replace("-", ""))


def _fetch_codes(codes: Sequence[str], trade_date: str, names: Dict[str, str],
                 cache_dir: str, history_days: int = 120,
                 reuse_cache: bool = True) -> Tuple[Dict[str, list], Dict, dict]:
    """逐票取日线（新浪优先、腾讯兜底），返回 (bars, sources, stats)。

    缓存只放影子自己的目录（data/cache/shadow），与生产 data/cache/signals 隔离；
    只有「覆盖 >=98% 且最后一根就是交易日」的缓存才复用，避免盘前空缓存冒充当日。
    """
    if reuse_cache:
        cached = qs.load_cache(cache_dir, trade_date)
        if cached is not None and len(cached.bars) >= max(1, int(0.98 * len(codes))):
            return cached.bars, dict(cached.sources_by_code), {
                "trade_date": str(trade_date), "fetched_at": cached.fetched_at,
                "elapsed_s": 0.0, "codes_target": len(codes),
                "codes_ok": len(cached.bars), "codes_fail": len(codes) - len(cached.bars),
                "fail_reasons": {}, "fail_sample": [], "per_code_sec": {},
                "reused": True,
            }

    start = (dt.date.fromisoformat(str(trade_date))
             - dt.timedelta(days=int(history_days * 1.7))).isoformat()
    bars: Dict[str, list] = {}
    sources: Dict[str, str] = {}
    fails: Dict[str, str] = {}
    per_code: Dict[str, float] = {}
    t0 = time.time()
    for i, code in enumerate(codes):
        name = names.get(code, "")
        errors = []
        started = time.time()
        for src, fn in ((qs.SOURCE_SINA, qs.fetch_sina_history),
                        (qs.SOURCE_TENCENT, qs.fetch_tencent_history)):
            try:
                got = fn(code, start, trade_date, name)
            except Exception as exc:             # noqa: BLE001
                errors.append("%s:%s" % (src.split(":")[0], type(exc).__name__))
                continue
            if got:
                bars[code] = got
                sources[code] = src
                break
            errors.append("%s:empty" % src.split(":")[0])
        else:
            fails[code] = "、".join(errors)
        per_code[code] = round(time.time() - started, 3)
        if (i + 1) % 500 == 0:
            print("[shadow] 取数 %d/%d，成功 %d 失败 %d，用时 %.0fs"
                  % (i + 1, len(codes), len(bars), len(fails), time.time() - t0))
    stats = {
        "trade_date": str(trade_date),
        "fetched_at": dt.datetime.now().replace(microsecond=0).isoformat(),
        "elapsed_s": round(time.time() - t0, 1),
        "codes_target": len(codes),
        "codes_ok": len(bars),
        "codes_fail": len(fails),
        "fail_reasons": _reason_counts(fails),
        "fail_sample": sorted(fails.items())[:20],
        "per_code_sec": per_code,
        "reused": False,
    }
    # 影子缓存（daily 复用 + 第 4 节清理对象）：quotes_YYYYMMDD.json
    try:
        qset = qs.QuoteSet(str(trade_date), bars, sorted(bars),
                           qs.SOURCE_SINA, True, qs.SOURCE_SINA,
                           dt.datetime.now().replace(microsecond=0).isoformat(),
                           sources_by_code=sources)
        qs.save_cache(cache_dir, qset)
    except Exception as exc:                     # noqa: BLE001 - 缓存失败不影响统计
        print("[shadow] 影子缓存写入失败：%s" % exc)
    return bars, sources, stats


def _reason_counts(fails: Dict[str, str]) -> Dict[str, int]:
    out: Dict[str, int] = {}
    for text in fails.values():
        key = "empty" if "empty" in text else (text.split(":")[-1] or "unknown")
        out[key] = out.get(key, 0) + 1
    return out


def save_shadow_quotes(conn, trade_date: str, bars: Dict[str, list],
                       sources: Dict[str, str], shadow_id: str) -> int:
    """把「当日那一根」写进 shadow_quote（**绝不碰 signal_quote**）。"""
    now = dt.datetime.now().replace(microsecond=0).isoformat()
    rows = []
    for code, lst in bars.items():
        hit = None
        for b in lst or []:
            if str(getattr(b, "date", "")) == str(trade_date):
                hit = b
        if hit is None:
            continue
        rows.append((str(trade_date), str(code), getattr(hit, "name", "") or "",
                     float(hit.open), float(hit.high), float(hit.low), float(hit.close),
                     float(hit.volume or 0.0), float(hit.amount or 0.0),
                     str(shadow_id), sources.get(code, ""), now))
    if not rows:
        return 0
    conn.executemany(
        "INSERT INTO shadow_quote (trade_date, code, name, open, high, low, close, "
        "volume, amount, shadow_id, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) "
        "ON CONFLICT (trade_date, code) DO UPDATE SET name=excluded.name, "
        "open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close, "
        "volume=excluded.volume, amount=excluded.amount, shadow_id=excluded.shadow_id, "
        "source=excluded.source, created_at=excluded.created_at", rows)
    conn.commit()
    return len(rows)


def adj_metrics(conn, codes: Sequence[str], trade_date: str) -> Tuple[float, float]:
    """目标池在 adj_factor 里的覆盖率与新鲜度（最新日 >= trade_date）。"""
    codes = list(codes)
    if not codes:
        return 0.0, 0.0
    chunk = 500
    cov = 0
    fresh = 0
    try:
        for i in range(0, len(codes), chunk):
            part = codes[i:i + chunk]
            ph = ", ".join("?" * len(part))
            cov += conn.execute(
                "SELECT COUNT(DISTINCT code) FROM adj_factor WHERE code IN (%s)" % ph,
                part).fetchone()[0]
            fresh += conn.execute(
                "SELECT COUNT(*) FROM (SELECT code FROM adj_factor WHERE code IN (%s) "
                "GROUP BY code HAVING MAX(date) >= ?)" % ph,
                part + [str(trade_date)]).fetchone()[0]
    except Exception:                            # noqa: BLE001 - 新库没有 adj_factor 时按 0 计
        return 0.0, 0.0
    return round(cov / float(len(codes)), 6), round(fresh / float(len(codes)), 6)


def _adj_elapsed_for_day(conn, trade_date: str) -> float:
    try:
        row = conn.execute(
            "SELECT MAX(elapsed_s) FROM adj_refresh_log WHERE trade_date = ? "
            "AND finished_at >= ?", (str(trade_date), str(trade_date) + "T15:35:00")).fetchone()
        return float(row[0]) if row and row[0] is not None else 0.0
    except Exception:                            # noqa: BLE001
        return 0.0


def prune_shadow_cache(cache_dir: str, keep_days: int) -> Dict:
    """只清理本模块自己的产物（quotes_*.json / shadow_stats_*.json），按日期留最新 N 天。"""
    out = {"removed": [], "bytes": 0, "kept": 0, "note": ""}
    if not os.path.isdir(cache_dir):
        return out
    pat = re.compile(r"^(?:quotes|shadow_stats)_(\d{8})\.json$")
    files = []
    for name in os.listdir(cache_dir):
        m = pat.match(name)
        if m:
            files.append((m.group(1), os.path.join(cache_dir, name)))
    files.sort(reverse=True)
    cut = dt.date.today() - dt.timedelta(days=max(1, int(keep_days)))
    for day, path in files:
        try:
            d = dt.date(int(day[:4]), int(day[4:6]), int(day[6:8]))
        except ValueError:
            continue
        if cut <= d:
            out["kept"] += 1
            continue
        try:
            size = os.path.getsize(path)
            os.unlink(path)
            out["removed"].append(os.path.basename(path))
            out["bytes"] += size
        except OSError:
            continue
    return out


def latest_shadow(conn, trade_date: str):
    try:
        return conn.execute(
            "SELECT * FROM shadow_run WHERE trade_date = ? ORDER BY created_at DESC LIMIT 1",
            (str(trade_date),)).fetchone()
    except Exception:                            # noqa: BLE001
        return None


def run_shadow(conn, *, trade_date: Optional[str] = None, cfg: Optional[dict] = None,
               snapshot_rows: Optional[Sequence[dict]] = None,
               cache_dir: Optional[str] = None, limit: int = 0,
               with_adj: bool = True, workers: int = 4) -> Dict:
    """跑一次影子全量。返回统计 dict；不抛「取数失败」类异常（由 status 表达）。"""
    cfg = cfg if cfg is not None else signal_env.load_cfg()
    day = str(trade_date or dt.date.today().isoformat())
    cache_dir = cache_dir or shadow_cache_dir(cfg)
    os.makedirs(cache_dir, exist_ok=True)
    ensure_schema(conn)

    spot_diag: Dict = {}
    rows = (list(snapshot_rows) if snapshot_rows is not None
            else fetch_spot_snapshot(diag=spot_diag))
    codes, names, dropped, total = build_target_pool(rows)
    if limit and limit > 0:
        codes = codes[:int(limit)]
    t0 = time.time()
    bars, sources, stats = _fetch_codes(codes, day, names, cache_dir)
    elapsed = round(time.time() - t0, 1)
    note_prefix = ""
    if stats.get("reused"):
        # 同一天重跑会复用影子缓存：耗时不能记 0（那样门槛就成了白送），
        # 沿用当日**首次实测**的全量耗时，并在 note 里写明是复用。
        prev = conn.execute(
            "SELECT MAX(elapsed_s) FROM shadow_run WHERE trade_date = ? AND codes_ok >= ?",
            (day, int(0.9 * len(codes)))).fetchone()
        if prev and prev[0]:
            elapsed = float(prev[0])
            note_prefix = "复用当日影子缓存（耗时沿用首次实测 %.0fs）；" % elapsed

    shadow_id = "sf-%s-%s" % (day.replace("-", ""), dt.datetime.now().strftime("%H%M%S"))
    rows_written = save_shadow_quotes(conn, day, bars, sources, shadow_id)

    fresh = sum(1 for c, lst in bars.items()
                if lst and str(getattr(lst[-1], "date", "")) == day)
    quote_fresh = round(fresh / float(len(bars)), 6) if bars else 0.0
    cache_bytes = 0
    try:
        cache_bytes = os.path.getsize(qs.cache_path(cache_dir, day))
    except OSError:
        pass

    adj_elapsed = 0.0
    if with_adj:
        try:
            import quant.data.adj_refresh as adj_refresh
            log_elapsed = _adj_elapsed_for_day(conn, day)
            if log_elapsed <= 0:
                res = adj_refresh.refresh_codes(
                    conn, codes, start="2023-01-01", end=day,
                    workers=workers, per_sleep=0.03, only_stale=True)
                adj_elapsed = res["elapsedSec"]
            else:
                adj_elapsed = log_elapsed
        except Exception as exc:                 # noqa: BLE001 - 复权失败不阻断影子行情
            print("[shadow] 复权刷新失败（不影响行情统计）：%s" % exc)
    adj_cov, adj_fresh = adj_metrics(conn, codes, day)

    coverage = round(len(bars) / float(len(codes)), 6) if codes else 0.0
    fail_rate = (round((len(codes) - len(bars)) / float(len(codes)), 6)
                 if codes else 0.0)
    status = "ok"
    if not codes:
        status = "empty_pool"
    elif spot_diag.get("truncated"):
        # 取数侧残缺优先于覆盖率/新鲜度：它是**根因**，后两者只是它的症状。
        status = "incomplete_spot"
    elif coverage < 0.5:
        status = "low_coverage"
    elif quote_fresh < 0.5:
        status = "stale_quotes"

    note = note_prefix + "影子全量：只记录不决策；目标池 %d（全市场 %d 剔 %d）" % (
        len(codes), total, sum(dropped.values()))
    if spot_diag.get("truncated"):
        note += "；快照取数不完整 [%s] ⇒ 目标池缩水先归因取数截断，不是市场变化" % "、".join(
            "%s p%d:%s" % (t["node"], t["page"], t["reason"])
            for t in spot_diag["truncated"])
    elif spot_diag.get("emptyNodes"):
        note += "；节点空返回 [%s]" % "、".join(spot_diag["emptyNodes"])
    conn.execute(
        "INSERT OR REPLACE INTO shadow_run (shadow_id, trade_date, created_at, decision_mode, "
        "is_shadow, is_decision, pool_intent_count, codes_ok, codes_fail, elapsed_s, "
        "quote_fresh_ratio, adj_cov_ratio, adj_fresh_ratio, adj_elapsed_s, quote_rows, "
        "cache_bytes, status, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (shadow_id, day, dt.datetime.now().replace(microsecond=0).isoformat(), DECISION_MODE,
         1, 0, len(codes), len(bars), len(codes) - len(bars), elapsed, quote_fresh,
         adj_cov, adj_fresh, adj_elapsed, rows_written, cache_bytes, status, note))
    conn.commit()

    keep = signal_env.cget_int(cfg, KEY_KEEP_DAYS, DEFAULT_KEEP_DAYS)
    pruned = prune_shadow_cache(cache_dir, keep)

    out = {
        "version": VERSION,
        "shadowId": shadow_id,
        "tradeDate": day,
        "decisionMode": DECISION_MODE,
        "isShadow": 1,
        "isDecision": 0,
        "allMarket": total,
        "dropped": dropped,
        "poolIntentCount": len(codes),
        "codesOk": len(bars),
        "codesFail": len(codes) - len(bars),
        "coverage": coverage,
        "failRate": fail_rate,
        "elapsedSec": elapsed,
        "quoteFreshRatio": quote_fresh,
        "quoteRows": rows_written,
        "adjCoverage": adj_cov,
        "adjFreshRatio": adj_fresh,
        "adjElapsedSec": adj_elapsed,
        "cacheBytes": cache_bytes,
        "cacheDir": cache_dir,
        "status": status,
        "spotFetch": spot_diag,
        "failReasons": stats["fail_reasons"],
        "failSample": stats["fail_sample"],
        "pruned": pruned,
        "note": note,
    }
    with open(_stats_path(cache_dir, day), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    return out
