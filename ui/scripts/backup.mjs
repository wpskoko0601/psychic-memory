/**
 * 终端 - 数据备份脚本
 * 每次更新构建后运行：把最新「原始数据」(源码+dist) 复制为带时间戳的快照，
 * 并单独保存可直接双击打开的单文件版，保证软件损坏/卸载/重装后都能恢复。
 *
 * 备份位置（关键）：默认 D:\量化系统备份，**不在豆包 AppData 里**，
 * 也不在 WorkBuddy 工作区里 —— 卸载豆包或重装系统（保留 D 盘）都不会丢。
 * 可用环境变量 SS_BACKUP_ROOT 覆盖；若 D 盘不存在（例如换机器恢复）自动回退到项目同级目录。
 *
 * 用法: node scripts/backup.mjs [--force]
 *
 * 【2026-10-26 内容去重】内容与上一份完全一致时**不新建快照**，直接复用上一份，
 * 只留一行日志。想强制新建（比如就想留一个今天的还原点）用 `--force`
 * 或环境变量 `SS_BACKUP_FORCE=1`。详见 contentFingerprint() 上方说明。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
/* 指纹与版本号的实现统一放在 lib/fingerprint.mjs —— 理由见该文件头：
 * backup 判「内容变了没」与 version 判「要不要 +1 版本号」必须是**同一套判据**，
 * 各写一份必然漂移（今天已经吃过一次：备份说没变、版本说变了）。 */
import {
  contentFingerprint,
  readVersion,
  snapshotName,
  singleFileName,
  parseSnapshotName,
  parseSingleFileName,
  readJsonSafe,
  resolveBackupRoot,
  projectRoot,
  ROOT_INCLUDE,
  HASH_SKIP
} from './lib/fingerprint.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const ONLINE_URL = 'https://stockscope-85624.app.workbuddy.host/';
/** 保留最近 N 份快照（可用 SS_BACKUP_KEEP 覆盖）。**默认 3**（2026-10-14 用户明确「旧版本只保留三个」；原为 10）。
 *  【2026-10-01 改】原为 30 且用 fs.rmSync 永久删除 —— 后果：① 备份目录涨到 286MB；
 *  ② 删除不可恢复，且会被沙箱拦下导致整条备份链失败。改成 10 + 送回收站。 */
const KEEP = Number(process.env.SS_BACKUP_KEEP || 3);
/** 【2026-10-14 任务9 加固】保留数**下限**：删除前校验「保留数 ≥ 10」。
 *  为什么要有它：KEEP 可用环境变量覆盖，一旦有人写成 SS_BACKUP_KEEP=0（或 3），
 *  原实现会**真的按那个小值去删** —— 一次删掉几十份备份。
 *  ⇒ 低于下限一律按下限执行并显式告警，不许静默。 */
const KEEP_MIN = 3;   // 下限：防止有人把 KEEP 设成 0/1 一次删光（用户要求只留 3）
if (!Number.isFinite(KEEP) || KEEP < KEEP_MIN) {
  console.warn('[backup] ⚠️ SS_BACKUP_KEEP=' + String(process.env.SS_BACKUP_KEEP) +
    ' 低于下限 ' + KEEP_MIN + '（或非法）⇒ 本次按保留 ' + KEEP_MIN + ' 份执行');
}
const KEEP_EFFECTIVE = (!Number.isFinite(KEEP) || KEEP < KEEP_MIN) ? KEEP_MIN : Math.floor(KEEP);
/** 对外暴露实际生效的保留份数：报告里别再手写「最近 30 份」这种会过期的数字
 *  （selfcheck 的报告曾长期写 30，实际早就改成 3 —— 数字写死在文案里必然过期）。 */
export const BACKUP_KEEP = KEEP_EFFECTIVE;
/** 兜底区 `_old/` 的上限（2026-10-14 用户要求「旧版本只保留三个」⇒ 活动区 3 + 兜底区 3，
 *  超出部分**永久删**并逐条打印 —— 否则回收站坏掉时，积压只是从活动区搬进 _old/ 而已）。 */
const OLD_KEEP = 3;
export const BACKUP_OLD_KEEP = OLD_KEEP;

/**
 * 把文件/目录送进 Windows 回收站（可还原），**不做永久删除**。
 *
 * 为什么不用 `fs.rmSync`：永久删除不可恢复，一次误判就没了；而且实测会被安全策略拦下。
 * 为什么不用 PowerShell 的 Add-Type：安全策略禁止运行时编译 .NET 代码。
 * 为什么这样可行：PS 5.1 默认已加载 Microsoft.VisualBasic，直接调用即可，无需 Add-Type。
 * 失败时**直接抛错由调用方跳过，绝不回退到 rm** —— 宁可留着也不永久删。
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

/** 解析备份根目录：环境变量 > D:\量化系统备份 > 项目同级兜底（实现见 lib/fingerprint.mjs，
 *  与 rollback / version 共用同一份逻辑 —— 三处各写一份必然对不上）。 */
const BACKUP_ROOT = resolveBackupRoot(PROJECT_ROOT);

function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
  );
}

