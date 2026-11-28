#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""构建闸门 · build_gate_check.py（build-gate-0.1.0）

一句话：**"全绿"必须是一份能重放的证据，不是一句口头禅。**

为什么要有这一层
----------------
链路里其实什么都有：`npm run ready` 会跑类型检查、构建、内联、同步、双闸门，
`qs.py verify` 会跑后端 53 条骨架判据。问题是**没有一个地方把它们收在一处**：

  · 2026-10-22 用户指出「构建里带着没入库的代码」—— 15:40 构建、15:44 才提交，
    那 4 分钟里产物**无法由任何 commit 复现**，而"已备到待发布"是绿的。
  · 同一类事故 2026-10-08 也发生过：源码改了没构建，后面所有"实测通过"全对着旧产物。
  · 还有一次是**拿错解释器**：managed python 没装 pandas，`qs.py verify` 报 1 项 FAIL，
    看起来像"骨架缺件"，其实是工具自己缺依赖（红线：工具故障 ≠ 数据异常）。

所以本脚本只做三件事，且**不重写任何判据**（判据各有唯一真源，这里只汇总）：

  1. 复核「产物 = HEAD」：三处产物逐字节一致、比源码新、源码工作区干净；
  2. 委托既有闸门：`probe-artifact.mjs`（36 项产物新鲜度）+ `audit.mjs`（巡检断言）
     + `qs.py verify`（后端 53 项）；
  3. 把每一项的**通过与否 + 依据**落成 `_cache/build_gate_report.json`，
     并给一个退出码。

三个结论
--------
  GREEN  全绿：产物可由当前 HEAD 复现，可以对外发。
  HALF   半成品：源码有未提交改动（构建里带着没入库的代码）。
         只有显式 `--allow-dirty` 才走到这里，且**不可对外发布**。
  RED    红：哪一项断了就打印哪一项，退出码 1。

跑法
----
  python build_gate_check.py                 # 全量（约 10s）
  python build_gate_check.py --allow-dirty   # 明知未提交，标半成品而不是判红
  python build_gate_check.py --no-backend    # 只查前端产物（改了 UI 想快看一眼）
  python build_gate_check.py --no-ui         # 只查后端骨架
  python build_gate_check.py --json          # 机器可读（给人看的照旧打印）

⚠️ 解释器必须**带 pandas**（仓内 `.venv` 就有）。本脚本会自己挑：先 `.venv`，
  再当前解释器；挑中的那个 import 不了 pandas 就如实判「工具缺依赖」，
  不把这个失败算到数据头上。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent
UI = ROOT / "ui"
DIST = UI / "dist" / "合纵量化终端-单文件版.html"
COPIES = [UI / "publish" / "index.html", UI / "deploy-src" / "publish" / "index.html"]
REPORT = ROOT / "_cache" / "build_gate_report.json"
LOCK = ROOT / "_cache" / ".build.lock"
BRAND = "合纵量化"

# 参与「产物是否比源码新」的源文件范围（只放真正会进产物的东西；
# node_modules / dist / publish 都在里面会被自己比过去，故不递归整仓）
SRC_DIRS = [UI / "src"]
SRC_FILES = [UI / "index.html", UI / "package.json"]
SRC_GLOBS = ["vite.config.*", "tsconfig*.json"]

# 参与「构建里不许带未入库代码」的路径。只查会进产物的源码；
# data/、_cache/、docs/ 这些改了不该拦构建。
DIRTY_SCOPE = ["ui/src", "ui/scripts", "ui/index.html", "ui/package.json"]


# ────────────────────────────── 基础工具 ──────────────────────────────

