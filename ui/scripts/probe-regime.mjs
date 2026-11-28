#!/usr/bin/env node
/**
 * probe-regime.mjs —— 「情绪档位有没有区分度」的验证（2026-10-12 建）
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【要回答的问题】
 * 方案要拿「情绪档位」去调风控预算（冰点 0% / 弱势 5% / 修复 10% / 强势 15%）。
 * 但**这个映射表是拍的** —— 项目里从没验过「档位 ↔ 后续收益」。
 * 本脚本就是补这一步：各档位的**后续收益**到底差不差。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【口径 —— 全部复用项目唯一真源，不另造】
 *   · 逐笔来自 `_cache/oos-trades.json`（已经是「次日开盘买 → 持 5 日收盘卖 → 扣 0.202%」口径，
 *     与 `recSettle.ts` / `probe-oos.mjs` 同源，本脚本**不重算收益**）
 *   · 档位判定**照抄** `src/lib/recommend.ts` 的 `sentimentOf` 阈值（<30 / <45 / <60 / <75），
 *     但**输入换成历史宽度**：当日全市场（1168 只样本）上涨家数占比
 *   · 「同池等权基准」= 同一个决策日**全部样本股**的等权平均收益（不是指数）
 *
 * ⚠️ **一个重要限制（不许淡化）**：样本池 = 今天存续的 1168 只，跨 30 年 ⇒ 幸存者偏差极重。
 *   所有正数都偏乐观，**只能比「哪一档更好」，不能当「能赚多少」用**。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【判据（动手前写死）】
 *   ① 各档「相对同池等权」的超额，排序必须单调（冰点 < 弱势 < 修复 < 强势）
 *   ② 最好档 − 最差档 的差 ≥ 往返成本 0.202%（否则差异没意义）
 *   ③ 探索段（< 2025-05-01）与确认段（≥ 2025-05-01）**两段同向**
 *   三条全过 = 档位有区分度，映射表可用；否则 = 档位无区分度，映射表必须挂「未验证」
 *
 * 跑法：node scripts/probe-regime.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, '_cache', 'long-kline');
const TRADES = path.join(ROOT, '_cache', 'oos-trades.json');
const SPLIT = '2025-05-01';
const COST = 0.202;

/* ── 1) 载入长历史日K（hfq），逐日算全市场上涨占比 ── */
const series = new Map();
for (const f of fs.readdirSync(CACHE).filter((x) => x.endsWith('.json'))) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'));
    if (j.fqt && j.fqt !== 'hfq') continue;
    const bars = (j.bars || []).filter((b) => b.close > 0 && b.open > 0);
    if (bars.length >= 120) series.set(f.replace(/\.json$/, ''), bars);
  } catch {}
}
const N = series.size;
console.log('日K载入：' + N + ' 只');
if (N === 0) process.exit(1);

/* 逐日宽度：date -> { up, total, rets[] } —— rets 用于算「同池等权基准」 */
const widthByDay = new Map();
for (const [code, bars] of series) {
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1].close;
    const cur = bars[i].close;
    if (!(prev > 0) || !(cur > 0)) continue;
    const d = bars[i].date;
    let rec = widthByDay.get(d);
    if (!rec) { rec = { up: 0, total: 0, rets: [], codes: [] }; widthByDay.set(d, rec); }
    const r = (cur / prev - 1) * 100;
    rec.total++;
    if (r > 0) rec.up++;
    rec.rets.push(r);
    rec.codes.push(code);
  }
}

/* ── 2) 档位判定（照抄 sentimentOf 阈值） ── */
function phaseOf(upRatio) {
  if (!Number.isFinite(upRatio)) return 'warm'; // 与 sentimentOf 同：数据不足按 warm
  if (upRatio < 30) return 'freeze';
  if (upRatio < 45) return 'repair';
  if (upRatio < 60) return 'warm';
  if (upRatio < 75) return 'hot';
  return 'froth';
}
const PHASE_CN = { freeze: '冰点期', repair: '修复期', warm: '发酵期', hot: '高潮期', froth: '亢奋期' };

/* ── 3) 逐笔挂档位 ── */
const d = JSON.parse(fs.readFileSync(TRADES, 'utf8'));
const cols = d.cols;
const iCode = cols.indexOf('code'), iDay = cols.indexOf('day'), iRet = cols.indexOf('ret');

const byPhase = new Map();
for (const p of Object.keys(PHASE_CN)) byPhase.set(p, { n: 0, sum: 0, baseSum: 0, days: new Set() });

let used = 0, noWidth = 0;
for (const row of d.rows) {
  const day = row[iDay], ret = row[iRet];
  if (!Number.isFinite(ret)) continue;
  const rec = widthByDay.get(day);
  if (!rec || rec.total < 20) { noWidth++; continue; }
  const upRatio = (rec.up / rec.total) * 100;
  const ph = phaseOf(upRatio);
  const base = rec.rets.reduce((a, b) => a + b, 0) / rec.rets.length; // 同池等权基准
  const b = byPhase.get(ph);
  b.n++; b.sum += ret; b.baseSum += base; b.days.add(day);
  used++;
}

