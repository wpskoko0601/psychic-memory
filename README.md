\---  
title: 量化系统 · 项目说明（README）  
summary: "一套独立的个人量化交易系统的项目说明：讲清它是什么、目录怎么分、怎么安装与运行、现在做到哪一步。本阶段范围为研究系统加纸上前向模拟，已决定不接入券商，执行层只保留空位与接口位置说明。五层+审计账本+纸上模拟均已实现并日更；最新状态见「当前状态（2026-11-23 体检同步）」一节。"  
\---

# 量化系统

> **⚠️ 接手先读：[`docs\系统现状说明_20261216.md`](docs/系统现状说明_20261216.md)。**
> 这是 2026-12-16 核对后的唯一现状入口（线上状态、成绩、门槛、自愈、已知问题、清理记录）。
> 全部文档导航见 [`docs\README.md`](docs/README.md)；本 README 是项目说明，不充当现状快照，冲突时以现状说明为准。

> 这是「独立的一套」量化系统，自成目录、自成数据库，不和别的东西混放。  
> 本项目的根目录就是 `D:\量化系统`。

## 命名（2026-10-22 命名令升级）

**系统只有一个名字：合纵量化。** 旧房间昵称已全部退役，文档、注释、界面文案、报告一律不再出现。

- 对外展示、文档抬头、交付签名、页面标题与页脚：**一律写「合纵量化」**。
- 内部按职能说话时可用「引擎」「终端」「研究线」这类通用职能词，但它们不是别名，不进对外文案。
- **机器标识零改动**：目录名（`D:\量化系统`）、计划任务名（`QuantSystemDaily`）、接口路径（`/api/caiyuan`）、
  产物文件名（`dist/红萝卜-单文件版.html`）一律沿用原字面量 —— 改名只发生在文案层，不碰逻辑、接口、路径。

**开发阵地（任务卡109 起）**：终端仓 `D:\智选股` 已**只读封存**（tag `archive/104-20261022` = HEAD，无尾差 commit）；后续前端改动一律在本仓 `ui/` 提交，旧仓不再接收新 commit。封存与尾差核对依据见 `ui/OPEN-ITEMS.md`。

## 一句话定位

把「选股的想法」变成「可重复、可核对的一串动作」的个人量化工作台。  
大方向是「研究系统 → 纸上模拟 → 小资金实盘」三步，**本阶段只做前两步**。

## 本阶段的范围（划清楚，后面每一步才知道往哪使劲）

**目标：研究系统做扎实 + 在纸上把前向模拟跑起来。**

**已决定：现阶段不接入券商。** 所以执行层（第④层）在本阶段只保留空位和接口位置说明，  
**不做实现**，也不安排任何与下单有关的动作。将来要不要接、怎么接，等研究线和纸上模拟都稳住了，  
再另起一个阶段讨论。

- 本阶段要做：数据层 → 信号层 → 组合与风控 → 监控与对账 → 纸上前向模拟。
- 本阶段不做：不接入券商、不写执行层的任何实现、不碰真钱、不重写已交付的数据层。
- 这一阶段的所有「成交」都只是纸上的记录，不存在真实报单。

---

## 目录结构

