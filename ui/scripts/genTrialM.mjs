/**
 * genTrialM.mjs —— 生成 src/data/trialM.ts（任务H · 因子台账「太长不看」横幅的 m 数据源）
 *
 * 【为什么存在】
 *   横幅文案里有一个会变的数字：m（历史累计主检验数）。写死必然说谎 ——
 *   任务F 之后 m 从 86 涨到 90，写死的横幅当场过期。
 *   ⚠️ 前端拿离线数据的唯一链路 = 生成脚本 → src/data/*.ts → import（坑 #13，先例 genPledgeNum）。
 *
 * 【数据源】
 *   `FACTOR-TRIAL-LEDGER.meta.json`（仓库根，入库）—— `node scripts/trial-ledger.mjs` 从 FACTOR-REGISTRY.md
 *   解析后落盘的「机器可读 m」（audit C29 也读它，单一真源）。
 *   本脚本**只读不写**任何 _cache 文件（A28 不适用）；产物 = src/data/trialM.ts（进 git）。
 *
 * 【用法】先跑 node scripts/trial-ledger.mjs（无网络），再跑本脚本。
 *   幂等：内容没变不重写（保 mtime，不制造假警报）。
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const META = path.join(ROOT, '..', 'FACTOR-TRIAL-LEDGER.meta.json');
const OUT = path.join(ROOT, 'src', 'data', 'trialM.ts');

const meta = JSON.parse(fs.readFileSync(META, 'utf8'));
const m = Number(meta.m);
if (!Number.isInteger(m) || m <= 0) {
  console.error('✗ meta.m 不是正整数：' + String(meta.m) + '（先跑 node scripts/trial-ledger.mjs）');
  process.exit(2);
}
const nFactors = Array.isArray(meta.byFactor) ? meta.byFactor.length : 0;
if (nFactors <= 0) {
  console.error('✗ meta.byFactor 为空（先跑 node scripts/trial-ledger.mjs）');
  process.exit(2);
}
/* 新鲜度取数据自身（generatedAt），不许 wall clock（坑 #16）。
 * ⚠️ 2026-10-26 修：原来直接切 ISO 串前 10 位 —— ISO 是 **UTC**，
 *   北京时间 08:00 之前跑（例如 07:39）会被记成「昨天」⇒ 页面横幅的「数据截至」凭空早一天。
 *   ⇒ 先解析成时间，再按**本地**日历取年月日。 */
const asOf = (() => {
  /* 优先用「注册表快照时间」—— 那才是 m 的事实出处；没有才退回脚本运行时刻 */
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(meta.registryAsOf || ''))) return String(meta.registryAsOf);
  const d = new Date(String(meta.generatedAt || ''));
  if (Number.isNaN(d.getTime())) return '未知日期';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

const ts = `/**
 * 【生成文件 · 勿手改】由 scripts/genTrialM.mjs 生成（任务H · 2026-10-15）
 *
 * 数据源 = FACTOR-TRIAL-LEDGER.meta.json（仓库根，入库）（scripts/trial-ledger.mjs 从 FACTOR-REGISTRY.md
 * 解析落盘，audit C29 的同一份真源）。m 变了要重新生成：
 *   node scripts/trial-ledger.mjs && node scripts/genTrialM.mjs
 *
 * 快照：m = ${m}（${nFactors} 个因子方向）· 数据截至 ${asOf}
 */
export const TRIAL_M = ${m};
export const TRIAL_M_AS_OF = '${asOf}';
export const TRIAL_M_FACTORS = ${nFactors};
`;

/* 幂等：内容没变不重写（保 mtime，别给按时间窗的闸门制造假警报） */
if (fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === ts) {
  console.log('内容未变，不重写（保 mtime）：' + OUT);
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, ts);
  console.log('已写入 ' + OUT + '（TRIAL_M=' + m + '，截至 ' + asOf + '）');
}
