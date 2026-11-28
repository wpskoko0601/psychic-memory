#!/usr/bin/env node
/**
 * scripts/daily-recalc.mjs —— 每日复算 + 台账（RD-Agent 的降级版）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【解决什么】
 *
 * 项目最大的一个结构性缺口：**研究结论只有「一次性快照」，没有时间序列。**
 *   `_cache/rank-ic/*.json` 是 2026-10-08 跑的一版，之后谁也不知道
 *   同一套口径每天算出来是变好了还是变坏了。
 *
 * ⇒ 本脚本每个交易日把**同一套固定口径**重算一遍，把结果追加进台账 CSV。
 *   「因子表现是不是在漂移」从此有连续记录，而不是靠回忆。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【本脚本刻意「什么都不算」】
 *
 * 所有统计量（IC / 十档 / 多空价差 / 中性化）**一律调 `rank-ic.mjs`**，
 * 本脚本只做三件事：**传段 → 读 JSON → 落台账**。
 *
 * 为什么必须这样 —— 项目已经踩过「同一件事两处实现算出不同的数」的坑
 * （全样本 Pearson 0.00167 vs rank-ic 的显著负 IC，至今没拆清）。
 * ⇒ 口径只能有一个真源。**audit B32 会拦住本脚本里出现任何统计实现。**
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【记两段】
 *   · `all`     全历史基线 —— 长期结论，每天几乎不动，用来对齐历史研究
 *   · `win<N>`  滚动窗口（默认 400 自然日 ≈ 270 个交易日）—— **对新数据敏感**，
 *               漂移监控看的是这一段
 *
 * 【为什么不改因子】
 *   本脚本**只记录，不判断、不调整**。因子列表、方向、权重一律不动 ——
 *   这正是「RD-Agent 降级版」的含义：把「自动迭代」降级成「自动复算 + 留痕」。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【用法】
 *   node scripts/daily-recalc.mjs                 # 默认：全历史 + 近 400 日
 *   node scripts/daily-recalc.mjs --days 250      # 换窗口长度（自然日）
 *   node scripts/daily-recalc.mjs --date 2026-10-09   # 指定 asof（补跑用）
 *
 * 【产物】
 *   _cache/recalc/ledger.csv                 ← 台账（时间序列，本脚本的核心产物）
 *   _cache/recalc/raw/<asof>-<seg>.json      ← 当日原始结果（可追溯，按日留档）
 *
 * 【退出码】0 = 两段都算完并落台账；非 0 = rank-ic 失败（不写半截台账）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const RANKIC = path.join(ROOT, 'scripts', 'rank-ic.mjs');
const DIR = path.join(ROOT, '_cache', 'recalc');
const RAW = path.join(DIR, 'raw');
const LEDGER = path.join(DIR, 'ledger.csv');

const argv = process.argv.slice(2);
const argVal = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

const WIN_DAYS = Number(argVal('--days') || 400);
if (!Number.isFinite(WIN_DAYS) || WIN_DAYS < 30) {
  console.error('[daily-recalc] --days 必须是 ≥30 的数字（给了 ' + argVal('--days') + '）');
  process.exit(2);
}
const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const ASOF = argVal('--date') || ymd(new Date());
if (!/^\d{4}-\d{2}-\d{2}$/.test(ASOF)) { console.error('[daily-recalc] --date 格式应为 YYYY-MM-DD'); process.exit(2); }
const WIN_FROM = ymd(new Date(new Date(ASOF + 'T00:00:00').getTime() - WIN_DAYS * 86400000));

/* 台账表头。**列的顺序一旦定下不许改** —— 改列等于废弃全部历史行。 */
const COLS = [
  'asof', 'seg', 'from', 'to', 'days', 'samples', 'files',
  'ic5', 'ic10', 'ic20', 't5', 't10', 't20', 'pos20',
  'ls5', 'ls10', 'ls20', 'pool5', 'pool10', 'pool20', 'runAt'
];

/** 跑子进程（异步 spawn）。⚠️ 本机 spawnSync 恒 EBUSY，必须用 spawn + 管道收输出 */
function runNode(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd: ROOT });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', (e) => resolve({ code: 1, out: out + '\n' + String(e) }));
    p.on('close', (code) => resolve({ code: code == null ? 1 : code, out }));
  });
}

const f4 = (v) => (Number.isFinite(v) ? Number(v).toFixed(4) : '');
const f2 = (v) => (Number.isFinite(v) ? Number(v).toFixed(2) : '');

/* ───────── 读旧台账（幂等：同日同段先摘掉再写） ───────── */
function readLedger() {
  if (!fs.existsSync(LEDGER)) return [];
  const txt = fs.readFileSync(LEDGER, 'utf8').replace(/^\uFEFF/, '');
  const lines = txt.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const head = lines[0].split(',');
  if (head.join(',') !== COLS.join(',')) {
    console.error('[daily-recalc] 台账表头与脚本不一致，拒绝写入（防串列）：\n  文件: ' + head.join(',') + '\n  脚本: ' + COLS.join(','));
    process.exit(3);
  }
  return lines.slice(1).map((l) => l.split(','));
}

