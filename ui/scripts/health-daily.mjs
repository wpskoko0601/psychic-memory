/**
 * scripts/health-daily.mjs —— 卡102：每日盘后全面体检（从内部到面子）
 *
 * 【它解决什么】
 *   以前「今天系统有没有毛病」要靠人点开几个页面看，谁看、看哪几页、看到什么算毛病，全凭当时心情。
 *   这个脚本把它变成**每天 15:30 固定跑一遍的清单**：内部引擎 → 中间管线 → 面子，
 *   外加三条「用户抓过的病」的结构探头（导航复制品 / 同数打架 / 页签增删改名）。
 *
 * 【三条铁律（卡面写死，改代码前先读这三行）】
 *   ① 自动修**只碰展示层**：文案口径、样式、折叠态、加载失败重试。
 *      数据重算 / 判据 / 引擎参数 / localStorage 结构**一律只报不修** —— 处置永远是人。
 *   ② 体检数据**不进管线**（E13）：产物只写 `reports/health-daily/` 与 `src/data/healthDaily.ts`，
 *      没有任何业务模块读它；本脚本也不写任何业务数据文件。
 *   ③ 体检自己挂了必须**显性缺席**：整体 try/catch，出错也写一份 `absent` 报告，
 *      页面显示「体检缺席」而不是白屏或假装全绿。
 *
 * 【跑法】
 *   node scripts/health-daily.mjs                 # 常规（交易日 15:30 由定时任务调）
 *   node scripts/health-daily.mjs --no-shots      # 不截图（快，调试用）
 *   node scripts/health-daily.mjs --no-fix        # 只报不修
 *   node scripts/health-daily.mjs --inject=yellow # 构造演示：造一条 🟡（orange / red 同理）
 *   node scripts/health-daily.mjs --selftest      # 不写任何文件，只跑判据（probe 用）
 *
 * 【产物】
 *   reports/health-daily/<YYYY-MM-DD>.json   当日结构化报告（留 30 天）
 *   reports/health-daily/<YYYY-MM-DD>.md     当日人读版
 *   reports/health-daily/shots/<date>/*.png  当日截图
 *   src/data/healthDaily.ts                  进前端的数据（构建期内联）
 */
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { profDir, profClean } from './lib/prof.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ARGV = process.argv.slice(2);
const has = (f) => ARGV.includes(f);
const argVal = (k) => (ARGV.find((a) => a.startsWith('--' + k + '=')) || '').split('=')[1] || '';

const NO_SHOTS = has('--no-shots');
const NO_FIX = has('--no-fix');
const SELFTEST = has('--selftest');
const RERENDER = has('--rerender');
const CLEAN = has('--clean');   /* 构造帧用：先把所有检查压成绿，再注入目标级别 */
const INJECT = argVal('inject');           /* yellow / orange / red：构造演示用 */
const QUIET = has('--quiet');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = Number(process.env.HD_PORT || 9462);
const PAGE_URL = pathToFileURL(path.join(ROOT, 'publish', 'index.html')).href;
const OUT_DIR = path.join(ROOT, 'reports', 'health-daily');
const SHOT_DIR = path.join(OUT_DIR, 'shots');
const TS_OUT = path.join(ROOT, 'src', 'data', 'healthDaily.ts');
const TAB_REG = path.join(ROOT, 'scripts', 'health', 'tab-registry.json');
const LS_REG = path.join(ROOT, 'scripts', 'health', 'localstorage-keys.json');
const KEEP_DAYS = 30;

const DATE = argVal('date') || ymd(new Date());
const STAMP = new Date();
const HHMM = String(STAMP.getHours()).padStart(2, '0') + ':' + String(STAMP.getMinutes()).padStart(2, '0');
/* ⚠️ 报告里写的「几点」= 这次读数的时刻，不是脚本跑的时刻。
   `--rerender` 只是把已有报告重新嵌进前端常量，若拿当前时钟冒充读数时刻，
   页面就会把 07:51 的读数标成 08:05（2026-10-26 实测踩到）。 */
let TIME_SHOWN = HHMM;

function ymd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => fs.existsSync(path.join(ROOT, p));
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

/* ══════════ 结果收集 ══════════ */
const checks = [];
function add(id, layer, name, level, detail, extra = {}) {
  const rec = { id, layer, name, level, detail: String(detail ?? ''), ...extra };
  checks.push(rec);
  if (!QUIET) {
    const icon = { green: '🟢', yellow: '🟡', orange: '🟠', red: '🔴' }[level] || '⚪';
    console.log('  ' + icon + ' ' + id.padEnd(4) + ' L' + layer + ' ' + name + (detail ? '  —— ' + detail : ''));
  }
  return rec;
}
const ok = (id, layer, name, detail, extra) => add(id, layer, name, 'green', detail, extra);

/* ══════════ A 段：文件层（不开浏览器，读本机真实数据）══════════ */
/* ══════════ 引擎（卡103）══════════
 * 体检只读引擎的落盘件，不替它重算、不替它修（红线照旧：数据/判据处置永远是人）。
 *   B15 引擎同步：state.json 里 sync.ok=false ⇒ 🟠（补丁②：同步失败不许只在控制台喊）
 *   H16 引擎存活：心跳超 10 分钟 ⇒ 🟠（B15 查的是「最后一次同步成不成」，引擎死了照样绿；
 *       2026-10-26 实测停了 46 分钟，两张判据表全绿 ⇒ 补这一条）
 *   昨日运行记录：报告首行固定输出，给"昨天引擎到底跑没跑"一个可追责的交代（补丁④）
 */
function enginePaths() {
  const dataDir = path.join(ROOT, 'engine-data');
  return {
    state: path.join(dataDir, 'state.json'),
    runs: path.join(dataDir, 'runs'),
    hb: path.join(dataDir, 'heartbeat.json')
  };
}

function engineSyncCheck() {
  const { state } = enginePaths();
  if (!fs.existsSync(state)) {
    add('B15', 3, '引擎同步（state.json → 发布目录）', 'green', '引擎未接入（P0 起接管，未接入不扣分）');
    return;
  }
  try {
    const st = JSON.parse(fs.readFileSync(state, 'utf8'));
    const sync = st.sync || {};
    if (sync.ok) {
      const hm = (iso) => {
        const d = new Date(iso);
        return Number.isNaN(d.getTime()) ? '—' : String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      };
      add('B15', 3, '引擎同步（state.json → 发布目录）', 'green',
        '同步 ✓ ' + hm(sync.at) + ' · ' + (sync.targets || []).length + ' 个目标 · 生成 ' + hm(st.generatedAt));
    } else {
      add('B15', 3, '引擎同步（state.json → 发布目录）', 'orange',
        '同步失败：' + JSON.stringify((sync.failed || []).slice(0, 2)) + ' ⇒ 页面读到的是旧快照');
    }
  } catch (e) {
    add('B15', 3, '引擎同步（state.json → 发布目录）', 'orange', 'state.json 读不动：' + e.message);
  }
}

/* ══════════ H16：引擎是否还活着（2026-10-26 补）══════════
 * 【编号】体检自己的编号统一走 H 前缀 —— 原来写 B16，而 audit.mjs 里 B16 是「AI 判活」
 *   （B16~B20），两套判据撞号 ⇒ 台账引用 B16 会被 E10 当成「真有这条断言」**假通过**，
 *   可它指的完全是另一件事。体检侧凡与 audit 段冲突的一律 H 前缀。
 * 【为什么必须加这一条】2026-10-26 实测：引擎 07:32 心跳停、进程没了，
 *   而 `audit` 报 0 条、体检报 100 分全绿 —— 因为 B15 查的是「state.json 里的
 *   sync.ok」，那是**最后一次成功时的快照**，引擎死了快照当然还是好的。
 *   于是「引擎停了 46 分钟」这种事在两张判据表里都是绿的，属于最坏的一种假绿：
 *   界面照常显示昨日读数，今天 15:45/15:52/21:10 的定时作业一个都不会跑。
 * 【判据】心跳文件超过 tick.mjs 的同一个阈值（10 分钟）没更新 ⇒ 橙（不红：页面还没错，
 *   只是今天不会更新），并写清「停在哪一刻、停了多久、哪些作业会因此不跑」。
 */
function engineAliveCheck() {
  const { hb } = enginePaths();
  const STALE_MS = 10 * 60 * 1000; // 与 scripts/engine/tick.mjs 判死阈值同源
  if (!fs.existsSync(hb)) {
    add('H16', 3, '引擎存活（心跳新鲜度）', 'orange',
      '没有 heartbeat.json ⇒ 引擎从未在本机跑起来，当日定时作业不会自动执行');
    return;
  }
  let h;
  try { h = JSON.parse(fs.readFileSync(hb, 'utf8')); } catch (e) {
    add('H16', 3, '引擎存活（心跳新鲜度）', 'orange', 'heartbeat.json 读不动：' + e.message);
    return;
  }
  const at = Date.parse(String(h.at || ''));
  if (Number.isNaN(at)) {
    add('H16', 3, '引擎存活（心跳新鲜度）', 'orange', 'heartbeat.json 没有可用时间戳（at=' + h.at + '）');
    return;
  }
  const ageMs = Date.now() - at;
  const hm = (ms) => {
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  };
  if (ageMs > STALE_MS) {
    const mins = Math.round(ageMs / 60000);
    const late = mins >= 60 ? Math.floor(mins / 60) + ' 小时 ' + (mins % 60) + ' 分' : mins + ' 分钟';
    add('H16', 3, '引擎存活（心跳新鲜度）', 'orange',
      '心跳停在 ' + hm(at) + '（已 ' + late + '）· pid ' + h.pid +
      ' ⇒ 引擎不在跑，今天的定时作业（15:45 估值 / 15:52 财务 / 21:10 资金）不会自己执行；' +
      '跑 `node scripts/engine/tick.mjs` 拉活');
  } else {
    add('H16', 3, '引擎存活（心跳新鲜度）', 'green',
      '运行中 pid ' + h.pid + ' · 心跳 ' + Math.round(ageMs / 1000) + ' 秒前 · 起于 ' + hm(Date.parse(String(h.startedAt || '')) || at));
  }
}

/* ══════════ H17：8090 看板是否还活着（2026-10-26 补）══════════
 * 【为什么】`board_guard.py` 自己的注释写着：8090 不是「一个网页服务」，是三条随行链的基座
 *   —— 引擎调度管家（**09:26 竞价快照靠它**）/ 日更守门（17:05 补跑）。
 *   实测 2026-10-26 08:30：守护日志停在 10-25 12:16，8090 直连返回 000（连不上），
 *   而 audit 0 条、体检 100 分 —— 因为**没有任何判据看这个端口**。
 *   这正是本轮第二次同类假绿（第一次是 B16 引擎心跳）。
 * 【判据】GET / 期望 2xx；连不上判橙并写清「哪几条链会因此不跑」。
 *   ⚠️ 必须绕开系统代理（本机 6141 有 HTTP_PROXY，走代理会拿到 502 而不是真实状态）。
 */
async function boardAliveCheck() {
  const PORT = 8090;
  const url = 'http://127.0.0.1:' + PORT + '/';
  const t0 = Date.now();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    let res;
    try {
      /* undici 默认读 HTTP_PROXY；这里必须显式禁用，否则拿到的是代理的 502 */
      res = await fetch(url, { signal: ac.signal, redirect: 'manual', proxy: undefined, dispatcher: undefined });
    } finally { clearTimeout(timer); }
    const ms = Date.now() - t0;
    if (res.status >= 200 && res.status < 300) {
      add('H17', 3, '8090 看板存活', 'green', 'HTTP ' + res.status + ' · ' + ms + 'ms · 三条随行链的基座在');
    } else {
      add('H17', 3, '8090 看板存活', 'orange',
        'HTTP ' + res.status + ' ⇒ 看板打不开，且 09:26 竞价快照 / 17:05 日更补跑都挂不上；' +
        '跑 `python scripts/board_guard.py` 拉起');
    }
  } catch (e) {
    add('H17', 3, '8090 看板存活', 'orange',
      '连不上（' + (e.name === 'AbortError' ? '4s 超时' : (e.cause && e.cause.code) || e.message) + '）' +
      ' ⇒ 看板与三条随行链都不在跑；跑 `python scripts/board_guard.py` 拉起');
  }
}

/* ══════════ H18：数据层最小检查集（2026-10-26，#46）══════════
 * 【为什么体检一直看不见数据】
 *   此前 22 项判据里，只有 H16（引擎心跳）和 H17（8090）碰服务，
 *   其余全在"面子"层（页面文案、类名、折叠态）。于是出现过：
 *   体检 100 分、审计 0 条，而回测数据停了 6 个交易日、PIT 快照三张表一行没有。
 *   数据是不是新鲜的，不是运维细节，是"页面上那些数能不能用"的前提。
 *
 * 【判据】读 tools/freshness_gate.py 的产物（data/freshness_report.json）：
 *   报告缺失 / 不是今天算的 / 任一源 ok=false / meta 缺席，各给一档。
 *   不在这里重算新鲜度 —— 那会出现第二套判据（本项目反复吃亏的形态）。
 */
