/**
 * 版本号管理：查看 / 步进 / 校验 / 打标签
 *
 * 【用户要求】「以后的每一次更新都要有版本号，保证更新失败随时可以回退。」
 *   ⇒ 版本号不是给人看的装饰，它必须和**一个能恢复回来的快照**一一对应。
 *   所以本脚本只管版本号本身，快照由 backup.mjs 落、回退由 rollback.mjs 做，
 *   三者通过 `ui/VERSION` 与备份目录的 `versions.json` 索引对上。
 *
 * 【用法】
 *   node scripts/version.mjs                  # 看当前版本 + 各处一致性（= --show）
 *   node scripts/version.mjs --auto           # 源码指纹变了才 +1 补丁号（构建链自动调用）
 *   node scripts/version.mjs --bump patch     # 手动 +1 补丁号
 *   node scripts/version.mjs --bump minor     # 加功能
 *   node scripts/version.mjs --bump major     # 不兼容改动
 *   node scripts/version.mjs --set 1.4.2      # 直接指定（只用于纠正写错）
 *   node scripts/version.mjs --check          # 只校验，不一致退出码 1（构建链闸门用）
 *   node scripts/version.mjs --tag            # 给当前版本打 git tag（辅助锚点）
 *
 * 【为什么 --auto 是"指纹变了才步进"而不是"每次都步进"】
 *   构建链一天可能跑十几次（自检、验证、重跑），每次都 +1 会让版本号失去意义 ——
 *   1.1.3 和 1.1.11 其实是同一份代码。判据用源码树指纹：
 *   真改了代码才升，纯重跑不升。
 *   ⚠️ 指纹**不含** dist（构建产物），所以能在构建之前算出来 —— 页脚才带得上新版本号。
 *
 * 【退出码】0 正常；1 = --check 发现「红」项；2 = 用法错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  UI_ROOT, readVersion, writeVersion, bumpVersion, parseVersion, formatVersion,
  sourceFingerprint, artifactFingerprint, readJsonSafe, versionFile
} from './lib/fingerprint.mjs';

const ROOT = UI_ROOT;
const STATE_FILE = path.join(ROOT, '.version-state.json');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');
const DIST_SINGLE = path.join(ROOT, 'dist', '合纵量化终端-单文件版.html');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };

const log = (s = '') => console.log(s);
const pad2 = (n) => String(n).padStart(2, '0');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ────────────────────────── CHANGELOG 维护 ────────────────────────── */

/* 自动步进如果不写 CHANGELOG，「每版都有记录」这条规矩第一天就会破。
   所以 --bump 会：把「未发布」段里已有的内容搬到新版本号下；
   没有内容就留一行待补充提示 —— 宁可留空也不许没记录。 */
