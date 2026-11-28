/**
 * scripts/engine/scheduler.mjs —— 本机引擎调度器（卡103 · P0）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【它是什么】一个**常驻单进程**，按 `engine.config.json` 的时间表跑 job：
 *   到点 → 调 `scripts/engine/jobs/<id>.mjs` 的 `run(ctx)` → job 自己落盘 →
 *   调度器记台账（幂等）/ 写运行日志 / 刷心跳 / 生成 `state.json` / 同步给页面。
 *
 * 【为什么常驻而不是六个 schtasks】09:26:00 这种秒级窗口，schtasks 的分钟粒度 +
 *   冷启动 1~3s 抖不准；而"关机/休眠醒来要补跑"又必须有人一直活着检查。
 *   常驻解决准点与补跑，保活交给 `engine-tick.bat`（每 5 分钟看心跳，死了拉起）。
 *
 * 【红线】
 *   · 页面零重算：本进程算完写盘，页面只读（卡103 方案 I1）；
 *   · 判据一份：job 一律 import `engine-runtime/core.mjs`（= src/engine-core 打包），
 *     不许在 job 里写第二套阈值（I2）；
 *   · **失败不装没事**：跑挂记 error、超宽限记 missed、当日该跑没跑就是 absent ——
 *     页面据此报红，绝不拿旧值冒充今天；
 *   · 不自动改数据：失败只重试一次（config.retry），不换源拼接、不补假数。
 *
 * 【可见可杀（补丁⑤）】
 *   `node scripts/engine/status.mjs` 看进程/心跳/内存/各 job 状态；
 *   `node scripts/engine/stop.mjs` 优雅停（写 stop_request），`--force` 才 kill。
 *
 * 跑法：
 *   node scripts/engine/scheduler.mjs                    前台常驻（Ctrl+C 退）
 *   node scripts/engine/scheduler.mjs --data-dir=... --clock=2026-10-20T08:00 --speed=2000 --until=18:30
 *        ↑ 构造测试用：虚拟时钟 + 独立数据目录（不碰真实 engine-data）
 * ═══════════════════════════════════════════════════════════════════════
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  beijingYmd,
  beijingHhmm,
  beijingAt,
  parseBeijingClock
} from './lib/beijingTime.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PROJ_ROOT = path.resolve(ROOT, '..');

/* ── 参数 ── */
const argv = process.argv.slice(2);
/* 同时支持 `--k=v` 与 `--k v` 两种写法（早先只认等号，`--config x` 会被当成布尔 true → 读 "D:////智选股////true"） */
const arg = (k, d = null) => {
  const i = argv.findIndex((a) => a === '--' + k || a.startsWith('--' + k + '='));
  if (i < 0) return d;
  const a = argv[i];
  if (a !== '--' + k) return a.slice(a.indexOf('=') + 1);
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
};
const CONFIG_PATH = path.resolve(ROOT, String(arg('config', 'engine.config.json')));
const DATA = path.resolve(ROOT, String(arg('data-dir', 'engine-data')));
const SIM_CLOCK = arg('clock', null);        // 虚拟起点（ISO）
const SIM_SPEED = Number(arg('speed', 0));   // 每虚拟分钟 = N 毫秒；0 = 实时
const SIM_UNTIL = arg('until', null);        // 虚拟终点 HH:MM
const QUIET = !!arg('quiet', false);
const ONCE = !!arg('once', false);           // 跑一轮到期任务即退（保活用）
/* 【卡098 活6】只跑指定 job（逗号分隔），其余一律跳过。
   为什么需要：单独验收/补跑某一个 job 时，若不加这个闸门，`--once` 会把当天所有
   到期的 live job 全跑一遍 —— 验收竞价快照顺手就把估值快照也重刷了（那属已验收项的产物）。 */
const ONLY_RAW = arg('only', null);
const ONLY = ONLY_RAW && String(ONLY_RAW) !== 'true' ? String(ONLY_RAW).split(',').map((s) => s.trim()).filter(Boolean) : null;
const SIM = !!SIM_CLOCK && SIM_SPEED > 0;

const CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const HEARTBEAT_MS = (CFG.heartbeatSec || 15) * 1000;
const TICK_MS = SIM ? Math.max(10, Math.round(SIM_SPEED / 12)) : (CFG.tickSec || 5) * 1000;

/* 目录 */
const D = {
  data: DATA,
  jobs: path.join(DATA, 'jobs'),
  runs: path.join(DATA, 'runs'),
  logs: path.join(DATA, 'logs'),
  ledger: path.join(DATA, 'jobs', '_ledger.json'),
  state: path.join(DATA, 'state.json'),
  heartbeat: path.join(DATA, 'heartbeat.json'),
  lock: path.join(DATA, 'engine.lock'),
  stop: path.join(DATA, 'stop_request'),
  /* 告警队列（2026-10-26 #35）：作业失败先落这里，由 system_guard 每 5 分钟派送给 notify.py。
     为什么不在这里直接调 notify：引擎是 Node 常驻进程，跨语言直接调会把两条链绑死；
     队列是「先落下、后派送」，引擎自己挂了文件还在，守护起来能补发。 */
  alerts: path.join(DATA, 'alerts')
};
for (const d of [D.data, D.jobs, D.runs, D.logs, D.alerts]) fs.mkdirSync(d, { recursive: true });

/* ══════════ 工具 ══════════ */

function log(line) {
  const stamp = new Date().toISOString();
  const s = '[' + stamp + '] ' + line;
  if (!QUIET) console.log(s);
  try {
    fs.appendFileSync(path.join(D.logs, 'engine-' + ymdOf(clock.now()) + '.log'), s + '\n', 'utf8');
  } catch { /* 日志失败不致命 */ }
}

/** 原子写：先写 .tmp 再 rename，避免页面读到半个 JSON */
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

const ymdOf = beijingYmd;
const hhmmOf = beijingHhmm;
const atOf = beijingAt;

/* ══════════ 时钟（实时 / 虚拟） ══════════
 * 虚拟时钟只改"看到的现在"，不改任何业务判据 —— 构造测试测的是调度逻辑，
 * 不是把业务规则也快进一遍（那会测出假绿）。 */
const clock = (() => {
  if (!SIM) return { sim: false, now: () => new Date() };
  const start = parseBeijingClock(SIM_CLOCK);
  const t0 = Date.now();
  return {
    sim: true,
    startReal: t0,
    now() {
      const elapsedMin = ((Date.now() - t0) / SIM_SPEED);
      return new Date(start.getTime() + elapsedMin * 60000);
    },
    until: SIM_UNTIL || null
  };
})();

/* ══════════ 单实例锁 ══════════ */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function acquireLock() {
  if (fs.existsSync(D.lock)) {
    const old = Number((fs.readFileSync(D.lock, 'utf8') || '0').trim());
    if (old && old !== process.pid && pidAlive(old)) {
      log('已有实例在跑（pid ' + old + '），本进程退出');
      process.exit(0);
    }
    log('发现陈旧锁（pid ' + old + ' 已不在），接管');
  }
  fs.writeFileSync(D.lock, String(process.pid), 'utf8');
}
function releaseLock() {
  try {
    if (fs.existsSync(D.lock) && fs.readFileSync(D.lock, 'utf8').trim() === String(process.pid)) fs.unlinkSync(D.lock);
  } catch { /* */ }
}

/* ══════════ 台账 / 运行日志 ══════════ */
function readLedger() {
  try {
    return JSON.parse(fs.readFileSync(D.ledger, 'utf8'));
  } catch {
    return {};
  }
}
let ledger = readLedger();
function markDone(date, id, rec) {
  ledger[date] = ledger[date] || {};
  ledger[date][id] = rec;
  writeJson(D.ledger, ledger);
}
function doneOf(date, id) {
  return (ledger[date] || {})[id] || null;
}

function appendRun(rec) {
  const file = path.join(D.runs, ymdOf(clock.now()).slice(0, 7) + '.jsonl');
  try {
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    log('⚠️ 运行日志写入失败：' + e.message);
  }
}

