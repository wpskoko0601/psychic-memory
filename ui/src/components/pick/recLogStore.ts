/* 荐股记录（localStorage 持久化，用于跟踪验证）—— 自 RecommendTab 拆出（P2-4，2026-10-23）。
 * 只搬代码不改行为：键名、双存储惯例、回退自愈逻辑逐字保留。 */
import { LOG_MAX } from '../../lib/paramLock';

export interface RecLogItem {
  code: string;
  name: string;
  price: number; // 荐股时参考进场价
  tag: string;
  reason: string;
  idx?: number; // 荐股时上证指数点位（用于跑赢大盘对照）
}
export interface RecLog {
  id: string;
  time: number;
  items: RecLogItem[];
  /**
   * 随机对照票（2026-10-06 加）：荐股那一刻从同一候选池里闭眼抽的同样只数。
   * 【为什么存下来而不是事后现抽】事后抽 = 看着结果挑对照票，留出作弊空间。
   * 荐股当下同时抽、同时落盘 → 对照组在结果出来之前就已固定。口径见 lib/randomControl.ts。
   * ⚠️ 老记录没有这一项 → 无法回溯对照（界面会说明有多少批没存）。
   */
  ctrl?: string[];
  /** 抽对照票时的候选池大小（只为让用户知道"是多大一个池子里抽的"） */
  poolSize?: number;
}
const LOG_KEY = 'ss_recommend_logs';
/* 本机保留的荐股批次数上限（LOG_MAX）与自动跟踪只数（TOP_N）已迁到 `src/lib/paramLock.ts` ——
 * 受锁参数必须能被「参数登记簿」读到，而组件与登记簿互相 import 会成环。 */

/* 备份 key（2026-10-14 加）：与自选股（`stock-scanner-watchlist` + `-bak`）同一套双存储惯例。
 * 【为什么需要】荐股记录是**成绩单的唯一数据源**，而 localStorage 会被配额清理 / 无痕模式 /
 *   浏览器存储策略抹掉，且配额不足时 setItem 抛异常早已被静默吞掉（本项目真实发生过：
 *   LOG_MAX 从 20 放宽之前，记录在攒够样本前就被顶掉，损失无人察觉）。
 *   主 key 一旦丢了，整段战绩凭空消失 —— 留一份可回退。
 * ⚠️ 只**加**备份，不动主 key 的读写语义：采集脚本（forward-auto）与探针
 *   （probe-settle-ledger / probe-rand-e2e / probe-holiday-noauto）读的都是主 key，动它等于断链。 */
const LOG_BAK_KEY = 'ss_recommend_logs_bak';

export function loadLogs(): RecLog[] {
  const read = (k: string): RecLog[] => {
    try {
      const raw = localStorage.getItem(k);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  };
  const main = read(LOG_KEY);
  if (main.length > 0) return main;
  // 主 key 空或损坏 → 回退备份，并把它写回主 key（自愈，免得下次又只剩一半）
  const bak = read(LOG_BAK_KEY);
  if (bak.length > 0) saveLogs(bak);
  return bak;
}
export function saveLogs(logs: RecLog[], opts: { force?: boolean } = {}) {
  /* 【2026-10-27 事故防护】变少的写入一律拒绝，除非显式 force。
   * 事故现场：冰点期补记分支 `saveLogs([empty, ...loadLogs()])`，若 loadLogs() 那一
   *   刻读不到（返回 []），写进去就是「1 条空记录」——43 批真实记录连同 _bak 备份一起
   *   被覆盖。备份与主 key 同源同写，所以双存储保护在这里等于没有。
   * 兜底口径：荐股记录只追加、不缩减；新数组比现有少 ⇒ 判为「读取异常导致的降级写入」，
   *   直接丢弃并告警，保住原数据。真要清空必须显式传 force。 */
  if (!opts.force) {
    let prev = 0;
    try {
      const raw = localStorage.getItem(LOG_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) prev = arr.length;
      }
    } catch {
      prev = 0;
    }
    if (prev > 0 && logs.length < prev) {
      try {
        console.warn(
          '[recLogStore] 拒绝降级写入：现有 ' + prev + ' 批 → 新 ' + logs.length + ' 批（疑似读取异常，已丢弃，原数据保留）'
        );
      } catch {
        /* 静默 */
      }
      return;
    }
  }
  const payload = JSON.stringify(logs.slice(0, LOG_MAX));
  try {
    localStorage.setItem(LOG_KEY, payload);
  } catch {
    /* 存储不可用时静默 */
  }
  try {
    localStorage.setItem(LOG_BAK_KEY, payload);
  } catch {
    /* 备份写失败不影响主流程（例如配额已满时两份都写不进） */
  }
}
