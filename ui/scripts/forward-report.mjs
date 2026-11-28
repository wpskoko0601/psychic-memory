// forward-report.mjs —— 成绩单聚合（补回 2026-10 丢失的 health-report 第七节）
//
// 【为什么存在】`health-report.mjs`（原成绩单聚合脚本）已随 2026-10→11 机器迁移丢失，
//   判据文件 `SELECTION-CRITERIA.md §六` 同样丢失 ⇒ **判定日 2027-01-14 到了，
//   却没有可执行的判据、没有聚合脚本、没有落盘的预注册**。
//   ⇒ 2026-11-04 按甲方 2026-10 已定版的原文补回（见 docs/成绩单判据.md），
//     **数字一个不改**（S1 ≥ +0.30pp / S3 ≥ 55% / S4 ≥ 200 笔）。
//
// 【口径从哪来】**不写死数字** —— 与 forward-log.mjs 同一纪律：
//   只数/持有/成本/技术分区间全部取自唯一真源（paramLock / recSettle），
//   判据阈值取自 docs/成绩单判据.md（预注册，不动）。
//
// 【用法】node ui/scripts/forward-report.mjs [--json] [--asof YYYY-MM-DD]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const UI = path.resolve(import.meta.dirname, '..');
const ROOT = path.resolve(UI, '..');
const FWD = path.join(UI, '_cache', 'forward');
const CSV = path.join(FWD, 'index.csv');
const CRITERIA_MD = path.join(ROOT, 'docs', '成绩单判据.md');

const argv = process.argv.slice(2);
const asOfArg = (() => {
  const i = argv.indexOf('--asof');
  return i >= 0 ? argv[i + 1] : null;
})();
const ASOF = asOfArg || new Date().toISOString().slice(0, 10);

/* ---------- 判据阈值（预注册，见 docs/成绩单判据.md；这里只读不改） ---------- */
const THRESH = { s1ExcessPP: 0.30, s3WinRate: 0.55, s4MinSamples: 200 };

/* ---------- 口径真源（与 forward-log.mjs 同法：esbuild 打包 TS 再 import） ---------- */
async function loadTruth() {
  const out = path.join(os.tmpdir(), `ss-forward-truth-${process.pid}.mjs`);
  await build({
    entryPoints: [path.join(UI, 'src/lib/recSettle.ts')],
    bundle: true, format: 'esm', platform: 'node', write: false,
    outfile: out, logLevel: 'silent',
  });
  const r = await build({
    entryPoints: [path.join(UI, 'src/lib/paramLock.ts')],
    bundle: true, format: 'esm', platform: 'node', write: false,
    outfile: out, logLevel: 'silent',
  });
  void r;
  // 直接打包一个小入口，把两个模块的常量导出
  const entry = path.join(os.tmpdir(), `ss-forward-entry-${process.pid}.ts`);
  fs.writeFileSync(entry, [
    "export { ROUND_TRIP_COST, HOLD_DAYS } from '" + path.join(UI, 'src/lib/recSettle.ts').replace(/\\/g, '/') + "';",
    "export { TOP_N, PICK_BAND_LO, PICK_BAND_HI } from '" + path.join(UI, 'src/lib/paramLock.ts').replace(/\\/g, '/') + "';",
    "export { TECH_BAND_MIN, TECH_BAND_MAX } from '" + path.join(UI, 'src/lib/recommend.ts').replace(/\\/g, '/') + "';",
  ].join('\n'), 'utf8');
  const res = await build({
    entryPoints: [entry], bundle: true, format: 'esm', platform: 'node',
    write: true, outfile: out, logLevel: 'silent',
  });
  void res;
  const mod = await import('file:///' + out.replace(/\\/g, '/'));
  fs.unlinkSync(out);
  fs.unlinkSync(entry);
  return mod;
}

/* ---------- 读记录 ---------- */
function readRecords() {
  if (!fs.existsSync(FWD)) return [];
  const recs = [];
  for (const f of fs.readdirSync(FWD)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    const date = f.slice(0, 10);
    if (date > ASOF) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(FWD, f), 'utf8'));
      if (d && d.date === date) recs.push(d);
    } catch { /* 坏文件跳过（不编数） */ }
  }
  recs.sort((a, b) => (a.date < b.date ? -1 : 1));
  return recs;
}

/* ---------- 聚合 ---------- */
const truth = await loadTruth();
const recs = readRecords();
const recRecs = recs.filter((r) => r.kind === 'rec');     // 成绩单只认 rec

/** 一笔是否可计入样本（结算失败 / 缺 K 线 / 被排除 ⇒ 不算） */
function usable(p) {
  if (!p) return false;
  if (p.excluded === true) return false;
  const note = String(p.note || '');
  if (/unsettleable|no-kline|nodata/i.test(note)) return false;
  if (!Number.isFinite(p.net_return)) return false;
  if (!Number.isFinite(p.excess_vs_pool)) return false;
  return true;
}

