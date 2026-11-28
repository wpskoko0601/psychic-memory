/**
 * sector-refresh.mjs —— 行业全景「估值分位层」每日刷新（2026-10-12 加）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么必须有它】
 *
 * 行业全景现在有**两层**：
 *   · 行情层（涨跌 / 当日·5日·20日资金流 / 换手 / 龙头）—— 2026-10-12 已改**实时**，
 *     前端每 10 秒打同域 `/api/sector`（服务端中转腾讯自选股网关）。
 *   · 估值分位层（PE / PB / 股息率 + `endDate`）—— **上游实时接口不提供它**，
 *     只能由 `westock sector valuation` 逐行业拉，且**打包进单文件产物**。
 *
 * ⇒ 行情会自动动，**估值不会**。不跑这一步，页面上的估值分位就永远停在刷它的那一天，
 *   而且**没有任何东西会报错**（页面照常渲染、数字照常显示）—— 典型的「安静地过期」。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【校验门 —— 这一步不许省，也不许调松】
 *
 * 上游偶发异常时会**只返回一部分行业**（或整批估值拿不到）。若拿到什么都直接覆盖，
 * 就会把 124 行业的好数据换成残缺数据，**页面照样正常渲染** ⇒ 静默降质。
 *
 * ⇒ 新快照不达标时**拒绝同步**（旧的 `src/data/sectorPanorama.json` 一个字节都不动），
 *   打印原因并以**退出码 1** 收工，让巡检与 automation 都能看见。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么不含「发布」】
 *
 * 发布是对外动作（E2），按钮在甲方手里；本脚本只把**数据 + 产物**备到「待发布」状态。
 *
 * 【用法】
 *   node scripts/sector-refresh.mjs               # 全量：拉取 → 校验 → 同步 → 重建产物（约 6~9 分钟）
 *   node scripts/sector-refresh.mjs --no-build    # 拉取 → 校验 → 同步 src/data（不重建产物）
 *   node scripts/sector-refresh.mjs --dry         # 只拉取 + 校验，一个字节都不写
 *   node scripts/sector-refresh.mjs --reuse       # 跳过拉取，直接用最新快照走后续（拉取成功但构建失败时重试用）
 *
 * 【真实上游口径（实测，2026-10-12）】
 *   `westock sector valuation <板块码>` 返回的 `EndDate` 是 **8 位数字**（如 `20261009`），
 *   且**晚于当时会滞后**（10-12 周一拿到的是 10-09 周五的估值）⇒ 我们只**如实记录**，
 *   不推算、不补齐（页面上硬约束 ① 就是必须显示这个 endDate）。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE = path.join(ROOT, '_cache', 'westock');
const TARGET = path.join(ROOT, 'src', 'data', 'sectorPanorama.json');
const SINGLE = path.join(ROOT, 'dist', '合纵量化终端-单文件版.html');
/** 产物落地处：本地预览用 publish/，发布形态用 deploy-src/publish/（结构不能拍平） */
const PUBLISH_TARGETS = [
  path.join(ROOT, 'publish', 'index.html'),
  path.join(ROOT, 'deploy-src', 'publish', 'index.html')
];

/* 校验门阈值。**按实测常态定，不按想象定**（2026-10-12 校准）：
 *    · 124 个申万二级行业是固定的（上游返回全集）；
 *    · **有估值归属的只有 70~75 个** —— 不是全部行业都有估值（实测 10-11 = 75、10-12 = 72，
 *      所以阈值不能按 110+ 来定，否则**每天都会误报**）；
 *    · 72 个带估值的行业里，pe/pePct/pb/pbPct/ps/psPct/pcf/pcfPct/div/divPct **一个都不缺**。
 *  阈值取「明显低于常态、但高于"半途挂掉"」的位置 —— 松了守不住，紧了会误报。 */
const MIN_ROWS = 100;
const MIN_VALUED = 55; // 常态 70~75；55 = 约常态的四分之三
const MIN_VALUED_RATIO = 0.7; // 还要求不低于「上一版 × 0.7」（绝对值拦不住的缓跌，这条拦得住）
const MAX_BAD_PBPCT_RATIO = 0.05; // 常态是 0 缺失，给 5% 余量

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const NO_BUILD = argv.includes('--no-build');
const REUSE = argv.includes('--reuse'); // 跳过拉取，直接用 _cache/westock/ 里最新的快照

