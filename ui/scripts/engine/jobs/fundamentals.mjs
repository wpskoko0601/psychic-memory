/**
 * scripts/engine/jobs/fundamentals.mjs —— 财务层快照（基本面因子的数据来源）
 *
 * 【为什么有这个作业】
 *   `src/lib/fundamentals.ts` 2026-10-09 就写好了取数与口径（东财
 *   RPT_F10_FINANCE_MAINFINADATA，字段带 `_PK` 后缀那套），但**从来没有调用方**：
 *   因子库登记了 ROE / ROA / 毛利率 / 净利率 / 负债率 / 营收增速 / 净利增速 /
 *   经营现金流质量（accrual）等基本面因子，而实际数据链路里没有财务数据，
 *   于是「因子台账」上这批因子长期只能标「未评估」。
 *   本作业把这条链补上：取数 → 按披露日截断（防前视）→ 算出因子原值 → 落盘。
 *
 * 【口径只在一处】
 *   取数、可知性判定（NOTICE_DATE <= 当天）、各因子算法**全部来自 core.mjs**
 *   （= `src/lib/fundamentals.ts` 经 esbuild 打包的同一份 TS）。
 *   本文件只做三件没有口径的事：并发控制、按「去年同季」配对、落盘。
 *
 * 【防前视，两条硬规则】
 *   ① 取数一律带 `asOf = 今天`，`isKnownAt` 只放行「披露日 <= 今天」的记录。
 *      实测接口里存在 NOTICE_DATE 为明天的记录（公告晚发），这类必须被挡掉。
 *   ② 同比配对必须**同季度**（reportDate 月日一致、年份差 1）。
 *      拿 Q1 比 Q3 是错的 —— 这一点 `revYoYOf / profitYoYOf` 里已断言，
 *      本文件负责把「去年同季」那一行找出来。
 *
 * 【本作业不产出的东西（写清楚，免得以后被当成 bug）】
 *   · 营收三年 CAGR 用「最近一期年报 vs 三年前年报」，与本期的季报无关；
 *     翻页深度不够三期年报时回落 null（不猜）。
 *   · PS / PCF：要 总市值 ÷ 营收、总市值 ÷ 经营现金流，市值在 quotes 侧，
 *     跨作业拼装属于另一个口径，本期不做。
 *   · 任何「判决」：本作业只出原值，好不好由评估链路说了算。
 *
 * 【落盘】
 *   engine-data/jobs/fundamentals/latest.json
 *   页面读 engine/jobs/fundamentals/latest.json（scheduler 的 syncTargets 复制）
 *
 * 【手跑】
 *   node scripts/engine/jobs/fundamentals.mjs
 *   FUNDAMENTALS_LIMIT=800 node scripts/engine/jobs/fundamentals.mjs   # 联调
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * 全市场翻页深度。要算同比，每个票必须同时拿到「本期 + 去年同季」，
 * 而接口按披露日倒序、且池内约占五成（其余是北交所/退市/非 A 股），
 * 实测（带第二排序键、可复现翻页）：85k 条 ≈ 170 页 ≈ 16 个会计期，
 * 覆盖 2026Q3 一路回到 2022Q4 —— 同比（去年同期）与三年 CAGR（三期年报）都够。
 * 代价：单次约 3 分钟、内存 ~80MB —— 每天一次，可接受。
 */
const FETCH_LIMIT = 85000;
const FETCH_MAX_PAGES = 170;
/** 东财单页上限 */
const PAGE = 500;

const ymd = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};

/** 去年同季：reportDate 的月日相同、年份减一 */
function sameQuarterLastYear(reportDate) {
  const y = Number(reportDate.slice(0, 4));
  return String(y - 1) + reportDate.slice(4);
}

