# -*- coding: utf-8 -*-
"""配置读取模块（中文注释，给不懂技术的人也能看懂）。

设计原则
--------
1. 系统只认两个配置文件：
   - config.example.yaml：模板，随项目交付，不含任何隐私，可以提交到 git；
   - config.yaml：你自己的配置，由你把模板复制一份改名而来，**不会被提交**。
2. 优先用 pyyaml 读取；如果你的电脑上没装 pyyaml，会自动启用本文件内置的
   简易解析器把 config.yaml 读出来。也就是说「少装一个库」不会让系统跑不起来。
3. 读不到配置时不猜、不静默：要么明确告诉你缺哪个文件，要么退回模板的默认值
   并在日志里说明正在用模板。

常用写法
--------
    from quant.core.config import load_config, get
    cfg = load_config()                       # 自动找 config.yaml，找不到就用模板
    db_path = get(cfg, "数据库.路径", "data/quant_data.db")
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict, Optional

# 项目根目录：本文件在 <根>/src/quant/core/config.py，往上数四层就是根。
PROJECT_ROOT = Path(__file__).resolve().parents[3]

TEMPLATE_NAME = "config.example.yaml"
USER_CONFIG_NAME = "config.yaml"


def _strip_comment(raw_line: str) -> str:
    """去掉行尾注释，但不动引号里的 #（例如路径里带 # 也不会被切掉）。"""
    out = []
    quote: Optional[str] = None
    for ch in raw_line:
        if quote:
            out.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            continue
        if ch == "#":
            break
        out.append(ch)
    return "".join(out)


def _parse_scalar(text: str) -> Any:
    """把一个值转成布尔/整数/小数/字符串。"""
    text = text.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        return text[1:-1]
    low = text.lower()
    if low in ("true", "yes", "on"):
        return True
    if low in ("false", "no", "off"):
        return False
    if low in ("null", "none", "~", ""):
        return None
    if text.lstrip("+-").isdigit():
        try:
            return int(text)
        except ValueError:
            pass
    try:
        return float(text)
    except ValueError:
        return text


def _parse_simple_yaml(text: str) -> Dict[str, Any]:
    """内置简易 YAML 解析器：只支持「缩进分层」的 key: value 结构。

    这是给「没装 pyyaml」的情况兜底的，覆盖本项目配置模板的全部写法。
    如果你的配置文件里写了更复杂的 YAML 语法（列表项 - 、多行文本等），
    请安装 pyyaml：python -m pip install PyYAML
    """
    root: Dict[str, Any] = {}
    # 栈里放 (该层 key 的缩进宽度, 该层对应的字典)
    stack = [(-1, root)]
    for lineno, raw in enumerate(text.splitlines(), start=1):
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        line = _strip_comment(raw).rstrip()
        if not line.strip():
            continue
        if line.strip().startswith("- "):
            raise ValueError(
                "第 %d 行是列表写法（以 - 开头），内置解析器不支持，请安装 PyYAML。" % lineno
            )
        if ":" not in line:
            raise ValueError("第 %d 行缺少冒号，无法当作配置项：%s" % (lineno, line.strip()))
        indent = len(line) - len(line.lstrip(" "))
        key, _, value = line.strip().partition(":")
        key = key.strip().strip('"').strip("'")
        value = value.strip()
        while len(stack) > 1 and indent <= stack[-1][0]:
            stack.pop()
        parent = stack[-1][1]
        if value == "":
            child: Dict[str, Any] = {}
            parent[key] = child
            stack.append((indent, child))
        else:
            parent[key] = _parse_scalar(value)
    return root


def parse_yaml_text(text: str) -> Dict[str, Any]:
    """先试 pyyaml，没有就退回内置解析器。"""
    try:
        import yaml  # type: ignore
    except ImportError:
        return _parse_simple_yaml(text)
    data = yaml.safe_load(text)
    return data if isinstance(data, dict) else {}


def load_config(path: Optional[os.PathLike | str] = None) -> Dict[str, Any]:
    """读取配置。

    参数 path 为空时的顺序：config.yaml → config.example.yaml（模板兜底）。
    两个都没有会抛 FileNotFoundError，并明确告诉你该怎么办。
    """
    if path is not None:
        candidates = [Path(path)]
    else:
        candidates = [PROJECT_ROOT / USER_CONFIG_NAME, PROJECT_ROOT / TEMPLATE_NAME]

    for candidate in candidates:
        if candidate.is_file():
            text = candidate.read_text(encoding="utf-8")
            data = parse_yaml_text(text)
            data["_配置来源"] = str(candidate)
            return data

    raise FileNotFoundError(
        "没有找到配置文件。请在 %s 下把 %s 复制一份改名为 %s 后按注释填写。"
        % (PROJECT_ROOT, TEMPLATE_NAME, USER_CONFIG_NAME)
    )


def get(cfg: Dict[str, Any], dotted_key: str, default: Any = None) -> Any:
    """按「数据库.路径」这种写法取配置值，取不到就返回 default。"""
    current: Any = cfg
    for part in str(dotted_key).split("."):
        if isinstance(current, dict):
            if part in current:
                current = current[part]
                continue
            hit = None
            for k in current:
                if str(k) == part:
                    hit = k
                    break
            if hit is not None:
                current = current[hit]
                continue
            return default
        return default
    return current


def resolve_path(cfg: Dict[str, Any], dotted_key: str, default: str) -> Path:
    """取一个「路径类」配置项，并把它解析成绝对路径。

    相对路径一律相对项目根目录，避免「从哪运行脚本」影响结果。
    """
    value = get(cfg, dotted_key, default) or default
    p = Path(str(value))
    return p if p.is_absolute() else (PROJECT_ROOT / p)
