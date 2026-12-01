// probe-forward.mjs —— 成绩单链路健康度（判据文件 · 聚合脚本 · 台账连续性）
//
// 【为什么存在】2026-11-04 实查发现**判定日 2027-01-14 的三个前提都缺**：
//   ① 判据文件 `SELECTION-CRITERIA.md §六` 已随机器迁移丢失（库内查无）⇒ 到点没有可查的预注册
//   ② 聚合脚本 `health-report.mjs`（成绩单第七节）同样丢失 ⇒ 到点没有可执行的判定
//   ③ 前向台账 `index.csv` 只有 2 行（10-26 collect / 11-03 rec），10-27~11-02 永久缺失
//   ⇒ 补回 ①（docs/成绩单判据.md）与 ②（scripts/forward-report.mjs），并**用本探针持续盯 ③**。
//
// 【守什么】
//   ① 判据文件在（docs/成绩单判据.md）
//   ② 聚合脚本在且能跑通（node scripts/forward-report.mjs --json 退出码 0）
//   ③ **台账连续性**：最近一份记录距今 ≤ MAX_GAP 天（默认 3，给周末+节假日留余量）
//      ⇒ 采集链一断，**第二天就报 P1**，不用等到 2027-01-14 才发现「样本不足」
//   ④ 每份记录必须带 kind（rec/collect）——B38 守的是代码侧，这里守**落盘产物侧**
//
// 【用法】node scripts/probe-forward.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const UI = path.resolve(import.meta.dirname, '..');
const ROOT = path.resolve(UI, '..');
const FWD = path.join(UI, '_cache', 'forward');
const CRITERIA = path.join(ROOT, 'docs', '成绩单判据.md');
const REPORT = path.join(UI, 'scripts', 'forward-report.mjs');
const MAX_GAP = 3;   // 最近一份记录距今最多几天（周末 + 法定节假日余量）

let pass = 0, fail = 0;
const bads = [];
function eq(name, ok, detail) {
  if (ok) { pass++; console.log('  PASS  ' + name + (detail ? ' — ' + detail : '')); }
  else { fail++; bads.push(name + (detail ? ' — ' + detail : '')); console.log('  FAIL  ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('=== 断言：成绩单链路健康度（判定日 2027-01-14 的前提）===\n');

/* ① 判据文件 */
eq('① 判据文件在（docs/成绩单判据.md）', fs.existsSync(CRITERIA),
  fs.existsSync(CRITERIA) ? '预注册判据已落盘' : '缺失 ⇒ 到判定日没有可查的口径');

/* ② 聚合脚本能跑通 */
let rep = null;
try {
  const r = spawnSync(process.execPath, [path.join(UI, 'scripts', 'forward-report.mjs'), '--json'], {
    cwd: UI, encoding: 'utf8', timeout: 120000,
  });
  if (r.status === 0) {
    rep = JSON.parse(r.stdout);
    eq('② 聚合脚本能跑通（forward-report.mjs）', true,
      '样本 ' + rep.samples + ' 笔 · 结论 ' + rep.verdict);
  } else {
    eq('② 聚合脚本能跑通（forward-report.mjs）', false,
      '退出码 ' + r.status + ' · ' + String(r.stderr || '').slice(0, 200));
  }
} catch (e) {
  eq('② 聚合脚本能跑通（forward-report.mjs）', false, String((e && e.message) || e));
}

/* ③ 台账连续性 */
let lastDate = null;
const dates = [];
if (fs.existsSync(FWD)) {
  for (const f of fs.readdirSync(FWD)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    const d = f.slice(0, 10);
    dates.push(d);
    if (!lastDate || d > lastDate) lastDate = d;
  }
}
dates.sort();
if (!lastDate) {
  eq('③ 前向台账连续性', false, '一份记录都没有 ⇒ 采集链从未落盘');
} else {
  const days = Math.floor((Date.now() - new Date(lastDate + 'T00:00:00').getTime()) / 86400000);
  eq('③ 前向台账连续性（最近记录距今 ≤ ' + MAX_GAP + ' 天）', days <= MAX_GAP,
    '最近 ' + lastDate + '（距今 ' + days + ' 天）· 记录 ' + dates.length + ' 天：' + dates.join(', '));
}

/* ④ 每份记录带 kind */
const noKind = [];
if (fs.existsSync(FWD)) {
  for (const f of fs.readdirSync(FWD)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(FWD, f), 'utf8'));
      if (d.kind !== 'rec' && d.kind !== 'collect') noKind.push(f);
    } catch { noKind.push(f + '(解析失败)'); }
  }
}
eq('④ 每份记录都带 kind（rec/collect）', noKind.length === 0,
  noKind.length ? '缺 kind：' + noKind.join(', ') : dates.length + ' 份全带 kind');

/* ⑤ 采集链脚本在（保证明天还能采） */
eq('⑤ 采集链脚本在（forward-auto.mjs）', fs.existsSync(path.join(UI, 'scripts', 'forward-auto.mjs')));

