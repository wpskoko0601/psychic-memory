/**
 * report-manifest.mjs —— 报告复现环境快照（监理第 01 号通知单 N5 / P1）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【要守的是什么】
 *
 * 项目现状：**报告普遍没有 manifest** —— 一份报告说「超额 t=2.3」，但：
 *   · 是哪一版代码算的？不知道
 *   · 用的哪份数据？不知道（`_cache/oos-trades.json` 被覆盖过，147,199 → 105,130）
 *   · 参数是什么？不知道（甜区改过、权重改过、minTech 标定过）
 * ⇒ **任何一份报告都无法被重新跑出同一个数** —— 报告等于「一次性口述」。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【做法】
 *
 * 不加流程、不改各报告生成脚本，只做**一个可执行动作**：
 *   把环境快照（commit / 数据指纹 / 参数锁）**附加到报告尾部**，
 *   已存在则**原地替换**（幂等，可重复跑）。
 *
 * 守的判据（audit A22）：**最近生成的报告必须带 manifest 段**。
 *   · ≤ 3 天：缺 ⇒ P1
 *   · 4~7 天：缺 ⇒ P2（历史债，限期补）
 *   · > 7 天：不管（历史报告不追溯，追不回来）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【用法】
 *   node scripts/report-manifest.mjs                  # 打印当前环境快照
 *   node scripts/report-manifest.mjs --attach <报告>   # 附加/更新 manifest 段
 *   node scripts/report-manifest.mjs --attach-latest   # 给最近 3 天的报告批量补
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【2026-10-26 补：事后补附必须自曝】
 *   `--attach-latest` 是给「生成方当时还没接上 manifest」的历史报告补的。
 *   补附那一刻算出来的 commit / 数据 md5，是**补附时**的状态，不是报告落盘时的状态。
 *   两者混为一谈，manifest 就从「复现凭据」变成「伪造凭据」。
 *   ⇒ 报告落盘时间与附加时间相差 > 10 分钟时，本段会写明：
 *      ① 报告落盘时间（文件 mtime）；
 *      ② 「事后补附」标记 —— 数据 md5 只代表附加时刻，不保证等于报告出数时的那份数据；
 *      ③ commit 取**报告落盘时刻**的那个（git log --before），不是当前 HEAD。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REPORTS = path.join(ROOT, 'reports');
const BEGIN = '<!-- REPORT-MANIFEST:BEGIN -->';
const END = '<!-- REPORT-MANIFEST:END -->';

const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex').slice(0, 12);
const short = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function gitInfo(atMs) {
  const run = (cmd) => { try { return execSync(cmd, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } };
  /* 事后补附时，取**报告落盘时刻**的 commit，而不是当前 HEAD ——
     否则一份 10-23 的报告会被标上 10-26 的 commit，等于给它安了个错爸爸。 */
  let commit;
  if (atMs) {
    const iso = new Date(atMs).toISOString();
    commit = run('git log -1 --format=%h --before="' + iso + '"');
  }
  if (!commit) commit = run('git rev-parse --short HEAD') || '(非 git 工作区)';
  const dirtyList = run('git status --porcelain').split('\n').filter(Boolean);
  return { commit, dirty: dirtyList.length, branch: run('git rev-parse --abbrev-ref HEAD') };
}

/** 参数锁：不抄数字，直接算文件 md5（参数改没改，看 md5 变没变），
 *  再把几个关键常量抽出来给人一眼看懂。 */
function paramsInfo() {
  const p = path.join(ROOT, 'src', 'lib', 'paramLock.ts');
  if (!fs.existsSync(p)) return null;
  const src = fs.readFileSync(p, 'utf8');
  const pick = (re) => { const m = re.exec(src); return m ? m[1] : '?'; };
  return {
    file: short(p),
    md5: md5(p),
    topN: pick(/export const TOP_N\s*=\s*(\d+)/),
    bandLo: pick(/export const PICK_BAND_LO\s*=\s*(\d+)/),
    bandHi: pick(/export const PICK_BAND_HI\s*=\s*(\d+)/),
  };
}

