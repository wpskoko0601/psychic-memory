-- ============================================================================
-- 量化系统 · 参数网格建表 SQL（版本号见 grid.GRID_VERSION）
-- 数据库：SQLite 3.x，与全项目共用同一个库文件（默认 data/quant_data.db）
--
-- 设计要点：
--   1) 一行 = 「一次网格运行」里的一个参数组合。
--      同一个 grid_id 下的若干行构成这次网格的完整 train 表。
--   2) grid_id 由输入指纹推导（参数网格 + 交易日区间 + train_frac + rank 指标 +
--      版本号），同输入重跑只复用不新增 —— 与 signal_backtest_run 同一套纪律。
--   3) **样本外切分**：train 段用来挑参数，test 段只用来验一次。
--      因此 train 指标列**每行都有**，test 指标列**只有最佳行有值**，
--      其余行 test_* 一律 NULL —— 「test 只看了一次」这件事在库里看得见。
--   4) 八项标量指标（九项里去掉 equity —— 它是逐日序列，落不进单行）。
--      指标在数学上无定义时（样本不足 / 零波动）落 NULL，不硬凑数。
--      列名与 signal_backtest_run / simulation_run 的同名同义（组合口径），
--      **不是**逐笔口径 —— 逐笔胜率叫 win_rate，组合口径胜率叫 win_rate_daily。
--   5) 全部语句带 IF NOT EXISTS，幂等：重复执行不报错、不清数据。
--      本表是第五批·批3 新增（主库表数 27 → 28），不动任何既有表。
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ----------------------------------------------------------------------------
-- 表：param_grid_run —— 一次参数网格运行的逐组合结果
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS param_grid_run (
    grid_id              TEXT NOT NULL,            -- 形如 pg-<起始日>-<结束日>-<指纹前12位>
    combo_index          INTEGER NOT NULL,         -- 参数组合序号（0 起，按「参数名 sorted + product」顺序）
    rank_order           INTEGER NOT NULL,         -- 按 train 的 rank 指标排出的名次（0 = 第一名；同分按 combo_index）
                                                   -- 「全表按 train 指标降序」这件事在库里是**显式可查**的，
                                                   -- 不依赖行的物理顺序（那属于 SQLite 的实现细节）
    is_best              INTEGER NOT NULL DEFAULT 0,  -- 1 = train rank 第一名（同一 grid_id 内唯一）
    params_json          TEXT NOT NULL,            -- 该组合的参数（JSON，保留原生类型：int 仍是 int）
    rank_key             TEXT NOT NULL,            -- 排序依据（sharpe / annual_return / win_rate_daily）
    rank_value           REAL,                     -- train 上该指标的取值（排序依据，无定义时空）
    train_frac           REAL NOT NULL,            -- train 占全部交易日的比例（开区间 (0,1)）
    train_start          TEXT NOT NULL,            -- train 区间首个交易日
    train_end            TEXT NOT NULL,            -- train 区间末个交易日
    test_start           TEXT,                     -- test 区间首个交易日（样本外）
    test_end             TEXT,                     -- test 区间末个交易日
    n_days               INTEGER NOT NULL,         -- 切分用的交易日总数
    n_train              INTEGER NOT NULL,         -- train 段交易日数 = int(train_frac × n_days)
    n_test               INTEGER NOT NULL,         -- test 段交易日数 = n_days − n_train
    created_at           TEXT NOT NULL,            -- 本行首次写入时间（同 grid_id 重跑不覆盖）
    grid_version         TEXT NOT NULL,            -- 网格层版本，如 grid-0.1.0
    -- ---- train 段指标（组合口径，八项标量）----
    train_total_return   REAL,
    train_annual_return  REAL,
    train_max_drawdown   REAL,
    train_sharpe         REAL,
    train_win_rate_daily REAL,                     -- 组合日收益口径胜率（不是逐笔 win_rate）
    train_turnover_total REAL,
    train_turnover_annual REAL,
    train_n_days         INTEGER,
    -- ---- test 段指标（同一套八项；**只有最佳行非 NULL**，其余行全空）----
    test_total_return    REAL,
    test_annual_return   REAL,
    test_max_drawdown    REAL,
    test_sharpe          REAL,
    test_win_rate_daily  REAL,
    test_turnover_total  REAL,
    test_turnover_annual REAL,
    test_n_days          INTEGER,
    note                 TEXT,
    PRIMARY KEY (grid_id, combo_index)
);
CREATE INDEX IF NOT EXISTS idx_grid_run_created ON param_grid_run (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_grid_run_best ON param_grid_run (grid_id, is_best);
