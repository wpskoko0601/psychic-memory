/**
 * scripts/engine/jobs/forward.mjs —— 前向批次（每日 15:50）
 *
 * 【跑什么】`scripts/forward-auto.mjs`：无头浏览器打开构建产物 → 点一次荐股 →
 *   采集当日全池快照 → forward-log gen / settle / check。
 *   前向台账是「策略在真实时间里的成绩单」，与 shadow_factor 的区别是它记的是**荐股池**而非仓位。
 *
 * 【为什么要走页面】见 forward-auto.mjs 头注：候选池由三段拼接 + 十余道过滤，
 *   全在内联前端里；在 Node 端重写就是第二套实现（本项目反复吃亏的形态）。
 *
 * 【判据】退出码 0 → ok。台账行数从输出里解析；解析不出就不写数字（不编）。
 */
import path from 'node:path';
import { runStep, readJsonSafe } from '../lib/spawnJob.mjs';

export async function run(ctx) {
  const r = await runStep({
    cmd: process.execPath,
    args: ['scripts/forward-auto.mjs'],
    cwd: ctx.root,
    timeoutMs: 20 * 60 * 1000
  });

  /* forward-log 的台账（因子侧）在仓库根，行数从 meta 里读 */
  const meta = readJsonSafe(path.join(path.dirname(ctx.root), 'FACTOR-TRIAL-LEDGER.meta.json'));
  const rows = meta && Number.isFinite(meta.rows) ? meta.rows : null;

  const rec = { date: ctx.date, at: ctx.now.toISOString(), ok: r.ok, code: r.code, timedOut: r.timedOut, rows, ms: r.ms, tail: r.tail };
  ctx.writeJson(ctx.date + '.json', rec);

  if (r.timedOut) throw new Error('前向采集超时');
  if (!r.ok) throw new Error('前向采集失败（code ' + r.code + '）：' + (r.tail[r.tail.length - 1] || ''));

  return { digest: rows != null ? '台账 ' + rows + ' 行' : (r.tail[r.tail.length - 1] || '已采集').slice(0, 60) };
}
