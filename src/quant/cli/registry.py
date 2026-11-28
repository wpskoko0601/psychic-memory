# -*- coding: utf-8 -*-
"""子命令集中登记处（全项目唯一一处）。

为什么非要单独有这么一个文件
----------------------------
以前最容易出的一类毛病是：某个子命令在 A 处注册过，后来改 B 处时不小心把它
弄丢了，运行时报「unknown command」，但代码明明还在。根因是「同一个东西有
两个地方在维护」。

本系统的规定（照着做就不会再丢）：
    1. 所有子命令只在本文件的 COMMANDS 列表里登记一次；
    2. qs.py 不自己写参数、不自己列子命令，只读这个列表；
    3. 新增一个子命令 = 在 COMMANDS 里加一条 CommandSpec，其余文件不用动；
    4. 还没实现的层也先登记（implemented=False），这样 `qs.py help` 一直能
       看到全貌，不会出现「这层到底有没有」的疑问。

实现位置写法："包.模块:函数名"，例如 "quant.cli.commands:cmd_status"。
implemented=False 时 impl 必须是 None——不允许登记一个指不到的假实现。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Sequence, Tuple

# 各层在登记表中的「归属标签」，便于 help 里分组显示。
LAYER_SKELETON = "骨架"
LAYER_DATA = "数据层"
LAYER_SIGNAL = "信号层"
LAYER_PORTFOLIO = "组合与风控"
LAYER_EXECUTION = "执行层"
LAYER_MONITOR = "监控与对账"
LAYER_AUDIT = "审计账本"


@dataclass(frozen=True)
class CommandSpec:
    """一条子命令的完整登记信息。

    name        ：子命令名，运行方式是 `python qs.py <name>`
    help        ：一句话说明，显示在 qs.py help 里
    layer       ：属于哪一层（用方案里的叫法）
    impl        ："包.模块:函数名"；未实现时填 None
    implemented ：是否已交付可用。True 时 impl 不能为空
    options     ：该子命令自己的参数，元素为 (参数名, 说明, 是否需要跟一个值)
    """

    name: str
    help: str
    layer: str
    impl: Optional[str]
    implemented: bool
    options: Tuple[Tuple[str, str, bool], ...] = ()

    def __post_init__(self) -> None:
        if self.implemented and not self.impl:
            raise ValueError("子命令 %s 标为已实现，但没填 impl 实现位置。" % self.name)
        if not self.implemented and self.impl:
            raise ValueError("子命令 %s 标为未实现，就不该填 impl。" % self.name)


# ---------------------------------------------------------------------------
# 全部子命令登记在这里，从上到下就是 help 里的显示顺序。
# ---------------------------------------------------------------------------
COMMANDS: Tuple[CommandSpec, ...] = (
    CommandSpec(
        name="status",
        help="查看系统当前状态：配置来源、数据库路径、各层就位情况",
        layer=LAYER_SKELETON,
        impl="quant.cli.commands:cmd_status",
        implemented=True,
    ),
    CommandSpec(
        name="verify",
        help="跑一次骨架验收（逐项 PASS/FAIL，等价于执行 check_layout.py）",
        layer=LAYER_SKELETON,
        impl="quant.cli.commands:cmd_verify",
        implemented=True,
    ),
    CommandSpec(
        name="help",
        help="显示这份子命令清单及用法",
        layer=LAYER_SKELETON,
        impl="quant.cli.commands:cmd_help",
        implemented=True,
    ),
    # ---- 以下为后续各层预留的登记位：已登记、尚未实现 ----
    # 实现那一层的时候，把 implemented 改成 True 并填上真实的 impl 即可，
    # 不需要动 qs.py。
    CommandSpec(
        name="data",
        help="数据层：交易日历 / 每日快照 / 池注册表 / 数据保留（转发到各模块现成入口，不重写逻辑）",
        layer=LAYER_DATA,
        impl="quant.data.data_cli:cmd_data",
        implemented=True,
        options=(
            ("--action", "calendar（交易日历）/ snapshot（每日快照）/ pool（池注册表）/ "
                         "retention（数据保留）/ help（看用法）", True),
            ("--rest", "该动作自己的参数，整串原样转发给对应模块；例：--rest \"sync --year-span 1\"", True),
        ),
    ),
    CommandSpec(
        name="signals",
        help="信号层：按配置的因子算出当日候选名单、可成交标记与入选理由（v0.1 已交付）",
        layer=LAYER_SIGNAL,
        impl="quant.signals.signal_cli:cmd_signals",
        implemented=True,
        options=(
            ("--action", "run（默认，算一次并落库）/ show（只看已落库的名单）/ list（看最近几次运行）", True),
            ("--date", "交易日，形如 2026-09-30；不填就是最近一个交易日", True),
            ("--limit", "最多显示前 N 行（只影响显示，不影响落库）", True),
            ("--pool", "临时指定标的池，逗号分隔，例如 600519,000001", True),
            ("--offline", "强制走离线夹具（断网演练）", False),
            ("--refresh", "忽略本地缓存，重新去取行情", False),
            ("--backfill", "补跑历史日：名单带 backfill=1 + 快照版本号，不参与因子/参数评估", False),
            ("--snapshot-version", "补跑快照版本号（配合 --backfill），如 cache:quotes_20261019.json", True),
            ("--json", "以 JSON 输出，方便别的脚本调用", False),
        ),
    ),
    CommandSpec(
        name="signal-backtest",
        help="信号层回测：拿历史数据回测这套因子和名单的效果，统计胜率/平均收益（v0.1 已交付）",
        layer=LAYER_SIGNAL,
        impl="quant.signals.backtest_cli:cmd_backtest",
        implemented=True,
        options=(
            ("--action", "run（默认，跑一次并落库）/ show（看最近一次汇总）/ "
                          "picks（看最近一次逐笔明细）/ list（看最近几次回测）", True),
            ("--start", "回测起始交易日，形如 2026-01-01；不填=区间起算日", True),
            ("--end", "回测结束交易日，形如 2026-09-30；不填=最近开市日", True),
            ("--hold", "持有多少个交易日再结算（默认取配置，未配置为 10）", True),
            ("--top-n", "每个信号日最多取前几名候选（默认取配置的候选数量）", True),
            ("--pool", "临时指定标的池，逗号分隔，例如 600519,000001", True),
            ("--source", "行情源顺序，例如 sina,tencent", True),
            ("--no-regime", "纯默认方向口径（纯反转）重跑，用于量化「口径差」影响", False),
            ("--fee", "一次完整交易的双边费率，如 0.0016；不填取配置（默认 0.0016）", True),
            ("--limit", "最多显示前 N 行（只影响显示，不影响落库）", True),
            ("--json", "以 JSON 输出，方便别的脚本调用", False),
            ("--code", "run 用：单只标的代码（canonical 回测按「一只票 + 一个策略」跑）", True),
            ("--purpose", "run 用：数据用途 design（默认，禁越 2025-12-31）/ holdout（显式声明）", True),
        ),
    ),
    CommandSpec(
        name="portfolio",
        help="组合与风控：算目标持仓、下单清单、风控触发记录（v0.1 已交付）",
        layer=LAYER_PORTFOLIO,
        impl="quant.portfolio.portfolio_cli:cmd_portfolio",
        implemented=True,
        options=(
            ("--action", "plan（默认，算一次并落库）/ show（只看已落库的计划）/ "
                          "list（看最近几次计划）/ cut（回撤减仓演练）", True),
            ("--date", "交易日，形如 2026-09-30；不填就是最近一个交易日", True),
            ("--limit", "最多显示前 N 行（只影响显示，不影响落库）", True),
            ("--holdings", "cut 用：持仓清单，逗号分隔 代码:股数:成本价:现价", True),
            ("--no-ledger", "关闭跨计划资金台账（退回旧行为，仅用于对照）", False),
            ("--force", "同日已有另一份组合计划时仍强制生成（旧计划保留；默认拒绝，防重复分钱）", False),
            ("--db", "临时指定数据库文件路径", True),
            ("--json", "以 JSON 输出，方便别的脚本调用", False),
        ),
    ),
    CommandSpec(
        name="portfolio-selfcheck",
        help="组合与风控层自检（逐项 PASS/FAIL，等价于运行 verify_portfolio.py）",
        layer=LAYER_PORTFOLIO,
        impl="quant.portfolio.portfolio_cli:cmd_portfolio_selfcheck",
        implemented=True,
    ),
    CommandSpec(
        name="monitor",
        help="监控与对账：每日内部对账表 + 差异清单 + 心跳（v0.1 已交付）",
        layer=LAYER_MONITOR,
        impl="quant.monitor.monitor_cli:cmd_monitor",
        implemented=True,
        options=(
            ("--action", "run（默认，跑一次对账并落库）/ show（看最近一条）/ "
                          "list（列最近 N 条）/ heartbeat（看某日心跳）", True),
            ("--date", "交易日，形如 2026-09-30；不填就是最近一个交易日", True),
            ("--limit", "list 显示的条数", True),
            ("--db", "临时指定数据库文件路径", True),
            ("--json", "以 JSON 输出，方便别的脚本调用", False),
        ),
    ),
    CommandSpec(
        name="monitor-selfcheck",
        help="监控与对账层自检（逐项 PASS/FAIL，等价于运行 verify_monitor.py）",
        layer=LAYER_MONITOR,
        impl="quant.monitor.monitor_cli:cmd_monitor_selfcheck",
        implemented=True,
    ),
    CommandSpec(
        name="simulation",
        help="纸上模拟：把组合层下单清单重放成纸面账户（成交/持仓/净值曲线）",
        layer=LAYER_MONITOR,
        impl="quant.simulation.simulation_cli:cmd_simulation",
        implemented=True,
        options=(
            ("--action", "run（默认，重放并落库）/ status（看最近一次汇总）/ "
                          "trades（成交明细）/ daily（每日净值）/ positions（持仓）", True),
            ("--date", "只重放 ≤ 该交易日的计划；不填=全部已落库计划", True),
            ("--limit", "预留：显示条数", True),
            ("--db", "临时指定数据库文件路径", True),
            ("--json", "以 JSON 输出，方便别的脚本调用", False),
        ),
    ),
    CommandSpec(
        name="simulation-selfcheck",
        help="纸上模拟层自检（逐项 PASS/FAIL，等价于运行 verify_simulation.py）",
        layer=LAYER_MONITOR,
        impl="quant.simulation.simulation_cli:cmd_simulation_selfcheck",
        implemented=True,
    ),
    CommandSpec(
        name="audit",
        help="审计账本：append-only 事件流，从账本独立重放重建账户并做账实一致六项校验",
        layer=LAYER_AUDIT,
        impl="quant.audit.audit_cli:cmd_audit",
        implemented=True,
        options=(
            ("--action", "verify（默认，跑六项校验并落库）/ replay（只重放不落库）/ "
                          "show（看校验结论）/ list（列最近几条）/ events（看事件流水）/ "
                          "illegal（看非法订单状态迁移痕）", True),
            ("--run-id", "指定模拟运行编号；不填=最近一次模拟运行", True),
            ("--limit", "list / events 显示的条数", True),
            ("--db", "临时指定数据库文件路径", True),
            ("--json", "以 JSON 输出，方便别的脚本调用", False),
        ),
    ),
    CommandSpec(
        name="audit-selfcheck",
        help="审计账本层自检（逐项 PASS/FAIL，等价于运行 verify_audit.py）",
        layer=LAYER_AUDIT,
        impl="quant.audit.audit_cli:cmd_audit_selfcheck",
        implemented=True,
    ),
    CommandSpec(
        name="order-state-selfcheck",
        help="订单状态机自检（逐项 PASS/FAIL，等价于运行 verify_order_state.py）",
        layer=LAYER_AUDIT,
        impl="quant.portfolio.order_state_cli:cmd_order_state_selfcheck",
        implemented=True,
    ),
    CommandSpec(
        name="regime-check",
        help="情绪档位参数表机器校验（任务卡103 活3）：终端源码 === 参数表 === 消费层三处同数 + 判定日登记",
        layer=LAYER_AUDIT,
        impl="quant.portfolio.order_state_cli:cmd_regime_check",
        implemented=True,
    ),
    CommandSpec(
        name="timing-selfcheck",
        help="时序哨兵自检：as-of 契约（决策只允许引用 ≤T 日数据）逐项 PASS/FAIL",
        layer=LAYER_AUDIT,
        impl="quant.core.timing_cli:cmd_timing_selfcheck",
        implemented=True,
    ),
    CommandSpec(
        name="timing-sweep",
        help="时序哨兵第二层：每日收盘逐根全量巡检 as-of 契约，结论留痕 timing_guard_log",
        layer=LAYER_AUDIT,
        impl="quant.core.timing_cli:cmd_timing_sweep",
        implemented=True,
        options=(
            ("--db", "临时指定数据库文件路径", True),
            ("--json", "以 JSON 输出（违规明细不打印）", False),
        ),
    ),
    CommandSpec(
        name="metrics-selfcheck",
        help="统一指标独立复核：拿落盘净值数据用另一份实现重算九项，逐项 PASS/FAIL",
        layer=LAYER_AUDIT,
        impl="quant.core.metrics_check:cmd_selfcheck",
        implemented=True,
        options=(
            ("--db", "临时指定数据库文件路径", True),
            ("--layer", "只复核某一层：all（默认）/ backtest / simulation", True),
            ("--run", "只复核指定 run_id", True),
            ("--limit", "最多复核 N 个 run", True),
        ),
    ),
    CommandSpec(
        name="factor-selfcheck",
        help="因子总表自检：三来源齐全、表↔代码双向一致、徽章口径与门禁证据、定义未漂移",
        layer=LAYER_SIGNAL,
        impl="quant.signals.factor_cli:cmd_factor_selfcheck",
        implemented=True,
    ),
    CommandSpec(
        name="factor-catalog",
        help="生成跨仓因子总表（docs/因子总表.md + data/factor_catalog.json）；--check 只比对",
        layer=LAYER_SIGNAL,
        impl="quant.signals.factor_cli:cmd_factor_catalog",
        implemented=True,
        options=(
            ("--check", "只比对不写盘（不一致退出码 1）", False),
        ),
    ),
    CommandSpec(
        name="grid-selfcheck",
        help="参数网格自检：3×3 小网格跑通、确定性重跑、非法 train_frac/rank 必抛",
        layer=LAYER_SIGNAL,
        impl="quant.verify_grid:main",
        implemented=True,
        options=(
            ("--run-dir", "自检工作目录（默认 src/quant/_verify_work_grid）", True),
            ("--report", "自检报告输出路径", True),
        ),
    ),
    CommandSpec(
        name="backtest-canonical",
        help="canonical 回测（研究线引擎）：自动过滑点 + 独立指标复算 + 审计账本；--compare 出两引擎对账表",
        layer=LAYER_SIGNAL,
        impl="quant.signals.canonical_cli:cmd_backtest_canonical",
        implemented=True,
        options=(
            ("--code", "标的代码（默认 600519）", True),
            ("--start", "起始交易日；不填=2023-01-01（含因子缓冲）", True),
            ("--end", "结束交易日；不填按用途取（design→2025-12-31，holdout→最新开市日）", True),
            ("--purpose", "数据用途：design（默认，禁越设计段）/ holdout（显式声明，结果会标记）", True),
            ("--compare", "同一份输入再跑一遍退役引擎，出对账表（只报告不裁决）", False),
            ("--json", "以 JSON 输出完整结果", False),
            ("--no-ledger", "只算不记账（自检/临时试算用）", False),
        ),
    ),
    CommandSpec(
        name="backtest-pool",
        help="池化回测（策略级验证）：整池按现有因子打分、T+1开盘进场、完整成本0.202结算，"
             "出胜率/组合净值/夏普，并做新方向(反向)vs旧方向(动量)同段对比判决",
        layer=LAYER_SIGNAL,
        impl="quant.signals.backtest_pool_cli:cmd_backtest_pool",
        implemented=True,
        options=(
            ("--start", "回测起始交易日；不填=区间起算日（design→2024起，holdout→约121个交易日前）", True),
            ("--end", "回测结束交易日；不填（design→2025-12-31，holdout→最新开市日）", True),
            ("--purpose", "数据用途：design（默认禁越设计段）/ holdout（默认，显式声明，结果会标记已消费）", True),
            ("--top-n", "每个信号日最多取前几名候选（默认取配置候选数量）", True),
            ("--hold", "持有多少个交易日再结算（默认取配置，未配置为 10）", True),
            ("--pool", "临时指定标的池，逗号分隔，例如 600519,000001", True),
            ("--direction", "只跑单方向验证：new（反向）/ old（动量）/ both（默认，两方向对比）", True),
            ("--no-save", "只算不落库（试运行，不记 holdout 消费）", False),
            ("--json", "以 JSON 输出完整结果", False),
        ),
    ),
    CommandSpec(
        name="pool-selfcheck",
        help="池化回测入口自检 P1~P16：成本口径 / 方向构造 / T+1开盘 / 独立复算 / 判决规则 / 幂等 / 只读上游 / 基准三判据",
        layer=LAYER_SIGNAL,
        impl="quant.signals.backtest_pool_cli:cmd_pool_selfcheck",
        implemented=True,
        options=(
            ("--run-dir", "自检工作目录（不填=系统临时目录）", True),
        ),
    ),
    CommandSpec(
        name="alpha-verdict",
        help="选股 alpha 判决：同池随机选股零假设检验（逐日配对 + 组合层分位 + 暴露事实 + beta剥离）",
        layer=LAYER_SIGNAL,
        impl="quant.signals.alpha_verdict_cli:cmd_alpha_verdict",
        implemented=True,
        options=(
            ("--start", "判决区间起始交易日", True),
            ("--end", "判决区间结束交易日", True),
            ("--direction", "方向：new（反向）/ old（动量）", True),
            ("--both", "两个方向都跑", False),
            ("--rounds", "随机对照跑次（默认 100）", True),
            ("--seed", "随机种子（默认 20261025）", True),
            ("--no-persist", "不落库（只产出 _cache/alpha_verdict.json 判决书）", False),
            ("--json", "以 JSON 输出完整判决", False),
        ),
    ),
    CommandSpec(
        name="ground-selfcheck",
        help="第一步数据地基独立复核 G0~G4：PIT 成分时间轴 / 复权口径唯一 / 市值日频 / 行业分类（含对抗判据）",
        layer=LAYER_DATA,
        impl="quant.core.ground_check:cmd_ground_selfcheck",
        implemented=True,
        options=(
            ("--root", "临时指定仓根目录（默认按仓内位置推断）", True),
        ),
    ),
    CommandSpec(
        name="canonical-selfcheck",
        help="canonical 回测层自检 C1~C12：确定性 / 无未来 / 滑点 / 复算 / 账本重放 / holdout / 红线 / 退役",
        layer=LAYER_SIGNAL,
        impl="quant.signals.canonical_cli:cmd_canonical_selfcheck",
        implemented=True,
        options=(
            ("--run-dir", "自检工作目录（默认 src/quant/_verify_work_canonical）", True),
            ("--report", "自检报告输出路径", True),
        ),
    ),
    CommandSpec(
        name="redline-gate",
        help="对外产物红线门禁：账本/因子表/回测报告出仓前必过（规则复用研究线 scan_public_redline）",
        layer=LAYER_AUDIT,
        impl="quant.signals.canonical_cli:cmd_redline_gate",
        implemented=True,
        options=(
            ("--path", "要扫的产物路径；不填=本仓默认三件（因子总表 md/json + 终端快照 csv）", True),
            ("--demo", "构造一个确定违规的产物，证明门禁拦得住（写临时目录）", False),
        ),
    ),
    CommandSpec(
        name="params",
        help="参数管控：11 个受管控参数的当前值 / 唯一合法改值入口 apply / 运行时守卫 / 变更历史",
        layer=LAYER_AUDIT,
        impl="quant.core.param_cli:cmd_params",
        implemented=True,
        options=(
            ("--action", "status（默认，看当前值与基线是否一致）/ guard（手动过一遍守卫）/ "
                          "history（看账本里的参数事件）/ apply（唯一合法改值入口）", True),
            ("--param", "apply 用：参数键，例如 position_cap", True),
            ("--old", "apply 用：改之前的值（必须与当前值一致，防改错对象）", True),
            ("--new", "apply 用：改之后的值", True),
            ("--reason", "apply 用：为什么改（必填，进审计账本）", True),
            ("--by", "apply 用：谁改的（必填，进审计账本）", True),
            ("--limit", "history 显示的条数", True),
            ("--config", "临时指定配置文件路径（自检用）", True),
            ("--db", "临时指定数据库文件路径", True),
            ("--json", "以 JSON 输出，方便别的脚本调用", False),
        ),
    ),
    CommandSpec(
        name="param-selfcheck",
        help="参数管控自检：P1 合法入口 / P2 越权改动被拒 / P3 基线被篡改 / P4 白名单外不管 / P5 哨兵值翻译",
        layer=LAYER_AUDIT,
        impl="quant.core.verify_param_guard:main",
        implemented=True,
        options=(
            ("--run-dir", "自检工作目录（默认 src/quant/core/_verify_work_param）", True),
            ("--report", "自检报告输出路径", True),
        ),
    ),
    CommandSpec(
        name="slippage-audit",
        help="滑点数据可得性核查：独立成交笔数 / 成交价是否等于开盘价（可识别性）/ 跳空噪声尺度与所需样本量",
        layer=LAYER_SIGNAL,
        impl="quant.simulation.slippage_audit:main",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="oos",
        help="研究线外推检验：滚动前向OOS / IC分桶衰减 / 置换检验 / Deflated Sharpe（diagnose 聚合）",
        layer=LAYER_SIGNAL,
        impl="quant.research.research_cli:cmd_oos",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "诊断报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="cost-stress",
        help="研究线成本压力测试：同一份毛收益按多档成本（冻结0.16、真实0.202、冲击档，单位均为百分点）重算净收益，找盈亏临界",
        layer=LAYER_SIGNAL,
        impl="quant.research.research_cli:cmd_cost_stress",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="portfolio-diag",
        help="研究线组合诊断：行业暴露/市值暴露/波动率目标偏离/回撤刹车灵敏度（诊断现有持仓，不改决策）",
        layer=LAYER_PORTFOLIO,
        impl="quant.research.research_cli:cmd_portfolio_diag",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="execution-wear",
        help="研究线执行磨损：实现短缺(决策价→成交价)bps/滑点情景/部分成交漏损（不改模拟盘、不破滑点纪律）",
        layer=LAYER_EXECUTION,
        impl="quant.research.research_cli:cmd_execution_wear",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="survivor-bias",
        help="研究线时点偏差：PIT时点池vs当前池覆盖缺口/幸存者偏差幅度（回测必须用PIT，不能用当前快照）",
        layer=LAYER_SIGNAL,
        impl="quant.research.research_cli:cmd_survivor_bias",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="benchmark-attrib",
        help="研究线基准归因：CAPM拆beta/alpha+跟踪误差/信息比率/超额收益（分清真本事还是顺风车）",
        layer=LAYER_SIGNAL,
        impl="quant.research.research_cli:cmd_benchmark_attrib",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="oos-length-gate",
        help="研究线样本外时长门槛：留外交易日<半年(122)判不足、算还差多少天（防短窗口运气结论）",
        layer=LAYER_SIGNAL,
        impl="quant.research.research_cli:cmd_oos_length_gate",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="param-governance",
        help="研究线参数治理：受控/不受控参数口径登记账+绕过唯一入口识别（末道软肋：参数口径统一）",
        layer=LAYER_SIGNAL,
        impl="quant.research.research_cli:cmd_param_governance",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径", True),
            ("--json", "另存结构化结果（调试用）", True),
        ),
    ),
    CommandSpec(
        name="selection-audit",
        help="选股能力实核验：多持有期前向IC(原始/反分)+回测净口径(滑点/涨跌停/年化/回撤)+幸存者偏差，只读+授权回写",
        layer=LAYER_SIGNAL,
        impl="quant.research.research_cli:cmd_selection_audit",
        implemented=True,
        options=(
            ("--db", "数据库路径（默认 data/quant_data.db）", True),
            ("--report", "报告输出路径（- 表示标准输出）", True),
            ("--json", "另存结构化结果到路径（- 表示标准输出）", True),
            ("--write", "把净口径/年化/回撤/滑点/方向结论写回 signal_backtest_run（王上授权）", False),
            ("--dry-run", "仅预览将写回的值，不落库", False),
        ),
    ),
    CommandSpec(
        name="execution",
        help="执行层：本阶段不做实现，仅保留空位与接口位置说明",
        layer=LAYER_EXECUTION,
        impl=None,
        implemented=False,
    ),
)


def all_commands() -> Sequence[CommandSpec]:
    """按登记顺序返回全部子命令。"""
    return COMMANDS


def find(name: str) -> Optional[CommandSpec]:
    """按名字查一条登记信息，查不到返回 None。"""
    for spec in COMMANDS:
        if spec.name == name:
            return spec
    return None


def names() -> Tuple[str, ...]:
    """全部已登记的子命令名。"""
    return tuple(spec.name for spec in COMMANDS)


def implemented_names() -> Tuple[str, ...]:
    """当前真正能跑的子命令名。"""
    return tuple(spec.name for spec in COMMANDS if spec.implemented)


def pending_names() -> Tuple[str, ...]:
    """已登记但尚未实现的子命令名。"""
    return tuple(spec.name for spec in COMMANDS if not spec.implemented)
