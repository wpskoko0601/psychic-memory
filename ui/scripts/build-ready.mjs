/**
 * 构建链：一条命令跑到「待发布」
 *
 * 【它解决什么】
 *   原来这条链是**断的**，而且断在一个不会自己暴露的地方：
 *     `npm run release` = 构建 + 单文件版 + 备份 + audit，
 *     **但不含「把产物拷进 publish/ 与 deploy-src/publish/」这一步**。
 *   于是「源码改了 → 产物生成了 → 发布目录还是旧的」这条链能一路"通过"，
 *   直到有人肉发现 —— 2026-10-08 就栽过一次（连着对旧产物做了一串"实测通过"）。
 *   项目文档里这一步一直是**手写的**（PROJECT-HANDOVER：「要发给别人时把单文件版
 *   复制到 publish\index.html 再重新发布」）⇒ 靠人记，就会漏。本脚本把它收进链里。
 *
 * 【跑到哪为止】跑到「**待发布**」为止，**绝不发布**。
 *   发布 = 覆盖线上分享链接，属甲方按钮（E2）。本脚本一个字都不碰部署接口。
 *
 * 【步骤】
 *   ⓪¾ 版本步进（scripts/version.mjs --auto）—— 源码指纹变了才 +1 补丁号；
 *      **必须在构建之前**，否则产物页脚的版本号是旧的
 *   ⓪ 类型检查（tsc --noEmit）—— vite build 不做类型检查，类型错了照样构建成功
 *   ⓪½ 单元测试（vitest run）—— 类型对不代表算得对：指标/蜡烛结构的机器判据（卡127）
 *   ① 构建（clean-assets + vite build）
 *   ② 内联成单文件（scripts/inline.mjs）
 *   ③ 同步到两处发布目录（publish/ 与 deploy-src/publish/）
 *   ④ 闸门：产物新鲜度（scripts/probe-artifact.mjs，退出码必须 0）
 *   ⑤ 闸门：巡检断言（scripts/audit.mjs，退出码必须 0）
 *   ⑤½ 闸门：版本一致性（scripts/version.mjs --check）—— VERSION / package.json /
 *      产物页脚三处必须同一个版本号，否则「版本号写了但对应不到东西」，回退抓瞎
 *   ⑥ 备份（scripts/backup.mjs）—— **放在闸门之后**，别把坏产物备份进去；
 *      快照名带版本号，versions.json 建「版本 ↔ 快照」索引供 rollback.mjs 用
 *   ⑦ 打印「待发布」摘要（版本 / 字节 / md5 三处 / 构建戳 / 线上现值对比）
 *
 * 【跑法】
 *   node scripts/build-ready.mjs              # 全链
 *   node scripts/build-ready.mjs --no-build   # 已构建过：只做同步 + 双闸门 + 备份
 *   node scripts/build-ready.mjs --no-backup  # 不落备份快照
 *
 * 【退出码】0 = 已备到「待发布」；非 0 = 链断（哪一步断的会打印出来，且不再往下走）。
 *
 * ⚠️ 本文件**不得**出现任何部署 / 发布调用（audit B33 守着）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist', '合纵量化终端-单文件版.html');
/** 发布目录（两处都要同步，少一处就会出现「线上是旧的、本地是新的」） */
const COPIES = [
  path.join(ROOT, 'publish', 'index.html'),
  path.join(ROOT, 'deploy-src', 'publish', 'index.html')
];
const ONLINE = 'https://stockscope-85624.app.workbuddy.host/';

const argv = process.argv.slice(2);
const NO_BUILD = argv.includes('--no-build');
const NO_BACKUP = argv.includes('--no-backup');

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
const md5File = (p) => md5(fs.readFileSync(p));
const log = (s) => console.log(s);

/**
 * 跑一个子命令并**继承输出**（看得见进度）。
 * ⚠️ 必须用异步 spawn：本机（WorkBuddy 沙箱）`spawnSync` 恒 EBUSY
 *    —— 表现为「整条链最后一步莫名失败、连错误都不打印」，2026-10-12 踩过。
 */
