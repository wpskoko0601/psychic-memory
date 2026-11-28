/**
 * cache-prune.mjs — 缓存闸：给「会自己长胖」的目录定上限与过期
 *
 * 【为什么要有它】
 *   2026-10-26 盘账：项目占 1.9GB，真源码只有 3MB（0.17%）。其中两块缓存没有任何
 *   上限与过期策略 —— `ui/_cache` 曾一夜涨到 100MB+（探针浏览器 profile 一个 14~68MB，
 *   跑一次留一个）、`data/cache/signals` 每天新增一份 7MB 全市场快照。
 *   更糟的是**备份把缓存一起复制**：每份快照 30MB 里大头是缓存 ⇒ 缓存涨一尺，备份涨一丈。
 *
 * 【一遍血教训：只清"点名的东西"，绝不递归】
 *   第一版按「目录 mtime 排序、超龄超量就删」递归清 `_forward-auto`，结果扫进了
 *   `_forward-auto/profile/` —— 那是前向自动跑批的**浏览器登录态**，不是缓存。
 *   740 个文件里删掉 49 个，profile 的 691 个文件也被动了一部分（2026-10-26 17:20 实测）。
 *   ⇒ 现在的规矩：
 *     ① 只清**目录顶层**的文件（不递归、不碰任何子目录）；
 *     ② 唯一允许整目录删的是 `_runtime/prof-*`（探针专用 profile，名字带 prof-，
 *        与登录态目录用不同命名空间，靠命名区分而不是靠"我记得"）；
 *     ③ 策略表里没点名的目录一律不碰。
 *
 * 【闸的两半】
 *   ① `ui/_cache/**` —— 本脚本按目录策略清（年龄 + 体积双上限，先旧后新）；
 *   ② `data/**`      —— 交给**既有**的 `src/quant/data/retention.py`（规则表唯一真源：
 *      quotes 留 8 份 / backup 留 5 份 / _verify_work 清空，带冷却时间）。
 *      ⚠️ 这里**不重写**那套规则：两处各写一套必然漂移，而漂移那天没人知道该信哪个。
 *
 * 【为什么默认只算不删】删错一次要重跑半天（上面那条教训）。默认打印，
 *   `--apply` 才动手。
 *
 * 【跑法】
 *   node scripts/cache-prune.mjs              # 只算（默认）
 *   node scripts/cache-prune.mjs --apply      # 真删
 *   node scripts/cache-prune.mjs --apply --skip-py   # 只清 ui/_cache
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, '_cache');
const PROJ = path.resolve(ROOT, '..');

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const SKIP_PY = argv.includes('--skip-py');

/**
 * 目录策略
 *  - { dir, only }           只删名字匹配 only 的**子项（整目录）**
 *  - { dir, top: true, ... } 只删该目录**顶层的文件**，子目录一律跳过
 */
const POLICIES = [
  { dir: '_runtime', only: /^prof-/, what: '探针浏览器 profile（prof-* 前缀 = 一次性，跑完即废）' },
  { dir: '_forward-auto', top: true, maxAgeDays: 7, maxMB: 12, what: '前向跑批的批次快照（只清顶层 json）' },
  /* 【2026-11-04 甲方令「不要抛问题」⇒ 直接定死，不再问】前向采集的浏览器用户目录。
   * ⚠️ 与第一版误删那次**不是同一个动作**：
   *   那次是**递归删目录内部文件**（把登录态/偏好文件挖掉一半，profile 就废了）；
   *   这里是**整目录删**（干净状态），下次采集自动重建 —— 2026-11-04 实测：
   *   删掉 223MB + 162MB 两个目录后，重新采集 38 秒跑通，Edge 自建新 profile（38MB）。
   * 为什么按「目录内最新文件的 mtime」判：
   *   活跃 profile 每次采集都会写文件 ⇒ mtime 天天新 ⇒ 不会被删；
   *   备用 profile-2 只在 9371 端口被占时才用，长期闲置 ⇒ mtime 停住 ⇒ 7 天后自动回收。
   * 删的时机一定在采集之外（采集时文件被占 ⇒ rm 失败 ⇒ 本次跳过，下次再试）。
   * 阈值 7 天 = 一个自然周；再短会误伤「一周才跑一次」的临时场景。 */
  { dir: '_forward-auto', only: /^profile(-\d+)?$/, maxAgeDays: 7, label: '_fwd/profile',
    what: '前向采集浏览器目录（7 天没动过才整目录删；每天采集会刷新 mtime 故不误删）' },
  { dir: 'long-kline', top: true, maxAgeDays: 30, maxMB: 20, what: '长周期日K缓存' },
  { dir: 'forward', top: true, maxAgeDays: 30, maxMB: 5, what: '前向批次' }
];

