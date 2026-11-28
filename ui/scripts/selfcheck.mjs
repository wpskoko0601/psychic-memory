/**
 * 终端 - 自动自检脚本（交易日午间 12:00-13:00 定时执行）
 * 检查项:
 *   1. 数据源连通性（腾讯批量报价 / 东财列表 / 新浪行业树 / 腾讯K线 / 腾讯分时）
 *   2. 构建健康（tsc --noEmit）
 *   3. 单文件版完整性（存在 / 体积 / 关键模块 / HTML 闭合）
 *   4. 自动备份（更新原始数据 + 生成可恢复快照）
 *   5. 数据时效性与合理性（报价时间戳 / K线最新日期 / 分时最新时间 / 全市场价格与涨跌幅越界样本）
 *   6. 市场预警（超前预判：普跌/过热/恐慌/冰点/指数急挫）
 * 输出: reports/selfcheck-<时间戳>.md 报告 + stdout JSON 摘要
 * 用法: node scripts/selfcheck.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { doBackup, BACKUP_KEEP, BACKUP_OLD_KEEP } from './backup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const REPORTS_DIR = path.join(PROJECT_ROOT, 'reports');
const SINGLE = path.join(PROJECT_ROOT, 'dist', '合纵量化终端-单文件版.html');

function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

/* ---------------- 时效判定工具 ---------------- */
// 交易日唯一真源：src/utils/tradingCalendar.ts（动态加载；加载失败回退「只跳周末」旧口径，节假日会被多算——宁多勿漏）
let CAL = null;
export async function loadCalendar() {
  if (CAL) return CAL;
  try {
    CAL = await import(pathToFileURL(path.join(PROJECT_ROOT, 'src', 'utils', 'tradingCalendar.ts')).href);
  } catch {
    CAL = null;
  }
  return CAL;
}
function isTradingDay(d) {
  if (CAL && CAL.isTradingDay) return CAL.isTradingDay(d);
  const w = d.getDay();
  return w >= 1 && w <= 5;
}
// 交易时段（分钟）：9:30-11:30、13:00-15:00
function sessionOf(now) {
  const t = now.getHours() * 60 + now.getMinutes();
  if (t >= 570 && t <= 690) return 'am';
  if (t >= 780 && t <= 900) return 'pm';
  return t > 690 && t < 780 ? 'break' : 'closed';
}
function minOfDay(hhmm) {
  const m = /^(\d{2}):?(\d{2})$/.exec(String(hhmm));
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}
// 与 now 之间的自然日差
function dayDiff(dayStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Math.round((new Date().setHours(0, 0, 0, 0) - d.getTime()) / 86400000);
}
// 本地日期 YYYY-MM-DD（原用 toISOString 取的是 UTC 日期，北京时间早 8 点前会差一天）
function localDateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// 两个日期之间的交易日数（走交易日历；日历不可用时回退为工作日数）
export function workdayGap(aStr, bStr, cal = CAL) {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(aStr));
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(bStr));
  if (!m1 || !m2) return null;
  const d1 = new Date(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const d2 = new Date(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  const isTD = (d) => (cal && cal.isTradingDay) ? cal.isTradingDay(d) : (d.getDay() >= 1 && d.getDay() <= 5);
  let cnt = 0;
  const cur = new Date(Math.min(d1.getTime(), d2.getTime()));
  const end = Math.max(d1.getTime(), d2.getTime());
  while (cur.getTime() < end) {
    cur.setDate(cur.getDate() + 1);
    if (cur.getTime() >= end) break; // 严格两端都不算（旧写法会把 end 当天也计进去，差一天）
    if (isTD(cur)) cnt++;
  }
  return cnt;
}

const EM_FS = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048';
// 新浪 json_v2 返回非标准 JSON（键无引号）→ 规范化
function normSinaJson(t) {
  return t.replace(/([{,])\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":');
}

/* 全市场列表：东财 → 新浪 hs_a 回退 */
async function probeEmList() {
  const east = await probe('全市场列表(东财)', 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=5&po=1&np=1&fltt=2&invt=2&fid=f12&fs=' + EM_FS + '&fields=f12,f14,f13', (t) => {
    let n0 = 0;
    try { n0 = (JSON.parse(t).data?.diff ?? []).length; } catch {}
    return { ok: n0 > 0, rows: n0 };
  });
  if (east.ok) { east.name = '全市场列表(东财·主)'; return east; }
  const sina = await probe('全市场列表(新浪hs_a·回退)', 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=100&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page', (t) => {
    let ok = false; let n0 = 0;
    try { const j = JSON.parse(normSinaJson(t)); ok = Array.isArray(j) && j.length >= 10; n0 = ok ? j.length : 0; } catch {}
    return { ok, rows: n0, err: ok ? undefined : '东财不可达且新浪解析失败' };
  });
  sina.name = '全市场列表(新浪hs_a·东财不可达已回退)';
  const tx = await probe('全市场列表(腾讯抽样·回退)', 'https://qt.gtimg.cn/q=sh600000,sz000001,sz000002,sz000063,sh601318,sz300750,sh600519,sz002594,sh688981', (t) => {
    let n = 0;
    try { n = (t.match(/="([^"]*)"/g) || []).length; } catch {}
    return { ok: n >= 5, rows: n };
  });
  tx.name = '全市场列表(腾讯抽样·回退)';
  return tx;
}

async function probe(name, url, parser) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': UA, Referer: 'https://gu.qq.com/' },
    });
    const text = await r.text();
    const info = parser ? parser(text, r) : { len: text.length };
    return { name, ok: r.status === 200 && info.ok !== false, status: r.status, ms: Date.now() - t0, ...info };
  } catch (e) {
    return { name, ok: false, ms: Date.now() - t0, err: String(e).slice(0, 90) };
  }
}

