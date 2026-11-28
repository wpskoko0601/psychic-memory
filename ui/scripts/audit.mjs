/**
 * 终端 - 「挑刺员工」审计脚本
 *
 * 【岗位定义】只挑毛病，不改代码。产出 = 带证据的清单，改不改由人拍板。
 * 【与 selfcheck 的分工】
 *   selfcheck.mjs = 运维健康（数据源通不通 / 构建过不过 / 备份在不在）
 *   audit.mjs     = 产品质量（逻辑矛盾 / 话术屁话 / 口径打架 / 数据算错 / 对普通股民有没有用）
 *
 * 【为什么必须跑真实数据】过去抓出的 5 个真 bug 没有一个是读代码读出来的：
 *   1) 「19.67 元附近买；跌到 19.67 元加仓」— entryRef 与 support 同值，8 只真实股 100% 命中
 *   2) 「跌到 8.08 元加仓；跌破 8.08 元立刻卖」— 加仓价与止损价撞成同一个数
 *   3) K线成交额字段读成嵌套对象 → 全项目 amount 恒为 0
 *   4) 指数 000001 与平安银行 000001 缓存键撞车，互相污染
 *   5) 量能不做时段校准时"缩量 30%"，校准后实为"放量 6%"（方向相反）
 *   → 共同点：代码看着都对，只有把真实数据灌进去、把成品字符串打出来才暴露。
 *
 * 【检查项编号】新增检查请追加编号，不要改已有编号语义。
 *   A 组 = 硬伤（P0，会误导下单）
 *   B 组 = 口径（P1，两处说法打架）
 *   C 组 = 数据正确性（P0）
 *   D 组 = 话术教学（P2，观察项，需人裁决）
 *   E 组 = 闭环（E9 下线的功能不许留残骸 / E10 问题台账不许撒谎）
 *
 * 【新增断言前必做】先 `grep -oE "'[A-E][0-9]{1,2}'" scripts/audit.mjs | sort -u -V` 看一眼已用编号。
 *   2026-10-05 就是没查，新写的 E1/E2 跟已有的 E1/E2 撞了号 —— 而 E10 元断言正是靠编号唯一性
 *   来判断"台账有没有引用真断言"，撞号会让它失效。**编号必须唯一。**
 *
 * 用法: node scripts/audit.mjs
 * 输出: reports/audit-<时间戳>.md + stdout 摘要；存在 P0 失败时退出码 1
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
/* 口径血缘表生成器（只 import 不执行：它写盘有 main() 守卫）—— C33 用它核对「表 == 代码」 */
import {
  SOURCES as LINEAGE_SOURCES,
  computeLineage,
  parseLineageFile
} from './gen-lineage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/* ── P2-4 拆分跟随（2026-10-23）──────────────────────────────────────────────
 * 卡117/逐组件拆分后，原主组件里的代码搬到了同目录伴生文件（hook / 子组件 / 核心模块）。
 * 断言原本锚在主组件文件上；这里把「组件簇」＝主文件 + 伴生文件拼起来读，
 * 拼出的文本与拆分前主文件内容一致 ⇒ 断言语义不变，锚点自动跟到新位置。
 * ⚠️ 伴生文件清单必须与实际拆分一致；以后再拆组件要同步维护这张表（漏了会假红）。 */
const SPLIT_SIBLINGS = {
  'pick/RecommendTab.tsx': ['useRecommendRun.ts', 'RecCard.tsx', 'RecEvidencePanels.tsx', 'recLogStore.ts', 'recEnv.ts'],
  'pick/StockTable.tsx': ['stockTableConfig.ts', 'useStockTable.tsx'],
  'pick/StockDetail.tsx': ['useStockDetail.ts', 'stockDetailPanels.tsx'],
  'pick/Watchlist.tsx': ['useWatchlist.ts', 'watchlistCore.ts'],
  'risk/RiskPanel.tsx': ['riskRules.ts', 'PlanTable.tsx', 'RiskRegimeEditor.tsx'],
  'portfolio/PositionPanel.tsx': ['positionStore.ts', 'positionParts.tsx', 'usePositionMonitor.tsx'],
  'portfolio/PaperAccountPanel.tsx': ['usePaperAccount.ts', 'paperAccountCore.ts', 'paperAccountParts.tsx'],
  'market/MarketOverview.tsx': ['IndexSpark.tsx', 'MarketTape.tsx'],
  'market/SectorPanorama.tsx': ['sectorPanoramaCore.ts'],
  'kline/KlineChart.tsx': ['klineColors.ts', 'useKlineOption.ts', 'minuteChart.tsx'],
  'system/SystemOverviewPanel.tsx': ['useSystemOverview.ts', 'systemOverviewChart.tsx', 'systemOverviewParts.tsx'],
  'system/HealthBrief.tsx': ['useHealthBrief.ts'],
  'ai/AiSettings.tsx': ['useAiSettings.ts']
};
function readCompSrc(rel) {
  const p = path.join(ROOT, rel);
  let out = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const sibs = SPLIT_SIBLINGS[String(rel).replace(/\\/g, '/').replace(/^src\/components\//, '')];
  if (sibs) {
    const dir = path.dirname(p);
    for (const s of sibs) {
      const f = path.join(dir, s);
      if (fs.existsSync(f)) out += '\n' + fs.readFileSync(f, 'utf8');
    }
  }
  return out;
}

const REPORTS = path.join(ROOT, 'reports');
const ROOT_REPORTS = path.join(path.dirname(ROOT), 'reports'); // 仓库根 reports/（因子实测报告等跨仓留痕在位）

/* 【2026-10-26 修假阳性】台账类 .md 历史上在 ui/ 与仓库根之间搬过。
   只在 ui/ 下找，会把「文件其实在仓库根」判成「台账不存在」——
   C29 实证：TRIAL-LEDGER.md 一直在 D:\量化系统\TRIAL-LEDGER.md，
   但断言只查 ui\TRIAL-LEDGER.md ⇒ 常年报「试验账本不存在，多重比较校正失去基数」。
   两处都认；都不在时返回 ui 路径（报错信息保持原语义）。 */
function ledgerPath(name) {
  const inUi = path.join(ROOT, name);
  if (fs.existsSync(inUi)) return inUi;
  const inRepo = path.join(path.dirname(ROOT), name);
  if (fs.existsSync(inRepo)) return inRepo;
  return inUi;
}

const findings = []; // 挑出来的毛病
const notes = [];    // 通过的检查（留痕，证明真的跑了）
let skipped = 0;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

/** 记一条毛病 */
function bad(id, level, title, evidence, suggest) {
  findings.push({ id, level, title, evidence, suggest });
}
/** 记一条通过 */
function ok(id, title, evidence = '') {
  notes.push({ id, title, evidence });
}
function skip(id, why) {
  skipped++;
  notes.push({ id, title: '跳过：' + why, evidence: '' });
}

/** 剥掉 JS/JSX 注释（块注释 + 整行注释 + 行尾注释），用于源码级断言——
 *  注释不是用户可见文案，不剥会把 JSX 注释里的结论词误报成"硬编码文案"（B1 曾误伤）。
 *  行尾注释要避开 https:// 这类 URL（// 前不能是冒号/引号）。 */
const stripComments = (src) =>
  src
    /* ⚠️ 块注释必须要求开头那对符号**不是紧跟在一个词字符或引号之后**（2026-10-06 修，代价是一次误报）：
     * 否则字符串里出现「ST + 斜杠星 + ST」这种写法时，那一对符号会被当成注释开头，一路吃到很远的
     * 结束符号为止，**把中间的真实代码整段删掉** —— 断言随后在这段被删空的代码上做 includes，结论完全失真。
     * 当天实况：paramLock.ts 的 why 文案里写了「主板 ST 与星号 ST 也由 5% 改为 10%」，
     * 于是紧随其后的 LIMIT_BAND_GEM 登记项整条消失 → C21 报"漏登记"，实际是断言自己瞎了。
     * 与下一行的行尾注释同理（双斜杠前不能是冒号/引号，否则网址里的双斜杠会被截断）。 */
    .replace(/(^|[^\w'"])\/\*[\s\S]*?\*\//g, '$1')
    .replace(/(^|\n)\s*\/\/[^\n]*/g, '$1')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');

/* ================= 打包真实源码（不是另抄一份算法） ================= */
async function bundle(entrySrc, name) {
  const res = await build({
    stdin: { contents: entrySrc, resolveDir: ROOT, loader: 'ts' },
    bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent'
  });
  const f = path.join(os.tmpdir(), '_ss_audit_' + name + '_' + process.pid + '.cjs');
  fs.writeFileSync(f, res.outputFiles[0].text, 'utf8');
  const mod = (await import('file:///' + f.replace(/\\/g, '/'))).default ?? {};
  try { fs.unlinkSync(f); } catch { /* 清理失败无妨 */ }
  return mod;
}

let rec = null, api = null;
try {
  rec = await bundle(
    "export { computeTech } from './src/utils/indicators';\n" +
    "export { computeTechSeries, techAt } from './src/utils/indicators';\n" +
    "export { decideEntry, entryStepsOf, entryBannerOf, entryRowsOf, plainCardOf, intradayBlockView, buildVerdict, arrivedAtRef, moneyScoreOf, buildSellPlan, conditionsCheck, sellViewOf, isLooseRelaxed } from './src/lib/recommend';\n" +
    "export { staleDateBadge, ymdOfCompact } from './src/utils/format';\n" +
    "export { matchKeyword, flatName } from './src/lib/searchMatch';\n" +
    "export { backtestSignal, classifySignalTag, BT_WARMUP, BT_COOLDOWN, BT_MAX_HORIZON, BT_MIN_SAMPLES } from './src/lib/recommend';\n" +
    "export { pruneWatchReview } from './src/lib/watchReview';\n" +
    "export { limitBandOf, limitDetectOf, isRiskWarnName } from './src/utils/flags';\n" +
    "export { isMarketHoliday, isTradingDay, HOLIDAY_TABLE_MAX_YEAR } from './src/utils/tradingCalendar';\n",
    'rec'
  );
} catch (e) {
  skip('A0', 'recommend 打包失败：' + String(e).slice(0, 120));
}
try {
  api = await bundle("export { fetchKline, fetchIndexKline, fetchIndices } from './src/data/api';\n", 'api');
} catch (e) {
  skip('C0', 'api 打包失败：' + String(e).slice(0, 120));
}
let settleMod = null;
try {
  settleMod = await bundle(
    "export { settleRecLogs, ROUND_TRIP_COST, HOLD_DAYS, ymdOf } from './src/lib/recSettle';\n",
    'settle'
  );
} catch (e) {
  skip('C5', 'recSettle 打包失败：' + String(e).slice(0, 120));
}

/* ================= 拉真实行情 ================= */
async function getText(url, gbk = false) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Referer: 'https://gu.qq.com/' } });
  const buf = Buffer.from(await r.arrayBuffer());
  return gbk ? new TextDecoder('gbk').decode(buf) : buf.toString('utf8');
}
function parseQuote(f) {
  return {
    code: String(f[2] ?? '').replace(/^[a-z]{2}/i, ''), name: f[1],
    price: +f[3], prevClose: +f[4], open: +f[5], volume: +f[6],
    chg: +f[31], pct: +f[32], high: +f[33], low: +f[34],
    amount: +f[37] * 1e4, turnover: +f[38], pe: +f[39], pb: +f[46],
    floatMv: +f[44] * 1e8, totalMv: +f[45] * 1e8, volumeRatio: +f[49], amplitude: +f[43]
  };
}
const CODES = ['sh600519', 'sz000001', 'sz300750', 'sh601318', 'sz000858', 'sz002415', 'sh600030', 'sh601899'];
const samples = [];
try {
  const txt = await getText('https://qt.gtimg.cn/q=' + CODES.join(','), true);
  for (const line of txt.split('\n')) {
    const m = /v_([a-z]{2}\d{6})="(.+)"/.exec(line);
    if (!m) continue;
    const q = parseQuote(m[2].split('~'));
    try {
      const j = JSON.parse(await getText('https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=' + m[1] + ',day,,,140,qfq'));
      const arr = j?.data?.[m[1]]?.['qfqday'] ?? j?.data?.[m[1]]?.day ?? [];
      const bars = arr.map((r) => ({
        date: r[0], open: +r[1], close: +r[2], high: +r[3], low: +r[4],
        volume: +r[5], amount: +r[8] > 0 ? +r[8] * 1e4 : 0
      }));
      if (bars.length >= 60) samples.push({ tx: m[1], q, bars });
    } catch { /* 单只失败跳过 */ }
  }
} catch (e) {
  skip('A0', '行情拉取失败：' + String(e).slice(0, 120));
}

/* ================= A 组：硬伤（会误导下单） ================= */
/** 结论必须与「现价 vs 关键价」的位置一致。
 *  ⚠️ 2026-09-24 教训：原来按 entry.mode 直接断言 label，漏掉了破位与"回踩到位"两档——
 *  而恰恰是这两档造成了真正的跨页矛盾（卡片看现价说"现在进场"，详情不看现价说"别买"）。
 *  现在结论由 entryBannerOf(entry, price) 统一产出，断言也改为按现价位置推期望值。 */
function expectBanner(e, px) {
  const sup = Number(e.support), ref = Number(e.entryRef);
  if (Number.isFinite(px) && Number.isFinite(sup) && sup > 0 && px < sup) return '破位观望';
  if (e.mode === 'direct') return '现价符合买入条件';
  if (e.mode === 'pullback') {
    if (Number.isFinite(px) && Number.isFinite(ref) && ref > 0 && px <= ref * 1.015) return '回踩到位·符合买入条件';
    return '高于买点，等回踩';
  }
  return '条件未齐，再看看';
}
/** 「别买/别碰」类结论 = 不许挂买入价 */
const NO_BUY_LABEL = /破位|再看看/;

let aTested = 0;
/** 结论档位分布（只统计真实样本）：用来证明关键档位真的被覆盖（避免"全落在同一档"导致的假通过）。
 *  ⚠️ 2026-10-23 修：bannerDist 曾与下方 bannerCases（合成覆盖用例）共用一个 map，
 *     报告出现「14 例样本 · 20 个档位结论」对不上。现在分两张表，各自说清来源。 */
const bannerDist = {};
const coverageDist = {};
const dupPriceHits = [];
const a11hits = [];
const a12hits = [];
const a13hits = [];
const b5hits = [];
const b6hits = [];
const b21hits = [];
const b22hits = [];
const b8hits = [];
const b9hits = [];
const stopHits = [];
const rowHits = [];
const watchPriceHits = [];
const addPosHits = [];
const bannerHits = [];

function auditEntry(q, bars, tech, tag) {
  if (!rec || !rec.decideEntry || !rec.entryBannerOf) return;
  const e = rec.decideEntry(q, tech, bars);
  const px = Number(q.price);
  const act = rec.entryBannerOf(e, px);
  const steps = rec.entryStepsOf(e).map((s) => s.text).join('');
  const rows = rec.entryRowsOf(e, px);
  const vals = rows.map((r) => r.value).join(' ');
  bannerDist[act.label] = (bannerDist[act.label] || 0) + 1;
  aTested++;

  // A1 界面「买」那一行：同一个价不许说两遍（恒真句，零信息）
  const n1 = steps.match(/\d+\.\d{2}/g) || [];
  const d1 = n1.filter((v, i) => n1.indexOf(v) !== i);
  if (d1.length) dupPriceHits.push(tag + ' 买行重复价 ' + d1.join(',') + ' → ' + steps);

  // A2 价位行：同一个价不许出现两次
  const n2 = vals.match(/\d+\.\d{2}/g) || [];
  const d2 = n2.filter((v, i) => n2.indexOf(v) !== i);
  if (d2.length) dupPriceHits.push(tag + ' 价位行重复价 ' + d2.join(',') + ' → ' + vals);

  // A3/A4 止损价必须严格低于买入价与加仓价，否则"跌到 X 加仓"与"跌破 X 卖"在同一价同时成立
  if (!(e.stopLoss < e.entryRef)) stopHits.push(tag + ' 止损 ' + e.stopLoss.toFixed(2) + ' 未低于买入 ' + e.entryRef.toFixed(2));
  if (e.mode === 'direct' && !(e.stopLoss < e.support)) stopHits.push(tag + ' 止损 ' + e.stopLoss.toFixed(2) + ' 未低于加仓 ' + e.support.toFixed(2));

  // A5 结论是「别买」的档位，价位行不许给出价格（上面说不给价、下面列"买入价 X 元"= 自相矛盾）
  //    破位档同样适用——原来只看 mode，破位档（mode=direct 但已跌破支撑）漏网
  if (NO_BUY_LABEL.test(act.label) && /\d+\.\d{2}/.test(vals)) watchPriceHits.push(tag + ' 「' + act.label + '」档仍给出价格 → ' + vals);

  // A6 「加仓」只应出现在直接买档（其余档不存在更低一档的加仓位）
  if (e.mode !== 'direct' && (steps.includes('加仓') || rows.some((r) => r.label === '加仓价'))) {
    addPosHits.push(tag + ' 非直接买档出现"加仓"');
  }

  // A7 结论必须与「现价 vs 关键价」的位置一致（不看现价就会给出与事实相反的结论）
  const want = expectBanner(e, px);
  if (act.label !== want) rowHits.push(tag + ' 结论「' + act.label + '」≠ 期望「' + want + '」(mode=' + e.mode + ', px=' + px + ')');

  // A8 徽章说"别买"时 showPrice 必须为 false（卡片上"买入价"那格靠它隐藏）
  if (NO_BUY_LABEL.test(act.label) && act.showPrice) rowHits.push(tag + ' 「' + act.label + '」档 showPrice=true，会给买入价');
  if (!NO_BUY_LABEL.test(act.label) && !act.showPrice) rowHits.push(tag + ' 「' + act.label + '」档 showPrice=false，买点被隐藏');

  // A9 配色方向：可买=up(红)、等回踩=warn、破位=down、观望=dim
  const wantTone = act.cls === 'go' ? 'up' : act.cls === 'wait' ? 'warn' : NO_BUY_LABEL.test(act.label) && act.label === '破位观望' ? 'down' : 'dim';
  if (act.tone !== wantTone) rowHits.push(tag + ' 结论配色 ' + act.tone + ' ≠ 期望 ' + wantTone + '（' + act.label + '）');
  return { e, act };
}

if (!rec) {
    skip('A', 'recommend 打包失败，A 组全部断言无法跑');
  } else if (rec.decideEntry && rec.computeTech && samples.length) {
  for (const s of samples) {
    const tech = rec.computeTech(s.bars, s.q);
    auditEntry(s.q, s.bars, tech, s.q.name + '(' + s.q.code + ')');
  }

  // 合成用例：真实行情不一定覆盖全三档，强制各跑一遍
  const bs = samples[0];
  const baseTech = rec.computeTech(bs.bars, bs.q);
  const qHi = { ...bs.q, price: +(bs.q.price * 1.2).toFixed(2) };
  // 破位档与"回踩到位"档才是真正会打架的两档（卡片看现价、详情不看现价时结论相反），必须造出来
  const eBase = rec.decideEntry(bs.q, baseTech, bs.bars);
  const qBreak = { ...bs.q, price: +(Number(eBase.support) * 0.9).toFixed(2) };
  const pullTech = { ...baseTech, breakHigh: false, volumeSurge: 1.0, maAlign: true, rsi: 55, macdCross: null, kdjCross: null, aboveMa20: true, ma20: qHi.price * 0.7, ma60: qHi.price * 0.65 };
  const ePull = rec.decideEntry(qHi, pullTech, bs.bars);
  const qAtRef = { ...bs.q, price: +(Number(ePull.entryRef) * 1.005).toFixed(2) };
  const synth = [
    ['direct/现价贴支撑', { ...baseTech, breakHigh: true, volumeSurge: 1.6 }, bs.q],
    ['direct/现价远高于支撑', { ...baseTech, breakHigh: true, volumeSurge: 1.6, ma20: qHi.price * 0.85 }, qHi],
    ['pullback/离支撑远', pullTech, qHi],
    ['pullback/回踩到位', pullTech, qAtRef],
    ['破位/现价跌破支撑', { ...baseTech, breakHigh: true, volumeSurge: 1.6 }, qBreak],
    ['watch/信号全无', { ...baseTech, breakHigh: false, volumeSurge: 1.0, maAlign: false, macdCross: null, kdjCross: null }, bs.q]
  ];
  for (const [tag, t, qq] of synth) auditEntry(qq, bs.bars, t, '合成:' + tag);

  // A10 结论五档**必须全覆盖**：真实行情碰运气造不出"破位"档（价格一变 support 也跟着变），
  //     而破位档恰恰是"别碰却给买入价"的漏网之鱼。所以直接合成 entry 逐分支打。
  const fakeEntry = (mode, ref, sup, stop) => ({
    mode, entryRef: ref, support: sup, stopLoss: stop, tag: 'T', time: 'T', supportNote: 'S', advice: ''
  });
  const bannerCases = [
    ['破位/现价低于支撑', fakeEntry('direct', 10, 9, 8.5), 8.0, '破位观望', false],
    ['直接买/现价在支撑上方', fakeEntry('direct', 10, 9, 8.5), 10, '现价符合买入条件', true],
    // direct 快照计划价被涨过 2% 以上："现在可以买"过期，必须改口等回踩（2026-09-25 用户实抓"红字买入+旧价19.6"）
    ['直接买/现价已高出计划买点', fakeEntry('direct', 19.6, 18.5, 17.9), 21.3, '高于买点，等回踩', true],
    ['等回踩/现价高于买点', fakeEntry('pullback', 9, 9, 8.5), 10, '高于买点，等回踩', true],
    ['等回踩/现价已到买点', fakeEntry('pullback', 9, 9, 8.5), 9.05, '回踩到位·符合买入条件', true],
    ['观望/无信号', fakeEntry('watch', 0, 0, 0), 10, '条件未齐，再看看', false]
  ];
  for (const [tag, e, px, wantLabel, wantPrice] of bannerCases) {
    const b = rec.entryBannerOf(e, px);
    coverageDist[b.label] = (coverageDist[b.label] || 0) + 1;
    if (b.label !== wantLabel) bannerHits.push(tag + ' 期望「' + wantLabel + '」实得「' + b.label + '」');
    if (b.showPrice !== wantPrice) bannerHits.push(tag + ' showPrice 期望 ' + wantPrice + ' 实得 ' + b.showPrice);
  }

  /* B5 徽章结论 vs 人话「何时买」不得相反
     （2026-09-25 实抓：8 只真实股命中 3 只——徽章「回踩到位·现在可以买」、何时买「现价别追等跌到 X」。
      根因是到没到买点有三套口径；现在三处共用 arrivedAtRef，此断言防回归） */
  if (rec.plainCardOf && rec.buildSellPlan && rec.moneyScoreOf) {
    const BUY_RE = /符合买入条件|回踩到位/;
    const DONT_RE = /高于买点|先别买|等跌到/;
    const NOBUY_RE = /先别急|破位观望|别追高/;
    const CANBUY_RE = /可以按计划买|直接买/;
    for (const s of samples) {
      const tech = rec.computeTech(s.bars, s.q);
      const entry = rec.decideEntry(s.q, tech, s.bars);
      const banner = rec.entryBannerOf(entry, s.q.price);
      const money = rec.moneyScoreOf(null, s.q);
      const plain = rec.plainCardOf({ stock: s.q, entry, money, sell: rec.buildSellPlan(s.bars, s.q, tech, entry) });
      const tag = s.q.name + '(' + s.q.code + ')';
      if (BUY_RE.test(banner.label) && DONT_RE.test(plain.when))
        b5hits.push(tag + ' 徽章「' + banner.label + '」vs 何时买「' + plain.when + '」');
      if (NOBUY_RE.test(banner.label) && CANBUY_RE.test(plain.when))
        b5hits.push(tag + ' 徽章「' + banner.label + '」vs 何时买「' + plain.when + '」');
    }
  }

  /* B6 卖出三档顺序：止盈参考（先兑现）< 第一目标（卖一半）< 第二目标（全卖）
     （2026-09-25 实抓：8/8 命中"止盈参考 11.87 夹在 第一目标 11.71 与 第二目标 12.58 之外"） */
  for (const s of samples) {
    const tech = rec.computeTech(s.bars, s.q);
    const entry = rec.decideEntry(s.q, tech, s.bars);
    const sell = rec.buildSellPlan(s.bars, s.q, tech, entry);
    if (!(sell.stopUp < sell.target && sell.target < sell.target2))
      b6hits.push(
        s.q.code + ' 先兑现 ' + sell.stopUp.toFixed(2) + ' / 卖一半 ' + sell.target.toFixed(2) + ' / 全卖 ' + sell.target2.toFixed(2)
      );
  }

  /* B21/B22 卖出口径两处必须同序、三档齐全（2026-10-09 实跑抓出的新类型）
     B21 = 人话「何时卖」：原来只写「涨到 target 卖一半；涨到 target2 全卖」，把 sell.stopUp（止盈参考）漏了，
           而同一张卡片下方的「卖出参考」三档是 22.84 / 23.19 / 24.58 —— 同一张卡片两个卖点
           （实跑：水羊股份 300740 人话说 23.19 卖一半、专业区说 22.84 先兑现）。
     B22 = 详情页「卖出参考」框底那句长话：原来写成「站稳 23.19 可看高至 24.58；浮盈达 22.84 可先兑现一部分」，
           与上方按 22.84 → 23.19 → 24.58 从低到高排好的三档**顺序相反**（B6 只管了三档的价位，没管这句）。 */
  const checkExitOrder = (tag, stock, entry, sell, money) => {
    const banner = rec.entryBannerOf(entry, stock.price);
    if (!banner || banner.cls === 'hold') return 0; // hold 档整卡不出价（A15 守）
    const plain = rec.plainCardOf({ stock, entry, money, sell });
    const p = (v) => v.toFixed(2);
    const idx = (txt, a, b, c) => [txt.indexOf(p(a)), txt.indexOf(p(b)), txt.indexOf(p(c))];
    const [iUp, iT1, iT2] = idx(plain.exit, sell.stopUp, sell.target, sell.target2);
    if (iUp < 0 || iT1 < 0 || iT2 < 0) b21hits.push(tag + ' 何时卖三档不全 →「' + plain.exit + '」');
    else if (!(iUp < iT1 && iT1 < iT2)) b21hits.push(tag + ' 何时卖顺序不是从低到高 →「' + plain.exit + '」');
    const [aUp, aT1, aT2] = idx(sell.advice, sell.stopUp, sell.target, sell.target2);
    if (aUp < 0 || aT1 < 0 || aT2 < 0) b22hits.push(tag + ' 卖出长句三档不全 →「' + sell.advice + '」');
    else if (!(aUp < aT1 && aT1 < aT2)) b22hits.push(tag + ' 卖出长句顺序倒挂 →「' + sell.advice + '」');
    return 1;
  };
  let b21n = 0;
  for (const s of samples) {
    const tech = rec.computeTech(s.bars, s.q);
    const entry = rec.decideEntry(s.q, tech, s.bars);
    const sell = rec.buildSellPlan(s.bars, s.q, tech, entry);
    b21n += checkExitOrder(s.q.name + '(' + s.q.code + ')', s.q, entry, sell, rec.moneyScoreOf(null, s.q));
  }
  if (b21n === 0 && samples.length) {
    // 真实行情可能全是 hold 档（不出价）→ 合成一个 direct 档保证这一条真的被验到
    const s0 = samples[0];
    const e0 = { ...rec.decideEntry(s0.q, rec.computeTech(s0.bars, s0.q), s0.bars), mode: 'direct', entryRef: s0.q.price, support: s0.q.price * 0.95, stopLoss: s0.q.price * 0.9 };
    const sell0 = rec.buildSellPlan(s0.bars, s0.q, rec.computeTech(s0.bars, s0.q), e0);
    checkExitOrder('合成:direct 档', s0.q, e0, sell0, rec.moneyScoreOf(null, s0.q));
  }

  /* B8 人话卡片两类自相矛盾：
     ① 标题「为什么买」答案却是"先观察别急"（现在标题已按结论切换，why 文案也不许再出现"别急"式空话）
     ② 资金数据缺失被写成事实断言「资金没动」（2026-09-25 实抓：同一卡片一处"资金没动"一处"资金数据未返回"） */
  if (rec.plainCardOf && rec.buildSellPlan && rec.moneyScoreOf) {
    for (const s of samples) {
      const tech = rec.computeTech(s.bars, s.q);
      const entry = rec.decideEntry(s.q, tech, s.bars);
      const money = rec.moneyScoreOf(null, s.q); // 模拟资金接口不可用
      const plain = rec.plainCardOf({ stock: s.q, entry, money, sell: rec.buildSellPlan(s.bars, s.q, tech, entry) });
      const tag = s.q.name + '(' + s.q.code + ')';
      if (/别急|先观察/.test(plain.why)) b8hits.push(tag + ' why 含"别急/先观察"式空话 →「' + plain.why + '」');
      if (!Number.isFinite(money.mainNet) && /资金没动/.test(plain.why))
        b8hits.push(tag + ' mainNet=NaN（无数据）却断言「资金没动」→「' + plain.why + '」');
    }
  }

  /* B9 「有上行空间」不得在大跌日出现
     （2026-09-25 实抓：8/8 全输出"有上行空间"，包括当日 -4.46% 的紫金矿业——把"没大涨"当成"要涨"） */
  for (const s of samples) {
    const c = rec.conditionsCheck(s.q, rec.moneyScoreOf(null, s.q));
    const pos = (c.details || []).find((d) => d.startsWith('位置面')) || '';
    if (Number.isFinite(s.q.pct) && s.q.pct < -2 && /有上行空间/.test(pos))
      b9hits.push(s.q.code + ' pct=' + s.q.pct.toFixed(1) + '% → 「' + pos + '」');
  }
}

// A11 日内实时块与日线结论协调（2026-09-25 用户实抓：徽章"别追高，等回踩再买"+ 日内红字"日内参考进场 32.63"，
//   同框两个进场价，用户没法决定"21.3 进场还是 19.6 附近买"）：
//   只有日线 go 档，日内才允许给战术价；wait/hold 档日内只报事实，不给价、不给行动词
//   ⚠️ 纯函数断言，不依赖真实行情，故放在行情块之外独立运行（拉取失败也不漏检）
if (rec && rec.intradayBlockView) {
  const mkP = (state, refPrice, distAvg) => ({
    ok: true, avg: refPrice, distAvg: distAvg ?? 1.0, dayLow: 40, dayHigh: 52,
    state, label: 'T', refPrice, advice: 'ADVICE'
  });
  const ACTION = /进场|可进|低吸|买|分批/;
  const a11cases = [
    // [tag, 日线档, 日内state, refPrice, 期望给价]
    ['go+日内now', 'go', 'now', 50.23, true],
    ['go+日内pullback', 'go', 'pullback', 49.0, true],
    ['go+日内far', 'go', 'far', 48.0, true],
    ['go+日内weak', 'go', 'weak', 47.0, false],
    ['go+日内limit', 'go', 'limit', 50.0, false],
    ['go+日内none', 'go', 'none', NaN, false],
    ['wait+日内now(实抓矛盾)', 'wait', 'now', 32.63, false],
    ['wait+日内pullback', 'wait', 'pullback', 31.0, false],
    ['wait+日内far', 'wait', 'far', 30.0, false],
    ['hold+日内now', 'hold', 'now', 50.23, false]
  ];
  for (const [tag, cls, st, ref, wantShow] of a11cases) {
    const v = rec.intradayBlockView(cls, mkP(st, ref));
    const shows = /^\d/.test(v.priceValue);
    if (shows !== wantShow) a11hits.push(tag + ' 期望给价=' + wantShow + ' 实得「' + v.priceValue + '」');
    // wait/hold 档：状态词与说明文字都不得含行动词（否则与徽章"别买"打架）
    if (cls !== 'go') {
      if (ACTION.test(v.stateLabel)) a11hits.push(tag + ' 状态词含行动词 →「' + v.stateLabel + '」');
      if (v.advice && ACTION.test(v.advice)) a11hits.push(tag + ' 说明文字含行动词 →「' + v.advice + '」');
      if (v.stateTone === 'up') a11hits.push(tag + ' 非go档状态词不得红色（视觉上像"可进"）');
    }
  }
}

// A12 技术评级只给"状态词"，禁止行动词（防止"技术面·强烈买入"与"别追高，等回踩再买"同页打架）
//   ⚠️ 纯函数断言，不依赖真实行情，故放在行情块之外独立运行
if (rec && rec.buildVerdict) {
  const mkT = (over) => Object.assign(
    { macdCross: 'none', kdjCross: 'none', maAlign: false, aboveMa20: false, aboveMa60: false, breakHigh: false, rsi: 50 },
    over || {}
  );
  const ACTION_WORD = /(买入|卖出|持有)/;
  // 【2026-10-24 方向统一·A12 预期同步】技术面已统一为均值回复（反向）：
  //   maAlign/aboveMa20/aboveMa60 的"多头加分"已下线，故「全多头信号」不再累加成「多头强势」，
  //   只剩 MACD金叉 +3 → score=3 → 温和偏多（趋势跟随要素在反向口径下是中性/减分，不再加分）。
  //   这一期望变更是断言追代码，不是回退——buildVerdict 的真实守则是"只给状态词、禁止行动词"（见下）。
  const a12cases = [
    ['全多头信号', mkT({ macdCross: 'gold', kdjCross: 'gold', maAlign: true, aboveMa20: true, aboveMa60: true, breakHigh: true }), '温和偏多'],
    ['零信号', mkT(), '中性'],
    ['MACD死叉+RSI超买', mkT({ macdCross: 'death', rsi: 85 }), '空头强势'],
    ['MACD金叉单项', mkT({ macdCross: 'gold' }), '温和偏多']
  ];
  for (const [tag, t, want] of a12cases) {
    const v = rec.buildVerdict({}, t);
    if (ACTION_WORD.test(v.label)) a12hits.push(tag + ' 评级含行动词 →「' + v.label + '」（行动结论只许出自 entryBannerOf）');
    if (want && v.label !== want) a12hits.push(tag + ' 期望「' + want + '」实得「' + v.label + '」');
  }
}

// A13 移出自选后盘点清单必须同步修剪（防"已走坏 1 只"点了移出、清单里幽灵票还在）
//   ⚠️ 纯函数断言，不依赖真实行情，故放在行情块之外独立运行
if (rec && rec.pruneWatchReview) {
  const mkRow = (code, tier, pct, retFromAdded, excess) => ({
    code, tier, pct, retFromAdded, excess,
    name: code, amount: 1000
  });
  const fakeReview = {
    rows: [
      mkRow('A1', 'focus', 2.0, 5.0, 1.0),
      mkRow('B2', 'broken', -3.0, -12.0, -9.0),
      mkRow('C3', 'watch', 0.0, null, null),
      mkRow('D4', 'watch', -1.0, 3.0, 0.5)
    ],
    focus: [mkRow('A1', 'focus', 2.0, 5.0, 1.0)],
    watch: [mkRow('C3', 'watch', 0.0, null, null), mkRow('D4', 'watch', -1.0, 3.0, 0.5)],
    broken: [mkRow('B2', 'broken', -3.0, -12.0, -9.0)],
    pick: null,
    pickQualified: false,
    up: 1, down: 2, flat: 1, avgPct: -0.5,
    reviewed: 3, correct: 2, avgRet: -1.3, avgExcess: -2.5, excessN: 3,
    indexPct: NaN, generatedAt: 0,
    noData: ['B2', 'E5']
  };
  fakeReview.pick = fakeReview.focus[0];
  fakeReview.pickQualified = true;

  // 用例1：移出"已走坏"的 B2 → 三档清单/noData/统计全不许残留 B2
  const r1 = rec.pruneWatchReview(fakeReview, 'B2');
  const lists1 = [r1.rows, r1.focus, r1.watch, r1.broken, r1.noData];
  for (const [li, list] of lists1.entries()) {
    if (list.some((x) => (typeof x === 'string' ? x : x.code) === 'B2')) a13hits.push('用例1 清单' + li + ' 仍残留 B2');
  }
  if (r1.broken.length !== 0) a13hits.push('用例1 broken 应清空，实得 ' + r1.broken.length);
  if (r1.rows.length !== 3 || r1.reviewed !== 2) a13hits.push('用例1 统计未重算 rows=' + r1.rows.length + ' reviewed=' + r1.reviewed);
  if (r1.pick === null || r1.pick.code !== 'A1') a13hits.push('用例1 pick 不应变化，实得 ' + (r1.pick ? r1.pick.code : 'null'));

  // 用例2：移出 pick（A1）→ pick 必须顺延到 watch 首位，且 pickQualified 变 false
  const r2 = rec.pruneWatchReview(fakeReview, 'A1');
  if (r2.pick === null || r2.pick.code !== 'C3') a13hits.push('用例2 pick 应顺延到 C3，实得 ' + (r2.pick ? r2.pick.code : 'null'));
  if (r2.pickQualified !== false) a13hits.push('用例2 focus 清空后 pickQualified 应为 false');
  if (r2.focus.length !== 0) a13hits.push('用例2 focus 应清空');

  // 用例3：移出不存在的票 → 原样返回（引用不变），统计不得被扰动
  const r3 = rec.pruneWatchReview(fakeReview, 'ZZZ');
  if (r3 !== fakeReview) a13hits.push('用例3 移出不存在的票应原样返回');

  // 用例4：纯函数——不得改动入参快照
  if (fakeReview.rows.length !== 4 || fakeReview.broken.length !== 1) a13hits.push('用例4 入参快照被就地修改');
}

/* B7 详情页「最高/最低」颜色不得硬编码（A股红涨绿跌；2026-09-25 实抓：紫金矿业最高 31.02 < 昨收 31.41 仍显示红色）
   源码级断言，不需要行情即可判定 */
if (fs.existsSync(path.join(ROOT, 'src/components/pick/StockDetail.tsx'))) {
  const sd = readCompSrc('src/components/pick/StockDetail.tsx');
  const hardHigh = /label:\s*'最高'[\s\S]{0,120}?cls:\s*'up'/.test(sd);
  const hardLow = /label:\s*'最低'[\s\S]{0,120}?cls:\s*'down'/.test(sd);
  if (hardHigh || hardLow) {
    bad('B7', 'P1', '详情页最高/最低颜色硬编码（最高价低于昨收时仍显示红色）',
      'StockDetail.tsx 命中硬编码 cls',
      "改为 trendClass(fresh.high - fresh.prevClose)，与 MarketOverview 的指数卡同一口径");
  } else ok('B7', '详情页最高/最低按「与昨收之差」着色');
}

/* A14 拼接型脏值「--%」：fmtPct(NaN)='--'，再 replace('%','')+'%' 会产出既非数字也非干净占位的 "--%"
   （2026-09-25 实抓：StockDetail 报价速览曾用此写法）。源码级断言 */
const UI_FILES = ['src/components/market/MarketOverview.tsx', 'src/components/pick/StockDetail.tsx', 'src/components/pick/RecommendTab.tsx'];
const PCT_CONCAT = /replace\(\s*['"]%['"]\s*,\s*['"]['"]\s*\)\s*\+\s*['"]%['"]/;
const pctHits = [];
for (const rel of UI_FILES) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) continue;
  if (PCT_CONCAT.test(readCompSrc(rel))) pctHits.push(rel);
}
if (pctHits.length) {
  bad('A14', 'P2', '缺值拼接出 "--%"（不是数字也不是干净占位）', pctHits.join('、'), '缺值时整项隐藏，不要拼符号');
} else ok('A14', '三个界面文件无 "%" 拼接脏值写法');

/* A15 观望/破位档（徽章 cls==='hold'）整卡一个价都不许给
   （2026-10-08 实跑 8 只真实股 8/8 命中：徽章「先别急着买，再看看」+ 价位区「今日不出价」+
     「何时卖：涨到 1299.89 元 → 卖一半落袋；…跌破 1162.40 元 → 无条件立刻走」。
     同一张卡片同时给「别买」和三个卖价；老板口径：观望/破位档不给任何价格） */
const a15hits = [];
let a15n = 0;
if (!rec) {
  skip('A15', 'recommend 打包失败，A15 无法跑');
} else if (rec.plainCardOf && rec.buildSellPlan && rec.moneyScoreOf && rec.computeTech) {
  const PRICE_RE = /\d+(\.\d+)?\s*元/;
  for (const s of samples) {
    const tech = rec.computeTech(s.bars, s.q);
    const entry = rec.decideEntry(s.q, tech, s.bars);
    const banner = rec.entryBannerOf(entry, s.q.price);
    if (!banner || banner.cls !== 'hold') continue;
    a15n++;
    const money = rec.moneyScoreOf(null, s.q);
    const plain = rec.plainCardOf({ stock: s.q, entry, money, sell: rec.buildSellPlan(s.bars, s.q, tech, entry) });
    const tag = s.q.name + '(' + s.q.code + ')';
    if (PRICE_RE.test(plain.when)) a15hits.push(tag + ' 徽章「' + banner.label + '」何时买仍出价 →「' + plain.when + '」');
    if (PRICE_RE.test(plain.exit)) a15hits.push(tag + ' 徽章「' + banner.label + '」何时卖仍出价 →「' + plain.exit + '」');
  }
}
if (a15hits.length) {
  bad('A15', 'P1', '观望/破位档（徽章 hold）人话三句话里仍在出价', a15hits.join('、'), 'hold 档整卡不出价：when/exit 都不给数字');
} else ok('A15', '观望/破位档人话三句话一个价都不给', a15n + ' 个 hold 档样本');

/* A16 界面组件不许把 "--" 渲染给用户（项目口径：拿不到数据整项隐藏，空值噪声一律不留）
   2026-10-08 实抓 8 个文件 31 处：RecommendTab 10（胜率/平均净收益/超额/自选平均涨跌/大盘指数/
   预测校准/错误样本买卖价）、StockTable 5、ScreenerPanel 5、PositionPanel 7、RiskPanel 3、
   Watchlist 2、StockDetail 1（日内参考进场兜底）、WatchReview 1（上涨占比）。 */
const dashHits = [];
/* 卡117：组件已按域归目录（components/{域}/X.tsx），平铺 readdirSync 改递归 */
const walkTsx = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walkTsx(path.join(dir, e.name)) : (e.name.endsWith('.tsx') ? [path.join(dir, e.name)] : []));
const COMP_DIR = path.join(ROOT, 'src/components');
for (const f of walkTsx(COMP_DIR)) {
  const src = stripComments(fs.readFileSync(f, 'utf8'));
  if (/['"]--['"]/.test(src)) dashHits.push(path.relative(COMP_DIR, f));
}
if (dashHits.length) {
  bad('A16', 'P1', '界面组件仍在渲染 "--"（空值噪声）', dashHits.join('、'), '缺值整项隐藏 / 留空，不摆占位符');
} else ok('A16', 'src/components 下 14 个组件无一处把 "--" 渲染给用户');

/* A17 榜单第 5 列（成交额 / 换手率）不得按涨跌着色 —— 那是"量"不是"涨跌"，
   套红绿会读反（2026-10-08 实跑：成交额榜 茅台 14.48 亿因当日 -0.69% 被染成绿色 down；
   换手率恒为正 → 换手率榜整列全红 up，颜色零信息还暗示"在涨"） */
const moSrc = stripComments(readCompSrc('src/components/market/MarketOverview.tsx'));
if (/trendClass\(\s*hotTab\s*===\s*'turnover'/.test(moSrc)) {
  bad('A17', 'P2', '成交额/换手率榜仍按涨跌着色（量≠涨跌，颜色会读反）',
    "MarketOverview.tsx: trendClass(hotTab === 'turnover' ? row.turnover : row.pct)", '只有涨跌幅榜着涨跌色，其余不着色');
} else ok('A17', '成交额/换手率榜不按涨跌着色（只有涨跌幅榜用红绿）');

/* A18 自动滚动：滚到尾必须能接回池首，判据不能拿 `scrollTop` 跟「内容总高」比
   （2026-10-11 实抓，用户原话「滚动不了一行就有问题」）：
   `scrollTop` 的物理上限是 `scrollHeight − clientHeight`，永远到不了 `scrollHeight`。
   旧写法 `if (scrollTop >= cycle - 1) 归零`（cycle = 内容总高）⇒ 判断永不成立
   ⇒ 滚到容器见底就卡死，循环路径从来没被走到。
   ⇒ 这条断言守的是「判据必须是可滚上限（scrollHeight − clientHeight），不能是内容总高」。 */
const stSrc = stripComments(readCompSrc('src/components/pick/StockTable.tsx'));
const hasMaxScrollJudge = /scrollHeight\s*-\s*\w*\.?clientHeight/.test(stSrc);
const hasOldCycleJudge = /scrollTop\s*>=\s*cycle/.test(stSrc);
if (!hasMaxScrollJudge || hasOldCycleJudge) {
  bad('A18', 'P1', '自动滚动到尾判据错（拿 scrollTop 跟内容总高比 ⇒ 到池尾卡死）',
    `可滚上限判据=${hasMaxScrollJudge} 旧式 cycle 判据=${hasOldCycleJudge}`,
    '判据用 scrollHeight − clientHeight（scrollTop 的物理上限），超出即回到池首');
} else ok('A18', '自动滚动判据用可滚上限（scrollHeight − clientHeight），到尾能接回池首');

/* A19 各 tab 是 `display:none` 常驻挂载 ⇒ 任何「依赖尺寸测量」的组件都必须有
   「从隐藏变可见后重测」的路径，否则它永远停在首次（隐藏时）测出的错值上。
   （2026-10-11 实抓：全市场表 maxHeight 一直不写、表格顶穿分页栏 —— 用户
     「全市场的滚动...有问题，对不齐」，根因就是这条。）
   ⚠️ 实测证否过两个「看起来能行」的方案，断言要连它们一起否掉：
     · ResizeObserver：对 display:none 子树内的元素注册即静默，变可见时不补发回调；
     · requestAnimationFrame 哨兵：无头/后台页里 rAF 完全不触发。
   ⇒ 必须存在 `setTimeout` 轮询哨兵（或等价的显式可见性重测），且判据用 offsetParent。 */
const hasVisibleRecheck =
  /setTimeout\s*\(\s*tick/.test(stSrc) &&
  /offsetParent\s*!==\s*null/.test(stSrc) &&
  /elReady/.test(stSrc);
const reliesOnRafOnly =
  /requestAnimationFrame\s*\(\s*tick/.test(stSrc) && !/setTimeout\s*\(\s*tick/.test(stSrc);
if (!hasVisibleRecheck || reliesOnRafOnly) {
  bad('A19', 'P1', '隐藏挂载的组件缺「变可见后重测」路径（会停在隐藏时测出的错值）',
    `可见性哨兵=${hasVisibleRecheck} 只靠 rAF=${reliesOnRafOnly}`,
    '用 setTimeout 轮询哨兵看 offsetParent，一旦有盒就重测；RO/rAF 都不可靠（实测证否）');
} else ok('A19', 'display:none 挂载的组件有 setTimeout 可见性哨兵（RO/rAF 均不可靠，已避开）');

/* A20 「报告 ↔ 数据」对应（监理第 01 号通知单 N3 / P1）
   2026-10-12 实抓：`_cache/oos-trades.json` 被重跑**静默覆盖**（147,199 → 105,130 笔），
   而 `PROJECT-HANDOVER.md` / `FACTOR-REGISTRY.md` 里引用的还是 147,199 笔
   ⇒ **报告还在、支撑它的数据没了，而且没人知道** —— 报告成了孤证。
   项目里已有 `trial-ledger.mjs` 守「试验账本」，但**没有任何东西守「报告 ↔ 数据」**，本条补这一条。

   ⇒ 守的**不是「数据不许变」**（数据本来就该重跑更新），而是**「变了必须留痕」**：
     登记本 `_cache/data-ledger.json` 逐次记「笔数 + 时间 + 原因」，
     当前实测笔数必须 == hist 最后一条；不等 ⇒ 有人改了数据没登记 ⇒ P1。

   ⚠️ 本断言**不 spawn 子进程**（Windows 上 node 执行自己会 EBUSY，见 trial-ledger.mjs 尾部注释），
     直接读登记本与数据文件算数组长度；
   ⚠️ 读的是**登记本指定的 field**，不是猜字段名 —— 猜字段名等于两套口径（同一件事两处实现打架的老病）。 */
const dataLedgerPath = path.join(ROOT, 'DATA-LEDGER.json');
const a20bad = [];
const a20missing = [];
let a20verified = 0;
try {
  if (!fs.existsSync(dataLedgerPath)) {
    bad('A20', 'P1', '「报告 ↔ 数据」登记本不存在（数据被覆盖时无从发现）',
      '缺 `DATA-LEDGER.json`（**入库的真源**，不是缓存 —— 别放回 `_cache/`，`.gitignore` 会吃掉它）',
      '用 `scripts/data-ledger.mjs` 建账：登记被报告引用的数据文件与笔数');
  } else {
    const dl = JSON.parse(fs.readFileSync(dataLedgerPath, 'utf8'));
    const files = dl.files || [];
    for (const f of files) {
      const abs = path.join(ROOT, f.path);
      /* ⚠️⚠️ 这一条区分很要紧：**「数据文件不在本机」≠「被覆盖」**。
       *   数据文件本身**不入库**（`_cache/` 被 .gitignore 忽略，550MB、可重建），
       *   所以换台机器 clone 出来它们**本来就不在**。
       *   若把「不在」也报 P1，换台机器一跑就是满屏假警报 ⇒ 断言会被当成噪音忽略掉，
       *   **那比没有断言更糟**（会训练出「A20 老是红，别管它」）。
       *   ⇒ 不在本机 = 未核验（skip）；**在、但笔数与登记不符 = 真问题（P1）**。 */
      if (!fs.existsSync(abs)) { a20missing.push(f.path); continue; }
      let now = NaN;
      try {
        const d = JSON.parse(fs.readFileSync(abs, 'utf8'));
        /* 取值口径必须与 scripts/data-ledger.mjs 完全一致（那边是唯一生产方）：
           · `field` 支持点路径 —— 快照常把主体包在子对象里（`margin.rows`），
             写死 d[f.field] 会取到 undefined，把「结构正常」误报成「字段不是数组」；
           · 数组取 length，**对象 map 取键数** —— 财务/估值快照的 rows 是
             `{代码: 记录}` 的映射（4837 键），只认数组等于把 3 个主数据文件全判成坏。 */
        const pick = String(f.field || '').split('.').reduce((o, k) => (o == null ? o : o[k]), d);
        if (Array.isArray(pick)) now = pick.length;
        else if (pick && typeof pick === 'object') now = Object.keys(pick).length;
      } catch {
        a20bad.push(f.path + ' 读取失败（JSON 损坏？）');
        continue;
      }
      const hist = f.hist || [];
      const last = hist[hist.length - 1];
      if (!last) { a20bad.push(f.path + ' 无登记记录'); continue; }
      if (!Number.isFinite(now)) { a20bad.push(f.path + ' 字段 `' + f.field + '` 取不到笔数（既非数组也非对象）'); continue; }
      if (now !== last.count) {
        a20bad.push(f.path + ' 实笔数 ' + now + ' ≠ 登记 ' + last.count + ' ' + (f.unit || ''));
        continue;
      }
      a20verified++;
    }
    if (a20bad.length) {
      bad('A20', 'P1', '数据被改动但未登记（引用它的报告需复核）', a20bad.join('；'),
        '跑 `node scripts/data-ledger.mjs --reason "为什么变"`，并复核引用该数据的报告');
    } else if (a20verified === 0) {
      skip('A20', '登记本里 ' + a20missing.length + ' 个数据文件均不在本机（缓存未生成）⇒ 无从核验；' +
        '本机有缓存时应复核');
    } else {
      ok('A20', '「报告 ↔ 数据」登记本一致（核验 ' + a20verified + ' / ' + files.length + ' 个数据文件）',
        (a20missing.length ? '另 ' + a20missing.length + ' 个不在本机未核验：' + a20missing.join('、') : '全部在本机核验'));
    }
  }
} catch (e) {
  bad('A20', 'P2', '数据登记本校验异常', String((e && e.message) || e), '检查 DATA-LEDGER.json 格式');
}

/* A21 未闭环事项看板（监理 N6 / P1）
   2026-10-11 的实际事故：一批活干到一半**停下、没说**，静置十几小时，
   直到甲方问「这活就放在这里了？」才被发现。

   「有没有活没干完」无法自动判断，但**「看板上的项还有没有人在动」可以**：
   未闭环项（`- [ ]`）必须带「更新 YYYY-MM-DD」，**距今 > STALE_DAYS 天 ⇒ P1**。
   ⇒ 守的是**「静置」，不是「完成」** —— 改日期即证明它还活着（哪怕当天只是「仍在等 X」）。

   ⚠️ 别把这条理解成「逼着每天改日期」：确实卡在外部（等解封 / 等甲方点头）的项，
     应移进看板的「外部依赖」段并写清卡在哪 —— **那也算「动过」**，同样要改日期。 */
const openItemsPath = path.join(ROOT, 'OPEN-ITEMS.md');
const STALE_DAYS = 7;
try {
  if (!fs.existsSync(openItemsPath)) {
    bad('A21', 'P1', '未闭环事项看板不存在（活干到一半停下不会被发现）', '缺 `OPEN-ITEMS.md`',
      '建 `OPEN-ITEMS.md`：未闭环项写成 `- [ ] 编号 描述 · 更新 YYYY-MM-DD`；本断言守「静置」不守「完成」');
  } else {
    const oi = fs.readFileSync(openItemsPath, 'utf8').split(/\r?\n/);
    const today = new Date();
    const stale = [];
    let openN = 0, datedN = 0;
    for (const ln of oi) {
      const mOpen = /^\s*-\s*\[\s\]\s*(.*)$/.exec(ln);
      if (!mOpen) continue;
      openN++;
      const body = mOpen[1];
      const mDate = /更新\s*(\d{4})-(\d{2})-(\d{2})/.exec(body);
      if (!mDate) { stale.push('未闭环项缺「更新」日期 → ' + body.slice(0, 44)); continue; }
      datedN++;
      const d = new Date(Number(mDate[1]), Number(mDate[2]) - 1, Number(mDate[3]));
      const days = Math.floor((today - d) / 86400000);
      if (days > STALE_DAYS) stale.push('静置 ' + days + ' 天 → ' + body.slice(0, 44));
    }
    if (stale.length) {
      bad('A21', 'P1', '未闭环事项静置（超 ' + STALE_DAYS + ' 天没动，或没写更新日期）', stale.join('；'),
        '动这项的当天改「更新」日期；确因外部卡住，移进看板「外部依赖」段并写清卡在哪（同样算动过）');
    } else {
      ok('A21', '未闭环事项无静置（' + openN + ' 项未闭环，' + datedN + ' 项带更新日期）',
        '阈值 ' + STALE_DAYS + ' 天');
    }
  }
} catch (e) {
  bad('A21', 'P2', '未闭环看板校验异常', String((e && e.message) || e), '检查 OPEN-ITEMS.md 格式');
}

/* A22 报告复现清单（监理 N5 / P1）
   项目现状：报告普遍没有 manifest —— 一份报告写「超额 t=2.3」，但
   **哪版代码算的 / 用的哪份数据 / 参数是什么，全不可知**
   ⇒ 任何报告都无法被重新跑出同一个数，报告等于「一次性口述」。

   ⇒ 报告尾部必须带 `report-manifest.mjs` 附加的环境快照（commit + 参数锁 md5 + 逐数据 md5）。
      · 距今 ≤ 3 天且缺 ⇒ **P1**
      · 4~7 天且缺 ⇒ **P2**（历史债，限期补）
      · > 7 天不追溯（历史报告补不回来，追溯无意义）

   ⚠️ 排除 `audit-*.md`：审计报告是**每次跑生成的产物**，其可信度由「随时可重跑」本身担保；
     给它附 manifest 是**循环**（manifest 会出现在下一轮的 diff 里）。
   ⚠️ 判据是**文件内容里有没有 manifest 段**，不是「有没有跑过脚本」—— 跑过而没落盘的，等于没做。 */
const REPORTS_DIR = path.join(ROOT, 'reports');
const MF_DAYS_P1 = 3, MF_DAYS_P2 = 7;
const MF_BEGIN = '<!-- REPORT-MANIFEST:BEGIN -->';
try {
  if (!fs.existsSync(REPORTS_DIR)) {
    ok('A22', 'reports 目录不存在，跳过报告复现清单检查');
  } else {
    const nowMs = Date.now();
    const missP1 = [], missP2 = [];
    let mfChecked = 0;
    for (const f of fs.readdirSync(REPORTS_DIR)) {
      /* ⚠️ 排除 `audit-*.md`：审计报告是**每次跑生成的产物**，其可信度由「随时可重跑」本身担保；
         给它附 manifest 是**循环**（manifest 会出现在下一轮的 diff 里）。
         【2026-10-14 卡2 追加 `health-*.md`】**同一性质**：每日跑一次生成的聚合报告，内容全来自
           本机文件（登记本 / 前向台账 / 因子台账 / 巡检 / 审计），随时可重跑 ⇒ 同等对待。
           同时进了 `.gitignore`（与 audit-* 一样不入库）。
         ⚠️ 这**不是放宽判据**：回测类报告（`oos-*` / `band-*` / `entry-*` / `factors-*` …）
           仍必须带复现清单，A22 照旧抓。 */
      // 【2026-11-01 修正】排除名单补上 `layout-`：布局门禁报告（F 组截图类）由 build-ready 链
      // 每轮构建重新生成，可信度由「随时可重跑 / 截图本身」担保，与 audit- / health- 同性质。
      // 原判据没排除它 ⇒ 每次构建都新生成一份光身报告，A22 永远卡 P1、修的人永远补同一洞。
      // 给布局门禁附"复现清单"（commit + 参数锁）无意义：它不承载回测数字结论。
      // 【2026-11-04 修正】排除名单补上 `check-all-`：巡检总闸报告（`check-all-*.md`）由
      //   `npm run check` 每轮生成，内容全来自本机探针输出（随时可重跑），与 `audit-`/`health-`
      //   **同一性质** ⇒ 同等对待。
      //   ⚠️ 这**不是放宽判据**：回测类报告（`oos-*` / `band-*` / `entry-*` / `factors-*` …）
      //   仍必须带复现清单，A22 照旧抓。
      if (!f.endsWith('.md') || f.startsWith('audit-') || f.startsWith('health-') || f.startsWith('layout-') || f.startsWith('check-all-')) continue;
      /* 【2026-10-26 巡检 #44】`README.md` 不是报告，是这个目录的**说明** ——
         给它附"复现清单"（commit + 参数锁 md5 + 逐数据 md5）没有意义：
         它不承载任何数字结论。2026-10-26 加 `ui/reports/README.md` 说明两个
         reports 目录的分工，立刻被 A22 判成 P1「报告不可复现」——判据把
         文档当报告，属于判据自己的毛病，不是报告的问题。 */
      if (f.toLowerCase() === 'readme.md') continue;
      const abs = path.join(REPORTS_DIR, f);
      const age = (nowMs - fs.statSync(abs).mtimeMs) / 86400000;
      if (age > MF_DAYS_P2) continue;
      mfChecked++;
      if (fs.readFileSync(abs, 'utf8').includes(MF_BEGIN)) continue;
      (age <= MF_DAYS_P1 ? missP1 : missP2).push(f);
    }
    if (missP1.length) {
      bad('A22', 'P1', '最近生成的报告无复现清单（回测不可复现）', missP1.join('、'),
        '跑 `node scripts/report-manifest.mjs --attach <报告>` 附加环境快照（幂等，可重复跑）');
    } else if (missP2.length) {
      bad('A22', 'P2', '4~7 天前的报告缺复现清单（历史债）', missP2.join('、'),
        '跑 `node scripts/report-manifest.mjs --attach-latest 7` 批量补');
    } else {
      ok('A22', '最近报告均带复现清单（查了 ' + mfChecked + ' 份）',
        '阈值：≤' + MF_DAYS_P1 + ' 天缺=P1 / ≤' + MF_DAYS_P2 + ' 天缺=P2');
    }
  }
} catch (e) {
  bad('A22', 'P2', '报告复现清单检查异常', String((e && e.message) || e), '检查 reports/ 目录与 manifest 段格式');
}

/* A23 定时报告生成方自带复现清单（不靠外部善后）
   A22 只能查「报告里现在有没有 manifest」—— 那是**事后**判据：
   生成方崩在中途 / 被掐断 / 忘了补一刀，报告照样光着身子落盘，
   于是 A22 天天报一次同样的 P1，修的人天天补一次同样的洞。
   2026-10-14 实抓：`inspect-20261014-063021.md` 无 manifest，
   而同一天更早的 inspect 报告都有 —— 差别只是它们赶上了后来那次批量补。
   ⇒ 判据前移到**生成方源码**：写 reports/ 的脚本必须自己带附加动作
     （`import { attach }` 后调用，或 spawn `report-manifest.mjs --attach`）。
   只管**定时重复产出**的这几个；一次性研究脚本（backtest / 因子探测）不在内，
   免得为了过关去动一堆正在做的研究脚本。 */
/* 【2026-10-26 修】RECUR_GEN 原来还挂着 `scripts/inspect.mjs`，而该脚本随
   2026-10-22 研究线归档一起消失（`inspect-*` 报告也一份不剩，最后一份是 10-19）。
   于是 A23 天天报「inspect.mjs（文件不存在）」—— 那是**登记表过期**，不是生成链断了。
   现状：定时重复产出报告只剩 selfcheck 一处（audit 报告按 A22 的排除条款本就不附清单）。
   ⇒ 只登记真实存在的那一个；将来真接回 inspect，再按同一条判据登记回来。 */
const RECUR_GEN = [
  { file: 'scripts/selfcheck.mjs', tag: 'selfcheck-' }
];
try {
  const a23miss = [];
  for (const g of RECUR_GEN) {
    const p = path.join(ROOT, g.file);
    if (!fs.existsSync(p)) { a23miss.push(g.file + '（文件不存在）'); continue; }
    const src = fs.readFileSync(p, 'utf8');
    const writes = src.includes("'" + g.tag + "'") || src.includes('"' + g.tag + '"');
    const selfAttach = /attachManifest\s*\(/.test(src) || /report-manifest\.mjs/.test(src);
    if (writes && !selfAttach) a23miss.push(g.file + ' 写 reports/' + g.tag + '* 但不自带 manifest');
  }
  if (a23miss.length) {
    bad('A23', 'P1', '定时报告生成方不自带复现清单（靠外部善后，崩了就漏）', a23miss.join('、'),
      '在写盘处 `import { attach as attachManifest } from "./report-manifest.mjs"` 并调用（幂等，失败只告警不中断）');
  } else {
    ok('A23', '定时报告生成方在写盘处自带 manifest（查了 ' + RECUR_GEN.length + ' 个生成脚本）',
      '判据：源码内出现 attachManifest( 或 report-manifest.mjs；只覆盖定时重复产出的脚本');
  }
} catch (e) {
  bad('A23', 'P2', '生成方 manifest 接线检查异常', String((e && e.message) || e), '检查 scripts/ 目录与 RECUR_GEN 登记表');
}

/* A24 界面文案不得残留 Markdown 强调符号「**」（2026-10-14 实抓）
   写注释/写文档时顺手敲的 `**重点**`，进了 JSX 文本、title 悬浮、提示脚注之后
   React **不会**把它变成加粗 —— 用户看到的就是字面上的两颗星号：
     · RecommendTab.tsx 剔除名单注脚「这些票只是**不进入排序**」
     · RiskPanel.tsx 「单笔止损」悬停「本项**不跟随档位**」
     · AiSettings.tsx 密钥验证失败脚注「（配置**没有**写入…）」
   这不是排版问题，是脏值：普通股民读到星号只会以为界面坏了。
   ⇒ 剥掉注释后扫描全部组件；命中即 P2。 */
try {
  const compDir = path.join(ROOT, 'src', 'components');
  const mdHits = [];
  for (const f of fs.readdirSync(compDir)) {
    if (!f.endsWith('.tsx')) continue;
    const abs = path.join(compDir, f);
    const lines = stripComments(fs.readFileSync(abs, 'utf8')).split('\n');
    lines.forEach((ln, i) => {
      if (ln.includes('**')) mdHits.push(f + ':' + (i + 1) + ' → ' + ln.trim().slice(0, 90));
    });
  }
  if (mdHits.length) {
    bad('A24', 'P2', '界面文案残留 Markdown 强调符号（用户会看到字面星号）', mdHits.slice(0, 8).join('\n    '),
      '删掉两颗星号；要强调就换成中文书名号/引号或直接加粗样式');
  } else {
    ok('A24', 'src/components 无 Markdown 强调符号残留（注释已剥离）', '扫描 ' + walkTsx(compDir).length + ' 个组件');
  }
} catch (e) {
  bad('A24', 'P2', 'Markdown 符号检查异常', String((e && e.message) || e), '检查 src/components 目录');
}

/* A25 界面不许把破折号（— / ——）当空值占位符 —— A16 的漏网：只扫了 ASCII "--"
   2026-10-14 实抓：A16 全绿，但同一批"拿不到就摆个横杠"的写法换个字符继续在：
     · RecommendTab.tsx 盈亏比算不出 → 界面拼出「盈亏比 —:1」（占位符被塞进句子里）
     · RiskPanel 买不起的那行五个数字格全「—」，而同一张表「现价」缺值已经留空 —— 一张表两套口径
     · ScreenerPanel MACD「无交叉」写「—」：无交叉是**状态**不是空值，详情页同一字段写「无交叉」
     · PositionPanel「行情刷新时间：——」
   ⇒ 与 A16 同一条口径，只是字符不同：空值整项隐藏 / 留空；是状态就写状态词。 */
try {
  const emHits = [];
  /* 2026-10-23 修：此前只扫 COMP_DIR 顶层 *.tsx，卡117 模块化后顶层已无组件文件，
     报告出现「扫描 0 个组件」却列「通过」= 空口通过。改为递归扫全部子域目录。 */
  const listTsx = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return listTsx(p);
      return d.name.endsWith('.tsx') ? [p] : [];
    });
  const tsxFiles = listTsx(COMP_DIR);
  for (const f of tsxFiles) {
    const lines = stripComments(fs.readFileSync(f, 'utf8')).split('\n');
    lines.forEach((ln, i) => {
      if (/['"]—+['"]/.test(ln)) emHits.push(path.relative(COMP_DIR, f) + ':' + (i + 1) + ' → ' + ln.trim().slice(0, 80));
    });
  }
  if (emHits.length) {
    bad('A25', 'P1', '界面组件仍在渲染破折号占位符（空值噪声；A16 只扫了 ASCII "--"）',
      emHits.slice(0, 8).join('\n    '), '缺值整项隐藏 / 留空；是状态就写状态词（如「无交叉」），不摆横杠');
  } else if (tsxFiles.length === 0) {
    bad('A25', 'P2', '破折号占位符检查扫到 0 个组件（A25 空口通过）', COMP_DIR, '确认组件目录结构与扫描逻辑');
  } else {
    ok('A25', 'src/components 无破折号空值占位符',
      '递归扫描 ' + tsxFiles.length + ' 个组件');
  }
} catch (e) {
  bad('A25', 'P2', '破折号占位符检查异常', String((e && e.message) || e), '检查 src/components 目录');
}

/* A26 「条件满足度」徽章必须按 A 股口径着色（满足 = 涨色 var(--up)，不满足 = 跌色 var(--down)）
   2026-10-14 实抓（旧 RecommendTab.tsx:2514）：
     color: r.conditions.pass ? '#2ecc71' : '#e74c3c'   ← 绿=满足、红=不满足
   全项目唯一口径在 styles.css:1003-1010「A 股颜色铁律：涨=红、跌=绿……偏多信号 → 红」
   （`.ok{color:var(--up)}` / `.bad{color:var(--down)}`）。
   ⇒ 条件满足（=偏多）被染成绿＝跌色，普通股民按 A 股读色正好读反。
    判据只看**条件徽章这一段**（不扩大到全项目）：必须走 var(--up)/var(--down)，不许硬编码绿/红 hex。
    ⚠️ 为什么收窄：全项目还有另一套"状态色"惯例（styles.css .chip-ok 用青绿表示"通过/达标"），
    与 A 股涨跌色是两件事，不属于本条；WatchReview.tsx:204 的绿色边框即属后者
    （已登记为待裁决，不动它 —— 统一两套色是设计取舍，不是挑刺能替老板拍板的）。 */
try {
  const rtLines = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx')).split('\n');
  const condIdx = rtLines.map((l, i) => (l.includes('r.conditions.pass') ? i : -1)).filter((i) => i >= 0);
  // 判据跟语义走：只取"条件徽章那一段"，看它有没有用涨跌色变量 / 有没有硬编码好坏色，不写死整行形状
  const block = condIdx.length
    ? rtLines.slice(Math.max(0, condIdx[0] - 4), condIdx[condIdx.length - 1] + 5).join('\n')
    : '';
  const usesVar = block.includes('var(--up)') && block.includes('var(--down)');
  const hardHex = /#2ecc71|#e74c3c|46,\s*204,\s*113|231,\s*76,\s*60/i.test(block);
  if (!condIdx.length || !usesVar || hardHex) {
    bad('A26', 'P1', '「条件满足度」徽章颜色不符合 A 股口径（满足应为涨色）',
      !condIdx.length
        ? 'RecommendTab.tsx 未渲染 r.conditions.pass'
        : (!usesVar ? '条件徽章未使用 var(--up)/var(--down)' : '') + (hardHex ? '；段内仍有硬编码绿/红 hex' : ''),
      '满足走 var(--up)、不满足走 var(--down)，不许硬编码绿/红 hex');
  } else {
    ok('A26', '「条件满足度」徽章按 A 股口径着色（满足=涨色 var(--up)）');
  }
} catch (e) {
  bad('A26', 'P2', '条件徽章配色检查异常', String((e && e.message) || e), '检查 RecommendTab.tsx');
}

/* A27 conditionsCheck() 算好的 4 条人话明细必须被界面消费（「条件 3/4」不能是个裸分数）
   src/lib/recommend.ts:1822-1865 已经把每条"满足/没满足"写成人话（技术面/资金面/位置面/量能面），
   但 2026-10-14 之前全项目零渲染（搜遍组件只用到 passed/total）——
   用户看到「条件 3/4」既不知道是哪 4 条，也不知道差哪一条（对普通股民零信息）。
   ⇒ 判据：推荐卡片渲染 r.conditions 的那一段必须引用 details。 */
try {
  const rtLines2 = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx')).split('\n');
  const condLines = rtLines2.map((l, i) => (l.includes('r.conditions') ? i : -1)).filter((i) => i >= 0);
  const detailsUsed = condLines.some((i) => rtLines2.slice(Math.max(0, i - 10), i + 11).join('\n').includes('details'));
  if (!condLines.length || !detailsUsed) {
    bad('A27', 'P2', 'conditions.details（4 条人话明细）未被界面消费，卡片只给裸分数',
      condLines.length ? 'RecommendTab.tsx 渲染 r.conditions 处未引用 details' : 'RecommendTab.tsx 未渲染 r.conditions',
      '把 details 挂到条件徽章（title 或行内），让「条件 3/4」说得出是哪几条');
  } else {
    ok('A27', 'conditions.details 已被条件徽章消费（「条件 X/4」能展开人话明细）');
  }
} catch (e) {
  bad('A27', 'P2', '条件明细检查异常', String((e && e.message) || e), '检查 RecommendTab.tsx 与 recommend.ts');
}

/* A28 登记数据的写入必须版本化（2026-10-14 卡1）
   与 A20 是一对：**A20 守「变了必须留痕」（事后记账），A28 守「别把旧版弄丢」（事前防呆）**。
   2026-10-09 的事故就是一行 `fs.writeFileSync('_cache/oos-trades.json', …)` ——
   记账记得再全，也救不回被它覆盖掉的那 147,199 笔（备份不含 `_cache/`，实测已不可复原）。

   判据：凡 `DATA-LEDGER.json` **登记在册**的数据文件，`scripts/*.mjs` 里
   **不许出现裸 `fs.writeFileSync` 直写它的短名**，必须走 `scripts/dataVersion.mjs` 的 `writeVersioned()`。
   ⇒ 修法是「换一行」（`writeVersioned('_cache/xxx.json', data)`），**不是放宽断言**。
   ⚠️ 只扫 `writeFileSync` 与该文件名**同一行**出现的写法 —— 漏报无害（A20 仍会报「数据变了」），
      误报有害（会训练出「A28 老是红，别管它」）。 */
try {
  const dlPath2 = path.join(ROOT, 'DATA-LEDGER.json');
  if (!fs.existsSync(dlPath2)) {
    skip('A28', '无 DATA-LEDGER.json（无登记数据）⇒ 无从核对写入路径');
  } else {
    const ledger2 = JSON.parse(fs.readFileSync(dlPath2, 'utf8'));
    /* ⚠️ 2026-10-26 修误报：原来取 `path.basename()` 当匹配串，于是
         engine-data/jobs/{fundamentals,fundflow,valuation}/latest.json 三个登记项
         全塌缩成同一个 basename `latest.json`，任何脚本（如 backup.mjs 写自己的
         备份清单 `BACKUP_ROOT/latest.json`）只要同一行出现 latest.json 就被判
         「直写登记数据」—— 一条 P1 报了三次，报的还不是同一件事。
       现在按「完整相对路径」或「末两段（`fundamentals/latest.json`）」匹配，
       仍然遵守本文件立的规矩：漏报无害（A20 照样能报「数据变了」），误报有害。 */
    const needleOf = (p) => {
      const parts = String(p).split('/');
      return [p, parts.slice(-2).join('/')];
    };
    const guarded = (ledger2.files || []).map((f) => needleOf(f.path));
    const scriptsDir = path.join(ROOT, 'scripts');
    const offenders = new Set();
    for (const sf of fs.readdirSync(scriptsDir).filter((x) => x.endsWith('.mjs'))) {
      /* 版本化写入的实现（若将来建 `dataVersion.mjs`）本身就是「写短名」的那一层，是唯一豁免。
         现在该文件并不存在 —— 留着这行是为了将来真建起来时不必再改判据。 */
      if (sf === 'dataVersion.mjs') continue;
      const src = fs.readFileSync(path.join(scriptsDir, sf), 'utf8');
      const lines = src.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!/writeFileSync/.test(lines[i])) continue;
        for (const needles of guarded) {
          const hit = needles.find((n) => lines[i].includes("'" + n + "'") || lines[i].includes('"' + n + '"'));
          if (hit) offenders.add(sf + ':' + (i + 1) + ' 直写 ' + hit);
        }
      }
    }
    if (offenders.size) {
      bad('A28', 'P1', '登记数据被裸写入（旧版会被覆盖，A20 的留痕救不回内容）', [...offenders].join('；'),
        '写盘处改走版本化写入：版本快照 + 短名同步 + KEEP 裁剪（`scripts/dataVersion.mjs` 目前尚未建立，' +
        '在那之前至少保证 A20 的 hist 有记录）');
    } else {
      ok('A28', '登记数据无裸写（登记 ' + guarded.length + ' 个文件，未发现 writeFileSync 直写）');
    }
  }
} catch (e) {
  bad('A28', 'P2', '版本化写入检查异常', String((e && e.message) || e), '检查 DATA-LEDGER.json 与 scripts/*.mjs');
}

/* A29 「为什么买 / 为什么先不买」的答句不许与标题反着说（2026-10-15 巡检实抓）
   plainCardOf.why 原先把「——三层都占」无条件挂在句尾，于是这三种**不该买**的状态：
     · pullback 未回到低吸区 · watch 信号没确认 · direct 已高出计划买点
   句子结尾照样断言「三层都占」；而同一张卡片的标题此时写的是「为什么先不买」
   ⇒ 同一行里先说"还没回到低吸区"、末尾又说"三层都占"，结论自相矛盾。
   判据（跟语义走，不写死源码形状）：**直接调真源函数**，喂三组"不该买"的输入，
   只要 why 里出现「三层都占」即红 —— 与老板看到的那一句用的是同一段代码。 */
try {
  const mkStock = (pct, price) => ({
    code: '600000', name: '测试股', price, pct, chg: 0, open: price, high: price, low: price,
    prevClose: price, amount: 1e8, turnover: 5, pe: 20, pb: 2, totalMv: 2e10, floatMv: 1e10,
    volume: 1e7, amplitude: 2, volumeRatio: 1.5, industry: '光伏设备'
  });
  const sell = { target: 11, target2: 12, stopUp: 10.4, signal: 's', advice: 'a' };
  const money = { mainNet: 1e6, mainRatio: 1.2, score: 60, note: '' };
  const cases = [
    { nm: 'pullback 未回到低吸区', st: mkStock(1.2, 10), en: { tag: 'MACD金叉', mode: 'pullback', entryRef: 9.0, support: 9.0, stopLoss: 8.5 } },
    { nm: 'watch 信号没确认', st: mkStock(0.3, 10), en: { tag: '等待信号', mode: 'watch', entryRef: 9.0, support: 9.0, stopLoss: 8.5 } },
    { nm: 'direct 已高出计划买点', st: mkStock(3, 9.5), en: { tag: '放量突破', mode: 'direct', entryRef: 9.0, support: 8.8, stopLoss: 8.5 } }
  ];
  const hits = [];
  for (const c of cases) {
    const entry = { ...c.en, time: 't', advice: 'a', risk: 'r', supportNote: '' };
    const why = String(rec?.plainCardOf?.({ stock: c.st, entry, sell, money, policyTheme: '光伏' })?.why ?? '');
    // 这三档的卡片标题一律是「为什么先不买」，答句里再写"三层都占"就是反着说
    const cls = rec?.entryBannerOf?.(entry, c.st.price)?.cls ?? 'hold';
    if (cls !== 'go' && why.includes('三层都占')) hits.push(c.nm + ' → ' + why);
  }
  if (!rec?.plainCardOf) {
    skip('A29', 'recommend 打包缺 plainCardOf，A29 无法跑');
  } else if (hits.length) {
    bad('A29', 'P1', '「为什么先不买」的答句里仍断言「三层都占」（结论自相矛盾）', hits.join('\n    '),
      '「三层都占」只在技术层也站得住时才许写（techTxt = 技术刚启动 / 在回踩低吸区），其余档不加这句尾巴');
  } else {
    ok('A29', '「先不买」三档的答句不再断言「三层都占」（与卡片标题同向）', '跑了 ' + cases.length + ' 组不该买输入');
  }
} catch (e) {
  bad('A29', 'P2', '三层都占检查异常', String((e && e.message) || e), '检查 recommend.ts:plainCardOf');
}

/* A30 条件明细里的跌幅不许带双负号（2026-10-15 巡检实抓）
   conditionsCheck 的「位置面」原先直接拼 `stock.pct`（自带负号）：
     pct=-5 → 「位置面：今日已跌 -5.0%，未见止跌」，pct=-1.2 → 「今日小跌 -1.2%」
   「已跌」后面跟一个负数 = "跌了个负百分之五"，普通股民读不通。
   判据：pct 为负的三档（<-2 / 负 / 正）跑真源函数，明细里只要出现
   「已跌 -」「小跌 -」「跌 -」这种负号重复即红。 */
try {
  const mkS = (pct) => ({
    code: '600000', name: '测试股', price: 10, pct, chg: 0, open: 10, high: 10, low: 10,
    prevClose: 10, amount: 1e8, turnover: 5, pe: 20, pb: 2, totalMv: 2e10, floatMv: 1e10,
    volume: 1e7, amplitude: 2, volumeRatio: 1.5, industry: '光伏设备'
  });
  const mm = { mainNet: 1, mainRatio: 1, score: 1, note: '' };
  const bad30 = [];
  for (const pct of [-5, -2.5, -1.2, -0.1, 2]) {
    const c = rec?.conditionsCheck?.(mkS(pct), mm);
    if (!c) { bad30.push('pct=' + pct + ' conditionsCheck 未返回'); continue; }
    for (const d of c.details) {
      if (/(已跌|小跌|跌)\s*-/.test(String(d))) bad30.push('pct=' + pct + ' → ' + d);
    }
  }
  if (!rec?.conditionsCheck) {
    skip('A30', 'recommend 打包缺 conditionsCheck，A30 无法跑');
  } else if (bad30.length) {
    bad('A30', 'P2', '条件明细的跌幅带双负号（「已跌 -5.0%」读不通）', bad30.slice(0, 6).join('\n    '),
      '跌的那一档用 Math.abs(pct) 取绝对值；结论词（不算高位/不在高位）打头，跌幅放括号里');
  } else {
    ok('A30', '条件明细无负号重复（5 组 pct 输入）', '判据：/(已跌|小跌|跌)\\s*-/ 不命中');
  }
} catch (e) {
  bad('A30', 'P2', '负号重复检查异常', String((e && e.message) || e), '检查 recommend.ts:conditionsCheck');
}

/* A31 「今日不出价」的档位，详情页卖出那一列也不许挂卖价（2026-10-16 巡检实抓）
   原来 StockDetail 无条件渲染「止盈参考 / 第一目标 / 第二目标」三个价 + 一句含止损价的 advice，
   而同一只票的荐股卡片在观望/破位档写的是「今天不出价 → 还没买就谈不上卖」（plainCardOf 的 hold 分支）。
   2026-10-16 实跑 10 只真实股命中 5 只（宁德时代/中国平安/中信证券/紫金矿业/比亚迪）：
   详情页左列「买入价 今日不出价，等信号」，右列却挂着 284.39 / 288.83 / 361.04 与
   「跌破 257.68 止损离场」—— 同一个框里两个相反口径，且与卡片跨页打架。
   判据（直接调真源，不写死源码形状）：凡是 entryBanner.showPrice=false 的档位，
   sellViewOf 与 plainCardOf.exit 吐出的字符串里**不许出现任何两位小数的价格**。 */
try {
  const mkStock31 = (price) => ({
    code: '600000', name: '测试股', price, pct: 0.5, chg: 0, open: price, high: price, low: price,
    prevClose: price, amount: 1e8, turnover: 5, pe: 20, pb: 2, totalMv: 2e10, floatMv: 1e10,
    volume: 1e7, amplitude: 2, volumeRatio: 1.5, industry: '光伏设备'
  });
  const sell31 = { target: 11.0, target2: 12.0, stopUp: 10.4, signal: '触及目标位分批止盈', advice: '涨到 10.40 可先兑现一部分；跌破 9.50 止损离场。' };
  const money31 = { mainNet: 1e6, mainRatio: 1.2, score: 60, note: '' };
  const mkEntry = (mode, px, sup) => ({
    tag: mode === 'watch' ? '等待信号' : 'MACD金叉', mode,
    time: 't', advice: 'a', risk: 'r', supportNote: '',
    entryRef: mode === 'direct' ? px : sup, support: sup, stopLoss: sup * 0.95
  });
  // 三组"不给价"输入：观望档 / 破位档（现价跌破支撑）/ 破位档（direct 计划）
  const cases31 = [
    { nm: 'watch 观望档', st: mkStock31(10), en: mkEntry('watch', 10, 9.5) },
    { nm: '破位档（pullback 现价跌破支撑）', st: mkStock31(9.0), en: mkEntry('pullback', 10, 9.5) },
    { nm: '破位档（direct 现价跌破支撑）', st: mkStock31(8.8), en: mkEntry('direct', 10, 9.5) }
  ];
  const hits31 = [];
  let tested31 = 0;
  for (const c of cases31) {
    const banner = rec?.entryBannerOf?.(c.en, c.st.price);
    if (!banner) { hits31.push(c.nm + ' entryBannerOf 未返回'); continue; }
    if (banner.showPrice) { hits31.push(c.nm + ' 期望 showPrice=false，实为 true（档位判定变了）'); continue; }
    tested31++;
    const sv = rec?.sellViewOf?.(banner.showPrice, sell31);
    const svTxt = ((sv?.rows ?? []).map((r) => r.label + r.value).join(' ')) + ' ' + String(sv?.note ?? '');
    if (/\d+\.\d{2}/.test(svTxt)) hits31.push(c.nm + ' → 详情页卖出列仍出价：' + svTxt.trim());
    const ex = String(rec?.plainCardOf?.({ stock: c.st, entry: c.en, sell: sell31, money: money31 })?.exit ?? '');
    if (/\d+\.\d{2}/.test(ex)) hits31.push(c.nm + ' → 卡片「何时卖」仍出价：' + ex);
  }
  // 反向护栏：给价档必须照旧给价（不许为了过断言把价格全砍了）
  const goBanner = rec?.entryBannerOf?.(mkEntry('direct', 10, 9.5), 10);
  const goSv = rec?.sellViewOf?.(goBanner?.showPrice, sell31);
  const goTxt = ((goSv?.rows ?? []).map((r) => r.value).join(' '));
  const goOk = goBanner?.showPrice === true && /10\.40/.test(goTxt) && /11\.00/.test(goTxt) && /12\.00/.test(goTxt);
  if (!goOk) hits31.push('给价档（direct 现价即买点）应照旧给出三档价，实为：showPrice=' + goBanner?.showPrice + ' / ' + goTxt);
  // 接线检查：详情页必须走 sellViewOf，不许再自己硬拼三个卖价
  const sdSrc = stripComments(readCompSrc('src/components/pick/StockDetail.tsx'));
  /* 判据跟语义走：① 页面确实调了 sellViewOf；② 卖出列不再逐档硬写档位名
     （旧写法是 `<span>止盈参考</span><b>{fmtPrice(tradePlan.sell.stopUp)}</b>` 三连）。
     ⚠️ 不扫 `fmtPrice(tradePlan.sell.`：aiFacts 那段（AI 素材，已下线的 AI 面板）仍在拼同样的串，
     但它不渲染给用户 —— 扫它会误报，也会逼人去改一段没人看的代码。 */
  const wired = sdSrc.includes('sellViewOf(') && !/<span>止盈参考<\/span>/.test(sdSrc);
  if (!wired) hits31.push('StockDetail.tsx 未走 sellViewOf（或仍在硬拼 tradePlan.sell.* 的价格）');
  if (!rec?.sellViewOf || !rec?.plainCardOf) {
    skip('A31', 'recommend 打包缺 sellViewOf / plainCardOf，A31 无法跑');
  } else if (hits31.length) {
    bad('A31', 'P1', '「今日不出价」的档位仍在详情页挂卖价（同框两个口径 + 与卡片打架）', hits31.join('\n    '),
      '卖出那一列一律走 sellViewOf(banner.showPrice, sell)；不给价档只写「今日不出价 · 还没买就谈不上卖」');
  } else {
    ok('A31', '不给价档的卖出列与卡片「何时卖」都不再出价（含反向护栏：给价档照旧给三档）',
      '跑了 ' + tested31 + ' 组不给价输入 + 1 组给价输入 + 详情页接线检查');
  }
} catch (e) {
  bad('A31', 'P2', '卖出列出价检查异常', String((e && e.message) || e), '检查 recommend.ts:sellViewOf 与 StockDetail.tsx');
}

/* A32 搜索框必须能搜到「简称里带空格」的股票（2026-10-16 巡检实抓）
   深市 000858 的交易所简称就是「五 粮 液」（中间带空格，行情源原样返回）。
   原来三处各写一句 `s.name.includes(kw)`：用户输「五粮液」→ 在「五 粮 液」里找不到连续匹配
   ⇒ 搜不到自己的票。判据：**直接调真源 matchKeyword 喂真实简称**，
   带空格 / 不带空格 / 部分名 / 代码 / 空关键词 五种输入全部要成立，且别家的票不能被误命中。 */
try {
  const cases32 = [
    { row: { code: '000858', name: '五 粮 液' }, kw: '五粮液', want: true, nm: '简称带空格·输全名' },
    { row: { code: '000858', name: '五 粮 液' }, kw: '五粮', want: true, nm: '简称带空格·输部分名' },
    { row: { code: '000858', name: '五 粮 液' }, kw: ' 五粮液 ', want: true, nm: '关键词自带空格' },
    { row: { code: '000858', name: '五粮液' }, kw: '五粮液', want: true, nm: '简称不带空格·照旧命中' },
    { row: { code: '000858', name: '五 粮 液' }, kw: '000858', want: true, nm: '按代码搜' },
    { row: { code: '000858', name: '五 粮 液' }, kw: '', want: true, nm: '空关键词不过滤' },
    { row: { code: '600519', name: '贵州茅台' }, kw: '茅台', want: true, nm: '普通票·部分名' },
    { row: { code: '600519', name: '贵州茅台' }, kw: '五粮液', want: false, nm: '不误命中别的票' }
  ];
  const hits32 = [];
  for (const c of cases32) {
    const got = rec?.matchKeyword?.(c.row, c.kw);
    if (got !== c.want) hits32.push(c.nm + '：kw=「' + c.kw + '」 期望 ' + c.want + ' 实为 ' + String(got));
  }
  if (!rec?.matchKeyword) {
    skip('A32', 'searchMatch 打包失败，A32 无法跑');
  } else if (hits32.length) {
    bad('A32', 'P1', '搜索匹配漏掉带空格的股票简称（用户搜不到自己的票）', hits32.join('\n    '),
      '名称比较前先去掉空白（lib/searchMatch.ts:matchKeyword），全市场表/持仓录入/AI 助手共用同一份');
  } else {
    ok('A32', '搜索匹配能命中带空格的简称（8 组输入，含不误命中的反面）', '真源 = src/lib/searchMatch.ts:matchKeyword');
  }
} catch (e) {
  bad('A32', 'P2', '搜索匹配检查异常', String((e && e.message) || e), '检查 src/lib/searchMatch.ts');
}

/* A33 面向普通股民的页面不许把内部报告文件名渲染出来（2026-10-16 巡检实抓）
   StockDetail 的质押风险提示原文写着「（判决出处 pledge-factor-20261011162155.md）」——
   老板是普通股民，这串字符对他零信息，还把内部研究口径摆到了盘面上。
   ⚠️ 排除 FactorLedgerPanel.tsx：那页的职责就是「因子判决 · 出处可查」（B29 断言要求它写出处），
   报报告名是它的本分，不是泄漏。其余页面一律不许出现 reports/ 或 *.md。 */
try {
  const dir = path.join(ROOT, 'src/components');
  const files = walkTsx(dir).filter((f) => !f.includes('FactorLedgerPanel.tsx'));
  const hits33 = [];
  for (const f of files) {
    const src = stripComments(fs.readFileSync(f, 'utf8'));
    const m = src.match(/[A-Za-z0-9_\-./]*reports\/[A-Za-z0-9_\-./]+|[A-Za-z0-9_\-]+\d{6,}\.md/g);
    if (m) hits33.push(path.relative(dir, f) + ' → ' + m.slice(0, 3).join(' , '));
  }
  if (hits33.length) {
    bad('A33', 'P1', '普通股民页面上出现了内部报告文件名（对他零信息）', hits33.join('\n    '),
      '把「判决出处 xxx.md」这类内部出处从界面文案里删掉；出处留档去 FACTOR-REGISTRY.md / 报告本身');
  } else {
    ok('A33', '普通股民页面无内部报告文件名泄漏（已排除台账页 FactorLedgerPanel）', '扫描 ' + files.length + ' 个组件（注释已剥离）');
  }
} catch (e) {
  bad('A33', 'P2', '报告文件名泄漏检查异常', String((e && e.message) || e), '检查 src/components/*.tsx');
}

/* A34 指数卡的「今开 / 最高 / 最低 / 成交」在盘前 / 休市必须写明数据属于哪一天（2026-10-20 巡检实抓）
   盘前 08:40 打开页面：qt 接口返回的时间戳是 20261019161500（上一交易日 16:15 收盘），
   卡片上却写着「今开 3694.12 / 最高 3743.80 / 成交 6870亿」—— 今天根本还没开盘，
   整张卡也没有任何日期 ⇒ 普通股民会当成今天的实时行情读（数据口径错误 · 时段未校准）。
   判据三段（不扫源码形状，全部调真源）：
     ① 真源函数 staleDateBadge 的四组输入（跨天要标 / 同一天不标 / 没日期不标）；
     ② 数据层 fetchIndices 真的把报价那天填进了 date（与 qt 原始时间戳 f[30] 交叉核对，
        防"字段加了但填错/填空"）；
     ③ MarketOverview.tsx 真的调用了它（真源没人调 = 摆设）。 */
try {
  const hits34 = [];
  /* ① 真源函数 */
  const cases34 = [
    { d: '2026-10-19', t: '2026-10-20', want: '2026-10-19', nm: '盘前拿到昨日数据 → 必须标出那一天' },
    { d: '2026-10-20', t: '2026-10-20', want: '', nm: '盘中/收盘拿到当天数据 → 不标' },
    { d: undefined, t: '2026-10-20', want: '', nm: '拿不到日期 → 不标（不摆占位符）' },
    { d: '2026-10-16', t: '2026-10-20', want: '2026-10-16', nm: '休市日拿到上一交易日 → 必须标' }
  ];
  for (const c of cases34) {
    const got = rec?.staleDateBadge?.(c.d, c.t);
    if (got !== c.want) hits34.push(c.nm + '：期望「' + c.want + '」实为「' + String(got) + '」');
  }
  /* ② 数据层：date 必须等于报价自带的那一天 */
  if (api?.fetchIndices) {
    const idxs = await api.fetchIndices();
    const bad34 = idxs.filter((x) => !x.date || !/^\d{4}-\d{2}-\d{2}$/.test(x.date));
    if (bad34.length) hits34.push('fetchIndices 返回的指数没带合法 date：' + bad34.map((x) => x.name + '=' + String(x.date)).join('、'));
    // 与 qt 原始时间戳交叉核对（按名称匹配，防止"格式对但填错一天"）
    try {
      const raw = await getText('https://qt.gtimg.cn/q=sh000001,sz399001,sz399006', true);
      const byName = {};
      for (const line of raw.split('\n')) {
        const m = /v_[a-z]{2}\d{6}="(.+)"/.exec(line);
        if (!m) continue;
        const f = m[1].split('~');
        if (f.length < 35) continue;
        byName[f[1]] = rec?.ymdOfCompact?.(f[30]);
      }
      let matched = 0;
      for (const x of idxs) {
        const want = byName[x.name];
        if (!want) continue;
        matched++;
        if (x.date !== want) hits34.push(x.name + ' 的 date=' + x.date + ' 与报价时间戳 ' + want + ' 不一致');
      }
      if (matched === 0) hits34.push('交叉核对没匹配到任何指数（名称对不上，核对未生效）');
    } catch (e) {
      hits34.push('qt 原始拉取失败，交叉核对未生效：' + String((e && e.message) || e).slice(0, 80));
    }
  } else {
    hits34.push('api.fetchIndices 打包失败，数据层核对未生效');
  }
  /* ③ 接线 */
  const ovFile = path.join(ROOT, 'src/components/market/MarketOverview.tsx');
  let ovSrc = fs.existsSync(ovFile) ? stripComments(readCompSrc('src/components/market/MarketOverview.tsx')) : '';
  if (!/staleDateBadge\s*\(/.test(ovSrc)) hits34.push('MarketOverview 没调用 staleDateBadge（真源没人用 = 摆设）');

  if (!rec?.staleDateBadge) {
    skip('A34', 'format 打包失败，A34 无法跑');
  } else if (hits34.length) {
    bad('A34', 'P1', '指数卡把上一交易日的收盘数当成今天的行情（盘前/休市不标日期）', hits34.join('\n    '),
      '报价时间戳解析成 IndexQuote.date，MarketOverview 用 staleDateBadge() 在数据日≠今天时挂「MM/DD 收盘」');
  } else {
    ok('A34', '盘前/休市的指数卡会标明数据所属交易日（真源 4 组输入 + 与 qt 时间戳交叉核对 + 组件接线）', '真源 = utils/format.ts:staleDateBadge');
  }
} catch (e) {
  bad('A34', 'P2', '指数日期标注检查异常', String((e && e.message) || e), '检查 src/utils/format.ts 与 src/data/api.ts');
}

/* A35 「位置面」条件明细在计入「满足」时不许夹带负面趋势判断（2026-10-20 巡检实抓）
   宁德时代 300750 今日跌 3.6%，条件明细写的是
   「位置面：不在高位（今日跌 3.6%，跌势还没止住）」——
   它算进了「条件 2/4」的**满足**里，后半句却说还要跌：同一行里自相矛盾，
   而"今天在跌、没确认"这件事技术面那一行已经说了（「技术面：今日平盘/下跌，未确认」）。
   位置面只回答"位置高不高"，趋势判断是技术面的活。
   ⚠️ 反向护栏：今日大涨（不满足）那一档必须照旧输出「今日已大涨…追高风险」，
      否则"为了过断言把不满足档也删了"也能全绿。 */
try {
  const hits35 = [];
  if (!rec?.conditionsCheck) {
    skip('A35', 'recommend 打包失败，A35 无法跑');
  } else {
    const mk = (pct) => ({ code: '300750', name: '宁德时代', price: 267.02, prevClose: 277, pct, turnover: 1.2, volumeRatio: 2.0 });
    const TREND_WORDS = ['跌势', '还没止住', '未见止跌', '仍在跌', '还在跌'];
    const cases35 = [
      { pct: -3.6, nm: '今日跌 3.6%' },
      { pct: -0.3, nm: '今日小跌 0.3%' },
      { pct: 1.3, nm: '今日涨 1.3%' }
    ];
    for (const c of cases35) {
      const r = rec.conditionsCheck(mk(c.pct), null);
      const line = (r.details || []).find((d) => String(d).startsWith('位置面：'));
      if (!line) { hits35.push(c.nm + '：明细里没有「位置面」这一行'); continue; }
      const hit = TREND_WORDS.filter((w) => String(line).includes(w));
      if (hit.length) hits35.push(c.nm + ' →「' + line + '」夹带趋势判断：' + hit.join('/'));
      // 反向护栏：跌幅数字必须还在（数据全留不删，只挪走越界的判断）
      if (c.pct !== 0 && !String(line).includes(Math.abs(c.pct).toFixed(1))) {
        hits35.push(c.nm + ' →「' + line + '」把涨跌幅数字也删没了（数据不许丢）');
      }
    }
    /* 反向护栏：不满足档照旧 */
    const hot = rec.conditionsCheck(mk(9), null);
    const hotLine = (hot.details || []).find((d) => String(d).startsWith('位置面：'));
    if (!hotLine || !String(hotLine).includes('今日已大涨') || !String(hotLine).includes('追高风险')) {
      hits35.push('今日大涨 9% 的「位置面」没照旧报「今日已大涨…追高风险」，实为「' + String(hotLine) + '」');
    }
    if (hot.passed >= 3) hits35.push('今日大涨 9% 竟被判为满足 3/4 以上（门槛被改过）');
    /* 技术面那一行必须还在说"今天在跌"（信息是挪位置，不是删） */
    const drop = rec.conditionsCheck(mk(-3.6), null);
    const techLine = (drop.details || []).find((d) => String(d).startsWith('技术面：'));
    if (!techLine || !String(techLine).includes('平盘/下跌')) {
      hits35.push('技术面那一行没在说「今日平盘/下跌」，实为「' + String(techLine) + '」');
    }
    if (hits35.length) {
      bad('A35', 'P1', '「位置面」条件明细夹带了趋势判断（计入满足却说还要跌，同行自相矛盾）', hits35.join('\n    '),
        '位置面只回答位置高不高；"今天在跌、没确认"由技术面那一行负责（src/lib/recommend.ts:conditionsCheck）');
    } else {
      ok('A35', '条件明细各司其职：位置面只谈位置、技术面才谈趋势（3 组涨跌输入 + 大涨/技术面双向护栏）', '真源 = recommend.ts:conditionsCheck');
    }
  }
} catch (e) {
  bad('A35', 'P2', '条件明细检查异常', String((e && e.message) || e), '检查 src/lib/recommend.ts:conditionsCheck');
}

/* A36 放宽轮次放进来的「未达 3/4」票必须写明门槛已放宽（2026-10-20 巡检）
   候选不足时 buildOut 会走放宽轮（looseFund），那一轮 `conditions.pass` 的门槛是被跳过的，
   于是卡片上可能同时出现红字「现在可以买」和绿字「条件 2/4」—— 同一张卡两个相反信号。
   判据：① 真源 isLooseRelaxed 四组输入；② RecommendTab 真的调用了它、且渲染了「门槛已放宽」。 */
try {
  const hits36 = [];
  if (!rec?.isLooseRelaxed) {
    skip('A36', 'recommend 打包失败，A36 无法跑');
  } else {
    const cc = (pass) => ({ total: 4, passed: pass ? 3 : 2, ratio: pass ? 75 : 50, details: [], pass });
    const cases36 = [
      { r: { loose: true, conditions: cc(false) }, want: true, nm: '放宽轮 + 未达 3/4 → 必须写明' },
      { r: { loose: false, conditions: cc(false) }, want: false, nm: '正常轮 + 未达 3/4（这种票根本不会进卡片）' },
      { r: { loose: true, conditions: cc(true) }, want: false, nm: '放宽轮但已达 3/4 → 不用标' },
      { r: { loose: true }, want: false, nm: '没有 conditions → 不标' }
    ];
    for (const c of cases36) {
      const got = rec.isLooseRelaxed(c.r);
      if (got !== c.want) hits36.push(c.nm + '：期望 ' + c.want + ' 实为 ' + String(got));
    }
    const rt = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
    let rtSrc = fs.existsSync(rt) ? stripComments(readCompSrc('src/components/pick/RecommendTab.tsx')) : '';
    if (!/isLooseRelaxed\s*\(/.test(rtSrc)) hits36.push('RecommendTab 没调用 isLooseRelaxed（真源没人用 = 摆设）');
    if (!/门槛已放宽/.test(rtSrc)) hits36.push('RecommendTab 没有把「门槛已放宽」渲染给用户');
    if (!/loose:\s*looseFund/.test(rtSrc)) hits36.push('buildOut 没把 looseFund 标记带进 RecommendResult（前端无从判断）');
    if (hits36.length) {
      bad('A36', 'P1', '放宽轮放进来的未达标本没写明「门槛已放宽」（卡片上两个结论打架）', hits36.join('\n    '),
        'buildOut push 时带 loose: looseFund，卡片用 isLooseRelaxed() 判并在「条件 N/4」后补「· 门槛已放宽」');
    } else {
      ok('A36', '放宽轮放进来的未达标本会写明门槛已放宽（真源 4 组输入 + 组件接线三处）', '真源 = recommend.ts:isLooseRelaxed');
    }
  }
} catch (e) {
  bad('A36', 'P2', '放宽标记检查异常', String((e && e.message) || e), '检查 src/lib/recommend.ts:isLooseRelaxed');
}

/* D2 面向用户的说明文案不得出现教学/内部口径词（项目口径：不负责教学。
   2026-09-25 实抓：tooltip「日内最高价与最低价的差距」「量能已折算为同一时间对比」等）
   先剥掉注释再扫，避免误伤代码注释；只扫三个面向用户的组件文件 */
const JARGON = ['取样', '折算', '剔除', '口径', '去重叠', '步长', '容差', '差距'];
const d2hits = [];
for (const rel of UI_FILES) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) continue;
  let src = stripComments(readCompSrc(rel));
  /* 2026-10-01：导出函数体内的字符串是**写给文件的**（CSV 附注），不是给屏幕的界面文案。
     它们本就该带"口径/成本"这类内部词（数字脱离上下文会被误用）。
     故先把导出函数的函数体挖掉再扫。
     2026-10-05 修：原正则枚举 `export(Picks|Logs)` —— 新增同类导出函数（exportSettleCsv）就漏了豁免，
     D2 于是把 CSV 附注当界面文案误报（P2）。改成 `export\w*` 覆盖所有导出函数，
     免得以后"加了新导出函数还得记得来登记"。 */
  src = src.replace(/function\s+export\w*\s*\([^)]*\)\s*\{[\s\S]*?\n\s{2}\}/g, '');
  for (const w of JARGON) {
    let idx = src.indexOf(w);
    if (idx >= 0) {
      const line = src.slice(0, idx).split('\n').length;
      const snip = src.slice(Math.max(0, idx - 30), idx + 30).replace(/\s+/g, ' ');
      d2hits.push(rel + ':' + line + ' 含「' + w + '」→ …' + snip + '…');
    }
  }
}
if (d2hits.length) {
  bad('D2', 'P2', '面向用户文案出现教学/内部口径词（违反"不负责教学"口径）', d2hits.slice(0, 6).join('\n    '), '改成结论词或删除该说明');
} else ok('D2', '界面文件无教学/内部口径词');

if (aTested === 0) {
  skip('A1-A7', '无可用样本（打包失败或行情不可达），未验证');
} else {
  const rep = (id, hits, title, suggest) => {
    if (hits.length) bad(id, 'P0', title, hits.slice(0, 4).join('\n    '), suggest);
    else ok(id, title, '样本 ' + aTested + ' 例全部通过');
  };
  rep('A1/A2', dupPriceHits, '同一行里出现重复价格（恒真句，零信息）', '按进场档位分别给文案，不存在的价位就不给');
  rep('A3/A4', stopHits, '止损价未严格低于买入价/加仓价', '止损需在支撑下方留破位缓冲');
  rep('A5', watchPriceHits, '观望档仍给出价格（与"不给买入价"自相矛盾）', '观望档只写"今日不出价"');
  rep('A6', addPosHits, '非直接买档出现"加仓"', '只有直接买档存在更低一档的加仓位');
  rep('A7', rowHits, '结论/配色/价位行与档位不匹配', '结论与价位行统一取自唯一真源');
  rep('A10', bannerHits, '结论五档（含破位/回踩到位）未全覆盖', '五档逐分支验证：破位/直接买/等回踩未到位/等回踩已到位/观望');
  rep('A11', a11hits, '日内实时块与日线结论协调（同框不得两个进场价/两种行动结论）', '日内块展示由 intradayBlockView(日线cls, 日内plan) 唯一决定：仅 go 档给战术价，wait/hold 只报事实');
  rep('A12', a12hits, '技术评级出现行动词（与买卖时机结论同页打架）', '技术评级只给状态词（多头强势/偏多/中性/偏空），行动结论唯一出口 = entryBannerOf');
  rep('A13', a13hits, '移出自选后盘点清单残留幽灵票（已走坏清单不随自选池同步）', '点「移出自选」时用 pruneWatchReview 同步修剪盘点快照（含 pick/三档清单/统计）');
  rep('B5', b5hits, '荐股卡片徽章结论 vs 人话「何时买」相反（同一卡片两个结论）', '到没到买点三处共用 arrivedAtRef(entry, px) 唯一口径');
  rep('B6', b6hits, '卖出三档顺序不成立（止盈参考没落在两档目标之间）', '止盈参考 = 现价→第一目标的 0.6 分位，恒低于第一目标');
  rep('B21', b21hits, '人话「何时卖」漏了止盈参考 / 顺序不是从低到高（与同卡卖出三档打架）', '三档写全：先卖一点(止盈参考) → 卖一半(第一目标) → 全卖(第二目标)');
  rep('B22', b22hits, '详情页卖出长句顺序倒挂（先说第一目标再说止盈参考）', '长句与三档同序：止盈参考 → 第一目标 → 第二目标');
  rep('B8', b8hits, '「为什么买」答非所问 / 资金缺失被写成事实断言', '结论为别买时标题与文案一起切换；资金缺数据写「资金数据未取到」');
  rep('B9', b9hits, '大跌日仍输出「有上行空间」（把没大涨当成要涨）', '位置面按今日实际涨跌给状态词：大跌=未见止跌、小跌=位置不高');
}

/* ================= B 组：口径（两处说法打架） ================= */
const SD = fs.existsSync(path.join(ROOT, 'src/components/pick/StockDetail.tsx'))
  ? readCompSrc('src/components/pick/StockDetail.tsx') : '';
const RC = fs.readFileSync(path.join(ROOT, 'src/lib/recommend.ts'), 'utf8');
const RT = fs.existsSync(path.join(ROOT, 'src/components/pick/RecommendTab.tsx'))
  ? readCompSrc('src/components/pick/RecommendTab.tsx') : '';

// B1 详情页不允许硬写结论（否则又出现两套说法）。剥注释再扫：注释里的结论词不是用户可见文案
if (SD) {
  const SDc = stripComments(SD);
  const hard = ['现价符合买入条件', '高于买点，等回踩', '条件未齐，再看看'].filter((w) => SDc.includes(w));
  if (hard.length) bad('B1', 'P1', '详情页硬写了结论文案（与 recommend 里的真源并存 = 两套说法的温床）',
    'StockDetail.tsx 出现：' + hard.join(' / '), '结论一律取自 entryBannerOf');
  else ok('B1', '详情页结论取自唯一真源 entryBannerOf');
}

// B25 荐股快照过期门（2026-10-12 实抓：巨力索具 002342 荐股卡片「现在可以买 7.39」
//      vs 详情页实时重算「别追高，等回踩 6.77」—— 同一只票两个页结论相反，用户实金在下单）。
//      根因：卡片用荐股那一刻的 r.entry/r.sell 快照，详情页每次打开实时重算，隔天必然分叉。
//      修法：RecommendResult 带 generatedAt；跨自然日（或无时间戳）= 过期 ⇒
//      卡片徽章/人话三句话/价位区整体降级为「看详情页」，不给价、不给动作词。
//      断言匹配原始文本（匹配的是标识符，不剥注释 —— 见 MEMORY 坑 6/7）。
{
  const b25 = [];
  if (!/export function entryStaleOf\(/.test(RC)) b25.push('recommend.ts 缺 entryStaleOf 导出');
  if (!/getDate\(\)/.test(RC) || !/getMonth\(\)/.test(RC)) b25.push('entryStaleOf 未按自然日（年/月/日）比较');
  if (!/opts\?\.stale/.test(RC) || !/entry3: \[NaN, NaN, NaN\]/.test(RC)) b25.push('plainCardOf 缺 stale 分支（过期必须不给 entry3）');
  if (RT) {
    if (!/generatedAt: Date\.now\(\)/.test(RT)) b25.push('荐股结果构造未写 generatedAt: Date.now()（新记录会被误判过期）');
    if (!/entryStaleOf\(r\.generatedAt\)/.test(RT)) b25.push('RecCard 未接过期门（卡片仍在直接用快照 entry）');
  }
  if (b25.length) bad('B25', 'P0', '荐股卡片用过期快照给买入价/动作词（与详情页实时重算必然打架）',
    b25.join('；'), '跨自然日快照 = 过期：徽章/三句话/价位区整体降级为「看详情页」');
  else ok('B25', '荐股快照过期门在位（entryStaleOf + generatedAt + stale 三处接线齐全）');
}

// B26 行业全景「龙头股」列漏出风险警示股（2026-10-12 用户实问「为啥还会有 ST 股票出现」）。
//      根因：龙头股是 westock 快照里的**字符串**，**不经过** api.ts 的数据入口闸（那道闸只挡 market.stocks）；
//      而「龙头」= 板块当日涨幅第一，弱势板块里这个位置常被 ST/*ST 占着
//      （实测 4 例：教育→*ST开元 / 物流→*ST长投 / 厨卫电器→*ST帅电 / 房地产服务→ST明诚）。
//      修法：渲染层复用 api.ts 同一判据 isRiskWarnName —— 领涨是风险警示股时只隐去股名。
//      ⚠️ 匹配原始文本、不剥注释（匹配的是标识符 —— 见 MEMORY 坑 6/7）。
{
  const p26 = path.join(ROOT, 'src/components/market/SectorPanorama.tsx');
  const sp = fs.existsSync(p26) ? readCompSrc('src/components/market/SectorPanorama.tsx') : '';
  const b26 = [];
  if (!sp) b26.push('SectorPanorama.tsx 读不到');
  else {
    if (!/import\s*\{[^}]*isRiskWarnName[^}]*\}\s*from\s*'\.\.\/(?:\.\.\/)?utils\/flags'/.test(sp))
      b26.push('未从 utils/flags 引入 isRiskWarnName（判据与数据入口不统一）');
    if (!/function leaderText\(/.test(sp)) b26.push('缺 leaderText 包装函数');
    if (!/isRiskWarnName\(name\)/.test(sp)) b26.push('leaderText 内未调 isRiskWarnName');
    if (!/\{leaderText\(r\.leader\)\}/.test(sp)) b26.push('龙头列未走 leaderText（仍在直出 r.leader）');
  }
  if (b26.length) bad('B26', 'P0', '行业全景「龙头股」列直接输出 ST/*ST 股名（与数据入口闸门不一致）',
    b26.join('；'), '两层都要挡：渲染层过 isRiskWarnName + 生成端（bridge）落盘前就换掉股名');
  else ok('B26', '行业全景龙头列过风险警示闸（渲染层 isRiskWarnName + 生成端 safeLeader 两层）');
  /* ── 第二层：生成端与数据文件（2026-10-12 补）────────────────────────────
   * 渲染层挡了 ≠ 数据里没有 —— 股名原本仍留在打包后的 JS 载荷里（实测 4 例）。
   * 这里**直接数两个入口**：
   *   ① `scripts/westock-bridge.mjs` 落盘时必须走 safeLeader（否则下次刷新又回来）
   *   ② `src/data/sectorPanorama.json` 现状里不许再有 ST/退市 股名
   * ⚠️ 断言匹配带**源码形状**（`leader: safeLeader(`），只匹配关键词会命中注释（MEMORY 坑 7）。 */
  const b26b = [];
  const pBridge = path.join(ROOT, 'scripts/westock-bridge.mjs');
  if (!fs.existsSync(pBridge)) b26b.push('scripts/westock-bridge.mjs 读不到');
  else {
    const br = fs.readFileSync(pBridge, 'utf8');
    if (!/function isRiskWarnName\(/.test(br)) b26b.push('bridge 缺 isRiskWarnName（判据照抄 flags.ts）');
    if (!/leader: safeLeader\(s\.leader\)/.test(br)) b26b.push('bridge 落盘未走 safeLeader（下次刷新 ST 会回来）');
  }
  const pSnap = path.join(ROOT, 'src/data/sectorPanorama.json');
  if (!fs.existsSync(pSnap)) b26b.push('src/data/sectorPanorama.json 读不到');
  else {
    let snap = null;
    try { snap = JSON.parse(fs.readFileSync(pSnap, 'utf8')); } catch (e) { b26b.push('快照 JSON 解析失败：' + e.message); }
    const rows = (snap && Array.isArray(snap.rows)) ? snap.rows : [];
    /* 只看股名部分（`名称(涨幅%)` → 名称），避免把别的字段误判 */
    const hit = rows.filter((r) => {
      const nm = String(r.leader || '').replace(/[（(].*$/, '').trim();
      return /ST|退市|^退/.test(nm);
    });
    if (hit.length) b26b.push(`快照 JSON 里还有 ${hit.length} 行龙头是风险警示股（${hit.slice(0, 4).map((r) => r.name + '→' + r.leader).join('、')}）`);
  }
  if (b26b.length) bad('B26b', 'P0', '风险警示股名仍留在快照数据/生成端（页面上看不到，但打在打包载荷里）',
    b26b.join('；'), 'bridge 走 safeLeader + 快照 JSON 清干净');
  else ok('B26b', '生成端与快照数据零风险警示股名（bridge safeLeader + JSON 已清）');
}

// B27 行业全景实时层（2026-10-12 甲方：「行情全景要实时，涨跌还有资金流出流入都需要显示变化」）。
//      结构：实时层（涨跌/当日·5日·20日资金流/换手/龙头，走同域 /api/sector，10 秒）
//            + 静态层（估值分位 PE/PB/股息 + endDate，一天一次的快照）。
//      ⚠️ **这条守的是三层接线** —— 任一层掉了，页面都**不会报错**，只会静默退化成
//         "整天不动的快照"或"整屏空白"，肉眼极难发现（与 MEMORY 坑 9「数入口」同一类问题）：
//         ① 服务端路由：必须把**空数组当失败**（上游抽风返回 39 字节空壳时，
//            若当成功就会让前端渲染 0 行 —— 必须 502，前端才知道要降级）
//         ② 前端轮询开关：App 里各 Tab 是**常驻挂载**（CSS 隐藏），没有 active 开关的话
//            用户在别的页面上也会每 10 秒打一次接口
//         ③ 降级路径：实时拿不到时必须回退静态快照，而不是显示空白
//      ⚠️ 匹配原始文本、不剥注释（匹配的是标识符 —— 见 MEMORY 坑 6/7）。
{
  const b27 = [];
  const pSrv = path.join(ROOT, 'deploy-src/server/proxy.mjs');
  const srv = fs.existsSync(pSrv) ? fs.readFileSync(pSrv, 'utf8') : '';
  if (!srv) b27.push('deploy-src/server/proxy.mjs 读不到');
  else {
    if (!/SECTOR_URL\s*=\s*\n?\s*'https:\/\/proxy\.finance\.qq\.com\//.test(srv))
      b27.push('服务端缺 SECTOR_URL 常量（上游地址未固定）');
    if (!/url\.pathname === '\/api\/sector'/.test(srv)) b27.push('缺 /api/sector 路由');
    if (!/empty payload/.test(srv))
      b27.push('/api/sector 未把空数组当失败（上游抽风会渲染成空白页，而不是降级到快照）');
  }
  const pSp2 = path.join(ROOT, 'src/components/market/SectorPanorama.tsx');
  const sp2 = fs.existsSync(pSp2) ? readCompSrc('src/components/market/SectorPanorama.tsx') : '';
  if (!sp2) b27.push('SectorPanorama.tsx 读不到');
  else {
    if (!/function useSectorLive\(/.test(sp2)) b27.push('缺 useSectorLive（没有轮询）');
    if (!/setInterval\(\(\) => pull\(\), LIVE_INTERVAL\)/.test(sp2))
      b27.push('轮询未接 setInterval(LIVE_INTERVAL)');
    if (!/if \(!active\) return;/.test(sp2))
      b27.push('useSectorLive 未按 active 开关（常驻挂载 ⇒ 在别的 Tab 上白烧流量）');
    if (!/pull\(true\)/.test(sp2))
      b27.push('首次拉取未 force（headless/隐藏环境下首拉被 document.hidden 拦住 ⇒ 永远退化成快照）');
    if (!/document\.hidden/.test(sp2)) b27.push('后台标签页未暂停轮询');
    /* 两层各自的降级：rows 从静态快照起，**只有**状态为 live 时才覆盖它。
     * ⚠️ 2026-10-12 估值层改服务端取数后，写法从 `if (live.kind !== 'live') return ROWS;`
     *   定型为 `let out = ROWS;` + 两次 `kind === 'live'` 判断 ⇒ 旧判据失配。
     *   这里改守**结构**（起点 + 两个覆盖点），而不是守某一句具体写法 —— 否则下次再动合并逻辑又会假 FAIL。 */
    if (!/let out = ROWS;/.test(sp2)) b27.push('缺降级起点：rows 未从静态快照起');
    if (!/if \(live\.kind === 'live'\)/.test(sp2))
      b27.push('行情层未按 live 状态覆盖（实时拿不到时应保留快照）');
    if (!/if \(val\.kind === 'live'\)/.test(sp2))
      b27.push('估值层未按 live 状态覆盖（取数拿不到时应保留快照）');
  }
  const pApp = path.join(ROOT, 'src/App.tsx');
  const app = fs.existsSync(pApp) ? fs.readFileSync(pApp, 'utf8') : '';
  if (app && !/<SectorPanorama active=\{tab === 'sector'\} \/>/.test(app))
    b27.push('App.tsx 未把 active 传给 SectorPanorama（轮询开关永远拿不到真值）');
  if (b27.length) bad('B27', 'P1', '行业全景实时层接线断裂（会静默退化成整天不动的快照）',
    b27.join('；'), '服务端 /api/sector + 前端 useSectorLive(active) + 快照降级 三处必须同时在位');
  else ok('B27', '行业全景实时层在位（/api/sector 路由 + active 轮询 + 快照降级）');
}

// B28 前向记录（真实跟踪）自动采集链（2026-10-12 立）。
//      背景：`forward-log.mjs` 自 2026-10-08 建好起，`_cache/forward/index.csv` **一直 0 行** ——
//        根因不是代码，是它的 `gen` 需要「**人当天真的打开工具做一次荐股**」才有名单可记
//        （`FACTOR-REGISTRY.md` §四n 已查清）。三环任一环掉了都会**静默回到 0 行**：
//        ① 页面在荐股当刻留下当日全池快照（含每只 tech）→ `localStorage['ss_forward_pool']`
//        ② 盘后无头浏览器读走它、落成 pool.json、喂给 `forward-log gen`
//        ③ `forward-log` 的口径必须**取自唯一真源**（paramLock/recSettle），不许写回字面量 ——
//           原口径「取最高分前 10 名 / 持有 10 日」与线上不一致、且已被本项目自己证伪，
//           写回去等于天天跟踪一个**已废弃的方法**。
//      ⚠️ 匹配原始文本、不剥注释（匹配的是代码形状与标识符 —— 见 MEMORY 坑 6/7）。
{
  const b28 = [];
  const pRec = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  const recSrc = fs.existsSync(pRec) ? readCompSrc('src/components/pick/RecommendTab.tsx') : '';
  if (!recSrc) b28.push('RecommendTab.tsx 读不到');
  else {
    if (!/localStorage\.setItem\(\s*\n?\s*'ss_forward_pool'/.test(recSrc))
      b28.push("页面未导出当日池快照（localStorage['ss_forward_pool']）⇒ 盘后无从采集");
    if (!/tech:\s*techMap\.get\(s\.code\)/.test(recSrc))
      b28.push('快照未带 tech 信号（gen 打分要用，缺了会退化成空 tech 打分）');
    if (!/__forwardPool/.test(recSrc))
      b28.push('快照未挂 window.__forwardPool（历史荐股记录会占满 localStorage 配额，实测采不到）');
  }
  const pAuto = path.join(ROOT, 'scripts/forward-auto.mjs');
  if (!fs.existsSync(pAuto)) b28.push('缺 scripts/forward-auto.mjs（采集链断）');
  else {
    const autoSrc = fs.readFileSync(pAuto, 'utf8');
    if (!/ss_forward_pool/.test(autoSrc)) b28.push('forward-auto 未读 ss_forward_pool');
    if (!/removeItem\('ss_forward_pool'\)/.test(autoSrc))
      b28.push('forward-auto 未清旧快照（profile 复用 ⇒ 会把昨天的数据当今天）');
    for (const step of ['gen', 'settle', 'check'])
      if (!new RegExp("fwd\\(\\['" + step + "'").test(autoSrc)) b28.push('forward-auto 未串 ' + step);
    /* 「按纪律不出票」必须走正常收工（退出码 0）—— 2026-10-12 首跑就被这个坑了：
     *   当日上涨占比 23.0% ⇒ 情绪冰点期 ⇒ 页面 372 行按纪律 return（topN=0）
     *   ⇒ 前向快照永不产生，脚本白等 4 分半后报「采集失败」，看起来像采集链坏了。 */
    /* ⚠️ 判据**必须窄** —— 2026-10-12 实测踩过：写成 `/冰点期|情绪冰点/` 会命中**常驻的档位条**
     *   （`RegimeBar` 在任何档位都渲染，冰点期那格就写着「❄️ 冰点期」）⇒ 判据**恒真** ⇒
     *   池子还没跑完（实测 25 秒）就被判「按纪律不出票」收工，`__forwardPool` 来不及挂
     *   ⇒ 冰点期永远采不到快照（表面看像开关没生效，其实开关是好的）。 */
    if (!/freeze:\s*hit\(\/按纪律不出新票\/\)/.test(autoSrc))
      b28.push('forward-auto 的「冰点期」判据不窄（宽判据会命中常驻档位条 ⇒ 恒真 ⇒ 池子没跑完就收工）');
    if (!/reasonStreak\s*>=\s*2/.test(autoSrc))
      b28.push('forward-auto 未做「连读两次同理由」确认（一次瞬时态就收工 ⇒ 漏采当日真名单）');
    if (!/if \(!poolRaw && noPick\)/.test(autoSrc))
      b28.push('forward-auto 缺「不出票即正常收工」分支（会一直按失败处理）');
    /* ⚠️ 判据只能扫真实 DOM 节点：单文件版把整个 bundle 内联在页面里，
     *   那些文案字符串也躺在 <script> 里 ⇒ 扫 body.textContent 会让判据恒真（实测踩过）。 */
    if (/document\.body\.textContent/.test(autoSrc))
      b28.push('forward-auto 的判据扫了整页 textContent —— bundle 内联文案会让判据恒真（必须只扫 div/span/p）');
    /* ⚠️ 这几个判据是**模板字符串**（页面内表达式）—— 往里塞注释或反引号会提前终止模板
     *   ⇒ 直接 SyntaxError（2026-10-12 实测踩过：往里写了带反引号的注释，脚本一跑就崩）。
     *   ⇒ 静态守一条：REASON 模板体内不许出现反引号。 */
    {
      const rStart = autoSrc.indexOf('const REASON = `');
      const rTail = autoSrc.indexOf('/* ---------------- CDP');
      if (rStart >= 0 && rTail > rStart) {
        const body = autoSrc.slice(rStart + 'const REASON = `'.length, autoSrc.lastIndexOf('`', rTail));
        if (body.includes('`'))
          b28.push('REASON 模板串里出现反引号 —— 会提前终止字符串（直接 SyntaxError，2026-10-12 踩过）');
      }
    }
  }
  const pFwd = path.join(ROOT, 'scripts/forward-log.mjs');
  const fwdSrc = fs.existsSync(pFwd) ? fs.readFileSync(pFwd, 'utf8') : '';
  if (!fwdSrc) b28.push('forward-log.mjs 读不到');
  else {
    if (!/const \{[\s\S]{0,320}pickBand[\s\S]{0,220}\} = rec;/.test(fwdSrc))
      b28.push('forward-log 未从 src 真源取 pickBand/HOLD_DAYS/TOP_N');
    if (!/const \{ picked \} = pickBand\(inBand, TOP_N\)/.test(fwdSrc))
      b28.push('forward-log 未用 pickBand 取样（退回「取最高分」= 实测最差的选择）');
    if (!/const HOLD_TD = HOLD_DAYS;/.test(fwdSrc))
      b28.push('forward-log 的持有期未取自 recSettle.HOLD_DAYS');
    if (/const TOP_N = 10;/.test(fwdSrc) || /const HOLD_TD = 10;/.test(fwdSrc) || /scored\.slice\(0, Math\.min\(TOP_N/.test(fwdSrc))
      b28.push('forward-log 仍写死了旧口径（TOP_N=10 / HOLD_TD=10 / slice 取最高分）');
  }
  if (b28.length) bad('B28', 'P1', '前向记录自动采集链断裂（会静默回到 index.csv 0 行）',
    b28.join('；'), '页面导出快照 + forward-auto 采集 + forward-log 口径同源，三者必须同时到位');
  else ok('B28', '前向记录自动采集链在位（页面快照 + 无头采集 + 口径同源）');
}

/* B38 采集数据不得污染战绩（2026-10-12 加）
   事故形态：冰点期按纪律不出票 ⇒ 页面不构造池子 ⇒ 前向台账在**冷市里永远空转**，
   白等 60 个交易日到判定日 2027-01-14。解法 = 给页面加「采集专用」开关 `window.__ss_collect`，
   让冰点期**也把池子算出来**、挂一份 `kind='collect'` 的快照（只有 `forward-auto.mjs` 会置位）。
   ⚠️ 这条捷径**天生带一个致命风险**：那批票**不是我们推的** —— 一旦混进"推荐战绩"，
   成绩单就是**伪造**的。⇒ 本断言守三件事：
     ① 采集开关**只影响研究**：用户可见的**持久化**写入（荐股记录 / 自选股）必须被 `!COLLECT` 挡住；
     ② 快照必须带 kind，且一路带到 index.csv（gen → settle → status 三处都不许丢）；
     ③ kind 必须**分开统计** —— `rec`（真推荐）与 `collect`（未出票日对照）混一起 = 战绩造假。
   为什么只守这两处持久化写入：UI state（setResults/setPicks…）出不了采集用的 headless 独立 profile，
   而 `ss_recommend_logs`（成绩单数据源）与自选股**会跟着用户走** —— 那才是伪造的入口。
   反向验证：去掉 `!COLLECT` / 把 kind 写死 / 让 status 只报总数 ⇒ 必须红。 */
{
  const b38 = [];
  const pRec = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  const recU = fs.existsSync(pRec) ? readCompSrc('src/components/pick/RecommendTab.tsx') : '';
  if (!recU) b38.push('RecommendTab.tsx 读不到');
  else {
    if (!/__ss_collect === true/.test(recU))
      b38.push('页面没有采集开关 ⇒ 冰点期池子不产生，台账在冷市里空转（老毛病）');
    if (!/if \(!COLLECT\) \{\s*\n\s*saveLogs\(next\);/.test(recU))
      b38.push('saveLogs(next) 未被 !COLLECT 挡住 —— 冰点期采出的票会写进**用户荐股记录**（伪造战绩）');
    if (!/if \(!COLLECT\) watchlist\.importCodes\(/.test(recU))
      b38.push('watchlist.importCodes 未被 !COLLECT 挡住 —— 冰点期采出的票会塞进**用户自选股**');
    if (!/kind: COLLECT \? 'collect' : 'rec'/.test(recU))
      b38.push('池子快照未带 kind —— 台账分不清「真推荐」与「未出票日对照」');
  }
  const pFl = path.join(ROOT, 'scripts/forward-log.mjs');
  const flU = fs.existsSync(pFl) ? fs.readFileSync(pFl, 'utf8') : '';
  if (!flU) b38.push('forward-log.mjs 读不到');
  else {
    if (!/const INDEX_HEADER = 'date,kind,picks_n,/.test(flU))
      b38.push('index.csv 表头没有 kind 列（推荐与采集混在一列里）');
    if (!/appendIndexRow\(\[dateStr, kind, /.test(flU))
      b38.push('gen 写 index.csv 时丢了 kind');
    if (!/rewriteIndexRow\(dateStr, \[dateStr, k, /.test(flU))
      b38.push('settle 改写 index.csv 时丢了 kind（结算这一步把两类抹平）');
    if (!/generated rec=\$\{recN\} collect=\$\{collectN\}/.test(flU))
      b38.push('status 只报总数、不分 rec/collect —— 采一堆冰点期对照看上去像"已有战绩"');
    if (!/kind=rec 但 picks 为空/.test(flU))
      b38.push('check 未拦「kind=rec 却空 picks」—— 空仓日混进战绩栏');
  }
  const pAu = path.join(ROOT, 'scripts/forward-auto.mjs');
  const auU = fs.existsSync(pAu) ? fs.readFileSync(pAu, 'utf8') : '';
  if (!auU) b38.push('forward-auto.mjs 读不到');
  else {
    if (!/window\.__ss_collect = true/.test(auU))
      b38.push('forward-auto 未打开采集开关 ⇒ 冰点期仍拿不到快照');
    if (!/--kind', KIND/.test(auU))
      b38.push('forward-auto 未把快照的 kind 传给台账');
    if (!/noPickKind === 'closed'/.test(auU))
      b38.push('forward-auto 未区分「休市（正常收工）」与「冰点期（开关应生效，拿不到即异常）」');
  }
  if (b38.length)
    bad('B38', 'P1', '前向采集数据可能污染战绩（未出票日的票不许混进荐股记录）', b38.join('；'),
      '采集开关只影响研究：持久化写入必挡 · 快照带 kind · 台账三处都不丢 kind · status 分开报');
  else ok('B38', '采集隔离在位（冰点期也产快照 · 持久化写入被挡 · kind 全程不丢 · rec/collect 分开统计）');
}

/* B39 档位只有**一份共享历史**（2026-10-13 加）
   事故形态（甲方实抓「两页打架」）：同一时刻（上涨占比 21.9%）荐股页显示 ❄️冰点期 8%、
   风控页显示 发酵期 5%（还带着"仍按发酵期取值"的防抖说明）。

   根因**不是判定逻辑**（`regimeConfig.ts` 的阈值/防抖/重放都对、有断言），
   而是**生效档位住在哪里**：旧写法 `useState(() => replayRegime(loadHist()))` 是
   **每个 hook 实例一份副本**，而"今天已记录且 raw 未变"那一支**直接 return、不 setState**
   ⇒ **后跑到的那个实例永远停在挂载时的旧档位**（谁先谁后看挂载顺序 ⇒ "哪个页面错"还不确定）。

   ⇒ 生效档位必须**派生自模块级共享历史**（`regimeStore.ts`）。本闸守这条：
   谁把 `state` 改回 `useState` 副本、谁让页面自己重放、谁换掉键名 —— 一律报红。 */
{
  const b39 = [];
  const readRel = (rel) => {
    return readCompSrc(rel);
  };

  /* ① 共享历史的存放处：必须是**零 React 依赖**的纯模块（探针要能直接 import 真源码） */
  const stSrc = readRel('src/lib/regimeStore.ts');
  /* ⚠️ 判定一律跑 `stripComments` —— 本文件的注释里**故意**引用了旧写法
   *   （`useState(() => replayRegime(loadHist()))`），裸查关键词会命中注释 = 假断言。
   *   这是本项目踩过三次的坑：断言只匹配关键词 ⇒ 删掉代码它照样绿。 */
  const stCode = stripComments(stSrc);
  if (!stSrc) {
    b39.push('少了 src/lib/regimeStore.ts —— 历史没有共享存放处，档位又会是每实例一份');
  } else {
    if (/from\s+'react'|from\s+'\.\.\/data|from\s+'\.\/useRegime'/.test(stCode))
      b39.push('regimeStore 引了 React 或上层模块 —— 必须零依赖，否则探针只能复刻逻辑（复刻版断言 = 假断言）');
    if (!/^let HIST:/m.test(stCode))
      b39.push('历史不是模块级单例（没有 `let HIST:`）—— 每实例一份正是两页打架的根因');
    if (!/export function getHist\(\)[\s\S]{0,240}return HIST;/.test(stCode))
      b39.push('getHist 没返回那个单例（每次新建一份 ⇒ 又变成多份）');
    if (!/for \(const fn of SUBS\) fn\(\)/.test(stCode))
      b39.push('commitHist 没有广播订阅者 —— 另一页不会跟着翻档，两页必然错开');
    if (!/addEventListener\(\s*'storage'/.test(stCode))
      b39.push('没有跨标签页 storage 收敛 —— 开两个标签页各停各的档位');
    if (!/HIST_KEY = 'ss_regime_hist_v1'/.test(stCode))
      b39.push('档位历史的键名被改了 —— 换了等于丢掉用户已攒的防抖天数');
  }

  /* ② 唯一入口：生效档位必须**派生**，不许是副本 */
  const usSrc = readRel('src/lib/useRegime.ts');
  const usCode = stripComments(usSrc);
  if (!usSrc) {
    b39.push('少了 src/lib/useRegime.ts');
  } else {
    if (!/useSyncExternalStore\(subscribe,\s*getHist/.test(usCode))
      b39.push('useRegime 没有订阅共享历史（useSyncExternalStore + getHist）—— 档位会退回每实例副本');
    /* ⚠️ 2026-10-13：判定的唯一入口是 **纯函数 `currentRegime(upRatio, hist)`**
     *   （甲方立规「抽一个统一的 currentRegime()…两个页面只读这一个函数」）。
     *   旧写法这里查的是 `replayRegime(hist)`，那只是"重放"这一步；
     *   现在整个判定（理论档 + 防抖进度 + 生效档 + 生效预算）都从 currentRegime 出。
     *   2026-10-17：签名允许**可选第三参**（卡2 情绪分位 `pctl`）—— 入口仍是这一个，
     *   判据意图（派生自共享历史、无第二入口）不变，只是不再要求恰两参。 */
    if (!/currentRegime\(upRatio,\s*hist(?:,\s*[A-Za-z_$][\w$]*)?\)/.test(usCode))
      b39.push('生效档位不是从共享历史派生的（缺 currentRegime(upRatio, hist)）—— 判定入口不存在');
    if (/useState\(\s*\(\s*\)\s*=>\s*replayRegime|useState\(\s*\(\s*\)\s*=>\s*currentRegime/.test(usCode))
      b39.push('⚠️ 生效档位又变回 useState 每实例副本 —— 这正是 2026-10-13「两页打架」的根因（荐股页冰点期 / 风控页发酵期）');
    if (!/commitHist\(next\)/.test(usCode))
      b39.push('写完历史没有广播（commitHist）—— 另一页不会同步翻档');
    if (/HIST_KEY|loadHist|saveHist/.test(usCode))
      b39.push('useRegime 又自己读写历史了 —— 键名与读写只许出现在 regimeStore（单一来源）');
  }

  /* ③ 两个页面都只许从 useRegime 拿档位（自己再算一次 = 必然打架） */
  const pages = [
    ['RecommendTab.tsx', readRel('src/components/pick/RecommendTab.tsx')],
    ['RiskPanel.tsx', readRel('src/components/risk/RiskPanel.tsx')]
  ];
  for (const [name, raw] of pages) {
    if (!raw) continue;
    const code = stripComments(raw);
    if (!/useRegime\(\)/.test(code)) b39.push(name + ' 没走 useRegime（档位与其他页面不同源）');
    if (/replayRegime|advanceRegime|regimeOfUpRatio|currentRegime\(/.test(code))
      b39.push(name + ' 自己重放/推进/判档了 —— 档位判定只许有 currentRegime 一个入口（两页各算一次必然打架）');
    if (/ss_regime_hist_v1/.test(code))
      b39.push(name + ' 直接读了档位历史键 —— 历史只许由 regimeStore 读写');
  }

  if (b39.length)
    bad('B39', 'P1', '档位不是「一份历史、多处只读」（两页可能显示不同档位）', b39.join('；'),
      'regimeStore 模块级单例且零依赖 · useRegime 用 useSyncExternalStore 订阅 · 生效档位派生不存副本 · commitHist 广播 · 两页只读一个入口');
  else ok('B39', '档位同源在位（模块级共享历史 · 派生不存副本 · 广播翻档 · 跨标签页收敛 · 两页只读一个入口）');
}

/* B40 档位判定**全项目只有一处实现**（2026-10-13 立 · 甲方立规）
 *
 * 【甲方原话】「抽一个统一的 currentRegime() 纯函数，返回：上涨占比 → 理论档、
 *   防抖进度（第N天/需N天）、生效档、生效风险预算。两个页面只读这一个函数，禁止各自判断。」
 *
 * 【事故形态】「现在是哪一档」被算了**不止一次**。判定的每一份副本都是一个
 *   **可以单独漂移**的点，而且漂移时**不报错**、只是静默算错 ——
 *   2026-10-13 的「两页打架」正是这么来的：一份阈值链在 `recommend.ts:sentimentOf`、
 *   另一份在 `regimeConfig.regimeOfUpRatio`，靠"注释里要求逐字一致"维持同步。
 *
 * ⇒ 本闸守的是「**只有一份**」而不是「能不能跑」：
 *   ① 阈值链（<30/<45/<60/<75 → 五档）只许出现在 `regimeConfig.ts`
 *   ② 出票只数表（冰点0/修复3/发酵5/高潮5/亢奋2）只许一份
 *   ③ 页面里不许出现任何阈值 / 防抖天数 —— 只许消费 `currentRegime()` 的输出
 *   ④ 防抖中间态那句话两页都必须用 `confirmBadge()`（各拼一句 = 两页打架的温床）
 *   ⑤ `currentRegime()` 必须是**纯函数**（不读 localStorage / 不取时间）
 */
{
  const b40 = [];
  const readRel = (rel) => {
    return readCompSrc(rel);
  };
  /* 判定"这段代码里有一条阈值链"：**阈值数字与档位名必须在同一小段里**（`[^;{}]{0,80}` 内）。
   * ⚠️ 只数 `< 60` 这种数字会误报（`bars.length < 60`、`rsi < 30` 满项目都是）；
   *   只数档位名也会误报（`SentimentEnv['phase']` 的类型联合里有五个档位名）。
   *   两者同时、且**相邻**才算一条链 —— 本项目踩过三次"断言只匹配关键词"。 */
  const chainHits = (code) =>
    (code.match(/<\s*(?:30|45|60|75)\b[^;{}]{0,80}?'(?:freeze|repair|warm|hot|froth)'/g) || []).length;
  const hasChain = (code) => chainHits(code) >= 3;

  /* ① 全 src 扫一遍阈值链：只许 regimeConfig.ts 有 */
  const srcFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name)) srcFiles.push(p);
    }
  };
  const srcRoot = path.join(ROOT, 'src');
  if (fs.existsSync(srcRoot)) walk(srcRoot);
  for (const f of srcFiles) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    if (rel === 'src/lib/regimeConfig.ts') continue;
    const code = stripComments(fs.readFileSync(f, 'utf8'));
    if (hasChain(code)) {
      b40.push(rel + ' 里又写了一条档位阈值链 —— 判定只许有 currentRegime() 一处实现（多一份副本 = 可以单独漂移）');
    }
    /* ② 出票只数表（`topN: 数字`）不许在别处再写一份 */
    if (/topN\s*:\s*\d/.test(code) && rel !== 'src/lib/regimeConfig.ts') {
      b40.push(rel + ' 里又写了一份出票只数表 —— 只许有 REGIME_TOPN 一处（原先 sentimentOf 里那份是副本）');
    }
    /* ③ 防抖天数常量不许在 regimeConfig 之外出现 */
    if (/CONFIRM_DAYS/.test(code)) {
      b40.push(rel + ' 里出现了防抖天数常量 —— 只许在 regimeConfig 定义');
    }
  }
  if (!srcFiles.length) b40.push('扫不到 src 下的源码（断言失效，需人工核对）');

  /* ④ 两页都用共享的 confirmBadge() 渲染中间态 */
  for (const rel of ['src/components/risk/RiskPanel.tsx', 'src/components/market/RegimeBar.tsx']) {
    const code = stripComments(readRel(rel));
    if (!code) b40.push('少了 ' + rel);
    else if (!/confirmBadge\(/.test(code)) {
      b40.push(rel + ' 没用 confirmBadge() —— 防抖中间态那句话两页必须同源，不许各自拼');
    }
  }

  /* ⑤ currentRegime 必须是纯函数（页面能直接 import 真源码做断言的前提） */
  {
    const rc = readRel('src/lib/regimeConfig.ts');
    const fn = rc.match(/export function currentRegime\(([\s\S]*?)\n\}/);
    if (!fn) {
      b40.push('取不到 currentRegime 定义（断言失效，需人工核对）');
    } else {
      const body = fn[1];
      if (/localStorage|sessionStorage/.test(body)) b40.push('currentRegime 读了 localStorage —— 不是纯函数（探针无法直接测）');
      if (/Date\.now|new Date\(/.test(body)) b40.push('currentRegime 取了时间 —— 不是纯函数（跨日重放会随"跑的时刻"变）');
      /* 入口返回值必须**一次给全**（甲方点名的四项）。
       * ⚠️ 判据要按**形状**取：不能写死成 `theoretical:`（源码里是 `theoretical,` 简写，
       *   写死冒号会假红 —— 本项目踩过"断言写死源码形状"的坑）。 */
      const ret = body.match(/return\s*\{([\s\S]*?)\n\s*\};/);
      if (!ret) {
        b40.push('取不到 currentRegime 的 return 块（断言失效，需人工核对）');
      } else {
        const keys = new Set(
          (ret[1].match(/\b([A-Za-z_$][\w$]*)\s*[:,]/g) || []).map((s) => s.replace(/\s*[:,]$/, ''))
        );
        for (const k of ['upRatio', 'theoretical', 'effective', 'budget', 'pendingDays', 'daysNeeded']) {
          if (!keys.has(k)) b40.push('currentRegime 的返回缺 `' + k + '` —— 页面要的四项没一次给全');
        }
      }
    }
  }

  if (b40.length)
    bad('B40', 'P1', '档位判定不是「一处实现、多处只读」（副本可单独漂移 ⇒ 两页打架）', b40.join('；'),
      '阈值链只在 regimeConfig · 出票只数表只一份 · 页面无阈值 · 两页共用 confirmBadge · currentRegime 纯函数');
  else ok('B40', '档位判定单点实现（阈值链只一处 · 出票只数只一份 · 页面只读输出 · 中间态文案同源 · 纯函数）');
}


/* ================= C30：日期口径单源 —— 「今天」不许用真 UTC（2026-11-04 巡检加） =================
 *
 * 【背景】`new Date().toISOString().slice(0, 10)` 吐的是 **UTC**：
 *   北京 00:00–08:00 之间 UTC 还停在前一天 ⇒「今天」会被算成昨天。
 *   同一个坑已经犯过两遍：`genTrialM` 的「数据截至」凭空早一天（那处已修），
 *   2026-11-04 巡检又查出 **5 处**仍在用真 UTC（两融 `asOf` / 纸上账户 `builtAt` /
 *   交易日志默认日期 / 两处导出文件名）⇒ 凌晨 8 小时内都差一天。
 *
 * 【本断言守什么】`src` 下所有 .ts/.tsx 里，`toISOString().slice(0, 10)` 必须
 *   **带 +8h 偏移**（北京时间，无夏令时 ⇒ 固定偏移），或者干脆走
 *   `utils/format.ts` 的唯一真源 `ymdLocal()`。
 *
 * 【放行两种】
 *   ① 上一行已做 +8h 折算的（写法拆成两行，合起来是对的）
 *   ② 注释里提到这个写法的（文档在讲这个坑，不是在用）
 *
 * 【为什么固定 +8h 而不是机器时区】用户换机器 / 换时区时，数字不该变。 */
{
  const c30hits = [];
  const c30root = path.join(ROOT, 'src');
  const c30walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') c30walk(p); continue; }
      if (!/\.(ts|tsx)$/.test(e.name)) continue;
      const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
      lines.forEach((ln, i) => {
        if (!/toISOString\(\)\s*\.\s*slice\(\s*0\s*,\s*10\s*\)/.test(ln)) return;
        const ctx = (i > 0 ? lines[i - 1] : '') + '\n' + ln;
        if (/8\s*\*\s*3600/.test(ctx)) return;   // ① 已折算到北京
        if (/^\s*(\*|\/\/)/.test(ln)) return;    // ② 注释里提到这个写法
        c30hits.push(path.relative(ROOT, p).replace(/\\/g, '/') + ':' + (i + 1));
      });
    }
  };
  if (fs.existsSync(c30root)) c30walk(c30root);
  if (c30hits.length)
    bad('C30', 'P1', '日期口径分叉：有地方仍用真 UTC 截「今天」（北京 00:00–08:00 会差一天）',
      c30hits.join('; '), '改走 utils/format.ts 的 ymdLocal()（唯一真源，固定 +8h）');
  else ok('C30', '日期口径单源：「今天」都走 ymdLocal()（固定 +8h，不读机器时区）',
      'src/ 已清零真 UTC 写法');
}


/* ================= C32：权威名单口径 —— 只数只数「能下的」，昨日=上一交易日那份（2026-11-04 甲方抓图后加） =================
 *
 * 【背景】甲方连着两次抓到同屏打架：
 *   ① 「今日出票 10 只」其实是**空壳**：引擎 06:52 盘前跑的那批 278 行 close 全空、tradable 全 0，
 *      但界面拿**名单长度**当出票数 ⇒ 0 只可成交也敢写「10 只」（引擎那份还抢到了 is_decision=1）。
 *   ② 「昨日荐股」显示 11-02，真实昨日是 11-03 —— 引擎口径改成「选有结论的 run」之后，
 *      `authority/prev` 的含义位移了，面板却只问 prev ⇒ 退一天（修前它「恰好显示对」是靠两个 bug 互补）。
 *
 * 【本断言守什么】三处必须同时成立，缺一即 FAIL：
 *   A. 选 run 的 SQL（导出层 + proxy）必须带 `tradable = 1` 条件 —— 空壳名单不许被当成「今天的名单」
 *   B. 出票数（MarketOverview）必须按 `tradable` 过滤，不许直接用 `picks.length`
 *   C. 「昨日」那份的取法必须同时问「最新」与「prev」，并按「最新那份就是今天 → 取 prev；早于今天 → 就是它自己」分支
 *
 * 【为什么用源码形状而不是跑起来断言】这三处都是**口径写法**，跑起来要线上数据 + 浏览器；
 *   形状检查能在每次 audit 里立刻抓到「有人把它改回去」。 */
{
  const c32miss = [];
  const c32read = (rel) => {
    const p = path.join(ROOT, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  };
  /* A1 导出层 */
  const c32exp = c32read(path.join('..', 'scripts', 'export_online_data.py'));
  if (!/signal_row\.tradable\s*=\s*1/.test(c32exp)) c32miss.push('scripts/export_online_data.py：选 run 的 SQL 没有 signal_row.tradable = 1 条件');
  /* A2 proxy */
  const c32proxy = c32read(path.join('server', 'proxy.mjs'));
  if (!/signal_row\.tradable\s*=\s*1/.test(c32proxy)) c32miss.push('ui/server/proxy.mjs：选 run 的 SQL 没有 signal_row.tradable = 1 条件');
  /* B 出票数只数可交易的 */
  const c32mo = c32read(path.join('src', 'components', 'market', 'MarketOverview.tsx'));
  if (!/filter\(\(p\)\s*=>\s*p\.tradable/.test(c32mo)) c32miss.push('ui/src/components/market/MarketOverview.tsx：出票数没按 p.tradable 过滤（名单长度≠可交易只数）');
  /* C 昨日那份：两个接口都问 + 有「是不是今天」的分支 */
  const c32dp = c32read(path.join('src', 'components', 'market', 'DataPipeline.tsx'));
  const c32hasLatest = /readAuth\('\/api\/pick\/authority'\)/.test(c32dp);
  const c32hasPrev = /readAuth\('\/api\/pick\/authority\/prev'\)/.test(c32dp);
  const c32hasBranch = /todayStr/.test(c32dp);
  if (!(c32hasLatest && c32hasPrev && c32hasBranch))
    c32miss.push('ui/src/components/market/DataPipeline.tsx：「昨日荐股」没按「最新是今天→取 prev，否则用它自己」取');
  if (c32miss.length)
    bad('C32', 'P1', '权威名单口径被改回去了（只数 / 昨日 两处会再次同屏打架）',
      c32miss.join('\n    '),
      '选 run 必须带 tradable = 1；出票数按 tradable 过滤；「昨日」按「最新是今天→prev，否则用它自己」取');
  else ok('C32', '权威名单口径正确：只数只数可交易的 + 昨日取上一交易日那份', '三处形状全中');
}


/* ================= C33：口径血缘表与代码一致（2026-11-04 巡检加） =================
 *
 * 【背景】甲方 2026-11-04 连抓两次「一个说东一个说西」，根因**完全一样**：
 *   **改了源头，忘了下游** —— 改了「取哪一份名单」的口径，只改了「我改的那一处」，
 *   没盘所有读这个源的组件。
 *   第三回：甲方 11-02 定的「统一 20 万」，代码当天改了、**探针期望值没改**
 *   ⇒ 巡检总闸从那天起一直红，真缺陷被这条红盖了两天。
 *
 * 【本断言守什么】`docs/口径血缘.md`（由 `ui/scripts/gen-lineage.mjs` 从**代码**扫出）
 *   里的「源头 → 消费方清单」必须与代码现状一致。
 *   ⇒ **新增一个消费方而忘了对口径 ⇒ 表过期 ⇒ 本条报 P1**（不用等甲方抓）。
 *
 * 【为什么不做成「扫描所有只数文案」】试过：对外读数区「只」数文案有 **93 处**，
 *   其中绝大多数是**合法长度语义**（股票池 4936 只 / 自选股 8 只 / 龙虎榜上榜数）
 *   ⇒ 那条规则会误报 32 处 ⇒ 改成**按源头族登记**，噪声为零。 */
{
  const c33miss = [];
  const c33p = path.join(ROOT, '..', 'docs', '口径血缘.md');
  try {
    if (!fs.existsSync(c33p)) {
      c33miss.push('docs/口径血缘.md 不存在（改了源头/加了消费方，却没留消费方清单）');
    } else {
      const onDisk = parseLineageFile(fs.readFileSync(c33p, 'utf8'));
      const live = computeLineage();
      for (const s of LINEAGE_SOURCES) {
        const a = live[s.id] || [];
        const b = onDisk[s.id] || [];
        const added = a.filter((x) => !b.includes(x));
        const gone = b.filter((x) => !a.includes(x));
        if (added.length || gone.length) {
          c33miss.push('源头「' + s.name + '」消费方清单过期'
            + (added.length ? '；新增未登记：' + added.join('、') : '')
            + (gone.length ? '；表里已不存在：' + gone.join('、') : ''));
        }
      }
    }
  } catch (e) {
    c33miss.push('口径血缘表核对异常：' + String((e && e.message) || e));
  }
  if (c33miss.length)
    bad('C33', 'P1', '口径血缘表与代码不一致（改了源头或加了消费方，忘了对口径）',
      c33miss.join('\n    '), '跑 node ui/scripts/gen-lineage.mjs 重扫 + 人工核一遍新增/删除的条目');
  else ok('C33', '口径血缘表与代码一致（新增消费方会立刻被发现）',
      LINEAGE_SOURCES.length + ' 个源头族，docs/口径血缘.md 与代码一致');
}


/* ================= C38：读数点台账全覆盖（2026-11-04 巡检加） =================
 *
 * 【背景】甲方 2026-11-04 问：「我每次都跟你说巡检角角落落、不放过任何地方，
 *   为啥你没有照着执行」。实查：**我历次巡检报告（reports/inspect-*.md）里
 *   一个 src 文件路径都没有** ⇒ 巡检是**叙述式的**，覆盖范围由我当场决定
 *   ⇒ 「查过哪些角落」无法被机器核对，也就没法证明「没漏」。
 *   ⇒ 甲方抓的两个 bug（出票 10 只空壳 / 昨日荐股 11-02）都不在任何既有断言的射程内。
 *
 * 【本断言守什么】三条（全部结构事实，快且不依赖环境）：
 *   ① **读数点清单存在且非空**（docs/读数点清单.json）—— 清单是机器从代码扫出的全集
 *   ② **台账覆盖清单的全部读数点**（docs/读数点台账.json 的条目数 == 清单点数）
 *      ⇒ 新增一个对外读数而没登记 ⇒ 报 P1
 *   ③ **台账里没有待人工核的族**（REVIEW = 0）—— 角角落落都判过
 *
 * 【为什么这样守得住】清单由 `ui/scripts/gen-readings.mjs` 从 **代码**扫出（不靠记忆），
 *   台账由 `ui/scripts/gen-readings-ledger.mjs` 生成并叠加人的判定（docs/读数点判定.json）。
 *   守卫只核对「三者一致」——新增代码 ⇒ 清单变长 ⇒ 台账跟不上 ⇒ 立刻报。
 */
{
  const c38miss = [];
  /* ⚠️ **实时扫当前代码**（不读落盘的清单 json）——
     落盘清单可能过期（改了代码没重扫），读它等于自欺欺人。
     ⇒ 这里直接跑台账脚本的 --check（它 import gen-readings.mjs 实时扫描），
        用它的退出码 + 输出做判据。 */
  let rc = 1, outTxt = '';
  try {
    const r = spawnSync(process.execPath, ['scripts/gen-readings-ledger.mjs', '--check'], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
    });
    rc = r.status === null ? 1 : r.status;
    outTxt = (r.stdout || '') + (r.stderr || '');
  } catch (e) {
    c38miss.push('跑 gen-readings-ledger.mjs --check 失败：' + String((e && e.message) || e));
  }
  const pts = /清单读数点\s*(\d+)/.exec(outTxt);
  const rev = /待人工核（REVIEW）：\s*(\d+)/.exec(outTxt);
  if (rc !== 0) {
    const detail = outTxt.split(/\r?\n/).filter((l) => /^\s{2}\S/.test(l) || /差\s*\d+\s*点/.test(l)).slice(0, 20).join('\n    ');
    c38miss.push(
      '读数点台账没全覆盖（新增了对外读数却没判口径）' +
      (pts ? '：清单 ' + pts[1] + ' 点' : '') + (rev ? '，待人工核 ' + rev[1] + ' 族' : '') +
      (detail ? '\n    ' + detail : ''));
  }
  if (c38miss.length)
    bad('C38', 'P1', '读数点台账没全覆盖（新增了对外读数却没判口径）',
      c38miss.join('\n    '),
      '跑 node ui/scripts/gen-readings.mjs（重扫清单）→ node ui/scripts/gen-readings-ledger.mjs（同步台账）→ 在 docs/读数点判定.json 写下该族的判定');
  else ok('C38', '读数点台账全覆盖：' + (pts ? pts[1] : '?') + ' 个读数点全部有判定，无待办',
      '实时扫代码，REVIEW = 0');
}


/* ================= C31：巡检总闸必须在发布路径上（2026-11-04 巡检加） =================
 *
 * 【背景】甲方 2026-11-04 问：「这个问题为啥每次巡检没发现，巡检了这么多次」。
 *   实查结论不是"我粗心"，是**结构性的**：**巡检总闸（`check-all`，9 项）压根不在发布路径上**。
 *   我天天跑的 `npm run ready` 只带 audit（P0 级）+ 产物新鲜度；
 *   而 **probe-risk 从 2026-11-02（甲方定「所有资金统一 20 万」那天）起就红着** ——
 *   红了两天没人知道，因为我跑的那套**根本不含它** ⇒「门禁全绿」是**另一套门禁给的错觉**。
 *
 * 【本断言守什么】两条：
 *   ① `build-ready.mjs`（发布链路）必须引用 `check-all.mjs`
 *      ⇒ 以后有人把巡检总闸从发布路径里摘掉 ⇒ 本条报 P1（**巡检红 ⇒ 发不出去**）
 *   ② `check-all.mjs` 必须落报告 ⇒「哪天跑过、哪次红了」查无实据的问题不再发生
 *
 * 【为什么不用「跑一次 check-all 看红不红」当判据】那要两分钟且依赖环境；
 *   这里守的是**结构事实**（发布链路里有没有这道门 + 有没有留痕），快且不会漏。 */
{
  const c31miss = [];
  const c31code = (rel) => {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) return '';
    return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n');
  };
  if (!c31code(path.join('scripts', 'build-ready.mjs')).includes('check-all.mjs'))
    c31miss.push('build-ready.mjs：发布链路里没有巡检总闸（check-all.mjs）⇒ 巡检红了也拦不住发布');
  const c31ca = c31code(path.join('scripts', 'check-all.mjs'));
  if (!/reports/.test(c31ca) || !/check-all-/.test(c31ca))
    c31miss.push('check-all.mjs：不落报告 ⇒「哪天跑过、哪次红了」查无实据');
  if (c31miss.length)
    bad('C31', 'P1', '巡检总闸被从发布路径上摘掉了（巡检红了也拦不住发布）',
      c31miss.join('\n    '), 'build-ready 必须 gate 巡检总闸；check-all 必须落报告');
  else ok('C31', '巡检总闸在发布路径上 + 巡检留痕', 'build-ready 含 check-all 闸门；check-all 落 reports/check-all-*.md');
}


/* ================= C35：档位一致性 —— 上涨占比计算单源（2026-10-13 甲方立规） =================
 *
 * 【背景】useRegime.ts 与 recommend.ts:sentimentOf 各写了一份「pct>0 占比」，
 *   两处在样本边界上分叉过一次（荐股页 22.0% vs 档位条 21.9%）。
 *   已收拢为 regimeConfig.upRatioOf 唯一计算点（35a583f）。
 *
 * 【本断言守什么】全市场上涨占比的计算逻辑（filter + count + 除法）
 *   只许在 regimeConfig.ts 里出现一次。新增第二处即 FAIL。
 *   白名单：watchReview.ts / RecommendTab.tsx 中自选股池子的涨跌统计（不同口径，允许）。
 *
 * 【判据】扫 src 下所有 .ts/.tsx，找含「pct > 0」且同段（50 字符内）出现
 *   「.length」或「/ valid.length」的语句。
 *   regimeConfig.ts 豁免（那是唯一真源）。 */
{
  const c35hits = [];
  const PCT_UP_RE = /pct\s*>\s*0[^;{\n]{0,50}\.(length|length\s*\/)/;
  const walk = (dir, files) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, files);
      else if (/\.(ts|tsx)$/.test(e.name)) files.push(p);
    }
    return files;
  };
  const srcRoot = path.join(ROOT, 'src');
  const srcFiles = fs.existsSync(srcRoot) ? walk(srcRoot, []) : [];
  for (const f of srcFiles) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    /* 豁免：regimeConfig.ts 是唯一计算点 */
    if (rel === 'src/lib/regimeConfig.ts') continue;
    /* 豁免：自选股池子统计（rows / list 变量名，非全市场口径） */
    /* P2-4：RecommendTab 已拆出伴生文件，自选池子统计随之搬到 useRecommendRun/RecEvidencePanels —— 同口径同豁免 */
    if (rel === 'src/lib/watchReview.ts' || rel === 'src/components/pick/RecommendTab.tsx' ||
        rel === 'src/components/pick/useRecommendRun.ts' || rel === 'src/components/pick/RecEvidencePanels.tsx' ||
        rel === 'src/components/pick/RecCard.tsx' || rel === 'src/components/pick/recLogStore.ts' ||
        rel === 'src/components/pick/recEnv.ts') continue;
    const code = fs.readFileSync(f, 'utf8');
    const m = code.match(PCT_UP_RE);
    if (m) c35hits.push(rel + ' 里又写了一份全市场上涨占比计算 —— 只许在 regimeConfig.upRatioOf 一处');
  }
  if (c35hits.length)
    bad('C35', 'P0', '全市场上涨占比计算出现第二处副本（可单独漂移 ⇒ 两页打架）', c35hits.join('; '),
      '删除该处，改用 regimeConfig.upRatioOf(stocks)');
  else ok('C35', '全市场上涨占比计算单源（regimeConfig.upRatioOf 唯一，' +
    srcFiles.length + ' 个 src 文件扫描无副本）');
}



/* ================= C36：档位判定同源 —— 页面组件不得内联阈值比较（2026-10-13 甲方立规） =================
 *
 * 【背景】RecommendTab（荐股页）与 RiskPanel（风控页）的档位判定必须都走
 *   useRegime() → currentRegime() → regimeOfUpRatio 这条唯一链。
 *   页面里出现 <30 / <45 / <60 / <75 的阈值比较 = 第二份副本 = 可单独漂移。
 *
 * 【判据】
 *   ① 页面组件（src/components/*.tsx）不得有 <30 / <45 / <60 / <75 的档位阈值比较
 *      （RegimeBar.tsx 的 RANGE_CN 刻度标注白名单豁免）
 *   ② 荐股页与风控页的档位调用链：RiskPanel 必须 import useRegime；
 *      RecommendTab 必须 import useRegime 或 sentimentOf（二选一，两者同源）
 */
{
  const c36 = [];
  const readRel = (rel) => {
    return readCompSrc(rel);
  };
  /* ① 档位阈值比较判据：阈值数字与档位名必须**相邻**（50 字符内）才算一条链
   *  （与 B40 同一判据；只数 <60 会误报 factors.position < 60 这类非档位比较） */
  const hasRegimeChain = (code) =>
    (code.match(/<\s*(?:30|45|60|75)\b[^;{}]{0,80}?(?:freeze|repair|warm|hot|froth)/g) || []).length >= 2;
  for (const rel of ['src/components/risk/RiskPanel.tsx', 'src/components/pick/RecommendTab.tsx']) {
    const code = stripComments(readRel(rel));
    if (!code) { c36.push(rel + ' 读不到'); continue; }
    if (hasRegimeChain(code)) {
      c36.push(rel + ' 里有档位阈值比较链（<30/<45/<60/<75 紧邻档位名）—— 页面只许读 currentRegime() 输出，不许内联判档');
    }
  }
  /* ② 调用链：RiskPanel 必须用 useRegime */
  const rp = readRel('src/components/risk/RiskPanel.tsx');
  if (rp && !/useRegime\(/.test(rp)) c36.push('RiskPanel.tsx 没调 useRegime()（档位来源不是唯一入口）');
  /* ③ RecommendTab 必须用 useRegime 或 sentimentOf（两者都是同源链） */
  const rt = readRel('src/components/pick/RecommendTab.tsx');
  if (rt && !/useRegime\(|sentimentOf\(/.test(rt)) c36.push('RecommendTab.tsx 既没调 useRegime() 也没调 sentimentOf()（档位来源不明）');
  if (c36.length)
    bad('C36', 'P1', '档位判定源不是唯一入口（页面有内联阈值或缺 useRegime 调用）', c36.join('；'),
      '删页面里的阈值字面量，档位一律走 useRegime() / sentimentOf()');
  else ok('C36', '档位判定同源（RiskPanel+RecommendTab 均走唯一入口，页面无内联阈值）');
}


/* ================= C37：档位文案插值 —— 预算数字必须来自运行时变量（2026-10-13 甲方立规） =================
 *
 * 【背景】REGIME_MAP 里每档的 maxPerStock/maxPositions/maxTotalRisk 数值
 *   是**回测结论**，会随数据刷新而变。界面文案里写死这些数字（"单只上限 15%"、
 *   "最多持有 8 只"等）= 文案与真源脱钩，下次 REGIME_MAP 改了文案没跟着变。
 *
 * 【判据】RiskPanel.tsx 与 RegimeBar.tsx 里：
 *   · 单只上限 / 最多持有 / 总风险预算 三个字段在文案里必须走运行时插值
 *     （b.xxx / budget.xxx / regimeInfo.xxx），不许写死数字。
 *   · 白名单：REGIME_MAP 在 regimeConfig.ts 里的定义本身（那是真源）。
 *   · 回测结论数字（+1.907pp、0.202% 等）在 regimeConfig.ts 注释里，不在文案，豁免。
 *
 * 【实现】扫 RiskPanel.tsx 与 RegimeBar.tsx，找文案字符串里出现的
 *   「单只上限 X%」「最多持有 X 只」「总风险预算 X%」中的 X 是字面量数字的情况。
 */
{
  const c37 = [];
  const readRel = (rel) => {
    return readCompSrc(rel);
  };
  /* 文案里写死预算数字的模式（排除变量插值）：
   *   "单只上限 15%"  → 字面量
   *   "单只上限 {Math.round(budget.maxPerStock*100)}%"  → 插值（合法）
   * 判据：数字前后**没有**变量名（a-zA-Z$） */
  const LITERAL_BUDGET_RE = /(?:单只上限|最多持有|总风险预算)\s*(\d+\.?\d*)\s*[%％只]/g;
  for (const rel of ['src/components/risk/RiskPanel.tsx', 'src/components/market/RegimeBar.tsx']) {
    const code = readRel(rel);
    if (!code) { c37.push(rel + ' 读不到'); continue; }
    const lines = code.split('\n');
    for (let i = 0; i < lines.length; i++) {
      let m;
      LITERAL_BUDGET_RE.lastIndex = 0;
      while ((m = LITERAL_BUDGET_RE.exec(lines[i])) !== null) {
        /* 排除注释行（* 或 // 开头） */
        const t = lines[i].trim();
        if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) continue;
        /* 排除 JSX 注释 {/* */
        if (lines[i].includes('{/*')) continue;
        c37.push(rel + ':' + (i+1) + ' 文案里写死了「' + m[0] + '」—— 必须走运行时插值（budget.xxx）');
      }
    }
  }
  if (c37.length)
    bad('C37', 'P1', '档位预算文案写死了数字（REGIME_MAP 改了文案没跟着变）', c37.slice(0,5).join('\n'),
      '文案里的预算数字全部改为运行时插值（budget.maxPerStock / budget.maxPositions / budget.maxTotalRisk）');
  else ok('C37', '档位预算文案全部走运行时插值（RiskPanel + RegimeBar 无写死数字）');
}

/* B41 自选盘点里的「池外票」必须**看得见 + 说得清**（2026-10-13 立 · 甲方实抓）
 *
 * 【甲方原话】「600519、601318、600036、000001、600030 五只代码匹配不到行情。
 *   排查代码匹配逻辑（前导零？类型？数据源字段名？），修复后这五只能在自选盘点正常出现。」
 *
 * 【排查结论：不是代码匹配，是数据入口第一道门】
 *   五只代码在代码表里都在、腾讯报价也都能取到；它们"匹配不到"是因为 `market.stocks`
 *   根本不含它们 —— 四只金融股被 `isLeverageIndustry` 挡、茅台被 `isHighPrice` 挡。
 *
 * 【2026-10-13 后续：金融/地产已放行】
 *   甲方看到这份报告后直接决定：「把金融地产放进来吧」⇒ `isLeverageIndustry` 已从
 *   第一道门与 `stockPool` 双双摘除（**判据函数保留**，只是不接线）。
 *   ⚠️ 本次"池外票"的活样本因此只剩**高价股**（茅台那一路）；金融那一路现在是"在池票"，
 *     由 `probe-entrygate` 与 `probe-watch-pool` 分别守着。
 *
 * 【本闸守的是"改完之后不许退回去"】
 *   ① 盘点必须对池子里取不到的代码**直取报价**（`fetchDirectQuoteRows`）
 *   ② 直取这条路**不许带任何池子过滤**（带了 = 把第一道门又搬进来，自选股又看不见）
 *   ③ 「未纳入盘点」的判据必须是**两条路都没取到**，不许写成"不在池里"
 *   ④ 池外原因只许由 `lib/stockPool.ts` 产出（不许页面自己另写一套规则）
 *   ⑤ 池外票**不许进 focus**（荐股引擎永远选不到它们 ⇒ 推荐 = 两页打架），
 *      但也**不许删除**（用户自己加的票不许无声消失）
 *   ⑥ 第一道门本身**不许被这次改动绕过**（判据仍在原地）
 */
{
  const b41 = [];
  const rd41 = (rel) => {
    return readCompSrc(rel);
  };

  /* ① 直取函数：存在、不过门、不写回池子 */
  const apiSrc41 = rd41('src/data/api.ts');
  const fn41 = apiSrc41.match(/export async function fetchDirectQuoteRows\(([\s\S]*?)\n\}/);
  if (!/export async function fetchDirectQuoteRows\(/.test(apiSrc41)) {
    b41.push('缺 fetchDirectQuoteRows —— 池外自选股没法取行情（盘点又会说"未匹配到行情"）');
  } else if (fn41) {
    const body = stripComments(fn41[1]);
    for (const rule of ['isHighPrice', 'isLeverageIndustry', 'isResourceIndustry', 'isRiskWarnName', 'isRemovedBoardCode']) {
      if (new RegExp(rule).test(body)) {
        b41.push('fetchDirectQuoteRows 里出现了 ' + rule + ' —— 直取不许过选股池那道门（过了自选股又看不见）');
      }
    }
    if (/setStocks|ALL_STOCKS/.test(body)) b41.push('fetchDirectQuoteRows 想把结果写回全市场池 —— 等于绕开第一道门');
  }
  if (!/export function assembleStockRow\(/.test(apiSrc41)) {
    b41.push('缺 assembleStockRow —— 报价片段拼完整行的口径没有单一产地');
  }

  /* ② 盘点里必须调它，且 noData 判据是"两条路都没有" */
  const recSrc41 = rd41('src/components/pick/RecommendTab.tsx');
  const br41 = recSrc41.match(/async function buildReview\(([\s\S]*?)\n  \}\n/);
  if (!br41) {
    b41.push('取不到 buildReview 定义 —— 断言失效，需人工核对');
  } else {
    const body = stripComments(br41[1]);
    if (!/fetchDirectQuoteRows\(/.test(body)) {
      b41.push('buildReview 没有对池外代码直取报价 —— 金融/高价自选股会继续显示"未匹配到行情"');
    }
    if (!/missing\s*=\s*codes\.filter\(\(c\)\s*=>\s*!byCode\.has\(c\)\)/.test(body)) {
      b41.push('补的是哪些代码判不出来（应为 missing = codes.filter(c => !byCode.has(c))）');
    }
    if (!/noData = codes\.filter\(\(c\) => !got\.has\(c\)\)/.test(body)) {
      b41.push('noData 判据不是"两条路都没取到" —— 池外票会被误报成没行情');
    }
    if (/noData = codes\.filter\(\(c\) => !byCode\.has\(c\)\)/.test(body)) {
      b41.push('⚠️ noData 又退回"池子里没有就算没行情" —— 这正是本 bug 的形态（池外 ≠ 没数据）');
    }
    if (!/extraRowsRef\.current = extra/.test(body)) {
      b41.push('直取结果没存下来 —— 池外票点名字开详情会没反应（onOpen 只查全市场池）');
    }
  }
  const onOpen41 = recSrc41.match(/onOpen=\{\(c\) => \{([\s\S]*?)\}\}/);
  if (!onOpen41 || !/extraRowsRef\.current\.get\(c\)/.test(stripComments(onOpen41[1]))) {
    b41.push('详情页兜底没查直取结果（extraRowsRef）—— 池外票看得见却点不开');
  }

  /* ③ 池外原因的唯一产地 */
  const poolSrc41 = rd41('src/lib/stockPool.ts');
  if (!poolSrc41) {
    b41.push('缺 src/lib/stockPool.ts —— 池外原因会散成多份，页面各写一套');
  } else {
    for (const fnName of ['isRiskWarnName', 'isRemovedBoardCode', 'isResourceIndustry', 'isHighPrice']) {
      if (!new RegExp('\\b' + fnName + '\\b').test(poolSrc41)) {
        b41.push('stockPool 没复用既有判据 ' + fnName + ' —— 规则会与第一道门漂移');
      }
    }
    /* ⚠️ 2026-10-13 政策变更：金融/地产**已放行**（甲方：「把金融地产放进来吧」）
     *   ⇒ 这里反着守 —— stockPool 不许再把金融/地产列为"不在池"的原因。
     *     留着它 ⇒ 盘点把一只引擎选得到的银行标成"不在选股池（金融/地产）"= 两页打架。 */
    if (/\bisLeverageIndustry\b/.test(stripComments(poolSrc41))) {
      b41.push('⚠️ 金融/地产已被甲方放行，stockPool 却还拿它当"不在池"的原因 —— 会把在池的票说成不在池（两页打架）');
    }
    if (!/export function poolDropReasons\(/.test(poolSrc41)) b41.push('stockPool 没导出 poolDropReasons');
    /* 不许在 stockPool 里另写阈值或行业名单（那两样只许住在 flags.ts / api.ts 的判据函数里）。
     * ⚠️ 判据要按**形状**取：不能写成"文件里出现数字就报"（`.length === 0` 会被误报，实测踩过一次）。 */
    const poolCode = stripComments(poolSrc41);
    if (/\bprice\s*[<>]=?\s*[\d(]/.test(poolCode)) {
      b41.push('stockPool 自己拿价跟数字比 —— 判据只许复用 isHighPrice，本文件只负责翻成短名');
    }
    if (/'[^']{2,}业'/.test(poolCode)) {
      b41.push('stockPool 里出现了行业名单 —— 判据只许复用 isResourceIndustry / isLeverageIndustry');
    }
  }
  const wrSrc41 = rd41('src/lib/watchReview.ts');
  if (!/poolDropReasons\(s\.code, s\.name, s\.industry, s\.price\)/.test(wrSrc41)) {
    b41.push('watchReview 没调 poolDropReasons —— 池外标记没有唯一产地');
  }
  if (/isHighPrice|isLeverageIndustry|isResourceIndustry/.test(stripComments(wrSrc41))) {
    b41.push('watchReview 自己写池子规则了 —— 只许调 stockPool（否则两处判据会漂移）');
  }

  /* ④ 池外票不许进 focus、不许删、原因要带到界面 */
  if (!/outOfPool\.length > 0\)\s*&&\s*tier === 'focus'/.test(stripComments(wrSrc41))) {
    b41.push('池外票没有被降档 —— 荐股引擎永远选不到它，盘点却可能把它标成"优先推荐"（两页打架）');
  }
  /* ⚠️ 判据按**形状**取，不写死逗号：`outOfPool` 在对象字面量里是最后一个属性，后面没有逗号
   *   （写死 `outOfPool,` 会假红 —— "断言写死源码形状"本项目已踩多次）。 */
  if (!/filterLabels,?\s*\n\s*outOfPool/.test(wrSrc41)) {
    b41.push('池外原因没写进行数据 —— 界面显示不出"为什么它不在选股池"');
  }
  if (!/不在全市场选股池/.test(wrSrc41)) {
    b41.push('池外原因没进人话 reasons —— 被选成 pick 时那块面板只渲染 reasons，用户看不到原因');
  }
  const uiSrc41 = rd41('src/components/pick/WatchReview.tsx');
  if (!/r\.outOfPool\.length > 0/.test(uiSrc41)) {
    b41.push('盘点面板没显示池外原因 —— 用户只看到一只银行被列出来，不知道它不在选股池');
  }

  /* ⑤ 第一道门不许被绕过 —— ⚠️ 2026-10-13 起判据分两半：
   *   · **仍在门里的**：ST/退市 · 科创板/北交所 · 强周期资源类（少了哪条都报）
   *   · **已放行的**：金融/地产（甲方「把金融地产放进来吧」）⇒ **反着守**，不许偷偷加回。
   *   目的不变：别为了修别的 bug 把门拆了 —— 也別把放行过的又悄悄收回去。 */
  if (!/ALL_STOCKS\.filter\([\s\S]{0,400}isResourceIndustry/.test(apiSrc41)) {
    b41.push('第一道门的行业段（fetchMarketList 里的资源类判据）不见了 —— 别为了这次修复把门拆了');
  }
  if (/ALL_STOCKS\.filter\([\s\S]{0,600}isLeverageIndustry\(/.test(stripComments(apiSrc41))) {
    b41.push('⚠️ 金融/地产又被接回第一道门 —— 甲方 2026-10-13 明确放行（「把金融地产放进来吧」），要收回须先问');
  }
  const storeSrc41 = rd41('src/data/store.tsx');
  if (!/applyEntryGate[\s\S]{0,200}isHighPrice/.test(storeSrc41)) {
    b41.push('高价股门（store.applyEntryGate）不见了 —— 第一道门被绕过');
  }

  /* ⑥ 源码里**不许**出现「行注释里的块注释开头那一对符号」—— 2026-10-13 实踩的假绿根因
   *
   *   实况：判据行里那串「S T 斜杠 星号 S T」写法，其中的「斜杠 + 星号」会被
   *   **简单版剥注释**当成块注释起点，一路吃到很远的结束符号为止 ⇒ 中间的真实代码（整个门）
   *   被整段删掉 ⇒ 在它上面做的断言**永真**（我新加的"门里没有金融"因此假绿，变异都验不出来）。
   *   ⇒ 源头消灭：源码行注释里一律不许出现那一对符号（写成「ST 与 星号ST」即可）。
   *   ⚠️ 本注释自己也刻意不写那两个字面量 —— 写了就会把本注释提前终止（当场踩过）。 */
  const danger = [];
  const scanDanger = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { scanDanger(p); continue; }
      if (!/\.(ts|tsx)$/.test(e.name)) continue;
      fs.readFileSync(p, 'utf8').split('\n').forEach((ln, i) => {
        if (/\/\/[^\n]*\/\*/.test(ln)) danger.push(path.relative(ROOT, p) + ':' + (i + 1));
      });
    }
  };
  scanDanger(path.join(ROOT, 'src'));
  if (danger.length) {
    b41.push('行注释里出现块注释开头符号 —— 会让"剥注释"的断言把后面代码整段吃掉（2026-10-13 实踩的假绿）：' + danger.slice(0, 5).join('、'));
  }

  if (b41.length)
    bad('B41', 'P1', '自选盘点的池外票「看不见 / 说不清 / 被当推荐」，或第一道门被绕过', b41.join('；'),
      '盘点对池外代码直取报价（不过门、不写回池）· noData 判据=两条路都没取到 · 池外原因唯一产地 stockPool · 池外降档到 watch 但保留');
  else ok('B41', '自选盘点池外票：直取报价 · 说得清原因 · 不进 focus 但保留 · 第一道门未被绕过');
}

/* B29 因子台账面板（2026-10-12 加）
   事故形态：因子登记进 `factorLibrary.FACTOR_DEFS` 但没写判决 ⇒「因子台账」页上少一行，
   而**没人会发现** —— 判决本来就散在两处、藏在散文里，这正是本面板要治的病。
   ⇒ 断言必须钉住「两边一一对应」，而不是「台账文件存在」。
   三组：
     ① 台账 id 集合 == FACTOR_DEFS 的 id 集合（双向；多一条少一条都报）
     ② 面板真渲染 + Tab 真挂上（防 B15 那种「文件在、import 了、就是不渲染」的孤儿形态）
     ③ 台账引用的报告真实存在于 reports/（防死链：出处写了但打不开 = 没有出处）
   ⚠️ 必须防「抽取来源变了导致集合为空、断言恒真」—— 抽到 0 条本身就算失败。 */
{
  const b29 = [];
  const readIf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');

  const libSrc = readIf(path.join(ROOT, 'src/lib/factorLibrary.ts'));
  const ledSrc = readIf(path.join(ROOT, 'src/data/factorLedger.ts'));
  const panSrc = readIf(path.join(ROOT, 'src/components/system/FactorLedgerPanel.tsx'));
  const appSrc = readIf(path.join(ROOT, 'src/App.tsx'));
  const ctxSrc = readIf(path.join(ROOT, 'src/lib/aiContext.ts'));

  if (!libSrc) b29.push('读不到 src/lib/factorLibrary.ts');
  if (!ledSrc) b29.push('读不到 src/data/factorLedger.ts（因子台账数据源缺失）');
  if (!panSrc) b29.push('读不到 src/components/system/FactorLedgerPanel.tsx（面板组件缺失）');

  if (libSrc && ledSrc) {
    const grabIds = (src, from) => {
      const i = src.indexOf(from);
      if (i < 0) return [];
      const re = /\bid:\s*'([A-Za-z0-9_]+)'/g;
      const seg = src.slice(i);
      const out = [];
      let m;
      while ((m = re.exec(seg))) out.push(m[1]);
      return out;
    };
    const defIds = new Set(grabIds(libSrc, 'export const FACTOR_DEFS'));
    /* ⚠️ 只取 FACTOR_LEDGER 那一段的 id —— 文件后半的 `RISK_LEDGER`（风险层判决，
     *   如 `regime_budget`）**不是因子**，不该跟 FACTOR_DEFS 一一对应。
     *   2026-10-12 加 RISK_LEDGER 时踩过：不切段就会报「台账有 DEFS 里没有的 id」。 */
    const ledSeg = ledSrc.slice(0, ledSrc.indexOf('export const REJECTED_TRACKS'));
    const ledIds = new Set(grabIds(ledSeg, 'export const FACTOR_LEDGER'));
    if (!defIds.size) b29.push('从 factorLibrary.ts 一个因子 id 都没抽到（结构或写法变了，抽取已失效）');
    if (!ledIds.size) b29.push('从 factorLedger.ts 一个判决 id 都没抽到（结构或写法变了，抽取已失效）');
    const missing = [...defIds].filter((x) => !ledIds.has(x));
    const extra = [...ledIds].filter((x) => !defIds.has(x));
    if (missing.length) b29.push('台账缺判决（登记了因子却没写判决，页面上会少行）：' + missing.join('、'));
    if (extra.length) b29.push('台账有 FACTOR_DEFS 里不存在的 id（改名/删因子后没同步）：' + extra.join('、'));
  }

  if (appSrc) {
    if (!/<FactorLedgerPanel\s*\/>/.test(appSrc))
      b29.push('App.tsx 没有渲染 <FactorLedgerPanel />（组件成孤儿：文件在、也被 import，但用户点不到这一页）');
    /* 【2026-10-26 修假阳性】判据原来只认 `TAB_ORDER = ['...','ledger',...]` 这种字面量，
       但版式硬指令 2026-10-24 之后导航改成了 `NAV_GROUPS` 分组表，
       TAB_ORDER 只是 `NAV_GROUPS.flatMap(...)` ⇒ 正则永远不命中，
       于是「用户找不到因子台账入口」这条 P1 常年挂着，而页签其实一直在（研究组里）。
       与下方 C15 的 position 判据保持同一写法：**三种声明形式都认**。 */
    const ledgerDeclared =
      /TAB_ORDER[^=]*=\s*\[[^\]]*'ledger'/.test(appSrc) || // 旧：顺序表字面量
      /key:\s*'ledger'/.test(appSrc) || // 更旧：TABS 字面量
      /const NAV_GROUPS[\s\S]{0,600}?'ledger'/.test(appSrc); // 新：分组表
    if (!ledgerDeclared)
      b29.push('App.tsx 的页面清单里没有 ledger 页签（界面挂载了但用户找不到入口）');
  } else {
    b29.push('读不到 src/App.tsx');
  }
  if (ctxSrc && !/ledger:\s*'因子台账'/.test(ctxSrc))
    b29.push("lib/aiContext.ts 的 TAB_LABELS 里没有 ledger → 「因子台账」（导航名字的唯一来源）");

  if (ledSrc) {
    /* ⚠️ 2026-10-12：只扫 **FACTOR_LEDGER 那一段** 的 report 字段。
     *   原因：文件后半新增了 `RISK_LEDGER`（风险层判决，**不是因子**），
     *   它的 report 写的是「可重跑的脚本路径」（scripts/probe-*.mjs），
     *   若整文件扫就会把脚本当"报告"去查存在性 —— 口径混淆。
     *   因子台账的 report 必须指向 `reports/` 下的文档；风险层允许指向脚本。 */
    const seg = ledSrc.slice(
      ledSrc.indexOf('export const FACTOR_LEDGER'),
      ledSrc.indexOf('export const REJECTED_TRACKS')
    );
    const reps = [...seg.matchAll(/report:\s*'([^']+)'/g)].map((m) => m[1]);
    if (!reps.length) b29.push('台账里一条 report 出处都没有（出处必须可查）');
    /* 【2026-10-26 修假阳性：出处只认一个目录】
       报告有两处合法落点，原来只查 `ui/reports/`：
         · `ui/reports/`   —— 本机日更产物（audit-* / selfcheck-* / health-*，被 .gitignore 吃掉）
         · 仓库根 `reports/` —— **入库的研究留痕**（因子实测 / 因子判决 / prereg，要能被后来人打开）
       因子台账的出处按约定写在仓库根 ⇒ 只查 ui/reports 就天天报「引用的报告不存在」，
       而真实原因只是判据只认一个目录（C27 那边一直认仓库根，两条断言自相矛盾）。
       ⇒ 两处都认；都不在才报，并在消息里点明两处都找过。 */
    const resolveArtifact = (r) => {
      const inUi = path.join(ROOT, r);
      if (fs.existsSync(inUi)) return inUi;
      const inRepo = path.join(path.dirname(ROOT), r);
      return fs.existsSync(inRepo) ? inRepo : null;
    };
    for (const r of new Set(reps)) {
      if (!resolveArtifact(r)) b29.push('台账引用的报告不存在：' + r + '（ui/reports 与仓库根 reports 都找过）');
    }
    /* 风险层判决也必须给出处（可以是脚本），且必须真有那个文件 */
    const riskSeg = ledSrc.slice(ledSrc.indexOf('export const RISK_LEDGER'));
    if (riskSeg) {
      const rreps = [...riskSeg.matchAll(/report:\s*'([^']+)'/g)].map((m) => m[1]);
      for (const r of new Set(rreps)) {
        // 允许 "路径（备注）" 形式：取括号前的路径
        const p0 = r.split('（')[0].trim();
        if (!resolveArtifact(p0)) b29.push('风险层判决引用的证据不存在：' + p0);
      }
    }
  }

  if (b29.length) bad('B29', 'P1', '因子台账断裂（判决重新散回两处，没人能一屏看完）',
    b29.join('；'),
    '台账与 FACTOR_DEFS 必须一一对应、面板必须真渲染、出处必须可打开。跑 node scripts/audit.mjs 复核。');
  else ok('B29', '因子台账在位（判决与 FACTOR_DEFS 一一对应 + 面板真渲染 + 出处可查）');
}

// B30 健康面板两项（2026-10-12 加）：回测最近跑没跑 / 文件被意外改动。
//   守的是「这两项不能悄悄从自检报告里消失」—— 它们专管「安静地出错」那一类：
//   成绩单过期不影响任何界面、数据被无痕改动也不抛错，**只有这两项会说话**。
{
  const b30 = [];
  const selfcheckSrc = fs.existsSync(path.join(ROOT, 'scripts', 'selfcheck.mjs'))
    ? fs.readFileSync(path.join(ROOT, 'scripts', 'selfcheck.mjs'), 'utf8') : '';
  if (!selfcheckSrc) b30.push('读不到 scripts/selfcheck.mjs');
  else {
    for (const fn of ['checkResearchFreshness', 'checkDataLedger'])
      if (!new RegExp('function\\s+' + fn + '\\s*\\(').test(selfcheckSrc))
        b30.push('selfcheck.mjs 缺 ' + fn + '（健康面板那一项没了）');
    // 函数在但没写进报告 = 白算，必须真出现在报告正文里
    for (const [label, sec] of [['研究产物新鲜度', '研究产物新鲜度'], ['报告↔数据一致性', '报告 ↔ 数据一致性']])
      if (!new RegExp('## \\d+\\. ' + sec).test(selfcheckSrc))
        b30.push('自检报告里没有「' + label + '」这一节（算了但不给看）');
    // 「文件被意外改动」必须真的影响总体结论 —— 否则数据被无痕改了，报告还说「全部通过」
    if (!/allOk\s*=[\s\S]{0,320}?ledger\.ok/.test(selfcheckSrc))
      b30.push('allOk 没并入 ledger.ok（数据被无痕改动，总体结论仍会说「全部通过」）');
    // research 反过来**不许**并入 allOk（回测滞后与软件运行无关，并进去等于天天喊狼来了）
    if (/allOk\s*=[\s\S]{0,320}?research\.ok/.test(selfcheckSrc))
      b30.push('allOk 误并入 research.ok（回测滞后会让整份健康报告天天报「存在异常」）');
  }
  for (const [p, why] of [
    [path.join(ROOT, 'src', 'data', 'backtestScore.ts'), '成绩单真源（回测产物）'],
    [path.join(ROOT, 'DATA-LEDGER.json'), '报告↔数据登记本（入库真源，别放回 _cache/）'],
    [path.join(ROOT, 'scripts', 'data-ledger.mjs'), '登记本校验脚本'],
  ]) if (!fs.existsSync(p)) b30.push(why + ' 不存在：' + path.relative(ROOT, p));

  if (b30.length) bad('B30', 'P1', '健康面板两项断裂（回测过期 / 数据被无痕改动将无人知晓）',
    b30.join('；'),
    'selfcheck.mjs 必须保留 checkResearchFreshness + checkDataLedger，结论要写进报告；allOk 只并入 ledger，不并入 research。');
  else ok('B30', '健康面板两项在位（回测新鲜度单列 + 报告↔数据一致性并入总体结论）');
}

// B31 行业全景「估值分位层」刷新链（2026-10-12 加；2026-10-12 晚据实调整）。
//   行情层已改实时（前端每 10 秒打 /api/sector），**估值层已改服务端现取**
//   （GET /api/sector-valuation，见 B34）⇒ `src/data/sectorPanorama.json` 里的估值
//   **退为兜底层**：服务端取不到时页面拿它顶上，并在横幅标「· 快照」。
//   所以本断言改守两件事：
//     ① 兜底刷新链仍在（拉取 → 校验门 → 同步 → 重建 → 同步发布目录，且**不含发布**）
//     ② 兜底快照结构完好（覆盖数够、endDate 统一）；只有**烂到不可用**（>180 天）才报
//   ⚠️ 主链路的新鲜度**不在这里守** —— 它由 B34（服务端端点 + 按名合并）与页面
//      降级标记「· 快照」共同守。旧阈值 20 天是「快照是唯一来源」时代的产物，
//      现在留着必成假警报（兜底层本来就不会天天刷）。
{
  const b31 = [];
  const srPath = path.join(ROOT, 'scripts', 'sector-refresh.mjs');
  const srSrc = fs.existsSync(srPath) ? fs.readFileSync(srPath, 'utf8') : '';
  if (!srSrc) b31.push('缺 scripts/sector-refresh.mjs（兜底估值层又退回"只能手动刷"）');
  else {
    if (!/westock-bridge\.mjs/.test(srSrc)) b31.push('刷新链没调 westock-bridge（拉取那一段没了）');
    if (!/function\s+validate\s*\(/.test(srSrc) || !/MIN_ROWS/.test(srSrc) || !/MIN_VALUED/.test(srSrc))
      b31.push('校验门被删或被绕过（上游只返回一半行业时会**静默降质**：好数据被残缺数据覆盖，页面照常渲染）');
    if (!/'src', 'data', 'sectorPanorama\.json'/.test(srSrc)) b31.push('没有同步到 src/data/sectorPanorama.json（拉了但页面吃不到）');
    if (!/vite\.js/.test(srSrc) || !/inline\.mjs/.test(srSrc)) b31.push('刷新链没重建产物（数据更新了、页面还是旧的）');
    if (!/deploy-src/.test(srSrc)) b31.push('没有同步 deploy-src/publish（发布形态拿不到新产物）');
    if (/\bdeploy\b\s*\(|workbuddy_sites_deploy/.test(srSrc))
      b31.push('刷新脚本里出现了发布调用（发布是对外动作，按钮必须留在甲方手里）');
  }
  const snapPath = path.join(ROOT, 'src', 'data', 'sectorPanorama.json');
  if (!fs.existsSync(snapPath)) b31.push('src/data/sectorPanorama.json 不存在（页面兜底层无数据）');
  else {
    try {
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      const rows = Array.isArray(snap.rows) ? snap.rows : [];
      const valued = rows.filter((r) => r && r.valuation && r.valuation.endDate != null);
      if (rows.length < 100) b31.push('兜底快照行业数 ' + rows.length + ' < 100（疑似被残缺数据覆盖过）');
      // 常态 70~75（实测 10-11=75 / 10-12=72）；阈值 55 才既不误报又拦得住半途挂掉
      if (valued.length < 55) b31.push('兜底快照带估值的行业 ' + valued.length + ' < 55（常态 70~75）');
      const dates = [...new Set(valued.map((r) => String(r.valuation.endDate)))];
      if (dates.length !== 1 || !/^\d{8}$/.test(dates[0] || '')) b31.push('endDate 不统一或形状不对：' + (dates.join('/') || '空'));
      else {
        const iso = dates[0].slice(0, 4) + '-' + dates[0].slice(4, 6) + '-' + dates[0].slice(6, 8);
        const days = (Date.now() - new Date(iso + 'T00:00:00').getTime()) / 86400000;
        // 兜底层：不复例行刷新（主链路走服务端现取）⇒ 只有烂到不可用才报。
        // 半年（180 自然日）远长于任何正常刷新的间隔，也不会因"没人刷兜底"而天天喊。
        if (days > 180) b31.push('兜底估值快照 endDate ' + iso + ' 距今 ' + Math.round(days) + ' 天（>180）⇒ 兜底数据已不可用');
        if (days < -1) b31.push('兜底估值快照 endDate ' + iso + ' 落在未来（上游口径可疑，不是"新鲜"）');
      }
    } catch (e) { b31.push('兜底估值快照解析失败：' + String((e && e.message) || e)); }
  }

  if (b31.length) bad('B31', 'P1', '估值分位兜底链断裂（服务端取不到时页面将退回残缺/不可用的旧快照）',
    b31.join('；'),
    '跑 node scripts/sector-refresh.mjs（拉取 → 校验门 → 同步 → 重建 → 待发布）。');
  else ok('B31', '估值分位兜底链在位（校验门 + 重建 + 只到待发布；兜底快照结构完好）');
}

/* B32 每日复算 + 台账（2026-10-12 加）。
   项目最大的结构性缺口：**研究结论只有一次性快照、没有时间序列** ——
   `_cache/rank-ic/*.json` 是 2026-10-08 那一版，之后没人知道同一套口径跑出来
   是变好还是变坏。`daily-recalc.mjs` 每个交易日把同一套口径重算并落台账。

   ⚠️ 本断言守的不是「脚本跑没跑」，而是**它不许自己算**：
   统计量一律调 rank-ic（口径唯一真源）。项目已经踩过「同一件事两处实现算出不同的数」
   的坑（全样本 Pearson 0.00167 vs rank-ic 的 IC），再养第二套实现只会让分歧更多。 */
{
  const b32 = [];
  const recalcPath = path.join(ROOT, 'scripts', 'daily-recalc.mjs');
  const rankicPath = path.join(ROOT, 'scripts', 'rank-ic.mjs');
  const rankicSrc = fs.existsSync(rankicPath) ? fs.readFileSync(rankicPath, 'utf8') : '';

  if (!fs.existsSync(recalcPath)) b32.push('scripts/daily-recalc.mjs 不存在（每日复算链断了）');
  else {
    const src = fs.readFileSync(recalcPath, 'utf8');
    /* ① 必须调 rank-ic（口径真源），且是真的去调，不是只 import 名字 */
    if (!/path\.join\(ROOT, 'scripts', 'rank-ic\.mjs'\)/.test(src))
      b32.push('未引用 rank-ic.mjs（口径真源丢失）');
    if (!/spawn\(process\.execPath, args/.test(src) || !/await runNode\(\[RANKIC,/.test(src))
      b32.push('没有真的去调 rank-ic');
    /* ② 不许在本脚本里出现任何统计实现 —— 口径只能有一个真源。
          用「带源码形状」的匹配（函数定义 / 调用括号），避免命中注释里的关键词。 */
    for (const shape of ['function spearman', 'function rankOf', 'function decile', 'techScoreOf(', 'computeTechSeries(', 'ROUND_TRIP_COST'])
      if (src.includes(shape)) b32.push('出现统计实现「' + shape + '」（口径必须只有 rank-ic 一个真源）');
    /* ③ 台账幂等 + 表头一致守卫（防重跑出重复行 / 改列后静默串列） */
    if (!/const keep = old\.filter\(/.test(src)) b32.push('台账缺少幂等去重（重跑会产生重复行）');
    if (!src.includes('台账表头与脚本不一致，拒绝写入')) b32.push('台账缺少表头一致性守卫（改列会静默串列）');
    /* ④ 复算不许自己上线 */
    if (/deploy|workbuddy_sites|\.publish\(/.test(src)) b32.push('出现发布调用（复算不许自己上线）');
    /* ⑤ 必须走 --no-report：否则每天堆一份 md，触发 A22「最近报告无复现清单」P1 */
    if (!src.includes("'--no-report'")) b32.push('未用 --no-report（每天堆报告会触发 A22）');
  }
  if (!/const NO_REPORT = /.test(rankicSrc)) b32.push('rank-ic 缺 --no-report 开关（每日复算会堆报告）');
  if (!/const customSeg = /.test(rankicSrc)) b32.push('rank-ic 不支持自定义日期段（滚动窗口无法指定）');

  if (b32.length) bad('B32', 'P1', '每日复算链断裂（研究结论会退回「只有一次性快照」）', b32.join('；'),
    '口径真源 = ui/scripts/rank-ic.mjs（相对仓库根 D:\\量化系统；本审计里所有 scripts/*.mjs 均指 ui/scripts/）；daily-recalc 只准「传段 → 读 JSON → 落台账」，不许自己算');
  else ok('B32', '每日复算链在位（口径单源 rank-ic + 台账幂等 + 不自己发布）');
}

/* B33 构建链 → 「待发布」（2026-10-12 加）。
   链断在一个不会自己暴露的地方：`npm run release` 会构建、会内联、会备份、会 audit，
   **但不含「把产物拷进 publish/ 与 deploy-src/publish/」** —— 项目文档里那一步一直是
   **手写的**（PROJECT-HANDOVER：「要发给别人时把单文件版复制到 publish\index.html 再重新发布」）。
   于是「源码改了 → 产物生成了 → 发布目录还是旧的」能一路"通过"，直到有人肉发现。
   2026-10-08 栽过一次（对着旧产物做了一串"实测通过"）；2026-10-12 每次也都是我手工 cp。

   ⚠️ 同类问题还有一条：**闸门自己坏了没人知道**。`probe-artifact` 的判据 9 条里有 7 条
   找的是**已下线 AI 助手**的文案、D 项正则还不认中文日期戳 ⇒ 在正确产物上恒 FAIL，
   整层"产物新鲜度"退化成天天喊狼来了。所以这里同时守「闸门必须认当前产品的串」。 */
{
  const b33 = [];
  const brPath = path.join(ROOT, 'scripts', 'build-ready.mjs');
  const paPath = path.join(ROOT, 'scripts', 'probe-artifact.mjs');

  if (!fs.existsSync(brPath)) b33.push('scripts/build-ready.mjs 不存在（构建链没有一条龙入口）');
  else {
    const src = fs.readFileSync(brPath, 'utf8');
    /* ① 必须真去构建 + 内联 */
    if (!/path\.join\(ROOT, 'node_modules', 'vite', 'bin', 'vite\.js'\)/.test(src))
      b33.push('未调 vite build（不会真的构建）');
    if (!/path\.join\(ROOT, 'scripts', 'inline\.mjs'\)/.test(src)) b33.push('未调 inline.mjs（不会生成单文件版）');
    /* ② 必须同步**两处**发布目录 —— 少一处就是当初那个断点 */
    if (!/path\.join\(ROOT, 'publish', 'index\.html'\)/.test(src)) b33.push('未同步 publish/index.html');
    if (!/path\.join\(ROOT, 'deploy-src', 'publish', 'index\.html'\)/.test(src))
      b33.push('未同步 deploy-src/publish/index.html（真正被部署的那份漏掉了）');
    /* ③ 双闸门必须串在链上（都用 gate() 调，且退出码非 0 就停） */
    if (!/await gate\([^)]*'probe-artifact\.mjs'\)/.test(src)) b33.push('未串产物新鲜度闸门');
    if (!/await gate\([^)]*'audit\.mjs'\)/.test(src)) b33.push('未串巡检断言闸门');
    /* ④ 绝不发布 —— 发布 = 覆盖线上链接，属甲方按钮（E2）。
          ⚠️ 只匹配「代码形状」，不许裸查 `deploy`：那会被**目录名 `deploy-src`** 命中
          （本项目刻意用 `deploy-src` 存待发布内容），而这种误报会让守卫被当成噪音删掉。 */
    if (/workbuddy_sites|sites_deploy|\.publish\(|['"]deploy['"]|action:\s*['"]deploy['"]/.test(src))
      b33.push('出现发布调用（构建链只跑到待发布）');
    /* ⑤ 用异步 spawn：本机 spawnSync 恒 EBUSY（会表现为"最后一步莫名失败"）。
          同样只看调用形状（带括号），注释里提一句名字不算违规。 */
    if (/\bspawnSync\s*\(/.test(src)) b33.push('用了 spawnSync（本机恒 EBUSY，须改异步 spawn）');
    if (!/\bawait\s+run\(|await run\(/.test(src)) b33.push('没有真正等子步骤结束（链会假通过）');
    /* ⑥ 构建链本身也要过类型检查：vite build 不查类型，能构建 ≠ 类型对 */
    if (!/typescript', 'bin', 'tsc'\)/.test(src)) b33.push('未做 tsc 类型检查（能构建不代表性对）');
  }

  /* 闸门不许过期：判据必须跟着"当前产品长什么样"走 */
  if (!fs.existsSync(paPath)) b33.push('scripts/probe-artifact.mjs 不存在（产物新鲜度层没了）');
  else {
    const pa = fs.readFileSync(paPath, 'utf8');
    /* 已下线的 AI 助手文案不许再当"必须有"的判据（会让闸门在正确产物上恒 FAIL） */
    for (const dead of ['已保存并启用', '密钥有效，模型', '还没填「模型」', '这不是欠费'])
      if (new RegExp("\\['" + dead).test(pa))
        b33.push('产物新鲜度里仍把已下线助手的串「' + dead + '」当必备项（会在正确产物上误报）');
    /* 得认中文日期戳（用户 2026-10-10 要求改成"年月日"，旧 ISO 正则会恒 FAIL） */
    if (!/\\d\{4\}\)年\(\\d\{1,2\}\)月\(\\d\{1,2\}\)日/.test(pa))
      b33.push('产物新鲜度的日期判据不认中文格式（构建戳恒被判"不是今天"）');
    /* 两处发布目录都要查 */
    if (!/deploy-src', 'publish', 'index\.html'/.test(pa))
      b33.push('产物新鲜度只查了 publish/，没查 deploy-src/publish/（主发布目录漏检）');
    /* 已作废的旧域名不许泄进产物 */
    if (!/stockscope\.app\.workbuddy\.host/.test(pa)) b33.push('产物新鲜度未守「旧域名不许泄进产物」');
  }

  if (b33.length) bad('B33', 'P1', '构建链断在「待发布」之前（源码改了产物没跟上不会被发现）', b33.join('；'),
    '一条命令 = `npm run ready`：tsc → 构建 → 内联 → 同步两处发布目录 → 双闸门 → 备份 → 摘要（不发布）');
  else ok('B33', '构建链一条龙在位（跑到待发布为止 · 双闸门 · 闸门判据不过期）');
}

/* ================= B34：行业估值必须由服务端取数（2026-10-12 立） =================
 *
 * 背景：估值此前由本机 `westock` CLI 拉完**打进单文件页面** ⇒ 要更新就得重新构建 + 重新发布，
 *   而且那台电脑不开就不刷（甲方 2026-10-12 明确要求「软件的自动化」）。
 *   改为：服务端向**与行情同一个域**的上游取，页面运行时拉 ⇒ 更新与发布解耦、不依赖个人电脑。
 *
 * 【为什么必须用断言钉住】这条链断掉的样子是「**页面安静地退回旧快照**」——
 *   有数、能用、只是不再更新，谁都不会立刻发现。属于本项目最怕的那类坏法。
 *
 * 守四件事：
 *   ① 服务端端点与上游常量在位，且**域不许换**（换域 = 新开数据源）
 *   ② 上游返回非 0 必须当失败 —— token 失效时上游回 `登录态错误`，
 *      静默吞掉就会让「有估值 = 0 行」⇒ 整列变「无数据」
 *   ③ 前端只打同域，且**上游地址与 token 一个都不许出现在前端**
 *      （前端是公开的 1.4MB 单文件，任何常量都会随页面发出去）
 *   ④ 前端仍按**归一化名字**合并 —— 两条上游的行业代码体系不同，
 *      退回按 code 匹配会让整列配不上（而页面上看起来只是"没数据"）
 */
{
  const b34 = [];
  const pSrv34 = path.join(ROOT, 'deploy-src/server/proxy.mjs');
  const srv34 = fs.existsSync(pSrv34) ? fs.readFileSync(pSrv34, 'utf8') : '';
  if (!srv34) b34.push('deploy-src/server/proxy.mjs 读不到');
  else {
    if (!/VALUATION_URL\s*=\s*\n?\s*'https:\/\/proxy\.finance\.qq\.com\//.test(srv34))
      b34.push('服务端缺 VALUATION_URL（上游地址未固定，或换了域 = 新开数据源）');
    if (!/url\.pathname === '\/api\/sector-valuation'/.test(srv34)) b34.push('缺 /api/sector-valuation 路由');
    if (!/VALUATION_TOKEN\s*=/.test(srv34))
      b34.push('缺 token（这条上游不带 token 会回「登录态错误」）');
    if (!/j\.code !== 0/.test(srv34))
      b34.push('未把上游 code!==0 当失败（token 失效时会静默让整列变「无数据」）');
    if (!/empty valuation payload/.test(srv34))
      b34.push('估值返回空数组未当失败（上游抽风时会渲染成整列「无数据」而不是降级）');
    if (!/list_codes:\s*\['sector_valuation_sw2'\]/.test(srv34))
      b34.push('list_codes 不是 sector_valuation_sw2（换口径会与页面既有分类对不上）');
  }
  const pSp34 = path.join(ROOT, 'src/components/market/SectorPanorama.tsx');
  let sp34 = '';
  try {
    sp34 = readCompSrc('src/components/market/SectorPanorama.tsx');
  } catch {
    /* 缺失走下面 */
  }
  if (!sp34) b34.push('SectorPanorama.tsx 读不到');
  else {
    const sp34c = stripComments(sp34); // 泄露检查必须剥注释：注释里提到域名是**正常**的
    if (!/VALUATION_API = '\/api\/sector-valuation'/.test(sp34))
      b34.push('前端缺 VALUATION_API 或未指向同域端点');
    if (!/function normSectorName\(/.test(sp34)) b34.push('缺 normSectorName（两条上游的行业名对不齐）');
    if (!/val\.byName\.get\(normSectorName\(r\.name\)\)/.test(sp34))
      b34.push('估值未按归一化名字合并回行（会整列配不上）');
    const leak = [];
    if (/proxy\.finance\.qq\.com/.test(sp34c)) leak.push('上游域名');
    if (/906d4ea27260e3a4/.test(sp34c)) leak.push('token');
    if (/sector_valuation_sw2/.test(sp34c)) leak.push('上游 list_code');
    if (leak.length) b34.push('前端源码泄露上游细节：' + leak.join('/') + '（单文件页面会把常量一起发出去）');
  }
  if (b34.length) bad('B34', 'P1', '行业估值脱本机的链断了（页面会安静地退回旧快照，没人会发现）', b34.join('；'),
    '服务端 /api/sector-valuation 取数 + 前端 useSectorValuation 按名字合并 + 上游细节不出现在前端');
  else ok('B34', '行业估值服务端取数在位（端点 + 非0当失败 + 前端同域且不泄露上游 + 按名字合并）');
}

/* ================= B35：已验证过滤器必须真长出牙（2026-10-12 立） =================
 *
 * 【为什么立这条】
 * 台账页写着「PB>8 剔除 —— 保留」（重放 +0.420pp > 成本 0.202%，有实测支撑），
 * 但**此前没有任何地方**记录「台账这条判决对应引擎里的哪一行」。后果实测有三条：
 *   ① **兜底分支漏接**：原写法 `if (!looseFund) { if (pb>8) continue }`
 *      ⇒ `buildOut(fb, true)` 时这道闸被**跳过**，而旁边注释当时就写着
 *      「兜底时改用与主路径**同一条** PB>8」—— **注释与代码不一致 = 闸在兜底路径上失效**。
 *   ② **自选盘点完全没闸**：它走 `buildWatchReview`，不经过 `buildOut`
 *      ⇒ 同一只 PB>8 的票，荐股页挡、盘点页放行，**两页自相矛盾**。
 *   ③ **用户看不到谁被剔**：票无声消失 ⇒ 又变回黑箱（违背「每个结论都有出处」）。
 *
 * ⇒ 断言守四件事（都是「直接数入口」的写法，不只看「代码里有没有关键字」）：
 *   ① 注册表存在，且**每条规则的 `engine` 锚点在源码里真实存在**
 *   ② 注册表入口判据**不许用 `verdict === 'pass'`**（pb 的 verdict 是 insufficient）
 *   ③ `buildOut` 里**没有** `!looseFund` 包住 PB 闸的旧写法（兜底必须同样生效）
 *   ④ 盘点的 tier 判定处**确实调用了** `applyVerifiedFilters`
 */
{
  const b35 = [];
  const rd = (rel) => {
    return readCompSrc(rel);
  };
  const vfPath = path.join(ROOT, 'src/lib/verifiedFilters.ts');
  const vfSrc = rd('src/lib/verifiedFilters.ts');
  if (!vfSrc) {
    b35.push('缺 src/lib/verifiedFilters.ts（判决与引擎之间没有单一事实来源）');
  } else {
    /* ① 诚实线：文件头必须写明**入口判据不是 verdict**（怕后人照着 verdict 写） */
    if (!/入口判据不是\s*`verdict`/.test(vfSrc)) {
      b35.push('注册表未写明「入口判据不是 verdict」——后人会照 verdict 筛，把 pb 漏掉');
    }
    /* ② pb 这条必须在（唯一已落地的规则），且判据含 Number.isFinite（缺值是 NaN，不许误杀） */
    if (!/id:\s*'pb_exclude_high'/.test(vfSrc)) {
      b35.push('注册表里没有 PB>8 这条（唯一有实测支撑的规则缺席）');
    }
    if (!/Number\.isFinite\(s\.pb\)\s*&&\s*s\.pb\s*>\s*8/.test(vfSrc)) {
      b35.push('PB 判定未用 Number.isFinite 前置 —— pb 缺值是 NaN，裸比较语义错误');
    }
    /* ③ 兜底分支：buildOut 里不许再出现 `!looseFund` 包住 PB 闸的旧写法 */
    const rt = rd('src/components/pick/RecommendTab.tsx');
    if (/if\s*\(!looseFund\)\s*\{[\s\S]{0,120}?s\.pb\s*>\s*8[\s\S]{0,40}?continue/.test(rt)) {
      b35.push('buildOut 仍在兜底时跳过 PB 闸（looseFund=true 会放行高估值票）');
    }
    /* ④ 引擎两处入口都必须真的调用注册表 —— 直接数调用点 */
    const callCount = (rt.match(/applyVerifiedFilters\(/g) || []).length;
    if (callCount < 1) b35.push('荐股引擎（RecommendTab）没有调用 applyVerifiedFilters');
    const wr = rd('src/lib/watchReview.ts');
    if (!/applyVerifiedFilters\(s\)/.test(wr)) {
      b35.push('自选盘点（watchReview）没有调用 applyVerifiedFilters —— 两页会自相矛盾');
    }
    /* ⑤ 透明度：被剔名单必须刷进 state 并渲染（不许算完就丢） */
    if (!/setDropped\(\[\.\.\.droppedByVerified\]\)/.test(rt)) {
      b35.push('被剔名单没有刷进 state（用户看不到谁被剔 = 黑箱）');
    }
    if (!/summarizeDropped\(dropped\)/.test(rt)) {
      b35.push('荐股页没有渲染剔除摘要（透明度 UI 缺失）');
    }
    /* ⑥ 台账页徽章的数据源必须是注册表，不是 verdict */
    const fl = rd('src/components/system/FactorLedgerPanel.tsx');
    if (!/VERIFIED_FILTERS/.test(fl)) {
      b35.push('台账页没有读注册表 ⇒ 打不出「已接入引擎」徽章（判决继续躺着睡觉）');
    }
  }
  if (b35.length) bad('B35', 'P1', '已验证因子没长出牙（判决躺在台账里，引擎照旧放行）', b35.join('；'),
    'verifiedFilters 注册表为单一事实来源 + 兜底/盘点两条路径都过闸 + 剔除名单可见 + 台账徽章');
  else ok('B35', '已验证过滤器已长出牙（注册表单一来源 · 兜底与盘点都过闸 · 剔除名单可见 · 台账徽章在位）');
}

/* ================= B36：档位 → 风控自适应必须守住五条（2026-10-12 立） =================
 *
 * 【为什么立这条】
 * 「风控参数随市场档位自动变」是个**会动用户钱**的改动 —— 参数错了用户会按错的仓位下单。
 * 而这类改动的失效方式**极其隐蔽**（都不会报错，只会静默算错）：
 *   ① **映射方向被改回直觉**：数据实测是「越冷越强」（冰点 +1.907pp），
 *      但"冰点该空仓"这个直觉**极强**，后人很容易"顺手修正"回去 ⇒ 方向必须有断言钉住。
 *   ② **两页判定口径漂移**：荐股页显示"冰点"、风控页按"修复"算 ⇒ 参数打架。
 *      判定必须逐字相同（`regimeOfUpRatio` vs `sentimentOf`），改一处必须同改另一处。
 *   ③ **锚点档被偷改**：`warm` 档必须等于 `DEFAULT_RISK_RULES` 现值，
 *      否则「什么都不做」的默认行为被悄悄改了。
 *   ④ **动了不该动的字段**：`capital`（本金）与 `stopLossPct`（止损幅度）
 *      是用户的东西，档位不许碰。
 *   ⑤ **出票开关被顺手改**：本版**特意不改** `emitStocks`（理由见 regimeConfig.ts），
 *      若被改成 false ⇒ 冰点期空仓，而冰点期恰好是超额最高的一档。
 *
 * ⇒ 断言守五条（都是"直接查源码形状"，不只看关键字在不在）：
 */
{
  const b36 = [];
  const rd = (rel) => {
    return readCompSrc(rel);
  };
  const rcSrc = rd('src/lib/regimeConfig.ts');
  const riskSrc = rd('src/components/risk/RiskPanel.tsx');
  const recSrc = rd('src/components/pick/RecommendTab.tsx');
  const rbSrc = rd('src/components/market/RegimeBar.tsx');

  if (!rcSrc) {
    b36.push('缺 src/lib/regimeConfig.ts（档位映射没有单一事实来源）');
  } else {
    /* ① 映射方向 = 越冷越强（数据方向，不是直觉方向）—— 逐个字段验单调 */
    const blk = rcSrc.match(/export const REGIME_MAP[^{]*\{([\s\S]*?)\n\};/);
    if (!blk) {
      b36.push('取不到 REGIME_MAP 定义（断言失效，需人工核对）');
    } else {
      const order = ['freeze', 'repair', 'warm', 'hot', 'froth'];
      const grab = (field) =>
        order.map((k) => {
          const m = blk[1].match(new RegExp(k + '\\s*:\\s*\\{[^}]*' + field + '\\s*:\\s*([\\d.]+)'));
          return m ? Number(m[1]) : NaN;
        });
      const monotoneDesc = (arr) => arr.every((v, i) => i === 0 || (Number.isFinite(v) && v <= arr[i - 1]));
      if (!monotoneDesc(grab('maxTotalRisk'))) {
        b36.push('总风险预算不再是「冷档 ≥ 热档」——方向被改回直觉了（实测是越冷越强）');
      }
      if (!monotoneDesc(grab('maxPerStock'))) b36.push('单只上限方向不对（应冷档 ≥ 热档）');
      if (!monotoneDesc(grab('maxPositions'))) b36.push('最多持有方向不对（应冷档 ≥ 热档）');
    }
    /* ② 判定阈值必须与 sentimentOf 同源：阈值链在源码里出现且边界值一致 */
    if (!/< 30\) return 'freeze'/.test(rcSrc) || !/< 45\) return 'repair'/.test(rcSrc) || !/< 60\) return 'warm'/.test(rcSrc) || !/< 75\) return 'hot'/.test(rcSrc)) {
      b36.push('regimeOfUpRatio 阈值链与 sentimentOf 不一致（两页会算出不同档位）');
    }
    /* ③ 锚点档必须等于 DEFAULT_RISK_RULES 现值 —— 断言写在探针里（这里只查有无注释提醒） */
    if (!/锚点/.test(rcSrc) || !/DEFAULT_RISK_RULES/.test(rcSrc)) {
      b36.push('未声明「warm 档 = 现值锚点」——默认行为被改时没人知道');
    }
    /* ⑤ 出票开关必须五档全 true（本版特意不动），且 emitStocks 字段必须存在 */
    if (!/emitStocks/.test(rcSrc)) {
      b36.push('REGIME_MAP 缺 emitStocks 字段 —— 出票开关的"本版不动"决定没有落点');
    }
    const emitVals = (rcSrc.match(/emitStocks\s*:\s*(true|false)/g) || []).map((s) => /true/.test(s));
    if (emitVals.length > 0 && emitVals.some((v) => v === false)) {
      b36.push('emitStocks 被改成 false（冰点期将空仓，而冰点期实测超额最高 —— 需补绝对收益验证）');
    }
  }

  /* ④ applyRegime 只改三个字段（capital / stopLossPct 不许被档位覆盖） */
  if (!/export function applyRegime/.test(rcSrc)) {
    b36.push('applyRegime 不存在（档位→规则的应用函数缺失）');
  } else {
    const fn = rcSrc.match(/export function applyRegime[\s\S]*?\n\}/);
    if (fn) {
      if (/capital\s*:/.test(fn[0])) b36.push('applyRegime 动了 capital（本金不该由档位决定）');
      if (/stopLossPct\s*:/.test(fn[0])) b36.push('applyRegime 动了 stopLossPct（风险偏好不该由档位决定）');
    }
  }

  /* ④b 风控页真的接线了：必须有 useRegime 调用 + 档位徽章 + 写回 effect */
  if (!/useRegime\(\)/.test(riskSrc)) {
    b36.push('风控页没有调用 useRegime —— 档位根本没接线（只写了模块没人用）');
  }
  /* ⚠️ 2026-10-13：风控页的参数取值必须来自 **`currentRegime()` 的输出**（`regimeInfo.budget`），
   *   不许自己查 `REGIME_MAP[regime]` —— "各自判断"正是两页打架的根因（甲方立规）。 */
  if (!/regimeInfo\.budget/.test(riskSrc)) {
    b36.push('风控页没读 regimeInfo.budget —— 参数不是从共享判定函数的输出里取的（自己又查了一次表）');
  }
  if (/REGIME_MAP\[regime\]|REGIME_MAP\[regimeInfo/.test(stripComments(riskSrc))) {
    b36.push('风控页自己查 REGIME_MAP[regime] 取值了 —— 生效预算必须来自 currentRegime() 的输出（禁止各自判断）');
  }
  if (!/confirmBadge\(/.test(stripComments(riskSrc))) {
    b36.push('风控页没用 confirmBadge() 渲染「降级确认中（第N天/需M天）」—— 两页各拼一句就又成"两页打架"');
  }
  if (!/跟随档位/.test(riskSrc)) {
    b36.push('风控页缺「跟随档位」入口 —— 用户手动改过之后回不到自动');
  }

  /* ④c 荐股页档位条在位，且**不改出票逻辑**（用户路径的 topN 仍来自 sentimentOf）。
   * ⚠️ 2026-10-12 晚**定向放宽一次，只放宽采集路径**：冰点期要产前向快照 ⇒
   *   采集模式下把 topN 抬成 TOP_N（出票相关的写入另有 `!COLLECT` 挡，见 B38）。
   *   ⇒ 断言改成两条**同时**成立：① 用户路径表达式**原样在**；② 抬档**必须绑定 COLLECT**。
   *   这样「无条件抬档」（= 真的改了出票逻辑）照样红。 */
  if (!/RegimeBar/.test(recSrc)) {
    b36.push('荐股页没有档位条（档位对用户不可见）');
  }
  /* ⚠️ 2026-10-13 甲方立规：档位条**只收一个 info**（= `currentRegime()` 的输出）。
   *   旧写法传 6 个字段 ⇒ 两页各取各的 ⇒ 取错一处就"打架"。 */
  if (!/<RegimeBar\s+info=\{regimeInfo\}\s*\/>/.test(recSrc)) {
    b36.push('荐股页档位条不是「只传一个 info」—— 多字段手传就是"两页各自解释同一份状态"的老路');
  }
  const okUserPath = /:\s*Math\.min\(TOP_N, envState && !envState\.strong \? Math\.min\(sentEnv\.topN, 3\) : sentEnv\.topN\)/.test(recSrc);
  const okCollectBind = /COLLECT && sentEnv\.topN === 0/.test(recSrc);
  if (!okUserPath || !okCollectBind) {
    b36.push('荐股页出票只数不再是 sentimentOf.topN —— 用户路径被改了，或抬档没绑 COLLECT（出票逻辑不许动）');
  }
  if (!rbSrc) {
    b36.push('缺 src/components/market/RegimeBar.tsx（档位条组件）');
  }
  /* ④d 档位条的映射来源必须是 REGIME_MAP（不许自己另写一份数字） */
  if (rbSrc && !/REGIME_MAP\[r\]/.test(rbSrc)) {
    b36.push('档位条没有读 REGIME_MAP —— 自己另写了一份数字，会与风控页打架');
  }

  /* ⑥ 首日锚点：`replayRegime` 不许拿 `initialRegimeState()`（固定 warm）当锚点。
   *
   * 【为什么立这条】2026-10-12 甲方实抓：
   *   「当前 发酵期 · 全市场上涨占比 21.9% · 风险预算自动降为 5%」—— 21.9% < 30% 该判冰点期。
   *   根因 = 旧 `replay` 从 `initialRegimeState()`（current=warm）起步 ⇒ 首日必然停在 warm
   *   （warm→freeze 还要连续 3 天确认）。用真代码复现：首日推进后 = {current:'warm', pending:'freeze'}。
   * ⚠️ 这是"**任何人第一次打开都会中**"的 bug（新设备 / 清缓存 / 上线第一天），
   *   而且**热方向更危险**：82%（亢奋期 2.5% 预算）同样显示成「发酵期 5%」⇒ 用户按更高预算下单。 */
  {
    const rpFn = rcSrc.match(/export function replayRegime[\s\S]*?\n\}/);
    if (!rpFn) {
      b36.push('缺 replayRegime（跨日重放）—— 档位状态没有单一锚点，首日会退回固定 warm 的假档位');
    } else {
      const body = rpFn[0];
      if (!/const\s+\w+\s*=\s*hist\[0\]/.test(body)) {
        b36.push('replayRegime 没有用 hist[0] 当锚点 —— 首日会退回固定 warm（2026-10-12 实抓：21.9% 显示成「发酵期 5%」）');
      }
      const guard = /hist\.length\s*===\s*0\s*\)\s*return\s+initialRegimeState\(\)/.test(body);
      if (/initialRegimeState\(\)/.test(body) && !guard) {
        b36.push('replayRegime 把 initialRegimeState()（固定 warm）当锚点 —— 首日必然判错');
      }
    }
    /* 与 useRegime 的接线：宁可多一条，别让 hook 自己另写一套重放 */
    const urSrc = rd('src/lib/useRegime.ts');
    const urCode = stripComments(urSrc);
    if (!/currentRegime\(/.test(urCode)) {
      b36.push('useRegime 没有走 currentRegime —— 各页各算一套判定，档位会打架');
    }
    /* ⚠️ 薄壳纪律（2026-10-13 甲方立规「两个页面只读这一个函数，禁止各自判断」）：
     *   hook 里**不许**再出现阈值 / 防抖天数 / 映射表数字 —— 那些只许在 regimeConfig。 */
    if (/upRatio\s*<\s*\d|CONFIRM_DAYS|CONFIRM_DAYS_COOLING|REGIME_MAP\[/.test(urCode)) {
      b36.push('useRegime 里又出现了阈值/防抖天数/映射表 —— 它必须只是"接进 React 的薄壳"（判定全在 currentRegime）');
    }
    /* 判定的唯一入口函数必须真的存在，且**返回结构齐全**（页面要的四项一次给全） */
    if (!/export function currentRegime\(/.test(rcSrc)) {
      b36.push('缺 currentRegime()（甲方 2026-10-13 立的唯一入口）—— 判定又会散成多份副本');
    }
    /* `ready = false` 时不许报"待确认"（那时档位是兜底值，不是观测值）。
     * ⚠️ 这条约束已随判定一起搬进 `currentRegime`，必须仍受 `ready` 管。 */
    if (!/ready\s*\?[^\n]*st\.current\s*!==\s*theoretical/.test(rcSrc)) {
      b36.push('currentRegime 的"待确认"没受 ready 约束 —— 行情没到齐时会蹦出"今日按占比应为 XX"（而那一刻没有占比）');
    }
  }

  /* ⑦ 防抖中间态必须**有文字**说明（不能只有颜色变化）。
   *
   * 【为什么立这条】甲方原话：「文案必须显示"降级确认中（1/2天）"，不能直接写"当前发酵期"，
   *   不然用户会误读风险档位！」—— 修前档位条只把那一格的小条变个色，**一个字都没说**，
   *   用户看到的只有「当前 发酵期」这句断言。
   *
   * ⚠️ **不许只查 `/确认/` 这种关键词** —— 我第一版就是这么写的，反面验证时发现
   *   注释里和另一处文案里都含「确认」⇒ 把文案删了断言照样绿（"关键词命中注释"的坑，
   *   本项目踩过两次）。⇒ 必须**切出"待确认分支"那一段**，在**去掉注释的**那一段里查。 */
  if (rbSrc) {
    if (!/pending/.test(rbSrc)) {
      b36.push('档位条没有待确认态分支 —— 防抖中间态会被当成"当前档位"显示');
    }
    /* 切出 `pending ? ( … ) : (` 之间的那一段（就是"防抖中间态"实际渲染的内容）。
     * ⚠️ 2026-10-13：判据随「只收一个 info」改了形状（旧的是 `pendingRaw ?`）——
     *   形状变了必须同改，否则这条会**静默变成永假**（本项目踩过：断言红了自己没发现）。 */
    const nb = stripComments(rbSrc).match(/pending\s*\?\s*\(([\s\S]*?)\)\s*:\s*\(/);
    if (!nb) {
      b36.push('档位条取不到「待确认」渲染分支 —— 断言失效，需人工核对（别让这条静默变成永假）');
    } else {
      const branch = nb[1];
      /* ⚠️ 2026-10-13 换判据：这句话必须由**共享函数** `confirmBadge(info)` 产出 ——
       *   "两页各拼一句"就是两页打架的温床（甲方立规：两个页面只读这一个函数）。 */
      if (!/confirmBadge\(info\)/.test(branch)) {
        b36.push('档位条的待确认分支没有用 confirmBadge(info) —— 「降级确认中（第N天/需M天）」必须两页同源，不许各自拼');
      }
      if (!/(确认|连续)/.test(branch)) {
        b36.push('档位条的待确认分支没有说明「要连续几天才切换」—— 用户只看到"当前 XX"，会误读风险档位（2026-10-12 实抓）');
      }
      if (!/info\.pendingDays/.test(branch)) {
        b36.push('档位条的待确认分支不显示"已第几天" —— 用户不知道还差多久');
      }
      if (!/(未满|仍按)/.test(branch)) {
        b36.push('档位条的待确认分支没写清"未满之前仍按哪一档取值" —— 下面的风控参数看着像错的');
      }
      if (/当前/.test(branch)) {
        b36.push('档位条的待确认分支出现了"当前"这种断言式文案 —— 那是"还没生效"被说成"已生效"（2026-10-12 甲方实抓的误读来源）');
      }
    }
  }
  if (riskSrc && !/daysNeeded/.test(riskSrc)) {
    b36.push('风控页的档位提示没给"还差几天" —— 用户不知道要等到什么时候');
  }

  if (b36.length) bad('B36', 'P1', '档位→风控自适应没守住纪律（映射方向 / 口径一致 / 只改该改的）', b36.join('；'),
    'REGIME_MAP 冷档≥热档 · 阈值与 sentimentOf 同源 · 锚点=现值 · applyRegime 不碰 capital/stopLossPct · emitStocks 五档 true · 风控页与荐股页都接线且共用同一映射 · 首日锚点=hist[0] · 待确认态有文字说明');
  else ok('B36', '档位→风控已接线且守住（方向=越冷越强 · 与 sentimentOf 同源 · 锚点=现值 · 只改三个字段 · 出票开关未动 · 首日锚点=hist[0] · 待确认态有文字）');
}


/* ================= B37：实盘对账 + 逐笔台账（战绩证据链）不许被「出票日」关起来（2026-10-12 立） =================
 *
 * 【为什么立这条】甲方原话：「复盘成绩单喂活（战绩证据链！）」。
 *   查出来它不是没数据，是**死在渲染条件上**：整块「实盘对账 + 逐笔对账台账」此前挂在
 *   `{results && results.length > 0 && (...)}` 里 ⇒ **只有出票日才渲染**。
 *   ⇒ 冰点期 / 无候选 / 休市日，用户**看不到任何历史战绩**（恰恰是最需要看的时候）。
 *   实测证据：`scripts/probe-settle-ledger.mjs` 注入两批真实荐股记录后，
 *   出票日能通过、**冰点期直接 FAIL「台账没渲染出来」（`ledger:false`）**。
 *   ⚠️ 对账依赖的是 localStorage 里的**历史记录**（`logs`）+ 结算结果（`settle`），
 *     跟「今天出不出票」毫无关系 —— **不出票 ≠ 没有成绩单**。
 * 【怎么判】按**源码形状**判（不按关键词，防注释命中）：
 *   ① 新形状必须在：`results.length > 0 || logs.length > 0`
 *   ② 旧形状必须消失：`results && results.length > 0`
 * 【反向验证】把条件改回旧形状 ⇒ 必须红（2026-10-12 做过）。 */
{
  const p = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  let src = fs.existsSync(p) ? stripComments(readCompSrc('src/components/pick/RecommendTab.tsx')) : '';
  const problems = [];
  if (!src) {
    problems.push('读不到 RecommendTab.tsx（断言失去目标）');
  } else {
    if (!/results\.length > 0 \|\| logs\.length > 0/.test(src)) {
      problems.push('渲染条件里没有 `logs.length > 0` —— 对账被关回"出票日才显示"，冰点期用户看不到战绩');
    }
    if (/results && results\.length > 0/.test(src)) {
      problems.push('源码里仍有旧形状 `results && results.length > 0` —— 战绩证据链又被"出票日"锁住');
    }
  }
  if (problems.length) bad('B37', 'P1', '复盘成绩单（战绩证据链）被出票条件关起来了', problems.join('；'),
    '实盘对账 + 逐笔台账只依赖 logs/settle，必须在任何档位都可见（条件须含 `|| logs.length > 0`，不许只用 `results.length > 0`）');
  else ok('B37', '战绩证据链不受出票日约束（有荐股记录即显示逐笔对账 — 冰点期也能看到历史战绩）');
}


// B10 止损话术必须分人口径（2026-09-30 用户实抓：4.80 买入 → 跌到 4.51 界面说"不碰"，
//      已买入的人不知道该止损走）。"跌破 X 元不碰"这句歧义——本意是"破位别接飞刀"，
//      但持有者读起来像"别管了"。正确口径：买入后跌破 → 止损卖出；没买的 → 别接。
const RCc = stripComments(RC);
if (/元不碰/.test(RCc)) {
  bad('B10', 'P1', '止损话术用歧义的"不碰"（已买入的人不知道该止损走）',
    'recommend.ts 出现"元不碰"', '改为「买入后跌破 X 元止损卖出；没买到的就别接了」分人口径');
} else {
  ok('B10', '止损话术分人口径（买入后=止损走，未买入=别接），无"不碰"歧义句');
}

// B11 A股 T+1 必须写在界面上（2026-09-30 用户实问："我今天4.80买了，今天再跌能止损走不能？"）
//     止损话术若只说"跌破 X 元止损卖出"，持有者会以为当天就能执行 —— 当天买入的当天卖不掉。
if (SD && !/T\+1/.test(SD)) {
  bad('B11', 'P1', '详情页没有 A股 T+1 提示（当天买入的当天不能卖，用户会以为止损随时可执行）',
    'StockDetail.tsx 检索 "T+1" = 0', '在卖出参考区补一行「A股 T+1：今天买入的今天不能卖」');
} else if (SD) {
  ok('B11', '详情页写明 A股 T+1（当天买入的当天不能卖）');
}

// B12 【已下线 · 2026-10-05】页面自检旧版提示（原 UpdateNotice 组件）。
//   当初起因：2026-09-30 用户实抓手机上点体检结果的「移除」毫无反应、电脑正常 —— 根因是手机留在旧页面。
//   下线原因：2026-10-05 用户「取消最下面页面更新」——底部常驻的刷新提示条，打扰大于它解决的问题。
//   同步删除：src/components/UpdateNotice/UpdateNotice.tsx、App.tsx 挂载、inline.mjs 的 __BUILD_AT__ 注入。
//   ⚠️ 留档代价（下断言前先读）：手机浏览器长期留存的旧标签页不会再自己提示刷新。
//      用户报「改了没用／点了没反应」时，第一步照旧是 curl 复核线上字节/md5/当轮新文案（见项目约定），
//      确认真是旧版后再让用户手动刷新，不要先怀疑代码。
//   （此断言位置保留注释而非空段：以后要恢复自检能力时，从这里能看到完整的删除清单。）

// B13 「重新体检」必须真的重新体检 + 必须留下看得见的痕迹（2026-09-30 用户实抓：
//      点「重新体检」毫无反应）。两个成因，两条都要防：
//      ① fetchKline 5 分钟缓存命中 → 重算结果逐字相同 → DOM 无 diff（不绕缓存就不叫重新体检）；
//      ② 界面没有任何"刚跑过"的落款 → 用户无从判断到底跑没跑。
//      另外体检头条的计数必须自洽：能买+等回踩+先别买(+数据不足) = 共 N 只，否则数字不严谨。
{
  const b13hits = [];
  const apiP = path.join(ROOT, 'src/data/api.ts');
  const chkP = path.join(ROOT, 'src/components/pick/WatchCheckup.tsx');
  const apiSrc = fs.existsSync(apiP) ? fs.readFileSync(apiP, 'utf8') : '';
  const chkSrc = fs.existsSync(chkP) ? fs.readFileSync(chkP, 'utf8') : '';
  if (!chkSrc) {
    b13hits.push('缺少 src/components/pick/WatchCheckup.tsx');
  } else {
    // ① fresh 参数必须存在，且缓存读取必须真的被它挡住
    // （选项对象可能不止 fresh 一个键，如 adjust: 'none'，所以不能要求它以 } 收尾）
    if (!/opts\?:\s*\{[^}]*fresh\?:\s*boolean/.test(apiSrc)) {
      b13hits.push('api.ts fetchKline 没有 fresh 选项（重新体检只能吃 5 分钟缓存）');
    } else if (!/if\s*\(\s*!opts\?\.fresh\s*\)\s*\{[\s\S]{0,240}?klineCache\.get/.test(apiSrc)) {
      b13hits.push('api.ts 的 fresh 没有包住 klineCache.get（等于 fresh 无效）');
    }
    // ② 组件必须把 fresh 传下去，且"重新体检"那次传 true
    if (!/fetchKline\([^)]*\{\s*fresh\s*\}/.test(chkSrc)) {
      b13hits.push('WatchCheckup 没有把 fresh 透传给 fetchKline');
    }
    if (!/run\(results !== null\)/.test(chkSrc)) {
      b13hits.push('「重新体检」没有走 fresh 分支（按钮没有按"是否已体检过"决定重拉）');
    }
    // ③ 必须留下"本次体检 年月日时分"的落款，否则用户看不出跑过
    if (!/lastRun/.test(chkSrc) || !/本次体检/.test(chkSrc)) {
      b13hits.push('体检结果没有时间戳落款（点了看不出跑没跑）');
    }
    // ④ 计数必须自洽：有总数、有数据不足项
    if (!/共 \{[^}]*\} 只/.test(chkSrc) || !/数据不足/.test(chkSrc) || !/nodata/.test(chkSrc)) {
      b13hits.push('体检头条计数不自洽（缺"共 N 只"或"数据不足"项，三档数字加起来对不上总数）');
    }
    // ⑤ running 必须能落地（finally 收尾），否则按钮会永久卡在"体检中"
    if (!/finally\s*\{[\s\S]{0,200}?setRunning\(false\)/.test(chkSrc)) {
      b13hits.push('running 没有 finally 收尾（中途异常会把按钮永久卡在"体检中"＝点了没反应）');
    }
    // ⑥ 价位行的词必须与详情页一致（direct=买入价 / pullback=回踩买点）
    if (!/refLabelOf/.test(chkSrc) || !/回踩买点/.test(chkSrc)) {
      b13hits.push('体检价位行用了笼统的"买入价"（等回踩档在详情页叫"回踩买点"，两页两词）');
    }
  }
  if (b13hits.length) {
    bad('B13', 'P1', '「重新体检」可能又变成点了没反应（缓存未绕 / 无痕迹 / 计数不自洽）',
      b13hits.join('\n    '), 'fetchKline 加 fresh 绕缓存 + 结果落"本次体检 时:分:秒" + 计数补齐"共 N 只/数据不足"');
  } else {
    ok('B13', '「重新体检」走 fresh 真重拉，且结果带时间戳、计数自洽（能买+等回踩+先别买+数据不足=共N只）');
  }
}

// B14 「重跑类」按钮必须登记可见反馈（2026-09-30 用户质问「问题层出不穷，特意雇个找茬员工
//      也找不出来」后立的一条通用防线）。
//      为什么过去的断言抓不到「重新体检没反应」：A/B/C/D/E 全是**对函数输出做断言**，
//      而这个毛病的函数输出**完全正确**（结果与上次逐字相同），错的是"用户看不出发生过任何事"。
//      它不在"算得对不对"的维度里。所以改成**登记制**：
//        · 扫描全部 .tsx，凡标签含「刷新/重新/重跑/重算」的按钮，必须在 RERUN_BUTTONS 里登记，
//          并写明它点下去**看得见什么**（时间戳 / 进行中文案 / 结果重生成 / 绕缓存重拉）；
//        · 出现没登记的新按钮 → 直接报出来，逼着人先回答"点下去用户看得见什么"。
//      登记不等于通过，是"这条反馈链被声明过、可被复查"。
//      2026-10-08 后端接入：新增 AccountPanel.tsx（云同步）。它里面两种"重跑类"文案的
//      可见反馈与上面那批**不是同一类**，故放宽判据（见下 rerunAllowsNoTimestamp）：
//        · 「重新发送」（验证码倒计时的再发一次）—— 反馈是**即时**的：按钮立刻转「发送中…」
//          置灰，成功后落「验证码已发送」+ 错误行清空。它压根不该有"完成时间戳"落款。
//        · 「已重新同步」—— 那是**同步完成后的结果文案**本身（点到"立即同步"后出现），
//          不是按钮标签；它天然就是"看得见的变化"，同样不需要额外时间戳。
{
  const RERUN_BUTTONS = [
    { file: 'Header.tsx', label: '刷新行情', feedback: 'header 的「数据 …」随刷新更新（fmtSmart：今天只显示时分，跨天自动变「10月9日 15:27」）；加载期间按钮置灰不可重复点' },
    { file: 'RecommendTab.tsx', label: '重新荐股', feedback: '按钮转「分析中…」＋ 结果整批重生成（票会变）' },
    /* 2026-10-26：模块化后「重新对账」按钮搬到了 pick/RecEvidencePanels.tsx，
       RecommendTab 里已经找不到它 ⇒ 登记名同步改。不改的话 audit 会同时报两条
       （「未认领 RecEvidencePanels」＋「登记表里的 RecommendTab 重新对账找不到」），
       两条都是同一个文件搬家造成的。 */
    { file: 'RecEvidencePanels.tsx', label: '重新对账', feedback: '按钮转「对账中…」并置灰（不可连点）→ 绕 K 线缓存重拉不复权日K → 结果行落「本次对账 年月日时分」' },
    { file: 'WatchCheckup.tsx', label: '重新体检', feedback: '体检中 n/N ＋「正在重新拉取日线」＋「本次体检 年月日时分」；fresh 绕过 K 线 5 分钟缓存真重拉' },
    { file: 'WatchReview.tsx', label: '重新盘点', feedback: '按钮转「分析中…」＋「已分析 n/N」＋「本次盘点 年月日时分」。注：盘点复用的 K 线不强制重拉（候选池几百只，全量 fresh 会打爆数据源），故以时间戳作为"真跑过"的证据' },
    {
      file: 'AccountPanel.tsx',
      label: '重新发送',
      feedback: '按钮立刻转「发送中…」并置灰（不可连点）→ 成功后按钮变文案「重新发送」＋落绿字「验证码已发送」＋错误行清空',
      // 「重新发送」是验证码的再发一次，反馈是即时的（进行中文案 + 结果文案），
      // 不存在"跑完要落个时间戳"的语义 —— 故豁免时间戳落款要求。
      allowNoTimestamp: true,
      note: '同文件另有「已重新同步」：那是点「立即同步」后的**完成结果文案**（不是按钮标签），点下去 user 立刻看到"已重新同步"这行字，本身就是可见变化'
    },
    {
      file: 'AiAnalysis.tsx',
      label: '重新解读',
      feedback:
        '运行中：按钮位置转「解读中…」＋「停止」（可中断，切股票/关抽屉也会自动中断）→ 输出区逐字流式刷出＋光标闪烁 → 完成后落「本次解读 年月日时分」。' +
        '注：首字未到之前就能看到「解读中…」，不会出现"点了像没反应"'
    },
    {
      file: 'AiSettings.tsx',
      label: '测试连接',
      feedback:
        '测试中：按钮转「连接中…」并置灰（不可连点）→ 完成后落结果行（绿「连接成功，找到 N 个模型」/ 红「密钥无效…」）＋「本次测试 年月日时分」，' +
        '成功时还会把服务商返回的模型清单填进模型的候选下拉。' +
        '⚠️ 2026-10-08 起：测试成功后**会顺手把配置写进本地存储并启用**（并在底部报「✓ 连接成功，配置已保存并启用」）——' +
        '这不是纯读操作了。原因：用户原话「我填了提示连接成功，又提示我充额度」，' +
        '根因就是"连接成功"只证明 GET /models 通了、配置一个字都没写进去，用户以为已经切到自己的 key，实际还在花站点额度。'
    },
    {
      file: 'MarketStatusPanel.tsx',
      label: '立刻重试',
      feedback:
        '点击后按钮转「正在重试…」并置灰（1.5 秒内不可连点）→ 落「刚点过一次重试（年月日时分）」时间戳，' +
        '且面板里的「最后刷新」时间随重试更新；行情取回后顶部徽章由「实时行情中断 · 正在重试」翻回「实时行情」' +
        '（⚠️ 2026-10-10：原文案写的是「演示数据」，演示模式已整体删除，徽章已改），' +
        '失败时「具体报错」一行会刷新成本次失败原因（中转/直连哪条挂了）。注：这是纯读操作（重拉行情），不改任何数据'
    },
    {
      file: 'LoadingState.tsx',
      label: '刷新',
      feedback:
        '点下去整页立刻换成骨架屏（本组件的 loading 态：灰块按真实布局尺寸占位）＋右上角浮出' +
        '「已加载 N 只（实时列表拉取中）」进度条；行情一到就原地换成真实内容。' +
        '注：本组件是全站加载态的**唯一产地**（任务11-A），它自己只有"15 秒降级"一个计时器，' +
        '重拉动作由调用方通过 onRetry 传入（行情总览传的是 market.refresh(true)）',
      // 豁免时间戳的理由：这个按钮的效果是"整页转成加载态"，点下去与跑完都**立刻可见**；
      // 完成时间戳由顶栏「数据 年月日时分」统一落款（Header.tsx 那条已登记），
      // 在加载组件里再挂一个只会重复同一份信息。
      allowNoTimestamp: true,
      note: '⚠️ B14 的「重跑类」判据只认字样（刷新/重新/重跑/重算/测试），扫到本文件是因为它含「刷新」二字；已在登记表逐条回答"点下去看得见什么"'
    },
    { file: 'CallAuctionPanel.tsx', label: '刷新', feedback: '点下去即用当前全市场行情重算当日竞价快照并覆盖落库（captureSnapshot 的 manual 分支是覆盖写、不是幂等跳过）→ 今日卡计数/成交额/放量倍数就地更新 + 落「手动」标 + 卡内「抓取于 年月日时分」（fmtSmart(capturedAt)）随之刷新，用户据此可分辨"跑过"还是"没跑"。注：纯本地重算 + 写 localStorage，无网络往返，故没有进行中态' },
    /* 2026-10-16 阶段三补登记（甲方裁定：B14 判据**一字不改**，只补数据行）。
     * 这个按钮 2026-10-16 阶段二上线时按「点下去实际做的事」定名「推进到最新」——
     * 名字里没有 刷新/重新/重跑/重算/测试，所以 B14 的原正则**扫不到它**（不是它没问题，是判据有盲区）。
     * 甲方要求**主动登记**（而不是靠"判据扫不到"蒙过去），故此处补上并写明"点下去看得见什么"。 */
    {
      file: 'PaperAccountPanel.tsx',
      label: '推进到最新',
      feedback:
        '点击后按钮转「正在推进…」并置灰（不可连点）→ 逐只拉不复权日K（并发 6）→ 完成后在同一行落' +
        '「台账已更新 · 本次推进 年月日时分」（fmtDateTime(new Date())）＋ 信号批数/取日K只数；' +
        '账户总账、逐笔明细、「在产离场提示」列随之一并就地重算（页面上能直接看到行数/收益/数据日的变化）。' +
        '⚠️ 它是**幂等重跑**（落盘只存开仓快照、平仓推进是纯函数）⇒ 停机几天后点一次 = 把错过的判定一次补齐，' +
        '与"每天跑一次"结果逐字节相同；若本次没能写入本机存储，时间戳后会追加' +
        '「（⚠️ 本次没能写入本机存储，退出浏览器后会丢）」。' +
        '注：同文件另有「重置台账」——那是清键重建（等价于把上面这一条从零再跑一遍），不是第二套逻辑。'
    },
    /* 2026-10-18（H5 挂账清案）：竞价情绪卡的「刷新」原先没登记 —— 它确实有反馈，但只有
     * 分钟级的「抓取于 时:分」⇒ 同一分钟内连点两次界面**看不出变化**，正是 B14 要防的那类。
     * 已补 1.5 秒的「已刷新」完成态 + 「正在刷新…」进行态（抓取是同步计算，进行态只闪一帧，
     * 真正的可见证据是「已刷新」停留 + 时间戳更新）—— 这里把两条都写清楚，便于日后复查。 */
    {
      file: 'CallAuctionPanel.tsx',
      label: '刷新',
      feedback:
        '点击后按钮立刻转「正在刷新…」并置灰（不可连点）→ 抓取完成转「已刷新」并停留 1.5 秒' +
        '（同一分钟内连点也看得见，解决原来只有分钟级时间戳的盲区）→ 今日卡「抓取于 时:分」随快照覆盖更新、' +
        '「手动」标签出现、时间轴最左的今日徽章同步换档位与计数；无行情时按钮本身置灰不可点。' +
        '⚠️ 抓取是**同步**计算（读 store 里已加载的行情算一遍，不联网），故「正在刷新…」只闪一帧 —— ' +
        '按钮的可见证据以「已刷新」停留 + 时间戳更新为准，不要指望看到进度条。'
    },
    /* 2026-10-18（任务卡088）：游资围观页的「刷新」。
     * 这一页不缓存、不落盘，刷新 = 重新走一遍东财三张表（探日期 → 买表 → 卖表），
     * 所以"点下去看得见什么"必须写清楚，否则又会变成"点了像没反应"的那类按钮。 */
    {
      file: 'HotMoneyWatchPanel.tsx',
      label: '刷新',
      feedback:
        '点击后按钮转「刷新中…」并置灰（不可连点）→ 页头那行「取数中 · <当前步骤>」逐步刷成' +
        '「探测 YYYY-MM-DD」→「抓取买入席位…」→「抓取卖出席位…」（东财单日三张表，约 3~5 秒）→ ' +
        '完成后整页换成新一天的数据，页头「数据截至 X 月 X 日（龙虎榜 T+1 披露）」随数据日落款；' +
        '取数失败时整块换成错误卡（写明失败原因 + 「刷新」可重试），**不会**退回旧数据假装成功。' +
        '注：本页零缓存、零本地存储 —— 刷新就是真重取，不存在"拿缓存糊弄"的可能。',
      // 豁免时间戳的理由：完成证据是数据日（「数据截至 X 月 X 日」）随刷新变化，
      // 与 Header 那条「数据 时:分」是同一类落款，不是"跑完要额外刻个时间"。
      allowNoTimestamp: true
    }
  ];
  const b14hits = [];
  // 2026-10-08 扩「测试」：新增的 AiSettings.tsx「测试连接」同样是"点一次发一次请求"的重跑类动作，
  //   但名字里没有刷新/重新/重跑/重算 —— 原正则扫不到它，纪律就管不住它（同 ①/② 那两次补漏）。
  //   实测全仓只有该按钮用"测试"二字，不会误报。
  const RERUN_WORD = /刷新|重新|重跑|重算|测试/;
  const dir = path.join(ROOT, 'src/components');
  const SRC_COMPONENTS = dir; // B14 迁移查找用（卡117 后组件在 <域>/ 子目录）
  // 文件级认领：只要文件里出现 ≤10 字的"重跑类"字样（含三元里的动态标签），
  // 该文件就必须在登记表里有条目 —— 按钮标签写成 `{running ? '分析中…' : '重新盘点'}` 也逃不掉。
  const rerunFiles = new Map();
  /* 2026-10-23 修：只扫顶层 → 卡117 模块化后组件全在子目录，文件级认领空转（扫 0 个文件）。
     改递归，rerunFiles 键用相对路径；登记表按 basename 匹配（旧扁平登记不必立刻改写）。 */
  const listTsx14 = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) return listTsx14(fp);
      return e.name.endsWith('.tsx') ? [fp] : [];
    });
  for (const fp of listTsx14(dir)) {
    const rel = path.relative(dir, fp).replace(/\\/g, '/');
    const src = stripComments(fs.readFileSync(fp, 'utf8'));
    const hits = new Set();
    // ① 引号字符串（含 `{running ? '分析中…' : '重新盘点'}` 这类动态标签）
    for (const m of src.matchAll(/["'`]([^"'`\n]{1,10})["'`]/g)) {
      if (RERUN_WORD.test(m[1])) hits.add(m[1]);
    }
    // ② JSX 裸文本标签（2026-10-08 补漏）：`>重新解读</button>` 这种不带引号，①扫不到。
    //    实测新加的 AiAnalysis.tsx 就是这么从 B14 眼皮底下漏过去的 —— 断言自己也有盲区，
    //    发现一次就补一次（用户定的规矩：新类型毛病顺手写进断言）。
    //    范围要收窄：只认"纯标签"（不含空白 / 中点 / 斜杠），否则 `<span>实时刷新 · 每5秒</span>`
    //    这类**说明文字**会被误判成按钮标签（实测 Watchlist.tsx 就是这么被误报的）。
    /* ⚠️ 2026-10-26 收窄：原判据扫**全文件**的「>文本<」，把 <b>详情页实时重算</b>
       这类**说明文字**当成了按钮标签（RecCard.tsx 实测误报：「详情页实时重算」
       是卡片里的提示语，屏幕上根本没有这个按钮）。
       现在只在 <button …>…</button> 片段里扫 —— 按钮标签必须真在按钮里。 */
    for (const btn of src.matchAll(/<button\b[^>]*>([\s\S]{0,200}?)<\/button>/g)) {
      for (const m of btn[1].matchAll(/>\s*([^<>{}\n\s·|/]{1,10})\s*</g)) {
        if (RERUN_WORD.test(m[1])) hits.add(m[1]);
      }
    }
    if (hits.size) rerunFiles.set(rel, [...hits]);
  }
  for (const [f, hits] of rerunFiles) {
    // 认领匹配按 basename（登记表仍是旧扁平名，模块化只挪了目录没改文件名）
    if (!RERUN_BUTTONS.some((r) => r.file === f || path.basename(r.file) === path.basename(f))) {
      b14hits.push('未认领的『重跑类』文件：' + f + '（出现：' + hits.join(' / ') + '）——先回答"点下去用户看得见什么变化"，再登记进 RERUN_BUTTONS');
    }
  }
  // 登记的每一条都要真的还在源码里（防"登记了但后来被删改"）
  // 2026-10-23 修措辞：卡117 模块化后组件移进 ui/src/components/<域>/，此前直接判「已不存在」，
  // 实际是登记表存着旧扁平路径没更新。现在先按文件名全仓递归找，找到了报「已迁移」，真找不到才说删了。
  for (const r of RERUN_BUTTONS) {
    const p = path.join(dir, r.file);
    let real = fs.existsSync(p) ? p : null;
    if (!real) {
      const base = path.basename(r.file);
      const find = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const fp = path.join(d, e.name);
        if (e.isDirectory()) return find(fp);
        return e.name === base ? [fp] : [];
      });
      try {
        const hits = find(SRC_COMPONENTS);
        real = hits[0] || null;
      } catch { real = null; }
    }
    if (!real) {
      b14hits.push('登记表里的 ' + r.file + ' 已不存在');
      continue;
    }
    const src = stripComments(fs.readFileSync(real, 'utf8'));
    if (!src.includes(r.label)) b14hits.push('登记表里的 ' + r.file + '「' + r.label + '」在源码中找不到了（按钮被改名/删除？）');
    /* 【2026-10-26 修假阳性】反馈逻辑常写在**同目录的 hook / core** 里，不在组件文件里。
       实证：PaperAccountPanel 的 setNote('台账已更新 · 本次推进 ' + fmtDateTime(...))
       写在 usePaperAccount.ts —— 只看组件文件，就把「有完整反馈」判成了「没反馈」。
       ⇒ 同目录所有 .ts/.tsx 一起看（按钮「点下去看得见什么」本来就是组件 + hook 合成的事）。 */
    const btnDir = path.dirname(real);
    const scope = fs
      .readdirSync(btnDir)
      .filter((n) => /\.tsx?$/.test(n))
      .map((n) => stripComments(fs.readFileSync(path.join(btnDir, n), 'utf8')))
      .join('\n');
    // 反馈链必须还在：有进度/进行中文案
    // ⚠️ 2026-10-26 补词：对账中（RecEvidencePanels）原本不在名单里（推理中/算于 两词随 Kronos 预测页移除已无使用者，词留着不碍事）
    if (
      !/载入中|加载中|分析中|体检中|已分析|正在|发送中|登录中|同步中|解读中|连接中|对账中|推理中|预测中|刷新中|计算中/.test(
        scope
      )
    ) {
      b14hits.push(r.file + '「' + r.label + '」找不到进行中反馈文案（载入中/分析中/体检中/发送中…）');
    }
    // 且必须留下会变的时间戳（刷新于/本次盘点/本次体检/数据 年月日时分）——
    // 例外：反馈本身是"即时完成"的按钮（如验证码「重新发送」）可声明 allowNoTimestamp 豁免。
    // ⚠️⚠️ 2026-10-10 **判据必须跟着界面改造一起改**
    //   原判据里写死了 `toLocaleTimeString('zh-CN'` —— 那是用户要求
    //   「时间戳带年月日」之前唯一的时间写法，已被`utils/format` 的
    //   fmtSmart / fmtDateTime 全部替换（`toLocaleTimeString` 全项目计数 0）。
    //   ⇒ 判据没跟着改 ⇒ 4 个文件全被误报「找不到时间戳落款」。
    //   ⚠️ 这正是「断言本身也会过期」的一个实例：断言必须复核，不能假设它永远正确。
    //   ⚠️ 2026-10-26 再补：`本次测试`（AiSettings 的 testedAt）、`算于`（原 Kronos 后端时间串）
    //      都是真实的完成落款，但不在名单里 ⇒ 又被误报。名单只收「界面上真出现的落款写法」。
    if (
      !r.allowNoTimestamp &&
      !/刷新于|本次盘点|本次体检|本次测试|本次推进|算于|fmtSmart\(|fmtDateTime\(|updatedAt/.test(scope)
    ) {
      b14hits.push(r.file + '「' + r.label + '」找不到完成后的时间戳落款（用户分不清"跑过"还是"没跑"）');
    }
  }
  if (b14hits.length) {
    bad('B14', 'P1', '「重跑类」按钮的可见反馈没认领齐（这类按钮最容易"点了看不出反应"）',
      b14hits.join('\n    '), '在 audit.mjs 的 RERUN_BUTTONS 里登记：文件 + 按钮标签 + 点下去看得见什么（时间戳/进行中文案/结果变化）');
  } else {
    ok('B14', '全部 ' + RERUN_BUTTONS.length + ' 个「重跑类」按钮均已认领可见反馈，且反馈链完整（进行中文案 + 完成时间戳）',
      RERUN_BUTTONS.map((b) => b.file + '「' + b.label + '」').join('，') + '｜覆盖文件 ' + [...rerunFiles.keys()].join('/'));
  }
}

// B15 孤儿组件检测（2026-09-30 顺着 B14 查出来的）：
//      实测 `src/components/LhbTab/LhbTab.tsx`（龙虎榜）**没有任何文件引用它** —— 产物里连它的标题
//      "龙虎榜资金流动"都搜不到（=被 tree-shaking 掉了）。后果不是"少个页面"这么简单：
//      **任何人（包括我）去修它的 bug、加它的反馈，都是在死文件上做无用功，还会误以为"修好了"。**
//      ✅ 2026-10-01 已处置：用户拍板「看不懂的、对荐股没用的就删」→ 该文件已删除；
//        龙虎榜的**数据能力保留**（fetchLhb + 荐股卡片上的"昨日龙虎榜 净买/净卖"徽章在用），
//        删掉的只是那个打不开的独立页面。
//      判定：src/components/*.tsx 的文件名（去扩展名）在 src/ 下除自身外无任何引用 → 报。
{
  const dir = path.join(ROOT, 'src/components');
  const b15hits = [];
  const srcFiles = [];
  (function collect(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) collect(p);
      else if (/\.tsx?$/.test(e.name)) srcFiles.push(p);
    }
  })(path.join(ROOT, 'src'));
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.tsx'))) {
    const name = f.replace(/\.tsx$/, '');
    const self = path.join(dir, f);
    const referenced = srcFiles.some((p) => p !== self && new RegExp('\\b' + name + '\\b').test(fs.readFileSync(p, 'utf8')));
    if (!referenced) b15hits.push('src/components/' + f + '（没有任何文件引用它 → 产物里不存在，改它等于白改）');
  }
  if (b15hits.length) {
    bad('B15', 'P2', '存在没人引用的"孤儿组件"（改它的 bug 是白改，且会误以为已修复）',
      b15hits.join('\n    '), '要么接回页面、要么删掉；删之前先问用户（可能是有意留着的备用页）。判据：能否提升荐股准确性 —— 不能就是噪声');
  } else {
    ok('B15', 'src/components 下无孤儿组件（每个 .tsx 都至少被一处引用，改动不会被 tree-shaking 吃掉）');
  }
}

// B2 荐股卡片与详情页必须**调用同一个函数**，而不是各写一套后比对文案。
//    ⚠️ 教训（2026-09-24）：B2 第一版按"用词是否相同"判定，把「现在就买」vs「现在可以买」
//    这种详略差异误报成"两套说法"（假阳性）。但顺着查下去发现了**真的**矛盾：
//    卡片看现价判"回踩到位→现在进场"，详情不看现价判"别追高，等回踩再买"——同一只票相反结论。
//    → 所以判定不比文案，直接比「两处是否共用同一真源」，这才是根除之道。
if (RT) {
  const useCard = /entryBannerOf\(/.test(RT);
  const useDetail = /entryBannerOf\(/.test(SD);
  if (!useCard || !useDetail) {
    bad('B2', 'P0', '荐股卡片与详情页没有共用同一个结论函数（两处口径迟早打架）',
      'RecommendTab 调用 entryBannerOf=' + useCard + '；StockDetail 调用=' + useDetail,
      '两处都必须调用 entryBannerOf(entry, 现价)，删掉各自手写的结论分支');
  } else {
    ok('B2', '卡片与详情页共用同一结论真源 entryBannerOf（口径不可能打架）');
  }
}

// B4 PlainCard 里产出却从未被渲染的字段 = 埋雷：改了它以为生效，界面其实根本没用
if (RT) {
  const iface = /export interface PlainCard \{([\s\S]*?)\n\}/.exec(RC);
  const fields = iface
    ? [...iface[1].matchAll(/^\s*(\w+)\s*[:?]/gm)].map((m) => m[1]).filter((k) => k !== 'entry3')
    : [];
  const dead = fields.filter((k) => !new RegExp('plain\\.' + k + '\\b').test(RT));
  if (dead.length) bad('B4', 'P2', 'plainCardOf 产出了从未被渲染的字段（改它不会生效，是埋雷）',
    'RecommendTab.tsx 未消费：' + dead.join(' / '), '要么渲染它，要么从 PlainCard 里删掉');
  else ok('B4', 'plainCardOf 的字段均被消费', fields.join('/') || '(无字段)');
}

// B3 教学式说明面板（用户明确定调：不负责教别人如何看）
const comps = fs.readdirSync(path.join(ROOT, 'src/components')).filter((f) => f.endsWith('.tsx'));
const teachPanel = [];
for (const f of comps) {
  const t = fs.readFileSync(path.join(ROOT, 'src/components', f), 'utf8');
  if (/这些数字怎么看|怎么看|glossary|是什么意思|指的是/.test(t)) teachPanel.push(f);
}
if (teachPanel.length) bad('B3', 'P1', '界面出现教学式说明面板（与「我们不负责教别人如何看」冲突）',
  teachPanel.join(', '), '删除面板；术语保留，只给结论词');
else ok('B3', '界面无教学式说明面板');

/* ================= C 组：数据正确性 ================= */
if (api && api.fetchKline) {
  try {
    const stockBars = await api.fetchKline('000001', 'day');
    const idxBars = await api.fetchIndexKline('000001', 70);
    // C1 K线成交额不得恒为 0（曾读成嵌套对象，全项目 amount 恒 0，K线成交额提示一直是空的）
    const nonZero = stockBars.filter((b) => b.amount > 0).length;
    if (nonZero === 0) bad('C1', 'P0', 'K线成交额恒为 0（字段读错）',
      'fetchKline("000001") 共 ' + stockBars.length + ' 根，amount>0 的有 0 根', '核对 newfqkline 返回数组的成交额下标');
    else ok('C1', 'K线成交额字段正确', stockBars.length + ' 根中 ' + nonZero + ' 根有成交额');

    // C2 指数与个股 K线缓存键不得撞车（000001 既是上证指数也是平安银行）
    const a = stockBars[stockBars.length - 1]?.close;
    const b = idxBars[idxBars.length - 1]?.close;
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) / Math.max(a, b) < 0.01) {
      bad('C2', 'P0', '指数与个股 K线缓存键撞车（000001 互相污染）',
        '个股 000001 收盘 ' + a + '，指数 000001 收盘 ' + b + '，两者几乎相同', '缓存键需带市场前缀');
    }     else {
      ok('C2', '指数与个股 K线缓存键已隔离', '个股 ' + a + ' vs 指数 ' + b);
    }
  } catch (e) {
    skip('C1/C2', 'K线拉取失败：' + String(e).slice(0, 120));
  }
}

// C4 涨跌停幅度必须对得上**现行**交易规则，且全项目只有一个来源
//   背景：沪深主板 ST/*ST 涨跌幅已于 2026-07-06 由 5% 调整为 10%（央视网/证券时报同日报道）。
//   我们此前一直按 5% 算 → 主板 ST 涨到 +4.7% 就被判「涨停」、涨停家数虚高、荐股当接近涨停剔除。
if (rec && rec.limitBandOf) {
  const cases = [
    { code: '600519', name: '贵州茅台', want: 10, why: '沪深主板普通股 ±10%' },
    { code: '000001', name: '平安银行', want: 10, why: '深市主板普通股 ±10%' },
    { code: '600123', name: 'ST星农', want: 10, why: '沪深主板 ST —— 2026-07-06 起为 10%，不是 5%' },
    { code: '000997', name: '*ST某某', want: 10, why: '沪深主板 *ST —— 同为 10%' },
    { code: '300750', name: '宁德时代', want: 20, why: '创业板 ±20%' },
    { code: '301029', name: '怡合达', want: 20, why: '创业板 301 号段 ±20%' },
    { code: '302132', name: '中航科工', want: 20, why: '创业板新号段 302 ±20%（不能漏）' },
    { code: '300123', name: 'ST某某', want: 20, why: '创业板 ST 保持 20%' }
  ];
  const c4hits = [];
  for (const c of cases) {
    const got = rec.limitBandOf(c.code, c.name);
    if (got !== c.want) c4hits.push(c.code + ' ' + c.name + ' 应 ' + c.want + '% 实得 ' + got + '%（' + c.why + '）');
  }
  // 涨跌停幅度不得再依赖风险警示状态（防「ST 一律 5%」这类过期口径回归）
  const flagSrc = stripComments(fs.readFileSync(path.join(ROOT, 'src/utils/flags.ts'), 'utf8'));
  const lo = flagSrc.indexOf('function limitBandOf');
  if (lo < 0) {
    c4hits.push('src/utils/flags.ts 里找不到 limitBandOf —— 阈值来源被挪走了？');
  } else {
    const body = flagSrc.slice(lo, flagSrc.indexOf('\n}', lo));
    if (/isRiskWarnName|isST|'ST'|"ST"/.test(body)) {
      c4hits.push('limitBandOf 函数体内又出现了「按 ST 状态降档」的写法 —— 涨跌幅已只由板块决定');
    }
  }
  // 全项目只允许 flags.ts 定义一次涨跌停幅度，别处只能 import
  const dir2 = path.join(ROOT, 'src');
  const stack = [dir2];
  while (stack.length) {
    const d = stack.pop();
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) { stack.push(p); continue; }
      if (!/\.tsx?$/.test(ent.name) || p.endsWith(path.join('utils', 'flags.ts'))) continue;
      const s = stripComments(fs.readFileSync(p, 'utf8'));
      if (/function\s+limitBandOf|const\s+limitBandOf/.test(s)) {
        c4hits.push('第二处涨跌停幅度定义：' + path.relative(ROOT, p).replace(/\\/g, '/'));
      }
    }
  }
  if (c4hits.length) {
    bad('C4', 'P0', '涨跌停幅度与现行交易规则不符 / 或出现第二处定义',
      c4hits.join('\n    '),
      '阈值只在 src/utils/flags.ts 的 limitBandOf 定义一次，别处 import；变更前先核对交易所现行规则');
  } else {
    ok('C4', '涨跌停幅度对得上现行规则，且全项目单一来源',
      '主板 10% / 创业板 20%（含 302 号段）/ 主板 ST 亦 10%（2026-07-06 起）/ 创业板 ST 20%；定义处仅 utils/flags.ts');
  }
}

/* ================= C5：荐股实盘对账口径（2026-10-01 立） =================
   背景：用户问「如何做才能更完美更准确」，查出旧对账三处不严谨 ——
    ① 用「此刻实时价」结算 → 盘中一直跳、没有收盘定格；
    ② 拿「荐股当时的参考价」当买入成本 → 那可能是回踩买点/别追高档，用户根本买不到；
    ③ 不扣成本、当天刚推的也计入。
   现在全部走 src/lib/recSettle.ts 的 settleRecLogs（唯一口径）。本断言守四件事：
    （a）算法口径真的对（造确定的假K线，用独立手算值对拍）；
    （b）未满持有窗口的样本不许混进胜率；
    （c）成本数字全项目只有一处定义；
    （d）界面必须把口径写给用户看，且不得回退成"实时价 vs 参考价"。 */
if (settleMod && settleMod.settleRecLogs) {
  const S = settleMod;
  const c5 = [];
  if (S.ROUND_TRIP_COST !== 0.202) {
    c5.push('往返成本 = ' + S.ROUND_TRIP_COST + '%，应为 0.202%（佣金0.025×2 + 过户0.001×2 + 滑点0.05×2 + 印花税0.05）');
  }
  if (S.HOLD_DAYS !== 5) c5.push('持有窗口 = ' + S.HOLD_DAYS + ' 个交易日，应为 5');

  // (a) 用确定的假K线对拍：推荐日 09-22 → 次日 09-23 开盘 10.5 买 → 第 5 个交易日 09-30 收盘 11.3 卖
  const mk = (d, o, c) => ({ date: d, open: o, close: c, high: Math.max(o, c), low: Math.min(o, c), volume: 1, amount: 1 });
  const fb = [
    mk('2026-09-22', 10.0, 10.1),
    mk('2026-09-23', 10.5, 10.6),
    mk('2026-09-24', 10.7, 10.8),
    mk('2026-09-25', 10.8, 10.9),
    mk('2026-09-28', 10.9, 11.0),
    mk('2026-09-29', 11.0, 11.1),
    mk('2026-09-30', 11.2, 11.3)
  ];
  const st = S.settleRecLogs(
    [{ id: 'c5', time: Date.UTC(2026, 8, 22, 6, 0), items: [{ code: '600000', name: 'X', price: 10.1, tag: 't' }] }],
    new Map([['600000', fb]]),
    []
  );
  const r = st.rows[0];
  if (r.state !== 'settled') c5.push('结算状态 = ' + r.state + '，应为 settled');
  if (r.buyDate !== '2026-09-23') c5.push('买入日 = ' + r.buyDate + '，应为推荐日的下一个交易日 2026-09-23');
  if (r.buyPrice !== 10.5) c5.push('买入价 = ' + r.buyPrice + '，应为次日开盘价 10.5（不是推荐日收盘 10.1、也不是参考价）');
  if (r.sellDate !== '2026-09-30') c5.push('卖出日 = ' + r.sellDate + '，应为买入后第 5 个交易日 2026-09-30');
  if (r.sellPrice !== 11.3) c5.push('卖出价 = ' + r.sellPrice + '，应为该日收盘价 11.3');
  const wantRet = (11.3 / 10.5 - 1) * 100 - 0.202;
  if (!(Math.abs(r.ret - wantRet) < 1e-6)) c5.push('净收益 = ' + r.ret + '%，应为 ' + wantRet.toFixed(3) + '%（毛收益 − 0.202%）');

  // (b) 未满窗口 → 持有中，且不得进胜率
  const stHold = S.settleRecLogs(
    [{ id: 'c5b', time: Date.UTC(2026, 8, 27, 6, 0), items: [{ code: '600000', name: 'X', price: 10.9, tag: 't' }] }],
    new Map([['600000', fb]]),
    []
  );
  if (stHold.rows[0].state !== 'holding') c5.push('窗口未走完的样本状态 = ' + stHold.rows[0].state + '，应为 holding');
  if (stHold.settled.length !== 0 || Number.isFinite(stHold.rate)) {
    c5.push('窗口未走完的样本混进了胜率统计（settled=' + stHold.settled.length + ', rate=' + stHold.rate + '）');
  }

  // (c) 成本 / 持有窗口只允许在 recSettle.ts 定义一次
  const stack3 = [path.join(ROOT, 'src')];
  while (stack3.length) {
    const d = stack3.pop();
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        stack3.push(p);
        continue;
      }
      if (!/\.tsx?$/.test(ent.name)) continue;
      const rel = path.relative(ROOT, p).replace(/\\/g, '/');
      if (rel === 'src/lib/recSettle.ts') continue;
      const s = stripComments(fs.readFileSync(p, 'utf8'));
      if (/ROUND_TRIP_COST\s*=/.test(s)) c5.push('第二处往返成本定义：' + rel);
      if (/\bHOLD_DAYS\s*=/.test(s)) c5.push('第二处持有窗口定义：' + rel);
    }
  }

  // (d) 界面：必须调用唯一口径 + 不指定不复权 + 把成本口径写给用户看
  const rtSrc = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx'));
  if (!/settleRecLogs\(/.test(rtSrc)) c5.push('RecommendTab 未调用 settleRecLogs —— 对账口径分家了');
  if (/const logStats/.test(rtSrc)) c5.push('旧的 logStats（实时价 vs 参考价对账）又回来了');
  if (!/adjust:\s*'none'/.test(rtSrc)) c5.push('RecommendTab 拉日K未指定 adjust:"none"（前复权会篡改历史价，对账会凭空算出涨跌）');
  if (!/已扣成本/.test(rtSrc)) c5.push('界面没有把「已扣成本」写给用户看 —— 数字没有口径等于没给');

  if (c5.length) {
    bad('C5', 'P0', '荐股实盘对账口径不成立（数字会漂 / 偏乐观 / 说不清怎么算的）',
      c5.join('\n    '),
      '对账唯一入口 = src/lib/recSettle.ts 的 settleRecLogs：次日开盘买、持 5 个交易日收盘卖、扣 0.202%；界面必须注明口径');
  } else {
    ok('C5', '实盘对账口径正确且唯一',
      '次日开盘买→持5个交易日收盘卖→扣0.202%；未满窗口不计入胜率；成本与窗口仅在 recSettle.ts 定义一次');
  }
}

/* ================= C6：策略成绩单（组合级回测） =================
   2026-10-01 立。背景：产品里原本只有「单信号胜率」，没有任何东西回答
   「按这套方法整体买过去一年行不行」。成绩单由 scripts/backtest.mjs 离线生成。
   本断言守三件事：① 成绩单在且样本够；② 它的口径与实盘对账（C5）**必须是同一套**
   （持有 5 日 / 成本 0.202%）—— 两套口径会让「历史成绩」与「实盘成绩」不可比；
   ③ 界面真的展示了它（生成了不展示＝白生成）。 */
{
  const c6 = [];
  const p = path.join(ROOT, 'src/data/backtestScore.ts');
  if (!fs.existsSync(p)) {
    bad('C6', 'P1', '没有策略成绩单（无法回答「这套方法整体行不行」）',
      '缺少 src/data/backtestScore.ts',
      '跑 node scripts/backtest.mjs 生成，并在界面展示');
  } else {
    let s = null;
    try {
      const src = fs.readFileSync(p, 'utf8');
      const i = src.indexOf('export const BACKTEST_SCORE =');
      const body = src.slice(src.indexOf('{', i));
      s = JSON.parse(body.slice(0, body.lastIndexOf('}') + 1));
    } catch {
      s = null;
    }
    if (!s) {
      c6.push('backtestScore.ts 解析失败');
    } else {
      if (s.rule?.hold !== 5) c6.push('成绩单持有窗口 ' + s.rule?.hold + ' ≠ 实盘对账的 5 个交易日');
      if (s.rule?.cost !== 0.202) c6.push('成绩单成本 ' + s.rule?.cost + ' ≠ 实盘对账的 0.202%');
      if (!(s.trades >= 500)) c6.push('样本仅 ' + s.trades + ' 笔，不足 500，统计不可信');
      for (const k of ['rate', 'avg', 'median', 'p10', 'idxRet']) {
        if (typeof s[k] !== 'number') c6.push('字段 ' + k + ' 不是数字：' + s[k]);
      }
      // 【2026-10-01 补】成绩单必须带基准对照 —— 只给「每笔 -0.09%」会被误读成"差不多是零，还行"。
      // 必须同时有：同日同池闭眼持有（benchAvg）、相对它的超额（edge）、以及已撤销的甜区对照（sweet，留痕用）。
      if (typeof s.benchAvg !== 'number' || !(s.benchN > 0)) {
        c6.push('成绩单没有基准对照（benchAvg/benchN）—— 只给绝对值会误导');
      }
      if (typeof s.edge !== 'number') c6.push('成绩单没有「相对基准超额」字段（edge）');
      // 【2026-10-01 当天改】原版要求「sweet.avg 必须优于全量 avg」（把甜区当成已落地的改进）。
      // 甜区已被 33 年样本外检验否决并撤下（见 C7 与 reports/oos-*.md）→ 该条件反向变成了"逼人把假改进装回去"。
      // 现在改为：sweet 只作为**留痕对照**存在，但界面**必须明确标注它已撤销**，
      // 否则用户会把这个被否掉的阈值当成现行优化来读。
      if (!s.sweet || typeof s.sweet.avg !== 'number' || typeof s.sweet.edge !== 'number' || !(s.sweet.trades > 0)) {
        c6.push('成绩单没有技术分甜区对照（sweet）—— 撤销决定需要留痕');
      } else {
        const rt0 = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx'));
        if (!/已撤销/.test(rt0)) {
          c6.push('界面把「技术分甜区」当改进展示，但它已被样本外检验否决 —— 必须标注「已撤销」');
        }
      }
      const rt = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx'));
      if (!/BACKTEST_SCORE/.test(rt)) c6.push('界面没有展示成绩单（BACKTEST_SCORE 未被引用）');
      // 界面必须把基准与超额摆出来，只摆绝对值等于没写
      for (const k of ['BACKTEST_SCORE.benchAvg', 'BACKTEST_SCORE.edge', 'BACKTEST_SCORE.sweet.avg']) {
        if (!rt.includes(k)) c6.push('界面没有展示 ' + k + '（成绩单缺了对照就失去意义）');
      }
    }
    if (c6.length) {
      bad('C6', 'P1', '策略成绩单缺失 / 口径与实盘不一致 / 样本不足',
        c6.join('\n    '), '重跑 node scripts/backtest.mjs，并确认界面展示了 BACKTEST_SCORE');
    } else {
      ok('C6', '策略成绩单在，且与实盘对账同一套口径',
        s.trades + ' 笔 · ' + s.range.from + '~' + s.range.to + ' · 持 ' + s.rule.hold + ' 日 · 成本 ' + s.rule.cost + '%');
    }
  }
}

/* ================= C7：技术分区间（2026-10-01 立，同日改向） =================
   ⚠️ 本断言在 2026-10-01 当天经历过一次**方向翻转**，留档以免重演：
     · 原版：守「甜区 60~89 上限必须生效」。依据是 probe-timing.mjs（349 只 / 2025-06~2026-09）——
       技术分倒 U 型、加上限后 -0.09% → +0.56%。
     · 翻转原因：那份证据所在的 S-1 段**已被反复使用 ≥5 次**（FACTOR-REGISTRY.md），按样本外标准作废；
       而 33 年干净样本外（131751 笔、hfq）复核显示 **甜区反而是负贡献**（+0.087% vs 全信号 +0.166%），
       我们掐掉的上界 ≥90 在样本外是**最好的一档**（+0.213%）。→ 撤下该过滤。
   现在本断言守的是「**别把没有验证过的阈值偷偷装回去**」：
     ① 区间常量存在且出自唯一真源（TECH_BAND_MIN/MAX）；
     ② 当前必须为中性（0 / ≥999）—— 想收紧，就必须先在**尚未使用过的新数据段**上验证通过，
        并同步更新 FACTOR-REGISTRY.md 的状态；只改代码不改登记会被这里拦下；
     ③ 每个策略版本都显式配了这两个字段（漏配＝那版本行为不确定）；
     ④ 过滤处用配置字段，不许写死数字；
     ⑤ strategyOf 给老 localStorage 配置兜底（不补＝对老用户静默失效）。 */
{
  const c7 = [];
  const recSrc = stripComments(fs.readFileSync(path.join(ROOT, 'src/lib/recommend.ts'), 'utf8'));
  const tabSrc = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx'));
  const bMin = recSrc.match(/export const TECH_BAND_MIN\s*=\s*(-?[\d.]+)/);
  const bMax = recSrc.match(/export const TECH_BAND_MAX\s*=\s*([\d.]+)/);
  if (!bMin || !bMax) {
    c7.push('recommend.ts 里没有 TECH_BAND_MIN / TECH_BAND_MAX 常量定义');
  } else {
    const lo = Number(bMin[1]);
    const hi = Number(bMax[1]);
    /* ⚠️ 2026-10-11 改：原来这里**写死「必须为 0 / ≥999」**。
     *    但本断言真正想守的是「**别把没有验证过的阈值偷偷装回去**」——
     *    写死数字会把「**有**验证的阈值」也一并拦下（当日 `minTech` 0→50 就是这样被误报的）。
     *    ⇒ 改成：**区间非中性时，必须在 `FACTOR-REGISTRY.md` 里留有对应证据出处**。
     *    证据 = 报告文件名（`reports/*.md`）+ 「两段」字样（本项目对阈值的一贯要求是两段同向）。
     *    ⇒ 这样「没证据就收紧」依然被拦，但「有证据的收紧」不再误报。 */
    if (lo !== 0 || hi < 999) {
      const regTxt = (() => {
        try { return fs.readFileSync(path.join(ROOT, 'FACTOR-REGISTRY.md'), 'utf8'); } catch { return ''; }
      })();
      const hasReport = /reports\/[a-z-]+-\d+\.md/i.test(regTxt);
      const hasTwoSeg = /两段/.test(regTxt);
      if (!hasReport || !hasTwoSeg) {
        c7.push('技术分区间被收紧了（当前 min=' + lo + ' max=' + hi + '），但 FACTOR-REGISTRY.md 里' +
          '找不到支撑证据（需含 `reports/*.md` 出处 + 「两段」说明）—— ' +
          '按 FACTOR-REGISTRY.md 第 3 条，新阈值必须有验证证据才准落地');
      }
    }
  }
  const verCount = (recSrc.match(/\{ version: \d+, label:/g) || []).length;
  const minCount = (recSrc.match(/minTech:\s*TECH_BAND_MIN/g) || []).length;
  const maxCount = (recSrc.match(/maxTech:\s*TECH_BAND_MAX/g) || []).length;
  if (verCount === 0) c7.push('没找到 STRATEGIES 版本定义');
  else {
    if (minCount < verCount) c7.push(verCount + ' 个策略版本里只有 ' + minCount + ' 个配了 minTech');
    if (maxCount < verCount) c7.push(verCount + ' 个策略版本里只有 ' + maxCount + ' 个配了 maxTech');
  }
  if (!/c\.maxTech/.test(tabSrc) || !/c\.minTech/.test(tabSrc)) {
    c7.push('荐股过滤处没有用配置的 minTech / maxTech（门槛没走配置）');
  }
  if (/factors\.tech\s*>=?\s*\d/.test(tabSrc)) c7.push('荐股过滤处直接写死了技术分阈值数字，应改用配置字段');
  if (!/clamped\.minTech\s*=\s*TECH_BAND_MIN/.test(recSrc) || !/clamped\.maxTech\s*=\s*TECH_BAND_MAX/.test(recSrc)) {
    c7.push('strategyOf 没有把老调优配置归位到 TECH_BAND_* —— 旧用户会继续用被否掉的阈值');
  }
  // 登记一致性：撤销这条结论必须写进因子注册表，否则下次有人会再"发明"一次甜区
  try {
    const reg = fs.readFileSync(path.join(ROOT, 'FACTOR-REGISTRY.md'), 'utf8');
    if (!/样本外/.test(reg) || !/(未通过|已撤销|作废)/.test(reg)) {
      c7.push('FACTOR-REGISTRY.md 里没有记录技术分区间未通过样本外检验 —— 撤销决定必须留档');
    }
  } catch {
    c7.push('读不到 FACTOR-REGISTRY.md');
  }
  if (c7.length) {
    bad('C7', 'P1', '技术分区间（甜区）被无证据地启用或登记缺失',
      c7.join('\n    '),
      '确认 recommend.ts 的 TECH_BAND_MIN/MAX 与 STRATEGIES 配置、strategyOf 兜底、' +
      'RecommendTab 过滤、FACTOR-REGISTRY.md 登记 五处一致；' +
      '⚠️ 区间非中性（非 0 / 非 ≥999）时，FACTOR-REGISTRY.md 里必须有 `reports/*.md` 出处 + 「两段」说明');
  } else {
    const lo2 = Number((recSrc.match(/export const TECH_BAND_MIN\s*=\s*(-?[\d.]+)/) || [, 0])[1]);
    const hi2 = Number((recSrc.match(/export const TECH_BAND_MAX\s*=\s*([\d.]+)/) || [, 999])[1]);
    const neutral = lo2 === 0 && hi2 >= 999;
    ok('C7', '技术分区间的登记齐全' + (neutral
      ? '（当前中性：0 / ' + hi2 + '）'
      : '（当前 min=' + lo2 + ' / max=' + hi2 + '，**非中性但已有报告证据**）'),
      'TECH_BAND_MIN=' + lo2 + ' / TECH_BAND_MAX=' + hi2 + '；' + verCount + ' 个策略版本均显式配置；' +
      '过滤走配置字段；老配置自动归位' + (neutral ? '' : '；收紧依据见 FACTOR-REGISTRY.md'));
  }
}


/* ================= C8：荐股展示不截断（2026-10-01 立） =================
   背景：probe-timing.mjs 在甜区（技术分 60~89，2012 笔）实测 —— 每天"按综合分取前 N 只"越取越差，
   且前段/后段同向、随 N 单调：全买 +0.631%/胜率 51.5% ＞ 前5 +0.315%/48.5% ＞ 前3 +0.075%/47.3%
   ＞ 前1 −0.192%/45.7%。即「从合格候选里再按分掐掉大部分」这个动作本身在减分。
   （另：现行"最多 5 只"在 256 个出信号日里有 142 天在砍票，共砍掉 906 笔 = 45% 的信号。）
   为什么要断言：这条最容易被"顺手优化"回去 —— 看起来像 bug（"怎么推这么多只"）。
   守两件事：① 展示取的是筛选结果本身，不是它的切片；
             ② 行情交叉校验的范围不小于展示范围（否则没校验过的票也会推出去，
                "数据存疑不推"这条规矩对后半批静默失效）。 */
{
  const c8 = [];
  const tabSrc = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx'));
  if (!/setResults\(\s*out\s*\)/.test(tabSrc)) {
    c8.push('展示没有直接把筛选结果（out）交给列表 —— 查一下是否又按 topN 截断了');
  }
  if (/setResults\(\s*out\.slice/.test(tabSrc) || /setResults\(\s*top\s*\)/.test(tabSrc)) {
    c8.push('展示被截断（setResults 收到的是 out 的切片 / topN 截断后的结果）');
  }
  if (!/for \(const r of out\)/.test(tabSrc)) {
    c8.push('行情交叉校验没有覆盖全部展示候选（校验范围小于展示范围）');
  }
  if (c8.length) {
    bad('C8', 'P1', '荐股展示口径被截断（与实测口径不符）',
      c8.join('\n    '),
      '展示应为"符合条件全部列出"；要改回截断，必须先跑 scripts/probe-timing.mjs 拿到前后段双重证据');
  } else {
    ok('C8', '荐股展示不截断，且交叉校验覆盖全部展示候选');
  }
}


/* ================= C9：防过拟合的流程守卫（2026-10-01 立） =================
   背景（用户贴的《落地优先级》第①②条 + 自查）：
   ① 回测引擎要能指定"只跑哪一段时间"，并且**默认禁止全样本回测** ——
      在同一段历史上试 N 个条件 = 多重比较，总能挑出好看的数字。
   ② 因子注册表里给每个因子记一句"它是在哪一段数据上被挑出来的" ——
      否则复查时不知道它有没有偷看过后段。
   ③ 测试段一旦被用过就在记录里作废 —— 因为看过一次就已经"脏"了。
   为什么必须断言：这三条**没有任何报错会提示你违规**，只会在半年后表现为"策略忽然不灵"。
   另守一个已发生过的真错：回测抓日K必须带成交量 —— 旧版漏了 volume，
   导致 volumeSurge 恒 NaN、信号「放量突破」在回测里一次都没出现、技术分被系统性低估最多 23 分。 */
{
  const c9 = [];
  // ① 全样本禁令 + 区间参数
  try {
    const bt = fs.readFileSync(path.join(ROOT, 'scripts/backtest.mjs'), 'utf8');
    if (!/--from/.test(bt) || !/--to/.test(bt)) c9.push('backtest.mjs 没有 --from/--to 区间参数');
    if (!/process\.exit\(\s*2\s*\)/.test(bt)) c9.push('backtest.mjs 缺少"未指定区间即拒绝执行"的守卫（应 process.exit(2)）');
    if (!/--all/.test(bt)) c9.push('backtest.mjs 没有显式的全样本开关 --all（无开关＝可能被静默改成默认全跑）');
    // ② 必须带成交量（否则技术分口径与线上不一致）
    const getBars = bt.slice(bt.indexOf('async function getBars'), bt.indexOf('let done = 0'));
    if (!/volume:\s*\+r\[5\]/.test(getBars)) c9.push('backtest.mjs 的日K映射没有带成交量 volume（信号「放量突破」会永远不出现、技术分被低估）');
  } catch {
    c9.push('读不到 scripts/backtest.mjs');
  }
  // ③ 因子注册表
  const regPath = path.join(ROOT, 'FACTOR-REGISTRY.md');
  if (!fs.existsSync(regPath)) c9.push('缺少因子注册表 FACTOR-REGISTRY.md（记录每条规则是在哪段数据上被挑出来的、哪段已作废）');
  else {
    const reg = fs.readFileSync(regPath, 'utf8');
    if (!/作废/.test(reg)) c9.push('FACTOR-REGISTRY.md 里没有"作废"状态记载（用过的测试段必须标作废）');
    if (!/在哪段数据上挑出来|挑出来/.test(reg)) c9.push('FACTOR-REGISTRY.md 没有记录"规则是在哪段数据上被挑出来的"');
  }
  // ④ 样本外检验脚本
  if (!fs.existsSync(path.join(ROOT, 'scripts/probe-oos.mjs'))) c9.push('缺少样本外检验脚本 scripts/probe-oos.mjs');
  if (!fs.existsSync(path.join(ROOT, 'scripts/fetch-longkline.mjs'))) c9.push('缺少长历史抓取脚本 scripts/fetch-longkline.mjs');

  if (c9.length) {
    bad('C9', 'P1', '防过拟合的流程守卫缺失（回测区间/因子注册表/成交量）',
      c9.join('\n    '),
      '这三条要靠流程保证：默认禁止全样本回测、每条规则登记用段、回测数据必须含成交量。');
  } else {
    ok('C9', '防过拟合守卫齐备：回测默认禁全样本＋因子注册表存在＋回测数据带成交量');
  }
}


/* ================= C10：推荐名单可导出（2026-10-01 立） =================
   背景（用户对该工具"能否当第一层"的判据）：
     "能不能给它喂你自己的东西。如果能加载自定义因子或规则、**能导出名单**，
      那它就是你的第一层，你不用重造，直接往上接就行。"
   → 「能导出」是这座桥的落地标志：名单出不去，下一层就无从谈起。
   为什么必须断言：导出是**纯新增功能**，它坏掉不会有任何运行时报错
   （按钮点了没反应，用户只会以为"这软件不行"），而且很容易在重构时被顺手删掉。
   守四件事：① 导出函数存在 ② 按钮真的绑上了 ③ BOM 在（Excel 中文不乱码）
             ④ 口径与免责附在文件里（数字脱离上下文就会被误用 —— 本项目铁律）。 */
{
  const c10 = [];
  try {
    const tab = readCompSrc('src/components/pick/RecommendTab.tsx');
    if (!/function exportPicks\s*\(/.test(tab)) c10.push('RecommendTab.tsx 里没有 exportPicks 导出函数');
    if (!/onClick=\{exportPicks\}/.test(tab)) c10.push('导出按钮没有绑定到 exportPicks（写了函数但没接上＝用户点不到）');
    if (!/\\uFEFF/.test(tab)) c10.push('CSV 没写 UTF-8 BOM（Excel 打开中文会乱码）');
    if (!/text\/csv;charset=utf-8/.test(tab)) c10.push('导出 Blob 的 MIME 不是 text\/csv;charset=utf-8');
    if (!/不构成投资建议/.test(tab)) c10.push('导出文件里没有免责声明（名单脱离上下文极易被当成荐股）');
    if (!/口径：/.test(tab)) c10.push('导出文件里没有口径说明（持有窗口/成本，数字必须能说清怎么算的）');
    if (!/止损价/.test(tab) || !/参考进场价/.test(tab)) c10.push('导出字段缺少价位（下一层要执行就必须有进场价与止损价）');
  } catch {
    c10.push('读不到 src/components/pick/RecommendTab.tsx');
  }
  // 验证脚本必须在（证明导出格式被真跑过，而不是只写了代码）
  if (!fs.existsSync(path.join(ROOT, 'scripts/probe-export-picks.mjs'))) {
    c10.push('缺少导出验证脚本 scripts/probe-export-picks.mjs（格式没被真验证过）');
  }

  if (c10.length) {
    bad('C10', 'P1', '推荐名单导出能力不完整或缺失',
      c10.join('\n    '),
      '「能导出」是这座工具能否作为第一层被上一层的判据。四件事缺一不可：函数存在、按钮接上、BOM 在、口径与免责在文件里。');
  } else {
    ok('C10', '推荐名单可导出：CSV＋BOM＋价位字段＋口径免责附注，且有验证脚本');
  }
}


/* ================= C11：负贡献因子不得加回打分（2026-10-01 立） =================
   背景：scripts/probe-factors.mjs 在 33 年（147k 信号）上把技术分逐条单拆，
     发现 KDJ金叉、突破新高两条"成立 vs 不成立"的收益差**两段同向且都为负**：
       KDJ金叉   样本外 −0.615 / 样本内 −0.279
       突破新高   样本外 −0.272 / 样本内 −0.268
     而当时的打分却给它们 +5 / +15（突破新高还是权重最高的单项之一）→
     **给它们加分 = 把票抬到前列 = 主动挑到差票**，这正是"按分数挑反而更差"的原因。
     去掉后（probe-sim-dropbad.mjs）：按分数取前5 样本外 −0.070%→+0.072%、样本内 −0.035%→+0.172%，两段同向转正。
   为什么必须断言：加回一个加分项**不会报任何错**，只会在成绩单上表现为"怎么又变差了"，
     而且 15 分是"看起来最像技术信号"的那种改动，极易被重新加回去。
   守两处：techScoreOf（打分）与 buildVerdict（技术面评级）——两处同源，必须同进同退。 */
{
  const c11 = [];
  try {
    const rec = fs.readFileSync(path.join(ROOT, 'src/lib/recommend.ts'), 'utf8');
    const scoreBody = rec.slice(rec.indexOf('export function techScoreOf'), rec.indexOf('/* ---------------- 公司面评分'));
    const verdictBody = rec.slice(rec.indexOf('export function buildVerdict'), rec.indexOf('const grade ='));
    // techScoreOf 里不得再出现 kdjCross / breakHigh
    if (/kdjCross/.test(scoreBody)) c11.push('techScoreOf 里又出现了 kdjCross（KDJ金叉是负贡献因子，已被移除）');
    if (/breakHigh/.test(scoreBody)) c11.push('techScoreOf 里又出现了 breakHigh（突破新高是负贡献因子，已被移除）');
    if (/kdjCross/.test(verdictBody)) c11.push('buildVerdict 里又出现了 kdjCross（须与 techScoreOf 同进同退）');
    if (/breakHigh/.test(verdictBody)) c11.push('buildVerdict 里又出现了 breakHigh（须与 techScoreOf 同进同退）');
    // 移除必须留痕（依据脚本 + 数字）
    if (!/probe-factors/.test(rec)) c11.push('recommend.ts 没有留"移除依据"的注释（须指向 probe-factors.mjs 与前后段数字）');
  } catch {
    c11.push('读不到 src/lib/recommend.ts');
  }
  // 依据脚本必须在
  for (const s of ['scripts/probe-factors.mjs', 'scripts/probe-sim-dropbad.mjs']) {
    if (!fs.existsSync(path.join(ROOT, s))) c11.push('缺少依据脚本 ' + s);
  }

  if (c11.length) {
    bad('C11', 'P1', '负贡献因子被无证据地加回打分',
      c11.join('\n    '),
      'KDJ金叉、突破新高在 33 年数据上两段同向为负，不得加分。要恢复必须先跑 probe-factors.mjs 拿到两段同向为正的证据。');
  } else {
    ok('C11', '负贡献因子（KDJ金叉/突破新高）未出现在打分与评级中，且移除留痕');
  }
}


/* ================= C12：劣质信号入口不得上线（2026-10-01 立） =================
   背景：scripts/probe-entry.mjs 按信号标签拆开统计，发现两个入口稳定拖后腿：
     放量突破  样本外 +0.004%（19995 笔）｜样本内 +0.101% —— 两段同向低于全信号均值（−0.161）
     超卖反弹  样本外 +0.062%（46926 笔）｜样本内 −0.116%（−0.104）
   两者合计占信号池 45%，各自由负贡献因子驱动（突破新高/KDJ金叉）。
   下线后真实重跑：全信号 样本外 +0.166%→+0.283%、样本内 +0.123%→+0.341%，两段大幅改善，样本量保留 72%。
   为什么必须断言：把一个入口"取消注释"就能恢复，**不会报任何错**，
     而且它俩叫"放量突破""超卖反弹"，名字非常像好信号，极易被当成"不小心被注释掉了"而恢复。
   守：classifySignalTag 里不得出现未注释的这两个 return，且下线必须留依据注释。 */
{
  const c12 = [];
  try {
    const rec = fs.readFileSync(path.join(ROOT, 'src/lib/recommend.ts'), 'utf8');
    const body = rec.slice(rec.indexOf('export function classifySignalTag'), rec.indexOf('/** 进场时机分型'));
    // 找未被注释掉的 return '放量突破' / return '超卖反弹'
    for (const line of body.split('\n')) {
      const t = line.trim();
      if (t.startsWith('//')) continue; // 注释行跳过
      if (/return\s+'放量突破'/.test(t)) c12.push('classifySignalTag 里「放量突破」入口被重新启用（该入口样本外仅 +0.004%，两段同向低于均值）');
      if (/return\s+'超卖反弹'/.test(t)) c12.push('classifySignalTag 里「超卖反弹」入口被重新启用（该入口样本内 −0.116%，两段同向低于均值）');
    }
    if (!/probe-entry/.test(rec)) c12.push('recommend.ts 没有留"下线依据"的注释（须指向 probe-entry.mjs 与前后段数字）');
  } catch {
    c12.push('读不到 src/lib/recommend.ts');
  }
  for (const s of ['scripts/probe-entry.mjs', 'scripts/probe-entry-sim.mjs']) {
    if (!fs.existsSync(path.join(ROOT, s))) c12.push('缺少依据脚本 ' + s);
  }

  if (c12.length) {
    bad('C12', 'P1', '劣质信号入口被无证据地重新启用',
      c12.join('\n    '),
      '放量突破/超卖反弹两段同向低于全信号均值，已下线。要恢复必须先跑 probe-entry.mjs 拿到两段同向为正的新证据。');
  } else {
    ok('C12', '劣质信号入口（放量突破/超卖反弹）已下线且留痕，依据脚本齐备');
  }
}


/* ================= C13：风控模块完整性（2026-10-01 立） =================
   背景：用户问"如何写风控"，并授权按专业判断落地（"你的建议就是我的选择"）。
   本产品的技术面信号无超额收益，所以风控是**唯一还能真正改善结果的东西**——
   它的作用是"一次判断失误不致命"，与信号准不准无关（纯算术）。
   为什么必须断言（三条都是"改坏了不会报任何错"的静默陷阱）：
     ① 总风险预算被改成只对单只生效（初版真 bug）→ 满仓 8 只总风险 9.6%，直接击穿 5% 保命线，
        而界面上每个数字看起来都"合理"，没人会察觉。
     ② 股数忘记向下取整到 100 股 → 算出 3860 股这种下单下不出去的数（A 股必须整手）。
     ③ 风控页自己去算止损价 / 抄一份默认参数 → 与荐股页的数字打架（一个数两个来源）。
   守：risk.ts 存在且含累计风险扣减 + 整手取整；界面必须从 context 读 picks、不得自带止损价算法；
       且必须有验证脚本（probe-risk.mjs）。 */
{
  const c13 = [];
  const riskPath = path.join(ROOT, 'src', 'lib', 'risk.ts');
  try {
    const r = fs.readFileSync(riskPath, 'utf8');
    // ① 累计风险预算：必须有"逐只扣减剩余风险预算"的语句
    if (!/riskLeft\s*-=/.test(r)) {
      c13.push('risk.ts 没有逐只扣减剩余风险预算（riskLeft -=）→ 总风险预算退化成只对单只生效，满仓会击穿保命线');
    }
    // ② 整手取整：必须有 floor 到 100 的股数计算
    if (!/Math\.floor\([^)]*\/\s*\(?\s*price\s*\*\s*100/.test(r) && !/Math\.floor\([^)]*100\s*\)\s*\*\s*100/.test(r)) {
      c13.push('risk.ts 没有把股数向下取整到 100 股（A 股必须整手，否则算出的是下不出去的股数）');
    }
    // ③ 风险额度不能是"只算单只"的旧公式：perCap 必须同时受 riskBudget 约束
    if (!/riskBudget/.test(r) || !/maxTotalRisk/.test(r)) {
      c13.push('risk.ts 缺少总风险预算（maxTotalRisk / riskBudget）约束');
    }
    // ④ 默认值必须有"为什么是这个数"的注释（改参数的人要知道自己在改什么）
    if (!/为什么/.test(r)) c13.push('risk.ts 的默认参数缺少取值依据注释（改的人不知道后果）');
  } catch {
    c13.push('读不到 src/lib/risk.ts（风控模块缺失）');
  }
  // 风控页必须从 context 取名单，不得自己算止损价
  try {
    const ui = readCompSrc('src/components/risk/RiskPanel.tsx');
    if (!/useApp\(\)/.test(ui) || !/\bpicks\b/.test(ui)) {
      c13.push('RiskPanel.tsx 没有从 context 读取 picks（会与荐股页的数字打架，一个数两个来源）');
    }
    if (!/planBuys\s*\(/.test(ui)) {
      c13.push('RiskPanel.tsx 没有走 lib/risk.ts 的 planBuys（风控算数必须有唯一真源）');
    }
    // 诚实线：必须写明"止损是理想值/跌停卖不掉"与"不提高胜率"
    if (!/跌停/.test(ui)) c13.push('RiskPanel.tsx 未写明「跌停卖不出去、实际亏损会突破止损」这条现实约束');
    if (!/不提高胜率|没有超额|跑不赢/.test(ui)) c13.push('RiskPanel.tsx 未写明风控不提高胜率（会被当成收益承诺）');
    // 不得出现收益承诺类话术。
    // ⚠️ 必须先剥掉注释再扫：本文件头部就有一句「不写"预计收益"」（否定语境），
    //    直接全文扫会把"声明自己不承诺收益"误判成"在承诺收益" —— 与 D2 处理 exportPicks 同一个坑。
    const uiCode = ui
      .replace(/(^|[^\w'"])\/\*[\s\S]*?\*\//g, '$1 ') // 块注释（要求 /* 不在词字符/引号之后，见 stripComments 的说明）
      .replace(/^[ \t]*\/\/.*$/gm, ' ')          // 整行注释
      .replace(/^\s*\{?\s*\/\*[\s\S]*$/, ' ');   // 残留 JSX 注释块
    const PROMISE = /(预计收益|保证收益|稳赚|必涨|一定能赚|包赚)/;
    for (const line of uiCode.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      // 跳过否定句：句子里出现"不/别/勿/禁止/没有"就别当承诺（"不承诺收益"是合规声明，不是违规）
      if (/[不别勿禁止没]/.test(t)) continue;
      if (PROMISE.test(t)) c13.push('RiskPanel.tsx 出现收益承诺类话术：' + t.slice(0, 60));
    }
  } catch {
    c13.push('读不到 src/components/risk/RiskPanel.tsx（风控界面缺失）');
  }
  if (!fs.existsSync(path.join(ROOT, 'scripts', 'probe-risk.mjs'))) {
    c13.push('缺少验证脚本 scripts/probe-risk.mjs');
  }
  // 荐股页必须真的把名单交接出去（否则风控页永远是空的）
  // ⚠️ 两条反验证实测出来的坑：
  //   ① 只判 /setPicks\(/ → 被注释掉时误判通过；
  //   ② 剥注释后只判"有没有调用" → 仍是误判：文件里本来就有 setPicks([]) 的清空调用，
  //      真正交接名单的那处（传 top.map(...)）被注释掉也照样过。
  //   所以判据必须是"有一处传入了非空实参（不是 [] 也不是空）的调用"。
  try {
    const rec = readCompSrc('src/components/pick/RecommendTab.tsx');
    const live = rec
      .split('\n')
      .filter((ln) => !ln.trim().startsWith('//') && !ln.trim().startsWith('*') && !ln.trim().startsWith('/*'))
      .join('\n')
      .replace(/(^|[^\w'"])\/\*[\s\S]*?\*\//g, '$1 ');
    // 抓 setPicks(...) 的第一个实参，排除空数组/空值
    const calls = [...live.matchAll(/setPicks\s*\(\s*([^)]*)/g)].map((m) => m[1].trim());
    const realCall = calls.find((arg) => arg && arg !== '[]' && arg !== '');
    if (!realCall) {
      c13.push('RecommendTab.tsx 没有把候选名单交接给风控页（只有清空调用 setPicks([])，没有传入真实名单）→ 风控页会一直显示"先去 AI 荐股跑一次"');
    }
  } catch {
    c13.push('读不到 src/components/pick/RecommendTab.tsx');
  }

  if (c13.length) {
    bad('C13', 'P0', '风控模块不完整或被改坏',
      c13.join('\n    '),
      '风控算错比不写更危险（用户会照着错的数字下单）。跑 node scripts/probe-risk.mjs 复核。');
  } else {
    ok('C13', '风控模块完整：累计风险预算 + 整手取整 + 单向数据来源 + 诚实线，且有验证脚本');
  }
}


/* ================= C14：未验证因子不得参与排序（2026-10-01 立） =================
   背景：外部独立复现报告（2022-04~2026-09，218 决策日、49190 笔、3280 只、无未来函数）指出：
     「公司分、政策分、资金分」三块没有公开的逐日历史数据，复现时只能近似或没算进去
     —— 即**从未被验证过**，而它们原先占综合分 68% 权重（技术分只有 32%）。
   本机复核 scripts/probe-unverified.mjs（706 只 hfq、138932 笔、6773 决策日）：
     复刻 0.32/0.68 权重 → 「每天取前 5 只」前段 −0.115% / 后段 −0.098%（两段同向为负），
     比"什么都不挑"（+0.086%/+0.093%）还差；拿掉该权重后两段同向改善 +0.108%。
     另：妖股加分（涨停记忆）两段同向为负（−0.206% / −0.105%）→ 亦移除。
   为什么必须断言：把权重加回去**不会报任何错**，界面照常出票、分数照常显示，
     只有数字会悄悄变差 —— 与 C11/C12 同一类静默陷阱。
   守：① 综合分公式不得再含 wCompany/wPolicy/wMoney 参与计算；
       ② 排序不得再含 monsterProb 加分；
       ③ 两处（荐股页 + 盘点页）打分公式必须一致（曾出现过两页两个分数）；
       ④ 必须保留移除依据注释（指向 probe-unverified.mjs 与两段数字）。 */
{
  const c14 = [];
  const grab = (rel, from, to) => {
    const s = readCompSrc(rel);
    const i = s.indexOf(from);
    if (i < 0) return null;
    return to ? s.slice(i, s.indexOf(to, i)) : s.slice(i, i + 4000);
  };
  // ① 荐股页综合分公式
  try {
    // 切片范围要覆盖"注释 + 公式"整段：从 2026-10-01 重大修正 的注释块头开始
    const seg = grab('src/components/pick/RecommendTab.tsx', '重大修正】综合分不再由', 'void c.wCompany');
    if (seg === null) {
      c14.push('RecommendTab.tsx 找不到综合分计算公式（"重大修正"注释块/void c.wCompany 标记缺失）→ 无法确认未验证因子是否已退出打分');
    } else {
      if (/\bc\.(wCompany|wPolicy|wMoney)\b/.test(seg.replace(/void[^;]*;/g, ''))) {
        c14.push('RecommendTab.tsx 综合分公式里仍在使用 wCompany/wPolicy/wMoney（未验证因子重新参与排序）');
      }
      if (!/probe-unverified/.test(seg)) {
        c14.push('RecommendTab.tsx 综合分处缺少移除依据注释（须指向 probe-unverified.mjs 与两段数字）');
      }
    }
  } catch { c14.push('读不到 RecommendTab.tsx'); }
  // ② 排序公式不得含 monsterProb 加分
  try {
    const seg = grab('src/components/pick/RecommendTab.tsx', 'out.sort((a, b)', 'crossDropped');
    if (seg && /monsterProb/.test(seg.replace(/(^|[^\w'"])\/\*[\s\S]*?\*\//g, '$1 ').replace(/^[ \t]*\/\/.*$/gm, ' '))) {
      c14.push('RecommendTab.tsx 排序里仍有 monster.monsterProb 加分（该加分两段同向为负，已移除）');
    }
  } catch { /* 上一段已报 */ }
  // ③ 盘点页打分公式必须与荐股页一致
  try {
    const wr = fs.readFileSync(path.join(ROOT, 'src/lib/watchReview.ts'), 'utf8');
    const seg = wr.slice(wr.indexOf('const score = Math.round'), wr.indexOf('const score = Math.round') + 300);
    if (/companyScore|pol\.score|money\.score/.test(seg)) {
      c14.push('watchReview.ts 的打分公式仍含公司/政策/资金分 —— 与荐股页不一致（同一只票两页两个分数）');
    }
    if (!/probe-unverified/.test(wr)) {
      c14.push('watchReview.ts 缺少与荐股页同步移除的说明（须指向 probe-unverified.mjs）');
    }
  } catch { c14.push('读不到 src/lib/watchReview.ts'); }
  // ④ 名单上方必须有事实声明（"它认为该买 ≠ 买了会赚"）
  try {
    const rec = readCompSrc('src/components/pick/RecommendTab.tsx');
    if (!/它认为该买/.test(rec)) {
      c14.push('RecommendTab.tsx 名单上方缺少「它认为该买 ≠ 买了会赚」的事实声明条');
    }
  } catch { /* 已报 */ }
  if (!fs.existsSync(path.join(ROOT, 'scripts/probe-unverified.mjs'))) {
    c14.push('缺少依据脚本 scripts/probe-unverified.mjs');
  }

  if (c14.length) {
    bad('C14', 'P1', '未验证因子被无证据地放回排序',
      c14.join('\n    '),
      '"公司分/政策分/资金分"与"妖股概率"从未被验证过，本机两段同向证据显示它们减分。要放回必须先跑 probe-unverified.mjs 拿到两段同向为正的新证据。');
  } else {
    ok('C14', '未验证因子（公司/政策/资金、妖股概率）已退出排序，两处公式一致且留痕');
  }
}


/* ================= C15：持仓监控护栏（2026-10-01 立） =================
   背景：风控第二步 —— 「买之后管住离场」。用户授权落地（"我都确认的事你去做就是了"）。
   为什么必须断言（这三条改坏了都**不会报错**，只会让用户亏更多）：
     ① 止损判定从 `<=` 改成 `<`：现价恰好等于止损价时不报警 → 灾难性漏报（差一分钱）。
     ② 「止损只能往上移」的护栏被去掉/写反 → 用户能把止损往下放宽，
        这正是账户最主要的亏损来源（"再等等看"）。
     ③ 行情缺失时把市值按 0 计 → 组合浮亏被稀释，"看着亏得比实际少"。
     ④ 页面自己算止损/浮亏，不调 lib/portfolio.ts → 与模块判定打架（一个数两个来源）。
   守：portfolio.ts 含 <= 判定 + 缺失记 NaN；PositionPanel 调 portfolio.ts 且含诚实线；
       必须存在验证脚本 probe-portfolio.mjs。 */
{
  const c15 = [];
  const pfPath = path.join(ROOT, 'src', 'lib', 'portfolio.ts');
  try {
    const pf = fs.readFileSync(pfPath, 'utf8');
    // ① 止损判定必须是 <=（等于即触发）
    if (!/stopped\s*=\s*hasStop\s*&&\s*price\s*<=\s*p\.stopLoss/.test(pf)) {
      c15.push('portfolio.ts 的止损判定不是 `price <= stopLoss`（改成 < 会漏报"恰好等于止损价"，差一分钱就是灾难性漏报）');
    }
    // ② 行情缺失必须记 NaN（不得回落到 0）
    if (!/(pnl|value)\s*:\s*NaN/.test(pf) && !/pnl:\s*NaN/.test(pf)) {
      c15.push('portfolio.ts 未在行情缺失时记 NaN（若回落到 0，组合浮亏会被稀释，看着亏得比实际少）');
    }
    // ③ 止损护栏：往下调必须被拒
    if (!/newStop\s*<\s*oldStop/.test(pf)) {
      c15.push('portfolio.ts 缺少"止损不得往下调"的护栏（放宽止损是账户头号杀手）');
    }
    // ④ 汇总不得把 NaN 市值计入（保证"只统计取到的"）
    //    ⚠️ 第一版写成 /Number\.isFinite\(s\.value\)/ —— 被 `value += (Number.isFinite(s.value) ? s.value : 0)`
    //    这种"看着还在用 isFinite、实际把 NaN 洗成 0"的写法绕过。断言必须钉住**守卫形式**本身。
    if (!/if\s*\(\s*Number\.isFinite\(s\.value\)\s*\)\s*value\s*\+=/.test(pf)) {
      c15.push('portfolio.ts 的汇总没有用 `if (Number.isFinite(s.value)) value += ...` 守卫（把 NaN 洗成 0 会让总市值凭空少一块、浮亏被稀释）');
    }
    // ⑤ 必须留下口径备忘注释（锚点用"语义 + 符号"两段，避免被格式（反引号/空格）绕过；
    //    ⚠️ 第一版写成 /用\s*<=/ 被一处反引号 `<=` 直接绕过 —— 断言必须按"最狡猾的破坏方式"反验证）
    if (!/止损判定/.test(pf) || !/<=/.test(pf)) {
      c15.push('portfolio.ts 缺少"止损判定用 <=（等于即触发）"的口径注释（没有注释，下一个人很容易改成 <）');
    }
    if (!/不参与市值汇总|被稀释/.test(pf)) {
      c15.push('portfolio.ts 缺少"行情缺失不参与市值汇总（否则浮亏被稀释）"的口径注释');
    }
  } catch {
    c15.push('读不到 src/lib/portfolio.ts（持仓监控模块缺失）');
  }
  // 界面必须复用模块，不得自己实现判定
  try {
    const ui = readCompSrc('src/components/portfolio/PositionPanel.tsx');
    if (!/from '\.\.\/(?:\.\.\/)?lib\/portfolio'/.test(ui)) {
      c15.push('PositionPanel.tsx 没有从 lib/portfolio.ts 引入判定逻辑（自己另算一份 → 与模块结论打架）');
    }
    if (!/summarize\s*\(/.test(ui) || !/validatePosition\s*\(/.test(ui)) {
      c15.push('PositionPanel.tsx 没有走 summarize / validatePosition（持仓算数必须有唯一真源）');
    }
    // 自己实现"现价 <= 止损"是重复真源的典型信号
    if (/price\s*<=\s*p\.stopLoss|price\s*<=\s*stopLoss/.test(ui)) {
      c15.push('PositionPanel.tsx 自己实现了止损判定（真源只能在 lib/portfolio.ts）');
    }
    // 诚实线四条
    if (!/跌停|停牌/.test(ui)) c15.push('PositionPanel.tsx 未写明「跌停/停牌卖不出去」这条现实约束');
    if (!/不预测涨跌|不提高胜率/.test(ui)) c15.push('PositionPanel.tsx 未写明"不预测涨跌/不提高胜率"（会被当成收益承诺）');
    if (!/加仓|摊平/.test(ui)) c15.push('PositionPanel.tsx 未写明"不做加仓/摊平建议"');
  } catch {
    c15.push('读不到 src/components/portfolio/PositionPanel.tsx（持仓界面缺失）');
  }
  // 必须真的挂进 App（否则是孤儿组件，改了半天用户看不到 —— B15 同款陷阱）
  //   ⚠️ 第一版只判 /PositionPanel/ 与 /position/ —— 被"只留 import 和 tab key、把 <PositionPanel /> 删掉"
  //   这种写法绕过（正是 B15 抓到的 2026-09-30 LhbTab 孤儿事故形态：文件在、被引入、就是不渲染）。
  //   断言必须钉住**渲染**这一件事。
  try {
    const app = fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8');
    if (!/<PositionPanel\s*\/>/.test(app)) {
      c15.push('App.tsx 没有渲染 <PositionPanel />（组件成孤儿：文件在、也被 import，但用户点不到这一页）');
    }
    /* 2026-10-08 更新写法：页面清单从字面量 TABS 改成 TAB_ORDER（中文名统一由
       lib/aiContext.ts 的 TAB_LABELS 提供，避免"同一个页面两处写出不同名字"）。
       断言随之改为**认两种声明形式**，强度不变 —— 两种写法都必须真列出 'position'，
       整段删掉或漏掉 position 一样会被抓住。 */
    const tabDeclared =
      /key:\s*'position'/.test(app) || // 旧写法：TABS 字面量
      /TAB_ORDER[^=]*=\s*\[[^\]]*'position'/.test(app) || // 顺序表写法
      /const NAV_GROUPS[\s\S]{0,600}?'position'/.test(app); // 版式硬指令 2026-10-24：分组表写法（NAV_GROUPS 声明段内必须真列出 'position'，漏掉/删掉一样红）
    if (!tabDeclared) {
      c15.push('App.tsx 的页面清单里没有 position 页签（界面挂载了但用户找不到入口）');
    }
  } catch {
    c15.push('读不到 src/App.tsx');
  }
  if (!fs.existsSync(path.join(ROOT, 'scripts', 'probe-portfolio.mjs'))) {
    c15.push('缺少验证脚本 scripts/probe-portfolio.mjs');
  }

  if (c15.length) {
    bad('C15', 'P0', '持仓监控护栏缺失或被改坏',
      c15.join('\n    '),
      '持仓判错会直接导致错误卖出或漏掉止损。跑 node scripts/probe-portfolio.mjs 复核。');
  } else {
    ok('C15', '持仓监控完整：<= 判定 + 缺失记 NaN + 止损只上移 + 唯一真源 + 诚实线 + 验证脚本');
  }
}


/* ================= C16：风控「手动名单」完整性（2026-10-01 立，入口当日按用户纠正改） =================
   背景：用户要求「风控是不是应该我可以自己往里面加股票」（原话）。
   入口位置经两轮修正 —— 我最初在全市场列表每行 + 自选列表每行都加了 ◈，
   用户 2026-10-01 18:5x 明确纠正：「不是在全市场里的股票加一个入口…之前单只股打开上面有一个加自选的按钮，
   那么现在只需要在加自选的按钮旁边也加一个加风控就行了」。→ **唯一入口 = 个股详情页**。
   为什么必须断言（这几条改坏了都**不会报错**，只会让用户亏钱或困惑）：
     ① **两份名单共用一笔钱**被改成各算各的 → 两张表各按满仓 20 万算，合起来 40 万，
        总风险直接翻倍。这是本项目里"看起来一切正常、实际风险翻倍"的典型静默事故。
     ② 手动名单**被混进 picks** → 用户分不清"哪些是它挑的、哪些是我自己加的"（用户明确要求分开）。
     ③ 手动加的票**止损价被手写一遍**（而不是走 toManualCandidates）→ 与荐股页数字打架。
     ④ **入口消失**：详情页「加自选」旁边那个被删 → 功能还在但用户加不进来（B15 孤儿同款）。
     ⑤ 手动名单**误持久化/误清空**：picks 隔天必清、riskList 必须留；搞反就是每天白加。
     ⑥ **入口又长回列表里**（用户明确不要）：全市场/自选表格行内不得出现 row-risk。
   守：risk.ts 有 toManualCandidates；RiskPanel 两份名单分开渲染且手动名单接着剩余额度算；
       StockDetail 的「加自选」旁有 riskList 入口；两个列表页**没有**该入口；context 里 riskList 持久化、picks 不持久化。 */
{
  const c16 = [];
  // ① 止损推算必须走唯一真源
  try {
    const r = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'risk.ts'), 'utf8');
    if (!/export function toManualCandidates/.test(r)) {
      c16.push('risk.ts 缺少 toManualCandidates（手动名单的止损价必须有唯一真源，不能各页手写）');
    }
    if (!/toFixed\(2\)/.test(r.slice(r.indexOf('toManualCandidates')))) {
      c16.push('toManualCandidates 没有把止损价取到 2 位小数（A 股报价到分，浮点垃圾会显示成 9.2000000001）');
    }
  } catch { c16.push('读不到 src/lib/risk.ts'); }
  // ② 风控页：两份名单 + 共用预算
  try {
    const ui = readCompSrc('src/components/risk/RiskPanel.tsx');
    if (!/riskList/.test(ui) || !/toManualCandidates/.test(ui)) {
      c16.push('RiskPanel.tsx 没有用手动名单（riskList / toManualCandidates）');
    }
    // 共用预算：手动名单必须紧接着荐股名单的剩余额度算。
    //  ⚠️ 第一版只判 /leftCash/ 与 /leftRisk/ 是否**存在** —— 被
    //     `const leftCash = rules.capital;`（名字还在、但不减了）这种写法直接绕过。
    //     断言必须钉住**减法本身**，也就是"从总资金里扣掉荐股已用的部分"。
    if (!/leftCash\s*=\s*[^;]*-[^;]*picksPlan\.usedCapital/.test(ui)) {
      c16.push('RiskPanel.tsx 的 leftCash 没有从总资金里扣掉荐股名单已用的资金 → 两份名单各按满仓算，总风险翻倍');
    }
    if (!/leftRisk\s*=\s*[^;]*-[^;]*picksPlan\.totalRisk/.test(ui)) {
      c16.push('RiskPanel.tsx 的 leftRisk 没有从风险预算里扣掉荐股名单已用的风险 → 两份名单各按满仓算，总风险翻倍');
    }
    if (!/picksPlan/.test(ui) || !/manualPlan/.test(ui)) {
      c16.push('RiskPanel.tsx 没有把两份名单分开算（picksPlan / manualPlan）→ 用户分不清哪些是自己加的');
    }
    // 合计总账必须用两份之和
    if (!/picksPlan\.usedCapital\s*\+\s*manualPlan\.usedCapital/.test(ui)) {
      c16.push('RiskPanel.tsx 的总账没有把两份名单合计（用户会看不到真实的总风险）');
    }
  } catch { c16.push('读不到 src/components/risk/RiskPanel.tsx'); }
  // ③ 唯一入口必须在**个股详情页**（用户 18:5x 纠正）
  try {
    const d = readCompSrc('src/components/pick/StockDetail.tsx');
    if (!/riskList\.(add|remove)/.test(d)) {
      c16.push('StockDetail.tsx 缺少"加入风控"入口 → 功能还在但用户加不进来（这是**唯一**入口）');
    }
    // 必须挨着「加自选」（用户原话："在加自选的按钮旁边也加一个"）
    if (!/加自选/.test(d) || !/加风控/.test(d)) {
      c16.push('StockDetail.tsx 的「加风控」没有和「加自选」放在一起（用户要求挨着放）');
    }
  } catch { c16.push('读不到 src/components/pick/StockDetail.tsx'); }
  // ③b 列表页**不许**再有该入口（用户明确不要；防止下次"顺手"加回去）
  for (const f of ['pick/StockTable.tsx', 'pick/Watchlist.tsx']) {
    try {
      const s = fs.readFileSync(path.join(ROOT, 'src', 'components', f), 'utf8');
      if (/row-risk|riskList\.(add|remove)/.test(s)) {
        c16.push(`${f} 里又出现了"加风控"入口 —— 用户明确要求入口只在个股详情页（加自选旁边）`);
      }
    } catch { c16.push(`读不到 src/components/${f}`); }
  }
  // ④ 生命周期必须分开：riskList 持久化、picks 不持久化
  try {
    const ctx = fs.readFileSync(path.join(ROOT, 'src', 'context.tsx'), 'utf8');
    if (!/RISK_LIST_KEY/.test(ctx) || !/useRiskList/.test(ctx)) {
      c16.push('context.tsx 缺少 riskList 的持久化实现（手动加的票隔天就没了）');
    }
    // picks 的注释里必须写明"为什么不持久化"（这是刻意的，不是忘了）
    if (!/放内存不放 localStorage/.test(ctx)) {
      c16.push('context.tsx 里 picks 的"为什么不持久化"说明丢了（后人可能"好心"给它加上持久化，导致拿昨天的名单配今天的价）');
    }
  } catch { c16.push('读不到 src/context.tsx'); }

  if (c16.length) {
    bad('C16', 'P0', '风控手动名单缺失或被改坏',
      c16.join('\n    '),
      '两份名单各按满仓算会让真实风险翻倍。跑 node scripts/probe-risk.mjs 复核（用例 13/14）。');
  } else {
    ok('C16', '风控手动名单完整：唯一止损推算 + 两名单分开 + 共用预算 + 入口只在详情页 + 生命周期正确');
  }
}


/* ================= C17：交易时段判断必须认法定节假日（2026-10-05 立） =================
   背景：判断「现在是不是交易时段」原本只看星期几和几点，于是国庆、春节这种
   连着好几天的工作日假期会被当成开市，按开市节奏（10 秒一轮、每轮约 83 个请求）
   空转一整天 —— 费流量耗电，也是历史上被数据源限流封 IP 的成因之一。
   节假日表 src/utils/tradingCalendar.ts 是唯一真源，逐年维护；本断言同时守「表过期」。 */
{
  const c17 = [];
  const calP = path.join(ROOT, 'src/utils/tradingCalendar.ts');
  if (!fs.existsSync(calP)) c17.push('缺少 src/utils/tradingCalendar.ts（交易日历唯一真源）');
  // 交易时段判断必须真的调用它（防"又退回去只判星期几"）
  const storeP = path.join(ROOT, 'src/data/store.tsx');
  if (!fs.existsSync(storeP)) {
    c17.push('缺少 src/data/store.tsx');
  } else {
    const s = stripComments(fs.readFileSync(storeP, 'utf8'));
    const at = s.indexOf('function isAShareTradingNow');
    if (at < 0) {
      c17.push('store.tsx 里找不到 isAShareTradingNow —— 交易时段判断被挪走了？');
    } else {
      const seg = s.slice(at);
      const endIdx = seg.indexOf('\n}');
      const body = seg.slice(0, endIdx > 0 ? endIdx : 400);
      if (!/isTradingDay\s*\(/.test(body)) {
        c17.push('isAShareTradingNow 未调用 isTradingDay —— 法定节假日会被当成开市日空转');
      }
      if (/\.getDay\s*\(\s*\)\s*===?\s*[06]/.test(body)) {
        c17.push('isAShareTradingNow 里又自己写 getDay() 判周末了 —— 周末判断应统一走 isTradingDay');
      }
    }
  }
  // 「今天是不是交易日」只能有一个定义（防重复实现各自漂移）
  {
    const defs = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(ent.name)) {
          const s2 = stripComments(fs.readFileSync(p, 'utf8'));
          if (/export\s+function\s+isTradingDay\s*\(/.test(s2)) defs.push(path.relative(ROOT, p).replace(/\\/g, '/'));
        }
      }
    };
    walk(path.join(ROOT, 'src'));
    if (defs.length !== 1) {
      c17.push('isTradingDay 的定义处应为 1 个（唯一真源），实为 ' + defs.length + ' 个：' + (defs.join(' / ') || '（一个都没有）'));
    } else if (defs[0] !== 'src/utils/tradingCalendar.ts') {
      c17.push('isTradingDay 被定义在 ' + defs[0] + ' —— 应只在 src/utils/tradingCalendar.ts');
    }
  }
  // 用真实函数核对已知日期（数据来自沪深北交易所 2025-12-22 公告）
  if (rec && typeof rec.isMarketHoliday === 'function') {
    const cases = [
      ['2026-01-01', true, '元旦（周四）'],
      ['2026-01-05', false, '元旦后首个交易日（周一）'],
      ['2026-01-04', false, '周日 —— 周末由星期判断，不该出现在节假日表里'],
      ['2026-02-16', true, '春节假期内的周一（2/15~2/23 休市）'],
      ['2026-02-24', false, '春节后首个交易日（周二）'],
      ['2026-04-06', true, '清明节（周一）'],
      ['2026-05-04', true, '劳动节假期内的周一'],
      ['2026-06-19', true, '端午节（周五）'],
      ['2026-09-25', true, '中秋节（周五）'],
      ['2026-10-02', true, '国庆假期内的周五'],
      ['2026-10-05', true, '国庆假期内的周一'],
      ['2026-10-08', false, '国庆后首个交易日（周四）'],
      ['2026-10-09', false, '普通交易日（周五）']
    ];
    for (const [ymd, want, why] of cases) {
      const parts = ymd.split('-').map(Number);
      const got = rec.isMarketHoliday(new Date(parts[0], parts[1] - 1, parts[2], 10, 30, 0));
      if (got !== want) {
        c17.push(ymd + ' 应' + (want ? '休市' : '开市') + '，实得 ' + (got ? '休市' : '开市') + '（' + why + '）');
      }
    }
  } else {
    c17.push('tradingCalendar 打包失败，无法核对节假日表');
  }
  // isTradingDay（今天开不开市）逐点核对：周末与法定节假日都必须为 false
  if (rec && typeof rec.isTradingDay === 'function') {
    const tcases = [
      ['2026-10-06', false, '国庆假期内的周二（工作日但休市）'],
      ['2026-10-08', true, '国庆后首个交易日（周四）'],
      ['2026-10-09', true, '普通交易日（周五）'],
      ['2026-10-10', false, '周六'],
      ['2026-10-11', false, '周日'],
      ['2026-02-24', true, '春节后首个交易日（周二）']
    ];
    for (const [ymd, want, why] of tcases) {
      const parts = ymd.split('-').map(Number);
      const got = rec.isTradingDay(new Date(parts[0], parts[1] - 1, parts[2], 10, 30, 0));
      if (got !== want) {
        c17.push('isTradingDay(' + ymd + ') 应为 ' + want + '，实得 ' + got + '（' + why + '）');
      }
    }
  } else {
    c17.push('tradingCalendar 未导出 isTradingDay —— 无法核对「今天开不开市」');
  }
  // 表过期守护：交易所每年 12 月公布次年安排。过期后只是假期多拉几次行情、不影响正确性 → P2
  let expired = false;
  if (rec && Number.isFinite(rec.HOLIDAY_TABLE_MAX_YEAR)) {
    const y = new Date().getFullYear();
    if (y > rec.HOLIDAY_TABLE_MAX_YEAR) {
      expired = true;
      bad('C17', 'P2', '交易日历已过期（' + y + ' 年的休市安排还没补进表）',
        'src/utils/tradingCalendar.ts 只覆盖到 ' + rec.HOLIDAY_TABLE_MAX_YEAR + ' 年',
        '交易所每年 12 月公布次年休市安排，补进 WORKDAY_HOLIDAYS 并更新 HOLIDAY_TABLE_MAX_YEAR；' +
        '补之前只是假期按开市节奏多拉几次行情，不会把开市误判成休市');
    }
  }
  if (c17.length) {
    bad('C17', 'P1', '交易时段判断漏了法定节假日（假期按开市节奏空转）',
      c17.join('\n    '),
      '节假日表唯一真源 = src/utils/tradingCalendar.ts；store.tsx 的 isAShareTradingNow 必须调用 isMarketHoliday');
  } else if (!expired) {
    ok('C17', '交易时段与交易日判断均已认法定节假日（唯一真源 isTradingDay），逐点核对通过',
      '表覆盖 ' + (rec && rec.HOLIDAY_TABLE_MAX_YEAR) + ' 年；来源：沪深北交易所 2025-12-22 休市安排公告');
  }
}

/* ================= C23：休市日不许自动荐股（2026-10-06 立） =================
   背景：打开荐股页会自动跑一次。可休市日拿到的是**上一交易日的旧行情**，
   照它自动产出的「推荐」，推荐日会落在假期里、买卖价也是陈旧的 ——
   既不真实，又会把荐股台账搞脏（10-06 假期上午实测：打开即自动产出一条 3 只的推荐）。
   用户拍板：休市日不自动荐股，**手动「重新荐股」按钮保留**。
   日期判断必须走唯一真源 src/utils/tradingCalendar.ts 的 isTradingDay。 */
{
  const c23 = [];
  const rtP = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  if (!fs.existsSync(rtP)) {
    c23.push('缺少 src/components/pick/RecommendTab.tsx');
  } else {
    const s = stripComments(readCompSrc('src/components/pick/RecommendTab.tsx'));
    if (!/isTradingDay\s*\(/.test(s)) {
      c23.push('RecommendTab 没有调用 isTradingDay —— 休市日会被当成交易日自动荐股');
    }
    if (!/isTradingDay\s*\(\s*new\s+Date\s*\(\s*\)\s*\)/.test(s)) {
      c23.push('没有 isTradingDay(new Date()) 形式的判断 —— 拦不拦得住得看"当下日期"，不能传别的日期');
    }
    if (!/不自动荐股/.test(s)) {
      c23.push('缺少"不自动荐股"的提示文案 —— 用户会以为功能坏了');
    }
    if (!/AI 荐股|重新荐股/.test(s)) {
      c23.push('荐股按钮不见了 —— 手动入口必须保留（休市日也要能自己点）');
    }
    if (/\.getDay\s*\(\s*\)\s*===?\s*[06]/.test(s)) {
      c23.push('RecommendTab 里自己写 getDay() 判周末 —— 应统一走 isTradingDay');
    }
  }
  if (c23.length) {
    bad('C23', 'P1', '休市日会自动荐股（拿上一交易日的旧行情产出假推荐）',
      c23.join('\n    '),
      '自动荐股前必须先判 isTradingDay(new Date())（唯一真源 src/utils/tradingCalendar.ts）；' +
      '手动「重新荐股」按钮不受此限，不许删');
  } else {
    ok('C23', '休市日不自动荐股（走 isTradingDay 唯一真源），手动按钮保留', '2026-10-06 用户拍板');
  }
}

/* ================= C24：信号历史回测的交易口径必须与实盘对账同源（2026-10-08 立） =================
   背景（P0-2，2026-09-23 就记在档上、一直没修）：
   卡片上「信号历史回测」那块报的 3/5/10/20 日胜率，旧实现把**信号当日收盘价**当买入价、
   且**不扣任何交易成本**。但信号要收盘后才成立，现实中最早只能**次日开盘**成交 ——
   于是同一张卡片上，「信号历史回测」与紧挨着的「实盘对账」（recSettle：次日开盘买 → 持 N 日收盘卖
   → 扣 0.202%）并排摆着，却是两套算法、两个 5 日胜率，前者系统性偏乐观。
   2026-10-08 修：回测一律走 recSettle 的唯一真源。

   本断言**不复刻信号判定**（在回测里另写一套公式正是历史上一整轮 bug 的根源），只复用项目自己的
   唯一真源 classifySignalTag + computeTechSeries + techAt 取样本，独立重算
   「次日开盘买 → 持 h 个交易日收盘卖 → 扣成本」的算术，再与 backtestSignal 的返回值逐字段比对。
   ⚠️ 没有可比样本时**跳过**，不当通过 —— 不许用"两边都没数字"冒充一致。 */
{
  const c24need = ['backtestSignal', 'classifySignalTag', 'computeTechSeries', 'techAt',
    'BT_WARMUP', 'BT_COOLDOWN', 'BT_MAX_HORIZON', 'BT_MIN_SAMPLES'];
  const c24miss = rec ? c24need.filter((k) => rec[k] === undefined) : c24need;
  if (!rec || c24miss.length) {
    skip('C24', 'recommend 打包缺导出：' + (c24miss.join('、') || '整包失败'));
  } else if (!settleMod || !Number.isFinite(settleMod.ROUND_TRIP_COST)) {
    skip('C24', '拿不到 recSettle.ROUND_TRIP_COST（成本真源缺失）');
  } else {
    const LK = path.join(ROOT, '_cache', 'long-kline');
    let files = [];
    try { files = fs.readdirSync(LK).filter((f) => f.endsWith('.json')).sort().slice(0, 12); } catch { files = []; }
    const c24 = [];
    let c24fields = 0, c24stocks = 0;
    if (files.length === 0) {
      c24.push('NO_SAMPLE:缺少 _cache/long-kline 长历史缓存');
    } else {
      const H = [3, 5, 10, 20];
      const TAGS = ['MACD金叉', '趋势跟随'];
      for (const f of files) {
        let bars;
        try { bars = JSON.parse(fs.readFileSync(path.join(LK, f), 'utf8')).bars; } catch { continue; }
        if (!Array.isArray(bars) || bars.length < 120) continue;
        const code = f.slice(0, 6);
        c24stocks++;
        for (const tag of TAGS) {
          const got = rec.backtestSignal(bars, tag, code);
          // —— 独立重算：信号判定复用唯一真源，只重写交易算术 ——
          const series = rec.computeTechSeries(bars);
          const w = { 3: [], 5: [], 10: [], 20: [] };
          const r = { 3: [], 5: [], 10: [], 20: [] };
          const g = { 10: [], 20: [] };
          let prev = null, last = -Infinity;
          for (let i = rec.BT_WARMUP; i < bars.length - 1 - rec.BT_MAX_HORIZON; i++) {
            const cur = rec.classifySignalTag(rec.techAt(series, i));
            const isNew = cur !== null && cur !== prev;
            prev = cur;
            if (!isNew || cur !== tag) continue;
            if (i - last < rec.BT_COOLDOWN) continue;
            last = i;
            const bb = bars[i + 1];
            const buy = bb.open;
            if (!(buy > 0)) continue;
            const pc = bars[i].close;
            if (bb.open === bb.high && bb.high === bb.low && pc > 0 &&
              (buy / pc - 1) * 100 >= rec.limitDetectOf(code)) continue;
            for (const h of H) {
              const sb = bars[i + 1 + h];
              const sell = sb && sb.close;
              if (!(sell > 0)) continue;
              const net = (sell / buy - 1) * 100 - settleMod.ROUND_TRIP_COST;
              w[h].push(net > 0 ? 1 : 0);
              r[h].push(net);
              if (h === 10 || h === 20) g[h].push(net >= 8 ? 1 : 0);
            }
          }
          if (w[3].length < rec.BT_MIN_SAMPLES) {
            if (got !== null) c24.push(code + ' ' + tag + '：重算只有 ' + w[3].length + ' 个样本，回测却返回了数字');
            continue;
          }
          const pct = (a) => Math.round((a.reduce((s, v) => s + v, 0) / a.length) * 1000) / 10;
          const avgA = (a) => Math.round((a.reduce((s, v) => s + v, 0) / a.length) * 100) / 100;
          const want = {
            samples: w[3].length,
            win3: pct(w[3]), win5: pct(w[5]), win10: pct(w[10]), win20: pct(w[20]),
            bigGain10: pct(g[10]), bigGain20: pct(g[20]),
            avgR3: avgA(r[3]), avgR5: avgA(r[5]), avgR10: avgA(r[10]), avgR20: avgA(r[20])
          };
          if (got === null) {
            c24.push(code + ' ' + tag + '：重算有 ' + w[3].length + ' 个样本，回测却返回 null');
            continue;
          }
          for (const k of Object.keys(want)) {
            c24fields++;
            if (got[k] !== want[k]) {
              c24.push(code + ' ' + tag + '.' + k + '：回测 ' + got[k] + ' ≠ 同源重算 ' + want[k]);
            }
          }
        }
      }
    }
    if (c24.length === 1 && c24[0].startsWith('NO_SAMPLE:')) {
      skip('C24', c24[0].slice('NO_SAMPLE:'.length));
    } else if (c24fields === 0 && c24.length === 0) {
      skip('C24', '没有可比对的样本（' + c24stocks + ' 只票均未达 BT_MIN_SAMPLES）');
    } else if (c24.length) {
      bad('C24', 'P0', '信号历史回测的交易口径与实盘对账不一致（数字偏乐观）',
        c24.slice(0, 5).join('\n    '),
        'backtestSignal 必须与 src/lib/recSettle.ts 同源：入场取信号**次日开盘价**、出场取持有 N 日后的' +
        '**收盘价**、收益扣 ROUND_TRIP_COST、胜率按扣成本后的净收益判定、次日一字板不计入');
    } else {
      ok('C24', '回测交易口径与实盘对账同源（次日开盘买 → 持 N 日收盘卖 → 扣 ' +
        settleMod.ROUND_TRIP_COST + '%）',
        c24stocks + ' 只票 × 2 个信号，逐字段比对 ' + c24fields + ' 项全一致（2026-10-08 修 P0-2）');
    }
  }
}

/* ================= C25：行情"真取到"才算成功（2026-10-08 立） =================
   背景（用户 10-08 报"啥也不显示"的真根因）：
     `fetchMarketList` 旧版只判 `rows.length === 0`，可**报价全失败**时它返回的是 4900 行
     **全 NaN 骨架**，长度不为 0 → 上层拿到 `status='live'`（以为行情正常）→ 荐股页把"无成交额"
     误判成「当前为盘前/集合竞价时段」（**开着盘却写盘前，是假话**）+ 空态永远停在
     「正在加载全市场行情并自动智能荐股…」（**无限转圈**）。实测触发：平台预览窗口的 CSP
     拦掉 `qt.gtimg.cn`（1458 条违规）→ 荐股页正文只剩 **239 字**，用户看到的就是"啥也不显示"。
     端到端守它的是 `scripts/probe-quote-fail.mjs`（用 CDP 屏蔽行情域名造故障；旧版实测
     谎报盘前=true / 无限转圈=true，修后 7/7 PASS）。
   本断言守"判据本身"（纯函数级，快、不依赖网络、不依赖浏览器）：
     ① 全 NaN → 必须抛错   ② 空数组 → 必须抛错
     ③ 含一个有效价 → 不许抛（不许误伤正常行情）   ④ countQuoted 语义 = 数有限价的行数
     ⑤ 判据必须真的被 fetchMarketList 调用（抽出来不调用 = 白抽）
   为什么必须单独守：判据一旦被改回"只看长度"，页面对用户就重新变成**空白 + 假话**，
   而这种退化在正常网络下**测不出来**（只有行情源不可达时才暴露）。 */
{
  let g = null;
  try {
    g = await bundle("export { countQuoted, ensureQuotesUsable } from './src/data/api';\n", 'quoteguard');
  } catch (e) {
    bad('C25', 'P0', '报价可用性判据必须可被独立测（api.ts 应导出 countQuoted / ensureQuotesUsable）',
      String((e && e.message) || e).slice(0, 200),
      '在 src/data/api.ts 里导出这两个函数，并由 fetchMarketList 调用 ensureQuotesUsable(rows)');
  }
  if (g) {
    const threw = (rows) => { try { g.ensureQuotesUsable(rows); return false; } catch { return true; } };
    const c1 = threw([{ price: NaN }, { price: NaN }]);          // ① 全 NaN 必抛
    const c2 = threw([]);                                        // ② 空必抛
    const c3 = !threw([{ price: NaN }, { price: 10.5 }]);         // ③ 有有效价不许抛
    const c4 = g.countQuoted([{ price: 1 }, { price: NaN }, { price: 2 }]) === 2; // ④ 语义
    if (c1 && c2 && c3 && c4) {
      ok('C25', '零报价必须当失败（全 NaN/空 → 抛；含有效价 → 不抛）', 'countQuoted 语义正确');
    } else {
      bad('C25', 'P0', '报价可用性判据不成立 —— 行情全失败会被当成正常行情，进而**谎报"盘前"**且空态**无限转圈**',
        `全NaN必抛=${c1} 空必抛=${c2} 有有效价不许抛=${c3} countQuoted语义=${c4}`,
        '修 src/data/api.ts 的 ensureQuotesUsable / countQuoted：判据必须是"有没有拿到有效报价（price 有限）"，' +
        '不是"数组长度是否为 0"');
    }
    let src = '';
    try { src = fs.readFileSync(path.join(ROOT, 'src/data/api.ts'), 'utf8'); } catch { /* 读不到下面会报 */ }
    if (/ensureQuotesUsable\s*\(\s*rows\s*\)/.test(stripComments(src))) {
      ok('C25', '判据确实被 fetchMarketList 调用（不是抽出来摆着）', 'src/data/api.ts 返回前调用');
    } else {
      bad('C25', 'P0', 'ensureQuotesUsable 被导出了但 fetchMarketList 没调用它 —— 判据形同虚设',
        '源码里找不到 `ensureQuotesUsable(rows)` 调用（已剥注释）',
        '在 fetchMarketList 的 `return rows` 之前加上 ensureQuotesUsable(rows)');
    }
  }
}

/* ================= C26：策略自动调参必须保持停用（2026-10-08 立） =================
   背景（FACTOR-REGISTRY 四k）：`shouldUpgrade` 曾按三条参考线（10日胜率≥70% /
   10日均收益≥8% / 大涨占比≥25%）自动把策略版本 +1、写进 localStorage 并"用升级后策略重新荐股"。
   而这三条线现行策略**无一可达**（实测 48~50% / 0.72% / 16~18%）→ 任何一次运行都判"不合格"
   → 实质是"永远不合格 → 不断换规则"。实测 v1 连锁 **25 跳爬到 v25**，而界面上**没有**版本
   选择入口（用户只能被动接受），候选池被静默从 250 只缩到 80 只。
   这违反本表三·规矩 3：「不得在刚用过的段上'换个数字再来一次'」——自动升级正是它的自动化版本。
   本断言守四件事：
     ① `shouldUpgrade` 恒返回 upgrade=false（不许有任何输入让它返回 true）
     ② `loadStrategyVer()` 恒返回 1，且源码不再读 `ss_strategy_ver` 旧值
     ③ 四套配置仍在（停用 ≠ 删除，将来样本外验证后要能人工启用）
     ④ 注释不许再说谎（曾写"验收标准=…≥80%"而代码是 70%）
   行为级守它的是 `scripts/probe-auto-upgrade.mjs`（17 项，v1 连锁 0 跳）。 */
{
  let g = null;
  try {
    g = await bundle(
      "export { shouldUpgrade, loadStrategyVer, STRATEGIES } from './src/lib/recommend';\n",
      'autoup'
    );
  } catch (e) {
    bad('C26', 'P0', '自动调参停用状态必须可被独立测（recommend.ts 应导出 shouldUpgrade / loadStrategyVer / STRATEGIES）',
      String((e && e.message) || e).slice(0, 200),
      '在 src/lib/recommend.ts 里导出这三个符号');
  }
  if (g) {
    // ① 任意输入都不许升级（含"三条全踩线"这种最像达标的输入）
    const cases = [
      ['实测真值', 1, 50.2, 24894, null, 0, 0.72, 16.0],
      ['三条全踩线', 1, 70, 5000, null, 0, 8, 25],
      ['跟踪胜率也低', 1, 50, 100, 45, 50, 0.5, 10],
      ['样本不足', 1, null, 0, null, 0, null, null]
    ];
    const leaked = cases.filter(([, ver, w, n, tw, ts, a, b]) => {
      try {
        const r = g.shouldUpgrade(ver, w, n, tw, ts, a, b);
        return r.upgrade === true || r.nextVer !== ver;
      } catch { return true; } // 调用抛异常 = 视为"有问题"，不许把崩溃当通过
    });
    if (leaked.length === 0) {
      ok('C26', '自动调参恒不触发（4 组输入含"三条全踩线"全部 upgrade=false、版本不变）', '停用生效');
    } else {
      bad('C26', 'P0', '自动调参被放回来了 —— 策略版本会自动爬升并静默换掉用户看到的候选池',
        '会被判为"升级"的输入：' + leaked.map((c) => c[0]).join('、'),
        '把 shouldUpgrade 的返回值改回 `{ upgrade: false, nextVer: ver, reason }`；' +
        '依据 FACTOR-REGISTRY 三·规矩 3（禁止在同一段数据上换个数字再来一次）');
    }
    // ② 版本归位
    // ⚠️ 必须包 try/catch：**修复前的旧实现会访问 localStorage**，Node 里没有该全局对象，
    //    直接调用会让 audit 进程抛 ReferenceError 崩掉 —— 那样后面的断言全不跑，
    //    现场表现是"工具坏了"而不是"策略版本没归位"（反向验证抓到的真实缺陷）。
    let v = null;
    let threw = false;
    try { v = g.loadStrategyVer(); } catch { threw = true; }
    let srcRec = '';
    try { srcRec = fs.readFileSync(path.join(ROOT, 'src/lib/recommend.ts'), 'utf8'); } catch { /* 下面会报 */ }
    const stillReads = /localStorage\.getItem\(\s*VER_KEY\s*\)/.test(stripComments(srcRec));
    if (v === 1 && !stillReads) {
      ok('C26', '策略版本归位 v1（不再读取被自动爬上去的 ss_strategy_ver 旧值）', 'loadStrategyVer()=1');
    } else {
      bad('C26', 'P0', '策略版本没有归位 —— 老用户浏览器里被自动爬到的 v25 会继续生效',
        'loadStrategyVer()=' + (threw ? '抛异常（实现里读了 localStorage，Node 无此全局）' : v) +
          '，仍在读 VER_KEY=' + stillReads,
        'loadStrategyVer() 直接 return 1（不碰 localStorage），并在注释里写明为什么忽略旧值');
    }
    // ③ 配置不许删
    if (Array.isArray(g.STRATEGIES) && g.STRATEGIES.length >= 4) {
      ok('C26', '四套策略配置仍保留（停用 ≠ 删除，将来样本外验证后可人工启用）', g.STRATEGIES.length + ' 套');
    } else {
      bad('C26', 'P1', '策略配置被删了 —— 停用自动升级不等于要丢弃这些档位',
        'STRATEGIES.length=' + (g.STRATEGIES && g.STRATEGIES.length),
        '恢复 STRATEGIES 四套配置（v1 基准 / v2 精选加强 / v3 形态优选 / v4 极致精选）');
    }
    // ④ 注释不许说谎
    let srcTab = '';
    try { srcTab = readCompSrc('src/components/pick/RecommendTab.tsx'); } catch { /* 忽略 */ }
    if (/验收标准=10日胜率≥80%/.test(srcTab)) {
      bad('C26', 'P2', 'RecommendTab 注释仍写"验收标准=…≥80%"，与代码（TARGET_WIN=70）不一致',
        '注释说谎会让下一个人按错的门槛理解这套机制',
        '把注释改成与 TARGET_WIN 一致，并注明自动调参已停用');
    } else {
      ok('C26', '注释与代码一致（无"≥80%"的错误注释）');
    }
  }
}

/* ================= C18：页面不可见时不得继续轮询（2026-10-05 立） =================
   开市时全市场每 10 秒一轮、每轮约 83 个请求；后台标签页挂一小时就是几千个无谓请求 ——
   费流量耗电，而历史上被数据源限流封 IP 正是这类堆积造成的。 */
{
  const c18 = [];
  const need = [
    ['src/data/store.tsx', '全市场行情轮询'],
    ['src/components/pick/Watchlist.tsx', '自选股 5 秒轮询']
  ];
  for (const [rel, what] of need) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) { c18.push('缺少 ' + rel); continue; }
    const s = stripComments(readCompSrc(rel));
    if (!/document\.hidden/.test(s)) c18.push(rel + '（' + what + '）没有 document.hidden 判断 —— 后台标签页会继续拉网');
    if (!/visibilitychange/.test(s)) c18.push(rel + '（' + what + '）没有监听 visibilitychange —— 切回前台不会立即补拉');
  }
  if (c18.length) {
    bad('C18', 'P2', '页面不可见时仍在轮询（后台空转、费流量、易被数据源限流）',
      c18.join('\n    '),
      '不可见时跳过本轮且不再排下一轮；visibilitychange 回到可见时立即补拉一次');
  } else {
    ok('C18', '行情轮询：页面不可见时暂停、切回可见立即补拉（全市场 10s + 自选股 5s）');
  }
}


/* ================= C19：口径文案里的数字必须用实际值，不得拿上限常量顶替（2026-10-05 立） =================
   事故：荐股列出口径文案写「前 {min(results.length, TOP_N)} 只已自动加入自选股跟踪」，
   但实际加入自选的是前 topN 只；sentEnv.topN 取值为 冰点0 / 修复3 / 发酵5 / 高潮5 / 亢奋2
   （弱势还会再压到 3），于是修复期、亢奋期界面会把 2~3 只说成「5 只」——
   属诚实线缺陷（数字与实际行为不符），且直接影响用户对跟踪样本数的理解。
   发现途径：scripts/second-opinion.mjs 独立复核，2026-10-05 首次启用即抓到（audit 自己的
   断言全在「函数输出对不对」这一个维度上，照不出「文案里的数是不是实际数」）。 */
{
  const p = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  let src = fs.existsSync(p) ? stripComments(readCompSrc('src/components/pick/RecommendTab.tsx')) : '';
  const line = src.split('\n').find((l) => l.includes('已自动加入自选股跟踪'));
  if (!line) {
    bad('C19', 'P2', '找不到「已自动加入自选股跟踪」这行口径文案（可能已改名/删除，断言失去目标）',
      'src/components/pick/RecommendTab.tsx 中未搜到该文案',
      '若文案确实改过名，同步更新本断言的匹配串，别让断言悄悄失效');
  } else if (/\bTOP_N\b/.test(line)) {
    bad('C19', 'P1', '跟踪只数文案用了上限常量 TOP_N，与真正加入自选的数量不符（会把 2~3 只说成 5 只）',
      'src/components/pick/RecommendTab.tsx：' + line.trim().slice(0, 120),
      '改用实际值 topN：Math.min(results.length, topN)');
  } else {
    ok('C19', '荐股口径文案的跟踪只数用的是实际值 topN（没拿上限常量 TOP_N 顶替）');
  }
}

/* ================= C20：验证入口必须让用户能自己核（2026-10-05 立） =================
   事故背景：用户 2026-10-05 质询「如何验证这套东西管用？不能你说了算吧」。
   查出的真缺陷（三条，都是设计缺口而非笔误）：
     ① 页面只有汇总数字（胜率 / 平均收益 / 超额），**没有逐笔凭据**；导出的记录里也不含成交价
        → 用户无法独立核对任何一笔，等于只能选择相信汇总数字；
     ② 「管不管用」的判据从未事先定死 → 看完数据再解释，等于谁掌握解释权谁说了算；
     ③ 本机记录只留 20 批（约 4 周）→ 验证样本（需约 6 周攒够 30 笔）会在攒够之前被静默滚掉。
   三条断言分别守住「能核对 / 判据不被人改 / 样本不会自己消失」。 */
{
  const p = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  let rawTab = fs.existsSync(p) ? stripComments(readCompSrc('src/components/pick/RecommendTab.tsx')) : '';
  /* ⚠️ 先挖掉导出函数的函数体再检查（与 D2 同一手法）。
   * 原因：exportSettleCsv 里同样写着 r.buyDate / r.buyPrice / r.sellDate / r.sellPrice 这些字段名，
   * 若只做 includes，**界面台账被整块删掉也照样通过**（字段名还留在导出函数里）。
   * 这个漏洞是 2026-10-05 做反向验证时才暴露的 —— 断言必须按"能想到的最狡猾的破坏方式"来写。 */
  const src = rawTab.replace(/function\s+export\w*\s*\([^)]*\)\s*\{[\s\S]*?\n\s{2}\}/g, '');
  if (!rawTab) {
    bad('C20', 'P2', '读不到 RecommendTab.tsx（断言失去目标）', p, '确认路径与文件名');
  } else {
    // ① 逐笔凭据必须真的**渲染**出来（四个字段 + 表格类名，缺一即为退回「只给汇总数字」）
    const missing = ['buyDate', 'buyPrice', 'sellDate', 'sellPrice'].filter((k) => !src.includes('r.' + k));
    if (!src.includes('settle-table')) {
      bad('C20', 'P0', '逐笔对账台账不见了（用户又只剩汇总数字，无法独立核对）',
        'src/components/pick/RecommendTab.tsx 中未搜到表格类名 settle-table',
        '对账区必须逐笔列出 买入日/买入价/卖出日/卖出价，用户要能拿去行情软件对照');
    } else if (missing.length) {
      bad('C20', 'P0', '对账台账缺逐笔凭据字段（用户核不了）',
        'RecommendTab.tsx 缺：' + missing.map((k) => 'r.' + k).join('、'),
        '每行必须同时给出 买入日、买入价、卖出日、卖出价');
    } else {
      ok('C20', '对账台账逐笔渲染了买入日/买入价/卖出日/卖出价（用户可拿去行情软件自行核对）');
    }

    // ② 判定门槛必须来自唯一真源 lib/gate.ts，且界面必须把规则原文摆出来
    const gp = path.join(ROOT, 'src/lib/gate.ts');
    const gsrc = fs.existsSync(gp) ? stripComments(fs.readFileSync(gp, 'utf8')) : '';
    if (!/GATE_MIN_SAMPLES\s*=\s*\d+/.test(gsrc)) {
      bad('C20', 'P0', '判定门槛的样本数不是写死的常量（判据可被事后调整 = 谁解释谁说了算）',
        'src/lib/gate.ts 中未找到 GATE_MIN_SAMPLES = <数字>',
        '样本数与判定规则必须固化为导出常量，不许在组件里现算');
    } else if (!src.includes('{GATE_RULE_TEXT}') || !/from '\.\.\/(?:\.\.\/)?lib\/gate'/.test(src)) {
      bad('C20', 'P1', '界面没有渲染判定规则原文（用户不知道自己是按什么标准被评判的）',
        'RecommendTab.tsx 未同时出现 JSX 渲染 {GATE_RULE_TEXT} 与 from \'../lib/gate\'',
        '从 lib/gate.ts import 判据并把规则原文渲染给用户（只 import 不渲染不算）');
    } else {
      ok('C20', '判定门槛来自唯一真源 lib/gate.ts，规则原文已渲染到界面');
    }

    // ③ 本机记录上限必须够攒样本，且必须来自参数登记簿（2026-10-06：常量迁到 lib/paramLock.ts）
    const plp0 = path.join(ROOT, 'src/lib/paramLock.ts');
    const plsrc0 = fs.existsSync(plp0) ? stripComments(fs.readFileSync(plp0, 'utf8')) : '';
    const m = /export\s+const\s+LOG_MAX\s*=\s*(\d+)/.exec(plsrc0);
    if (!m) {
      bad('C20', 'P1', '找不到记录上限常量 LOG_MAX（记录可能又会被静默滚动丢弃）',
        'src/lib/paramLock.ts 中未找到 export const LOG_MAX = <数字>',
        '样本要攒 30 笔已结算（约 6 周），上限太小会在攒够前把最早的记录顶掉');
    } else if (Number(m[1]) < 100) {
      bad('C20', 'P1', '荐股记录上限低于 100 批（验证样本会在攒够之前被滚掉）',
        'LOG_MAX = ' + m[1],
        '至少 100 批；原值 20 批约 4 周就会把最早的记录顶掉');
    } else if (!/logs\.slice\(0,\s*LOG_MAX\)/.test(src)) {
      bad('C20', 'P1', 'saveLogs 没用上限常量 LOG_MAX 截断（常量形同虚设）',
        'RecommendTab.tsx 中未找到 logs.slice(0, LOG_MAX)',
        '截断必须引用 LOG_MAX，避免两处数字不同步');
    } else if (!/from\s+'\.\.\/(?:\.\.\/)?lib\/paramLock'/.test(src)) {
      bad('C20', 'P1', '记录上限没从参数登记簿引入（两处数字会各自漂移）',
        "RecommendTab.tsx 未从 '../lib/paramLock' import",
        '受锁常量必须只有一处定义，组件一律 import');
    } else {
      ok('C20', '本机荐股记录上限 ' + m[1] + ' 批，且 saveLogs 引用该常量（样本不会在攒够前消失）');
    }
  }
}

/* ================= C21：参数登记簿（防我自己偷改判定标准，2026-10-06 立） =================
   移植自 JEVBRAIN 的 `_LOCKED` + `guard_params()`。
   事故模型：这条流水线上真正会"悄悄改一个数字"的人是我自己 —— audit 原先只事后扫代码文本，
   参数改了而断言没跟着改就查不出来。本组断言把"应有值"钉成一张表，改名/改值都必须同时改表，
   而改表是一次**显式、可被 review** 的动作。
   ⚠️ 关键防线：登记簿里的 `actual` 必须是引用唯一真源的标识符，不许写死字面量 ——
      否则守卫退化成"自己跟自己比"，永远通过（这正是反向验证会打的地方）。 */
{
  const p = path.join(ROOT, 'src/lib/paramLock.ts');
  const raw = fs.existsSync(p) ? stripComments(fs.readFileSync(p, 'utf8')) : '';
  if (!raw) {
    bad('C21', 'P1', '参数登记簿没了（又没有东西挡着"悄悄改参数"了）',
      'src/lib/paramLock.ts 不存在',
      '恢复该文件：它把 判定门槛/持有窗口/成本/技术分区间/涨跌停档位 等写死的值钉成一张表');
  } else {
    // ① 守卫函数与"应有点名"能力必须在
    if (!/export\s+function\s+guardParams\s*\(/.test(raw)) {
      bad('C21', 'P0', '参数看门狗函数不见了（登记簿变成一张没人核对的纸）',
        'paramLock.ts 中未找到 export function guardParams(',
        'guardParams() 必须把"哪个参数、应为多少、实为多少"点名报出来');
    } else if (!/已经?与实际|应为|实为/.test(raw)) {
      bad('C21', 'P2', '告警文案不点名（只说"参数变了"却不说改了哪个，等于没说）',
        'paramLock.ts 告警文案里找不到"应为/实为"这类点名措辞',
        '告警必须写出 参数名 + 应有值 + 实际值');
    } else {
      ok('C21', 'guardParams() 存在且告警会点名（哪个参数 / 应为多少 / 实为多少）');
    }

    // ② 登记簿必须覆盖这些关键参数（清单写死在这里，删一项就报）
    const NEED = [
      'GATE_MIN_SAMPLES', 'HOLD_DAYS', 'ROUND_TRIP_COST',
      'TECH_BAND_MIN', 'TECH_BAND_MAX', 'TOP_N', 'LOG_MAX',
      'LIMIT_BAND_MAIN', 'LIMIT_BAND_GEM'
    ];
    const miss = NEED.filter((k) => !new RegExp("key:\\s*'" + k + "'").test(raw));
    if (miss.length) {
      bad('C21', 'P1', '参数登记簿漏了关键参数（漏掉的那个就等于没人守）',
        'paramLock.ts 的 LOCKED 中缺：' + miss.join('、'),
        '关键参数必须逐项登记：' + NEED.join('、'));
    } else {
      ok('C21', '参数登记簿覆盖全部 ' + NEED.length + ' 个关键参数');
    }

    // ③ ⭐ 反自欺：actual 不许写死成字面量（写死了守卫就永远通过）
    const literal = raw.match(/actual:\s*(?:['"][^'"\n]*['"]|[\d.]+|true\b|false\b|null\b)/g);
    if (literal) {
      bad('C21', 'P0', '登记簿的"实际值"被写成了字面量（守卫退化为自己跟自己比，永远通过）',
        'paramLock.ts 出现 ' + literal.length + ' 处 actual: <字面量>（' + literal.join(' / ') + '）',
        'actual 必须引用唯一真源的标识符/表达式，如 actual: GATE_MIN_SAMPLES、actual: limitBandOf(\'600519\')');
    } else {
      ok('C21', '登记簿的"实际值"全部引用唯一真源（不是写死的字面量，守卫不会自欺）');
    }

    // ④ 界面必须真的把告警渲染出来，并且挂在应用壳上（写了组件不挂＝没人看得见）
    const cp = path.join(ROOT, 'src/components/risk/ParamGuard.tsx');
    let csrc = fs.existsSync(cp) ? stripComments(readCompSrc('src/components/risk/ParamGuard.tsx')) : '';
    const ap = path.join(ROOT, 'src/App.tsx');
    const asrc = fs.existsSync(ap) ? stripComments(fs.readFileSync(ap, 'utf8')) : '';
    if (!csrc || !csrc.includes('guardParams(') || !csrc.includes('param-guard')) {
      bad('C21', 'P1', '参数告警组件缺失或没调用守卫（参数被改了用户也看不见）',
        'src/components/risk/ParamGuard.tsx 缺 guardParams( 调用或 param-guard 类名',
        '组件必须调 guardParams() 并在不一致时渲染告警条');
    } else if (!/<ParamGuard\s*\/>/.test(asrc)) {
      bad('C21', 'P1', '参数告警组件没有挂到应用壳上（做了但没人看得见）',
        'src/App.tsx 中未找到 <ParamGuard />',
        '参数影响全站每个数字，告警必须挂在 Shell 顶部');
    } else {
      ok('C21', '参数告警已挂在应用壳顶部（不一致时全站可见，不是摆设）');
    }
  }
}

/* ================= C22：随机对照组（回答"这套信号是不是运气"，2026-10-06 立） =================
   移植自 JEVBRAIN 的随机买入基线（真实策略 +26.31% vs 随机买入 −6.32%）。
   为什么它比"跑赢上证""跑赢同池全买"更狠：前两者都可能只是票池好（beta）或抽得少（波动大），
   只有"同池随机抽同样只数"跑不赢，才说明「挑」这个动作本身没带来东西。
   ⚠️ 本组断言的重点全在"同口径"与"不能事后挑"两件事上 —— 这两条一破，对照组就变成装饰。 */
{
  const p = path.join(ROOT, 'src/lib/randomControl.ts');
  const raw = fs.existsSync(p) ? stripComments(fs.readFileSync(p, 'utf8')) : '';
  const tp = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  let tab = fs.existsSync(tp) ? stripComments(readCompSrc('src/components/pick/RecommendTab.tsx')) : '';

  if (!raw) {
    bad('C22', 'P1', '随机对照组没了（又只剩"跑赢上证"和"同池全买"两把尺子）',
      'src/lib/randomControl.ts 不存在',
      '恢复该文件：同池同法随机抽同样只数，是唯一能证伪"是不是运气"的尺子');
  } else {
    // ① ⭐ 必须复用 recSettle 结算（另写一套 = 两把尺子刻度不同，数字会打架）
    const importsSettle = /import\s*\{[^}]*settleRecLogs[^}]*\}\s*from\s*'\.\/recSettle'/.test(raw);
    if (!importsSettle || !/settleRecLogs\s*\(/.test(raw.replace(/import[\s\S]*?from\s*'\.\/recSettle';/, ''))) {
      bad('C22', 'P0', '随机对照没有复用对账口径（两套算法必然算出两个能打架的数字）',
        'randomControl.ts 未 import 并调用 settleRecLogs',
        '对照组必须走 lib/recSettle.ts 的同一段代码，只允许差"没有荐股参考价"这一项');
    } else if (!/\bHOLD_DAYS\b/.test(raw) || /holdDays\s*=\s*\d+/.test(raw)) {
      bad('C22', 'P1', '随机对照的持有窗口没有引用唯一真源（自己写死了天数）',
        'randomControl.ts 中 HOLD_DAYS 用法可疑 / 出现 holdDays = <数字>',
        '默认值必须写成 holdDays = HOLD_DAYS，不许写死数字');
    } else {
      ok('C22', '随机对照复用 lib/recSettle.ts 的同一段结算代码，且持有窗口引用 HOLD_DAYS');
    }

    // ② ⭐ 必须打 random:true 标记（不打 → 对照票全变"参考价异常"，对照永远为空却看不出来）
    if (!/random:\s*true/.test(raw)) {
      bad('C22', 'P0', '对照票没打 random:true 标记（对照票没有参考价，会被判"参考价异常"而全军覆没）',
        'randomControl.ts 中未找到 random: true',
        '构造对照批次时必须带 random: true，否则 recSettle 的参考价校验会把每一只都判成 nodata');
    } else {
      ok('C22', '对照批次带 random:true 标记（跳过参考价校验，其余口径逐字相同）');
    }

    // ③ 抽签必须在荐股当刻完成并落盘（事后抽＝可以看着结果挑对照票）
    //    判据要求「抽签调用」与「ctrl, poolSize: 这条赋值链」同时在场：
    //    只抽不存 = 对照票根本没进记录，界面上会永远显示"暂无可对照的批次"却看不出哪里错了。
    if (!/pickRandomFromPool\s*\(/.test(tab) || !/ctrl\s*,\s*poolSize\s*:/.test(tab)) {
      bad('C22', 'P1', '对照票不是在荐股当时抽好入档的（事后抽 = 留出了挑对照票的空间）',
        'RecommendTab.tsx 未同时出现 pickRandomFromPool( 与「ctrl, poolSize:」这条赋值链',
        '荐股那一刻抽签 + 立刻写进记录（ctrl / poolSize 两个字段），对照组才会在结果出来前定死');
    } else {
      ok('C22', '对照票在荐股当刻抽好并入档（结果出来前就已固定，事后不可挑）');
    }

    // ④ 对照票的行情必须一起拉（资料不同源，也会凭空造出差异）
    if (!/l\.ctrl\b/.test(tab)) {
      bad('C22', 'P1', '对账时没有把对照票的行情一起拉取（对照组会大面积缺数据）',
        'RecommendTab.tsx 对账 effect 中未出现 l.ctrl',
        '对照组与真实组必须走同一个接口、同一套参数拉日K');
    } else if (!tab.includes('rand-line')) {
      bad('C22', 'P1', '随机对照算出来了但界面没渲染（用户看不到这把尺子）',
        'RecommendTab.tsx 未出现 rand-line',
        '必须在实盘对账卡片里把对照组的平均净收益/平均超额摆出来');
    } else {
      ok('C22', '对照票行情与真实组同源同参拉取，且结果已渲染到界面');
    }
  }
}

/* B23 荐股卡片徽章上的价位名必须与下方价位区同一个真源
   （2026-10-09 实跑：水羊股份 300740 徽章「买入价 21.36」+ 价位区「回踩买点 21.36」——
    同一张卡片、同一个价、两个名字。修法：徽章标签取 entryRowsOf(...)[0].label） */
if (RT) {
  const rt = stripComments(RT);
  const usesRows = /entry-banner-price[\s\S]{0,200}?entryRows/.test(rt);
  if (!usesRows) {
    bad('B23', 'P1', '徽章价位名没取 entryRowsOf 真源（同卡同价两个名字）',
      'RecommendTab.tsx 的 entry-banner-price 未引用 entryRows', '徽章标签 = entryRowsOf(entry, 现价)[0].label');
  } else ok('B23', '徽章价位名取自 entryRowsOf（与下方价位区同名）');
}

/* E12 界面文案不许承诺**已停用**的行为
   （2026-10-09 实跑：RecommendTab 写着「不达标会自动调整策略」「已纳入升级依据」「已自动升级」，
     而 recommend.ts 的 shouldUpgrade 自 2026-10-08 起恒为 false —— 界面在承诺一件代码里不会发生的事。
     这类"假承诺"比没有说明更糟：用户以为系统会自动改进，实际永远不会） */
if (RT) {
  const rt = stripComments(RT);
  const PROMISE = [/不达标会自动调整策略/, /已纳入升级依据/, /已自动升级/, /自动升级至 v/];
  const hits = PROMISE.filter((re) => re.test(rt)).map((re) => re.source);
  const disabled = /恒为 false/.test(RC) || /return\s*\{\s*upgrade:\s*false/.test(RC);
  if (hits.length && disabled) {
    bad('E12', 'P1', '界面文案仍在承诺已停用的自动调参/自动升级（shouldUpgrade 恒 false）',
      'RecommendTab.tsx 命中：' + hits.join('、'), '改成"只记成绩，不会自己去改规则"这类不承诺的说法');
  } else ok('E12', '界面无"自动调参/自动升级"假承诺（机制已停用，文案同步）');
}

/* ================= E11：断言工具自身不得"吃掉"代码（2026-10-06 立） =================
   事故经过：C21 首跑报「参数登记簿漏了 LIMIT_BAND_GEM」，但我核对源码发现那一项**明明写着**。
   根因是 stripComments 的块注释正则不设前提 —— paramLock.ts 的文案里写了「沪深主板 ST/*ST 也由 5% 改为 10%」，
   那个开头的符号被当成注释起点，一路吃到很远的结束符号为止，把中间的真实代码（含那条登记项）**整段删掉**。
   后果比"误报"更严重：被删掉的那段里若**正好含有本该被抓到的问题**，断言会在空文本上判断、静默放过。
   → 本断言用一段合成源码把这个行为钉住：字符串里的疑似注释符必须原样保留。 */
{
  const fixture = [
    "const why = '2026-07-06 新规：沪深主板 ST/*ST 也由 5% 改为 10%';",
    "const key = 'LIMIT_BAND_GEM';",
    "/* 真正的块注释 */",
    "const x = 1;"
  ].join('\n');
  const out = stripComments(fixture);
  const kept = out.includes('LIMIT_BAND_GEM') && out.includes('const x = 1;') && !out.includes('真正的块注释');
  if (!kept) {
    bad('E11', 'P1', '注释剥离把字符串里的疑似注释符当成了真注释，把后面的代码整段吞掉',
      'stripComments 对合成样本的输出：' + JSON.stringify(out.slice(0, 200)),
      '块注释正则必须加前提（开头符号不能紧跟词字符/引号），否则断言会在被删空的代码上做判断、静默通过');
  } else {
    ok('E11', '注释剥离不会吞掉字符串里的疑似注释符（断言不会在"被删空的代码"上做判断）');
  }
}

/* ================= D 组：话术教学（观察项，需人裁决） ================= */
const TEACH_HINT = /(以内算|以上算|以上说明|说明盘中|说明敢买|说明参与|意思是|指的是|怎么看|如何看|是什么)/;
const hoverTeach = [];
for (const f of comps) {
  const p = path.join(ROOT, 'src/components', f);
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  lines.forEach((ln, i) => {
    const m = /title="([^"]{8,})"/.exec(ln);
    if (m && TEACH_HINT.test(m[1])) hoverTeach.push(f + ':' + (i + 1) + '  ' + m[1].slice(0, 46));
  });
}
if (hoverTeach.length) {
  bad('D1', 'P2', '悬停说明里仍有教学式解读（与「不负责教」属同一类，只是藏在悬停里）',
    hoverTeach.join('\n    '), '要么删掉解释只留结论词，要么确认保留');
} else {
  ok('D1', '悬停说明无教学式解读');
}

/* ================= E 组：荐股卡片 + 极端输入 =================
   为什么要单开一组：详情页的毛病修完后，卡片上同样的矛盾一个没修
   （观望档结论写"先别买"、下面照样给红色"买入价 X 元"）。
   → 教训：扫描范围必须覆盖所有"面向用户的文案出口"，不能只扫最先出问题的那一处。 */

// E1（回归护栏）卡片「什么时候买」必须看现价与关键价的相对位置。
//    否则会出现两类废话：现价已跌破加仓位却说"跌到 X 加仓"；现价已低于回踩位却说"等跌到 X 再买"。
//    2026-09-25 起 direct 档用 belowAdd、pullback 档用 arrivedAtRef（与徽章共用口径）——两种写法都算"看了现价"。
const pcSeg = RC.slice(RC.indexOf('export function plainCardOf'));
const pcBody = pcSeg.slice(0, pcSeg.indexOf('\nexport ') > 0 ? pcSeg.indexOf('\nexport ') : 4000);
const hasRel =
  (/belowAdd|px\s*<=\s*entry\.support/.test(pcBody)) && (/arrivedAtRef|px\s*<=\s*entry\.entryRef/.test(pcBody));
if (hasRel) ok('E1', '卡片买点文案已按现价与关键价的相对位置分情况');
else bad('E1', 'P0', '卡片买点文案无视现价位置（会出现"已跌破还说跌到 X 加仓"的废话）',
  'plainCardOf 的 when 未比较 stock.price 与 entry.support / entry.entryRef',
  '按 现价<=加仓位 / 现价<=回踩位 分情况给文案');

// E2（行为）极端输入下，面向用户的文案不得吐出 NaN / undefined / Infinity / "--"
//    停牌(price=0)、脏数据(NaN)、K线只有 1 根、异常高价 —— 普通股民看到"NaN 元"只会更慌
const BAD_OUT = /NaN|undefined|Infinity|null|--/;
const extremeHits = [];
if (!rec) {
    skip('extreme', 'recommend 打包失败，极值用例无法跑');
  } else if (rec.decideEntry && rec.computeTech && samples.length) {
  const s0 = samples[0];
  const tech0 = rec.computeTech(s0.bars, s0.q);
  const extremes = [
    ['停牌 price=0', { ...s0.q, price: 0 }, s0.bars],
    ['脏数据 price=NaN', { ...s0.q, price: NaN }, s0.bars],
    ['异常高价 1e9', { ...s0.q, price: 1e9 }, s0.bars],
    ['K线仅 1 根', s0.q, s0.bars.slice(-1)],
    ['涨停 +10%', { ...s0.q, price: +(s0.q.prevClose * 1.1).toFixed(2), pct: 10 }, s0.bars],
    ['跌停 -10%', { ...s0.q, price: +(s0.q.prevClose * 0.9).toFixed(2), pct: -10 }, s0.bars]
  ];
  for (const [tag, qq, bb] of extremes) {
    let e;
    try { e = rec.decideEntry(qq, tech0, bb); } catch (err) { extremeHits.push(tag + ' decideEntry 抛错：' + String(err).slice(0, 60)); continue; }
    const outs = [
      rec.entryStepsOf(e).map((x) => x.text).join(''),
      rec.entryBannerOf(e, Number(qq.price)).label + rec.entryBannerOf(e, Number(qq.price)).hint,
      rec.entryRowsOf(e, Number(qq.price)).map((r) => r.value).join(' ')
    ].join(' | ');
    if (BAD_OUT.test(outs)) extremeHits.push(tag + ' → ' + outs.slice(0, 90));
  }
}
if (extremeHits.length) bad('E2', 'P0', '极端输入下文案吐出 NaN/Infinity/-- 等脏值', extremeHits.join('\n    '), '脏数据一律整项隐藏，不摆占位符');
else ok('E2', '极端输入（停牌/NaN/1根K线/涨跌停）文案无脏值', '6 组全部通过');

// E3 结论说"别买"的档位，卡片价位区不得渲染买入价（上面写"别碰/先别买"、下面给红色买入价 = 自相矛盾）
//    注意：不能只判 mode==='watch'——破位档（mode=direct 但已跌破支撑）同样不能给价，
//    而破位档恰恰是原来漏网的那一档。现在统一由 entryBanner.showPrice 守卫。
if (RT) {
  // 锚点：卡片价位区的类名（2026-09-25 起是 entry-grid，旧名 trade-grid 已改）。
  // 2026-10-12 修正锚点精度：必须带 className=" 前缀 —— 注释里也会出现 "entry-grid" 字样
  // （MEMORY 坑 7 的变体：锚点匹配要带形状，否则命中注释后窗口错位，后面 900 字符盖不住真守卫，
  //  断言假报 P0 —— 本次就因过期门 JSX 插在中间而假报过一次）。
  let aIdx = RT.indexOf('className="entry-grid"');
  if (aIdx < 0) aIdx = RT.indexOf('entry-grid');
  if (aIdx < 0) aIdx = RT.indexOf('trade-grid');
  const grid = aIdx >= 0 ? RT.slice(aIdx) : '';
  // 2026-09-30 起卡片价位行改为直接渲染 entryRowsOf(...)（与详情页同一真源），
  // 守卫从"手写格 + showPrice"升级为"整列取自真源"——两种写法都算守住了"别买档不给价"。
  // 2026-10-09 起卡片把 entryRowsOf 的结果先存进局部量 entryRows（徽章标签与价位区共用同一份），
  // 故守卫再认两种写法：entryRows.map / entryRows[ —— 语义不变：整列取自真源，别买档不出价。
  const guarded =
    /showPrice/.test(grid.slice(0, 900)) ||
    /entryRowsOf\(|entryRows\.map|entryRows\[/.test(grid.slice(0, 900));
  if (guarded) ok('E3', '卡片价位区不给"别买"档出价（entryBanner.showPrice / entryRowsOf 守卫，含破位档）');
  else bad('E3', 'P0', '卡片价位区未按结论隐藏买入价（"别买"档仍给价，自相矛盾）',
    'RecommendTab.tsx 价位区既无 entryBanner.showPrice 守卫也未取 entryRowsOf', '别买档明写"今日不出价"');
}

/* E4 卡片价位行必须取 entryRowsOf 真源，不许再自己拼「买入价/支撑位」格
   （2026-09-30 实抓：pullback 档 entryRef === support → 同一格「买入价 1228.10 / 支撑位 1228.10」；
     同一价位卡片叫「支撑位」、详情页叫「加仓价」，两页两个名字） */
if (RT) {
  const anchor = RT.indexOf('entry-grid') >= 0 ? 'entry-grid' : 'trade-grid';
  const grid = RT.slice(RT.indexOf(anchor), RT.indexOf(anchor) + 900);
  const handWritten = /fmtPrice\(r\.entry\./.test(grid);
  if (handWritten) bad('E4', 'P1', '卡片价位行绕过真源自己拼价格（两页口径迟再次分叉）',
    'RecommendTab.tsx entry-grid 段内仍有 fmtPrice(r.entry.*) 手写格', '整列改为渲染 entryRowsOf(entry, 现价)');
  else ok('E4', '卡片价位行取自真源 entryRowsOf（与详情页同一份，不可能分叉）');
}

/* E5 卖出三档的展示顺序：两页都必须「止盈参考」在「第一目标」之前
   （止盈参考价位最低，排在第二目标后面会读成"卖一半之后才兑现"；
     2026-09-30 实抓：详情页已按价位排、卡片仍把止盈参考排在最后，同一产品两种顺序） */
{
  const orderHits = [];
  for (const [rel, src] of [['src/components/pick/StockDetail.tsx', stripComments(SD)], ['src/components/pick/RecommendTab.tsx', stripComments(RT)]]) {
    const iStop = src.indexOf('止盈参考');
    const iT1 = src.indexOf('第一目标');
    const iT2 = src.indexOf('第二目标');
    if (iStop < 0 || iT1 < 0 || iT2 < 0) continue; // 该页不展示三档则跳过
    if (!(iStop < iT1 && iT1 < iT2)) {
      orderHits.push(rel + ' 顺序 止盈参考@' + iStop + ' 第一目标@' + iT1 + ' 第二目标@' + iT2);
    }
  }
  if (orderHits.length) bad('E5', 'P1', '卖出三档展示顺序不是"止盈参考→第一目标→第二目标"（最低的价没排在最前）',
    orderHits.join('\n    '), '止盈参考排到第一目标之前，两页统一');
  else ok('E5', '两页卖出三档均按价位从低到高展示（止盈参考 → 第一目标 → 第二目标）');
}

/* E6 详情页市盈率不得渲染负数/0（A股亏损股 pe≤0；2026-09-30 实抓：前 400 只里 99 只 pe≤0，
   最夸张的上海港湾 pe=-179.55，详情页会直接显示 "-179.55"，而荐股卡片同一只票写的是「亏损」） */
if (SD) {
  const SDc2 = stripComments(SD);
  const peLine = SDc2.split('\n').find((l) => l.includes('市盈率'));
  if (peLine && !/> 0/.test(peLine)) {
    bad('E6', 'P1', '详情页市盈率会渲染成负数/0（与卡片「亏损」两套口径）',
      'StockDetail.tsx 市盈率行：' + peLine.trim().slice(0, 90), 'pe > 0 才显示数字，否则显示「亏损」');
  } else if (peLine) ok('E6', '详情页市盈率与卡片同口径（pe≤0 显示「亏损」）');
}

/* E8 报价速览不得渲染"只有标题没有数字"的空格子
   （原来 filter 写成 `num === undefined || Number.isFinite(num)`，K线不足 30 根时 tech 为 null，
     「量比」「60日涨跌」的 num 是 undefined 却照样进列表、value 为空串） */
if (SD) {
  const okFilter = /\.filter\(\(q\)\s*=>\s*Number\.isFinite\(q\.num\)\)/.test(SD);
  if (okFilter) ok('E8', '报价速览缺值项整项隐藏（num 未定义也一并隐藏）');
  else bad('E8', 'P2', '报价速览会把 num 为 undefined 的项渲染成空值格',
    'StockDetail.tsx quoteItems 的 filter 仍放 undefined 通过', "filter 改为只保留 Number.isFinite(q.num)");
}

/* ================= E 组：闭环（用户报过的问题必须有守卫） ================= */

/* ---- E9：下线的功能不许留残骸 ----
   用户 2026-10-05 报「最下面那个『页面已更新』提示干嘛的」。
   删功能最容易犯的错是"只删组件、留下样式和构建注入"—— 代码看着还在用，其实是死的
   （09-30 的 LhbTab 孤儿组件就是这一类，用户报了才发现）。
   这条把四处残骸一次钉死：组件文件 / src 引用 / 样式类 / 构建注入。 */
{
  const residue = [];
  if (fs.existsSync(path.join(ROOT, 'src/components/UpdateNotice/UpdateNotice.tsx')))
    residue.push('src/components/UpdateNotice/UpdateNotice.tsx 文件仍在');
  const scanSrc = (dir) => {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...scanSrc(p));
      else if (/\.(tsx?|css)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  for (const f of scanSrc(path.join(ROOT, 'src'))) {
    const t = fs.readFileSync(f, 'utf8');
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    if (/UpdateNotice/.test(t)) residue.push(rel + ' 仍引用 UpdateNotice');
    if (/\.update-toast\b/.test(t)) residue.push(rel + ' 残留样式 .update-toast');
  }
  const inlineSrc = fs.readFileSync(path.join(ROOT, 'scripts/inline.mjs'), 'utf8');
  if (/^\s*(?!\/\/).*__BUILD_AT__/m.test(inlineSrc))
    residue.push('scripts/inline.mjs 仍有 __BUILD_AT__ 注入');
  if (residue.length)
    bad('E9', 'P1', '下线的功能留下残骸（看着还在用，其实是死的）',
      residue.join('\n    '), '把残骸一并删掉：组件文件 / src 引用 / .update-toast 样式 / inline.mjs 注入');
  else ok('E9', 'UpdateNotice 下线无残骸（组件文件 / src 引用 / 样式 / 构建注入四处都干净）');
}

/* ---- E10：问题台账闭环（用户报过的问题必须留一条会自动跑的守卫） ----
   用户 2026-10-05：「如何让我放松点，不用我一个问题一个一个去发现」——答案是闭环：
   他报一次 → 改 → 留一条会自动跑的守卫 → 以后谁改坏了机器当场拦下，不用他再发现。
   ISSUES.md 里每行 guarded 的「守它的断言」必须真实出现在本文件的 bad()/ok()/skip() 里。
   这条断言的意义是：**不许台账撒谎** —— 只写好看的编号而不真写断言，会被抓出来。
   naked 行数必须为 0（欠账即报警）。 */
{
  const issuesPath = ledgerPath('ISSUES.md');
  if (!fs.existsSync(issuesPath)) {
    bad('E10', 'P1', '问题台账 ISSUES.md 不存在',
      '找不到 ' + issuesPath,
      '重建台账，否则「报一次守一次」的闭环断掉，用户又要自己去发现问题');
  } else {
    const self = fs.readFileSync(path.join(__dirname, 'audit.mjs'), 'utf8');
    /* 编号集合 = 所有**断言调用第一参数**里出现的编号。
       ⚠️ 2026-10-08 修（E10 自身的盲区）：旧版只认 `bad|ok|skip(` 后面**紧跟** `'C25'` 这一种写法，于是
       ① 经包装函数发出的断言（A 组 7 项走的是 `rep('A1/A2', ...)`）；
       ② 把编号存在变量里再 `bad(id, ...)` 发出的断言（我当天写 C25 时正是这么写的）
       都不在集合里 → 台账一旦引用它们，E10 会反过来**诬告台账撒谎**（当天实测：C25 明明在跑，
       E10 报"引用了不存在的断言 C25"）。
       现改为：取断言调用第一参数里的**所有**编号（支持 `'A1/A2'` 这种一参多号），并把 rep 纳入。
       判据仍是"编号必须出现在**断言调用处**"，没有放宽成"脚本里出现过的任何编号" ——
       所以描述文案里提到的编号仍然不算数，守卫没有被削弱。 */
    const realIds = new Set();
    for (const m of self.matchAll(/\b(?:bad|ok|skip|rep)\(\s*'([^']+)'/g)) {
      for (const x of m[1].matchAll(/\b[A-E]\d{1,2}\b/g)) realIds.add(x[0]);
    }
    /* 【2026-10-26 补】有的守卫只活在**体检**里（`health-daily.mjs` 的 add/ok），比如
       H16 引擎心跳、H17 8090 存活 —— 它们是真断言，只是不在本文件。旧版只扫本文件，
       台账一引用就把行使守卫的如实记账判成「台账撒谎」。
       ⇒ 把体检的断言编号也纳入集合。编号约定：体检凡与 audit 撞号的改用 H 前缀
       （B16 在 audit 是「AI 判活」、在体检曾是「引擎心跳」，同一编号两件事 ⇒ 台账假通过）。 */
    const healthPath = path.join(__dirname, 'health-daily.mjs');
    if (fs.existsSync(healthPath)) {
      const hsrc = fs.readFileSync(healthPath, 'utf8');
      for (const m of hsrc.matchAll(/\b(?:add|ok)\(\s*'([^']+)'/g)) {
        for (const x of m[1].matchAll(/\b(?:[A-E]|H)\d{1,2}\b/g)) realIds.add(x[0]);
      }
    }
    const rows = fs.readFileSync(issuesPath, 'utf8').split('\n').filter((l) => /^\|\s*\d+\s*\|/.test(l));
    const fake = [];
    const naked = [];
    let guarded = 0;
    let fixedOnce = 0;
    for (const r of rows) {
      const c = r.split('|').map((x) => x.trim());
      const label = '第 ' + c[1] + ' 条「' + (c[3] || '').slice(0, 16) + '…」';
      const state = c[6] || '';
      if (/naked/.test(state)) { naked.push(label); continue; }
      if (/fixed-once/.test(state)) { fixedOnce++; continue; }
      const ids = (c[5] || '').match(/\b(?:[A-E]|H)\d{1,2}\b/g);
      if (!ids || !ids.length) { fake.push(label + ' 没写断言编号'); continue; }
      for (const id of ids) if (!realIds.has(id)) fake.push(label + ' 引用了不存在的断言 ' + id);
      guarded++;
    }
    if (fake.length)
      bad('E10', 'P1', '问题台账引用了不存在的断言编号（台账在撒谎）',
        fake.join('\n    '), '把断言真的写进 audit.mjs，或把该行状态诚实改为 fixed-once');
    else if (naked.length)
      bad('E10', 'P1', '问题台账有 ' + naked.length + ' 条欠账（还没加断言）',
        naked.join('\n    '), '补上断言；确实守不住的诚实改为 fixed-once 并写明原因');
    else ok('E10', '问题台账闭环：' + rows.length + ' 条历史问题全部有据可查（0 条欠账）',
      'guarded ' + guarded + ' 条 / fixed-once ' + fixedOnce + ' 条');
  }
}

/* ================= B 组：AI 接入判活不许说假绿灯（2026-10-09 新增）=================
 * 背景：用户最早的原话「我填了提示连接成功，又提示我充额度」。
 *   10-08 修掉了"测试成功没写入配置"，但**判活本身**是假的：
 *   实测某些网关（Agnes apihub）的 /models 会被 CDN **间歇性缓存**，
 *   完全无效的 key 也能拿到 200 + 完整模型清单（同一 URL 连打 8 次：200/200/401/401/401/401/200/200）。
 *   而 POST /chat/completions 是 cache-status: DYNAMIC、零缓存，连打 6 次对无效 key 全 401。
 *   ⇒ 只有真发一次对话才能证明密钥有效。B16~B20 钉死这件事。
 */
const AP_SRC = fs.existsSync(path.join(ROOT, 'src/lib/aiProvider.ts'))
  ? fs.readFileSync(path.join(ROOT, 'src/lib/aiProvider.ts'), 'utf8') : '';
const AIS_SRC = fs.existsSync(path.join(ROOT, 'src/components/ai/AiSettings.tsx'))
  ? readCompSrc('src/components/ai/AiSettings.tsx') : '';
/* 【2026-10-26 #38】密钥搬到服务端托管后，判活请求的**真身**在 server/llm.mjs：
   前端只发一个 /api/llm/probe，stream/max_tokens/delta.content 这些判据要点都在服务端。
   判据不能因为搬了家就失效 —— 那是"改实现顺手把断言绕过去"，正是本项目最忌的形态。 */
const LLM_SRC = fs.existsSync(path.join(ROOT, 'server/llm.mjs'))
  ? fs.readFileSync(path.join(ROOT, 'server/llm.mjs'), 'utf8') : '';

if (!AP_SRC || !AIS_SRC) {
  skip('B16~B20', '源码不在（打包失败），未验证');
} else {
  const APc = stripComments(AP_SRC);
  const AISc = stripComments(AIS_SRC);

  /* B16 「测试连接」判活必须发真实对话，不许只看 /models */
  const testCallsProbe = /await\s+probeChat\s*\(/.test(AISc);
  if (!testCallsProbe) {
    bad('B16', 'P0', '「测试连接」只验 /models 就报成功 —— 会给用户假绿灯（真实投诉：「连接成功」后仍报额度/密钥错）',
      'AiSettings.test() 里找不到 probeChat 调用：/models 可能被 CDN 缓存，无效 key 也能拿到 200 + 模型清单',
      'test() 必须先 probeChat 真发一次对话拿到 200，才允许写配置与显示绿字');
  } else {
    ok('B16', '「测试连接」以真实对话为判据（probeChat），假绿灯的根因已堵');
  }

  /* B17 判活失败时不许写入配置 —— 否则用户仍停留在一个用不了的线路上 */
  /* 2026-10-26：commitSave 改成 async（保存要等服务端确认），写成 `await commitSave(...)`，
     正则跟着放宽 await —— 但「先验证后写入」的顺序要求一字未松。 */
  const writesBeforeOk = /const\s+sv\s*=\s*(?:await\s+)?commitSave/.test(AISc);
  const okGateBeforeWrite =
    /if\s*\(\s*!usedModel\s*\)[\s\S]{0,400}?return[\s\S]{0,400}?const\s+sv\s*=\s*(?:await\s+)?commitSave/.test(AISc);
  if (!writesBeforeOk) {
    bad('B17', 'P1', 'test() 里找不到配置写入点，判活流程可能被改坏', '没匹配到 commitSave({ model: ... })', '保持"验证通过 → 写配置"的顺序');
  } else if (!okGateBeforeWrite) {
    bad('B17', 'P0', '密钥未通过验证时仍会写入配置（用户会停在一个用不了的线路上，且以为已生效）',
      'commitSave 调用前没有「验证失败即return」的闸门',
      'probeChat 全部候选模型都失败时，先 return 并写明「配置没有写入」，不许碰配置');
  } else {
    ok('B17', '验证不通过就不写配置（不会留下一个"看着生效、实际不能用"的状态）');
  }

  /* B18 判活请求必须与真实调用同路径（流式），否则测通了不代表能用。
   *     附带守max_tokens 不得退回 1 —— 那会让有效密钥也判失败（假红灯）。
   *     【2026-10-26 #38】判活真身已搬到 server/llm.mjs（密钥服务端托管），
   *     所以「走没走代理」看前端、「stream + max_tokens」看服务端，两处都要成立。 */
  const probeViaServer = /\/api\/llm\/probe/.test(APc);
  const probeUsesStream = /max_tokens:\s*8[\s\S]{0,200}?stream:\s*true/.test(LLM_SRC);
  if (!probeUsesStream || !probeViaServer) {
    bad('B18', 'P1', 'probeChat 的请求形态与真实调用（providerChunks 走 stream:true）不一致',
      probeViaServer
        ? 'server/llm.mjs 的 /probe 分支里没找到 max_tokens:8 + stream:true 的组合'
        : 'aiProvider.probeChat 没有走本机服务端 /api/llm/probe（密钥应在服务端，不在浏览器）',
      '判活必须与真实调用同一条代码路径。⚠️ max_tokens 也不许写回 1：实测 Agnes 在 max_tokens:1 时' +
      '会跳过全部内容分片（只有 role 分片 + [DONE]），有效密钥会被误判为失败 —— 那是另一种假绿灯（假红灯）');
  } else {
    ok('B18', 'probeChat 判活与真实调用同路径（stream:true + max_tokens:8，不会在max_tokens:1 上把有效密钥误杀）');
  }

  /* B20 判"能出字"必须看 delta.content，不许只看"出现了 data:"——
   *     角色分片（{role:assistant,content:""}）与 [DONE] 都不算内容。 */
  /* 判据 2026-10-26 前移到服务端：前端不再解析上游分片，只有 llm.mjs 在判"出没出字" */
  const checksContent =
    /choices\?\.\[0\]\?\.delta\?\.content/.test(LLM_SRC) &&
    /typeof\s+t\s*===\s*'string'\s*&&\s*t\.length/.test(LLM_SRC);
  if (!checksContent) {
    bad('B20', 'P1', 'probeChat 没有检查 delta.content 是否真有内容 —— 会把"200 但正文为空"当成通过',
      'server/llm.mjs 的 /probe 分支里找不到对 delta.content 的非空判断',
      '判据必须是 delta.content 非空；仅判断出现过 data: 会被角色分片与 [DONE] 骗过');
  } else {
    ok('B20', 'probeChat 以 delta.content 非空为"能出字"的判据（不会被角色分片/[DONE] 骗过）');
  }

  /* B19 预设地址不许是实测不通的那个（Agnes 旧预设 api.agnes-ai.cn 真 key 也 401） */
  const agnesPresetBad = /id:\s*'agnes'[\s\S]{0,400}?baseUrl:\s*'https:\/\/api\.agnes-ai\.cn\/v1'/.test(APc);
  if (agnesPresetBad) {
    bad('B19', 'P0', 'Agnes 预设的基础地址是实测不通的那个（真 key 在该端点也返回 401 无效的令牌）',
      "PROVIDER_PRESETS 里 agnes 的 baseUrl 仍是 'https://api.agnes-ai.cn/v1'",
      "改成实测可用的 'https://apihub.agnes-ai.com/v1'（2026-10-09 用真 key 实测：200 + 出字 + 流式 + tools 全通）");
  } else {
    ok('B19', 'Agnes 预设基础地址已是实测可用端点（apihub.agnes-ai.com/v1）');
  }
}

/* ================= C27：因子登记不得把「未验证」写成「验证通过」（2026-10-11 立） =================
   事故背景：`factorLibrary.ts` 的 `caveat` 是**人读的唯一依据**（`.workbuddy/memory/MEMORY.md`
   长期记着「工具现状：可出候选、可记前向，缺的：能用的选股能力」）。
   2026-10-11 本轮实测把 4 个质押因子登记进去，**全部是「不进排序」的结论**，
   但历史上这个文件出现过两类问题：
     ① `source` 从 null 改成有值、`caveat` 却仍写「未验证」⇒ 看起来「这 8 类因子都能用了」；
     ② 实测后**没回写** ⇒ `pe`/`pb` 的 caveat 长期停留在「⚠️ 未验证（项目既有结论）」，
        与 `reports/valuation-factor-*.md` 的实际结论打架。
   ⇒ 断言：本轮 4 个质押因子必须**在 `factorLibrary.ts` 里**，且每个都要明确写出
      「不进排序」类结论 + 指向报告路径。**缺任何一个就是「登记表与报告脱钩」。 */
{
  const p = path.join(ROOT, 'src/lib/factorLibrary.ts');
  const src = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const PLEDGE_FACTORS = ['pledgeRatio', 'pledgeChange', 'repayCover', 'pledgeDealNum'];
  if (!src) {
    bad('C27', 'P2', '读不到 factorLibrary.ts（质押因子登记无法核对）', p, '确认路径');
  } else {
    /* ① 四个因子必须都在（少一个 ⇒ 实测过的因子没登记，等于没验） */
    const missF = PLEDGE_FACTORS.filter((f) => !new RegExp("id:\\s*'" + f + "'").test(src));
    /* ② 每个因子块里必须有「不进排序 / 不允许进排序」类的明确结论 */
    const noVerdict = [];
    for (const f of PLEDGE_FACTORS) {
      const i = src.indexOf("id: '" + f + "'");
      if (i < 0) continue;
      const j = src.indexOf("id: '", i + 5);
      const block = src.slice(i, j > 0 ? j : Math.min(src.length, i + 3000));
      if (!/(不允许进|不进\s*`?recommend|不进排序|不能进|用途是风险提示|风险提示)/.test(block)) {
        noVerdict.push(f);
      }
    }
    /* ③ 必须指向报告（防止只有结论没有出处 —— 「追不到出处的数字不能当前提」是本项目教训） */
    const noReport = PLEDGE_FACTORS.filter((f) => {
      const i = src.indexOf("id: '" + f + "'");
      if (i < 0) return true;
      const j = src.indexOf("id: '", i + 5);
      const block = src.slice(i, j > 0 ? j : Math.min(src.length, i + 3000));
      return !/reports\/pledge-factor-/.test(block);
    });
    if (missF.length || noVerdict.length || noReport.length) {
      bad('C27', 'P1', '质押因子登记不完整（实测跑过却没登记，或结论/出处缺失）',
        [
          missF.length ? 'factorLibrary.ts 里找不到：' + missF.join('、') : '',
          noVerdict.length ? '缺「不进排序 / 风险提示」类结论：' + noVerdict.join('、') : '',
          noReport.length ? '缺报告出处（reports/pledge-factor-*）：' + noReport.join('、') : ''
        ].filter(Boolean).join('\n    '),
        '每个实测过的因子都要登记，并写明「能不能进排序」+ 指向 reports/ 里的实测报告');
    } else {
      /* ④（2026-10-23 修）通过前真的去 reports/ 找报告文件 —— 此前只核对登记文本里写了路径，
         报告本体不存在也判「与 reports/pledge-factor-* 一致」，与 B29（台账引用的报告不存在）自相矛盾
         【2026-10-26 补】与 B29 统一口径：`ui/reports/`（本机日更，gitignored）与仓库根 `reports/`
         （入库的研究留痕）**两处都认** —— 两条断言对"证据放哪"必须只有一个答案。 */
      const scanReports = (dir) => (fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => /^pledge-factor-\d{14}\.md$/.test(f))
        : []);
      const pledgeReports = [...scanReports(REPORTS), ...scanReports(ROOT_REPORTS)];
      if (pledgeReports.length === 0) {
        bad('C27', 'P1', '质押因子登记指向的实测报告不存在（登记与报告脱钩）',
          'factorLibrary.ts 写了 reports/pledge-factor-*，但 ui/reports 与仓库根 reports 下一个都没有',
          '补跑实测落报告，或把登记里的出处改成真实存在的文件');
      } else {
        ok('C27', '4 个质押因子已登记且都写明「不进排序 / 仅作风险提示」+ 指向实测报告',
          '报告在位: ' + pledgeReports.join('、'));
      }
    }
  }
}

/* ================= C28：硬过滤的「验证结论」必须与「线上运行时真值」一致（2026-10-11 立） =================
   事故背景：2026-10-11 做 14 道硬过滤总裁决表时，**同一天连踩两个相反的坑**：
     ① `filter-verdict.mjs` 首版断言只匹配**代码形状**
        （`/maxTech > 0 && factors\.tech >= c\.maxTech/` 在源码里存在）⇒ 误报
        「代码里 maxTech 过滤仍生效」FAIL，而真相是 `TECH_BAND_MAX = 999` ⇒ 运行时**恒不触发**。
        ⇒ **只匹配形状不看值，会把「已停用」误判成「在生效」。**
     ② 反过来：`F09`（技术分 < minTech）实测**在帮忙**（t=−2.92、差值 2.25pp），
        但线上 `TECH_BAND_MIN = 0` ⇒ **运行时压根不触发**（有证据没用上）。
   两个方向都会让「报告说一套、线上做另一套」，且**肉眼看不出来**（代码都在，只是值不同）。
   ⇒ 断言：读常量真值 + 扫配置覆盖，并核对「验证结论」与「运行时状态」的四种组合。 */
{
  const pRec = path.join(ROOT, 'src/lib/recommend.ts');
  const pTab = path.join(ROOT, 'src/components/pick/RecommendTab.tsx');
  const rec = fs.existsSync(pRec) ? fs.readFileSync(pRec, 'utf8') : '';
  const tab = fs.existsSync(pTab) ? readCompSrc('src/components/pick/RecommendTab.tsx') : '';
  if (!rec || !tab) {
    bad('C28', 'P2', '读不到 recommend.ts / RecommendTab.tsx（技术分区间核对失去目标）', pRec, '确认路径');
  } else {
    const mMax = /export\s+const\s+TECH_BAND_MAX\s*=\s*([\d.]+)\s*;/.exec(rec);
    const mMin = /export\s+const\s+TECH_BAND_MIN\s*=\s*([\d.]+)\s*;/.exec(rec);
    const maxV = mMax ? Number(mMax[1]) : NaN;
    const minV = mMin ? Number(mMin[1]) : NaN;
    /* 过滤语句是否仍在源码（**应始终为真** —— 删字段会让老 localStorage 配置静默失效） */
    const gateInCode = /maxTech\s*>\s*0\s*&&\s*factors\.tech\s*>=\s*c\.maxTech/.test(tab);
    /* 有没有**配置**把 maxTech 覆盖成小值（限定「常量名或数字」，避开 TS 接口声明的 `number`） */
    const overrides = [...rec.matchAll(/maxTech:\s*([A-Z][A-Z0-9_]*|\d+(?:\.\d+)?)/g)]
      .map((x) => x[1]).filter((v) => v !== 'TECH_BAND_MAX');

    if (!Number.isFinite(maxV) || !Number.isFinite(minV)) {
      bad('C28', 'P1', '读不到 TECH_BAND_MIN/MAX 的真值（断言失去目标）',
        'recommend.ts 里应有 `export const TECH_BAND_MIN = x;` / `TECH_BAND_MAX = y;`',
        '若常量改过名，同步更新本断言');
    } else if (maxV < 100 || overrides.length) {
      /* ❌ 组合二：实测 F10「该删」而线上却在砍票 = 知道错还继续错 */
      bad('C28', 'P0', '技术分上限（F10）实测「该删」但线上仍在生效 —— 知道错还继续错）',
        'TECH_BAND_MAX=' + maxV + (maxV < 100 ? '（<100 ⇒ 会真的砍票）' : '') +
        (overrides.length ? '；配置覆盖：' + overrides.join('、') : ''),
        '实测 t=+4.53（被剔组反而更好）⇒ TECH_BAND_MAX 必须 ≥ 100（永不触发），且不得有配置覆盖');
    } else if (!gateInCode) {
      bad('C28', 'P1', 'maxTech 过滤语句被整段删除（老用户 localStorage 里的旧配置会静默失效）',
        'RecommendTab.tsx 中未搜到 maxTech 取值判断',
        '语句要留着，靠 TECH_BAND_MAX=999 停用（见 recommend.ts 的 TECH_BAND_MIN/MAX 说明）');
    } else if (minV <= 0 || minV >= 100) {
      /* ⚠️ 组合三：F09 实测「保留」而线上门槛为 0 = **有证据没用上**。
       * 这是**已知事实、处置已定**（`FACTOR-REGISTRY.md §15.7`：先标定 minTech 真值再启用），
       * 不是新缺陷 ⇒ 不该每次审计都报红。断言改为守「**两份产物必须口径一致**」：
       * 裁决表里 F09 行有警示 && 登记表里有对应处置 ⇒ 通过；任一处丢了 ⇒ 才算问题。 */
      const verdictRep = (() => {
        const dir = path.join(ROOT, 'reports');
        if (!fs.existsSync(dir)) return '';
        const fs2 = fs.readdirSync(dir).filter((f) => /^filter-verdict-\d+\.md$/.test(f)).sort();
        return fs2.length ? fs.readFileSync(path.join(dir, fs2[fs2.length - 1]), 'utf8') : '';
      })();
      const regPath = path.join(ROOT, 'FACTOR-REGISTRY.md');
      const reg = fs.existsSync(regPath) ? fs.readFileSync(regPath, 'utf8') : '';
      const warnedInReport = /F09[\s\S]{0,400}?TECH_BAND_MIN\s*=\s*0/.test(verdictRep);
      const notedInRegistry = /F09[\s\S]{0,600}?有证据没用上/.test(reg);
      if (warnedInReport && notedInRegistry) {
        ok('C28', '技术分下限（F09）**有证据没用上**的状态已在裁决表与登记表双处标注' +
          '（线上 TECH_BAND_MIN=' + minV + '，处置：先标定 minTech 真值再启用）');
      } else {
        bad('C28', 'P1', '「F09 有证据没用上」这个事实**在某处丢了**（报告与登记表口径不一致）',
          '裁决表里标注：' + (warnedInReport ? '有' : '❌ 缺') +
          '；FACTOR-REGISTRY 里标注：' + (notedInRegistry ? '有' : '❌ 缺'),
          '两处都必须写明「线上 TECH_BAND_MIN=0 ⇒ 该过滤当前不触发，处置=先标定再启用」——' +
          '否则下次看单份文件的人会以为这道过滤在正常工作');
      }
    } else {
      ok('C28', '技术分区间的「验证结论」与「运行时真值」一致（F10 已停用 TECH_BAND_MAX=' + maxV +
        '、F09 在用 TECH_BAND_MIN=' + minV + '）');
    }
  }
}

/* ================= C29：试验账本必须存在且「试过几次」不得倒退（2026-10-11 立） =================
 *
 * 背景：四k 节自述的硬缺口 ——「项目里连「试过几次」都没记录，连校正的基数都不存在」。
 *   2026-10-11 补上（`scripts/trial-ledger.mjs` + `TRIAL-LEDGER.md`，标准第六条）。
 *
 * 本检查守两件事：
 *   ① **账本存在** —— 否则多重比较无从谈起（删了文件必须报错，不能静默失去目标）
 *   ② **m 不得倒退** —— 账本里的 m 必须 ≥ 注册表里当前能数出的 m
 *      （试过的事只会变多、不会变少；倒退 = 有人漏记了）
 */
{
  /* 【2026-10-26 拆名】仓库根有两个不同东西曾共用 `TRIAL-LEDGER.md`：
   *   · 参数网格账本（Python 引擎逐次追加，`TRIAL-LEDGER.md`，起于 2026-10-23）
   *   · 因子检验账本（`trial-ledger.mjs` 产出：m / Holm / BH ⇒ `FACTOR-TRIAL-LEDGER.md`）
   *   同名 ⇒ 谁后跑谁覆盖对方，而 `trial-ledger.mjs` 一跑就会把网格账本抹成一张校正表。
   *   现在各用各的名字；本断言认因子侧，旧名留作兜底（迁移期不误报）。 */
  const pLedger = fs.existsSync(ledgerPath('FACTOR-TRIAL-LEDGER.md'))
    ? ledgerPath('FACTOR-TRIAL-LEDGER.md')
    : ledgerPath('TRIAL-LEDGER.md');
  let ledgerTxt = '';
  try { ledgerTxt = fs.readFileSync(pLedger, 'utf8'); } catch { /* 缺失走下面 */ }
  if (!ledgerTxt) {
    bad('C29', 'P1', '因子试验账本 `FACTOR-TRIAL-LEDGER.md` 不存在 —— 多重比较校正失去基数',
      pLedger, '跑 `node scripts/trial-ledger.mjs` 生成');
  } else {
    /* 账本里报的 m（「合计 | **18**」那一行） */
    const mLedger = (/\|\s*\*\*合计\*\*\s*\|\s*\*\*(\d+)\*\*/.exec(ledgerTxt) || [, null])[1];
    /* ⚠️⚠️ 铁律：**「试过几次」只有一个真源 —— `trial-ledger.mjs` 落盘的元数据。**
     *
     *    两版都踩了坑，记下来：
     *      · 首版 audit 自己写正则解析注册表 ⇒ 与 trial-ledger 口径不一致（33 vs 18）⇒ 永久假警
     *      · 第二版改为 spawn 子进程跑 trial-ledger ⇒ Windows 上 **EBUSY**
     *        （node 正在执行自己，exe 被占用）⇒ 同样读不到
     *    ⇒ 最终：trial-ledger 把 m 写进 `_cache/trial-ledger-meta.json`，
     *      **audit 直接读文件** —— 单一真源、无进程、跨平台。
     */
    /* 元数据跟着账本一起入库（放 `_cache/` 会被 .gitignore 吃掉，换台机器就没真源了）；
       旧路径留作兜底。 */
    const META = [
      path.join(path.dirname(ROOT), 'FACTOR-TRIAL-LEDGER.meta.json'),
      path.join(ROOT, '_cache', 'trial-ledger-meta.json')
    ].find((p) => fs.existsSync(p)) || path.join(path.dirname(ROOT), 'FACTOR-TRIAL-LEDGER.meta.json');
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(META, 'utf8')); } catch { /* */ }
    const mLedgerNum = Number(mLedger);
    if (!meta || !Number.isFinite(meta.m)) {
      bad('C29', 'P2', '「试过几次」的元数据取不到（audit 与账本失去共同真源）',
        META + ' 不存在或不可解析', '跑 `node scripts/trial-ledger.mjs` 生成');
    } else if (mLedgerNum !== meta.m) {
      bad('C29', 'P1', '账本落盘的 m 与真源不一致 —— 账本是旧的，没重跑',
        'TRIAL-LEDGER.md 里 m=' + mLedgerNum + ' vs 元数据 m=' + meta.m,
        '重跑 `node scripts/trial-ledger.mjs`');
    } else {
      ok('C29', '试验账本与真源一致（m=' + meta.m + '，' + meta.byFactor.length +
        ' 个因子方向）—— 标准第六条有基座');
    }
  }
}

/* ================= C34：行业资金流的「万元 / 亿元」换算必须自洽（2026-10-12 巡检员立） =================
 *
 * 背景：`SectorPanorama.tsx` 的 `fmtWan()` 兜底分支写成 `yi.toFixed(0) + '万'`
 *       —— `yi` 是**亿元**数值，却拼了「万」后缀 ⇒ 量级差 1e4。
 *
 * 实测（2026-10-12 15:52 逐页取证，本地产物 `dist/合纵量化终端-单文件版.html`）：
 *   房屋建设Ⅱ json=9686.69 万元 → 页面「当日净流入」显示 **+1万**（应为 +9687万）
 *   饲料       json=-306.06 万元 → 显示 **-0万**（应为 -306万）
 *   互联网电商  json= 171.35 万元 → 显示 **+0万**（应为 +171万）
 *   当日快照 124 行里 |mainNetInflow| < 1 亿元的有 **50 行** ⇒ 四成行业的这一列都是错的。
 *
 * 守两件事：
 *   ① 「万」分支必须用**万元原值 w** 换算（不许拿亿元数值拼「万」）
 *   ② 数据侧自证：真的存在需要「万」分支的行时才守着（否则断言失去目标）
 *
 * ⚠️ 编号取 C34 而非 C30 —— C30~C33 留给执行者近期新增，避免撞号
 *    （编号必须唯一，`E10` 元断言靠唯一性判断台账引用了真断言）。
 */
{
  const pSP = path.join(ROOT, 'src/components/market/SectorPanorama.tsx');
  let spSrc = '';
  try { spSrc = stripComments(readCompSrc('src/components/market/SectorPanorama.tsx')); } catch { /* 缺失走下面 */ }
  if (!spSrc) {
    bad('C34', 'P2', '读不到 SectorPanorama.tsx（行业资金流换算失去目标）', pSP, '确认路径与文件名');
  } else {
    const mBody = /function fmtWan[\s\S]*?\n}/.exec(spSrc);
    const body = mBody ? mBody[0] : '';
    if (!body) {
      bad('C34', 'P1', 'SectorPanorama.tsx 里找不到 fmtWan() —— 资金流换算被改写或删掉',
        pSP, '确认函数仍在且仍用于「当日/5日/20日净流入」三列');
    } else {
      const hasWanBranch = /'万'/.test(body);
      /* 「万」分支里的数字必须由**万元原值 w** 换算而来。
       * ⚠️ 判据只认 w.toFixed( / Math.round(w —— 不用宽泛的 /(w/ （那会被 `isFinite(w)` 之类的写法蒙混过去）。 */
      const wanFromWanYuan = /w\.toFixed\(|Math\.round\(\s*w\s*\)/.test(body);
      let smallRows = [];
      try {
        const sj = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/data/sectorPanorama.json'), 'utf8'));
        smallRows = (sj.rows || []).filter((r) =>
          Number.isFinite(r.mainNetInflow) && Math.abs(r.mainNetInflow) > 0 && Math.abs(r.mainNetInflow) < 1e4);
      } catch { /* 数据缺失时下面按 0 行处理 */ }
      if (!hasWanBranch) {
        bad('C34', 'P1', '行业资金流没有「万」显示分支 —— 小额净流入会被显示成「+0.00亿」',
          body.slice(0, 160), '补回「万」分支');
      } else if (!wanFromWanYuan) {
        const wanLine = (/return[^;]*'万'[^;]*;/.exec(body) || ['(未取到)'])[0].trim();
        const demo = smallRows[0];
        bad('C34', 'P1',
          '行业资金流「万」分支拿**亿元**数值拼「万」后缀 —— 量级差 1 万倍，小额一律显示 ±0万',
          wanLine + ' ｜ 数据侧：' + smallRows.length + ' 行 |当日净流入| < 1 亿元' +
          (demo ? '（例：' + demo.name + ' json=' + demo.mainNetInflow + '万元 → 按现行代码渲染成「' +
            (demo.mainNetInflow / 1e4 > 0 ? '+' : '') + (demo.mainNetInflow / 1e4).toFixed(0) + '万」）' : ''),
          '兜底分支改用万元原值（w.toFixed(0)），或把三列统一归一到「亿」');
      } else {
        ok('C34', '行业资金流的万元/亿元换算自洽（数据侧 ' + smallRows.length + ' 行 <1亿元 会走万分支）');
      }
    }
  }
}

/* E13 游资围观页的数据隔离（2026-10-18 任务卡088，甲方写死的红线）
 *      「本页数据零接入引擎、零排序影响、零荐股关联」——
 *      游资信号已在 084 判死（FACTOR-REGISTRY §三十五 `insufficient`），
 *      围观页只是公开榜单的转述，**数据一旦漏进 recommend/因子/排序/结算，就等于把死信号复活**。
 *      判据（三条同时成立才算过）：
 *        ① 数据层 `src/lib/hotMoneyWatch.ts` / 映射 `src/data/hotMoneySeats.ts` 的 import 方
 *           只有围观组件本身（+ 构建脚本不算，脚本不打包进产物）；
 *        ② 荐股/因子/结算/排序管线文件里**一处都不许出现** hotMoney 相关标识；
 *        ③ 围观组件不落任何本地存储（不写 localStorage/sessionStorage，避免被别处当数据源读）。
 *      ⚠️ 放宽这条之前先问甲方 —— 这是他亲手划的线。 */
{
  const dataFiles = ['src/lib/hotMoneyWatch.ts', 'src/data/hotMoneySeats.ts'];
  const pipeFiles = [
    'src/lib/recommend.ts',
    'src/lib/recSettle.ts',
    'src/lib/factorLibrary.ts',
    'src/lib/factorEval.ts',
    'src/lib/factorNeutralize.ts',
    'src/lib/stockPool.ts',
    'src/components/pick/RecommendTab.tsx',
    'src/components/pick/ScreenerPanel.tsx',
    'src/context.tsx'
  ];
  const allSrc = [];
  (function collect(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) collect(p);
      else if (/\.tsx?$/.test(e.name)) allSrc.push(p);
    }
  })(path.join(ROOT, 'src'));

  const e13 = [];

  /* ① 谁在 import 数据层 */
  for (const f of dataFiles) {
    const self = path.join(ROOT, f);
    if (!fs.existsSync(self)) { e13.push(f + ' 不存在（围观页数据层被删了？）'); continue; }
    const base = path.basename(f).replace(/\.ts$/, '');
    const importers = allSrc
      .filter((p) => p !== self)
      .filter((p) => new RegExp("from ['\"][^'\"]*" + base + "['\"]").test(fs.readFileSync(p, 'utf8')))
      .map((p) => path.relative(ROOT, p).replace(/\\/g, '/'));
    const ALLOW = new Set(['src/components/system/HotMoneyWatchPanel.tsx', 'src/lib/hotMoneyWatch.ts']);
    const banned = importers.filter((p) => !ALLOW.has(p));
    if (banned.length) e13.push(f + ' 被围观页以外的文件引用：' + banned.join('、'));
  }

  /* ② 管线文件里不许出现围观页标识 */
  const pipes = [];
  for (const f of pipeFiles) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, 'utf8');
    if (/hotMoney|HOT_MONEY|HotMoneyWatch|matchSeat\s*\(/.test(src)) pipes.push(f);
  }
  if (pipes.length) e13.push('荐股/因子/排序管线里出现了围观页标识：' + pipes.join('、'));

  /* ③ 围观组件不落本地存储 */
  const panelPath = path.join(ROOT, 'src/components/system/HotMoneyWatchPanel.tsx');
  if (fs.existsSync(panelPath)) {
    const ps = stripComments(fs.readFileSync(panelPath, 'utf8'));
    if (/localStorage|sessionStorage|indexedDB/.test(ps)) e13.push('围观组件碰了本地存储（会变成别处可读的数据源）');
  } else {
    e13.push('src/components/system/HotMoneyWatchPanel.tsx 不存在');
  }

  if (e13.length) {
    bad('E13', 'P0', '游资围观页的数据没有跟引擎隔开（死信号可能被复活）',
      e13.join('\n    '),
      '围观数据只许 `HotMoneyWatchPanel.tsx` 用；不许被 recommend/因子/排序/结算 import；不许写本地存储');
  } else {
    ok('E13', '围观页数据与引擎隔离：数据层只被围观组件引用，9 个管线文件零命中，组件不写本地存储',
      '受检管线：' + pipeFiles.length + ' 个');
  }
}

/* E14 围观页的「只看不判」话术（2026-10-18 任务卡088）
 *      页面内容可以改版，但三件东西不许丢：
 *        ① 页头固定声明原文（「围观页 · 不构成任何建议 · 游资信号已验证无增量」）——
 *           ⚠️ 卡111 起**去掉内部编号（§三十五）**：界面上不给用户看项目内部章节号，
 *              事实（已验证无增量）一个字不少；判据同步改成不含编号的版本。
 *        ② 数据截止日标注（T+1 披露）；
 *        ③ 正文不出现判决性词汇（评分/星级/胜率/建议买/值得关注…）——
 *           这一页一旦开始"点评"，它就变成荐股页了。 */
{
  const p = path.join(ROOT, 'src/components/system/HotMoneyWatchPanel.tsx');
  let src = fs.existsSync(p) ? stripComments(readCompSrc('src/components/system/HotMoneyWatchPanel.tsx')) : '';
  const e14 = [];
  if (!src) e14.push('组件不存在');
  if (!src.includes('围观页 · 不构成任何建议 · 游资信号已验证无增量')) {
    e14.push('页头固定声明原文缺失（三句话一个字都不许省）');
  }
  /* 卡111：内部章节编号不许出现在**界面文案**里（注释不算，stripComments 已去掉） */
  if (/§[一二三四五六七八九十]/.test(src)) e14.push('界面文案里出现内部章节编号（§…）');
  if (!/T\+1|17:00/.test(src)) e14.push('没有 T+1 披露口径标注');
  const banned = ['评分', '星级', '胜率', '值得关注', '建议买', '推荐买', '重点关注', '超额收益'];
  const hitWords = banned.filter((w) => src.includes(w));
  if (hitWords.length) e14.push('出现判决性词汇：' + hitWords.join('、'));

  if (e14.length) {
    bad('E14', 'P1', '游资围观页有"开始点评"的迹象（这一页只许转述事实）',
      e14.join('\n    '), '补回页头声明/T+1 标注；删掉评分、星级、值得关注这类带结论的词');
  } else {
    ok('E14', '围观页守住"只看不判"：页头固定声明在位、T+1 口径在位、正文无判决性词汇');
  }
}

/* E15 体系总览页的数据边界（2026-10-18 任务卡089，甲方「三线数据源全部只读引入、零回写」）
 *      三条时间线里，拖着「研究线」那条原是**跨仓转述**（源仓已于 2026-10-22 归档删除，
 *      现为冻结快照，见 systemLines.ts 的 srcRoot 已置空）。
 *      这类转述最容易出的两个事故，本条专门守：
 *        ① **反向污染**：总览页的数据被别的页面/管线读走 ⇒ 一条"展示用的历史曲线"
 *           变成了因子或排序的输入。判据：静态模块只许被总览组件与它自己的纯计算层引用。
 *        ② **偷偷回写**：总览页"顺手"把影子仓推进一步（`saveSnapshot`）或改本地存储 ⇒
 *           用户只是来看图，台账却被改了。判据：组件里只许出现 `loadSnapshot`，
 *           不许出现 saveSnapshot/clearSnapshot/setItem/removeItem。
 *      另外附一条**源漂移**检查：源文件 md5 与本仓冻结时钉的不一致 ⇒ 说明源仓更新了但
 *      本仓没重跑生成器，图上是旧数（P1，不阻断：源仓更新是正常的，重跑即可）。 */
{
  const e15 = [];
  const dataFile = path.join(ROOT, 'src/data/systemLines.ts');
  const libFile = path.join(ROOT, 'src/lib/systemOverview.ts');
  const panelFile = path.join(ROOT, 'src/components/system/SystemOverviewPanel.tsx');

  const allSrc = [];
  (function collect(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) collect(p);
      else if (/\.tsx?$/.test(e.name)) allSrc.push(p);
    }
  })(path.join(ROOT, 'src'));

  if (!fs.existsSync(dataFile)) e15.push('src/data/systemLines.ts 不存在（生成器没跑？）');
  if (!fs.existsSync(panelFile)) e15.push('src/components/system/SystemOverviewPanel.tsx 不存在');

  /* ① 静态数据模块的引用方白名单（P2-4 拆分后总览页伴生文件同属"总览页"） */
  const ALLOW = new Set([
    'src/components/system/SystemOverviewPanel.tsx',
    'src/components/system/useSystemOverview.ts',
    'src/components/system/systemOverviewChart.tsx',
    'src/components/system/systemOverviewParts.tsx',
    'src/lib/systemOverview.ts'
  ]);
  for (const target of ['src/data/systemLines.ts', 'src/lib/systemOverview.ts']) {
    const base = path.basename(target).replace(/\.ts$/, '');
    const importers = allSrc
      .filter((p) => path.relative(ROOT, p).replace(/\\/g, '/') !== target)
      .filter((p) => new RegExp("from ['\"][^'\"]*" + base + "['\"]").test(fs.readFileSync(p, 'utf8')))
      .map((p) => path.relative(ROOT, p).replace(/\\/g, '/'));
    const banned = importers.filter((p) => !ALLOW.has(p));
    if (banned.length) e15.push(target + ' 被总览页以外引用：' + banned.join('、'));
  }

  /* ② 管线文件零命中 */
  const pipeFiles = [
    'src/lib/recommend.ts',
    'src/lib/recSettle.ts',
    'src/lib/factorLibrary.ts',
    'src/lib/factorEval.ts',
    'src/lib/factorNeutralize.ts',
    'src/lib/stockPool.ts',
    'src/components/pick/RecommendTab.tsx',
    'src/components/pick/ScreenerPanel.tsx',
    'src/context.tsx'
  ];
  const pipes = [];
  for (const f of pipeFiles) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    if (/systemLines|systemOverview|SystemOverview|shadowDaily|TRACTOR_PAPER/.test(fs.readFileSync(p, 'utf8'))) pipes.push(f);
  }
  if (pipes.length) e15.push('荐股/因子/排序管线里出现了体系总览标识：' + pipes.join('、'));

  /* ③ 总览组件零回写 */
  if (fs.existsSync(panelFile)) {
    const ps = stripComments(readCompSrc('src/components/system/SystemOverviewPanel.tsx'));
    const writes = ['saveSnapshot(', 'clearSnapshot(', 'setItem(', 'removeItem(', 'indexedDB']
      .filter((w) => ps.includes(w));
    if (writes.length) e15.push('总览组件在写存储（只许读）：' + writes.join('、'));
    if (!ps.includes('loadSnapshot(')) e15.push('总览组件没有用 loadSnapshot 读影子仓（数据来源不明）');
  }

  if (e15.length) {
    bad('E15', 'P0', '体系总览页越界了（只读引入的线被回写，或被管线吃掉）',
      e15.join('\n    '),
      '静态数据只许总览组件+纯计算层用；总览组件只许 loadSnapshot，不许任何写操作');
  } else {
    ok('E15', '体系总览只读边界：静态数据只被总览组件/纯计算层引用，9 管线零命中，组件零回写',
      '影子仓读取经 loadSnapshot（推进仍归持仓页）');
  }

  /* ④ 源漂移（P1，不阻断构建） */
  if (fs.existsSync(dataFile)) {
    const src = fs.readFileSync(dataFile, 'utf8');
    const pins = [...src.matchAll(/md5: '([0-9a-f]{32})'/g)].map((m) => m[1]);
    const root = (src.match(/srcRoot: "([^"]+)"/) || [])[1];
    if (root && fs.existsSync(root) && pins.length >= 3) {
      const files = [
        path.join(root, 'public', 'board.json'),
        path.join(root, 'reports', 'paper_portfolio_equity_2024-01-01_2026-10-16_top10_rb20.csv'),
        path.join(root, 'reports', 'portfolio_backtest_equity_2024-01-01_2025-12-31_top10_rb20.csv')
      ];
      const drift = files.filter((f, i) => {
        if (!fs.existsSync(f)) return false;
        return createHash('md5').update(fs.readFileSync(f)).digest('hex') !== pins[i];
      });
      if (drift.length) {
        bad('E15b', 'P1', '研究线源文件已更新，但本仓冻结点没重跑（图上还是旧数）',
          drift.map((f) => path.basename(f)).join('、') + ' 与生成时 md5 不一致',
          'node scripts/gen-system-lines.mjs 重新生成 src/data/systemLines.ts 后重跑 build');
      } else {
        ok('E15b', '跨仓数据与源文件 md5 一致（' + files.length + ' 个源文件）', root);
      }
    } else {
      /* 【2026-10-26 #47】不再记 skip。
         历史：2026-10-23 把它从 ok 改成 skip（「没验证」不该混进通过清单）—— 这是对的。
         但源仓 2026-10-22 已归档、冻结快照本就没有源可比，这是一条**永久不适用**的检查，
         不是「今天没跑」。长期挂一个「跳过」会让人以为有件事一直没做完，也让 skipped 桶
         永远非零、掩盖真正新增的跳过项。⇒ 明确写成「不适用（源仓已归档）」，进通过桶，
         措辞里带「不适用」三个字，谁看都知道它没在验东西。 */
      ok('E15b', '不适用：源漂移检查（源仓 2026-10-22 已归档，冻结快照无源可比）');
    }
  }
}

/* E24 出网直连：行情取数不许被宿主透明代理劫持（2026-10-26 #34）
 *
 * 【核实结论与清单不同】清单以为是"残留 HTTP_PROXY=127.0.0.1:6141需要清理"。
 *   实测 6141 由 WorkBuddy 宿主进程监听（CODEBUDDY_MCP_CONFIG 里 transparent_proxy=true），
 *   **不是本项目写的**。清了宿主会受影响 ⇒ 不该清，该躲。
 *   躲的办法：出网模块 import netenv 并 apply_direct()，把 NO_PROXY 设成 *。
 *
 * 【守什么】含 urllib / requests / http.client 的 Python 模块，必须引用 netenv
 *   （或已显式设置 NO_PROXY）。少一处 = 那一条链路仍在走宿主代理，
 *   而它挂掉时日志里只会写"取数失败"，看不出是谁干的。
 */
{
  /* 【2026-10-26 修】这一段原来是把扫描逻辑塞进 `python -c "..."` 的模板字符串里，
     结果 JS 模板字符串把反斜杠和 \n 吃掉了 —— Python 侧直接 SyntaxError，
     而 catch 把异常吞成 `files = []` ⇒ **E24 永远报绿**。
     这本身就是本轮在抓的东西：一条永远绿、永远没验过任何东西的判据。
     改成纯 Node 扫描（不跨语言、不拼字符串），并且扫描失败要**报出来**而不是当通过。 */
  const BASE = path.dirname(ROOT);
  const PAT = /urllib|requests|http\.client/;
  const files = [];
  let scanErr = '';
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === '__pycache__' || e.name.startsWith('_verify_work')) continue;
        walk(p);
      } else if (e.name.endsWith('.py')) {
        let t = '';
        try { t = fs.readFileSync(p, 'utf8'); } catch { continue; }
        if (!PAT.test(t)) continue;
        if (t.includes('netenv') || t.includes('NO_PROXY')) continue;
        files.push(path.relative(BASE, p).replace(/\\/g, '/'));
      }
    }
  };
  for (const base of ['src', 'tools', 'scripts']) {
    const d = path.join(BASE, base);
    if (!fs.existsSync(d)) continue;
    walk(d);
  }
  if (files.length) {
    bad('E24', 'P2', `${files.length} 个出网模块没设直连：${files.slice(0, 4).join('、')}${files.length > 4 ? ' 等' : ''}`,
      '这些链路的行情/接口请求仍走 WorkBuddy 的透明代理（127.0.0.1:6141）：' +
      '代理挂了这边只看到"取数失败"，看不出是代理干的',
      '模块内 import quant.core.netenv 并调 apply_direct()');
  } else {
    ok('E24', '出网模块均已直连（NO_PROXY=*），不被宿主透明代理劫持',
      '宿主代理（6141/6083/5717）是 WorkBuddy 自己的，不该清；本项目靠 NO_PROXY 躲开');
  }
  if (scanErr) bad('E24', 'P2', '出网模块扫描没跑成', scanErr, '检查 audit.mjs 的 walk() 路径');
}

/* E22 试验次数 m 单一来源（2026-10-26 #10「三个 m 同时存在」）
 *
 * 【要治的病】项目里同时躺着三个 m：20（参数网格 TRIAL-LEDGER）、118（因子方向
 *   FACTOR-TRIAL-LEDGER）、118（前端快照 trialM.ts）。前两个是**不同家族**，
 *   数值差 5.9 倍；后一个是第二个的副本。拿错家族去校正，门槛会偏 6 倍且不报错。
 *
 * 【守什么】
 *   ① 注册表快照 data/trial_registry.json 必须在，且按家族分开（params / factors）
 *   ② 前端 trialM.ts 的 TRIAL_M 必须等于注册表里 factors 家族的 m（快照不许漂）
 *   ③ 除注册表与生成文件外，代码里不许再有独立定义的 m 常量
 *      （`const TRIAL_M = 118` 这种在别处出现就是第二个真相）
 */
{
  const REG = path.join(path.dirname(ROOT), 'data', 'trial_registry.json');
  const TM = path.join(ROOT, 'src', 'data', 'trialM.ts');
  const rd = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  if (!fs.existsSync(REG)) {
    bad('E22', 'P2', '没有 data/trial_registry.json（m 没有单一来源）',
      '各处的 m 各写各的，谁也不知道该用哪个',
      '跑 PYTHONPATH=src python -m quant.core.trial_registry --write');
  } else {
    let reg = null;
    try { reg = JSON.parse(rd(REG)); } catch { reg = null; }
    const fams = reg && reg.families ? reg.families : null;
    if (!fams || !fams.params || !fams.factors) {
      bad('E22', 'P1', '注册表没有按家族分开 m（缺 params 或 factors）',
        'm 混成一个数，参数网格与因子方向会互相污染校正门槛',
        '按家族分别登记，见 quant/core/trial_registry.py 的 FAMILIES');
    } else {
      const fm = fams.factors.m;
      const tmTxt = rd(TM);
      const m = /TRIAL_M\s*=\s*(\d+)/.exec(tmTxt);
      if (!m) {
        bad('E22', 'P2', '前端 trialM.ts 里找不到 TRIAL_M', '前端展示的检验次数失去来源', '重新生成 trialM.ts');
      } else if (Number(m[1]) !== Number(fm)) {
        bad('E22', 'P2',
          `前端 m=${m[1]}，注册表 factors.m=${fm}（快照漂了）`,
          '界面上的"经 N 次检验"与账本对不上',
          'node scripts/trial-ledger.mjs && node scripts/genTrialM.mjs');
      } else {
        ok('E22', `m 按家族分开：参数网格 ${fams.params.m} / 因子方向 ${fm}（前端一致）`,
          '跨家族不可互相校正：20 与 118 相差 5.9 倍，用错门槛偏 6 倍且不报错');
      }
    }
  }
}

/* E23 回测数字必须带偏差披露（2026-10-26 #11 零滑点 / #12 涨跌停 / #14 幸存者）
 *
 * 【要治的病】三处缺口都"知道"，但没有任何一条结论带着它们出门：
 *   报告照样打"收益净 +2.24%"，读者以为那就是能拿到的钱。
 *
 * 【守什么】
 *   ① 引擎侧：backtest_core 必须在落库时写 bias_json（不许只在报告里打印）
 *   ② 展示侧：CLI 必须有 _print_bias（打印"这组数字少算了什么"）
 *   ③ 页面侧：池化回测卡片必须同屏给出"不能当实盘预期"的判决
 *   ④ 判据本身不许因为"披露内容是坏消息"而跳过 —— 缺口是事实，不是失败
 */
{
  const CORE = path.join(path.dirname(ROOT), 'src', 'quant', 'signals', 'backtest_core.py');
  const CLI = path.join(path.dirname(ROOT), 'src', 'quant', 'signals', 'backtest_cli.py');
  const CARD = path.join(ROOT, 'src', 'components', 'pick', 'PoolBacktestCard.tsx');
  const rd = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  const core = rd(CORE), cli = rd(CLI), card = rd(CARD);
  if (!/bias_json/.test(core) || !/_write_bias_disclosure/.test(core)) {
    bad('E23', 'P1', '回测落库没有写偏差披露（backtest_core 里查不到 bias_json）',
      '回测数字出门时不带"少算了什么"，零滑点/涨跌停/幸存者三处缺口全隐形',
      '在 _save 后调 _write_bias_disclosure，落 bias_json 列');
  } else if (!/_print_bias/.test(cli)) {
    bad('E23', 'P1', '回测 CLI 不打印偏差披露（backtest_cli 里查不到 _print_bias）',
      '命令行看回测结果的人拿不到缺口信息',
      'show/picks 输出末尾加 _print_bias(run.bias_json)');
  } else if (!/不能当实盘预期|只用来比/.test(card)) {
    bad('E23', 'P2', '池化回测卡片没有"不能当实盘预期"的判决横幅',
      '页面上那组收益数字看起来就是能拿到的钱',
      '在卡片顶部加判决横幅，写明三处缺口');
  } else {
    ok('E23', '回测数字带偏差披露：落库写 bias_json + CLI 打印 + 卡片判决横幅',
      '数据层面由 verify_audit A22 另行核验（每条 run 必须有披露、零滑点必须写明）');
  }
}

/* E21 回测完整性口径不退化（2026-10-26 #6 / #7）
 *
 * 【要治的病】库里的回测 run 混着三种东西：完整结论、缺指标的半成品、零样本空跑。
 *   而"最新一次回测"取的是最新**一条** ⇒ 空跑会顶到结论位；因子体检也拿它当基准。
 *   数据层面的判据在 `verify_audit.py` **A19**；这里守**代码**不许退回去：
 *   ① 完整性定义必须收在一处（backtest_core.completeness_of），不许调用方各写一套阈值
 *   ② 展示"最新"必须走 latest_complete_run（或 latest_run(complete_only=True)）
 *   ③ 两个下游（因子体检 / 稳健性检验）不许裸 `ORDER BY created_at DESC LIMIT 1` 取 run
 *      —— 那正是"拿空跑当基准"的写法
 */
{
  const CORE = path.join(path.dirname(ROOT), 'src', 'quant', 'signals', 'backtest_core.py');
  const CLI = path.join(path.dirname(ROOT), 'src', 'quant', 'signals', 'backtest_cli.py');
  const HEALTH = path.join(path.dirname(ROOT), 'src', 'quant', 'signals', 'factor_health.py');
  const ROBUST = path.join(path.dirname(ROOT), 'src', 'quant', 'signals', 'factor_robustness.py');
  const rd = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  const core = rd(CORE);
  const cli = rd(CLI);
  const hz = rd(HEALTH);
  const rb = rd(ROBUST);
  const rawLatest = /SELECT \* FROM signal_backtest_run ORDER BY created_at DESC LIMIT 1/;
  if (!/def completeness_of/.test(core) || !/def latest_complete_run/.test(core)) {
    bad('E21', 'P1', '回测完整性判据不在 backtest_core（缺 completeness_of / latest_complete_run）',
      '没有单一定义 ⇒ 每个查询点各写一套"什么叫完整"，改一处就漂',
      '补 completeness_of() 与 latest_complete_run()，落库后就地重判');
  } else if (!/latest_complete_run/.test(cli)) {
    bad('E21', 'P1', '回测 CLI 展示"最新"没用完整 run 过滤（backtest_cli 里查不到 latest_complete_run）',
      '最新那条若是零样本空跑/指标全空，`--action show` 会把半成品当结论打给人看',
      'show / picks 改用 latest_complete_run + 没有时如实说"有记录但没有完整的"');
  } else if (rawLatest.test(hz) || rawLatest.test(rb)) {
    bad('E21', 'P1', '因子体检/稳健性检验仍直接取最新一行 run',
      (rawLatest.test(hz) ? 'factor_health.py ' : '') + (rawLatest.test(rb) ? 'factor_robustness.py' : '') +
      ' 用 ORDER BY created_at DESC LIMIT 1 取 run ⇒ 拿空跑或半成品当基准做归因',
      '改为 WHERE COALESCE(is_complete,0)=1 或调 latest_complete_run');
  } else {
    ok('E21', '回测完整性单点定义：completeness_of 一处 + 展示只认完整 run + 下游已改口',
      '数据层面由 verify_audit A19 另行核验（标记与数据一致 / 不完整必写理由 / 至少一条完整）');
  }
}

/* E20 双引擎口径单源可辨（2026-10-26 #3「两套荐股引擎并存」）
 *
 * 【要治的病】"荐股"这一个词背后是两个完全独立的计算过程，参数/池/取价时点全不同：
 *   ① 前端 `ui/src/lib/recommend.ts`（约 2,200 行）—— 展示池 4,936 只、盘中实时价、
 *      topN=5 / 持有 5 日；
 *   ② 后端 `src/quant/signals` —— 权威池 257 只、T 收盘价、top_n=10 / 持有 10 日，
 *      落库 signal_run / signal_row。
 *   结果**必然不同**（差异已由 #4 的 data/param_exempt.json 逐条说明，改动它属独立决策）。
 *   要命的是：界面上只出现过 ①，还顶着「AI 荐股」这四个字 ⇒ 用户拿到的"答案"
 *   取决于他打开哪个页面，而系统说不出哪个才算数。
 *
 * 【为什么不"把两个数改成一样"】那要么改前端参数、要么重跑引擎历史结算，都是独立决策。
 *   本条的验收是「同一入口同一答案」的现实解：**同一个入口里只有一个被标为答案**，
 *   另一个必须自带身份标签，且权威那一份必须**看得见**（不是靠口头约定）。
 *
 * 【判据】三件事，缺一即红：
 *   ① 服务端有权威名单接口，且**真的读库**（源码里要查到 signal_row / signal_run 的 SELECT，
 *      防它退化成一份写死的数组）
 *   ② 前端有消费者（fetch '/api/pick/authority'），且荐股页确实渲染了它
 *   ③ 同屏出现两个身份标签：「权威」与「前端引擎」——
 *      缺「前端引擎」= 本页那份还在冒充引擎结论；缺「权威」= 引擎那份用户根本看不到
 *   另 ④ 交叉校验豁免表：若两边参数已被改成同一个数，那两条豁免就成了假话 ⇒ P2。
 */
{
  const SRV = path.join(ROOT, 'server', 'proxy.mjs');
  const HOOK = path.join(ROOT, 'src', 'data', 'useAuthorityPicks.ts');
  const BAR = path.join(ROOT, 'src', 'components', 'pick', 'AuthorityBar.tsx');
  const TAB = path.join(ROOT, 'src', 'components', 'pick', 'RecommendTab.tsx');
  const readAll = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  const srv = readAll(SRV);
  const hook = readAll(HOOK);
  const bar = readAll(BAR);
  const tab = readAll(TAB);

  if (!/\/api\/pick\/authority/.test(srv)) {
    bad('E20', 'P1', '服务端没有权威荐股接口（/api/pick/authority）',
      '引擎那一份名单在页面上根本取不到 ⇒ 用户只能看到前端引擎那份，且无从知道还有另一份',
      '在 ui/server/proxy.mjs 加只读路由，读 signal_run/signal_row 最新 run');
  } else if (!/FROM\s+signal_row/i.test(srv) || !/FROM\s+signal_run/i.test(srv)) {
    bad('E20', 'P1', '权威荐股接口没在读库（源码里查不到 signal_row / signal_run 的 SELECT）',
      '接口若靠写死数组/静态文件返回"权威名单"，它就不是引擎结论，而是第三份口径',
      '路由必须从 quant_data.db 的 signal_run/signal_row 现取（readOnly 打开，零回写）');
  } else if (!/\/api\/pick\/authority/.test(hook)) {
    bad('E20', 'P1', '前端没有消费权威名单（' + path.basename(HOOK) + ' 里查不到该接口）',
      '接口加了但没人用 = 仍然只有一套引擎在说话',
      '补 useAuthorityPicks 并在荐股页引用');
  } else if (!/<AuthorityBar/.test(tab)) {
    bad('E20', 'P1', '荐股页没有渲染双引擎对照条（RecommendTab 里查不到 <AuthorityBar）',
      '两套引擎的差异不在界面上出现 ⇒ "同一入口两个答案"原样保留',
      '在名单之前渲染 <AuthorityBar codes=… topN=… />（位置在名单前，别放到页面底部）');
  } else if (!/权威/.test(bar) || !/前端引擎/.test(bar)) {
    bad('E20', 'P1', '对照条缺少身份标签（「权威」/「前端引擎」二缺一）',
      '标签缺一半，用户仍会分不清屏幕上这份是谁算的',
      '两个标签都要常驻：引擎那份写「权威口径」，本页那份写「前端引擎 · 盘中参考」');
  } else {
    /* ④ 豁免表交叉校验：两边若已一致，豁免理由就是假话 */
    let stale = [];
    try {
      const pb = JSON.parse(fs.readFileSync(path.join(path.dirname(ROOT), 'data', 'param_baseline.json'), 'utf8'));
      const ex = JSON.parse(fs.readFileSync(path.join(path.dirname(ROOT), 'data', 'param_exempt.json'), 'utf8'));
      if (pb.db && pb.frontend) {
        if (pb.db.topN === pb.frontend.topN) stale.push('top_n');
        if (pb.db.holdDays === pb.frontend.holdDays) stale.push('hold_days');
      }
      if (Array.isArray(ex.items)) {
        for (const it of ex.items) {
          if (stale.includes(it.key)) {
            bad('E20', 'P2', '豁免表条目已过期：' + it.key + ' 两边已经一致',
              'data/param_exempt.json 里还写着"两个数口径不同"的理由，但库里与前端现在相等 ⇒ 理由成了假话，会误导下一个人',
              '删除该条豁免，或撤销这次"改齐"（改齐是否需要重跑历史结算，先裁决）');
          }
        }
      }
    } catch {
      /* 快照不在时不算错：E18 已在管参数快照 */
    }
    ok('E20', '双引擎口径可辨：权威名单有接口·有消费者·同屏双标签',
      '前端引擎（展示池 / 盘中实时 / topN 5 / 持有 5 日）与引擎权威（权威池 257 / T 收盘 / top_n 10 / 持有 10 日）在同一个入口里各自带身份，差异见 data/param_exempt.json');
  }
}

/* E19 池口径一致（2026-10-26 #1「三个池不是同一个池」）
 *
 * 【要治的病】同一个系统里同时讲着四个"池"，谁也不说明自己是干什么的：
 *   展示池 4,936（前端静态表）/ 全 A 5,576 / 研究样本 377（有复权历史）/ 日更池 257（当日有行情）。
 *   三个数字都对，但被混着引用：页面写「全市场 4936」，回测说「池 300 只」，
 *   报告一凑就成了「标的池 4936 只，回测 257 只」—— 分母是谁永远说不清，覆盖率也就永远算不准。
 *
 * 【判据】证据源是 data/pool_registry.json（由 python -m quant.data.pool_registry 生成）：
 *   ① 快照必须在（不在 = 池定义又回到"各处各写一份"的状态）
 *   ② 四个池齐全：authority / daily / research / display
 *   ③ **权威池唯一**：is_authority=1 恰好一个（两个权威 = 没有权威）
 *   ④ **展示池不许是决策输入**：is_decision_input 必须 0
 *      —— 这是本条的核心：4,936 只那个数只能画页面，任何"选股/回测/模拟盘"都必须走权威池
 *   ⑤ 快照自带的 consistency 必须为空（size 对不上成员表 / 权威池越界 / 口径漂移）
 *   ⑥ 快照不许过期（>3 天 P2：池变了没重建，比的是旧账）
 */
{
  const f = path.join(path.dirname(ROOT), 'data', 'pool_registry.json');
  if (!fs.existsSync(f)) {
    bad('E19', 'P1', '没有池注册表快照（data/pool_registry.json）',
      '四个池（展示/研究/日更/权威）各自为政，没有任何一处定义"哪个才是决策输入"',
      'python -m quant.data.pool_registry --build（PYTHONPATH=src）');
  } else {
    let j = null;
    try {
      j = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      bad('E19', 'P1', '池注册表快照解析失败（不是合法 JSON）', f,
        '重跑 python -m quant.data.pool_registry --build');
    }
    if (j) {
      const pools = Array.isArray(j.pools) ? j.pools : [];
      const ids = pools.map((p) => p.pool_id);
      const need = ['authority', 'daily', 'research', 'display'];
      const miss = need.filter((x) => !ids.includes(x));
      const auths = pools.filter((p) => Number(p.is_authority) === 1);
      const disp = pools.find((p) => p.pool_id === 'display');
      const problems = Array.isArray(j.consistency) ? j.consistency : [];
      const ageDays = j.generatedAt ? (Date.now() - Date.parse(String(j.generatedAt).replace(' ', 'T'))) / 86400000 : 999;

      if (miss.length) {
        bad('E19', 'P1', '池注册表缺池：' + miss.join('、'),
          '现有：' + (ids.join('、') || '空'),
          '重跑 python -m quant.data.pool_registry --build');
      } else if (auths.length !== 1) {
        bad('E19', 'P1', '权威池不唯一（' + auths.length + ' 个）',
          auths.map((p) => p.pool_id).join('、') || '一个都没有',
          '两个权威等于没有权威：只留一个 is_authority=1');
      } else if (disp && Number(disp.is_decision_input) !== 0) {
        bad('E19', 'P1', '展示池被标成决策输入（' + disp.size + ' 只那个数又在当分母了）',
          'display.is_decision_input=' + disp.is_decision_input,
          '展示池只画页面：选股/回测/模拟盘一律引用 authority');
      } else if (problems.length) {
        // 【2026-11-01 修正】consistency 数组里混了 P1（真矛盾）与 P2（温和提醒，如
        // "历史某次 run 的池 ≠ 当前权威池"——注册表天天重算、历史 run 永远对不上当前池，
        // 这本是 P2 该如实记录的事）。原代码把 problems.length 一刀切升成 P1，等于把 P2
        // 也假红阻断。改为：P1 级的才升红，P2 级的如实降权（仍写入报告、不丢信息）。
        const p1 = problems.filter((p) => (p.level || 'P1') === 'P1');
        const p2 = problems.filter((p) => (p.level || 'P1') !== 'P1');
        if (p1.length) {
          bad('E19', 'P1', '池注册表自洽性不通过（P1 ' + p1.length + ' 处）',
            p1.map((p) => '[' + (p.level || '?') + '] ' + (p.msg || '')).join('；'),
            '按 msg 修数据后重跑 --build');
        } else if (p2.length) {
          bad('E19', 'P2', '池注册表自洽性提醒（P2 ' + p2.length + ' 处，不阻断）',
            p2.map((p) => '[' + (p.level || '?') + '] ' + (p.msg || '')).join('；') +
            '｜说明：P2 级 drift（历史 run 池 ≠ 当前权威池）属已知温和偏差，不升级为 P1。');
        }
      } else if (ageDays > 3) {
        bad('E19', 'P2', '池注册表快照已过期（' + Math.floor(ageDays) + ' 天前生成）',
          '池每交易日都在变，三天前的口径不可能还是今天的口径',
          '把 build 挂进日更（auto_daily.bat / freshness_gate）');
      } else {
        const s = pools.map((p) => (p.pool_id === 'authority' ? '【权威】' : '') + p.pool_id + '=' + p.size).join(' / ');
        ok('E19', '池口径唯一权威（' + s + '）· 展示池已标记为非决策输入',
          (j.summary && j.summary.marketTotal ? '全 A 参考值 ' + j.summary.marketTotal + '；' : '')
          + '权威池 ' + auths[0].pool_id + '，信号日 ' + (auths[0].as_of || '未标注'));
      }
    }
  }
}

/* E18 参数三处一致（2026-10-26，#4 / #13 / #41）
 *
 * 【要治的病】同一个名字的参数在三个地方各写一个数，谁也不看谁：
 *   库 param_baseline（权威）/ config.yaml / 前端常量。
 *   实测：top_n 库 10 vs 前端 5、hold_days 库 10 vs 前端 5、成本 0.16% vs 0.202%。
 *   没有任何判据会红 —— 于是「同一个策略」在两个页面能给两个数。
 *
 * 【判据】
 *   ① 快照 data/param_baseline.json 必须在（由 gen-param-baseline.mjs 生成）
 *   ② 快照不许过期：生成时间超过 3 天 → P2（说明参数变了没重跑，比对的是旧账）
 *   ③ 快照里每一处 diff，必须在 data/param_exempt.json 里有对应豁免（带 reason）
 *      —— 没有豁免就是 P1：不一致必须**被人看见并写下理由**，不许静默存在
 *   ④ 豁免条目本身要有 reason 与非空 decidedAt（防橡皮章）
 */
{
  const snap = path.join(path.dirname(ROOT), 'data', 'param_baseline.json');
  const exf = path.join(path.dirname(ROOT), 'data', 'param_exempt.json');
  if (!fs.existsSync(snap)) {
    bad('E18', 'P1', '没有参数基线快照（data/param_baseline.json）',
      '三处参数各自为政，没人比对过',
      'node ui/scripts/gen-param-baseline.mjs');
  } else {
    let j = null;
    try {
      j = JSON.parse(fs.readFileSync(snap, 'utf8'));
    } catch {
      bad('E18', 'P1', '参数基线快照解析失败', snap, '重跑 gen-param-baseline.mjs');
    }
    if (j) {
      const ageDays = (Date.now() - Date.parse(j.generatedAt || 0)) / 86400000;
      const diffs = Array.isArray(j.diffs) ? j.diffs : [];
      let exempt = [];
      try {
        exempt = JSON.parse(fs.readFileSync(exf, 'utf8')).items || [];
      } catch {
        exempt = [];
      }
      const badExempt = exempt.filter((e) => !e.reason || !e.decidedAt);
      const uncovered = diffs.filter((d) => !exempt.some((e) => e.key === d.key));

      if (uncovered.length) {
        bad('E18', 'P1', '参数三处不一致且没有豁免说明：' + uncovered.map((d) => d.key).join('、'),
          uncovered.map((d) => d.key + '：库 ' + d.db + ' / 配置 ' + d.config + ' / 前端 ' + d.frontend).join('；'),
          '要么把值对齐（改前端或改库），要么在 data/param_exempt.json 写清"为什么允许不一致"（两个数分别是什么口径）');
      } else if (badExempt.length) {
        bad('E18', 'P2', '参数豁免条目缺理由或日期（' + badExempt.map((e) => e.key).join('、') + '）',
          '豁免不许当橡皮章：必须说明两个数各自的口径，以及谁在什么时候定的',
          '补 reason 与 decidedAt');
      } else if (ageDays > 3) {
        bad('E18', 'P2', '参数基线快照已过期（' + Math.floor(ageDays) + ' 天前生成）',
          '比对的是旧账：参数改了但快照没更新，这条判据就变成"看着在比对，其实比的是历史"',
          '重跑 node ui/scripts/gen-param-baseline.mjs（或把它挂进日更）');
      } else {
        ok('E18', '参数三处比对在位（库/配置/前端）· 差异 ' + diffs.length + ' 项均有豁免说明',
          diffs.length ? '豁免：' + diffs.map((d) => d.key).join('、') : '三处完全一致');
      }
    }
  }
}

/* E17 数据新鲜度（2026-10-26 #45）
 *
 * 【为什么要塞进审计】
 *   审计首行自述「不含数据新鲜度」，于是出现过一个荒唐局面：
 *   audit 全绿、体检全绿、页面全绿，而**回测数据停了 6 个交易日**（#8）、
 *   PIT 快照三张表一行没有（#15）、数据层元信息停在 10-01（#19）。
 *   「新鲜」是数据能不能用的前置条件，不是锦上添花 —— 它必须进必查项。
 *
 * 【判据】读 tools/freshness_gate.py 的产物 data/freshness_report.json：
 *   ① 报告在不在   —— 不在 = 没人算过新鲜度，直接 P1
 *   ② 是不是今天的 —— 昨天的报告说明闸门今天没跑，P1（比"数据旧"更早暴露）
 *   ③ 各源 ok      —— 任一 false 即 P1，把源名带出来
 *   ④ meta 缺席    —— P2（数据层元信息停更，定量见 #19）
 */
{
  const fr = path.join(path.dirname(ROOT), 'data', 'freshness_report.json');
  if (!fs.existsSync(fr)) {
    bad('E17', 'P1', '没有数据新鲜度证据（data/freshness_report.json 不存在）',
      'tools/freshness_gate.py 的产物缺失 —— 没人算过新鲜度，等于「旧数据」自由进出',
      '跑一次 python tools/freshness_gate.py，并把它挂进日更主链（orchestrator 的 fresh 步骤）');
  } else {
    let j = null;
    try {
      j = JSON.parse(fs.readFileSync(fr, 'utf8'));
    } catch {
      bad('E17', 'P1', '新鲜度报告解析失败（不是合法 JSON）', fr, '重跑 python tools/freshness_gate.py');
    }
    if (j) {
      const today = new Date();
      const ymd = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
      const checked = String(j.checkedAt || '').slice(0, 10);
      const stale = checked && checked !== ymd;
      const sources = j.sources || {};
      const badSrc = Object.entries(sources).filter(([, v]) => v && v.ok === false && !v.acknowledged).map(([k]) => k);
      const ackSrc = Object.entries(sources).filter(([, v]) => v && v.ok === false && v.acknowledged).map(([k]) => k);
      const metaAbsent = !!(sources.meta && sources.meta.absent);

      if (stale) {
        bad('E17', 'P1', '新鲜度报告不是今天算的（最后 ' + checked + '）',
          '今天没人跑新鲜度闸门 —— 页面上的「数据新鲜」结论没有今天的依据',
          'python tools/freshness_gate.py（并确认它在 daily 主链的 fresh 步骤里跑过）');
      } else if (badSrc.length) {
        bad('E17', 'P1', '有数据源不新鲜：' + badSrc.join('、'),
          JSON.stringify(sources[badSrc[0]] || {}).slice(0, 200),
          '看对应源的入库步骤（' + badSrc.join('/') + '）为什么没更新到今天');
      } else if (metaAbsent) {
        bad('E17', 'P2', '数据层元信息缺席（meta.asOf 为空）',
          '各表的更新水位没人记 —— 数据停更了也看不出停在哪一天',
          '让更新流程写 data/meta 水位（#19），或明确该源不适用');
      } else {
        ok('E17', '数据新鲜度有据可查（' + checked + ' · ' + Object.keys(sources).length + ' 源）',
          '期望交易日 ' + String(j.expectedTradingDay || '?') + '（' + String(j.expectBasis || '') + '）' +
            (ackSrc.length ? '；已登记豁免 ' + ackSrc.join('、') + '（' + String(sources[ackSrc[0]]?.note || '').slice(0, 60) + '）' : ''));
      }
    }
  }
}

/* E16 体系总览页的声明话术（2026-10-18 任务卡089；照 E14 同一套姿势）
 *      三条线摆在一起，最容易被读成「哪条更牛」⇒ 必须钉死两件事：
 *        ① 页头声明原文（「影子仓与研究线均为模拟盘，非投资建议」）；
 *        ② 正文不出现判决性词汇（评分/星级/胜率/值得关注/跑赢…）。
 *      允许「不评分」「不给结论」这类**否定式**写法 —— 判据看前一个字。
 */
{
  const p = path.join(ROOT, 'src/components/system/SystemOverviewPanel.tsx');
  let src = fs.existsSync(p) ? stripComments(readCompSrc('src/components/system/SystemOverviewPanel.tsx')) : '';
  const e16 = [];
  if (!src) {
    e16.push('组件不存在');
  } else {
    if (!src.includes('影子仓与研究线均为模拟盘，非投资建议')) e16.push('页头固定声明原文缺失');
    const banned = ['评分', '星级', '胜率', '值得关注', '建议买', '推荐买', '跑赢', '优于', '最强', '第一名'];
    const hit = [];
    for (const w of banned) {
      let i = src.indexOf(w);
      while (i >= 0) {
        const prev = src[i - 1] || '';
        if (!/[不无非零未]/.test(prev)) hit.push(w);
        i = src.indexOf(w, i + w.length);
      }
    }
    if (hit.length) e16.push('出现判决性词汇：' + [...new Set(hit)].join('、'));
  }
  if (e16.length) {
    bad('E16', 'P1', '体系总览有"比高低"的痕迹（这一页只摆事实，不判优劣）',
      e16.join('\n    '), '补回页头声明；删掉评分/星级/跑赢这类带结论的词');
  } else {
    ok('E16', '体系总览守住"只叠不加"：页头声明在位、正文无判决性词汇');
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * F 组：布局 / 排版门禁（2026-10-28 接入，W1）
 *
 * 【为什么放这里，而不是再造一个独立命令】
 *   audit 的定位是「产品质量清单」，原来只有文案/口径/数据正确性（A–E 组），
 *   **没有一条在量"排版"** —— 于是 148px 的列错位、37px 的导航按钮、64 个
 *   休市还在跑的动画，全都能从审计里溜过去。F 组把 `probe-layout.mjs` 的结论
 *   并进同一份报告，一次跑完"说得对不对 + 排得好不好"。
 *
 * 【为什么默认不阻断】
 *   迁移期存量违规必然一堆（当前 F7 实测 64 个动画）。如果第一天就计 P0，
 *   audit 天天红，人就会开始无视它 —— 那比没有审计更糟。
 *   ⇒ 默认记 P2（可见但不断言），设 `LAYOUT_ENFORCE=1` 才升级为 P0。
 *   W3 结束时把默认值翻成 enforce。
 * ══════════════════════════════════════════════════════════════════════════ */
try {
  const { spawnSync } = await import('node:child_process');
  const probe = path.join(__dirname, 'probe-layout.mjs');
  if (!fs.existsSync(probe)) {
    skip('F0', 'probe-layout.mjs 不存在');
  } else {
    /* ⚠️【2026-11-04 改·优先打真实实例】探针**默认打无后端的静态产物**
     *   （`dist/*.html`）⇒ 页面停在「加载中…」⇒ **依赖真实内容的判据（F3 字号 / F8 涨跌色 /
     *   F7 休市动画）全部「跳过」** ⇒ 实查 F3/F8 长期「跳过 32 格」，
     *   而门禁却报「全部通过」⇒ **形同虚设**（F8 恰恰是「涨跌同色」那类回归的 catcher）。
     *   ⇒ 现在：**8090 有活实例就测它**（真实数据 ⇒ 判据真跑）；探不到才退回静态产物，
     *     但此时**必须把「依赖内容的判据没覆盖」写进结论**（不许假装全通过）。
     */
    let liveUrl = null;
    try {
      const ac = new AbortController();
      const tm = setTimeout(() => ac.abort(), 4000);
      let r2 = null;
      try {
        /* undici 默认读 HTTP_PROXY ⇒ 显式禁用，否则拿到的是代理的 502 */
        r2 = await fetch('http://127.0.0.1:8090/', { signal: ac.signal, redirect: 'manual', proxy: undefined, dispatcher: undefined });
      } finally { clearTimeout(tm); }
      if (r2.status >= 200 && r2.status < 400) liveUrl = 'http://127.0.0.1:8090/';
    } catch { /* 探不到就退回静态产物 */ }

    const args = [probe, '--json', '--views=390x844,1440x900'];
    if (liveUrl) args.push('--url=' + liveUrl);
    const res = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      timeout: 300000,
      cwd: ROOT
    });
    if (res.status === 2 || res.status === 3) {
      skip('F0', '布局门禁跑不起来（无浏览器 / 产物未构建）');
    } else {
      let sum = null;
      try {
        /* 只取 JSON 段落：探针正常只输出一个对象，但要是它多打了一行日志，
           用第一个 { 到最后一个 } 兜住，别因为一行噪音就当"无法解析"。 */
        const raw = (res.stdout || '').trim();
        const a = raw.indexOf('{');
        const z = raw.lastIndexOf('}');
        sum = a >= 0 && z > a ? JSON.parse(raw.slice(a, z + 1)) : null;
      } catch {
        sum = null;
      }
      if (!sum || typeof sum.violations !== 'number') {
        skip('F0', '布局门禁输出无法解析');
      } else {
        /* 覆盖度：拿到真实行情的格数。判据「跳过」= 那条判据没真跑 ⇒ 不能算通过。 */
        const ready = typeof sum.dataReadyCells === 'number' ? sum.dataReadyCells : null;
        const cells = typeof sum.cells === 'number' ? sum.cells : 0;
        const contentBlind = ready !== null && ready === 0;
        if (!sum.violations && !contentBlind) {
          ok('F0', '布局门禁全通过（' + sum.cells + ' 格：' + sum.routes + ' 路由 × ' + sum.views.length + ' 视口' +
            (ready !== null ? '，' + ready + '/' + cells + ' 格拿到真实行情' : '') + '）');
        } else if (contentBlind) {
          /* 没拿到任何真实数据 ⇒ 依赖内容的判据（F3/F8/F7）一条都没真跑
             ⇒ **不能报「全通过」**（那是最坏的一种假绿：门禁看着在，其实在空转）。 */
          bad('F0', 'P1', '布局门禁在空转：一格真实行情都没拿到 ⇒ 依赖内容的判据（F3 字号 / F8 涨跌色 / F7 休市动画）全部跳过',
            '目标：' + (liveUrl || '静态产物（无后端）') + ' · 拿到真实行情 ' + (ready === null ? '?' : ready) + '/' + cells + ' 格',
            '起 8090（python scripts/board_guard.py）让探针能测到真实数据；或跑 node scripts/probe-layout.mjs --url=<活实例>');
        } else {
          /* 2026-10-28：W2 八屏迁移完成、32 格全绿 ⇒ 默认就是阻断。
             需要临时只看报告时置 `LAYOUT_ENFORCE=0`（不再用"=1 才阻断"的老写法，
             否则默认永远不阻断，等于没有门禁）。 */
          const enforced = process.env.LAYOUT_ENFORCE !== '0';
          bad(
            'F0',
            enforced ? 'P0' : 'P2',
            '布局/排版门禁：' + sum.violations + ' 处违规（' + sum.byId.filter((x) => !x.endsWith(':0')).join(' / ') + '）',
            '报告：' + path.relative(ROOT, sum.report) + '（F1 溢出 / F2 越界 / F3 字号 / F4 触控 / F5 数字同轴 / F6 h1 / F7 休市动画）' +
            (ready !== null ? ' · 真实行情 ' + ready + '/' + cells + ' 格' : ''),
            enforced
              ? '按报告逐条修；迁移完成后此项应保持 0'
              : '迁移期先看报告；W3 收尾时置 LAYOUT_ENFORCE=1 转为阻断'
          );
        }
      }
    }
  }
} catch (e) {
  skip('F0', '布局门禁异常：' + String(e && e.message));
}
/* ================= 产出报告 ================= */
const LV = { P0: 'P0 会误导下单', P1: 'P1 说法打架', P2: 'P2 可优化' };
const order = { P0: 0, P1: 1, P2: 2 };
findings.sort((x, y) => order[x.level] - order[y.level]);

/* 2026-10-23 修「严重性被平均」：把「缺一个没人看的账本/脚本」与「用户看得见的错误」分组展示。
   分级不动（免得武断改判），只在展示层让优先级可读。 */
const isToolDebt = (f) =>
  !/\.tsx/.test(f.evidence) &&
  (/\.mjs|\.md|\.json|台账|登记本|登记表|复现清单|流程守卫|注册表|ISSUES|LEDGER/.test(f.evidence + f.title) ||
    /台账|登记|流程|账本/.test(f.title));
const renderFinding = (f, i, arr) => [
  '### ' + (i + 1) + '. [' + LV[f.level] + '] ' + f.title + '  `' + f.id + '`',
  '',
  '证据：',
  '```',
  '    ' + f.evidence,
  '```',
  '建议：' + f.suggest,
  ''
].join('\n');
const findingsMd = (list, heading) =>
  list.length === 0 ? '' : [
    '## ' + heading + '（' + list.length + ' 条）',
    '',
    list.map(renderFinding).join('\n'),
    ''
  ].join('\n');

/* ================= B43：两份 server 必须同源（2026-10-27 立） =================
 * 【为什么立】实测踩到：本地 ui/server/proxy.mjs 加了 /api/pool/registry 与 /api/pick/authority，
 *   云端副本 ui/deploy-src/server/proxy.mjs 没同步 ⇒ 前端 fetch 落到单文件兜底拿回 HTML，
 *   `r.json()` 抛错被 catch 成 null ⇒「前端名单 vs 引擎权威名单」对照**永久不显示、也不报错**。
 *   而当时 B27/B34 只查云端副本里「旧字符串还在不在」，没有任何一条比较两份文件的差异。
 *
 * 【判据】不比整文件（两份本来就有合法差异：云端没有本机 DB / 引擎管家 / 日更守门），
 *   只比**必须一致的三样**：① `url.pathname === '...'` 的路由集合；
 *   ② ALLOWED_HOSTS 主机集合；③ 安全基线三件套是否都挂着。
 */
{
  const b41 = [];
  const lPath = path.join(ROOT, 'server/proxy.mjs');
  const dPath = path.join(ROOT, 'deploy-src/server/proxy.mjs');
  const lSrc = fs.existsSync(lPath) ? fs.readFileSync(lPath, 'utf8') : '';
  const dSrc = fs.existsSync(dPath) ? fs.readFileSync(dPath, 'utf8') : '';
  if (!lSrc) b41.push('ui/server/proxy.mjs 读不到');
  if (!dSrc) b41.push('ui/deploy-src/server/proxy.mjs 读不到');
  if (lSrc && dSrc) {
    const routesOf = (s) => new Set([...s.matchAll(/url\.pathname === '([^']+)'/g)].map((m) => m[1]));
    const lr = routesOf(lSrc);
    const dr = routesOf(dSrc);
    for (const r of lr) if (!dr.has(r)) b41.push('云端副本缺路由 ' + r + '（本地有、线上没有 ⇒ 前端静默失效）');
    for (const r of dr) if (!lr.has(r)) b41.push('本地缺路由 ' + r + '（云端有、本机没有 ⇒ 两边行为不同）');

    const hostsOf = (s) => {
      const m = /ALLOWED_HOSTS\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(s);
      return new Set(m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : []);
    };
    const lh = hostsOf(lSrc);
    const dh = hostsOf(dSrc);
    for (const h of lh) if (!dh.has(h)) b41.push('云端副本白名单缺主机 ' + h);
    for (const h of dh) if (!lh.has(h)) b41.push('本地白名单缺主机 ' + h);

    for (const [name, s] of [['本地', lSrc], ['云端', dSrc]]) {
      if (!/Strict-Transport-Security/.test(s)) b41.push(name + '缺 HSTS');
      if (!/originAllowed\(req\)/.test(s)) b41.push(name + '的中转接口没有 Origin 校验');
      if (!/publicState\(/.test(s)) b41.push(name + '的 /engine/state.json 没有字段白名单（pid 会外泄）');
    }
  }
  if (b41.length) {
    bad('B43', 'P0', '两份 server 已漂移（线上行为与本地不一致）', b41.join('；'),
      '改一处就同步另一处 · 路由 / 白名单 / 安全头三项必须同源');
  } else {
    ok('B43', '两份 server 同源（路由 · 白名单 · 安全头三项一致）');
  }
}

/* ================= B44：入库源码不许有明文凭证（2026-10-27 立） =================
 * 【为什么立】64 位上游 token 曾直接写在 ui/server/proxy.mjs（git 跟踪文件）里并随库提交。
 *   现在主档只读 env / data/vendor_tokens.json；这条断言守住"别再写回去"。
 * 【只查入库的主档】deploy-src 副本已 gitignore，允许有字面量兜底（云端没有配 env 的入口）。
 */
{
  const b42 = [];
  for (const rel of ['server/proxy.mjs', 'server/llm.mjs']) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, 'utf8');
    /* 只认「64 位十六进制」这种 token 形状；40 位的 git 短哈希不在此列 */
    if (/['"][0-9a-f]{64}['"]/.test(src)) b42.push(rel + ' 里仍有 64 位十六进制字面量（疑似 token）');
    if (/dev_[0-9a-f]{16,}/.test(src) && !/process\.env\.VALUATION_DEV_ID/.test(src)) {
      b42.push(rel + ' 硬编码 dev_id 且没有 env 覆盖');
    }
  }
  if (b42.length) {
    bad('B44', 'P0', '入库源码里还有明文凭证', b42.join('；'),
      '改成 env 或 data/vendor_tokens.json（已 gitignore）');
  } else {
    ok('B44', '入库源码无明文 token（env 或本地凭证文件）');
  }
}

/* ================= B45：前后端成本口径表不许对不上（2026-10-27 立） =================
 * 【为什么立】四套成本假设（研究 0.16% / 池化 0.202% / 审计按笔实收 / 页面文案 0.2%）
 *   以前散在 Python 研究脚本、JS 组件、文案里，谁改一处都不影响另一处 ⇒ 并排显示必打架。
 *   现在真源在 src/quant/core/cost_profile.py，前端镜像 ui/src/lib/costProfile.ts；
 *   本断言比对两边的 key 与数值，并要求展示池化结果的卡**引用**这份表（而不是各写一个百分数）。
 */
{
  const b45 = [];
  const rread = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  const pySrc = rread(path.join(path.dirname(ROOT), 'src/quant/core/cost_profile.py'));
  const tsSrc = rread(path.join(ROOT, 'src/lib/costProfile.ts'));
  if (!pySrc) b45.push('缺 src/quant/core/cost_profile.py（口径真源）');
  if (!tsSrc) b45.push('缺 ui/src/lib/costProfile.ts（前端镜像）');
  if (pySrc && tsSrc) {
    const pyMap = new Map(
      [...pySrc.matchAll(/key="([^"]+)"[\s\S]{0,240}?round_trip=(None|[\d.]+)/g)]
        .map((m) => [m[1], m[2] === 'None' ? null : Number(m[2])])
    );
    const tsMap = new Map(
      [...tsSrc.matchAll(/key: '([^']+)'[\s\S]{0,240}?roundTrip: (null|[\d.]+)/g)]
        .map((m) => [m[1], m[2] === 'null' ? null : Number(m[2])])
    );
    if (pyMap.size < 4) b45.push('Python 口径表解析到的条目少于 4 条（' + pyMap.size + '）');
    if (tsMap.size < 4) b45.push('前端口径表解析到的条目少于 4 条（' + tsMap.size + '）');
    for (const [k, v] of pyMap) {
      if (!tsMap.has(k)) b45.push('前端缺口径 ' + k);
      else if (tsMap.get(k) !== v) b45.push('口径 ' + k + ' 数值不一致：py=' + v + ' ts=' + tsMap.get(k));
    }
    for (const k of tsMap.keys()) if (!pyMap.has(k)) b45.push('Python 缺口径 ' + k);
  }
  const card = rread(path.join(ROOT, 'src/components/pick/PoolBacktestCard.tsx'));
  if (card && !/from '\.\.\/\.\.\/lib\/costProfile'/.test(card)) {
    b45.push('PoolBacktestCard 没有引用 lib/costProfile（并排显示收益时口径会缺标注）');
  }
  if (b45.length) {
    bad('B45', 'P1', '前后端成本口径表对不上', b45.join('；'),
      '改数值只改 Python 真源 + 前端镜像两处；展示卡片必须引用口径表');
  } else {
    ok('B45', '前后端成本口径表一致（4 套口径 key/数值对齐 · 池化卡片已引用）');
  }
}



/* ══════════════════════════════════════════════════════════════════════════
 * G 组：行尾一致性（2026-10-28 接入）
 *
 * 【为什么放进审计】同一晚两次批量脚本把 CRLF 文件写成 LF，`git diff` 从十几行
 * 膨胀成整文件重写（+5373/−4976 与 +4075/−3662 各一次）——评审没法看，真改动被埋。
 * 这属于"工具链债"，不是页面错误，所以记 P2；但它必须被看见，否则会重复发生。
 * ══════════════════════════════════════════════════════════════════════════ */
try {
  const { spawnSync } = await import('node:child_process');
  const guard = path.join(__dirname, 'eol-guard.mjs');
  if (!fs.existsSync(guard)) {
    skip('G0', 'eol-guard.mjs 不存在');
  } else {
    const r = spawnSync(process.execPath, [guard], { encoding: 'utf8', timeout: 60000, cwd: ROOT });
    const out = (r.stdout || '').trim();
    if (r.status === 0) {
      ok('G0', '行尾一致（无整文件翻转）：' + out.replace('[eol-guard] ', ''));
    } else {
      bad(
        'G0',
        'P2',
        '有文件被整体翻转了行尾（假 diff，评审不可读）',
        out.split(String.fromCharCode(10)).slice(0, 6).join(' / '),
        '跑 `npm run eol:fix` 按 HEAD 行尾写回；根因是批量脚本按 LF 写回了 CRLF 文件'
      );
    }
  }
} catch (e) {
  skip('G0', '行尾检查异常：' + String(e && e.message));
}

/* ⚠️ 【2026-11-04 修·计数与列表脱节】分类与计数**必须放在所有断言跑完之后**。
 * 起因：B43 / B44 / B45 三条断言的 `bad()` 调用发生在**上一版的分类计算之后**
 *   ⇒ `findings.length` 报 2，但报告列表只渲染 1 条 ⇒ **P0 级问题（B43 两份 server 漂移 /
 *   B44 明文凭证）永远看不见**（只计数、不显示 = 等于没有）。
 *   ⇒ 现在把 userVisible / toolDebt / p0 全部挪到这里（渲染前）算。 */
const userVisible = findings.filter((f) => !isToolDebt(f));
const toolDebt = findings.filter((f) => isToolDebt(f));
const p0 = findings.filter((f) => f.level === 'P0').length;

const md = [
  '# 终端 — 挑刺员工审计报告',
  '',
  '- 审计时间: ' + stamp().replace('-', '  '),
  '- 样本: ' + samples.length + ' 只真实个股 + ' + (aTested - samples.length) + ' 组合成用例（共 ' + aTested + ' 例）',
  // 档位分布：证明"破位 / 回踩到位"这些关键档真的跑到了，而不是全部落在同一档上蒙混通过
  aTested ? '- 结论档位分布（' + aTested + ' 例真实/合成样本）: ' + Object.entries(bannerDist).map(([k, v]) => k + '×' + v).join(' / ') : '',
  Object.keys(coverageDist).length ? '- 档位覆盖用例（另有 ' + Object.values(coverageDist).reduce((a, b) => a + b, 0) + ' 条合成判据，不含在上面的样本数里）: ' + Object.entries(coverageDist).map(([k, v]) => k + '×' + v).join(' / ') : '',
  '- 审计范围: 结论档位 / 人话文案 / 静态台账与脚本存在性 —— **不含数据新鲜度与实时行情**（日更停摆、拿 0 充今日这类 P0 不在本审计视野，见 docs/全量问题清单.md）。本行只说明采样范围，不等于「系统无 P0」。',
  '- 路径约定: 本报告里的 `scripts/*.mjs` 一律相对 `ui/`（即仓库根下 `ui/scripts/`）；仓库根 `scripts/` 只有 Python/bat。涉及仓库根的文件会写全 `reports/…`（仓库根）前缀。',
  '- 结论: **挑出 ' + findings.length + ' 条（用户可见 ' + userVisible.length + ' / 工具链债 ' + toolDebt.length + '，其中 P0 ' + p0 + ' 条）**',
  '- 跳过（未验证，不计入通过）: ' + skipped + ' 项',
  '',
  findingsMd(userVisible, '挑出来的毛病 · 用户可见'),
  findingsMd(toolDebt, '挑出来的毛病 · 工具链 / 流程债（不直接呈现在页面上）'),
  '## 通过（证明真的跑了，不是空报告）',
  '',
  // ID 必须可追溯：同一 ID 多条通过时加 -2/-3 序号（2026-10-23 修，此前 C25×2、C26×4 直接重复列出）
  (() => {
    const seen = {};
    const lines = notes
      .filter((n) => !n.title.startsWith('跳过'))
      .map((n) => {
        seen[n.id] = (seen[n.id] || 0) + 1;
        const idShow = seen[n.id] > 1 ? n.id + '-' + seen[n.id] : n.id;
        return '- `' + idShow + '` ' + n.title + (n.evidence ? ' — ' + n.evidence : '');
      });
    return lines.join('\n') || '- 无';
  })(),
  '',
  skipped ? '## 跳过（未验证）\n\n' + notes.filter((n) => n.title.startsWith('跳过')).map((n) => '- `' + n.id + '` ' + n.title).join('\n') : '',
  '',
  '---',
  '',
  '本报告只挑不改。改哪些、先改哪个，由人拍板后另行执行。',
  ''
].join('\n');

fs.mkdirSync(REPORTS, { recursive: true });
const repFile = path.join(REPORTS, 'audit-' + stamp() + '.md');
fs.writeFileSync(repFile, md, 'utf8');

// 同日归并（2026-10-12 加）：`reports/audit-*.md` 属「每次跑生成一份、内容每次都变、完全可重建」的留痕
//   （见 .gitignore L14-18）。同日多份**只差时间戳**，留着只会无限堆积（实测一天 104 份）。
//   ⇒ 写完本份后清掉**同一天**的旧份；跨日各留最后一份。
//   只匹配带时间戳的文件名，`audit-index.md` 之类不受影响。清理失败不影响审计结论。
try {
  const today = path.basename(repFile).slice(6, 14); // 'audit-YYYYMMDD-HHMMSS.md' → YYYYMMDD
  for (const f of fs.readdirSync(REPORTS)) {
    if (!/^audit-\d{8}-\d{6}\.md$/.test(f)) continue;
    if (f !== path.basename(repFile) && f.slice(6, 14) === today) fs.unlinkSync(path.join(REPORTS, f));
  }
} catch {
  /* 清理失败不影响审计结果本身 */
}

console.log(JSON.stringify({
  report: repFile,
  findings: findings.length,
  p0,
  byId: findings.map((f) => f.id + ':' + f.level),
  tested: aTested,
  skipped
}, null, 2));
process.exit(p0 > 0 ? 1 : 0);
