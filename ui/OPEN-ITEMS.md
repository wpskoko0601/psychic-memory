# OPEN-ITEMS · 未闭环事项看板

> 用途：**活干到一半停下，要能被下一个人发现**。本文件守「静置」不守「完成」——
> 挂在这里的条目必须带日期与依据，闭环后移到下方「已闭环」并写清证据。
> 维护：合纵量化 · 引擎侧（`ui/`）。建立于 2026-10-22（任务卡109）。

## 发布位规矩（一物一位 · 2026-10-22 甲方令）

| 产物 | 待发布目录 | 线上域名 | 状态 |
|---|---|---|---|
| 合纵量化终端 | `ui/deploy-src/publish/index.html` | https://stockscope-85624.app.workbuddy.host/ | **在发** |

1. 两份产物**永不共用待发布目录**，一个目录只装一个产物。
2. 发布后必须核 `ETag` = 本地 md5，再报数；不看 `shareLink` 字段就下结论。

## 未闭环

（本轮无新增未闭环项）

## 外部依赖（按令不动 · 同样算「动过」）

- [ ] **110-03 命名令遗留的字面量（机器标识，按令不动）** · 更新 2026-11-03
  **2026-11-03 复核：仍按 2026-10-26 命名令执行，机器标识不改写。** 产物侧已改完（`dist/合纵量化终端-单文件版.html` 就位，
  `inline.mjs`/`build-ready.mjs`/`backup.mjs`/`probe-artifact.mjs`/`selfcheck.mjs`/`audit.mjs`/两个 `proxy.mjs` 共 7 处引用同步改毕，全仓已无 `红萝卜-单文件版` 字面量）。
  仍残留旧名的只有两类，均按「历史快照不回溯改写」保留：
  ① **历史文档内文**（`docs/交付_*.md`、`docs/全量问题清单.md`、`README.md` 等，记录的是当时状态）；
  ② **标识符**（Python 侧 `caiyuan`/`tractor`/`redradish` 常量名、方案文档文件名 `合并方案_菜园为主.md`）。
  卡点：改写这两类需要新的命名令（会动历史记录与跨模块常量），不在本条授权内 ⇒ 挂「外部依赖」等令。

## 已闭环

- [x] **110-01 发布 — 不再跟踪** · 结案 2026-10-26
  **2026-10-26 决定：发布不列入本项目跟踪范围。** 因此本条**不再作为待办**，也不在任何巡检/
  体检/汇报里当成遗留问题出现。原记录留档如下，仅供回查：
  发布位 `wbapp_va31UIlLoxW8TBEvjSQh3p`（stockscope-85624，智选股仓）曾报 `SITES_ACCOUNT_MISMATCH` —— 该 app 属另一个账号。
  本地构建产物与线上版本是否一致，不由本巡检负责。

- [x] **109-04 audit 剩余 P1 挂账（22 条 → 0 条）** · 闭环 2026-10-26
  **结论：不是"债"，是"证据没搬进来"。** 18 条挂账里 8 条（`B29`/`C7`/`C9`/`C10`/`C11`/`C12`/`C14`/`C27`）
  要的实测报告、一次性验证脚本、`FACTOR-REGISTRY.md`，**原件都在
  `红萝卜_智选股_归档_20261022.zip` 里** —— 2026-10-22 研究线收口时只迁了引擎四源文件，没迁证据。
  处置 = 补迁（保留原 mtime），不是改判据：
  `reports/` 198 份 → 仓库根；`FACTOR-REGISTRY.md` → `ui/`；20 个脚本 → `ui/scripts/`。
  另外 10 条（`A22`/`A23`/`B28`/`B38`/`B31`/`B32`/`C29`）是**脚本真缺**：`report-manifest.mjs`
  全仓不存在（`selfcheck` 每份报告都 spawn 它，失败被静默咽下）、`forward-log`/`forward-auto`/
  `sector-refresh`/`daily-recalc`/`trial-ledger` 也缺 —— 同样从归档补迁并改掉硬编码 `D:/智选股`。
  **验收**：`node scripts/audit.mjs` → `findings 0 / p0 0`（134 项通过、1 项跳过 `E15b`），
  `check-all` 8 PASS。证据链、成因、仍未修的四项都写进 `ui/ISSUES.md`。
  顺带把归档包从**回收站**挪到 `_archive/`（那里随时会被清空）。

