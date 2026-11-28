-- ============================================================================
-- 量化系统 · 数据层建表 SQL
-- 对应《个人量化交易系统落地方案》副标题「从『能选股』走到『敢下单』」第 3.1 节
--   · 步骤 1：交易日历表        -> trade_calendar
--   · 步骤 6：每日数据快照(版本化) -> data_snapshot / snapshot_manifest / artifact_snapshot_link
-- 数据库：SQLite 3.x（Python 标准库 sqlite3 自带，无需额外安装）
-- 说明：
--   1) 本文件是数据层 DDL 的唯一权威来源。trade_calendar.py 启动时会优先读取本文件；
--      文件缺失时退回模块内置的最小副本（见 trade_calendar.py 的 EMBEDDED_SCHEMA_SQL）。
--   2) 幂等：全部语句带 IF NOT EXISTS，重复执行不会报错、不会清空数据。
--   3) 「唯一约束兜底」：日期唯一、快照版本唯一、快照内条目唯一，均由数据库约束保证，
--      不只依赖 Python 侧的 if 判断。
--   4) 所有日期一律使用 TEXT 类型，格式严格为 'YYYY-MM-DD'（自然日）或 'YYYYMMDD-HHMMSS'（快照版本号），
--      便于按字典序比较与索引，也避免不同机器上的时区/精度差异。
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ----------------------------------------------------------------------------
-- 表 1：trade_calendar —— 交易日历（方案 3.1 步骤 1）
-- 一行 = 一个自然日；是否开市由数据源同步得来，禁止手工修改（见 接入说明.md）。
-- 每条记录自带前一交易日 / 后一交易日，任何日期推算都查这张表，不做「自然日加减」。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS trade_calendar (
    exchange        TEXT    NOT NULL DEFAULT 'SSE',
    cal_date        TEXT    NOT NULL,
    is_open         INTEGER NOT NULL CHECK (is_open IN (0, 1)),
    prev_trade_date TEXT,
    next_trade_date TEXT,
    source          TEXT    NOT NULL,
    synced_at       TEXT    NOT NULL,
    PRIMARY KEY (exchange, cal_date),
    -- 日历表只从数据源同步：日期格式必须在数据库层就写死，防止手工写入脏值
    CHECK (cal_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    CHECK (is_open = 0 OR (prev_trade_date IS NULL OR prev_trade_date <> cal_date)),
    CHECK (is_open = 0 OR (next_trade_date IS NULL OR next_trade_date <> cal_date))
) WITHOUT ROWID;

-- 按「交易日 + 日期」取数，是最常用的查询路径
CREATE INDEX IF NOT EXISTS idx_trade_calendar_open_date
    ON trade_calendar (exchange, is_open, cal_date);

-- 沿着 prev / next 链接回溯或前推相邻交易日
CREATE INDEX IF NOT EXISTS idx_trade_calendar_prev
    ON trade_calendar (exchange, prev_trade_date);
CREATE INDEX IF NOT EXISTS idx_trade_calendar_next
    ON trade_calendar (exchange, next_trade_date);

-- ----------------------------------------------------------------------------
-- 表 2：data_snapshot —— 每日数据快照主表（方案 3.1 步骤 6）
-- 一行 = 一个数据版本；版本号 snapshot_id = 交易日 + 拉取时间（YYYYMMDD-HHMMSS）。
-- 同一交易日可以存在多个版本（当天反复重跑就会产生新版本），这是刻意设计：
-- 版本只增不改，「那天的名单用哪一版数据算的」永远可回溯。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS data_snapshot (
    snapshot_id     TEXT    PRIMARY KEY,
    trade_date      TEXT    NOT NULL,
    captured_at     TEXT    NOT NULL,   -- ISO8601 带 +08:00 偏移，例如 2026-10-08T15:30:12+08:00
    source          TEXT    NOT NULL,   -- 数据来源标识，例如 akshare:stock_zh_a_hist / local-cache
    item_count      INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
    row_count       INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    checksum        TEXT    NOT NULL,   -- 清单指纹，用于「内容相同则复用版本」与复现校验
    blob_root       TEXT,               -- 载荷落盘时的快照根目录（storage 模式为 file 时使用）
    note            TEXT,
    created_at      TEXT    NOT NULL,
    -- 同一交易日 + 同一拉取时刻只允许一个版本：更新脚本连跑两次命中此约束，行数不变
    UNIQUE (trade_date, captured_at),
    CHECK (trade_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    CHECK (snapshot_id GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]')
);

CREATE INDEX IF NOT EXISTS idx_data_snapshot_trade_date
    ON data_snapshot (trade_date, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_snapshot_checksum
    ON data_snapshot (trade_date, checksum);

-- ----------------------------------------------------------------------------
-- 表 3：snapshot_manifest —— 快照清单表：「这一版里有什么」
-- payload_encoding 三种取值：
--   inline      —— payload 列直接存 UTF-8 文本（体积小的载荷，可完全自包含复现）
--   file:<相对>  —— 载荷落盘到 <blob_root>/<snapshot_id>/<相对>，payload 列存相对路径
--   source-ref  —— 只在原始文件仍存在时可复现，payload 列存原始路径（不复制字节）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS snapshot_manifest (
    snapshot_id      TEXT    NOT NULL,
    item_key         TEXT    NOT NULL,   -- 例如 universe:all_a / kline:600519.SH
    item_type        TEXT    NOT NULL DEFAULT 'generic',  -- universe / kline / factor / raw
    payload_encoding TEXT    NOT NULL,
    payload          TEXT    NOT NULL,
    payload_hash     TEXT    NOT NULL,   -- sha256，复现时逐项比对
    byte_size        INTEGER NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
    row_count        INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    source_ref       TEXT,               -- 原始文件路径，便于追溯「这份数据是哪儿来的」
    created_at       TEXT    NOT NULL,
    PRIMARY KEY (snapshot_id, item_key),
    FOREIGN KEY (snapshot_id) REFERENCES data_snapshot (snapshot_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_snapshot_manifest_type
    ON snapshot_manifest (item_type, snapshot_id);
CREATE INDEX IF NOT EXISTS idx_snapshot_manifest_hash
    ON snapshot_manifest (payload_hash);

-- ----------------------------------------------------------------------------
-- 表 4：artifact_snapshot_link —— 下游产物 ↔ 数据版本 的绑定表
-- 「名单」这类下游产物在生成时登记自己用了哪一版数据；
-- 三天后回头问「那天的名单是用哪版数据算出来的」，查这张表即可。
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS artifact_snapshot_link (
    artifact_id     TEXT NOT NULL,   -- 例如 list:20261008 / signal:20261008
    snapshot_id     TEXT NOT NULL,
    linked_at       TEXT NOT NULL,
    note            TEXT,
    PRIMARY KEY (artifact_id, snapshot_id),
    FOREIGN KEY (snapshot_id) REFERENCES data_snapshot (snapshot_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_artifact_link_snapshot
    ON artifact_snapshot_link (snapshot_id);

-- ----------------------------------------------------------------------------
-- 表 5：data_layer_meta —— 元信息（模式版本等），便于以后平滑加字段
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS data_layer_meta (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

INSERT INTO data_layer_meta (key, value, updated_at)
VALUES ('schema_version', '1.0.0', datetime('now'))
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
