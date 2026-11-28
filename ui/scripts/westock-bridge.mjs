/**
 * westock-bridge.mjs —— 腾讯自选股 CLI 数据桥接（管线第 ② 步补源）
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【为什么有这个脚本】
 *
 * 项目三轮验证已证伪价格/技术面（Pearson ≈ 0.00167、中性化后 t=1.290、
 * 四档不单调）。未开采的路径只剩「价格之外」的横截面因子。
 *
 * 本脚本补的是 **现有管线拿不到、且不依赖披露日** 的那一类：
 *
 *   1. 行业级资金流多周期（当日 / 5日 / 20日主力净流入 + 龙头股）
 *      —— 现有 fundFlow.ts 是个股维度，没有行业多周期聚合。
 *   2. 行业估值 + **历史百分位**（PE/PB/PS/PCF/股息率各自的历史分位）
 *      —— 现有 screener 只有 pe/pb 绝对值，**没有「贵不贵」的位置信号**。
 *      分位 = 当前值在自身历史分布中的位置，是绝对值给不出的信息。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【⚠️ 为什么【不】用 westock 补财报历史 —— 这条别改】
 *
 * 实测 `westock disclosure sh600519` 只返回 **未来预约披露日**
 * （"公司预计于 2026-10-31 披露 2026 第三季报"），**不给历史实际披露日**。
 *
 * 而 fundamentals.ts 的前视守卫强依赖 noticeDate（披露日 ≤ T 才可见）。
 * 用 westock 财报补历史 ⇒ 只剩 reportDate ⇒ 按报告期取数 = 未来函数，
 * 而且是**静默失效**（看起来正常、实则含未来信息），最难发现。
 *
 * ⇒ 财报历史继续走东财 `RPT_F10_FINANCE_MAINFINADATA`（已落盘 15819 只、
 *   带 noticeDate）。本脚本**不碰**财报，只碰无需披露日的横截面数据。
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【用法】
 *
 *   node scripts/westock-bridge.mjs                    # 全量（124 行业，约 3 分钟）
 *   node scripts/westock-bridge.mjs --limit=20         # 只跑前 20 个（试跑）
 *   node scripts/westock-bridge.mjs --no-valuation     # 只拉行情榜，不拉估值（快）
 *
 * 输出：`_cache/westock/sector-panorama-<YYYY-MM-DD>.json`
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/* ⚠️ westock 装在用户目录且不在 PATH，必须用绝对路径调用 */
const WESTOCK = 'C:/Users/Administrator/.local/bin/westock.exe';
const ROOT = path.resolve(import.meta.dirname, '..');  // 卡109 补迁：根随仓走，不再硬编码旧仓
const OUT_DIR = path.join(ROOT, '_cache', 'westock');

const argv = process.argv.slice(2);
const LIMIT_ARG = argv.find((a) => a.startsWith('--limit='));
const LIMIT = LIMIT_ARG ? Number(LIMIT_ARG.split('=')[1]) : 0; // 0 = 不限
const NO_VALUATION = argv.includes('--no-valuation');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 调 CLI。返回 stdout；命令失败抛错（不静默吞掉） */
function run(args) {
  return new Promise((resolve, reject) => {
    execFile(
      WESTOCK,
      args,
      { maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`westock ${args.join(' ')} 失败: ${err.message}\n${stderr || ''}`));
          return;
        }
        resolve(stdout || '');
      }
    );
  });
}

/**
 * 解析 CLI 的 Markdown 表格输出为对象数组。
 * 忠实映射：只做「空→null、数字字符串→number」，不做任何推算。
 */
function parseTable(text) {
  const lines = String(text || '').split(/\r?\n/);
  let header = null;
  const rows = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (!header) {
      header = cells;
      continue;
    }
    if (cells.every((c) => /^-+$/.test(c))) continue; // 分隔行
    const obj = {};
    header.forEach((h, i) => {
      const v = cells[i] ?? '';
      if (v === '' || v === '-') obj[h] = null;
      else if (/^-?\d+(\.\d+)?$/.test(v)) obj[h] = Number(v);
      else obj[h] = v;
    });
    rows.push(obj);
  }
  return rows;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ymd = () => new Date().toISOString().slice(0, 10);

/* ═══ 龙头股名的风险警示闸（生成端，2026-10-12 加）════════════════════════
 *
 * 【为什么在**生成端**再挡一道】
 *   用户 2026-10-10 定的全站规矩：**风险警示股（ST/*ST/退市）不得出现**。
 *   渲染层 `SectorPanorama.tsx: leaderText()` 已经挡了（页面看不到），
 *   但**名字仍留在打包后的 JS 载荷里** —— 页面上不渲染 ≠ 数据里没有。
 *   2026-10-12 实测 4 例：教育→*ST开元、物流→*ST长投、厨卫电器→*ST帅电、
 *   房地产服务→ST明诚。⇒ 这里在落盘时就换掉，**源头不留**。
 *
 * 【判据为什么是「照抄」而不是 import】
 *   `src/utils/flags.ts` 的 `isRiskWarnName` 是 TS，本 mjs 脚本 import 不了。
 *   因此**逐层照抄同一口径**（全角→半角 / 剥行情前缀 / 任意位 ST / 退市）。
 *   ⚠️ 改动 flags.ts 时必须同步改这里；audit 的 B26 守着两处都不许留 ST。
 */
const RISK_LEADER_TEXT = '风险警示股领涨';

function isRiskWarnName(name) {
  if (!name) return false;
  let n = String(name).replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  n = n.replace(/[\s\-_.·]/g, '');
  if (!n) return false;
  let core = n;
  for (let i = 0; i < 3; i++) {
    const m = core.match(/^(?:XD|XR|DR|N|C|U|XDXR|XRDR)/i);
    if (!m) break;
    core = core.slice(m[0].length);
    if (!core) break;
  }
  if (core.includes('退市')) return true;
  if (core.startsWith('退')) return true;
  if (/退$/.test(core)) return true;
  return /ST/i.test(core);
}