- [x] **110-02 研究线仓删除后的两处硬依赖失效** · 2026-10-22（卡110 处置完）
  两条判据都已复绿，处置方式 = **文件级迁入**，不是解包归档：
  ① `canonical-selfcheck` 3P/9F → **12P/0F**：引擎四源文件迁入 `engine-data/py/quant_trader/`，
     `canonical_backtest.engine_root()` 默认指仓内；`engine_sha1()` 仍为 `9521fe63e2b2`（逐字节同一份）。
     红线扫描器同步迁入 `engine-data/redline/scan_public_redline.py`，`redline_gate` 版本升 0.2.0。
  ② `regime-check` R1 失据 → **5P/0F**：终端源码本来就在本仓 `ui/src/lib/`，两处常量由
     `../智选股/src/lib/*.ts` 改为 `ui/src/lib/*.ts`（`REDRADISH_*` 更名 `TERMINAL_*`）。
  ⇒ **归档 zip 全程只是取证源，运行时零引用**（`engine-data/README.md` 第 4 条把这条写成红线）。

- [x] **109-05 `E15b` 跨仓源漂移检查失据待议** · 2026-10-22 结案
  判定「不适用」而非改读 zip：源仓已终止，不存在可比对的"源"。
  处置：`systemLines.ts` 的 `srcRoot` 置空（冻结快照，不再是转述），`audit.mjs` E15b 改报
  「源漂移检查停用（源仓已归档，冻结快照无源可比）」。以后再要这条判据，得先有新的活源。

- [x] **109-01 三个缺失脚本去向** · 2026-10-22
  | 脚本 | 去向 | 依据 |
  |---|---|---|
  | `scripts/probe-risk.mjs` | **补迁** | 纯单元探针（esbuild 打包 `src/lib/risk.ts` 跑算数断言），audit `C13` P0 门禁必需；补迁后 exit 0 |
  | `scripts/probe-portfolio.mjs` | **补迁** | 同上，探 `src/lib/portfolio.ts`，**48/48 通过**；audit `C15` P0 门禁必需 |
  | `scripts/westock-bridge.mjs` | **补迁** | **不是券商桥**（不涉委托/成交，只读腾讯自选股 CLI 的行业资金流 + 估值分位）；是 `src/data/sectorPanorama.json` 的唯一刷新源，页面「行业全景」仍在消费 ⇒ 仍需要；补迁后 `--limit=5` 实跑取到 124 行业 |
  | 迁移改动 | 仅一处 | 三个脚本硬编码 `const ROOT = 'D:/智选股'` → `path.resolve(import.meta.dirname, '..')`；其余逐字节原样 |

- [x] **109-02 终端仓尾差核对** · 2026-10-22
  归档 zip 内 `.git` 核实：`HEAD = 99e89e7 = archive/104-20261022`，tag 之后 commit 数 **0**
  ⇒ **无尾差 commit，不补打 `archive/104-final`**。归档时未提交的工作区改动（记忆台账、构建产物、
  `.wbapp_*.genie`）随 zip 原样保留、未进历史，可随时取回。

- [x] **109-03 开发阵地收口** · 2026-10-22
  `D:\智选股` 原件已删（回收站可还原），git 历史存 `_archive/` zip 并打 tag ⇒ **只读封存**；
  后续前端改动一律在 `D:\量化系统\ui\` 提交。已写入 `README.md`「命名与代号」表与本文件。
