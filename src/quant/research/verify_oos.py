# -*- coding: utf-8 -*-
"""研究线 · 外推检验自检脚本（verify-oos-0.1.0）。

对应 oos_diagnostics 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_oos.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  O1  模块可导入、导出齐全
  O2  滚动前向 OOS：真信号组 mean IC 显著 > 0，薄样本退化为单点 IC 不抛异常
  O3  IC 分桶衰减：真信号组能算出多桶、首末桶 IC 差合理
  O4  置换检验：真信号组 p<0.05、噪声组 p>=0.05（能区分预测力）
  O5  Deflated Sharpe：真信号组 DSR>0.95（纠过拟合后仍显著）
  O6  diagnose 聚合：真信号组 flags 不含"不显著/过拟合"误报
"""

from __future__ import annotations

import math
import random
import sys

try:
    import quant.research.oos_diagnostics as m
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.oos_diagnostics as m


def _build(rng: random.Random, T: int, n: int, ic: float, noise: float = 1.0):
    fs, fwd, strat = [], [], []
    for _ in range(T):
        ss, rr = [], []
        for _ in range(n):
            s = rng.gauss(0, 1)
            r = ic * s + rng.gauss(0, noise)
            ss.append(s)
            rr.append(r)
        fs.append(ss)
        fwd.append(rr)
        strat.append(ic * 0.1 + rng.gauss(0, 0.01))
    return fs, fwd, [float("nan")] + strat


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def main() -> int:
    print("=== verify_oos (%s) ===" % m.OOS_DIAGNOSTICS_VERSION)
    all_ok = True

    # O1 导入与导出
    need = {"walk_forward_ic", "ic_decay_by_bucket", "permutation_sharpe_pvalue",
            "deflated_sharpe_ratio", "diagnose"}
    ok = all(hasattr(m, x) for x in need)
    all_ok &= _pass("O1 模块导入与导出齐全", ok,
                    "" if ok else "缺: %s" % (need - set(dir(m))))

    # 构造两组数据
    rng_sig = random.Random(7)
    fs_sig, fwd_sig, st_sig = _build(rng_sig, 120, 30, 0.3)
    rng_noi = random.Random(3)
    fs_noi, fwd_noi, st_noi = _build(rng_noi, 120, 30, 0.0)

    # O2 滚动前向 OOS
    wf = m.walk_forward_ic(fs_sig, fwd_sig, n_splits=5)
    thin = m.walk_forward_ic(fs_sig[:3], fwd_sig[:3], n_splits=5)  # 薄样本
    ok = (wf["mean_ic"] is not None and not math.isnan(wf["mean_ic"])
          and wf["mean_ic"] > 0.1 and thin["thin"] is True)
    all_ok &= _pass("O2 滚动OOS·真信号meanIC>0.1且薄样本降级不崩", ok,
                    "mean_ic=%.3f thin=%s" % (wf["mean_ic"], thin["thin"]))

    # O3 IC 分桶衰减
    decay = m.ic_decay_by_bucket(fs_sig, fwd_sig, bucket_days=20)
    ok = (decay["n_buckets"] >= 3 and decay["mean_ic"] is not None
          and not math.isnan(decay["mean_ic"]) and decay["mean_ic"] > 0.1)
    all_ok &= _pass("O3 IC分桶·真信号多桶均值>0.1", ok,
                    "n_buckets=%d mean_ic=%.3f" % (decay["n_buckets"], decay["mean_ic"]))

    # O4 置换检验区分力
    p_sig = m.permutation_sharpe_pvalue(fs_sig, fwd_sig, n_perm=300, seed=7)["p_value"]
    p_noi = m.permutation_sharpe_pvalue(fs_noi, fwd_noi, n_perm=300, seed=3)["p_value"]
    ok = (p_sig is not None and p_sig < 0.05
          and p_noi is not None and p_noi >= 0.05)
    all_ok &= _pass("O4 置换·真信号p<0.05 噪声p>=0.05", ok,
                    "p_sig=%.4f p_noi=%.4f" % (p_sig, p_noi))

    # O5 Deflated Sharpe
    dsr = m.deflated_sharpe_ratio(st_sig, n_trials=20)["dsr"]
    ok = (dsr is not None and not math.isnan(dsr) and dsr > 0.95)
    all_ok &= _pass("O5 DSR·真信号>0.95", ok, "dsr=%.3f" % (dsr if dsr else float("nan")))

    # O6 diagnose 聚合无误报
    d = m.diagnose(fs_sig, fwd_sig, st_sig, n_splits=5, n_perm=300, n_trials=20)
    bad_flags = [f for f in d["flags"] if "不显著" in f or "过拟合" in f]
    ok = len(bad_flags) == 0
    all_ok &= _pass("O6 diagnose·真信号无误报flag", ok,
                    ("flags=%s" % d["flags"]) if not ok else "clean")

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
