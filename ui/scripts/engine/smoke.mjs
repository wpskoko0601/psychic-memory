/**
 * scripts/engine/smoke.mjs —— 引擎冒烟（卡103 · P0 第一动作，甲方补丁①）
 *
 * 【它要证明的唯一一件事】
 *   `engine-runtime/core.mjs` 能在 **Node 里 import 并跑出确定结果**，
 *   没有 window / document / localStorage 混进来。
 *   这一步不过，后面所有 job 都不用谈 —— 硬搬带 DOM 的代码只会"编译过、跑起来全错"。
 *
 * 【三种结论】
 *   ok            函数能调、结果与冻结期望逐值相同
 *   import-only   能 import（说明 import 期干净），但需要真实输入才有意义 ⇒ 留到 P2/P3 接真数据
 *   fail          抛错 / 结果不符 / 引用了浏览器全局
 *
 * 跑法：node scripts/engine/smoke.mjs [--no-build]
 * 产物：engine-data/smoke/latest.json（体检 A6 与 status.mjs 都会读）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OUT_DIR = path.join(ROOT, 'engine-data', 'smoke');
const CORE = path.join(ROOT, 'engine-runtime', 'core.mjs');
const NO_BUILD = process.argv.includes('--no-build');

const results = [];
const t0 = Date.now();

function push(id, name, verdict, detail, ms) {
  results.push({ id, name, verdict, detail, ms });
}

/** 断言工具：期望值走 JSON 深比较，避免浮点/顺序误判 */
function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function main() {
  /* ── 0. 打包（P0 每跑一次都重打，确保测的是当前源码） ── */
  let meta = null;
  try {
    const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'engine', 'build-core.mjs')).href);
    if (!NO_BUILD) meta = await mod.buildCore({ quiet: true });
    else meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine-runtime', 'core.meta.json'), 'utf8'));
    push('S0', 'core.mjs 打包', 'ok', (meta.bytes / 1024).toFixed(0) + 'KB · ' + meta.md5.slice(0, 8));
  } catch (e) {
    push('S0', 'core.mjs 打包', 'fail', String(e && e.message ? e.message : e));
    return finish();
  }

  /* ── 1. 纯 Node 环境下 import（这里抛错=模块顶层碰了浏览器） ── */
  let core;
  try {
    core = await import(pathToFileURL(CORE).href + '?t=' + Date.now());
    push('S1', 'Node 下 import 成功（import 期不碰 window/localStorage）', 'ok', 'exports ' + Object.keys(core).length + ' 个');
  } catch (e) {
    push('S1', 'Node 下 import 成功（import 期不碰 window/localStorage）', 'fail', String(e && e.message ? e.message : e));
    return finish();
  }

  /* ── 2. 全局污染：两层检测 ──
     ① 源码里不许出现**调用形态**的浏览器全局（`localStorage.` / `window.` …）；
        ⚠️ 只认调用形态：PAGE_ONLY 登记簿的说明文字里写着 "localStorage" 是**登记**，不是使用。
     ② 运行时沙箱：把 localStorage/window/document 定义成"一碰就抛"的 getter，再跑一遍核心函数 ——
        能区分「模块里带着这个函数」与「引擎真的用了它」，比字符串扫描可信。 */
  const src = fs.readFileSync(CORE, 'utf8');
  const banned = [/localStorage\s*[.(]/, /sessionStorage\s*[.(]/, /\bwindow\s*\./, /\bdocument\s*\./];
  const hit = banned.filter((re) => re.test(src)).map((re) => String(re));
  push('S2', '产物源码无浏览器全局调用（PAGE_ONLY 登记文字不算）', hit.length ? 'fail' : 'ok',
    hit.length ? '命中 ' + hit.join(',') : 'localStorage/window/document 调用形态全无');

  let sandbox = { ok: true, err: '' };
  try {
    const guard = (k) => Object.defineProperty(globalThis, k, {
      configurable: true,
      get() { throw new Error('engine touched ' + k); }
    });
    ['localStorage', 'sessionStorage', 'window', 'document'].forEach(guard);
    const fresh = await import(pathToFileURL(CORE).href + '?sandbox=' + Date.now());
    fresh.computeAuctionCounts([{ code: '600000', pct: 1, open: 10.1, prevClose: 10, amount: 1 }]);
    fresh.buildSnapshot(fresh.computeAuctionCounts([{ code: '600000', pct: 1, open: 10.1, prevClose: 10, amount: 1 }]), '2026-10-20', 1, [], 'auto');
    fresh.advancePaper({ version: 1, startDate: '2026-10-01', deadlineSeed: 'x', builtAt: '2026-10-19', trades: [] }, { barsOf: () => [] });
    fresh.worstLevel(['green']);
    fresh.isTradingDay(new Date('2026-10-20T10:00:00+08:00'));
  } catch (e) {
    sandbox = { ok: false, err: String(e && e.message ? e.message : e) };
  } finally {
    ['localStorage', 'sessionStorage', 'window', 'document'].forEach((k) => { try { delete globalThis[k]; } catch { /* */ } });
  }
  push('S2b', '运行时沙箱：浏览器全局一碰就抛，核心函数照跑', sandbox.ok ? 'ok' : 'fail',
    sandbox.ok ? '五个函数在"无浏览器"环境下结果正常' : sandbox.err);

  /* ── 3. 逐个函数：能调 + 结果对 ── */
  const cases = [
    {
      id: 'F1',
      name: 'isTradingDay 2026-10-20 = true（周二工作日）',
      run: () => core.isTradingDay(new Date('2026-10-20T10:00:00+08:00')),
      want: true
    },
    {
      id: 'F2',
      name: 'isTradingDay 2026-10-02 = false（国庆休市）',
      run: () => core.isTradingDay(new Date('2026-10-02T10:00:00+08:00')),
      want: false
    },
    {
      id: 'F3',
      name: 'computeAuctionCounts 5 只样本（2 高 1 低 1 平 1 无价）',
      run: () => {
        const c = core.computeAuctionCounts([
          { code: '600000', pct: 10, open: 11, prevClose: 10, amount: 1e8 },
          { code: '300001', pct: 2.5, open: 10.25, prevClose: 10, amount: 2e7 },
          { code: '600001', pct: -1.2, open: 9.88, prevClose: 10, amount: NaN },
          { code: '600002', pct: 0.01, open: 10, prevClose: 10, amount: 5e6 },
          { code: '600003', pct: NaN, open: NaN, prevClose: 10, amount: NaN }
        ]);
        return { up: c.upCount, down: c.downCount, flat: c.flatCount, total: c.totalCount, lu: c.limitUpCount, ratio: +c.upRatio.toFixed(2) };
      },
      want: { up: 2, down: 1, flat: 1, total: 4, lu: 1, ratio: 50 }
    },
    {
      id: 'F4',
      name: 'buildSnapshot 无历史基线 ⇒ callAmountRatio = NaN（不编 0）',
      run: () => {
        const c = core.computeAuctionCounts([
          { code: '600000', pct: 1, open: 10.1, prevClose: 10, amount: 3e8 },
          { code: '600001', pct: -1, open: 9.9, prevClose: 10, amount: 1e8 }
        ]);
        const s = core.buildSnapshot(c, '2026-10-20', 1760923560000, [], 'auto');
        return { ratioIsNaN: Number.isNaN(s.callAmountRatio), base: s.ratioBaseDays, regime: typeof s.regime, src: s.source };
      },
      want: { ratioIsNaN: true, base: 0, regime: 'string', src: 'auto' }
    },
    {
      id: 'F5',
      name: 'worstLevel([green,yellow,red]) = red（三档取最坏）',
      run: () => core.worstLevel(['green', 'yellow', 'red']),
      want: 'red'
    },
    {
      id: 'F6',
      name: 'advancePaper 空仓快照 ⇒ trades=[]、stats 有对象（纯函数可跑）',
      run: () => {
        const r = core.advancePaper(
          { version: 1, startDate: '2026-10-01', deadlineSeed: 'x', builtAt: '2026-10-19', trades: [] },
          { barsOf: () => [] }
        );
        return { n: r.trades.length, stats: typeof r.stats };
      },
      want: { n: 0, stats: 'object' }
    },
    {
      id: 'F7',
      name: 'regimeOfUpRatio(60) 返回档位字符串（与页面同一个判定函数）',
      run: () => typeof core.regimeOfUpRatio(60),
      want: 'string'
    }
  ];

  for (const c of cases) {
    const s = Date.now();
    try {
      const got = c.run();
      const ok = eq(got, c.want);
      push(c.id, c.name, ok ? 'ok' : 'fail', ok ? JSON.stringify(got) : '期望 ' + JSON.stringify(c.want) + ' · 实际 ' + JSON.stringify(got), Date.now() - s);
    } catch (e) {
      push(c.id, c.name, 'fail', String(e && e.message ? e.message : e), Date.now() - s);
    }
  }

  /* ── 4. 需要真输入才有意义的：只验"在库里、是函数"，P2/P3 再接 ── */
  for (const fn of ['probeDataHealth', 'probeSignalDecay', 'probeDeviation']) {
    const ok = typeof core[fn] === 'function';
    push(fn === 'probeDataHealth' ? 'I1' : fn === 'probeSignalDecay' ? 'I2' : 'I3',
      fn + ' 已导出（真输入在 P2 接，不在冒烟里编数）',
      ok ? 'import-only' : 'fail', ok ? 'function' : '缺失');
  }

  /* ── 5. 页面侧登记簿必须存在（证明"拆不动就留"这条被写下来了） ── */
  const pageOnly = Array.isArray(core.PAGE_ONLY) ? core.PAGE_ONLY : [];
  push('S3', '页面侧清单 PAGE_ONLY 已登记（≥4 项，含 localStorage 依赖）',
    pageOnly.length >= 4 && pageOnly.every((x) => x.name && x.file && x.why) ? 'ok' : 'fail',
    pageOnly.length + ' 项：' + pageOnly.map((x) => x.file.split('/').pop()).join(' / '));

  return finish();
}

function finish() {
  const bad = results.filter((r) => r.verdict === 'fail');
  const report = {
    at: new Date().toISOString(),
    ms: Date.now() - t0,
    ok: bad.length === 0,
    counts: {
      ok: results.filter((r) => r.verdict === 'ok').length,
      'import-only': results.filter((r) => r.verdict === 'import-only').length,
      fail: bad.length
    },
    core: fs.existsSync(path.join(ROOT, 'engine-runtime', 'core.meta.json'))
      ? JSON.parse(fs.readFileSync(path.join(ROOT, 'engine-runtime', 'core.meta.json'), 'utf8'))
      : null,
    results
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'latest.json'), JSON.stringify(report, null, 1) + '\n', 'utf8');
  for (const r of results) {
    const tag = r.verdict === 'ok' ? '✓' : r.verdict === 'import-only' ? '·' : '✗';
    console.log(' ' + tag + ' ' + r.id + ' ' + r.name + (r.verdict === 'ok' ? '' : '  —— ' + r.detail));
  }
  console.log('\n 冒烟 ' + (report.ok ? '通过' : '**失败**') + '：ok ' + report.counts.ok + ' · import-only ' + report.counts['import-only'] + ' · fail ' + report.counts.fail + '（' + report.ms + 'ms）');
  if (bad.length) {
    console.log(' ⚠️ 冒烟不过就不许动工（补丁①）：先把 ' + bad.map((b) => b.id).join('/') + ' 的依赖拆开，拆不动就登记到 PAGE_ONLY 并留页面侧。');
    process.exit(2);
  }
}

main().catch((e) => {
  console.error('✗ 冒烟脚本自身出错：' + (e && e.stack ? e.stack : e));
  process.exit(3);
});
