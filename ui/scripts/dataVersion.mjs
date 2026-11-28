/**
 * 数据文件版本化写入 —— **不覆盖**，保留最近 KEEP 份。
 *
 * 【为什么要有它】
 *   2026-10-09 `_cache/oos-trades.json` 被 `probe-oos.mjs` 重跑**静默覆盖**（147,199 → 105,130 笔），
 *   引用它的报告（`reports/oos-20261001041821.md` / `FACTOR-REGISTRY.md` / `PROJECT-HANDOVER.md`）
 *   一夜之间成了**孤证**；更糟的是旧版**永久丢失**（备份不含 `_cache/`，2026-10-01 归档里只剩 long-kline）。
 *   2026-10-12 补了 `DATA-LEDGER.json` 登记本 + `audit A20`（守「变了必须留痕」）——
 *   但那是**事后记账**：能告诉你「变了」，**救不回那个版本**。
 *   本模块补的是**事前**那一半：每次写入落一个**带版本号的新文件**，旧版原地留着。
 *
 * 【保留策略】保留份数机制与 `scripts/backup.mjs` **同款**（甲方 2026-10-14 卡1 指定）：
 *   · 默认保留最近 **3** 份（环境变量 `SS_DATA_KEEP` 可覆盖）
 *   · 删除前校验下限 **3**，低于下限按 3 执行并**显式告警**（不许静默删光）
 *   · 每个被裁掉的版本**逐条打印**，不静默
 *
 * 【裁剪方式与 backup.mjs 的**差异**（必须写清，免得后人以为这里写错了）】
 *   · `backup.mjs` 备份的是**不可重建的产物**（源码快照 / 单文件版）⇒ 一律送回收站，绝不永久删。
 *   · 本模块管的是 `_cache/` 里的**逐笔数据快照**——跑一遍脚本就能重建（代价是算力与样本），
 *     且 `_cache/` 本身在 `.gitignore`（不入库、非交付物）。
 *   ⇒ 裁剪默认**永久删除**：否则"只留 3 份"只是把文件从 `_cache/` 搬进回收站，
 *     **体积一点没控住**（且实测在 Windows 上 `spawnSync powershell` 常 EBUSY 直接失败，
 *     失败后"留着"= KEEP 形同虚设）。
 *   ⇒ 需要可还原时设 `SS_DATA_KEEP_RECYCLE=1` 走回收站（慢，且回收站会涨）。
 *
 * 【短名不变 ⇒ 既有脚本不必改】
 *   短名 `_cache/oos-trades.json` 仍然存在，内容 = 最新版快照的**逐字节副本**（md5 与版本文件一致，
 *   登记本 / `audit A20` 拿它比笔数时不会打架）。
 *   ⇒ 读短名 = 读最新（行为与从前一致）；要**钉住某一版**才用 `readVersioned(rel, { version })`
 *     或环境变量 `SS_DATA_VERSION='20261009-095158'`。
 *   ⇒ `readVersioned()` 会把**实际用的版本**吐回来，调用方应把它打进报告 ——
 *     「旧结论标注基于哪版数据」从此是自动的，不靠人记。
 *
 * 【用法】
 *   写：`writeVersioned('_cache/oos-trades.json', { t, split, cols, rows })`
 *   读：`const { data, version } = readVersioned('_cache/oos-trades.json')`
 *   列：`listVersions('_cache/oos-trades.json')` → 新→旧
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 项目根 —— 相对本文件解析（比硬编码盘符稳，可换机） */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 保留份数下限（与 backup.mjs 的 KEEP_MIN 同值同义：防环境变量把人删光） */
export const DATA_KEEP_MIN = 3;
/** 默认保留份数 */
const DATA_KEEP_DEFAULT = 3;