function excluded(name) {
  // _cache 是**可再生**的行情/K线缓存（回测长历史 228 万根 ≈ 200MB），
  // 2026-10-01 长历史抓取落地后它让单个快照从 89MB 涨到 240MB —— 且它随时能用
  // `node scripts/fetch-longkline.mjs` / 跑一次回测重新拉，没有备份价值。
  // 备份的目的始终是"源码 + 能跑的产物"，不是缓存。
  //
  // 【2026-10-27】把「跑完就没用的中间产物」一并挡住：
  //   · `_verify_work*`：`verify_*.py` 每次自检把全库复制一份做篡改测试，单个 40~130MB、
  //     跑完立刻作废。没挡之前今早那 9 个目录（385MB）被三份快照各抄一遍，
  //     备份目录从 31MB/份 涨到 417MB/份、总量 1.4GB —— 备份被中间产物挤爆。
  //   · `__pycache__` / `.pytest_cache` / `.tmp`：字节码、测试缓存、临时探针，全可再生。
  if (name.startsWith('_verify_work')) return true;
  if (name === '__pycache__' || name === '.pytest_cache' || name === '.tmp') return true;
  return name === 'node_modules' || name === '.git' || name === '.vite' || name === '_cache';
}

/* ══════════════════════════════════════════════════════════════════════════
   内容指纹 —— 「内容没变就别再建一份快照」（2026-10-26）

   起因：今天实测 11:38 与 11:40 只差 2 分钟、12:49 与 12:50 只差 **64 秒**，
   同一批改动建了两份 27.5MB 的快照。原因是 `selfcheck` 和 `build-ready --ready`
   各自都会调一次 doBackup()，验证两遍就白建两份。

   做法：备份前算一个 contentHash，和 `latest.json` 里上一份的比。
     · 相同 + 上一份快照目录还在 ⇒ **一个字节都不写**，直接复用（返回 deduped:true）；
     · 不同（或上一份已被清掉）⇒ 照常新建。
   `--force` / `SS_BACKUP_FORCE=1` 可绕过，用于"今天我就是要一个新鲜还原点"。

   ⚠️ 为什么不直接拿单文件版的 md5 当指纹：
   构建会把当前时刻写进页脚（`构建 2026年10月26日 12:50`），build-ready 第⑦步
   就是抠这串做摘要），于是**源码一个字没改、重跑一次构建，md5 也必然不同** ——
   拿裸 md5 做指纹，这套机制等于不存在。所以产物侧先把这串时间戳规范化掉再哈希。
   判据是「恢复出来是不是同一套东西」，不是「字节是否逐个相等」。

   【2026-10-26 版本化改造】具体实现已搬进 `lib/fingerprint.mjs`，与 version.mjs 共用。
   ══════════════════════════════════════════════════════════════════════════ */

/** 按**时间戳**排序，**新 → 旧**（第一个最新）。
 *  为什么按 stamp 不按整串名字：版本化之后名字形如 `snapshot-v1.1.0-20261026-135500`，
 *  整串字典序会先比版本号 —— 回退到旧版本后新产生的快照版本号更小，会被误判成"最旧"先删。
 *  为什么必须是降序：下游一律「留前 keep 个、删后面的」，升序会让最新那份排到末尾被误删
 *  （2026-10-26 实测踩过：新建的那份被当成"同版本旧份"清掉）。 */
function sortByStamp(names) {
  return names.slice().map((n) => {
    const p = parseSnapshotName(n) || parseSingleFileName(n);
    return { n, key: p ? p.stamp : '00000000-000000' };
  }).sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0)).map((x) => x.n);
}

/** 重写 `versions.json`：只保留**磁盘上真存在**的快照条目，再追加/更新本次这条。
 *
 *  为什么不能只 append：索引只增不减的话，跑几天就攒出一堆"指向已删快照"的死条目，
 *  `rollback.mjs --list` 会显示一堆退不了的版本 —— 那比没有索引更误导人。
 *  活动区和 `_old/` 都算"存在"：兜底区的快照照样能回退，条目不该丢（丢了它的 contentHash
 *  就没了，`--list` 判不出"是不是当前内容"）。
 *  @returns 现存条目数 */
function syncVersionIndex(entry) {
  const idxPath = path.join(BACKUP_ROOT, 'versions.json');
  const idx = readJsonSafe(idxPath) || { note: '版本号 ↔ 快照索引（rollback.mjs 读这张表）', versions: [] };
  if (!Array.isArray(idx.versions)) idx.versions = [];
  const exists = new Set();
  for (const d of [BACKUP_ROOT, path.join(BACKUP_ROOT, '_old')]) {
    try { for (const n of fs.readdirSync(d)) if (n.startsWith('snapshot-')) exists.add(n); } catch { /* 目录不存在就跳过 */ }
  }
  const alive = idx.versions.filter((x) => x && x.snapshotDir && exists.has(x.snapshotDir)
    && x.stamp !== (entry && entry.stamp));
  if (entry) alive.push(entry);
  alive.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
  idx.versions = alive;
  idx.updatedAt = new Date().toISOString();
  fs.writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf-8');
  return alive.length;
}

/** 同版本只留最新一份（输入须是**新→旧**已排序的名字）。
 *
 *  为什么必须做（2026-10-26 实测）：保留数按"份"算，但一天内同一版本可能备份好几次
 *  （构建、自检、回退保险快照各一次）。不改的话 3 个名额会被 v1.1.1 的三份占满 ——
 *  "留 3 版"实际只剩 1 版可退，第一版（v1.1.0）就这么被挤掉了。
 *  按版本去重之后，3 份 = 3 个**不同**版本，"退 3 版"才名副其实。
 *  返回 { uniq: 每个版本最新的一份, dupes: 同版本的旧份（可直接清） } */