/**
 * 把一条告警落进队列（2026-10-26 #35 告警与主链解耦）。
 *
 * 【为什么不在引擎里直接调 notify.py】
 *   · 引擎是 Node 常驻进程；起 Python 子进程会把调度循环和另一条语言链绑死。
 *   · 队列是「先落下、后派送」：引擎自己挂了，队列文件还在，守护起来能补发。
 * 派送方是 scripts/system_guard.py::drain_alerts（每 5 分钟一轮，调 notify.py，带去重）。
 * 落盘失败绝不抛 —— 告警写不进去不是停掉调度的理由。
 */
function appendAlert(title, body, kind = 'fail') {
  try {
    const file = path.join(D.alerts, ymdOf(clock.now()) + '.jsonl');
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), title, body, kind }) + '\n', 'utf8');
  } catch (e) {
    log('⚠️ 告警落盘失败：' + e.message);
  }
}

/* ══════════ 心跳 ══════════ */
let lastBeatAt = 0;
function beat(now, force = false) {
  const nowMs = now.getTime();
  if (!force && nowMs - lastBeatAt < HEARTBEAT_MS) return;
  lastBeatAt = nowMs;
  const mem = process.memoryUsage();
  const rssMB = Math.round(mem.rss / 1048576);
  const heapMB = Math.round(mem.heapUsed / 1048576);
  const budget = CFG.memoryBudgetMB || 320;
  writeJson(D.heartbeat, {
    pid: process.pid,
    at: new Date().toISOString(),          // 真实墙钟（判活用它，虚拟时钟只影响调度）
    simAt: clock.sim ? now.toISOString() : null,
    startedAt: START_ISO,
    uptimeSec: Math.round(process.uptime()),
    rssMB,
    heapUsedMB: heapMB,
    budgetMB: budget,
    overBudget: rssMB > budget,
    core: coreMeta ? { md5: coreMeta.md5, bytes: coreMeta.bytes } : null
  });
  /* 心跳留痕：只有最后一次心跳的文件是"现在的状态"，连续性是**历史**，必须另存一份。
     构造测试要证的"心跳连续（无 >10 分钟断档）"就是查这份 log。 */
  try {
    fs.appendFileSync(path.join(D.runs, 'heartbeat-' + ymdOf(now) + '.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), simAt: clock.sim ? now.toISOString() : null, rssMB, heapMB }) + '\n', 'utf8');
  } catch { /* */ }
  if (rssMB > budget) log('⚠️ 内存超预算：rss ' + rssMB + 'MB > ' + budget + 'MB（不自杀，交人工）');
}

/* ══════════ job 执行 ══════════ */
const running = new Set();

async function runJob(job, now, opts = {}) {
  const date = ymdOf(now);
  const id = job.id;
  if (running.has(id)) return;
  running.add(id);
  const t0 = Date.now();
  /* 【2026-10-26 巡检 #32】trigger 由调用方给：schedule / catchup / sim。
     catchup = "错过窗口了但今天补上" —— 和准点跑区分开，页面和台账都能看出这是补的。 */
  const TRIGGER = opts.trigger || (SIM ? 'sim' : 'schedule');
  const ctx = {
    id,
    date,
    now,
    root: ROOT,
    dataDir: D.data,
    log: (m) => log('   [' + id + '] ' + m),
    core: await loadCore(),
    writeJson: (rel, obj) => writeJson(path.join(D.jobs, id, rel), obj),
    jobDir: path.join(D.jobs, id)
  };
  let ok = false;
  let err = '';
  let digest = '';
  const attempts = 1 + (job.retry || 0);
  for (let i = 1; i <= attempts && !ok; i++) {
    try {
      const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'engine', 'jobs', id + '.mjs')).href + '?v=' + Date.now());
      const out = await mod.run(ctx);
      /* 【卡098 活6】job 可以「如实缺席」而不是崩：返回 { absent: true, reason }
         ⇒ 记一条 absent（页面显示"该跑没跑"，不是"跑挂了"），**不重试、不补造**。
         竞价快照就靠这条区分两种情形：窗口内抓失败（error，重试）vs 出窗了（absent，干脆不写）。 */
      if (out && out.absent) {
        const reason = String(out.reason || '缺席');
        markDone(date, id, { at: now.toISOString(), try: i, ms: Date.now() - t0, ok: false, absent: true, reason, err: reason });
        appendRun({ at: new Date().toISOString(), date, job: id, trigger: TRIGGER, ms: Date.now() - t0, ok: false, code: 3, err: reason, late: isLate(job, now), digest: '' });
        log('⚠️ ' + id + ' 缺席：' + reason);
        ok = true; /* 缺席是**结论**不是崩溃：不再重试 */
        digest = out.digest || '';
        break;
      }
      ok = true;
      digest = (out && out.digest) || '';
      const rec = { at: now.toISOString(), try: i, ms: Date.now() - t0, ok: true, digest };
      markDone(date, id, rec);
      appendRun({ at: new Date().toISOString(), date, job: id, trigger: TRIGGER, ms: Date.now() - t0, ok: true, code: 0, err: '', late: isLate(job, now), digest });
      log('✓ ' + id + ' 完成（' + (Date.now() - t0) + 'ms）' + (digest ? ' · ' + digest : ''));
    } catch (e) {
      err = String(e && e.message ? e.message : e);
      log('✗ ' + id + ' 第 ' + i + '/' + attempts + ' 次失败：' + err);
      if (i === attempts) {
        markDone(date, id, { at: now.toISOString(), try: i, ms: Date.now() - t0, ok: false, err });
        appendRun({ at: new Date().toISOString(), date, job: id, trigger: TRIGGER, ms: Date.now() - t0, ok: false, code: 1, err, late: isLate(job, now), digest: '' });
        appendAlert('引擎作业失败 ' + id + ' ' + date, (job.title || id) + ' 连续 ' + attempts + ' 次失败：' + err);
      }
    }
  }
  running.delete(id);
  stateDirty = true;
}

