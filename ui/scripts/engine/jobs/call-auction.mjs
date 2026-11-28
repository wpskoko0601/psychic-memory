/**
 * scripts/engine/jobs/call-auction.mjs —— 竞价快照（卡103 · P1；每日 09:26）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【这个 job 补的是哪个洞】
 *   旧版靠页面"到点自己抓"（`src/App.tsx` 的 useEffect）：**页面没开就没有快照**。
 *   现在 09:26 由本进程抓，页面只读 —— 关掉浏览器，历史时间轴上照样有今天这一格。
 *
 * 【时间窗是硬判据，不是提示】
 *   纯竞价额只在 **09:25:00 ~ 09:30:10** 成立；出了窗口，`amount` 里已经掺进连续竞价成交，
 *   拿它当"竞价额"就是数错了（卡101 第7项修过的正是这个）。所以：
 *     · 到点时（09:26）抓 → 若干秒内完成，落在窗口内 ⇒ `pureAuction = true`；
 *     · 引擎休眠到 09:35 才被拉起补跑 ⇒ **直接抛错**，记 error、页面红字，
 *       不写一张"看起来正常、其实是 9:35 成交额"的快照。
 *   ⇒ 宁可缺席可见，不许脏数入库。
 *
 * 【判据一份（I2）】
 *   计数与档位全部来自 `ctx.core`（= src/engine-core → src/lib/callAuction.ts 原样打包），
 *   本文件不写任何阈值；放量倍数的基线取自家里的 `hist.json`（引擎自己的历史，不读 localStorage）。
 *
 * 【产物】
 *   engine-data/jobs/call-auction/<date>.json   当日快照（结构与页面 `CallAuctionSnapshot` 一致）
 *   engine-data/jobs/call-auction/hist.json     近 10 个交易日（数组，升序）—— 页面直接读这个
 * ═══════════════════════════════════════════════════════════════════════
 */
import fs from 'node:fs';
import path from 'node:path';
import { fetchAllQuotes, toAuctionQuotes } from '../lib/quotes.mjs';

/** 与页面 `callAuctionStore.HIST_MAX` 同一个数（10 个交易日） */
const HIST_MAX = 10;

/** 纯竞价窗口：下界 09:25:00（第一笔集合竞价成交开始报单）、上界 09:30:10（连续竞价已开始） */
const WINDOW_START_SEC = 9 * 3600 + 25 * 60;
/** 纯竞价窗口（与 `buildSnapshot` 判 `pureAuction` 的上界同一口径：09:30:10） */
const WINDOW_END_SEC = 9 * 3600 + 30 * 60 + 10;

function secOfDay(d) {
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

function readHist(jobDir) {
  const p = path.join(jobDir, 'hist.json');
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(v) ? v.filter((s) => s && typeof s.date === 'string') : [];
  } catch {
    return [];
  }
}

function yi(n) {
  if (!Number.isFinite(n) || n <= 0) return '未取到';
  return (n / 1e8).toFixed(1) + '亿';
}

