# -*- coding: utf-8 -*-
"""日更编排器（orchestrator-0.1.0）：auto_daily.bat 的真身，bat 退化成薄壳。

替代 bat 链的三件事（bat 做不了重试、交易日判断、结构化状态）：
1. 交易日跳过：trade_calendar 查不到该日 / is_open=0 → SKIP，exit 0，
   不在周末假日假跑。日历缺行本身就是故障（会告警）。
2. 行情探活：sina/tencent 都不通 → signals 标 SKIP_QUOTE，依赖当日信号的
   步骤连坐 SKIP_DEPEND，不产出「今日 0 票」（治 P0-2）。
3. 幂等执行 + 状态落盘：每步状态/退码/耗时/重试次数写 data/daily_run.json；
   失败重试 1 次（qs.py 各层同日重跑覆盖，幂等安全）。
末尾收口：qs.py verify + build_gate_check.py（「数据对」与「产物对」一起收）。
任何 FAIL / SKIP（除收口 HALF）→ scripts/notify.py 告警。

兼容约束（不许破坏）：
· 依旧写 logs/daily_YYYYMMDD.result.txt（覆盖式，键与旧 bat 一致：
  SIGNAL/PORTFOLIO/MONITOR/SIMULATION/DASHBOARD/EXPORT_ONLINE/FRESH，
  新增 VERIFY/BUILD_GATE）——ui/server/proxy.mjs 守门按文件存在性 +
  FAIL 行判断，格式变了守门就瞎。
· 依旧追加 logs/daily_YYYYMMDD.log（bat 重定向 stdout，本脚本只管打印）。

用法：
    python scripts/orchestrator.py                     # 正常日更（默认今天）
    python scripts/orchestrator.py --only signals,fresh
    python scripts/orchestrator.py --date 2026-10-24   # 指定日（测试非交易日分支）
    python scripts/orchestrator.py --skip-verify       # 跳过收口两步
"""
from __future__ import annotations

import json
import os
import sys

# 让中文 Windows 控制台也能按 UTF-8 打印（避免替换字符在 GBK 下报错）
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
import sqlite3
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# 【2026-11-23】.venv 基础解释器已丢失，新环境 .venv312；查找顺序 .venv312 → .venv → 当前
PY = os.path.join(ROOT, ".venv312", "Scripts", "python.exe")
if not os.path.exists(PY):
    PY = os.path.join(ROOT, ".venv", "Scripts", "python.exe")
if not os.path.exists(PY):
    PY = sys.executable
LOGS = os.path.join(ROOT, "logs")
RUN_STATE = os.path.join(ROOT, "data", "daily_run.json")
NOTIFY = os.path.join(ROOT, "scripts", "notify.py")

