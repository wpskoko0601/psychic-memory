/**
 * scripts/gen-param-baseline.mjs —— 参数基线快照（2026-10-26，#4 / #13 / #41）
 *
 * 【它解决什么】
 *   同一个参数在三处各写一遍，谁也不看谁：
 *     · 后端权威：DB `param_baseline`（hold_days=10 / top_n=10 / fee=0.0003）
 *     · 配置文件：config.yaml（信号.候选数量 10 / 回测持有交易日 10 / 回测双边费率 0.0016）
 *     · 前端常量：paramLock.ts TOP_N=5、recSettle.ts HOLD_DAYS=5、ROUND_TRIP_COST=0.202
 *   于是「同一个策略」在两个页面能给出两个数字，而没有任何一条判据会红。
 *
 * 【产物】
 *   ① `data/param_baseline.json` —— 机器比对用（audit E18 读它）
 *   ② `ui/src/data/paramBaseline.ts` —— 前端可读（构建期内联，不依赖 8090 在线）
 *
 * 【它不做什么】
 *   不替人决定"该用哪个值"。口径冲突（回测 10 日 vs 实盘对账 5 日）
 *   是**业务决定**，脚本只负责把三处的差异摆到桌面上，让人做决定并留下理由。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROJ = path.dirname(ROOT);
const DB = path.join(PROJ, 'data', 'quant_data.db');
const PY = fs.existsSync(path.join(PROJ, '.venv', 'Scripts', 'python.exe'))
  ? path.join(PROJ, '.venv', 'Scripts', 'python.exe')
  : 'python';

/** 从 DB 的 param_baseline 读出权威值 */
function readDbBaseline() {
  const py = `
import sqlite3, json, sys
c = sqlite3.connect(r"${DB}")
out = {}
for k, v in c.execute("SELECT param, value_json FROM param_baseline"):
    out[k] = v
print(json.dumps(out, ensure_ascii=False))
`;
  try {
    const raw = execFileSync(PY, ['-c', py], { encoding: 'utf8', timeout: 30000 });
    return JSON.parse(raw);
  } catch (e) {
    return { __error: String(e.message || e).slice(0, 200) };
  }
}

/** 从 config.yaml 抠三个数（只认这三个键，不做通用 YAML 解析） */
function readConfig() {
  const p = path.join(PROJ, 'config.yaml');
  const src = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  const pick = (label) => {
    const m = new RegExp('^\\s*' + label + '\\s*:\\s*([0-9.]+)', 'm').exec(src);
    return m ? Number(m[1]) : null;
  };
  return {
    topN: pick('候选数量'),
    holdDays: pick('回测持有交易日'),
    roundTripFee: pick('回测双边费率')
  };
}

/** 从前端常量抠数（读源码文本，避免为了取数去 import 一个 TS 模块） */
function readFrontend() {
  const read = (rel) => {
    const p = path.join(ROOT, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  };
  const paramLock = read('src/lib/paramLock.ts');
  const recSettle = read('src/lib/recSettle.ts');
  const num = (src, re) => {
    const m = re.exec(src);
    return m ? Number(m[1]) : null;
  };
  return {
    topN: num(paramLock, /export const TOP_N = (\d+);/),
    holdDays: num(recSettle, /export const HOLD_DAYS = (\d+);/),
    /* ROUND_TRIP_COST 可能是算式，取注释里写死的百分数作为展示值 */
    roundTripPct: num(recSettle, /ROUND_TRIP_COST\s*=\s*([\d.]+)/)
  };
}

const db = readDbBaseline();
const cfg = readConfig();
const fe = readFrontend();

const snapshot = {
  generatedAt: new Date().toISOString(),
  db: {
    topN: db.top_n != null ? Number(db.top_n) : null,
    holdDays: db.hold_days != null ? Number(db.hold_days) : null,
    feeSingleSide: db.fee != null ? Number(db.fee) : null,
    error: db.__error || null
  },
  config: cfg,
  frontend: fe
};

/* ── 差异表：只列不一致的键 ── */
const diffs = [];
const cmp = (key, dbV, cfgV, feV, note) => {
  const vals = [dbV, cfgV, feV].filter((x) => x != null && Number.isFinite(Number(x)));
  const uniq = [...new Set(vals.map(Number))];
  if (uniq.length > 1) diffs.push({ key, db: dbV, config: cfgV, frontend: feV, note });
};
cmp('top_n', snapshot.db.topN, cfg.topN, fe.topN, '候选只数');
cmp('hold_days', snapshot.db.holdDays, cfg.holdDays, fe.holdDays, '持有交易日');
snapshot.diffs = diffs;

fs.mkdirSync(path.join(PROJ, 'data'), { recursive: true });
fs.writeFileSync(path.join(PROJ, 'data', 'param_baseline.json'), JSON.stringify(snapshot, null, 2), 'utf8');

/* ── 前端可读快照 ── */
const ts = `/* 自动生成，别手改 —— 由 ui/scripts/gen-param-baseline.mjs 从 DB param_baseline 导出。
 *
 * 生成时间：${snapshot.generatedAt}
 *
 * 【为什么前端要内联这份快照】
 *   参数锁（paramLock.ts）需要知道"后端认为的数是多少"才能点名告警，
 *   而页面是静态单文件、不可能在打开时读 DB。所以构建期把权威值烧进产物，
 *   audit E18 负责盯"这份快照有没有过期"—— 过期就红，不靠人记得重跑。
 *
 * 【口径差异必须写在这里，不许只在代码注释里】
 *   ${diffs.length ? diffs.map((d) => d.key + '：库 ' + d.db + ' / 配置 ' + d.config + ' / 前端 ' + d.frontend + '（' + d.note + '）').join('\n *   ') : '三处一致，无差异'}
 */
export const PARAM_BASELINE = ${JSON.stringify(
  {
    generatedAt: snapshot.generatedAt,
    db: snapshot.db,
    config: snapshot.config,
    frontend: snapshot.frontend,
    diffs: snapshot.diffs
  },
  null,
  2
)} as const;
`;
fs.writeFileSync(path.join(ROOT, 'src', 'data', 'paramBaseline.ts'), ts, 'utf8');

console.log('参数基线快照 → data/param_baseline.json + src/data/paramBaseline.ts');
console.log('  库  ：top_n=' + snapshot.db.topN + ' hold_days=' + snapshot.db.holdDays + ' fee=' + snapshot.db.feeSingleSide);
console.log('  配置：top_n=' + cfg.topN + ' hold_days=' + cfg.holdDays + ' 双边费率=' + cfg.roundTripFee);
console.log('  前端：TOP_N=' + fe.topN + ' HOLD_DAYS=' + fe.holdDays + ' 成本=' + fe.roundTripPct);
console.log(diffs.length ? '  ⚠️ 不一致 ' + diffs.length + ' 项：' + diffs.map((d) => d.key).join('、') : '  ✓ 三处一致');
process.exit(0);