function isLate(job, now) {
  return hhmmOf(now) > job.at && now.getTime() - atOf(now, job.at).getTime() > 5 * 60000;
}

/* ══════════ core（与页面同源） ══════════ */
let coreMeta = null;
let coreMod = null;
async function loadCore() {
  if (coreMod) return coreMod;
  try {
    coreMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine-runtime', 'core.meta.json'), 'utf8'));
  } catch { /* 没打包过 */ }
  coreMod = await import(pathToFileURL(path.join(ROOT, 'engine-runtime', 'core.mjs')).href + '?v=' + Date.now());
  return coreMod;
}

/* ══════════ 状态装配 ══════════ */
let stateDirty = true;
let lastStateAt = 0;

function unmetPrereqOf(job) {
  if (SIM) return null;
  if (job.id === 'recommend' || job.id === 'paper') {
    const dbPath = process.env.CAIYUAN_DB || path.join(PROJ_ROOT, 'data', 'quant_data.db');
    if (!fs.existsSync(dbPath)) {
      return '未挂载本地 quant_data.db（仅 Node 引擎在位）';
    }
  }
  if (job.id === 'forward') {
    const localPage = path.join(ROOT, 'publish', 'index.html');
    const browsers = [
      process.env.FORWARD_BROWSER,
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
    ].filter(Boolean);
    const hasBrowser = browsers.some((p) => {
      try { return fs.existsSync(p); } catch { return false; }
    });
    if (!fs.existsSync(localPage) || !hasBrowser) {
      return '未检测到本地发布页或桌面浏览器（跳过前向采集）';
    }
  }
  return null;
}

