/**
 * scripts/engine/jobs/fundflow.mjs —— 资金层快照（融资融券 + 北向持股）
 *
 * 【为什么有这个作业】
 *   `src/lib/fundFlow.ts` 2026-10-09 就写好了「北向持股 / 融资融券」的取数与口径，
 *   是文档 1.3 四类资金情绪信号里**唯一没有落地**的两类
 *   （另两类主力大单净流入、龙虎榜在行情侧早有展示）。
 *   但这个文件长期**没有任何调用方** —— 页面上没有展示位、引擎作业也没排它，
 *   于是「有实现、没接上」，等于没有。本作业把这条链接到引擎。
 *
 * 【口径只在一处】
 *   取数、完整性校验（`latestCompleteMarginDate`）、环比（`northboundChange`）
 *   **全部来自 core.mjs**（= `src/lib/fundFlow.ts` 经 esbuild 打包的同一份 TS）。
 *   本文件只做三件没有口径的事：挑选日期、组装字段、落盘。
 *
 * 【两条硬规则（都是踩过的坑）】
 *   ① **两融不能取「最新日期」**。实测 2026-10-26：
 *        2026-10-23 → 2017 只（周末只入库了 45%）
 *        2026-10-22 → 4484 只
 *      按最新日期取会拿到残缺截面，而它看起来完全正常（HTTP 200、字段齐全）。
 *      ⇒ 走 `latestCompleteMarginDate()`：取近 6 日峰值的 95% 才认。
 *      **宁可晚一天，不要脏一天。**
 *   ② **北向必须标数据日期**。该接口按月更新，实测 2026-10-26 查到的是
 *      2026-09-30（滞后 3.5 周）。页面不显示日期，用户就会当当天数据看。
 *
 * 【环比怎么算】
 *   北向一期是「月」，所以 `nbChg`（持股市值环比）是**月度变化**不是日度。
 *   上一期没翻全（`prevComplete=false`）时环比一律写 null —— 不拿半个截面做差。
 *
 * 【本作业不产出的东西（写清楚，免得以后被当成 bug）】
 *   · 北向「当日净流入」：该口径 2024-08 后已停更（见 fundFlow.ts ②），不做。
 *   · 任何「判决」：只出原值，进不进排序由 FACTOR-REGISTRY 的验证流程决定。
 *
 * 【落盘】
 *   engine-data/jobs/fundflow/latest.json
 *   页面读 engine/jobs/fundflow/latest.json（scheduler 的 syncTargets 复制）
 *
 * 【手跑】
 *   node scripts/engine/jobs/fundflow.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

/** 金额取整到元：小数位对展示和因子都没意义，去掉能省 ~15% 体积 */
const yuan = (v) => (Number.isFinite(v) ? Math.round(v) : null);
/** 百分比保留 4 位（与 fundamentals 同精度） */
const pct4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);

const ymd = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};