/* ⑥ 「登录前那条腿」在位（2026-11-04 加）
 *  实查：计划任务 `QuantSystemDaily` = Disabled、`HezongEngineGuard` = 表都不存在
 *  ⇒ 真正在跑的是「启动文件夹 vbs（**登录后**）→ system_guard.py」；
 *  ⇒ **唯一失效点 = 机器重启后没人登录** ⇒ 引擎不保活、17:00 主链不跑、数据不更新。
 *  ⇒ 已用 `HKCU\...\Run`（免管理员 · **登录前**就跑）补上那条腿（scripts/install-logon-guard.py）。
 *  本断言守它还在：被人删了 / 路径变了 ⇒ 立刻报（别等到下次重启才发现）。
 *
 *  ⚠️ 查法说明：**不调 PowerShell 子进程**（沙箱会拦，且在别的机器上也可能被策略挡）
 *    ⇒ 调 `scripts/install-logon-guard.py --check`（纯 winreg，无子进程）。
 */
{
  /* 【2026-11-30】运行方 = 云服务器（Linux）。本机 Windows 只做开发，不跑任何常驻进程 ⇒
     ⑥ 的判据按平台分流：Linux 查 systemd 的 quant-board 是否 enabled + active
     （看板自带引擎随行管家，看板活着引擎就活着）；Windows 维持原 HKCU Run 判据。 */
  if (process.platform !== 'win32') {
    const en = spawnSync('systemctl', ['is-enabled', 'quant-board'], { encoding: 'utf8', timeout: 20000 });
    const ac = spawnSync('systemctl', ['is-active', 'quant-board'], { encoding: 'utf8', timeout: 20000 });
    const enabled = (en.stdout || '').trim() === 'enabled';
    const active = (ac.stdout || '').trim() === 'active';
    eq('⑥ 常驻在位（systemd quant-board 开机自启 + 运行中）', enabled && active,
      enabled && active
        ? 'quant-board enabled + active（引擎随行管家随之常驻；17:05 日更由 cron run_daily.sh 负责）'
        : `quant-board is-enabled=${(en.stdout || en.stderr || '').trim() || '?'} is-active=${(ac.stdout || ac.stderr || '').trim() || '?'} ⇒ 服务器重启后引擎/看板不保活`);
  } else {
  const checker = path.join(ROOT, 'scripts', 'install-logon-guard.py');
  let out = '';
  if (!fs.existsSync(checker)) {
    eq('⑥ 登录前自启在位（HKCU Run → system_guard.py）', false,
      '缺 scripts/install-logon-guard.py ⇒ 查不了，也装不了（跑 python scripts/install-logon-guard.py 装）');
  } else {
    const py = (process.env.SS_PY || 'python');
    const r = spawnSync(py, [checker, '--check'], { encoding: 'utf8', timeout: 60000 });
    out = (r.stdout || '') + (r.stderr || '');
    const okRun = /✓ 已装/.test(out);
    eq('⑥ 登录前自启在位（HKCU Run → system_guard.py）', okRun,
      okRun ? 'HKCU Run → system_guard.py 已注册（登录前拉起）'
            : '没装 ⇒ 机器重启后若没人登录，引擎不保活、17:00 主链不跑（跑 python scripts/install-logon-guard.py 装）');
  }
  }
}

/* ⑦ 日历覆盖到判定日（2026-11-04 加）
 *  【为什么】判定日 2027-01-14 的主链靠 `orchestrator` 跑，而 orchestrator 的交易日闸门
 *   是「查不到该日 / is_open=0 ⇒ 停跑告警」（`is_trading_day` 返回 `calendar_missed`）。
 *   ⇒ **日历缺行 = 那天主链直接不跑 = 成绩单采不到 = 判定日落空**。
 *  【实况 2026-11-04】数据源（akshare/sina）只到 **2026-12-31**（8797 行），**2027 年还没公布**
 *   ⇒ 现在自动续期补不到；官方通常 2026 年 11 月底公布 ⇒ `ensure_calendar` 每天自动同步即可补上。
 *  【所以这条断言的价值】不是"现在就报红"，而是**提前两个月把风险变成可见的**：
 *   · 距判定日 > 30 天 ⇒ **P2 提示**（可见、不阻断发布）—— 现在就是这个状态
 *   · 距判定日 ≤ 30 天 ⇒ **P1 阻断**（该人工补了；`ensure_calendar` 的官方同步若还没成功就是异常）
 *  ⚠️ 不用「猜未来节假日」补库：项目的数据纪律明写「不会用工作日规则去猜未来的节假日安排
 *    （否则会把春节、国庆错判成交易日）」—— **宁可缺行停跑告警，也不猜**。
 */
{
  const JUDGE_DAY = '2027-01-14';
  let maxDay = null;
  try {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite');
    const db = new DatabaseSync(path.join(ROOT, 'data', 'quant_data.db'), { readOnly: true });
    const row = db.prepare('SELECT MAX(cal_date) AS m FROM trade_calendar').get();
    maxDay = row && row.m ? String(row.m) : null;
    db.close();
  } catch (e) {
    eq('⑦ 日历覆盖到判定日（' + JUDGE_DAY + '）', false,
      '读不到 trade_calendar：' + String((e && e.message) || e).slice(0, 120));
  }
  if (maxDay !== null) {
    const covered = maxDay >= JUDGE_DAY;
    const daysLeft = Math.floor((new Date(JUDGE_DAY + 'T00:00:00') - new Date()) / 86400000);
    if (covered) {
      eq('⑦ 日历覆盖到判定日（' + JUDGE_DAY + '）', true,
        '日历到 ' + maxDay + '（覆盖判定日，余 ' + daysLeft + ' 天）');
    } else if (daysLeft > 30) {
      /* 还早 ⇒ 只提示不阻断（官方尚未公布是常态） */
      const msgs = [];
      console.log('  – ⑦ 日历覆盖到判定日 — 未覆盖，但距判定日还有 ' + daysLeft + ' 天（>30 天 ⇒ 不阻断）');
      console.log('       日历到 ' + maxDay + '，需要到 ' + JUDGE_DAY + '；数据源未公布次年安排时属正常');
      console.log('       官方公布后 `ensure_calendar` 每天自动同步会补上；到 30 天内仍未补 ⇒ 本条升 P1');
      void msgs;
    } else {
      eq('⑦ 日历覆盖到判定日（' + JUDGE_DAY + '）', false,
        '日历只到 ' + maxDay + '，距判定日仅 ' + daysLeft + ' 天仍未覆盖 ⇒ 那天主链会因「日历缺行」停跑');
    }
  }
}

