#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""SSH 快速通道：连云服务器执行命令/传文件（凭据从环境变量读，不落盘）"""
import os
import sys
import paramiko

HOST = "42.192.53.169"
USER = os.environ.get("SRV_USER", "Administrator")
PW = os.environ.get("SRV_PW", "")


def connect() -> paramiko.SSHClient:
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=22, username=USER, password=PW, timeout=15,
              look_for_keys=False, allow_agent=False)
    return c


def run(cmd: str, timeout: int = 120) -> tuple[int, str]:
    c = connect()
    try:
        _, out, err = c.exec_command(cmd, timeout=timeout)
        o = out.read().decode("utf-8", errors="replace")
        e = err.read().decode("utf-8", errors="replace")
        rc = out.channel.recv_exit_status()
        return rc, (o + ("\n[stderr] " + e if e.strip() else "")).strip()
    finally:
        c.close()


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "ver"
    rc, text = run(cmd, timeout=int(os.environ.get("SRV_TIMEOUT", "120")))
    print(text)
    sys.exit(rc)