export async function run(ctx) {
  const now = ctx.now || new Date();
  const core = ctx.core;
  const today = ymd(now);
  const pool = new Set(
    ((core && core.ALL_STOCKS) || []).map((s) => String(s[0])).filter((c) => /^\d{6}$/.test(c))
  );

  /* ── 一、融资融券 ───────────────────────────────────────────── */
  ctx.log('两融：挑「入库完整」的交易日（不取最新 —— 最新日可能只入库一半）');
  const pick = await core.latestCompleteMarginDate();
  if (!pick) throw new Error('两融：近 12 个自然日一个数据日期都查不到（接口变更？）');
  ctx.log(
    '两融日期候选 ' + pick.scanned.map((s) => s.date + '=' + s.count).join(' / ')
      + ' ⇒ 采用 ' + pick.date + '（' + pick.count + ' 只）'
  );
  if (!pick.complete) {
    ctx.log('⚠️ 近 6 个日期都没到峰值 95%，采用最新日并在 meta 标注 incomplete');
  }

  const mg = await core.fetchMarginBalance({ date: pick.date });
  if (!mg.rows.size) throw new Error('两融：' + pick.date + ' 一条都没取到（排序参数被忽略？见 fundFlow.ts）');

  const marginRows = {};
  let mgInPool = 0;
  for (const [code, m] of mg.rows) {
    /* 池内才留：接口会混入 B 股/基金，不剔会污染横截面 */
    if (pool.size && !pool.has(code)) continue;
    mgInPool++;
    marginRows[code] = {
      f: yuan(m.finBalance),                                     // 融资余额（元）
      nb: yuan(m.finBuy - m.finRepay),                            // 融资净买入（元）
      t: yuan(m.totalBalance),                                    // 两融余额（元）
      sq: yuan(m.shortBalance),                                   // 融券余额（元）
      c3: pct4(m.chg3d),                                          // 融资余额较 3 日前 %
      c5: pct4(m.chg5d),
      r: pct4(m.finBuyRatio),                                     // 融资买入占成交额 %
      p: pct4(m.pct)                                              // 当日涨跌幅 %
    };
  }
  ctx.log('两融 ' + mg.rows.size + ' 条 → 池内 ' + mgInPool + ' 只（' + mg.date + '）');

  /* ── 二、北向持股（接口只给最新一期，环比算不出来 —— 见 fundFlow.ts 的实测记录）── */
  ctx.log('北向：取最新一期（该接口按月更新，且只保留一期）');
  const nb = await core.fetchNorthboundWithPrev();
  if (!nb.date) throw new Error('北向：一条数据都没取到');
  ctx.log(
    '北向 ' + nb.date + '（' + nb.rows.size + ' 只）· 上期 ' + (nb.prevDate || '不可得（接口不开放历史）')
  );

  const northRows = {};
  let nbInPool = 0;
  let chgComputable = 0;
  for (const [code, h] of nb.rows) {
    if (pool.size && !pool.has(code)) continue;
    nbInPool++;
    const prev = nb.prev.get(code);
    /* 环比用持股市值（= 持股数 × 收盘价，含价格效应），与文档 1.3 的
       「持股市值或占流通股比例的环比变化」一致；比例差另给一个 pp 口径。 */
    const chg = nb.prevComplete ? core.northboundChange(h, prev) : NaN;
    const prevRatio = prev ? prev.holdRatio : NaN;
    const ratioDelta =
      nb.prevComplete && Number.isFinite(prevRatio) && Number.isFinite(h.holdRatio)
        ? Math.round((h.holdRatio - prevRatio) * 10000) / 10000
        : null;
    if (Number.isFinite(chg)) chgComputable++;
    northRows[code] = {
      n: h.name,
      s: yuan(h.holdShares),                                      // 持股数（股）
      m: yuan(h.holdMarketCap),                                   // 持股市值（元）
      rt: pct4(h.holdRatio),                                      // 占流通股 %
      rtD: ratioDelta,                                            // 占流通股比例较上期（pp）
      c: pct4(h.changeRate),                                      // 持股数环比 %（接口自带）
      g: pct4(chg),                                               // 持股市值环比 %（月度）
      t: h.mutualType                                             // 001=沪股通 003=深股通
    };
  }
  ctx.log('北向 池内 ' + nbInPool + ' 只 · 环比可算 ' + chgComputable
    + (nb.prevComplete ? '' : '（接口不开放历史 ⇒ 环比因子当前无产出）'));

  /* ── 三、落盘 ───────────────────────────────────────────────── */
  const out = {
    asOf: today,
    src: 'datacenter-web.eastmoney.com RPTA_WEB_RZRQ_GGMX / RPT_MUTUAL_HOLDSTOCKNORTH_STA',
    margin: {
      date: mg.date,
      count: Object.keys(marginRows).length,
      rawCount: mg.rows.size,
      /* 该日是否通过完整性校验（false 时页面要标注「可能未入库完」） */
      complete: !!pick.complete,
      scanned: pick.scanned,
      rows: marginRows
    },
    northbound: {
      date: nb.date,
      prevDate: nb.prevDate || null,
      count: Object.keys(northRows).length,
      rawCount: nb.rows.size,
      prevComplete: nb.prevComplete,
      chgComputable,
      rows: northRows
    },
    meta: {
      pool: pool.size,
      marginInPool: mgInPool,
      northInPool: nbInPool,
      /* 说明「这两批数据本身是滞后的」，页面显示时必须带上日期 */
      lagNote: '两融 T+1 披露；北向按月更新（实测滞后 3~4 周）',
      /* 没产出的东西写清楚，免得被当成 bug 或者被当成「有值但为 0」 */
      notProduced: ['northRealTimeFlow', 'northMoM'],
      notProducedWhy: {
        northRealTimeFlow: '北向实时净流入口径 2024-08 后停更',
        northMoM: '北向接口只保留最新一期，取不到上一期 ⇒ 环比（月度持股市值变化）算不出来'
      }
    }
  };

  ctx.writeJson('latest.json', out);
  ctx.log(
    '完成：两融 ' + out.margin.count + ' 只 @' + out.margin.date
      + ' · 北向 ' + out.northbound.count + ' 只 @' + out.northbound.date
  );
  return { digest: '两融' + out.margin.count + '·北向' + out.northbound.count };
}

/* ── CLI 直跑（手动补一次，不依赖调度器） ── */
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('jobs/fundflow.mjs')) {
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const JOB_DIR = path.join(ROOT, 'engine-data', 'jobs', 'fundflow');
  fs.mkdirSync(JOB_DIR, { recursive: true });
  const { buildCore } = await import('../build-core.mjs');
  await buildCore({ quiet: true });
  const core = await import(pathToFileURL(path.join(ROOT, 'engine-runtime', 'core.mjs')).href);
  const t0 = Date.now();
  run({
    id: 'fundflow',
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