async function checkSources() {
  // 腾讯报价：解析 14 位时间戳（YYYYMMDDHHMMSS）与指数涨跌幅
  const txQuote = await probe('腾讯批量报价', 'https://qt.gtimg.cn/q=sh600000,sz000001,sz399001,sh000001', (t) => {
    let qtime = null;
    let idxPct = null;
    try {
      const m = t.match(/v_sh000001="([^"]*)"/);
      if (m) {
        const f = m[1].split('~');
        idxPct = Number(f[32] ?? NaN);
      }
      const m2 = t.match(/v_sh600000="([^"]*)"/);
      if (m2) {
        const f = m2[1].split('~');
        const ts14 = f[30] ?? '';
        if (/^\d{14}$/.test(ts14)) qtime = ts14;
        else {
          const mm = t.match(/\d{14}/);
          if (mm) qtime = mm[0];
        }
      }
    } catch {}
    return { ok: t.includes('v_sh600000=') && t.includes('v_sh000001='), len: t.length, qtime, idxPct };
  });
  const emList = await probeEmList();
  emList.required = false;
  const sinaTree = await probe('新浪行业树(辅助·可选)', 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodes?node=hangye&num=100&page=1', (t) => {
    let ok = false;
    try {
      ok = Array.isArray(JSON.parse(t)) && JSON.parse(t).length >= 2;
    } catch {}
    return { ok };
  });
  sinaTree.required = false;
  const txKline = await probe('腾讯K线(newfqkline)', 'https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=sh600000,day,,,80,qfq', (t) => {
    let n = 0;
    let lastDate = null;
    try {
      const d = JSON.parse(t).data.sh600000;
      const arr = d.qfqday ?? d.day ?? [];
      n = arr.length;
      if (arr.length) lastDate = String(arr[arr.length - 1][0]);
    } catch {}
    return { ok: n > 10, rows: n, lastDate };
  });
  const txMinute = await probe('腾讯分时', 'https://ifzq.gtimg.cn/appstock/app/minute/query?code=sh600000', (t) => {
    let n = 0;
    let lastTime = null;
    try {
      const d = JSON.parse(t).data?.sh600000?.data;
      const arr = Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : d?.data?.data ?? [];
      n = arr.length;
      if (arr.length) lastTime = String(arr[arr.length - 1]).split(' ')[0];
    } catch {}
    return { ok: n > 0, rows: n, lastTime };
  });
  return { txQuote, emList, sinaTree, txKline, txMinute };
}

