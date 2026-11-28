# -*- coding: utf-8 -*-
"""出网直连（netenv-0.1.0，2026-10-26 巡检 #34「代理残留」）。

先说核实结论 —— 和清单原本的判断**不一样**
------------------------------------------------
清单写的是「残留 `HTTP_PROXY=127.0.0.1:6141`，要清理」。实测：

    HTTP_PROXY / HTTPS_PROXY / http_proxy / https_proxy = http://127.0.0.1:6141
    CODEBUDDY_SERVICE_PROXY_URL = http://127.0.0.1:6083/...
    CODEBUDDY_MCP_CONFIG 里 transparent_proxy = true

6141 由 WorkBuddy 宿主进程自己监听（pid 15800），**不是量化系统写的残留**。
它挂在那里是为了让宿主自己的连接走透明代理。所以：

    ✗ 不该去"清理"它 —— 清了 WorkBuddy 自己会受影响
    ✓ 该做的是让量化系统的行情取数**不被它劫持**

为什么要躲开它
--------------
① 行情接口是公网 HTTP，本来不需要代理；多绕一跳只多一个故障点。
② 透明代理会把请求转发到它自己的上游，一旦它挂了或改了响应，
   量化系统这边看到的是"取数失败"或"数据不对"，而日志里看不出是代理干的。
③ 实测直连可用：`NO_PROXY=*` 直接打新浪行情接口返回正常，
   所以绕开它没有代价。

做法
----
所有出网模块 `import netenv` 后调一次 `apply_direct()`：把 NO_PROXY 设成 `*`。
`*` 而不是列一堆域名，是因为**这个进程的所有出网都是公开行情/本地回环**，
没有一条需要代理。要给某个目标单独走代理时，自己显式设 HTTP_PROXY —— 那才有据可查。

⚠️ 这是进程级环境修改，只影响当前进程及其子进程，不动系统设置。
"""

from __future__ import annotations

import os
import sys
from typing import Dict, List

NETENV_VERSION = "netenv-0.1.0"

# 已知的宿主透明代理端口（只用于报告，不用于屏蔽）
HOST_PROXY_PORTS = (6141, 6083, 5717)

_APPLIED = False


def apply_direct(force: bool = False) -> Dict[str, str]:
    """让本进程的出网直连（NO_PROXY=*）。幂等。

    返回改了什么，便于日志/体检留痕。
    """
    global _APPLIED
    if _APPLIED and not force:
        return {"changed": "already"}
    changed: Dict[str, str] = {}
    # 大小写两套都设：urllib 认小写，部分库认大写
    for key in ("NO_PROXY", "no_proxy"):
        if os.environ.get(key) != "*":
            changed[key] = os.environ.get(key, "")
            os.environ[key] = "*"
    _APPLIED = True
    return changed or {"changed": "none"}


def host_proxy_seen() -> Dict[str, str]:
    """当前进程身上还挂着哪些代理环境变量（只读，用于报告）。"""
    out = {}
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy",
                "ALL_PROXY", "all_proxy"):
        v = os.environ.get(key)
        if v:
            out[key] = v
    return out


def describe() -> str:
    seen = host_proxy_seen()
    direct = os.environ.get("NO_PROXY") == "*"
    return ("%s · 出网%s · 进程代理变量 %s"
            % (NETENV_VERSION,
               "直连（NO_PROXY=*）" if direct else "**可能被代理劫持**",
               "、".join("%s=%s" % (k, v) for k, v in seen.items()) or "无"))


def check(verbose: bool = True) -> bool:
    """体检用：本进程出网是否已直连。"""
    ok = os.environ.get("NO_PROXY") == "*" and os.environ.get("no_proxy") == "*"
    if verbose:
        print(describe())
    return ok


def probe(port: int, path_: str = "/", timeout: float = 2.0) -> Dict[str, object]:
    """真打一次本地回环，证明"不走代理也能通"（#34 验收：8090/8766 直连成功）。

    为什么不用 urllib 默认的 opener：默认 opener 会读 HTTP_PROXY，也就是说
    「探测成功」可能只是代理替你回了 200。这里显式给一个 **空 ProxyHandler({})**，
    把代理彻底摘掉 —— 通了才是真直连，没通就是真没通。
    """
    import time
    import urllib.error
    import urllib.request

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    url = "http://127.0.0.1:%d%s" % (int(port), path_)
    t0 = time.time()
    try:
        with opener.open(url, timeout=timeout) as resp:
            return {"port": int(port), "ok": True, "status": int(getattr(resp, "status", 200)),
                    "ms": int((time.time() - t0) * 1000), "via": "direct"}
    except urllib.error.HTTPError as exc:      # 有响应，只是非 2xx：链路是通的
        return {"port": int(port), "ok": True, "status": int(exc.code),
                "ms": int((time.time() - t0) * 1000), "via": "direct"}
    except Exception as exc:
        return {"port": int(port), "ok": False, "status": None,
                "ms": int((time.time() - t0) * 1000), "error": str(exc), "via": "direct"}


def _main(argv=None) -> int:
    import argparse

    ap = argparse.ArgumentParser(prog="python -m quant.core.netenv",
                                 description="出网直连检查（%s）" % NETENV_VERSION)
    ap.add_argument("--apply", action="store_true", help="只在本进程生效并打印结果")
    ap.add_argument("--probe", nargs="?", const="8090,8766", default=None,
                    help="真打一次本地端口证明直连可用（逗号分隔，不填默认 8090,8766）")
    a = ap.parse_args(argv)
    print("改前：" + describe())
    if a.apply:
        print("变更：%r" % (apply_direct(force=True),))
    print("改后：" + describe())
    if a.probe is not None:
        ports = [int(x) for x in str(a.probe or "8090,8766").split(",") if x.strip()]
        print("")
        print("直连探测（显式摘掉代理，通了才算数）：")
        bad = 0
        for p in ports:
            r = probe(p)
            if r["ok"]:
                print("  [OK]  %d → HTTP %s · %dms · 直连" % (p, r["status"], r["ms"]))
            else:
                bad += 1
                print("  [FAIL] %d → %s" % (p, r.get("error")))
        if bad:
            print("  有 %d 个端口打不通（要么没起服务，要么真被拦）" % bad)
            return 1
    seen = host_proxy_seen()
    if seen:
        print("")
        print("注意：进程身上挂着代理变量（%s）。" % "、".join(seen))
        print("  这些来自宿主进程的透明代理（端口 %s），**不是本项目写的**，"
              % "/".join(map(str, HOST_PROXY_PORTS)))
        print("  不要去清 —— 清了宿主会受影响；本项目靠 NO_PROXY=* 自己躲开。")
    return 0


if __name__ == "__main__":
    sys.exit(_main())
