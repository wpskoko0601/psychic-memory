// gen-readings.mjs —— 从代码扫出「对外读数点」全集（不靠记忆）
// 用法：node ui/scripts/gen-readings.mjs          # 生成 docs/读数点清单.md
//        node ui/scripts/gen-readings.mjs --json   # 输出 JSON（供守卫比对）
//
// 什么是「对外读数点」：界面上会给用户看的一个数/一句话里的动态值。
// 判定规则（机械、可复核）：
//   ① JSX 文本位置（含中文量词/数字字面量）且含 {expr}
//   ② expr 本身是数值型表达式（.length / Math. / fmtPct / count / price / score …）
//   ③ 排除：className / style / key / id / href / src / alt / title / aria-* / on* / 事件体
// 输出：docs/读数点清单.md（机器生成 + 逐点「来源表达式」）+ docs/读数点清单.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = path.dirname(UI);
const SRC = path.join(UI, 'src');

/** 属性名白名单：这些位置不是「读数」 */
const ATTR_SKIP = new Set([
  'className', 'style', 'key', 'id', 'href', 'src', 'alt', 'title', 'placeholder',
  'type', 'name', 'role', 'tabIndex', 'target', 'rel', 'width', 'height', 'viewBox',
  'd', 'fill', 'stroke', 'strokeWidth', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y',
  'x1', 'y1', 'x2', 'y2', 'points', 'offset', 'stopColor', 'stopOpacity',
  'opacity', 'fontSize', 'textAnchor', 'dominantBaseline', 'strokeDasharray',
]);
const NUMERIC_HINT = /(\.length\b|Math\.|fmtPct|fmtPct1|fmtNum|fmtMoney|toFixed|Number\(|parseFloat|parseInt|count|Count|total|Total|score|Score|price|Price|amount|Amount|ratio|Ratio|upRatio|nav|NAV|pnl|Pnl|pct|chg|limit)/;

/** 拆出 JSX 里的 {expr}（支持一层嵌套花括号，够用） */
function extractExprs(line) {
  const out = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '{') continue;
    // 排除 {{...}} 里的第一层花括号误判：简单处理
    let depth = 0, j = i, inStr = null;
    for (; j < line.length; j++) {
      const ch = line[j];
      if (inStr) { if (ch === inStr && line[j - 1] !== '\\') inStr = null; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) break; }
    }
    if (depth !== 0) continue;
    const expr = line.slice(i + 1, j).trim();
    if (expr) out.push({ expr, start: i });
    i = j;
  }
  return out;
}

/** 该行是不是「在渲染文本」而不是在写属性 */
function inRenderPosition(line, exprStart) {
  const before = line.slice(0, exprStart);
  // 属性赋值形态：xxx={  → 排除
  const attr = /([A-Za-z][\w-]*)\s*=\s*$/.exec(before);
  if (attr) {
    const name = attr[1];
    if (ATTR_SKIP.has(name)) return false;
    if (/^aria-/.test(name)) return false;
    if (/^on[A-Z]/.test(name)) return false;
    // 其它属性位置（如 value={}、label={}）——不是面向用户的读数
    return false;
  }
  return true;
}

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (/\.(tsx|ts)$/.test(e.name)) acc.push(p);
  }
  return acc;
}

