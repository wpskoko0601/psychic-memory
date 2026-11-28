# -*- coding: utf-8 -*-
"""全市场名称表刷新 / 新鲜度判定（src/quant/data/stock_names.json）。

【为什么必须有这个模块】准入规则里的「ST·退市」是**靠名称判定**的：
`src/quant/signals/universe.py` 的 exclusion_of 只认名称里的 `ST` / `退`。
2026-09-11 的快照用到 11-05 已产生两类错误（实测）：
  · 漏判新 ST：000972 *ST中基、600363 ST联光（当天照常进池）；
  · 误剔已摘帽：300096 / 300211 / 300527 / 603517 / 603838。
所以名称表不是「展示数据」，是**准入判据的输入**，必须能刷新、能判新鲜。

数据源：新浪 Market_Center.getHQNodeData（sh_a / sz_a / hs_bjs 三个节点，每页 200）。
写入方式：先写 .tmp 再 os.replace 原子替换；写完**读回逐条比对**，防止乱码覆盖。
文件格式（新版）：
    {"_meta": {"as_of": "YYYY-MM-DD", "updated_at": "...", "count": N, ...},
     "names": {"000001": "平安银行", ...}}
旧版是扁平的 {"code": "name"}，读取时兼容；但旧版**没有内容时间戳**，
无法证明新鲜 ⇒ status() 直接判红（这正是 09-11 快照该有的待遇）。

命令行：python scripts/refresh_stock_names.py [--dry-run] [--json]
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
# 名称表与 universe.stock_names() 读的是同一份：src/quant/data/stock_names.json
NAME_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stock_names.json")

# 【阈值 10 天】为什么不是 7：A 股最长连休（春节/国庆，含周末）可到 9~10 个自然日，
# 节日期间主链不跑、名称也不会变；取 10 天可避免节后误红。
# 同时 10 天 ≈ 7 个交易日，足够让一批 ST 变更（通常提前 1~2 日公告）全部错过 ⇒ 必须红。
MAX_AGE_DAYS = 10

SOURCE = "sina:Market_Center.getHQNodeData(sh_a,sz_a,hs_bjs)"
GENERATOR = "scripts/refresh_stock_names.py"
BASE = ("http://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
        "Market_Center.getHQNodeData?page=%d&num=%d&sort=symbol&asc=1&node=%s&symbol=&_s_r_a=page")
NODES = ("sh_a", "sz_a", "hs_bjs")
PAGE_SIZE = 200
MAX_PAGES = 40            # 单节点上限：sh_a 2317 / 200 ≈ 12 页，留冗余
MIN_COUNT = 5000          # 2026-11-05 全市场 5,577 只；少于 5,000 视为源异常，拒绝落盘


def board_of(code: str) -> str:
    c = str(code)
    if c.startswith(("688", "689")):
        return "科创板"
    if c.startswith(("4", "8", "92")):
        return "北交所"
    if c.startswith(("300", "301")):
        return "创业板"
    return "主板"


def _is_st_name(name: str) -> bool:
    """与 universe.exclusion_of 同一判据：名称含 ST（含 *ST）或 退。"""
    n = str(name or "").upper()
    return "ST" in n or "退" in str(name or "")


def _fetch_page(node: str, page: int, timeout: float = 15.0) -> list:
    url = BASE % (page, PAGE_SIZE, node)
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0",
        "Referer": "http://vip.stock.finance.sina.com.cn/"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", errors="replace")
    if raw.strip().startswith("["):
        return json.loads(raw)
    m = re.search(r"\[.*\]", raw, re.S)
    return json.loads(m.group(0)) if m else []


def fetch_all_names(timeout: float = 15.0) -> tuple:
    """返回 (names, stats)。names={6位代码: 名称}，stats={节点: 只数}。"""
    names, stats = {}, {}
    for node in NODES:
        got = 0
        page_len = 0            # 源可能忽略 num（实测只回 100 行/页），用第一页实际长度做页长
        for page in range(1, MAX_PAGES + 1):
            rows = _fetch_page(node, page, timeout=timeout)
            if not rows:
                break
            if not page_len:
                page_len = len(rows)
            for row in rows:
                sym = str(row.get("symbol", "")).strip().lower()
                nm = str(row.get("name", "")).strip()
                code = re.sub(r"^(sh|sz|bj)", "", sym)
                if len(code) == 6 and code.isdigit() and nm:
                    names[code] = nm
                    got += 1
            if len(rows) < page_len:      # 短页 = 最后一页
                break
        stats[node] = got
    return names, stats


def validate(names: dict) -> None:
    """源数据质量闸：不合格就不许覆盖旧表。"""
    if len(names) < MIN_COUNT:
        raise ValueError("只拉到 %d 只（下限 %d），源可能不完整，拒绝覆盖" % (len(names), MIN_COUNT))
    bad = [c for c, n in names.items() if not str(n).strip() or "\ufffd" in str(n)]
    if bad:
        raise ValueError("名称含空值/乱码（%d 只，例：%s）" % (len(bad), bad[:5]))
    for anchor in ("600519", "000001"):
        if anchor not in names:
            raise ValueError("锚点 %s 缺失，源可能被截断" % anchor)


def load_payload(path: str = NAME_PATH) -> tuple:
    """返回 (meta, names)；兼容旧扁平格式（meta={}）。

    【2026-11-13】新版格式坏了必须**抛错**，不许退化成扁平解析。
    旧写法只认 `names` 是 dict 这一种情况，其余一律当扁平表 —— 于是
    `{"_meta": {...}, "names": [...]}`（names 类型错/键丢失）会被解析成
    `{"_meta": "<整个元信息的字符串>", "names": "<...>"}` 这样一张**假名称表**：
    代码 "_meta" 映射到一段 JSON 文本。universe.stock_names() 当时也照抄了这套，
    实测它真的把 `_meta` 当成一只股票返回。名称是 ST 准入的输入，假表比空表更坏。
    """
    if not os.path.exists(path):
        return {}, {}
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict):
        raise ValueError("名称表顶层不是对象（%s）" % type(raw).__name__)
    if "_meta" in raw or "names" in raw:          # 认领了新版格式，就按新版校验
        if not isinstance(raw.get("names"), dict):
            raise ValueError("新版名称表的 names 不是对象（%s）：文件损坏，不当扁平表解析"
                             % type(raw.get("names")).__name__)
        return dict(raw.get("_meta") or {}), {str(k): str(v) for k, v in raw["names"].items()}
    return {}, {str(k): str(v) for k, v in raw.items()}


def build_payload(names: dict, as_of: str = None) -> dict:
    today = as_of or dt.date.today().isoformat()
    return {"_meta": {"as_of": today,
                      "updated_at": dt.datetime.now().isoformat(timespec="seconds"),
                      "count": len(names),
                      "source": SOURCE,
                      "generator": GENERATOR},
            "names": {k: names[k] for k in sorted(names)}}


def write_payload(payload: dict, path: str = NAME_PATH) -> None:
    """原子写 + 读回校验（防乱码/半截文件覆盖）。"""
    text = json.dumps(payload, ensure_ascii=False, indent=1) + "\n"
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, path)
    back_meta, back_names = load_payload(path)
    if back_names != payload["names"]:
        raise ValueError("写后读回不一致：可能编码损坏，已中止（旧表仍在 %s.bak 之外的上一版？）" % path)
    if any("\ufffd" in n for n in back_names.values()):
        raise ValueError("写后读回发现乱码字符，拒绝接受这次写入")


def diff_names(old: dict, new: dict) -> dict:
    """比较两份名称表，给出 ST 剔除集的变化（这是唯一会影响准入的部分）。"""
    common = set(old) & set(new)
    st_entered = sorted(c for c in common if not _is_st_name(old[c]) and _is_st_name(new[c]))
    st_left = sorted(c for c in common if _is_st_name(old[c]) and not _is_st_name(new[c]))
    renamed = sorted(c for c in common if old[c] != new[c])
    return {"added": sorted(set(new) - set(old)),
            "removed": sorted(set(old) - set(new)),
            "renamed": renamed,
            "st_entered": st_entered,
            "st_left": st_left,
            "oldStCount": sum(1 for n in old.values() if _is_st_name(n)),
            "newStCount": sum(1 for n in new.values() if _is_st_name(n))}


def refresh(dry_run: bool = False, timeout: float = 15.0) -> dict:
    """抓全市场名称 → 校验 → 原子写。幂等：同一份源重复摞写不会改变 names。"""
    old_meta, old_names = load_payload()
    new_names, stats = fetch_all_names(timeout=timeout)
    validate(new_names)
    diff = diff_names(old_names, new_names)
    if not dry_run:
        write_payload(build_payload(new_names))
    return {"ok": True, "dryRun": dry_run, "nodeCounts": stats,
            "oldCount": len(old_names), "newCount": len(new_names),
            "oldAsOf": str(old_meta.get("as_of") or "")[:10] or None,
            "added": len(diff["added"]), "removed": len(diff["removed"]),
            "renamed": len(diff["renamed"]),
            "oldStCount": diff["oldStCount"], "newStCount": diff["newStCount"],
            "stEntered": diff["st_entered"], "stLeft": diff["st_left"],
            "stEnteredSample": ["%s %s→%s" % (c, old_names[c], new_names[c])
                                for c in diff["st_entered"][:20]],
            "stLeftSample": ["%s %s→%s" % (c, old_names[c], new_names[c])
                             for c in diff["st_left"][:20]]}


def status(path: str = NAME_PATH, max_age_days: int = MAX_AGE_DAYS, today: str = None) -> dict:
    """名称表新鲜度。返回 {ok, asOf, ageDays, count, legacy, note}。"""
    if not os.path.exists(path):
        return {"ok": False, "asOf": None, "ageDays": None, "count": 0,
                "legacy": False, "note": "名称表不存在：%s" % path}
    try:
        meta, names = load_payload(path)
    except Exception as exc:                       # noqa: BLE001
        return {"ok": False, "asOf": None, "ageDays": None, "count": 0,
                "legacy": False, "note": "名称表读不了：%s" % exc}
    as_of = str(meta.get("as_of") or "")[:10]
    base = {"asOf": as_of or None, "count": len(names)}
    # 【2026-11-13 补死判据】原来 count 只**报**不**判**：names={} 配上今天的时间戳
    # 照样 ok=True。实测两种构造都判绿（空表谎报 count=5579 / 空表 count=0）。
    # 后果不是「少几只名称」而是 universe.stock_names() 返回空表 ⇒ 每只票 name 为空
    # ⇒ ST 挡门整段失效，而 signal_health 判据⑥ 还说名称表新鲜。这正是本模块
    # 头注里写明要防的那件事，只是防在了写入侧（validate），没防在读出侧。
    if not names:
        return dict(base, ok=False, ageDays=None, legacy=False,
                    note="名称表是空的（0 只）：时间戳再新也无名称可判，ST 挡门会失效")
    # count 自洽：写入时 build_payload 记了只数，读出时不符就是内容被动过/截断。
    # 用自洽而不是绝对下限，是为了不误杀小表（自检/夹具），又能抓住真实截断。
    declared = meta.get("count")
    if declared is not None:
        try:
            declared_n = int(declared)
        except (TypeError, ValueError):
            return dict(base, ok=False, ageDays=None, legacy=False,
                        note="_meta.count 不是整数（%r）：元信息损坏" % (declared,))
        if declared_n != len(names):
            return dict(base, ok=False, ageDays=None, legacy=False,
                        note="名称表只数不自洽：_meta.count=%d 但实际 %d 只（内容被截断或改写）"
                             % (declared_n, len(names)))
    if not as_of:
        return dict(base, ok=False, ageDays=None, legacy=True,
                    note="旧格式无内容时间戳（as_of），无法证明新鲜；跑 scripts/refresh_stock_names.py")
    try:
        d0 = dt.date.fromisoformat(as_of)
    except ValueError:
        return dict(base, ok=False, ageDays=None, legacy=False, note="as_of 不是合法日期：%r" % as_of)
    now = dt.date.fromisoformat(today) if today else dt.date.today()
    age = (now - d0).days
    ok = 0 <= age <= int(max_age_days)
    note = ("新鲜：%s（%d 天前，阈值 %d 天）" % (as_of, age, max_age_days) if ok
            else "过期：%s（%d 天前，阈值 %d 天），ST/退市/摘帽可能已漂移" % (as_of, age, max_age_days))
    return dict(base, ok=ok, ageDays=age, legacy=False, note=note)