function dataLayerCheck() {
  const fr = path.join(ROOT, '..', 'data', 'freshness_report.json');
  if (!fs.existsSync(fr)) {
    add('H18', 2, '数据层（新鲜度证据）', 'orange',
      '没有 data/freshness_report.json ⇒ 没人算过数据新不新鲜，旧数据可以大摇大摆进页面');
    return;
  }
  let j = null;
  try {
    j = JSON.parse(fs.readFileSync(fr, 'utf8'));
  } catch (e) {
    add('H18', 2, '数据层（新鲜度证据）', 'orange', 'freshness_report.json 读不动：' + e.message);
    return;
  }
  const checked = String(j.checkedAt || '').slice(0, 10);
  const sources = j.sources || {};
  /* 【2026-11-03】尊重新鲜度闸门已登记的豁免（acknowledged）。
   *   `signal_backtest` 的陈旧是**判定日 2027-01-14 前回测锁仓**的预期态，
   *   闸门自己已经在报告里写了 note 并标 acknowledged:true —— 若体检还按 ok=false 报橙，
   *   就成了「闸门说别告警、体检天天告警」的两套口径。
   *   与 audit E17 同源同修（那里也是同一处漏判）。 */
  const badSrc = Object.entries(sources)
    .filter(([, v]) => v && v.ok === false && !v.acknowledged)
    .map(([k, v]) => k + '（asOf ' + (v.asOf || '?') + '）');
  const ackSrc = Object.entries(sources)
    .filter(([, v]) => v && v.ok === false && v.acknowledged)
    .map(([k]) => k);
  const absentMeta = !!(sources.meta && sources.meta.absent);

  if (checked && checked !== DATE) {
    add('H18', 2, '数据层（新鲜度证据）', 'orange',
      '新鲜度报告是 ' + checked + ' 算的，不是今天 ⇒ 今天的"数据新鲜"结论没有依据；' +
      '跑 python tools/freshness_gate.py（它应在日更主链的 fresh 步骤里）');
    return;
  }
  if (badSrc.length) {
    add('H18', 2, '数据层（新鲜度证据）', 'orange',
      '不新鲜的源：' + badSrc.join('、') + ' ⇒ 依赖这些数的回测/信号结论要打问号');
    return;
  }
  if (absentMeta) {
    add('H18', 2, '数据层（新鲜度证据）', 'yellow',
      '数据层元信息缺席（meta.asOf 为空）—— 数据停更了看不出停在哪天；' +
      '其余源正常（期望交易日 ' + String(j.expectedTradingDay || '?') + '）');
    return;
  }
  ok('H18', 2, '数据层（新鲜度证据）',
    checked + ' 已核算 · ' + Object.keys(sources).length + ' 源 · 期望交易日 ' + String(j.expectedTradingDay || '?') +
      (ackSrc.length ? ' · 已登记豁免 ' + ackSrc.join('、') : ''));
}

/* ══════════ H19：后端调度最小检查集（2026-10-26，#46）══════════
 * 【为什么】作业"配了 but 从没跑过"这件事，是本次巡检里最贵的一条（#30）：
 *   health/probes/recommend/paper/forward 五个作业写好了 at/grace/digest，
 *   却因为 stage 过滤一次都没执行，而没有任何判据看得出来 —— 页面上它们只是"待办"。
 *   这条判据只问一件事：**今天该跑的作业，有没有留下执行记录**。
 *
 * 【判据】
 *   · 今日 runs 一条没有  → orange（引擎今天没干过活，或根本没在跑）
 *   · 今日有 failed/absent → yellow（有记录但没成，附作业名）
 *   · 正常 → green，附今日成功数
 */
function jobLayerCheck() {
  const { runs } = enginePaths();
  const f = path.join(runs, DATE.slice(0, 7) + '.jsonl');
  if (!fs.existsSync(f)) {
    add('H19', 3, '后端调度（作业执行记录）', 'orange', '本月还没有任何作业运行记录（' + path.basename(f) + ' 不存在）');
    return;
  }
  let rows = [];
  try {
    rows = fs
      .readFileSync(f, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((r) => r && r.date === DATE && r.trigger !== 'missed');
  } catch (e) {
    add('H19', 3, '后端调度（作业执行记录）', 'orange', '运行记录读不动：' + e.message);
    return;
  }
  if (!rows.length) {
    add('H19', 3, '后端调度（作业执行记录）', 'orange',
      '今天（' + DATE + '）一条作业执行记录都没有 ⇒ 调度没在干活。' +
      '如果是盘前，属正常；盘后仍为空就要看引擎心跳（H16）。');
    return;
  }
  const bad = rows.filter((r) => !r.ok);
  const okN = rows.length - bad.length;
  if (bad.length) {
    const names = [...new Set(bad.map((r) => r.job))].slice(0, 5).join('、');
    add('H19', 3, '后端调度（作业执行记录）', 'yellow', '今日 ' + rows.length + ' 次执行，其中 ' + bad.length + ' 次未成功：' + names);
    return;
  }
  const jobs = [...new Set(rows.map((r) => r.job))];
  ok('H19', 3, '后端调度（作业执行记录）', '今日 ' + rows.length + ' 次执行全部成功（' + jobs.slice(0, 6).join('、') + '）');
}

/* ══════════ H20：池口径（2026-10-26 巡检 C-1「三个池不是同一个池」）══════════
 * 【为什么】系统里同时讲着四个"池"，谁也不说明自己是干什么的：
 *   展示池 4,936（前端静态表）/ 全 A 5,576 / 研究样本 377（有复权历史）/ 日更池 257（当日有行情）。
 *   三个数都对，但被混着引用 ⇒ 「池内 X/Y」的 Y 永远说不清是哪个分母。
 *
 * 【判据】读 data/pool_registry.json（python -m quant.data.pool_registry 生成）：
 *   · 快照不在             → yellow（池定义又回到"各处各写一份"）
 *   · 权威池不唯一/展示池是决策输入 → orange（4,936 那个数又在当分母）
 *   · 自洽性有问题         → yellow（size 对不上成员表 / 权威池越界）
 *   · 正常 → green，把四个数一起列出来 —— 这就是"真实覆盖"该长什么样
 */
function poolLayerCheck() {
  const f = path.join(ROOT, '..', 'data', 'pool_registry.json');
  if (!fs.existsSync(f)) {
    add('H20', 2, '池口径（唯一权威池）', 'yellow',
      '没有 data/pool_registry.json ⇒ 四个池（展示/研究/日更/权威）各自为政，' +
      '没人说得清"哪个才是决策输入"；跑 python -m quant.data.pool_registry --build');
    return;
  }
  let j = null;
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    add('H20', 2, '池口径（唯一权威池）', 'yellow', 'pool_registry.json 读不动：' + e.message);
    return;
  }
  const pools = Array.isArray(j.pools) ? j.pools : [];
  const auth = pools.filter((p) => Number(p.is_authority) === 1);
  const disp = pools.find((p) => p.pool_id === 'display');
  const probs = Array.isArray(j.consistency) ? j.consistency : [];
  const txt = pools.map((p) => (p.pool_id === 'authority' ? '权威 ' : p.pool_id + ' ') + p.size).join(' / ');

  if (auth.length !== 1) {
    add('H20', 2, '池口径（唯一权威池）', 'orange',
      '权威池不唯一（' + auth.length + ' 个）—— 两个权威等于没有权威；现有：' + (txt || '空'));
    return;
  }
  if (disp && Number(disp.is_decision_input) !== 0) {
    add('H20', 2, '池口径（唯一权威池）', 'orange',
      '展示池（' + disp.size + ' 只）被标成决策输入 —— 那个数只该画页面，不该当分母');
    return;
  }
  if (probs.length) {
    add('H20', 2, '池口径（唯一权威池）', 'yellow',
      '注册表自洽性有 ' + probs.length + ' 处问题：' + probs.slice(0, 3).map((p) => p.msg).join('；'));
    return;
  }
  ok('H20', 2, '池口径（唯一权威池）',
    '权威 ' + auth[0].size + ' 只（信号日 ' + (auth[0].as_of || '?') + '）· ' + txt +
    (j.summary && j.summary.marketTotal ? ' ｜ 展示池 ' + (disp ? disp.size : '?') +
      ' 不是全 A（全 A 实测 ' + j.summary.marketTotal + '）' : ''));
}

/* ══════════ H21：双引擎对账（2026-10-26 巡检 C-3「两套荐股引擎并存」）══════════
 * 【为什么】页面上那份「AI 荐股」是浏览器现算的（展示池 4,936 / 取前 5 / 持有 5 日），
 *   引擎那份是 Python 收盘算的（权威池 / 取前 10 / 持有 10 日）。两份都叫荐股。
 *   #3 定的解法不是"把两个数改成一样"，而是**让权威那份必须看得见**：
 *   页面并排摆（AuthorityBar）+ 服务端接口（/api/pick/authority）+ 这里一条对账。
 *
 * 【判据】读 data/pool_registry.json 的 signal 块（python -m quant.data.pool_registry 写入）：
 *   · 引擎一批都没有（absent）      → orange（页面上"权威名单"永远空着，
 *                                    用户只能看到前端那份 —— 又回到只有一个答案）
 *   · 名单日 ≠ 行情日               → yellow（行情更新了、荐股没跟上；这个错位肉眼看不出来）
 *   · 可交易 0 只                   → yellow（跑是跑了，但没有一只可用）
 *   · 正常 → green，附批次/日/可交易数
 */
function authorityPickCheck() {
  const f = path.join(ROOT, '..', 'data', 'pool_registry.json');
  if (!fs.existsSync(f)) {
    add('H21', 2, '双引擎对账（权威名单是否真产出）', 'yellow',
      '读不到 data/pool_registry.json ⇒ 无法确认引擎那份名单是否在产出；跑 python -m quant.data.pool_registry --build');
    return;
  }
  let j = null;
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    add('H21', 2, '双引擎对账（权威名单是否真产出）', 'yellow', 'pool_registry.json 读不动：' + e.message);
    return;
  }
  const sig = j.signal || {};
  if (!sig || sig.absent) {
    add('H21', 2, '双引擎对账（权威名单是否真产出）', 'orange',
      '引擎一批荐股都没有（signal_run 无记录）—— 页面上的"权威名单"会一直空着，' +
      '用户实际看到的只有前端现算那份，等于又回到"只有一个答案"' +
      (sig && sig.reason ? '（' + sig.reason + '）' : ''));
    return;
  }
  if (sig.day && j.signalDay && sig.day !== j.signalDay) {
    add('H21', 2, '双引擎对账（权威名单是否真产出）', 'yellow',
      '名单停在 ' + sig.day + '，行情已到 ' + j.signalDay + ' —— 池在动、荐股没跟上，' +
      '页面会拿旧名单当最新结论，且这个错位肉眼看不出来');
    return;
  }
  if (Number(sig.tradable) === 0) {
    add('H21', 2, '双引擎对账（权威名单是否真产出）', 'yellow',
      '批次 ' + sig.runId + '（' + sig.day + '）跑出来了，但可交易 0 只 —— 有名单没票');
    return;
  }
  ok('H21', 2, '双引擎对账（权威名单是否真产出）',
    '批次 ' + sig.runId + ' · ' + sig.day + ' · 池 ' + (sig.universeSize ?? '?') +
    ' 只 · 可交易 ' + sig.tradable + '/' + (sig.rowCount ?? '?') + ' 只 · 引擎 ' + (sig.signalVersion || '?'));
}

/** 昨日引擎运行记录（一行字，给报告首行用） */
function enginePrevDayLine() {
  const { runs } = enginePaths();
  const y = new Date(Date.parse(DATE) - 86400000);
  const ymd = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
  const runFile = path.join(runs, ymd.slice(0, 7) + '.jsonl');
  const hbFile = path.join(runs, 'heartbeat-' + ymd + '.jsonl');
  let rows = [];
  try {
    if (fs.existsSync(runFile)) {
      rows = fs.readFileSync(runFile, 'utf8').trim().split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((r) => r && r.date === ymd);
    }
  } catch { /* */ }
  if (!rows.length && !fs.existsSync(hbFile)) return '昨日（' + ymd + '）引擎运行：无（引擎未接入）';
  const okN = rows.filter((r) => r.ok).length;
  const badN = rows.length - okN;
  let cover = '';
  try {
    if (fs.existsSync(hbFile)) {
      const ts = fs.readFileSync(hbFile, 'utf8').trim().split('\n').filter(Boolean)
        .map((l) => Date.parse((JSON.parse(l).simAt || JSON.parse(l).at))).sort((a, b) => a - b);
      if (ts.length) {
        const hm = (t) => String(new Date(t).getHours()).padStart(2, '0') + ':' + String(new Date(t).getMinutes()).padStart(2, '0');
        cover = ' · 心跳覆盖 ' + hm(ts[0]) + '–' + hm(ts[ts.length - 1]) + '（' + ts.length + ' 跳）';
      }
    }
  } catch { /* */ }
  return '昨日（' + ymd + '）引擎运行：' + rows.length + ' 次（成功 ' + okN + ' / 失败 ' + badN + '）' + cover;
}

