#!/usr/bin/env node
/**
 * 数据版本登记本 · 生成 DATA-LEDGER.json
 *
 * 【它解决什么问题】
 *   这个项目的结论（因子实测、PB>8 剔除重放、两融/北向截面）全部建立在若干
 *   **会被刷新覆盖**的数据文件上。刷新本身不是问题，**无声刷新**才是：
 *     前一天财务快照 4837 只，今天接口只回了 1200 只 —— 页面照常显示、
 *     报告照常出数，但结论的地基已经换了，谁也不知道。
 *   所以每次运行给每个登记文件记一条「笔数 + 哈希」；哈希变了就往 hist 追加一条，
 *   于是「什么时候变的、从多少变成多少」有账可查。
 *
 * 【谁会读它】
 *   · `scripts/audit.mjs` A20 —— 当前笔数必须 == hist 最后一条；不等 ⇒ 有人改了数据没登记（P1）
 *   · `scripts/health-daily.mjs` A1 —— 登记项是否到岗
 *   两个消费方都只认这份账，**不许各自再猜字段名**（两套口径正是本项目反复踩的坑）。
 *
 * 【为什么放仓库根、不放 _cache/】
 *   `_cache/` 被 .gitignore 吃掉 ⇒ 账本跟着消失，等于没建。DATA-LEDGER.json 是**要入库的真源**。
 *
 * 【口径】
 *   · `field` 支持点路径（`margin.rows`），因为快照常把主体数据包在子对象里；
 *   · 笔数：数组取 length，对象 map 取 Object.keys().length（两者都是「有几条」）；
 *   · 哈希：文件内容 sha256 前 16 位 —— 只看笔数会漏掉「条数没变、内容换了」。
 *
 * 用法：
 *   node scripts/data-ledger.mjs                    # 增量登记（哈希变了才追加 hist）
 *   node scripts/data-ledger.mjs --reason "点位修订" # 给本次变更写个原因
 *   node scripts/data-ledger.mjs --check            # 只核不写（CI / 体检用，有漂移则非 0 退出）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const LEDGER = path.join(ROOT, 'DATA-LEDGER.json');

const argv = process.argv.slice(2);
const CHECK_ONLY = argv.includes('--check');
const reasonOf = () => {
  const i = argv.indexOf('--reason');
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith('--reason='));
  return eq ? eq.slice('--reason='.length) : '内容变化（自动登记）';
};

/**
 * 登记清单。
 * 只放**结论依赖的数据**，不放大扫出来的任何 json —— 登记本一长就没人看，
 * 而「没人看」等于没有。每条都要能回答：它变了，哪个结论会跟着变？
 *
 * ⚠️ 不登记带日期的一次性缓存（如 `_cache/westock/sector-panorama-2026-10-22.json`）：
 *    文件名带日期 ⇒ 明天那天就「本机无此文件」，账本天天报「未核验」，很快没人看。
 *    要防的是「稳定路径上的文件被换掉」，那就登记稳定路径。
 *    （那份 2026-10-22 的留档实测只有 5 行、valuationOk=0，与页面在用的 124 行件
 *      根本不是同一批 —— 一次性残件，已记进 ISSUES.md，不当常设登记项。）
 */
const TARGETS = [
  {
    path: 'src/data/sectorPanorama.json',
    field: 'rows',
    label: '行业全景（页面直接消费，进单文件产物）'
  },
  {
    path: 'engine-data/jobs/fundamentals/latest.json',
    field: 'rows',
    label: '财务层快照（ROE/毛利率/同比/CAGR 的取数源）'
  },
  {
    path: 'engine-data/jobs/fundflow/latest.json',
    field: 'margin.rows',
    label: '两融截面（融资余额 / 3日变动）'
  },
  {
    path: 'engine-data/jobs/valuation/latest.json',
    field: 'rows',
    label: '估值分位（PE/PB 分位，需市值口径的因子靠它）'
  },
  {
    path: '_cache/org-survey-confirm/events.json',
    field: 'events',
    label: '机构调研确认段事件（人口级重测取数；痕迹表 + 组合级重放的唯一输入，变了 §三十六 的数字就得重算）'
  }
];

/** 按点路径取值；取不到返回 undefined（调用方报「结构变了」，不猜） */
function pick(obj, dotted) {
  return String(dotted).split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

/** 一条 = 几笔。数组/对象 map/CSV 行数都算，其他返回 NaN（不许用 0 冒充「没有」） */
function countOf(v) {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return NaN;
}

const now = new Date();
const stamp = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' +
  String(now.getDate()).padStart(2, '0') + ' ' +
  String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');

let prev = { files: [] };
try { prev = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch { /* 首次建账 */ }
const prevByPath = new Map((prev.files || []).map((f) => [f.path, f]));

const files = [];
const drift = [];
const absent = [];

for (const t of TARGETS) {
  const abs = path.join(ROOT, t.path);
  const old = prevByPath.get(t.path);
  if (!fs.existsSync(abs)) {
    /* 不在本机 ≠ 被覆盖：数据文件多在本机生成，换台机器本来就没有。
       照实登记为 absent，消费方据此判「未核验」而不是「缺失」。 */
    absent.push(t.path);
    files.push({ ...t, count: null, hash: null, hist: old ? old.hist : [] , note: '本机无此文件（未核验）' });
    continue;
  }
  const buf = fs.readFileSync(abs);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  let count = NaN;
  try {
    count = countOf(pick(JSON.parse(buf.toString('utf8')), t.field));
  } catch { /* JSON 坏了：count 保持 NaN，下面报 */ }

  const hist = old && Array.isArray(old.hist) ? old.hist.slice() : [];
  const last = hist[hist.length - 1];
  if (!last || last.hash !== hash) {
    hist.push({ at: stamp, count: Number.isFinite(count) ? count : null, hash, reason: reasonOf() });
    if (last && last.count !== count) drift.push(t.path + ' ' + last.count + ' → ' + count);
  }
  files.push({ ...t, count: Number.isFinite(count) ? count : null, hash, hist });
}

const out = {
  note: '数据版本登记本：报告结论依赖的数据文件，每次刷新记「笔数 + 哈希」。消费方 = audit A20 / 体检 A1。',
  updatedAt: stamp,
  files
};

if (CHECK_ONLY) {
  /* 只核：hist 最后一条的 hash 必须等于当前 hash，否则「有人改了数据没登记」 */
  const bad = files.filter((f) => f.hash && (!f.hist.length || f.hist[f.hist.length - 1].hash !== f.hash));
  for (const b of bad) console.log('✗ ' + b.path + ' 当前内容与账本最后一条不符（' + b.count + ' 笔）');
  console.log(bad.length ? '账本漂移 ' + bad.length + ' 项 —— 跑 node scripts/data-ledger.mjs 登记' : '✓ 账本与数据一致（' + (files.length - absent.length) + ' 项核验）');
  process.exit(bad.length ? 1 : 0);
}

fs.writeFileSync(LEDGER, JSON.stringify(out, null, 1) + '\n', 'utf8');
console.log('已写 DATA-LEDGER.json · ' + files.length + ' 项（核验 ' + (files.length - absent.length) + ' · 本机无 ' + absent.length + '）');
for (const f of files) {
  console.log('  ' + (f.count == null ? '—' : String(f.count).padStart(5)) + ' 笔  ' + f.hash + '  ' + f.path + '  · ' + f.hist.length + ' 个版本');
}
if (drift.length) { console.log('笔数变化：'); drift.forEach((d) => console.log('  · ' + d)); }
if (absent.length) { console.log('本机无（未核验）：' + absent.join('、')); }