/** 解析保留份数：环境变量 > 默认 3；非法或低于下限 ⇒ 按下限并在 stdout 显式告警 */
export function dataKeep() {
  const raw = Number(process.env.SS_DATA_KEEP);
  if (!Number.isFinite(raw) || raw < DATA_KEEP_MIN) {
    if (process.env.SS_DATA_KEEP !== undefined) {
      console.warn('[dataVersion] ⚠️ SS_DATA_KEEP=' + String(process.env.SS_DATA_KEEP) +
        ' 低于下限 ' + DATA_KEEP_MIN + '（或非法）⇒ 本次按保留 ' + DATA_KEEP_MIN + ' 份执行');
    }
    return DATA_KEEP_MIN;
  }
  return Math.floor(raw);
}

/**
 * 裁掉一个超期的版本快照。
 * 默认**永久删除**（理由见文件头「裁剪方式与 backup.mjs 的差异」）；
 * 设 `SS_DATA_KEEP_RECYCLE=1` 时改送回收站（可还原）。
 * @returns {'delete'|'recycle'}
 */
/**
 * 送 Windows 回收站（可还原）。**仅在 `SS_DATA_KEEP_RECYCLE=1` 时走这条路**。
 * 实现与 `scripts/backup.mjs` 的 `toRecycleBin` 同一手法（PS 5.1 默认已加载 Microsoft.VisualBasic，
 * 无需 Add-Type；运行时编译 .NET 被安全策略禁止）。
 * ⚠️ 实测 Windows 上 `spawnSync powershell` 常 EBUSY（node 跑 node 时尤甚，见 trial-ledger.mjs 尾部注释）
 *    ⇒ 只作可选路径，**不能当默认**（默认永久删，理由见文件头）。
 */
function toRecycleBin(target) {
  const p = path.resolve(target);
  if (!fs.existsSync(p)) return;
  const isDir = fs.statSync(p).isDirectory();
  const lit = "'" + p.replace(/'/g, "''") + "'";
  const call = isDir
    ? '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(' + lit + ",'OnlyErrorDialogs','SendToRecycleBin')"
    : '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(' + lit + ",'OnlyErrorDialogs','SendToRecycleBin')";
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', call], {
    stdio: 'pipe',
    timeout: 60000,
    windowsHide: true
  });
}

/**
 * 裁掉一个超期的版本快照。
 * 默认**永久删除**（理由见文件头「裁剪方式与 backup.mjs 的差异」）；
 * 设 `SS_DATA_KEEP_RECYCLE=1` 时改送回收站（可还原）。
 * @returns {'delete'|'recycle'}
 */
function pruneOne(p) {
  if (process.env.SS_DATA_KEEP_RECYCLE === '1') {
    toRecycleBin(p);
    return 'recycle';
  }
  fs.rmSync(p, { force: true });
  return 'delete';
}

/** 版本戳：本地时间 `YYYYMMDD-HHmmss`（可读、可直接按字典序排序） */
export function versionStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) +
    '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function abs(rel, root) {
  return path.isAbsolute(rel) ? rel : path.join(root || ROOT, rel);
}

/** `_cache/oos-trades.json` + `20261014-120000` → `<root>/_cache/oos-trades.v20261014-120000.json`
 *  （root 由调用方给，默认仓库根；2026-10-26 #26：注释里的旧绝对路径已删，免得被当成真路径抄走） */
export function versionedPath(rel, version, root) {
  const a = abs(rel, root);
  const dir = path.dirname(a);
  const base = path.basename(a).replace(/\.json$/i, '');
  return path.join(dir, base + '.v' + version + '.json');
}

/** 目录内匹配的版本文件正则（只认 `<base>.v<戳>.json`，绝不匹配短名/别的数据） */
function versionRe(rel) {
  const base = path.basename(rel).replace(/\.json$/i, '');
  return new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.v(\\d{8}-\\d{6})\\.json$');
}