// 全市场核心样本（质量与市场宽度统计）：东财成交额前300 → 新浪hs_a 前300
async function emSample() {
  const east = [];
  for (let pn = 1; pn <= 3; pn++) {
    try {
      const r = await fetch(
        `https://push2.eastmoney.com/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f6&fs=${EM_FS}&fields=f12,f14,f2,f3`,
        { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': UA } }
      );
      const j = JSON.parse(await r.text());
      const diff = j.data?.diff ?? [];
      for (const d of diff) east.push({ code: String(d.f12 ?? ''), price: Number(d.f2), pct: Number(d.f3) });
      if (diff.length < 100) break;
    } catch { break; }
  }
  if (east.length >= 100) return { src: '东财', rows: east };
  const sina = [];
  for (let page = 1; page <= 3; page++) {
    try {
      const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${page}&num=100&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page`;
      const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': UA } });
      const t = await r.text();
      const j = JSON.parse(normSinaJson(t));
      if (!Array.isArray(j)) break;
      for (const d of j) sina.push({ code: String(d.code ?? d.symbol ?? ''), price: Number(d.trade), pct: Number(d.changepercent) });
      if (j.length < 100) break;
    } catch { break; }
  }
  if (sina.length >= 100) return { src: '新浪', rows: sina };
  return txSample();
}

/* 腾讯批量报价抽样（与产品主流程一致：内置代码表 + 腾讯 qt.gtimg.cn）
   从 src/data/stockList.ts 提取沪深代码（剔除北交所/科创板），分 50 只/批拉实时报价 */
async function txSample() {
  const codes = [];
  try {
    const stockListPath = new URL('../src/data/stockList.ts', import.meta.url);
    const txt = fs.readFileSync(stockListPath, 'utf-8');
    const re = /\["(\d{6})\","([^"]*)","(SH|SZ|BJ)","([^"]*)\"]/g;
    let m;
    while ((m = re.exec(txt))) {
      const code = m[1];
      const mk = m[3];
      if (mk === 'BJ' || /^68/.test(code)) continue; // 与产品一致：剔除北交所/科创板
      codes.push(code);
      if (codes.length >= 300) break;
    }
  } catch { /* 读表失败走空 */ }
  const rows = [];
  const B = 50;
  for (let i = 0; i < codes.length; i += B) {
    const chunk = codes.slice(i, i + B).map((c) => (c.startsWith('6') ? 'sh' : 'sz') + c);
    try {
      const r = await fetch('https://qt.gtimg.cn/q=' + chunk.join(','), {
        signal: AbortSignal.timeout(10000),
        headers: { 'User-Agent': UA },
      });
      const t = await r.text();
      for (const line of t.split('\n')) {
        const mm = /="([^"]*)"/.exec(line);
        if (!mm) continue;
        const f = mm[1].split('~');
        if (f.length < 35) continue;
        const raw = String(f[2] ?? '');
        const code = /^[a-zA-Z]{2}/.test(raw) ? raw.slice(2) : raw;
        rows.push({ code, price: Number(f[3]), pct: Number(f[32]) });
      }
    } catch { /* 该批失败跳过 */ }
  }
  if (rows.length >= 100) return { src: '腾讯', rows };
  return { src: '无', rows: [] };
}

function checkDataQuality(sample, src) {
  const warnings = [];
  const n = sample.rows.length;
  let badPrice = 0;
  let badPct = 0;
  let up = 0;
  let down = 0;
  let limitUp = 0;
  let limitDown = 0;
  for (const r of sample.rows) {
    const price = r.price;
    const pct = r.pct;
    const code = r.code;
    if (!Number.isFinite(price) || price <= 0) { badPrice++; continue; }
    if (!Number.isFinite(pct)) continue;
    const cyb = /^(30|68)/.test(code);
    if (pct >= 25 || pct <= -25) badPct++;
    else if (pct > 0) up++;
    else if (pct < 0) down++;
    if (cyb) { if (pct >= 19.8) limitUp++; if (pct <= -19.8) limitDown++; }
    else { if (pct >= 9.8) limitUp++; if (pct <= -9.8) limitDown++; }
  }
  const upRatio = n ? up / n : 0;
  if (n < 100) warnings.push(`全市场样本仅 ${n} 条（东财/新浪均受限），市场宽度统计置信度低`);
  if (badPrice > 0) warnings.push(`全市场样本中 ${badPrice} 只现价异常（≤0 或非数字，多为停牌/新股）`);
  if (badPct > 0) warnings.push(`全市场样本中 ${badPct} 只涨跌幅越界（>25%，多为新股首日或数据口径），需核实`);

  const now = new Date();
  const session = sessionOf(now);
  let quoteFresh = null;
  if (src.txQuote.qtime) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(src.txQuote.qtime);
    if (m) {
      const qd = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
      const diffMin = Math.round((now.getTime() - qd.getTime()) / 60000);
      if (isTradingDay(now) && (session === 'am' || session === 'pm')) {
        quoteFresh = diffMin <= 10;
        if (!quoteFresh) warnings.push(`腾讯报价时间戳 ${src.txQuote.qtime} 距当前已 ${diffMin} 分钟，交易时段内数据疑似未刷新`);
      } else if (isTradingDay(now) && session === 'break') {
        quoteFresh = diffMin <= 100; // 午休 11:30-13:00 允许
        if (!quoteFresh) warnings.push(`午休时段报价时间戳 ${src.txQuote.qtime} 陈旧（${diffMin} 分钟）`);
      } else {
        // 非交易时段：允许到最近交易日
        quoteFresh = !isTradingDay(now) ? true : diffMin < 600;
      }
    }
  }

  let klineFresh = null;
  if (src.txKline.lastDate) {
    const gap = workdayGap(src.txKline.lastDate, localDateStr(now));
    if (gap !== null) {
      klineFresh = gap <= 3; // 容错周末/节假日
      if (!klineFresh) warnings.push(`腾讯K线最新日期 ${src.txKline.lastDate}，距今天相隔 ${gap} 个交易日，疑似陈旧`);
    }
  }

  let minuteFresh = null;
  if (src.txMinute.lastTime) {
    const lt = minOfDay(src.txMinute.lastTime);
    if (Number.isFinite(lt) && isTradingDay(now) && (session === 'am' || session === 'pm')) {
      const nowMin = now.getHours() * 60 + now.getMinutes();
      minuteFresh = Math.abs(nowMin - lt) <= 15;
      if (!minuteFresh) warnings.push(`腾讯分时最新时间 ${src.txMinute.lastTime}，距当前 ${Math.abs(nowMin - lt)} 分钟，交易时段内疑似未刷新`);
    } else {
      minuteFresh = true;
    }
  }

  const ok = n >= 100 && (klineFresh !== false) && (quoteFresh !== false) && (minuteFresh !== false);
  return {
    ok,
    items: {
      sample: n,
      sampleSrc: sample.src,
      up, down, limitUp, limitDown,
      // 单位＝百分数(0~100)，与项目唯一真源一致（src/lib/recommend.ts: `upRatio: number; // 上涨占比 %`）。
      // ⚠️ 下游只能 fmt 直接格式化，**不许再 ×100**（2026-10-08 曾因此把 28.3% 打成「2830%」）。
      upRatio: Number((upRatio * 100).toFixed(1)),
      badPrice, badPct,
      quoteTime: src.txQuote.qtime ?? '-',
      klineLastDate: src.txKline.lastDate ?? '-',
      minuteLastTime: src.txMinute.lastTime ?? '-',
      session,
    },
    warnings,
  };
}

/** 百分比健全性护栏：本项目的百分比一律是 0~100 的「百分数」。
 *  2026-10-08 曾因"存的时候 ×100、显示的时候又 ×100"，把 28.3% 打成「2830%」
 *  （reports/selfcheck-20261008-113845.md）—— 这里把同类错误从"静默输出怪数字"变成显式报错。 */
export function assertPctSane(v, label) {
  if (!Number.isFinite(v)) return v;
  if (v < 0 || v > 100) {
    throw new Error(`自检内部错误：${label} = ${v}，越界（应为 0~100 的百分数）—— 检查是否重复 ×100`);
  }
  return v;
}

// 超前预判：基于核心样本宽度 + 指数给出市场预警
function marketAlert(q) {
  assertPctSane(q.items.upRatio, '核心样本上涨占比');
  const alerts = [];
  // upRatio 已是百分数(0~100)，此处只做格式化，**不再 ×100**。
  const pct = (x) => (Number.isFinite(x) ? assertPctSane(x, '百分比').toFixed(0) + '%' : '—');
  if (q.items.sample >= 100) {
    if (q.items.upRatio < 30) alerts.push({ level: 'warn', text: `普跌环境：核心样本上涨家数占比 ${pct(q.items.upRatio)}，建议降仓防守；新开仓只做超跌反抽或强势缩量回踩` });
    if (q.items.limitUp >= 60) alerts.push({ level: 'warn', text: `情绪过热：核心样本涨停 ${q.items.limitUp} 家，警惕高位股分歧炸板，追高需谨慎` });
    if (q.items.limitDown >= 40) alerts.push({ level: 'danger', text: `恐慌加剧：核心样本跌停 ${q.items.limitDown} 家，谨防流动性风险，规避高位补跌股` });
    if (q.items.limitUp < 5 && q.items.limitDown >= 20) alerts.push({ level: 'info', text: `情绪冰点：涨停稀少而跌停偏多，关注次日修复信号与超跌龙头的反抽机会` });
  }
  if (Number.isFinite(q.txQuote.idxPct) && q.txQuote.idxPct < -1.5) {
    alerts.push({ level: 'danger', text: `上证指数当日 ${q.txQuote.idxPct.toFixed(2)}%，指数大幅下挫，规避高位追涨，等待企稳` });
  }
  if (Number.isFinite(q.txQuote.idxPct) && q.txQuote.idxPct > 1.2) {
    alerts.push({ level: 'info', text: `上证指数当日 +${q.txQuote.idxPct.toFixed(2)}%，指数走强，可适度提高仓位参与主线` });
  }
  return alerts;
}

async function checkBuild() {
  const t0 = Date.now();
  // 直调本地 tsc（不经过 cmd.exe/npx）。注意：本环境 spawnSync 一律被沙箱 EBUSY 拦，必须用异步 spawn。
  const tscBin = path.join(PROJECT_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  return await new Promise((resolve) => {
    let out = '';
    const p = spawn(process.execPath, [tscBin, '--noEmit', '-p', path.join(PROJECT_ROOT, 'tsconfig.json')], { cwd: PROJECT_ROOT, shell: false });
    const timer = setTimeout(() => { try { p.kill(); } catch { /* 已退出 */ } out += '\n[超时 180s，按失败处理]'; }, 180000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', (e) => { clearTimeout(timer); resolve({ name: 'TypeScript 构建检查', ok: false, ms: Date.now() - t0, output: 'spawn 失败: ' + e.message }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ name: 'TypeScript 构建检查', ok: code === 0, ms: Date.now() - t0, output: out.slice(0, 300) }); });
  });
}

function checkSingleFile() {
  const out = { name: '单文件版完整性', ok: false, size: 0 };
  if (!fs.existsSync(SINGLE)) { out.err = '文件不存在'; return out; }
  const size = fs.statSync(SINGLE).size;
  const content = fs.readFileSync(SINGLE, 'utf-8');
  const hasKline = content.includes('newfqkline');
  /* 【2026-10-26 巡检 #36】这里原来只认「智能荐股」四个字 —— 而那个页签在工单里
     已经定名为「AI 荐股」（见 RecommendTab.tsx 文件头）。文案一改，这条判据就**永远红**，
     报的还是 "hasRec:false"（看起来像"荐股模块丢了"），实际是判据认的是旧名字。
     改成认一组可接受的标签，任一个在就算有：既兼容改名前，也兼容改名后。 */
  const REC_LABELS = ['AI 荐股', 'AI荐股', '智能荐股'];
  const recHit = REC_LABELS.find((k) => content.includes(k)) || '';
  const hasRec = !!recHit;
  const closed = content.trimEnd().endsWith('</html>');
  out.size = size;
  out.ok = size > 500_000 && hasKline && hasRec && closed;
  if (!out.ok) out.detail = JSON.stringify({ size, hasKline, hasRec, closed });
  else out.detail = '体积 ' + (size / 1048576).toFixed(2) + ' MB · K线 ✓ · 荐股 ✓（认到「' + recHit + '」）· HTML 闭合 ✓';
  return out;
}

/* ---------------- 研究产物新鲜度（回测最近跑没跑）----------------
 * 【为什么要有这一项】2026-10-12 加。此前"成绩单是 10-01 跑的、行情已经到 10-09"
 *   这件事**没有任何地方能一眼看到** —— 界面照常展示那份成绩单，看不出它已经过期。
 *   口径与数据源都要可查：成绩单真源 = `src/data/backtestScore.ts`（由 backtest.mjs 生成），
 *   行情真源 = `_cache/long-kline`（回测同源数据，不是另拉一个接口，避免两把尺子）。 */
function latestKlineDate(sampleN = 40) {
  const LK = path.join(PROJECT_ROOT, '_cache', 'long-kline');
  let files = [];
  try { files = fs.readdirSync(LK).filter((f) => f.endsWith('.json')).sort(); } catch { return { date: null, files: 0, used: 0 }; }
  if (files.length === 0) return { date: null, files: 0, used: 0 };
  // ⚠️ 必须**均匀抽样**：文件按代码排序，取头 40 只全是深市老股（000001 起），
  //    它们的日K末日期未必代表全池（部分票停牌/退市会更早）。
  const step = Math.max(1, Math.floor(files.length / sampleN));
  let maxDate = '';
  let used = 0;
  for (let i = 0; i < files.length && used < sampleN; i += step) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(LK, files[i]), 'utf8'));
      const bars = d.bars;
      if (!Array.isArray(bars) || bars.length === 0) continue;
      const last = bars[bars.length - 1].date;
      if (typeof last === 'string' && last > maxDate) maxDate = last;
      used++;
    } catch { /* 坏文件跳过，不影响抽样 */ }
  }
  return { date: maxDate || null, files: files.length, used };
}

