/**
 * scripts/engine/jobs/recommend.mjs —— 荐股每日批次（每日 15:35）
 *
 * 【定哪一套引擎（2026-10-26，#3 口径裁决）】
 *   前后端各有一套荐股（前端 computeTech vs 后端 signal_run）。清单裁决：**后端权威**。
 *   所以这个作业调的是 `qs.py signals`，不是打开浏览器点一次「重新荐股」。
 *   前端那一套保留为「页面即时预览」，口径以本作业落库的名单为准（#3 的收口在页面侧另行标注）。
 *
 * 【为什么放在 15:35】
 *   交易所 15:00 收盘，但**新浪日线不是 15:00 就发布**：2026-11-05 实测 15:26 拉 100 只
 *   仍 0 只当日 K 线，15:32 拉 50 只才 50/50 新鲜。所以后端就绪阈值定为 15:35
 *   （配置键 信号.收盘数据就绪时刻），本作业正好在阈值之后启动。
 *   估值快照 15:45 才跑 —— 信号只用 K 线与当日行情，不依赖估值字段
 *   （早于估值的作业不许读估值表，见 signal_cli 的字段约定）。
 *
 * 【判据】
 *   命令退出码 0 且当日名单非空 → ok。名单 0 只 = 当日无票，属正常结果，不判失败，
 *   但 digest 必须写「0 只」，让「连续 N 天 0 只」这种形态在页面上看得见（而不是一片绿）。
 */
import path from 'node:path';
import { runStep, pythonOf, projRootOf } from '../lib/spawnJob.mjs';

export async function run(ctx) {
  const proj = projRootOf(ctx);
  const r = await runStep({
    cmd: pythonOf(ctx),
    // 【2026-11-04 P0】盘后 15:35 显式 --refresh：绝不复用 06:52 盘前落下的缓存
    //（那份缓存最后一根 bar 是昨天，会算出 close 全空、tradable 全 0 的空壳名单）。
    args: ['qs.py', 'signals', '--action', 'run', '--json', '--refresh'],
    cwd: proj,
    timeoutMs: 25 * 60 * 1000
  });

  const picks = parsePicks(r.stdout);
  const rec = {
    date: ctx.date,
    at: ctx.now.toISOString(),
    ok: r.ok,
    code: r.code,
    timedOut: r.timedOut,
    picks,
    ms: r.ms,
    tail: r.tail
  };
  ctx.writeJson(ctx.date + '.json', rec);

  if (r.timedOut) throw new Error('信号层超时（' + Math.round(r.ms / 1000) + 's）');
  if (!r.ok) throw new Error('信号层失败（code ' + r.code + '）：' + (r.tail[r.tail.length - 1] || ''));

  return { digest: picks == null ? '信号层已跑（名单数未解析）' : '当日名单 ' + picks + ' 只' };
}

/**
 * 从 `qs.py signals --json` 的输出里数名单只数。
 * 兼容三种：顶层数组 / {picks:[...]} / {rows:[...]} / {count:n}。解析不出返回 null（不编 0）。
 */
function parsePicks(out) {
  const s = String(out || '').trim();
  if (!s) return null;
  const start = s.indexOf('{');
  const startArr = s.indexOf('[');
  const from = start < 0 ? startArr : startArr < 0 ? start : Math.min(start, startArr);
  if (from < 0) return null;
  try {
    const j = JSON.parse(s.slice(from));
    if (Array.isArray(j)) return j.length;
    if (typeof j.count === 'number') return j.count;
    for (const k of ['picks', 'rows', 'list', 'items', 'result']) {
      if (Array.isArray(j[k])) return j[k].length;
      if (j[k] && Array.isArray(j[k].picks)) return j[k].picks.length;
    }
  } catch {
    return null;
  }
  return null;
}
