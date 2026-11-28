# -*- coding: utf-8 -*-
"""代码半自动升级检查（update-check-0.1.0，2026-10-23 审计方案·阶段3）。

一句话：**自动验证、人工确认** —— 无人值守 git pull 对天天出结论的系统风险太大，
本脚本只做「发现落后 → 自动全量验证 → 出可升级凭据」，pull 必须人工敲 apply。

流程
----
    check   git fetch 远端 → 落后 N 个 commit？
            · 无 remote → status=NO_REMOTE（本仓当前如此：单机仓，代码升级走
              人工提交，脚本如实说明而不是假装能升级）；
            · 不落后 → UP_TO_DATE；
            · 落后 → 自动跑全量验证（build_gate_check + qs.py verify +
              ui check-all），全绿 → UPDATABLE，有红 → VERIFICATION_FAILED。
            结果落 data/update_status.json。
    apply   只对 UPDATABLE 放行：git pull --ff-only → 重建 → 任一步失败即
            回滚到 pull 前 HEAD（git reset --hard ORIG_HEAD）并如实报红。
"""
from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATUS_PATH = os.path.join(ROOT, "data", "update_status.json")
VERSION = "update-check-0.1.0"


def _git(*args, timeout=120):
    p = subprocess.run(["git"] + list(args), cwd=ROOT, capture_output=True,
                       text=True, timeout=timeout, encoding="utf-8", errors="replace")
    return p.returncode, (p.stdout or "").strip(), (p.stderr or "").strip()


def _run_step(argv, timeout=1800):
    """跑一步验证，返回退出码（**永不返回 None**）。

    【2026-11-13】两处修：
    ① .mjs 要用 node 跑。旧写法一律 `sys.executable + argv`，于是
       `python ui/scripts/check-all.mjs` 直接 SyntaxError（实测 rc=1）——
       前端巡检这一腿**从来没真跑过**。orchestrator.py:116 在 2026-11-03 已为
       同一个坑修过（「.mjs 步骤要用 node 跑，不能拿 python 解释器硬套」），
       本文件当时漏了。
    ② 起不来 / 超时也要有退出码。旧写法让异常直接冒出 check()，
       调用方拿不到「这一步失败了」的凭据。口径与 orchestrator 一致：
       超时 124、起不来 127。
    """
    interp = ["node"] if argv and str(argv[0]).endswith(".mjs") else [sys.executable]
    try:
        p = subprocess.run(interp + list(argv), cwd=ROOT, timeout=timeout,
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        return p.returncode
    except subprocess.TimeoutExpired:
        return 124
    except Exception:                             # noqa: BLE001 - 起不来就是失败，不是「没跑」
        return 127


def _save(status: dict) -> None:
    os.makedirs(os.path.dirname(STATUS_PATH), exist_ok=True)
    with open(STATUS_PATH, "wb") as f:
        f.write((json.dumps(status, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def check() -> int:
    rc, remotes, _ = _git("remote")
    now = dt.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    status = {"version": VERSION, "checked_at": now, "head": _git("rev-parse", "HEAD")[1][:10]}
    if not remotes:
        status.update({"status": "NO_REMOTE",
                       "note": "本仓没有配置远端：单机仓没有「远端更新」可言，"
                               "代码升级=人工改码+提交+构建闸门（build-gate 已拦未入库代码）。"
                               "要接远端先 git remote add，再跑本脚本。"})
        _save(status)
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0

    rc, out, err = _git("fetch", "--all")
    if rc != 0:
        status.update({"status": "FETCH_FAILED", "note": err[:200]})
        _save(status)
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 1
    branch = _git("rev-parse", "--abbrev-ref", "HEAD")[1]
    upstream = _git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")[1] \
        if _git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")[0] == 0 else "origin/" + branch
    rc, out, _ = _git("rev-list", "--count", "HEAD.." + upstream)
    behind = int(out) if rc == 0 and out.isdigit() else -1
    status["upstream"] = upstream
    status["behind"] = behind
    if behind == 0:
        status["status"] = "UP_TO_DATE"
        _save(status)
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0

    # 落后 → 自动全量验证（数据对 + 产物对 + 前端一起收）
    # 【2026-11-13】三腿都是**必需**的。旧写法 `rc in (0, None)` 把「脚本不在 /
    # 起不来」当成绿：check-all.mjs 缺席时 npm_ok=None ⇒ all_green 仍可能成立 ⇒
    # 发出 UPDATABLE（可升级）凭据，而前端根本没验过。验证不了就不许发凭据 ——
    # 与 freshness_gate「判据起不来 ≠ 数据没问题，必须判红」同一原则。
    # 同时删掉旁边那个从未被使用、还带 PLACEHOLDER 的 checks 字典（node 接线没接完的化石）。
    steps = [("build_gate", ["build_gate_check.py"], 1800),
             ("verify", ["qs.py", "verify"], 1800),
             ("check_all", ["ui/scripts/check-all.mjs"], 3600)]
    results, missing = {}, []
    for name, argv, tmo in steps:
        if not os.path.exists(os.path.join(ROOT, *argv[0].split("/"))):
            results[name] = 127
            missing.append(argv[0])
        else:
            results[name] = _run_step(argv, timeout=tmo)
    all_green = all(rc == 0 for rc in results.values())
    note = "UPDATABLE 只代表「落后且全量验证绿」；升级仍须人工 apply。"
    if missing:
        note += " 缺验证脚本 ⇒ 判红（验证不了不发可升级凭据）：%s" % "、".join(missing)
    status.update({"status": "UPDATABLE" if all_green else "VERIFICATION_FAILED",
                   "checks": results,
                   "note": note})
    _save(status)
    print(json.dumps(status, ensure_ascii=False, indent=2))
    return 0 if all_green else 1


def apply() -> int:
    if not os.path.isfile(STATUS_PATH):
        print("没有 status（先跑 check）")
        return 1
    with open(STATUS_PATH, "rb") as f:
        s = json.loads(f.read().decode("utf-8"))
    if s.get("status") != "UPDATABLE":
        print("status=%s ≠ UPDATABLE，不许 apply" % s.get("status"))
        return 1
    rc, out, err = _git("pull", "--ff-only", timeout=600)
    if rc != 0:
        print("pull 失败：%s" % err[:300])
        return 1
    print("已 pull：", out[:200])
    # 【2026-11-13】缺重建脚本旧写法记 0（=成功）：pull 已经落地、前端却没重建，
    # 还报「升级完成」。重建验不了就回滚，与 check() 同一原则。
    if os.path.exists(os.path.join(ROOT, "ui", "scripts", "build-ready.mjs")):
        rebuild = _run_step(["ui/scripts/build-ready.mjs"], timeout=3600)
    else:
        rebuild = 127
        print("缺 ui/scripts/build-ready.mjs ⇒ 无法重建，按失败处理")
    if rebuild != 0:
        print("重建失败（rc=%s），回滚到 pull 前 HEAD" % rebuild)
        _git("reset", "--hard", "ORIG_HEAD")
        s["status"] = "ROLLED_BACK"
        _save(s)
        return 1
    s.update({"status": "APPLIED",
              "applied_at": dt.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")})
    _save(s)
    print("升级完成。")
    return 0


def main(argv=None) -> int:
    cmd = (argv if argv is not None else sys.argv[1:] or ["check"])
    cmd = cmd[0] if cmd else "check"
    if cmd == "check":
        return check()
    if cmd == "apply":
        return apply()
    print("用法：check / apply")
    return 1


if __name__ == "__main__":
    sys.exit(main())