/** 两个 YYYY-MM-DD 之间隔几个交易日（b 晚于 a 为正）。交易日历加载失败时回退「只跳周末」。 */
function tradingDaysBetween(a, b) {
  if (!a || !b) return null;
  const d0 = new Date(String(a) + 'T00:00:00');
  const d1 = new Date(String(b) + 'T00:00:00');
  if (Number.isNaN(d0.getTime()) || Number.isNaN(d1.getTime())) return null;
  const sign = d1 >= d0 ? 1 : -1;
  const lo = new Date((sign > 0 ? d0 : d1).getTime());
  const hi = sign > 0 ? d1 : d0;
  let n = 0;
  while (lo < hi) { lo.setDate(lo.getDate() + 1); if (isTradingDay(lo)) n++; }
  return sign * n;
}

/** 研究产物新鲜度。**不并入 allOk** —— 回测滞后不影响软件运行，
 *  报「存在异常」会变成狼来了；它单列一行、进 summary，让该看的人看到。 */
function checkResearchFreshness() {
  const out = { name: '研究产物新鲜度', ok: true, warn: false };
  const scorePath = path.join(PROJECT_ROOT, 'src', 'data', 'backtestScore.ts');
  if (!fs.existsSync(scorePath)) {
    out.ok = false;
    out.detail = '成绩单不存在（src/data/backtestScore.ts）⇒ 界面「策略成绩单」展示的是空数据';
    return out;
  }
  const txt = fs.readFileSync(scorePath, 'utf8');
  out.generatedAt = (/"generatedAt":\s*"([^"]+)"/.exec(txt) || [])[1] || null;
  out.segTo = (/"range":\s*\{[\s\S]*?"to":\s*"([^"]+)"/.exec(txt) || [])[1] || null;
  const lk = latestKlineDate();
  out.dataLast = lk.date;
  out.klineFiles = lk.files;
  out.lagTD = tradingDaysBetween(out.segTo, lk.date); // 数据比回测区间末晚几个交易日
  try { out.reportCount = fs.readdirSync(REPORTS_DIR).filter((f) => /^backtest-.*\.md$/.test(f)).length; } catch { out.reportCount = 0; }
  // 提醒的两种情形分开记因，报告里才能说清「为什么提醒」（不是笼统一句 warn）
  out.reasons = [];
  if (!out.generatedAt || !out.segTo) out.ok = false;
  else {
    if (typeof out.lagTD === 'number' && out.lagTD >= 5) out.reasons.push('成绩单落后行情数据 ' + out.lagTD + ' 个交易日');
    if (out.reportCount === 0) out.reasons.push('原始报告 reports/backtest-*.md 缺失（成绩单还在，支撑它的报告不在了 ⇒ 证据链断了）');
    if (out.reasons.length) out.warn = true;
  }
  return out;
}