async function fileChecks() {
  /* ── A1 数据登记本 + 登记文件到岗 ── */
  const ledgerPath = path.join(ROOT, 'DATA-LEDGER.json');
  if (!fs.existsSync(ledgerPath)) {
    add('A1', 1, '数据登记本', 'orange', '找不到 DATA-LEDGER.json（数据被覆盖时无从发现）', { fixable: false });
  } else {
    let ledger = null;
    try { ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')); } catch (e) {
      add('A1', 1, '数据登记本', 'orange', 'DATA-LEDGER.json 解析失败：' + e.message);
    }
    if (ledger) {
      const files = ledger.files || [];
      /* 登记本里有 `localStorage://xxx` 这种伪路径（浏览器里的键，不是文件）——
         它们由 B11 单独核，不能拿 existsSync 判到岗，否则每天假报「缺文件」。 */
      const fileItems = files.filter((f) => !String(f.path).startsWith('localStorage://'));
      const lsItems = files.filter((f) => String(f.path).startsWith('localStorage://'));
      /* 「登记了但本机没有」与「登记了本机有、但被换掉了」是两件事：
         前者多半是数据文件本来就不入库（`_cache/` 被 .gitignore 吃掉，换台机器生成为空），
         把「不在」报成「缺」会让这条常年挂橙，最后没人看 —— 那比没有断言更糟。
         审计 A20 早就区分了这两者，这里口径必须一致（同一件事两个判法＝两把尺子）。 */
      const absent = fileItems.filter((f) => !exists(f.path)).map((f) => f.path);
      const present = fileItems.filter((f) => exists(f.path));
      const noField = present.filter((f) => !(f.hist && f.hist.length)).map((f) => f.path);
      const rate = fileItems.length ? (present.length / fileItems.length) * 100 : 0;
      const detail = '登记 ' + files.length + ' 项（文件 ' + fileItems.length + ' · 浏览器键 ' + lsItems.length + '）· 到岗 ' + present.length +
        ' · 本机无 ' + absent.length + (absent.length ? '（未核验：' + absent.slice(0, 3).join('、') + '）' : '') +
        (noField.length ? ' · 无版本记录 ' + noField.length + ' 项' : '');
      /* 一条都没到岗 ⇒ 账本其实没在被核（建了不用，等于没建），必须报 */
      if (fileItems.length && !present.length) add('A1', 1, '数据登记本 · 文件到岗', 'orange', detail + ' ⇒ 登记项一个都不在本机，账本实际未被核验');
      else ok('A1', 1, '数据登记本 · 文件到岗', detail + '（到岗率 ' + rate.toFixed(1) + '%）');
      if (noField.length) add('A2', 1, '登记项字段齐整', 'yellow', '有 ' + noField.length + ' 项 hist 为空（登记了但没版本）');
      else ok('A2', 1, '登记项字段齐整', '每项都有历史版本记录');
    }
  }

  /* ── A3 股票池字段齐整（真实池子，不靠页面）── */
  try {
    const mod = await importTs("export { ALL_STOCKS } from './src/data/stockList';");
    const pool = mod.ALL_STOCKS || [];
    const bad = pool.filter((r) => !Array.isArray(r) || r.length < 4 || !/^\d{6}$/.test(r[0]) || !r[1]);
    const dup = pool.length - new Set(pool.map((r) => r[0])).size;
    const rate = pool.length ? ((pool.length - bad.length) / pool.length) * 100 : 0;
    const detail = pool.length + ' 只 · 字段完整率 ' + rate.toFixed(2) + '%' + (dup ? ' · 重码 ' + dup : '');
    if (pool.length < 3000) add('A3', 1, '股票池完整度', 'orange', detail + '（少于 3000 只，池子可能没生成全）');
    else if (bad.length) add('A3', 1, '股票池完整度', 'orange', detail + ' · 坏行 ' + bad.length);
    else ok('A3', 1, '股票池完整度', detail);
  } catch (e) {
    add('A3', 1, '股票池完整度', 'orange', '读取失败：' + e.message);
  }

  /* ── A4 账本一致性：meta.m / TRIAL-LEDGER.md / 前端常量 三方对读 ──
     ⚠️ 不重跑 trial-ledger.mjs：那个脚本会回写账本日期（属数据文件），红线是「只报不修」。*/
  try {
    /* ⚠️ 2026-10-26 再修两处（与 audit C29 同一口径，别再各认一套）：
       · 元数据从 `_cache/` 挪到**仓库根** `FACTOR-TRIAL-LEDGER.meta.json` 并入库
         （`_cache/` 被 .gitignore 吃掉 ⇒ 换台机器就没有真源，A4 必然常年挂橙）。
       · 因子试验账本改名 `FACTOR-TRIAL-LEDGER.md`，与参数网格账本 `TRIAL-LEDGER.md` 分开
         （两者同名时，`trial-ledger.mjs` 一跑就把网格账本覆盖掉）。旧名留作兜底。 */
    const pickPath = (list) => list.find((p) => fs.existsSync(p)) || list[0];
    const metaP = pickPath([
      path.join(ROOT, '..', 'FACTOR-TRIAL-LEDGER.meta.json'),
      path.join(ROOT, '_cache', 'trial-ledger-meta.json')
    ]);
    const mdP = path.join(ROOT, 'TRIAL-LEDGER.md');
    const tsP = path.join(ROOT, 'src', 'data', 'trialM.ts');
    /* ⚠️ 2026-10-26 修两处：
       ① 路径错 —— `TRIAL-LEDGER.md` 在**仓库根**（`ui/` 的上一级），不在 ui/ 下，
          照 ui/ 找必然「缺」，于是 A4 常年挂橙，报的还不是真因。
       ② 报错只说「三者之一」—— 等于没说是哪一个。这条橙挂了很久都没人动，
          正是因为它没告诉人该去看哪儿。现在逐个点名，并写清后果：
          m 是 Bonferroni 的分母（显著性门槛要除以它），m 不可复核 ⇒ 全部「显著」的结论都要打折。 */
    const cands = [
      { p: path.join(ROOT, '..', 'FACTOR-TRIAL-LEDGER.md'), name: 'FACTOR-TRIAL-LEDGER.md（仓库根）' },
      { p: path.join(ROOT, '..', 'TRIAL-LEDGER.md'), name: 'TRIAL-LEDGER.md（仓库根·网格账本）' },
      { p: mdP, name: 'TRIAL-LEDGER.md（ui/）' }
    ];
    const mdReal = cands.find((c) => fs.existsSync(c.p));
    const gone = [
      !fs.existsSync(metaP) ? 'FACTOR-TRIAL-LEDGER.meta.json（脚本产物，仓库根）' : '',
      !mdReal ? 'FACTOR-TRIAL-LEDGER.md（仓库根与 ui/ 都没有）' : '',
      !fs.existsSync(tsP) ? 'src/data/trialM.ts（前端常量）' : ''
    ].filter(Boolean);
    if (gone.length) {
      const tsM0 = fs.existsSync(tsP) ? ((fs.readFileSync(tsP, 'utf8').match(/TRIAL_M\s*=\s*(\d+)/) || [])[1] || '?') : '?';
      add('A4', 1, '账本一致性（m）', 'orange',
        '缺 ' + gone.join('、') + ' ⇒ m 只能从现存的 trialM.ts 读到 ' + tsM0 +
        '，无第二处可对读（m 是显著性门槛的分母，不可复核则「显著」结论要打折）');
    } else {
      const meta = JSON.parse(fs.readFileSync(metaP, 'utf8'));
      const md = fs.readFileSync(mdReal.p, 'utf8');
      const ts = fs.readFileSync(tsP, 'utf8');
      /* 账本里 `m = 20` 这种是历史举例，真值是那句话「N 个主检验」⇒ 只认那句 */
      /* 因子账本的 m 在「| **合计** | **118** |」这一行；旧账本写的是「N 个主检验」⇒ 两种都认 */
      let mdM = (md.match(/\|\s*\*\*合计\*\*\s*\|\s*\*\*(\d+)\*\*/) || md.match(/(\d+)\s*个主检验/) || [])[1];
      let tsM = (ts.match(/TRIAL_M\s*=\s*(\d+)/) || [])[1];
      let m = String(meta.m);
      const same = m === String(mdM) && m === String(tsM);
      const detail = 'meta m=' + m + ' · 账本 m=' + (mdM || '?') + ' · 前端 m=' + (tsM || '?');
      /* 【2026-10-26 #10】三处一致只说明**同一个家族的三个副本**没漂，
         不说明 m 用对了 —— 参数网格那边是另一个数。这里补一句分家族的实情，
         免得上下一看"三处一致"就以为全项目只有一个 m。 */
      let famLine = '';
      try {
        const regP = path.join(ROOT, '..', 'data', 'trial_registry.json');
        if (fs.existsSync(regP)) {
          const reg = JSON.parse(fs.readFileSync(regP, 'utf8'));
          const F = reg.families || {};
          famLine = ' ｜ 分家族：参数网格 m=' +
            (F.params && F.params.m != null ? F.params.m : '未知') +
            ' / 因子方向 m=' + (F.factors && F.factors.m != null ? F.factors.m : '未知') +
            ' / 池化 m=' + (F.pools && F.pools.m != null ? F.pools.m : '未知');
          if (F.factors && F.factors.m != null && String(F.factors.m) !== m) {
            /* 只记一条红，不 return —— 一条判据失败不该让后面的检查全部跳过 */
            add('A4', 1, '账本一致性（m）', 'red',
              detail + famLine + ' ⇒ 注册表里的因子 m 与账本 meta 不一致（快照过期）');
            famLine = '';
            m = String(m);
            mdM = m; tsM = m;   /* 让下面那条 ok 不再重复记（已经报红了） */
          }
        } else {
          famLine = ' ｜ ⚠ 没有 data/trial_registry.json（m 无单一来源）';
        }
      } catch (e2) { famLine = ' ｜ 注册表读取失败：' + e2.message; }
      if (!same) add('A4', 1, '账本一致性（m）', 'red', detail + famLine + ' ⇒ 三处不一致，账本已不可信');
      else ok('A4', 1, '账本一致性（m）', detail + famLine);
    }
  } catch (e) {
    add('A4', 1, '账本一致性（m）', 'orange', '读取失败：' + e.message);
  }

  /* ── A5 前向批次（研究管线是否在跑）── */
  try {
    const idx = path.join(ROOT, '_cache', 'forward', 'index.csv');
    if (!fs.existsSync(idx)) {
      /* 「没跑」和「整条管线不在」要分开说 —— 前者跑一次就好，后者谁去跑都没用。
         2026-10-26 实测：`scripts/forward-log.mjs` 与 `_cache/forward/` 都不存在，
         所以这不是「今天偷懒」，是**前向批次这条研究管线整条缺失**。 */
      const gen = fs.existsSync(path.join(ROOT, 'scripts', 'forward-log.mjs'));
      add('A5', 2, '前向批次', 'orange',
        gen
          ? '缺 _cache/forward/index.csv（生成脚本在，说明还没落过批次：跑 node scripts/forward-log.mjs gen）'
          : '缺 _cache/forward/index.csv，且 scripts/forward-log.mjs 本身不存在 ⇒ 前向批次管线整条缺失，不是「今天没跑」');
    } else {
      const line = fs.readFileSync(idx, 'utf8').trim().split('\n').pop() || '';
      const last = (line.split(',')[0] || '').trim();
      const gap = Math.round((Date.parse(DATE) - Date.parse(last)) / 86400000);
      const detail = '最新批次 ' + last + '（距今 ' + gap + ' 天）';
      if (!last) add('A5', 2, '前向批次', 'orange', 'index.csv 读不出日期');
      else if (gap > 4) add('A5', 2, '前向批次', 'orange', detail + ' ⇒ 超过 4 天没落批次，管线可能停了');
      else ok('A5', 2, '前向批次', detail);
    }
  } catch (e) {
    add('A5', 2, '前向批次', 'orange', '读取失败：' + e.message);
  }

  /* ── A6 交易日历覆盖（2026-10-26 巡检 #21）──
     日历只到 2026-12-31，2027 年一行没有。「下一个交易日」「区间右端」
     这些推算越界时**不报错**，只把日期折到末日 —— 静默截断。
     这里读 pool_registry.json 的 calendar 块（唯一出口，不直连库）。 */
  try {
    const regPath = path.join(ROOT, '..', 'data', 'pool_registry.json');
    if (!fs.existsSync(regPath)) {
      add('A6', 1, '交易日历覆盖', 'yellow',
        '缺 data/pool_registry.json（跑 python -m quant.data.pool_registry --build 生成）');
    } else {
      const cal = (JSON.parse(fs.readFileSync(regPath, 'utf8')) || {}).calendar;
      if (!cal) {
        add('A6', 1, '交易日历覆盖', 'yellow',
          'pool_registry.json 里没有 calendar 块 ⇒ 日历覆盖无人核验（重建注册表即可补上）');
      } else {
        const left = Number(cal.openDaysLeft);
        const txt = '覆盖到 ' + cal.end + '，剩 ' + left + ' 个交易日'
          + '（' + cal.days + ' 行 / ' + cal.openDays + ' 个交易日）';
        if (!Number.isFinite(left)) add('A6', 1, '交易日历覆盖', 'yellow', '剩余交易日算不出：' + (cal.note || ''));
        else if (left < 0) add('A6', 1, '交易日历覆盖', 'red', txt + ' ⇒ 日历已过期，所有「下一个交易日」都在拿末日顶替');
        else if (left < 20) add('A6', 1, '交易日历覆盖', 'red', txt + ' ⇒ 不足一个月，必须马上补下一年');
        else if (left < 60) add('A6', 1, '交易日历覆盖', 'yellow', txt + ' ⇒ 年底前要补下一年（国务院公布次年休市安排后重生成）');
        else ok('A6', 1, '交易日历覆盖', txt);
      }
    }
  } catch (e) {
    add('A6', 1, '交易日历覆盖', 'yellow', '读取失败：' + e.message);
  }

  /* ── A7 调度窗口（2026-10-26 巡检 #31 / #32）──
     台账里 `job@missed` = "到点没跑、宽限也过了"。以前这个记录只影响当天页面上那一格，
     过了零点就消失，于是「一周晚了三次」这种趋势没人看得见 —— fundamentals 10-25 就是这么丢的。
     这里按近 7 天统计 missed，谁晚了、晚了几次、最后一次哪天，一次说清。 */
  try {
    const ledPath = path.join(ROOT, 'engine-data', 'jobs', '_ledger.json');
    if (!fs.existsSync(ledPath)) {
      add('A7', 2, '调度窗口（近 7 天 missed）', 'yellow', '缺 engine-data/jobs/_ledger.json（调度器还没跑过）');
    } else {
      const L = JSON.parse(fs.readFileSync(ledPath, 'utf8')) || {};
      const since = Date.parse(DATE) - 6 * 86400000;
      const hits = {};
      let total = 0;
      for (const d of Object.keys(L)) {
        if (!(Date.parse(d) >= since)) continue;
        for (const k of Object.keys(L[d] || {})) {
          if (!k.endsWith('@missed')) continue;
          const id = k.slice(0, -'@missed'.length);
          (hits[id] = hits[id] || []).push(d);
          total++;
        }
      }
      if (!total) {
        ok('A7', 2, '调度窗口（近 7 天 missed）', '近 7 天无 missed（台账 ' + Object.keys(L).length + ' 天）');
      } else {
        const brief = Object.keys(hits).map((id) => id + '×' + hits[id].length).join(' / ');
        add('A7', 2, '调度窗口（近 7 天 missed）',
          total >= 3 ? 'orange' : 'yellow',
          '近 7 天 missed ' + total + ' 次：' + brief + ' ⇒ 补跑开关见 engine.config.json 的 catchUp');
      }
    }
  } catch (e) {
    add('A7', 2, '调度窗口（近 7 天 missed）', 'yellow', '读取失败：' + e.message);
  }

  /* ── A8 竞价快照累计（2026-10-26 巡检 #31）──
     「首次成功」和「常态在跑」是两件事：10-26 09:26 第一次抓到，只证明链路通，
     不证明明天还有。验收要的是**连续 N 个交易日**都有、且没有 missed 缺口。 */
  try {
    const histPath = path.join(ROOT, 'engine-data', 'jobs', 'call-auction', 'hist.json');
    if (!fs.existsSync(histPath)) {
      add('A8', 1, '竞价快照（累计）', 'yellow', '缺 call-auction/hist.json（竞价快照一次都没落过）');
    } else {
      const hist = JSON.parse(fs.readFileSync(histPath, 'utf8'));
      const days = (Array.isArray(hist) ? hist : []).map((x) => String(x.date || '')).filter(Boolean).sort();
      if (!days.length) {
        add('A8', 1, '竞价快照（累计）', 'yellow', 'hist.json 是空的');
      } else {
        /* 连续天数：从最新一天往前数，中间断一天就停 */
        const set = new Set(days);
        let streak = 1;
        let cur = Date.parse(days[days.length - 1]);
        for (;;) {
          let prev = cur - 86400000;
          let guard = 0;
          while (guard++ < 10 && [0, 6].includes(new Date(prev).getDay())) prev -= 86400000; /* 跳过周末 */
          const key = new Date(prev).toISOString().slice(0, 10);
          if (!set.has(key)) break;
          streak++;
          cur = Date.parse(key);
        }
        const last = days[days.length - 1];
        const gap = Math.round((Date.parse(DATE) - Date.parse(last)) / 86400000);
        const txt = '最新 ' + last + '（距今天 ' + gap + ' 天）· 累计 ' + days.length + ' 天 · 连续 ' + streak + ' 天';
        if (gap > 3) add('A8', 1, '竞价快照（累计）', 'orange', txt + ' ⇒ 竞价快照断更，09:26 的调度没跑成');
        else if (streak < 3) add('A8', 1, '竞价快照（累计）', 'yellow', txt + ' ⇒ 刚开张，连续 3 天以上才算"常态化"');
        else ok('A8', 1, '竞价快照（累计）', txt);
      }
    }
  } catch (e) {
    add('A8', 1, '竞价快照（累计）', 'yellow', '读取失败：' + e.message);
  }

  /* ── A9 登录自启（2026-10-26 巡检 #33）──
     「进程不重启」靠的是登录自启：注册表/计划任务都要管理员，启动文件夹不要，
     所以 install-autostart.py 把两个 .vbs 写进用户 Startup —— 这是唯一免提权的 OS 级看护。
     但它有个静默失效模式：**.vbs 必须是 UTF-16LE**（Windows 脚本宿主按 ANSI 读 UTF-8 会烂掉），
     写坏了的表现就是「装了、但登录时什么也没起，且没有任何报错」。
     所以要查的不是"文件在不在"，是"文件在、且编码和关键行都对"。 */
  try {
    const startup = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const want = [
      { f: 'hezong-board-8090.vbs', marker: 'board_guard.py', what: '8090 看板守护' },
      { f: 'hezong-system-guard.vbs', marker: 'system_guard.py', what: '引擎保活 + 每日 17:00 主链' }
    ];
    const bad = [];
    const good = [];
    for (const w of want) {
      const p = path.join(startup, w.f);
      if (!fs.existsSync(p)) { bad.push(w.what + '（缺 ' + w.f + '）'); continue; }
      const buf = fs.readFileSync(p);
      const isUtf16 = buf[0] === 0xff && buf[1] === 0xfe;
      const txt = isUtf16 ? buf.slice(2).toString('utf16le') : buf.toString('utf8');
      if (!isUtf16) bad.push(w.what + '（' + w.f + ' 不是 UTF-16LE，登录时会静默失效）');
      else if (!txt.includes(w.marker)) bad.push(w.what + '（' + w.f + ' 里没有 ' + w.marker + '，被改坏了）');
      else good.push(w.what);
    }
    if (bad.length) {
      add('A9', 1, '登录自启（OS 级保活）', 'orange',
        bad.join('、') + ' ⇒ 重启后不会自动恢复；修复：python scripts/install-autostart.py');
    } else {
      ok('A9', 1, '登录自启（OS 级保活）', good.join(' + ') + ' · 均在 Startup 且编码正确');
    }
  } catch (e) {
    add('A9', 1, '登录自启（OS 级保活）', 'yellow', '读取失败：' + e.message);
  }

  /* ── A10 每日主链归属（2026-10-26 巡检 #28）──
     QuantSystemDaily 自 2026-10-16 起 `Enabled=false`，已错过 5 次。
     启用它要管理员（schtasks 在自动化环境被程序黑名单拦，且规则禁止绕道），
     所以这条判据要回答的不是"它开了没"，而是**"主链今天到底有没有人负责"**：
       · 计划任务 Enabled              → 有人在管（OS 级，不登录也跑）
       · Disabled 但有登录自启兜底     → 也在管（登录后才跑；不登录不跑，这个差别写清楚）
       · Disabled 且没有任何兜底      → 真没人管，必红
     读的是任务定义文件本身（C:\Windows\System32\Tasks\<名>），不调 schtasks。 */
  try {
    const taskFile = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Tasks', 'QuantSystemDaily');
    const startupSys = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu',
      'Programs', 'Startup', 'hezong-system-guard.vbs');
    const hasFallback = fs.existsSync(startupSys);
    if (!fs.existsSync(taskFile)) {
      add('A10', 1, '每日主链归属', hasFallback ? 'yellow' : 'red',
        '没有 QuantSystemDaily 任务' + (hasFallback
          ? '（只剩登录自启的 system_guard 17:00 兜底 —— 不登录就不跑）'
          : '，且没有登录自启兜底 ⇒ 每日主链无人负责'));
    } else {
      const buf = fs.readFileSync(taskFile);
      const txt = (buf[0] === 0xff && buf[1] === 0xfe) ? buf.slice(2).toString('utf16le') : buf.toString('utf8');
      const disabled = /<Enabled>\s*false\s*<\/Enabled>/i.test(txt);
      const bound = (txt.match(/<StartBoundary>([^<]+)</) || [])[1] || '?';
      if (!disabled) {
        ok('A10', 1, '每日主链归属', '计划任务启用 · 触发 ' + bound.replace('T', ' ').slice(0, 16) + '（OS 级，不登录也跑）');
      } else if (hasFallback) {
        ok('A10', 1, '每日主链归属',
          '计划任务 Disabled（触发 ' + bound.slice(0, 10) + '）· 但登录自启的 system_guard 每天 17:00 接管主链 ⇒ 有人在管'
          + '（差别：不登录不跑。要"不登录也跑"，需管理员启用：一键恢复计划任务.bat）');
      } else {
        add('A10', 1, '每日主链归属', 'red',
          '计划任务 Disabled 且没有登录自启兜底 ⇒ 每日主链没人跑');
      }
    }
  } catch (e) {
    add('A10', 1, '每日主链归属', 'yellow', '读取失败：' + e.message);
  }
}

