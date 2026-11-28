/**
 * scripts/engine/jobs/health.mjs —— 盘后体检作业（每日 15:30）
 *
 * 【为什么它必须进调度（2026-10-26，#30）】
 *   体检脚本 `scripts/health-daily.mjs` 早就写好了，也一直是「15:30 由定时任务调」的说明，
 *   但**没有任何调度在调它**：引擎的 stage 过滤把 health 当 P2 直接 continue 掉，
 *   计划任务里也没有它。结果就是——体检只在人手跑 `npm run health` 的那天才存在。
 *   这跟「引擎死了两表全绿」同一类病：能力有，接线没有。
 *
 * 【判据】
 *   产物 reports/health-daily/<date>.json 必须当天生成，且 level 不得为 red。
 *   · 文件没生成  → absent（如实缺席，不补造）
 *   · level=red   → 抛错（页面红，人去处置）
 *   · green/yellow→ ok（yellow 是「有事但已知」，不算作业失败）
 */
import path from 'node:path';
import { runStep, readJsonSafe } from '../lib/spawnJob.mjs';

export async function run(ctx) {
  const r = await runStep({
    cmd: process.execPath,
    args: ['scripts/health-daily.mjs'],
    cwd: ctx.root,
    timeoutMs: 20 * 60 * 1000
  });

  const rep = readJsonSafe(path.join(ctx.root, 'reports', 'health-daily', ctx.date + '.json'));

  if (!rep) {
    /* 没有报告 = 没有体检。不写假的 0 分（那会变成「体检挂了但页面显示 0 分」的假橙）。 */
    const rec = { date: ctx.date, at: ctx.now.toISOString(), ok: false, absent: true, reason: '当日体检报告未生成', ms: r.ms, tail: r.tail };
    ctx.writeJson(ctx.date + '.json', rec);
    return { absent: true, reason: '体检报告未生成：' + (r.tail[r.tail.length - 1] || 'code ' + r.code) };
  }

  const counts = rep.counts || null;
  const rec = {
    date: ctx.date,
    at: ctx.now.toISOString(),
    ok: rep.level !== 'red' && r.ok,
    score: rep.score,
    level: rep.level,
    counts,
    time: rep.time,
    absentNote: rep.absentNote || null,
    ms: r.ms,
    tail: r.tail
  };
  ctx.writeJson(ctx.date + '.json', rec);

  if (rep.level === 'red') {
    throw new Error('体检判红：' + String(rep.score) + ' 分 · ' + redNames(rep));
  }
  if (!r.ok) {
    throw new Error('体检脚本非 0 退出（code ' + r.code + '）：' + (r.tail[r.tail.length - 1] || ''));
  }

  const g = counts ? counts.green ?? 0 : 0;
  const o = counts ? counts.orange ?? 0 : 0;
  const rd = counts ? counts.red ?? 0 : 0;
  return { digest: '体检 ' + rep.score + ' 分 · 绿 ' + g + ' / 橙 ' + o + ' / 红 ' + rd };
}

/** 把判红项的名字挑出来（只取名字，控制体积） */
function redNames(rep) {
  const list = Array.isArray(rep.checks) ? rep.checks : [];
  return list
    .filter((c) => c && (c.level === 'red' || c.status === 'red'))
    .map((c) => c.name || c.id || '?')
    .slice(0, 4)
    .join('、') || '（红项未列名）';
}
