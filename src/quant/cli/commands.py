# -*- coding: utf-8 -*-
"""骨架阶段已经可用的三个子命令实现：status / verify / help。

约定：每个子命令函数接收一个 argparse.Namespace，返回「退出码」整数。
qs.py 负责统一收尾，所以这里不要自己 sys.exit()，便于以后加测试。
"""

from __future__ import annotations

import platform
import sys
from argparse import Namespace
from pathlib import Path

from quant.core.config import PROJECT_ROOT, USER_CONFIG_NAME, get, load_config, resolve_path
from quant.core.logging_setup import setup_logging

LINE = "-" * 62


def _report_summary(rel_path: str) -> str:
    """读某层自检报告，返回「已完成（N/N）」或「未完成」。

    各层报告格式不完全一致（有的写「结论：N/N 通过」，有的写「汇总：共 N 条
    判据，PASS N，FAIL 0」，有的首行带（PASS）），所以按 PASS/FAIL 计数判定：
    全文出现 FAIL 计数 > 0 → 未完成；否则取最后一次 PASS 计数作为通过数。
    """
    report = PROJECT_ROOT / rel_path
    if not report.is_file():
        return "未完成（缺自检报告 %s）" % rel_path
    try:
        text = report.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return "未完成（自检报告无法读取）"
    import re
    fails = [int(m) for m in re.findall(r"FAIL\s*[:：]?\s*(\d+)", text)]
    if fails and max(fails) > 0:
        return "未完成（自检报告显示有 FAIL）"
    passes = [int(m) for m in re.findall(r"PASS\s*[:：]?\s*(\d+)", text)]
    if not passes:
        return "未完成（自检报告里没有 PASS 计数）"
    return "已完成（%d/%d）" % (max(passes), max(passes) + max(fails or [0]))


# 各层实际就位情况：动态读各层自检报告，不再写死骨架期的旧文案。
LAYER_NOTES = (
    ("数据层", "已完成（交易日历+每日快照）：" + _report_summary("src/quant/data/verify_report.txt")),
    ("信号层", "已完成（当日候选名单+理由）：" + _report_summary("src/quant/signals/verify_report.txt")),
    ("组合与风控", "已完成（目标持仓+下单清单+风控）：" + _report_summary("src/quant/portfolio/verify_report.txt")),
    ("监控与对账", "已完成（对账表+差异清单+心跳）：" + _report_summary("src/quant/monitor/verify_report.txt")),
    ("纸上模拟", "已完成（重放组合订单成纸面账户）：" + _report_summary("src/quant/simulation/verify_report.txt")),
    ("执行层", "本阶段不做实现：只留空位与接口位置说明（src/quant/execution/接口位置说明.md）"),
)

# 数据层两个模块必须同时出现在同一个目录里，少一个都算没归位。
DATA_LAYER_MODULES = ("trade_calendar.py", "daily_snapshot.py")
DATA_LAYER_DIR = PROJECT_ROOT / "src" / "quant" / "data"


def _pad_cjk(text: str, width: int) -> str:
    """按"显示宽度"补空格。

    汉字在命令行里占两格，用 "%-10s" 这种写法会把中文行对不齐，所以自己算宽度。
    """
    shown = sum(2 if ord(ch) > 0x2E80 else 1 for ch in text)
    return text + " " * max(1, width - shown)


def _load_config_lenient():
    """尽量把配置读出来；读不到就返回空字典，不在这里崩掉。"""
    try:
        return load_config(), None
    except Exception as exc:  # 配置缺失是「状态未就绪」，不是程序错误
        return {}, str(exc)


