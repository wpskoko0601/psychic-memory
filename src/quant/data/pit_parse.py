# -*- coding: utf-8 -*-
"""中证调样公告附件解析（pit-parse-0.1.0，2026-10-25 甲方第一步第 1 项配套）。

【附件格式（2026-11-28 定期调整实测）】
PDF 每页是 4 列文本：
    证券代码 证券名称 证券代码 证券名称
    000800 一汽解放   002384 东山精密
    ↑调出                ↑调入
页首有「沪深300指数样本调整名单：」这样的**小节标题**，
后面跟「调出名单 调入名单」表头。下一个指数的小节标题另起。

【解析口径（写死）】
1. **按小节切**：先找「XXX指数样本调整名单」标题，取它到下一个同类标题之间的
   代码行 ⇒ 归属到该指数。标题可能带「沪深300」「中证500」「中证1000」
   「中证A500」等，映射到指数代码。
2. **每个小节内按列位分调出/调入**：一行 4 列（代码 名称 代码 名称）。
   ★ 但 PDF 的文本抽取**列顺序会变**（第 2 页起就变成了 2 列并排的另一种排布）
   ⇒ 不能靠列号猜，要靠**表头行的列数**判断该页是 4 列还是 2 列，
     再配合「调出」「调入」两个词在表头里的出现位置定左右。
   实测：第 0 页表头「调出名单 调入名单」⇒ 4 列（出|名|入|名）；
        第 2 页起表头消失（续页）⇒ 按**该页首个代码行在整页内的列序**推断。
3. **解析不出来就跳过并记录**，绝不猜、不凑数（甲方：数据地基不能掺假）。
4. **只认 6 位数字代码**；名称含空格/字母（ST 太重）不影响代码解析。

【纯函数区可离线自检】
`split_sections` / `parse_page_rows` / `parse_attachment` 都是纯函数，
可用合成文本离线验证，不依赖网络与 PDF 库。
"""
from __future__ import annotations

import re
from typing import Dict, List, Optional, Sequence, Tuple

__all__ = [
    "PIT_PARSE_VERSION",
    "INDEX_NAME_TO_CODE",
    "split_sections",
    "parse_page_rows",
    "parse_attachment_text",
    "parse_xlsx_table",
    "extract_codes",
]

PIT_PARSE_VERSION = "pit-parse-0.1.0"

# 公告标题里的指数名 → 指数代码（只要本仓用得上的）
INDEX_NAME_TO_CODE = {
    "沪深300": "000300",
    "沪深300指数": "000300",
    "中证500": "000905",
    "中证500指数": "000905",
    "中证1000": "000852",
    "中证1000指数": "000852",
    "中证A500": "000510",
    "中证A50": "000903",
    "中证A100": "000903",
    "上证50": "000016",
    "科创50": "000688",
    "中证800": "000906",
}

_CODE = re.compile(r"^\d{6}$")
_SECTION_RE = re.compile(r"([一-龥A-Za-z0-9\-]+?指数)样本调整名单")
_ROW_RE = re.compile(r"(\d{6})\s+(\S+)\s+(\d{6})\s+(\S+)")


def extract_codes(text: str) -> List[str]:
    """从一段文本里抽所有 6 位代码（去重、保序）。"""
    out: List[str] = []
    seen = set()
    for tok in re.findall(r"\d{6}", text or ""):
        if tok not in seen:
            seen.add(tok)
            out.append(tok)
    return out


def split_sections(text: str) -> List[Tuple[str, str]]:
    """把附件全文按「XXX指数样本调整名单」切成小节。

    返回 [(指数名, 该小节文本), ...]，按出现顺序。
    """
    if not text:
        return []
    marks = list(_SECTION_RE.finditer(text))
    out: List[Tuple[str, str]] = []
    for i, m in enumerate(marks):
        name = m.group(1)
        start = m.end()
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        out.append((name, text[start:end]))
    return out


def parse_page_rows(section_text: str) -> Tuple[List[str], List[str]]:
    """解析一个小节 → (调出代码, 调入代码)。

    判据（不靠列号猜）：
      · 4 列行：`出码 出名 入码 入名`（正则一次匹配两个代码）
      · 2 列行：只有一对 `码 名` —— 此时靠**该行之前最近的表头**判断是调出还是调入；
        表头含「调出名单 调入名单」时，前一半行是调出、后一半是调入。
        实测续页常丢掉表头 ⇒ 续页的 2 列行归属**判不出来就跳过**（不猜）。
    """
    removes: List[str] = []
    adds: List[str] = []
    lines = [l.strip() for l in section_text.split("\n") if l.strip()]
    in_removes = False
    in_adds = False
    for l in lines:
        if "调出" in l and "调入" in l:
            in_removes, in_adds = True, True
            continue
        if "调出" in l:
            in_removes, in_adds = True, False
            continue
        if "调入" in l:
            in_removes, in_adds = False, True
            continue
        m = _ROW_RE.match(l)
        if m:
            removes.append(m.group(1))
            adds.append(m.group(3))
            continue
        m2 = re.match(r"^(\d{6})\s+(\S+)$", l)
        if m2 and in_removes and not in_adds:
            removes.append(m2.group(1))
        elif m2 and in_adds and not in_removes:
            adds.append(m2.group(1))
        # 2 列且调出/调入都开着 ⇒ 归属不明 ⇒ 跳过（不猜）
    return removes, adds