/** 用 esbuild 把 TS 源码当模块读（只读，不落临时文件到仓库里） */
async function importTs(contents) {
  const r = await build({
    stdin: { contents, resolveDir: ROOT, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent'
  });
  const tmp = path.join(os.tmpdir(), '_hd_' + process.pid + '_' + Math.random().toString(36).slice(2) + '.mjs');
  fs.writeFileSync(tmp, r.outputFiles[0].text, 'utf8');
  try { return await import('file:///' + tmp.replace(/\\/g, '/')); } finally { fs.unlinkSync(tmp); }
}

/* ══════════ B 段：浏览器层（真渲染，不靠源码猜）══════════ */
const shots = [];
let ws = null;
let msgId = 0;
const pending = new Map();
function send(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => {
    pending.set(id, { res, rej });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('CDP 超时: ' + method)); } }, 45000);
  });
}
async function evalJs(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error('页面内报错: ' + JSON.stringify(r.result.exceptionDetails.exception));
  return r.result?.result?.value;
}
async function setViewport(w, h, mobile = false) {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
  await sleep(450);
}
async function shot(key, label) {
  if (NO_SHOTS) return;
  const dir = path.join(SHOT_DIR, DATE);
  fs.mkdirSync(dir, { recursive: true });
  /* 全尺寸 PNG 落盘（留档原图） */
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const buf = Buffer.from(r.result.data, 'base64');
  fs.writeFileSync(path.join(dir, key + '.png'), buf);
  /* 缩略图交给 CDP 自己缩放成 JPEG（原图 1MB+ 直接内联会撑爆单文件产物） */
  const vp = await evalJs('({w:window.innerWidth,h:window.innerHeight})');
  const t = await send('Page.captureScreenshot', {
    format: 'jpeg', quality: 58,
    clip: { x: 0, y: 0, width: vp.w, height: vp.h, scale: Math.min(1, 560 / vp.w) }
  });
  const tbuf = Buffer.from(t.result.data, 'base64');
  shots.push({ key, label, file: 'shots/' + DATE + '/' + key + '.png', bytes: buf.length,
    thumb: 'data:image/jpeg;base64,' + tbuf.toString('base64'), thumbBytes: tbuf.length });
}

/* ══════════ 页面体检 ══════════ */
const NAV = [];       /* 导航项实测 */
const TABS = [];      /* 页签清单 */
const PAGE = {};      /* 页面读数 */

