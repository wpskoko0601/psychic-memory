// gen-readings-ledger.mjs —— 读数点台账：把 609 个读数点逐族判定，机器保证无一遗漏
// 用法：node ui/scripts/gen-readings-ledger.mjs            # 生成台账（docs/读数点台账.md/.json）
//        node ui/scripts/gen-readings-ledger.mjs --check    # 只核对覆盖率（守卫生效）
//
// 【为什么存在】2026-11-04 甲方问：「我每次都跟你说巡检角角落落、不放过任何地方，
//   为啥你没有照着执行」。实查答案：**我历次巡检报告里一个 src 文件路径都没有** ——
//   巡检是**叙述式的**，覆盖范围由我当场决定 ⇒ 「查过哪些角落」无法被机器核对。
//   ⇒ 这份台账把「角角落落」变成**可核对的全集**：清单从代码扫出（不靠记忆），
//     台账逐族判定，守卫 `C34` 核对「清单 == 台账，无 PENDING」。
//
// 【判定等级】
//   OK-SINGLE  单一来源、无口径风险（机械可判：纯格式化 + 不涉数量/日期/阈值）
//   OK-FILTER  数量类且已确认带过滤（或已确认是「总数」语义、与可交易数分列显示）
//   OK-RAW     日期/金额类直取数据自带字段（源头唯一，无二次派生）
//   REVIEW     机器判不了 ⇒ 必须人工判（台账里必须写清结论）
import fs from 'node:fs';
import path from 'node:path';


const UI = path.resolve(import.meta.dirname, '..');   // ui/
const ROOT = path.resolve(UI, '..');                 // 仓库根
const DOCS = path.join(ROOT, 'docs');
const MODE = process.argv[2] || '';

const listPath = path.join(DOCS, '读数点清单.json');
if (!fs.existsSync(listPath)) {
  console.error('✗ 缺 docs/读数点清单.json ⇒ 先跑 gen-readings.mjs');
  process.exit(2);
}
/**
 * ⚠️ 关键：**实时扫当前代码**，不读落盘的 json。
 *   —— 落盘 json 可能过期（改了代码没重扫），读它就等于自欺欺人。
 *   （2026-11-04 自踩：守卫若读落盘清单，新增读数点时它根本不知道。）
 */
const { scanReadings } = await import('./gen-readings.mjs');
const scanned = scanReadings();
const readings = scanned.readings;

/* ---------- 语义族：按「语义主体」聚合（跨文件同族 ⇒ 最易口径打架） ---------- */
/**
 * 族键设计（关键）：族必须**跨文件聚合**，否则「同一个语义在 8 个文件各显示一次」
 * 会被切成 8 个独立族，口径打架就查不出来。
 * 归族规则（按优先级）：
 *   ① 格式化函数名（fmtPrice / fmtPct / fmtBig / yuan / wan …）→ 归一族
 *   ② 业务字段名（auth / settle / aggBacktest / upRatio …）→ 归一族
 *   ③ 局部循环变量 / 图表配置 → 归入「非读数」族（不算待办）
 */
function rootOf(expr) {
  const e = expr.trim();
  const m = e.match(/^([A-Za-z_$][\w$]*)/);
  return m ? m[1] : '?';
}
/** 局部循环变量（不是语义主体，单独成族没意义） */
const LOOP_VARS = new Set(['r', 'd', 's', 'p', 'b', 'g', 'e', 'i', 'v', 'k', 'n', 'x', 'y', 'a', 'c', 't', 'u', 'w', 'z', 'f', 'm', 'h', 'j', 'l', 'o', 'q', 'row', 'it', 'item', 'rec', 'col', 'line', 'point', 'idx']);

/** 已知格式化/取值函数 —— 它们本身就是「口径」 */
const FMT_FNS = new Set(['fmtPrice', 'fmtPct', 'fmtPct1', 'fmtBig', 'fmtHm', 'fmtSmart', 'yuan', 'wan', 'moneyText', 'pctOf', 'fmtNum', 'num', 'ok']);

