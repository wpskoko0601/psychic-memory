/**
 * 指纹 / 版本号 —— 备份去重与「版本回退」共用的底座
 *
 * 【为什么单独抽出来】
 *   两件事本来各写一份，很快就对不上：
 *     ① backup.mjs 判「内容变了没」（变了才建新快照）；
 *     ② version.mjs 判「这次更新是不是真的改了东西」（改了才 +1 版本号）。
 *   判据必须**完全一致** —— 否则会出现「备份说没变、版本说变了」这种自相矛盾，
 *   回退时按版本号找不到对应快照。
 *
 * 【版本号唯一真源】`ui/VERSION`（纯文本一行，如 `1.1.0`）。
 *   为什么放 ui/ 下而不是项目根：备份快照复制的是 ui/ 整棵，VERSION 必须跟着快照走 ——
 *   回退到 1.0.3 时，恢复出来的 VERSION 也必须是 1.0.3，而不是「当前版本 + 旧代码」。
 *   package.json 的 version 由 version.mjs 单向同步（只写不读，避免两个真源打架）。
 *
 * 【语义化版本】主.次.补丁 = MAJOR.MINOR.PATCH
 *   补丁 = 修 bug / 改文案 / 调参数（不改变用法）—— 自动步进用这档
 *   次   = 加功能（向后兼容）—— 手动 `--bump minor`
 *   主   = 不兼容改动 / 大重构 —— 手动 `--bump major`
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/** ui/ 目录（本文件在 ui/scripts/lib/ 下 ⇒ 上两级） */
export const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 参与「源码指纹」的范围：真正决定「恢复出来能跑成什么样」的东西。
 *  刻意**不含** dist/publish/deploy-src（派生自这里 + 构建配置，产物由 artifactFingerprint 覆盖）、
 *  reports（每次自检都往里写新报告）、engine-data（调度器运行时状态，一直在动）。 */
export const HASH_INCLUDE = [
  'src', 'scripts', 'server', 'engine-runtime',
  'index.html', 'package.json', 'package-lock.json',
  'tsconfig.json', 'vite.config.ts', 'vitest.config.ts', 'engine.config.json'
];
/** 指纹计算里跳过的目录名（可再生 / 每次运行都变） */
export const HASH_SKIP = new Set([
  'node_modules', '.git', '.vite', '_cache', 'reports', 'engine-data', '__pycache__',
  'logs'   // 跑一次就变，属于运行产物不是源码
]);

/** 需要按**前缀**跳过的名字（精确匹配抓不到，因为尾巴带角色名）。
 *
 *  `_verify_work` / `_verify_work_order` / `_verify_work_timing` …… 是各层自检把整个
 *  数据库复制一份做篡改测试的工作区（单个 40~130MB，跑完就废），名字后缀各不相同。
 *  它们落在 `src/` 下而 `src` 在指纹范围内，于是：
 *    · 跑自检 → 指纹变（多出这堆目录）；
 *    · 删自检残留 → 指纹又变。
 *  两头都在动 = `--auto` 每次都判「源码已变」，白升一个补丁号，
 *  而版本号是回退的唯一把手（2026-10-27 实测：自检+清理一轮后 --check 立刻报指纹不一致）。
 *  备份侧早就挡了 `_verify_work`（backup.mjs 的 excluded），指纹侧漏了同一类。 */
export const HASH_SKIP_PREFIX = [
  '_verify_work', '_verify_tmp', '__pycache__', '.pytest_cache'
];

/** 项目根（`D:\量化系统`）—— ui 是它的子目录。
 *  【为什么版本机制要管项目根】用户要的是「更新失败随时能回退」。
 *  只回退 ui/ 的话，Python 数据层（src/quant、scripts/、config.yaml）改坏了根本退不回去 ——
 *  而日常更新经常是两边一起改。所以快照里多存一份 `_root/`，回退时一起覆盖。
 *  ⚠️ 只收**代码与配置**，不收 data/（数据库）、logs/（日志）、ui/_cache（行情与运行时缓存）、
 *     reports/（报告）—— 那些不是"改坏了的代码"，退回去反而丢数据。 */