/** 永不进入策略的范围（写在这里当证据） */
const NEVER = ['baseline（参数基线）', 'westock（外部数据）', 'shots（截图）'];

const MB = (n) => n / 1048576;
const mb = (n) => (MB(n) < 0.1 ? MB(n).toFixed(2) : MB(n).toFixed(1)) + 'MB';

/** 同步等待：用 Atomics.wait，不做忙等（忙等会把一个核烧满，第一版就栽在这） */
const sleepSync = (ms) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

function dirSize(p) {
  let total = 0;
  let files = 0;
  let newest = 0;   // 目录内最新文件 mtime（判「还在被用吗」用；目录自身 mtime 在 Windows 上不可靠）
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try { st = fs.lstatSync(cur); } catch { continue; }
    if (st.isDirectory()) {
      let ents = [];
      try { ents = fs.readdirSync(cur); } catch { continue; }
      for (const e of ents) stack.push(path.join(cur, e));
    } else {
      total += st.size;
      files += 1;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    }
  }
  return { total, files, newest };
}

/** 删一个文件/目录；被占着就重试两次。返回 { ok, freed } */
function rm(p, size) {
  for (let i = 0; i < 3; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 1 });
      return { ok: true, freed: size || 0 };
    } catch {
      sleepSync(200);  // Edge 子进程退出是异步的，句柄晚一点才释放
    }
  }
  return { ok: false, freed: 0 };
}

const rows = [];
let failed = 0;

for (const pol of POLICIES) {
  const dir = path.join(CACHE, pol.dir);
  if (!fs.existsSync(dir)) {
    rows.push({ name: pol.label || pol.dir, before: 0, gone: 0, after: 0, note: '不存在' });
    continue;
  }
  const before = dirSize(dir);
  let gone = 0;
  let note = pol.what;

  if (pol.only) {
    /* 只删名字命中的子项，整目录删（profile 内部几万个文件，逐个删更慢）
       ⚠️ 带 maxAgeDays 的策略（如 _fwd/profile）**按目录内最新文件 mtime 判龄**：
          活跃目录天天有新文件 ⇒ 不删；闲置目录 mtime 停住 ⇒ 超龄才删。 */
    let ents = [];
    try { ents = fs.readdirSync(dir); } catch { /* 读不到就跳过 */ }
    let delN = 0, keepN = 0;
    for (const e of ents) {
      if (!pol.only.test(e)) continue;
      const p = path.join(dir, e);
      const info = dirSize(p);
      if (pol.maxAgeDays) {
        const ageDays = info.newest ? (Date.now() - info.newest) / 86400000 : Infinity;
        if (ageDays < pol.maxAgeDays) { keepN++; continue; }
      }
      if (APPLY) {
        const r = rm(p, info.total);
        if (r.ok) { gone += r.freed; delN++; } else { failed++; note = '有进程占着，删不掉（下次再试）'; }
      } else { gone += info.total; delN++; }
    }
    /* 说明行必须两项都写 —— 只说「保留活跃目录」会把「实际删了 N 个」藏掉（台账不许撒谎） */
    if (pol.maxAgeDays) note = (delN ? '回收 ' + delN + ' 个超 ' + pol.maxAgeDays + ' 天未动的目录' : '无超龄目录') +
      (keepN ? '；保留 ' + keepN + ' 个活跃目录（' + pol.maxAgeDays + ' 天内有写入）' : '');
  } else {
    /* 顶层文件按 mtime 从新到旧，超龄或超量的删掉；**子目录整体跳过** */
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* 读不到就跳过 */ }
    const files = [];
    for (const e of ents) {
      if (!e.isFile()) continue;                 // ← 血教训：这一行是第一版缺的
      const p = path.join(dir, e.name);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      files.push({ p, size: st.size, mtime: st.mtimeMs });
    }
    files.sort((a, b) => b.mtime - a.mtime);      // 新的在前
    const cutoff = Date.now() - pol.maxAgeDays * 86400000;
    const capBytes = pol.maxMB * 1048576;
    let acc = 0;
    for (const f of files) {
      const tooOld = f.mtime < cutoff;
      if (tooOld || acc + f.size > capBytes) {
        if (APPLY) {
          const r = rm(f.p, f.size);
          if (r.ok) gone += r.freed; else failed++;
        } else gone += f.size;
      } else acc += f.size;
    }
  }

  const after = APPLY ? dirSize(dir).total : before.total - gone;
  rows.push({ name: pol.label || pol.dir, before: before.total, gone, after, note });
}

