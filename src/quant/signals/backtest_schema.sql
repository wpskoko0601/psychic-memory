-- ============================================================================
-- 量化系统 · 信号层回测建表 SQL（版本号见 backtest_core.BACKTEST_VERSION）
-- 数据库：SQLite 3.x，与信号层共用同一个库文件（默认 data/quant_data.db）
--
-- 设计要点：
--   1) signal_backtest_run  一行 = 一次历史回测（一段区间、一组参数的一次运行）。
--      run_id 由 (区间, 参数, 标的池) 的指纹推导，同输入重跑只复用不新增。
--   2) signal_backtest_pick 一行 = 回测中某个信号日选出的一个候选及其持有期结果。
--      hit=1 表示持有 hold_days 个交易日后收益 > 0（判定「选对」）。
--   3) signal_backtest_daily 一行 = 等权组合在某交易日的净值快照（首行是起点）。
--      把逐笔 picks 聚合成**一条组合净值曲线**，供统一指标模块（metrics.py）
--      算年化 / 夏普 / 换手 —— 这些指标在「逐笔独立」口径下根本算不出来。
--   4) 回测是「历史复盘」：只读信号层的因子/可成交判定（复用同一套 build_rows），
--      不回写 signal_run / signal_row / signal_factor_value（只读上游纪律）。
--   5) 全部语句带 IF NOT EXISTS，幂等：重复执行不报错、不清数据。
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ----------------------------------------------------------------------------
-- 表 1：signal_backtest_run —— 一次回测的元信息与汇总统计
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signal_backtest_run (
    run_id             TEXT PRIMARY KEY,          -- 形如 bt-<起始日>-<结束日>-<指纹前12位>
    start_date         TEXT NOT NULL,             -- 回测信号区间的起始交易日 YYYY-MM-DD
    end_date           TEXT NOT NULL,             -- 回测信号区间的结束交易日
    created_at         TEXT NOT NULL,             -- 本行首次写入时间（重跑不覆盖）
    backtest_version   TEXT NOT NULL,             -- 回测层版本，如 backtest-0.1.0
    signal_version     TEXT NOT NULL,             -- 复用的信号层版本
    pool_source        TEXT NOT NULL,             -- 标的池来源（custom / hs300 / builtin-sample）
    pool_size          INTEGER NOT NULL,          -- 池内标的数
    top_n              INTEGER NOT NULL,          -- 每个信号日最多取前几名候选
    hold_days          INTEGER NOT NULL,          -- 持有多少个交易日再结算
    source_order       TEXT NOT NULL,             -- 行情源顺序，如 sina,tencent
    sample_count       INTEGER NOT NULL DEFAULT 0,  -- 有完整持有期结果的候选数（统计分母）
    win_count          INTEGER NOT NULL DEFAULT 0,  -- 收益 > 0 的候选数
    win_rate           REAL NOT NULL DEFAULT 0,     -- 胜率 = win_count / sample_count
    avg_return         REAL NOT NULL DEFAULT 0,     -- 平均持有期收益（%）
    median_return      REAL NOT NULL DEFAULT 0,     -- 中位收益（%）
    best_return        REAL,                        -- 最好单笔收益（%）
    best_code          TEXT,                        -- 最好单笔的代码
    best_date          TEXT,                        -- 最好单笔的信号日
    worst_return       REAL,                        -- 最差单笔收益（%）
    worst_code         TEXT,
    worst_date         TEXT,
    pending_count      INTEGER NOT NULL DEFAULT 0,  -- 因历史不足未结算的候选数（不计入胜率）
    fingerprint        TEXT NOT NULL,             -- 回测内容指纹（确定性，不含时间）
    config_fingerprint TEXT NOT NULL,             -- 参数指纹：改了参数就是另一条记录
    -- 净收益口径（毛收益扣一次完整交易的双边费率）与方向口径
    win_count_net      INTEGER NOT NULL DEFAULT 0,  -- 净收益 > 0 的候选数
    win_rate_net       REAL NOT NULL DEFAULT 0,     -- 净胜率 = win_count_net / sample_count
    avg_return_net     REAL NOT NULL DEFAULT 0,     -- 平均净收益（%）
    median_return_net  REAL NOT NULL DEFAULT 0,     -- 中位净收益（%）
    round_trip_fee     REAL NOT NULL DEFAULT 0,     -- 双边费率（如 0.0016 = 0.16%）
    use_regime         INTEGER NOT NULL DEFAULT 1,  -- 1=市场状态自适应方向；0=纯默认方向
    -- ---- 统一指标模块（metrics-0.1.0）· 等权组合口径（2026-10-16 拍板 Q9-a / Q16）----
    -- 八列都可空：指标在数学上无定义时（N=0、样本<2、std=0）落 NULL，不硬凑数。
    -- 前四列由批1 落；批2 为「九项逐项可对账」再补四列 —— 独立复核
    -- （scripts/verify_metrics.py）要有落库值才能比对，缺的那几项没有对照物。
    annual_return      REAL,        -- 精确年化 = (1+总收益)^(244/N) − 1（幂运算，非线性的线性近似禁止）
    sharpe             REAL,        -- 夏普 = mean(R)/std(R,ddof=1) × √244，RF=0
    turnover_total     REAL,        -- 总换手 = Σ|w_t − w_{t-1}|（t≥1，w_0=0）
    turnover_annual    REAL,        -- 年化换手 = 总换手 × 244 / N
    total_return       REAL,        -- 总收益 = E[-1]/E[0] − 1（组合口径，非逐笔）
    max_drawdown       REAL,        -- 最大回撤 = max(1 − E_t/cummax E)，正数
    win_rate_daily     REAL,        -- 胜率 = #{R_t>0}/N（**组合日收益**口径；逐笔口径见 win_rate）
    n_days             INTEGER,     -- 非 NaN 日收益数（所有「÷N」的分母）
    note               TEXT,
    UNIQUE (start_date, end_date, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_backtest_run_date ON signal_backtest_run (end_date DESC, created_at DESC);

-- ----------------------------------------------------------------------------
-- 表 2：signal_backtest_pick —— 每个候选的信号日与持有期结果
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signal_backtest_pick (
    run_id       TEXT NOT NULL,
    trade_date   TEXT NOT NULL,                   -- 信号日（这天收盘后出名单）
    code         TEXT NOT NULL,
    name         TEXT,
    close        REAL,                           -- 信号日收盘价（**不再是进场价**，只作记录）
    buy_price    REAL,                           -- ★进场价 = 实际进场日开盘价（T+1，涨停/停牌则顺延）
    entry_date   TEXT,                           -- 实际进场日（T+1 或顺延后的开盘日）
    hold_close   REAL,                           -- 持有期结算收盘价（已含卖出滑点）
    hold_date    TEXT,                           -- 实际卖出日（到期日跌停/停牌则顺延）
    return_pct   REAL,                           -- 持有期毛收益（%）
    return_pct_net REAL,                         -- 持有期净收益（%）= 毛收益 - 双边费率×100
    hit          INTEGER NOT NULL CHECK (hit IN (0, 1)),  -- 1=毛收益>0（选对）
    note         TEXT,                           -- 未结算原因等
    PRIMARY KEY (run_id, trade_date, code),
    FOREIGN KEY (run_id) REFERENCES signal_backtest_run (run_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_backtest_pick_date ON signal_backtest_pick (trade_date);
CREATE INDEX IF NOT EXISTS idx_backtest_pick_hit  ON signal_backtest_pick (hit);

-- ----------------------------------------------------------------------------
-- 表 3：signal_backtest_daily —— 等权组合的每日净值曲线（metrics 的输入）
-- ----------------------------------------------------------------------------
-- 为什么要有这张表：
--   上面两张表是「逐笔独立」口径（每笔各持 hold_days 天、彼此无关），
--   算不出夏普/年化/换手 —— 那些指标要的是**一条组合净值曲线**。
--   本表把逐笔 picks 聚合成「等权组合」的每日净值，供统一指标模块取用。
--
-- 口径（2026-10-16 拍板 Q9-a + Q16，与 docs/交付_指标模块与参数网格.md 一致）：
--   · 每个信号日 T 入选的票，自 T 的**下一个交易日**起持有 hold_days 个交易日
--     （建仓价 = T+1 开盘，与 signal_backtest_pick.buy_price 同源）；
--   · 名义仓位 w_t = min(1, 当日在仓票数 / (top_n × hold_days))；
--   · 当日组合收益 R_t = w_t × 当日在仓票的等权日收益均值
--                        = Σ_i r_i,t / (top_n × hold_days)   （k_t 约掉了，实现按后者）
--   · 首行是**起点**：组合空仓、净值 1、R 为空（没有前收）。
--
-- 落库含起点行，所以「equity / weight / daily_return」三列读出来就是
-- metrics 模块要的那两条等长序列，不需要调用方再补一个起点。
CREATE TABLE IF NOT EXISTS signal_backtest_daily (
    run_id         TEXT NOT NULL,
    trade_date     TEXT NOT NULL,        -- 交易日；首行是起点日（空仓、净值 1）
    equity         REAL NOT NULL,        -- 净值 E_t（起点 = 1.0）
    position_value REAL NOT NULL,        -- 持仓市值（以「起点 = 1 单位资金」计价）
    weight         REAL NOT NULL,        -- 仓位 w_t = position_value / equity（起点 = 0）
    daily_return   REAL,                 -- 当日收益 R_t（起点行 = NULL）
    holding_count  INTEGER NOT NULL DEFAULT 0,  -- 当日在仓票数 k_t
    note           TEXT,
    PRIMARY KEY (run_id, trade_date),
    FOREIGN KEY (run_id) REFERENCES signal_backtest_run (run_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_backtest_daily_run ON signal_backtest_daily (run_id, trade_date);
