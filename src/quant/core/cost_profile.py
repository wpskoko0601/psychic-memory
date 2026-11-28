"""core/cost_profile.py —— 全项目**唯一**的费率口径表（2026-10-27 立）

【为什么要有这个文件】
同一条「收益」数字，在这个仓库里现在有四个不同的成本假设，各自都说得清来历：

  · ``research-0.16``   0.0016  —— config「信号.回测双边费率」的默认值（含粗估滑点）。
                                  alpha_screen / alpha_combine / alpha_forward /
                                  factor_screening / shadow_factor / upgrade_proposal 全用它。
  · ``pool-0.202``      0.00202 —— 池化回测落库值 ``pool_backtest_run.round_trip_fee``，
                                  导出成 pool-backtest.json 的 ``roundTripFee``。
  · ``audit-per-trade`` 按笔实收 —— 佣金 ``max(成交额×万三, 5 元)`` + 卖出印花税 0.05%；
                                  audit_replay / simulation 走这条（2026-10-24 统一）。
  · ``ui-label-0.2``    页面文案   —— 风控页与影子仓说明里写的「单笔往返约 0.2%」。

四个数都对，但**并排展示会互相打架**：页面把「+14.49% 超额」和「−0.118% / 5 天」放在一起，
读者默认同一口径，而成本假设相差约 26%。这不是算法 bug，是**口径没标**的沟通 bug。

【本模块的边界】
只做三件事：起名、落一处、写清出处。**不改任何算法、不改任何默认值**——
研究线的模型已冻结（regime_flip 恒关、预注册门槛），改数字必须走 param_guard 的唯一入口。

【怎么用】
    from quant.core.cost_profile import describe, get
    describe("pool-0.202")        # → 人话：0.2020% 往返（含粗估滑点），来源：pool_backtest_run
    get("research-0.16").round_trip   # → 0.0016

页面 / API 输出收益时，请把它带出来（pool-backtest.json 已有 ``roundTripFee`` 字段，
前端标注用 ``costProfile`` 更省事）。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict


@dataclass(frozen=True)
class CostProfile:
    """一套成本假设。``round_trip`` 是往返费率；按笔实收的那条没有单一费率，故为 None。"""

    key: str
    label: str
    round_trip: float | None
    source: str
    note: str


RESEARCH_0016 = CostProfile(
    key="research-0.16",
    label="研究线双边 0.16%",
    round_trip=0.0016,
    source="config.yaml「信号.回测双边费率」默认值",
    note="含粗估滑点；alpha_* / factor_screening / shadow_factor / upgrade_proposal 使用。"
         "**不是**按笔最低佣金模型，小资金单笔会被低估。",
)

POOL_00202 = CostProfile(
    key="pool-0.202",
    label="池化回测往返 0.202%",
    round_trip=0.00202,
    source="pool_backtest_run.round_trip_fee（已落库、随 /api/caiyuan/pool-backtest 导出）",
    note="2026-10-24 成本统一时的口径；池化回测与 alpha 判决（t1~t6）都用它。",
)

AUDIT_PER_TRADE = CostProfile(
    key="audit-per-trade",
    label="审计/模拟按笔实收",
    round_trip=None,
    source="audit_replay.replay()：佣金 max(成交额×0.0003, 5) + 卖出印花税 0.0005",
    note="账本里写的是**实收 fee**，重放照抄，不再用费率推。"
         "2026-10-23 前卖出没带印花税（外部审计指出），历史事件不回改。",
)

UI_LABEL_02 = CostProfile(
    key="ui-label-0.2",
    label="页面文案 0.2%",
    round_trip=0.002,
    source="风控页 / 影子仓说明的文案值（四舍五入后的口语表述）",
    note="只用于文案，不参与任何计算。若与上面三条并排出现，**必须**标注「口径不同」。",
)

ALL: Dict[str, CostProfile] = {
    p.key: p for p in (RESEARCH_0016, POOL_00202, AUDIT_PER_TRADE, UI_LABEL_02)
}


def get(key: str) -> CostProfile:
    """按 key 取口径；未知 key 抛 KeyError（不许静默回落到某个默认值）。"""
    return ALL[key]


def describe(key: str) -> str:
    """一句人话，可直接写进报告/页面注脚。"""
    p = get(key)
    pct = "按笔实收" if p.round_trip is None else f"{p.round_trip * 100:.3f}% 往返"
    return f"{p.label}（{pct}）· 来源：{p.source}"


def table() -> str:
    """对齐的口径表，给报告用。"""
    rows = ["| key | 口径 | 往返 | 来源 |", "|---|---|---|---|"]
    for p in ALL.values():
        pct = "按笔实收" if p.round_trip is None else f"{p.round_trip * 100:.3f}%"
        rows.append(f"| `{p.key}` | {p.label} | {pct} | {p.source} |")
    return "\n".join(rows)


# ─────────────────────────────────────────────────────────────────────────────
# 唯一按笔成本函数（2026-10-30 收口 P0-10）
#
# 之前四层各算各的：研究线硬编码 0.0016、估算层 max(额×万3,5)、审计/模拟/UI 用
# 0.202% 按笔模型。真实结算（simulation_core / audit_replay / recSettle）口径一致
# = 佣金万2.5 + 过户万0.1 + 滑点5bp + 卖出印花税0.05%（往返 0.202%）。
# 这里把这套**唯一实现**落一处，所有按笔算费的地方都必须调它，杜绝魔数漂移。
# 研究线 0.0016 是冻结的粗估档（regime_flip 恒关、模型已冻结），不在这里改，
# 只通过 get("research-0.16") 显式标注，与执行层区分开。
# ─────────────────────────────────────────────────────────────────────────────
COMMISSION_BPS = 2.5        # 单边佣金（万2.5）
TRANSFER_BPS = 0.1          # 单边过户费（万0.1）
STAMP_BPS = 5.0             # 印花税，仅卖出单边（0.05%）
DEFAULT_SLIPPAGE_BPS = 5.0  # 滑点保守估计（5bp，未标定，不进 param_guard）

# 与 recSettle.ts 的 COST_SIDE 保持同一组数（TS 侧无法 import，靠注释+数值对齐）。
ROUND_TRIP_FRAC = (
    (COMMISSION_BPS + TRANSFER_BPS + DEFAULT_SLIPPAGE_BPS) * 2
    + STAMP_BPS
) / 10000  # = 0.00202


def compute_trade_cost(notional: float, is_sell: bool = False,
                        slippage_bps: float = DEFAULT_SLIPPAGE_BPS) -> float:
    """一笔成交的真实成本（元）。所有按笔算费层唯一入口。

    buy  = 额 × (佣金 + 过户 + 滑点)
    sell = buy + 额 × 印花税
    不含最低佣金（最低佣金是小资金保护，真实结算层未采用，保持纯百分比口径一致）。
    """
    side = (COMMISSION_BPS + TRANSFER_BPS + slippage_bps) / 10000
    cost = notional * side
    if is_sell:
        cost += notional * (STAMP_BPS / 10000)
    return cost


if __name__ == "__main__":  # python -m quant.core.cost_profile
    for p in ALL.values():
        print(describe(p.key))
        print("    " + p.note)
