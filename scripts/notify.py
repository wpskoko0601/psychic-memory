# -*- coding: utf-8 -*-
"""告警通道（notify-0.1.0）：日更任何一步 FAIL / 新鲜度红 → 通知出去。

用法（编排器与人工同一入口）：
    python scripts/notify.py --title "日更失败 2026-10-23" --body "SIMULATION=FAIL ..."

配置（不入库，含密钥）：data/notify.json —— 2026-10-23 甲方定的最小 schema：
    {
      "enabled": true,
      "channel": "wecom",            // wecom=企业微信机器人 | dingtalk=钉钉机器人 | serverchan=Server酱
      "webhook_url": "https://...",  // 渠道对应的完整 webhook 地址（甲方只填这个）
      "events": {"fail": true, "freshness": true, "recover": true},   // 缺省全开
      "quiet_hours": []              // 如 ["23:00-07:30"]，静默时段只落本地不外发
    }
【2026-11-27 双通道】在原有单通道之外支持多通道，**配了第二条就自动双发**：
    {
      "enabled": true,
      "webhook_url": "...",                        // 主通道（旧写法照旧有效）
      "webhooks": [                                 // 备通道：任意条数，任一成功即算送达
        {"channel": "wecom", "url": "https://qyapi.weixin.qq.com/..."},
        {"channel": "dingtalk", "url": "https://oapi.dingtalk.com/..."}
      ]
    }
    单通道 + 备用通道全部失败时只落 logs/notify_last.txt，绝不改变主流程退出码

没有配置文件 / enabled=false → 静默降级：只落 logs/notify_last.txt + stdout，
绝不因为告警通道本身挂了而改变主流程退出码（工具故障 ≠ 数据异常，红线5）。

设计约束：
· 一行 JSON POST，urllib 标准库，无第三方依赖；
· 超时 10s，失败重试 0 次（告警是尽力而为，别把 17:05 的窗口耗在这）；
· 每次 alert 都追加 logs/notify_last.txt（无配置时这是唯一落点）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request

# GBK 控制台修复
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

# 【2026-10-26 巡检 #34】出网直连（详见 quant/core/netenv.py）
try:
    from quant.core import netenv as _netenv   # type: ignore
    _netenv.apply_direct()
except Exception:      # noqa: BLE001
    import os as _os
    _os.environ["NO_PROXY"] = "*"
    _os.environ["no_proxy"] = "*"


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONF = os.path.join(ROOT, "data", "notify.json")
LAST = os.path.join(ROOT, "logs", "notify_last.txt")


def _log(line: str) -> None:
    os.makedirs(os.path.dirname(LAST), exist_ok=True)
    with open(LAST, "ab") as f:
        f.write((line + "\n").encode("utf-8"))
    print(line)


def send(title: str, body: str, kind: str = "fail") -> int:
    stamp = __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    text = "[%s] %s\n%s" % (stamp, title, body)
    _log(text)

    conf = {}
    try:
        with open(CONF, "rb") as f:
            conf = json.loads(f.read().decode("utf-8"))
    except FileNotFoundError:
        _log("[notify] 未配置 data/notify.json，仅落本地（想接微信/钉钉就建这个文件，见脚本头注）")
        return 0
    except Exception as exc:
        _log("[notify] 配置解析失败 %s: %s" % (type(exc).__name__, exc))
        return 0

    if not conf.get("enabled") or not _targets(conf):
        _log("[notify] enabled=false 或缺 webhook_url，仅落本地")
        return 0

    # events 过滤：告警类别没开 → 只落本地（fail / freshness / recover / heartbeat）
    events = conf.get("events")
    if isinstance(events, dict) and events.get(kind) is False:
        _log("[notify] events.%s=false，仅落本地" % kind)
        return 0

    # 静默时段：quiet_hours 如 ["23:00-07:30"]，命中只落本地不外发
    for span in (conf.get("quiet_hours") or []):
        try:
            lo, hi = str(span).split("-")
            cur = __import__("datetime").datetime.now().strftime("%H:%M")
            lo_c, hi_c, cur_c = [_hmm(x) for x in (lo, hi, cur)]
            if (lo_c <= cur_c) if lo_c <= hi_c else (cur_c >= lo_c or cur_c <= hi_c):
                _log("[notify] 静默时段 %s（kind=%s），仅落本地" % (span, kind))
                return 0
        except Exception:
            continue          # 静默段格式坏了不拦告警，尽力而为
    return _post(conf, title, body)


def _hmm(s: str) -> int:
    h, m = str(s).strip().split(":")
    return int(h) * 60 + int(m)


def _targets(conf: dict) -> list:
    """收集要发的目标：主通道（channel/webhook_url）+ webhooks 数组里所有启用的备通道。"""
    out = []
    if conf.get("webhook_url"):
        out.append({"channel": str(conf.get("channel") or "wecom"),
                    "url": str(conf["webhook_url"])})
    for item in (conf.get("webhooks") or []):
        if not isinstance(item, dict):
            continue
        if item.get("enabled") is False or not item.get("url"):
            continue
        out.append({"channel": str(item.get("channel") or "wecom"), "url": str(item["url"])})
    return out


def _payload(channel: str, title: str, body: str) -> bytes:
    if channel == "serverchan":
        return json.dumps({"title": title, "desp": body}).encode("utf-8")
    return json.dumps({"msgtype": "text",
                       "text": {"content": title + "\n" + body}}).encode("utf-8")


def _post(conf: dict, title: str, body: str) -> int:
    """多通道并发投递：任一通道成功即视为送达；全失败也返回 0（告警故障不改主流程）。"""
    targets = _targets(conf)
    ok = 0
    for t in targets:
        channel = t["channel"]
        url = t["url"].rstrip("/") if channel == "serverchan" else t["url"]
        try:
            req = urllib.request.Request(url, data=_payload(channel, title, body),
                                         headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                payload = resp.read(200).decode("utf-8", "replace")
            ok += 1
            _log("[notify] 已发送 %s → %s" % (channel, payload[:120]))
        except Exception as exc:
            # 单通道故障只记录，继续试下一个通道
            _log("[notify] 通道 %s 失败 %s: %s" % (channel, type(exc).__name__, exc))
    if not ok:
        _log("[notify] %d 个通道全部失败（已落日志，不外发）" % len(targets))
    return 0


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    # 【2026-11-26】兼容位置参数调用：scripts/auto_iterate.py 与 iterate_dispatch.py
    # 一直用 `notify.py <title> <body> <kind>` 这种写法，argparse 里 --title 是必填，
    # 位置参数会直接报错退出；而调用方是 Popen 异步起进程、不检查返回码 ⇒
    # 「模型晋升/迭代失败」这类最重要的通知**从未真正发出过**。这里做一次归一化。
    if argv and not any(x.startswith("--") for x in argv):
        title = argv[0]
        body = argv[1] if len(argv) > 1 else ""
        kind = argv[2] if len(argv) > 2 and argv[2] in ("fail", "freshness", "recover", "heartbeat") else "fail"
        argv = ["--title", title, "--body", body, "--kind", kind]
    ap = argparse.ArgumentParser(description="日更告警通道")
    ap.add_argument("--title", required=True)
    ap.add_argument("--body", default="")
    ap.add_argument("--kind", default="fail", choices=["fail", "freshness", "recover", "heartbeat"],
                    help="告警类别，供 notify.json events 过滤（缺省 fail）")
    ap.add_argument("--dedupe", default="day", choices=["day", "none"],
                    help="去重粒度：day=同一类别+标题当日只外发一次（缺省）/ none=每次都发")
    a = ap.parse_args(argv)
    if a.dedupe == "day" and _seen_today(a.kind, a.title):
        _log("[notify] 当日已发过（%s / %s），本次只落本地" % (a.kind, a.title))
        return 0
    rc = send(a.title, a.body, kind=a.kind)
    if a.dedupe == "day":
        _mark_sent(a.kind, a.title)
    return rc


# ── 当日去重（2026-10-26，#29/#35）────────────────────────────────────────
# 【为什么需要】告警入口一解耦，同一个故障就会被多路看到：
#   orchestrator 自己报一次、auto_daily.bat 看退出码报一次、system_guard 看 rc 再报一次。
#   不去重的话一次故障发三条微信 —— 第二天人就把这个群静音了，等于没有告警。
# 去重键 = 日期 + 类别 + 标题，落 data/notify_sent.json（只留当天，跨日自动作废）。
SENT = os.path.join(ROOT, "data", "notify_sent.json")


def _today() -> str:
    return __import__("datetime").datetime.now().strftime("%Y-%m-%d")


def _load_sent() -> dict:
    try:
        with open(SENT, "rb") as f:
            d = json.loads(f.read().decode("utf-8"))
        if isinstance(d, dict) and d.get("date") == _today():
            return d
    except Exception:
        pass
    return {"date": _today(), "keys": []}


def _seen_today(kind: str, title: str) -> bool:
    return (kind + "|" + title) in (_load_sent().get("keys") or [])


def _mark_sent(kind: str, title: str) -> None:
    d = _load_sent()
    keys = d.get("keys") or []
    key = kind + "|" + title
    if key not in keys:
        keys.append(key)
    d["keys"] = keys[-50:]
    try:
        os.makedirs(os.path.dirname(SENT), exist_ok=True)
        with open(SENT, "wb") as f:
            f.write(json.dumps(d, ensure_ascii=False, indent=2).encode("utf-8"))
    except Exception:
        pass          # 去重记录写不进去，不影响告警本身


if __name__ == "__main__":
    sys.exit(main())