const segs = [
  { seg: 'all', arg: 'all', from: '1990-01-01', to: ASOF },
  { seg: 'win' + WIN_DAYS, arg: WIN_FROM + ':' + ASOF, from: WIN_FROM, to: ASOF }
];

console.log('[daily-recalc] asof=' + ASOF + ' · 窗口=' + WIN_FROM + '~' + ASOF + '（' + WIN_DAYS + ' 自然日）');
console.log('[daily-recalc] 口径真源 = scripts/rank-ic.mjs（本脚本不自己算任何统计量）');

const rows = [];
for (const s of segs) {
  const t0 = Date.now();
  const r = await runNode([RANKIC, s.arg, '--no-report', '--out-dir', RAW]);
  if (r.code !== 0) {
    console.error('[daily-recalc] rank-ic 段「' + s.seg + '」失败（退出码 ' + r.code + '）：');
    console.error(r.out.slice(-1500));
    process.exit(1);
  }
  const jsonPath = path.join(RAW, s.arg.replace(/:/g, '_') + '.json');
  let j;
  try { j = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); }
  catch (e) { console.error('[daily-recalc] 读不到 rank-ic 产物 ' + jsonPath + '：' + e.message); process.exit(1); }

  /* 按日留档：把「今天这一版」另存一份，保证台账里每个数都能追回原始结果 */
  fs.mkdirSync(RAW, { recursive: true });
  fs.copyFileSync(jsonPath, path.join(RAW, ASOF + '-' + s.seg + '.json'));

  rows.push([
    ASOF, s.seg, s.from, s.to, j.daysTotal, j.allCnt[2], j.used,
    f4(j.icMean[0]), f4(j.icMean[1]), f4(j.icMean[2]),
    f2(j.icT[0]), f2(j.icT[1]), f2(j.icT[2]), f2(j.icPosRatio[2] * 100),
    f4(j.longShort[0]), f4(j.longShort[1]), f4(j.longShort[2]),
    f4(j.allMean[0]), f4(j.allMean[1]), f4(j.allMean[2]),
    new Date().toISOString()
  ]);
  console.log('[daily-recalc] ' + s.seg.padEnd(8) + ' 有效交易日 ' + String(j.daysTotal).padStart(5) +
    ' · 笔数 ' + String(j.allCnt[2]).padStart(8) +
    ' · IC20 ' + f4(j.icMean[2]) + ' (t=' + f2(j.icT[2]) + ')' +
    ' · 全池20日 ' + f4(j.allMean[2]) + '%  [' + ((Date.now() - t0) / 1000).toFixed(1) + 's]');
}

/* ───────── 落台账（幂等：同 asof 同 seg 的旧行摘掉） ───────── */
const old = readLedger();
const keep = old.filter((r) => !rows.some((n) => n[0] === r[0] && n[1] === r[1]));
const next = [...keep, ...rows];
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(LEDGER, '\ufeff' + [COLS.join(','), ...next.map((r) => r.join(','))].join('\n') + '\n', 'utf8');

/* ───────── 与上一次同段对比（只报事实，不下结论） ───────── */
const prevOf = (seg) => {
  const cand = keep.filter((r) => r[1] === seg && r[0] < ASOF).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return cand.length ? cand[cand.length - 1] : null;
};
const idx = (name) => COLS.indexOf(name);
for (const s of segs) {
  const pv = prevOf(s.seg);
  const now = rows.find((r) => r[1] === s.seg);
  if (!pv) { console.log('[daily-recalc] ' + s.seg + ' 首次入账（无上一行可比）'); continue; }
  const d = (col) => {
    const a = Number(pv[idx(col)]), b = Number(now[idx(col)]);
    return Number.isFinite(a) && Number.isFinite(b) ? (b - a) : NaN;
  };
  console.log('[daily-recalc] ' + s.seg + ' 对比 ' + pv[0] + '：IC20 ' + f4(pv[idx('ic20')]) + '→' + f4(now[idx('ic20')]) +
    ' (Δ' + f4(d('ic20')) + ')｜t20 ' + f2(pv[idx('t20')]) + '→' + f2(now[idx('t20')]) +
    '｜交易日 ' + pv[idx('days')] + '→' + now[idx('days')] +
    '｜笔数 Δ' + String(now[idx('samples')] - pv[idx('samples')]));
  if (Number(pv[idx('days')]) === Number(now[idx('days')]) && Number(pv[idx('samples')]) === Number(now[idx('samples')])) {
    console.log('[daily-recalc]   ↳ 与上次完全同值 ⇒ 上游行情数据未更新（这是「数据没到」的机械证据，不是脚本空转）');
  }
}

console.log('[daily-recalc] 台账已写：' + LEDGER + '（共 ' + next.length + ' 行）');
console.log(JSON.stringify({
  asof: ASOF, window: { from: WIN_FROM, to: ASOF, days: WIN_DAYS },
  ledger: LEDGER, rows: next.length, added: rows.map((r) => ({ seg: r[1], days: r[4], samples: r[5], ic20: r[8], t20: r[11] }))
}, null, 2));