/* ---------------- 报告 ↔ 数据一致性（文件被意外改动）----------------
 * 守的真源是 `DATA-LEDGER.json` + `scripts/data-ledger.mjs`（建于 2026-10-12），
 * **不在这里重写一套** —— 同一件事只能有一个判决来源。
 * ⚠️ 本环境 spawnSync 恒 EBUSY（连 python.exe 也一样），必须用异步 spawn。 */
async function checkDataLedger() {
  const t0 = Date.now();
  return await new Promise((resolve) => {
    let out = '';
    const p = spawn(process.execPath, [path.join(PROJECT_ROOT, 'scripts', 'data-ledger.mjs')], { cwd: PROJECT_ROOT, shell: false });
    const timer = setTimeout(() => { try { p.kill(); } catch { /* 已退出 */ } out += '\n[超时 60s，按失败处理]'; }, 60000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', (e) => { clearTimeout(timer); resolve({ name: '报告↔数据一致性', ok: false, ms: Date.now() - t0, output: 'spawn 失败: ' + e.message }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ name: '报告↔数据一致性', ok: code === 0, ms: Date.now() - t0, output: out.trim() }); });
  });
}

/** 给报告附加复现清单（audit A22：最近生成的报告必须带 manifest，否则 P1）。
 *  不加这一步，自检报告自己就会变成「不可复现的一次性口述」，
 *  而且巡检员 15:30 跑 audit 时会立刻报 A22 —— 等于健康检查自己制造噪音。
 *  report-manifest.mjs 对已有 manifest 段是**原地替换**（幂等），重复跑安全。 */
async function attachManifest(repFile) {
  return await new Promise((resolve) => {
    let out = '';
    const p = spawn(process.execPath, [path.join(PROJECT_ROOT, 'scripts', 'report-manifest.mjs'), '--attach', repFile], { cwd: PROJECT_ROOT, shell: false });
    const timer = setTimeout(() => { try { p.kill(); } catch { /* 已退出 */ } }, 60000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(timer); resolve(false); });
    p.on('close', (code) => { clearTimeout(timer); resolve(code === 0 && fs.readFileSync(repFile, 'utf8').includes('REPORT-MANIFEST:BEGIN')); });
  });
}

