# -*- coding: utf-8 -*-
"""regime 开关预注册闸门（regime-switch-prereg-1.0.0，2026-10-25 甲方第三步）。

【为什么存在】
甲方明确：熊市正 alpha、牛市负 alpha，目前只有 2 个 regime 点（2025 牛市 design、
2026 熊市 holdout）。这是 N=2 的结论，不能当定律。启用「熊/震荡市开关」
（即模型里的 regime_flip）之前，必须先写死一套标定规则，**不许事后改、不许拿新数据
反推阈值**。本模块把那套规则落成机器可查的常量 + 判定函数。

【写死的阈值（任何改动 = 新 prereg 版本 + 新 ID + 旧版归档；新阈值不得对已有数据回测套用）】
1. 最小 regime 样本量：至少 2 个「熊/震荡」段 **且** 2 个「牛市」段 = ≥4 个独立 regime 段。
   · 当前只有 2 个历史点（design 牛、holdout 熊），**不够**。
   · 每段必须是**干净前向段**里用客观规则（factor_lib.regime_of 的 20 日指数动量，或等价的
     低动量=震荡规则）归类出来的，禁止事后按结果挑段。
   · 每段至少 MIN_REGIME_DAYS=120 个干净前向交易日（与终审门槛一致）。
2. 每段显著性门槛：同池随机对照的 |t| ≥ T_SIG_PER_REGIME=2.0（5% 双侧，与终审 t 门槛同源）。
3. 幅度门槛：期望方向侧的年化成本后净 alpha 幅度必须 ≥ ALPHA_MAG_FLOOR_PP=5.0pp，
   防「微小但显著」被误当真信号。
4. 方向一致性：期望方向（熊/震荡 → 正；牛 → 负）必须在每种类型的**所有**段都同号，零例外。
5. 启用规则：regime_flip 只允许在以上**全部**满足时置 True；否则必须保持 False，
   前向观察继续攒样本。

【纯 math 纪律】
不取数、不落库、不联网。只做阈值判定。regime 分类交由调用方用客观规则完成，
本模块只认传入的 regime_type / days / t / alpha_pp。
"""
from __future__ import annotations

from typing import Dict, List, Optional, Sequence

__all__ = [
    "REGIME_SWITCH_PREREG_VERSION",
    "N_REGIMES_MIN_BEAR_OSC",
    "N_REGIMES_MIN_BULL",
    "MIN_REGIME_DAYS",
    "T_SIG_PER_REGIME",
    "ALPHA_MAG_FLOOR_PP",
    "EXPECTED_POSITIVE_TYPES",
    "EXPECTED_NEGATIVE_TYPES",
    "expected_sign",
    "SwitchEval",
    "evaluate_switch_eligibility",
    "is_switch_allowed",
]

# ★★★ 以下常量全部写死，改动需走变更控制（见 docs/regime_switch_prereg.md）★★★
REGIME_SWITCH_PREREG_VERSION = "regime-switch-prereg-1.0.0"

# 1) 最小 regime 样本量
N_REGIMES_MIN_BEAR_OSC = 2      # 至少 2 个熊/震荡段
N_REGIMES_MIN_BULL = 2          # 至少 2 个牛市段
MIN_REGIME_DAYS = 120           # 每段至少 120 个干净前向交易日

# 2) 每段显著性门槛（同池随机对照）
T_SIG_PER_REGIME = 2.0          # |t| >= 2.0

# 3) 幅度门槛（年化、成本后、净；期望方向侧）
ALPHA_MAG_FLOOR_PP = 5.0        # 幅度 >= 5pp 才有经济意义

# 4) 方向期望（客观规则归类：factor_lib.regime_of 的 bull/bear；震荡另由低动量规则归出）
EXPECTED_POSITIVE_TYPES = ("bear", "osc")   # 熊/震荡 ⇒ 期望正 alpha
EXPECTED_NEGATIVE_TYPES = ("bull",)          # 牛市 ⇒ 期望负 alpha

# 归类源（客观、非事后挑）：factor_lib.regime_of（指数 20 日动量 >0 牛 / <=0 熊）
# 震荡(osc) 的归类规则（预注册）：|20 日动量| 落入 [−X%, +X%] 的窄区间 ⇒ 震荡；
# 具体 X 在标定脚本里用同一段干净前向数据一次性定死，不在本模块。


def expected_sign(regime_type: str) -> Optional[int]:
    """该市场状态期望的 alpha 方向：+1 正 / −1 负 / None 不可判定（unknown 等）。"""
    t = str(regime_type).strip().lower()
    if t in EXPECTED_POSITIVE_TYPES:
        return 1
    if t in EXPECTED_NEGATIVE_TYPES:
        return -1
    return None


class SwitchEval(dict):
    """开关启用判定结果（dict 子类）。"""