const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex').slice(0, 12);
const log = (s) => console.log('[sector-refresh] ' + s);

/** 异步 spawn（本机 spawnSync 恒 EBUSY，见 REGISTRY / INSPECTOR-LOG 记录） */
function run(cmd, args) {
  return new Promise((resolve) => {
    let out = '';
    const p = spawn(cmd, args, { cwd: ROOT, shell: false });
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', (e) => resolve({ code: -1, out: out + '\nspawn 失败: ' + e.message }));
    p.on('close', (code) => resolve({ code, out }));
  });
}

/** 取 `_cache/westock/` 里日期最新的那份快照（不自己推算今天日期 —— 文件名才是真源） */
function latestSnapshotFile() {
  let files = [];
  try {
    files = fs.readdirSync(CACHE).filter((f) => /^sector-panorama-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch { return null; }
  return files.length ? path.join(CACHE, files[files.length - 1]) : null;
}

/** 校验门：返回问题清单（空数组 = 通过）。只判「能不能拿去覆盖」，不修数据、不推算。 */
function validate(snap) {
  const errs = [];
  if (!snap || !Array.isArray(snap.rows)) return ['快照结构不对（没有 rows 数组）'];
  const n = snap.rows.length;
  if (n < MIN_ROWS) errs.push(`行业数 ${n} < ${MIN_ROWS}（疑似拉取不完整）`);

  const valued = snap.rows.filter((r) => r && r.valuation && r.valuation.endDate != null);
  if (valued.length < MIN_VALUED) errs.push(`带估值的行业 ${valued.length} < ${MIN_VALUED}（疑似上游估值接口异常）`);

  /* 相对判据：不跟「上一版」（= 页面现在吃的 src/data 那份）腰斩。
   * ⚠️ 绝对阈值拦不住「每天少一点」的缓跌；相对判据能。上一版读不出时只跳过这一条，
   *    绝对下限仍然生效（fail-open 会让守卫形同虚设，所以绝不整条跳过）。 */
  try {
    if (fs.existsSync(TARGET)) {
      const prev = JSON.parse(fs.readFileSync(TARGET, 'utf8'));
      const prevValued = (Array.isArray(prev.rows) ? prev.rows : [])
        .filter((r) => r && r.valuation && r.valuation.endDate != null).length;
      if (prevValued > 0 && valued.length < prevValued * MIN_VALUED_RATIO)
        errs.push(`带估值行业 ${valued.length}，比上一版 ${prevValued} 少了三成以上（疑似上游半途挂掉）`);
    }
  } catch { /* 上一版解析失败：只跳过这一条，绝对下限照旧 */ }

  const dates = [...new Set(valued.map((r) => String(r.valuation.endDate)))];
  if (dates.length === 0) errs.push('没有一行带 endDate（估值层等于空的）');
  else if (dates.length > 1) errs.push(`endDate 不统一：${dates.join(' / ')}（页面按统一口径显示，不统一说明有半截数据）`);
  else if (!/^\d{8}$/.test(dates[0])) errs.push(`endDate 形状不对：${dates[0]}`);

  if (valued.length > 0) {
    const noPb = valued.filter((r) => typeof r.valuation.pbPct !== 'number').length;
    if (noPb > valued.length * MAX_BAD_PBPCT_RATIO)
      errs.push(`PB 分位缺失 ${noPb}/${valued.length} 行（超过 ${MAX_BAD_PBPCT_RATIO * 100}%）`);
  }
  return errs;
}

async function main() {
  fs.mkdirSync(CACHE, { recursive: true });

  /* ── ① 拉取（复用既有 bridge，不另写一份抓取逻辑） ── */
  if (REUSE) {
    log('① 跳过拉取（--reuse）：直接用 _cache/westock/ 里最新的快照');
  } else {
    log('① 拉取行业估值分位（124 个，约 3~5 分钟）…');
    const pull = await run(process.execPath, [path.join(ROOT, 'scripts', 'westock-bridge.mjs')]);
    const tail = pull.out.split('\n').filter((l) => l.includes('估值成功') || l.includes('得到')).slice(-3).join(' | ');
    if (pull.code !== 0) {
      console.error('[sector-refresh] 拉取失败（退出码 ' + pull.code + '）：' + tail);
      console.error(pull.out.slice(-1200));
      process.exit(1);
    }
    log('   拉取完成：' + tail);
  }

  /* ── ② 校验门 ── */
  const snapFile = latestSnapshotFile();
  if (!snapFile) { console.error('[sector-refresh] 找不到任何 _cache/westock/sector-panorama-*.json'); process.exit(1); }
  let snap;
  try { snap = JSON.parse(fs.readFileSync(snapFile, 'utf8')); }
  catch (e) { console.error('[sector-refresh] 快照不是合法 JSON：' + snapFile + '（' + e.message + '）'); process.exit(1); }

  const errs = validate(snap);
  const valued = (snap.rows || []).filter((r) => r.valuation && r.valuation.endDate != null);
  const endDates = [...new Set(valued.map((r) => String(r.valuation.endDate)))];
  log(`② 校验门：${snap.rows.length} 行业 / ${valued.length} 个带估值 / endDate=${endDates.join('/') || '—'}`);
  if (errs.length) {
    console.error('[sector-refresh] ✗ 校验不通过，**拒绝同步**（旧数据保持不动）：');
    errs.forEach((e) => console.error('    · ' + e));
    console.error('  快照文件（供人工查看）：' + snapFile);
    process.exit(1);
  }
  log('   校验通过 ✅');

  if (DRY) { log('--dry：到此为止，未写任何文件'); return; }

  /* ── ③ 同步到 src/data（先留一份旧版，便于回退） ── */
  const prev = path.join(CACHE, '_src-prev-' + path.basename(snapFile).replace(/^sector-panorama-/, ''));
  if (fs.existsSync(TARGET)) fs.copyFileSync(TARGET, prev);
  fs.copyFileSync(snapFile, TARGET);
  log(`③ 已同步 → src/data/sectorPanorama.json（旧版备份 ${path.basename(prev)}，md5 ${md5(TARGET)}）`);

  if (NO_BUILD) { log('--no-build：跳过重建产物'); log('完成（数据已就绪，产物未更新）。'); return; }

  /* ── ④ 重建单文件产物 ── */
  log('④ 重建产物（clean-assets → vite build → inline）…');
  for (const [label, cmd, args] of [
    ['clean-assets', process.execPath, [path.join(ROOT, 'scripts', 'clean-assets.mjs')]],
    ['vite build', process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build']],
    ['inline', process.execPath, [path.join(ROOT, 'scripts', 'inline.mjs')]]
  ]) {
    const r = await run(cmd, args);
    if (r.code !== 0) {
      console.error(`[sector-refresh] ✗ ${label} 失败（退出码 ${r.code}）`);
      console.error(r.out.slice(-1500));
      process.exit(1);
    }
    log(`   ${label} ✅`);
  }
  if (!fs.existsSync(SINGLE)) { console.error('[sector-refresh] ✗ 单文件产物不存在：' + SINGLE); process.exit(1); }

  /* ── ⑤ 同步产物到两处发布目录（**只到"待发布"，不推送**） ── */
  for (const p of PUBLISH_TARGETS) fs.copyFileSync(SINGLE, p);
  const md5s = data_md5s();
  log('⑤ 产物已同步到 publish/ 与 deploy-src/publish/');

  console.log('\n═══ 摘要 ═══');
  console.log('  估值 endDate   : ' + (endDates.join('/') || '—') + '（**上游口径，如实显示，不推算**）');
  console.log('  行业 / 带估值   : ' + snap.rows.length + ' / ' + valued.length);
  console.log('  单文件产物      : ' + (fs.statSync(SINGLE).size / 1024 / 1024).toFixed(2) + ' MB');
  console.log('  md5（三处一致）: ' + md5s.join(' / '));
  console.log('  ⚠️ 线上未更新 —— 发布需甲方一句话（只到「待发布」）。');
}

function data_md5s() {
  return [SINGLE, ...PUBLISH_TARGETS].filter((p) => fs.existsSync(p)).map((p) => md5(p));
}

main().catch((e) => { console.error('SECTOR_REFRESH_FAIL', e); process.exit(1); });
