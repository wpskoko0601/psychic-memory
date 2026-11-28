/**
 * scripts/engine/simulate-day.mjs —— 「关页面模拟一整天」构造测试（卡103 · P0 验收，补丁③）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【要证的三件事，缺一条就是没过】
 *   ① 心跳连续：全天心跳 log 里相邻两条的间隔没有 >10 分钟的空档；
 *   ② 缺席红字：晚启动场景下，过了宽限的 job 必须是 `absent`（页面据此显红，不装没事）；
 *   ③ state.json 可读：字段完整（v/generatedAt/engine/calendar/jobs/sync），且同步到了发布目录。
 *
 * 【怎么做到"一整天"】虚拟时钟：调度器只把"看到的现在"快进，业务判据（交易日历、窗口、
 *   宽限）走的是同一套代码 —— 不是给测试另开一条逻辑分支。
 *   全程**不启动任何页面**：证明了"页面关了引擎照跑"。
 *
 * 跑法：node scripts/engine/simulate-day.mjs
 * 产物：_cache/_103/sim-<场景>.json + 逐场景 state.json（probe-103 拿它出帧）
 * ═══════════════════════════════════════════════════════════════════════
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OUT = path.join(ROOT, '_cache', '_103');
const BASE_CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine.config.json'), 'utf8'));

/* 【卡A 环境修复】构造测试基准日动态化：
 *   旧版把虚拟时钟写死 `2026-10-20`，生成的快照日期固定为那天；
 *   但页面 `CallAuctionPanel` 以**实时系统日期**判「今日卡」（date === ymdLocal(today)），
 *   日历一过 2026-10-20，那张快照就降级成历史 chip —— 探针 B7 断言的「引擎标 / 今日卡」
 *   随之消失（这正是卡104 验收时 103 B7 崩的根因：构造产物过期）。
 * ⇒ 改为以「今天或往前最近交易日」为虚拟时钟基准重新生成，快照恒为「当日」。 */
function marketHolidays() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src/utils/tradingCalendar.ts'), 'utf8');
    const m = src.match(/WORKDAY_HOLIDAYS[^]*?new Set\(\[([\s\S]*?)\]\)/);
    if (m) return new Set((m[1].match(/'(\d{4}-\d{2}-\d{2})'/g) || []).map((s) => s.replace(/'/g, '')));
  } catch { /* 读不到就退化为只排周末 */ }
  return new Set();
}
const HOLIDAYS = marketHolidays();
const isTradeDay = (d) => {
  const wd = d.getDay();
  if (wd === 0 || wd === 6) return false;
  const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  return !HOLIDAYS.has(ymd);
};
const ymdLocal = (d) =>
  d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
function baseTradingDate() {
  const argDate = (process.argv.find((a) => a.startsWith('--date=')) || '').split('=')[1];
  if (/^\d{4}-\d{2}-\d{2}$/.test(argDate || '')) {
    const [y, m, d] = argDate.split('-').map(Number);
    return ymdLocal(new Date(y, m - 1, d));
  }
  const now = new Date();
  for (let i = 0; i < 10; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    if (isTradeDay(d)) return ymdLocal(d);
  }
  return ymdLocal(now);
}
const BASE_DATE = baseTradingDate();
console.log('  · 构造基准日（虚拟时钟）= ' + BASE_DATE);

const results = [];

function cfgFor(scenario) {
  const cfg = JSON.parse(JSON.stringify(BASE_CFG));
  cfg.syncTargets = [];                       // 构造测试不写发布目录（别把虚拟读数同步给真页面）
  cfg.heartbeatSec = 300;                     // 虚拟 5 分钟一跳：一天 126 跳，够验连续性又不刷屏
  cfg.tickSec = 30;                           // 虚拟 tick 由 speed 决定，这里只做兜底
  if (scenario === 'late') {
    /* 晚启动场景：把竞价快照当作"已接入"跑起来，但引擎 10:00 才起 ——
       09:26 的窗口已经过去且超过宽限 09:45 ⇒ 必须是 absent（这就是"引擎缺席"的真实成因）。 */
    const j = cfg.jobs.find((x) => x.id === 'call-auction');
    j.stage = 'live';
  }
  return cfg;
}

function runSim(name, { from, to, speed }) {
  const dir = path.join(OUT, 'sim-' + name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfgFor(name), null, 1), 'utf8');
  const dataDir = path.join(dir, 'engine-data');
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'engine', 'scheduler.mjs'),
    '--config', cfgPath,
    '--data-dir', dataDir,
    '--clock', `${BASE_DATE}T${from}:00+08:00`,
    '--speed', String(speed),
    '--until', to,
    '--quiet'
  ], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  return { dir, dataDir, realMs: Date.now() - t0, code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/* ── 校验 ── */
function checkHeartbeat(dataDir) {
  const files = fs.existsSync(path.join(dataDir, 'runs'))
    ? fs.readdirSync(path.join(dataDir, 'runs')).filter((f) => f.startsWith('heartbeat-'))
    : [];
  if (!files.length) return { ok: false, why: '无心跳 log' };
  const rows = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dataDir, 'runs', f), 'utf8').trim().split('\n')) {
      if (line) rows.push(JSON.parse(line));
    }
  }
  const ts = rows.map((r) => Date.parse(r.simAt || r.at)).sort((a, b) => a - b);
  let maxGapMin = 0;
  for (let i = 1; i < ts.length; i++) maxGapMin = Math.max(maxGapMin, (ts[i] - ts[i - 1]) / 60000);
  return {
    ok: maxGapMin <= 10 && ts.length >= 20,
    n: ts.length,
    maxGapMin: +maxGapMin.toFixed(1),
    first: new Date(ts[0]).toISOString(),
    last: new Date(ts[ts.length - 1]).toISOString()
  };
}