# 步骤表：name → (result 键, argv, 是否依赖当日信号)
STEPS = [
    # 【2026-11-04 P0·日历续期入口统一】此前只在 auto_daily.bat 里跑：
    #   system_guard 直达 orchestrator 时完全缺这一步，2027 年第一个交易日会「每天缺行、
    #   每天停跑」，直到有人手动同步。并入本表后唯一入口 = orchestrator。
    #   注意它由 main() 在「交易日闸门之前」前置执行（不能等闸门，否则今天缺行就先 return 了），
    #   主循环里跳过这一项，避免同一入口内跑两遍。
    ("ensure_calendar", "CALENDAR",  ["scripts/ensure_calendar.py"],        False),
    # 【2026-11-05】名称表必须先于 signals 刷新：ST/退市准入只认名称字段，
    #   09-11 的旧快照到 11-05 已漏判 2 只新 ST（000972 *ST中基、600363 ST联光）。
    #   失败策略 = 标红但不阻断：旧表保留继续跑（网络抖一下不该停整条主链），
    #   同时 freshness_gate 的名称新鲜度判据（signal_health ④）会一起报红，不会静默。
    ("names",        "NAMES",        ["scripts/refresh_stock_names.py"],     False),
    ("signals",      "SIGNAL",       ["qs.py", "signals"],                  False),
    # 【2026-12-11 修·市值口径每日失效】`daily_basic` 表 2026-11-17 后就没人再写，
    #   而 selection 的市值中性化只认「≤当天的最后一行」⇒ 11-18 起每天都在拿 11-17 的
    #   市值算当日残差，小/大市值分层直接错位，且**不报错**。
    #   12-03 补建了 daily_basic_v2（PIT 股本×不复权收盘），但当时只在服务器上手工跑了一次，
    #   没挂到日更链 ⇒ 12-04 起 v2 又停止更新，问题原样复发（只是从"旧一个月"变成"旧一周"）。
    #   ⇒ 挂到 signals 之后、selection 之前，每天增量补当日市值：
    #     · 增量模式只重写最近几天（重叠 5 天吃补录修正），不 replace 整表；
    #     · 失败不阻断主链（软步骤）：名单照出，但 selection 会退回旧市值 —— 因此本步
    #       的失败必须能在 daily_run.json 里看见，不能静默。
    ("market_cap",   "MARKET_CAP",   ["scripts/rebuild_market_cap.py", "--incremental"], False),
    # 【2026-11-26】集成模型荐股（LGB+XGB 加权，预测 10 日超额）此前**根本不在链上**：
    #   只有手工跑 scripts/daily_selection.py 才写 daily_selection 表，于是
    #   /api/pick/ensemble 永远返回同一条旧记录（用户实测 asOf 卡在 2026-11-20，
    #   写入时间 11-23 15:46，明显不是 17:05 的日更时刻）。挂到 signals 之后，
    #   紧跟当日行情生成；dep=True ⇒ signals 失败时本步跳过，不拿隔夜数据冒充当日。
    ("selection",    "SELECTION",    ["scripts/daily_selection.py"],        True),
    # 【2026-11-16】生产模型健康检查：读 signal_accuracy.json + 干净段配置，
    #   连续 N 天超额非正 + |t|<1.5 或命中率<30% → 标记 signal_run.note="prod_model_degraded"，
    #   后续步骤读到会停荐/切影子/仅告警（按配置降级动作）。
    ("prod_health",  "PROD_HEALTH",  ["scripts/check_prod_health.py"],     True),
    # 【2026-11-17 池切换准备】每日生成全市场代码表 data/full_market_pool.json
    #   （预注册 §3.5 第 1 步）。只写文件、不决策：决策链仍走 registry，直到
    #   9/9 门槛 × 连续 5 交易日达标那天才把 信号.标的池来源 改成 full。
    #   提前每天跑是为了切换日文件已就位且新鲜；取数截断/池子过小 fail-closed
    #   不写文件。软步骤：失败只告警，不阻断主链。
    ("full_pool",    "FULL_POOL",    ["scripts/build_full_market_pool.py"], False),
    # 【2026-11-05 双轨影子全量】收盘后把「全市场四规则剔完」的目标池（约 4,344 只）
    #   跑一遍行情+复权，只写 shadow_run / shadow_quote（**绝不写 signal_quote**）。
    #   失败只报警、不阻断主链（今天没名单才是大事，影子失败不该连坐）；
    #   连续多天失败会体现在 daily_run.json 的 SHADOW_POOL=FAIL 与告警里。
    #   开关：配置 信号.双轨影子.开启（默认 true，回滚一个键）。
    ("shadow_pool",  "SHADOW_POOL",  ["scripts/shadow_pool_run.py"],        False),
    ("shadow_gate",  "SHADOW_GATE",  ["scripts/shadow_gate.py"],            False),
    # 【2026-11-17】全池 Rank IC 前向积累：只吃实时影子行（--live-only），
    #   样本外证据逐日落 data/rankic_forward.json。池切换（9/9 连续 5 交易日）后
    #   这份台账就是主判据证据链。软步骤：窗口不足 20 日时如实报「无有效横截面」，
    #   不阻断、不告警升级。
    ("rankic_fwd",   "RANKIC_FWD",   ["scripts/rankic_report.py", "--live-only"], False),
    ("shadow",       "SHADOW",       ["scripts/shadow_factor.py", "run"],   True),
    ("portfolio",    "PORTFOLIO",    ["qs.py", "portfolio"],                True),
    ("monitor",      "MONITOR",      ["qs.py", "monitor"],                  True),
    ("simulation",   "SIMULATION",   ["qs.py", "simulation"],               True),
    # 【2026-10-27】第二套前端（dashboard.html 导出器）已随文件一并删除，唯一前端是
    # ui/（8090）。要离线单文件版：ui 的 `npm run inline && npm run ready`
    # （产出 ui/publish/index.html，与在线版同一份代码）。
    # 留这句是防止有人再把导出器加回日更链：它会白跑一次、产物没人打开。
    ("export_online","EXPORT_ONLINE",["scripts/export_online_data.py"],     True),
    ("fresh",        "FRESH",        ["tools/freshness_gate.py"],           False),
    # 【2026-11-03】前向记录（成绩单唯一来源）此前**根本没挂进主链** ——
    #   实测 2026-10-26 之后一条都没采（`_cache/forward/index.csv` 只有 1 行），
    #   而判定日 2027-01-14 靠的就是这份台账累积；不接进来 = 到点必然「样本不足」。
    #   采集走本地产物 + 时间伪装（页面认为 14:50），盘后跑不受影响；失败不阻塞后续步骤。
    # 【2026-11-27】结算前置：前向池是全市场 340+ 只，库里 `signal_quote` 只覆盖权威池 277 只，
    #   到期票常常「取不到买入日K线」→ 记录全标 unsettleable、成绩单空转。
    #   此处先把台账涉及的票（每天 5 只）缺的日K补进 `ui/_cache/long-kline/`；
    #   软步骤：接口抖动/停牌取不到都只告警，绝不阻断 forward 与后面的链。
    ("forward_kline","FORWARD_KLINE",["scripts/backfill_forward_kline.py"], False),
    ("forward",      "FORWARD",      ["ui/scripts/forward-auto.mjs"],       True),
    ("verify",       "VERIFY",       ["qs.py", "verify"],                   False),
    # 【2026-11-26】build_gate_check.py 从日更链摘除：它是**发布前**闸门
    #   （「构建戳是今天」「产物比源码新」「源码已入库」），日更根本不重建前端产物，
    #   于是每天都必然判红「产物是 2026-11-20 的旧的」——一条永远红、永远不用管的
    #   告警，等于训练值守忽略告警。发布前手动跑：python build_gate_check.py（CI 同款）。
        # 【2026-11-04 P0·日更入口统一】auto_daily.bat 的后置四步（池重建 / daily_snapshot /
    #   accuracy / retention）此前**只有 bat 跑、生产链（system_guard → orchestrator）不跑**，
    #   等于两个入口各跑一半：计划任务走 bat 时数据全，开机守行走 orchestrator 时后置全缺。
    #   并入本表后只有 orchestrator 一个入口；每步自身幂等（pool --build 覆盖写、
    #   snapshot from-db 同内容复用、accuracy upsert、retention 按规则限额）。
    # 【2026-11-18 修】顺序调整：pool → snapshot → refresh_dv → accuracy，保证口径干净；
    #   snapshot 改必跑。refresh_dv 把信号的 dv-none 登记回填成真实快照版本。
    ("pool",         "POOL",         ["qs.py", "data", "--action", "pool", "--rest=--build"], False),
    ("snapshot",     "SNAPSHOT",     ["qs.py", "data", "--action", "snapshot", "--rest=from-db"], True),
    ("refresh_dv",   "REFRESH_DV",   ["scripts/refresh_data_version.py"],        True),
    ("accuracy",     "ACCURACY",     ["scripts/accuracy_report.py"],        True),
    # 【2026-12-12】集成荐股的逐日前向成绩（页面那份名单一直没有上线后的成绩单）
    ("selection_accuracy", "SELECTION_ACCURACY", ["scripts/selection_accuracy.py"], False),
    # 每日一致性备份必须在 retention 之前：先备当天全量，再让 retention 按 7 份限额清理。
    ("backup",       "BACKUP",       ["qs.py", "data", "--action", "backup"], False),
    ("retention",    "RETENTION",    ["qs.py", "data", "--action", "retention", "--rest=--apply"], False),
    # 【2026-11-27 1.1.170】组合风险闸：回撤熔断 + 行业暴露，超限写 data/flags/risk.json
    #   并走告警通道。软步骤（只观察，不阻断日更）。
    ("risk_guard",   "RISK_GUARD",   ["scripts/risk_guard.py"],            False),
    # 【2026-12-16 修】自愈状态收尾刷新：必须排在 accuracy / selection_accuracy / backup 之后，
    #   否则页面自愈卡读到的是上一天的备份和荐股成绩（export_online 在主链前半段）。
    ("self_heal",    "SELF_HEAL",    ["scripts/export_online_data.py", "--self-heal-only"], False),
]
RETRY = 1          # 失败重试次数
RETRY_WAIT = 3     # 重试间隔秒
# 【2026-11-05】软步骤：失败只告警、不计入主链 fails（不改变整体退出码，
# 也不让「今天没名单」这种真事故被影子问题混淆）；exit=2 视为「开关关闭」跳过。
SOFT_STEPS = {"full_pool", "shadow_pool", "shadow_gate", "rankic_fwd", "forward_kline", "risk_guard", "market_cap", "selection_accuracy"}
# 【2026-11-26】主机级跳过：某些步骤依赖的运行环境只有特定主机具备。
#   例：forward（前向记录采集）要开浏览器抓页面，服务器无 GUI 永远失败，
#   却天天把「步骤失败」写进告警，真事故被噪声埋掉。用环境变量显式声明该主机不跑：
#     ORCH_SKIP_STEPS=forward   （服务器 run_daily.sh 里设；本机 Windows 不设，照跑）
#   被跳过的步骤记 SKIP_HOST 并在 result/告警里列名，绝不静默消失。
SKIP_ENV = [s.strip() for s in (os.environ.get("ORCH_SKIP_STEPS") or "").split(",") if s.strip()]
# 【2026-11-26】不重试：prod_health 的 exit=1 是「判定降级」不是「崩溃」，
#   重试两次只会重复同一个结论，还让降级标记刷两遍。
NO_RETRY = SOFT_STEPS | {"prod_health"}
ITERATE_FLAG = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                            "data", "flags", "iterate_request.json")