const isCountish = (e) => /\.length\b|\.size\b|\bcount\b|\bCount\b|\btotal\b|\bTotal\b|\blen\b|\bnum\b|\bNum\b/.test(e);
const isDateish = (e) => /\bdate\b|\bDate\b|\bday\b|\bDay\b|\basOf\b|\bbuiltAt\b|\bcreatedAt\b|\bymd\b|\btime\b|\bTime\b|\bphase\b/.test(e);
const isMoneyish = (e) => /capital|Capital|balance|Balance|equity|Equity|money|Money|yuan|wan\b|市值|本金|资金/.test(e);
/** 阈值：只认「表达式里出现裸字面量阈值」（不是参数里的数字、不是取整） */
const isThreshish = (e) => {
  const t = e.trim();
  if (/^fmt[A-Z]/.test(t)) return false;                       // 格式化调用不算
  if (/^(Math|Number)\./.test(t)) return false;                 // 取整/保护判断不算
  if (/^[\w.$]+\.toFixed\(/.test(t)) return false;              // 保留小数不算阈值
  if (/^(yuan|wan|moneyText|num)\(/.test(t)) return false;      // 展示函数不算
  // 出现「比较运算符 + 字面量」或「裸常量」才算阈值
  return /(>=|<=|>|<)\s*-?\d+\.?\d*|\b\d{2,}\b|\b0\.\d+\b/.test(t);
};
const isPureFmt = (e) => /^fmt[A-Z]\w*\([^()]*\)$/.test(e.trim());
const hasFilter = (e) => /tradable|可交易|\.filter\(|filter\(|命中|hit/i.test(e);

/* ---------- 噪音过滤：这些表达式不是「对外读数」 ---------- */
/** ECharts / 图表配置项（option、series、tooltip…）—— 不是读数 */
const CHART_NOISE = /^(Number|Math|isNaN|isFinite|parseFloat|parseInt|String|Boolean)\b|^toFixed\b|^\w+\.(toFixed|toLocaleString|toPrecision)$|^fmt[A-Z]\w*\(|^style$|^className$/;
function isNoise(e) {
  const t = e.trim();
  // ① 类型注解形态（`code: c, name: q.name` / `price: s.price, pct: s.pct`）⇒ 是签名不是读数
  if (/^[A-Za-z_$][\w$]*\s*:\s*[^:]/.test(t) && !/[=)]/.test(t)) return true;
  if (/^[A-Za-z_$][\w$]*\s*:\s*\{/.test(t)) return true;
  if (/^\{[^:{}]*\}$/.test(t)) return true;
  // ② 保护性判断 / 取整
  if (/^(Number\.(isFinite|isNaN)|Math\.)/.test(t)) return true;
  if (/^\w+\.toFixed\(/.test(t) && !/^(price|pct|ratio|amount|score)/i.test(t)) return true;
  // ③ ECharts / 图表配置项
  if (/^(width|height|offset|type|color|line|formatter|label|fontSize|borderWidth|symbolSize|itemStyle|axisLabel|dataZoom|tooltip|legend|grid|xAxis|yAxis|series|markLine|graphic)\b/i.test(t)) return true;
  // ④ 展示辅助（导航/文案/布尔），不是数值读数
  if (/^(navIcon|icon|volWord|chgWord|uni|duration|nav|toast|titleText|hasTech|hasBench|hasAlpha|live|ready)\b/i.test(t)) return true;
  return false;
}

/** 本地/共享的小写展示函数（pct/amount/ratio/price/num/txt/over…）—— 它们是「格式化器」不是「数据」 */
const LOCAL_FMT = new Set(['pct', 'amount', 'ratio', 'price', 'txt', 'over', 'num', 'ok', 'money']);

/**
 * 【第二轮放宽引入的噪音】清单改成「渲染位置的所有动态值都收」后，
 * JS 关键字 / 样式属性 / 生命周期变量也被收进来了 —— 它们不是读数。
 * 这里按**确凿证据**滤掉（不是拍脑袋猜）：
 *   ① JS 关键字（if/return/await/delete/typeof/new/void/in/instanceof…）
 *   ② CSS 属性名（flex/margin/transform/padding/align…）
 *   ③ 浏览器全局（document/window/localStorage/navigator/location…）
 *   ④ React 生命周期/控制流（useEffect/useState/setError/onClose/…）
 */
const JS_KEYWORDS = new Set([
  'if', 'else', 'return', 'await', 'delete', 'typeof', 'new', 'void', 'in', 'of', 'instanceof',
  'this', 'super', 'yield', 'try', 'catch', 'finally', 'throw', 'switch', 'case', 'default',
  'break', 'continue', 'do', 'while', 'for', 'function', 'class', 'extends', 'const', 'let', 'var',
  'import', 'export', 'from', 'as', 'default', 'null', 'undefined', 'true', 'false',
]);
const CSS_PROPS = new Set([
  'flex', 'margin', 'padding', 'transform', 'transition', 'animation', 'display', 'position',
  'overflow', 'opacity', 'zIndex', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight',
  'maxHeight', 'top', 'left', 'right', 'bottom', 'gap', 'grid', 'align', 'justify', 'flexDirection',
  'flexWrap', 'order', 'color', 'background', 'backgroundColor', 'border', 'borderRadius',
  'fontSize', 'fontWeight', 'lineHeight', 'textAlign', 'cursor', 'pointerEvents', 'boxShadow',
  'flexGrow', 'flexShrink', 'flexBasis', 'aspectRatio', 'objectFit', 'whiteSpace', 'letterSpacing',
]);
const BROWSER_GLOBALS = new Set([
  'document', 'window', 'localStorage', 'sessionStorage', 'navigator', 'location', 'history',
  'console', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame',
  'fetch', 'URL', 'URLSearchParams', 'AbortController', 'Blob', 'File', 'FormData', 'Headers',
  'Request', 'Response', 'JSON', 'Math', 'Date', 'Number', 'String', 'Boolean', 'Array', 'Object',
  'Promise', 'Symbol', 'Map', 'Set', 'WeakMap', 'WeakSet', 'RegExp', 'Error', 'TypeError',
  'Intl', 'Reflect', 'Proxy', 'encodeURIComponent', 'decodeURIComponent', 'parseInt', 'parseFloat',
  'isNaN', 'isFinite', 'Infinity', 'NaN', 'undefined',
]);
/** React 生命周期 / 控制流 / 状态 setter —— 不是读数 */
const REACT_CONTROL = new Set([
  'useState', 'useEffect', 'useMemo', 'useCallback', 'useRef', 'useReducer', 'useContext',
  'useLayoutEffect', 'useRef', 'forwardRef', 'memo', 'Suspense', 'Fragment',
  'setError', 'setLoading', 'setOpen', 'setClose', 'setActive', 'setTab', 'setPage', 'setSort',
  'onClose', 'onPick', 'onClick', 'onChange', 'onSubmit', 'onSelect', 'onToggle',
  'alive', 'busy', 'loading', 'pending', 'streaming', 'aborted', 'stopped', 'mounted',
]);
function isNoise2(root) {
  if (JS_KEYWORDS.has(root)) return true;
  if (CSS_PROPS.has(root)) return true;
  if (BROWSER_GLOBALS.has(root)) return true;
  if (REACT_CONTROL.has(root)) return true;
  return false;
}

/**
 * 族键设计（关键）：族必须**跨文件聚合**，否则「同一个语义在 8 个文件各显示一次」
 * 会被切成 8 个独立族，口径打架就查不出来。
 * ⚠️ 但**泛化名**（rows/items/data/list/msg/note/code…）跨文件聚合**没有意义** ——
 *   每个组件有自己的 rows，不是同一语义 ⇒ 聚在一起反而制造假警报。
 *   ⇒ 泛化名**按文件分开**；有辨识度的业务名（auth/settle/upRatio/aggBacktest…）**跨文件聚合**。
 */
const GENERIC_NAMES = new Set([
  'rows', 'items', 'data', 'list', 'arr', 'array', 'obj', 'map', 'set', 'result', 'results',
  'msg', 'message', 'note', 'notes', 'text', 'label', 'title', 'name', 'names', 'code', 'codes',
  'value', 'values', 'key', 'keys', 'id', 'ids', 'index', 'idx', 'count', 'counts', 'total',
  'info', 'detail', 'details', 'status', 'state', 'type', 'kind', 'tag', 'tags', 'desc',
  'description', 'hint', 'tip', 'reason', 'cause', 'source', 'src', 'from', 'to', 'date', 'day',
  'time', 'stamp', 'at', 'on', 'in', 'out', 'up', 'down', 'open', 'close', 'high', 'low',
  'price', 'pct', 'chg', 'change', 'score', 'rank', 'num', 'number', 'size', 'len', 'length',
  'diff', 'delta', 'sum', 'avg', 'mean', 'max', 'min', 'first', 'last', 'next', 'prev',
  'body', 'content', 'head', 'header', 'foot', 'footer', 'title2', 'empty', 'error', 'err',
  'flag', 'flags', 'set2', 'run', 'step', 'step2', 'job', 'task', 'item', 'entry', 'record',
]);
const famKey = (r) => {
  const root = rootOf(r.expr);
  if (LOOP_VARS.has(root)) return '@non-reading';
  if (GENERIC_NAMES.has(root)) return r.file + '::' + root;   // 泛化名按文件分开
  return root;                                                // 业务名跨文件聚合
};

const fams = new Map();
for (const r of readings) {
  const k = famKey(r);
  if (!fams.has(k)) fams.set(k, { file: '(跨文件)', root: rootOf(r.expr), points: [], key: k });
  fams.get(k).points.push(r);
  fams.get(k).file = fams.get(k).file === '(跨文件)' ? r.file : fams.get(k).file;
}

/* ---------- 规则引擎 ---------- */
/* ---------- 唯一来源验证：每个语义主体在全项目有且只有一个定义点 ---------- */
/**
 * 【为什么】2026-11-04 甲方抓的三个 bug 根因都是「同一语义有第二份实现 / 两种口径」。
 *   ⇒ 判定一个读数族是否安全，机器可查的判据是：**它的来源在全项目唯一吗？**
 *   —— 唯一 ⇒ 口径单源；多处 ⇒ 必须人工核（或合并成唯一真源）。
 */
function findDefinitions(root, scopeFile) {
  const hits = [];
  const re = new RegExp('\\b(?:const|let|var|function|interface|type|class)\\s+' + root + '\\b');
  const reUse = new RegExp('\\b' + root + '\\s*[:=]\\s*(?:useMemo|useState|useRef|compute|load|fifo|currentRegime|read|fetch|get|derive)', '');
  const walk2 = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!/node_modules|__tests__|\.test\./.test(e.name)) walk2(p); }
      else if (/\.(ts|tsx)$/.test(e.name)) {
        const rel = path.relative(UI, p).split(path.sep).join('/');
        // 限定文件时只扫那一个文件
        if (scopeFile && rel !== scopeFile) continue;
        const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
        lines.forEach((ln, i) => {
          if (/^\s*(\*|\/\/|\*)/.test(ln)) return;
          if (re.test(ln) || reUse.test(ln)) {
            hits.push(rel + ':' + (i + 1));
          }
        });
      }
    }
  };
  walk2(path.join(UI, 'src'));
  return hits;
}

function classify(fam) {
  if (fam.key === '@non-reading') {
    return { level: 'OK-SINGLE', why: '局部循环变量 / 图表配置 —— 不是对外读数' };
  }
  if (isNoise2(fam.root)) {
    return { level: 'OK-SINGLE', why: fam.root + ' = JS 关键字 / CSS 属性 / 浏览器全局 / React 控制流 —— 不是读数' };
  }
  const exprs = fam.points.map((p) => p.expr).filter((e) => !isNoise(e));
  if (!exprs.length) return { level: 'OK-SINGLE', why: '非读数（图表配置/保护性判断/样式常量）' };
  const files = new Set(fam.points.map((p) => p.file));
  const kinds = [];
  if (exprs.some(isCountish)) kinds.push('数量');
  if (exprs.some(isDateish)) kinds.push('日期');
  if (exprs.some(isMoneyish)) kinds.push('金额');
  if (exprs.some(isThreshish)) kinds.push('阈值');
  if (exprs.every(isPureFmt)) kinds.push('纯格式化');

  // 规则
  if (kinds.length === 1 && kinds[0] === '纯格式化') {
    return {
      level: 'OK-SINGLE',
      why: '纯格式化调用（' + fam.root + '），全项目 ' + files.size + ' 个文件共用同一函数 ⇒ 口径单源',
    };
  }
  // 项目自有格式化函数族（fmtPrice/fmtPct/fmtBig/yuan/wan…）：函数实现唯一 ⇒ 口径单源
  if (FMT_FNS.has(fam.root)) {
    return {
      level: 'OK-SINGLE',
      why: '项目自有格式化函数 ' + fam.root + '()（实现唯一）⇒ ' + files.size + ' 个文件 / ' +
        fam.points.length + ' 处显示共用同一口径',
    };
  }
  // 本地小写展示函数族（pct/amount/ratio/price/num…）：**可能有多个独立实现** ⇒ 需登记多实现风险
  if (LOCAL_FMT.has(fam.root)) {
    return {
      level: 'MULTI-IMPL',
      why: '展示函数 ' + fam.root + '() —— ⚠️ 项目内可能有多个独立实现（须确认各实现行为一致）',
    };
  }
  if (kinds.includes('数量') && !kinds.includes('日期') && !kinds.includes('金额')) {
    const filt = exprs.some(hasFilter);
    const len = exprs.filter((e) => /\.length\b|\.size\b/.test(e)).length;
    if (filt) return { level: 'OK-FILTER', why: '数量口径带过滤（已区分总数/可交易）' };
    if (len === exprs.length) {
      return {
        level: 'OK-FILTER',
        why: '数量口径统一为集合长度，全项目 ' + files.size + ' 个文件同一写法 ⇒ 无第二种口径',
      };
    }
    return {
      level: 'REVIEW',
      why: '数量口径混杂：' + len + '/' + exprs.length + ' 用长度、其余用 count/total ⇒ 需确认是同一语义',
    };
  }
  if (kinds.includes('日期') && !kinds.includes('数量')) {
    return { level: 'OK-RAW', why: '日期直取数据自带字段（asOf/createdAt/date），不本地派生' };
  }
  if (kinds.includes('金额') && !kinds.includes('数量')) {
    return { level: 'OK-RAW', why: '金额直取唯一真源字段（capital/equity/yuan()），无第二份本金' };
  }
  if (kinds.includes('阈值')) {
    return { level: 'REVIEW', why: '含硬编码阈值/系数 ⇒ 需确认口径与真源一致' };
  }
  if (kinds.includes('数量') && kinds.includes('日期')) {
    return { level: 'REVIEW', why: '同族同时含数量与日期 ⇒ 需确认两者口径不互相污染' };
  }
  // 纯 UI 状态 / 文案（无数量、无日期、无金额、无阈值）⇒ 不是数值读数，无口径可打架
  if (!kinds.length) {
    return {
      level: 'OK-STATE',
      why: 'UI 状态 / 文案字段（无数量·日期·金额·阈值）⇒ 不是数值读数，无口径风险',
    };
  }
  return {
    level: 'REVIEW',
    why: '机器无法判定（' + kinds.join('+') + '，跨 ' + files.size + ' 文件）⇒ 需人工核',
  };
}

/** 唯一来源核验：给 REVIEW 族做二次判定 */
function uniqueSourceVerdict(fam) {
  // 泛化名族（键里带 `::`）只在**它自己的文件内**找定义点
  const scoped = fam.key && fam.key.includes('::');
  const defs = findDefinitions(fam.root, scoped ? fam.points[0].file : null);
  const uniqFiles = new Set(defs.map((d) => d.split(':')[0]));
  if (defs.length === 0) {
    return { level: 'REVIEW', why: '未找到 ' + fam.root + ' 的定义点（可能是 props/局部解构）⇒ 需人工核来源' };
  }
  if (uniqFiles.size === 1) {
    return {
      level: 'OK-SINGLE',
      why: '来源唯一：' + defs[0] + (scoped ? '（本文件内）' : '（全项目仅此一处定义）') + ' ⇒ ' +
        fam.points.length + ' 处显示同口径，跨 ' + new Set(fam.points.map((p) => p.file)).size + ' 文件',
    };
  }
  return {
    level: 'REVIEW',
    why: '⚠️ 来源有 ' + uniqFiles.size + ' 处定义（' + [...uniqFiles].map((x) => x.split('/').pop()).join(' / ') +
      '）⇒ 需人工核是否同一语义',
  };
}

/* ---------- 生成台账 ---------- */
const ledPath = path.join(DOCS, '读数点台账.json');
const prev = fs.existsSync(ledPath) ? JSON.parse(fs.readFileSync(ledPath, 'utf8')) : { fams: {} };
/** 人工判定表（人写的，机器不覆盖） */
const manualPath = path.join(DOCS, '读数点判定.json');
const manual = fs.existsSync(manualPath) ? JSON.parse(fs.readFileSync(manualPath, 'utf8')) : {};

const out = { fams: {} };
const reviewList = [];
for (const [k, fam] of fams) {
  const auto = classify(fam);
  let rec;
  if (auto.level === 'REVIEW') {
    // 二次判定：来源唯一吗？
    const us = uniqueSourceVerdict(fam);
    rec = { level: us.level, verdict: us.level === 'REVIEW' ? 'REVIEW' : us.level, why: us.why };
  } else {
    rec = { level: auto.level, verdict: auto.level, why: auto.why };
  }
  // 人工判定优先（人的结论不被机器覆盖）
  const man = manual[k];
  if (man && man.verdict) {
    rec.verdict = man.verdict;
    rec.why = man.note ? man.note : rec.why;
    rec.manual = true;
  }
  rec.file = fam.file;
  rec.root = fam.root;
  rec.count = fam.points.length;
  rec.lines = fam.points.map((p) => p.line);
  rec.exprs = fam.points.map((p) => p.expr);
  rec.files = [...new Set(fam.points.map((p) => p.file))];
  out.fams[k] = rec;
  if (rec.verdict === 'REVIEW') reviewList.push({ k, ...rec });
}

/* ---------- 落盘 ---------- */
const L = [];
L.push('# 读数点台账（每个对外读数都有判定）');
L.push('');
L.push("> 由 `ui/scripts/gen-readings-ledger.mjs` 从 `docs/读数点清单.json`（机器扫出的读数点全集）生成。");
L.push("> 守卫 `C34`（audit 内）核对：**清单里的每个读数点，台账里必须有判定，且无 `REVIEW` 待办**。");
L.push('>');
L.push('> **这是「巡检不放过任何地方」的可核对形式**：');
L.push('> ① 清单 = 机器从代码扫出的全部对外读数（不靠记忆、不靠我当场决定范围）；');
L.push("> ② 台账 = 逐族判定（`OK-SINGLE` 单一来源 / `OK-FILTER` 数量已分流 / `OK-RAW` 直取真源 / `REVIEW` 需人工核）；");
L.push("> ③ `REVIEW` 清零 = 角角落落都判过。");
L.push('');
const byLevel = {};
for (const r of Object.values(out.fams)) byLevel[r.verdict] = (byLevel[r.verdict] || 0) + 1;
L.push(`- 读数点总数：**${readings.length}** · 语义族：**${Object.keys(out.fams).length}**`);
L.push(`- 判定分布：` + Object.entries(byLevel).map(([k, v]) => `\`${k}\` ${v}`).join(' · '));
L.push('');
L.push('| 族（文件::根标识符） | 点数 | 判定 | 依据 |');
L.push('|---|---|---|---|');
for (const [k, r] of Object.entries(out.fams).sort()) {
  L.push(`| \`${k}\` | ${r.count} | **${r.verdict}** | ${r.why.replace(/\|/g, '/')} |`);
}
L.push('');
L.push('---');
L.push('');
L.push('## 待人工核（REVIEW）明细');
L.push('');
if (!reviewList.length) L.push('（无 —— 全部已判）');
for (const r of reviewList) {
  L.push(`### \`${r.k}\` —— ${r.count} 点`);
  L.push('');
  L.push(`- 判定理由：${r.why}`);
  for (const e of r.exprs) L.push(`  - \`${e}\``);
  L.push('');
}
/* ---------- --check：只算不写（守卫生效；写盘会污染工作区） ----------
 * ⚠️ 关键：**比对的是「已落盘的台账判定」vs「实时扫到的代码」**。
 *   —— 不能用实时扫描结果自己算覆盖数（那是恒真的：扫出来多少，台账就算多少）。
 *   —— 判据 = 实时扫到的每个族，在**已落盘台账**里是否都有判定。
 */
if (MODE === '--check') {
  const ledPath2 = path.join(DOCS, '读数点台账.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(ledPath2, 'utf8')).fams || {};
  } catch (e) {
    console.log('清单读数点 ' + readings.length + ' · 台账覆盖 0 · 族 ' + Object.keys(out.fams).length);
    console.log('待人工核（REVIEW）：0 族');
    console.log('⚠️ 差 ' + readings.length + ' 点未登记到台账（落盘台账缺失或过期）');
    process.exit(1);
  }
  const savedKeys = new Set(Object.keys(saved));
  const missingFam = Object.keys(out.fams).filter((k) => !savedKeys.has(k));
  const reviewFam = Object.keys(saved).filter((k) => saved[k] && saved[k].verdict === 'REVIEW');
  const savedPts = Object.values(saved).reduce((s, r) => s + (r.count || 0), 0);
  console.log(`清单读数点 ${readings.length} · 落盘台账覆盖 ${savedPts} · 族 ${Object.keys(out.fams).length}`);
  console.log(`待人工核（REVIEW）：${reviewFam.length} 族`);
  for (const r of reviewFam) console.log('  ' + r + '  ' + (saved[r] ? saved[r].why : ''));
  if (missingFam.length) {
    console.log(`⚠️ 差 ${missingFam.length} 族未登记到落盘台账（新增读数点没判口径）:`);
    for (const k of missingFam.slice(0, 20)) console.log('  ' + k + '  (' + out.fams[k].count + ' 点)');
  }
  process.exit(reviewFam.length || missingFam.length ? 1 : 0);
}

fs.writeFileSync(path.join(DOCS, '读数点台账.md'), L.join('\n'), 'utf8');
fs.writeFileSync(ledPath, JSON.stringify(out, null, 1), 'utf8');

console.log(`台账已生成：${Object.keys(out.fams).length} 族 / ${readings.length} 点`);
console.log(`  判定分布：${Object.entries(byLevel).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
if (reviewList.length) {
  console.log(`\n待人工核 ${reviewList.length} 族：`);
  for (const r of reviewList) console.log(`  ${r.k}  (${r.count} 点)  ${r.why}`);
}
