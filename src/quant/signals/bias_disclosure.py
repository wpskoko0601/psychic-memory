# -*- coding: utf-8 -*-
"""回测偏差披露（bias-disclosure-0.2.0，2026-10-26 巡检 #11 / #12 / #14）。

一句话：**回测的每个数字都必须带着"它少算了什么"一起出现。**

要治的病
--------
三件事各自都存在，而且各自都被"知道"了，但**没有任何一条结论带着它们出门**：

  #11 零滑点         `signal_backtest_run.slippage_bps` 实测全是 0、
                     `calibrated=false` ⇒ 扣的成本只有手续费，没有价差冲击。
                     报告照样打"收益净 +2.24%"，看起来已经是"净"的了。
  #12 涨跌停不重放   `canonical_backtest.py` 自己在注释里写明"涨跌停限制不重放"——
                     也就是一字板涨停也能买进、跌停也能卖出。这会把收益往上抬，
                     而且抬得最多的时候正是信号最强的时候（能涨停的票）。
  #14 幸存者偏差     池子是"当前成分"，退市的票不在里面。`survivor_note` 记了这件事，
                     但它是一段附注，不是结论的一部分。
                     【0.2.0】handled 改由 `pool_source` 列判定（PIT ⇒ 已处理），
                     不再靠 note 里有没有「当前成分 / 幸存者」这几个字 —— 那个门槛
                     在生产 14/14 条 run 上全部落空，池子出处被丢成空串；而 PIT
                     明明消除了偏差，却因为 note 含「幸存者」反被判成未处理。
                     披露同时带上 poolSource / poolSize，让人看得出用的是哪个池。

共同点：病不在"不知道"，在**"知道了但没写进结论"**。所以这个模块不做建模，
只做一件事：把已知的三处缺口翻译成一句人话，跟着每个回测数字一起落库，
并且**决定这个数字能不能被当成实盘预期**。

判定规则（唯一一处，别处不许另写）
    · 任一硬缺口未补 ⇒ `verdict = "仅可用于相对排序"`
      硬缺口 = 零滑点 / 涨跌停未重放 / 幸存者偏差未处理
    · 三个都补上 ⇒ `verdict = "可用于实盘预期（仍需前向验证）"`
      —— 注意"仍需前向验证"这半句不许删：历史拟合得再好也代替不了前向。

为什么给"相对排序"这个出口
--------------------------
零滑点会同时抬高所有标的的收益，**排序大体不变**；涨跌停不重放会偏好"能涨停的票"，
排序会被扭曲；幸存者偏差会抬高整体但不改变当年横截面。
所以：
    · 只有零滑点 ⇒ 相对排序可用，绝对收益不可用；
    · 有涨跌停或幸存者偏差 ⇒ 连排序都要打折（本模块一并按"仅相对排序"给，
      但把哪一条在拖后腿写清楚，让读的人自己决定信到什么程度）。
"""

from __future__ import annotations

from typing import Any, Dict, Optional

BIAS_DISCLOSURE_VERSION = "bias-disclosure-0.2.0"

VERDICT_RANK_ONLY = "仅可用于相对排序"
VERDICT_LIVE = "可用于实盘预期（仍需前向验证）"


def _get(meta: Dict, key: str, default=None):
    if isinstance(meta, dict):
        return meta.get(key, default)
    try:                                    # sqlite3.Row
        return meta[key]
    except (KeyError, IndexError, TypeError):
        return default