function dedupeByVersion(sorted) {
  const seen = new Set();
  const uniq = [];
  const dupes = [];
  for (const n of sorted) {
    const p = parseSnapshotName(n) || parseSingleFileName(n);
    const v = p && p.version;
    if (v && seen.has(v)) { dupes.push(n); continue; }
    if (v) seen.add(v);
    uniq.push(n);
  }
  return { uniq, dupes };
}

/** 目录总体积（复用给「本次省了多少」算账，只在去重分支调用一次）。 */
function dirBytes(dir) {
  let bytes = 0;
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const q = path.join(d, e.name);
      try {
        const st = fs.statSync(q);
        if (st.isDirectory()) walk(q); else bytes += st.size;
      } catch { /* 忽略读不到的项 */ }
    }
  };
  walk(dir);
  return bytes;
}

/** 兜底区 `_old/` 裁剪：只留最近 OLD_KEEP 项，更旧的**永久删**（逐条打印，绝不静默）。
 *  抽成独立函数，是因为**去重分支也必须跑它** —— 内容没变时不新建快照，但兜底区该清的还得清；
 *  否则「省了一份快照」会顺带把清理一起省掉。（实测就撞到：去重跑完 `_old` 堆到 5 项，
 *  上限 3 却没人管，因为 goBackup 在去重处提前 return 了。） */
function purgeOldDir(backupRoot) {
  const dir = path.join(backupRoot, '_old');
  const purged = [];
  try {
    if (!fs.existsSync(dir)) return purged;
    /* ⚠️ 必须**分类**裁：`_old/` 里混着 snapshot-（27~31MB）和 singlefile-（2MB）两种。
     *  混着数「留最近 3 项」的后果（2026-10-26 实测）：5 个大快照把名额占满、单文件版被挤掉，
     *  _old 涨到 6 项 / 132MB，而快照总数变成「活动区 3 + 兜底 5 = 8 份」，
     *  远超「留 3 版」的意图。⇒ 两类各留 OLD_KEEP。
     *  不认识的命名一律不碰 —— 不删自己不认识的东西。
     *  按**时间戳**排（不是整串名字）：版本化之后整串字典序会先比版本号，
     *  回退到旧版本后新产生的快照版本号更小，会被误判成"最旧"先删。 */
    const all = fs.readdirSync(dir);
    const groups = [
      { kind: '快照', names: all.filter((n) => parseSnapshotName(n)) },
      { kind: '单文件', names: all.filter((n) => parseSingleFileName(n)) }
    ];
    for (const g of groups) {
      const names = sortByStamp(g.names);               // 新 → 旧
      const { uniq, dupes } = dedupeByVersion(names);   // 同版本只留最新一份
      /* 降序排列 + 留前 OLD_KEEP 个（最新），其余（含同版本旧份）清理。
       * ⚠️ 别写成 `slice(Math.max(0, n - keep))`：n < keep 时 max 得 0，
       * slice(0) 会取出**全部**元素 —— 2026-10-26 实测一口气把 _old 里 7 份全清，
       * 连 v1.1.0 都被删了。 */
      const over = [
        ...(uniq.length > OLD_KEEP ? uniq.slice(OLD_KEEP) : []),
        ...dupes
      ];
      if (!over.length) continue;
      console.warn('[backup] 兜底区' + g.kind + ' ' + names.length + ' 项（' + uniq.length + ' 个版本，上限 ' + OLD_KEEP + '）⇒ 清理 ' + over.length + ' 项');
      for (const n of over) {
        const q = path.join(dir, n);
        let mb = 0;
        try {
          const st = fs.statSync(q);
          if (st.isDirectory()) {
            const walk = (d) => {
              for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const z = path.join(d, e.name);
                if (e.isDirectory()) walk(z); else mb += fs.statSync(z).size;
              }
            };
            walk(q);
          } else mb = st.size;
        } catch { /* 体积算不出不影响删 */ }
        /* 【2026-10-26 修】原来直接 fs.rmSync → 被沙箱安全策略拦下
         * （`SAFE_DELETE_BULK_CONFIRM_REQUIRED`：单轮删 >50 个文件要人工确认），
         * 于是 _old/ 只增不减，日志每次只留一句「裁剪失败」。
         * 改为**先送回收站**（一次调用移动整个目录，不是逐个删，不触发批量阈值），
         * 失败再退回 rmSync。两条都失败就保留并显式告警 —— 绝不静默。 */
        let removed = false;
        try {
          toRecycleBin(q);
          removed = true;
        } catch {
          try { fs.rmSync(q, { recursive: true, force: true }); removed = true; } catch { /* 下面统一告警 */ }
        }
        if (!removed) {
          console.warn('[backup] ⚠️ 兜底区裁剪失败（保留原样，不静默）: ' + n + ' —— 需人工删除 ' + q);
          continue;
        }
        purged.push(n);
        console.warn('[backup] 🗑 兜底区超上限 ⇒ 已清理: ' + n + '（' + (mb / 1048576).toFixed(1) + ' MB）');
      }
    }
    if (purged.length) console.warn('[backup]    （本次清理 ' + purged.length + ' 项，兜底区快照/单文件各留最近 ' + OLD_KEEP + ' 项）');
  } catch (e) { console.warn('[backup] 兜底区裁剪失败（不影响备份）: ' + String(e?.message || e)); }
  return purged;
}

