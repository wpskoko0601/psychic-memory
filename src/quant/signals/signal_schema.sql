-- ============================================================================
-- 量化系统 · 信号层建表 SQL（v0.1）
-- 数据库：SQLite 3.x，与数据层共用同一个库文件（默认 data/quant_data.db）
--
-- 设计要点：
--   1) signal_run  一行 = 一次信号运行（某个交易日的一条名单）。
--      唯一键 (trade_date, fingerprint)：同一交易日、同一输入，重跑只复用不新增；
--      run_id 也由指纹推导，所以「同输入连跑两次」得到的 run_id 完全一样。
--   2) signal_row  一行 = 名单里的一个标的。默认 4 个因子各有专用列，方便直接看；
--      同时把全部因子塞进 factors_json，新增因子不必改主流程（建库时自动补列）。
--   3) signal_factor_value 是「因子值」的长表：一行一个 (标的, 因子)。
--      「入选理由跟因子值对得上」这件事，靠这张表就能逐条核对。
--   4) 数据版本字段与数据层每日快照的概念一致：
--      data_snapshot_id 形如 20260930-153012（数据层的 snapshot_id）
--      data_version_tag 形如 dv-20260930-153012（data_version_tag() 的产物）
--      当天没有数据层快照时，记成 dv-none:<行情指纹前 12 位>，如实说明是「没有对应快照」。
--   5) 全部语句带 IF NOT EXISTS，幂等：重复执行不报错、不清数据。
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ----------------------------------------------------------------------------
-- 表 1：signal_run —— 一次信号运行的元信息
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signal_run (
    run_id             TEXT PRIMARY KEY,          -- 形如 sg-20260930-<指纹前12位>
    trade_date         TEXT NOT NULL,             -- 交易日 YYYY-MM-DD
    created_at         TEXT NOT NULL,             -- 本行首次写入时间（重跑不覆盖）
    signal_version     TEXT NOT NULL,             -- 信号层版本，如 signal-0.1.0
    data_snapshot_id   TEXT,                      -- 数据层快照版本号；取不到为 NULL
    data_version_tag   TEXT NOT NULL,             -- dv-<snapshot_id> 或 dv-none:<指纹>
    data_source        TEXT NOT NULL,             -- akshare:stock_zh_a_hist / local-cache / offline-fixture
    is_realtime        INTEGER NOT NULL CHECK (is_realtime IN (0, 1)),  -- 1=本次取自真实行情源
    universe_size      INTEGER NOT NULL DEFAULT 0 CHECK (universe_size >= 0),
    row_count          INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    -- 池口径（2026-11-05）：universe_size = 实际取到（成功拿到行情且仍在池内）；
    -- pool_intent_count = 本应取到（registry authority 经准入剔除后进入取数阶段的只数）。
    -- 旧 run 为 NULL（不回填猜测值）；NULL 时 signal_health 按 legacy 降级并判红。
    pool_intent_count  INTEGER,
    fingerprint        TEXT NOT NULL,             -- 名单内容指纹（确定性，不含时间）
    config_fingerprint TEXT NOT NULL,             -- 参数指纹：改了参数就是另一条记录
    as_of_policy       TEXT NOT NULL DEFAULT 'close-of-trade-date',
    universe_filter    TEXT,                      -- 准入剔除计数，如「高价 3 / ST 1 / 北交所 5 / 科创板 2」
    universe_filter_json TEXT,                    -- 同上 + 明细（被剔代码/名称/价格），审计用
    backfill           INTEGER NOT NULL DEFAULT 0, -- 1=补跑（事后回补的连续账，不参与因子/参数评估）
    is_decision        INTEGER NOT NULL DEFAULT 0, -- 1=该交易日被下游锁定为决策版本（2026-10-27）
    snapshot_version   TEXT,                      -- 补跑所用行情快照版本号（如 cache:quotes_20261019.json）
    -- 信号有效性判据（2026-11-04 P0）：光有行数不代表产了信号
    tradable_count     INTEGER,                   -- 名单里 tradable=1 的行数
    no_data_ratio      REAL,                      -- untradable_code=NO_DATA 行数 / 总行数
    quote_has_trade_date INTEGER,                 -- 1=名单里存在当日 K 线（close 非空）
    run_status         TEXT,                      -- data_gap=空壳/断供 run（latest_run 排除）
    decision_mode      TEXT,                      -- filter=过滤剔除后按 rank 取前 N 只等权（决策位）/ top10=原有选股
    is_shadow          INTEGER NOT NULL DEFAULT 0, -- 1=影子模型（只记录不决策，latest_run 排除）
    shadow_of          TEXT,                      -- 影子 run 对应的决策 run_id
    filter_counts_json   TEXT,                    -- 4 条过滤各自剔除数（JSON）
    filter_dropped_json  TEXT,                    -- 被剔明细（代码/名称/命中原因，JSON）
    pool_remaining     INTEGER,                   -- 过滤后剩余只数（诊断用，不等于实际入选）
    pool_thin          INTEGER,                   -- 1=剩余池 < 30 只（告警，不转现金）
    filter_selected_count INTEGER,                -- 过滤后按 rank 实际入选只数（前 N）
    filter_rules_active INTEGER,                  -- 当日实际生效的过滤条数（配置关闭/无数据不计）
    selection_rule     TEXT,                      -- filter_then_rank_top_n / filter_keep_all
    filter_skipped_json TEXT,                     -- 被跳过的过滤，如 {"PB":"no_data_source"}（JSON）
    note               TEXT,
    UNIQUE (trade_date, fingerprint),
    CHECK (trade_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);
CREATE INDEX IF NOT EXISTS idx_signal_run_date ON signal_run (trade_date, created_at DESC);

-- ----------------------------------------------------------------------------
-- 表 2：signal_row —— 名单明细
-- 默认 4 个因子列：momentum_20 / ma_position_20 / amount_ratio_5_20 / volatility_20
-- （新增因子由 signal_store.ensure_factor_columns() 自动 ALTER TABLE 补列）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signal_row (
    run_id            TEXT NOT NULL,
    trade_date        TEXT NOT NULL,
    code              TEXT NOT NULL,
    name              TEXT,
    close             REAL,
    pct_chg           REAL,
    momentum_20       REAL,
    ma_position_20    REAL,
    amount_ratio_5_20 REAL,
    volatility_20     REAL,
    factors_json      TEXT NOT NULL DEFAULT '{}',
    score             REAL,                       -- 综合得分 0~1（横截面名次归一）
    rank              INTEGER,                    -- 综合得分排名，1 是最强
    signal_type       TEXT NOT NULL,              -- LONG_CANDIDATE / WATCH / EXCLUDED
    tradable          INTEGER NOT NULL CHECK (tradable IN (0, 1)),
    untradable_code   TEXT,                       -- 机器码：NO_DATA / HALT / LIMIT_UP ...
    untradable_reason TEXT,                       -- 中文人话原因
    reason            TEXT NOT NULL,              -- 入选理由（中文短句，含具体数值）
    filter_reason     TEXT,                       -- 被 4 条过滤剔除的原因（空=入选/不可交易）
    filter_hit        INTEGER,                    -- 1=被过滤剔除（tradable=1 但没进决策）
    signal_version    TEXT NOT NULL,
    data_version_tag  TEXT NOT NULL,
    created_at        TEXT NOT NULL,
    PRIMARY KEY (run_id, code),
    FOREIGN KEY (run_id) REFERENCES signal_run (run_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_signal_row_date_rank ON signal_row (trade_date, rank);
CREATE INDEX IF NOT EXISTS idx_signal_row_tradable  ON signal_row (trade_date, tradable);

-- ----------------------------------------------------------------------------
-- 表 3：signal_factor_value —— 因子值长表（理由与因子值可逐条核对）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signal_factor_value (
    run_id       TEXT NOT NULL,
    trade_date   TEXT NOT NULL,
    code         TEXT NOT NULL,
    factor       TEXT NOT NULL,                   -- 机器名，如 momentum_20
    factor_label TEXT NOT NULL,                   -- 展示名，如 动量(20日)
    raw_value    REAL,                            -- 因子原始值（None = 数据不足，算不出来）
    score        REAL,                            -- 横截面归一得分 0~1
    weight       REAL NOT NULL DEFAULT 0,         -- 综合得分里的权重
    is_hit       INTEGER NOT NULL DEFAULT 0 CHECK (is_hit IN (0, 1)),
    PRIMARY KEY (run_id, code, factor),
    FOREIGN KEY (run_id, code) REFERENCES signal_row (run_id, code) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_signal_factor_value ON signal_factor_value (trade_date, factor);

-- ----------------------------------------------------------------------------
-- 表 4：signal_quote —— 每日行情快照（全池，一行 = 某票某日的一根 K 线）
--
-- 为什么需要它：模拟盘的成交口径是「T 日收盘出信号 → T+1 开盘成交」，
-- 要拿 T+1 的**开盘价**；而 signal_row 只落了信号日名单内标的的收盘价（没有 open，
-- 也不覆盖全池）。本表把「每次信号取数时的当日那根 K 线」按全池落下来
-- （约 300 行/次），模拟层读它取 T+1 开盘价 —— 既守住「模拟层只读上游表」的边界，
-- 也不引入网络依赖。
--
-- 为什么只落「当日那一根」（b.date == trade_date）而不是 120 天历史：
-- 每票上百根全落会让库膨胀几十倍，而成交只需要「那一天的 open」。
-- 需要历史 K 线时，上游仍有 data/cache/quotes_<日期>.json 与行情源可取。
--
-- 同一天重跑信号：后写覆盖先写（ON CONFLICT DO UPDATE），不产生重复行，
-- 并记下最后落库的 run_id / 行情源，便于追溯这份快照是谁写的。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signal_quote (
    trade_date TEXT NOT NULL,             -- 行情日 YYYY-MM-DD
    code       TEXT NOT NULL,             -- 标的代码
    name       TEXT,                      -- 标的名
    open       REAL NOT NULL,             -- 开盘价 ← T+1 成交价用的就是它
    high       REAL,
    low        REAL,
    close      REAL,                      -- 当日收盘（与 signal_row.close 同源）
    volume     REAL,                      -- 成交量（股）
    amount     REAL,                      -- 成交额（元）
    run_id     TEXT,                      -- 最后写这行的那次信号运行
    source     TEXT,                      -- 行情源标签（sina / tencent / local-cache ...）
    created_at TEXT NOT NULL,
    PRIMARY KEY (trade_date, code),
    CHECK (trade_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);
CREATE INDEX IF NOT EXISTS idx_signal_quote_code ON signal_quote (code, trade_date);

-- ----------------------------------------------------------------------------
-- 表 5：signal_meta —— 元信息（模式版本）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signal_meta (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- ----------------------------------------------------------------------------
-- 表 6：daily_fundamental —— 每日基本面因子（每票每日一行）
-- ----------------------------------------------------------------------------
-- 来源：akshare / 东方财富 / 同花顺 财务接口
-- 频率：每日增量（财报发布日更新，其他日沿用最新值）
-- 用途：训练管道 merge、回测横截面分桶、选股过滤
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS daily_fundamental (
    trade_date     TEXT NOT NULL,             -- 数据日期 YYYY-MM-DD（财报日/计算日）
    code           TEXT NOT NULL,             -- 标的代码
    -- 估值
    pe_ttm         REAL,                      -- 滚动市盈率
    pb_lf          REAL,                      -- 最新市净率
    ps_ttm         REAL,                      -- 滚动市销率
    pcf_ttm        REAL,                      -- 滚动市现率
    -- 盈利质量
    roe            REAL,                      -- 净资产收益率 (%)
    roa            REAL,                      -- 总资产收益率 (%)
    gross_margin   REAL,                      -- 销售毛利率 (%)
    net_margin     REAL,                      -- 销售净利率 (%)
    op_margin      REAL,                      -- 营业利润率 (%)
    -- 成长
    revenue_yoy    REAL,                      -- 营收同比 (%)
    profit_yoy     REAL,                      -- 净利润同比 (%)
    eps_growth     REAL,                      -- EPS 增长 (%)
    -- 分红
    dividend_yield REAL,                      -- 股息率 (%)
    payout_ratio   REAL,                      -- 分红派息率 (%)
    -- 盈利预测（一致性预期）
    profit_forecast_next_y REAL,             -- 明年净利润预测 (亿元)
    eps_forecast_next_y    REAL,             -- 明年 EPS 预测
    -- 来源与时间
    source         TEXT,                      -- 数据源 akshare/eastmoney/ths
    created_at     TEXT NOT NULL,
    PRIMARY KEY (trade_date, code),
    CHECK (trade_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);
CREATE INDEX IF NOT EXISTS idx_daily_fundamental_code ON daily_fundamental (code, trade_date);

INSERT INTO signal_meta (key, value, updated_at)
VALUES ('schema_version', '0.1.0', datetime('now'))
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
