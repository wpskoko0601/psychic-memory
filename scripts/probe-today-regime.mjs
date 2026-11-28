/**
 * 实测「今天荐股页出几只」—— 拿展示池的线上实时涨幅算上涨占比 → 情绪档 → 出票只数。
 * 口径照 src/lib/regimeConfig.ts：upRatio = pct>0 的占比；档位链只在 currentRegime 一处。
 * 用法: node scripts/probe-today-regime.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const SITE = process.env.SITE || 'https://stockscope-85624.app.workbuddy.host';

/* ⚠️ 口径说明：`display` 池在前端静态表 stockList.ts 里，`pool_registry` 只有它的 size、
 *   **没有成员行**（实测 pool_registry_member 只有 authority/daily/research）
 *   ⇒ 这里用 `research` 池（adj_factor 覆盖）作代理。
 *   两池只数与差值**从注册表读**，不写死在注释里：旧文案写死过 4935/4716/差219，
 *   三个数后来全漂了（display 真值还与页面差 1，见 pool_registry 的 off-by-one 修复）。
 *   代理与展示池的差对「上涨占比」这个比率的影响远小于测量误差；
 *   档位边界(30/45/60/75)附近若判档不稳，以页面自身读数为准。 */
const db = new DatabaseSync(path.join(ROOT, 'data', 'quant_data.db'), { readOnly: true });
const codes = db
  .prepare("select code from pool_registry_member where pool_id='research' order by code")
  .all()
  .map((r) => r.code);
const sizes = Object.fromEntries(
  db.prepare('select pool_id, size from pool_registry').all().map((r) => [r.pool_id, r.size]),
);
db.close();
const gap = sizes.display != null && sizes.research != null ? sizes.display - sizes.research : null;
console.log('research pool (display 代理) =', codes.length, 'codes');
console.log('注册表只数: display =', sizes.display ?? '未知', '/ research =', sizes.research ?? '未知',
  '/ 差 =', gap ?? '算不出', '（display 无成员行，故用 research 代理）');

const prefix = (c) => (c.startsWith('6') ? 'sh' : 'sz');
const groups = [];
for (let i = 0; i < codes.length; i += 60) groups.push(codes.slice(i, i + 60));

const pctOf = (text) => {
  const m = String(text).match(/="([^"]*)"/);
  if (!m) return null;
  const f = m[1].split('~');
  const v = Number(f[32]);
  return Number.isFinite(v) ? v : null;
};

let done = 0;
const pcts = [];
const CONC = 8;
for (let i = 0; i < groups.length; i += CONC) {
  const slice = groups.slice(i, i + CONC);
  const texts = await Promise.all(
    slice.map(async (g) => {
      const url = 'https://qt.gtimg.cn/q=' + g.map((c) => prefix(c) + c).join(',');
      try {
        const r = await fetch(SITE + '/api/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: [url] })
        });
        const j = await r.json();
        const it = (j.results || [])[0];
        return it && it.ok ? it.text : '';
      } catch {
        return '';
      }
    })
  );
  for (const t of texts) {
    for (const line of String(t).split(';')) {
      const p = pctOf(line);
      if (p !== null) pcts.push(p);
    }
  }
  done += slice.length;
  if (done % 240 === 0) console.log('  fetched groups', done, '/', groups.length);
}

const up = pcts.filter((p) => p > 0).length;
const ratio = pcts.length ? (up / pcts.length) * 100 : NaN;
const regime =
  !Number.isFinite(ratio) ? 'n/a'
    : ratio < 30 ? 'freeze 冰点（不出票，改盘点自选股）'
      : ratio < 45 ? 'repair 修复期'
        : ratio < 60 ? 'warm 发酵期'
          : ratio < 75 ? 'hot 强势期'
            : 'froth 过热期（压缩到 2 只）';
const TOPN = { freeze: 0, repair: 3, warm: 5, hot: 5, froth: 2 };
const key = regime.split(' ')[0];

console.log('\n==== 今天（实时）市场情绪实测 ====');
console.log('  有效报价样本 =', pcts.length);
console.log('  上涨家数     =', up);
console.log('  上涨占比     =', ratio.toFixed(2) + '%');
console.log('  情绪档       =', regime);
console.log('  ⇒ 荐股页今日出票只数（REGIME_TOPN）=', TOPN[key]);
