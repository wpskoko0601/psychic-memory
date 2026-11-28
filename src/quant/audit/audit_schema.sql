-- =============================================================================
-- 审计账本 · 建表 SQL（幂等：重复执行不会报错）。

-- 两张表：
--   audit_event   事件流水（append-only，只有 INSERT，全项目没有任何 UPDATE/DELETE）
--   audit_verify  每个 run 的账实一致校验结论（六项自检逐项结果 + 是否通过）
--
-- ⚠️ 边界声明（本批的硬约束）：
--   · 只**新增**表。主库既有表（simulation_* / portfolio_* / signal_* /
--     reconciliation* / monitor_heartbeat / data_snapshot ...）的列一律不动，
--     一句 ALTER 都没有。
--   · audit_event 是「事实流水」：它的形状一旦定下来就不再改，只往里加行。
--   · audit_verify 是「校验结论」不是流水，因此允许按 run_id 覆写（重跑校验会用
--     新结论替换旧结论）—— 这一点与 audit_event 的 append-only 是刻意区分的。
-- =============================================================================

CREATE TABLE IF NOT EXISTS audit_event (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT, -- 全局顺序号（跨 run 连续递增）
    ts         TEXT    NOT NULL,                  -- ISO8601 UTC 时间戳
    event_type TEXT    NOT NULL
               CHECK (event_type IN (
                   'SIGNAL', 'ORDER_SUBMIT', 'ORDER_FILL', 'ORDER_REJECT',
                   'ORDER_CANCEL', 'POSITION_CHANGE', 'CASH_CHANGE',
                   'RISK_ACTION', 'SNAPSHOT', 'PARAM_CHANGE')),
    run_id     TEXT    NOT NULL,                  -- 关联哪一次模拟运行
    payload    TEXT    NOT NULL                   -- JSON 事件明细
);

-- 按 run 取事件（重放走这条）：run_id + seq
CREATE INDEX IF NOT EXISTS idx_audit_event_run ON audit_event(run_id, seq);
-- 按类型普查（例如「有多少笔拒单」「有没有 ILLEGAL_TRANSITION」）
CREATE INDEX IF NOT EXISTS idx_audit_event_type ON audit_event(event_type, seq);
-- 按时间普查（人工核对时用）
CREATE INDEX IF NOT EXISTS idx_audit_event_ts ON audit_event(ts);

CREATE TABLE IF NOT EXISTS audit_verify (
    run_id        TEXT PRIMARY KEY,               -- 被校验的模拟运行
    verified_at   TEXT    NOT NULL,               -- 校验时刻（ISO8601 UTC）
    audit_version TEXT    NOT NULL,               -- 本层版本号
    event_count   INTEGER NOT NULL,               -- 该 run 的事件条数
    passed        INTEGER NOT NULL,               -- 1 = 六项全过（账实一致）；0 = 异常
    fail_count    INTEGER NOT NULL,               -- 没过几项
    replayed_cash REAL    NOT NULL,               -- 从账本重放出来的终态现金
    end_cash      REAL    NOT NULL,               -- simulation_run 记的终态现金
    checks_json   TEXT    NOT NULL,               -- 六项逐项结果（JSON 数组）
    detail        TEXT                            -- 人话摘要（异常时写清哪几项不过）
);
