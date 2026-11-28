/**
 * src/lib/engineCallAuction.ts —— 把**引擎抓的**竞价快照读进页面视图（卡103 · P1）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么要这一个文件】
 *   卡103 方案 I1：删掉"页面开着才抓"的到点自抓分支 —— 09:26 那一刻页面没开，
 *   那天就没有竞价快照，历史时间轴上是个空格子。快照改由本机引擎定时抓、落盘、
 *   同步到 `engine/jobs/call-auction/`；页面只负责**把它读出来展示**。
 *
 * 【页面在这里只做三件事】
 *   ① fetch 引擎产物（同源相对路径，本地 8090 与线上静态站一致）；
 *   ② 校验结构（脏数据一条都不许进 store —— 见 importEngineSnapshots 的严格判据）；
 *   ③ 交给 store 的 `importEngineSnapshots`（只补缺、不覆盖用户手动刷新的那张）。
 *
 * 【红线】
 *   · **零重算**：这里不算任何竞价数字、不碰阈值，档位是引擎按同一份 `regimeOfUpRatio` 算好的；
 *   · **不进策略管线（E13）**：只喂 `CallAuctionPanel` 的展示与历史时间轴；
 *   · **读不到就不读**：file:// 打开、引擎没装、产物不存在 ⇒ 静默返回 0，
 *     页面照旧显示"今日未抓取"，不伪造、不提示成故障（引擎缺席另有状态条负责）。
 * ═══════════════════════════════════════════════════════════════════════
 */
import { importEngineSnapshots } from './callAuctionStore';

/** 引擎落盘位置（scheduler 的 syncTargets 会把 engine-data/jobs/<id>/*.json 复制到各发布目录） */
const ENGINE_HIST_URL = 'engine/jobs/call-auction/hist.json';

/**
 * 拉一次引擎快照并并入页面 store。
 * @returns 补进来的条数（0 = 没有新数据 / 读不到）
 */
export async function pullEngineCallAuction(timeoutMs = 4000): Promise<number> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(ENGINE_HIST_URL + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
    if (!r.ok) return 0;
    const j = await r.json();
    /* 引擎写的是数组；也容忍 `{ list: [...] }` 形态，免得将来加字段就得同步改页面 */
    const list = Array.isArray(j) ? j : Array.isArray(j?.list) ? j.list : null;
    if (!list) return 0;
    return importEngineSnapshots(list);
  } catch {
    /* 引擎没装 / file:// / 超时：这是预期内的"没有"，不是错误 */
    return 0;
  } finally {
    clearTimeout(timer);
  }
}