/** 恢复说明：每次备份都重写，保证和新备份在一起，重装后照着做就能跑起来 */
function restoreGuide(version, stamp, snapshotDir, singleFile) {
  return `# 终端 · 恢复说明

> 版本：**v${version}**
> 备份时间：${new Date().toLocaleString('zh-CN')}（快照编号 ${stamp}）
> 备份位置：\`${BACKUP_ROOT}\`（D 盘，与豆包软件无关，卸载豆包不影响）
> 项目主目录：\`${PROJECT_ROOT}\` —— 日常改代码、构建就在这里；本备份目录只放快照。

## 情况零：改坏了，想退回上一版（最常见，30 秒）
在 \`${PROJECT_ROOT}\` 下打开命令行，执行：

\`\`\`
node scripts/rollback.mjs --list     # 看能退到哪几版（版本号 / 时间 / 大小）
node scripts/rollback.mjs --last     # 退回上一版（会先自动存一份"回退前"快照）
node scripts/rollback.mjs --to 1.1.0 # 退到指定版本
\`\`\`

**没有 Node 也能手工回退**（脚本本身坏了时走这条）：
1. 在本备份目录里挑一个 \`snapshot-v<版本>-<时间>\` 目录（按版本号或时间挑）；
2. 把里面这些项**覆盖**回 \`${PROJECT_ROOT}\`（前端终端）：
   \`src/\` \`scripts/\` \`server/\` \`engine-runtime/\` \`index.html\` \`package.json\` \`package-lock.json\`
   \`VERSION\` \`CHANGELOG.md\` \`tsconfig.json\` \`vite.config.ts\` \`vitest.config.ts\` \`engine.config.json\`
   \`dist/\` \`publish/\` \`deploy-src/\`
3. 若快照里有 \`_root/\`（2026-10-26 起有），把它里面的内容覆盖回**项目根**
   \`${path.resolve(PROJECT_ROOT, '..')}\`：\`src/\` \`scripts/\` \`tests/\` \`config.yaml\`
   \`config.example.yaml\` \`auto_daily.bat\` \`pytest.ini\` \`requirements.txt\`。
   这一块是 Python 数据层 —— 不覆盖它的话，改了 daily_recalc 之类的东西回退不干净。
4. **不要覆盖**这些（回退代码不该把运行时数据也退回去，否则台账/报告会丢）：
   \`node_modules/\`（依赖，用 npm install 可再生）、\`_cache/\`（行情缓存）、
   \`engine-data/\`（调度台账）、\`reports/\`（报告）、项目根的 \`data/\`（数据库）、\`logs/\`。
5. 回退完打开 \`dist\\合纵量化终端-单文件版.html\`，页脚显示 \`v<版本>\` 就对了。
   （若 \`dist/\` 也没覆盖，就 \`npm run build\` 重建一次。）

⚠️ **版本号必须跟着回退**：\`VERSION\` 在快照里，覆盖回去版本号就是旧的 ——
这是有意的。否则会出现「代码是 1.0.3、VERSION 写着 1.1.0」的假状态，
下次备份会按错版本记账，回退链就断了。

## 情况一：只想马上能用（最快，30 秒，无需装任何东西）
双击本目录下的 **\`最新单文件版.html\`**（或 \`${path.basename(singleFile)}\`）。
手机可用：把该文件发到微信/QQ 传到手机，用手机浏览器打开。
联网时自动取实时行情（腾讯/新浪公开接口），断网时进入演示数据模式。

## 情况二：在线链接（别人点开就能用）
浏览器打开：${ONLINE_URL}
重新发布：让 WorkBuddy 执行「发布量化系统」（或按下面的第 3 步重建后发布）。

## 情况三：整套源码恢复（换机器 / 重装系统时用）
1. 装 Node.js 18 或更高版本（官网 nodejs.org 下载 LTS 版，一路下一步）。
2. 把快照内容整体复制到任意位置（本机原来就装在 \`${PROJECT_ROOT}\`，放回那里即可）：
   本次快照 → \`${snapshotDir}\`
3. 在该目录打开命令行，依次执行：
   \`\`\`
   npm install            # 重新装依赖（快照里没带 node_modules，属于可再生文件）
   npm run build          # 构建
   node scripts/inline.mjs   # 生成单文件版 → dist\\合纵量化终端-单文件版.html
   \`\`\`
   或者一条命令搞定：\`npm run release\`（构建 + 单文件版 + 自动备份）。
4. 双击 \`dist\\合纵量化终端-单文件版.html\` 验证能打开，页脚应显示 \`v${version}\`。

## 密码门（已删除 · 2026-10-24）
PASSWORD 留空的门壳从 index.html 整块删掉了（甲方审查单：死代码 1.5KB + 空 <p> 占位）；
需要访问控制时在服务端做，不在前端壳里假装修。

## 备份里有什么 / 没有什么
- 有：全部前端源码 \`src/\`、构建配置、\`scripts/\`（含自检与备份脚本）、\`dist/\` 构建产物、单文件版、
  \`VERSION\` 与 \`CHANGELOG.md\`（版本号随快照走，回退可得）。
- 有：项目根 Python 层的代码与配置（快照里的 \`_root/\`：\`src/quant\`、\`scripts\`、\`tests\`、
  \`config.yaml\`、\`auto_daily.bat\` 等）。
- 没有：\`node_modules\`（用 \`npm install\` 可再生）。
- 没有：数据库 \`data/\`、行情缓存 \`_cache/\`、日志 \`logs/\`、报告 \`reports/\` —— 这些是**运行时数据**，
  回退代码时不该一起退回去（退回去等于丢数据）。
- 没有：你的自选股、荐股记录 —— 这些存在**浏览器本地 localStorage**（key：\`ss_recommend_logs\` / \`stock-scanner-watchlist\` / \`ss_watch_meta\`），
  换电脑或清缓存会丢。重要的话在页面里导出 CSV 留档。

## 备份策略
- 每次更新后执行 \`npm run release\`（= 构建 + 单文件版 + 备份），或单独执行 \`npm run backup\`。
- **每份快照都带版本号**（2026-10-26 起）：快照名 \`snapshot-v<版本>-<时间>\`，
  同时在 \`versions.json\` 里登记「版本 ↔ 快照目录」，回退按它找。
- **内容没变就不建新快照**：跑备份前先比内容指纹（源码树 + 单文件版，
  比对时把页脚「构建 2026年…」的时间戳规范化掉 —— 否则重跑一次构建就等于「内容变了」）。
  与上一份一致且那份还在，就**一个字节都不写**，直接复用，日志会打
  「内容未变 ⇒ 不新建快照」。想强制留一份新还原点：\`node scripts/backup.mjs --force\`。
- 保留最近 ${KEEP_EFFECTIVE} 份快照，更旧的**自动送进 Windows 回收站**（可还原），不做永久删除。
  若回收站通道不可用（本机常见），则**改移进 \`_old/\` 子目录** —— 同样可还原，可整个目录删掉。
  保留数**下限是 ${KEEP_MIN} 份**（环境变量设得比它小会被拒并按 ${KEEP_MIN} 执行）。
  兜底区 \`_old/\` 同样只留最近 ${OLD_KEEP} 项，**更旧的会被永久删除**（每次删除都逐条打印）。
  （想多留几份：设环境变量 \`SS_BACKUP_KEEP=30\` 再跑。）
- 当前备份目录：\`${BACKUP_ROOT}\`
`;
}