export const ROOT_INCLUDE = [
  'src', 'scripts', 'tests',
  'config.yaml', 'config.example.yaml',
  'auto_daily.bat', 'pytest.ini', 'requirements.txt'
];

/** 项目根路径 */
export function projectRoot(root = UI_ROOT) {
  return path.resolve(root, '..');
}

/** 构建时间戳。规范化掉之后，「一个字没改、重跑一次构建」不会被误判成内容变化。 */
export const BUILD_STAMP_RE = /构建\s*\d{4}年\d{1,2}月\d{1,2}日\s*\d{1,2}:\d{2}/g;

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/** 目录树并入哈希：按名字排序 + 「路径 + 内容」一起算，防「只改名不改内容」被判相同。 */
function hashTreeInto(root, h, rel = '') {
  const walk = (dir, r0) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of ents) {
      if (HASH_SKIP.has(ent.name)) continue;
      if (HASH_SKIP_PREFIX.some((p) => ent.name.startsWith(p))) continue;
      const full = path.join(dir, ent.name);
      const r = r0 + '/' + ent.name;
      if (ent.isDirectory()) walk(full, r);
      else if (ent.isFile()) {
        try { h.update('F ' + r + ' ' + sha256File(full) + '\n'); } catch { /* 读不到就跳过，不因单个文件让整次操作失败 */ }
      }
    }
  };
  walk(root, rel);
}

/** 源码树指纹（不含构建产物）——**构建之前**就能算，口径与"内容是否变了"一致。
 *  含两块：ui 前端（HASH_INCLUDE）+ 项目根 Python 层（ROOT_INCLUDE，前缀 `@root/` 区分同名目录）。 */
export function sourceFingerprint(root = UI_ROOT) {
  const h = crypto.createHash('sha256');
  for (const item of HASH_INCLUDE) {
    const p = path.join(root, item);
    if (!fs.existsSync(p)) continue;
    if (fs.statSync(p).isDirectory()) hashTreeInto(p, h, item);
    else {
      try { h.update('F ' + item + ' ' + sha256File(p) + '\n'); } catch { /* 同上 */ }
    }
  }
  const proj = projectRoot(root);
  for (const item of ROOT_INCLUDE) {
    const p = path.join(proj, item);
    if (!fs.existsSync(p)) continue;
    if (fs.statSync(p).isDirectory()) hashTreeInto(p, h, '@root/' + item);
    else {
      try { h.update('F @root/' + item + ' ' + sha256File(p) + '\n'); } catch { /* 同上 */ }
    }
  }
  return h.digest('hex');
}

/** 单文件版指纹（页脚构建戳已规范化）。产物不存在时返回 'none'。 */
export function artifactFingerprint(root = UI_ROOT) {
  const single = path.join(root, 'dist', '合纵量化终端-单文件版.html');
  if (!fs.existsSync(single)) return 'none';
  const html = fs.readFileSync(single, 'utf8').replace(BUILD_STAMP_RE, '构建 <TS>');
  return crypto.createHash('sha256').update(html).digest('hex');
}

/** 综合指纹 = 源码树 + 产物。备份去重用这个。 */
export function contentFingerprint(root = UI_ROOT) {
  const source = sourceFingerprint(root);
  const artifact = artifactFingerprint(root);
  return {
    contentHash: crypto.createHash('sha256').update(source + '|' + artifact).digest('hex'),
    sourceHash: source,
    artifactHash: artifact
  };
}

