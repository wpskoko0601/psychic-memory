# tsp_absorbed —— 从 TSP（tickflow-stock-panel）吸收的资产 · 2026-11-02

来源：`D:\tickflow-stock-panel`（开源项目 github shy3130/tick-stock-panel，MIT）。
吸收原则：这四样在 TSP 目录被删后会归零，先落进本仓留档；**原目录保持不动**。

## bridge/free_bridge.py —— 免费数据桥（可独立运行的 FastAPI 服务）
- 东财免费源取数：全史日K（push2his，1993→2026）、财务五表（metrics/income/balance_sheet/cash_flow/shares）。
- shares 接口为 2026-11-02 本人实现（东财 datacenter RPT_F10_EH_EQUITY，pageSize 硬上限 50）。
- 启动（**必须剔代理环境变量**，机器上有指向死代理的 HTTPS_PROXY/https_proxy）：
  `backend/.venv python -m uvicorn free_bridge:app --host 127.0.0.1 --port 3021`（cwd=含本文件的目录）
- 坑：PowerShell Start-Process 会因重复键报错；子进程继承死代理会全部上游 10061。

## inspect/data_integrity.py + minute_gaps.py —— 数据完整性巡检判据（待移植）
- data_integrity：用 quote_ts 毫秒时间戳判别「盘中停机快照污染权威历史」（停机日 close=停机价、
  volume=半日量，指标全错并污染 lookback）。**合纵日更管线有同样风险，移植目标。**
- minute_gaps：分钟分区缺口体检（只发现不补齐）。

## mcp-server/ —— TSP 开放层 MCP 服务（12 工具，官方 SDK）
- 把 TSP 的 65 端点能力交给任意 AI 客户端；接法 = 起本地 TSP 后端 + 本 MCP，Token 走网关。
- 用途：合纵/WorkBuddy 生态把 TSP 当数据与能力源（全史日K、财务五表、监控），零搬代码。

## parquet/ —— TSP 数据资产快照
- financials/：五表（含 shares 170,781 行 / 5,757 只，2026-11-02 回填）。
- adj_factor_13mo.parquet：TSP 复权因子 **仅 13 个月**（2025-11→2026-11，3,677 只）——
  这就是外部审计「日K只有 13 个月」的真身；年度级复权回测缺料，是 TSP 的已知短板。

## 边界
- 未拷 kline_daily（114M，需要时可随时从 TSP data/ 再拷）。
- TSP 的因子挖掘/回测结论**不吸收**：复权 13 个月 + 无验证纪律，结论不可信；要用其挖掘管线，
  产出必须过合纵 FACTOR-REGISTRY 两段验证。
