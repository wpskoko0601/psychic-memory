/* ------------------------------------------------------------------ *
 * 探针浏览器用户目录（Edge --user-data-dir）统一分配与回收
 *
 * 为什么要有这个文件（2026-10-20）：
 *   每个探针起 headless Edge 都要给一个 --user-data-dir。Edge 首次启动会往里写
 *   ShaderCache / component_crx_cache / Safe Browsing / Edge 各种 model，单个目录
 *   14~68MB。历史探针只 kill 进程、从不删目录，于是「每跑一次多一个」，
 *   累积到 271 个 / 6.9GB 才发现。
 *
 * 规矩：
 *   · 目录固定成 _cache/_runtime/prof-<tag>，**启动前先删**（不累积历史）；
 *   · 跑完调 profClean() 整个删（正常路径不占盘）；
 *   · 中途崩了也不怕：下次启动前那次 rm 会把它收掉。
 *
 * 注意：必须等 Edge 进程真的退出后再删，否则 Windows 上文件句柄未释放会删不掉。
 *       调用方在 edge.kill() 之后留 200~400ms 再 profClean()。
 * ------------------------------------------------------------------ */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASE = path.join(ROOT, '_cache', '_runtime');

/** 取一个干净的 profile 目录（同名旧目录先尽力删掉）。 */
export function profDir(tag) {
  const p = path.join(BASE, 'prof-' + String(tag).replace(/[^\w.-]/g, '_'));
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    /* 被上一个还没退干净的实例占着：就复用它，**不要**新建随机名 ——
       新建会让"最多一个目录"变成"每次一个"，正是当初攒到 271 个的教训。 */
  }
  fs.mkdirSync(p, { recursive: true });
  return p;
}

/** 跑完清场（整个 _runtime 一起删；正常路径不留东西）。
 *  Windows 上 Edge 主进程 kill 后子进程还会短暂持有句柄，单次删不掉 ⇒ 重试几次。
 *  即使最终还是删不掉也不会累积：profDir() 下次启动前会再删一遍。 */
export function profClean(tries = 12) {
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 2 });
      return true;
    } catch {
      /* 句柄未释放，等一会儿再来 */
    }
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    } catch {
      /* 环境不支持就快进到下一轮 */
    }
  }
  return false;
}