function jobStateOf(job, now) {
  const date = ymdOf(now);
  const base = { title: job.title, due: job.at, grace: job.grace, stage: job.stage || 'live' };
  /* 【2026-10-26 #30】stage 只是分组标签，不再是「未接入所以不调度」的理由。
     旧写法 `if (job.stage !== 'live') return {state:'planned', reason:'引擎已登记，P2 接入'}` —— 
     一个作业可以同时「显示未接入」和「配了 at/grace」而不矛盾，这正是它一次没跑过却没人发现的原因。 */
  let tradingDay = null;
  try {
    tradingDay = coreMod ? coreMod.isTradingDay(now) : null;
  } catch { /* */ }
  if (job.trading === 'only' && tradingDay === false) return { ...base, state: 'n/a', reason: '非交易日' };
  const unmet = unmetPrereqOf(job);
  if (unmet) return { ...base, state: 'n/a', reason: unmet };
  const done = doneOf(date, job.id);
  if (done) {
    /* 缺席（job 自己判定"今天干不了"）：状态是 absent 而不是 error ——
       error 意味着"试了失败了"，absent 意味着"该有而没有"，页面上的红字说法不同。 */
    if (done.absent) {
      return { ...base, state: 'absent', lastOkDate: lastOkDateOf(job.id, date), reason: done.reason || done.err || '缺席' };
    }
    return {
      ...base,
      state: done.ok ? 'ok' : 'error',
      lastOkDate: done.ok ? date : lastOkDateOf(job.id, date),
      lastOkAt: done.at,
      digest: done.digest || '',
      reason: done.ok ? '' : done.err
    };
  }
  const due = atOf(now, job.at);
  const graceEnd = atOf(now, job.grace);
  if (now < due) return { ...base, state: 'waiting', lastOkDate: lastOkDateOf(job.id, date) };
  if (now <= graceEnd) return { ...base, state: 'due', lastOkDate: lastOkDateOf(job.id, date) };
  return { ...base, state: 'absent', lastOkDate: lastOkDateOf(job.id, date), reason: '超过宽限 ' + job.grace + ' 仍未运行' };
}

function lastOkDateOf(id, before) {
  const dates = Object.keys(ledger).filter((d) => d < before || d === before).sort().reverse();
  for (const d of dates) {
    const r = ledger[d][id];
    if (r && r.ok) return d;
  }
  return null;
}

function buildState(now) {
  const jobs = {};
  for (const job of CFG.jobs) jobs[job.id] = jobStateOf(job, now);
  const tradingDay = coreMod ? coreMod.isTradingDay(now) : null;
  const hb = fs.existsSync(D.heartbeat) ? JSON.parse(fs.readFileSync(D.heartbeat, 'utf8')) : null;
  return {
    v: 1,
    generatedAt: now.toISOString(),
    engine: {
      alive: true,
      pid: process.pid,
      startedAt: START_ISO,
      heartbeatAt: hb ? hb.at : null,
      rssMB: hb ? hb.rssMB : null,
      budgetMB: CFG.memoryBudgetMB || 320,
      version: CFG.version,
      sim: SIM
    },
    calendar: { date: ymdOf(now), tradingDay, phase: phaseOf(now) },
    jobs,
    sync: null
  };
}

function phaseOf(now) {
  const t = hhmmOf(now);
  if (t < '09:15') return 'pre';
  if (t < '11:30') return 'morning';
  if (t < '13:00') return 'noon';
  if (t < '15:00') return 'afternoon';
  return 'closed';
}