# 【2026-11-17】撤销 11-16 的隔日跑：shadow_gate 按日历逐交易日数连续（漏跑即断，
# 预注册要求连续 5 个交易日），隔日跑使 pass_streak 恒 ≤1，switchReady 永远不可达。
# 降频诉求须先改预注册门槛口径，不能在实现层偷偷放宽。
STEP_TIMEOUT = {"shadow_pool": 5400}   # 影子 4,344 只行情 + 复权，最多 90 分钟


def log(msg: str) -> None:
    print("[orch] " + msg, flush=True)


def write_iterate_request(day: str, reason: str) -> str:
    """【2026-11-26】登记「模型该重训了」的请求，交给 iterate_dispatch.py 执行。
    日更链只负责**判断+登记**，训练是重活（1~2 小时），必须与日更解耦，
    否则日更窗口被训练占满、当天名单出不来。"""
    os.makedirs(os.path.dirname(ITERATE_FLAG), exist_ok=True)
    payload = {"requested_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "date": day,
               "reason": reason, "state": "pending"}
    with open(ITERATE_FLAG, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    return ITERATE_FLAG


def run_step(argv, timeout=1800):
    """跑一步，返回 (exit_code, elapsed_s, stderr_tail)。
    ★ 2026-10-24 修（甲方审计二5）：stdout/stderr 不再进 DEVNULL——每步落
    logs/orch_<step>_<YYYYMMDD>.log，失败时抽尾部 500 字进状态与告警，
    无人值守下不看现场也能定位（此前 FAIL 只有一行 "SIMULATION=FAIL"）。"""
    day = time.strftime("%Y%m%d")
    log_path = os.path.join(LOGS, "orch_%s_%s.log" % (argv[0].split("/")[-1].split(".")[0].replace("-", "_"), day))
    tail = ""
    t0 = time.time()
    # 【2026-11-03】.mjs 步骤（前向采集）要用 node 跑，不能拿 python 解释器硬套
    interp = ["node"] if argv and str(argv[0]).endswith(".mjs") else [PY]
    try:
        with open(log_path, "ab") as f:
            f.write(("\n===== %s %s =====\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), " ".join(argv))).encode("utf-8"))
            f.flush()
            p = subprocess.run(interp + argv, cwd=ROOT, timeout=timeout, stdout=f, stderr=f)
        code = p.returncode
    except subprocess.TimeoutExpired:
        code = 124
    except Exception as exc:  # 起不来等
        log("步骤起不来 %s: %s" % (argv[0], exc))
        code = 127
        tail = type(exc).__name__ + ": " + str(exc)[:200]
    el = round(time.time() - t0, 1)
    if code not in (0, None) and not tail:
        try:
            with open(log_path, "rb") as f:
                tail = f.read()[-500:].decode("utf-8", "replace").strip()
        except Exception:
            tail = ""
    return code, el, tail


def probe_window():
    """★ 2026-10-24 修（甲方审计二2）：探活区间不再写死 "2026-10-01"~"2026-12-31"——
    那是个时间炸弹：2027 年起这段取不到任何 bar，探活永远 empty，signals 会被天天误屏蔽。
    现改为「最近 3 个交易日 ～ 今天」（trade_calendar 真日历；读不到退回近 14 天宽窗口，
    宽窗口只可能多取不会漏取，探活只判断「有没有 bar」，方向安全）。"""
    import datetime
    end = datetime.date.today().isoformat()
    try:
        conn = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
        rows = conn.execute(
            "SELECT cal_date FROM trade_calendar WHERE exchange='SSE' AND is_open=1 "
            "AND cal_date<=? ORDER BY cal_date DESC LIMIT 3", (end,)).fetchall()
        conn.close()
        if rows:
            return rows[-1][0], end, ""
    except Exception as exc:
        pass
    start = (datetime.date.today() - datetime.timedelta(days=14)).isoformat()
    return start, end, "日历读不到，退回近 14 天宽窗口"


def probe_quotes() -> dict:
    """行情探活：sina / tencent 各拉指数近 3 个交易日，任一返回 bar 即通。5s 上限。"""
    out = {}
    sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))
    try:
        import signal_env
        signal_env.ensure_paths()
        import quote_source as qs
    except Exception as exc:
        return {"ok": False, "sina": "import-fail:" + type(exc).__name__,
                "tencent": "import-fail", "note": "quote_source 起不来，探活失败"}
    start, end, win_note = probe_window()
    out["window"] = start + "~" + end
    for name, fn in (("sina", qs.fetch_sina_history), ("tencent", qs.fetch_tencent_history)):
        try:
            bars = fn(qs.INDEX_CODE, start, end)
            out[name] = ("ok" if bars else "empty")
        except Exception as exc:
            out[name] = type(exc).__name__
    ok = ("ok" in (out["sina"], out["tencent"]))
    out.update({"ok": ok, "note": "" if ok else "sina/tencent 都不通，当日信号不产（治 0 票）" + win_note})
    return out


def signal_validity(day: str):
    """当日决策 run 是否**真有结论**（P0，2026-11-04；池缩水硬检查，2026-11-05）。

    为什么不能只看 exit=0：qs.py signals 跑通只代表「流程走完」——
    2026-11-04 06:52 盘前那次 278 行 close 全空、tradable 全 0，exit=0，日更全绿。
    判据复用 freshness_gate 的同一份 src/quant/signals/signal_health.py（禁止两套口径）：
      · 当日 signal_quote 的 close 非空行数 >= ceil(0.9×意图池只数)；
      · 决策 run 的 tradable=1 行数 >= 同一阈值（分母是 pool_intent_count，不是落库行数）；
      · 决策 run 存在且未被标 data_gap；
      · 意图池不低于绝对下限、日间不缩水超过上限。
    返回 (ok, note)。工具起不来（import/env 故障）**也判红**：2026-11-05 甲方明确
    「不能只是打印」——判据本身起不来 = 今天没有任何证据证明信号有效，不能默认放行。
    """
    try:
        sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))
        import signal_env
        signal_env.ensure_paths()
        import signal_store as store
        import signal_health
        conn = store.connect(signal_env.resolve_db(signal_env.load_cfg()))
        try:
            res = signal_health.evaluate(conn, day)
        finally:
            conn.close()
    except Exception as exc:
        return False, "signal_health 起不来（%s），无法验证信号有效，按红处理：%s" % (
            type(exc).__name__, str(exc)[:120])
    if res.get("ok"):
        return True, ""
    return False, "；".join(res.get("reasons") or ["信号无效"])