/** 列出版本快照，**新 → 旧**（按版本戳字符串降序，戳本身可排序） */
export function listVersions(rel, root) {
  const a = abs(rel, root);
  const dir = path.dirname(a);
  if (!fs.existsSync(dir)) return [];
  const re = versionRe(rel);
  return fs.readdirSync(dir)
    .map((f) => {
      const m = re.exec(f);
      if (!m) return null;
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      return { version: m[1], path: full, size: st.size, mtime: st.mtimeMs };
    })
    .filter(Boolean)
    .sort((x, y) => (x.version < y.version ? 1 : x.version > y.version ? -1 : 0));
}

/** 最新版本文件；没有版本快照时返回 null（兼容"还没版本化过"的旧目录） */
export function latestVersion(rel, root) {
  return listVersions(rel, root)[0] || null;
}

/**
 * 读数据。
 * @param {string} rel            相对路径（如 `_cache/oos-trades.json`）
 * @param {object} [opts]
 * @param {string} [opts.version] 钉住某版（如 `'20261009-095158'`）；省略则看 env `SS_DATA_VERSION`，再省略=最新
 * @param {string} [opts.root]    根目录覆盖（默认项目根）
 * @returns {{ data:any, version:string, path:string, source:'version'|'shortname' }}
 *
 * 解析顺序：显式 version > env SS_DATA_VERSION > 最新版本快照 > 短名。
 * ⇒ 还没版本化的老数据仍能读（source='shortname'，version=''），**不会因为本模块而把老脚本读崩**。
 */
export function readVersioned(rel, opts = {}) {
  const root = opts.root || ROOT;
  const wanted = opts.version || process.env.SS_DATA_VERSION || '';
  const parse = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

  if (wanted) {
    const p = versionedPath(rel, wanted, root);
    if (!fs.existsSync(p)) {
      const have = listVersions(rel, root).map((v) => v.version);
      throw new Error('[dataVersion] 找不到版本 ' + wanted + '（' + rel + '）；现有版本：' +
        (have.length ? have.join(', ') : '无'));
    }
    return { data: parse(p), version: wanted, path: p, source: 'version' };
  }

  const latest = latestVersion(rel, root);
  if (latest) return { data: parse(latest.path), version: latest.version, path: latest.path, source: 'version' };

  const short = abs(rel, root);
  if (!fs.existsSync(short)) {
    throw new Error('[dataVersion] 既无版本快照也无短名文件：' + short);
  }
  return { data: parse(short), version: '', path: short, source: 'shortname' };
}

/**
 * 版本化写入：落**新**版本文件（绝不覆盖旧版）+ 刷新短名副本 + 按 KEEP 裁剪。
 * @returns {{ version:string, versionPath:string, shortPath:string, kept:string[], pruned:string[], keep:number, recycled:string[] }}
 */
export function writeVersioned(rel, data, opts = {}) {
  const root = opts.root || ROOT;
  const keep = Number.isFinite(opts.keep) ? Math.max(DATA_KEEP_MIN, Math.floor(opts.keep)) : dataKeep();
  const version = opts.version || versionStamp();
  const vPath = versionedPath(rel, version, root);
  const shortPath = abs(rel, root);
  fs.mkdirSync(path.dirname(vPath), { recursive: true });

  const text = JSON.stringify(data);
  fs.writeFileSync(vPath, text, 'utf8'); // ① 版本快照（**新文件**，绝不覆盖旧版）
  /* ② 短名副本（与版本快照逐字节同内容 ⇒ md5 一致，`audit A20` 拿它比笔数不会打架）
   * ⚠️ 内容相同时**跳过重写**：否则「回填历史版本」这种不该改动现状的操作，会把短名 mtime 刷成"现在"，
   *    而项目里已有按 mtime 判新旧的用法（见 MEMORY「恢复内容 ≠ 恢复时间」）⇒ 会制造假警报。 */
  const prevText = fs.existsSync(shortPath) ? fs.readFileSync(shortPath, 'utf8') : null;
  if (prevText !== text) fs.writeFileSync(shortPath, text, 'utf8');

  /* ③ 裁剪：只动 `.v*` 快照，**绝不碰短名** */
  const all = listVersions(rel, root);
  const kept = all.slice(0, keep);
  const pruned = all.slice(keep);
  const recycled = [];
  const prunedHow = [];
  for (const old of pruned) {
    try {
      const how = pruneOne(old.path);
      recycled.push(old.version);
      prunedHow.push(old.version + ':' + how);
      console.log('[dataVersion] 裁剪旧版 ' + old.version + '（' + how + '）');
    } catch (e) {
      // 裁剪失败 ⇒ 留着（不静默丢）。打一行告警，不中断写入。
      console.warn('[dataVersion] ⚠️ 裁剪旧版 ' + old.version + ' 失败，已保留：' + String(e).slice(0, 100));
    }
  }
  return {
    version,
    versionPath: vPath,
    shortPath,
    kept: kept.map((v) => v.version),
    pruned: pruned.map((v) => v.version),
    /** ⚠️ 语义 = **成功裁掉的版本**（默认永久删；`SS_DATA_KEEP_RECYCLE=1` 时才是送回收站）。
     *  字段名沿用旧称，实际删除方式看 `prunedHow`。 */
    recycled,
    /** 每个被裁版本 + 实际删除方式，如 ['20261009-095158:delete'] */
    prunedHow,
    keep
  };
}

