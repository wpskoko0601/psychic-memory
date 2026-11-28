/**
 * scripts/engine/status.mjs —— 引擎"可见"（卡103 补丁⑤）
 *
 * 一条命令看清：进程在不在 / 心跳多久前 / 内存多少（预算多少）/ 各 job 今天什么状态 / 上次同步成没成。
 * 跑法：node scripts/engine/status.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DATA = path.join(ROOT, 'engine-data');
const read = (f) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
  } catch {
    return null;
  }
};

const hb = read('heartbeat.json');
const st = read('state.json');
const lock = fs.existsSync(path.join(DATA, 'engine.lock')) ? fs.readFileSync(path.join(DATA, 'engine.lock'), 'utf8').trim() : '';
const okChars = { ok: '✓', planned: '·', waiting: '·', due: '…', absent: '✗', error: '✗', 'n/a': '-' };

console.log('── 智选股引擎 · 状态 ──');
if (!hb) {
  console.log(' 进程   : 没跑过（无 heartbeat.json）—— 先 node scripts/engine/scheduler.mjs');
} else {
  const age = Math.round((Date.now() - Date.parse(hb.at)) / 1000);
  console.log(' 进程   : pid ' + hb.pid + ' · 启动 ' + hb.startedAt + ' · 心跳 ' + hb.at + '（' + age + 's 前）' + (age > 60 ? ' ⚠️ 可能已停' : ''));
  console.log(' 内存   : rss ' + hb.rssMB + 'MB / 预算 ' + hb.budgetMB + 'MB · heap ' + hb.heapUsedMB + 'MB' + (hb.overBudget ? ' ⚠️ 超预算' : ''));
  console.log(' 锁     : ' + (lock || '无') + (lock && String(hb.pid) !== lock ? ' ⚠️ 与心跳 pid 不一致' : ''));
}
if (st) {
  console.log(' 状态   : 生成 ' + st.generatedAt + ' · 同步 ' + (st.sync && st.sync.ok ? '✓ ' + st.sync.at : '✗ ' + JSON.stringify(st.sync && st.sync.failed)));
  console.log(' 日历   : ' + st.calendar.date + (st.calendar.tradingDay ? ' 交易日' : ' 非交易日') + ' · ' + st.calendar.phase);
  for (const [id, j] of Object.entries(st.jobs)) {
    console.log('  ' + (okChars[j.state] || '?') + ' ' + id.padEnd(12) + ' ' + String(j.state).padEnd(8) + ' 应 ' + j.due + ' · 最后成功 ' + (j.lastOkDate || '从未') + (j.digest ? ' · ' + j.digest : '') + (j.reason ? ' · ' + j.reason : ''));
  }
} else {
  console.log(' 状态   : 无 state.json');
}
