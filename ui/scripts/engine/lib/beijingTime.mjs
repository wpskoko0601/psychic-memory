/**
 * scripts/engine/lib/beijingTime.mjs —— 引擎与服务侧统一北京时间（UTC+8，无夏令时）工具
 *
 * 【为什么不能用 Date.prototype.getFullYear / getHours / setHours】
 *   引擎调度表（engine.config.json: "timezone": "Asia/Shanghai"）全部按北京时间定义。
 *   当服务运行在 UTC / America/Los_Angeles 等非 +08:00 主机时，本地 getter 会偏移 8~16 小时，
 *   导致 09:26 竞价、15:45 估值、17:05 日更守门全部错位甚至跨日。
 *   全部统一加 +8h 后按 UTC 分量读取，结果在任何主机时区下完全一致。
 */

const BJ_OFFSET_MS = 8 * 3600 * 1000;
const pad2 = (n) => String(n).padStart(2, '0');

function shifted(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return null;
  return new Date(dt.getTime() + BJ_OFFSET_MS);
}

/** YYYY-MM-DD（北京时间） */
export function beijingYmd(d = new Date()) {
  const s = shifted(d);
  if (!s) return '';
  return s.getUTCFullYear() + '-' + pad2(s.getUTCMonth() + 1) + '-' + pad2(s.getUTCDate());
}

/** HH:MM（北京时间） */
export function beijingHhmm(d = new Date()) {
  const s = shifted(d);
  if (!s) return '';
  return pad2(s.getUTCHours()) + ':' + pad2(s.getUTCMinutes());
}

/** 当日秒数 0..86399（北京时间） */
export function beijingSecOfDay(d = new Date()) {
  const s = shifted(d);
  if (!s) return NaN;
  return s.getUTCHours() * 3600 + s.getUTCMinutes() * 60 + s.getUTCSeconds();
}

/** 北京时间周几（0=周日 .. 6=周六） */
export function beijingWeekday(d = new Date()) {
  const s = shifted(d);
  return s ? s.getUTCDay() : NaN;
}

/** 北京时间年份 */
export function beijingYear(d = new Date()) {
  const s = shifted(d);
  return s ? s.getUTCFullYear() : NaN;
}

/** 构造与 `day` 同一北京自然日的 `HH:MM:00+08:00` 时刻 */
export function beijingAt(day, hhmm) {
  const s = shifted(day);
  if (!s) return new Date(NaN);
  const parts = String(hhmm).split(':').map(Number);
  const h = Number.isFinite(parts[0]) ? parts[0] : 0;
  const m = Number.isFinite(parts[1]) ? parts[1] : 0;
  return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate(), h, m, 0, 0) - BJ_OFFSET_MS);
}

/** YYYY-MM-DD HH:mm:ss（北京时间，用于引擎/守门日志） */
export function beijingStamp(d = new Date()) {
  const s = shifted(d);
  if (!s) return '';
  return (
    s.getUTCFullYear() +
    '-' +
    pad2(s.getUTCMonth() + 1) +
    '-' +
    pad2(s.getUTCDate()) +
    ' ' +
    pad2(s.getUTCHours()) +
    ':' +
    pad2(s.getUTCMinutes()) +
    ':' +
    pad2(s.getUTCSeconds())
  );
}

/** 解析仿真时钟：不带时区后缀的 ISO 时间一律按 +08:00（北京时间）解释 */
export function parseBeijingClock(raw) {
  const s = String(raw || '').trim();
  if (!s) return new Date(NaN);
  const hasTz = /(Z|[+-]\d{2}:?\d{2})$/i.test(s);
  return new Date(hasTz ? s : s + '+08:00');
}
