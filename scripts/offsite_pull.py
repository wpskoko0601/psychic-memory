# -*- coding: utf-8 -*-
"""offsite_pull.py —— 服务器量化库备份 → 本机异地副本（offsite-0.1.0，2026-11-27）

为什么不用 scp/curl
-------------------
实测（2026-11-27）：Windows 自带 `scp`(OpenSSH 8.1p1) 与服务器新版 OpenSSH 协商会
**挂在 0 字节**（ssh 能连、scp 不动）；`ssh cat` + 重定向能在前 185MB 稳定，但中途
断链后无法续传，1.3G 的库重头再来一次等于白跑。paramiko 走 SFTP 可以**断点续传**、
可以精确校验 sha256，是这条链上唯一稳的做法。

做法的四条纪律
  · 只拉 `.db.gz`（服务器每日备份后 gzip，240MB ≈ 整库 1.3G 的 1/5）；
  · 断点续传：`.partial` 已有多少字节就从哪里接着取（远端大小变小则从头再来）；
  · 校验通过才落盘：远端 sha256 与本机 sha256 逐字节比对，不一致就丢弃，绝不留半截；
  · 周频闸门 + 保留 4 份：本机 7 天内已有副本直接跳过，不重复占用带宽。

用法（开机启动项 + 手动同一入口）
    D:\\量化系统_备份\\runtime\\python\\python.exe D:\\量化系统\\scripts\\offsite_pull.py
    参数：--max-age-days 7  --keep 4  --host/--user/--key 可覆盖

退出码：0 成功（含"本周已有副本"）/ 1 失败
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import stat
import sys
import time

import paramiko

DEFAULT_HOST = "42.192.53.169"
DEFAULT_USER = "ubuntu"
DEFAULT_KEY = r"D:\量化系统_备份\.ssh\id_ed25519_quant_backup"
DEFAULT_REMOTE = "/opt/quant/data/backup"
DEFAULT_LOCAL = r"D:\量化系统_备份\db"
LOG = r"D:\量化系统_备份\pull.log"


def log(msg: str) -> None:
    line = "[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")
    print(line)


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def main() -> int:
    ap = argparse.ArgumentParser(description="拉取服务器备份到本机（offsite-0.1.0）")
    ap.add_argument("--host", default=DEFAULT_HOST)
    ap.add_argument("--user", default=DEFAULT_USER)
    ap.add_argument("--key", default=DEFAULT_KEY)
    ap.add_argument("--remote-dir", default=DEFAULT_REMOTE)
    ap.add_argument("--local-dir", default=DEFAULT_LOCAL)
    ap.add_argument("--keep", type=int, default=4)
    ap.add_argument("--max-age-days", type=int, default=7)
    a = ap.parse_args()

    os.makedirs(a.local_dir, exist_ok=True)

    # 0) 周频闸门：本机已有 N 天内副本就不拉（开机即触发，没必要天天传 240MB）
    if a.max_age_days > 0:
        have = sorted([f for f in os.listdir(a.local_dir) if f.startswith("quant_data_") and f.endswith(".gz")],
                      reverse=True)
        if have:
            m = re.match(r"quant_data_(\d{8})\.db\.gz$", have[0])
            if m:
                d = time.mktime(time.strptime(m.group(1), "%Y%m%d"))
                age = (time.mktime(time.strptime(time.strftime("%Y%m%d"), "%Y%m%d")) - d) / 86400
                if age < a.max_age_days:
                    log("本机已有 %s（%d 天前），未到周频阈值 %d 天，跳过"
                        % (have[0], int(age), a.max_age_days))
                    return 0

    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        cli.connect(a.host, 22, a.user,
                    key_filename=a.key, timeout=25, banner_timeout=40,
                    allow_agent=False, look_for_keys=False)
    except Exception as exc:                      # noqa: BLE001
        log("失败：连不上服务器 %s: %s" % (a.host, exc))
        return 1

    try:
        sftp = cli.open_sftp()
        # 1) 远端最新 .gz
        # 【2026-12-12 修】OpenSSH 的 SFTP 对 /opt/quant/data/backup/<file> 的 stat 会报 ENOENT
        #   （12-03 起异地拉取一直失败的真正位置就在这行），同路径 open() 读取却正常。
        #   目录 listdir_attr() 里已经带着大小与 mtime，直接用它，不再逐文件 stat。
        attrs = {a.filename: a for a in sftp.listdir_attr(a.remote_dir)
                 if a.filename.startswith("quant_data_") and a.filename.endswith(".db.gz")}
        names = list(attrs)
        if not names:
            log("失败：远端 %s 里没有 quant_data_*.db.gz" % a.remote_dir)
            return 1
        remote = max(names, key=lambda n: attrs[n].st_mtime)
        rpath = a.remote_dir.rstrip("/") + "/" + remote   # 远端是 Linux：不能用 Windows 的 os.path.join
        rsize = attrs[remote].st_size

        _, stdout, stderr = cli.exec_command("sha256sum '%s'" % rpath, timeout=180)
        rsha = stdout.read().decode().strip().split(" ")[0].lower()
        if len(rsha) != 64:
            # 服务器上这个登录会话是非交互的，exec_command 偶尔拿不到输出（通道提前关）。
            # 换用 SFTP 自己算远端哈希：gzip 包 250MB，顺序读一遍约几十秒，结果一样可比对。
            log("sha256sum 无输出，改用 SFTP 直接读取计算远端哈希：%s"
                % stderr.read().decode().strip()[:120])
            h = hashlib.sha256()
            with sftp.open(rpath, "rb") as rf:
                for chunk in iter(lambda: rf.read(1 << 20), b""):
                    h.update(chunk)
            rsha = h.hexdigest().lower()
        if len(rsha) != 64:
            log("失败：取不到远端 sha256（%s）" % rsha)
            return 1
        log("远端最新备份 %s（%.1f MB），sha256=%s…" % (remote, rsize / 1048576.0, rsha[:16]))

        target = os.path.join(a.local_dir, remote)
        if os.path.exists(target):
            lsha = sha256_of(target)
            if lsha == rsha:
                log("本机已有同一天且校验一致的副本，跳过下载：%s" % remote)
                _prune(a.local_dir, a.keep)
                return 0
            log("本机同名文件校验不一致，删除重下：%s" % remote)
            os.remove(target)

        partial = target + ".partial"
        got = os.path.getsize(partial) if os.path.exists(partial) else 0
        if got > rsize:                           # 远端变小（重新生成过）→ 从头来
            got = 0
            os.remove(partial)
        if got:
            log("发现未完成副本 %.1f MB，从断点继续" % (got / 1048576.0))

        t0 = time.time()
        with open(partial, "ab") as f, sftp.open(rpath, "rb") as rf:
            if got:
                rf.seek(got)
                f.seek(got)
            while True:
                chunk = rf.read(1 << 20)          # 1MB/次，中断也只是丢这一块
                if not chunk:
                    break
                f.write(chunk)
                got += len(chunk)
                # 每 50MB 落一次进度，便于断点续传与观察
                if got % (50 << 20) < (1 << 20):
                    log("  进度 %.0f / %.0f MB" % (got / 1048576.0, rsize / 1048576.0))
        size = os.path.getsize(partial)
        if size < rsize:
            log("传输未完成（%.1f / %.1f MB），保留断点，下次继续" % (size / 1048576.0, rsize / 1048576.0))
            return 1
        sec = max(1, int(time.time() - t0))
        log("下载完成 %.1f MB / %d 秒（%.2f MB/s），校验中" % (size / 1048576.0, sec, size / 1048576.0 / sec))

        if sha256_of(partial) != rsha:
            os.remove(partial)
            log("失败：sha256 不一致，已丢弃")
            return 1
        os.replace(partial, target)
        log("校验通过，落盘 %s" % target)
        _prune(a.local_dir, a.keep)
        return 0
    except Exception as exc:                      # noqa: BLE001
        # 【2026-12-12 修】原来只记「FileNotFoundError: [Errno 2] No such file」，
        #   断链后连是哪一步（列目录？取 sha256？读远端？写本机？）都看不出来，无法对症修。
        import traceback
        detail = "".join(traceback.format_exception_only(type(exc), exc)).strip()
        stack = [f for f in traceback.extract_tb(exc.__traceback__)
                 if "paramiko" not in f.filename.replace("\\", "/")]
        where = stack[-1] if stack else None
        log("失败：%s%s（已保留断点，下次继续）"
            % (detail, (" @%s:%d %s" % (os.path.basename(where.filename), where.lineno,
                                       (where.line or "")[:60])) if where else ""))
        return 1
    finally:
        try:
            cli.close()
        except Exception:
            pass


def _prune(local_dir: str, keep: int) -> None:
    files = sorted([f for f in os.listdir(local_dir)
                    if re.match(r"quant_data_\d{8}\.db\.gz$", f)], reverse=True)
    for name in files[keep:]:
        try:
            os.remove(os.path.join(local_dir, name))
            log("清理旧副本 %s" % name)
        except OSError:
            pass
    total = sum(os.path.getsize(os.path.join(local_dir, f)) for f in files[:keep])
    log("完成：本机现有 %d 份异地副本，合计 %.2f GB" % (min(len(files), keep), total / 1073741824.0))


if __name__ == "__main__":
    sys.exit(main())
