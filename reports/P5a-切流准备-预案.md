# P5a·切流准备｜数据适配层·amount 降级标注 + 切流预案

> 旧名：卡B｜P5b（本仓自拟号，已按台账归一为 P5a 续做段）

> **卡号归一（2026-10-21 补记）**：本卡 ≠ 台账在飞的 P5a 新卡，而是 **P5a（= 卡104，commit `15b5a7f`）的续做段**。
> 台账在飞 = P5a 一张；P5b **从未单独开卡**。详见文末「八、卡号归一说明」。

执行方：红萝卜对话框（仓库 `D:\智选股`）
目的：为菜园数据源（`ss_data_source='caiyuan'`）正式切流做准备。**本卡不实际切流**，
`ss_data_source` 默认仍 `'legacy'`，线上展示零变化。

---

## 一、开关机制（现状）

- 开关键：`ss_data_source`（localStorage，UI 偏好层，不进引擎真源）。
- 取值：`'legacy'`（默认，全部消费点走现有 `api.ts`）｜ `'caiyuan'`（构造验证 / 切流用）。
- 读取：`currentDataSource()`；任何读取失败或无值 ⇒ 回落 `'legacy'`（红线：适配层异常绝不改变线上行为）。
- 数据通路：浏览器 → 同源 `/api/caiyuan/*`（`server/proxy.mjs` 用 `node:sqlite` 直读菜园 db `D:\量化系统\data\quant_data.db`）。

---

## 二、amount 降级口径（已标注，见 `src/data/caiyuan.ts`）

- `CaiyuanKlineBar.amount` **非价格真值**：仅在 **30 / 210** 两个聚合口径精确对齐（偏差 < 50 元），其余逐笔 **1–2%** 偏差。
- 运行时标记：`CAIYUAN_AMOUNT_DEGRADED = true`、`CAIYUAN_AMOUNT_EXACT_BUCKETS = [30, 210]`、`caiyuanAmountExactAt(bucket)`。
- 消费方约束：amount **不用于排序 / 打分 / 精确对账**，仅作量级参考；展示成交额统一菜园口径，不与腾讯混比。

---

## 三、开关切换步骤（灰度切流，逐条可执行）

1. **前置**：起本地服务 `PORT=8090 node server/proxy.mjs`，确认 `/api/caiyuan/{regime,pool,daily-k}` 返回 200。
2. **对账复验**：`node scripts/recon-caiyuan.mjs` ⇒ OHLC 212/212、量 212/212、regime 29/29 全等，amount 走次要归因（数字不变）。
3. **构造验证**：`node scripts/probe-caiyuan-datasource.mjs` ⇒ 20/20 通过。
4. **灰度**：浏览器控制台 `localStorage.setItem('ss_data_source','caiyuan')` 后刷新；仅限灰度环境，**不进线上默认**。
5. **观察窗**：盯 24h 的 `/api/caiyuan` 错误率、页面数据完整性、对账漂移（重跑 `recon-caiyuan.mjs` 比对基线）。

---

## 四、回落触发条件（满足任一即自动 / 手动回落 legacy）

- `/api/caiyuan/*` 连续失败：如 30s 内 > 5 次 5xx / 超时。
- 对账漂移：样本内 OHLC diff>0 或 量 diff>100 出现（突破口径差阈值）。
- 菜园 db 不可达 / `node:sqlite` 读失败（proxy 侧）。
- 任一消费点抛错且 adapter 未自动回落。
- **机制保障**：`currentDataSource()` 读不到 `'caiyuan'` 即回落 legacy；adapter 读取失败被 try/catch 兜成 legacy，不抛到线上。

---

## 五、回滚步骤（逐条可执行）

1. `localStorage.setItem('ss_data_source','legacy')` 后刷新 ⇒ 全部消费点回退 legacy，线上零变化。
2. 若灰度期已改默认流：把 `currentDataSource()` 默认回 `'legacy'`（当前已是），rebuild 三处产物（`dist` / `publish` / `deploy-src`）。
3. **回归确认**：重跑 `probe-caiyuan-datasource.mjs` 与 `recon-caiyuan.mjs`，基线（212/212、29/29）恢复。

---

## 六、红线（不可越）