def is_trading_day(day: str):
    """(状态, 说明)。状态：trading / closed / calendar_missed。"""
    db = os.path.join(ROOT, "data", "quant_data.db")
    try:
        conn = sqlite3.connect(db)
        row = conn.execute(
            "SELECT is_open FROM trade_calendar WHERE exchange='SSE' AND cal_date=?",
            (day,)).fetchone()
        conn.close()
    except Exception as exc:
        return "calendar_missed", "trade_calendar 读不了: %s" % exc
    if row is None:
        return "calendar_missed", "日历缺 %s 这一行（同步故障，先告警不假跑）" % day
    return ("trading" if row[0] else "closed"), ""


def write_result(states: dict, order):
    """写 logs/daily_YYYYMMDD.result.txt（proxy 守门兼容格式）。
    SKIP / 节假日分支也要写：proxy.mjs 按文件存在性判断「今天跑没跑」，
    文件缺席会被守门当成日更起不来而反复重试。

    ★ 2026-11-03 修（本轮实抓）：原来**整份覆盖**，只写本次跑过的步骤。
      `python scripts/orchestrator.py --only forward` 一次就把当天 9 行结果冲成 `FORWARD=OK` 一行，
      紧接着 freshness_gate 读不到 `SIGNAL=OK` ⇒ 判「当日台账在但 SIGNAL 非 OK」⇒ FRESH=FAIL，
      看起来像数据没产，实际是结果文件被自己人抹了。
      ⇒ 改为**与已有文件合并**：本次跑过的行覆盖，没跑的保留原值。"""
    day = states["run_date"].replace("-", "")
    path = os.path.join(LOGS, "daily_%s.result.txt" % day)
    # 只认当前 STEPS 里的键：步骤从表里摘掉后，旧结果文件里的那行不能永远留在
    # 结果里（build_gate 摘链后若不清，会一直显示 BUILD_GATE=FAIL，等于假告警）。
    valid_keys = {key for _n, key, _a, _d in STEPS}
    prev = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            for ln in f:
                if "=" in ln:
                    k, v = ln.strip().split("=", 1)
                    if k and (k in valid_keys or k == "SKIPPED"):
                        prev[k] = v
    except Exception:
        prev = {}
    lines = []
    for name, key, _, _ in STEPS:
        if name in states["steps"]:
            st = states["steps"][name]["status"]
            val = "OK" if st == "OK" else ("FAIL" if st == "FAIL" else "SKIP")
            prev[key] = val
        if key in prev:
            lines.append("%s=%s" % (key, prev[key]))
    if not lines:
        lines.append("SKIPPED=" + states.get("calendar", {}).get("status", "unknown"))
    with open(path, "wb") as f:
        f.write(("\n".join(lines) + "\n").encode("utf-8"))
    return path