const samples = [];
for (const r of recRecs) {
  for (const p of (r.picks || [])) {
    if (!usable(p)) continue;
    samples.push({ date: r.date, code: p.code, name: p.name, net: p.net_return, exc: p.excess_vs_pool });
  }
}

const n = samples.length;
const avgExc = n ? samples.reduce((s, x) => s + x.exc, 0) / n : NaN;
const avgNet = n ? samples.reduce((s, x) => s + x.net, 0) / n : NaN;
const winRate = n ? samples.filter((x) => x.exc > 0).length / n : NaN;
const avgExcPP = avgExc * 100;

const s1ok = n > 0 && avgExcPP >= THRESH.s1ExcessPP;
const s3ok = n > 0 && winRate >= THRESH.s3WinRate;
const s4ok = n >= THRESH.s4MinSamples;

let verdict;
if (n === 0) verdict = 'insufficient（无样本）';
else if (!s4ok) verdict = 'insufficient（样本 ' + n + ' < ' + THRESH.s4MinSamples + '）';
else if (s1ok && s3ok) verdict = 'PASS';
else verdict = 'FAIL（S1 ' + (s1ok ? '✔' : '✘') + ' · S3 ' + (s3ok ? '✔' : '✘') + '）';

const out = {
  asOf: ASOF,
  criteriaFile: 'docs/成绩单判据.md',
  criteriaExists: fs.existsSync(CRITERIA_MD),
  thresholds: THRESH,
  truth: {
    roundTripCost: truth.ROUND_TRIP_COST, holdDays: truth.HOLD_DAYS,
    topN: truth.TOP_N,
    techBand: [truth.TECH_BAND_MIN, truth.TECH_BAND_MAX],
    pickBand: [truth.PICK_BAND_LO, truth.PICK_BAND_HI],
  },
  recordsTotal: recs.length,
  recordsRec: recRecs.length,
  recordDates: recRecs.map((r) => r.date),
  samples: n,
  avgNetReturn: Number.isFinite(avgNet) ? avgNet : null,
  avgExcessPP: Number.isFinite(avgExcPP) ? Number(avgExcPP.toFixed(4)) : null,
  winRate: Number.isFinite(winRate) ? Number(winRate.toFixed(4)) : null,
  s1: { need: '≥ +' + THRESH.s1ExcessPP + 'pp', got: Number.isFinite(avgExcPP) ? Number(avgExcPP.toFixed(4)) : null, ok: s1ok },
  s3: { need: '≥ ' + (THRESH.s3WinRate * 100) + '%', got: Number.isFinite(winRate) ? Number((winRate * 100).toFixed(2)) : null, ok: s3ok },
  s4: { need: '≥ ' + THRESH.s4MinSamples + ' 笔', got: n, ok: s4ok },
  verdict,
};

if (argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 1));
} else {
  console.log('=== 成绩单判定（截至 ' + ASOF + '）===');
  console.log('口径（唯一真源）: 只数 ' + truth.TOP_N + ' · 持有 ' + truth.HOLD_DAYS + ' 日 · 往返成本 ' + truth.ROUND_TRIP_COST.toFixed(3) + '% · 技术分 ' + truth.TECH_BAND_MIN + '~' + truth.TECH_BAND_MAX);
  console.log('  ⚠️ ROUND_TRIP_COST 单位是「%」（' + truth.ROUND_TRIP_COST + ' ⇒ 0.202%），**不要再 ×100**；技术分区间取自 recommend.ts 的 TECH_BAND_MIN/MAX（PICK_BAND 是取样分位，不是技术分）');
  console.log('判据来源: docs/成绩单判据.md' + (out.criteriaExists ? ' ✔' : ' ✘ 缺失！'));
  console.log('记录: 共 ' + recs.length + ' 天，其中 kind=rec ' + recRecs.length + ' 天 → ' + (recRecs.map((r) => r.date).join(', ') || '（无）'));
  console.log('样本: ' + n + ' 笔（已剔除结算失败/缺K线/被排除）');
  console.log('  S1 5日超额  需 ≥ +' + THRESH.s1ExcessPP + 'pp   实 ' + (out.s1.got === null ? '无数据' : out.s1.got + 'pp') + '  ' + (s1ok ? '✔' : '✘'));
  console.log('  S2 次日收益  只观测（辅助口径，不参与判定）');
  console.log('  S3 胜率      需 ≥ ' + (THRESH.s3WinRate * 100).toFixed(0) + '%     实 ' + (out.s3.got === null ? '无数据' : out.s3.got + '%') + '  ' + (s3ok ? '✔' : '✘'));
  console.log('  S4 样本量    需 ≥ ' + THRESH.s4MinSamples + ' 笔    实 ' + n + '  ' + (s4ok ? '✔' : '✘'));
  console.log('结论: ' + verdict);
}
process.exit(0);
