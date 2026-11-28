// 机构调研 · 确认段取数（2024-01-01 起）
// 按权威池(authority, 278)逐票抓 RPT_ORG_SURVEY；可断点续跑、指数退避。
//
// ⚠️ 东财 pageNumber 硬上限 = 50 页（50 * pageSize50 = 2500 行）
//    调研热点股(如 002050)2024+ 超过 2500 行 => 第 51 页起永久 code 9701 服务器繁忙。
//    修法: 超量票自动降级为「季度窗口分段取」，每窗行数远低于上限。
//    判据: 先取第 1 页读 count; count<=2450 走平铺; 否则走季度窗口。
//
// 产物: ui/_cache/org-survey-confirm/events.json ({events:[...]}，**版本化写入**)
//        ui/_cache/org-survey-confirm/done.json  (已完成 code, 续跑进度；未登记, 裸写无妨)
//
// ⚠️ `events.json` **走 `writeVersioned`**（A28：登记在册的数据不许裸 fs.writeFileSync 直写）——
//    它是「结论依赖的数据」（痕迹表与组合级重放的输入），被静默覆盖 = 旧版结论无法复算。
import fs from 'node:fs';
import path from 'node:path';
import { writeVersioned } from './dataVersion.mjs';

const DIR = path.resolve(import.meta.dirname, '..', '_cache/org-survey-confirm');
const REL_EVENTS = '_cache/org-survey-confirm/events.json';
const POOL = JSON.parse(fs.readFileSync(path.join(DIR, 'pool.json'), 'utf8'));
const CODES = POOL.codes;
const DONE = loadDone();
const EVENTS = loadEvents();

const BASE = 'https://datacenter.eastmoney.com/api/data/v1/get';
const COLS = 'SECURITY_CODE,SECURITY_NAME_ABBR,NOTICE_DATE,RECEIVE_START_DATE';
const PAGE = 50;
const FLAT_MAX = 2450;      // <= 50 页
const SEG_MAX_PAGES = 48;   // 单窗翻页上限，留 2 页余量

