/**
 * scripts/forward-auto.mjs —— 前向记录「自动采集 → 生成 → 结算」一条龙（2026-10-12 立）
 *
 * 【解决什么】
 *   `forward-log.mjs` 自 2026-10-08 建好起，`index.csv` 一直是**0 行**。
 *   根因不是代码，是它的 `gen` **需要人当天真的打开工具做一次荐股**才有名单可记
 *   （`FACTOR-REGISTRY.md` §四n 已查清：「它靠人驱动，不是自动的」）。
 *   本脚本把这个「人」换成**无头浏览器**：
 *     盘后打开页面 → 点一次荐股 → 读走页面在荐股当刻挂出的当日全池快照
 *     （**主通道 `window.__forwardPool`**；备通道 `localStorage['ss_forward_pool']`。含每只的 tech 信号）
 *     → 落成 pool.json → 调 `forward-log gen / settle / check`。
 *   ⚠️ 主通道为什么走 window 而不是 localStorage：本页历史荐股记录（`LOG_MAX=200` 批）会把
 *     localStorage 配额吃满，几百只票的全池快照写不进去、且异常被 catch 静默吞掉 ——
 *     2026-10-12 首跑就是这样白等了 4 分半（按钮都已变成「重新荐股」却采不到）。
 *
 * 【为什么走页面，而不在 Node 端重算】
 *   当日候选池由三段拼成（成交额前 N + 小市值活跃 60 + 左侧埋伏 100）+ 十余道过滤，
 *   全部内联在 `RecommendTab.tsx` 里。在 Node 端重写 = **第二套实现**，
 *   正是本项目反复吃亏的 P0 形态（同一件事两处实现算出不同数）。走页面 = 口径零偏差。
 *
 * 【跑法】
 *   node scripts/forward-auto.mjs                     # 默认跑本地最新构建产物（见下）
 *   node scripts/forward-auto.mjs <url>               # 指定页面（线上链接 / 本地 file://）
 *   node scripts/forward-auto.mjs --date 2026-10-13   # 指定记录日（需该日的页面快照）
 *   node scripts/forward-auto.mjs --collect-only      # 只采集落盘，不跑 gen/settle/check
 *
 * 【默认目标为什么是本地产物而不是线上】
 *   线上那份是 `deploy-src/` 的已发布版，**发布要甲方当轮点头**；而前向记录只需要
 *   「同一份代码 + 当日实时行情」，本地 `publish/index.html` 与线上是同一份构建
 *   （口径零偏差）。⇒ 采集走本地，不把「记录研究数据」和「更新用户界面」绑在一起。
 *   ⚠️ 代价：改完源码必须重新构建，否则记的是旧代码的池子。
 *
 * 【退出码】0 = 采集+生成成功，**或今日休市**（真的无数据可采）；
 *   非 0 = 真失败（页面打不开 / 行情取不到 / 快照日期对不上 / forward-log 报错 /
 *         **冰点期开了采集开关却拿不到快照** ⇒ 页面多半是旧版构建）。
 *   ⚠️ 2026-10-12 首跑被坑过一次：当日上涨占比 23.0% → 冰点期 → `RecommendTab` 按纪律 return
 *     （topN=0），前向快照根本不产生，脚本白等 4 分半后报「失败」，看起来像采集链坏了。
 *   ⚠️⚠️ 2026-10-12 晚**根治**：页面加 `__ss_collect` 采集开关（本脚本在点荐股前置位）
 *     ⇒ **冰点期也产出 `kind='collect'` 的池子快照** ⇒ 冷市不再空转。
 *     ⇒ 从此「冰点期拿不到快照」= 异常，必须报错 —— 不许再静默收工，那正是台账长期空转的原因。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

/* 【2026-10-27 修 #9】旧写法把浏览器路径与调试端口都写死，且 spawn 之后不看它的死活，
 *   于是三种完全不同的故障都收敛成同一句「连不上浏览器调试端口 / 没找到页面」：
 *     ① 浏览器换了位置（Edge 在 x64 目录 / 只有 Chrome）；
 *     ② 上一次跑剩下的浏览器僵尸进程占着 9371；
 *     ③ profile 目录被别的进程锁住 ⇒ 浏览器秒退，端口永远起不来。
 *   现在：浏览器按候选列表找（FORWARD_BROWSER 可覆盖）→ 端口先探空闲 → 每次尝试收 stderr →
 *   失败时把「试过哪个端口、浏览器说了什么」原样带进错误里。判定口径（退出码/台账行数）不变。 */
