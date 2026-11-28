# -*- coding: utf-8 -*-
"""regime 参数表机器校验（任务卡 103 活3 + W5）· verify_regime_budget.py

判据（Checker 范式，退出码 0/1）：
    R1  三处同数：终端 regimeConfig.ts / sentimentCurve.ts 原文
        === data/regime_budget.json === 引擎消费层（regime_budget 模块读的表）
    R2  档位判定阈值链逐字复现（regime_of_up_ratio 边界值抽样）
    R3  消费钩子：缺省不启用（现行默认一字不动）；指定档位/分位时预算三数
        === 表内数值（组合层建议消费的就是这张表）
    R4  平滑曲线：节点值逐字、p=50 锚定 warm 档现值
    R5  判定日清算登记在位（W5）：verdict_date=2027-01-14、归属引擎账本
"""

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))
for p in (os.path.join(_ROOT, "src"), os.path.join(_ROOT, "src", "quant", "portfolio")):
    if p not in sys.path:
        sys.path.insert(0, p)

from quant.portfolio import regime_budget as rb          # noqa: E402
from quant.portfolio import portfolio_env as penv        # noqa: E402


class Checker:
    def __init__(self):
        self.passed, self.failed = [], []

    def run(self, code, title, fn):
        try:
            ok, rows = fn()
        except Exception as exc:                          # noqa: BLE001
            ok, rows = False, ["自检本身抛异常：%s: %s" % (type(exc).__name__, exc)]
        print("[%s] %s" % ("PASS" if ok else "FAIL", title))
        for r in rows:
            print("    %s" % r)
        (self.passed if ok else self.failed).append(code)
        return ok

    def summary(self):
        total = len(self.passed) + len(self.failed)
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (total, len(self.passed), len(self.failed)))
        if self.failed:
            print("  未通过：%s" % "、".join(self.failed))
            return 1
        return 0


def check_r1():
    r = rb.verify_table()
    return bool(r["pass"]), [
        "逐数比对 %d 项，全部相等" % r["checked"],
    ] if r["pass"] else (False, r["fail"])


def check_r2():
    rows = []
    ok = True
    for up, want in ((29.9, "freeze"), (30.0, "repair"), (44.9, "repair"), (45.0, "warm"),
                     (59.9, "warm"), (60.0, "hot"), (74.9, "hot"), (75.0, "froth"),
                     (99.0, "froth"), (float("nan"), "warm"), (None, "warm")):
        got = rb.regime_of_up_ratio(up)
        ok = ok and got == want
        rows.append("%s%% -> %s（期望 %s）" % (up, got, want))
    return ok, rows + ["阈值链：<30 冰点 / <45 修复 / <60 发酵 / <75 高潮 / ≥75 亢奋；样本不足按发酵"]


def check_r3():
    rows = []
    # ① 缺省不启用：现行默认一字不动
    p0 = penv.params({})
    ok = abs(p0["position_cap"] - 0.10) < 1e-12 and abs(p0["total_pos_cap"] - 0.80) < 1e-12 \
        and "regime" not in p0
    rows.append("缺省（不配情绪档位）：单票 %.2f / 总仓 %.2f，无 regime 字段 —— 现行默认不动" % (p0["position_cap"], p0["total_pos_cap"]))
    # ② 指定档位：预算三数 === 表
    for regime, up in (("freeze", 21.9), ("froth", 90.0)):
        cfg = {"组合": {"情绪档位": {"up_ratio": up}}}
        p = penv.params(cfg)
        b = rb.budget_of(regime)
        good = (abs(p["position_cap"] - b["max_per_stock"]) < 1e-12
                and abs(p["total_pos_cap"] - b["max_total_risk"]) < 1e-12
                and p["max_positions"] == b["max_positions"]
                and p["regime"]["regime"] == regime
                and p["regime"]["source"] == "data/regime_budget.json")
        ok = ok and good
        rows.append("%s（up_ratio=%s）：单票 %.2f / 只数 %d / 总风险 %.3f === 表内数值，来源 %s"
                    % (rb.regime_cn(regime), up, p["position_cap"], p["max_positions"],
                       p["total_pos_cap"], p["regime"]["source"]))
    # ③ 分位曲线进消费层
    p3 = penv.params({"组合": {"情绪档位": {"pctl": 50}}})
    b50 = rb.budget_at_pctl(50)
    ok = ok and abs(p3["position_cap"] - b50["max_per_stock"]) < 1e-12
    rows.append("pctl=50（平滑曲线）：单票 %.3f === 曲线锚点（warm 现值）" % p3["position_cap"])
    return ok, rows


def check_r4():
    t = rb._table()["curve"]
    rows = ["节点 %s / 总风险 %s / 单票 %s / 只数 %s"
            % (t["nodes"], t["max_total_risk"], t["max_per_stock"], t["max_positions"])]
    ok = True
    for p, regime in ((10, "freeze"), (30, "repair"), (50, "warm"), (70, "hot"), (90, "froth")):
        b = rb.budget_at_pctl(p)
        w = rb.budget_of(regime)
        good = (abs(b["max_per_stock"] - w["max_per_stock"]) < 1e-12
                and b["max_positions"] == w["max_positions"]
                and abs(b["max_total_risk"] - w["max_total_risk"]) < 1e-12)
        ok = ok and good
        rows.append("p=%d -> %s（与 %s 档表值逐字一致）" % (p, b, regime))
    return ok, rows


def check_r5():
    liq = rb.liquidation()
    ok = (liq.get("verdict_date") == "2027-01-14"
          and "引擎" in str(liq.get("owner"))
          and "清算" in str(liq.get("action")))
    return ok, [
        "判定日 verdict_date = %s" % liq.get("verdict_date"),
        "清算归属：%s" % liq.get("owner"),
        "动作：%s" % liq.get("action"),
        "登记位置：data/regime_budget.json liquidation 字段 + docs/风控预算_regime.md",
    ]


def main():
    ck = Checker()
    ck.run("R1", "三处同数：终端源码 === 参数表 === 消费层", check_r1)
    ck.run("R2", "档位判定阈值链（含边界与 NaN 兜底）", check_r2)
    ck.run("R3", "消费钩子：缺省不动 + 指定档位预算三数 === 表", check_r3)
    ck.run("R4", "平滑曲线节点与 warm 锚点", check_r4)
    ck.run("R5", "判定日 2027-01-14 清算登记在位（W5）", check_r5)
    return ck.summary()


if __name__ == "__main__":
    sys.exit(main())