async function browserChecks() {
  let edge = null;
  try {
    edge = spawn(EDGE, [
      '--headless=new', '--remote-debugging-port=' + PORT,
      '--user-data-dir=' + profDir('health'),
      '--no-first-run', '--disable-gpu', 'about:blank'
    ], { stdio: 'ignore' });

    let list = null;
    for (let i = 0; i < 60 && !list; i++) {
      try { list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json(); } catch { await sleep(250); }
    }
    if (!list) throw new Error('浏览器没起来（Edge 路径或端口被占）');
    const page = list.find((x) => x.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        m.error ? p.rej(new Error(m.error.message)) : p.res(m);
      }
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await setViewport(1440, 1000);
    await send('Page.navigate', { url: PAGE_URL });
    await sleep(3200);
    /* 过闸门（E1 不影响体检：体检看的是页面自身，不是权限） */
    await evalJs(`(function(){var g=document.getElementById('gate');if(g){try{sessionStorage.setItem('ss_gate_passed','1')}catch(e){};g.style.display='none'}return true})()`);
    await sleep(4000);

    /* ── B1 导航清单 + 落点（结构探头①）──
     *
     * ⚠️⚠️ 2026-10-26 修一处**毁掉半份体检**的旧选择器：
     *   原代码抓的是 `.tab`。但导航在版式硬指令（2026-10-24 左侧固定侧边栏）之后
     *   已改成 `<aside class="sidenav">` 里的 `<button class="nav-item">`（见 App.tsx），
     *   `.tab` 在 DOM 里一个都没有。
     *   后果不是报错，是**静默空转**：
     *     · TABS 恒空 ⇒ B3 每天只报「少 登记簿全部 9 项」；
     *     · B4 的 `for (const label of TABS)` 一次都不进循环 ⇒ domBad 恒空
     *       ⇒ **每天报「9 个页签锚点全在」，实际上锚点一个都没查过**；
     *     · 后面所有「点页签 → 读页面」的检查都点不动，停在上一页读数。
     *   一个过期选择器，让 B1/B3/B4 加一串读数项集体变成空转，而全报绿/稳定报同一条。
     *   ⚠️ 手机端同一 DOM（窄屏只用 CSS 换排布），所以 .nav-item 两端通用。
     */
    TABS.push(...(await evalJs(`[...document.querySelectorAll('.nav-item')].map(function(x){return x.textContent.replace(/\\s+/g,'')})`)));
    const navSeen = [];
    for (const label of TABS) {
      await evalJs(`(function(){var t=[...document.querySelectorAll('.nav-item')].find(function(x){return x.textContent.replace(/\\s+/g,'')===${JSON.stringify(label)}});if(t)t.click();return 1})()`);
      await sleep(1500);
      const r = await evalJs(`(function(){
        var vis=function(e){return e.getClientRects().length>0};
        var main=document.querySelector('main.content');
        var boxes=[...main.children].filter(vis);
        var box=boxes[0];
        var txt=box?box.innerText.replace(/\\s+/g,' ').trim():'';
        return {
          active:(document.querySelector('.nav-item.active')||{}).textContent.replace(/\\s+/g,''),
          len:txt.length,
          sig:txt.slice(0,600),
          blank: txt.length < 30
        };
      })()`);
      navSeen.push({ label, ...r });
    }
    NAV.push(...navSeen);

    /* 落点必须是自己。【卡103 P1 小活】两个跳转型入口（体系总览 / 游资围观）导航格都已撤，
       导航里剩下的 9 格全是真页面 ⇒ 白名单空了，任何一项点了不落自己就算病。 */
    const REDIRECT_OK = {};
    const wrong = NAV.filter((n) => {
      const expect = REDIRECT_OK[n.label] || n.label;
      return n.active !== expect;
    });
    if (wrong.length) add('B1', 3, '导航落点归属', 'orange', wrong.map((w) => w.label + '→' + w.active).join('、') + ' ⇒ 点了不落自己的页');
    else ok('B1', 3, '导航落点归属', NAV.length + ' 项全部落到自己的页（无跳转型入口）');

    /* ── B2 导航复制品（结构探头①）：任意两项内容重合率 >60% 即报 ── */
    const bigrams = (s) => {
      const set = new Set();
      const t = s.replace(/[，。、·：；！？（）%]/g, '');
      for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
      return set;
    };
    const sigs = NAV.map((n) => ({ label: n.label, set: bigrams(n.sig) }));
    const clonePairs = [];
    for (let i = 0; i < sigs.length; i++) {
      for (let j = i + 1; j < sigs.length; j++) {
        const a = sigs[i].set, b = sigs[j].set;
        if (!a.size || !b.size) continue;
        let inter = 0;
        a.forEach((x) => { if (b.has(x)) inter++; });
        const rate = inter / Math.min(a.size, b.size);
        const isRedirect = REDIRECT_OK[sigs[i].label] === sigs[j].label || REDIRECT_OK[sigs[j].label] === sigs[i].label;
        if (rate > 0.6 && !isRedirect) clonePairs.push(sigs[i].label + '≈' + sigs[j].label + ' ' + (rate * 100).toFixed(0) + '%');
      }
    }
    if (clonePairs.length) add('B2', 3, '导航复制品（重合率>60%）', 'orange', clonePairs.join('；'));
    else ok('B2', 3, '导航复制品（重合率>60%）', '两两内容重合率均 ≤60%（9 格全部有独立内容）');

    /* ── B3 页签登记簿（结构探头③）── */
    let reg = null;
    try { reg = JSON.parse(fs.readFileSync(TAB_REG, 'utf8')); } catch { /* 首次运行下面会播种 */ }
    if (!reg || !Array.isArray(reg.tabs) || !reg.tabs.length) {
      if (!SELFTEST) {
        fs.mkdirSync(path.dirname(TAB_REG), { recursive: true });
        fs.writeFileSync(TAB_REG, JSON.stringify({ seededAt: DATE, note: '页签登记簿：多一个 / 少一个 / 改名即报（卡102 结构探头③）', tabs: TABS }, null, 2) + '\n', 'utf8');
      }
      ok('B3', 3, '页签登记簿', TABS.length + ' 项，首次播种已登记');
    } else {
      /* 归一化后再比。
         DOM 侧的 TABS 是 `replace(/\s+/g,'')` 过的（页签按钮里中英文之间常带一个空格，
         如「AI 荐股」），登记簿是人手写的、带空格。不归一化就会把
         「AI荐股 vs AI 荐股」报成「疑似改名」—— 一个空格造成的假阳性，
         而且天天来一次、还顶着「需人工确认」的帽子，比漏报更消耗注意力。 */
      const squash = (s) => String(s).replace(/\s+/g, '');
      const regTabs = reg.tabs.map(squash);
      const domTabs = TABS.map(squash);
      const added = domTabs.filter((t) => !regTabs.includes(t));
      const removed = regTabs.filter((t) => !domTabs.includes(t));
      const renamed = added.length && removed.length && added.length === removed.length;
      if (added.length || removed.length) {
        add('B3', 3, '页签登记簿', 'orange',
          (renamed ? '疑似改名 ' : '') + (added.length ? '新增 ' + added.join('、') : '') +
          (removed.length ? ' 少 ' + removed.join('、') : '') + ' ⇒ 与登记簿不一致，需人工确认后改登记');
      } else {
        ok('B3', 3, '页签登记簿', '与登记簿一致（' + reg.tabs.length + ' 项）');
      }
      /* 顺序变了也报一声（导航是人的肌肉记忆）。
       *
       * ⚠️ 2026-10-26 修：原写法是 `norm(TABS).join() !== norm(reg.tabs).join()`，
       *    而 `norm = (a) => [...a].sort()` —— **先把两边排序，再比顺序**。
       *    于是这条断言有两个毛病：
       *      ① 永远查不出顺序变化（sort 已经把顺序抹平，退化成集合比较，和 B3 完全重复）；
       *      ② 反而被一个空格触发：「AI荐股」（DOM 侧已 strip）vs「AI 荐股」（登记簿人手写），
       *         sort 不去空格 ⇒ 数组不相等 ⇒ 天天报「顺序变了」，报的却不是顺序。
       *    现在按「归一化 + 逐位比」写，并指名第一处错位，才配得上它那句说明。 */
      const sq = (s) => String(s).replace(/\s+/g, '');
      const domOrder = TABS.map(sq);
      const regOrder = reg.tabs.map(sq);
      const diffAt = regOrder.length === domOrder.length
        ? domOrder.findIndex((v, i) => v !== regOrder[i])
        : -1;
      if (!added.length && !removed.length && diffAt >= 0) {
        add('B3b', 3, '页签顺序', 'yellow',
          '第 ' + (diffAt + 1) + ' 位起不一致：实际「' + domOrder.slice(diffAt).join(' / ')
          + '」 vs 登记簿「' + regOrder.slice(diffAt).join(' / ') + '」');
      }
    }

    /* ── B4 页面 DOM 清单（面子层）：每个页签必须有稳定锚点 ── */
    /* ⚠️ 风控页没有 .regime-row —— 档位表只长在荐股页（2026-10-20 实测，别照抄别的页的类名） */
    const MUST = {
      /* 行情总览的锚点：`.ov-page` 是页面根容器，`.cards-row` 是读数卡带。
         ⚠️ 2026-10-26 移出 `#status-board` —— 该容器随状态板于 10-24 撤除，已不存在。
         它在列表里排第三，前两个总能命中，所以从来没报过错 ——
         但留着一条永不命中的备选锚点，等于在配置里写着「状态板还在」，
         下一个人照着它查 DOM 会白找一轮。删掉比留着诚实。
         ⚠️ 同一轮还修了本表的页签名：原来写的是「全市场 / 智能荐股 / 智能选股」，
         这三个名字在导航里早已不存在（合并成「选股库」、改名「AI 荐股」、新增「预测」），
         `MUST[label]` 取不到 ⇒ `if (!sel) continue` ⇒ 这三个页签的锚点检查被静默跳过。
         配着上一处 `.tab` 旧选择器，B4 当时是「一条也没查、却报 9 个全在」。 */
      '行情总览': ['.ov-page', '.cards-row'],
      '选股库': ['.stock-table', '.panel'],
      '行业全景': ['.sector-panorama', '.panel'],
      '自选股': ['.empty, .stock-table, .panel'],
      'AI 荐股': ['.panel'],
      '风控': ['.panel'],
      '持仓': ['.panel'],
      '因子台账': ['.panel'],
      '预测': ['.kr-panel', '.panel']
    };
    const domBad = [];
    for (const label of TABS) {
      const sel = MUST[label];
      if (!sel) continue; /* 跳转型按钮没有独立页 */
      await evalJs(`(function(){var t=[...document.querySelectorAll('.nav-item')].find(function(x){return x.textContent.replace(/\\s+/g,'')===${JSON.stringify(label)}});if(t)t.click();return 1})()`);
      await sleep(900);
      const miss = await evalJs(`(function(){var vis=function(e){return e.getClientRects().length>0};
        var s=${JSON.stringify(sel)};
        for(var i=0;i<s.length;i++){var e=[...document.querySelectorAll(s[i])].filter(vis)[0]; if(e) return '';}
        return s.join(' | ');})()`);
      if (miss) domBad.push(label + ' 缺 ' + miss);
    }
    if (domBad.length) add('B4', 3, '页签 DOM 锚点', 'orange', domBad.join('；'));
    else ok('B4', 3, '页签 DOM 锚点', (Object.keys(MUST).length) + ' 个页签锚点全在');

    /* 回总览：后面所有读数都以总览页为准 */
    await evalJs(`(function(){var t=[...document.querySelectorAll('.nav-item')].find(function(x){return x.textContent.replace(/\\s+/g,'')==='行情总览'});if(t)t.click();return 1})()`);
    await sleep(1800);

    /* ── B5 总览读数区 / B6 页面高度（二层）──
     *
     * 【2026-10-26 改判据 · 原判据已空转，不是页面坏了】
     *   这里原本查 `#status-board` 里的 `.sb-cell`：要求恰好 5 格、高度 ≤ 一屏半。
     *   但 2026-10-24 甲方拍板把「市场状态板」**整块撤除**，MarketOverview.tsx 注释原文：
     *     「原 sb-strip 四格（探头 / 档位 / 集中度 / 游资）与上面的读数重复」
     *   `#status-board` 与 `.sb-cell` 在组件、样式里都已不存在（只剩一条 @media 死规则）。
     *   于是：B5 每天读出「格子数 0」，把一次**已批准的撤销**报成缺陷；
     *         B6 每天读出「0px ≤ 1500px」，恒真 —— 等于根本没查。
     *   ⚠️ 与 B9 同一个病：判据引用的结构被删了，断言不报错、只悄悄空转。
     *   改法不是把页面改回去，是让判据盯住**撤除后真正承接读数的结构**：
     *   指数三卡 + 档位表 + 游资块，缺一即报。
     */
    const board = await evalJs(`(function(){
      var p=document.querySelector('.ov-page');
      /* 指数卡：v1.1.31 起由 DataPipeline 的 .dp-idx 渲染（IndexCardView/.ov-idx 已无调用方），
         与 B9 同源同修 —— 只认旧结构会天天报「指数卡 0 张」。 */
      var dpCards=document.querySelectorAll('.dp-idx').length;
      return {
        idxCards: dpCards || document.querySelectorAll('.ov-idx').length,
        regime: document.querySelectorAll('.regime-cell').length,
        /* 游资块：状态板撤除后它独立成块，默认是「摘要卡」.hm-panel.hm-digest；
           .hm-head 只在「展开明细」后出现（FullView 的 bare 态）。
           只找 .hm-head 会每天报「游资块缺失」—— 因为默认就是收起的。
           ⚠️ 这段注释处在 evalJs 的模板字符串**内部**，所以绝对不许出现反引号：
              反引号会提前闭合模板串，剩下的类名被当成 JS 解析成
              「字符串.hm - panel.hm - digest」⇒ 运行时报 panel is not defined，
              而 node --check 照样通过（语法本身合法）。2026-10-26 踩过一次。 */
        hot: document.querySelectorAll('.hm-digest, .hm-head').length,
        h: p ? Math.round(p.getBoundingClientRect().height) : 0,
        vh: window.innerHeight
      };
    })()`);
    PAGE.board = board;
    /* cellOf 保留空实现：状态板总览行已撤除，「按格取值」的写法不该再有人用。
       留一个恒空函数而不是删掉，是为了让还在调用它的地方**读不到就报读不到**，
       不会因为 undefined 调用而崩掉整份体检。 */
    const cellOf = () => ({});
    const b5miss = [];
    if (board.idxCards !== 3) b5miss.push('指数卡 ' + board.idxCards + ' 张（应 3）');
    if (board.regime < 1) b5miss.push('档位表缺失');
    if (board.hot < 1) b5miss.push('游资块缺失');
    if (b5miss.length) {
      add('B5', 2, '总览读数区', 'orange', b5miss.join('；') + ' ⇒ 状态板撤除后，承接读数的结构不全');
    } else {
      ok('B5', 2, '总览读数区',
        '指数卡 ' + board.idxCards + ' · 档位 ' + board.regime + ' 格 · 游资块 ' + board.hot
        + '（状态板已于 2026-10-24 撤除，读数由这三处承接）');
    }

    /* B6 页面高度：一屏半（卡101 已定）。量的是总览内容区，不是已撤除的状态板 */
    if (board.h === 0) add('B6', 3, '总览页高度', 'orange', '读不到 .ov-page 高度（容器被改名 / 删除？）');
    else if (board.h > board.vh * 1.5) add('B6', 3, '总览页高度', 'yellow', '实测 ' + board.h + 'px > 一屏半 ' + Math.round(board.vh * 1.5) + 'px');
    else ok('B6', 3, '总览页高度', board.h + 'px ≤ 一屏半 ' + Math.round(board.vh * 1.5) + 'px');

    /* 风险预算三处同数 */
    const b1 = await evalJs(`(function(){
      var t=function(e){return e?e.textContent.replace(/\\s+/g,' ').trim():''};
      var on=[...document.querySelectorAll('.regime-cell')].find(function(c){return c.className.indexOf('regime-cell--on')>=0});
      var m=/(\\d+(?:\\.\\d+)?)% 风险/.exec(t(on));
      var note=t(document.querySelector('.regime-note'));
      /* 档名用正则认，不用 split(' ')[0]。
         单元格文本可能是「2.5% 风险 · 进攻档」，split 第一段是「2.5%」，
         再清掉非中文就成了空串 —— 于是 B8 每天报「读不到生效档名」，
         明明档位表好好地摆在那儿。取法与风控页那边（risk.tier）保持一致。 */
      var m2=/(冰点|修复|回暖|进攻|亢奋)/.exec(t(on));
      var tier=m2?m2[1]:'';
      return { pct: m?m[1]:'', tier: tier, note: note };
    })()`);
    await evalJs(`(function(){var t=[...document.querySelectorAll('.nav-item')].find(function(x){return x.textContent.replace(/\\s+/g,'')==='风控'});if(t)t.click();return 1})()`);
    await sleep(1400);
    const risk = await evalJs(`(function(){
      var t=function(e){return e?e.textContent.replace(/\\s+/g,' ').trim():''};
      var vis=function(e){return e.getClientRects().length>0};
      var all=[...document.querySelectorAll('span,div')].filter(vis).map(t).filter(function(s){return /风险预算自动取为/.test(s)&&s.length<160});
      var m=all.length?/风险预算自动取为 (\\d+(?:\\.\\d+)?)%/.exec(all[0]):null;
      var tier=(all[0]||'').match(/(冰点|修复|回暖|进攻|亢奋)/);
      return { pct:m?m[1]:'', txt: all[0]||'', tier: tier?tier[1]:'' };
    })()`);
    PAGE.budget = { bar: b1, risk };
    /* 容差 0.3pp：情绪分位是**实时**的，两次读数相隔 1.4 秒会跟着行情动一点点；
       超过 0.3pp 才说明两处口径真的分裂（卡101 修的就是「6.5% vs 5.4%」那种分裂）。 */
    const pa = Number(b1.pct), pb = Number(risk.pct);
    const diff = Number.isFinite(pa) && Number.isFinite(pb) ? Math.abs(pa - pb) : null;
    if (!Number.isFinite(pa) || !Number.isFinite(pb)) {
      add('B7', 2, '风险预算同数（档位表 vs 风控页）', 'orange', '读不到数：档位表 ' + (b1.pct || '?') + ' / 风控页 ' + (risk.pct || '?'));
    } else if (diff === 0) {
      ok('B7', 2, '风险预算同数（档位表 vs 风控页）', pa + '% 两处一致');
    } else if (diff <= 0.3 && risk.txt.includes('含自适应调整')) {
      add('B7', 2, '风险预算同数（档位表 vs 风控页）', 'yellow',
        '档位表 ' + pa + '% / 风控页 ' + pb + '%（差 ' + diff.toFixed(1) + 'pp）⇒ 分位实时漂移，两侧口径同源');
    } else {
      add('B7', 2, '风险预算同数（档位表 vs 风控页）', 'orange',
        '档位表 ' + pa + '% / 风控页 ' + pb + '%（差 ' + diff.toFixed(1) + 'pp）⇒ 同一数字两处不一致');
    }

    /* ── B8 档位同步：档位表生效档 vs 风控页当前档 ──
     * 【2026-10-26 改】原判据对比「状态板档位格 vs 风控页」。状态板 2026-10-24 撤除后
     *   `cellOf('档位')` 恒空 ⇒ 每天固定 🟡「状态板档位格读不到档名」——
     *   又一次把「撤销」报成「故障」。现在改成档位表生效档（b1.tier）对风控页，
     *   核对的仍是同一个口径：两处对「当前是什么档」得说同一句话。 */
    const sbTier = String(b1.tier || '').replace(/[^\u4e00-\u9fa5]/g, '');
    if (!sbTier) add('B8', 2, '档位同步（档位表 vs 风控页）', 'yellow', '档位表读不到生效档名');
    else if (risk.tier && !sbTier.includes(risk.tier) && !risk.tier.includes(sbTier)) {
      add('B8', 2, '档位同步（档位表 vs 风控页）', 'orange', '档位表「' + sbTier + '」 vs 风控页「' + risk.tier + '」');
    } else ok('B8', 2, '档位同步（档位表 vs 风控页）', '同为「' + sbTier + '」');

    /* 回总览 */
    await evalJs(`(function(){var t=[...document.querySelectorAll('.nav-item')].find(function(x){return x.textContent.replace(/\\s+/g,'')==='行情总览'});if(t)t.click();return 1})()`);
    await sleep(1500);

    /* ── B9 曲线方向 vs 当日涨跌（二层，每日复测）──
     *
     * ⚠️⚠️ 2026-10-26 修一处「断言自己失效、还每天报绿」的事故：
     *   原判据取 `.index-pct` 读涨跌幅。但该元素在 095 视觉重构后改成了 `.index-chip`
     *   （见 IndexSpark.tsx 的 `<span className={'index-chip ' + t}>`），`.index-pct`
     *   只剩 CSS 里的死规则、DOM 里一个都没有。于是每次：
     *     取到 undefined → parseFloat('undefined') = NaN
     *     → 下面 `if (!Number.isFinite(p) || p === 0) return false` 把所有卡放过
     *     → dirBad 恒空 → 条条报 🟢
     *   **这条判据从改名那天起就没验证过任何东西，却天天贡献一个绿点。**
     *   教训与上一批 4 条同类假阳性一致：断言引用的选择器必须跟被测代码同源，
     *   类名一改，断言不会报错、只会悄悄变成空转。
     */
    const cards = await evalJs(`(function(){
      var out=[];
      /* 【2026-11-03 修：第二次踩同一个坑】v1.1.31「三车道指数数据流」重构后，
         IndexCardView（.ov-idx 卡片）**已经没有渲染者**（只有定义、全仓零调用），
         指数卡改由 DataPipeline 的 .dp-idx 渲染 ⇒ 旧判据 forever 0 张、天天报橙。
         与上文 2026-10-26 那次（.index-pct → .index-chip）是同一个病的第二遍：
         **判据引用的结构被重构走了，断言不报错，只是悄悄失效。**
         ⇒ 现同时认新旧两套结构，谁在就验谁（结构再改也不会空转）。 */
      var nameOf=function(c){
        var n=c.querySelector('.index-name')||c.querySelector('.dp-idx-id b');
        if(!n) return '';
        var s=n.cloneNode(true);
        [].slice.call(s.querySelectorAll('.ov-idx-date')).forEach(function(x){x.remove()});
        return s.textContent.replace(/\\s+/g,'').trim();
      };
      var list=document.querySelectorAll('.dp-idx').length
        ? [].slice.call(document.querySelectorAll('.dp-idx'))
        : [].slice.call(document.querySelectorAll('.ov-idx'));
      var isDp = list.length && list[0].classList.contains('dp-idx');
      list.forEach(function(c){
        /* 曲线：dp 卡是 .dp-idx-spark 内的 svg path；旧卡是 .ov-spark */
        var p=c.querySelector('.dp-idx-spark path:not([fill^="url"])') || c.querySelector('.ov-spark path:not([fill^="url"])');
        if(!p){out.push({name:nameOf(c), none:true});return;}
        var d=p.getAttribute('d')||'';
        var nums=d.match(/-?\\d+(\\.\\d+)?/g)||[];
        /* ⚠️ 路径是三次贝塞尔（M + 每段 C 三个点）：数字按「每 3 个点一个真实数据点」排列
           （C 的两个控制点与终点共用 y，直接两两配对会把控制点当数据点，
            末两点 y 恒相同 ⇒ 方向判据永远报「不符」）。实测踩过。 */
        var stride=/C/.test(d)?3:1;
        var pts=[]; for(var i=0;i+1<nums.length;i+=2*stride) pts.push([+nums[i],+nums[i+1]]);
        out.push({name:nameOf(c), dp:isDp,
          /* ⚠️ 必须取**直接子级** span：价格数字由 FlashNum 渲染成 b 内嵌 span.flash-num，
             宽泛的 .dp-idx-num span 会先命中价格那个内层 span（实测取到 3608.10 当涨跌幅）。 */
          pct:((c.querySelector('.index-chip')||c.querySelector('.dp-idx-num > span')||{}).textContent)||'',
          first:pts[0]||null,last:pts[pts.length-1]||null,
          prev:pts.length>1?pts[pts.length-2]:null,n:pts.length});
      });
      return out;
    })()`);
    const pctOf = (c) => {
      const p = parseFloat(String(c.pct || '').replace('%', ''));
      return Number.isFinite(p) ? p : null;
    };
    /* 方向与涨跌是否同号。
     * ⚠️ 两种卡语义不同，不能套同一个「首点 vs 末点」：
     *   · 旧 `.ov-idx` 是**分时** spark（当日 1 分开盘→现价）⇒ 首点 vs 末点即可；
     *   · 新 `.dp-idx` 是**近 30 个交易日日K + 今日实时点位**（见 DataPipeline 注释）⇒
     *     首末比的是「30 天涨跌」，与当日涨跌本来就可以不同号（今天收跌但 30 天在涨）。
     *     ⇒ 该卡只验**最后一跳**：末点(今日现价) vs 倒数第二点(上一交易日收盘)。 */
    const dirBad = cards.filter((c) => {
      if (!c.last || !c.first) return true;
      const p = pctOf(c);
      if (p === null || p === 0) return false;
      const [a, b] = c.dp ? [c.prev, c.last] : [c.first, c.last];
      if (!a || !b) return false;   // dp 卡只有 1 点时方向无从判断，不算错
      return p > 0 ? !(b[1] < a[1]) : !(b[1] > a[1]);
    });
    /* 盘前 / 休市三张卡都没有实时涨跌 ⇒ 方向**无从验证**，记 🟡 不记 🟢。
       「没有可验证的对象」和「验证通过」不是一回事：混成一个绿点就是把缺席当成绩，
       这也是本文件开头第三条铁律（自己挂了必须显性缺席）的同一个意思。 */
    const noPct = cards.length > 0 && cards.every((c) => pctOf(c) === null);
    if (cards.length !== 3) add('B9', 2, '指数曲线方向', 'orange', '指数卡 ' + cards.length + ' 张（应为 3）');
    else if (noPct) add('B9', 2, '指数曲线方向', 'yellow', '盘前/休市，三张卡都没有实时涨跌 ⇒ 方向无法验证（不计入通过）');
    else if (dirBad.length) add('B9', 2, '指数曲线方向', 'orange', '方向与涨跌不符：' + dirBad.map((c) => c.name + ' ' + c.pct).join('、'));
    else ok('B9', 2, '指数曲线方向', cards.map((c) => c.name + ' ' + c.pct + ' · ' + (c.dp ? '近30日' : '分时') + ' ' + c.n + ' 个采样点').join(' | '));

    /* ── B10 游资：交易日不许写成「休市」（文案口径，可自动修）──
     * 【2026-10-26 改】原判据取 `cellOf('游资')` —— 状态板里的「游资」格。
     *   状态板 10-24 撤除后该格恒空，于是每天都只能报「游资格「—」」，
     *   **这条判据从此再也验不到真话**（它想抓的正是「交易日写成休市」这种事实错误）。
     *   游资块现在独立成 HotMoneyWatchPanel，状态就写在它自己的
     *   `.hm-stale`（「休市」/「当日榜单未披露」）与 `.hm-stamp`（数据截至日）里。 */
    const hotState = await evalJs(`(function(){
      var t=function(e){return e?e.textContent.replace(/\\s+/g,' ').trim():''};
      /* 默认态是摘要卡（.hm-digest，日期在 .hm-dg-date）；.hm-head 是展开明细后的 FullView。
         两个都要认 —— 否则要么「默认收起时报缺失」，要么「展开后反而读不到」。 */
      var p=document.querySelector('.hm-digest') || document.querySelector('.hm-head');
      if(!p) return {none:true};
      var dateEl = p.querySelector('.hm-stale') || p.querySelector('.hm-dg-date');
      var stamp = t(dateEl);
      return {
        stamp: stamp,
        stale: stamp,
        state: !stamp ? 'unknown'
          : (/休市/.test(stamp) ? '休市'
          : (/未披露/.test(stamp) ? '未披露'
          : (/数据截至/.test(stamp) ? 'fresh' : '其他')))
      };
    })()`);
    PAGE.hotCell = hotState;
    const isTd = await (async () => {
      const m = await importTs("export { isTradingDay } from './src/utils/tradingCalendar';");
      return m.isTradingDay(STAMP);
    })();
    if (isTd && hotState.state === '休市') {
      add('B10', 3, '游资口径（交易日写成休市）', 'yellow', '交易日 ' + DATE + ' 游资块写「休市」⇒ 事实错误', { fixable: true, fixer: 'text-closed-misuse' });
    } else {
      const word = hotState.none ? '缺失' : hotState.state === 'fresh' ? '当日已披露' : hotState.state;
      ok('B10', 3, '游资口径', '交易日=' + (isTd ? '是' : '否') + ' · 游资块「' + word + '」' + (hotState.stamp ? ' · ' + hotState.stamp : ''));
    }

    /* ── B11 localStorage 在册键（一层：逐一在位）── */
    /* 【2026-10-26 修抖动】实测同一天同一构建连跑两次：08:33 报「缺 3 个
       （ss_forward_pool / ss_recommend_logs / ss_recommend_logs_bak）」总分 84 橙，
       08:36 又报「14 个都在位」总分 100 —— 页面播种这些键是**异步**的（先读内置数据再写 localStorage），
       而这里读得太早，谁先到谁决定今天报绿还是报橙。
       假橙比假绿更坏：它会训练人「橙卡不用看」，真橙也一起被忽略。
       ⇒ 读之前等播种落地：轮询到「登记键全在」或「键数连续两次不再增长」为止（上限 8 秒）。 */
    let lsReg = null;
    try { lsReg = JSON.parse(fs.readFileSync(LS_REG, 'utf8')); } catch { /* 播种 */ }
    const readLs = () => evalJs(`(function(){var o={};for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);o[k]=(localStorage.getItem(k)||'').length}return o})()`);
    let lsNow = await readLs();
    const want = (lsReg && Array.isArray(lsReg.required)) ? lsReg.required : [];
    let lastN = -1;
    for (let i = 0; i < 20; i++) {
      const n = Object.keys(lsNow).length;
      const allIn = want.length > 0 && want.every((k) => k in lsNow);
      if (allIn) break;
      if (n === lastN && want.length === 0) break;   /* 未登记（首次播种）时：稳定即可 */
      lastN = n;
      await sleep(400);
      lsNow = await readLs();
    }
    const lsKeys = Object.keys(lsNow).sort();
    if (!lsReg || !Array.isArray(lsReg.required)) {
      if (!SELFTEST) {
        fs.mkdirSync(path.dirname(LS_REG), { recursive: true });
        fs.writeFileSync(LS_REG, JSON.stringify({
          seededAt: DATE,
          note: '核心在册键：体检只看「在不在」，不读也不改内容（红线：localStorage 结构不动）',
          required: lsKeys
        }, null, 2) + '\n', 'utf8');
      }
      ok('B11', 1, 'localStorage 在册键', lsKeys.length + ' 个，首次播种已登记');
    } else {
      const gone = lsReg.required.filter((k) => !(k in lsNow));
      const extra = lsKeys.filter((k) => !lsReg.required.includes(k) && !/^_hd_/.test(k));
      if (gone.length) add('B11', 1, 'localStorage 在册键', 'orange', '缺 ' + gone.length + ' 个：' + gone.slice(0, 6).join('、'));
      else ok('B11', 1, 'localStorage 在册键', lsReg.required.length + ' 个都在位');
      if (extra.length) add('B11b', 1, 'localStorage 新键（未登记）', 'yellow', extra.slice(0, 6).join('、') + (extra.length > 6 ? ' 等 ' + extra.length + ' 个' : ''));
    }
    PAGE.lsKeys = lsKeys;

    /* ── B12 荐股引擎当日批次 + 挡雷数（一层）── */
    /* 与 B11 同因：`ss_recommend_logs` 是页面异步写进去的，读早了就是「本机没有荐股记录」。
       先给它一个 6 秒窗口（一有记录就走），仍为空才如实报缺失。 */
    for (let i = 0; i < 15; i++) {
      const has = await evalJs(`(function(){try{var v=localStorage.getItem('ss_recommend_logs');return !!v && v!=='[]' && v!=='{}' && v.length>8}catch(e){return false}})()`);
      if (has) break;
      await sleep(400);
    }
    const rec = await evalJs(`(function(){
      var raw=localStorage.getItem('ss_recommend_logs');
      if(!raw) return {none:true};
      var arr=[]; try{arr=JSON.parse(raw)}catch(e){return {bad:true}};
      if(!Array.isArray(arr)) return {bad:true};
      var today=${JSON.stringify(DATE)};
      var hit=arr.filter(function(l){var d=new Date(l.time);var s=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');return s===today});
      var last=arr[arr.length-1]||null;
      return { n:arr.length, todayN: hit.length,
        todayItems: hit.length?hit[0].items.length:0,
        ctrl: hit.length&&hit[0].ctrl?hit[0].ctrl.length:0,
        lastTime: last?last.time:0,
        fields: hit.length&&hit[0].items.length? Object.keys(hit[0].items[0]): [] };
    })()`);
    PAGE.rec = rec;
    if (!rec || rec.none) add('B12', 1, '荐股引擎当日批次', 'orange', '本机没有荐股记录（ss_recommend_logs 为空）');
    else if (rec.bad) add('B12', 1, '荐股引擎当日批次', 'red', 'ss_recommend_logs 不是数组 ⇒ 成绩单来源坏了');
    else if (!rec.todayN) add('B12', 1, '荐股引擎当日批次', 'orange', '共 ' + rec.n + ' 批，但今天（' + DATE + '）还没有批次');
    else {
      const need = ['code', 'name', 'price', 'tag', 'reason'];
      const miss = need.filter((k) => !rec.fields.includes(k));
      if (miss.length) add('B12', 1, '荐股引擎当日批次', 'orange', '今日批次字段缺：' + miss.join('、'));
      else ok('B12', 1, '荐股引擎当日批次', '今日 ' + rec.todayN + ' 批 · ' + rec.todayItems + ' 只 · 对照 ' + rec.ctrl + ' 只');
    }

    /* ── B16 双引擎同屏可见（2026-10-26 C-3「两套荐股引擎并存」）──
     * 【为什么体检要管这件事】#3 的验收不是"两套代码合一"，而是**同一个入口里
     *   只有一个被标为答案**。这条只能看渲染结果：源码里写了对照条，若它被条件分支
     *   吞掉、被 CSS 藏掉、或在名单下方三屏之外，用户照样只看得到前端那份。
     *   ⇒ 断言三件事同屏出现：「这份名单是谁算的」（对照条本体）、「权威名单」（引擎那份）、
     *     「前端引擎」（本页那份的身份标）。缺对照条 → 黄；缺任一标签 → 橙。 */
    await evalJs(`(function(){var t=[...document.querySelectorAll('.nav-item')].find(function(x){return x.textContent.replace(/\\s+/g,'')==='AI荐股'});if(t)t.click();return 1})()`);
    await sleep(1200);
    const dual = await evalJs(`(function(){
      var t=(document.body.innerText||'').replace(/\\s+/g,' ');
      return { head:t.indexOf('这份名单是谁算的')>=0, auth:t.indexOf('权威名单')>=0, front:t.indexOf('前端引擎')>=0 };
    })()`);
    if (!dual || !dual.head) {
      add('B16', 1, '双引擎同屏可见', 'yellow',
        '荐股页找不到「这份名单是谁算的」对照条 ⇒ 用户看不到引擎那份名单，本页那份仍是唯一的"答案"');
    } else if (!dual.auth || !dual.front) {
      add('B16', 1, '双引擎同屏可见', 'orange',
        '对照条缺身份标签：' + (!dual.auth ? '「权威名单」' : '') + (!dual.front ? '「前端引擎」' : '') +
        ' ⇒ 屏幕上这两份还是分不清谁是谁');
    } else {
      ok('B16', 1, '双引擎同屏可见', '对照条在名单之前 · 「权威名单」与「前端引擎」两标签同屏');
    }

    /* ── B13 影子仓台账完整性（一层）── */
    const paper = await evalJs(`(function(){
      var raw=localStorage.getItem('ss_paper_account');
      if(!raw) return {none:true};
      var o=null; try{o=JSON.parse(raw)}catch(e){return {bad:true}};
      if(!o||typeof o!=='object') return {bad:true};
      /* 快照结构以 src/lib/paperAccount.ts 的 PaperSnapshot 为准：
         version / startDate / builtAt / trades[{code,recDay,shares,rules,state}] —— 没有 cash/equity。 */
      var trades=Array.isArray(o.trades)?o.trades:[];
      /* ⚠️ pending 仓 shares=0 是**正常**（次日尚未开盘，没有成交）——
         只有已建仓（state 不是 pending）才要求 shares>0。 */
      var bad=trades.filter(function(t){return !t.code||!t.recDay||!t.rules||!Number.isFinite(t.shares)||(t.state!=='pending'&&!(t.shares>0))}).length;
      return { none:false, version:o.version||0, startDate:o.startDate||'', builtAt:o.builtAt||'',
        nTrade:trades.length, badTrade:bad };
    })()`);
    PAGE.paper = paper;
    if (!paper || paper.none) add('B13', 1, '影子仓台账', 'orange', '没有 ss_paper_account（影子仓未初始化）');
    else if (paper.bad) add('B13', 1, '影子仓台账', 'red', 'ss_paper_account 解析失败 ⇒ 台账结构坏了');
    else if (paper.badTrade) add('B13', 1, '影子仓台账', 'orange', '有 ' + paper.badTrade + ' 笔成交缺 code/recDay/shares/rules');
    else {
      const staleDays = paper.builtAt ? Math.round((Date.parse(DATE) - Date.parse(paper.builtAt)) / 86400000) : null;
      const detail = 'v' + paper.version + ' · 起 ' + paper.startDate + ' · 成交 ' + paper.nTrade + ' 笔 · 推进到 ' + (paper.builtAt || '?');
      if (staleDays !== null && staleDays > 3) add('B13', 1, '影子仓台账', 'yellow', detail + '（' + staleDays + ' 天没推进）');
      else ok('B13', 1, '影子仓台账', detail);
    }

    /* ── B14 横向溢出（面子，480~1440）── */
    const widths = [480, 768, 1024, 1280, 1440];
    const over = [];
    for (const w of widths) {
      await setViewport(w, 900, w <= 480);
      await sleep(700);
      const r = await evalJs(`(function(){
        var de=document.documentElement;
        var over=de.scrollWidth - de.clientWidth;
        var bad=[];
        if(over>1){
          document.querySelectorAll('body *').forEach(function(e){
            var rc=e.getBoundingClientRect();
            if(rc.width<=0||rc.height<=0) return;
            if(rc.right > de.clientWidth+2 && rc.width < de.scrollWidth){
              var cls=(typeof e.className==='string'?e.className:'').split(' ')[0];
              if(cls && bad.indexOf(cls)<0) bad.push(cls);
            }
          });
        }
        return { over: over, cls: bad.slice(0,6) };
      })()`);
      if (r.over > 1) over.push(w + 'px 溢出 ' + r.over + 'px' + (r.cls.length ? '（' + r.cls.join('/') + '）' : ''));
    }
    if (over.length) add('B14', 3, '横向溢出（480~1440）', 'yellow', over.join('；'), { fixable: false });
    else ok('B14', 3, '横向溢出（480~1440）', widths.join('/') + ' 五档全无横向滚动');

    /* ── 截图（面子层：当日存档）── */
    await setViewport(1440, 1000);
    await evalJs(`window.scrollTo(0,0)`);
    await sleep(600);
    await shot('overview-1440', '行情总览 1440');
    /* 游资块单独存档。
       【2026-10-26】原这段截的是 `#status-board`（文件名 statusboard-1440）。
       状态板 10-24 撤除后 `#status-board` 恒为 null ⇒ `if (sbBox)` 恒假 ⇒
       **那张图已经连着好些天没生成，而没有任何人会发现**：截图缺席不报错、不进体检。
       这正是「静默失效」的典型 —— 有条件的动作，条件永远不成立，等于没有这个动作。
       改截撤除后承接「游资」读数的 HotMoneyWatchPanel，并把名字改成它自己。 */
    const hotBox = await evalJs(`(function(){var e=document.querySelector('.hm-head');if(!e)return null;var r=e.getBoundingClientRect();return {x:Math.max(0,r.x),y:Math.max(0,r.y+window.scrollY),width:r.width,height:Math.min(r.height,2200)}})()`);
    if (hotBox) { await evalJs(`(function(){var e=document.querySelector('.hm-head');e.scrollIntoView({block:'start'});return 1})()`); await sleep(700); await shot('hotmoney-1440', '游资块 1440'); }
    await setViewport(375, 812, true);
    await evalJs(`window.scrollTo(0,0)`);
    await sleep(700);
    await shot('overview-375', '行情总览 375（移动端）');
    await setViewport(1440, 1000);
  } finally {
    try { await send('Browser.close'); } catch { /* ignore */ }
    try { ws && ws.close(); } catch { /* ignore */ }
    if (edge) { try { edge.kill(); } catch { /* ignore */ } }
    await sleep(300);
    if (!profClean()) console.log('  · 浏览器 profile 未删净（下次启动前会再删，不累积）');
  }
}