async function main() {
  const started = ts();
  await loadCalendar(); // 时效判定走交易日历（加载失败自动回退周末口径）
  const src = await checkSources();
  const sourceChecks = [src.txQuote, src.emList, src.sinaTree, src.txKline, src.txMinute];
  const sample = await emSample();
  const quality = checkDataQuality(sample, src);
  const alerts = marketAlert({ items: quality.items, txQuote: src.txQuote });
  const build = await checkBuild();
  const single = checkSingleFile();
  const research = checkResearchFreshness();
  const ledger = await checkDataLedger();
  const backup = await doBackup();

  const allOk =
    sourceChecks.filter((c) => c.required !== false).every((c) => c.ok) &&
    build.ok &&
    single.ok &&
    ledger.ok &&
    backup.singleFileExists &&
    quality.ok;

  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const stamp = backup.stamp;
  const q = quality.items;
  const report = [
    '# 合纵量化 自检报告',
    '',
    '- 自检时间: ' + started,
    '- 总体结论: **' + (allOk ? '全部通过' : '存在异常，见下方明细') + '**',
    '- 研究产物: ' + (research.ok ? (research.warn ? '⚠️ ' : '✅ ') : '❌ ') + (research.generatedAt || '—') + ' 的成绩单｜行情数据到 ' + (research.dataLast || '—') + '｜落后 ' + (research.lagTD ?? '—') + ' 个交易日',
    '',
    '## 1. 数据源连通性',
    '',
    '| 数据源 | 结果 | 状态码 | 耗时 | 说明 |',
    '|---|---|---|---|---|',
    ...sourceChecks.map((c) => `| ${c.name}${c.required === false ? '（辅助）' : ''} | ${c.ok ? '✅ 正常' : '❌ 异常'} | ${c.status ?? '-'} | ${c.ms}ms | ${c.rows ? '数据 ' + c.rows + ' 条' : c.err ?? ''}${c.lastDate ? '，最新 ' + c.lastDate : ''}${c.lastTime ? '，最新 ' + c.lastTime : ''}${c.qtime ? '，报价 ' + c.qtime : ''} |`),
    '',
    '## 2. 数据时效性与合理性',
    '',
    `- 全市场核心样本: ${q.sample} 只（来源 ${q.sampleSrc}）｜上涨 ${q.up} / 下跌 ${q.down}｜涨停 ${q.limitUp} / 跌停 ${q.limitDown}｜上涨占比 ${q.upRatio}%`,
    `- 价格异常（≤0）: ${q.badPrice} 只｜涨跌幅越界（>25%）: ${q.badPct} 只`,
    `- 腾讯报价时间戳: ${q.quoteTime}｜K线最新: ${q.klineLastDate}｜分时最新: ${q.minuteLastTime}｜时段: ${q.session}`,
    quality.warnings.length
      ? '⚠️ 数据质量预警:\n' + quality.warnings.map((w) => '  - ' + w).join('\n')
      : '- ✅ 无数据质量预警',
    '',
    '## 3. 市场预警（超前预判）',
    '',
    alerts.length ? alerts.map((a) => `- [${a.level === 'danger' ? '⚠️ 高风险' : a.level === 'warn' ? '❗ 注意' : 'ℹ️ 提示'}] ${a.text}`).join('\n') : '- 当前无显著异常信号，维持现有策略',
    '',
    '## 4. 构建健康',
    '',
    '- ' + (build.ok ? '✅ tsc --noEmit 通过（' + build.ms + 'ms）' : '❌ tsc 检查失败: ' + build.output),
    '',
    '## 5. 单文件版完整性',
    '',
    '- ' + (single.ok ? '✅ 完整（' + (single.size / 1024 / 1024).toFixed(2) + ' MB，含K线模块与「AI 荐股」页）' : '❌ ' + (single.detail ?? single.err ?? '异常')),
    '',
    '## 6. 数据备份（更新原始数据）',
    '',
    /* 【2026-10-26 版本化】报告里必须出现版本号 —— 出问题第一句话是「你那是哪一版」，
       报告不写版本，事后只能翻备份目录猜。 */
    '- 版本: **v' + (backup.version || '?') + '**（可回退的版本：`node scripts/rollback.mjs --list`）',
    '- 快照目录: `' + backup.snapshotDir + '`',
    '- 单文件快照: `' + backup.singleFile + '`（' + (backup.singleFileBytes / 1024 / 1024).toFixed(2) + ' MB）',
    '- 文件数: ' + backup.fileCount + ' 个，共 ' + (backup.totalBytes / 1024 / 1024).toFixed(1) + ' MB',
    /* 【2026-10-26】这三个数字/说法原来都写死在文案里：份数写「30」（实际早改成 3）。
       份数改成从 backup.mjs 导出读；内容没变时也要说清「这次并没有新建一份」，
       否则报告读起来像"刚备份过"，其实复用的是几小时前那份。 */
    '- 保留策略: 活动区最近 ' + BACKUP_KEEP + ' 份 + `_old/` 兜底 ' + BACKUP_OLD_KEEP + ' 份（超出自动清理）',
    ...(backup.deduped
      ? ['- 本次: **内容与上一份一致 ⇒ 未新建快照**，复用上面这份（省 ' +
         ((backup.savedBytes || 0) / 1024 / 1024).toFixed(1) + ' MB）；要新还原点用 `node scripts/backup.mjs --force`']
      : []),
    '',
    '## 7. 研究产物新鲜度（回测最近跑没跑）',
    '',
    research.ok
      ? (research.warn
        ? '- ⚠️ 需关注：' + (research.reasons.join('；') || '—')
        : '- ✅ 成绩单与行情数据同步（落后 ' + research.lagTD + ' 个交易日，<5）')
      : '- ❌ ' + (research.detail || '成绩单缺失或字段读不出'),
    '- 成绩单 `' + (research.generatedAt || '—') + '`（回测区间至 ' + (research.segTo || '—') + '）',
    '- 行情数据 `_cache/long-kline` 到 **' + (research.dataLast || '—') + '**（' + (research.klineFiles ?? '-') + ' 只，与回测同源，不另拉接口）',
    '- 回测原始报告（`reports/backtest-*.md`）: ' + research.reportCount + ' 份' + (research.reportCount === 0 ? ' —— **缺失**；重跑 `node scripts/backtest.mjs` 会同时产出新成绩单与新报告' : ''),
    '- 判据: 落后行情 ≥5 个交易日 **或** 原始报告缺失 ⇒ 提醒（不并入总体结论：回测滞后不影响软件运行）',
    '',
    '## 8. 报告 ↔ 数据一致性（文件被意外改动）',
    '',
    ledger.ok
      ? '- ✅ 登记本校验通过：被报告引用的数据文件笔数与登记一致（**没有无痕改动**）'
      : '- ❌ **存在不一致（P1）**：数据被改但未登记 ⇒ 引用它的报告已成孤证，需复核',
    '- 校验耗时 ' + ledger.ms + 'ms｜真源 `DATA-LEDGER.json` + `scripts/data-ledger.mjs`（同一件事只有一个判决来源，此处不重写一套）',
    '',
    '```',
    ledger.output.split('\n').slice(-8).join('\n'),
    '```',
    '',
    '## 9. 结论',
    '',
    allOk ? '- 软件运行稳定，数据源全部可达，数据时效性与合理性通过，已备份最新数据。' : '- 存在异常项，请人工介入或等待下次自检自动修复。',
    '',
  ].join('\n');

  const repFile = path.join(REPORTS_DIR, 'selfcheck-' + stamp + '.md');
  fs.writeFileSync(repFile, report, 'utf-8');
  const manifestOk = await attachManifest(repFile);

  console.log(JSON.stringify({
    allOk,
    repFile,
    manifestOk,
    summary: {
      sources: sourceChecks.map((c) => [c.name, c.ok]),
      qualityOk: quality.ok,
      quality: { sample: q.sample, upRatio: q.upRatio, limitUp: q.limitUp, limitDown: q.limitDown, badPrice: q.badPrice, badPct: q.badPct, quoteTime: q.quoteTime, klineLastDate: q.klineLastDate, minuteLastTime: q.minuteLastTime, warnings: quality.warnings },
      alerts,
      buildOk: build.ok,
      singleOk: single.ok,
      research: {
        ok: research.ok, warn: research.warn,
        generatedAt: research.generatedAt, segTo: research.segTo,
        dataLast: research.dataLast, lagTD: research.lagTD, reportCount: research.reportCount,
      },
      ledgerOk: ledger.ok,
      calendar: CAL && CAL.isTradingDay ? 'tradingCalendar' : 'fallback-weekday',
      backup: { dir: backup.snapshotDir, files: backup.fileCount, single: backup.singleFileBytes },
    },
  }, null, 2));
}

// 直接运行才执行主流程（被 import 做测试时不触发）
const __isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (__isMain) {
  main().catch((e) => {
    console.error('SELFCHECK_FAIL', e);
    process.exit(1);
  });
}
