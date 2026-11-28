# -*- coding: utf-8 -*-
"""代码升级闸门（scripts/update_check.py）回归测试 —— 2026-11-13。

为什么测它
----------
这个脚本发的是「**可升级凭据**」（status=UPDATABLE），apply() 只认这个凭据就
git pull + 重建。凭据假绿 = 把没验过的代码放进来。实测查出三处：

  ① `_run_step` 一律用 `sys.executable`，于是 `python ui/scripts/check-all.mjs`
     直接 SyntaxError（实测 rc=1）——**前端巡检这一腿从来没真跑过**。
     orchestrator.py:116 在 2026-11-03 已为同一个坑修过，本文件漏了。
  ② 聚合写的是 `rc in (0, None)`：check-all.mjs 不在 / 起不来 ⇒ None ⇒ **算绿**。
     三腿里有一腿完全缺席也能发出 UPDATABLE。
  ③ apply() 里 `... if os.path.exists(build-ready.mjs) else 0`：缺重建脚本记 0
     =成功，pull 已落地、前端没重建，还报「升级完成」。

本文件锁住：解释器选对、起不来/超时有退出码、缺脚本判红、任一腿红则凭据不发、
缺重建脚本要回滚。全部在 tmp_path 里跑，不碰生产 data/update_status.json。

现状说明：本仓当前**没有 git remote**，check() 走 NO_REMOTE提前返回，
所以这三处是**休眠缺陷**（接上远端那天才会发作），不是今天正在发生的假绿。
"""
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

import update_check as uc                            # noqa: E402

PROD_STATUS = ROOT / "data" / "update_status.json"
SCRIPTS = ["build_gate_check.py", "qs.py",
           "ui/scripts/check-all.mjs", "ui/scripts/build-ready.mjs"]


def _fingerprint():
    return (PROD_STATUS.stat().st_size, PROD_STATUS.stat().st_mtime_ns) \
        if PROD_STATUS.exists() else None


class _Git:
    """按子命令路由的 git 桩。behind=0 表示不落后。"""

    def __init__(self, behind=3, remote="origin", fetch_rc=0):
        self.behind, self.remote, self.fetch_rc = behind, remote, fetch_rc
        self.calls = []

    def __call__(self, *args, **kw):
        self.calls.append(args)
        a = list(args)
        if a[0] == "remote":
            return 0, self.remote, ""
        if a[0] == "fetch":
            return self.fetch_rc, "", "远端连不上" if self.fetch_rc else ""
        if a[0] == "rev-parse" and a[1] == "HEAD":
            return 0, "abcdef1234567890", ""
        if a[0] == "rev-parse" and "--abbrev-ref" in a:
            return 0, ("origin/main" if "@{u}" in a else "main"), ""
        if a[0] == "rev-list":
            return 0, str(self.behind), ""
        if a[0] == "pull":
            return 0, "Updating abc..def", ""
        if a[0] == "reset":
            return 0, "", ""
        return 0, "", ""


@pytest.fixture
def sandbox(tmp_path, monkeypatch, capsys):
    before = _fingerprint()
    monkeypatch.setattr(uc, "ROOT", str(tmp_path))
    monkeypatch.setattr(uc, "STATUS_PATH", str(tmp_path / "data" / "update_status.json"))
    for rel in SCRIPTS:
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("# sandbox placeholder\n", encoding="utf-8")

    runs = []

    def fake_run(argv, **kw):
        runs.append(list(argv))
        return subprocess.CompletedProcess(argv, rcs.get(_script_of(argv), 0), "", "")

    rcs = {}
    monkeypatch.setattr(uc.subprocess, "run", fake_run)

    def setup(behind=3, remote="origin", fetch_rc=0, codes=None):
        rcs.clear()
        rcs.update(codes or {})
        g = _Git(behind=behind, remote=remote, fetch_rc=fetch_rc)
        monkeypatch.setattr(uc, "_git", g)
        return g

    def read_status():
        return json.loads(Path(uc.STATUS_PATH).read_text(encoding="utf-8"))

    setup.read_status = read_status
    setup.runs = runs
    setup.tmp = tmp_path
    setup.rcs = rcs
    yield setup
    capsys.readouterr()
    assert _fingerprint() == before, "测试动了生产 update_status.json"


