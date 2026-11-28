# -*- coding: utf-8 -*-
"""
一键发布：把本机 D:\\量化系统 的代码推到云服务器并重启看板服务。
- 只传代码，不传 data / .venv / node_modules / logs（数据在服务器上自己滚）
- 服务器端先备份旧代码到 _backup/code-<时间>.tar.gz，再解包覆盖
- 自动重启 quant-board 服务并做健康检查

用法：双击 D:\\量化系统\\发布到服务器.bat，或 python _deploy/deploy.py
"""
import os
import sys
import time
import subprocess
import datetime

HOST = "42.192.53.169"
USER = "ubuntu"
PASS = os.environ.get("QUANT_SSH_PASS", "")
REMOTE_ROOT = "/opt/quant"
LOCAL_ROOT = r"D:\量化系统"
TAR_EXE = r"C:\Windows\System32\tar.exe"
PY = sys.executable

EXCLUDES = [
    # 【2026-11-26 修复】原来写的是 "data" —— tar 的 --exclude 是「按路径片段」匹配的，
    # 于是 src/quant/data/ 这个**代码模块**也一起被排掉了，线上从此没有 quant.data
    # 包（trade_calendar.py 就在里面），日更链里 signals/pool/snapshot/monitor 全挂。
    # 必须带 "./" 前缀，只排**根目录**那份数据目录。
    "./data", ".venv", ".venv312", ".venv312.tmp", "node_modules", "__pycache__",
    ".tmp", ".pytest_cache", ".reasonix", ".workbuddy", "ui/_archive",
    "logs", "_backup", "*.log",
]


def step(msg):
    print("\n>>> " + msg, flush=True)


def build_tar(path):
    cmd = [TAR_EXE, "-czf", path, "-C", LOCAL_ROOT]
    for e in EXCLUDES:
        cmd.append("--exclude=" + e)
    cmd.append(".")
    step("打包代码（不含 data / .venv / node_modules）")
    r = subprocess.run(cmd, capture_output=True, text=True, errors="ignore")
    if r.returncode != 0:
        raise SystemExit("打包失败：" + (r.stderr or r.stdout))
    mb = os.path.getsize(path) / 1048576
    print("  包大小 %.1f MB" % mb, flush=True)


def main():
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    tar_path = os.path.join(os.environ.get("TEMP", LOCAL_ROOT), "quant_code.tar.gz")
    build_tar(tar_path)

    import paramiko
    step("连接服务器 %s" % HOST)
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, 22, USER, PASS, timeout=25, banner_timeout=40,
              allow_agent=False, look_for_keys=False)

    def run(cmd, t=900):
        i, o, e = c.exec_command(cmd, timeout=t, get_pty=True)
        return o.read().decode("utf-8", "ignore")

    # 服务器端先备份当前代码
    # 排除 _backup 自身：不排的话 tar 会把上次的备份再打进去，体积逐次翻倍
    # （2026-11-28 实测 2.4G → 3.8G → 9.0G，最后一次直接超时）。
    step("备份服务器上的旧代码（不含 data / _backup / _browsers）")
    run("cd %s && mkdir -p _backup && tar -czf _backup/code-%s.tar.gz --exclude=data --exclude=.venv "
        "--exclude=node_modules --exclude=./_backup --exclude=./_browsers . 2>/dev/null; "
        "ls -lh _backup/code-%s.tar.gz | awk '{print $5, $9}'"
        % (REMOTE_ROOT, stamp, stamp))

    step("上传代码包")
    s = c.open_sftp()
    t0 = time.time()
    last = [0]

    def cb(done, tot):
        if done - last[0] > 16 * 1048576 or done == tot:
            last[0] = done
            print("  %d/%d MB  %.1f MB/s" % (done / 1048576, tot / 1048576,
                                             (done / 1048576) / max(1e-9, time.time() - t0)), flush=True)

    s.put(tar_path, "/home/ubuntu/quant_code.tar.gz", callback=cb)
    s.close()

    step("解包覆盖（data 目录原样保留）")
    print(run("cd %s && tar -xzf /home/ubuntu/quant_code.tar.gz && rm -f /home/ubuntu/quant_code.tar.gz && "
              "du -sh data 2>/dev/null; echo EXTRACT_OK" % REMOTE_ROOT))

    # 解包是覆盖式、不删旧文件 ⇒ 每次发版旧 chunk 都会留在 assets 里越堆越多
    # （2026-11-28 实测堆了 14 个废弃 chunk，页面不引用但仍占体积、也让人分不清哪份是新的）。
    # 按本次本地构建清单做差集删除：只删不在清单里的，绝不删本版产物。
    step("清理服务器上已不在本次构建里的旧 assets")
    assets_dir = os.path.join(LOCAL_ROOT, "ui", "dist", "assets")
    keep = sorted(os.listdir(assets_dir)) if os.path.isdir(assets_dir) else []
    if keep:
        run('cd %s/ui/dist/assets && KEEP="%s"; for f in *; do case " $KEEP " in *" $f "*) ;; '
            '*) rm -f "$f"; echo DEL "$f";; esac; done | tail -20'
            % (REMOTE_ROOT, " ".join(keep)))

    step("重启看板服务")
    print(run("sudo -n systemctl restart quant-board && sleep 4 && systemctl is-active quant-board"))

    step("健康检查")
    print(run("curl -s -o /dev/null -w 'page=%{http_code} ' --max-time 10 http://127.0.0.1:8090/ ; "
              "curl -s -o /dev/null -w 'api=%{http_code}\\n' --max-time 10 http://127.0.0.1:8090/api/pick/authority"))
    c.close()

    try:
        os.remove(tar_path)
    except OSError:
        pass
    print("\n发布完成（%s）。本地改了什么，双击这个脚本就同步过去了。" % stamp, flush=True)


if __name__ == "__main__":
    main()