/** 数据指纹：以 `DATA-LEDGER.json`（项目根，入库真源）的登记项为准，
 *  再叠一层 md5 —— 光有笔数挡不住「同样笔数但内容变了」。
 *  ⚠️ 数据文件本身在 `_cache/`（被 .gitignore 忽略、可重建），所以本机没有时跳过，
 *     不让 manifest 生成失败（生成失败＝报告就没 manifest 了，那更糟）。
 *
 *  ⚠️⚠️ 2026-10-16 起按登记项的 `kind` 分流（本卡「manifest 顺路修」）：
 *     过去对本表每一行一律 `fs.existsSync` ⇒ 撞上 `localStorage://ss_paper_account`
 *     这类**非文件**登记项（`kind: 'localStorage-key'`，键在浏览器里、磁盘上本就没有文件）
 *     会恒判「不存在」，在报告尾部印一行「⚠️ **文件不存在**」—— 那是**假警告**：
 *     数据没丢、也不在任何磁盘路径上，只是这一行的"存在性/md5"本就无从谈起。
 *     ⇒ 现在：`kind` 缺省视为 `'file'`（现存登记项零迁移成本、行为逐字不变）；
 *        `kind !== 'file'` 的**只登记、不核验**（不查存在性、不算 md5），
 *        行仍在（保留"这条数据被引用了"的信息），只是不再报假警。 */
function dataInfo() {
  const led = path.join(ROOT, 'DATA-LEDGER.json');
  if (!fs.existsSync(led)) return [];
  const dl = JSON.parse(fs.readFileSync(led, 'utf8'));
  const out = [];
  for (const f of dl.files || []) {
    const kind = f.kind || 'file';
    if (kind !== 'file') {
      /* 非文件（localStorage 键 / 远端资源 …）：只登记不核验 —— 无路径可 existsSync、无 md5 可算 */
      out.push({ path: f.path, kind, nonFile: true, note: f.unit || '' });
      continue;
    }
    const abs = path.join(ROOT, f.path);
    if (!fs.existsSync(abs)) { out.push({ path: f.path, missing: true }); continue; }
    const hist = f.hist || [];
    const last = hist[hist.length - 1] || {};
    out.push({ path: f.path, count: last.count, unit: f.unit || '', md5: md5(abs) });
  }
  return out;
}

function snapshot(atMs) {
  return { generatedAt: new Date().toISOString(), git: gitInfo(atMs), node: process.version, params: paramsInfo(), data: dataInfo(), retroAt: atMs || null };
}

