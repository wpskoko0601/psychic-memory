/**
 * scripts/engine/tick.mjs —— 保活巡检（卡103 补丁⑤「可见可杀」的另一半：死了能自己起来）
 *
 * 【逻辑】心跳超过 10 分钟没更新 ⇒ 认为引擎已死 ⇒ 拉起一个（detached，脱离本进程）。
 *   · scheduler 自己有单实例锁：即使两个 tick 同时拉起，也只会有一个真正跑起来；
 *   · 本脚本**不**用 cmd/bat —— 本仓路径含中文，bat 里写 %~dp0 容易编码走样（用户踩过）；
 *     `schtasks` 直接用 node 调本文件即可。
 *
 * 注册（管理员一条命令，见 scripts/engine/install-task.ps1）：
 *   schtasks /Create /TN "StockScopeEngine" /SC MINUTE /MO 5 /TR "\"<node.exe>\" \"D:\智选股\scripts\engine\tick.mjs\"" /F
 *
 * 跑法：node scripts/engine/tick.mjs [--force-start]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DATA = path.join(ROOT, 'engine-data');
const HB = path.join(DATA, 'heartbeat.json');
const LOCK = path.join(DATA, 'engine.lock');
const FORCE = process.argv.includes('--force-start');
const STALE_MS = 10 * 60 * 1000;

function log(line) {
  try {
    fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });
    fs.appendFileSync(path.join(DATA, 'logs', 'tick.log'), '[' + new Date().toISOString() + '] ' + line + '\n', 'utf8');
  } catch { /* */ }
}

/** pid 是否还活着（signal 0 = 只探测不发送）。EPERM 说明进程在、只是不归我管 ⇒ 也算活着 */
function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

let alive = false;
let ageMin = null;
let hbPid = null;
try {
  const hb = JSON.parse(fs.readFileSync(HB, 'utf8'));
  ageMin = Math.round((Date.now() - Date.parse(hb.at)) / 60000);
  alive = Date.now() - Date.parse(hb.at) < STALE_MS;
  hbPid = Number(hb.pid) || null;
} catch { /* 没心跳文件 = 从没跑过 */ }

if (alive && !FORCE) {
  /* 【2026-10-26 修】心跳新鲜 ≠ 进程还活着。
     实测：硬杀 scheduler（pid 11144）后 30 秒内跑 tick，心跳才半分钟前更新，
     于是「心跳 < 10 分钟 ⇒ 认为在跑」直接退出，要白等 10 分钟才恢复 ——
     与上面那段陈旧锁的判断是同一个错：**只看时间戳，不看进程**。
     保活机制存在的意义就是「死了立刻起来」，所以这里必须做 pid 存活探测。 */
  if (hbPid && !pidAlive(hbPid)) {
    log('heartbeat fresh (age=' + ageMin + 'min) but pid ' + hbPid + ' 已不在 -> spawn scheduler');
  } else {
    console.log('✓ 引擎在跑（心跳 ' + ageMin + ' 分钟前 · pid ' + (hbPid ?? '?') + '），不动');
    process.exit(0);
  }
}

/* 锁在但心跳旧：两种情况必须分开 ——
 *   ① 进程还活着（长任务在跑）⇒ 别插一脚，等它；
 *   ② 进程已经没了（崩溃/被杀）⇒ 陈旧锁，立刻拉起。
 * 2026-10-25 实测踩到：engine 被硬杀后锁留着，只看心跳年龄会白等 30 分钟才恢复，
 * 而「心跳断跳」恰恰是这套保活机制要消灭的东西 ⇒ 加一步 pid 存活探测。 */
if (fs.existsSync(LOCK) && ageMin !== null && ageMin < 30 && !FORCE) {
  let lockPid = null;
  try { lockPid = Number(String(fs.readFileSync(LOCK, 'utf8')).trim()) || null; } catch { /* 读不到当无锁 */ }
  let pidAlive = false;
  if (lockPid) {
    try { process.kill(lockPid, 0); pidAlive = true; } catch (e) { pidAlive = e && e.code === 'EPERM'; }
  }
  if (pidAlive) {
    console.log('… 锁在、pid ' + lockPid + ' 仍存活、心跳 ' + ageMin + ' 分钟（<30），疑似长任务，本轮不拉起');
    process.exit(0);
  }
  log('stale lock: pid ' + (lockPid ?? '?') + ' 已不在（心跳 ' + ageMin + 'min）-> 视为崩溃遗留，立即拉起');
}

log('heartbeat stale (age=' + ageMin + 'min) -> spawn scheduler' + (FORCE ? ' [forced]' : ''));
const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'engine', 'scheduler.mjs')], {
  cwd: ROOT,
  detached: true,
  stdio: 'ignore',
  windowsHide: true
});
child.unref();
console.log('↑ 已拉起调度器 pid ' + child.pid);