def md5_of(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(cmd: list, cwd: Path = ROOT, timeout: int = 300):
    """跑子进程，返回 (code, 合并输出)。编码一律 utf-8 + replace：
    本机 GBK 控制台会把中文输出打成乱码，进而让解析全部失配。"""
    t0 = time.time()
    try:
        p = subprocess.run(
            [str(c) for c in cmd],
            cwd=str(cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=timeout,
        )
        out = p.stdout.decode("utf-8", errors="replace")
        return p.returncode, out, int((time.time() - t0) * 1000)
    except FileNotFoundError as e:
        return 127, f"起不来：{e}", int((time.time() - t0) * 1000)
    except subprocess.TimeoutExpired:
        return 124, f"超时（>{timeout}s）", int((time.time() - t0) * 1000)


def pick_python() -> tuple[Path, str]:
    """挑一个能 import pandas 的解释器。挑不到也返回，由检查项判红。"""
    cands = []
    if sys.platform == "win32":
        cands.append(ROOT / ".venv" / "Scripts" / "python.exe")
    cands.append(ROOT / ".venv" / "bin" / "python")
    cands.append(Path(sys.executable))
    for c in cands:
        if not c.exists():
            continue
        code, out, _ = run([c, "-c", "import pandas,sys;print(sys.version.split()[0])"], timeout=90)
        if code == 0:
            return c, f"{c}（Python {out.strip()}，pandas 在位）"
    return cands[0] if cands else Path(sys.executable), "没有解释器能 import pandas"


def pick_node() -> str | None:
    n = shutil.which("node")
    if n:
        return n
    managed = Path(r"C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2-6\node.exe")
    return str(managed) if managed.exists() else None


def newest_source_mtime() -> tuple[float, str]:
    newest, who = 0.0, ""
    for d in SRC_DIRS:
        if not d.exists():
            continue
        for p in d.rglob("*"):
            if not p.is_file() or "__pycache__" in p.parts:
                continue
            if p.suffix not in {".ts", ".tsx", ".css", ".json", ".svg", ".html", ".js", ".mjs"}:
                continue
            m = p.stat().st_mtime
            if m > newest:
                newest, who = m, str(p.relative_to(ROOT))
    for f in SRC_FILES:
        if f.exists() and f.stat().st_mtime > newest:
            newest, who = f.stat().st_mtime, str(f.relative_to(ROOT))
    for g in SRC_GLOBS:
        for f in UI.glob(g):
            if f.is_file() and f.stat().st_mtime > newest:
                newest, who = f.stat().st_mtime, str(f.relative_to(ROOT))
    return newest, who


def fmt_ts(m: float) -> str:
    return datetime.fromtimestamp(m).strftime("%m-%d %H:%M:%S")


# ────────────────────────────── 闸门本体 ──────────────────────────────

class Gate:
    def __init__(self) -> None:
        self.items: list[dict] = []

    def add(self, level: str, name: str, detail: str = "", ms: int = 0) -> None:
        self.items.append({"level": level, "name": name, "detail": detail, "ms": ms})

    def ok(self, name, detail="", ms=0):
        self.add("PASS", name, detail, ms)

    def fail(self, name, detail="", ms=0):
        self.add("FAIL", name, detail, ms)

    def note(self, name, detail="", ms=0):
        self.add("NOTE", name, detail, ms)

    def count(self, level):
        return sum(1 for i in self.items if i["level"] == level)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="构建闸门：产物是否就是 HEAD 的产物")
    ap.add_argument("--allow-dirty", action="store_true", help="源码未提交时标「半成品」而非判红")
    ap.add_argument("--no-ui", action="store_true", help="跳过前端产物检查")
    ap.add_argument("--no-backend", action="store_true", help="跳过 qs.py verify")
    ap.add_argument("--json", action="store_true", help="额外打印 JSON")
    args = ap.parse_args(argv)

    g = Gate()
    half = False  # 只有「源码未提交 + 显式 --allow-dirty」才置 True；别的 NOTE 不算半成品
    head_code, head_out, _ = run(["git", "rev-parse", "--short", "HEAD"])
    head = head_out.strip() if head_code == 0 else "?"
    subj_code, subj_out, _ = run(["git", "log", "-1", "--format=%s"])
    head_subj = subj_out.strip() if subj_code == 0 else ""

    print("╔══════════════════════════════════════════════════════════╗")
    print("║  合纵量化 · 构建闸门  build-gate-0.1.0                    ║")
    print("╚══════════════════════════════════════════════════════════╝")
    print(f"  HEAD   : {head}  {head_subj}")
    print(f"  时间   : {datetime.now():%Y-%m-%d %H:%M:%S}")
    print("  " + "─" * 56)

    # ① 解释器（工具本身能不能信）
    py, py_note = pick_python()
    if "pandas 在位" in py_note:
        g.ok("解释器 / 依赖", py_note)
    else:
        g.fail("解释器 / 依赖", py_note + " —— 这是工具故障，不是数据结论")

    product = {"path": str(DIST.relative_to(ROOT)) if DIST.exists() else None}

    if not args.no_ui:
        # ② 产物在位
        if not DIST.exists():
            g.fail("单文件产物", f"找不到 {DIST.relative_to(ROOT)} —— 先跑 npm run ready")
        else:
            buf = DIST.read_bytes()
            stamp_m = re.search(
                r"构建\s*(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{2}:\d{2})",
                buf.decode("utf-8", errors="replace"),
            )
            product.update(
                {
                    "bytes": len(buf),
                    "md5": md5_of(DIST),
                    "mtime": fmt_ts(DIST.stat().st_mtime),
                    "stamp": stamp_m.group(0).replace("构建", "").strip() if stamp_m else None,
                }
            )
            g.ok(
                "单文件产物在位",
                f"{len(buf):,} 字节 · md5 {product['md5']} · 构建戳 {product['stamp'] or '没抠到'}",
            )

            # ③ 三处逐字节一致（dist / publish / deploy-src·publish）
            diffs = []
            for c in COPIES:
                if not c.exists():
                    diffs.append(f"{c.relative_to(ROOT)} 缺失")
                elif md5_of(c) != product["md5"]:
                    diffs.append(f"{c.relative_to(ROOT)} md5 {md5_of(c)}")
            if diffs:
                g.fail("三处产物一致", "不一致：" + "；".join(diffs))
            else:
                g.ok("三处产物一致", "dist / publish / deploy-src·publish 同一份")

            # ④ 产物比源码新（防「源码改了、产物还是旧的」）
            smt, who = newest_source_mtime()
            dmt = DIST.stat().st_mtime
            if smt > dmt:
                g.fail(
                    "产物比源码新",
                    f"{who} 于 {fmt_ts(smt)} 改过，产物是 {fmt_ts(dmt)} —— 重跑 npm run ready",
                )
            else:
                g.ok("产物比源码新", f"最新源码 {who} @{fmt_ts(smt)} ≤ 产物 @{fmt_ts(dmt)}")

            # ⑤ 品牌串 + 构建戳是今天（探针挂了也不能瞎）
            text = buf.decode("utf-8", errors="replace")
            if BRAND not in text:
                g.fail("品牌串在位", f"产物里没有「{BRAND}」")
            elif not stamp_m:
                g.fail("构建戳是今天", "产物里没抠到构建时间戳")
            else:
                y, mo, d = int(stamp_m.group(1)), int(stamp_m.group(2)), int(stamp_m.group(3))
                today = datetime.now()
                if (y, mo, d) == (today.year, today.month, today.day):
                    g.ok("品牌串在位 · 戳是今天", f"「{BRAND}」在位；构建 {y}-{mo}-{d}")
                else:
                    g.fail("构建戳是今天", f"产物戳 {y}-{mo}-{d}，今天 {today:%Y-%m-%d} —— 产物是旧的")

            # ⑥ 自包含红线（模块化方案补的判据）：产物不许有任何**结构性外链**。
            # 只查会真正发起外部加载的位：script/link/img 的 src|href 与 CSS url()；
            # JS 字符串里的 https://（API 地址、文档链接）不算，不能误伤。
            ext = []
            for m2 in re.finditer(
                r"""(?:<script[^>]+src=|<link[^>]+href=|<img[^>]+src=|url\()\s*["']?([^"')\s>]+)""",
                text,
                re.I,
            ):
                u = m2.group(1)
                if u.startswith(("data:", "#", "about:")):
                    continue
                if re.match(r"^(https?:)?//", u) or u.endswith((".js", ".css", ".png", ".woff2")):
                    ext.append(u[:80])
            if ext:
                g.fail("自包含（无外部依赖）", f"{len(ext)} 处外链：{'; '.join(ext[:4])}")
            else:
                g.ok("自包含（无外部依赖）", "script/link/img/url() 零外链")

            # ⑦ 构建锁残留（有锁 ⇒ 8090 会读上一份完整产物，看到的是旧版）
            if LOCK.exists():
                g.note("构建锁已释放", f"_cache/.build.lock 还在（{fmt_ts(LOCK.stat().st_mtime)}）—— 构建可能中断过")
            else:
                g.ok("构建锁已释放", "无 .build.lock 残留")

        # ⑦⑧ 委托既有双闸门（判据不在这里重写）
        node = pick_node()
        if not node:
            g.fail("前端双闸门", "找不到 node —— 工具故障，探针/巡检都跑不了")
        else:
            code, out, ms = run([node, "scripts/probe-artifact.mjs"], cwd=UI)
            m = re.search(r"PASS（(\d+)/(\d+)）", out)
            if code == 0 and m and m.group(1) == m.group(2):
                g.ok("产物新鲜度（probe-artifact）", f"{m.group(1)}/{m.group(2)} 通过", ms)
            else:
                tail = [ln.strip() for ln in out.splitlines() if "FAIL" in ln][:4]
                g.fail(
                    "产物新鲜度（probe-artifact）",
                    f"退出码 {code}；" + ("；".join(tail) if tail else out.strip().splitlines()[-1][:160]),
                    ms,
                )

            code, out, ms = run([node, "scripts/audit.mjs"], cwd=UI)
            m = re.search(r'"tested"\s*:\s*(\d+)', out)
            tested = m.group(1) if m else "?"
            if code == 0:
                pend = re.findall(r'"([A-Z]\d+:P\d)"', out)
                g.ok(
                    "巡检断言（audit）",
                    f"{tested} 项实测通过" + (f"；待办 {', '.join(pend[:6])}" if pend else ""),
                    ms,
                )
            else:
                g.fail("巡检断言（audit）", f"退出码 {code} —— 见 npm run audit 输出", ms)

    # ⑨ 源码工作区干净：构建里不许带没入库的代码
    code, out, _ = run(["git", "status", "--porcelain", "--", *DIRTY_SCOPE])
    dirty = [ln for ln in out.splitlines() if ln.strip()]
    if code != 0:
        g.fail("源码已入库", f"git status 跑不起来（退出码 {code}）")
    elif not dirty:
        g.ok("源码已入库", "构建涉及的源码与 HEAD 一致（产物可由本 commit 复现）")
    elif args.allow_dirty:
        half = True
        g.note(
            "源码已入库",
            f"{len(dirty)} 个未提交文件 —— 已显式标半成品：" + "；".join(x.strip() for x in dirty[:3]),
        )
    else:
        g.fail(
            "源码已入库",
            f"{len(dirty)} 个文件未提交：" + "；".join(x.strip() for x in dirty[:5]) + " ⇒ 先提交，或加 --allow-dirty 标半成品",
        )

    # ⑩ 后端骨架（解释器已在 ① 担保）
    if not args.no_backend:
        code, out, ms = run([py, "qs.py", "verify"])
        m = re.search(r"PASS\s*(\d+)\s*项\s*[｜|]\s*FAIL\s*(\d+)\s*项", out)
        if not m:
            g.fail("后端骨架（qs.py verify）", f"输出里没找到小计行（退出码 {code}）", ms)
        else:
            p, f = int(m.group(1)), int(m.group(2))
            if f == 0:
                g.ok("后端骨架（qs.py verify）", f"{p} PASS / 0 FAIL", ms)
            else:
                fails = re.findall(r"\[FAIL\]\s*(.+)", out)[:3]
                g.fail("后端骨架（qs.py verify）", f"{p} PASS / {f} FAIL：" + "；".join(x.strip() for x in fails), ms)

    # ────────────────────────── 结论 ──────────────────────────
    n_pass, n_fail, n_note = g.count("PASS"), g.count("FAIL"), g.count("NOTE")
    verdict = "RED" if n_fail else ("HALF" if half else "GREEN")

    print()
    for it in g.items:
        icon = {"PASS": "✓", "FAIL": "✗", "NOTE": "·"}[it["level"]]
        ms = f"  ({it['ms']}ms)" if it["ms"] else ""
        print(f"  {icon} {it['name']:<26} {it['detail']}{ms}")
    print("  " + "─" * 56)

    if verdict == "GREEN":
        print(f"  结论：全绿（{n_pass} 项通过）—— 产物 = HEAD，可以对外发。")
    elif verdict == "HALF":
        print(f"  结论：**半成品**（{n_pass} 通过 / {n_note} 提示）—— 产物带着未入库的代码，")
        print("        **不可对外发布**；要么提交，要么继续改。")
    else:
        print(f"  结论：红（{n_fail} 项不过）—— 按上面 ✗ 逐项处理，别对外发。")
    print(f"  耗时：{sum(i['ms'] for i in g.items) / 1000:.1f}s")

    # ────────────────────────── 落证据 ──────────────────────────
    report = {
        "gate": "build-gate-0.1.0",
        "when": datetime.now().isoformat(timespec="seconds"),
        "head": head,
        "head_subject": head_subj,
        "python": str(py),
        "product": product,
        "items": g.items,
        "summary": {"pass": n_pass, "fail": n_fail, "note": n_note, "verdict": verdict},
    }
    try:
        REPORT.parent.mkdir(parents=True, exist_ok=True)
        # 规矩：写文件一律二进制，文本模式在 Windows 会插 CRLF 造出假 diff
        with open(REPORT, "wb") as f:
            f.write(json.dumps(report, ensure_ascii=False, indent=2).encode("utf-8"))
        print(f"  证据：{REPORT.relative_to(ROOT)}")
    except OSError as e:
        print(f"  ⚠️ 证据没落盘：{e}")

    # 落第二份凭据 ui/dist/build_gate.txt（模块化方案要的：一眼可读的验收凭条）。
    # 放 dist 里跟着产物走；clean-assets 每次构建会清掉它，由下一次闸门重写——
    # 所以「凭条新鲜」本身就说明「闸门在这份产物上跑过」。
    try:
        DIST.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            f"build-gate verdict={verdict} at {datetime.now():%Y-%m-%d %H:%M:%S}",
            f"head={head} {head_subj}",
            f"product={product.get('path')} bytes={product.get('bytes')} md5={product.get('md5')}",
            f"pass={n_pass} fail={n_fail} note={n_note}",
        ] + [f"{it['level']:<4} {it['name']}  {it['detail'][:100]}" for it in g.items]
        with open(ROOT / "ui" / "dist" / "build_gate.txt", "wb") as f:
            f.write(("\n".join(lines) + "\n").encode("utf-8"))
    except OSError as e:
        print(f"  ⚠️ build_gate.txt 没落盘：{e}")

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))

    return 0 if verdict in ("GREEN", "HALF") else 1


if __name__ == "__main__":
    sys.exit(main())
