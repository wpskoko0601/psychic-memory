/**
 * probe-pickband.mjs —— 守住「取第 20~40 百分位，不取最高分」这件事
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么这个发现必须有专属守卫】
 *
 * 2026-10-10 的实测结论（`probe-bandfix.mjs` / `probe-pstability.mjs`，全区间 2010–2026）：
 *
 *   候选池按综合分从高到低分 20 个等分档，每档的次日开盘买入 / 持 10 日收益：
 *     档 0（**最高分**）0.149%，t=1.11（**不显著**）
 *     档 4（最优）      0.604%，t=5.48
 *   ⇒ **倒 U 型**。取最高分落在随机分布的 **0.0 百分位**。
 *
 *⚠️ **这个结论极其反直觉**，而且「看起来像 bug」——
 *   「排序取最高分」是所有量化工具的默认做法，谁看到这行代码都会觉得是对的。
 *   ⇒ 将来任何一次「顺手改成 slice(0, n)」都会**静默地**把工具变回最差状态，
 *      而且没有任何测试会失败（功能正常，只是选出来的票更差）。
 *
 *   ⇒ 必须有断言。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【本守卫查三件事】
 *
 *   ① **代码形状**：线上取样确实走 `pickBand`，不是 `slice(0, topN)`
 *      ⚠️ 匹配必须**带源码形状**（如 `.slice(0, topN)`），只匹配 `pickBand` 会命中注释
 *   ② **函数行为**：拿构造数组单测 `pickBand` 的边界（池太小/区间不够/正常）
 *   ③ **参数与实测一致**：`PICK_BAND_LO/HI` 必须是 20/40
 *      （20~40 是唯一在探索段(97.7)与确认段(96.0)都 ≥95 百分位的区间）
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name + (detail ? '—— ' + detail : '')); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '—— ' + detail : '')); }
};

const tmpMod = path.join(os.tmpdir(), 'ss-pb-' + process.pid + '.mjs');
await build({
  stdin: {
    contents: "export { PICK_BAND_LO, PICK_BAND_HI, pickBand } from './src/lib/paramLock';\n",
    resolveDir: ROOT, loader: 'ts'
  },
  bundle: true, format: 'esm', platform: 'node', outfile: tmpMod, logLevel: 'silent'
});
const M = await import(pathToFileURL(tmpMod).href);
try { fs.unlinkSync(tmpMod); } catch { }

console.log('═══ 1. 参数必须锁在 20~40 ═══');
/* 20~40 是 probe-pstability 实测**唯一**两段都 ≥95 百分位的区间。
 * ⚠️ 如果将来重跑验证发现别的区间也过，改这里之前必须先改 probe-pstability 的结论。 */
ok('PICK_BAND_LO = 20', M.PICK_BAND_LO === 20, String(M.PICK_BAND_LO));
ok('PICK_BAND_HI = 40', M.PICK_BAND_HI === 40, String(M.PICK_BAND_HI));
ok('区间宽度至少能装下 TOP_N=5（20~40 ⇒ 池子 100 只时装得下）',
  M.PICK_BAND_HI - M.PICK_BAND_LO >= 5,
  '宽度 ' + (M.PICK_BAND_HI - M.PICK_BAND_LO) + ' 个百分点');
ok('区间下界不为 0（**0 就是「取最高分」，实测最差**）', M.PICK_BAND_LO > 0,
  'lo=' + M.PICK_BAND_LO);
console.log('');

console.log('═══ 2. pickBand 行为（边界必须守住）═══');
/* 构造 100 只，index 即分数排名（0 = 最高分） */
const mk = (n) => Array.from({ length: n }, (_, i) => ({ i }));

