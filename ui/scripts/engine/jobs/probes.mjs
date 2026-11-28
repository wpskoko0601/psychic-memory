/**
 * scripts/engine/jobs/probes.mjs —— 数据源/工程探针作业（每日 15:32）
 *
 * 【它跑什么】
 *   `scripts/check-all.mjs` 是本仓唯一的巡检入口（卡128 整改：巡检收敛为一），
 *   顺序跑 selfcheck / audit / artifact / screen / portfolio / risk / health-selftest 等项。
 *   这个作业只做两件事：按时调它、把结论落成引擎产物。
 *
 * 【为什么不在这里重写判据】
 *   巡检套巡检会出现两层皮（check-all 头注写得很清楚）。这里只读它的输出与退出码。
 *
 * 【判据】
 *   退出码 0 = 全过（SKIP 不算失败）；1 = 有 FAIL。
 *   FAIL 项名字从输出行里抠出来，进 digest 与产物，页面能直接看到红的是哪一项。
 */
import { runStep } from '../lib/spawnJob.mjs';

export async function run(ctx) {
  const r = await runStep({
    cmd: process.execPath,
    args: ['scripts/check-all.mjs'],
    cwd: ctx.root,
    timeoutMs: 25 * 60 * 1000
  });

  const fails = parseFails(r.stdout + '\n' + r.stderr);
  const rec = {
    date: ctx.date,
    at: ctx.now.toISOString(),
    ok: r.ok,
    code: r.code,
    timedOut: r.timedOut,
    fails,
    ms: r.ms,
    tail: r.tail
  };
  ctx.writeJson(ctx.date + '.json', rec);

  if (r.timedOut) throw new Error('巡检超时（' + Math.round(r.ms / 1000) + 's）');
  if (!r.ok) {
    throw new Error('巡检有 FAIL：' + (fails.length ? fails.slice(0, 3).join('、') : r.tail[r.tail.length - 1] || 'code ' + r.code));
  }
  return { digest: fails.length ? 'FAIL ' + fails.length + ' 项：' + fails.slice(0, 3).join('、') : '巡检全过' };
}

/** 从 check-all 的输出里抠 FAIL 项名。格式形如 `✗ screen-1440 ... FAIL`，兼容几种写法。 */
function parseFails(out) {
  const names = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    if (!/FAIL|\b✗\b|失败/i.test(line)) continue;
    if (/^\s*(0|全过|总计)/.test(line)) continue;
    /* 取行内第一段像 id 的词（字母/中文开头，不含空格的一段） */
    const m = /^\s*(?:✗|✘|×)?\s*([A-Za-z][\w.-]{1,30}|[\u4e00-\u9fa5][\u4e00-\u9fa5\w.-]{0,20})/.exec(line.replace(/^.*?\[(.*?)\].*$/, '$1'));
    const name = m ? m[1] : line.trim().slice(0, 24);
    if (name && !names.includes(name)) names.push(name);
    if (names.length >= 8) break;
  }
  return names;
}
