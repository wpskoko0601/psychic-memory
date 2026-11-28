/**
 * 版本回退 —— 改坏了，一条命令退回上一版
 *
 * 【用户要求】「以后的每一次更新都要有版本号，保证更新失败随时可以回退。」
 *   ⇒ 本脚本就是那个「随时可以回退」。版本号由 version.mjs 管、快照由 backup.mjs 落，
 *     回退由这里做，三者通过 `ui/VERSION` + 备份目录的 `versions.json` 对上。
 *
 * 【用法】
 *   node scripts/rollback.mjs --list        # 能退到哪几版（版本 / 时间 / 大小 / 位置）
 *   node scripts/rollback.mjs --last        # 退回上一版
 *   node scripts/rollback.mjs --to 1.1.0    # 退到指定版本（同版本多份时取最新那份）
 *   node scripts/rollback.mjs --to snapshot-v1.1.0-20261026-134654   # 精确到某一份
 *   node scripts/rollback.mjs --undo        # 撤销上一次回退（回到回退前那一刻）
 *   node scripts/rollback.mjs --to 1.1.0 --dry-run   # 只演练，不动文件
 *
 * 【为什么不重建也能用】
 *   快照里带了 `dist/` 与 `publish/`、`deploy-src/` 三处**已构建好的产物**。
 *   回退 = 把那一版的源码 + 产物整体覆盖回来，产物本来就是能跑的，所以不必等构建。
 *   想让产物与源码严格对齐（比如手工改过源码再回退），加 `--rebuild`。
 *
 * 【安全边界（写死在代码里，不靠人记）】
 *   ① 只动 RESTORE_INCLUDE 里列的路径，别的一律不碰；
 *   ② **绝不删除任何文件**：当前有、目标快照没有的文件，移进
 *      `<备份目录>/_rollback_stash/<时间>/`（可原样搬回），不是删；
 *   ③ 不碰 `node_modules/`（依赖）、`_cache/`（行情缓存）、`engine-data/`（调度台账）、
 *      `reports/`（报告）—— 回退代码不该把运行时数据一起退回去；
 *   ④ 回退前先存一份「回退前」保险快照（除非当前内容与最新快照完全一致），
 *      所以**回退本身也能回退**（`--undo` 就是走这条路）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  UI_ROOT, readVersion, writeVersion, contentFingerprint, readJsonSafe,
  parseSnapshotName, resolveBackupRoot, stampNow, parseVersion,
  projectRoot, ROOT_INCLUDE
} from './lib/fingerprint.mjs';
import { doBackup } from './backup.mjs';

const ROOT = UI_ROOT;
const BACKUP_ROOT = resolveBackupRoot(ROOT);
const ROLLBACK_LOG = path.join(BACKUP_ROOT, '_rollback_log.json');
const DIST_SINGLE = path.join(ROOT, 'dist', '合纵量化终端-单文件版.html');

/* 受管范围 —— 回退只在这张表内动作。
 * 为什么不是"整目录覆盖"：整目录覆盖会把 engine-data/reports/_cache 一起退回去，
 * 台账和报告就丢了；而"只覆盖源码不覆盖产物"又会留下新旧混装。
 * 所以范围 = 源码 + 构建配置 + 产物，运行时数据一个不带。 */
const RESTORE_INCLUDE = [
  'src', 'scripts', 'server', 'engine-runtime',
  'index.html', 'package.json', 'package-lock.json', 'VERSION', 'CHANGELOG.md',
  'tsconfig.json', 'vite.config.ts', 'vitest.config.ts', 'engine.config.json',
  'dist', 'publish', 'deploy-src'
];

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const log = (s = '') => console.log(s);