function render(s) {
  const t = new Date(s.generatedAt);
  const pad = (n) => String(n).padStart(2, '0');
  const local = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())} +0800`;
  const L = [];
  L.push(BEGIN);
  L.push('## 复现环境（`report-manifest.mjs` 自动附加，**勿手改**）');
  L.push('');
  L.push('| 项 | 值 |');
  L.push('|---|---|');
  L.push('| 生成时间 | ' + local + ' |');
  if (s.retroAt) {
    const r = new Date(s.retroAt);
    L.push('| 报告落盘时间 | ' + `${r.getFullYear()}-${pad(r.getMonth() + 1)}-${pad(r.getDate())} ${pad(r.getHours())}:${pad(r.getMinutes())}:${pad(r.getSeconds())} +0800` + ' |');
    L.push('| ⚠️ 清单来源 | **事后补附**（报告落盘时未自带清单，本段是 2026-10-26 之后补的） |');
  }
  L.push('| 代码 commit | `' + s.git.commit + '`' + (s.git.dirty ? '（工作区 **有 ' + s.git.dirty + ' 处未提交改动** ⇒ 要精确复现需先提交）' : '（工作区干净）') + ' |');
  L.push('| Node | ' + s.node + ' |');
  if (s.params) {
    L.push('| 参数锁 | `' + s.params.file + '` md5 `' + s.params.md5 + '`（TOP_N=' + s.params.topN + ' / band ' + s.params.bandLo + '~' + s.params.bandHi + '） |');
  }
  for (const d of s.data) {
    if (d.nonFile) {
      /* 非文件：只登记不核验 —— 不印「⚠️ 文件不存在」（磁盘上本来就没有这个文件）。
       * note 里可能带 `|` / 换行，会把表格列冲散 ⇒ 先中和。 */
      const note = String(d.note || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
      L.push('| 数据 `' + d.path + '` | **非文件**（`' + d.kind + '`）· 只登记不核验' + (note ? ' · ' + note : '') + ' |');
      continue;
    }
    if (d.missing) { L.push('| 数据 `' + d.path + '` | ⚠️ **文件不存在** |'); continue; }
    L.push('| 数据 `' + d.path + '` | ' + d.count + ' ' + d.unit + ' · md5 `' + d.md5 + '` |');
  }
  L.push('');
  L.push('**怎么复现**：`git checkout ' + s.git.commit + '` → 核对上表各文件 md5 一致 → 跑本报告里写的脚本命令。');
  L.push('⚠️ md5 不一致 ⇒ **数据已被改动**，本报告的数字需重算（不是「结果不同」，是「基准不同」）。');
  if (s.retroAt) {
    L.push('⚠️ **本段为事后补附**：commit 取报告落盘时刻的那一版，但参数锁与数据 md5 是**补附那一刻**的本机状态 ——');
    L.push('    无法保证与报告出数时的数据逐字节相同（本期数据文件被刷新过就是这种情况）。据此复现时要先核 md5。');
  }
  L.push(END);
  return L.join('\n');
}

/** 幂等附加：已有段则替换，没有则追加。
 *
 * 【2026-10-14 起改为可 import】
 * 过去只能靠外部「跑完再补一刀」（--attach / --attach-latest），
 * 于是**谁最后跑谁负责**：生成报告的那个脚本崩了、被中途掐断、或压根忘了补，
 * 报告就光着身子落盘 ⇒ audit A22 天天报一次「报告无复现清单」（今天实抓
 * `inspect-20261014-063021.md` 就是这么漏的）。
 * ⇒ 生成方在自己写盘那一刻就附上，**落盘即自带**，不依赖任何外部善后。 */
export function attach(file) {
  let txt = fs.readFileSync(file, 'utf8');
  /* 报告落盘时间与此刻相差 > 10 分钟 ⇒ 这是**事后补附**（历史报告补清单）。
     此时必须把「报告落盘时间」和「补附时刻」分开写，否则清单在撒谎：
     读者会以为数据 md5 就是出数时那份数据。 */
  const mtime = (() => { try { return fs.statSync(file).mtimeMs; } catch { return Date.now(); } })();
  /* ⚠️ 幂等重跑不能「洗白」：第一次补附后 mtime 已经变成"现在"，
     若只看 mtime，第二次跑就会把「事后补附」标记抹掉，变成一份看似原生的清单。
     ⇒ 段里已有「报告落盘时间」就以它为准，把补附身份一路带下去。 */
  const reuse = /^\| 报告落盘时间 \| ([\d-]{10} [\d:]{8}) \+0800 \|$/m.exec(txt);
  const reusedMs = reuse ? Date.parse(reuse[1].replace(' ', 'T') + '+08:00') : NaN;
  const reportMs = Number.isFinite(reusedMs) ? reusedMs : mtime;
  const retro = Math.abs(Date.now() - reportMs) > 10 * 60 * 1000;
  const seg = render(snapshot(retro ? reportMs : null));
  const b = txt.indexOf(BEGIN);
  const e = txt.indexOf(END);
  if (b >= 0 && e > b) {
    txt = txt.slice(0, b) + seg + txt.slice(e + END.length);
  } else {
    txt = txt.replace(/\s*$/, '') + '\n\n---\n\n' + seg + '\n';
  }
  fs.writeFileSync(file, txt);
}

/* ⚠️ CLI 只在「被直接执行」时跑。
   被 import 时必须一声不吭 —— 否则引用它的脚本会莫名多打一份快照，
   更糟的是会拿**别人的 argv** 去改报告（argv[2] 正好是 --attach 之类的就出事了）。 */
const isMain = !!process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  if (args[0] === '--attach') {
    const f = path.resolve(args[1]);
    if (!fs.existsSync(f)) { console.error('✗ 报告不存在：' + f); process.exit(1); }
    attach(f);
    console.log('已附加 manifest：' + f);
  } else if (args[0] === '--attach-latest') {
    const days = Number(args[1] || 3);
    const cut = Date.now() - days * 86400000;
    const files = fs.readdirSync(REPORTS).filter((f) => f.endsWith('.md') && !f.startsWith('audit-'));
    let n = 0;
    for (const f of files) {
      const abs = path.join(REPORTS, f);
      if (fs.statSync(abs).mtimeMs < cut) continue;
      attach(abs);
      console.log('  已附加：' + f);
      n++;
    }
    console.log('共 ' + n + ' 份（最近 ' + days + ' 天）');
  } else {
    const s = snapshot();
    console.log(JSON.stringify(s, null, 2));
    console.log('\n--- 渲染后 ---\n');
    console.log(render(s));
  }
}