export async function run(ctx) {
  const now = ctx.now || new Date();
  const core = ctx.core;
  const all = (core && core.ALL_STOCKS) || [];
  const pool = new Set(all.map((s) => String(s[0])).filter((c) => /^\d{6}$/.test(c)));
  if (pool.size === 0) throw new Error('ALL_STOCKS 为空，无法确定取数范围');

  const today = ymd(now);
  const limit = Number(process.env.FUNDAMENTALS_LIMIT || 0);
  if (limit > 0) ctx.log('联调模式：只取 ' + limit + ' 条原始记录');

  ctx.log('取财务数据：asOf=' + today + ' · 池 ' + pool.size + ' 只 · 上限 '
    + (limit || FETCH_LIMIT) + ' 条 / ' + FETCH_MAX_PAGES + ' 页');

  const raw = await core.fetchFundamentals({
    asOf: today,
    limit: limit || FETCH_LIMIT,
    maxPages: FETCH_MAX_PAGES,
    /* 深翻：必须翻到「去年同季」那批记录，否则同比一律算不出 */
    deep: true,
    /* 按报告期翻：每期约 5000 条 / 10 页，5 个季度即可覆盖全市场同比配对。
       按披露日翻则是不成比例的（一天几百条），凑不齐配对。 */
    sortBy: 'report'
  });
  if (!raw.length) throw new Error('财务数据一条都没取到（接口列名变更？见 fundamentals.ts 的 9501 说明）');

  /* 第二趟：三年前的年报。主趟只回到 ~2024Q4（170 页），CAGR 的「三年前那一端」
     翻不到，直接按报告期点名取，省掉 2/3 请求。
     取两个候选年份：最新年报是「去年」还是「前年」取决于当时是否已披露完。 */
  const y = now.getFullYear();
  const annDates = [y - 3 + '-12-31', y - 4 + '-12-31'];
  ctx.log('补取年报：' + annDates.join(' / '));
  const annualRaw = await core.fetchFundamentals({
    asOf: today,
    reportDates: annDates,
    limit: 40000,
    maxPages: 90,
    /* 同样必须 deep：接口里 Q260035 这类非 A 股占了大半，首屏全是它们，
       不深翻会在第 1 页就早停（实测只拿到 221 条有效记录） */
    deep: true
  });
  ctx.log('年报补取 ' + annualRaw.length + ' 条');

  /* 只留池内 A 股：接口会混入非池代码，不剔会污染横截面 */
  const byCode = new Map();
  let inPool = 0;
  for (const r of raw.concat(annualRaw)) {
    if (!pool.has(r.code)) continue;
    inPool++;
    let arr = byCode.get(r.code);
    if (!arr) { arr = []; byCode.set(r.code, arr); }
    arr.push(r);
  }
  ctx.log('原始 ' + raw.length + ' 条 → 池内 ' + inPool + ' 条 / ' + byCode.size + ' 只');

  const rows = {};
  let missingYoY = 0;
  for (const [code, arr] of byCode) {
    /* 最新一条按**披露日**（不是报告期）—— 披露日才是「当时可知」的时点 */
    arr.sort((a, b) => (a.noticeDate < b.noticeDate ? 1 : a.noticeDate > b.noticeDate ? -1 : 0));
    const cur = arr[0];
    if (!cur) continue;

    const wantPrev = sameQuarterLastYear(cur.reportDate);
    const prev = arr.find((x) => x.reportDate === wantPrev);
    /* 三年营收 CAGR 用**最近一期年报**算，而不是拿本期（可能是季报）去算：
       `revenueCagrOf` 内部断言「两端都必须是 12 月」，季报期一律返回 undefined。
       若直接拿 cur 去算，全市场 CAGR 会全是 null —— 口径对，但等于没做。 */
    const annual = arr.find((x) => x.reportDate.slice(5) === '12-31');
    const annual3y = annual
      ? arr.find((x) => x.reportDate === String(Number(annual.reportDate.slice(0, 4)) - 3) + annual.reportDate.slice(4))
      : undefined;

    const numOrNull = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);
    const revYoY = core.revYoYOf(cur, prev);
    const profitYoY = core.profitYoYOf(cur, prev);
    if (revYoY === undefined && profitYoY === undefined) missingYoY++;

    rows[code] = {
      /* 报告期 / 披露日（页面要显示「数据截至哪天」时必须用它，不能用抓取日） */
      rpt: cur.reportDate,
      notice: cur.noticeDate,
      roe: numOrNull(core.roeOf(cur)),                  // %
      roa: numOrNull(core.roaOf(cur)),                  // %
      gm: numOrNull(core.grossMarginOf(cur)),            // 毛利率 %
      nm: cur.netMargin !== undefined ? numOrNull(cur.netMargin) : null,  // 净利率 %
      dr: numOrNull(core.debtRatioOf(cur)),              // 资产负债率 %
      revYoY: numOrNull(revYoY),                         // %
      profitYoY: numOrNull(profitYoY),                   // %
      accr: numOrNull(core.accrualOf(cur)),              // %（越大越差，见 factorLibrary sign=-1）
      revCagr: annual ? numOrNull(core.revenueCagrOf(annual, annual3y)) : null
    };
  }

  const count = Object.keys(rows).length;
  if (count === 0) throw new Error('池内一只都没匹配到财务记录');

  const notices = Object.values(rows).map((r) => r.notice).filter(Boolean).sort();
  const out = {
    asOf: today,
    src: 'datacenter-web.eastmoney.com RPT_F10_FINANCE_MAINFINADATA',
    /* 数据本身是 T+1/T+多：最新披露日可能早于 asOf，页面必须显示这个日期 */
    latestNotice: notices[notices.length - 1] || null,
    meta: {
      pool: pool.size,
      covered: count,
      missing: pool.size - count,
      rawRows: raw.length + annualRaw.length,
      inPoolRows: inPool,
      fetcher: 'fetchFundamentals(asOf=' + today + ', deep=true, sortBy=report, limit=' + (limit || FETCH_LIMIT) + ', maxPages=' + FETCH_MAX_PAGES + ')',
      pageSize: PAGE,
      /* 有这个字段的票 = 同比可算；其余是「去年同季没披露」，不是取数失败 */
      yoyComputable: count - missingYoY,
      notProduced: ['ps', 'pcf']
    },
    rows
  };

  ctx.writeJson('latest.json', out);
  ctx.log('完成：' + count + '/' + pool.size + ' 只 · 最新披露日 ' + (out.latestNotice || '—')
    + ' · 同比可算 ' + (count - missingYoY) + ' 只');
  return { digest: count + '/' + pool.size };
}

/* ── CLI 直跑（手动补一次，不依赖调度器） ── */
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('jobs/fundamentals.mjs')) {
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const JOB_DIR = path.join(ROOT, 'engine-data', 'jobs', 'fundamentals');
  fs.mkdirSync(JOB_DIR, { recursive: true });
  const { buildCore } = await import('../build-core.mjs');
  await buildCore({ quiet: true });
  const core = await import(pathToFileURL(path.join(ROOT, 'engine-runtime', 'core.mjs')).href);
  const t0 = Date.now();
  run({
    id: 'fundamentals',
    now: new Date(),
    root: ROOT,
    core,
    jobDir: JOB_DIR,
    log: (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m),
    writeJson: (rel, obj) => {
      const p = path.join(JOB_DIR, rel);
      fs.writeFileSync(p, JSON.stringify(obj));
      console.log('写入 ' + p + '（' + (fs.statSync(p).size / 1024).toFixed(0) + 'KB）');
    }
  }).then((r) => console.log('done', r, ((Date.now() - t0) / 1000).toFixed(1) + 's'))
    .catch((e) => { console.error('FAIL', e); process.exit(1); });
}