function run(label, args, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, args, { cwd: ROOT, stdio: 'inherit', ...opts });
    p.on('error', (e) => {
      console.error(`[build-ready] ${label} 起不来：${e && e.message}`);
      resolve(1);
    });
    p.on('close', (code) => {
      resolve({ code: code ?? 1, ms: Date.now() - t0 });
    });
  });
}

/** 闸门：退出码必须 0，否则整链停在这里 */
async function gate(label, script, args = []) {
  log(`\n── 闸门：${label} ─────────────────────────────`);
  const r = await run(label, [path.join(ROOT, 'scripts', script), ...args]);
  if (r.code !== 0) {
    console.error(`\n[build-ready] ✗ ${label} 不过（退出码 ${r.code}）⇒ 链到此为止，**不要发布**。`);
    process.exit(r.code);
  }
  log(`   ✓ ${label} 通过（${(r.ms / 1000).toFixed(1)}s）`);
}

/** 取线上当前页面的字节与 md5（拿不到不算失败，只标「取不到」） */
function onlineStat() {
  return new Promise((resolve) => {
    const req = https.get(ONLINE, { timeout: 8000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve({ ok: false, why: 'HTTP ' + res.statusCode });
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ ok: true, bytes: buf.length, md5: md5(buf) });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, why: '超时' }); });
    req.on('error', (e) => resolve({ ok: false, why: String(e && e.message).slice(0, 60) }));
  });
}

/* ────────────────────────── 构建锁 ──────────────────────────
 * 为什么要有：2026-10-20 卡102 打回 —— 甲方在构建窗口里访问 8090，读到半截产物，
 * 页面只剩一张卡、五格只剩两格半。写端原子化（③ tmp+rename）是根治，
 * 但**构建期间的 dist/index.html 本身就是中间态**（vite 先清后写），所以再加一把锁：
 * 锁在位时 proxy.mjs 不跟盘抢，直接用上一份完整产物（见 server/proxy.mjs readIndex）。
 * 锁必须保证「进程怎么死都不留」——exit + 三个信号都清。 */
const LOCK = path.join(ROOT, '_cache', '.build.lock');
function writeLock(step) {
  try {
    fs.mkdirSync(path.dirname(LOCK), { recursive: true });
    fs.writeFileSync(
      LOCK,
      JSON.stringify({ pid: process.pid, step, startedAt: new Date().toISOString(), since: Date.now() })
    );
  } catch {
    /* 锁写不进去不阻断构建 */
  }
}
function clearLock() {
  try {
    fs.unlinkSync(LOCK);
  } catch {
    /* 本来就没有 */
  }
}
process.on('exit', clearLock);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    log(`\n[build-ready] 收到 ${sig} —— 清锁退出（产物可能停在中间态，页面会自动降级到旧版）`);
    clearLock();
    process.exit(130);
  });
}

/* ────────────────────────── 主流程 ────────────────────────── */
const t0 = Date.now();
log('╔══════════════════════════════════════════════╗');
log('║  合纵量化 · 构建链 → 跑到「待发布」（不发布）  ║');
log('╚══════════════════════════════════════════════╝');
writeLock('start');