def main(argv=None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="日更编排器")
    ap.add_argument("--date", default=None, help="YYYY-MM-DD，默认今天")
    ap.add_argument("--only", default=None, help="只跑这些步骤（逗号分隔）")
    ap.add_argument("--skip-verify", action="store_true", help="跳过 verify/build_gate 收口")
    a = ap.parse_args(argv)

    import datetime
    day = a.date or datetime.date.today().strftime("%Y-%m-%d")
    os.makedirs(LOGS, exist_ok=True)

    states = {"run_date": day, "started_at": datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),
              "calendar": None, "probe": None, "steps": {}, "alerts": []}
    fails = []

    # 0) 日历续期（2026-11-04 P0）：必须在交易日闸门之前 —— 今天正好缺行时，
    #    闸门会直接 calendar_missed 返回，续期永远轮不到，缺口只能人工补。
    #    幂等：ensure_calendar 覆盖到「今天+60 天」时自己 exit 0、不联网、不写库；
    #    失败只告警不阻断（旧 bat 语义：今天有行就照跑），但绝不静默吞掉。
    cal_code, cal_el, cal_tail = run_step(["scripts/ensure_calendar.py"], timeout=300)
    states["steps"]["ensure_calendar"] = {
        "status": "OK" if cal_code == 0 else "FAIL",
        "exit_code": cal_code, "elapsed_s": cal_el, "attempts": 1}
    if cal_code != 0:
        states["steps"]["ensure_calendar"]["stderr_tail"] = cal_tail
        states["alerts"].append("日历续期失败（exit=%s）：%s"
                                % (cal_code, (cal_tail or "").replace("\n", " | ")[:200]))
        log("CALENDAR 失败 exit=%s（不阻断主链，已进告警）" % cal_code)

    # 1) 交易日闸门
    cal, cal_note = is_trading_day(day)
    states["calendar"] = {"status": cal, "note": cal_note}
    if cal == "closed":
        log("%s 非交易日，SKIP（exit 0）" % day)
        states["finished_at"] = datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
        with open(RUN_STATE, "wb") as f:
            f.write(json.dumps(states, ensure_ascii=False, indent=2).encode("utf-8"))
        write_result(states, None)   # 守门按 result 文件存在性判断「跑没跑」，缺席会误报
        if states["alerts"]:          # 休市日也要把日历续期失败告出去，不能吞
            subprocess.run([PY, NOTIFY, "--title", "合纵量化日更异常 %s" % day,
                            "--body", "; ".join(states["alerts"])], timeout=30)
        return 0
    if cal == "calendar_missed":
        log("日历缺行：" + cal_note + " → 不假跑，告警后返回")
        states["alerts"].append("日历缺行 " + day + "：" + cal_note)
        states["finished_at"] = datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
        with open(RUN_STATE, "wb") as f:
            f.write(json.dumps(states, ensure_ascii=False, indent=2).encode("utf-8"))
        write_result(states, None)
        subprocess.run([PY, NOTIFY, "--title", "合纵量化日更异常 %s" % day,
                        "--body", "; ".join(states["alerts"])], timeout=30)
        return 1

    # 2) 行情探活（★ 2026-10-24 修：要跑的步骤里有 signals 本身或任何 depends=True 的，就得探活——
    #    旧判据 `any(dep ...)` 在 --only signals 时会漏探（signals 的 depends=False））
    only = set(a.only.split(",")) if a.only else None
    steps_to_run = [
        (name, key, argv2, dep) for name, key, argv2, dep in STEPS
        if (not only or name in only) and name != "ensure_calendar"
        and not (a.skip_verify and name in ("verify", "build_gate"))
        and name not in SKIP_ENV
    ]
    # 被本机能力跳过的步骤要留痕（不能悄悄少一步，否则没人知道成绩单没采）
    for name, key, _a, _d in STEPS:
        if name in SKIP_ENV:
            states["steps"][name] = {"status": "SKIP_HOST", "exit_code": None,
                                     "elapsed_s": 0.0, "attempts": 0,
                                     "note": "本机不具备该步骤运行环境（ORCH_SKIP_STEPS）"}
            log("%-13s SKIP_HOST（ORCH_SKIP_STEPS 声明本机不跑）" % name)
    need_probe = any(name == "signals" or dep for name, _, _, dep in steps_to_run)
    if need_probe:
        states["probe"] = probe_quotes()
        log("探活：" + json.dumps(states["probe"], ensure_ascii=False))
    signal_blocked = (states.get("probe") or {}).get("ok") is False
    # 【2026-11-05】SIGNAL 判红不能只打印：后续依赖信号的步骤直接不跑，
    # 避免拿一份「池子缩水/空壳」的名单去决策、模拟、导出，把坏数据扩散到下游。
    signal_invalid = False

    # 3) 逐步执行
    for name, key, argv2, depends in steps_to_run:
        entry = {"status": "SKIP", "exit_code": None, "elapsed_s": 0.0, "attempts": 0}
        # ★ 2026-10-24 修（甲方审计二1）：旧写法 `if depends and signal_blocked` 里，
        if signal_blocked and name == "signals":
            entry["status"] = "SKIP_QUOTE"
            entry["note"] = states["probe"]["note"]
        elif signal_blocked and depends:
            entry["status"] = "SKIP_DEPEND"
            entry["note"] = states["probe"]["note"]
        elif signal_invalid and depends:
            # 上游 SIGNAL 判红：依赖步骤一律不跑（已经是坏名单，下游只会放大问题）
            entry["status"] = "SKIP_SIGNAL_INVALID"
            entry["note"] = "上游 SIGNAL 判红，依赖步骤不产出"
        else:
            attempts, code = 0, None
            err_tail = ""
            # 软步骤不重试：影子全量一次 10~60 分钟，重试只会把窗口占满；
            # 失败进告警，明天再来。
            max_attempts = 1 if name in NO_RETRY else RETRY + 1
            while attempts < max_attempts:
                attempts += 1
                code, el, err_tail = run_step(argv2, timeout=STEP_TIMEOUT.get(name, 1800))
                if code == 0:
                    break
                if attempts < max_attempts:
                    log("%s 第 %d 次失败 exit=%s，%ds 后重试" % (name, attempts, code, RETRY_WAIT))
                    if err_tail:
                        log("%s stderr 尾部：%s" % (name, err_tail.replace("\n", " | ")[:300]))
                    time.sleep(RETRY_WAIT)
            if name in SOFT_STEPS and code == 2:
                entry.update({"exit_code": code, "elapsed_s": el, "attempts": attempts,
                              "status": "SKIP_DISABLED",
                              "note": "双轨影子开关关闭（信号.双轨影子.开启=false）"})
            elif name == "portfolio" and code == 2:
                # 【2026-11-26】qs.py portfolio 对「同一交易日已有组合计划」返回 exit=2
                # 拒绝重复生成（幂等保护）。同日补跑/复验时这不是故障，别判红吓人。
                entry.update({"exit_code": code, "elapsed_s": el, "attempts": attempts,
                              "status": "SKIP_DUPLICATE",
                              "note": "同日已有组合计划，拒绝重复生成（幂等保护）"})
                log("PORTFOLIO 当日已有计划 → SKIP_DUPLICATE（不判红）")
            elif name == "prod_health" and code == 1:
                # 【2026-11-26】exit=1 是「判定为降级」而非崩溃：模型连日超额非正。
                # 判定本身不该把整条日更链判红（名单没错、数据没错），应做的是
                # **登记重训请求**，交给 iterate_dispatch 在收盘后自动迭代。
                flag = write_iterate_request(day, "prod_health 判降级：连续超额非正/命中率低")
                entry.update({"exit_code": code, "elapsed_s": el, "attempts": attempts,
                              "status": "WARN_DEGRADED",
                              "note": "生产模型降级，已登记模型迭代请求 → " + flag})
                states["alerts"].append("生产模型降级（不判红）：已登记迭代请求，收盘后自动重训")
                log("PROD_HEALTH 降级告警（不阻断主链）→ 已登记迭代请求")
            else:
                entry.update({"exit_code": code, "elapsed_s": el, "attempts": attempts,
                              "status": "OK" if code == 0 else "FAIL"})
                if code != 0:
                    if err_tail:
                        entry["stderr_tail"] = err_tail
                    if name in SOFT_STEPS:
                        # 【2026-11-05】影子失败只报警，不进 fails（不改整体退出码）
                        states["alerts"].append(
                            "影子步骤失败: %s（exit=%s，不阻断主链，今日名单不受影响）"
                            % (name, code))
                    else:
                        fails.append(key)
        # 【2026-11-04 P0】SIGNAL 的 exit=0 不算数：必须再验「当天有没有结论」。
        # 空壳/断供（tradable=0、close 全空）→ 本步骤改判 FAIL，走既有 notify 告警
        #（notify 自带 --dedupe day，同日重复告警只发一次）。
        if name == "signals" and entry["status"] == "OK":
            vok, vnote = signal_validity(day)
            if not vok:
                entry["status"] = "FAIL"
                entry["note"] = "信号无效：" + vnote
                fails.append(key)
                signal_invalid = True
                log("SIGNAL 有效性判红（后续依赖步骤将跳过）：" + vnote)
        states["steps"][name] = entry
        log("%-13s %s（%.1fs，尝试 %d 次）" % (name, entry["status"], entry["elapsed_s"],
                                              entry.get("attempts", 0)))

    # 4) 落盘 + result.txt（proxy 守门兼容）
    states["finished_at"] = datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    with open(RUN_STATE, "wb") as f:
        f.write(json.dumps(states, ensure_ascii=False, indent=2).encode("utf-8"))
    rp = write_result(states, None)
    log("result → " + os.path.relpath(rp, ROOT))
    log("run state → " + os.path.relpath(RUN_STATE, ROOT))

    # 5) 告警（含 SKIP_QUOTE——安静地不产信号和坏了一样要叫）
    if fails:
        tails = []
        for n, e in states["steps"].items():
            if e.get("status") != "FAIL":
                continue
            # 有效性判红没有 stderr，原因在 note —— 告警必须带上，否则值守只看到 SIGNAL=FAIL
            t = (e.get("note") or e.get("stderr_tail") or "").replace("\n", " | ")[:160]
            if t:
                tails.append("%s: %s" % (n, t))
        states["alerts"].append("步骤失败: " + ",".join(fails) + (("；" + "；".join(tails)) if tails else ""))
    skips = [n for n, e in states["steps"].items()
             if e["status"].startswith("SKIP_") and n not in SKIP_ENV]
    if skips:
        states["alerts"].append("步骤跳过: " + ",".join(skips))
    if states["alerts"]:
        subprocess.run([PY, NOTIFY, "--title", "合纵量化日更异常 %s" % day,
                        "--body", "; ".join(states["alerts"])], timeout=30)
    log("完成：fail=%s skip=%s" % (",".join(fails) or "无", ",".join(skips) or "无"))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
