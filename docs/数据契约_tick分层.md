# 数据分层与写入口径（tick / 日频 / 决策）

> 任务卡 100 · 活4 产出 · 2026-10-20 · 状态：**生效，改动须另立卡**
> 适用：`D:\量化系统`（主家）。研究线 / 终端接入时同口径。

## 一、分层（写死）

| 层 | 内容 | 落点 | 是否入 `quant_data.db` |
|---|---|---|---|
| **L0 实时** | tick、逐笔、分时（1min/5min）、盘口买卖一量、盘中快照轮询 | **内存**（页面 5s 刷新）或**时序文件**（`data/ticks/<YYYYMMDD>/*.ndjson`、`data/bars_1m/<code>.parquet`） | **否** |
| **L1 日频** | 日 K（`signal_quote`，一票一日一根）、数据快照（`data_snapshot`/`snapshot_manifest`） | SQLite | 是 |
| **L2 决策** | 信号（`signal_*`）、组合（`portfolio_*`）、风控（`risk_event`）、模拟（`simulation_*`）、审计（`audit_event`）、监控（`monitor_*`/`reconciliation*`）、参数（`param_*`）、时序守卫（`timing_guard_log`） | SQLite | 是 |

一句话：**盘中不落库，收盘落一根；决策只认日频。**

## 二、为什么这样切

1. **体积**：全市场 5000 只 × 240 分钟 × 每年 ≈ 12 亿行/年，SQLite 单表撑不住，备份/回放全废。
2. **幂等**：tick 天然重复、乱序、补洞，写进库就要处理去重与乱序合并；日 K 是收盘定版，天然幂等（同日重跑覆盖）。
3. **as-of 契约**：决策只允许引用 ≤T 日数据（`core/timing_guard.py` 的 `CONTRACT`）。库里只放日频，等于把"用分钟数据偷看未来"这条路从存储层封掉。

## 三、现有写入路径排查（2026-10-20 实查）

写入点全量扫描（正则 `INSERT\s+(OR \w+ )?INTO <表名>`，扫 `*.py`，排除 `.venv` / `_cache` / `_publish`）：
命中 **29 个表名**，与库中 29 张表互差各 1 —— 多 `order_status`（独立守卫层，未接入故库里还没建）、
少 `signal_meta`（只在 `init_schema` 建表，无任何 INSERT 写入点）。
**没有一张是 tick / 分钟 / 盘口表。**

| 表 | 写入点 | 频率 | 判定 |
|---|---|---|---|
| `signal_quote` | `signals/signal_store.py:209` | `ON CONFLICT (trade_date, code) DO UPDATE`，**一票一日一根，同日重跑覆盖** | ✅ 合规（L1） |
| `data_snapshot` / `snapshot_manifest` | `data/daily_snapshot.py` | 一次抓取 = 一版（`snapshot_id=YYYYMMDD-HHMMSS`），清单逐条 sha256 | ✅ 合规（L1，版本化） |
| `trade_calendar` | `data/trade_calendar.py` | UPSERT，主键 `(exchange, cal_date)` | ✅ 合规（元数据） |
| `signal_run` / `signal_row` / `signal_factor_value` | `signals/signal_store.py` | 一次信号 = 一版 | ✅ 合规（L2） |
| `portfolio_run` / `portfolio_order` / `portfolio_holding` | `portfolio/*.py` | 一次组合决策 = 一版 | ✅ 合规（L2） |
| `simulation_run` / `simulation_daily` / `simulation_trade` / `simulation_position` | `simulation/simulation_store.py` | 一次模拟 = 一版（Q19 后整只覆盖 + 子表先清后写） | ✅ 合规（L2） |
| `audit_event` | `audit/store.py` | append-only | ✅ 合规（L2） |
| `monitor_heartbeat` / `reconciliation` / `reconciliation_diff` | `monitor/monitor_core.py` | 主键 UPSERT（当日状态） | ✅ 合规（L2） |
| `param_baseline` | `core/param_guard.py` | 白名单 12 项，唯一入口 `apply_upgrade` | ✅ 合规（L2） |
| `timing_guard_log` | `core/timing_guard.py` | 守卫唯一写入口 `log_check` | ✅ 合规（L2） |
| `signal_backtest_run/_daily/_pick`、`param_grid_run`、`risk_event`、`artifact_snapshot_link` | 各自 store | 一次运行 = 一版 | ✅ 合规（L2） |

**结论：现状零违规**（库中 29 张表无一为 tick/分钟/盘口表）。

前端实时数据（`dashboard_app.js` 的 `fetchQuotes` → `qt.gtimg.cn`，5 秒轮询）只在页面内存里渲染，
**不落库**；云端快照 `market_snapshots` 是"**一天一条**"（`cloud_app.js` 先 `delete().eq("snap_date", day)` 再
`insert`，payload 存当日关注池收盘行），属 L1 日频，合规。

## 四、守则（违反即违规）

1. **禁止**新建名字含 `tick` / `minute` / `bar_1m` / `盘口` 的 SQLite 表。
2. 分时/tick 需要留存时，写 `data/ticks/<YYYYMMDD>/*.ndjson` 或 `data/bars_1m/<code>.parquet`，
   **不进** `quant_data.db`；文件名必须带日期粒度，便于按日清理。
3. 入库的唯一时间粒度 = **交易日**；`signal_quote` 一票一日一根，重复跑覆盖，不追加。
4. 决策入口（信号/组合/模拟）只读日频；需要分钟级形态研究时，先用离线脚本把分钟数据
   **聚合/抽样成日频特征**再入库（特征表属 L2，须带 `data_version_tag`）。

## 五、建议的机器守卫（P2 落实，本卡不写代码）

在 `src/quant/data/verify_data_layer.py` 增一条断言：

```
SELECT name FROM sqlite_master WHERE type='table'
  AND (lower(name) LIKE '%tick%' OR lower(name) LIKE '%minute%' OR lower(name) LIKE '%bar_1m%')
```
命中即 FAIL，提示「违反 tick 分层契约（docs/数据契约_tick分层.md）」。

【引擎】
