/**
 * css-guard.mjs —— CSS 卫生棘轮（W1 第一步，2026-10-28）
 *
 * 【为什么要有它】
 *   项目其实**早就写过规范**：`base.css` 头部明文规定「字号七档、文字八色、断点三档」。
 *   但实测是 12px×267、10px×10、9px×2、11 套断点、105 处 !important —— 规范写在注释里，
 *   没有任何机制阻止下一个人再写一个 13.5px。这次整改如果再只写文档，三周后必然漂回去。
 *
 * 【它怎么防】
 *   1) 硬指标（`--goal` 打印）：!important=0、字号⊆7 档、断点⊆3 个、tokens 外零色值。
 *   2) 棘轮（默认行为）：把当前计数存进 `_cache/css-baseline.json`；
 *      **只许变少，不许变多**——多一处 !important / 多一个断点就红。
 *      这种"棘轮"允许存量债存在，但禁止新债，且每次修好一处就自动把基线压低。
 *   3) `!important` 的豁免：`@media (prefers-reduced-motion: reduce)` 块内不计
 *      （动效降级必须压过内联 animation，这是规范允许的唯一例外，见 tokens.css 铁律③）。
 *
 * 【用法】
 *   node scripts/css-guard.mjs            # 棘轮校验（CI 用；变差则退出码 1）
 *   node scripts/css-guard.mjs --goal     # 额外打印与目标的距离（迁移进度报告）
 *   node scripts/css-guard.mjs --reset    # 重建基线（仅当确认存量债已被有意接受）
 *   node scripts/css-guard.mjs --json     # 机器可读
 *
 * 【落地顺序】
 *   W1 建立基线（当前真实读数）→ W2 每迁移一页就把该页硬编码搬进 var() → W4 跑到目标值。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const STYLES = path.join(ROOT, 'src', 'styles');
const CACHE = path.join(ROOT, '_cache');
const BASELINE = path.join(CACHE, 'css-baseline.json');
const TOKENS = 'tokens.css';

const argv = process.argv.slice(2);
const WANT_JSON = argv.includes('--json');
const WANT_GOAL = argv.includes('--goal');
const RESET = argv.includes('--reset');

/** 目标值（与 tokens.css 的注释一一对应） */
const GOAL = {
  important: 0,
  fontSizes: ['11px', '12px', '13px', '15px', '20px', '28px', '34px'],
  breakpoints: ['767px', '1023px', '1279px'],
  hexOutsideTokens: 0,
  duplicateSelectors: 0
};

if (!fs.existsSync(STYLES)) {
  console.log('[css-guard] 找不到 ' + STYLES + ' ⇒ 不是 ui/ 目录树');
  process.exit(2);
}

/* 递归收集：`src/styles/pages/*.css` 这类子目录必须一起扫 —— 2026-10-28 实测漏过一次：
   W2 新增的 4 个页面样式全在 `pages/` 下，`readdirSync` 只读顶层，棘轮对它们完全失效
   （watch.css 里已经写了 3 处 !important，计数却一直是 88）。 */
function collect(dir, prefix = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? prefix + '/' + ent.name : ent.name;
    if (ent.isDirectory()) out.push(...collect(path.join(dir, ent.name), rel));
    else if (ent.name.endsWith('.css')) out.push(rel);
  }
  return out;
}
const files = collect(STYLES).sort();