def _script_of(argv):
    """从 [解释器, 脚本, ...] 里取出脚本名（解释器可能是 node 或 python）。"""
    for x in argv[1:]:
        if str(x).endswith((".py", ".mjs")):
            return str(x).replace("\\", "/")
    return ""


# ------------------------------------------------------- ① 解释器选对

def test_mjs用node跑而不是python(sandbox):
    sandbox()
    uc._run_step(["ui/scripts/check-all.mjs"])
    argv = sandbox.runs[-1]
    assert argv[0] == "node", "拿 python 跑 .mjs 会 SyntaxError，前端巡检等于没跑"
    assert argv[1] == "ui/scripts/check-all.mjs"


def test_py仍用当前解释器(sandbox):
    sandbox()
    uc._run_step(["build_gate_check.py"])
    assert sandbox.runs[-1][0] == sys.executable


def test_真实mjs用python跑会语法错(tmp_path):
    """反证：旧写法为什么恒 rc=1。用真解释器跑一段 JS（不进沙箱，不桩 subprocess）。"""
    p = tmp_path / "x.mjs"
    p.write_text("// js comment\nimport x from 'y';\n", encoding="utf-8")
    r = subprocess.run([sys.executable, str(p)], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=60)
    assert r.returncode != 0
    assert "SyntaxError" in (r.stderr or "") or "invalid syntax" in (r.stderr or "")


# ------------------------------------------------------- ② 起不来 / 超时

def test_超时返回124(sandbox, monkeypatch):
    sandbox()

    def timeout(argv, **kw):
        raise subprocess.TimeoutExpired(argv, kw.get("timeout", 1))
    monkeypatch.setattr(uc.subprocess, "run", timeout)
    assert uc._run_step(["qs.py", "verify"]) == 124


def test_起不来返回127而不是None(sandbox, monkeypatch):
    sandbox()

    def boom(argv, **kw):
        raise FileNotFoundError("node 不在 PATH")
    monkeypatch.setattr(uc.subprocess, "run", boom)
    rc = uc._run_step(["ui/scripts/check-all.mjs"])
    assert rc == 127
    assert rc is not None


# ------------------------------------------------------- ③ 聚合：缺腿不许发凭据

def test_三腿全绿才发UPDATABLE(sandbox):
    sandbox(behind=3)
    assert uc.check() == 0
    s = sandbox.read_status()
    assert s["status"] == "UPDATABLE"
    assert s["checks"] == {"build_gate": 0, "verify": 0, "check_all": 0}


@pytest.mark.parametrize("leg", ["build_gate_check.py", "qs.py", "ui/scripts/check-all.mjs"])
def test_任一腿红就不发凭据(sandbox, leg):
    sandbox(behind=3, codes={leg: 1})
    assert uc.check() == 1
    assert sandbox.read_status()["status"] == "VERIFICATION_FAILED"


@pytest.mark.parametrize("leg", SCRIPTS[:3])
def test_缺验证脚本判红而不是算绿(sandbox, leg):
    """本文件主诉：旧写法 None ⇒ 绿，前端完全缺席也能升级。"""
    sandbox(behind=3)
    (sandbox.tmp / leg).unlink()
    assert uc.check() == 1
    s = sandbox.read_status()
    assert s["status"] == "VERIFICATION_FAILED"
    assert 127 in s["checks"].values()
    assert leg in s["note"]


def test_缺前端脚本时另两腿绿也不放行(sandbox):
    """精确复现旧缺陷：build_gate=0、verify=0、check_all=None ⇒ 旧代码判绿。"""
    sandbox(behind=3)
    (sandbox.tmp / "ui/scripts/check-all.mjs").unlink()
    assert uc.check() == 1
    assert sandbox.read_status()["status"] == "VERIFICATION_FAILED"


def test_前端脚本真的被跑过(sandbox):
    """不是「存在就算过」：必须真起一次 node，且三腿都跑到。"""
    sandbox(behind=3)
    uc.check()
    ran = [_script_of(a) for a in sandbox.runs]
    assert "ui/scripts/check-all.mjs" in ran
    assert "build_gate_check.py" in ran and "qs.py" in ran


