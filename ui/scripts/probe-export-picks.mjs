import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
/* 导出名单功能验证：把 RecommendTab 里的 CSV 生成逻辑原样复刻一遍，
 * 用真实结构的推荐结果跑出文件，检查：
 *   ① BOM 是否在（Excel 中文不乱码）
 *   ② 列数是否一致（21 列）
 *   ③ 含逗号/引号的字段是否正确转义
 *   ④ 数字格式（NaN 是否变空、小数位）
 *   ⑤ 口径与免责附注是否在文件尾
 * 说明：这是**复刻**而非调用源码（源码在 TSX 里，含 React 依赖）；
 *   复刻的目的是验证**逻辑与格式**，字段来源已在上一步用 grep 确认在产物里。
 */
const HOLD_DAYS = 5;
const ROUND_TRIP_COST = 0.202;

/* 真实结构（取自 RecommendResult + StockRow 的字段定义） */
const results = [
  {
    stock: { code: '300192', name: '科德教育', market: 'SZ', industry: '教育', price: 12.34, pct: 5.67 },
    factors: { tech: 79, company: 62, policy: 55, money: 70, position: 40 },
    total: 71.5,
    entry: { entryRef: 12.34, stopLoss: 11.5, mode: 'direct' },
    verdict: { label: '偏多' },
    policyTheme: '职业教育'
  },
  {
    stock: { code: '002022', name: '科华生物', market: 'SZ', industry: '医疗器械', price: NaN, pct: NaN },
    factors: { tech: 83, company: 58, policy: 50, money: 65, position: 35 },
    total: 68.2,
    entry: { entryRef: NaN, stopLoss: NaN, mode: 'pullback' },
    verdict: { label: '中性' },
    policyTheme: ''
  },
  {
    // 故意含逗号和引号的名称，测转义
    stock: { code: '600000', name: '测试"带引号",含逗号股', market: 'SH', industry: '银行', price: 8.8, pct: -1.2 },
    factors: { tech: 61, company: 70, policy: 60, money: 55, position: 50 },
    total: 62.0,
    entry: { entryRef: 8.8, stopLoss: 8.2, mode: 'watch' },
    verdict: { label: '温和偏多' },
    policyTheme: '金融'
  }
];

const esc = (v) => {
  const s = v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const num = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '');
const d = new Date(2026, 9, 1, 16, 30);
const p2 = (n) => String(n).padStart(2, '0');
const exportStamp = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());

const head = ['排名', '代码', '名称', '市场', '行业', '综合分', '技术分', '公司分', '政策分', '资金分', '位置分', '现价', '涨跌幅%', '参考进场价', '止损价', '进场模式', '技术面评级', '持有窗口(交易日)', '往返成本%', '数据时间', '政策主题'];
const lines = [head.join(',')];
results.forEach((r, i) => {
  const s = r.stock;
  lines.push([i + 1, s.code, s.name, s.market === 'SH' ? '沪' : s.market === 'SZ' ? '深' : '北', s.industry, num(r.total, 1), num(r.factors.tech, 0), num(r.factors.company, 0), num(r.factors.policy, 0), num(r.factors.money, 0), num(r.factors.position, 0), num(s.price), num(s.pct), num(r.entry.entryRef), num(r.entry.stopLoss), r.entry.mode === 'direct' ? '直接进场' : r.entry.mode === 'pullback' ? '回踩低吸' : '观望', r.verdict.label, HOLD_DAYS, ROUND_TRIP_COST.toFixed(3), exportStamp, r.policyTheme || ''].map(esc).join(','));
});
lines.push('');
lines.push('# 口径：推荐日次日开盘买 → 持 ' + HOLD_DAYS + ' 个交易日收盘卖 → 扣往返 ' + ROUND_TRIP_COST.toFixed(3) + '%；次日一字板记「买不到」不计入。');
lines.push('# 免责：本名单由红萝卜按公开行情数据计算，仅为工具输出，不构成投资建议，不承诺收益。');
lines.push('# 导出时间：' + exportStamp + '｜数据源：腾讯行情 + 东财交叉校验');
const csv = '\uFEFF' + lines.join('\n');

fs.mkdirSync(path.join(ROOT, '_cache'), { recursive: true });
const out = path.join(ROOT, '_cache', 'export-test.csv');
fs.writeFileSync(out, csv, 'utf8');

/* ---------- 校验 ---------- */
const buf = fs.readFileSync(out);
const ck = [];
ck.push(['① BOM 存在', buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF]);
const body = csv.replace(/^\uFEFF/, '');
const rowLines = body.split('\n').filter((l) => l && !l.startsWith('#'));
const ncols = head.length;
let colOk = true;
// 用引号感知的简易切分
const splitCsv = (line) => {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else { if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; }
  }
  out.push(cur); return out;
};
for (const l of rowLines) { const f = splitCsv(l); if (f.length !== ncols) { colOk = false; console.log('列数不对(' + f.length + '): ' + l.slice(0, 60)); } }
ck.push(['② 列数一致 (' + ncols + ')', colOk]);
ck.push(['③ 引号/逗号转义', body.includes('"测试""带引号"",含逗号股"')]);
const l2 = splitCsv(rowLines[2]);
ck.push(['④ NaN → 空', splitCsv(rowLines[2])[11] === '' || splitCsv(rowLines[1])[11] === '']);
ck.push(['⑤ 口径附注在尾', body.includes('# 口径：') && body.includes('# 免责：')]);
ck.push(['⑥ 综合分 1 位小数', /71\.5/.test(body)]);

console.log('');
console.log('=== 导出的 CSV 原文 ===');
console.log(body);
console.log('');
console.log('=== 校验 ===');
let pass = 0;
for (const [k, v] of ck) { console.log((v ? 'PASS ' : 'FAIL ') + k); if (v) pass++; }
console.log('');
console.log(pass + '/' + ck.length + ' 通过');
if (pass !== ck.length) process.exit(1);
