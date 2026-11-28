// 自选股 + 荐股记录 的云端同步层
//
// 【设计原则：localStorage 仍是"真源"，云是"跨设备副本"】
//   本地读取永远先用 localStorage（离线可用、零延迟）；登录后把云端数据合并进来，
//   本地任何增删再异步推回云端。这样即使云不可用，应用行为与今天完全一致。
//
// 【合并策略：并集】登录拉取时，本地与云端取并集（同一只票只留一条）。
//   理由：用户可能在"未登录状态下加了票"，也可能在"另一台设备加了票"，两者都不能丢。
//   删除是例外——删除以本地为准（本地有 ss_watch_removed 记录，见 context.tsx 既有机制），
//   避免"云端旧数据把本地已删的票又并回来"。
//
// 【安全】所有读写都依赖云端的 RLS（owner_id = auth.uid()），前端**不传 owner_id**，
//   服务端自动按登录身份绑定。前端不做"是不是我的"这类判断（那只是显示逻辑，不是安全边界）。
import { cloud, cloudAvailable } from './cloud';

export interface WatchMetaRow {
  code: string;
  name?: string;
  addedAt?: number;
  addedPrice?: number;
  targetPct?: number;
}

/** 把毫秒时间戳转成 ISO（云端 TIMESTAMPTZ）；空值返回 null。 */
function toIso(ms?: number): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}
function fromIso(s?: string | null): number | undefined {
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

/** 当前是否已登录（决定要不要走云端）。任何异常一律当作"未登录"，不影响本地功能。 */
export async function isSignedIn(): Promise<boolean> {
  if (!cloudAvailable()) return false;
  try {
    const { data, error } = await cloud().auth.getSession();
    if (error) return false;
    return !!data;
  } catch {
    return false;
  }
}

/** 拉取云端自选股（未登录返回空数组，不抛错）。 */
export async function fetchCloudWatchlist(): Promise<WatchMetaRow[]> {
  if (!cloudAvailable()) return [];
  try {
    const { data, error } = await cloud().database
      .from('ss_watchlist')
      .select('code, name, joined_at, entry_price, target_gain, sort_order')
      .order('sort_order', { ascending: true });
    if (error || !Array.isArray(data)) return [];
    return data.map((r: Record<string, unknown>) => ({
      code: String(r.code),
      name: r.name ? String(r.name) : undefined,
      addedAt: fromIso(r.joined_at as string | null),
      addedPrice: typeof r.entry_price === 'number' ? r.entry_price : undefined,
      targetPct: typeof r.target_gain === 'number' ? r.target_gain : undefined
    }));
  } catch {
    return [];
  }
}

/**
 * 把本地自选股整体推送到云端（upsert：有则更新、无则插入）。
 * 【为什么是整体推送而不是逐条 diff】自选股体量小（几十只），整体 upsert 最简单、最不容易错；
 *   order 用数组下标保证顺序一致。删除走 removeCloudWatch（单独调用），不在这里做。
 */
export async function pushCloudWatchlist(rows: WatchMetaRow[]): Promise<boolean> {
  if (!cloudAvailable() || rows.length === 0) return false;
  try {
    const payload = rows.map((r, i) => ({
      code: r.code,
      name: r.name ?? null,
      sort_order: i,
      joined_at: toIso(r.addedAt),
      entry_price: typeof r.addedPrice === 'number' ? r.addedPrice : null,
      target_gain: typeof r.targetPct === 'number' ? r.targetPct : null,
      updated_at: new Date().toISOString()
      // 注意：不传 owner_id —— 由 DEFAULT auth.uid() 填，前端传会被 RLS 拒
    }));
    const { error } = await cloud().database
      .from('ss_watchlist')
      .upsert(payload, { onConflict: 'owner_id,code' });
    return !error;
  } catch {
    return false;
  }
}

/** 删除云端某只自选股（本地删除后调用；未登录/失败静默，不影响本地）。 */
export async function removeCloudWatch(code: string): Promise<boolean> {
  if (!cloudAvailable()) return false;
  let lastErr: unknown;
  // 【2026-10-31 补重试】原实现是静默 fire-and-forget，网络抖动/未登录瞬间失败就直接吞掉，
  // 导致云端残留死票，下次「本地 ∪ 云端」并集把已移除的票复活成垃圾。这里最多重试 3 次。
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { error } = await cloud().database.from('ss_watchlist').delete().eq('code', code);
      if (!error) return true;
      lastErr = error;
    } catch (e) {
      lastErr = e;
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  console.warn('[云端自选] 删除失败(已重试3次):', code, lastErr);
  return false;
}

/** 拉取云端荐股记录（未登录返回空数组）。 */
export async function fetchCloudRecLogs(): Promise<unknown[]> {
  if (!cloudAvailable()) return [];
  try {
    const { data, error } = await cloud().database
      .from('ss_recommend_logs')
      .select('log_date, payload')
      .order('log_date', { ascending: false })
      .limit(30);
    if (error || !Array.isArray(data)) return [];
    return data.map((r: Record<string, unknown>) => r.payload).filter(Boolean);
  } catch {
    return [];
  }
}

/** 推送一条荐股记录（按 日期+code 去重 upsert）。 */
export async function pushCloudRecLogs(logs: { id: string; time: number; items: { code: string; name: string }[] }[]): Promise<boolean> {
  if (!cloudAvailable() || logs.length === 0) return false;
  try {
    const rows: Record<string, unknown>[] = [];
    for (const log of logs) {
      const d = new Date(log.time);
      const logDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      for (const it of log.items) {
        rows.push({ log_date: logDate, code: it.code, name: it.name ?? null, payload: log });
      }
    }
    if (rows.length === 0) return false;
    const { error } = await cloud().database
      .from('ss_recommend_logs')
      .upsert(rows, { onConflict: 'owner_id,log_date,code' });
    return !error;
  } catch {
    return false;
  }
}