{
  /* 正常：池 100，取 5 只 → 应落在 index 20~24 */
  const r = M.pickBand(mk(100), 5);
  ok('池 100 取 5 只取满', r.full === true);
  ok('取到的是第 20~24 名（不是 0~4）',
    r.picked.length === 5 && r.picked[0].i === 20 && r.picked[4].i === 24,
    'index ' + (r.picked[0]?.i) + '~' + (r.picked[r.picked.length - 1]?.i));
  ok('**绝不含 index 0（最高分那一档）**',
    !r.picked.some((x) => x.i === 0),
    r.picked.some((x) => x.i === 0) ? '**含了最高分**' : '未含');
}
{
  /* 区间装不下 5 只：池 10 ⇒ 20%~40% = index 2~4，只有 3 只 */
  const r = M.pickBand(mk(10), 5);
  ok('池 10（区间只装得下 3 只）→ 标记 full=false', r.full === false);
  ok('池 10 时仍不取最高分', !r.picked.some((x) => x.i === 0),
    '取到的 index: ' + r.picked.map((x) => x.i).join(','));
  ok('池 10 时返回的都在 [2,4] 区间内',
    r.picked.every((x) => x.i >= 2 && x.i <= 4),
    'index ' + r.picked.map((x) => x.i).join(','));
}
{
  /* 极小池：池 3 只 ⇒ 首版 floor(3*0.2)=0 ⇒ **正好取到最高分那一档**（实测最差）
   * ⚠️ 这个 bug 是靠本用例抓出来的，不是靠读代码看出来的。 */
  const r = M.pickBand(mk(3), 5);
  ok('池 3 时取到的是 1~2 名，**不是第 0 名（最高分）**',
    !r.picked.some((x) => x.i === 0),
    '取到的 index: ' + r.picked.map((x) => x.i).join(',') +
    (r.picked.some((x) => x.i === 0) ? '　**← 含最高分了**' : ''));
}
{
  /* 池 1 只：唯一那只就是最高分，但 lo=max(1,0)=1 > len=1 ⇒ 返回空
   * 宁可空推也不推最差的那只 —— 这是刻意选择。 */
  const r = M.pickBand(mk(1), 1);
  ok('池 1 时返回空（宁可空推也不推最高分那只）', r.picked.length === 0,
    '取到 ' + r.picked.length + ' 只');
}
{
  /* n=1 */
  const r = M.pickBand(mk(100), 1);
  ok('取 1 只时落在 index 20', r.picked.length === 1 && r.picked[0].i === 20,
    'index ' + r.picked[0]?.i);
}
console.log('');

console.log('═══ 3. 线上代码必须真的走 pickBand ═══');
const src = fs.readFileSync(path.join(ROOT, 'src', 'components', 'pick', 'useRecommendRun.ts'), 'utf8');

/* ⚠️⚠️ 匹配必须带源码形状，不能只匹配函数名 —— 只匹配 `pickBand` 会命中注释
 * （本项目已经踩过两次「断言命中注释」这个坑，见记忆里的长期教训第 6/7 条）。 */
ok('线上取样调用了 pickBand(...)（带调用形状，不是注释）',
  /=\s*pickBand\(\s*out\s*,\s*topN\s*\)/.test(src),
  '正则 /=\\s*pickBand\\(\\s*out\\s*,\\s*topN\\s*\\)/');

/* 反向：确认没有 `slice(0, topN)` 这种「取最高分」的写法。
 * ⚠️ 注释里可以出现（为了警告后人），所以只查**代码行**（去掉注释后再匹配）。 */
const codeOnly = src
  .split('\n')
  .map((l) => l.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, ''))
  .join('\n');
ok('代码里没有 slice(0, topN)（注释里出现是允许的，那是警告）',
  !/\.slice\(\s*0\s*,\s*topN\s*\)/.test(codeOnly),
  '代码行中匹配到 ' + (codeOnly.match(/\.slice\(\s*0\s*,\s*topN\s*\)/g) || []).length + ' 处');

ok('代码里没有 out.slice(0, ...) 的取法',
  !/out\.slice\(\s*0\s*,/.test(codeOnly),
  '匹配到 ' + (codeOnly.match(/out\.slice\(\s*0\s*,/g) || []).length + ' 处');
console.log('');

console.log('═══ 4. 变更守卫（改这两个数必须重跑验证）═══');
ok('PICK_BAND_LO 的注释里写了「改必须重跑 probe-bandfix」',
  /PICK_BAND_LO[\s\S]{0,200}probe-bandfix|probe-bandfix[\s\S]{0,400}PICK_BAND_LO/.test(
    fs.readFileSync(path.join(ROOT, 'src', 'lib', 'paramLock.ts'), 'utf8')),
  'paramLock.ts');
ok('验��脚本存在（否则参数改了没人跑）',
  fs.existsSync(path.join(ROOT, 'scripts', 'probe-bandfix.mjs')) &&
  fs.existsSync(path.join(ROOT, 'scripts', 'probe-pstability.mjs')),
  'probe-bandfix.mjs / probe-pstability.mjs');
console.log('');

console.log('结果：' + (fail ? 'FAIL' : 'PASS') + '（' + pass + '/' + (pass + fail) + '）');
process.exit(fail ? 1 : 0);