const readings = [];
const files = walk(SRC).filter((f) => /\.tsx$/.test(f)); // 读数只出现在组件里
for (const f of files) {
  const rel = path.relative(UI, f).split(path.sep).join('/');
  const raw = fs.readFileSync(f, 'utf8');
  const lines = raw.split(/\r?\n/);
  let inBlockComment = false;
  lines.forEach((ln, i) => {
    const trimmed = ln.trim();
    if (inBlockComment) { if (trimmed.includes('*/')) inBlockComment = false; return; }
    if (trimmed.startsWith('/*')) { if (!trimmed.includes('*/')) inBlockComment = true; return; }
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
    // 去掉行尾注释（避免注释里的字面量被当读数）
    const code = ln.replace(/\s\/\/.*$/, '');
    if (!code.trim()) return;
    // 排除 import / export / 类型定义行 —— 那不是读数
    if (/^\s*(import|export)\b/.test(code)) return;
    if (/^\s*(type|interface)\s+\w/.test(code)) return;
    for (const { expr, start } of extractExprs(code)) {
      if (!inRenderPosition(code, start)) continue;
      // 去掉 {expr} 之后的字面量文本（JSX 文本节点）
      const after = code.slice(start + expr.length + 2);
      const literal = after.replace(/^\s*\{[^}]*\}\s*/, '').replace(/<[^>]*>/g, ' ').trim();
      /* ⚠️ 判定口径（2026-11-04 反向验证时改过）：
         原先要求「字面量含量词/数字」或「表达式含特定关键词」才收 ——
         ⇒ **纯数据值会漏**（如 `{brandNewMetric.value}`、`{stock.name}`、日期字符串）。
         漏一个 = 清单不等于全集 = 守卫失效（自欺欺人）。
         ⇒ 改成：**渲染位置的所有动态值都收**，用排除规则滤噪音。
         宁可多收（台账里多几族待核），不可漏收。 */
      // 明显不是读数的：布尔开关/常量/样式片段
      if (/^(true|false|null|undefined|\{|\})/.test(expr)) continue;
      if (/^['"`].*['"`]$/.test(expr)) continue;      // 纯字符串字面量
      if (/^(style|className)\b/.test(expr)) continue;
      // 类型注解形态（`price: number` / `total: list.length`）⇒ 是签名不是读数
      if (/^[A-Za-z_$][\w$]*\s*:\s*(number|string|boolean|any|unknown)\b/.test(expr)) continue;
      if (/^[A-Za-z_$][\w$]*\s*:\s*\{/.test(expr)) continue;
      // 解构参数形态（`{ count, up, down }`）⇒ 是签名
      if (/^\{[^:{}]*\}$/.test(expr)) continue;
      // 事件处理器 / 布尔开关的渲染形态（`onClick={fn}` 已被属性排除，这里挡 `cond && <x/>` 的条件）
      if (/^(cond|condition|is|has|show|visible|open|active|ready|loading|disabled)\b/i.test(expr) && !/(\.|\)|\])/.test(expr)) continue;
      readings.push({
        file: rel,
        line: i + 1,
        expr: expr.replace(/\s+/g, ' ').slice(0, 160),
        literal: literal.replace(/\s+/g, ' ').slice(0, 60),
      });
    }
  });
}

// 去重（同一 file+line+expr）
const seen = new Set();
const uniq = [];
for (const r of readings) {
  const k = `${r.file}:${r.line}:${r.expr}`;
  if (seen.has(k)) continue;
  seen.add(k);
  uniq.push(r);
}

/** 供外部调用的扫描结果（台账脚本用它对**当前代码**实时扫描，不读落盘 json） */
export function scanReadings() {
  return { readings: uniq, fileCount: files.length };
}

/* ---------- 写盘（只在直接运行时执行；被 import 时只提供 scanReadings） ---------- */
function writeAll() {
/* ---------- 输出 JSON ---------- */
const jsonPath = path.join(ROOT, 'docs', '读数点清单.json');
fs.writeFileSync(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), readings: uniq }, null, 1), 'utf8');

/* ---------- 输出 Markdown ---------- */
const L = [];
L.push('# 读数点清单（机器生成 · 勿手改）');L.push('');
L.push('> 由 `ui/scripts/gen-readings.mjs` 从 **代码**扫出；重新生成：');
L.push('> ```bash');
L.push('> node ui/scripts/gen-readings.mjs');
L.push('> ```');
L.push('>');
L.push('> **这是「巡检不放过任何地方」的清单本体**：界面上的每一个对外读数点都必须在这里，');
L.push('> 且必须在 `docs/读数点台账.md` 里有巡检结论。');
L.push('> 守卫 `C34`：台账覆盖条数必须 == 本清单条数，差一条报 P1。');
L.push('');
L.push(`- 组件文件数：**${files.length}**`);
L.push(`- 对外读数点：**${uniq.length}**`);
L.push('');
L.push('## 按文件');
L.push('');
const byFile = new Map();
for (const r of uniq) {
  if (!byFile.has(r.file)) byFile.set(r.file, []);
  byFile.get(r.file).push(r);
}
const sorted = [...byFile.entries()].sort((a, b) => b[1].length - a[1].length);
for (const [f, rs] of sorted) {
  L.push(`### \`${f}\` —— ${rs.length} 点`);
  L.push('');
  for (const r of rs) {
    L.push(`- L${r.line} \`${r.expr}\`${r.literal ? ` · 文案「${r.literal}」` : ''}`);
  }
  L.push('');
}
fs.writeFileSync(path.join(ROOT, 'docs', '读数点清单.md'), L.join('\n'), 'utf8');

console.log(`读数点清单已生成：${files.length} 个组件文件 / ${uniq.length} 个读数点`);
console.log('  docs/读数点清单.md');
console.log('  docs/读数点清单.json');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  writeAll();
}
