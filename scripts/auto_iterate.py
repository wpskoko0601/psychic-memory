#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""auto_iterate.py —— 模型自动迭代（冠军/挑战者制，IC 门槛防退化）

目标：全程无人工的模型迭代。每周六由 system_guard 调起（也可手动跑）。

流程
----
  1. 备份正式产物（清单/best_params/manifest 绑定的模型）到 data/iterate_runs/<stamp>/champion/
  2. 重建训练数据（build_training_excess.py，数据随基本面日更演进）
  3. 特征重选 + 调参（feature_select_tune.py，留出段 IC 即挑战者成绩）
  4. 训练挑战者 LGB + XGB（固定训练脚本，读新清单）
  5. 现场评估冠军：冠军模型 × 当前数据留出段 × 冠军清单 → 按日横截面 IC
  6. 决策：挑战者IC >= 冠军IC + 0.02 才晋升（manifest 重建绑定新模型+新清单）；
     否则保留冠军：恢复正式清单/best_params，挑战者产物归档待查
  7. 迭代报告 data/iterate_runs/<stamp>/report.md + 失败/晋升通知

安全设计
--------
  * 任一步骤失败/评估失败 → 保守：保留冠军并把正式文件恢复到备份，绝不半途乱套；
  * 晋升门槛 0.02，防止在噪声上反复换模型；
  * 冠军评估列缺失（特征源被砍）→ 视为评估失败，保守保留；
  * 每次评估后把冠军成绩回写 manifest（下轮对比基线）。

用法
----
    python scripts/auto_iterate.py --once      # 跑一轮（system_guard 每周调用 / 可手动）
    python scripts/auto_iterate.py --plan      # 只评估当前冠军（不训练，验证评估链路）