function updateChangelog(newVer) {
  let md;
  if (fs.existsSync(CHANGELOG)) {
    md = fs.readFileSync(CHANGELOG, 'utf8');
  } else {
    md = '# 版本变更记录\n\n## [未发布]\n\n';
  }
  /* 已经有这个版本块（重复步进 / 手工补过）⇒ 不重复插入 */
  if (new RegExp('^## \\[' + esc(newVer) + '\\]', 'm').test(md)) {
    return { changed: false, reason: 'CHANGELOG 里已有 ' + newVer + ' 块' };
  }
  const m = /^(## \[未发布\][^\n]*\n)([\s\S]*?)(?=^## \[|\Z)/m.exec(md);
  let body = '';
  let rest = md;
  if (m) {
    body = m[2].trim();
    rest = md.slice(0, m.index) + '__PENDING__' + '\n\n' + md.slice(m.index + m[0].length);
  } else {
    rest = md.replace(/\s*$/, '\n\n') + '__PENDING__' + '\n\n';
  }
  if (!body || body === '（当前正在改、还没升版本的内容写在这里；`version.mjs --bump` 时会把它归到新版本号下。）') {
    body = '- （本节由 `version.mjs --bump` 自动创建，请补充：改了什么 / 为什么改 / 怎么验证）';
  }
  /* 新版块插在「未发布」下面、旧版本上面 —— 版本倒序排列 */
  const pending = '## [未发布]\n\n（当前正在改、还没升版本的内容写在这里；`version.mjs --bump` 时会把它归到新版本号下。）\n\n';
  const block = '## [' + newVer + '] — ' + today() + '\n\n' + body + '\n\n';
  const out = rest.replace('__PENDING__', pending + block);
  fs.writeFileSync(CHANGELOG, out, 'utf8');
  return { changed: true, moved: body.length };
}

/* ────────────────────────── 状态文件 ────────────────────────── */

/* .version-state.json 记「上次步进时的源码指纹」。
   为什么不用 git 或 mtime：mtime 会被复制/解压/checkout 改掉；
   git 在未提交状态下算不出"工作区指纹"。源码树哈希是唯一在构建前就能算、且稳定的判据。 */
function readState() { return readJsonSafe(STATE_FILE); }
function writeState(obj) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function currentOr(err = '未找到 ui/VERSION，且本脚本不能凭空猜一个版本号') {
  const v = readVersion(ROOT);
  if (!v) {
    console.error('[version] ✗ ' + err);
    console.error('[version]   首次使用请执行：node scripts/version.mjs --set 1.0.0');
    process.exit(2);
  }
  return v;
}

/* ────────────────────────── 各动作 ────────────────────────── */

function doAuto() {
  const cur = currentOr();
  const fp = sourceFingerprint(ROOT);
  const st = readState();
  if (!st || !st.sourceHash) {
    writeState({ version: cur, sourceHash: fp, at: new Date().toISOString(), note: '首次建立基线，不步进版本' });
    log('[version] 已建立指纹基线：v' + cur + '（source ' + fp.slice(0, 12) + '…）—— 本次不步进');
    return { version: cur, bumped: false };
  }
  if (st.sourceHash === fp) {
    log('[version] 源码未变（source ' + fp.slice(0, 12) + '… 与上次相同）⇒ 不步进版本，仍为 v' + cur);
    return { version: cur, bumped: false };
  }
  /* 内容真变了：+1 补丁号 */
  const next = bumpVersion(cur, 'patch');
  writeVersion(ROOT, next);
  const cl = updateChangelog(next);
  /* ⚠️ 必须**重新算**指纹，不能用上面那个 fp —— `writeVersion` 会把新版本号写进
   * package.json，而 package.json 在指纹范围内。若存的是步进前的 fp，
   * 下次 `--auto` 必然又判"源码已变"再 +1 ⇒ **每次构建都升一版**，
   * 版本号一天涨十个，回退语义彻底失效（2026-10-26 实测抓到：1.1.2 之后立刻又判变了）。 */
  writeState({ version: next, sourceHash: sourceFingerprint(ROOT), at: new Date().toISOString(), auto: true });
  log('[version] 源码已变 ⇒ 版本 ' + cur + ' → **' + next + '**'
    + (cl.changed ? '（已建 CHANGELOG 条目，记得补写说明）' : ''));
  return { version: next, bumped: true, from: cur };
}

function doBump(kind) {
  const cur = currentOr();
  const next = bumpVersion(cur, kind);
  writeVersion(ROOT, next);
  const cl = updateChangelog(next);
  writeState({ ...(readState() || {}), version: next, sourceHash: sourceFingerprint(ROOT), at: new Date().toISOString(), auto: false });
  log('[version] ' + cur + ' → **' + next + '**（' + kind + '）');
  if (cl.changed) log('[version] 已在 CHANGELOG.md 建条目 —— 请补写「改了什么 / 怎么验证」');
  return { from: cur, version: next };
}

function doSet(v) {
  if (!parseVersion(v)) { console.error('[version] ✗ 版本号格式要 MAJOR.MINOR.PATCH，例如 1.2.0：' + v); process.exit(2); }
  const cur = readVersion(ROOT);
  writeVersion(ROOT, v);
  writeState({ ...(readState() || {}), version: v, sourceHash: sourceFingerprint(ROOT), at: new Date().toISOString(), auto: false });
  log('[version] 版本 ' + (cur || '(无)') + ' → **' + v + '**（手动指定）');
  return { from: cur, version: v };
}

/** 一致性校验 —— 这是"保证回退可用"的关键闸门。
 *  只查版本号本身没用：必须查「产物页脚里的版本 == VERSION 文件」，
 *  否则会出现「VERSION 升到 1.1.1、线上跑的还是 1.1.0 构建出来的旧产物」这种
 *  ——版本号写了、但对应不到东西，回退时按 1.1.1 找不到真实内容。 */
function doCheck({ quiet = false } = {}) {
  const rows = [];
  const ver = readVersion(ROOT);
  const push = (level, name, detail) => rows.push({ level, name, detail });

  if (!ver) {
    push('bad', 'VERSION 文件', '不存在或格式非法（' + versionFile(ROOT) + '）');
  } else {
    push('ok', 'VERSION 文件', 'v' + ver);
  }

  /* package.json 必须与 VERSION 一致 —— 工具链（npm / vite）读的是它 */
  const pkg = readJsonSafe(path.join(ROOT, 'package.json'));
  if (!pkg) push('bad', 'package.json', '读不到');
  else if (!ver) push('warn', 'package.json', 'version ' + pkg.version + '（VERSION 缺失，无法比对）');
  else if (pkg.version === ver) push('ok', 'package.json', 'v' + pkg.version + '（与 VERSION 一致）');
  else push('bad', 'package.json', 'version=' + pkg.version + ' ≠ VERSION=' + ver + '（跑 version.mjs --set ' + ver + ' 同步）');

  /* 产物页脚 —— 只在产物存在时查；不存在是"还没构建"，不是错 */
  if (!fs.existsSync(DIST_SINGLE)) {
    push('warn', '产物页脚', 'dist 单文件版不存在（还没构建，跳过）');
  } else if (!ver) {
    push('warn', '产物页脚', 'VERSION 缺失，无法比对');
  } else {
    const html = fs.readFileSync(DIST_SINGLE, 'utf8');
    const ts = /构建\s*(\d{4}年\d{1,2}月\d{1,2}日\s*\d{1,2}:\d{2})/.exec(html);
    const hit = new RegExp('v' + esc(ver) + '\\b').test(html);
    const anyVer = /v(\d+\.\d+\.\d+)/.exec(html);
    if (hit) push('ok', '产物页脚', 'v' + ver + (ts ? ' · 构建 ' + ts[1] : ''));
    else if (anyVer) push('bad', '产物页脚', '页脚是 v' + anyVer[1] + '，不是 v' + ver + ' ⇒ **产物是旧版本构建的，重跑构建**');
    else push('warn', '产物页脚', '产物里找不到版本号 —— 本机制上线前的旧产物，重新构建即可');
  }

  /* 备份索引 —— 备份落后于源码属于正常中间态（改完还没备份），只提示 */
  const bkRoot = process.env.SS_BACKUP_ROOT ? path.resolve(process.env.SS_BACKUP_ROOT) : 'D:\\workbuddy智选股备份';
  const latest = readJsonSafe(path.join(bkRoot, 'latest.json'));
  if (latest && latest.version) {
    if (latest.version === ver) push('ok', '最新备份', 'v' + latest.version + '（' + (latest.snapshotDir ? path.basename(latest.snapshotDir) : '?') + '）');
    else push('warn', '最新备份', '备份是 v' + latest.version + '，源码是 v' + ver + ' ⇒ 还没给这一版留还原点（跑 npm run backup）');
  } else {
    push('warn', '最新备份', '备份目录无版本记录（旧备份或还没备份）');
  }

  /* 源码与产物是否同源 —— 改了代码没重建，页脚版本会"看起来对"但其实内容旧 */
  const fp = sourceFingerprint(ROOT);
  const st = readState();
  if (st && st.sourceHash && st.sourceHash !== fp) {
    push('warn', '源码指纹', '与上次步进时不同 ⇒ 有未纳入版本的改动（构建链会自动 +1 补丁号）');
  } else if (st && st.sourceHash) {
    push('ok', '源码指纹', fp.slice(0, 12) + '…（与 v' + (st.version || ver) + ' 步进时一致）');
  }

  if (!quiet) {
    log('');
    log('版本一致性检查');
    log('─'.repeat(60));
    const mark = { ok: '✓', warn: '!', bad: '✗' };
    for (const r of rows) log('  ' + mark[r.level] + ' ' + r.name.padEnd(14, ' ') + r.detail);
    log('─'.repeat(60));
  }
  const bad = rows.filter((r) => r.level === 'bad');
  const warn = rows.filter((r) => r.level === 'warn');
  if (!quiet) {
    log(bad.length ? '  ⇒ ✗ ' + bad.length + ' 项不一致，**先修再发布**' : '  ⇒ ✓ 版本一致' + (warn.length ? '（' + warn.length + ' 项提示）' : ''));
  }
  return { ok: bad.length === 0, rows, bad, warn, version: ver };
}

function doTag() {
  const ver = currentOr();
  const tag = 'v' + ver;
  try {
    const exists = execFileSync('git', ['tag', '-l', tag], { cwd: ROOT, encoding: 'utf8' }).trim();
    if (exists) { log('[version] tag ' + tag + ' 已存在，跳过'); return { tag, created: false }; }
    /* 注意：tag 指向 HEAD，**不含未提交的工作区改动**。
       所以它是"辅助锚点"（便于对照哪次提交对应哪版），真正的内容回退靠备份快照。 */
    execFileSync('git', ['tag', '-a', tag, '-m', '版本 ' + ver + '（' + today() + '）'], { cwd: ROOT, stdio: 'pipe' });
    log('[version] ✓ 已打 tag ' + tag + '（指向当前 HEAD；未提交改动不在 tag 内）');
    return { tag, created: true };
  } catch (e) {
    log('[version] ⚠️ 打 tag 失败（不影响版本号本身）：' + String(e?.message || e).slice(0, 160));
    return { tag, created: false, error: true };
  }
}

function doShow() {
  const ver = readVersion(ROOT);
  const st = readState();
  const bkRoot = process.env.SS_BACKUP_ROOT ? path.resolve(process.env.SS_BACKUP_ROOT) : 'D:\\workbuddy智选股备份';
  const latest = readJsonSafe(path.join(bkRoot, 'latest.json'));
  const chk = doCheck({ quiet: true });

  log('');
  log('合纵量化终端 · 版本');
  log('─'.repeat(60));
  log('  当前版本   : ' + (ver ? 'v' + ver : '（未建立，跑 --set 1.0.0）'));
  log('  源码指纹   : ' + (st?.sourceHash ? st.sourceHash.slice(0, 16) + '…' : '（无）'));
  log('  产物指纹   : ' + artifactFingerprint(ROOT).slice(0, 16) + '…');
  log('  最新备份   : ' + (latest ? 'v' + (latest.version || '?') + ' · ' + (latest.snapshotDir ? path.basename(latest.snapshotDir) : '?') : '（无）'));
  log('  备份目录   : ' + bkRoot);
  log('─'.repeat(60));
  const mark = { ok: '✓', warn: '!', bad: '✗' };
  for (const r of chk.rows) log('  ' + mark[r.level] + ' ' + r.name.padEnd(14, ' ') + r.detail);
  log('─'.repeat(60));
  log('  能退到哪版 : node scripts/rollback.mjs --list');
  log('  退回上一版 : node scripts/rollback.mjs --last');
  log('');
  return chk;
}

/* ────────────────────────── 入口 ────────────────────────── */

export { doCheck, doAuto, readVersion };

/* 只有「直接运行」才执行 CLI；被 selfcheck / build-ready import 时不能擅自 process.exit ——
   否则 import 方还没跑完就被这一句杀掉（顶层 exit 是隐形炸弹）。 */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const mode = has('--check') ? 'check'
    : has('--auto') ? 'auto'
    : has('--bump') ? 'bump'
    : has('--set') ? 'set'
    : has('--tag') ? 'tag'
    : 'show';

  let rc = 0;
  if (mode === 'check') {
    rc = doCheck().ok ? 0 : 1;
  } else if (mode === 'auto') {
    doAuto();
  } else if (mode === 'bump') {
    const kind = val('--bump') || 'patch';
    if (!['patch', 'minor', 'major'].includes(kind)) { console.error('[version] ✗ --bump 只接受 patch|minor|major'); process.exit(2); }
    doBump(kind);
    if (has('--tag')) doTag();
  } else if (mode === 'set') {
    const v = val('--set');
    if (!v) { console.error('[version] ✗ --set 后面要跟版本号'); process.exit(2); }
    doSet(v);
    if (has('--tag')) doTag();
  } else if (mode === 'tag') {
    doTag();
  } else {
    const r = doShow();
    rc = r.ok ? 0 : 1;
  }
  process.exit(rc);
}
