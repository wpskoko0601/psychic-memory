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

# 【2026-12-01 修复】密码不再写死在源码里：仓库要上 GitHub，明文口令等于把服务器钥匙交出去。
# 读取顺序：环境变量 > _deploy/.env.local（已 gitignore） > 报错。
def _load_env_local():
    cfg = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env.local")
    out = {}
    if os.path.isfile(cfg):
        with open(cfg, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    return out


_ENV = _load_env_local()
HOST = os.environ.get("QUANT_SSH_HOST") or _ENV.get("QUANT_SSH_HOST", "42.192.53.169")
USER = os.environ.get("QUANT_SSH_USER") or _ENV.get("QUANT_SSH_USER", "ubuntu")
PASS = os.environ.get("QUANT_SSH_PASS") or _ENV.get("QUANT_SSH_PASS", "")
if not PASS:
    raise SystemExit("缺少服务器密码：设置环境变量 QUANT_SSH_PASS，或写入 _deploy/.env.local")
REMOTE_ROOT = "/opt/quant"
# 【2026-12-02 修复】原来写死 D:\量化系统，导致在别的克隆目录（如 D:\合纵量化-github）里
# 双击发布脚本时，打包的仍是 D:\量化系统 的旧代码，线上永远收不到新改动。
# 现在默认用脚本所在仓库的根目录（_deploy 的上一级），可用 QUANT_LOCAL_ROOT 覆盖。
LOCAL_ROOT = os.environ.get("QUANT_LOCAL_ROOT") or os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))
TAR_EXE = r"C:\Windows\System32\tar.exe"
PY = sys.executable

# 【2026-12-01 修复】不要再写 --exclude=./data 这类按名字排除的规则。
# Windows 自带的 tar.exe 是 bsdtar，它把 "./data" 归一成 "data" 之后按**路径片段**匹配，
# 于是任何叫 data 的目录都被排掉。实测：ui/src/data/ 那 20 个 .ts 文件从来没上过服务器，
# 服务器 ui/src 下根本没有 data 目录（git status 一片 D）。src/quant/data 也是靠历史遗留才在。
# 现在改成「只列举要打包的根级条目」，根 data 目录压根不进列表，名字里含 data 的代码目录不受影响。
SKIP_ROOT = {
    "data",                # 13GB 行情库，服务器自己滚
    ".venv", ".venv312", ".venv312.tmp", "node_modules",
    "logs", "_backup", "_backup_20261128_aistudio",
    ".tmp", ".pytest_cache", ".reasonix", ".workbuddy", "__pycache__",
}

# 只按「确定不会同名」的目录名或整段路径做嵌套排除
NESTED_EXCLUDES = [
    "node_modules", "__pycache__", "*.log", ".pytest_cache",
    "ui/_archive", "ui/dist.old",
    # 运行态目录只属于跑它的那台机器（2026-11-30 事故：本机心跳覆盖服务器，看板判"引擎已死"）
    "ui/engine-data", "ui/_cache", "ui/_forward-auto", "ui/reports",
]


def step(msg):
    print("\n>>> " + msg, flush=True)


def build_tar(path):
    cmd = [TAR_EXE, "-czf", path, "-C", LOCAL_ROOT]
    for e in NESTED_EXCLUDES:
        cmd.append("--exclude=" + e)
    items = sorted(n for n in os.listdir(LOCAL_ROOT) if n not in SKIP_ROOT)
    cmd.extend(items)
    step("打包代码（根 data/.venv/node_modules 不进包；列举 %d 个根级条目）" % len(items))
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
    # 看板的引擎随行管家在主服务起来 6s 后拉起调度器 ⇒ 等 15s 再读心跳，确认服务器上引擎真的在跑
    step("引擎心跳（服务器本机引擎，由看板随行管家拉起）")
    print(run("sleep 15; cat %s/ui/engine-data/heartbeat.json 2>/dev/null || echo 'NO_HEARTBEAT'; "
              "ps -eo pid,etime,cmd | grep -E 'scheduler\\.mjs' | grep -v grep" % REMOTE_ROOT))
    c.close()

    try:
        os.remove(tar_path)
    except OSError:
        pass
    print("\n发布完成（%s）。本地改了什么，双击这个脚本就同步过去了。" % stamp, flush=True)


if __name__ == "__main__":
    main()