- 适配层只读：不回写菜园 db（E15）；菜园数据不进荐股策略管线 / 打分 / 排序 / 下单（E13）。
- 不切默认流：本卡 `ss_data_source` 默认仍 `legacy`；发布按钮在甲方手里，本卡不发布。
- amount 不静默当真值：见第二节标注。

---

## 七、卡B 验收记录（本卡交付）

- **amount 降级口径标注**：`src/data/caiyuan.ts` 的 `CaiyuanKlineBar.amount` 加注释 + 运行时标记
  `CAIYUAN_AMOUNT_DEGRADED=true` / `CAIYUAN_AMOUNT_EXACT_BUCKETS=[30,210]` / `caiyuanAmountExactAt()`；
  消费方可见「精确对齐 30/210，其余 1–2% 偏差」，不得静默当真值。
- **切流预案文档**：本文件（开关切换步骤 / 回落触发条件 / 回滚步骤，逐条可执行）；**未实际切流**，`ss_data_source` 默认仍 `legacy`。
- **regime 29/29 全等**：`probe-regime-config.mjs` exit 0（含 `29/29` 全等断言 A3-2）。
- **datasource 20/20**：`probe-caiyuan-datasource.mjs` 合计 20 项、通过 20、失败 0（exit 0）。
  （A4-2 回归扫描中 100/101 因 live-data 环境缺失被探针对隔离标记，非卡104/卡B 回归。）
- **回归·对账表重跑**：`recon-caiyuan.mjs` exit 0 ⇒ 对账点 212、OHLC 一致 212、量一致 212/212、regime 全等 29/29、
  额一致 30/210（amount 口径标注后**数字不变**，与卡104 基线 212/212、29/29 一致）。
- **产物**：三处单文件版 rebuild 嵌入新标记，md5 一致（`5f793163…`）。

---

## 八、卡号归一说明（2026-10-21 10:0x，应验收方质询）

**问**：台账在飞 = P5a 一张，「卡B / P5b」是否即 P5a 交付？「P5b 未派过卡」？

**答（逐条）**：

1. **「卡B / P5b」不是 P5a 的另一次交付，是 P5a 的续做段 —— 同一张卡，两笔 commit。**
   - P5a（= 卡104，commit `15b5a7f`）：建适配层 `src/data/caiyuan.ts` + proxy `/api/caiyuan/*` 只读路由 + 对账 + 探针。**交付时留了一个尾巴**：`amount` 字段的降级口径只写在报告里，没有落到源码层给消费方看。
   - 本卡（commit `50755b7`）：补这个尾巴（amount 注释 + 运行时标记）+ 切流预案文档。**没有新建任何卡**。
2. **「P5b 未派过卡」—— 属实，如实认账。** 咕叽台账从未开过 P5b 号；我方沿用「P5b」是**上游口头工序名**（P5a 之后、真切流之前的那一道），被误当卡号用了。
3. **归一处置**（自本条起生效）：
   - 台账口径：**P5a 一张在飞**，本卡与前置环境修复均计入 **P5a 的交付内容**，不另占台账号。
   - 本仓文档编号改称：`P5a-caiyuan 适配层（含切流准备段）`；`卡B` 字样在历史 commit / 报告正文保留不改（append-only），以此条为映射。
   - 前置环境修复（原「卡A」）见 `reports/P5b-0-环境修复-根因说明.md` §〇 的补登记，同属 **P5b 前置 → 归 P5a 域内**。
4. **红线未破**：`ss_data_source` 默认仍 `legacy`，**未切流**；线上零变化。归一只是账面动作，不动代码。

【红萝卜】

---

<!-- REPORT-MANIFEST:BEGIN -->
## 复现环境（`report-manifest.mjs` 自动附加，**勿手改**）