```
D:\量化系统\
├─ qs.py                     命令行入口（status / verify / help）
├─ check_layout.py           骨架验收脚本：逐项 PASS/FAIL，缺什么直接告诉你
├─ config.example.yaml       配置模板（复制成 config.yaml 后再改）
├─ requirements.txt          依赖清单（两项都可选，不装也能跑）
├─ .gitignore                哪些文件不要提交
├─ run_skeleton_check.bat    双击就能做一次骨架验收（不用懂命令行）
├─ README.md                 本文件
│
├─ src\quant\                全部代码（src 布局：代码与数据分开）
│   ├─ __init__.py
│   ├─ core\                 各层都要用的公共能力
│   │   ├─ config.py             读配置（没装 PyYAML 也能读）
│   │   └─ logging_setup.py      日志初始化（屏幕 + logs\quant.log）
│   ├─ cli\                  命令行
│   │   ├─ registry.py           ★ 子命令集中登记处（全项目唯一一处）
│   │   └─ commands.py           status / verify / help 的实现
│   ├─ data\                 ① 数据层
│   ├─ signals\              ② 信号层
│   ├─ portfolio\            ③ 组合与风控
│   ├─ execution\            ④ 执行层（本阶段只留空位）
│   │   ├─ __init__.py
│   │   └─ interface_location.md 输入输出字段先定死，保证以后接得上
│   └─ monitor\              ⑤ 监控与对账
│
├─ data\                     数据文件（数据库 quant_data.db 就放这里）
├─ engine-data\              ★ 运行时真源（卡110 迁入）：回测引擎 / 因子本尊 / 红线规则
│                            （逐字节迁入，MANIFEST.sha1 可校验；_archive\ 的 zip 不参与运行）
├─ scripts\                  研究与运维脚本（日更编排 orchestrator.py、每日选股 daily_selection.py、
│                            共享特征口径 feature_pipeline.py、模型清单 model_manifest.py 等）
├─ ui\                       终端前端（版本真源 ui/VERSION，变更记录 ui/CHANGELOG.md，待办 ui/OPEN-ITEMS.md）
├─ logs\                     日志文件（quant.log 自动轮转；按日日志由 retention.py 清理）
└─ docs\                     给人看的文档（导航见 docs\README.md）
    ├─ 系统现状说明_20261216.md  ★ 唯一现状入口（接手先读）
    ├─ README.md              文档总索引（现行/生成物/历史归档）
    └─ 历史归档\              已过时的旧蓝图、交付报告、研究记录，仅追溯用
```

`engine-data\` 是唯一"外来代码"的家：`py\quant_trader\` 是 canonical 回测的引擎本体 +
9 因子比对的本尊，`redline\scan_public_redline.py` 是出仓产物的红线规则集。
它的来历与边界写在 `engine-data\README.md`，改它之前先读那一页。

### 为什么这么分（一句话一件事）

| 目录                | 一句话解释                                        |
| ----------------- | -------------------------------------------- |
| `src\quant\`      | **代码**的家。代码不放根目录，避免一天天堆成一大坨认不出来。             |
| `data\`           | **数据**的家。数据库、交易日历、行情文件都在这里，方便整体备份。           |
| `logs\`           | **日志**的家。系统和人的行车记录仪，出问题翻这里。                  |
| `docs\`           | **文档**的家。现状说明、口径契约、研究结论；旧文档在 `历史归档\`。 |
| `src\quant\core\` | 谁都要用的东西（读配置、写日志），只放公共能力，不放策略。                |
| `src\quant\cli\`  | 命令行入口。**新增子命令只改 `registry.py` 一处**，杜绝「注册丢失」。 |
| 五个层目录             | 一一对应方案里的数据层 / 信号层 / 组合与风控 / 执行层 / 监控与对账。     |

---

## 安装与运行

### 1. 环境

- Windows 10，时区 `Asia/Shanghai`。
- Python：`C:\Program Files\Python314\python.exe`（Python 3.14）。
- 骨架本身**只用 Python 自带库**，不装任何东西也能跑。

想装可选依赖（更省事地拿数据、更稳地读配置）：

```bat
"C:\Program Files\Python314\python.exe" -m pip install -r requirements.txt
```

`requirements.txt` 里两项都是可选的：

- **akshare**：免费拿 A 股交易日历/行情，是数据层首选数据源。不装就退到「本地 CSV → 本地 JSON → 离线兜底」，离线兜底只覆盖 2024–2026 年。
- **PyYAML**：读 `config.yaml`。不装也行，`qs.py` 内置了简易解析器。

### 2. 配置

1. 把 `config.example.yaml` 复制一份，改名成 `config.yaml`（放同一个目录）。
2. 按里面的中文注释填。每一项都写了「填什么、为什么」。**不确定的就别改**，默认值是对的。
3. `config.yaml` 是你的私人配置，不会被提交，也不用给别人。

> 缩进必须用两个空格，别用 Tab。填对没有，跑一次 `python qs.py verify` 就知道。  
> `运行.模式` 本阶段固定是 `paper`（纸上模拟），不要改。

### 3. 运行

```bat
:: 看系统现在什么情况
"C:\Program Files\Python314\python.exe" qs.py status

:: 做一次骨架验收（逐项 PASS/FAIL）
"C:\Program Files\Python314\python.exe" qs.py verify