/* ══════════ 同步给页面 ══════════ */
function syncOut(state) {
  const targets = (CFG.syncTargets || [])
    .filter((p) => !(String(p).replace(/\\/g, '/').startsWith('deploy-src/') && !fs.existsSync(path.join(ROOT, 'deploy-src'))))
    .map((p) => path.resolve(ROOT, p));
  /* 【卡098 活6】**仿真跑绝不往发布目录写**。
     踩过的坑：`--data-dir` 只换了"引擎数据"的落点，`syncTargets` 仍是配置里那三个真目录
     ⇒ 一次 09:26 仿真就把 publish/dist/deploy-src 的 state.json 与当日快照全换成了虚拟日期
     （2026-10-21），而真引擎那天根本没跑。仿真产物只许留在 _cache 里。 */
  if (SIM) {
    return { ok: true, at: new Date().toISOString(), targets: [], failed: [], syncedAt: new Date().toISOString(), skipped: 'sim' };
  }
  const failed = [];
  const at = new Date().toISOString();
  for (const t of targets) {
    try {
      fs.mkdirSync(t, { recursive: true });
      writeJson(path.join(t, 'state.json'), state);
      const src = path.join(D.jobs);
      const dst = path.join(t, 'jobs');
      fs.mkdirSync(dst, { recursive: true });
      const synced = [];
      for (const name of fs.readdirSync(src)) {
        const from = path.join(src, name);
        const to = path.join(dst, name);
        if (!fs.statSync(from).isDirectory()) continue;
        fs.mkdirSync(to, { recursive: true });
        for (const f of fs.readdirSync(from)) {
          if (!f.endsWith('.json')) continue;
          fs.copyFileSync(path.join(from, f), path.join(to, f));
        }
        synced.push(name);
      }
      /* 【卡098 活6】同步戳单独落一份 `sync.json`（snake_case 的 `synced_at`）：
         页面/`curl` 一眼能答"这份产物是哪一刻同步过来的"，
         而不用去 `state.json` 里翻 `sync.syncedAt` 这个驼峰字段（两种读法并存最易写错）。 */
      writeJson(path.join(t, 'sync.json'), {
        synced_at: at,
        state_generated_at: state.generatedAt,
        jobs: synced.sort()
      });
    } catch (e) {
      failed.push({ target: t, err: String(e && e.message ? e.message : e) });
    }
  }
  return { ok: failed.length === 0, at, targets: targets.map((x) => path.relative(ROOT, x)), failed, syncedAt: at };
}

function publishState(now, force = false) {
  const interval = (CFG.stateEverySec || 30) * 1000;
  if (!force && !stateDirty && Date.now() - lastStateAt < interval) return;
  const state = buildState(now);
  state.sync = syncOut(state);
  /* 真源先落盘（engine-data/state.json），再同步给发布目录。
     ⚠️ 早先只在同步失败时才写真源 —— 同步成功反而留下旧 state，status 看到的永远是老读数。 */
  try {
    writeJson(D.state, state);
  } catch (e) {
    log('⚠️ state.json 写盘失败：' + e.message);
  }
  stateDirty = false;
  lastStateAt = Date.now();
}

