/**
 * scripts/engine/jobs/paper.mjs —— 影子仓推进（每日 15:40）
 *
 * 【跑什么】`scripts/shadow_factor.py run`：把当日信号按影子仓规则推进一格（开仓/持有/平仓），
 *   结果落 data/shadow/。影子仓是「策略在真实时间里的按日推进」，不撮合真钱，但也不许跳日。
 *
 * 【为什么必须进调度（#30）】
 *   影子仓的价值全在「每天推进一次、没有断点」。它一旦靠人记得跑，就会在忙的时候缺几天，
 *   而缺的那几天**不会再补**（补出来的是事后拟合，不是影子）。⇒ 必须由调度保证日更。
 *
 * 【判据】命令退出码 0 → ok。推进结果里的持仓/净值摘要进 digest；解析不出就写「已推进」。
 */
import { runStep, pythonOf, projRootOf } from '../lib/spawnJob.mjs';

export async function run(ctx) {
  const proj = projRootOf(ctx);
  const r = await runStep({
    cmd: pythonOf(ctx),
    args: ['scripts/shadow_factor.py', 'run'],
    cwd: proj,
    timeoutMs: 15 * 60 * 1000
  });

  const rec = { date: ctx.date, at: ctx.now.toISOString(), ok: r.ok, code: r.code, timedOut: r.timedOut, ms: r.ms, tail: r.tail };
  ctx.writeJson(ctx.date + '.json', rec);

  if (r.timedOut) throw new Error('影子仓推进超时');
  if (!r.ok) throw new Error('影子仓推进失败（code ' + r.code + '）：' + (r.tail[r.tail.length - 1] || ''));

  const last = r.tail[r.tail.length - 1] || '已推进';
  return { digest: last.slice(0, 60) };
}