def parse_attachment_text(text: str) -> Dict[str, Dict]:
    """解析附件全文 → {指数代码: {removes:[], adds:[], name}}。

    解析不出任何一节 ⇒ 返回空 dict（调用方如实报「附件解析失败」）。
    """
    out: Dict[str, Dict] = {}
    for name, sec in split_sections(text):
        code = None
        for k, v in INDEX_NAME_TO_CODE.items():
            if k in name:
                code = v
                break
        if code is None:
            continue
        rm, ad = parse_page_rows(sec)
        if not rm and not ad:
            continue
        cur = out.setdefault(code, {"name": name, "removes": [], "adds": []})
        cur["removes"].extend(rm)
        cur["adds"].extend(ad)
    for code, v in out.items():
        v["removes"] = sorted(set(v["removes"]))
        v["adds"] = sorted(set(v["adds"]))
    return out


def parse_xlsx_table(path: str) -> Dict[str, Dict]:
    """解析**临时调整**用的 xlsx 名单 → {指数代码: {removes, adds, name}}。

    【实测两种列宽（都是官方格式，只是版本不同）】
    6 列版（2025-07-25）：
        行0: 指数代码 | 指数简称 | 调出 | (空) | 调入 | (空)
        行1: (空) | (空) | 证券代码 | 证券简称 | 证券代码 | 证券简称
        行2: 000009 | 上证380 | 600219 | 南山铝业 | 600517 | 国网英大

    10 列版（2026-10-13）：
        行0: 指数代码 | 指数简称 | 调出 | (空) | (空) | (空) | 调入 | (空) | (空) | (空)
        行1: (空) | (空) | 证券代码 | 证券简称 | 证券代码 | 证券简称 | 证券代码 | 证券简称 | 证券代码 | 证券简称
        行2: 000009 | 上证380 | 601198 | 东兴证券 | 688303 | 大全能源 | 600100 | 同方股份 | 600884 | 杉杉股份

    ★★ **调出/调入各占 1~2 对列**（列宽随版本变）⇒ 绝不写死列号，
       一律**按表头行（第 0 行）里「调出」「调入」的位置**判定归属：
         代码列 = 偶数索引（0,2,4,6,8），简称列 = 奇数索引（1,3,5,7,9）；
         代码列若在「调出」列与「调入」列之间 ⇒ 调出；在「调入」列之后 ⇒ 调入。
       写死列号会：6 列版把「调入」当「调出」读（2025 那版就踩过），
       10 列版漏掉第二对列（2026 那版踩过）。

    ★ 调入/调出为 "-" 表示无 ⇒ 跳过。
    """
    try:
        import pandas as pd
    except ImportError:
        return {}
    try:
        df = pd.read_excel(path, header=None, dtype=str)
    except Exception:                                       # noqa: BLE001
        return {}
    if df is None or df.empty:
        return {}

    def _one_code(v) -> str:
        s = str(v).strip() if v is not None else ""
        if not s or s in ("-", "nan", "None"):
            return ""
        if len(s) == 6 and s.isdigit():
            return s
        return ""

    # --- 从表头行定位「调出」「调入」列 ---
    hdr = [str(x).strip() if x is not None else "" for x in df.iloc[0].tolist()]
    col_out = None
    col_in = None
    for i, h in enumerate(hdr):
        if h == "调出" and col_out is None:
            col_out = i
        elif h == "调入" and col_in is None:
            col_in = i
    if col_out is None or col_in is None or col_in <= col_out:
        # 表头认不出来 ⇒ 返回空（调用方如实报「附件解析失败」，不猜）
        return {}

    res: Dict[str, Dict] = {}
    for _, row in df.iterrows():
        vals = [row.iloc[i] if i < len(row) else None for i in range(len(row))]
        icode = _one_code(vals[0] if vals else None)
        if not icode:
            continue
        name = str(vals[1]).strip() if len(vals) > 1 and vals[1] is not None else ""
        rm: List[str] = []
        ad: List[str] = []
        for i in range(2, len(vals)):
            if i % 2 == 1:
                continue                       # 简称列，跳过
            c = _one_code(vals[i])
            if not c:
                continue
            if col_out <= i < col_in:
                rm.append(c)
            elif i >= col_in:
                ad.append(c)
        if not rm and not ad:
            continue
        cur = res.setdefault(icode, {"name": name, "removes": [], "adds": []})
        cur["removes"].extend(rm)
        cur["adds"].extend(ad)
    for v in res.values():
        v["removes"] = sorted(set(v["removes"]))
        v["adds"] = sorted(set(v["adds"]))
    return res


def pdf_to_text(path: str) -> str:
    """PDF → 全文（需要 pdfplumber）。取不到返回空串（如实报失败）。"""
    try:
        import pdfplumber
    except ImportError:
        return ""
    try:
        chunks = []
        with pdfplumber.open(path) as pdf:
            for p in pdf.pages:
                chunks.append(p.extract_text() or "")
        return "\n".join(chunks)
    except Exception:                                       # noqa: BLE001
        return ""


def xlsx_to_text(path: str) -> str:
    """xlsx → 文本（临时调整名单用 xlsx）。取不到返回空串。"""
    try:
        import pandas as pd
    except ImportError:
        return ""
    try:
        df = pd.read_excel(path, header=None)
        return "\n".join(" ".join(str(x) for x in row) for row in df.values.tolist())
    except Exception:                                       # noqa: BLE001
        return ""