def evaluate_switch_eligibility(regime_obs: Sequence[Dict]) -> SwitchEval:
    """按预注册规则判定「熊/震荡市开关」是否允许启用。

    入参 regime_obs：每个元素是 {
        regime_type: 'bear' | 'osc' | 'bull' | 'unknown',
        days: int,             # 该段干净前向交易日数
        t: float,              # 该段同池随机对照 t 值
        alpha_pp: float,       # 该段年化成本后净 alpha（pp）
    }
    返回 {eligible, version, thresholds, counts, per_regime, reasons}。
    """
    obs = [dict(o) for o in (regime_obs or [])]
    reasons: List[str] = []

    n_pos = sum(1 for o in obs if expected_sign(o.get("regime_type", "")) == 1)
    n_neg = sum(1 for o in obs if expected_sign(o.get("regime_type", "")) == -1)
    n_unknown = sum(1 for o in obs if expected_sign(o.get("regime_type", "")) is None)

    # —— 门槛 1：样本量 ——
    sample_ok = (n_pos >= N_REGIMES_MIN_BEAR_OSC and n_neg >= N_REGIMES_MIN_BULL)
    if not sample_ok:
        reasons.append(
            "样本量不足：需 ≥%d 个熊/震荡段（现 %d）+ ≥%d 个牛市段（现 %d）；"
            "未知段 %d 个不计入"
            % (N_REGIMES_MIN_BEAR_OSC, n_pos, N_REGIMES_MIN_BULL, n_neg, n_unknown))

    # —— 门槛 2/3/4：逐段判定（方向、t、幅度、天数）——
    per_regime: List[Dict] = []
    all_segments_pass = True
    for o in obs:
        rt = str(o.get("regime_type", ""))
        days = int(o.get("days", 0) or 0)
        t = float(o.get("t", 0.0) or 0.0)
        alpha_pp = float(o.get("alpha_pp", 0.0) or 0.0)
        exp = expected_sign(rt)
        ok_days = days >= MIN_REGIME_DAYS
        ok_t = abs(t) >= T_SIG_PER_REGIME
        ok_mag = abs(alpha_pp) >= ALPHA_MAG_FLOOR_PP
        ok_dir = (exp is not None) and (exp * alpha_pp > 0)  # 符号与期望一致
        seg_ok = ok_days and ok_t and ok_mag and ok_dir
        if not seg_ok:
            all_segments_pass = False
        if exp is None:
            reasons.append("段 %s：市场状态不可判定（unknown），不计入启用判定" % rt)
        else:
            missing = []
            if not ok_days:
                missing.append("天数 %d<%d" % (days, MIN_REGIME_DAYS))
            if not ok_t:
                missing.append("|t| %.2f<%.2f" % (abs(t), T_SIG_PER_REGIME))
            if not ok_mag:
                missing.append("|幅度| %.2fpp<%dpp" % (abs(alpha_pp), ALPHA_MAG_FLOOR_PP))
            if not ok_dir:
                missing.append("方向反了（期望 %s，实测 %.2fpp）"
                               % ("正" if exp == 1 else "负", alpha_pp))
            if missing:
                reasons.append("段 %s 未达门槛：%s" % (rt, "；".join(missing)))
        per_regime.append({
            "regime_type": rt, "days": days, "t": t, "alpha_pp": alpha_pp,
            "expected_sign": exp, "ok": seg_ok,
        })

    eligible = bool(sample_ok and all_segments_pass)
    if eligible:
        reasons.append("全部预注册门槛达成：开关可启用（仍需显式重冻并把 regime_flip 置 True）。")
    else:
        reasons.append("未达预注册门槛：regime_flip 必须保持 False，前向观察继续攒样本。")

    return SwitchEval(
        eligible=eligible,
        version=REGIME_SWITCH_PREREG_VERSION,
        thresholds={
            "n_regimes_min_bear_osc": N_REGIMES_MIN_BEAR_OSC,
            "n_regimes_min_bull": N_REGIMES_MIN_BULL,
            "min_regime_days": MIN_REGIME_DAYS,
            "t_sig_per_regime": T_SIG_PER_REGIME,
            "alpha_mag_floor_pp": ALPHA_MAG_FLOOR_PP,
            "expected_positive_types": list(EXPECTED_POSITIVE_TYPES),
            "expected_negative_types": list(EXPECTED_NEGATIVE_TYPES),
        },
        counts={"bear_osc": n_pos, "bull": n_neg, "unknown": n_unknown,
                "total": len(obs)},
        per_regime=per_regime,
        reasons=reasons,
    )


def is_switch_allowed(regime_obs: Sequence[Dict]) -> bool:
    """便捷封装：开关当前是否允许启用。"""
    return bool(evaluate_switch_eligibility(regime_obs)["eligible"])