export async function run(ctx) {
  const core = ctx.core;
  const now = ctx.now;

  /* ① 交易日闸：非交易日抓到的开盘价是上一交易日的旧值（抓了会脏历史） */
  if (!core.isTradingDay(now)) return { digest: '非交易日跳过' };

  /* ② 窗口闸：出窗就**如实缺席**，不写脏数（见文件头「时间窗是硬判据」）
     ⚠️ 卡098 活6 补的下界：早于 09:25 抓到的 `amount` 是上一交易日的累计成交额（还没开始集合竞价），
        拿它当"今日竞价额"同样是脏数 —— 旧版只卡了上界，这是一条真实的缺口。 */
  const sod = secOfDay(now);
  if (sod < WINDOW_START_SEC) {
    return {
      absent: true,
      reason: '未进纯竞价窗口（09:25:00 前），此刻拿不到今日竞价额 —— 本日不落快照'
    };
  }
  if (sod > WINDOW_END_SEC) {
    return {
      absent: true,
      reason: '已过纯竞价窗口（09:30:10），此刻的成交额含连续竞价成交 —— 本日不落快照，避免脏数据入历史'
    };
  }

  /* ③ 取全市场行情（解析口径来自 core，取数在此适配） */
  const { map, stats } = await fetchAllQuotes(core, { log: ctx.log });
  ctx.log('行情 ' + stats.quoted + '/' + stats.total + ' 只（覆盖 ' + (stats.coverage * 100).toFixed(1) +
    '%，失败批次 ' + stats.failedBatches + '，重试 ' + stats.retried + '）');

  /* ④ 计数 + 档位：一行都不自己算 */
  const quotes = toAuctionQuotes(map);
  const counts = core.computeAuctionCounts(quotes);

  /* ⑤ 放量倍数基线：取自家里的历史（不含今日），最多 5 个交易日 */
  const hist = readHist(ctx.jobDir);
  const baseAmounts = hist
    .filter((s) => s.date < ctx.date && Number.isFinite(s.callAmount) && s.callAmount > 0)
    .slice(-5)
    .map((s) => s.callAmount);

  const snap = core.buildSnapshot(counts, ctx.date, now.getTime(), baseAmounts, 'engine');

  /* ⑥ 落盘前的最后一道：`buildSnapshot` 按 capturedAt 判 pureAuction，
     判成 false 说明取数横跨了 09:30:10 —— 这张快照的比例是混的，宁可不写。
     （取数要 1~2s，09:30:09 起跑就会跨窗，只看入口时间戳挡不住这种情况。） */
  if (!snap.pureAuction) {
    return { absent: true, reason: '取数跨过 09:30:10，这张快照的比例已混入连续竞价 —— 本日不落快照' };
  }

  /* ⑦ 落盘：先单日、再 hist（原子写由 scheduler 的 writeJson 负责） */
  ctx.writeJson(ctx.date + '.json', snap);
  const next = [...hist.filter((s) => s.date !== ctx.date), snap]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .slice(-HIST_MAX);
  ctx.writeJson('hist.json', next);

  /* ⑦.5 【2026-11-02 甲方：竞价不能只是摆设】逐只竞价报价留档
     聚合快照只回答「今天开盘情绪如何」，回答不了「名单里这几只能不能买到、站在什么位置」——
     而那正是开盘那一刻要做的决定。之前这 4936 条报价在算完家数后就扔了。
     现在按最小字段留一份（code/pct/open/prevClose/amount，约 250KB/天）：
       · 前端「今日荐股」据此标「竞价涨停（买不进）/高开 x%/低开 x%」；
       · 页面没开也不丢 —— 这正是引擎抓、页面读的分工。
     ⚠️ 只存事实（报价原值），不存任何结论、不参与选股，不进策略管线（E13 不变）。 */
  try {
    const rows = quotes
      .filter((q) => Number.isFinite(q.pct) && Number.isFinite(q.prevClose) && q.prevClose > 0)
      .map((q) => [q.code, Math.round(q.pct * 100) / 100, Math.round(q.open * 100) / 100,
                   Math.round(q.prevClose * 100) / 100, Math.round(q.amount || 0)]);
    ctx.writeJson(ctx.date + '-quotes.json', {
      date: ctx.date,
      at: now.getTime(),
      cols: ['code', 'pct', 'open', 'prevClose', 'amount'],
      rows
    });
    /* 只留最近 HIST_MAX 天，和 hist.json 同寿命（别让竞价报价无限堆） */
    const keep = new Set(next.map((s) => s.date + '-quotes.json'));
    for (const f of fs.readdirSync(ctx.jobDir)) {
      if (/-quotes\.json$/.test(f) && !keep.has(f)) {
        try { fs.unlinkSync(path.join(ctx.jobDir, f)); } catch { /* 删不掉不影响今天 */ }
      }
    }
  } catch (e) {
    ctx.log && ctx.log('逐只竞价报价留档失败（不影响聚合快照）：' + ((e && e.message) || e));
  }

  /* ⑧ 摘要：给人看的三个数（不含结论、不含建议） */
  const digest =
    '高开 ' + counts.upCount + ' · 低开 ' + counts.downCount + ' · 平 ' + counts.flatCount +
    ' · 额 ' + yi(counts.callAmount) + ' · 档位 ' + snap.regime +
    (snap.pureAuction ? '' : '（窗口外）');

  return { digest };
}