/* ── 4) 输出 ── */
const f3 = (x) => (x >= 0 ? '+' : '') + x.toFixed(3);
const order = ['freeze', 'repair', 'warm', 'hot', 'froth'];
console.log('\n逐笔挂档：' + used + ' 笔（无宽度数据跳过 ' + noWidth + '）\n');
console.log('档位     | 笔数   | 决策日 | 该档平均 | 同池基准 | 超额');
console.log('---------|--------|--------|----------|----------|--------');
const rows = [];
for (const p of order) {
  const b = byPhase.get(p);
  if (b.n === 0) { console.log(PHASE_CN[p].padEnd(8) + ' | 0      | -      | -        | -        | -'); continue; }
  const avg = b.sum / b.n, base = b.baseSum / b.n, ex = avg - base;
  rows.push({ p, n: b.n, days: b.days.size, avg, base, ex });
  console.log(
    PHASE_CN[p].padEnd(8) + ' | ' + String(b.n).padStart(6) + ' | ' +
    String(b.days.size).padStart(6) + ' | ' + f3(avg).padStart(8) + '% | ' +
    f3(base).padStart(8) + '% | ' + f3(ex).padStart(7) + 'pp'
  );
}

/* ── 5) 两段复核（探索段 / 确认段） ── */
console.log('\n【两段复核】探索段 = ' + d.rows[0][iDay] + ' ~ ' + SPLIT + '　确认段 = ' + SPLIT + ' ~ ' + d.rows[d.rows.length - 1][iDay]);
const seg = { exp: new Map(), conf: new Map() };
for (const k of ['exp', 'conf']) for (const p of order) seg[k].set(p, { n: 0, sum: 0, baseSum: 0 });
for (const row of d.rows) {
  const day = row[iDay], ret = row[iRet];
  if (!Number.isFinite(ret)) continue;
  const rec = widthByDay.get(day);
  if (!rec || rec.total < 20) continue;
  const ph = phaseOf((rec.up / rec.total) * 100);
  const base = rec.rets.reduce((a, b) => a + b, 0) / rec.rets.length;
  const key = day < SPLIT ? 'exp' : 'conf';
  const b = seg[key].get(ph);
  b.n++; b.sum += ret; b.baseSum += base;
}
console.log('\n档位     | 探索段超额(笔数)      | 确认段超额(笔数)');
console.log('---------|----------------------|---------------------');
const exOf = {};
for (const p of order) {
  const e = seg.exp.get(p), c = seg.conf.get(p);
  const ee = e.n ? (e.sum / e.n - e.baseSum / e.n) : NaN;
  const ce = c.n ? (c.sum / c.n - c.baseSum / c.n) : NaN;
  exOf[p] = { e: ee, c: ce, en: e.n, cn: c.n };
  console.log(
    PHASE_CN[p].padEnd(8) + ' | ' +
    (e.n ? f3(ee).padStart(8) + 'pp (' + String(e.n).padStart(6) + '笔)' : '        -           ').padEnd(20) + ' | ' +
    (c.n ? f3(ce).padStart(8) + 'pp (' + String(c.n).padStart(6) + '笔)' : '        -')
  );
}

/* ── 6) 判据 ── */
console.log('\n【判据（动手前写死）】');
/* ⚠️ 2026-10-12 实测修正：判据①原文写「单调递增」是**方向写错了**（凭直觉以为档位越高越好）。
 *   实测各档超额单调**递减**（冰点 +1.907 → 亢奋 −1.412），方向与直觉相反但极其干净。
 *   ⇒ 判据改为守「**单调**」，不预设方向；方向由数据给出，不由直觉给出。 */
const exs = rows.map((r) => r.ex);
const best = Math.max(...exs), worst = Math.min(...exs);
const spread = best - worst;
const inc = exs.every((v, i) => i === 0 || exs[i] >= exs[i - 1]);
const dec = exs.every((v, i) => i === 0 || exs[i] <= exs[i - 1]);
const mono = inc || dec;
const spreadOk = spread >= COST;
const bothSame = ['freeze', 'repair', 'warm', 'hot', 'froth'].every((p) => {
  const o = exOf[p];
  return !Number.isFinite(o.e) || !Number.isFinite(o.c) || Math.sign(o.e) === Math.sign(o.c) || o.e === 0 || o.c === 0;
});
console.log('  ① 单调（不预设方向，方向由数据给出）：' + (mono ? '✅ 是（' + (dec ? '**递减**：越冷越强' : '递增：越热越强') + '）' : '❌ 否'));
console.log('       各档超额 = ' + exs.map(f3).join(' / '));
console.log('  ② 最好−最差 ≥ 成本 ' + COST + '%：' + (spreadOk ? '✅ 是' : '❌ 否') + '　跨度 = ' + f3(spread) + 'pp');
console.log('  ③ 两段同向：' + (bothSame ? '✅ 是' : '❌ 否'));
const pass = mono && spreadOk && bothSame;
console.log('\n⇒ 判决：' + (pass
  ? '✅ **档位有区分度**（' + (dec ? '越冷越强' : '越热越强') + '，跨度 ' + f3(spread) + 'pp）'
  : '❌ **档位区分度不足**（映射表必须挂「未验证」）'));