@pytest.mark.parametrize("bad", [None, "0"])
def test_聚合只认退出码0(sandbox, monkeypatch, bad):
    """独立锁住聚合层：**只有退出码 0 算过**。

    为什么要单独测：修好 _run_step 后它不再返回 None，于是 `rc in (0, None)`
    与 `rc == 0` 变成等价写法 —— 变异测试证实单改聚合那一行抓不住任何测试。
    但「不再产出 None」是**生产侧**的性质，不该由它替聚合侧兜底：
    哪天有人让某一步重新返回 None（旧缺陷）或字符串 "0"（误解析退出码），
    凭据就又会假绿。这里直接把非 0 塞进结果，验证聚合自己拒绝。
    """
    sandbox(behind=3)
    monkeypatch.setattr(uc, "_run_step", lambda argv, timeout=1800: bad)
    assert uc.check() == 1
    assert sandbox.read_status()["status"] == "VERIFICATION_FAILED"


def test_聚合认0(sandbox, monkeypatch):
    """对照组：同一桩换成真 0 就必须放行 —— 证明上一条红的是「非 0」而不是桩本身。"""
    sandbox(behind=3)
    monkeypatch.setattr(uc, "_run_step", lambda argv, timeout=1800: 0)
    assert uc.check() == 0
    assert sandbox.read_status()["status"] == "UPDATABLE"


# ------------------------------------------------------- ④ 提前返回分支不受影响

def test_无远端如实报NO_REMOTE(sandbox):
    sandbox(remote="")
    assert uc.check() == 0
    assert sandbox.read_status()["status"] == "NO_REMOTE"


def test_不落后报UP_TO_DATE且不跑验证(sandbox):
    sandbox(behind=0)
    assert uc.check() == 0
    assert sandbox.read_status()["status"] == "UP_TO_DATE"
    assert sandbox.runs == []


def test_fetch失败判红(sandbox):
    sandbox(fetch_rc=1)
    assert uc.check() == 1
    assert sandbox.read_status()["status"] == "FETCH_FAILED"


# ------------------------------------------------------- ⑤ apply：缺重建脚本要回滚

def _updatable(sandbox):
    """跑一次 check() 拿到 UPDATABLE 凭据，返回 git 桩（便于核对有没有回滚）。"""
    g = sandbox(behind=3)
    assert uc.check() == 0
    assert sandbox.read_status()["status"] == "UPDATABLE"
    return g


def test_apply缺重建脚本要回滚(sandbox):
    """旧写法 else 0 ⇒ pull 落地、前端没重建，还报「升级完成」。"""
    g = _updatable(sandbox)
    (sandbox.tmp / "ui/scripts/build-ready.mjs").unlink()
    assert uc.apply() == 1
    assert sandbox.read_status()["status"] == "ROLLED_BACK"
    assert ("reset", "--hard", "ORIG_HEAD") in g.calls


def test_apply重建失败要回滚(sandbox):
    g = _updatable(sandbox)
    sandbox.rcs["ui/scripts/build-ready.mjs"] = 1
    assert uc.apply() == 1
    assert sandbox.read_status()["status"] == "ROLLED_BACK"
    assert ("reset", "--hard", "ORIG_HEAD") in g.calls


def test_apply重建成功才报APPLIED(sandbox):
    _updatable(sandbox)
    assert uc.apply() == 0
    s = sandbox.read_status()
    assert s["status"] == "APPLIED"
    assert "ui/scripts/build-ready.mjs" in [_script_of(a) for a in sandbox.runs]


def test_apply不认非UPDATABLE凭据(sandbox):
    g = sandbox(behind=3, codes={"qs.py": 1})
    uc.check()
    assert sandbox.read_status()["status"] == "VERIFICATION_FAILED"
    assert uc.apply() == 1
    assert not any(c[0] == "pull" for c in g.calls), "凭据不绿就不许 pull"


def test_apply没有status就拒绝(sandbox):
    sandbox()
    assert uc.apply() == 1