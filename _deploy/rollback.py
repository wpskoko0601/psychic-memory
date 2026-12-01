# -*- coding: utf-8 -*-
"""
一键回滚：把服务器上的代码退回上一版（最近一次发布前的备份）。
- 先用当前代码做一份 code-pre-rollback-<时间> 备份（万一回滚了又不满意，还能再回）
- 再解包 _backup 里最新的那个备份（*。used 表示已用过的跳过）
- 自动重启 quant-board 并做健康检查
- data 目录不动（代码包本来就不含 data）

用法：双击 D:\\量化系统\\回滚上一版.bat
     或 python _deploy/rollback.py [备份文件名]
"""
import os
import sys
import datetime

# 密码不落源码（仓库要上 GitHub）：环境变量 > _deploy/.env.local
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
ROOT = "/opt/quant"


def main():
    import paramiko
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, 22, USER, PASS, timeout=25, banner_timeout=40,
              allow_agent=False, look_for_keys=False)

    def run(cmd, t=300):
        i, o, e = c.exec_command(cmd, timeout=t, get_pty=True)
        return o.read().decode("utf-8", "ignore")

    want = sys.argv[1] if len(sys.argv) > 1 else None

    print(">>> 现有备份：", flush=True)
    print(run("ls -1t %s/_backup/*.tar.gz 2>/dev/null | head -10" % ROOT))

    if want:
        target = want if want.startswith("/") else "%s/_backup/%s" % (ROOT, want)
    else:
        target = run("ls -1t %s/_backup/*.tar.gz 2>/dev/null | grep -v '\\.used$' | head -1" % ROOT).strip()

    if not target:
        print("没有可用备份，无法回滚。", flush=True)
        c.close()
        return 1

    print(">>> 回滚目标：%s" % target, flush=True)

    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    print("\n>>> 先把当前代码备份一份（防止回滚后又不满意）", flush=True)
    print(run("cd %s && tar -czf _backup/code-pre-rollback-%s.tar.gz --exclude=data --exclude=.venv "
              "--exclude=node_modules . 2>/dev/null; ls -lh _backup/code-pre-rollback-%s.tar.gz | awk '{print $5}'"
              % (ROOT, stamp, stamp)))

    print("\n>>> 解包回滚（data 不动）", flush=True)
    print(run("cd %s && tar -xzf '%s' && echo ROLLBACK_EXTRACT_OK" % (ROOT, target)))

    print("\n>>> 标记该备份已使用（下次回滚会取更早的）", flush=True)
    print(run("mv '%s' '%s.used' 2>/dev/null; echo MARKED" % (target, target)))

    print("\n>>> 重启服务", flush=True)
    print(run("sudo -n systemctl restart quant-board && sleep 4 && systemctl is-active quant-board"))

    print("\n>>> 健康检查", flush=True)
    print(run("curl -s -o /dev/null -w 'page=%{http_code} ' --max-time 10 http://127.0.0.1:8090/ ; "
              "curl -s -o /dev/null -w 'api=%{http_code}\\n' --max-time 10 http://127.0.0.1:8090/api/pick/authority"))
    c.close()
    print("\n回滚完成。刷新网页确认一下；如果这一版也不对，再双击一次会继续往更早的版本退。", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