/* ────────────────────────── 版本号 ────────────────────────── */

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseVersion(v) {
  const m = SEMVER_RE.exec(String(v || '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function formatVersion(o) {
  return `${o.major}.${o.minor}.${o.patch}`;
}

/** 升版本：kind = patch | minor | major */
export function bumpVersion(ver, kind = 'patch') {
  const p = parseVersion(ver);
  if (!p) throw new Error('版本号格式非法（要 MAJOR.MINOR.PATCH）：' + ver);
  if (kind === 'major') return `${p.major + 1}.0.0`;
  if (kind === 'minor') return `${p.major}.${p.minor + 1}.0`;
  if (kind === 'patch') return `${p.major}.${p.minor}.${p.patch + 1}`;
  throw new Error('未知的升级档位：' + kind + '（只支持 patch/minor/major）');
}

export function versionFile(root = UI_ROOT) {
  return path.join(root, 'VERSION');
}

/** 读当前版本。文件不存在 = 本机制上线前的历史状态 ⇒ 返回 null（调用方决定怎么补）。 */
export function readVersion(root = UI_ROOT) {
  const p = versionFile(root);
  if (!fs.existsSync(p)) return null;
  const v = fs.readFileSync(p, 'utf8').trim().split(/\s+/)[0];
  return parseVersion(v) ? v : null;
}

/** 写版本：同时同步 package.json（单向，package.json 不是真源）。 */
export function writeVersion(root, ver) {
  const p = parseVersion(ver);
  if (!p) throw new Error('拒绝写入非法版本号：' + ver);
  fs.writeFileSync(versionFile(root), ver + '\n', 'utf8');
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw);
    pkg.version = ver;
    /* 保持 2 空格缩进（与原文件一致），末尾换行 —— 避免每次都产生无意义的整文件 diff */
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }
  return ver;
}

/* ────────────────────────── 快照命名 ────────────────────────── */

/** 快照 / 单文件版命名：`snapshot-v1.1.0-20261026-135500`
 *  为什么把版本号塞进**文件名**而不是只写在 latest.json 里：
 *  回退时要能在资源管理器里一眼看出「哪几份能退回哪个版本」，不用打开 JSON。
 *  兼容旧命名 `snapshot-20261026-135500`（无版本号）⇒ 必须能解析出来，否则老快照回退不了。 */
export function snapshotName(version, stamp) {
  return 'snapshot-v' + version + '-' + stamp;
}
export function singleFileName(version, stamp) {
  return 'singlefile-v' + version + '-' + stamp + '.html';
}

/** 解析快照名 ⇒ { version|null, stamp } ；不是本脚本的命名则返回 null。 */
export function parseSnapshotName(name) {
  let m = /^snapshot-v(\d+\.\d+\.\d+)-(\d{8}-\d{6})$/.exec(name);
  if (m) return { version: m[1], stamp: m[2], legacy: false };
  m = /^snapshot-(\d{8}-\d{6})$/.exec(name);
  if (m) return { version: null, stamp: m[1], legacy: true };
  return null;
}
export function parseSingleFileName(name) {
  let m = /^singlefile-v(\d+\.\d+\.\d+)-(\d{8}-\d{6})\.html$/.exec(name);
  if (m) return { version: m[1], stamp: m[2], legacy: false };
  m = /^singlefile-(\d{8}-\d{6})\.html$/.exec(name);
  if (m) return { version: null, stamp: m[1], legacy: true };
  return null;
}

/** 时间戳口径（与 backup.mjs 的 ts() 完全一致） */
export function stampNow(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

export function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/* ────────────────────────── 备份目录定位 ────────────────────────── */

/** 解析备份根目录：环境变量 > D:\workbuddy智选股备份 > 项目同级兜底。
 *  backup / rollback / version 三个脚本必须用**同一个**根，
 *  否则会出现「备份说存在、回退找不到」这种最难查的错。 */
export function resolveBackupRoot(root = UI_ROOT) {
  const fromEnv = process.env.SS_BACKUP_ROOT;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  const preferred = 'D:\\workbuddy智选股备份';
  const drive = path.parse(preferred).root;
  if (fs.existsSync(drive)) return preferred;
  return path.resolve(root, '..', 'stock-scanner-backups');
}
