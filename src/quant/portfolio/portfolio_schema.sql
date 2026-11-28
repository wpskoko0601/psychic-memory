-- =============================================================================
-- 组合与风控层 · 建表 SQL（幂等：重复执行不会报错）
-- 四张表：
--   portfolio_run    一次「目标持仓规划」的元信息（资金、参数、指纹、结果数）
--   portfolio_order  下单清单（字段与执行层《接口位置说明.md》对齐，side 只有 buy/sell）
--   portfolio_holding 目标持仓表（按 code 汇总后的目标仓位与市值）
--   risk_event       风控触发记录（被哪条规则挡了、挡掉多少、人话原因）
-- =============================================================================

CREATE TABLE IF NOT EXISTS portfolio_run (
    plan_id             TEXT PRIMARY KEY,          -- 计划编号：pf-<交易日>-<指纹前16>
    trade_date          TEXT NOT NULL,             -- 交易日（YYYY-MM-DD）
    created_at          TEXT NOT NULL,             -- 创建时刻（ISO，东八区）
    portfolio_version   TEXT NOT NULL,             -- 本层版本号
    signal_run_id       TEXT NOT NULL,             -- 用的是哪份信号名单（可追溯）
    snapshot_version    TEXT NOT NULL,             -- 数据版本标记（可追溯）
    cash                REAL NOT NULL,             -- 资金规模（元，初始资金，不随计划变化）
    cash_available      REAL NOT NULL DEFAULT 0,   -- 本次计划可用的现金（跨计划台账后剩余）
    position_cap        REAL NOT NULL,             -- 单票上限（比例）
    total_pos_cap       REAL NOT NULL,             -- 总仓位上限（比例）
    fee_rate            REAL NOT NULL,             -- 手续费率
    min_fee             REAL NOT NULL,             -- 最低手续费（元）
    drawdown_line       REAL NOT NULL,             -- 回撤减仓线（比例）
    cut_ratio           REAL NOT NULL,             -- 减仓比例
    target_count        INTEGER NOT NULL,          -- 目标持仓只数
    order_count         INTEGER NOT NULL,          -- 下单清单行数（buy+sell）
    buy_count           INTEGER NOT NULL,          -- 其中买入行数
    sell_count          INTEGER NOT NULL,          -- 其中卖出行数
    used_amount         REAL NOT NULL,             -- 计划买入总金额（含手续费，元）
    cash_left           REAL NOT NULL,             -- 计划执行后剩余现金（元）
    risk_event_count    INTEGER NOT NULL,          -- 触发了几条风控规则
    fingerprint         TEXT NOT NULL,             -- 计划指纹（内容决定）
    config_fingerprint  TEXT NOT NULL,             -- 参数指纹（内容决定）
    note                TEXT                       -- 备注（数据来源、池来源等）
);

CREATE TABLE IF NOT EXISTS portfolio_order (
    plan_id           TEXT NOT NULL REFERENCES portfolio_run(plan_id) ON DELETE CASCADE,
    trade_date        TEXT NOT NULL,
    signal_id         TEXT NOT NULL,               -- 追溯：信号层 run_id
    snapshot_version  TEXT NOT NULL,               -- 追溯：数据版本标记
    code              TEXT NOT NULL,
    side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    shares            INTEGER NOT NULL CHECK (shares >= 0 AND shares % 100 = 0),
    ref_price         REAL NOT NULL,               -- 参考价（买入=信号收盘价；卖出=当前价）
    amount            REAL NOT NULL,               -- 金额（shares × ref_price）
    fee               REAL NOT NULL,               -- 预估手续费（元）
    reason            TEXT NOT NULL,               -- 人话理由
    UNIQUE (plan_id, code, side)
);

CREATE TABLE IF NOT EXISTS portfolio_holding (
    plan_id       TEXT NOT NULL REFERENCES portfolio_run(plan_id) ON DELETE CASCADE,
    trade_date    TEXT NOT NULL,
    code          TEXT NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    shares        INTEGER NOT NULL CHECK (shares >= 0 AND shares % 100 = 0),
    target_value  REAL NOT NULL,                   -- 目标市值（shares × ref_price）
    weight        REAL NOT NULL,                   -- 占总资金比例
    PRIMARY KEY (plan_id, code)
);

CREATE TABLE IF NOT EXISTS risk_event (
    event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id      TEXT NOT NULL REFERENCES portfolio_run(plan_id) ON DELETE CASCADE,
    trade_date   TEXT NOT NULL,
    code         TEXT,                             -- 单票相关才有；总仓/回撤级为 NULL
    rule         TEXT NOT NULL,                    -- 规则名：position_cap / total_pos_cap / drawdown / insufficient_funds / ...
    severity     TEXT NOT NULL CHECK (severity IN ('block', 'warn')),  -- block=挡下动作；warn=提示
    before_value REAL,                             -- 触发前数值
    after_value  REAL,                             -- 调整后数值
    detail       TEXT NOT NULL                     -- 人话说明（拒绝理由可追溯）
);

CREATE INDEX IF NOT EXISTS idx_portfolio_order_plan ON portfolio_order(plan_id);
CREATE INDEX IF NOT EXISTS idx_risk_event_plan ON risk_event(plan_id);
CREATE INDEX IF NOT EXISTS idx_portfolio_run_date ON portfolio_run(trade_date);
