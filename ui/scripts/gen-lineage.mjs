/**
 * gen-lineage.mjs —— **口径血缘表**生成器（源头 → 谁消费它）
 *
 * 【为什么存在】2026-11-04 甲方连抓两次「一个说东一个说西」：
 *   ①「今日出票 10 只」其实是空壳名单（引擎盘前跑的那批 278 行 close 全空、tradable 全 0，
 *     界面又拿**名单长度**当只数）；
 *   ②「昨日荐股」显示 11-02（真实昨日 11-03）。
 *   两次根因**完全一样**：**改了源头，忘了下游** —— 我改了「取哪一份名单」的口径，
 *   只改了「我改的那一处」，没盘所有读这个源的组件。
 *   ⇒ 同一个病还烧了第三回（甲方 11-02 定的「统一 20 万」，代码当天改了、**探针期望值没改**，
 *     巡检总闸从那天起一直红，真缺陷被这条红盖了两天）。
 *
 * 【本表做什么】把「每个对外读数的源头，它被哪些文件消费」**从代码里扫出来**，
 *   落成一张表；守卫 `C33`（audit 内）核对「表 == 代码」。
 *   ⇒ **新增一个消费方而忘了对口径 ⇒ 表过期 ⇒ 机器报 P1**（不用等甲方抓）。
 *
 * 【怎么用】改任何源头之前：照这张表的「消费方」清单逐个核对口径；
 *   改完口径后：跑 `node ui/scripts/gen-lineage.mjs` 重扫，看一眼新增/删除的条目，
 *   再跑 `npm run audit`（C33 会确认表与代码一致）。
 *
 * 【口径说明是人写的】自动的只是「谁消费它」这份清单；每个源头的口径含义写在 SOURCES.note，
 *   那是人的责任，改口径时必须同步改它。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');          // ui/
const REPO = path.resolve(ROOT, '..');                          // 仓库根
const OUT = path.join(REPO, 'docs', '口径血缘.md');

/** 扫哪些目录（相对仓库根；注释行不算，只认真代码） */
const SCAN_DIRS = ['ui/src', 'ui/server', 'ui/scripts', 'scripts'];

/**
 * 源头族。`fp` = 代码里的指纹（谁引用了它，就是它的消费方）。
 * `note` = 口径说明（人写；改口径必须同步改这里）。
 * `guard` = 守它的断言编号（没有就写「—」，并在 note 里写清为什么守不住）。
 */
