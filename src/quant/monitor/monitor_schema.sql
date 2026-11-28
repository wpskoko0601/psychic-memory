-- =============================================================================
-- 监控与对账层 · 建表 SQL（幂等：重复执行不会报错）
-- 三张表：
--   reconciliation       每日对账摘要（一份结果一行，同输入幂等复用）
--   reconciliation_diff  差异清单（每条差异一行，可追溯到是哪一层对不上）
--   monitor_heartbeat    心跳（每层每个交易日一行：ok / missing / skip）
-- 对账口径（见 monitor_core.py）：系统内部三者是否一致——
--   1. 信号名单 ↔ 数据快照版本（signal_run.data_snapshot_id / data_version_tag）
--   2. 模拟成交 ↔ 信号名单（portfolio_run.signal_run_id、portfolio_order.code）
--   3. 各层心跳（数据层/信号层/组合层在该交易日是否有运行记录）
-- 不对任何券商流水：本阶段没有真实成交。
-- =============================================================================

CREATE TABLE IF NOT EXISTS reconciliation (
    rec_id          TEXT PRIMARY KEY,          -- rec-<交易日>-<指纹前16>
    trade_date      TEXT NOT NULL,
    run_at          TEXT NOT NULL,             -- 运行时刻（ISO，东八区）
    monitor_version TEXT NOT NULL,             -- 本层版本号
    fingerprint     TEXT NOT NULL,             -- 对账指纹（内容决定，幂等）
    diff_count      INTEGER NOT NULL DEFAULT 0,
    block_count     INTEGER NOT NULL DEFAULT 0,
    warn_count      INTEGER NOT NULL DEFAULT 0,
    info_count      INTEGER NOT NULL DEFAULT 0,
    heartbeat_ok    INTEGER NOT NULL DEFAULT 0,  -- 1=所有应心跳的层都正常
    note            TEXT,
    UNIQUE (trade_date, fingerprint)
);

CREATE TABLE IF NOT EXISTS reconciliation_diff (
    diff_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    rec_id      TEXT NOT NULL REFERENCES reconciliation(rec_id) ON DELETE CASCADE,
    trade_date  TEXT NOT NULL,
    diff_type   TEXT NOT NULL,                 -- orphan_signal / missing_snapshot / version_mismatch / orphan_order / code_not_in_signal / degraded_data / heartbeat_missing
    severity    TEXT NOT NULL CHECK (severity IN ('block', 'warn', 'info')),
    ref_id      TEXT,                          -- 涉及的 run_id / plan_id / snapshot_id
    detail      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_diff_rec ON reconciliation_diff(rec_id);

CREATE TABLE IF NOT EXISTS monitor_heartbeat (
    layer          TEXT NOT NULL,              -- data / signal / portfolio
    trade_date     TEXT NOT NULL,
    status         TEXT NOT NULL CHECK (status IN ('ok', 'missing', 'skip')),
    last_record_id TEXT,                       -- 该层该日最近一条记录的主键（snapshot_id / run_id / plan_id）
    detail         TEXT NOT NULL,
    PRIMARY KEY (layer, trade_date)
);
