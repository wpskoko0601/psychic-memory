# -*- coding: utf-8 -*-
"""
remote.py —— 在云服务器上执行一条命令，stdout/stderr 原样转发，退出码透传。

【为什么要有】2026-11-30 用户拍板：合纵量化的所有常驻进程只在服务器跑，本机零进程。
    巡检里「查运行态」的三项（forward 前向台账 / fresh 数据新鲜度 / api 真实响应）
    必须看服务器的状态，而不是本机的数据库与心跳 ⇒ 它们在服务器上跑同一份探针脚本，
    结果通过本脚本回传。凭据与 deploy.py 同源（import 复用，不另抄一份）。

用法：python _deploy/remote.py "<cmd>"          # 退出码 = 远端命令退出码
      python _deploy/remote.py --timeout 600 "<cmd>"
"""
import os
import sys

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import deploy  # noqa: E402  复用 HOST / USER / PASS


def main(argv):
    timeout = 600
    args = list(argv)
    if args and args[0] == "--timeout":
        timeout = int(args[1])
        args = args[2:]
    if not args:
        print("用法：python _deploy/remote.py [--timeout 秒] \"<cmd>\"", file=sys.stderr)
        return 2
    cmd = args[0]

    import paramiko
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(deploy.HOST, 22, deploy.USER, deploy.PASS, timeout=25, banner_timeout=40,
              allow_agent=False, look_for_keys=False)
    try:
        # 远端统一 UTF-8，避免中文输出被 ssh 通道按 ANSI 解坏
        _, o, e = c.exec_command(
            "export LANG=C.UTF-8 LC_ALL=C.UTF-8 PYTHONUTF8=1 PYTHONIOENCODING=utf-8; " + cmd,
            timeout=timeout, get_pty=False)
        out = o.read().decode("utf-8", "ignore")
        err = e.read().decode("utf-8", "ignore")
        rc = o.channel.recv_exit_status()
    finally:
        c.close()
    if out:
        sys.stdout.write(out)
    if err:
        sys.stderr.write(err)
    sys.stdout.flush()
    sys.stderr.flush()
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