/** 给人看的版本摘要（报告脚注用） */
export function describeVersion(rel, root) {
  const vs = listVersions(rel, root);
  if (!vs.length) return rel + '：尚无版本快照（读短名）';
  return rel + '：最新 v' + vs[0].version + '，共 ' + vs.length + ' 版（' +
    vs.map((v) => v.version).join(' / ') + '）';
}

/* ══════════════ CLI（直接跑本文件时生效；被 import 时不执行） ══════════════
 * 列版本：  node scripts/dataVersion.mjs
 * 回填历史版本：node scripts/dataVersion.mjs --backfill _cache/oos-trades.json
 *   —— 把**当前短名文件**按它自己的 mtime 落成一个历史版本快照。
 *      用途：给"版本化之前就存在"的数据补上第一个版本（如 oos-trades 的 2026-10-09 那版），
 *      让后续重跑产生的版本能跟它并存、可对比。幂等（同戳已存在则跳过）。
 */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  /** 已登记在 `DATA-LEDGER.json` 里、受 `audit A28` 管的数据文件 */
  const GUARDED = ['_cache/oos-trades.json', '_cache/entry-trades.json', '_cache/crosscheck-input.json'];
  const argv = process.argv.slice(2);
  if (argv[0] === '--backfill') {
    const rel = argv[1];
    if (!rel) {
      console.error('用法：node scripts/dataVersion.mjs --backfill <相对路径>');
      process.exit(2);
    }
    const absP = path.join(ROOT, rel);
    if (!fs.existsSync(absP)) {
      console.error('文件不存在：' + absP);
      process.exit(2);
    }
    const st = fs.statSync(absP);
    const version = versionStamp(new Date(st.mtimeMs));
    if (listVersions(rel).some((v) => v.version === version)) {
      console.log('已存在同戳版本 v' + version + '（幂等跳过）');
    } else {
      const data = JSON.parse(fs.readFileSync(absP, 'utf8'));
      const w = writeVersioned(rel, data, { version });
      /* 回填的语义是「**加一个历史版本文件**」，不该改动现状 ⇒ 把短名的时间戳还原回去
       * （writeVersioned 对内容相同的短名已跳过重写，这里再兜一道，防将来改坏了）。 */
      fs.utimesSync(absP, st.atime, st.mtime);
      console.log('回填历史版本：' + path.relative(ROOT, w.versionPath).replace(/\\/g, '/') +
        '　（按文件 mtime ' + new Date(st.mtimeMs).toISOString() + '）');
      console.log('现有版本：' + w.kept.join(' / ') + '（保留 ' + w.keep + ' 版）');
    }
  } else {
    for (const rel of (argv.length ? argv : GUARDED)) console.log(describeVersion(rel));
  }
}
