-- =============================================================================
-- 纸上模拟层 · 建表 SQL（幂等：重复执行不会报错）
-- 四张表：
--   simulation_run      一次「重放组合层订单」运行的元信息（资金、范围、盈亏、指纹）
--   simulation_trade    纸面成交明细（buy / sell，含手续费与已实现盈亏）
--   simulation_position 持仓账（加权成本、开平仓状态）
--   simulation_daily    每日账户快照（净值曲线：现金 / 持仓市值 / 浮盈 / 回撤）
-- 全部只读上游，绝不反向写组合层/信号层/数据层的表。
-- =============================================================================

CREATE TABLE IF NOT EXISTS simulation_run (
    run_id            TEXT PRIMARY KEY,          -- 编号：sim-<首日>-<末日>-<指纹前12>
    start_date        TEXT NOT NULL,             -- 重放起始交易日
    end_date          TEXT NOT NULL,             -- 重放截止交易日
    created_at        TEXT NOT NULL,             -- 创建时刻（ISO，东八区）
    simulation_version TEXT NOT NULL,            -- 本层版本号
    initial_cash      REAL NOT NULL,             -- 初始资金（元）
    plan_count        INTEGER NOT NULL,          -- 重放了几个组合计划
    trade_count       INTEGER NOT NULL,          -- 成交笔数（buy+sell）
    skipped_count     INTEGER NOT NULL,          -- 被跳过的订单总数（买 + 卖）
    skipped_buy       INTEGER NOT NULL DEFAULT 0,-- 买入被跳过（现金不足）
    skipped_sell      INTEGER NOT NULL DEFAULT 0,-- 卖出被跳过（无持仓）
    end_cash          REAL NOT NULL,             -- 结束时现金
    position_value    REAL NOT NULL,             -- 结束时持仓市值
    total_value       REAL NOT NULL,             -- 结束时总资产（现金+持仓）
    total_pnl         REAL NOT NULL,             -- 总盈亏（终值-初始）
    total_pnl_pct     REAL NOT NULL,             -- 总收益率（比例，如 0.0241）
    max_drawdown      REAL NOT NULL,             -- 最大回撤（0~1 正数）
    fingerprint       TEXT NOT NULL,             -- 运行指纹（内容决定，幂等用）
    -- ---- 统一指标模块（metrics-0.1.0）· 等权组合口径（2026-10-16 拍板）----
    -- 三列可空：指标在数学上无定义时（样本<2、std=0、N=0）落 NULL，不硬凑数。
    -- 输入取自 simulation_daily（总资产曲线 + 持仓市值曲线），起点 = 初始资金、空仓。
    sharpe            REAL,                      -- 夏普 = mean(R)/std(R,ddof=1) × √244，RF=0
    turnover_total    REAL,                      -- 总换手 = Σ|w_t − w_{t-1}|（t≥1，w_0=0）
    turnover_annual   REAL,                      -- 年化换手 = 总换手 × 244 / N
    -- 批2 再补三列：让九项里**每一项**都有落库对照物，独立复核才比得动
    -- （scripts/verify_metrics.py）。total_pnl_pct 本来就是「总收益」那一项。
    -- win_rate_daily 是**日收益口径**的胜率，与逐笔口径无关。
    annual_return     REAL,                      -- 精确年化 = (1+总收益)^(244/N) − 1（幂运算）
    win_rate_daily    REAL,                      -- 胜率 = #{R_t>0}/N（R_t==0 记负）
    n_days            INTEGER,                   -- 非 NaN 日收益数（所有「÷N」的分母）
    note              TEXT                       -- 备注（跳过明细、行情降级等）
);

CREATE TABLE IF NOT EXISTS simulation_trade (
    trade_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT NOT NULL REFERENCES simulation_run(run_id) ON DELETE CASCADE,
    trade_date    TEXT NOT NULL,
    code          TEXT NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    side          TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    shares        INTEGER NOT NULL CHECK (shares >= 0 AND shares % 100 = 0),
    price         REAL NOT NULL,                 -- 成交价（组合层参考价）
    amount        REAL NOT NULL,                 -- 金额（shares × price）
    fee           REAL NOT NULL,                 -- 手续费（元）
    realized_pnl  REAL,                          -- 卖出才有（已实现盈亏，含费用）
    ref_price     REAL,                          -- 决策日收盘参考价（委托口径，滑点标定样本）
    fill_price    REAL,                          -- T+1 开盘成交价（可过滑点）
    ref_plan_id   TEXT NOT NULL,                 -- 追溯：来自哪份组合计划
    ref_signal_id TEXT NOT NULL,                 -- 追溯：信号名单 run_id
    reason        TEXT NOT NULL,                 -- 人话理由（原订单理由）
    UNIQUE (run_id, ref_plan_id, code, side)
);

CREATE TABLE IF NOT EXISTS simulation_position (
    position_id  INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id       TEXT NOT NULL REFERENCES simulation_run(run_id) ON DELETE CASCADE,
    code         TEXT NOT NULL,
    name         TEXT NOT NULL DEFAULT '',
    shares       INTEGER NOT NULL CHECK (shares >= 0 AND shares % 100 = 0),
    cost_price   REAL NOT NULL,                  -- 加权成本价（含买入费用）
    cost_value   REAL NOT NULL,                  -- shares × cost_price
    open_date    TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    close_date   TEXT,
    close_price  REAL,
    realized_pnl REAL,
    UNIQUE (run_id, code)
);

CREATE TABLE IF NOT EXISTS simulation_daily (
    run_id         TEXT NOT NULL REFERENCES simulation_run(run_id) ON DELETE CASCADE,
    trade_date     TEXT NOT NULL,
    cash           REAL NOT NULL,                -- 当日收盘后现金
    position_value REAL NOT NULL,                -- 当日收盘后持仓市值
    total_value    REAL NOT NULL,                -- 总资产（现金+持仓）
    pnl_float      REAL NOT NULL,                -- 持仓浮盈（当日）
    realized_pnl   REAL NOT NULL,                -- 截至当日累计已实现盈亏
    drawdown       REAL NOT NULL,                -- 当日相对峰值回撤（0~1）
    note           TEXT NOT NULL DEFAULT '',     -- 行情降级/跳过说明
    PRIMARY KEY (run_id, trade_date)
);

CREATE INDEX IF NOT EXISTS idx_simulation_trade_run ON simulation_trade(run_id);
CREATE INDEX IF NOT EXISTS idx_simulation_daily_run ON simulation_daily(run_id);
CREATE INDEX IF NOT EXISTS idx_simulation_position_run ON simulation_position(run_id);