export const SOURCES = [
  {
    id: 'authority',
    name: '引擎权威名单（后端 signal_run）',
    fp: ['useAuthorityPicks', '/api/pick/authority'],
    guard: 'C32',
    note: '池 = authority 278 只 · top_n = 10 · 持有 10 日 · 取价 = T 收盘。\n' +
      '**「今日出票」与「昨日荐股」读的是同一份**；前端那份是另一套（池 4935 · topN ≤ 5 · 盘中实时），两者**本来就不该相同**。',
  },
  {
    id: 'authorityTradable',
    name: '权威名单的「有结论」判据',
    fp: ['signal_row.tradable = 1'],
    guard: 'C32',
    note: '选 run 必须带它 ⇒ **空壳名单（0 只可成交）不许被当成「今天的名单」**。\n' +
      '判据原文：「有结论」= 至少一行 `tradable = 1`。',
  },
  {
    id: 'decisionSlot',
    name: '引擎决策位（is_decision）',
    fp: ['is_decision'],
    guard: 'scripts/probe_decision_slot.py',
    note: '决策位 = 「当天第一份**有结论**的真实行情 run」。\n' +
      '⚠️ 空壳 run 抢位会让当天 15:35 的正常跑拿不到决策位（定时炸弹，2026-11-04 已修）。',
  },
  {
    id: 'capital',
    name: '模拟资金（本金）',
    fp: ['DEFAULT_CAPITAL_BASE'],
    guard: 'probe-risk 12 / 12b',
    note: '唯一真源 = `humanize.DEFAULT_CAPITAL_BASE`（**200_000**，甲方 2026-11-02「所有资金统一 20 万」）。\n' +
      '结论卡与风控页都读它；旧浏览器存的 30 万由一次性重置覆盖。',
  },
  {
    id: 'upRatio',
    name: '全市场上涨占比',
    fp: ['upRatioOf('],
    guard: 'C35',
    note: '唯一计算点 = `regimeConfig.upRatioOf`（样本不足返回 NaN ⇒ 界面整项隐藏）。\n' +
      '⚠️ `CallAuctionPanel` 的「档位」是**另一个基**（09:26 竞价高开占比），不是这个数 —— 界面已写明区别。',
  },
  {
    id: 'regimeTopN',
    name: '情绪档 → 出票只数（理论档位）',
    fp: ['REGIME_TOPN'],
    guard: 'B40 / C36',
    note: '冰点 0 · 修复 3 · 发酵 5 · 强势 5 · 过热 2 —— 这是**理论档位**，\n' +
      '⚠️ **它从来不是「今天实际出了几只」**（2026-11-02 起「今日出票」已改走引擎权威名单）。',
  },
  {
    id: 'localDate',
    name: '「今天」（本地日历日）',
    fp: ['ymdLocal('],
    guard: 'C30',
    note: '唯一真源 = `utils/format.ts: ymdLocal()`（**固定 +8h，不读机器时区**）。\n' +
      '⚠️ 写 `new Date().toISOString().slice(0,10)` = 用 UTC ⇒ 北京 00:00–08:00 差一天（C30 拦）。',
  },
  {
    id: 'verifiedFilters',
    name: '已验证过滤器（排除规则集）',
    fp: ['VERIFIED_FILTERS'],
    guard: 'B35',
    note: '唯一真源 = `src/lib/verifiedFilters.ts`。收录三条判据：有重放实测 · 差值超往返成本 0.202% · 台账写明保留。\n' +
      '⚠️ **当前只有 `PB>8 剔除` 一条**（机构调研经 2026-11-04 人口级重测后组合级重放不过成本线，未收录）。',
  },
  {
    id: 'recLog',
    name: '荐股记录 / 前向台账（成绩单唯一来源）',
    fp: ['recLogStore', 'loadLogs'],
    guard: 'B28 / B38',
    note: '前向台账 `_cache/forward/` + `index.csv`；判定只认 `kind=rec`（`collect` 是对照记录）。\n' +
      '⚠️ 判定日 2027-01-14 靠它累积；采集链 2026-11-04 才修好接进主链，10-27~11-02 永久缺失。',
  },
  {
    id: 'poolRegistry',
    name: '股票池注册表（authority / research / display）',
    fp: ['usePoolRegistry', 'pool_registry'],
    guard: 'H20 / H21',
    note: 'authority = 278 只（signal_quote ∩ adj_factor，项目决策输入池）；research = 4716；display = 4935。\n' +
      '⚠️ 原 1168 只长 K 线池已随机器迁移丢失；研究口径一律写 authority 278。',
  },
  /* 【2026-11-04 新增】以下是**读数点台账**（docs/读数点台账.md）扫出来的「同名多实现」族 ——
     它们不是「同一语义有两个口径」的 bug，但都是**改一处不会同步其余**的隐患。
     登记进血缘表 = 改它们之前必须逐个核对消费方。 */
  {
    id: 'fmtPctFamily',
    name: '百分比格式化族（pct / pctText / fmtPct）',
    fp: ['function pct(', 'const pct =', 'pctText(', 'fmtPct('],
    guard: 'C38（读数点台账）',
    note: '⚠️ **同名多实现**：\n' +
      '· `fmtPct`（utils/format.ts）= 涨跌幅，带 + 号与 %，缺失显示 `--`（**唯一真源，推荐用这个**）\n' +
      '· `DataPipeline.pctText` / `systemOverview.pctText` = 涨跌幅，行为与 fmtPct 一致\n' +
      '· `regimeConfig.pctText` = **比例转百分数的裸数字**（0.05 → `5`，**无 % 号**）⇒ 同名不同语义，命名撞车\n' +
      '· `CallAuctionPanel.pct` / `PoolBacktestCard.pct` / `paperAccountCore.pct` / `positionStore.pct` = 本地副本，格式一致但无单一真源\n' +
      '⇒ **改百分比显示前，先确认用的是哪一份**。',
  },
  {
    id: 'fmtPriceFamily',
    name: '价格格式化族（price / fmtPrice / num）',
    fp: ['function price(', 'const price =', 'fmtPrice(', 'function num(', 'const num ='],
    guard: 'C38（读数点台账）',
    note: '⚠️ **同名多实现**：\n' +
      '· `fmtPrice`（utils/format.ts）= 缺失显示 `--`，0 显示 `0.00`（**唯一真源，推荐用这个**）\n' +
      '· `paperAccountCore.price` = **≤0 或非有限显示空串**（价格 0 无意义 ⇒ 空白）\n' +
      '· `num`（AuthorityBar / PoolBacktestCard 本地 / api.ts 工具）同名不同义\n' +
      '⇒ 两个价格口径**行为不同但各司其职**（行情位用 `--`、交易位用空白）；改前先看消费方。',
  },
  {
    id: 'limitUpCountFamily',
    name: '涨停家数（limitUpCount）',
    fp: ['limitUpCount'],
    guard: 'C38（读数点台账）',
    note: '⚠️ **同名不同基**：`lib/callAuction.ts` = 竞价快照的涨停家数；`lib/recommend.ts` = 全市场荐股引擎的涨停家数。\n' +
      '显示在 CallAuctionPanel 与 RecommendTab 两个页面 ⇒ 不同屏，但改名/加注释可防误用。',
  },
];

/** 只算代码，不算注释（注释里提到指纹不算消费方） */
function codeOnly(text) {
  return text
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\*|\/\/|#)/.test(l))
    .join('\n');
}