/* ══════════ 自动修复（只碰展示层）══════════ */
const fixes = [];

/** F1 文案口径：交易日被写成「休市」 ⇒ 把写死的那句改回三元表达式 */
async function fixTextClosedMisuse() {
  const f = path.join(ROOT, 'src', 'components', 'MarketOverview.tsx');
  const src = fs.readFileSync(f, 'utf8');
  /* 白名单：只认这一种坏写法（写死 '休市 · '），不猜别的 */
  const bad = /hmSum\.stale\s*\?\s*'休市 · '\s*\+\s*hmSum\.date\.slice\(5\)/;
  if (!bad.test(src)) return { applied: false, why: '源码里没找到白名单内的坏写法（可能是别的原因，交人看）' };
  fs.copyFileSync(f, f + '.hd-bak');
  const next = src.replace(bad, "hmSum.stale ? (hmSum.tradingDay ? '当日未披露 · ' : '休市 · ') + hmSum.date.slice(5)");
  fs.writeFileSync(f, next, 'utf8'); /* 保留原换行（读进来什么就写什么） */
  return { applied: true, what: '游资格文案：写死的「休市」改回「当日未披露 / 休市」按 tradingDay 分家', file: rel(f) };
}

/* ══════════ 汇总 + 落盘 ══════════ */
/** 构造演示：把一条检查强制改成目标级别（只用于出帧，不参与真实判定逻辑） */
function applyInject() {
  /* --clean：构造帧的底座（真实报告今天有 🔴，不压绿就出不了干净的 🟡/🟠 帧）；
     只在 --inject 同时出现时生效，常规运行永远走不到这里。 */
  if (CLEAN) {
    checks.forEach((c) => {
      c.level = 'green';
      /* 底座行的读数换成中性说明：不然会出现「绿灯行写着账本已不可信」的自相矛盾帧 */
      c.detail = '（构造底座 · 本行真实读数以当日报告同 id 项为准）';
      if (c.autoFixed) c.name = c.name.replace('（已自动修）', '');
    });
    fixes.length = 0;
  }
  const lvl = { yellow: 'yellow', orange: 'orange', red: 'red' }[INJECT];
  if (!lvl) return;
  const seed = checks.find((c) => c.level === 'green');
  if (!seed) return;
  seed.level = lvl;
  seed.detail = '【构造帧】' + lvl + ' 级示例：' + seed.detail;
  seed.name += '（构造）';
}