/* ── 表格 ── */
const W = (s, n) => {
  const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0);
  return s + ' '.repeat(Math.max(0, n - w));
};

console.log('── 缓存闸 ' + (APPLY ? '（真删）' : '（只算，不删：加 --apply 才动手）') + ' ──');
console.log(W('目录', 16) + W('清理前', 10) + W('可清/已清', 11) + W('清理后', 10) + '说明');
for (const r of rows) {
  console.log(W(r.name, 16) + W(mb(r.before), 10) + W(mb(r.gone), 11) + W(mb(r.after), 10) + r.note);
}
const tBefore = rows.reduce((a, r) => a + r.before, 0);
const tGone = rows.reduce((a, r) => a + r.gone, 0);
console.log(W('合计', 16) + W(mb(tBefore), 10) + W(mb(tGone), 11) + W(mb(tBefore - tGone), 10) + '');
console.log('（不动：' + NEVER.join('、') + '）');

/* ── ② 交给既有规则表（data/ 那一半） ── */
if (!SKIP_PY) {
  const py = [
    path.join(PROJ, '.venv', 'Scripts', 'python.exe'),
    'python'
  ].find((p) => !p.includes(path.sep) || fs.existsSync(p));
  /* ⚠️ retention.py 的「只算」是**默认行为**（不带参数）；`--plan` 只在文档里提过、
     argparse 并没有注册它 ⇒ 传了会 exit 2（2026-10-26 实测）。这里只传 --apply。 */
  const args = [path.join(PROJ, 'src', 'quant', 'data', 'retention.py')];
  if (APPLY) args.push('--apply');
  console.log('\n── data/ 保留规则（src/quant/data/retention.py ' + (APPLY ? '--apply' : '默认=只算') + '）──');
  try {
    const { stdout, stderr } = await execFileP(py, args, { cwd: PROJ, timeout: 180000 });
    const txt = (stdout || '').trim() || (stderr || '').trim();
    console.log(txt.split('\n').slice(-14).join('\n'));
  } catch (e) {
    console.log('  跳过（' + (e.code === 'ENOENT' ? '本机没有 python' : String(e.message).slice(0, 90)) + '）');
  }
}

if (failed) console.log('\n⚠ ' + failed + ' 项没删掉（多是被进程占着，下次巡检会再试）');
process.exit(0); // 清不干净不算失败：调用方按非阻断处理，日志里已说明