/** 逐行扫描：统计 !important（排除 reduced-motion 块）、字面量字号、断点、色值 */
function scan(file) {
  const raw = fs.readFileSync(path.join(STYLES, ...file.split('/')), 'utf8');
  /* 先剥注释再统计：注释里写的「不再需要 !important」「#5a6b85 对比度 3.2:1」不是样式。
     不剥的后果 W1 实测过：新写的 shell.css 只在注释里提到 !important，棘轮就判 +2 退步。
     保留换行（把非换行字符替换成空），这样行号与深度判断仍对得上。 */
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));
  /* `:root { … }` 是**定义处**（与 tokens.css 同角色），里面的字面量不算"散落的硬编码"。
     不豁免的话，base.css 里 `--bg: #0b1220` 这类定义会永远把色值计数钉在 273。
     只把字符换成空格、保留换行 ⇒ 行号与括号深度判断都不受影响。 */
  const scanSrc = src.replace(/:root\s*\{[^}]*\}/g, (m) => m.replace(/[^\n]/g, ''));
  const lines = scanSrc.split(/\r?\n/);
  const out = {
    file,
    lines: lines.length,
    /* 规则块数：比"行数"稳定 —— 写注释不该被判成退步（W1 实测：加两行说明就红了一次） */
    rules: (src.match(/\{/g) || []).length,
    important: 0,
    importantExempt: 0,
    fontSizes: new Set(),
    breakpoints: new Set(),
    hex: new Set(),
    selectors: new Set()
  };

  /* 用花括号深度判断"是否在 prefers-reduced-motion 块内"：
     进入该 @media 时记下深度，闭合回到该深度即退出。 */
  let depth = 0;
  let exemptDepth = -1;

  for (const line of lines) {
    const open = (line.match(/\{/g) || []).length;
    const close = (line.match(/\}/g) || []).length;

    if (/@media[^{]*prefers-reduced-motion/.test(line)) {
      exemptDepth = depth + 1; // 这个 @media 的块体深度
    }

    if (/!important/.test(line)) {
      if (exemptDepth >= 0 && depth >= exemptDepth) out.importantExempt += (line.match(/!important/g) || []).length;
      else out.important += (line.match(/!important/g) || []).length;
    }

    /* 字号字面量（tokens.css 是唯一允许写死的地方，由调用方跳过） */
    for (const m of line.matchAll(/font-size\s*:\s*([0-9.]+px)/g)) out.fontSizes.add(m[1]);

    /* 断点：只收 max-width / min-width 的 px 值 */
    for (const m of line.matchAll(/(?:max|min)-width\s*:\s*([0-9.]+px)/g)) {
      /* 组件自身宽度（如 .x{max-width:34em} 或 42em 不在此列，这里只抓 px）
         排除明显是组件尺寸而非视口的：出现 @media 以外的 max-width 不大于 600px 时不记为断点 */
      const inMedia = /@media/.test(line);
      if (inMedia) out.breakpoints.add(m[1]);
    }

    /* 色值字面量（#rgb / #rrggbb / rgb() / rgba()），tokens 之外一律计入 */
    for (const m of line.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) out.hex.add(m[0].toLowerCase());
    for (const m of line.matchAll(/rgba?\([^)]*\)/g)) out.hex.add(m[0].replace(/\s+/g, '').toLowerCase());

    /* 顶层选择器（粗略：行尾 { 且不含 @ / 媒体查询缩进块内的声明） */
    const sel = line.match(/^\s*([.#][^{}@/]+?)\s*\{/);
    if (sel) out.selectors.add(sel[1].trim());

    depth += open - close;
    if (exemptDepth >= 0 && depth < exemptDepth) exemptDepth = -1;
  }
  return out;
}

const scanned = files.map(scan);
const tokensFile = scanned.find((f) => f.file === TOKENS);
if (!tokensFile) {
  console.log('[css-guard] 缺少 tokens.css —— v2 的唯一来源不存在，先落地 tokens 再谈棘轮');
  process.exit(2);
}

const nonTokens = scanned.filter((f) => f.file !== TOKENS);

/* 同一个选择器在多个文件里重复定义（v1 的 4 层覆盖就是这么长出来的） */
const owner = new Map();
const dupes = [];
for (const f of nonTokens) {
  for (const s of f.selectors) {
    if (owner.has(s) && owner.get(s) !== f.file) dupes.push(s + '  (' + owner.get(s) + ' / ' + f.file + ')');
    else owner.set(s, f.file);
  }
}

/* refine095.css 是**甲方 2026-10-25 亲笔规则**（文件头写明「逐字复制、值一个不改」），
   里面的 52 处 `!important` 是甲方指定的，不是我们的技术债 ⇒ 单独计、永不判退步。
   我们要清零的是其余文件里自己写的 `!important`。 */
const LOCKED = ['refine095.css'];
const metric = {
  files: scanned.length,
  lines: scanned.reduce((n, f) => n + f.lines, 0),
  rules: scanned.reduce((n, f) => n + f.rules, 0),
  important: scanned.filter((f) => !LOCKED.includes(f.file)).reduce((n, f) => n + f.important, 0),
  importantLocked: scanned.filter((f) => LOCKED.includes(f.file)).reduce((n, f) => n + f.important, 0),
  importantExempt: scanned.reduce((n, f) => n + f.importantExempt, 0),
  fontSizes: [...new Set(nonTokens.flatMap((f) => [...f.fontSizes]))].sort((a, b) => parseFloat(a) - parseFloat(b)),
  breakpoints: [...new Set(nonTokens.flatMap((f) => [...f.breakpoints]))].sort((a, b) => parseFloat(a) - parseFloat(b)),
  hexOutsideTokens: [...new Set(nonTokens.flatMap((f) => [...f.hex]))].length,
  duplicateSelectors: dupes.length
};

/* ── 与目标对比（给人看的迁移进度）────────────────────────────────────── */
const goalGaps = [];
if (metric.important > GOAL.important) goalGaps.push('!important 还差 ' + metric.important + ' 处');
const badSizes = metric.fontSizes.filter((s) => !GOAL.fontSizes.includes(s));
if (badSizes.length) goalGaps.push('字阶越界 ' + badSizes.join(' / ') + '（目标只允许 ' + GOAL.fontSizes.join(' / ') + '）');
const badBp = metric.breakpoints.filter((b) => !GOAL.breakpoints.includes(b));
if (badBp.length) goalGaps.push('断点越界 ' + badBp.join(' / ') + '（目标只允许 ' + GOAL.breakpoints.join(' / ') + '）');
/* 色值也要算进目标：不然"全达标"只是把没量的项漏掉了（273 处字面量都在旧层里） */
/* 色值目标改成"不再新增 + 高频档已 token 化"，而不是机械清零：
   剩下的是几百个一次性 rgba 淡底/阴影，每个背后是一次视觉取舍 —— 硬扫成 token
   只会造出 200 个只用一次、名字猜不出的变量，比字面量更难维护。
   真正的护栏是棘轮（新增即红）+ `--goal` 里如实报数。 */
if (metric.hexOutsideTokens > GOAL.hexOutsideTokens) {
  goalGaps.push(
    'tokens 外色值 ' + metric.hexOutsideTokens + ' 处（已 token 化高频档；其余为一次性淡底/阴影，' +
      '只拦新增、不追清零）'
  );
}

/* ── 棘轮 ─────────────────────────────────────────────────────────────── */
fs.mkdirSync(CACHE, { recursive: true });
let baseline = null;
if (fs.existsSync(BASELINE) && !RESET) {
  try {
    baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  } catch {
    baseline = null;
  }
}

/* 棘轮只盯"会真实影响维护成本"的四项；总行数仅作参考（注释多寡不该判退步）。 */
const REGRESSIVE = ['important', 'hexOutsideTokens', 'duplicateSelectors'];
const worse = [];

if (!baseline) {
  fs.writeFileSync(
    BASELINE,
    JSON.stringify({ at: new Date().toISOString(), note: 'css-guard 基线（棘轮起点）', metric }, null, 2),
    'utf8'
  );
  baseline = { metric };
} else {
  for (const k of REGRESSIVE) {
    if (typeof baseline.metric?.[k] === 'number' && metric[k] > baseline.metric[k]) {
      worse.push(k + ' 从 ' + baseline.metric[k] + ' 涨到 ' + metric[k]);
    }
  }
  /* 集合型指标：新增的越界字号 / 断点也算退步 */
  /* 目标值本身不算"新债"：从 36px 收敛到 34px 是在往目标走，棘轮不该因为"出现了一个
     基线里没有的值"就报警。只有落到 GOAL 之外的**新值**才是退步。 */
  const bs = new Set(baseline.metric?.fontSizes || []);
  const nb = metric.fontSizes.filter((s) => !bs.has(s) && !GOAL.fontSizes.includes(s));
  const bbp = new Set(baseline.metric?.breakpoints || []);
  const nbp = metric.breakpoints.filter((s) => !bbp.has(s) && !GOAL.breakpoints.includes(s));
  if (nb.length) worse.push('新增字号 ' + nb.join(' / '));
  if (nbp.length) worse.push('新增断点 ' + nbp.join(' / '));

  /* 变好：自动压低基线（棘轮只往前齿） */
  const improved =
    metric.important < (baseline.metric?.important ?? Infinity) ||
    metric.fontSizes.length < (baseline.metric?.fontSizes || []).length ||
    metric.breakpoints.length < (baseline.metric?.breakpoints || []).length;
  if (!worse.length && improved) {
    fs.writeFileSync(
      BASELINE,
      JSON.stringify({ at: new Date().toISOString(), note: 'css-guard 基线（已随改善自动收紧）', metric }, null, 2),
      'utf8'
    );
  }
}

if (WANT_JSON) {
  console.log(JSON.stringify({ metric, baseline: baseline.metric, worse, goalGaps }, null, 2));
  process.exit(worse.length ? 1 : 0);
}

/* ── 人读输出 ─────────────────────────────────────────────────────────── */
const line = (k, v, extra = '') => '  ' + k.padEnd(22) + String(v).padEnd(10) + extra;
console.log('\n=== CSS 卫生（' + path.basename(STYLES) + ' · ' + metric.files + ' 个文件 / ' + metric.lines + ' 行）===');
console.log(line('规则块', metric.rules, '（跨文件重复选择器 ' + metric.duplicateSelectors + ' 处）'));
console.log(
  line(
    '!important',
    metric.important,
    (metric.importantExempt ? '（另有 ' + metric.importantExempt + ' 处在 reduced-motion 豁免块内' : '（') +
      '；甲方逐字文件 refine095.css 另计 ' + metric.importantLocked + ' 处，不计入目标）'
  )
);
console.log(line('字号字面量', metric.fontSizes.length + ' 种', metric.fontSizes.join(' ')));
console.log(line('断点', metric.breakpoints.length + ' 种', metric.breakpoints.join(' ')));
console.log(line('色值字面量', metric.hexOutsideTokens + ' 种', '（tokens.css 之外）'));
console.log(line('跨文件重复选择器', metric.duplicateSelectors, dupes.slice(0, 5).join(' | ') + (dupes.length > 5 ? ' …' : '')));

if (WANT_GOAL) {
  console.log('\n--- 距目标（W4 验收）---');
  if (!goalGaps.length) console.log('  已全部达标 ✅');
  else for (const g of goalGaps) console.log('  · ' + g);
}

if (worse.length) {
  console.log('\n[FAIL] 有退步（棘轮只许变少，不许变多）：');
  for (const w of worse) console.log('  · ' + w);
  console.log('  → 新增样式请用 tokens.css 的 var()；确实要写入基线请跑 --reset 并在 CHANGELOG 说明理由。\n');
  process.exit(1);
}

console.log('\n[PASS] 无退步（基线：!important=' + (baseline.metric?.important ?? metric.important) +
  '，字号 ' + (baseline.metric?.fontSizes || []).length + ' 种，断点 ' + (baseline.metric?.breakpoints || []).length + ' 种）');
if (goalGaps.length) console.log('  迁移中：' + goalGaps.length + ' 项待收敛（--goal 看明细）');
console.log('');