function scoreOf(list) {
  let s = 100;
  for (const c of list) {
    if (c.level === 'red') s -= 25;
    else if (c.level === 'orange') s -= 8;
    else if (c.level === 'yellow') s -= 2;
  }
  return Math.max(0, s);
}
const levelOf = (list) => (list.some((c) => c.level === 'red') ? 'red'
  : list.some((c) => c.level === 'orange') ? 'orange'
  : list.some((c) => c.level === 'yellow') ? 'yellow' : 'green');

function prune() {
  const files = fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)) : [];
  const old = files.map((f) => f.slice(0, 10)).sort().slice(0, Math.max(0, files.length - KEEP_DAYS));
  for (const d of old) {
    for (const ext of ['.json', '.md']) { const p = path.join(OUT_DIR, d + ext); if (fs.existsSync(p)) fs.unlinkSync(p); }
    /* 缺席留痕（DATE.absent-HHMM.json）跟主档同寿命 —— 否则失败越多的日子，目录里垃圾越多，
       而它匹配不上 /^\d{4}-\d{2}-\d{2}\.json$/，不在这里清就永远清不掉 */
    for (const f of fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR) : []) {
      if (f.startsWith(d + '.absent-')) fs.unlinkSync(path.join(OUT_DIR, f));
    }
    const sd = path.join(SHOT_DIR, d);
    if (fs.existsSync(sd)) fs.rmSync(sd, { recursive: true, force: true });
  }
  return old;
}