const BROWSER_CANDIDATES = [
  process.env.FORWARD_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
].filter(Boolean);

function resolveBrowser() {
  for (const p of BROWSER_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* 路径本身异常就跳过 */
    }
  }
  return null;
}

const BROWSER = resolveBrowser();
if (!BROWSER) {
  console.error('[forward-auto] 找不到可用浏览器，已尝试：');
  for (const p of BROWSER_CANDIDATES) console.error('  ' + p);
  console.error('[forward-auto] 可用 FORWARD_BROWSER=<msedge.exe|chrome.exe 完整路径> 指定。');
  process.exit(1);
}

const PORT_BASE = 9371; // 首选端口；占了就往后找（最多 3 个）
const OUT = path.join(ROOT, '_cache', '_forward-auto');
const FWD = path.join(ROOT, '_cache', 'forward');
const WAIT_MS = 260000; // 全市场行情 4900 只 + 池内逐只 K 线，给足 4 分半
const LOCAL_PAGE = path.join(ROOT, 'publish', 'index.html');

const argv = process.argv.slice(2);
const argVal = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const URL_ = argv.find((a) => /^(https?|file):\/\//.test(a)) || pathToFileURL(LOCAL_PAGE).href;
const COLLECT_ONLY = argv.includes('--collect-only');

const p2 = (n) => String(n).padStart(2, '0');
const now = new Date();
const TODAY = now.getFullYear() + '-' + p2(now.getMonth() + 1) + '-' + p2(now.getDate());
const DATE = argVal('--date') || TODAY;

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(FWD, { recursive: true });

/* 默认目标是本地产物：它不存在说明还没构建 —— 直接说清，别让脚本跑到一半才报看不懂的错 */
if (!argv.some((a) => /^(https?|file):\/\//.test(a)) && !fs.existsSync(LOCAL_PAGE)) {
  console.error('[forward-auto] 找不到本地产物 ' + LOCAL_PAGE + ' —— 请先构建（npm run build）。');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 页面内表达式（用普通模板字符串，正则的反斜杠在这里写一份即可） ---------------- */
const READ_UI = `(() => {
  const body = (document.body.innerText || '').replace(/\\s+/g, ' ');
  /* ⚠️ 2026-10-26 修：荐股页签与运行按钮的文案早改过（导航 = 「AI 荐股」，按钮 = 「AI 荐股 / 重新荐股 / 分析中…」），
     判据还写着「智能荐股」⇒ 页面明明活着也被判「没活过来」，采集一天都跑不起来。
     ⚠️ 必须排除导航按钮（.nav-item 也是 <button>，文案同样是「AI 荐股」）—— 否则点的是切页签，不是跑荐股。 */
  const btn = [...document.querySelectorAll('button')].find(
    (b) => !b.classList.contains('nav-item') && /AI\\s*荐股|重新荐股|分析中/.test(b.textContent)
  );
  return {
    hasTab: !!document.querySelector('.nav-item') && /荐股/.test(body),
    btnFound: !!btn,
    btnText: btn ? btn.textContent.trim() : '',
    btnDisabled: btn ? !!btn.disabled : null,
    notice: (body.match(/(正在加载全市场行情[^。]{0,24}。|暂无符合条件的候选[^。]{0,24}。|当前为盘前[^。]{0,24}。)/) || [''])[0]
  };
})()`;

/* 切到「AI 荐股」页签（2026-11-03 补）。
 * 【为什么必须有这一步】页面默认停在「行情总览」，而运行按钮（「AI 荐股 / 重新荐股 / 分析中…」）
 * 只在该页签渲染。旧流程直接找按钮 ⇒ 只看到导航条上的「AI 荐股」（class=nav-item，已被排除）
 * ⇒ btnFound=false，脚本空等 4 分半后报「按钮=未点到」。2026-11-03 实抓就是这个。
 * 判据只认导航按钮（class 含 nav-item）且文案匹配 /AI\s*荐股/，点它**只是切页签**，不触发荐股。 */
const CLICK_TAB = `(() => {
  const nav = [...document.querySelectorAll('button.nav-item, .nav-item')].find(
    (b) => /AI\\s*荐股/.test(b.textContent || '')
  );
  if (!nav) return { ok: false, why: 'no-nav' };
  nav.click();
  return { ok: true, label: (nav.textContent || '').trim() };
})()`;

const CLICK_RUN = `(() => {
  const btn = [...document.querySelectorAll('button')].find(
    (b) => !b.classList.contains('nav-item') && /AI\\s*荐股|重新荐股/.test(b.textContent)
  );
  if (!btn) return { clicked: false, why: 'no-button' };
  if (btn.disabled) return { clicked: false, why: 'disabled' };
  btn.click();
  return { clicked: true, label: btn.textContent.trim() };
})()`;

const CLEAR_POOL = `(() => { try { delete window.__forwardPool; window.__forwardErr = null; localStorage.removeItem('ss_forward_pool'); return true; } catch (e) { return false; } })()`;

/* 打开「采集专用」开关（2026-10-12 加）—— 让**冰点期也把池子算出来**。
 * 页面里 `RecommendTab.tsx` 的 `COLLECT` 会挡住所有用户可见写入（名单/风控候选/自选股/荐股记录），
 * 只在最后多挂一份 `kind:'collect'` 的快照 ⇒ **纪律不破，只是研究多算一遍**。
 * ⚠️ 必须在点「智能荐股」**之前**设（`run()` 每次调用时才读它）。 */
const SET_COLLECT = `(() => { try { window.__ss_collect = true; return window.__ss_collect === true; } catch (e) { return false; } })()`;

/* 关掉采集开关（2026-11-03 加）。
 * 【为什么必须先关】COLLECT 一变，页面写出的快照 `kind` 就从 `rec` 变 `collect`，
 *   而**成绩单只认 `rec`**（真实推荐）。旧流程无条件打开开关 ⇒ 每天都是对照记录 ⇒
 *   台账攒满也是「样本不足」。正确顺序 = **先按真实流程跑**（正常日就该是 rec），
 *   只有确认「按纪律不出新票」（冰点期）才补开开关，另记一条 collect 对照。 */
const CLEAR_COLLECT = `(() => { try { window.__ss_collect = false; return true; } catch (e) { return false; } })()`;

const READ_POOL = `(() => {
  try {
    if (window.__forwardPool) return JSON.stringify(window.__forwardPool);
    return localStorage.getItem('ss_forward_pool') || '';
  } catch (e) { return 'ERR:' + String(e && e.message); }
})()`;

/* 等不到快照时的诊断：把「为什么不写」问清楚 —— 2026-10-12 首跑就静默采不到、白等 4 分半 */
const DIAG = `(() => {
  const sizes = {};
  try { for (const k of Object.keys(localStorage)) sizes[k] = (localStorage.getItem(k) || '').length; } catch (e) { /* */ }
  let poolSize = null;
  try { const l = JSON.parse(localStorage.getItem('ss_recommend_logs') || '[]'); poolSize = l[0] && l[0].poolSize; } catch (e) { /* */ }
  return {
    sizes, poolSize,
    forwardErr: window.__forwardErr || null,
    hasWinPool: !!window.__forwardPool,
    bodyHead: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 700),
    buttons: [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).slice(0, 24)
  };
})()`;

/* 「按纪律不出票」的判据 —— 2026-10-12 加。
 * ⚠️ 只扫真实 DOM 节点（div/span/p）并限长，**不能扫 body.textContent** ——
 *   单文件版把整个 bundle 内联在页面里，那些文案字符串也躺在 <script> 里，
 *   直接扫全文会让「冰点期」永远命中，判定形同虚设（踩过）。 */
/* ⚠️⚠️ 2026-10-12 修「冰点期」判据：原为 `/冰点期|情绪冰点/` —— 它会命中**常驻的档位条**
 *   （RegimeBar 在任何档位都渲染，冰点期那格就写着「冰点期」）⇒ 判据**恒真**。
 *   实测后果：脚本在池子还在抓的时候（25 秒）就判「按纪律不出票」收工，
 *   window.__forwardPool 根本来不及挂 ⇒ 冰点期永远采不到快照
 *   （表面看像采集开关没生效，其实开关是好的 —— 别再去查开关）。
 *   ⇒ 只认**冰点期那条专属出票提示**：「按纪律不出新票」这个字样全项目只有它用
 *     （`今天休市` / `暂无符合条件的候选` 两个判据同理，均已核对唯一性）。
 * ⚠️⚠️ 另一个坑（同一处踩的）：**下面 REASON 是模板字符串**，注释/反引号必须写在它**外面**。
 *   写在里面 = 字符串内容，且反引号会提前终止模板 ⇒ 直接 SyntaxError（实测踩过一次）。
 *   守它：audit B28 有一条「REASON 模板串里不许出现反引号」。 */
const REASON = `(() => {
  const txt = [...document.querySelectorAll('div,span,p')]
    .map((n) => (n.textContent || '').trim())
    .filter((t) => t && t.length < 160)
    .sort((a, b) => a.length - b.length);   /* 短的在前 ⇒ find 命中的是最内层那个节点，不是整个容器 */
  const hit = (re) => txt.filter((t) => re.test(t)).slice(0, 2).join(' ；');  /* 取最短的两条，日志里既点名原因又带上数据 */
  return {
    closed: hit(/今天休市/),
    freeze: hit(/按纪律不出新票/),
    none: hit(/暂无符合条件的候选/),
    noQuote: hit(/没取到实时行情/),
    loading: hit(/正在加载全市场行情/)
  };
})()`;

/* ---------------- CDP ---------------- */
/* 页面行为强依赖「当前时间」—— 午休 / 盘后 / 休市都会让它跑不出名单。
 * 2026-10-12 12:45 实测：午休时段对线上跑，按钮变成「重新荐股」但 localStorage 里 0 条记录。
 * ⇒ 先把页面时间钉到目标日的交易时段（14:50），再导航。
 * ⚠️ 只伪装「页面看到的时间」，**不改行情数据** —— 15:30 采集时拿到的仍是当日收盘价。
 *    手法照抄 `probe-idle-poll.mjs` 的 TIME_MOCK（项目既有、已验证过）。 */
function timeMockSource(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return `(() => {
  const RealDate = Date;
  const FIXED = new RealDate(${y}, ${m - 1}, ${d}, 14, 50, 0).getTime();
  function MockDate(...a) { return a.length === 0 ? new RealDate(FIXED) : new RealDate(...a); }
  MockDate.prototype = RealDate.prototype;
  MockDate.now = () => FIXED;
  MockDate.parse = RealDate.parse;
  MockDate.UTC = RealDate.UTC;
  window.Date = MockDate;
})();`;
}

/* 浏览器子进程：失败重试时会换一个实例，所以不能是 const（die() 里也会 kill 它） */
let edge = null;
let edgeLog = '';   // 本次尝试的 stdout+stderr：失败原因就在里面
let activePort = PORT_BASE;

/** 端口能不能自己占：能占到 = 空闲（上一次的僵尸进程会占住它） */
function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

function launchBrowser(port, profileDir) {
  edgeLog = '';
  const child = spawn(
    BROWSER,
    [
      '--headless=new',
      /* 【2026-11-27 服务器适配】Ubuntu 23.10+ 的无特权容器里没有可用 sandbox，
       *   不关掉就 FATAL: No usable sandbox（实测 9371/9372/9373 三个端口全是这句）。
       *   本机（Windows）不加这两个参数，行为不变；服务器由 run_daily.sh 设 FORWARD_BROWSER 指向
       *   chrome-headless-shell，这里按平台补参。 */
      ...(process.platform === 'win32'
        ? []
        : ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']),
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=' + port,
      '--user-data-dir=' + profileDir,
      '--window-size=1600,1200',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  /* 必须收输出：profile 被锁、沙箱拒绝、参数不认，都只在这里留话 */
  child.stdout.on('data', (d) => (edgeLog += String(d)));
  child.stderr.on('data', (d) => (edgeLog += String(d)));
  child.on('error', (e) => (edgeLog += '\n[spawn error] ' + String((e && e.message) || e)));
  return child;
}

let ws = null;
let msgId = 0;
const pending = new Map();
/* 网络层诊断：headless 下页面若拉不到行情，必须能说清「哪个请求、为什么失败」
 * （2026-10-12 实测：本地/线上都显示「实时行情中断 · 正在重试」，页面上看不出原因） */
const reqUrl = new Map();
const netFails = [];
let reqCount = 0;
function send(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => {
    pending.set(id, { res, rej });
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); rej(new Error('CDP 超时: ' + method)); }
    }, 30000);
  });
}
async function evalJs(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.error) throw new Error('CDP 错误: ' + r.error.message);
  if (r.result?.exceptionDetails) throw new Error('页面内报错: ' + JSON.stringify(r.result.exceptionDetails.exception));
  return r.result?.result?.value; // ⚠️ 两层 result
}

