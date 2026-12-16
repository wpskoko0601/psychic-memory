# Kronos 吸收位说明（卡112①，2026-10-22）

原仓 `D:\projects\Kronos` 的功能已**逐字节迁入本目录**（含权重），菜园自此自包含，
不再跨仓取用。原仓保留作历史参照，运行时零引用。

## 迁移内容

| 部分 | 说明 |
|---|---|
| `model/` | Kronos 模型代码（kronos.py / module.py），逐字节原样，逻辑零改动 |
| `scripts/` | k0 池推理 · k2 压力测试 · k3 波动率 · k4/k5 因子探索/结算 · k7 单票预测 · k8 预测服务 · **k9 UI 面板后端（卡112③ 新增，8766 端口 + CORS，复用 k8 冻结口径，k8 原文件零改动）** |
| `tests/ examples/ finetune/ webui/` | 原样迁入 |
| `_cache/models/` | **权重**（Kronos-small + Tokenizer-base，110M）——在盘不入库 |
| `_cache/k0_run/` | 257 票全池预测产物（seed=42，可复现）——入库 |
| `_cache/kronos_factor/` | 因子26 探索段 243 决策日打分 + k5 结算（IC_IR 0.0742 判否）——入库 |
| `_cache/kronos_stress/` | 压力测试 manifest（卡106 第二路真相源）——入库 |
| `_cache/hist_cache/` | 361 票日 K parquet——在盘不入库（可重建） |
| `MANIFEST.sha1` | **全部 1314 个迁入文件的 sha1 清单**，校验命令见下 |

## 校验

```bash
cd /d/量化系统/kronos
sha1sum -c MANIFEST.sha1 --quiet   # 无输出 = 全对
```

## 运行环境

`.venv/`（Python 3.11.9 + torch 2.14.1 CPU）在本目录内，独立于菜园主 venv，不入库。
重建：`python -m venv .venv && .venv/Scripts/pip install torch==2.14.1 --index-url https://download.pytorch.org/whl/cpu && .venv/Scripts/pip install -r requirements.txt`

## 已知差异（相对原仓，如实记）

- k0 的数据源原指向已删的拖拉机 `D:\QuantTrader\data\cache`；同口径日 K 现以
  `_cache/hist_cache/`（361 票，截至 2026-10-20）为本地源，全池重跑需先补数据。
- `scripts/k3_vol_forecast.py` 的输出路径（菜园 `data/kronos/` + 红萝卜缓存位；该缓存位对应的 UI 产物 2026-10-25 起改名为 `合纵量化终端-单文件版.html`）为绝对路径，
  从新位置运行行为不变，原文件未改一字。

## UI「预测」面板（卡112③，2026-10-22）

- 入口：终端导航最后一位「预测」页签 → 输入 6 位代码/中文名 → 「预测」按钮 → 60 根预测 K 线。
- 后端：双击 `scripts\start-kronos-predict.bat`（起 k9，127.0.0.1:8766，pythonw 无窗，
  日志 `kronos\_cache\k8_server.log`，PID 文件 `k9_server.pid`）。服务没起时面板显示降级提示，不白屏。
- 实测（2026-10-22）：单票推理 ~40-45s（CPU）；探活/缓存票秒回；1280/375 双档截图无破版。
- 四纪律：慢查询按钮式不轮询 / 服务未启降级 / 纯展示不进荐股止损风控口径 / seed=42 可复现。