function writeReport() {
  const counts = { green: 0, yellow: 0, orange: 0, red: 0 };
  checks.forEach((c) => { counts[c.level] = (counts[c.level] || 0) + 1; });
  const level = levelOf(checks);
  const score = scoreOf(checks);
  const enginePrev = enginePrevDayLine();
  /* 【2026-10-26 补】同一天跑挂过就要留痕，但**不许用缺席覆盖成功**：
     早先的实现是失败那次直接把前端常量写成 absent/0 分 —— 页面从「100 分全绿」
     变成「缺席 0 分」，而报告目录里明明躺着那份成功报告（实测 07:52 跑成、07:53 跑挂）。
     ⇒ 成功那份照常展示，另挂一条 absentNote 说明「今天 HH:MM 还挂过一次」。 */
  const absentNote = (() => {
    try {
      const xs = fs.readdirSync(OUT_DIR).filter((f) => f.startsWith(DATE + '.absent-')).sort();
      if (!xs.length) return undefined;
      const last = xs[xs.length - 1];
      const t = last.slice((DATE + '.absent-').length).replace('.json', '');
      return '今日 ' + (t.length === 4 ? t.slice(0, 2) + ':' + t.slice(2) : t) +
        ' 有一次体检失败（留痕 ' + last + '）；本页读数来自同日成功那次，未被覆盖。';
    } catch { return undefined; }
  })();
  const report = { date: DATE, time: TIME_SHOWN, score, level, counts, checks, fixes, shots, page: PAGE, enginePrev };
  if (absentNote) report.absentNote = absentNote;
  if (SELFTEST) return { report, hist: [] };
  /* 重渲染模式只重写前端常量：不许把「构造帧」写回当日真实报告 */
  if (RERENDER) {
    const { page: _p, ...bare } = report;
    writeTs(bare, readHist());
    return { report, hist: [] };
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, DATE + '.json'), JSON.stringify(report, null, 1) + '\n', 'utf8');

  /* 人读版 */
  const L = [];
  /* 补丁④：报告**首行**就是「昨日引擎运行记录」—— 打开报告第一眼先看引擎昨天有没有干活 */
  L.push('> ' + enginePrev);
  L.push('');
  L.push('# 每日体检 · ' + DATE + ' ' + HHMM);
  L.push('');
  L.push('总分 **' + score + '** · 结论 ' + { green: '🟢 全绿', yellow: '🟡 小病', orange: '🟠 中病', red: '🔴 大病' }[level] +
    ' · 绿 ' + counts.green + ' / 黄 ' + (counts.yellow || 0) + ' / 橙 ' + (counts.orange || 0) + ' / 红 ' + (counts.red || 0));
  L.push('');
  L.push('| 级别 | 层 | 项 | 读数 |');
  L.push('|---|---|---|---|');
  for (const c of checks) {
    L.push('| ' + { green: '🟢', yellow: '🟡', orange: '🟠', red: '🔴' }[c.level] + ' | L' + c.layer + ' | ' + c.name + ' | ' + c.detail.replace(/\|/g, '\\|') + ' |');
  }
  if (fixes.length) {
    L.push('');
    L.push('## 自动修复记录');
    fixes.forEach((f) => L.push('- ' + f.at + ' ' + f.what + ' —— ' + f.result));
  }
  if (shots.length) {
    L.push('');
    L.push('## 截图');
    shots.forEach((s) => L.push('- [' + s.label + '](' + s.file + ')'));
  }
  fs.writeFileSync(path.join(OUT_DIR, DATE + '.md'), L.join('\n') + '\n', 'utf8');

  /* 前端数据：最新一天完整 + 历史 30 天摘要（体积可控） */
  const hist = readHist();
  const { page: _page, ...bare } = report; /* page 读数只留在 JSON，不进前端常量 */
  writeTs(bare, hist);
  return { report, hist };
}

/** 读 reports 目录里 30 天报告，压成历史行（只留非绿项的名字，控制体积） */
function readHist() {
  const hist = [];
  for (const f of fs.readdirSync(OUT_DIR).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort().reverse()) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8'));
      const bad = (r.checks || []).filter((c) => c.level !== 'green').slice(0, 6)
        .map((c) => ({ id: c.id, level: c.level, name: c.name, detail: c.detail }));
      hist.push({ date: r.date, time: r.time, score: r.score, level: r.level, counts: r.counts, bad, fixes: (r.fixes || []).length });
    } catch { /* 坏文件跳过 */ }
  }
  return hist;
}

/** 写前端常量（正常路径与 --rerender 共用，避免两套模板分叉） */
function writeTs(full, hist) {
  const L = [];
  L.push('/* 【生成文件 · 勿手改】scripts/health-daily.mjs 生成（卡102 每日体检）');
  L.push(' * 数据源 = reports/health-daily/*.json（留 30 天）；页面只读展示，不进任何业务管线（E13）。');
  L.push(' * 最新：' + full.date + ' ' + full.time + ' · 总分 ' + full.score + ' · ' + full.level);
  L.push(' */');
  L.push('export interface HealthDayCheck { id: string; layer: number; name: string; level: string; detail: string; }');
  L.push('export interface HealthDayFix { at: string; what: string; result: string; file?: string; }');
  L.push('export interface HealthDayShot { key: string; label: string; file: string; bytes: number; thumb: string; thumbBytes: number; }');
  L.push('export interface HealthDay {');
  L.push('  date: string; time: string; score: number; level: string;');
  L.push('  counts: { green: number; yellow: number; orange: number; red: number };');
  L.push('  checks: HealthDayCheck[]; fixes: HealthDayFix[]; shots: HealthDayShot[];');
  /* 「今天有一次失败」的留痕 —— 有值就说明同日还跑挂过一次（缺席不会被藏起来，也不覆盖好结果） */
  L.push('  absentNote?: string;');
  L.push('}');
  L.push('export interface HealthHistoryRow { date: string; time: string; score: number; level: string; counts: any; bad: { id: string; level: string; name: string; detail: string }[]; fixes: number; }');
  L.push('export const HEALTH_LATEST: HealthDay = ' + JSON.stringify(full, null, 1) + ' as HealthDay;');
  L.push('export const HEALTH_HISTORY: HealthHistoryRow[] = ' + JSON.stringify(hist, null, 1) + ';');
  fs.writeFileSync(TS_OUT, L.join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8');
}

/* ══════════ main ══════════ */
(async () => {
  const t0 = Date.now();
  try {
    if (!QUIET) console.log('── 每日体检 · ' + DATE + ' ' + HHMM + ' ──');
    /* --rerender：不跑浏览器，拿当日已有报告重写 src/data/healthDaily.ts
       （出构造帧 / 改了报告模板后重嵌时用，避免为了一个展示问题再跑一遍全量） */
    if (has('--rerender')) {
      const rp = path.join(OUT_DIR, DATE + '.json');
      const rep = JSON.parse(fs.readFileSync(rp, 'utf8'));
      checks.length = 0; (rep.checks || []).forEach((c) => checks.push(c));
      fixes.length = 0; (rep.fixes || []).forEach((c) => fixes.push(c));
      shots.length = 0; (rep.shots || []).forEach((c) => shots.push(c));
      Object.assign(PAGE, rep.page || {});
      /* 重渲染沿用原报告的读数时刻（不许拿当前时钟冒充） */
      if (rep.time) TIME_SHOWN = String(rep.time);
      applyInject();
      const { report } = writeReport();
      console.log('  已重渲染 src/data/healthDaily.ts · ' + report.level + ' · 总分 ' + report.score);
      process.exit(0);
    }
    await fileChecks();
    await browserChecks();
    engineSyncCheck();
    engineAliveCheck();
    await boardAliveCheck();
    /* 【2026-10-26 #46】数据层与后端各一条最小检查集 —— 体检不再只盯"面子" */
    dataLayerCheck();
    jobLayerCheck();
    /* 【2026-10-26 C-1】池口径：四个池各自多少只、谁是权威、展示池是不是被当成了分母 */
    poolLayerCheck();
    /* 【2026-10-26 C-3】双引擎：引擎那批权威名单到底有没有产出、和行情日对不对得上 */
    authorityPickCheck();

    /* 自动修复：只对 fixable 的 🟡 动手 */
    if (!NO_FIX) {
      for (const c of checks.filter((x) => x.fixable && x.level === 'yellow')) {
        if (c.fixer === 'text-closed-misuse') {
          const r = await fixTextClosedMisuse();
          if (r.applied) {
            fixes.push({ at: HHMM, what: r.what, result: '源码已改回，等重建生效（重建由 build-ready 完成）', file: r.file });
            c.autoFixed = true;
            c.detail += ' · 已自动修（文案口径，展示层）';
            c.level = 'green';
            c.name += '（已自动修）';
          } else {
            fixes.push({ at: HHMM, what: '文案口径未修', result: r.why });
          }
        }
      }
    }

    applyInject();

    const { report, hist } = writeReport();
    const pruned = prune();
    if (!QUIET) {
      console.log('');
      console.log('  总分 ' + report.score + ' · ' + report.level + ' · 绿' + report.counts.green +
        ' 黄' + (report.counts.yellow || 0) + ' 橙' + (report.counts.orange || 0) + ' 红' + (report.counts.red || 0) +
        (pruned.length ? ' · 清掉 ' + pruned.length + ' 天旧报告' : ''));
      console.log('  报告 reports/health-daily/' + DATE + '.json（历史 ' + hist.length + ' 天）· 耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
    }
    /* 退出码恒 0：🟠/🟠 以上「报给人工」是常态而不是失败，定时任务不该把它当崩了；
       只有体检自身跑挂（走 catch）才用非 0（4）—— 那才是「体检缺席」。 */
    process.exit(0);
  } catch (e) {
    /* 体检自己挂了：显性缺席，不假装全绿。
     *
     * ⚠️⚠️ 【2026-10-26 修 · 原实现是「报错报成数据丢失」】
     *   原代码在这里 **直写 DATE.json** 并把 HEALTH_HISTORY 硬写成 `[]`：
     *     ① 当天若已经跑成功过一次，这次失败会把那份**真报告覆盖掉**；
     *     ② 趋势图的历史一起清空 —— 用户看到的是「从来没体检过」，不是「今天有一次失败」。
     *   实测代价：07:00 那次因 `panel is not defined` 挂掉，把 06:55 那份 56 分的报告直接抹了，
     *   只剩同名 .md 留档（.md 是另一条写入路径，才侥幸没被覆盖）。
     *
     *   现在的规则 —— 缺席要**显性**，但不能以销毁成功结果为代价：
     *     ① 缺席记录另存 DATE.absent-HHMM.json（留痕，不占当天主档）；
     *     ② 只有当天**还没有**主档时，才把它写成 DATE.json（那才是「今天压根没跑成」）；
     *     ③ 前端常量照旧重写（页面必须看见「缺席」），但**走同一个 writeTs()**，
     *        历史从 readHist() 重算 —— 不清空、不另写一套模板（接口漂移正是两套模板来的：
     *        原来这里手写的 HealthDayFix 少了 `file?: string`）。
     */
    const absent = {
      date: DATE, time: HHMM, score: 0, level: 'absent',
      counts: { green: 0, yellow: 0, orange: 0, red: 0 },
      checks: [{ id: 'X', layer: 0, name: '体检缺席', level: 'orange', detail: '体检脚本自身出错：' + (e && e.message ? e.message : String(e)) }],
      fixes: [], shots: [], page: PAGE
    };
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const main = path.join(OUT_DIR, DATE + '.json');
      /* 当天是否已有「跑成功」的主档 —— 有就绝不覆盖 */
      let prevGood = null;
      try {
        const prev = JSON.parse(fs.readFileSync(main, 'utf8'));
        if (prev && prev.level && prev.level !== 'absent') prevGood = prev;
      } catch { /* 没有主档 / 读不动都算「没有好记录」 */ }

      fs.writeFileSync(
        path.join(OUT_DIR, DATE + '.absent-' + String(HHMM).replace(/:/g, '') + '.json'),
        JSON.stringify(absent, null, 1) + '\n', 'utf8'
      );
      if (!prevGood) fs.writeFileSync(main, JSON.stringify(absent, null, 1) + '\n', 'utf8');

      if (prevGood) {
        /* 页面显示的是「缺席」，但要说清今天其实有过一次成功 —— 否则用户会以为整天白跑 */
        absent.checks[0].detail += ' · 今日 ' + prevGood.time + ' 有一次成功体检（' + prevGood.score + ' 分），已保留未覆盖';
      }
      if (!SELFTEST) {
        let hist = [];
        try { hist = readHist(); } catch { /* 目录都读不了就只写最新 */ }
        /* 有成功主档 ⇒ 前端常量继续展示那份（+ 失败留痕），
           没有才展示缺席。理由同上：缺席要显性，但不能以抹掉当天成功结果为代价。 */
        if (prevGood) writeTs({ ...prevGood, absentNote: absent.checks[0].detail }, hist);
        else writeTs(absent, hist);
      }
    } catch { /* 连报告都写不了，只能打日志 */ }
    console.error('  体检缺席：' + (e && e.stack ? e.stack : e));
    process.exit(4);
  }
})();