function die(msg, code = 1) {
  console.error('[forward-auto] ' + msg);
  try { edge.kill(); } catch { /* ignore */ }
  process.exit(code);
}

/** 调 forward-log.mjs 的某个子命令（cwd 必须是项目根，它用 process.cwd() 当 ROOT）
 *
 * ⚠️ 用**异步 spawn**而不是 `spawnSync` —— 2026-10-12 实测本机环境里 `spawnSync` 一律
 *    `EBUSY`（连 `python.exe` 都起不来，与目标程序无关），表现为 `status: null`、
 *    连错误信息都没有，整条链在最后一步莫名失败。异步 `spawn` 同样环境正常。 */
function fwd(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'scripts', 'forward-log.mjs'), ...args], {
      cwd: ROOT
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => {
      console.log(`[forward-log ${args[0]}] ${out.trim().split('\n').slice(0, 6).join(' | ')}`);
      if (code === 0) resolve(out);
      else reject(new Error(`forward-log ${args[0]} 失败（退出码 ${code}）`));
    });
  });
}

(async () => {
  console.log(`[forward-auto] 记录日=${DATE} 目标页面=${URL_}`);

  /* 0-前) **盘中/盘前闸门**（2026-11-04 加，实抓事故）：
   *   凌晨 06:48 手动跑 `--force`，页面时间伪装成 14:50，但底层行情还是**上一交易日收盘价**
   *   ⇒ 采出一份与前一天**完全同票**的「推荐」，记进台账就是凭空多一个假的推荐日。
   *   实测两次 picks 完全相同（300803/301205/301292/301526/600498）。
   *   ⇒ 真实时钟未过 15:35（新浪日线实测就绪时刻，见 config.yaml 信号.收盘数据就绪时刻）
   *     且记录日=今天时，**不许落盘**：退 0 并说明「盘中不记」，把这一天留给 15:50 那轮真实采集。
   *   ⚠️ 2026-11-05 实测修正：15:05 只是交易所收盘，新浪日线 15:26 仍 0/100 新鲜、15:32 才 50/50，
   *      所以旧阈值 15:05 会让「15:10 采到昨天收盘价」被当成今日记录，现统一抬到 15:35。
   *   ⚠️ 历史日期补采（--date 非今天）不受此限：那种情况用的是已收盘的旧数据，本来就该采。 */
  const hhmm = now.getHours() * 100 + now.getMinutes();
  if (DATE === TODAY && hhmm < 1535) {
    console.log(`[forward-auto] 现在 ${String(now.getHours()).padStart(2, '0')}:${p2(now.getMinutes())} 未到数据就绪（阈值 15:35）⇒ 今日不落盘。`);
    console.log('[forward-auto] 原因：此刻行情仍是上一交易日收盘价，强制采集会产出与昨日同票的假记录。');
    console.log('[forward-auto] 正常由 15:50 的引擎作业采集；如需强制，加 --force-with-open 自行承担污染风险。');
    if (!argv.includes('--force-with-open')) return;
    console.log('[forward-auto] ⚠️ 已按 --force-with-open 继续，请注意本条记录的行情基准日。');
  }

  /* 0) 幂等闸门（2026-11-03 加）：当天已有记录就**不再开浏览器重采**。
   *   为什么要有：`--date` 与「补跑」都会被调用两次（引擎 15:50 一次、日更主链 17:00 一次，
   *   排障时还会手跑）——重复采集会白开一次无头浏览器（≈25 秒 + 全市场请求），
   *   而且第二次的结果会覆盖第一次（真推荐日被覆盖成对照记录的风险）。
   *   ⇒ 已有 `YYYY-MM-DD.json` 且 pick 数 > 0 时：只补跑 settle/check/status 把**旧批次**结算掉。
   *   ⚠️ 要重采请显式加 `--force`（判断「这天的记录是坏的」之后才用）。 */
  const todayRec = path.join(FWD, DATE + '.json');
  if (!argv.includes('--force') && fs.existsSync(todayRec)) {
    try {
      const rec0 = JSON.parse(fs.readFileSync(todayRec, 'utf8'));
      if (rec0 && rec0.date === DATE && Array.isArray(rec0.picks) && rec0.picks.length > 0) {
        console.log(`[forward-auto] 当天已有记录（kind=${rec0.kind}，picks=${rec0.picks.length}）⇒ 跳过采集，只补结算/校验。`);
        try { await fwd(['settle']); try { await fwd(['ic']); } catch (e) { console.log('[forward-auto] ic 失败（不阻断）: ' + e.message); } await fwd(['check']); await fwd(['status']); }
        catch (e) { console.log('[forward-auto] 结算/校验跳过：' + (e && e.message)); }
        console.log('[forward-auto] 完成（幂等跳过）。');
        return;
      }
    } catch { /* 坏文件就走正常采集覆盖 */ }
  }

  /* 1) 连调试端口：端口被占就换一个；浏览器秒退就把它的输出带出来（不再是一句"连不上"） */
  let target = null;
  const tried = [];
  for (let round = 0; round < 3 && !target; round++) {
    const port = PORT_BASE + round;
    if (!(await portFree(port))) {
      tried.push(port + '（被占用：上一次的浏览器没退干净？）');
      continue;
    }
    activePort = port;
    const profileDir = path.join(OUT, round === 0 ? 'profile' : 'profile-' + (round + 1));
    edge = launchBrowser(port, profileDir);
    for (let i = 0; i < 40; i++) {
      if (edge.exitCode !== null) break;   // 浏览器自己退了，别再空等 20 秒
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((t) => t.type === 'page'); // spawn 时是 about:blank，导航在注入伪装之后
        if (target) break;
      } catch {
        /* 端口还没起来 */
      }
      await sleep(500);
    }
    if (!target) {
      try {
        edge.kill();
      } catch {
        /* 已退 */
      }
      const why = String(edgeLog || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      tried.push(port + (why ? '：' + why.slice(0, 160) : '：浏览器无输出'));
    }
  }
  if (!target) die('连不上浏览器调试端口（浏览器=' + BROWSER + ' · ' + tried.join('；') + '）');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const { res } = pending.get(m.id); pending.delete(m.id); res(m); return; }
    if (m.method === 'Network.requestWillBeSent') { reqCount++; reqUrl.set(m.params.requestId, m.params.request.url); }
    if (m.method === 'Network.loadingFailed') netFails.push((reqUrl.get(m.params.requestId) || '?') + ' :: ' + (m.params.errorText || '?'));
  };
  await new Promise((r) => (ws.onopen = r));
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  /* 1.5) 先注册时间伪装、再导航（顺序不能反：addScriptToEvaluateOnNewDocument 只对**之后**的导航生效） */
  await send('Page.addScriptToEvaluateOnNewDocument', { source: timeMockSource(DATE) });
  await send('Page.navigate', { url: URL_ });
  console.log(`[forward-auto] 已注入时间伪装（页面会认为现在是 ${DATE} 14:50 交易时段）`);

  /* 2) 等页面活过来 */
  let ui = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try { ui = await evalJs(READ_UI); if (ui.hasTab) break; } catch { /* 页面还在切文档 */ }
  }
  if (!ui || !ui.hasTab) die('页面没活过来（看不到「智能荐股」）');
  console.log(`[forward-auto] 页面已就绪；按钮="${ui.btnText}" disabled=${ui.btnDisabled} 提示=${ui.notice || '(无)'}`);

  /* 2.5) 先切到「AI 荐股」页签 —— 运行按钮只在该页签渲染（2026-11-03 补，见 CLICK_TAB 注释） */
  let tab = null;
  for (let i = 0; i < 12; i++) {
    try { tab = await evalJs(CLICK_TAB); } catch { /* 还没渲染出导航 */ }
    if (tab && tab.ok) break;
    await sleep(500);
  }
  if (!tab || !tab.ok) die('找不到导航「AI 荐股」页签 —— 页面结构与采集脚本对不上');
  await sleep(1500);
  console.log(`[forward-auto] 已切到「${tab.label}」页签`);

  /* 3) 清掉可能残留的旧快照（profile 复用会让上一天的数据骗过日期校验），再点荐股 */
  await evalJs(CLEAR_POOL);
  /* 3.5) **先按真实流程跑**（采集开关关闭）—— 正常日必须产出 `kind='rec'`（真实推荐），
   *      这才进成绩单。旧版无条件打开开关，把每天的真实推荐都降级成 `collect` 对照记录，
   *      台账攒满也是「样本不足」（2026-11-03 实抓：两条记录全是 collect）。
   *      只有确认「按纪律不出新票 / 无候选」（冰点期）时，才补开开关再跑一遍拿对照快照。 */
  await evalJs(CLEAR_COLLECT);

  let poolRaw = '';
  let clickedLog = '';
  let lastNotice = '';
  let noPick = null;       // 「按纪律不出票」的理由
  let noPickKind = '';     // 理由的分类：closed(休市) / freeze(冰点) / none(无候选)
  let collectOn = false;
  const deadline = Date.now() + WAIT_MS;

  /* 单轮采集：collect 模式由参数决定，跑到「拿到当日快照」或「连续两次同一不出票理由」为止 */
  const collectOnce = async (collect, until) => {
    await evalJs(collect ? SET_COLLECT : CLEAR_COLLECT);
    await evalJs(CLEAR_POOL);
    let got = '';
    let why = null;
    let kind = '';
    let reasonStreak = 0;   // 连读两次同一理由才算数（躲开瞬时态）
    let nClicks = 0;
    let clicked = '';
    while (Date.now() < until) {
      await sleep(3000);
      try {
        const raw = await evalJs(READ_POOL);
        if (typeof raw === 'string' && raw.startsWith('ERR:')) die('读 localStorage 失败：' + raw);
        if (raw) {
          const o = JSON.parse(raw);
          if (o && o.date === DATE && Array.isArray(o.pool) && o.pool.length > 0) { got = raw; break; }
        }
      } catch { /* 快照还没写 */ }
      try {
        const u = await evalJs(READ_UI);
        lastNotice = u.notice || lastNotice;
        if (!clicked || nClicks < 3) {
          const c = await evalJs(CLICK_RUN);
          if (c && c.clicked) { nClicks++; clicked = c.label; }
        }
      } catch { /* ignore */ }
      try {
        const rz = await evalJs(REASON);
        const w = rz && (rz.freeze || rz.closed || rz.none);
        if (w && !rz.loading) {
          reasonStreak++;
          why = w;
          kind = rz.closed ? 'closed' : rz.freeze ? 'freeze' : 'none';
          if (reasonStreak >= 2) break;
        } else { reasonStreak = 0; }
      } catch { /* ignore */ }
    }
    if (clicked) clickedLog = clicked;
    return { got, why, kind };
  };

  /* 第一轮：真实流程（不出票的日子这里会拿到 freeze/none） */
  let r1 = await collectOnce(false, deadline);
  poolRaw = r1.got;
  noPick = r1.why;
  noPickKind = r1.kind;

  /* 第二轮：只有在「冰点/无候选」且还剩时间时才补跑对照快照（休市不补，真的没数据） */
  if (!poolRaw && noPickKind && noPickKind !== 'closed' && Date.now() < deadline) {
    console.log(`[forward-auto] 页面按纪律不出票：${noPick} ⇒ 补开采集开关跑一轮对照快照`);
    collectOn = true;
    const r2 = await collectOnce(true, deadline);
    if (r2.got) { poolRaw = r2.got; noPick = null; noPickKind = ''; }
  }
  console.log(`[forward-auto] 采集开关 __ss_collect=${collectOn}${collectOn ? '（本轮为对照记录，不计入战绩）' : '（非采集模式日 · picks 由台账复算）'}`);

  /* 「按纪律不出票」= 正常收工，不是故障（见文件头「退出码」段）。
   *
   * ⚠️⚠️ 2026-10-12 改：**冰点期不再静默收工**。
   *   旧版这里一律「不写前向记录」⇒ 冰点期（＝冷市，恰恰最需要前向证据）台账**永远空**，
   *   白等 60 个交易日到判定日。现在开了采集开关，冰点期/无候选日**也该拿到 `kind='collect'`
   *   的快照** ⇒ 拿不到就说明页面是**旧版构建**（不认 `__ss_collect`），必须报出来，不许静默。
   *   只有「**今日休市**」是真的无数据可采 —— 那种情况照旧正常收工（退出 0）。 */
  if (!poolRaw && noPick) {
    console.log(`[forward-auto] 页面按纪律不出票：${noPick}`);
    console.log(`[forward-auto] 网络：共 ${reqCount} 个请求，失败 ${netFails.length} 个`);
    try { await fwd(['settle']); await fwd(['check']); await fwd(['status']); }
    catch (e) { console.log('[forward-auto] 既有记录结算/校验跳过：' + (e && e.message)); }
    edge.kill();
    if (noPickKind === 'closed') {
      console.log('[forward-auto] ⇒ 今日休市，无数据可采，正常收工。');
      process.exit(0);
    }
    console.error(`[forward-auto] ⚠️ 采集开关已开（__ss_collect=${collectOn}）却拿不到快照（理由=${noPickKind}）。`);
    console.error('[forward-auto] ⇒ 最可能的原因：页面是**旧版构建**，不认 `__ss_collect`（改完源码必须重新构建再采）。');
    process.exit(1);
  }

  if (!poolRaw) {
    let diag = '';
    try { diag = JSON.stringify(await evalJs(DIAG)); } catch { /* ignore */ }
    console.error(`[forward-auto] 网络：共 ${reqCount} 个请求，失败 ${netFails.length} 个`);
    for (const f of [...new Set(netFails)].slice(0, 12)) console.error('   FAILED ' + f);
    die(`等不到当日快照（date=${DATE}）。按钮=${clickedLog || '未点到'}；页面提示=${lastNotice || '(无)'}；诊断=${diag}`);
  }

  const snap = JSON.parse(poolRaw);
  /* 快照性质：`rec` = 真实推荐日 / `collect` = 未出票日的对照（冰点期等）。
   * ⚠️ 必须**原样**传进台账 —— 两者在统计与判定上绝不能混（甲方 2026-10-12 明确要求）。 */
  const KIND = snap.kind === 'collect' ? 'collect' : 'rec';
  const withTech = snap.pool.filter((p) => p.tech && typeof p.tech === 'object').length;
  console.log(`[forward-auto] 拿到快照：date=${snap.date} 池=${snap.pool.length} 只（带 tech ${withTech} 只）点击=${clickedLog}`);
  console.log(`[forward-auto] 快照性质 kind=${KIND}${KIND === 'collect' ? '（未出票日 · 对照记录，不计入战绩）' : '（非采集模式日 · picks 由台账复算）'}`);

  /* 4) 落成 forward-log 认识的 pool.json 契约（数组 {code,name,pct,tech}） */
  const poolPath = path.join(FWD, `pool-${DATE}.json`);
  fs.writeFileSync(poolPath, JSON.stringify(snap.pool, null, 2) + '\n', 'utf8');
  console.log(`[forward-auto] 已写 ${poolPath}`);

  if (COLLECT_ONLY) { console.log('[forward-auto] --collect-only：跳过 gen/settle/check'); edge.kill(); return; }

  /* 5) 生成 → 结算 → 校验（`--kind` 把「推荐日 / 未出票日对照」的分流带进台账） */
  await fwd(['gen', DATE, '--pool', poolPath, '--kind', KIND]);
  await fwd(['settle']);
  /* 全池记账 IC（2026-11-27 1.1.170）：批量补算所有已到期记录的当日横截面 IC。
     幂等、只处理已到期且带 universe 的记录；失败不阻断台账结算与校验。 */
  try { await fwd(['ic']); } catch (e) { console.log('[forward-auto] ic 失败（不阻断）: ' + e.message); }
  await fwd(['check']);
  await fwd(['status']);

  console.log('[forward-auto] 完成。');
  edge.kill();
  process.exit(0);
})().catch((e) => die('异常：' + (e && e.message)));
