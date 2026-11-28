// localStorage ⇄ 云端 的桥接：把"本机自选股"和"云端自选股"合成一份。
//
// 【为什么要这层桥】context.tsx 的自选股读写是纯 localStorage 的，逻辑复杂且经过多轮修补
//   （预置注入、15天剔除、破位剔除、镜像恢复）。这里**不改**那套逻辑，只在"进页面"和"登录"
//   两个时机做合并：拉云端 → 并集写回 localStorage → 由 context 的既有逻辑自然读出来。
//
// 【合并规则】
//   - 拉取：本地 ∪ 云端（并集，去重），保持"本地已有顺序在前、云端新票追加在后"。
//   - meta：同一只票，本地有 meta 用本地的（本机的加入价/时间更贴近用户实际），否则用云端的。
//   - 删除：由 context.tsx 的既有删除入口在删完后调用 removeCloudWatch（本地为准），
//     避免云端旧数据把已删的票并回来。
//
// 【全部 on-demand】未登录时不发任何请求；任何异常都静默（云是加分项，不能拖垮本地功能）。
import { cloudAvailable } from './cloud';
import { isSignedIn, fetchCloudWatchlist, pushCloudWatchlist, fetchCloudRecLogs, type WatchMetaRow } from './cloudSync';

const WATCH_KEY = 'stock-scanner-watchlist';
const WATCH_BAK_KEY = 'stock-scanner-watchlist-bak';
const WATCH_META_KEY = 'ss_watch_meta';

/** 读本地自选股代码（与 context.tsx 同一批 key；这里只读，不改）。 */
function readLocalCodes(): string[] {
  try {
    const parse = (raw: string | null): string[] | null => {
      if (!raw) return null;
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : null;
    };
    const main = parse(localStorage.getItem(WATCH_KEY));
    if (main && main.length) return main;
    const bak = parse(localStorage.getItem(WATCH_BAK_KEY));
    return bak && bak.length ? bak : [];
  } catch {
    return [];
  }
}

function readLocalMeta(): Record<string, { addedAt: number; addedPrice: number; targetPct: number }> {
  try {
    const v = JSON.parse(localStorage.getItem(WATCH_META_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function writeLocalCodes(codes: string[]) {
  const raw = JSON.stringify(codes);
  /* 【2026-10-27】-bak 以前是「同一份内容再写一遍」，那叫冗余写，不叫备份：
   *   主 key 被删能自愈，主 key **内容损坏**时 bak 一样坏（而损坏才是 localStorage 常见故障）。
   *   现在写新值之前先把**旧的**主值存进 bak —— 恢复的是上一份好数据，而不是同一份坏数据。 */
  try {
    const prev = localStorage.getItem(WATCH_KEY);
    if (prev && prev !== raw) localStorage.setItem(WATCH_BAK_KEY, prev);
  } catch {
    /* 配额满 / 隐私模式：宁可没有备份，也不能挡住主写入 */
  }
  try { localStorage.setItem(WATCH_KEY, raw); } catch { /* ignore */ }
}

function writeLocalMeta(m: Record<string, { addedAt: number; addedPrice: number; targetPct: number }>) {
  try { localStorage.setItem(WATCH_META_KEY, JSON.stringify(m)); } catch { /* ignore */ }
}

/** 把本地自选股（含 meta）整理成云端行格式。 */
function localToRows(codes: string[], meta: Record<string, { addedAt: number; addedPrice: number; targetPct: number }>): WatchMetaRow[] {
  return codes.map((code) => {
    const m = meta[code];
    return {
      code,
      addedAt: m?.addedAt,
      addedPrice: m?.addedPrice,
      targetPct: m?.targetPct
    };
  });
}

/**
 * 登录后 / 每次进入应用时调用：
 *   1. 拉云端自选股；
 *   2. 与本地做并集，写回 localStorage；
 *   3. 把合并结果整体推回云端（保证两边一致）。
 * 未登录时直接返回，不做任何请求。
 */
export async function syncAfterLogin(): Promise<{ merged: number }> {
  if (!cloudAvailable()) return { merged: 0 };
  if (!(await isSignedIn())) return { merged: 0 };

  const localCodes = readLocalCodes();
  const localMeta = readLocalMeta();
  const cloudRows = await fetchCloudWatchlist();

  // 并集：本地顺序优先，云端新增的追加到末尾
  const seen = new Set(localCodes);
  const mergedCodes = [...localCodes];
  const cloudMetaByCode: Record<string, WatchMetaRow> = {};
  for (const r of cloudRows) {
    cloudMetaByCode[r.code] = r;
    if (!seen.has(r.code)) { mergedCodes.push(r.code); seen.add(r.code); }
  }

  // meta 合并：本地优先
  const mergedMeta = { ...localMeta };
  for (const r of cloudRows) {
    if (!mergedMeta[r.code] && (r.addedAt || r.addedPrice)) {
      mergedMeta[r.code] = {
        addedAt: r.addedAt ?? Date.now(),
        addedPrice: r.addedPrice ?? 0,
        targetPct: r.targetPct ?? 15
      };
    }
  }

  writeLocalCodes(mergedCodes);
  writeLocalMeta(mergedMeta);

  // 推回云端（此时两边已一致；后续本地的增删会再单独推）
  await pushCloudWatchlist(localToRows(mergedCodes, mergedMeta));
  return { merged: mergedCodes.length };
}

/** 本地自选股变动后，异步推回云端（fire-and-forget；未登录静默）。 */
export async function pushLocalWatchlist(): Promise<void> {
  if (!cloudAvailable()) return;
  if (!(await isSignedIn())) return;
  const codes = readLocalCodes();
  const meta = readLocalMeta();
  await pushCloudWatchlist(localToRows(codes, meta));
}

/** 拉取云端荐股记录（仅返回数据，供上层合并；未登录返回空）。 */
export async function pullCloudRecLogs(): Promise<unknown[]> {
  if (!cloudAvailable()) return [];
  if (!(await isSignedIn())) return [];
  return fetchCloudRecLogs();
}

/** 删除云端某只自选股（context.tsx 的删除入口调用；未登录/失败静默）。
 *  【为什么必须调】pushCloudWatchlist 走的是 upsert（**只增不减**，且空清单直接 return false），
 *  所以「本地删了一只」若只 push 剩余清单，**云端那只还在** ⇒ 下次进页面
 *  syncAfterLogin 做「本地 ∪ 云端」并集，被删的票又回来了。
 *  ⇒ 删除必须本地、云端一起删（这条 2026-10-12 才补上，此前 removeCloudWatch 只有定义、没有调用点）。 */
export { removeCloudWatch } from './cloudSync';