function listCodeFiles(dirAbs, out) {
  if (!fs.existsSync(dirAbs)) return out;
  for (const e of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const p = path.join(dirAbs, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '__pycache__') continue;
      listCodeFiles(p, out);
    } else if (/\.(ts|tsx|mjs|py)$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

/** 纯计算：每个源头 → 消费它��文件（相对仓库根，正斜杠） */
export function computeLineage() {
  const files = [];
  for (const d of SCAN_DIRS) listCodeFiles(path.join(REPO, d), files);
  const lineage = {};
  for (const s of SOURCES) {
    const users = [];
    for (const f of files) {
      const code = codeOnly(fs.readFileSync(f, 'utf8'));
      if (s.fp.some((fp) => code.includes(fp))) {
        users.push(path.relative(REPO, f).replace(/\\/g, '/'));
      }
    }
    users.sort();
    lineage[s.id] = users;
  }
  return lineage;
}

export function renderTable(lineage) {
  const L = [];
  L.push('# 口径血缘表（对外读数：源头 → 谁消费它）');
  L.push('');
  L.push('> **用途**：改一个源头之前，照它的「消费方」清单**逐个核对口径**。');
  L.push('> 2026-11-04 甲方连抓两次「一个说东一个说西」，两次根因**完全一样**：**改了源头，忘了下游** ——');
  L.push('> 改了「取哪一份名单」的口径，只改了「我改的那一处」，没盘所有读这个源的组件。');
  L.push('> 同一类还烧了第三回（甲方 11-02 定的「统一 20 万」，代码当天改了、**探针期望值没改**，巡检总闸一直红）。');
  L.push('>');
  L.push('> **本表由 `ui/scripts/gen-lineage.mjs` 从代码扫出**，守卫 `C33`（audit 内）核对「表 == 代码」');
  L.push('> ⇒ **新增一个消费方而忘了对口径 ⇒ 表过期 ⇒ 机器报 P1**（不用等甲方抓）。');
  L.push('>');
  L.push('> **怎么用**：① 改口径前 → 照下面「消费方」清单逐个核对；');
  L.push('> ② 改完 → `node ui/scripts/gen-lineage.mjs` 重扫，看一眼新增/删除的条目；');
  L.push('> ③ `npm run audit`（C33 会确认表与代码一致）。');
  L.push('>');
  L.push('> **改口径三步（2026-11-04 立，同一批事故逼出来的）**：');
  L.push('> ① **先照本表列消费方，逐个核对** —— 「这个数在这里变成了什么口径」；');
  L.push('> ② **同步探针/期望值** —— 探针把口径写成了**数字**，口径一变它就红（11-02「统一 20 万」那次：代码当天改了、探针没改 ⇒ 巡检总闸红了 2 天，真缺陷被盖住）；');
  L.push('> ③ **重扫本表 + 跑 audit** —— C33 确认表与代码一致；**新增消费方没登记 ⇒ C33 报 P1**。');
  L.push('');
  L.push('---');
  L.push('');
  L.push('## 一、源头族一览');
  L.push('');
  L.push('| 源头 | 代码里的指纹 | 消费方数 | 守它的断言 |');
  L.push('|---|---|---|---|');
  for (const s of SOURCES) {
    L.push(`| **${s.name}** | ${s.fp.map((x) => '`' + x + '`').join(' / ')} | ${(lineage[s.id] || []).length} 个文件 | ${s.guard} |`);
  }
  L.push('');
  L.push('---');
  L.push('');
  L.push('## 二、逐源头明细（口径说明是人写的，改口径必须同步改）');
  L.push('');
  for (const s of SOURCES) {
    const users = lineage[s.id] || [];
    L.push(`### ${s.name}`);
    L.push('');
    L.push('- **口径**：' + s.note.replace(/\n/g, ' '));
    L.push('- **指纹**：`' + s.fp.join('` / `') + '`');
    L.push('- **守卫**：`' + s.guard + '`');
    L.push('- **消费方（改口径时逐个核对）**：');
    if (!users.length) L.push('  - （暂无）');
    for (const u of users) L.push(`  - \`${u}\``);
    L.push('');
    L.push('<!-- lineage:' + s.id);
    for (const u of users) L.push(u);
    L.push('-->');
    L.push('');
  }
  L.push('---');
  L.push('');
  L.push(`*本表由 \`ui/scripts/gen-lineage.mjs\` 生成（纯代码扫描，不含注释行）；改动口径说明请改脚本里的 \`SOURCES[].note\` 后重跑。*`);
  L.push('');
  return L.join('\n');
}

/** 从落盘的 md 里解析出「源头 → 文件清单」 */
export function parseLineageFile(md) {
  const out = {};
  const re = /<!--\s*lineage:([a-zA-Z0-9_]+)\r?\n([\s\S]*?)\r?\n-->/g;
  let m;
  while ((m = re.exec(md))) {
    out[m[1]] = m[2].split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  }
  return out;
}

async function main() {
  const lineage = computeLineage();
  const md = renderTable(lineage);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const prev = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
  if (prev === md) {
    console.log('内容未变，不重写（保 mtime）：' + OUT);
  } else {
    fs.writeFileSync(OUT, md, 'utf8');
    console.log('已写入 ' + OUT + '（' + SOURCES.length + ' 个源头族）');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