if (!NO_BUILD) {
  /* ⓪¾ 版本步进 —— **必须在构建之前**。
   *  页脚要把版本号烧进产物（`v1.1.0 · 构建 …`），构建完再升版本，
   *  产物页脚就会停在旧版本号上，⑤½ 的校验会当场抓住。
   *  判据是源码树指纹：真改了代码才 +1 补丁号，纯重跑不升（否则版本号一天涨十个）。 */
  log('\n── ⓪¾ 版本号（源码变了才 +1 补丁号）───────────');
  const vr = await run('version', [path.join(ROOT, 'scripts', 'version.mjs'), '--auto']);
  if (vr.code !== 0) {
    console.error(`\n[build-ready] ✗ 版本步进失败（退出码 ${vr.code}）⇒ 链到此为止。`);
    process.exit(vr.code);
  }

  /* ⓪ 类型检查 —— vite build 不查类型，跳过它等于放行"能构建但类型是错的"产物 */
  log('\n── ⓪ 类型检查（tsc --noEmit）───────────────────');
  const tc = await run('typecheck', [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit']);
  if (tc.code !== 0) {
    console.error(`\n[build-ready] ✗ 类型检查不过（退出码 ${tc.code}）⇒ 链到此为止。`);
    process.exit(tc.code);
  }
  log(`   ✓ 类型检查通过（${(tc.ms / 1000).toFixed(1)}s）`);

  /* ⓪½ 单元测试 —— 与类型检查同理：tsc 只保「类型没写错」，
     保不住「数学算错了」（MA 窗口漏减、MACD 柱没乘 2、蜡烛 OHLC 顺序反、未来函数）。
     2026-10-23 卡127 起：指标管道有 50 条断言，跑一次 4s。 */
  log('\n── ⓪½ 单元测试（vitest run）───────────────────');
  const ut = await run('unit-test', [path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run']);
  if (ut.code !== 0) {
    console.error(`\n[build-ready] ✗ 单元测试不过（退出码 ${ut.code}）⇒ 链到此为止，**不要发布**。`);
    process.exit(ut.code);
  }
  log(`   ✓ 单元测试通过（${(ut.ms / 1000).toFixed(1)}s）`);

  /* ① 构建 */
  log('\n── ① 构建（clean-assets + vite build）──────────');
  writeLock('build');
  const clean = await run('clean-assets', [path.join(ROOT, 'scripts', 'clean-assets.mjs')]);
  if (clean.code !== 0) { console.error('\n[build-ready] ✗ 清理 dist/assets 失败'); process.exit(clean.code); }
  const b = await run('vite build', [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build']);
  if (b.code !== 0) { console.error(`\n[build-ready] ✗ 构建失败（退出码 ${b.code}）`); process.exit(b.code); }
  log(`   ✓ 构建完成（${(b.ms / 1000).toFixed(1)}s）`);

  /* ② 内联单文件 */
  log('\n── ② 内联成单文件 ─────────────────────────────');
  writeLock('inline');
  const inl = await run('inline', [path.join(ROOT, 'scripts', 'inline.mjs')]);
  if (inl.code !== 0) { console.error(`\n[build-ready] ✗ 内联失败（退出码 ${inl.code}）`); process.exit(inl.code); }
} else {
  log('\n（--no-build：跳过 ⓪①②，直接用现有 dist 产物）');
}

if (!fs.existsSync(DIST)) {
  console.error('\n[build-ready] ✗ 找不到单文件产物：' + DIST + '\n  先不带 --no-build 跑一次。');
  process.exit(1);
}

/* ③ 同步到两处发布目录 —— 这一步原来是手工的，是本脚本存在的理由
 * ⚠️ 必须**原子替换**：copyFileSync 直接盖写会留一个复制窗口，2MB 文件在这个窗口里
 *    被读到的就是半截（2026-10-20 卡102 打回的根因）。tmp + rename 之后，
 *    读端要么看到完整旧版、要么看到完整新版，没有第三种。 */
log('\n── ③ 同步到发布目录（原子替换）────────────────');
writeLock('sync');
const distBuf = fs.readFileSync(DIST);
for (const dst of COPIES) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = path.join(path.dirname(dst), '.' + path.basename(dst) + '.tmp-' + process.pid);
  fs.writeFileSync(tmp, distBuf);
  fs.renameSync(tmp, dst); // 同盘 rename：NTFS 上是原子替换
  log('   → ' + dst);
}

/* ③¼ 服务端代码同步到发布目录（2026-11-06 新增）
 *
 * 【为什么要这一步】`ui/deploy-src/` **整个被 .gitignore 忽略**（.gitignore:100）
 *   ⇒ 它是**构建产物**，不靠 git 同步。
 *   而 `build-ready` 的 COPIES **只同步两个 index.html** ⇒ **`server/proxy.mjs` 永远停在
 *   手工拷贝那天**。实查：线上的 `deploy-src/server/proxy.mjs` 是 **11-02 的拷贝**，
 *   与 `ui/server/proxy.mjs` 差 **552 行** ⇒ 我这些天对 proxy 的所有改动
 *   （路由收紧 / 限频 / 字段白名单 / engine 状态投影 / 安全头…）**一次都没上线**。
 *   ⇒ 「本地产物已修、线上没生效」的根因就在这儿，不是漏了哪一步。
 *
 * 【同步范围】只同步 `server/` 下的 .mjs（当前只有 proxy.mjs）。
 *   ⚠️ **不碰 `deploy-src/package.json`** —— 它是平台专用的（"hongluobo-deploy"、零依赖、
 *      `start: node server/proxy.mjs`），被前端的 package.json 覆盖会直接部署失败。
 * ⚠️ 同样**不碰 `caiyuan-data/`** —— 那份由日更的 `scripts/export_online_data.py` 负责同步
 *      （数据侧与代码侧两个节奏，别混在一起）。
 */
log('\n── ③¼ 服务端代码同步到发布目录 ──────────────────');
{
  const srcServer = path.join(ROOT, 'server');
  const dstServer = path.join(ROOT, 'deploy-src', 'server');
  if (!fs.existsSync(srcServer)) {
    console.error('   ⚠ 找不到 server/ 目录，跳过服务端同步');
  } else {
    fs.mkdirSync(dstServer, { recursive: true });
    let n = 0;
    for (const name of fs.readdirSync(srcServer)) {
      if (!name.endsWith('.mjs')) continue;
      const s = path.join(srcServer, name);
      const d = path.join(dstServer, name);
      const sb = fs.readFileSync(s);
      /* 内容相同就别写（免得每次构建都动 deploy-src 的 mtime，触发无谓的重部署） */
      if (fs.existsSync(d) && fs.readFileSync(d).equals(sb)) continue;
      const tmp = path.join(dstServer, '.' + name + '.tmp-' + process.pid);
      fs.writeFileSync(tmp, sb);
      fs.renameSync(tmp, d);
      log('   → ' + d + '（' + sb.length + ' B）');
      n++;
    }
    if (n === 0) log('   （与服务端源一致，无需更新）');
  }
}

/* ③½ 数据版本登记 —— 构建收尾、过闸门之前，给「结论依赖的数据」记一笔笔数+哈希。
 *
 * 为什么放在闸门之前：audit 的 A20 拿「当前笔数 vs 账本最后一条」判
 * 「数据被改了但没登记」。登记放在审计之后，就永远只能用旧账去比新数据 ⇒ 必红。
 * 登记放在这里，A20 核的是「这次构建用的数据」与账本一致 —— 那才是要保的东西。
 * 失败不阻断（账本是留痕能力，不是构建正确性的前提），但要在日志里说出来。 */
if (!NO_BUILD) {
  log('\n── ③½ 数据版本登记（data-ledger）──────────────');
  const dl = await run('data-ledger', [path.join(ROOT, 'scripts', 'data-ledger.mjs')]);
  if (dl.code !== 0) {
    console.error(`\n[build-ready] ⚠️ 数据登记失败（退出码 ${dl.code}）—— 构建继续，但本次数据变更没有留痕。`);
  }
}

/* ③¾ 缓存闸 —— 与 ③½ 同理：放在闸门**之前**，让本次构建与备份面对的是已经瘦过的树。
 * 为什么非阻断：缓存删不掉多半是"有进程占着"（探针浏览器/引擎正在写），
 *   那是暂时状态，不该让一次正常构建停在"清缓存失败"上；但要在日志里说出来。 */
if (!NO_BUILD) {
  log('\n── ③¾ 缓存闸（ui/_cache + data/ 保留规则）─────');
  const pr = await run('cache-prune', [path.join(ROOT, 'scripts', 'cache-prune.mjs'), '--apply']);
  if (pr.code !== 0) {
    console.error(`\n[build-ready] ⚠️ 缓存没清干净（退出码 ${pr.code}）—— 构建继续；下次巡检会再试。`);
  }
}

/* ④⑤ 双闸门 */
await gate('产物新鲜度（probe-artifact）', 'probe-artifact.mjs');
await gate('巡检断言（audit）', 'audit.mjs');

/* ④⑤½ 【2026-11-04 加】巡检总闸也进发布路径 ——
 *   起因：甲方连抓两次「一个说东一个说西」，我回头查才发现**巡检总闸（9 项）压根不在发布链路上**：
 *   我天天跑的 `npm run ready` 只带 audit（P0 级）+ 产物新鲜度，
 *   而 **probe-risk 从 2026-11-02（本金口径改 20 万那天）起就红着** ——
 *   红了两天没人知道，因为我跑的那套根本不含它（"门禁全绿"是另一套门禁给的错觉）。
 *   ⇒ 现在把剩下 7 项行为巡检也变成**发布前置**：红了 ⇒ 链到此为止 ⇒ **发不出去**。
 *   跳过 artifact / audit（上面两道闸刚跑过，重复跑没意义）。 */
await gate('巡检总闸（check-all 7 项行为巡检）', 'check-all.mjs', ['--skip=artifact', '--skip=audit']);

/* ⑤½ 版本一致性 —— 放在备份**之前**：备份要拿版本号命名快照，
 *     版本号还没跟产物对上就备份，等于给错版本建还原点（回退时找不到真身）。
 *     ⚠️ --no-build 时跳过：没重建，页脚必然还是旧版本号，查了必红。 */
if (!NO_BUILD) {
  await gate('版本一致性（version --check）', 'version.mjs', ['--check']);
}

/* ⑥ 备份（在闸门之后：坏产物不该进快照） */
if (!NO_BACKUP) {
  log('\n── ⑥ 备份 ─────────────────────────────────────');
  const bk = await run('backup', [path.join(ROOT, 'scripts', 'backup.mjs')]);
  if (bk.code !== 0) {
    console.error(`\n[build-ready] ⚠️ 备份失败（退出码 ${bk.code}）—— 产物本身已就绪，但快照没落。`);
    log('   （备份失败不阻断「待发布」，但要在巡检登记里记一笔）');
  }
} else {
  log('\n（--no-backup：跳过 ⑥）');
}

/* ⑦ 摘要 */
const distMd5 = md5(distBuf);
/* ⚠️ 2026-10-20：原来只认「构建」后第一串非空白字符 —— 卡102 的体检面板正文里
   出现了「…没进构建。」这句话，于是抠到的是 JSX 片段而不是页脚时间戳。
   改成必须匹配日期时间格式，正文里再出现「构建」也不会串。 */
const stampM = distBuf.toString('utf8').match(/构建\s*(\d{4}年\d{1,2}月\d{1,2}日\s*\d{2}:\d{2})/);
const same = COPIES.every((p) => md5File(p) === distMd5);

log('\n── ⑦ 待发布摘要 ───────────────────────────────');
log('  产物     : dist/合纵量化终端-单文件版.html');
let appVer = '?';
try { appVer = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch { /* 没版本文件就显示 ? */ }
log('  版本     : v' + appVer + '  （回退：node scripts/rollback.mjs --list）');
log('  字节     : ' + distBuf.length.toLocaleString('en-US'));
log('  md5      : ' + distMd5);
log('  构建戳   : ' + (stampM ? stampM[1] : '（产物里没抠到构建戳）'));
log('  三处一致 : ' + (same ? '✓ 是（dist / publish / deploy-src·publish）' : '✗ **不一致，别发布**'));
for (const p of COPIES) log('            ' + md5File(p) + '  ' + p.replace(ROOT + path.sep, ''));

const on = await onlineStat();
if (on.ok) {
  log('  线上现值 : ' + on.bytes.toLocaleString('en-US') + ' 字节 · ' + on.md5);
  log('            ⇒ ' + (on.md5 === distMd5
    ? '与本地**相同**（线上已是最新，无需再推）'
    : '与本地**不同**（线上是旧版，等甲方一句话推送）'));
} else {
  log('  线上现值 : 取不到（' + on.why + '）—— 不阻断，发布前会再确认');
}

const bad = !same;
log('\n' + (bad
  ? '[build-ready] ✗ 三处产物不一致 —— 不要发布，先查 ③ 那步。'
  : '[build-ready] ✓ 已备到「待发布」。**线上未更新** —— 发布按钮在甲方手里。'));
log('  全链耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
clearLock();
log('  （构建锁已释放 —— 8090 从这会儿起读到的都是完整产物）');
process.exit(bad ? 1 : 0);