"""
from __future__ import annotations

import argparse
import json
import os
import pickle
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr

HERE = Path(__file__).resolve().parent
PROJ = HERE.parent
MODEL_DIR = PROJ / "src" / "models"
DATA_FILE = PROJ / "data" / "processed_data" / "training_data_fund_excess.parquet"
RUNS_DIR = PROJ / "data" / "iterate_runs"
NOTIFY = PROJ / "scripts" / "notify.py"

PY = PROJ / ".venv312" / "Scripts" / "python.exe"
if not PY.exists():
    PY = PROJ / ".venv" / "bin" / "python"      # 【2026-12-12】Linux 服务器（原来只找 Windows 路径，落到系统 python）
if not PY.exists():
    PY = PROJ / ".venv" / "Scripts" / "python.exe"
if not PY.exists():
    PY = Path(sys.executable)

# 【2026-12-12】自愈参数（自动修复，不靠人盯）
#   背景：12-11 自动重训在特征筛选那一步超时被杀，之后只发一条通知、没有自动重试。
#   这里给这一步一次自动降级重试：超时后把随机搜索轮数减半再跑，仍失败才中止并通知。
#   降级只减少参数候选数，不改变数据、标签、筛选口径与晋升门槛。
TUNE_N_ITER = int(os.environ.get("ITERATE_TUNE_N_ITER", "30"))
TUNE_RETRY_N_ITER = int(os.environ.get("ITERATE_TUNE_RETRY_N_ITER", "12"))
TUNE_RETRY_TIMEOUT = int(os.environ.get("ITERATE_TUNE_RETRY_TIMEOUT", "5400"))
RECOVERY_DIR = PROJ / "data" / "flags"
RECOVERY_FILE = RECOVERY_DIR / "iterate_recovery.json"

MARGIN = 0.02          # 保留常量：历史报告兼容用，不再是晋升主判据
# 【2026-11-27 1.1.170】晋升判据重构：
#   旧规：挑战者 pooled 留出 IC >= 冠军 + 0.02 就晋升。实测 pooled 口径把日频
#   0.0x 的 IC 报成 0.3891（整段混排），据此晋升等于在噪声上换模型。新规：
#     · 主判据 = 前向台账（真实记录、真实成交价、真实成本）平均超额 > 0 且
#       样本 >= FORWARD_MIN_DAYS 个交易日；
#     · 次判据 = 挑战者日频留出 IC 不得低于冠军（只防明显更差，不再要求领先）；
#     · 冠军基线带 ic_kind，口径变更（旧 pooled 基线）一律作废，需 --rebootstrap。
FORWARD_MIN_DAYS = 20  # 前向台账最少交易日数（20 日后均值才有参考意义）
MIN_FIRST_IC = 0.03    # 日频 rank IC 口径下的绝对下限（pooled 口径的 0.05 不可延用）
HOLDOUT_FRAC = 0.2     # 留出段切分（与 feature_select_tune 一致）
IC_KIND = "daily_rank_ic_purged"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

STEPS = [  # (名称, 超时秒)
    ("data", 900),
    ("select_tune", 2700),
    ("train_lgb", 1800),
    ("train_xgb", 1800),
]


def now() -> str:
    return datetime.now().strftime("%H:%M:%S")


def log(msg: str) -> None:
    print(f"[{now()}] {msg}", flush=True)


def run_step(py: Path, args: list[str], timeout: int, logfile: Path) -> tuple[int, str]:
    """跑一步并落日志；返回 (退出码, 末尾输出)"""
    with open(logfile, "ab") as out:
        p = subprocess.Popen([str(py), *args], cwd=str(PROJ), stdout=out,
                             stderr=out, creationflags=NO_WINDOW)
        try:
            rc = p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
            out.write(f"\n[TIMEOUT {timeout}s] {' '.join(args)}\n".encode())
            return 124, "timeout"
    tail = logfile.read_text(encoding="utf-8", errors="replace")[-2000:]
    return rc, tail


def daily_ic(pred: np.ndarray, y: np.ndarray, dates: pd.Series, min_pool: int = 20) -> float:
    """按日横截面 Spearman IC 均值（与训练/选择口径一致）"""
    s = pd.DataFrame({"p": pred, "y": y, "d": dates.reset_index(drop=True)}).dropna()
    ics = []
    for day, g in s.groupby("d"):
        if len(g) < min_pool:
            continue
        ic = spearmanr(g["p"], g["y"])[0]
        if not np.isnan(ic):
            ics.append(ic)
    return float(np.mean(ics)) if ics else float("nan")


def forward_scorecard() -> dict:
    """读前向台账（ui/_cache/forward/index.csv），算真实超额成绩单

    这是唯一「真实成交价 + 真实成本 + 事后收益」的样本，所有晋升决策以它为准。
    同一交易日可能同时存在 collect/rec 两行，按日只取一条（优先已结算 rec）。
    """
    import csv
    p = PROJ / "ui" / "_cache" / "forward" / "index.csv"
    if not p.exists():
        return {"days": 0, "mean_excess": None, "win_rate": None,
                "ok": False, "note": "台账不存在"}

    by_date: dict[str, float] = {}
    for enc in ("utf-8-sig", "utf-8"):
        try:
            with open(p, encoding=enc) as f:
                for r in csv.DictReader(f):
                    d = (r.get("date") or "").strip()
                    e = (r.get("excess") or "").strip()
                    if not d or e in ("", "nan", "None"):
                        continue
                    try:
                        ex = float(e)
                    except ValueError:
                        continue
                    # rec 行优先；同日已有 rec 则不覆盖
                    if d in by_date and (r.get("kind") or "") != "rec":
                        continue
                    by_date[d] = ex
            break
        except UnicodeDecodeError:
            continue

    n = len(by_date)
    if n == 0:
        return {"days": 0, "mean_excess": None, "win_rate": None,
                "ok": False, "note": "无已结算记录", "by_gate": {}}
    vals = list(by_date.values())
    mean_excess = float(np.mean(vals))
    win_rate = float(np.mean([1.0 if v > 0 else 0.0 for v in vals]))
    ok = n >= FORWARD_MIN_DAYS and mean_excess > 0

    # 【1.2.5】按择时闸分组：trade 日与 watch 日的超额分开对账。
    # 闸门是 2026 样本外验证出来的（出手 96/208 日 +1.58% vs 全出手 +0.87%），
    # 但那是回测；只有前向台账里分组复现，才算真的在实盘兑现。分组数据来自
    # data/flags/market_gate_history.json（由 backfill_gate_history.py 回填 + 每日追加）。
    by_gate_raw = {"trade": [], "watch": [], "unknown": []}
    try:
        gp = PROJ / "data" / "flags" / "market_gate_history.json"
        hist = json.loads(gp.read_text(encoding="utf-8")) if gp.exists() else {}
    except Exception:
        hist = {}
    for d, ex in by_date.items():
        act = str((hist.get(d) or {}).get("action") or "unknown")
        by_gate_raw[act if act in by_gate_raw else "unknown"].append(ex)
    groups: dict[str, dict] = {}
    for k, gvals in by_gate_raw.items():
        if gvals:
            groups[k] = {
                "days": len(gvals),
                "mean_excess": float(np.mean(gvals)),
                "win_rate": float(np.mean([1.0 if v > 0 else 0.0 for v in gvals])),
            }

    return {"days": n, "mean_excess": mean_excess, "win_rate": win_rate,
            "ok": ok, "recent_dates": sorted(by_date)[-5:], "by_gate": groups}


def load_manifest() -> dict:
    p = MODEL_DIR / "models_manifest.json"
    if not p.exists():
        return {}
    return json.loads(p.read_text(encoding="utf-8"))


def mf(fname: str) -> Path:
    """【2026-11-26】清单里的 file 现在存**文件名**（原先存绝对路径，线上必失效）；
    这里统一解析到 MODEL_DIR，旧清单里的绝对路径照样可用。"""
    p = Path(fname)
    return p if p.is_absolute() else (MODEL_DIR / p)


def save_manifest_field(field: str, value) -> None:
    p = MODEL_DIR / "models_manifest.json"
    m = load_manifest()
    m[field] = value
    p.write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")


def split_holdout(df: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    days = sorted(df["trade_date"].astype(str).unique())
    cut = max(1, int(len(days) * (1 - HOLDOUT_FRAC)))
    train_days = set(days[:cut])
    mask = df["trade_date"].astype(str).isin(train_days)
    return df[mask], df[~mask]


def eval_champion(run_dir: Path, df: pd.DataFrame) -> float:
    """展示用途：冠军模型 × 当前数据留出段 → 平均日 IC。

    ⚠️ 口径警示：生产冠军是【全量训练】的（train 脚本全量 fit），它见过留出段，
    所以这个数是「训练内表现」，必然虚高，**不能**当作与挑战者样本外 IC 对比的基线。
    对比基线一律用 manifest.champion.holdout_ic（晋升时登记的真样本外成绩）。
    本函数只用于 --plan 的健康检查与人工观察。
    """
    m = load_manifest()
    feats = m.get("features") or []
    if not feats:
        raise RuntimeError("manifest 无特征清单，冠军无法评估")
    models = {}
    for name in ("lgb", "xgb"):
        entry = (m.get("models") or {}).get(name)
        if entry and mf(entry["file"]).exists():
            with open(mf(entry["file"]), "rb") as f:
                models[name] = pickle.load(f)
    if not models:
        raise RuntimeError("manifest 无可用模型文件")

    _, holdout = split_holdout(df)
    X_ho = holdout[feats].replace([np.inf, -np.inf], np.nan)
    med = X_ho.median()
    X_ho = X_ho.fillna(med)
    y_ho = holdout["excess_ret_10d"].astype(float).reset_index(drop=True)

    # 权重沿用生产配置（0.6/0.4，按实际加载归一）
    w = {"lgb": 0.6, "xgb": 0.4}
    w = {k: w[k] / sum(w[k2] for k2 in models) for k in models}
    pred = None
    for name, model in models.items():
        p = model.predict(X_ho.values) * w[name]
        pred = p if pred is None else pred + p
    ic = daily_ic(pred, y_ho.values, holdout["trade_date"])
    if np.isnan(ic):
        raise RuntimeError("冠军留出段 IC 无法计算")
    return ic


def backup_champion(run_dir: Path, manifest: dict) -> list[Path]:
    """备份正式产物，返回备份文件列表"""
    bdir = run_dir / "champion"
    bdir.mkdir(parents=True, exist_ok=True)
    backups = []
    for name in ("selected_features_training_data_fund.json",
                 "best_params_training_data_fund.json"):
        src = MODEL_DIR / name
        if src.exists():
            dst = bdir / name
            shutil.copy2(src, dst)
            backups.append(dst)
    for entry in (manifest.get("models") or {}).values():
        fname = entry.get("file", "")
        if not fname:
            continue
        f = mf(fname)
        if f.exists():
            dst = bdir / f.name
            shutil.copy2(f, dst)
            backups.append(dst)
    return backups


def restore_champion(run_dir: Path) -> None:
    """晋升失败：把正式目录恢复到备份态"""
    bdir = run_dir / "champion"
    for f in bdir.iterdir():
        shutil.copy2(f, MODEL_DIR / f.name)


def archive_challenger(run_dir: Path, new_pkl: list[Path]) -> None:
    """保留冠军：挑战者模型/meta/importance 移入本轮归档，不进正式目录"""
    adir = run_dir / "challenger"
    adir.mkdir(parents=True, exist_ok=True)
    for f in new_pkl:
        stems = [MODEL_DIR / f.name.replace(".pkl", suffix) for suffix in
                 ("_meta.json", "_importance.csv")]
        for src in [f, *stems]:
            if src.exists():
                shutil.move(str(src), str(adir / src.name))


def notify(title: str, body: str, kind: str = "info") -> None:
    try:
        subprocess.Popen([str(PY), str(NOTIFY), title, body, kind],
                         cwd=str(PROJ), creationflags=NO_WINDOW)
    except Exception as e:
        log(f"通知发送失败（不致命）：{e}")


def plan() -> int:
    """--plan：查看当前冠军基线与留出段口径（验证链路，不训练不改动）"""
    if not DATA_FILE.exists():
        log(f"训练数据不存在：{DATA_FILE}")
        return 1
    m = load_manifest()
    champ = m.get("champion") or {}
    log(f"冠军基线（manifest.champion.holdout_ic）= {champ.get('holdout_ic', '未登记')}")
    log(f"基线登记时间: {champ.get('since') or champ.get('checked_at') or '—'}")
    df = pd.read_parquet(DATA_FILE)
    days = sorted(df["trade_date"].dt.strftime("%Y-%m-%d").unique())
    cut = max(1, int(len(days) * (1 - HOLDOUT_FRAC)))
    log(f"当前数据: {len(df)} 行 / {len(days)} 个交易日；留出段口径 = 最后 {len(days[cut:])} 日"
        f"（{days[cut]} ~ {days[-1]}，占 {HOLDOUT_FRAC:.0%}）")
    log("提示：生产冠军为全量训练，现场重算 IC 会虚高（训练内表现）；"
        "对比基线一律以 manifest.champion.holdout_ic 为准。")
    return 0


def _write_recovery(payload: dict) -> None:
    """把本次自愈动作落盘（只写状态，页面/告警读它），失败不影响主流程。"""
    try:
        RECOVERY_DIR.mkdir(parents=True, exist_ok=True)
        payload = dict(payload)
        payload["updated_at"] = datetime.now().isoformat(timespec="seconds")
        tmp = RECOVERY_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(RECOVERY_FILE)
    except Exception as e:
        log(f"自愈状态写入失败（不致命）：{e}")


def run_iteration(rebootstrap: bool = False) -> int:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    run_dir = RUNS_DIR / stamp
    run_dir.mkdir(parents=True, exist_ok=True)
    report: list[str] = [f"# 自动迭代 {stamp}\n"]
    manifest = load_manifest()
    log(f"=== 自动迭代开始（日志与报告 → {run_dir}）===")

    def bail(msg: str, rc: int = 1) -> int:
        log(f"[中止] {msg}")
        report.append(f"## 中止\n{msg}\n")
        (run_dir / "report.md").write_text("\n".join(report), encoding="utf-8")
        notify("合纵量化自动迭代未完成", f"{msg}；详见 {run_dir}", "fail")
        return rc

    # 0. 训练数据在不在
    if not DATA_FILE.exists():
        return bail(f"训练数据不存在 {DATA_FILE}")
    old_df = pd.read_parquet(DATA_FILE)

    # 1. 备份冠军
    backups = backup_champion(run_dir, manifest)
    log(f"冠军产物已备份 {len(backups)} 个 → champion/")
    report.append(f"## 1. 冠军备份\n{', '.join(b.name for b in backups)}\n")

    # 2~4. 数据重建 → 特征重选调参 → 训练挑战者
    scripts = {
        "data": [str(HERE / "build_training_excess.py"), "--start", "2026-07-01"],
        "select_tune": [str(HERE / "feature_select_tune.py"),
                        "--data", "training_data_fund_excess",
                        "--target", "excess_ret_10d",
                        "--top-k", "30", "--n-iter", str(TUNE_N_ITER),
                        "--out-name", "training_data_fund"],
        "train_lgb": [str(HERE / "train_excess10d_production.py")],
        "train_xgb": [str(HERE / "train_xgb_excess10d_production.py")],
    }
    for key, (name, timeout) in zip(("data", "select_tune", "train_lgb", "train_xgb"), STEPS):
        log(f"--- 步骤 {name} ---")
        rc, tail = run_step(PY, scripts[key], timeout, run_dir / f"{key}.log")
        # 【2026-12-12 自愈】特征筛选超时：自动把随机搜索轮数减半再试一次。
        # 这是唯一能自动修的情况（参数候选过多）；数据/口径错误重试没意义，不试。
        if key == "select_tune" and rc == 124 and TUNE_RETRY_N_ITER > 0 and TUNE_RETRY_N_ITER < TUNE_N_ITER:
            log(f"[自愈] {name} 超时（{timeout}s），自动降级：n_iter {TUNE_N_ITER} → {TUNE_RETRY_N_ITER}，"
                f"再给 {TUNE_RETRY_TIMEOUT}s")
            _write_recovery({"event": "iterate_timeout_retry", "step": name,
                             "from_n_iter": TUNE_N_ITER, "to_n_iter": TUNE_RETRY_N_ITER,
                             "timeout_before": timeout, "timeout_after": TUNE_RETRY_TIMEOUT,
                             "state": "retrying", "run_dir": str(run_dir)})
            notify("合纵量化自动迭代超时，正在自动降级重试",
                   f"{name} 超时，已把参数候选从 {TUNE_N_ITER} 组减到 {TUNE_RETRY_N_ITER} 组重新跑", "info")
            retry_args = list(scripts[key])
            retry_args[retry_args.index("--n-iter") + 1] = str(TUNE_RETRY_N_ITER)
            rc, tail = run_step(PY, retry_args, TUNE_RETRY_TIMEOUT, run_dir / f"{key}.log")
            _write_recovery({"event": "iterate_timeout_retry", "step": name,
                             "from_n_iter": TUNE_N_ITER, "to_n_iter": TUNE_RETRY_N_ITER,
                             "timeout_before": timeout, "timeout_after": TUNE_RETRY_TIMEOUT,
                             "state": "succeeded" if rc == 0 else "failed", "exit_code": rc,
                             "run_dir": str(run_dir)})
            report.append(f"## 自愈\n{name} 首轮超时，自动降级 n_iter→{TUNE_RETRY_N_ITER} 重试，退出码 {rc}\n")
        report.append(f"## 步骤 {name}\n退出码 {rc}\n```\n{tail[-800:]}\n```\n")
        if rc != 0:
            restore_champion(run_dir)
            return bail(f"步骤 {name} 失败（rc={rc}），已恢复冠军产物", rc)

    # 新数据就绪
    df = pd.read_parquet(DATA_FILE)
    if "excess_ret_10d" not in df.columns:
        restore_champion(run_dir)
        return bail("重建后的训练数据缺 excess_ret_10d，已恢复冠军产物")

    # 5. 评估（三层，见文件头 2026-11-27 说明）
    #    ① 挑战者 = 日频横截面 rank IC（purged，feature_select_tune 产出）
    #    ② 冠军基线 = manifest.champion，带 ic_kind；旧 pooled 口径基线一律作废
    #    ③ 前向台账 = 真实成交价+真实成本的事后超额，晋升的唯一主判据
    bp = json.loads((MODEL_DIR / "best_params_training_data_fund.json")
                    .read_text(encoding="utf-8"))
    metrics = bp.get("metrics") or {}
    chal_ics = [metrics.get(k, {}).get("holdout_ic") for k in ("lgb", "xgb")]
    chal_ics = [x for x in chal_ics if x is not None]
    if not chal_ics:
        restore_champion(run_dir)
        return bail("挑战者留出段 IC 缺失（best_params.metrics），已恢复冠军产物")
    kinds = {metrics.get(k, {}).get("ic_kind") for k in ("lgb", "xgb")}
    if IC_KIND not in kinds:
        restore_champion(run_dir)
        return bail(f"挑战者 IC 非日频 purged 口径（ic_kind={kinds}），"
                    "拒绝拿 mixed 口径晋升，已恢复冠军产物")
    challenger_ic = float(np.mean(chal_ics))
    chal_ics_std = [metrics.get(k, {}).get("holdout_ic_std") for k in ("lgb", "xgb")]
    log(f"挑战者日频留出 IC = {challenger_ic:.4f}（{'/'.join(f'{x:.3f}' for x in chal_ics)}，"
        f"std {np.nanmean(chal_ics_std):.4f}）")

    champ = load_manifest().get("champion") or {}
    champion_ic = champ.get("holdout_ic")
    baseline_valid = champion_ic is not None and champ.get("ic_kind") == IC_KIND

    fwd = forward_scorecard()
    ex_txt = "—" if fwd["mean_excess"] is None else f"{fwd['mean_excess']:.2%}"
    wr_txt = "—" if fwd["win_rate"] is None else f"{fwd['win_rate']:.0%}"
    fwd_desc = f"{fwd['days']} 日 / 平均超额 {ex_txt} / 胜率 {wr_txt}"
    log(f"前向台账：{fwd_desc}（门槛 {FORWARD_MIN_DAYS} 日且均值>0）")

    # 【1.2.5】闸门是否在实盘兑现：trade 日 / watch 日分开看超额。
    gtxt = ""
    _g = fwd.get("by_gate") or {}
    if _g:
        _parts = []
        for _k in ("trade", "watch", "unknown"):
            if _k in _g:
                _parts.append(
                    f"{_k} {_g[_k]['days']} 日 {_g[_k]['mean_excess']:+.2%}"
                    f"（胜率 {_g[_k]['win_rate']:.0%}）")
        gtxt = "｜".join(_parts)
        log(f"按闸门分组：{gtxt}")

    if rebootstrap:
        # 【2026-11-27 1.1.170 二次修正】--rebootstrap 的语义是「口径变更、基线不可比」，
        # 此时 MIN_FIRST_IC 不适用：旧基线是 pooled 0.389 的假象、旧模型的输入列已被
        # 剔除（训练数据里不存在），留着它只会让推理静默失真。因此这里以「一致性优先」
        # 直接立本轮挑战者为冠军，但必须在 manifest 里如实标记 validated=false。
        #   —— 这不是"放宽门槛"，是把"未验证"写进系统，而不是假装有效。
        promote = True
        reason = (f"--rebootstrap：口径重建，一致性优先（日频IC {challenger_ic:.4f}，"
                  f"不达 {MIN_FIRST_IC} ⇒ 标记未验证，不视为已证明有效）")
    elif not baseline_valid:
        promote = bool(fwd["ok"]) and challenger_ic >= MIN_FIRST_IC
        reason = ("冠军基线口径无效（legacy pooled/缺失）→ 只认前向台账 + 绝对下限；"
                  f"台账 {'达标' if fwd['ok'] else '未达标'}")
    else:
        ic_not_worse = challenger_ic >= champion_ic
        promote = bool(fwd["ok"]) and ic_not_worse
        reason = (f"台账 {'达标' if fwd['ok'] else '未达标'}；"
                  f"IC {challenger_ic:.4f} vs 基线 {champion_ic:.4f} "
                  f"{'不劣' if ic_not_worse else '劣化'}")
    log(f"晋升判定：{reason} → {'晋升' if promote else '保留冠军'}")
    report.append(
        f"## 评估\n"
        f"- 挑战者日频留出 IC = {challenger_ic:.4f}（std {np.nanmean(chal_ics_std):.4f}）\n"
        f"- 冠军基线 = {champion_ic if baseline_valid else '口径无效/缺失'}"
        f"（ic_kind={champ.get('ic_kind') or '—'}）\n"
        f"- 前向台账 = {fwd_desc}\n"
        f"- 按闸门分组 = {gtxt or '—'}\n"
        f"- 判定依据 = {reason}\n")

    # 6. 决策
    new_pkl = []
    for name in ("lgb", "xgb"):
        entry = (load_manifest().get("models") or {}).get(name)
        old_file = entry["file"] if entry else None
        files = sorted(MODEL_DIR.glob(f"{name}_excess10d_*.pkl"), key=lambda f: f.stat().st_mtime)
        latest = files[-1] if files else None
        if latest and old_file and mf(old_file).exists() and latest.stat().st_mtime > mf(old_file).stat().st_mtime:
            new_pkl.append(latest)
        elif latest and not old_file:
            new_pkl.append(latest)

    if promote:
        log(f"晋升（{reason}）")
        subprocess.run([str(PY), str(HERE / "model_manifest.py"), "build"],
                       cwd=str(PROJ), capture_output=True, creationflags=NO_WINDOW)
        save_manifest_field("champion", {
            "holdout_ic": challenger_ic,
            "ic_kind": IC_KIND,
            "ic_std": float(np.nanmean(chal_ics_std)),
            "validated": bool(challenger_ic >= MIN_FIRST_IC),
            "min_ic_for_validated": MIN_FIRST_IC,
            "since": datetime.now().isoformat(timespec="seconds"),
            "margin": MARGIN,
            "forward_at_promotion": {
                "days": fwd["days"],
                "mean_excess": fwd["mean_excess"],
                "win_rate": fwd["win_rate"],
            },
            "rebootstrap": bool(rebootstrap),
            "note": ("1.1.170 起晋升主判据=前向台账（≥20日且平均超额>0）；IC 仅作不劣化检查。"
                     "validated=false 表示本轮为口径重建、策略尚未被证明显著有效，"
                     "页面与告警应如实展示该状态。"),
        })
        verdict = "晋升"
        report.append("## 决策：晋升 ✅\n")
        # 【2026-11-26】晋升后必须自己校一遍清单：manifest 由 build 重建，
        # 万一绝对路径/特征数不对，生产会在明天 17:05 直接「拒绝预测」——
        # 这种事必须在迭代当场发现并回滚，不能等日更报错。
        verify = subprocess.run([str(PY), str(HERE / "model_manifest.py"), "verify"],
                                cwd=str(PROJ), capture_output=True, creationflags=NO_WINDOW)
        if verify.returncode != 0:
            restore_champion(run_dir)
            # 清单已按挑战者重建过，光把 pkl 恢复不够，必须再 build 一次对齐冠军文件名
            subprocess.run([str(PY), str(HERE / "model_manifest.py"), "build"],
                           cwd=str(PROJ), capture_output=True, creationflags=NO_WINDOW)
            return bail(f"晋升后清单校验失败，已回滚冠军：{verify.stdout.decode(errors='replace')[-300:]}", 3)
        # 【2026-11-27】把「策略是否已被证明有效」落成可查状态，不让 0.00x 的 IC 被当成有效
        try:
            flag_dir = PROJ / "data" / "flags"
            flag_dir.mkdir(parents=True, exist_ok=True)
            (flag_dir / "signal_validity.json").write_text(json.dumps({
                "validated": bool(challenger_ic >= MIN_FIRST_IC),
                "holdout_ic": challenger_ic,
                "ic_std": float(np.nanmean(chal_ics_std)),
                "min_ic_for_validated": MIN_FIRST_IC,
                "ic_kind": IC_KIND,
                "checked_at": datetime.now().isoformat(timespec="seconds"),
                "note": ("validated=false：模型只通过「口径一致性」，未通过「预测力」；"
                         "需前向台账 ≥20 个交易日且平均超额为正才可视为有效"),
            }, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception as e:
            log(f"signal_validity 写入失败（不致命）：{e}")
        notify("合纵量化模型已迭代晋升",
               f"日频IC {challenger_ic:.3f}（{'已验证' if challenger_ic >= MIN_FIRST_IC else '未验证'}）；"
               f"台账 {fwd_desc}；{reason}；详见 {run_dir}")
    else:
        log(f"未晋升（{reason}）→ 保留冠军")
        restore_champion(run_dir)
        archive_challenger(run_dir, new_pkl)
        if baseline_valid:
            # 只在基线有效时回写 checked_at；口径无效的旧基线保持原样，等 --rebootstrap 处理
            save_manifest_field("champion", {
                "holdout_ic": champion_ic, "ic_kind": IC_KIND,
                "checked_at": datetime.now().isoformat(timespec="seconds"),
                "margin": MARGIN,
            })
        verify = subprocess.run([str(PY), str(HERE / "model_manifest.py"), "verify"],
                                cwd=str(PROJ), capture_output=True, creationflags=NO_WINDOW)
        if verify.returncode != 0:
            return bail(f"冠军恢复后清单校验失败：{verify.stdout.decode(errors='replace')[-300:]}", 3)
        verdict = "保留冠军"
        report.append("## 决策：保留冠军 🛡\n挑战者产物已归档 challenger/。\n")

    report.append(f"## 结果\n- {verdict}\n- {reason}\n"
                  f"- 冠军日频 IC = {champion_ic if champion_ic is not None else '—'}"
                  f"（口径 {champ.get('ic_kind') or 'legacy'}）\n"
                  f"- 挑战者日频 IC = {challenger_ic:.4f}\n")
    (run_dir / "report.md").write_text("\n".join(report), encoding="utf-8")
    log(f"=== 迭代结束：{verdict}（报告 {run_dir / 'report.md'}）===")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="模型自动迭代（冠军/挑战者）")
    ap.add_argument("--once", action="store_true", help="跑一轮完整迭代")
    ap.add_argument("--plan", action="store_true", help="只评估当前冠军，不训练不改动")
    ap.add_argument("--rebootstrap", action="store_true",
                    help="口径变更后重建基线：忽略前向台账门槛，把本轮挑战者直接立为冠军"
                         "（仅用于复权/IC 口径这类全链变更，会写入 rebootstrap=true 供审计）")
    args = ap.parse_args()
    if args.plan:
        return plan()
    if args.once or args.rebootstrap:
        return run_iteration(rebootstrap=args.rebootstrap)
    ap.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