/** 龙头股原样（`名称(涨幅%)`）；是风险警示股时只留「领涨事实」、不留股名 */
function safeLeader(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const name = s.replace(/[（(].*$/, '').trim();
  return isRiskWarnName(name) ? RISK_LEADER_TEXT : s;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  /* ── ① 行业行情榜：涨跌幅 + 资金流多周期 + 龙头 ── */
  console.log('① 拉取行业行情榜（资金流多周期）...');
  const rankText = await run(['sector', 'ranking', '--kind', 'industry']);
  const sectors = parseTable(rankText);
  if (!sectors.length) throw new Error('行业榜解析为空，疑似 CLI 输出格式变更');
  console.log(`   得到 ${sectors.length} 个行业`);

  const list = LIMIT > 0 ? sectors.slice(0, LIMIT) : sectors;

  /* ── ② 逐个拉估值分位（⚠️ 不支持批量，必须逐个；板块代码不可臆造） ── */
  let valOk = 0;
  let valFail = 0;
  if (!NO_VALUATION) {
    console.log(`② 逐个拉取估值分位（${list.length} 个）...`);
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      try {
        const t = await run(['sector', 'valuation', s.code]);
        const rows = parseTable(t);
        const v = rows[0];
        if (v && v.PeTTM != null) {
          s.valuation = {
            pe: num(v.PeTTM),
            pePct: num(v.PeTTMPct),
            pb: num(v.PbLF),
            pbPct: num(v.PbLFPct),
            ps: num(v.PsTTM),
            psPct: num(v.PsTTMPct),
            pcf: num(v.PcfTTM),
            pcfPct: num(v.PcfTTMPct),
            div: num(v.DivTTM),
            divPct: num(v.DivTTMPct),
            endDate: v.EndDate ?? null
          };
          valOk++;
        } else {
          valFail++; // 该板块无估值归属（正常，不是所有板块都有）
        }
      } catch {
        valFail++;
      }
      if ((i + 1) % 20 === 0) console.log(`   进度 ${i + 1}/${list.length}`);
      await sleep(120); // 轻微限速，避免打爆接口
    }
    console.log(`   估值成功 ${valOk}，无归属/失败 ${valFail}`);
  }

  /* ── ③ 落盘 ── */
  const payload = {
    t: new Date().toISOString(),
    src: 'westock-sector-ranking+sector-valuation',
    kind: 'industry',
    count: list.length,
    valuationOk: valOk,
    rows: list.map((s) => ({
      code: s.code,
      name: s.name,
      changePct: num(s.changePct),
      mainNetInflow: num(s.mainNetInflow),
      mainNetInflow5d: num(s.mainNetInflow5d),
      mainNetInflow20d: num(s.mainNetInflow20d),
      turnover: num(s.turnover),
      turnoverRate: num(s.turnoverRate),
      upCount: s.upCount ?? null,
      leader: safeLeader(s.leader),
      valuation: s.valuation ?? null
    }))
  };
  const file = path.join(OUT_DIR, `sector-panorama-${ymd()}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`\n✅ 已落盘: ${file}`);

  /* ── ④ 人话摘要：估值低 + 资金在进 = 双重信号 ── */
  const withVal = payload.rows.filter((r) => r.valuation && r.valuation.pbPct != null);
  console.log(`\n【估值分位最低 TOP10】（PB 历史分位，越低越便宜）`);
  [...withVal]
    .sort((a, b) => a.valuation.pbPct - b.valuation.pbPct)
    .slice(0, 10)
    .forEach((r, i) =>
      console.log(
        `  ${String(i + 1).padStart(2)}. ${r.name.padEnd(10)} PB ${String(r.valuation.pb).padEnd(7)} 分位 ${String(r.valuation.pbPct).padEnd(6)}%  PE ${String(r.valuation.pe ?? '-').padEnd(7)} 分位 ${r.valuation.pePct ?? '-'}%`
      )
    );

  console.log(`\n【20日主力净流入 TOP10】（单位：万元）`);
  [...payload.rows]
    .sort((a, b) => (b.mainNetInflow20d ?? 0) - (a.mainNetInflow20d ?? 0))
    .slice(0, 10)
    .forEach((r, i) =>
      console.log(
        `  ${String(i + 1).padStart(2)}. ${r.name.padEnd(10)} 20日 ${String(r.mainNetInflow20d).padEnd(12)} 5日 ${String(r.mainNetInflow5d).padEnd(12)} 当日 ${r.mainNetInflow}`
      )
    );

  /* 双重信号：估值分位 ≤ 30% 且 20日资金净流入 > 0 */
  const dual = withVal.filter((r) => r.valuation.pbPct <= 30 && (r.mainNetInflow20d ?? 0) > 0);
  console.log(`\n【双重信号】估值分位 ≤30% 且 20日主力净流入 > 0 —— 共 ${dual.length} 个`);
  dual
    .sort((a, b) => (b.mainNetInflow20d ?? 0) - (a.mainNetInflow20d ?? 0))
    .forEach((r) =>
      console.log(
        `  · ${r.name.padEnd(10)} PB分位 ${String(r.valuation.pbPct).padEnd(6)}%  20日净流入 ${r.mainNetInflow20d}  龙头 ${r.leader ?? '-'}`
      )
    );

  if (!dual.length) console.log('  （无 —— 说明便宜的板块资金还没进，或资金进的板块已不便宜）');
}

main().catch((e) => {
  console.error('❌ 失败:', e.message);
  process.exit(1);
});