/* ⑧ 跨源对拍：台账 rec 的 picks ↔ 页面真实荐股日志（2026-11-10 甲方实抓）
 * 【为什么】`forward-log.mjs cmdGen` 的 picks 是**从当日全池按技术分 + P20~40 百分位重算**的，
 *   不是页面 `ss_recommend_logs` 里真实写下、自动加自选股的那批票。
 *   11-09 实测：台账 rec 5 只（永鼎股份等），真实荐股 3 只（中利集团等）——**票完全不同**。
 *   ⇒ 「成绩单」记的不是我们推过的票。真源取采集浏览器 profile 的 localStorage（外部真值）。
 * 【纪律】不动预注册判据、不回改历史台账 ⇒ 差异按 P2 逐日列出（可见、不阻断发布），
 *   让判定日前一直看得见；读不到真源也不许静默当通过。
 */
{
  const LDB = path.join(UI, '_cache', '_forward-auto', 'profile', 'Default', 'Local Storage', 'leveldb');
  const real = new Map();
  if (fs.existsSync(LDB)) {
    for (const f of fs.readdirSync(LDB)) {
      let b;
      try { b = fs.readFileSync(path.join(LDB, f)); } catch { continue; }
      const key = Buffer.from('ss_recommend_logs');
      let at = 0;
      while ((at = b.indexOf(key, at)) >= 0) {
        const tail = b.subarray(at + key.length, at + key.length + 20000);
        for (const [off, enc] of [[0, 'utf8'], [1, 'utf16le']]) {
          const s = tail.subarray(off).toString(enc);
          const j = s.indexOf('[{"id"');
          if (j < 0) continue;
          let depth = 0, end = -1;
          for (let k = j; k < s.length; k++) {
            if (s[k] === '[') depth++;
            else if (s[k] === ']' && --depth === 0) { end = k + 1; break; }
          }
          if (end < 0) continue;
          try {
            for (const e of JSON.parse(s.slice(j, end))) {
              const t = Number(e.time || 0);
              if (!t) continue;
              const d = new Date(t);
              const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
              real.set(day, [...new Set((e.items || []).map((i) => String(i.code)))]);
            }
          } catch { /* 半截记录不算 */ }
          break;
        }
        at += key.length;
      }
    }
  }
  const diffs = [];
  let checked = 0;
  for (const date of dates) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(FWD, date + '.json'), 'utf8')); } catch { continue; }
    if (rec.kind !== 'rec') continue;
    const truth = real.get(date);
    if (!truth) continue;
    checked++;
    const ledger = (rec.picks || []).map((p) => String(p.code)).sort();
    const actual = [...truth].sort();
    const same = ledger.length === actual.length && ledger.every((c, i) => c === actual[i]);
    if (!same) {
      diffs.push(`${date}：台账 ${ledger.length} 只[${ledger.join(',')}] ≠ 页面真实荐股 ${actual.length} 只[${actual.join(',')}]`);
    }
  }
  if (real.size === 0) {
    console.log('  – ⑧ 台账↔真实荐股跨源对拍 — 读不到采集 profile，本轮无法对拍（P2，不静默当通过）');
  } else if (diffs.length) {
    console.log('  – ⑧ 台账↔真实荐股跨源对拍 — ' + diffs.length + '/' + checked + ' 天口径不一致（P2，不阻断发布）：');
    for (const d of diffs) console.log('       ' + d);
  } else {
    console.log('  PASS  ⑧ 台账↔真实荐股跨源对拍 — ' + checked + ' 天全部一致');
    pass++;
  }
}

console.log('\n结果：' + (fail === 0 ? 'PASS' : 'FAIL（' + fail + ' 项）'));
if (fail) for (const b of bads) console.log('  · ' + b);
process.exit(fail === 0 ? 0 : 1);