function lastDay(y, m){ return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
// 季度窗口: 2024Q1 .. 2026Q4(截到 2026-11-04)
const WINDOWS = [];
for (let y = 2024; y <= 2026; y++) {
  for (let q = 1; q <= 4; q++) {
    const m0 = (q - 1) * 3 + 1, m1 = m0 + 2;
    const first = `${y}-${String(m0).padStart(2,'0')}-01`;
    if (first > '2026-11-04') continue;
    const last = (y === 2026 && q === 4) ? '2026-11-04' : `${y}-${String(m1).padStart(2,'0')}-${lastDay(y, m1)}`;
    WINDOWS.push([first, last]);
  }
}

function loadDone(){ try { return new Set(JSON.parse(fs.readFileSync(path.join(DIR,'done.json'),'utf8'))); } catch { return new Set(); } }
function saveDone(){ fs.writeFileSync(path.join(DIR,'done.json'), JSON.stringify([...DONE])); }
function loadEvents(){ try { return JSON.parse(fs.readFileSync(path.join(DIR,'events.json'),'utf8')); } catch { return []; } }
function saveEvents(){ writeVersioned(REL_EVENTS, { events: EVENTS }); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const enc = s => encodeURIComponent(s);

async function getPage(code, page, noticeFilter){
  const filter = `(SECURITY_CODE=${enc(`"${code}"`)})(${enc(`(NOTICE_DATE>'${noticeFilter}')`)})`;
  const url = `${BASE}?reportName=RPT_ORG_SURVEY&columns=${COLS}&filter=${filter}&pageSize=${PAGE}&pageNumber=${page}&sortColumns=NOTICE_DATE&sortTypes=1&client=PC&source=WEB`;
  let lastErr = '';
  for (let attempt=0; attempt<5; attempt++){
    try {
      const res = await fetch(url, { headers: { 'User-Agent':'Mozilla/5.0', 'Referer':'https://data.eastmoney.com/' } });
      if (!res.ok) throw new Error('HTTP '+res.status);
      const j = await res.json();
      // 9201 = 返回数据为空 = 「该窗口/该票无记录」, 不是失败 ⇒ 直接当空结果, 不重试
      if (!j.success) {
        if (j.code === 9201 || /返回数据为空/.test(j.message || '')) return { data: [], pages: 0, count: 0 };
        throw new Error('api '+j.code+' '+j.message);
      }
      return j.result;
    } catch (e) {
      lastErr = e.message;
      const wait = 800 * Math.pow(2, attempt);
      process.stderr.write(`  [${code}] p${page} retry${attempt+1} (${e.message}); ${wait}ms\n`);
      await sleep(wait);
    }
  }
  throw new Error(`[${code}] p${page} exhausted: ${lastErr}`);
}

function absorb(rows){
  let n = 0;
  for (const row of (rows||[])){
    const nd = (row.NOTICE_DATE||'').slice(0,10);
    if (!nd) continue;
    EVENTS.push({ code: row.SECURITY_CODE, name: row.SECURITY_NAME_ABBR||'', noticeDate: nd, receiveDate: (row.RECEIVE_START_DATE||'').slice(0,10) });
    n++;
  }
  return n;
}

async function fetchFlat(code, count){
  const pages = Math.min(Math.ceil(count / PAGE), 50);
  for (let p = 2; p <= pages; p++){
    const r = await getPage(code, p, '2024-01-01');
    absorb(r.data);
    if (p % 4 === 0) await sleep(80);
  }
}

async function fetchWindowed(code){
  for (const [first, last] of WINDOWS){
    let p = 1, total = null;
    while (true){
      const filter = `(SECURITY_CODE=${enc(`"${code}"`)})(${enc(`(NOTICE_DATE>='${first}')`)})(${enc(`(NOTICE_DATE<='${last}')`)})`;
      const url = `${BASE}?reportName=RPT_ORG_SURVEY&columns=${COLS}&filter=${filter}&pageSize=${PAGE}&pageNumber=${p}&sortColumns=NOTICE_DATE&sortTypes=1&client=PC&source=WEB`;
      let r = null, err = null;
      for (let attempt=0; attempt<5; attempt++){
        try {
          const res = await fetch(url, { headers: { 'User-Agent':'Mozilla/5.0', 'Referer':'https://data.eastmoney.com/' } });
          if (!res.ok) throw new Error('HTTP '+res.status);
          const j = await res.json();
          if (!j.success) {
            // 9201 = 该窗口无记录 ⇒ 空窗口, 跳过该窗口 (不重试、不报错)
            if (j.code === 9201 || /返回数据为空/.test(j.message || '')) { r = { data: [], pages: 0 }; break; }
            throw new Error('api '+j.code+' '+j.message);
          }
          r = j.result; break;
        } catch (e) { err = e.message; await sleep(800*Math.pow(2,attempt)); }
      }
      if (!r) throw new Error(`[${code}] window ${first}~${last} p${p} exhausted: ${err}`);
      if (total === null) total = r.pages;
      absorb(r.data);
      if (!r.data || !r.data.length || p >= total || p >= SEG_MAX_PAGES) break;
      p++;
      await sleep(80);
    }
    await sleep(80);
  }
}

async function fetchCode(code){
  const r = await getPage(code, 1, '2024-01-01');
  const count = r.count ?? (r.data||[]).length;
  if (count <= FLAT_MAX){
    absorb(r.data);
    await fetchFlat(code, count);
  } else {
    process.stderr.write(`  [${code}] HOT count=${count} > ${FLAT_MAX} => 季度窗口分段\n`);
    await fetchWindowed(code);   // 窗口模式从第1页重取, 不复用上面那页
  }
  return count;
}

(async () => {
  const pending = CODES.filter(c => !DONE.has(c));
  console.log(`pool=${CODES.length} done=${DONE.size} pending=${pending.length} events_so_far=${EVENTS.length}`);
  let n = 0;
  for (const code of pending){
    for (let i = EVENTS.length - 1; i >= 0; i--) if (EVENTS[i].code === code) EVENTS.splice(i, 1); // 幂等: 重取前清旧行
    try {
      await fetchCode(code);
      DONE.add(code); n++;
      if (n % 20 === 0){ saveEvents(); saveDone(); console.log(`  progress: ${DONE.size}/${CODES.length} codes, ${EVENTS.length} rows`); }
    } catch (e){
      process.stderr.write(`[${code}] FAILED: ${e.message}\n`);
      saveEvents(); saveDone();
      process.exit(1);
    }
  }
  saveEvents(); saveDone();
  console.log(`DONE. codes=${DONE.size} rows=${EVENTS.length}`);
})();