| 项 | 值 |
|---|---|
| 生成时间 | 2026-10-21 10:06:16 +0800 |
| 代码 commit | `50755b7`（工作区 **有 10 处未提交改动** ⇒ 要精确复现需先提交） |
| Node | v22.22.2 |
| 参数锁 | `src/lib/paramLock.ts` md5 `9f59ce1e0e1c`（TOP_N=5 / band 20~40） |
| 数据 `_cache/oos-trades.json` | 105130 笔 · md5 `1ef36253bdc5` |
| 数据 `_cache/entry-trades.json` | 105357 笔 · md5 `c39d6484fe44` |
| 数据 `_cache/crosscheck-input.json` | 285 个横截面 · md5 `58b2960a21f1` |
| 数据 `_cache/notice-event/events.json` | 112550 行 · md5 `11b1bd8ab324` |
| 数据 `_cache/notice-event/events-confirm.json` | 40521 行 · md5 `bc22ed42e186` |
| 数据 `_cache/org-survey-lag/survey-lag.json` | 1139 个调研事件 · md5 `c24f0d1ea70d` |
| 数据 `_cache/dividend-yield.json` | 4936 股息率TTM(%) · md5 `41e3548dacb2` |
| 数据 `_cache/lockup-event/events.json` | 4886 条（解禁事件） · md5 `f8a82eef34db` |
| 数据 `_cache/accrual-avoid/panel.json` | 21574 条（年度面板行） · md5 `c03c34251823` |
| 数据 `_cache/accrual-avoid/recon.json` | 20 只（对账样本） · md5 `a6307fc98c59` |
| 数据 `localStorage://ss_paper_account` | **非文件**（`localStorage-key`）· 只登记不核验 · 笔（本机模拟仓台账：开仓快照 + 未建仓留档） |
| 数据 `_cache/dividend-avoid/div-hi.json` | 45957 行（实施分配现金分红） · md5 `2e6f525fefb5` |
| 数据 `_cache/dividend-avoid/px-hi.json` | 2212 交易日（日历）× 1168 只 · md5 `93e36a5cc464` |
| 数据 `_cache/dividend-avoid/panel.json` | 10017 条（决策日面板行，探索段） · md5 `1c87980f8c01` |
| 数据 `_cache/dividend-avoid/recon.json` | 20 只（独立源对账样本） · md5 `ddcc469b67dc` |
| 数据 `_cache/dividend-avoid/align-production.json` | 20 只（与在产快照对齐样本） · md5 `277f4f5b895f` |
| 数据 `_cache/dividend-avoid/explore.json` | 3 个检验窗（探索段） · md5 `9337de74c4c9` |
| 数据 `_cache/dividend-avoid/panel-confirm.json` | 3183 条（决策日面板行，确认段） · md5 `70d01d75427d` |
| 数据 `_cache/dividend-avoid/confirm.json` | 3 个检验窗（确认段） · md5 `6cf7e67c0ec0` |
| 数据 `_cache/goodwill/gw-raw.json` | 1168 只（逐票聚合的年报行，四端点路由） · md5 `b56a6b7c3076` |
| 数据 `_cache/goodwill/panel.json` | 9714 条（决策日面板行，探索段） · md5 `f5b43b2cbc03` |
| 数据 `_cache/goodwill/recon.json` | 20 只（独立源对账样本） · md5 `5d63dc0671ce` |
| 数据 `_cache/goodwill/explore.json` | 3 个检验窗（探索段） · md5 `79ddd88cd32b` |
| 数据 `localStorage://ss_trade_log` | **非文件**（`localStorage-key`）· 只登记不核验 · 条（手动交易日志：用户实际成交记录，是「你 vs 系统」对照与 FIFO 结算的唯一输入） |
| 数据 `_cache/hot-money/mapping-frozen.json` | 28 个（游资席位归属，28 人） · md5 `3b31430f7fae` |
| 数据 `_cache/hot-money/board.json` | 200872 行（逐日全榜行，含池外票，未去重原样） · md5 `f48a23fcb8bd` |
| 数据 `_cache/hot-money/seats.json` | 469354 行（池内事件席位行，跨表 max 合并后） · md5 `5b29a6690df1` |
| 数据 `_cache/hot-money/panel.json` | 43231 条（事件面板行，池内 1,168 只） · md5 `ed732548ef05` |
| 数据 `_cache/hot-money/recon-fails.json` | 1021 对（互核失败键，逐条落盘） · md5 `057c589acd8d` |
| 数据 `_cache/hot-money/backfill-report.json` | 1168 只（长K线补抓逐只台账） · md5 `77c63a7c3ded` |

**怎么复现**：`git checkout 50755b7` → 核对上表各文件 md5 一致 → 跑本报告里写的脚本命令。
⚠️ md5 不一致 ⇒ **数据已被改动**，本报告的数字需重算（不是「结果不同」，是「基准不同」）。
<!-- REPORT-MANIFEST:END -->