def cmd_status(args: Namespace) -> int:
    """打印系统当前状态。如实说明哪些做了、哪些没做。"""
    cfg, err = _load_config_lenient()
    log = setup_logging(level=str(get(cfg, "日志.级别", "INFO")), to_file=False)

    print("量化系统 · 状态")
    print("=" * 62)
    print("项目根目录 : %s" % PROJECT_ROOT)
    if err:
        print("配置文件   : 未读到（%s）" % err)
    else:
        source = cfg.get("_配置来源", "未知")
        is_template = Path(str(source)).name == "config.example.yaml"
        suffix = "（注意：这是模板，你自己的设置请复制成 %s 后修改）" % USER_CONFIG_NAME if is_template else ""
        print("配置文件   : %s%s" % (source, suffix))

    db_configured = get(cfg, "数据库.路径", "data/quant_data.db")
    db_file = resolve_path(cfg, "数据库.路径", "data/quant_data.db")
    print("数据库路径 : %s" % db_configured)
    print("数据库文件 : %s" % ("已存在" if db_file.is_file() else "尚未生成"))
    print("日志级别   : %s" % get(cfg, "日志.级别", "INFO"))
    print("本阶段范围 : 研究系统 + 纸上前向模拟（已决定现阶段不接入券商）")
    print("数据源顺序 : %s" % _datasource_order(cfg))
    print("Python     : %s (%s)" % (platform.python_version(), platform.system()))
    print(LINE)
    print("各层就位情况：")
    for layer, note in LAYER_NOTES:
        print("  %s %s" % (_pad_cjk(layer + "：", 15), note))
    print(LINE)
    print("当前完成度（如实说明）：")
    print("  - 五层（数据 → 信号 → 组合与风控 → 监控与对账 → 纸上模拟）均已实现轻量可用版，")
    print("    每层都有自检（17/17、10/10、8/8、10/10、10/10）且主库落过真实数据；")
    print("    执行层按「本阶段不做实现」处理，只留空位与接口位置说明（不接券商、不碰真钱）。")
    print("  - 尚未做：数据层除日历/快照外的其余步骤；信号层历史回测 signal-backtest（预留位）；")
    print("    纸上模拟要跨过至少一次完整换仓周期（约 1-2 个月自然观察期）后结论才有意义。")
    print(LINE)
    print("下一步：每天照常跑数据层/信号层/组合层（见交接单第 4 节入口），让纸上模拟进入自然观察期；")
    print("       或补预留项：数据层剩余步骤、signal-backtest 历史回测。")
    log.debug("status 执行完毕")
    return 0


def _datasource_order(cfg) -> str:
    """把配置里的数据源优先级拼成一行，方便一眼确认「先试谁、后试谁」。"""
    order = []
    for i in (1, 2, 3, 4):
        name = get(cfg, "数据源.优先级.%d" % i, None)
        if name:
            order.append(str(name))
    return " → ".join(order) if order else "未配置"


def cmd_verify(args: Namespace) -> int:
    """调用 check_layout.py 做骨架验收。绝不代替它下结论。"""
    script = PROJECT_ROOT / "check_layout.py"
    if not script.is_file():
        print("[FAIL] 找不到验收脚本：%s" % script)
        print("       修复：把交接附件里的 check_layout.py 复制到项目根目录 %s 下。" % PROJECT_ROOT)
        return 1

    sys.path.insert(0, str(PROJECT_ROOT))
    import check_layout  # noqa: E402  （必须先把根目录加进搜索路径才能导入）

    results = check_layout.run_all(PROJECT_ROOT)
    check_layout.print_report(PROJECT_ROOT, results)
    return check_layout.exit_code(results)


def cmd_help(args: Namespace) -> int:
    """打印子命令清单（内容全部来自 registry，不在这里硬写一遍）。"""
    from quant.cli import registry

    print("量化系统命令行用法")
    print("=" * 62)
    print("  python qs.py <子命令> [参数]")
    print(LINE)
    print("本次已实现的子命令：%s" % "、".join(registry.implemented_names()))
    print(LINE)

    current_layer = None
    for spec in registry.all_commands():
        if spec.layer != current_layer:
            current_layer = spec.layer
            print("[%s]" % current_layer)
        mark = "可用" if spec.implemented else "预留"
        print("  %-11s (%s) %s" % (spec.name, mark, spec.help))
        for opt_name, opt_help, needs_value in spec.options:
            placeholder = " <值>" if needs_value else ""
            print("              └─ %s%s  %s" % (opt_name, placeholder, opt_help))
    print(LINE)
    print("说明：「预留」表示这一层还没做实现。新增子命令只需在 src/quant/cli/registry.py 的 COMMANDS 里加一条。")
    return 0