:: 看有哪些子命令
"C:\Program Files\Python314\python.exe" qs.py help
```

不想碰命令行：**双击 `run_skeleton_check.bat`**，效果是跑一遍骨架验收 `check_layout.py`（与 `qs.py verify` 的分层自检不同），结果会留在屏幕上。

退出码：`0` 全部通过；`1` 有失败项；`2` 用法不对或该层还没实现；`3` 程序内部出错。

---

## 六层结构（当前状态见 `docs/系统现状说明_20261216.md`，六层定义见 `docs/历史归档/系统蓝图.html`）

> **文档状态**：2026-10-18 同步至代码实际状态。此前本 README 停留在 2026-10-01 的 v0.1.0 骨架描述，
> 与"五大层均已实现"的代码现实脱节。本次修订把各层状态如实反映出来。
> **2026-11-23 再次同步**：目录结构补 `scripts/`、`ui/`，修正执行层接口文档文件名，
> 并新增「当前状态（2026-11-23 体检同步）」一节记录当日体检与修复。

| 层       | 大白话职责                               | 现在什么状态                                                                  |
| ------- | ----------------------------------- | ----------------------------------------------------------------------- |
| ① 数据层   | 把交易日历、股票名单、行情收进来并存成「有版本号的一版」        | ✅ 已完成：`trade_calendar.py` + `daily_snapshot.py` + 17 条自检全过（行数不在文档里写死，会漂）。快照带版本号、as-of 契约、只增不改。**降级说明**：`akshare` 未安装，交易日历走内置节假日规则兜底；**实际覆盖范围查 `trade_calendar` 表**（`select min(cal_date),max(cal_date) … where exchange='SSE'`），别在文档里写死年份 —— 旧文案写「2023–2026」已漂。次年休市安排由数据源公布后自动补齐，**不猜节假日、不手补**（见 `scripts/ensure_calendar.py`）<br>⚠️ **2026-11-16 修正**：上一条「17 条自检全过」是 2026-10-18 的快照口径，**已漂**。实际自检报告在 `src/quant/data/verify_report.txt`，2026-11-12 那份是 **2 PASS / 15 FAIL** —— 15 条 FAIL 全部源于同一个根因：**日历表只覆盖到 2026-12-31，而检查线已推到 2027-01-11**（数据源未公布次年休市安排，系统拒绝猜）。严格版查询仍会抛 `CalendarMissingError` 把缺行抓出来告警，这是对的；但快照链路已改为**降级出版本**（见下），所以「可回查可复现」的主线不再因等待态中断。**自检红 ≠ 数据层塌了，是日历续期没跟上。** |
| ② 信号层   | 把选股/择时的想法变成每天固定、可重复的候选名单            | ✅ 已完成：4 因子（动量/均线位置/量能比/年化波动率）加权综合分 + 可成交标记 + 入选理由 + 回测（`signal-backtest`）。12 条自检全过。参数受 `param_guard` 管控。**决策池口径（2026-11-05 更正）**：不是沪深300，而是 `pool_registry` 的 authority（= daily ∩ research）。**只数与残池占比一律读注册表 / 新鲜度报告，本文不写死** —— 旧文案写死过「278 只 / research 4,716 只」，两个都已漂。残池**是待修问题**（全量日更行情未接入决策链路，第 1 项未做；影子轨只记录不决策）。候选池 ≠ 主动筛选结果，绝大部分缺口来自取数未覆盖，不是选股条件严 |
| ③ 组合与风控 | 决定买哪些、买多少、什么情况必须卖                   | ✅ 已完成：目标持仓 + 下单清单 + 风控触发 + 回撤减仓演练（`cut` 子命令）+ 订单状态机。8 条自检全过 |
| ④ 执行层   | 将来若要把清单变成真实成交，事情放这里                 | **本阶段不做实现**：只留空位、子命令登记位和 `src\quant\execution\interface_location.md`                |
| ⑤ 监控与对账 | 每天核对系统内部三者是否一致：模拟成交 / 信号名单 / 数据快照版本 | ✅ 已完成：每日对账表 + 差异清单 + 心跳。11 条自检全过。"去狼来了"降级规则已上线 |
| ⑥ 审计账本 | append-only 事件流，独立重放重建账户，六项账实一致校验 | ✅ 已完成：`audit_store.py` 记录 + `audit_replay.py` 重放 + `verify_audit.py` 六项校验（含订单状态机、时序 as-of、指标独立复算）。740 行自检 |

> **纸上模拟**（不是独立一层，挂在监控层下）：✅ 已完成——`simulation_core.py` 880 行 + 滑点建模 + 独立指标复核（`metrics_check.py` 拿另一份实现重算九项）。15 条自检全过。`qs.py simulation` 重放下单清单为纸面账户（成交/持仓/净值曲线），**只记录、不下单、不碰钱**。

**数据快照的降级策略（2026-11-16）**：日历续期没跟上时（数据源未公布次年休市安排），`daily_snapshot` **不抛异常、不中断主链**，而是用 `trade_calendar.trade_date_info_safe` 降级出一份版本——
- 版本号**仍是当日**（口径不改，`20261116-153000` 照样生成）；
- 内容如实标注「日历表缺 2027-01-11 这一行，降级到表内最近交易日 2026-12-31」，写进 `data_snapshot.note`；
- 严格版 `trade_date_info` / `is_trade_date` **一个字没动**，自检继续靠它抓缺行、继续告警。

红线没破：没有「自然日 +1」、没有拿工作日规则猜假日、没有手补，降级取到的每一行都来自表内真实记录。**自检红是日历续期没跟上，不是数据层塌了。**

---

## 当前完成度（2026-10-25 同步至代码现实，不夸大）

- ✅ **五层 + 审计账本 + 纸上模拟均已实现**（`src/` 3.8 万行；2026-10-25 口径 174 个 .py，
  **2026-11-23 实测 141 个 .py / 11 个子包**——含 research/simulation/audit，部分旧模块已退役），
  每层都带自检且通过：
  数据 17 条、信号、组合、监控、模拟、审计各自全过；主库 `data/quant_data.db` 已落真实数据
  （simulation_daily 22 笔 / trade 27 笔 / position 27 笔 / run 3 个）。
- ✅ **审计账本**（第六层，README 之前漏写的）：append-only 事件流 + 独立重放重建账户 + 六项账实一致校验，
  另配 as-of 时序契约（`timing-guard`，决策只能用 ≤T 日数据）、参数管控（`param_guard`，11 个关键参数
  改值必须走唯一入口并留审计）、指标独立复算（`metrics_check`，另一份实现重算九项）。
- ✅ **纸上模拟已改为「持有到期轮动」**（2026-10-27）：组合层按 `信号.回测持有交易日`
  生成到期卖单，模拟层**先卖后买**、卖出回款可当天用于买入；仓位按“总资产 × 总仓位上限 /
  目标持仓数”分配。此前组合层只生成买单（`sell_orders=[]`）、从不卖出，账户会一直买到
  现金耗尽——2026-10-26 已出现 8 个候选“预算 2460.90 元连一手都买不起”的死锁。
  旧口径下“净值小幅回跌 ~3.6%”不再作为策略结论；新口径从 2026-10-27 起重新积累。
- ✅ **2026-10-27 第二批口径修复（剩余 P0）**：
  · **因子窗口接入 `adj_factor`**：实盘信号与回测的动量/均线/波动率在复权价上算，
    成交价/盯市价/可成交判定仍用不复权真实价；短样本、池化、canonical 三条回测取数都走复权
    （`signal-0.2.0` / `backtest-0.4.0` / `canonical-backtest-0.2.0`，新增 S17）；
  · **每日信号版本锁**：`signal_run.is_decision` 标当日第一份“真实行情 + 非补跑”的 run，
    `latest_run` 只认它，降级缓存/次日补跑不再覆盖当日决策（新增 S18）；
  · **同日多份组合计划**：同指纹复用、异指纹默认拒绝，确认要重算用 `portfolio --force`（新增 P11）。
- ✅ **生产信号准确度日报（A/B/C/D 四版并行，2026-10-27）**：日更后自动算各版 top10/全池
  未来 5/10 日超额、Rank IC、Q1~Q5 分组，落 `signal_accuracy` 表 + `data/signal_accuracy.json`。
  四版共用同一池、同一行情、同一 T+1 成本，**只记录、不碰生产名单与资金**：
  A 当前生产 / B 低波动（rank(-波动) 0.8 + 量能 0.2）/ C 趋势（动量/均线翻正）/
  D 波动残差（动量、均线对波动回归后的残差）。
  当前 5 日样本 8 天：**B 低波动 top10 超额 +2.12%、IC +0.294（t=+2.92）、命中 72%、
  Q1→Q5 单调（-2.66% → +2.00%）**；A 当前 -0.58%、IC -0.051；C 趋势 -1.32%、IC +0.180；
  D 残差 -4.05%、IC +0.108。10 日 3 天：B +3.57%、IC +0.474；A +3.12%、IC +0.118；
  C -2.86%；D -7.47%。**样本太短，只作方向探针；生产仍用 A，等 60 天后看 B 是否稳定。**
- ⚠️ **仍未做（P1 口径）**：回测池仍是当前池（PIT 时间轴已落盘但未接回测）、费率四套口径、
  “回撤”实际是浮亏、监控未核对模拟成交 vs 组合计划；这些修完前回测数字仍只能作相对排序。
- ✅ **选股能力四步管线已落地并冻结（研究线）**：数据去偏差（PIT 历史成分 / 市值 / 行业 / 除权调整因子 `adj_factor` 全量回填 377 只）+ 因子按 Rank IC 中性化筛选 + 3 个低相关因子稳健合成 + 冻结后前向验证。当前结论（2026-10-25 甲方定稿）：**状态依赖型选股，观察中**——熊/震荡市正 alpha、牛市负 alpha；正 alpha 幅度（+13.48pp）疑似被单一熊市放大，t=+2.38 才是能带走的数。详见 `docs/历史归档/接手说明.md` 九、`docs/regime_switch_prereg.md`。
- ✅ **前向观察 = 纸面/影子，不驱动真实决策**：冻结模型 `regime_flip` 恒关。「熊/震荡市开关」启用前须达**预注册写死**门槛（≥2 熊/震荡 + ≥2 牛共 ≥4 独立段、每段 ≥120 干净前向交易日、|t|≥2.0、幅度 ≥5pp、方向零例外），见 `src/quant/signals/regime_switch_gate.py` 与 `docs/regime_switch_prereg.md`；当前未达、恒关。干净前向段自 2026-10-26 起，满 120 交易日（约 2027-04）做唯一终审。
- ✅ **执行层空位**：目录、子命令登记位（`help` 里显示为「预留」）、接口位置说明已就位；本阶段不接券商、不碰真钱。
- ✅ **数据源（akshare 已就位、入口已切）**：`akshare` 已装进项目内 `.venv`（`tool_trade_date_hist_sina`
  实测 0.2s 拉到 1990–2026 共 8797 个交易日的权威日历，网络/接口都通）。三个入口（`auto_daily.bat` /
  `打开量化看板.bat` / `run_skeleton_check.bat`）已改为**优先用 `.venv`，不存在则回退系统 Python 3.14**。
  骨架自检（`check_layout.py`）走 venv 为 52 PASS / 0 FAIL。
- ℹ️ **T+1 成交与沿用前价**：成交用 **T+1 开盘价**；开盘涨停/跌停/停牌或缺价 → **拒单留痕**
  （`ORDER_REJECT` + 状态机 REJECTED），不再抛 `SimulationError` 中断整个重放。
  「沿用前价」只用于**盯市估值**、逐日注明，监控层另会标记“当天取不到真实行情”。
  真正的缺口仍是**部分票当日缺新报价**（会让净值曲线用到旧价），靠数据源更稳来根治。
- ⚠️ **滑点未标定（工具已判定"当前不可标定"）**：执行成本参数 `calibrated:false, bps:0`。`slippage-audit`
  核查结论：现成交逐笔 = T+1 开盘、残差恒 0（`no_observation`），标定需真实"委托价 vs 成交价"观测
  （约 97–385 笔）。机制已就位、样本够了改一个参数即可；且 `0.0016` 往返费率已含粗估滑点，非零成本。
- ⚠️ **历史回测样本短，且仍有已知偏差**：2026-10-27 已补 T+1 开盘可买判定、卖出滑点、
  到期跌停/停牌顺延、组合净值曲线扣费、因子窗口复权；但**标的池仍是当前池（幸存者偏差，
  PIT 时间轴已落盘但未接回测）**、费率四套口径/回撤定义等 P1 仍未统一。在这些修完之前，
  回测的胜率/年化/夏普仍不能作为策略证据。
- **文档同步**：旧《接手说明》已过期并移入 `docs/历史归档/`；现状一律以 `docs/系统现状说明_20261216.md` 为准。

## 当前状态（2026-11-23 体检同步）

2026-11-23 全面体检后的状态与修复记录：

**已修复**
- `scripts/inference.py` 半成品推理链改写为 `daily_selection.py` 薄封装，随机数占位路径已删除
- `scripts/feature_pipeline.py` 新增：训练/推理技术指标与中性化收敛为唯一口径
  （消除 turnover 公式漂移与 4 处 epsilon 漂移；canonical = 训练侧公式）
- `scripts/model_manifest.py` 新增：模型清单绑定（sha256 + 55 特征列校验），
  清单不一致拒绝选股；缺失清单特征从静默忽略改为拒绝预测（可显式降级）
- `scripts/fetch_fundamental.py` PIT 重写：回填不再把当前快照倒灌历史
  （估值按数据日期 as-of、财务按法定披露截止日）；修复 PRAGMA 列名 bug
- `scripts/feature_select_tune.py` 折内筛选重写：标签列动态排除（防
  --target excess_ret_10d 时目标列混入特征）、验证折不再泄漏进筛选、
  中位数只在训练段拟合，新增留出段样本外评估
- `scripts/load_data.py` 行业分类改为 PIT as-of 对齐（不再把区间末分类倒灌历史）
- 根目录一次性排障脚本与残废双入口归档至 `_待确认/20261123-体检清理/`
- `data/backup/` 两份 `.invalid` 旧 schema 备份（2.29G）已清理
- `src/quant/data/retention.py` v0.3.0：补按日运行日志清理规则
  （shadow 缓存经核实由 shadow_pool.prune_shadow_cache 自带清理，不重复管）
- `.gitignore` 修复（此前尾部 UTF-16 编码损坏致两条规则失效）并补可重建产物规则

**已知数据问题（待处理）**
- ⚠️ `stock_industry` 表内容为板块名而非申万行业（create_industry_mcap 曾整表写入），
  行业中性化实际只在 4 个板块组内做，效果有限——需接入真实申万行业数据后重训
- ⚠️ `daily_fundamental` 表 99% 历史行（24,653/24,930）为 11-19 旧快照回填污染，
  基于它训练的数据同样带前视偏差——需清理后用修复版 `--backfill` 重灌并重训

**日更链（2026-11-23 核实）**
- 唯一日更入口：`auto_daily.bat` → `scripts/orchestrator.py`，23 步：
  ensure_calendar → names → signals → prod_health → full_pool → shadow_pool → shadow_gate
  → rankic_fwd → shadow → portfolio → monitor → simulation → export_online → fresh → forward
  → verify → build_gate → pool → snapshot → refresh_dv → accuracy → backup → retention
  （带状态落盘与幂等重试；软步骤失败不阻断主链）

## 全自动运行（2026-11-23 起生效，零人工）

日更、看板、模型迭代全部由常驻守护自动完成，**唯一前提是机器有电**（已在电源设置中禁用睡眠）：

| 环节 | 机制 | 人工操作 |
|------|------|----------|
| 数据+信号+组合+模拟+备份 | `system_guard.py` 常驻（每 5 分钟 tick），每日 17:00~23:59 窗口自动跑主链，幂等、失败通知 | 无 |
| 登录前拉起守护 | HKCU `...\CurrentVersion\Run\HezongSystemGuard`（`install-logon-guard.py` 安装） | 无 |
| 登录后拉起守护+看板 | 启动文件夹 vbs（`install-autostart.py` 安装，UTF-16LE） | 无 |
| 看板 8090 | `board_guard.py` 常驻 + 与 system_guard 互保（谁死了对方拉起） | 无 |
| 模型自动迭代 | 每周六 09:00 起 `auto_iterate.py --once`（冠军/挑战者制：留出段 IC 领先 ≥0.02 才晋升，否则保留冠军并归档挑战者；评估失败保守恢复） | 无 |
| 计划任务 QuantSystemDaily | 已被 system_guard 接管（触发器仍为每周三 17:00 且 Disabled——留作手动兜底，勿依赖） | 无 |

- **双击 bat 全部成为历史**：`run_skeleton_check.bat`（骨架验收）已被 orchestrator 的 verify/build_gate 步骤覆盖；`一键恢复计划任务.bat`/`enable-daily-task.bat` 不再需要
- **环境**：`.venv312`（Python 3.12）。原 `.venv` 的基础解释器 Python314 已丢失（venv 起不来），2026-11-23 重建；所有入口（auto_daily/system_guard/orchestrator/guard_link/install-*）查找顺序均为 `.venv312 → .venv → 兜底`
- **迭代台账**：`data/iterate_runs/<时间戳>/report.md`（每轮决策与成绩）；冠军基线在 `src/models/models_manifest.json` 的 `champion.holdout_ic`
- 手动干预通道（可选）：`python scripts/system_guard.py --status` 看守护；`python scripts/auto_iterate.py --plan` 看迭代基线；`python scripts/daily_selection.py --date X --dry-run` 干跑选股

## 各层常用命令（`qs.py` 子命令，共 15 条可跑 + 2 条预留）

| 层 | 命令 | 说明 |
|---|---|---|
| 骨架 | `status` / `verify` / `help` | 状态总览 / 骨架验收 / 子命令清单 |
| 数据 | `data`（预留） | 交易日历维护 + 每日快照生成（当前经 `auto_daily.bat` 跑） |
| 信号 | `signals` / `signal-backtest` | 当日候选名单+理由（决策版本锁定）/ 历史回测（T+1 可买、卖出顺延、组合扣费、因子复权） |
| 组合 | `portfolio` / `portfolio-selfcheck` | 目标持仓+下单清单+风控（`plan/show/list/cut`；同日异指纹加 `--force`）/ 自检 |
| 准确度 | `scripts\accuracy_report.py`（`--selfcheck`） | A/B/C/D 四版生产信号前向准确度：top10/全池超额、Rank IC、Q1~Q5 分组；日更后自动跑 |
| 模拟 | `simulation` / `simulation-selfcheck` | 纸面账户重放（持有到期轮动、先卖后买；`run/status/trades/daily/positions`）/ 自检 |
| 监控 | `monitor` / `monitor-selfcheck` | 每日对账表+差异清单+心跳 / 自检 |
| 审计 | `audit` / `audit-selfcheck` / `order-state-selfcheck` / `timing-selfcheck` / `timing-sweep` / `metrics-selfcheck` | 六项账实校验+重放 / 各哨兵自检 |
| 参数 | `params` / `param-selfcheck` / `grid-selfcheck` / `slippage-audit` | 参数管控（改值走 `apply`）/ 网格 / 滑点可得性核查 |
| 执行 | `execution`（预留） | 本阶段不实现 |

> 一键自检：`python qs.py <层>-selfcheck`；每日自动流水线：`auto_daily.bat` → `scripts/orchestrator.py`（日历续期 → 行情探活 → 数据快照 → signals → portfolio → monitor → simulation → 影子池/准确度 → 备份与 retention 清理；带状态落盘与幂等重试）。

---

## 几条红线（别破坏，破坏了会很难查）

1. **交易日一律查表，禁止用「自然日 +1」推算**。国庆、春节这种长假，用自然日推算必错。
2. **`trade_calendar.py` 与 `daily_snapshot.py` 必须放在同一个目录**里，不能分开放。
3. **新增子命令只改 `src\quant\cli\registry.py`**。别在 `qs.py` 里另写一套子命令，那样迟早两边不一致。
4. **不要往项目根目录以外写任何东西**，这套系统自成一体。
5. **本阶段不接入券商，执行层保持空位**：`src\quant\execution\` 下不要放实现文件，配置里的 `运行.模式` 保持 `paper`。
6. **交易日历每天自动续期，但数据源没有次年安排时只能人工补**：`trade_calendar` 缺行会让 orchestrator 停跑；`scripts\ensure_calendar.py` 只负责“检查 + 同步 + 告警”，不拿工作日规则猜假日。

---

## 出问题看哪里

| 现象                          | 怎么办                                                           |
| --------------------------- | ------------------------------------------------------------- |
| `python` 提示不是内部命令           | 用完整路径 `"C:\Program Files\Python314\python.exe"`，或双击 `.bat` 文件 |
| 中文显示成乱码                     | 用 Windows Terminal 或 PowerShell，别用老式 cmd；或直接双击 `.bat`         |
| `qs.py verify` 报一堆 `[FAIL]` | 每条 `[FAIL]` 下面都有「修复」二字，照着做；数据层验收细则见 `docs\历史归档\接手说明.md` |
| 说「子命令已登记但未实现」               | 这是预留位，本次交付不包含该层逻辑                                             |
| 想知道下一步做什么                   | 打开 `docs\系统现状说明_20261216.md` 的「已知问题/待办」与 `docs\历史归档\系统蓝图.html` |

---

*本 README 起于骨架 v0.1.0（2026-10-01），2026-12-16 文档整理时更新了文档导航；实时状态以 `docs/系统现状说明_20261216.md` 与服务器现场为准。*