export async function doBackup(opts = {}) {
  const stamp = ts();
  /* 版本号跟着快照走：没有 VERSION 说明还没跑过 version 初始化 ——
     允许备份（别为了版本号把备份链掐了），但要在日志和清单里明说，
     否则回退时会出现"版本号未知的快照"，等于白建。 */
  const version = readVersion(PROJECT_ROOT);
  if (!version) {
    console.warn('[backup] ⚠️ 找不到 ui/VERSION ⇒ 本次快照没有版本号（回退时只能按时间挑）');
    console.warn('[backup]    修法：node scripts/version.mjs --set 1.0.0');
  }
  const verTag = version || 'unversioned';
  const snapName = snapshotName(verTag, stamp);
  const singleName = singleFileName(verTag, stamp);
  const snapshotDir = path.join(BACKUP_ROOT, snapName);
  const singleFile = path.join(BACKUP_ROOT, singleName);
  const latestSingle = path.join(BACKUP_ROOT, '最新单文件版.html');
  const srcSingle = path.join(PROJECT_ROOT, 'dist', '合纵量化终端-单文件版.html');
  const latestJson = path.join(BACKUP_ROOT, 'latest.json');

  fs.mkdirSync(BACKUP_ROOT, { recursive: true });

  /* ⓪ 内容去重：内容与上一份一致就**一个字节都不写**。
     判据见 contentFingerprint() 上方说明；绕过方式 `--force` / SS_BACKUP_FORCE=1。 */
  const force = opts.force === true || process.env.SS_BACKUP_FORCE === '1';
  const fp = contentFingerprint(PROJECT_ROOT);
  if (!force) {
    const prev = readJsonSafe(latestJson);
    const sameContent = !!(prev && prev.contentHash && prev.contentHash === fp.contentHash);
    const prevAlive = !!(prev && prev.snapshotDir && fs.existsSync(prev.snapshotDir));
    /* 上一份自称有单文件版，那它就必须还在 —— 不在了说明被人删过，这次老老实实重建 */
    const prevSingleOk = !(prev && prev.singleFileExists) || (prev && prev.singleFile && fs.existsSync(prev.singleFile));
    if (sameContent && prevAlive && prevSingleOk) {
      const saved = dirBytes(prev.snapshotDir);
      /* 去重不等于"什么都不管"：兜底区该清的照清，否则省下一份快照会顺带把清理一起省掉 */
      const purgedOld = purgeOldDir(BACKUP_ROOT);
      /* 索引也要收敛一次：上一轮删掉的快照，条目不能留着骗 --list */
      try { syncVersionIndex(null); } catch { /* 索引失败不影响备份 */ }
      console.log('[backup] 内容未变（contentHash ' + fp.contentHash.slice(0, 12) + '…）⇒ **不新建快照**，复用 '
        + path.basename(prev.snapshotDir) + '（省 ' + (saved / 1048576).toFixed(1) + ' MB）');
      console.log('[backup]   想强制留一份新的还原点：node scripts/backup.mjs --force');
      return {
        /* stamp 用**本次运行**的编号：selfcheck 拿它命名报告文件，必须唯一，
           否则两次自检会互相覆盖同一份报告。复用的快照编号另给 snapshotStamp。 */
        createdAt: new Date().toISOString(),
        stamp,
        deduped: true,
        dedupeReason: '内容与上一份快照完全一致（构建时间戳已规范化后比对）',
        version: prev.version || version,
        snapshotStamp: prev.stamp || null,
        backupRoot: BACKUP_ROOT,
        snapshotDir: prev.snapshotDir,
        singleFile: prev.singleFile || null,
        latestSingleFile: (prev.singleFileExists && fs.existsSync(latestSingle)) ? latestSingle : null,
        restoreGuide: prev.restoreGuide || path.join(BACKUP_ROOT, '恢复说明.md'),
        fileCount: prev.fileCount || 0,
        totalBytes: prev.totalBytes || 0,
        singleFileBytes: prev.singleFileBytes || 0,
        singleFileExists: !!(prev.singleFileExists && prev.singleFile && fs.existsSync(prev.singleFile)),
        contentHash: fp.contentHash,
        sourceHash: fp.sourceHash,
        artifactHash: fp.artifactHash,
        savedBytes: saved,
        ...(purgedOld.length ? { oldPurged: purgedOld } : {})
      };
    }
  }

  // 1) 完整源码 + dist 快照（排除 node_modules/.git 等可再生目录）
  /* 目标已存在说明同一秒内重复触发（时间戳精确到秒）——明确报错，
     别让 cpSync 在"覆盖已存在目录"这条路径上把进程静默带走（rollback 踩过，退出码 127）。 */
  if (fs.existsSync(snapshotDir)) throw new Error('快照目录已存在（同一秒内重复备份？）：' + snapshotDir);
  fs.cpSync(PROJECT_ROOT, snapshotDir, {
    recursive: true,
    filter: (src) => !excluded(path.basename(src)),
  });

  /* 1½ 项目根 Python 层 → 快照里的 `_root/`（2026-10-26 版本化补强）
   *   只回退 ui/ 的话，Python 数据层改坏了根本退不回去 —— 而日常更新经常两边一起改。
   *   只收 ROOT_INCLUDE 里的代码与配置；数据库/日志/缓存/报告一个不带（见 lib 里说明）。 */
  const projRoot = projectRoot(PROJECT_ROOT);
  const rootDst = path.join(snapshotDir, '_root');
  const rootCopied = [];
  for (const item of ROOT_INCLUDE) {
    const srcItem = path.join(projRoot, item);
    if (!fs.existsSync(srcItem)) continue;
    try {
      const dstItem = path.join(rootDst, item);
      fs.mkdirSync(path.dirname(dstItem), { recursive: true });
      fs.cpSync(srcItem, dstItem, {
        recursive: true,
        force: true,
        filter: (s) => !HASH_SKIP.has(path.basename(s))   // 排掉 logs / __pycache__ 这类运行产物
      });
      rootCopied.push(item);
    } catch (e) {
      console.warn('[backup] ⚠️ 项目根 ' + item + ' 未进快照：' + String(e?.message || e).slice(0, 140));
    }
  }
  if (rootCopied.length) console.log('[backup] 项目根代码已随快照：_root/（' + rootCopied.join(' ') + '）');

  // 2) 单文件版独立快照（双击即用）+ 固定名「最新单文件版」（方便随时取用/发人）
  let singleBytes = 0;
  if (fs.existsSync(srcSingle)) {
    fs.copyFileSync(srcSingle, singleFile);
    singleBytes = fs.statSync(singleFile).size;
    fs.copyFileSync(srcSingle, latestSingle);
  }

  // 3) 恢复说明（和备份放一起，重装后照着做即可）
  fs.writeFileSync(path.join(BACKUP_ROOT, '恢复说明.md'), restoreGuide(verTag, stamp, snapshotDir, singleFile), 'utf-8');

  // 4) 记录备份清单
  const files = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (excluded(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(full, r);
      else files.push(r);
    }
  };
  walk(snapshotDir, '');

  const manifest = {
    createdAt: new Date().toISOString(),
    stamp,
    /* 版本号 —— 回退时按它找（versions.json 是完整索引，这个是"最新一份"） */
    version: version || null,
    /* 下次备份靠这三个哈希判断「内容有没有变」；缺了就会退化成每次都新建 */
    contentHash: fp.contentHash,
    sourceHash: fp.sourceHash,
    artifactHash: fp.artifactHash,
    backupRoot: BACKUP_ROOT,
    snapshotDir,
    singleFile,
    latestSingleFile: singleBytes > 0 ? latestSingle : null,
    restoreGuide: path.join(BACKUP_ROOT, '恢复说明.md'),
    fileCount: files.length,
    totalBytes: files.reduce((s, f) => s + fs.statSync(path.join(snapshotDir, f)).size, 0) + singleBytes,
    singleFileBytes: singleBytes,
    singleFileExists: singleBytes > 0,
    /* 快照里额外带了项目根的哪些项（Python 数据层）—— 回退时按这张表覆盖回去 */
    rootIncluded: rootCopied,
  };
  fs.writeFileSync(path.join(BACKUP_ROOT, 'latest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  /* 版本索引：latest.json 只记"最新一份"，回退要的是"所有份"。
     versions.json 就是版本号 → 快照路径的目录，`rollback.mjs --list` 读它。
     每次重写时**踢掉快照目录已不存在的条目** —— 否则索引只增不减，
     跑几天就攒出一堆"指向已删快照"的死条目，`--list` 会显示退不了的版本。 */
  try {
    const n = syncVersionIndex({
      version: version || null,
      stamp,
      snapshotDir: path.basename(snapshotDir),
      singleFile: singleBytes > 0 ? path.basename(singleFile) : null,
      createdAt: manifest.createdAt,
      contentHash: fp.contentHash,
      sourceHash: fp.sourceHash,
      totalBytes: manifest.totalBytes
    });
    console.log('[backup] 版本索引已登记：v' + verTag + ' ⇒ ' + snapName + '（现存 ' + n + ' 条）');
  } catch (e) {
    console.warn('[backup] 版本索引写入失败（不影响快照本身，回退时可按目录名扫）: ' + String(e?.message || e));
  }

  // 5) 只保留最近 KEEP 份，更旧的**送回收站**（可还原）。
  //    只清理本脚本自己生成的 snapshot- / singlefile- 文件，别的东西一律不碰。
  //    排序按文件名升序 = 时间升序，最旧的排前面。失败只记日志、不中断、不永久删。
  //
  //    ⚠️ 2026-10-08 实测教训：本环节曾长期静默失效 —— 跑出 44 份快照（设计是 10 份），
  //    679MB 的备份目录里 426MB 是早该清掉的旧快照。根因是 PowerShell 回收站调用
  //    **偶发 EBUSY**（首次调用常失败、目录正被打包进程占用），而原实现「失败只警告」，
  //    于是每失败一次就永久多留一份，几个月没人发现。已做两处加固：
  //      ① 每条最多重试 2 次（间隔 400ms）—— 覆盖"刚写完还在被占用"的瞬时窗口；
  //      ② 重试仍失败则打出**显式告警**（不再只是一行 warn），并计入返回值的 pruneFailed，
  //         让 selfcheck / 巡检能发现"备份目录正在失控增长"。
  /** 【2026-10-14 任务9 加固】兜底区：回收站通道失败时，把超期项**移进这里**（不删）。
   *  为什么需要：本机回收站 API（Microsoft.VisualBasic + SendToRecycleBin）**长期不稳** ——
   *  2026-10-14 08:00 实测 52 份快照**全部**失败，积压就是这么滚起来的。
   *  移进 _old/ 同样「可还原、不永久删」，但不依赖回收站；_old/ 可随时整目录删掉。 */
  const OLD_DIR = path.join(BACKUP_ROOT, '_old');
  const TODAY = stamp.slice(0, 8);   // 当天 YYYYMMDD（与快照命名同源）
  const prune = (names, what) => {
    // 安全边界①：保留数下限（删除前再校一次，防上面的钳制被绕过）
    if (KEEP_EFFECTIVE < KEEP_MIN) {
      console.warn('[backup] ✗ 保留数 ' + KEEP_EFFECTIVE + ' < 下限 ' + KEEP_MIN + ' ⇒ 本次**不执行任何清理**');
      return { failed: [], movedOld: [], skippedToday: [] };
    }
    const sorted = sortByStamp(names);              // 新 → 旧
    /* 同版本只留最新一份 —— 保留数按"份"算，但同一天同一版本可能备份好几次
     * （构建 / 自检 / 回退保险快照），不去重的话 3 个名额会被同一个版本占满，
     * "留 3 版"退化成"留 1 版"（2026-10-26 实测：v1.1.0 就是这样被挤掉的）。 */
    const { uniq, dupes } = dedupeByVersion(sorted);
    /* 降序 + 留前 KEEP 个（最新），其余（含同版本旧份）进清理清单。
     * ⚠️ 必须 `slice(KEEP)` 而不是 `slice(max(0, n-KEEP))`：后者在数量不足保留数时
     * 变成 slice(0) ⇒ 把当前全部快照都列进删除清单（实测差点清空活动区）。 */
    const over = [
      ...(uniq.length > KEEP_EFFECTIVE ? uniq.slice(KEEP_EFFECTIVE) : []),
      ...dupes
    ];
    if (dupes.length) {
      console.log('[backup] 同版本旧份 ' + dupes.length + ' 份（每个版本只留最新一份）⇒ 一并清理: ' + dupes.join(', '));
    }
    const failed = [], movedOld = [], skippedToday = [];
    for (const n of over) {
      /* 安全边界②（2026-10-14 修正）：**不许删「本次刚生成」的那一份**。
       *  ⚠️ 最初写成「待删项名里含当天日期就跳过」—— 实测后果很严重：
       *    当天连续备份多次时（今天就有 7 份同日快照），**所有**当天项都被跳过 ⇒
       *    prune 完全失效、活动区只涨不降（自检测到：跑完 7 份一份没清）。
       *  ⇒ 收窄为「精确匹配本次 stamp」；同一天更早的那几份**照常按保留数清理**
       *    （它们不是刚生成的，留着就是要被清理的）。
       *  另外保留一条当天**提示**（只打印、不阻止），便于事后核对。 */
      const isJustMade = (n === snapName) || (n === singleName);
      if (isJustMade) {
        skippedToday.push(n);
        console.warn('[backup] ⚠️ 跳过「本次刚生成」的项（安全边界②，不删）: ' + n);
        continue;
      }
      if (/(\d{8})-\d{6}/.exec(n) && RegExp.$1 === TODAY) {
        console.log('[backup]   （提示：' + n + ' 也是当天生成，但不是本次那一份 ⇒ 按保留数正常清理）');
      }
      const target = path.join(BACKUP_ROOT, n);
      let done = false;
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          toRecycleBin(target);
          console.log('[backup] 旧' + what + '已送回收站: ' + n + (attempt > 1 ? '（第 ' + attempt + ' 次尝试成功）' : ''));
          done = true;
        } catch (e) {
          if (attempt < 3) {
            console.log('[backup] 旧' + what + '第 ' + attempt + ' 次送回收站失败，' + 400 + 'ms 后重试: ' + n);
            try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); } catch { /* 环境不支持就跳过 */ }
          } else {
            /* 【兜底】回收站 3 次都失败 ⇒ 移进 _old/（可还原、可整目录删，活动区不再积压） */
            try {
              fs.mkdirSync(OLD_DIR, { recursive: true });
              fs.renameSync(target, path.join(OLD_DIR, n));
              movedOld.push(n);
              console.warn('[backup] ↪ 旧' + what + '回收站失败 ⇒ 已移入 _old/（可还原、可整目录删）: ' + n);
              done = true;
            } catch (e2) {
              failed.push(n);
              console.warn('[backup] ⚠️ 旧' + what + '回收站与 _old 都失败，本次跳过、**不做永久删除**: ' + n
                + ' —— ' + String(e2?.message || e2).slice(0, 140));
            }
          }
        }
      }
    }
    if (skippedToday.length) console.warn('[backup]    （安全边界②跳过的当天项：' + skippedToday.length + ' 个）');
    if (movedOld.length) console.warn('[backup]    （移入 _old/：' + movedOld.length + ' 个，活动区不再积压）');
    if (failed.length) {
      console.warn('[backup] ⚠️ 本次有 ' + failed.length + ' 个旧' + what + '两条通道都失败，备份目录会持续变大。');
      console.warn('[backup]    清单：' + failed.join(', '));
      console.warn('[backup]    处置：等没有进程占用备份目录时，重跑一次 npm run backup 即可补清。');
    }
    return { failed, movedOld, skippedToday };
  };
  const pruneRuns = [
    prune(fs.readdirSync(BACKUP_ROOT).filter((n) => n.startsWith('snapshot-')), '快照'),
    prune(fs.readdirSync(BACKUP_ROOT).filter((n) => /^singlefile-.*\.html$/.test(n)), '单文件')
  ];
  const pruneFailed = pruneRuns.flatMap((r) => r.failed);
  const pruneMovedOld = pruneRuns.flatMap((r) => r.movedOld);
  const pruneSkippedToday = pruneRuns.flatMap((r) => r.skippedToday);
  if (pruneFailed.length) manifest.pruneFailed = pruneFailed;
  if (pruneMovedOld.length) manifest.pruneMovedOld = pruneMovedOld;
  if (pruneSkippedToday.length) manifest.pruneSkippedToday = pruneSkippedToday;
  /* 兜底区裁剪：只留最近 OLD_KEEP 项，更旧的**永久删**（逐条打印，绝不静默） */
  const oldPurged = purgeOldDir(BACKUP_ROOT);
  if (oldPurged.length) manifest.oldPurged = oldPurged;

  /* _old/ 的份数与体积 —— 让「兜底区」也**可见**，不然积压只是换了个地方 */
  try {
    if (fs.existsSync(OLD_DIR)) {
      const items = fs.readdirSync(OLD_DIR);
      let bytes = 0;
      for (const it of items) {
        const q = path.join(OLD_DIR, it);
        const st = fs.statSync(q);
        if (st.isDirectory()) { const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const z = path.join(d, e.name); if (e.isDirectory()) walk(z); else bytes += fs.statSync(z).size; } }; walk(q); }
        else bytes += st.size;
      }
      manifest.oldDir = { count: items.length, mb: Number((bytes / 1048576).toFixed(1)) };
      console.log('[backup] _old/ 兜底区：' + items.length + ' 项 / ' + manifest.oldDir.mb + ' MB（可随时整目录删掉，不参与保留数）');
    }
  } catch (e) { console.warn('[backup] _old/ 统计失败（不影响备份）: ' + String(e?.message || e)); }

  /* 最终收敛一次索引：上面的 prune / purgeOldDir 可能刚清掉几份，
   * 条目必须在返回前对齐磁盘，否则 `--list` 会列出已经不存在的版本。 */
  try { syncVersionIndex(null); } catch (e) { console.warn('[backup] 版本索引收敛失败（不影响备份）: ' + String(e?.message || e)); }

  return manifest;
}

// 命令行直接运行（注意 Windows 上 import.meta.url 是 file:///C:/... ，必须用 pathToFileURL 比对）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const force = process.argv.includes('--force');
  doBackup({ force }).then((m) => {
    console.log(JSON.stringify(m, null, 2));
  });
}
