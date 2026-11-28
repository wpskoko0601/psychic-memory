-- =============================================================================
-- 订单状态机 · 建表 SQL（幂等：重复执行不会报错）。第二批新增。
--
-- 一张表：
--   order_status  每个订单当前处于什么状态 + 最后一次迁移的时刻与次数
--
-- ⚠️ 边界声明（与第一批同一套规矩）：
--   · 只**新增**表，主库既有表（尤其 portfolio_order）的列一句 ALTER 都没有。
--     为什么不在 portfolio_order 上加 status 列：那要改既有表结构，撞红线；
--     而且订单状态是「运行期状态」，与「计划期下单清单」是两回事，分表更干净。
--   · 本表**唯一的写入口**是 order_state.set_order_status()，
--     全项目没有第二个函数能改这里的 status（自检 B9 全仓扫描守着）。
--   · 合法迁移表（唯一事实）写在 order_state.LEGAL_TRANSITIONS 里，不在这份 SQL 里
--     —— 迁移规则要能被代码 import，写进 SQL 就变成第二份拷贝，迟早漂。
-- =============================================================================

CREATE TABLE IF NOT EXISTS order_status (
    order_key  TEXT PRIMARY KEY,        -- 订单唯一键：plan_id|code|side
    plan_id    TEXT NOT NULL,           -- 来自哪份组合计划
    code       TEXT NOT NULL,           -- 标的代码
    side       TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    status     TEXT NOT NULL
               CHECK (status IN ('PENDING', 'FILLED', 'CANCELLED', 'REJECTED')),
    updated_at TEXT NOT NULL,           -- 最后一次迁移时刻（ISO8601 UTC）
    revision   INTEGER NOT NULL DEFAULT 0  -- 成功迁移过几次（0 = 刚建还是 PENDING）
);

CREATE INDEX IF NOT EXISTS idx_order_status_status ON order_status(status);
CREATE INDEX IF NOT EXISTS idx_order_status_plan ON order_status(plan_id);
