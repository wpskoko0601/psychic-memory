-- ============================================================================
-- 量化系统 · 时序哨兵留痕表（timing-schema 0.2.0）
-- 数据库：SQLite 3.x，与主库共用同一个库文件（默认 data/quant_data.db）
--
-- 为什么要有这张表：as-of 契约的守卫分**两层**（Q8，2026-10-16 定）——
--   · runtime：决策入口只比每只票**最后一根** K 线（快，不拖慢回测 / 模拟）；
--   · sweep  ：每日收盘**逐根全量**扫一遍（慢，但不漏「最后一根 ≤T、
--              中间夹了一根 T+1」这种乱序夹带的越界 K 线）。
-- 两层的结论都落在这里：谁、什么时候、扫了什么、逐根比了多少根、有没有问题。
-- 「两层都留痕」不是口号 —— 没有留痕的检查，事后无法自证跑过。
--
-- append-only：只 INSERT，不 UPDATE / DELETE（与审计账本同一纪律）。
-- 本表只**新增**，不动任何既有表结构。
-- ============================================================================

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS timing_guard_log (
    seq           INTEGER PRIMARY KEY AUTOINCREMENT,  -- 全局顺序号
    ts            TEXT    NOT NULL,                   -- ISO8601 UTC 时间戳
    layer         TEXT    NOT NULL
                  CHECK (layer IN ('runtime', 'sweep')),  -- 哪一层上的检查
    scope         TEXT    NOT NULL,                   -- 检查范围（运行编号 / 回测区间 / 全库）
    decision_days INTEGER NOT NULL DEFAULT 0,         -- 涉及多少个决策日
    checked_bars  INTEGER NOT NULL DEFAULT 0,         -- 逐根比对过多少根 K 线
    passed        INTEGER NOT NULL CHECK (passed IN (0, 1)),  -- 1 = 全部合规
    violations    INTEGER NOT NULL DEFAULT 0,         -- 越界条数（passed=0 时 > 0）
    detail        TEXT                                -- 人话摘要；违规时逐条列出
);
CREATE INDEX IF NOT EXISTS idx_timing_log_layer ON timing_guard_log (layer, ts DESC);
CREATE INDEX IF NOT EXISTS idx_timing_log_ts    ON timing_guard_log (ts DESC);