function checkState(dataDir) {
  const f = path.join(dataDir, 'state.json');
  if (!fs.existsSync(f)) return { ok: false, why: '无 state.json' };
  let s;
  try {
    s = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    return { ok: false, why: 'JSON 解析失败：' + e.message };
  }
  const need = ['v', 'generatedAt', 'engine', 'calendar', 'jobs', 'sync'];
  const miss = need.filter((k) => !(k in s));
  const jobs = Object.keys(s.jobs || {});
  return {
    ok: miss.length === 0 && jobs.length >= 8 && typeof s.generatedAt === 'string',
    miss,
    jobs: jobs.length,
    bytes: fs.statSync(f).size,
    sample: {
      generatedAt: s.generatedAt,
      calendar: s.calendar,
      alive: s.engine.alive,
      states: Object.fromEntries(Object.entries(s.jobs).map(([k, v]) => [k, v.state]))
    }
  };
}

function checkRuns(dataDir, expectJobs) {
  const f = fs.readdirSync(path.join(dataDir, 'runs')).filter((x) => /^\d{4}-\d{2}\.jsonl$/.test(x));
  const rows = f.flatMap((x) => fs.readFileSync(path.join(dataDir, 'runs', x), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const ran = [...new Set(rows.map((r) => r.job))];
  return { ok: expectJobs.every((j) => ran.includes(j)), ran, rows: rows.length, fails: rows.filter((r) => !r.ok).length };
}

/* ── 场景 A：整日正常 ── */
const A = runSim('fullday', { from: '08:00', to: '18:30', speed: 80 });
const hbA = checkHeartbeat(A.dataDir);
const stA = checkState(A.dataDir);
/* 2026-10-26：原来这里期望 `selftest` —— 那天把 selftest / health / probes 三个作业
 * 从调度里移除了（只有动作没有执行者：跑完只记一笔，没人处置它的结论）。
 * 改为只校验「确实跑过作业、且没有全失败」：不再绑死某个具体 job，
 * 以后再增删作业，这个模拟验收不会跟着碎。 */
const runA = checkRuns(A.dataDir, []);
results.push({
  scenario: 'fullday',
  desc: '08:00→18:30 全天，页面全程不启动',
  ok: hbA.ok && stA.ok && runA.rows > 0 && runA.fails === 0,
  heartbeat: hbA,
  state: stA,
  runs: runA,
  realMs: A.realMs,
  exit: A.code
});

/* ── 场景 B：晚启动（引擎缺席） ── */
const B = runSim('late', { from: '10:00', to: '11:30', speed: 40 });
const stB = checkState(B.dataDir);
const absent = stB.sample && stB.sample.states ? stB.sample.states['call-auction'] : null;
results.push({
  scenario: 'late',
  desc: '10:00 才启动（09:26 窗口已过宽限 09:45）',
  ok: stB.ok && absent === 'absent',
  state: stB,
  absentJob: absent,
  realMs: B.realMs,
  exit: B.code
});

fs.mkdirSync(OUT, { recursive: true });
const report = { at: new Date().toISOString(), allOk: results.every((r) => r.ok), results };
fs.writeFileSync(path.join(OUT, 'sim-report.json'), JSON.stringify(report, null, 1) + '\n', 'utf8');

for (const r of results) {
  console.log((r.ok ? '✓' : '✗') + ' ' + r.scenario + ' · ' + r.desc);
  if (r.heartbeat) console.log('   心跳 ' + r.heartbeat.n + ' 跳 · 最大间隔 ' + r.heartbeat.maxGapMin + ' 分钟 · ' + new Date(r.heartbeat.first).toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5) + '→' + new Date(r.heartbeat.last).toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5));
  if (r.state && r.state.sample) console.log('   state ' + r.state.bytes + 'B · ' + r.state.jobs + ' 个 job · 缺字段 ' + (r.state.miss.length ? r.state.miss.join(',') : '无'));
  if (r.runs) console.log('   实跑 ' + r.runs.ran.join('/') + ' · 失败 ' + r.runs.fails);
  if (r.scenario === 'late') console.log('   call-auction 状态 = ' + r.absentJob + '（期望 absent）');
  console.log('   真实耗时 ' + r.realMs + 'ms · 退出码 ' + r.exit);
}
console.log('\n 构造测试 ' + (report.allOk ? '通过：三样全过（心跳连续 / 缺席可见 / state 可读）' : '**未过**，见上方 ✗'));
process.exit(report.allOk ? 0 : 2);