const fmtStamp = (s) => s && /^\d{8}-\d{6}$/.test(s)
  ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}`
  : String(s || '?');

function dirBytes(dir) {
  let bytes = 0;
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const q = path.join(d, e.name);
      try { const st = fs.statSync(q); if (st.isDirectory()) walk(q); else bytes += st.size; } catch { /* 读不到忽略 */ }
    }
  };
  walk(dir);
  return bytes;
}

/** 列目录内所有文件的相对路径（用于「当前有、快照没有」的差异计算）。
 *  ⚠️ 必须排掉 __pycache__ / logs 这类运行产物：否则回退时会把几百个 .pyc 当成
 *  「新版本才有的文件」挪进 stash，日志刷屏且毫无意义。 */
const STASH_SKIP = new Set(['__pycache__', 'logs', 'node_modules', '.vite', '_cache']);

/** 递归复制（自己实现，**不用 fs.cpSync 覆盖已存在的目录**）。
 *
 *  ⚠️ 2026-10-26 实测教训：`fs.cpSync` 在**目标目录已存在**（合并覆盖）这条路径上，
 *  会让本机 node 进程**静默退出（退出码 127）** —— 连 try/catch 都接不住，
 *  日志停在"③ 覆盖回目标版本…"，文件一个没动、也不报错。
 *  这种"看起来跑完了其实什么都没做"的失败最危险：回退没生效，人以为生效了。
 *  （注：备份脚本往**不存在**的新目录 cpSync 是正常的，问题只在覆盖已存在目录。）
 *  ⇒ 回退一律用 `mkdirSync` + `copyFileSync` 逐文件复制，并打印"已覆盖 N 个文件"
 *    作为"真的做了"的证据。
 */
function copyInto(srcPath, dstPath, onFile) {
  let st;
  try { st = fs.statSync(srcPath); } catch (e) { throw new Error('源读不到：' + srcPath); }
  if (st.isDirectory()) {
    fs.mkdirSync(dstPath, { recursive: true });
    for (const ent of fs.readdirSync(srcPath, { withFileTypes: true })) {
      if (STASH_SKIP.has(ent.name)) continue;
      copyInto(path.join(srcPath, ent.name), path.join(dstPath, ent.name), onFile);
    }
  } else {
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.copyFileSync(srcPath, dstPath);
    if (onFile) onFile(dstPath);
  }
}

/** 回退基础设施 —— **不许被 stash 收走，也不许被旧快照覆盖**。
 *  场景：回退到「本机制上线前」的快照时，那份快照里没有 rollback.mjs / version.mjs /
 *  lib/fingerprint.mjs。若按「当前有、快照没有 ⇒ 挪进 stash」的规则，回退会把自己
 *  的回退工具一起挪走 —— 回退完就没有 --undo 了，等于自断后路。
 *  ⇒ 这几个永远留在原地（保持最新版），回退只退业务代码。 */
const STASH_KEEP_SCRIPTS = new Set(['rollback.mjs', 'version.mjs', 'backup.mjs', 'lib/fingerprint.mjs']);

function relFiles(dir, rel = '', out = new Set()) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (STASH_SKIP.has(e.name)) continue;
    const r = rel ? rel + '/' + e.name : e.name;
    const q = path.join(dir, e.name);
    if (e.isDirectory()) relFiles(q, r, out);
    else out.add(r);
  }
  return out;
}

/* ────────────────────────── 快照清单 ────────────────────────── */

/** 扫备份目录（含 `_old/` 兜底区）里所有快照，按时间**降序**。
 *  不只信 versions.json：索引可能被改坏/缺条，但目录名是事实。
 *  两条路取并集，版本号优先用索引（老快照名里没版本号）。 */
function listSnapshots() {
  const idx = readJsonSafe(path.join(BACKUP_ROOT, 'versions.json'));
  const byStamp = new Map();
  if (idx && Array.isArray(idx.versions)) {
    for (const v of idx.versions) if (v && v.stamp) byStamp.set(v.stamp, v);
  }
  const snaps = [];
  for (const [dirName, zone] of [[BACKUP_ROOT, 'active'], [path.join(BACKUP_ROOT, '_old'), 'old']]) {
    let names = [];
    try { names = fs.readdirSync(dirName); } catch { continue; }
    for (const n of names) {
      const p = parseSnapshotName(n);
      if (!p) continue;
      const full = path.join(dirName, n);
      let st = null;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isDirectory()) continue;
      const meta = byStamp.get(p.stamp) || null;
      /* 版本号：目录名 > 索引 > null（本机制上线前的旧快照） */
      const version = p.version || (meta && meta.version) || null;
      snaps.push({
        name: n,
        stamp: p.stamp,
        version,
        zone,
        dir: full,
        bytes: dirBytes(full),
        createdAt: meta && meta.createdAt ? meta.createdAt : st.mtime.toISOString(),
        contentHash: (meta && meta.contentHash) || null,
        legacy: !p.version
      });
    }
  }
  /* 同一 stamp 在活动区和 _old 都可能有（移动未完成），活动区优先 */
  const seen = new Map();
  for (const s of snaps) {
    const prev = seen.get(s.stamp);
    if (!prev || (prev.zone === 'old' && s.zone === 'active')) seen.set(s.stamp, s);
  }
  return [...seen.values()].sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
}

function printList() {
  const snaps = listSnapshots();
  const curVer = readVersion(ROOT);
  const curFp = contentFingerprint(ROOT).contentHash;
  log('');
  log('可回退的快照 —— ' + BACKUP_ROOT);
  log('─'.repeat(96));
  if (!snaps.length) {
    log('  （一份都没有 —— 先跑 npm run backup 建第一份）');
    log('─'.repeat(96));
    return snaps;
  }
  log('  ' + '版本'.padEnd(11) + '备份时间'.padEnd(21) + '大小'.padEnd(10) + '位置'.padEnd(8) + '状态 / 快照名');
  for (const s of snaps) {
    /* 「当前内容」只按 contentHash 判 —— 同一版本号可能有多份快照（回退后重新备份过），
     * 按版本号判会把好几行都标成"当前"，看着像数据错乱。 */
    const isCur = s.contentHash ? s.contentHash === curFp
      : !!(s.version && curVer && s.version === curVer);
    const ver = s.version ? 'v' + s.version : 'v?（旧）';
    log('  ' + ver.padEnd(11)
      + fmtStamp(s.stamp).padEnd(21)
      + (s.bytes / 1048576).toFixed(1).padStart(6) + 'MB  '
      + (s.zone === 'old' ? '_old' : '活动').padEnd(8)
      + (isCur ? '← 当前内容' : '') + '  ' + s.name);
  }
  log('─'.repeat(96));
  log('  当前版本 v' + (curVer || '（未建立）') + ' · 共 ' + snaps.length + ' 份可回退');
  log('  退回上一版 : node scripts/rollback.mjs --last');
  log('  退到指定版 : node scripts/rollback.mjs --to ' + (snaps[1]?.version || snaps[0]?.version || '1.0.0'));
  log('');
  return snaps;
}

/* ────────────────────────── 选目标 ────────────────────────── */

function pickTarget(spec) {
  const snaps = listSnapshots();
  if (!snaps.length) throw new Error('备份目录里没有任何快照，无法回退');
  const curVer = readVersion(ROOT);
  const curFp = contentFingerprint(ROOT).contentHash;

  if (spec === 'last') {
    /* 「上一版」的判据顺序：
     *   ① 版本号不同的最新一份（最符合直觉：退回 1.0.9 就该拿 1.0.8）；
     *   ② 没有别的版本号可用（一直没升版本）⇒ 内容不同的最新一份；
     *   ③ 连内容都一样的（只有一份 / 就是当前这份）⇒ 时间上第二份。 */
    const byVer = snaps.find((s) => s.version && curVer && s.version !== curVer);
    if (byVer) return byVer;
    const byHash = snaps.find((s) => s.contentHash && s.contentHash !== curFp);
    if (byHash) return byHash;
    if (snaps.length >= 2) return snaps[1];
    throw new Error('只有一份快照、且与当前内容一致 —— 没有可退回的上一版');
  }

  const raw = String(spec || '').trim();
  const noV = raw.replace(/^v/, '');
  if (parseVersion(noV)) {
    /* 同版本多份（例如回退后又备份过）⇒ 取时间最新的那份 */
    const hit = snaps.filter((s) => s.version === noV);
    if (hit.length) return hit[0];
    const known = [...new Set(snaps.map((s) => s.version).filter(Boolean))].join(', ');
    throw new Error('备份里没有 v' + noV + ' 的快照。现有版本：' + (known || '（无）'));
  }
  const byName = snaps.find((s) => s.name === raw || s.stamp === noV);
  if (byName) return byName;
  throw new Error('找不到对应的快照：' + raw + '（跑 --list 看有哪些）');
}

/* ────────────────────────── 回退执行 ────────────────────────── */

function runNode(script) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'scripts', script)], { cwd: ROOT, stdio: 'inherit' });
    p.on('error', () => resolve(1));
    p.on('close', (code) => resolve(code ?? 1));
  });
}

async function doRollback(target, { dryRun = false, rebuild = false } = {}) {
  const curVer = readVersion(ROOT);
  const curFp = contentFingerprint(ROOT).contentHash;
  const toVer = target.version;
  const act = dryRun ? '[演练] ' : '';

  log('');
  log('回退' + (dryRun ? '演练（不会改任何文件）' : ''));
  log('─'.repeat(72));
  log('  从 : v' + (curVer || '?') + '（当前工作区）');
  log('  到 : v' + (toVer || '?（本机制上线前的快照）') + ' · ' + fmtStamp(target.stamp));
  log('  目录 : ' + target.dir);
  log('─'.repeat(72));

  /* 目标快照有效性：至少要有源码或产物，否则是半个目录（复制中断过） */
  const hasSrc = fs.existsSync(path.join(target.dir, 'src'));
  const hasDist = fs.existsSync(path.join(target.dir, 'index.html'));
  if (!hasSrc && !hasDist) throw new Error('目标快照不完整（既没有 src/ 也没有 index.html）：' + target.dir);

  const sameAsNow = target.contentHash && target.contentHash === curFp;
  if (sameAsNow) log('  注意：这份快照的内容与当前工作区**完全一致**，回退后不会看到变化。');

  /* 差异清单：哪些要覆盖、哪些要挪走 */
  const copies = [];
  const stashes = [];
  for (const item of RESTORE_INCLUDE) {
    const src = path.join(target.dir, item);
    const dst = path.join(ROOT, item);
    if (!fs.existsSync(src)) continue;
    copies.push({ item, src, dst, isDir: fs.statSync(src).isDirectory(), zone: 'ui' });
  }
  /* 项目根 Python 层（快照里的 `_root/`）—— 只回退代码与配置，见 lib 的 ROOT_INCLUDE。
   * 没有 `_root/` 的是 2026-10-26 之前的快照，跳过即可（那会儿不备这一块）。 */
  const projRoot = projectRoot(ROOT);
  const rootBase = path.join(target.dir, '_root');
  if (fs.existsSync(rootBase)) {
    for (const item of ROOT_INCLUDE) {
      const src = path.join(rootBase, item);
      if (!fs.existsSync(src)) continue;
      copies.push({ item: '_root/' + item, src, dst: path.join(projRoot, item), isDir: fs.statSync(src).isDirectory(), zone: 'root' });
    }
  }
  /* 「当前有、快照没有」⇒ 挪进 stash（回退才彻底，且不丢东西）。
   * 只对目录型受管项比对；单文件项（index.html 等）不存在这个问题。 */
  for (const c of copies) {
    if (!c.isDir) continue;
    if (!fs.existsSync(c.dst)) continue;
    const nowFiles = relFiles(c.dst);
    const wantFiles = relFiles(c.src);
    for (const rel of nowFiles) {
      if (c.item === 'scripts' && STASH_KEEP_SCRIPTS.has(rel)) continue;  // 回退工具自身不挪走
      if (!wantFiles.has(rel)) stashes.push({ item: c.item, rel, src: path.join(c.dst, rel) });
    }
  }

  log('  覆盖 : ' + copies.length + ' 项（' + copies.map((c) => c.item).join(' ') + '）');
  if (stashes.length) {
    log('  挪走 : ' + stashes.length + ' 个「新版本才有」的文件 → _rollback_stash/' + stampNow() + '/');
    if (stashes.length <= 12) for (const s of stashes) log('           ' + s.item + '/' + s.rel);
    else log('           ' + stashes.slice(0, 12).map((s) => s.item + '/' + s.rel).join(', ') + ' …');
  } else {
    log('  挪走 : 0 个（目标快照是当前文件的超集）');
  }

  if (dryRun) {
    log('\n[演练结束] 真要执行就去掉 --dry-run。');
    return { dryRun: true, copies: copies.length, stashes: stashes.length, to: toVer };
  }

  /* ① 保险快照 —— 回退本身也要能回退。
   *    跳过条件是「当前内容已被最新快照原样覆盖」，否则白占 27MB。 */
  const latest = readJsonSafe(path.join(BACKUP_ROOT, 'latest.json'));
  const covered = !!(latest && latest.contentHash === curFp && latest.snapshotDir && fs.existsSync(latest.snapshotDir));
  let guard = null;
  if (!covered) {
    log('\n  ① 存「回退前」保险快照（这样 --undo 能回来）…');
    try {
      guard = await doBackup({ force: true });
      log('     ✓ ' + path.basename(guard.snapshotDir) + '（v' + (guard.version || '?') + '）');
    } catch (e) {
      console.warn('     ⚠️ 保险快照失败：' + String(e?.message || e).slice(0, 160));
      console.warn('     ⚠️ 仍然继续回退 —— 但这一步没有兜底，回退后想回来只能靠 git。');
    }
  } else {
    log('\n  ① 当前内容已被 ' + path.basename(latest.snapshotDir) + ' 覆盖 ⇒ 不重复存保险快照');
    guard = { snapshotDir: latest.snapshotDir, stamp: latest.stamp, version: latest.version };
  }

  /* ② 挪走「新版本才有」的文件 */
  const stashRoot = path.join(BACKUP_ROOT, '_rollback_stash', stampNow());
  let moved = 0;
  for (const s of stashes) {
    const dst = path.join(stashRoot, s.item, s.rel);
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(s.src, dst);
      moved++;
    } catch {
      /* 跨盘或占用导致 rename 失败 ⇒ 退化为复制后移走（仍然不删） */
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(s.src, dst);
        fs.rmSync(s.src, { force: true });
        moved++;
      } catch (e2) {
        console.warn('     ⚠️ 挪不动（保留原处，回退可能残留新文件）：' + s.item + '/' + s.rel);
      }
    }
  }
  if (stashes.length) log('\n  ② 已挪走 ' + moved + '/' + stashes.length + ' 个文件 → ' + stashRoot);

  /* ③ 覆盖回目标版本 */
  log('\n  ③ 覆盖回目标版本…');
  /* 先把回退工具自身读进内存：目标快照里若有一个**旧版**的 rollback.mjs / version.mjs，
   * cpSync 会把新版盖成旧版 —— 回退过程中途换成旧工具，行为不可预期。
   * 覆盖完再写回，保证「工具永远是最新的，只有业务代码回退」。 */
  const keepTools = [];
  for (const rel of STASH_KEEP_SCRIPTS) {
    const p = path.join(ROOT, 'scripts', rel);
    try { if (fs.existsSync(p)) keepTools.push({ rel, buf: fs.readFileSync(p) }); } catch { /* 读不到就算了 */ }
  }
  const copiedFiles = [];
  for (const c of copies) {
    try {
      if (c.isDir) copyInto(c.src, c.dst, (p) => copiedFiles.push(p));
      else {
        fs.mkdirSync(path.dirname(c.dst), { recursive: true });
        fs.copyFileSync(c.src, c.dst);
        copiedFiles.push(c.dst);
      }
    } catch (e) {
      throw new Error('覆盖 ' + c.item + ' 失败：' + String(e?.message || e).slice(0, 200));
    }
  }
  log('     已覆盖 ' + copiedFiles.length + ' 个文件');
  for (const k of keepTools) {
    try {
      const p = path.join(ROOT, 'scripts', k.rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, k.buf);
    } catch { /* 写不回去不影响回退结果，只是工具被降级 */ }
  }
  if (keepTools.length) log('     回退工具保持最新：' + keepTools.map((k) => 'scripts/' + k.rel).join('、'));

  /* ④ 版本号必须跟着回退 —— 否则会出现「代码是旧的、VERSION 是新的」假状态，
   *    下次备份按错版本记账，回退链就断了。 */
  let afterVer = readVersion(ROOT);
  if (toVer && afterVer !== toVer) {
    writeVersion(ROOT, toVer);
    afterVer = toVer;
    log('  ④ 版本号校正为 v' + toVer);
  } else if (!afterVer) {
    /* 目标快照来自本机制上线前（没有 VERSION 文件）⇒ 按历史基线 1.0.0 记 */
    writeVersion(ROOT, '1.0.0');
    afterVer = '1.0.0';
    log('  ④ 目标快照无 VERSION（机制上线前）⇒ 版本号按基线 v1.0.0 记');
  } else {
    log('  ④ 版本号随快照回退为 v' + afterVer);
  }

  /* ④½ 校正版本状态文件 —— 否则下次 `--auto` 会拿「回退前的新指纹」比对，
   *     当场判定"源码变了"再 +1，回退后第一件事就是版本号乱跳。 */
  try {
    const stPath = path.join(ROOT, '.version-state.json');
    const st = readJsonSafe(stPath) || {};
    st.version = afterVer;
    st.sourceHash = contentFingerprint(ROOT).sourceHash;
    st.at = new Date().toISOString();
    st.note = 'rollback 后校正：避免下次 --auto 立刻再 +1';
    fs.writeFileSync(stPath, JSON.stringify(st, null, 2) + '\n', 'utf-8');
  } catch { /* 校正失败只影响下一次步进，不影响回退结果 */ }

  /* ⑤ 可选重建（产物已在快照里，一般不需要） */
  if (rebuild) {
    log('\n  ⑤ 重建产物（--rebuild）…');
    const c1 = await runNode('build-ready.mjs');
    if (c1 !== 0) console.warn('     ⚠️ 重建失败（退出码 ' + c1 + '）—— 源码已回退，产物仍是快照里那份');
  }

  /* ⑥ 校验：产物页脚是否真的是这个版本 */
  let footerOk = null;
  if (fs.existsSync(DIST_SINGLE)) {
    const html = fs.readFileSync(DIST_SINGLE, 'utf8');
    footerOk = afterVer ? new RegExp('v' + afterVer.replace(/\./g, '\\.') + '\\b').test(html) : null;
  }

  /* ⑦ 记账 —— 这是 --undo 的依据 */
  try {
    const lg = readJsonSafe(ROLLBACK_LOG) || { note: '回退日志（rollback.mjs 写；--undo 读最后一条）', entries: [] };
    if (!Array.isArray(lg.entries)) lg.entries = [];
    lg.entries.push({
      at: new Date().toISOString(),
      from: { version: curVer, stamp: latest && latest.stamp ? latest.stamp : null, contentHash: curFp },
      to: { version: toVer, stamp: target.stamp, snapshotDir: target.name },
      guard: guard ? { stamp: guard.stamp || null, snapshotDir: path.basename(guard.snapshotDir || '') } : null,
      stashed: { count: moved, dir: stashes.length ? stashRoot : null }
    });
    fs.writeFileSync(ROLLBACK_LOG, JSON.stringify(lg, null, 2), 'utf-8');
  } catch (e) { console.warn('  ⚠️ 回退日志写入失败（不影响回退结果）: ' + String(e?.message || e)); }

  log('\n' + '─'.repeat(72));
  log('回退完成  v' + (curVer || '?') + ' → **v' + afterVer + '**');
  log('  产物页脚 : ' + (footerOk === null ? '（dist 里没有单文件版）'
    : footerOk ? '✓ 已显示 v' + afterVer : '⚠️ 页脚不是 v' + afterVer + ' ⇒ 加 --rebuild 重建一次'));
  if (moved) log('  挪走的文件 : ' + stashRoot + '（要拿回来直接搬回去）');
  log('  想撤销这次回退 : node scripts/rollback.mjs --undo');
  log('  确认没问题后 : node scripts/version.mjs --bump patch --tag   （把回退也记成一版）');
  log('');

  return { from: curVer, to: afterVer, footerOk, moved, stashRoot: moved ? stashRoot : null, stamp: target.stamp };
}

/* ────────────────────────── --undo ────────────────────────── */

async function doUndo() {
  const lg = readJsonSafe(ROLLBACK_LOG);
  const last = lg && Array.isArray(lg.entries) ? lg.entries[lg.entries.length - 1] : null;
  if (!last) throw new Error('没有回退记录可撤销（' + ROLLBACK_LOG + '）');
  const snaps = listSnapshots();
  const backStamp = last.guard && last.guard.stamp;
  const target = backStamp ? snaps.find((s) => s.stamp === backStamp) : null;
  if (!target) {
    throw new Error('上一次回退前的保险快照已不在（可能被保留策略清掉了）。'
      + '保险快照编号：' + (backStamp || '未记录')
      + '\n  可以改用：node scripts/rollback.mjs --to <某个更早的版本>');
  }
  log('撤销上一次回退（' + last.at + '）：v' + (last.to?.version || '?') + ' → v' + (target.version || '?'));
  return doRollback(target, { rebuild: false });
}

/* ────────────────────────── 入口 ────────────────────────── */

try {
  if (has('--list') || (!has('--to') && !has('--last') && !has('--undo'))) {
    printList();
  } else if (has('--undo')) {
    await doUndo();
  } else {
    const spec = has('--last') ? 'last' : val('--to');
    if (!spec) { console.error('✗ --to 后面要跟版本号，例如 --to 1.1.0'); process.exit(2); }
    const target = pickTarget(spec);
    const r = await doRollback(target, { dryRun: has('--dry-run'), rebuild: has('--rebuild') });
    process.exit(r && r.dryRun ? 0 : 0);
  }
} catch (e) {
  console.error('\n[rollback] ✗ ' + String(e?.message || e));
  process.exit(1);
}