/* ══════════ 主循环 ══════════ */
const START_ISO = new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  acquireLock();
  log('引擎启动 · pid ' + process.pid + ' · ' + CFG.jobs.length + ' 个 job' + (SIM ? ' · 【构造测试模式】虚拟时钟 ' + SIM_CLOCK + '（' + SIM_SPEED + 'ms/分钟）' : '') + (ONLY ? ' · 仅跑 ' + ONLY.join(',') : ''));
  await loadCore().catch((e) => log('⚠️ core.mjs 不可用：' + e.message + '（先跑 scripts/engine/smoke.mjs）'));
  beat(clock.now(), true);
  publishState(clock.now(), true);

  /* 心跳走**独立定时器**，不跟主循环同频：
     主循环在 await job 时会被占住（构造测试里一跑就是几秒虚拟几小时），
     若只在循环里 beat，那段时间就是"断跳"—— 而断跳恰恰是这次要证伪的东西。
     真实模式 15s 一跳；构造测试 200ms 一跳（虚拟时间下约 5 分钟一跳）。 */
  const beatMs = SIM ? 150 : HEARTBEAT_MS;
  const beatTimer = setInterval(() => {
    try {
      const n = clock.now();
      beat(n, true);
      if (!SIM) publishState(n);
    } catch { /* 心跳失败不该拖垮调度 */ }
  }, beatMs);

  let stopping = false;
  const stop = (sig) => {
    if (stopping) return;
    stopping = true;
    log('收到 ' + sig + '，停止中…');
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  while (!stopping) {
    const now = clock.now();
    /* 停止请求（stop.mjs 写文件，比 kill 温和） */
    if (fs.existsSync(D.stop)) {
      try { fs.unlinkSync(D.stop); } catch { /* */ }
      log('收到 stop_request，优雅退出');
      break;
    }
    for (const job of CFG.jobs) {
      /* 【2026-10-26 #30】stage 不再参与过滤。
         原先这里写 `if (job.stage && job.stage !== 'live') continue;`，把「阶段/优先级」当成
         「启停开关」用：配置里 health/probes 标 P2、recommend/paper/forward/hotmoney 标 P3，
         于是这 6 个作业**一次都没跑过**，而配置里明明写着 at 几点、grace 多长、digest 取什么。
         停用只认显式 `disabled: true` —— 想关一个作业必须写下手，不能靠改个标签名悄悄关掉。 */
      if (job.disabled === true) continue;
      if (ONLY && !ONLY.includes(job.id)) continue;
      const st = jobStateOf(job, now);
      if (st.state === 'due') await runJob(job, now);
      else if (st.state === 'absent') {
        /* 超宽限：记一次 missed（同一日期只记一次），页面靠 state 报红 */
        if (!doneOf(ymdOf(now), job.id + '@missed')) {
          markDone(ymdOf(now), job.id + '@missed', { at: now.toISOString(), ok: false, err: 'missed' });
          appendRun({ at: new Date().toISOString(), date: ymdOf(now), job: job.id, trigger: 'missed', ms: 0, ok: false, code: 2, err: '超过宽限未运行', late: true, digest: '' });
          log('⚠️ ' + job.id + ' 已过宽限 ' + job.grace + '，记 missed');
          stateDirty = true;
        }
        /* 【2026-10-26 巡检 #32】错过窗口还能不能补？
           10-25 实测：valuation 15:45 跑完，fundamentals 15:52 该跑没跑，直到 23:49 才记 missed
           —— 那一整段引擎是活的，只是这个 job 的「due 窗口」早过了，状态从 due 直接滑到 absent。
           病根不是重试次数不够（retry 已经有了），是**过了宽限就彻底不试**。
           治法是：产物当天仍然有意义（财务/估值/资金流）→ 允许补跑，台账 trigger 记 'catchup'，
           前端和台账都看得出"这是补的"；竞价快照这类"时点事实"不配 catchUp ——
           09:30 之后补出来的集合竞价是假数，宁缺勿造。
           注意必须 `!doneOf(date, job.id)`：job 自己判定的 absent（如出窗缺数据）会一直是 absent，
           不加这条会每个 tick 都重跑一遍，永远 absent 永远重跑。 */
        if (job.catchUp === true && !doneOf(ymdOf(now), job.id)) {
          const until = job.catchUpUntil || '23:30';
          if (hhmmOf(now) <= until) {
            log('↻ ' + job.id + ' 错过 ' + job.at + '，补跑（截止 ' + until + '）');
            await runJob(job, now, { trigger: 'catchup' });
          } else {
            log('· ' + job.id + ' 已过补跑截止 ' + until + '，今天不再补');
          }
        }
      }
    }
    publishState(now);

    if (SIM && clock.until && hhmmOf(now) >= clock.until) {
      log('构造测试到达终点 ' + clock.until + '，退出');
      break;
    }
    if (ONCE) {
      log('--once：本轮结束退出');
      break;
    }
    await sleep(TICK_MS);
  }

  clearInterval(beatTimer);

  /* 收尾：最后写一次状态并标记 dead */
  try {
    const st = buildState(clock.now());
    st.engine.alive = false;
    st.sync = syncOut(st);
    writeJson(D.state, st);
  } catch { /* */ }
  releaseLock();
  log('引擎退出 · pid ' + process.pid);
  process.exit(0);
}

process.on('uncaughtException', (e) => {
  log('✗ 未捕获异常：' + (e && e.stack ? e.stack : e));
  appendRun({ at: new Date().toISOString(), date: ymdOf(clock.now()), job: '(process)', trigger: 'exception', ms: 0, ok: false, code: 9, err: String(e && e.message ? e.message : e), late: false, digest: '' });
});
process.on('unhandledRejection', (e) => {
  log('✗ 未处理拒绝：' + (e && e.stack ? e.stack : e));
});

main().catch((e) => {
  log('✗ 调度器崩溃：' + (e && e.stack ? e.stack : e));
  releaseLock();
  process.exit(1);
});
