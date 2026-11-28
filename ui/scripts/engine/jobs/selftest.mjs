/**
 * scripts/engine/jobs/selftest.mjs —— 引擎自检 job（每日 08:50，卡103）
 *
 * 【为什么把冒烟做成每天跑的 job，而不是"开工前跑一次"】
 *   补丁① 要求 P0 第一动作是冒烟。但"开工前跑过"只证明当天早上的源码是干净的；
 *   任何人后来在模块顶层加一句 localStorage，引擎照样会在 09:26 带着脏依赖去抓竞价。
 *   放进日程 = 每天早上先把 core.mjs 重打一遍再验，引擎自己盯着自己的地基。
 *
 * 【产物】engine-data/jobs/selftest/<date>.json（摘要 + 逐项结论），失败即抛错 ⇒ 页面红。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run_ = promisify(execFile);

export async function run(ctx) {
  const smoke = path.join(ctx.root, 'scripts', 'engine', 'smoke.mjs');
  let out = '';
  let code = 0;
  try {
    /* 每天重打一次 core.mjs：测的是**今天**的源码，不是昨天的产物。
       ⚠️ 必须异步执行：execFileSync 会把事件循环整个卡住，心跳跟着断 ——
       那正好会制造一次假的"引擎断跳"，构造测试会把它当成真故障。 */
    const r = await run_(process.execPath, [smoke], { cwd: ctx.root, encoding: 'utf8', timeout: 180000 });
    out = r.stdout || '';
  } catch (e) {
    code = e.code || 1;
    out = String((e.stdout || '') + (e.stderr || ''));
  }

  const latest = path.join(ctx.root, 'engine-data', 'smoke', 'latest.json');
  const report = fs.existsSync(latest) ? JSON.parse(fs.readFileSync(latest, 'utf8')) : null;
  const rec = {
    date: ctx.date,
    at: ctx.now.toISOString(),
    ok: !!(report && report.ok) && code === 0,
    code,
    counts: report ? report.counts : null,
    core: report ? report.core : null,
    tail: out.trim().split('\n').slice(-4)
  };
  ctx.writeJson(ctx.date + '.json', rec);

  if (!rec.ok) {
    throw new Error('冒烟不过：' + (rec.tail[rec.tail.length - 1] || 'code ' + code));
  }
  const c = rec.counts || { ok: 0, 'import-only': 0, fail: 0 };
  return { digest: 'core ' + (rec.core ? rec.core.md5.slice(0, 6) : '?') + ' · ok ' + c.ok + ' / import-only ' + c['import-only'] + ' / fail ' + c.fail };
}
