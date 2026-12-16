#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""量化系统 · 骨架验收脚本

它是干什么的
------------
你在命令行（或双击 run_skeleton_check.bat）运行它，它会一项一项检查：
    1. 运行环境对不对（Python 版本、sqlite 能不能用）；
    2. 项目根目录下的关键文件齐不齐；
    3. 目录结构和各层的包是否就位；
    4. 骨架核心模块（配置、日志、子命令登记表）在不在、能不能被加载；
    5. 子命令登记表是否自洽（有没有重名、登记的实现位置是否真的找得到）；
    6. 配置文件能不能被读懂；
    7. 数据层的几个模块有没有归位（放在 src/quant/data/ 下）；
    8. 数据目录、日志目录是否可用。

每一项都会打印 [PASS] 或 [FAIL]（有的会打印 [提示]，那不扣分）。
凡是 [FAIL]，下面都会跟一行"修复"，照着做即可。运行完给出退出码：
    0 = 没有失败项；1 = 存在失败项。

一句话说明它不是什么
--------------------
它只做"骨架验收"，**不检查数据层能不能跑通**。数据层的正确性由数据层自己的
verify_data_layer.py（17 条判据）负责。两个脚本各管一件事，不要混着看。
"""

from __future__ import annotations

import sys
from pathlib import Path

# 让控制台遇到打不出的字符时用 ? 顶替，而不是直接崩掉。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass

PROJECT_ROOT = Path(__file__).resolve().parent

# 项目根目录下应当存在的文件：(相对路径, 缺了怎么补)
REQUIRED_ROOT_FILES = (
    ("README.md", "把交接附件里的 README.md 复制到 %s 下。" % PROJECT_ROOT),
    ("requirements.txt", "把交接附件里的 requirements.txt 复制到 %s 下。" % PROJECT_ROOT),
    ("config.example.yaml", "把交接附件里的 config.example.yaml 复制到 %s 下。" % PROJECT_ROOT),
    ("qs.py", "把交接附件里的 qs.py 复制到 %s 下（这是命令行入口，不能少）。" % PROJECT_ROOT),
    ("check_layout.py", "本文件就是 check_layout.py，它必须待在项目根目录，不要挪到子目录里。"),
    (".gitignore", "把交接附件里的 .gitignore 复制到 %s 下。" % PROJECT_ROOT),
)

# 各层包目录：(相对路径, 说明)
PACKAGE_DIRS = (
    ("src/quant", "主包"),
    ("src/quant/core", "核心公共能力（配置、日志）"),
    ("src/quant/cli", "命令行（入口、子命令登记表）"),
    ("src/quant/data", "数据层"),
    ("src/quant/signals", "信号层"),
    ("src/quant/portfolio", "组合与风控层"),
    ("src/quant/execution", "执行层"),
    ("src/quant/monitor", "监控与对账层"),
)

# 骨架核心模块：(相对路径, 作用, 缺了怎么补)
CORE_MODULES = (
    ("src/quant/core/config.py", "配置读取", "把交接附件里的 src/quant/core/config.py 放回原位置。"),
    ("src/quant/core/logging_setup.py", "日志初始化", "把交接附件里的 src/quant/core/logging_setup.py 放回原位置。"),
    ("src/quant/cli/registry.py", "子命令集中登记处", "把交接附件里的 src/quant/cli/registry.py 放回原位置。"),
    ("src/quant/cli/commands.py", "子命令实现（status/verify/help）", "把交接附件里的 src/quant/cli/commands.py 放回原位置。"),
)

# 数据层要归位的文件：(相对路径, 是否缺了就算失败, 缺了怎么补)
# 路径用 Path 拼出来，在 Windows 上显示成反斜杠、别处显示成正斜杠，不会写错。
DATA_DIR = PROJECT_ROOT / "src" / "quant" / "data"
DATA_LAYER_FILES = (
    ("src/quant/data/trade_calendar.py", True,
     "把数据层交付包里的 trade_calendar.py 复制到 %s 下。" % DATA_DIR),
    ("src/quant/data/daily_snapshot.py", True,
     "把数据层交付包里的 daily_snapshot.py 复制到 %s 下。" % DATA_DIR),
    ("src/quant/data/data_layer_schema.sql", True,
     "把数据层交付包里的 data_layer_schema.sql 复制到 %s 下。" % DATA_DIR),
    ("src/quant/data/verify_data_layer.py", True,
     "把数据层交付包里的 verify_data_layer.py 复制到 %s 下（它负责数据层的 17 条自检）。" % DATA_DIR),
    ("src/quant/data/接入说明.md", False,
     "建议把数据层交付包里的《接入说明.md》一起放到 %s 下，方便以后查。" % DATA_DIR),
    ("src/quant/data/trade_calendar_holidays.csv", False,
     "建议把 trade_calendar_holidays.csv 放到 %s 下（这是断网时的兜底数据；若数据层的《接入说明.md》指定了别处，以那份说明为准）。" % DATA_DIR),
    ("src/quant/data/run_daily_data_layer.bat", False,
     "建议把 run_daily_data_layer.bat 放到 %s 下，双击就能跑当天数据。" % DATA_DIR),
)

# 已登记、但本次明确不实现的层；它们缺目录不算错，只是提示。
EXPECTED_PENDING_TEXT = "本次只搭骨架，未实现"


class Result:
    """一条检查结果。ok=False 记为失败；warn=True 记为提示（不扣分）。"""

    __slots__ = ("section", "name", "ok", "detail", "fix", "warn")

    def __init__(self, section: str, name: str, ok: bool, detail: str = "",
                 fix: str = "", warn: bool = False) -> None:
        self.section = section
        self.name = name
        self.ok = ok
        self.detail = detail
        self.fix = fix
        self.warn = warn

    @property
    def mark(self) -> str:
        if self.warn:
            return "提示"
        return "PASS" if self.ok else "FAIL"


# ---------------------------------------------------------------------------
# 各类检查
# ---------------------------------------------------------------------------

def _check_environment(root: Path) -> list[Result]:
    out: list[Result] = []
    section = "运行环境"

    version = sys.version_info
    ok = version >= (3, 10)
    out.append(Result(
        section, "Python 版本（需要 3.10 以上）", ok,
        "当前 %d.%d.%d" % (version[0], version[1], version[2]),
        "" if ok else "换用 Python 3.10 以上版本运行，例如 \"C:\\Program Files\\Python314\\python.exe\" check_layout.py",
    ))

    try:
        import sqlite3  # noqa: F401
        out.append(Result(section, "sqlite3 模块可用（数据库靠它）", True, "已加载"))
    except Exception as exc:
        out.append(Result(
            section, "sqlite3 模块可用（数据库靠它）", False, "导入失败：%s" % exc,
            "这属于 Python 安装不完整，建议重新安装官方版 Python 并勾选全部组件。",
        ))

    writable = True
    detail = "根目录可写"
    try:
        probe = root / "._check_layout_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
    except Exception as exc:
        writable = False
        detail = "无法写入：%s" % exc
    out.append(Result(
        section, "项目根目录可写", writable, detail,
        "" if writable else "把项目放到你有权限的目录（例如 D 盘根目录下的普通文件夹），不要放在系统保护目录里。",
    ))

    # 命令行编码：只为提示，不影响成败。
    enc = getattr(sys.stdout, "encoding", None)
    out.append(Result(
        section, "命令行输出编码", True,
        "当前 %s（中文显示不正常时请看下面的修复）" % enc, "", warn=True,
    ))
    return out


def _check_root_files(root: Path) -> list[Result]:
    out: list[Result] = []
    for rel, fix in REQUIRED_ROOT_FILES:
        target = root / rel
        found = target.is_file()
        out.append(Result(
            "根目录关键文件",
            rel,
            found,
            "已找到（%d 字节）" % target.stat().st_size if found else "未找到：%s" % target,
            "" if found else fix,
        ))
    return out


def _check_structure(root: Path) -> list[Result]:
    out: list[Result] = []
    for rel, purpose in PACKAGE_DIRS:
        target = root / rel
        is_dir = target.is_dir()
        out.append(Result(
            "目录结构",
            "%s（%s）" % (rel, purpose),
            is_dir,
            "目录已就位" if is_dir else "目录不存在：%s" % target,
            "" if is_dir else "在 %s 下新建目录 %s。" % (root, rel),
        ))
        if is_dir:
            init_file = target / "__init__.py"
            has_init = init_file.is_file()
            out.append(Result(
                "目录结构",
                "%s 的包标记 __init__.py" % rel,
                has_init,
                "已找到" if has_init else "缺少 %s" % init_file,
                "" if has_init else "把交接附件里对应的 __init__.py 复制到 %s 下。" % target,
            ))
    return out


def _check_core_modules(root: Path) -> list[Result]:
    out: list[Result] = []
    for rel, purpose, fix in CORE_MODULES:
        target = root / rel
        found = target.is_file()
        out.append(Result(
            "骨架核心模块",
            "%s（%s）" % (rel, purpose),
            found,
            "已找到" if found else "未找到：%s" % target,
            "" if found else fix,
        ))

    for rel in ("data", "logs", "docs"):
        target = root / rel
        is_dir = target.is_dir()
        out.append(Result(
            "骨架核心模块",
            "%s\\ 目录" % rel,
            is_dir,
            "目录已就位" if is_dir else "目录不存在：%s" % target,
            "" if is_dir else "在 %s 下新建目录 %s。" % (root, rel),
        ))
    return out


def _check_importable(root: Path) -> list[Result]:
    """真正把代码导入一次：文件在 ≠ 能跑。"""
    out: list[Result] = []
    section = "代码可加载性"
    src_dir = root / "src"
    if str(src_dir) not in sys.path:
        sys.path.insert(0, str(src_dir))

    registry = None
    try:
        import quant.core.config as config_module  # noqa: F401
        out.append(Result(section, "导入 quant.core.config", True, "导入成功"))
    except Exception as exc:
        out.append(Result(
            section, "导入 quant.core.config", False, "%s: %s" % (type(exc).__name__, exc),
            "确认 %s 与 %s 都在，且文件内容没有被改动过。" % (root / "src" / "quant" / "__init__.py", root / "src" / "quant" / "core" / "config.py"),
        ))

    try:
        from quant.cli import registry as registry_module
        registry = registry_module
        out.append(Result(section, "导入 quant.cli.registry（子命令登记表）", True, "导入成功"))
    except Exception as exc:
        out.append(Result(
            section, "导入 quant.cli.registry（子命令登记表）", False, "%s: %s" % (type(exc).__name__, exc),
            "确认 %s 存在且完整。" % (root / "src" / "quant" / "cli" / "registry.py"),
        ))

    if registry is None:
        return out

    # 登记表自洽性：重名 / 承诺的三个子命令 / 实现位置是否真的找得到。
    names = [spec.name for spec in registry.all_commands()]
    duplicates = sorted({n for n in names if names.count(n) > 1})
    out.append(Result(
        section, "登记表无重名子命令", not duplicates,
        "共登记 %d 条：%s" % (len(names), "、".join(names)) if not duplicates else "发现重名：%s" % "、".join(duplicates),
        "" if not duplicates else "到 src/quant/cli/registry.py 的 COMMANDS 里删掉重复的那条。",
    ))

    promised = {"status", "verify", "help"}
    missing_promised = sorted(promised - set(names))
    out.append(Result(
        section, "承诺可用的 status / verify / help 都已登记", not missing_promised,
        "三个都在" if not missing_promised else "登记表里缺少：%s" % "、".join(missing_promised),
        "" if not missing_promised else "到 src/quant/cli/registry.py 的 COMMANDS 里补上缺的那条 CommandSpec。",
    ))

    broken = []
    for spec in registry.all_commands():
        if not spec.implemented:
            continue
        module_name, _, func_name = spec.impl.partition(":")
        try:
            module = sys.modules.get(module_name) or __import__(module_name, fromlist=["_"])
            if not callable(getattr(module, func_name, None)):
                broken.append("%s → %s 里找不到函数 %s" % (spec.name, module_name, func_name))
        except Exception as exc:
            broken.append("%s → 导入 %s 失败（%s）" % (spec.name, module_name, exc))
    out.append(Result(
        section, "登记表中「已实现」的子命令都能找到对应函数", not broken,
        "全部对应得上" if not broken else "；".join(broken),
        "" if not broken else "按提示补回对应函数，或把该条 CommandSpec 的 implemented 改为 False。",
    ))

    pending = registry.pending_names()
    # 【2026-10-31】原来这里写死 {"data", "execution"} 都必须仍是预留位 ——
    # 那就是在判据里埋一句会过期的话：data 层一旦接上（`qs.py data` 已实现），
    # 这条立刻假红，逼人要么把 implemented 撒谎改回 False、要么绕过验收。
    # 真正该守的是**执行层**：本阶段已决定不接券商、不做实现，它必须永远是空位。
    # data 实现与否由它自己的自检报告说话，不在这里写死。
    still_pending = sorted({"execution"} - set(pending))
    out.append(Result(
        section, "执行层仍留空位（本阶段不做实现）", not still_pending,
        "已实现：%s；仍预留 %d 条：%s"
        % ("、".join(registry.implemented_names()), len(pending), "、".join(pending))
        if pending else "已实现：%s；没有预留任何登记位"
        % "、".join(registry.implemented_names()),
        "登记表里缺了预留位：%s" % "、".join(still_pending)
        if still_pending else "",
    ))
    return out


def _check_config(root: Path) -> list[Result]:
    out: list[Result] = []
    section = "配置文件"
    src_dir = root / "src"
    if str(src_dir) not in sys.path:
        sys.path.insert(0, str(src_dir))

    template = root / "config.example.yaml"
    if not template.is_file():
        out.append(Result(
            section, "读取 config.example.yaml", False, "文件不存在：%s" % template,
            "把交接附件里的 config.example.yaml 复制到项目根目录。",
        ))
    else:
        try:
            from quant.core.config import get as cfg_get, parse_yaml_text
            data = parse_yaml_text(template.read_text(encoding="utf-8"))
            need = ("项目.根目录", "数据库.路径", "数据源.优先级.1", "日志.级别")
            missing = [key for key in need if cfg_get(data, key, None) in (None, "")]
            out.append(Result(
                section, "读取 config.example.yaml（能解析出关键项）", not missing,
                "关键项齐全：%s" % "、".join(need) if not missing else "解析正常，但缺少关键项：%s" % "、".join(missing),
                "" if not missing else "在 config.example.yaml 里补上这些配置项（注意缩进必须用两个空格）。",
            ))
        except Exception as exc:
            out.append(Result(
                section, "读取 config.example.yaml（能解析出关键项）", False,
                "%s: %s" % (type(exc).__name__, exc),
                "检查缩进是否误用了 Tab；或安装 PyYAML：\"C:\\Program Files\\Python314\\python.exe\" -m pip install PyYAML",
            ))

    user_cfg = root / "config.yaml"
    if user_cfg.is_file():
        try:
            from quant.core.config import parse_yaml_text
            parse_yaml_text(user_cfg.read_text(encoding="utf-8"))
            out.append(Result(section, "读取你自己的 config.yaml", True, "已找到且能解析"))
        except Exception as exc:
            out.append(Result(
                section, "读取你自己的 config.yaml", False, "%s: %s" % (type(exc).__name__, exc),
                "config.yaml 里有读不出来的写法，对照 config.example.yaml 改回两个空格缩进的 key: value 形式。",
            ))
    else:
        out.append(Result(
            section, "你自己的 config.yaml（还没建也不算错）", True,
            "尚未创建。系统当前会用 config.example.yaml 的默认值，可以先用着。",
            "想改设置时：把 config.example.yaml 复制一份、改名成 config.yaml，按注释填。注意 config.yaml 不会被提交到 git。",
            warn=True,
        ))
    return out


def _check_data_layer(root: Path) -> list[Result]:
    """检查数据层模块是否归位。这是本次骨架交付里唯一会 FAIL 的一组。"""
    out: list[Result] = []
    section = "数据层归位"

    data_dir = root / "src" / "quant" / "data"
    placement = {}
    for rel, required, fix in DATA_LAYER_FILES:
        target = root / rel
        found = target.is_file()
        placement[rel] = found
        if not found and not required:
            detail = "未找到（不影响骨架验收）：%s" % target
        elif found:
            detail = "已找到（%d 字节）" % target.stat().st_size
        else:
            detail = "未找到：%s" % target
        out.append(Result(section, rel.split("/")[-1], found, detail, "" if found else fix, warn=(not required and not found)))

    # 两个核心模块必须同目录：这是数据层的硬性约定，单独出一条检查。
    core_two = [root / "src" / "quant" / "data" / name for name in ("trade_calendar.py", "daily_snapshot.py")]
    both = all(p.is_file() for p in core_two)
    same_dir = len({p.parent for p in core_two}) == 1
    out.append(Result(
        section, "trade_calendar.py 与 daily_snapshot.py 同目录", both and same_dir,
        "两个模块都在 %s" % data_dir if both and same_dir else "缺少：%s" % "、".join(p.name for p in core_two if not p.is_file()),
        "" if both and same_dir else "把两个文件都放进 %s，不要分开放到别处——它们必须待在一起。详见 docs/README.md。" % data_dir,
    ))

    db = root / "data" / "quant_data.db"
    out.append(Result(
        section, "数据库文件 data\\quant_data.db", db.is_file(),
        "已存在（%d 字节）" % db.stat().st_size if db.is_file() else "尚未生成（数据层归位后第一次运行会创建）",
        "数据层模块归位后，运行： \"C:\\Program Files\\Python314\\python.exe\" src\\quant\\data\\daily_snapshot.py",
        warn=True,
    ))
    return out


def _check_execution_placeholder(root: Path) -> list[Result]:
    """检查执行层确实只是个「空位」——本阶段不做实现，这条要能被机器验出来。"""
    out: list[Result] = []
    section = "执行层空位（本阶段不做实现）"
    exec_dir = root / "src" / "quant" / "execution"

    interface_doc = exec_dir / "interface_location.md"
    out.append(Result(
        section, "interface_location.md", interface_doc.is_file(),
        "已找到" if interface_doc.is_file() else "未找到：%s" % interface_doc,
        "" if interface_doc.is_file() else "把 src\\quant\\execution\\interface_location.md 放回原位（它写的是输入输出字段，不是待办）。",
    ))

    if exec_dir.is_dir():
        extra = sorted(
            p.name for p in exec_dir.glob("*.py") if p.name != "__init__.py"
        )
    else:
        extra = []
    out.append(Result(
        section, "执行层没有实现文件（只有 __init__.py）", not extra,
        "确认没有实现文件" if not extra else "发现了实现文件：%s" % "、".join(extra),
        "" if not extra else "本阶段的系统边界是「不接入券商、执行层不做实现」，请把这些文件移出 src\\quant\\execution\\；真要接券商时，另起一个阶段再放回来。",
    ))

    # 子命令登记位：执行层应当存在，但必须标成「预留」。
    try:
        from quant.cli import registry as registry_module
        spec = registry_module.find("execution")
        if spec is None:
            out.append(Result(
                section, "执行层子命令登记位（标为「预留」）", False, "登记表里没有 execution 这条",
                "到 src\\quant\\cli\\registry.py 的 COMMANDS 里补一条 implemented=False 的 CommandSpec。",
            ))
        elif spec.implemented:
            out.append(Result(
                section, "执行层子命令登记位（标为「预留」）", False, "被标成了「可用」",
                "本阶段执行层不做实现，请把这条 CommandSpec 的 implemented 改回 False、impl 清空。",
            ))
        else:
            out.append(Result(section, "执行层子命令登记位（标为「预留」）", True, "已登记，且标为「预留」"))
    except Exception as exc:
        out.append(Result(
            section, "执行层子命令登记位（标为「预留」）", False, "无法读取登记表：%s" % exc,
            "先解决上面的「导入 quant.cli.registry」问题。",
        ))
    return out


def _check_docs(root: Path) -> list[Result]:
    out: list[Result] = []
    section = "文档"
    for rel, required in (("docs/README.md", True), ("docs/系统现状说明_20261216.md", True)):
        target = root / rel
        found = target.is_file()
        out.append(Result(
            section, rel.split("/")[-1], found,
            "已找到" if found else "未找到（不影响验收）：%s" % target,
            "" if found else "把交接附件里的《%s》复制到 %s 下。" % (target.name, target.parent),
            warn=(not required and not found),
        ))
    return out


# ---------------------------------------------------------------------------
# 对外接口：qs.py verify 会直接调用这三个函数
# ---------------------------------------------------------------------------

def run_all(root: Path | str = PROJECT_ROOT) -> list[Result]:
    """跑完全部检查，返回结果清单（保持执行顺序）。"""
    root = Path(root).resolve()
    results: list[Result] = []
    results += _check_environment(root)
    results += _check_root_files(root)
    results += _check_structure(root)
    results += _check_core_modules(root)
    results += _check_importable(root)
    results += _check_config(root)
    results += _check_data_layer(root)
    results += _check_execution_placeholder(root)
    results += _check_docs(root)
    return results


def exit_code(results: list[Result]) -> int:
    """只看失败项，不看提示项。0 = 没有失败。"""
    return 1 if any((not r.ok and not r.warn) for r in results) else 0


def print_report(root: Path | str, results: list[Result]) -> None:
    """按分组打印结果，失败项下面直接给出「修复」。"""
    root = Path(root).resolve()
    passed = sum(1 for r in results if r.ok and not r.warn)
    failed = sum(1 for r in results if not r.ok and not r.warn)
    warned = sum(1 for r in results if r.warn)

    print("=" * 62)
    print(" 量化系统 · 骨架验收（check_layout.py）")
    print(" 检查根目录：%s" % root)
    print("=" * 62)

    for section in dict.fromkeys(r.section for r in results):
        print("\n[%s]" % section)
        for r in results:
            if r.section != section:
                continue
            print("  [%s] %s" % (r.mark, r.name))
            if r.detail:
                print("         详情：%s" % r.detail)
            if r.fix and not (r.ok or r.warn):
                print("         修复：%s" % r.fix)
            elif r.fix and r.warn:
                print("         说明：%s" % r.fix)

    print("\n" + "-" * 62)
    print(" 小计：PASS %d 项 ｜ FAIL %d 项 ｜ 提示 %d 项" % (passed, failed, warned))
    if failed:
        print(" 结论：骨架尚未完整就位（有 %d 项没通过）。" % failed)
        print("       请按上面每条 [FAIL] 下方的「修复」逐项处理，然后重新运行本脚本。")
        print("       提示：文档导航见 docs/README.md，现状见 docs/系统现状说明_20261216.md。")
    else:
        print(" 结论：骨架全部通过。")
        print("       注意：本脚本只验收「骨架是否齐」，不代表数据层已经能跑；")
        print("       数据层的正确性要用 verify_data_layer.py（17 条判据）单独验。")
    print("-" * 62)


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    root = Path(argv[0]).resolve() if argv else PROJECT_ROOT
    results = run_all(root)
    print_report(root, results)
    return exit_code(results)


if __name__ == "__main__":
    sys.exit(main())
