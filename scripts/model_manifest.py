#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""模型清单（manifest）绑定：模型文件 ↔ sha256 ↔ 特征列

2026-11-23 体检新增：此前 daily_selection.py 按 mtime 取最新模型、缺特征静默
忽略——模型被悄悄替换、特征清单漂移都无从察觉。现约定训练产物目录
src/models/ 必须有 models_manifest.json：

{
  "created_at": "...",
  "target": "excess_ret_10d",
  "models": {
    "lgb": {"file": "lgb_excess10d_....pkl", "sha256": "..."},
    "xgb": {"file": "xgb_excess10d_....pkl", "sha256": "..."}
  },
  "feature_file": "selected_features_training_data_fund.json",
  "feature_sha256": "...",
  "features": ["ma_5", ...]
}

用法：
  python scripts/model_manifest.py build    # 重训后生成/更新清单
  python scripts/model_manifest.py verify   # 独立校验
daily_selection.py 启动时自动 verify：清单存在则强制一致（不一致退出），
不存在则显著警告并退回 legacy mtime 模式。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime
from pathlib import Path

MODEL_DIR = Path(__file__).resolve().parent.parent / "src" / "models"
MANIFEST_NAME = "models_manifest.json"

MODEL_PATTERNS = {
    "lgb": "lgb_excess10d_*.pkl",
    "xgb": "xgb_excess10d_*.pkl",
}
FEATURE_FILE = "selected_features_training_data_fund.json"


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _latest(models_dir: Path, pattern: str) -> Path | None:
    files = sorted(models_dir.glob(pattern), key=lambda f: f.stat().st_mtime)
    return files[-1] if files else None


def build_manifest(models_dir: Path = MODEL_DIR, target: str = "excess_ret_10d") -> Path:
    """从当前模型目录生成清单（重训后必须重新 build）"""
    manifest: dict = {"created_at": datetime.now().isoformat(timespec="seconds"),
                      "target": target, "models": {}}

    for name, pattern in MODEL_PATTERNS.items():
        latest = _latest(models_dir, pattern)
        if latest is None:
            print(f"[build] 未找到 {pattern}，跳过 {name}")
            continue
        manifest["models"][name] = {
            # 【2026-11-26 修】只存**文件名**，不存绝对路径。此前写 str(latest.resolve())，
            # 清单一入 git 就绑死本机 D:\量化系统\src\models\...，线上 /opt/quant 校验
            # 必然「文件缺失」→ daily_selection 拒绝预测（线上 asOf 卡在 2026-11-20 的
            # 直接原因之一）。相对名 + verify 时按 models_dir 解析，本地/线上同一份清单都成立。
            "file": latest.name,
            "sha256": sha256_of(latest),
        }
        print(f"[build] {name}: {latest.name} sha256={manifest['models'][name]['sha256'][:16]}...")

    feat_path = models_dir / FEATURE_FILE
    if feat_path.exists():
        manifest["feature_file"] = FEATURE_FILE  # 同上：只存文件名
        manifest["feature_sha256"] = sha256_of(feat_path)
        with open(feat_path, encoding="utf-8") as f:
            manifest["features"] = json.load(f).get("features", [])
        print(f"[build] 特征清单: {FEATURE_FILE} ({len(manifest['features'])} 个特征)")
    else:
        print(f"[build][警告] 未找到特征清单 {FEATURE_FILE}")

    out = models_dir / MANIFEST_NAME
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[build] 清单已写入: {out}")
    return out


def load_manifest(models_dir: Path = MODEL_DIR) -> dict | None:
    path = models_dir / MANIFEST_NAME
    if not path.exists():
        return None
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _resolve(models_dir: Path, name: str) -> Path:
    """清单里存的是文件名（新）或绝对路径（旧清单）；两种都兼容。"""
    p = Path(name)
    return p if p.is_absolute() else models_dir / p


def verify_manifest(models_dir: Path = MODEL_DIR) -> tuple[bool, str, dict | None]:
    """校验磁盘文件与清单一致。返回 (ok, message, manifest)"""
    manifest = load_manifest(models_dir)
    if manifest is None:
        return False, "清单不存在", None

    problems = []
    for name, entry in manifest.get("models", {}).items():
        p = _resolve(models_dir, entry["file"])
        if not p.exists():
            problems.append(f"{name} 模型文件缺失: {p.name}")
            continue
        actual = sha256_of(p)
        if actual != entry["sha256"]:
            problems.append(f"{name} 模型 sha256 不匹配（文件已被替换?）: {p.name}")

    feat_file = manifest.get("feature_file")
    if feat_file:
        fp = _resolve(models_dir, feat_file)
        if not fp.exists():
            problems.append(f"特征清单文件缺失: {fp.name}")
        elif sha256_of(fp) != manifest.get("feature_sha256"):
            problems.append(f"特征清单 sha256 不匹配（特征已被改动?）: {fp.name}")

    if problems:
        return False, "；".join(problems), manifest
    return True, "清单校验通过", manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="模型清单绑定工具")
    parser.add_argument("action", choices=["build", "verify"], help="build=生成清单, verify=校验")
    parser.add_argument("--model-dir", default=str(MODEL_DIR))
    args = parser.parse_args()

    model_dir = Path(args.model_dir)
    if args.action == "build":
        build_manifest(model_dir)
        return 0

    ok, msg, _ = verify_manifest(model_dir)
    print(("[OK] " if ok else "[FAIL] ") + msg)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