def disclosure(meta: Dict, *, survivor_note: str = "",
               limit_move_modeled: bool = False) -> Dict[str, Any]:
    """生成一份偏差披露。`meta` 可以是 signal_backtest_run 的一行，也可以是 dict。

    返回结构固定四个缺口 + 一句 verdict + 一句 summary（可直接打进报告）。
    """
    bps = _get(meta, "slippage_bps")
    try:
        bps_f = float(bps or 0.0)
    except (TypeError, ValueError):
        bps_f = 0.0
    model_json = str(_get(meta, "slippage_model_json") or "")
    calibrated = "calibrated" in model_json and "true" in model_json.lower()

    fee = _get(meta, "round_trip_fee")
    try:
        fee_f = float(fee or 0.0)
    except (TypeError, ValueError):
        fee_f = 0.0

    # ---- ① 滑点 ----
    slippage = {
        "modeled": bps_f > 0,
        "bps": bps_f,
        "calibrated": bool(calibrated),
        "note": ("未建模滑点：成本只含手续费，不含买卖价差与冲击成本。"
                 "真实成交价会更差，收益被系统性高估。"
                 if bps_f <= 0 else
                 "滑点 %.2fbps%s" % (bps_f, "" if calibrated else "（未用真实成交校准）")),
    }

    # ---- ② 涨跌停 ----
    limit_move = {
        "modeled": bool(limit_move_modeled),
        "note": ("涨跌停不重放：一字板涨停也能买入、跌停也能卖出。"
                 "信号最强的票恰恰最容易涨停 ⇒ 收益被高估，且集中在最赚钱的那部分样本上。"
                 if not limit_move_modeled else "涨跌停可成交性已过滤"),
    }

    # ---- ③ 幸存者偏差 ----
    # handled 由**池子来源**（pool_source 列）判定，不再靠 note 里有没有
    # 「当前成分 / 幸存者」这几个字。旧写法两头都错，生产 14/14 条实测：
    #   · registry 权威池的 note 是「来自池注册表权威池（信号日 X）」，不含关键词
    #     ⇒ 池子出处被丢成空串，披露只剩一句通用兜底，看不出用的是哪个池、多少只；
    #   · PIT 的 note 写着「已消除幸存者偏差」，含关键词 ⇒ 反而被判成未处理。
    # pool_source 是引擎落库的结构化列（backtest_core meta），比字符串匹配可靠。
    pool_source = str(_get(meta, "pool_source") or "")
    pool_size = _get(meta, "pool_size")
    surv_handled = pool_source.startswith("pit:")
    try:
        size_txt = "%d 只" % int(pool_size)
    except (TypeError, ValueError):
        size_txt = "只数未记录"
    if surv_handled:
        default_note = ("池子来源 %s（%s）：逐时点成分（as-of），已消除幸存者偏差"
                        % (pool_source, size_txt))
    else:
        default_note = ("池子来源 %s（%s）：成分为当前时点快照，退市/剔除的票不在样本里 "
                        "⇒ 收益被高估（退市的通常是差的）"
                        % (pool_source or "未记录", size_txt))
    sn = str(survivor_note or "") or default_note
    survivorship = {
        "handled": surv_handled,
        "poolSource": pool_source,
        "poolSize": pool_size,
        "note": sn[:200],
    }

    # ---- ④ 成本 ----
    # 【2026-10-26 顺手查出来的账实不符】库里有历史 run 的 round_trip_fee
    # 是 0，但同一行的「净」口径与「毛」口径**明显不同**（扣过费）——
    # 说明当时确实按 0.16% 扣了，只是没把这个值写进库。字段有 DEFAULT 0 兜着，
    # 于是"没记录"和"真的是零成本"在库里长得一模一样。
    # 判据：费率列为 0，而净/毛口径有差异 ⇒ 扣过费但费率未记录（不是零成本）。
    #
    # 【0.2.0 补一个反例】净口径**整列为 0 而毛口径非 0** 不是「扣过费」：
    # summarize_picks 的 _net() 在 return_pct_net 缺失时回退毛收益，费率为 0 时
    # 净必等于毛 ⇒ 净=0 只能是老记录根本没算净口径（_RUN_NULL_DEFAULTS 填 0）。
    # 生产 14 条里有 8 条长这样，旧判据一旦拿到这几列就会把它们误报成「扣过费」。
    wr = _get(meta, "win_rate")
    wrn = _get(meta, "win_rate_net")
    av = _get(meta, "avg_return")
    avn = _get(meta, "avg_return_net")
    fee_hidden = False
    net_missing = False
    try:
        if fee_f <= 0 and wr is not None and wrn is not None:
            gross_nz = (abs(float(wr)) > 1e-9
                        or (av is not None and abs(float(av)) > 1e-9))
            net_zero = (abs(float(wrn)) <= 1e-9
                        and (avn is None or abs(float(avn)) <= 1e-9))
            if gross_nz and net_zero:
                net_missing = True
            else:
                fee_hidden = (abs(float(wr) - float(wrn)) > 1e-9 or
                              (av is not None and avn is not None
                               and abs(float(av) - float(avn)) > 1e-9))
    except (TypeError, ValueError):
        fee_hidden = False
        net_missing = False

    if fee_f > 0:
        cost_note = "往返费率 %.6f（%.4f%%）" % (fee_f, fee_f * 100.0)
    elif net_missing:
        cost_note = ("库内费率记为 0，且净口径整列为 0 而毛口径非 0 ⇒ **净口径根本没算**"
                     "（老记录 DEFAULT 0 填充）。既不是零成本、也不是扣过费；"
                     "净口径数字不可采信，要用当前费率重算。")
    elif fee_hidden:
        cost_note = ("库内费率记为 0，但净口径与毛口径不同 ⇒ **确实扣过费、费率未入库**。"
                     "费率是多少只能去翻当时的配置，库里的 0 不可采信。")
    else:
        cost_note = "费率未记录（若净口径=毛口径，则这次真的是零成本）"
    cost = {"roundTripFee": fee_f, "hidden": fee_hidden,
            "netMissing": net_missing, "note": cost_note}

    hard_gaps = []
    if not slippage["modeled"]:
        hard_gaps.append("零滑点")
    if not limit_move["modeled"]:
        hard_gaps.append("涨跌停未重放")
    if not survivorship["handled"]:
        hard_gaps.append("幸存者偏差未处理")

    verdict = VERDICT_LIVE if not hard_gaps else VERDICT_RANK_ONLY
    if hard_gaps:
        summary = ("这组数字**不能当实盘预期**：%s。只能用来比「哪个策略相对更好」。"
                   % "、".join(hard_gaps))
    else:
        summary = ("三处硬缺口（滑点 / 涨跌停 / 幸存者）均已补，"
                   "可作实盘预期参考 —— 但仍需前向验证。")

    return {
        "version": BIAS_DISCLOSURE_VERSION,
        "slippage": slippage,
        "limitMove": limit_move,
        "survivorship": survivorship,
        "cost": cost,
        "hardGaps": hard_gaps,
        "verdict": verdict,
        "summary": summary,
    }


def summary_line(d: Dict[str, Any]) -> str:
    """一行版（CLI / 报告首行用）。"""
    gaps = d.get("hardGaps") or []
    return "口径：%s%s" % (
        d.get("verdict", ""),
        ("（缺口：%s）" % "、".join(gaps)) if gaps else "")


def to_json(d: Dict[str, Any]) -> str:
    import json
    return json.dumps(d, ensure_ascii=False)
