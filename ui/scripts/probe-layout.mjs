/**
 * probe-layout.mjs —— 布局 / 排版门禁（F 组，W1 第一步 2026-10-28）
 *
 * 【为什么不能再靠"人眼看一眼"】
 *   2026-10-28 的终端审计里，下面每一条都是"看代码看不出、看截图才发现"的：
 *     · 390px 下右侧列被 `overflow-x: clip` 静默裁掉（用户既看不到也滚不到）
 *     · 表头左对齐、数据右对齐，同一列差 148px（眼睛没法沿列扫描）
 *     · 全站 h1 = 0、`<table>` = 0 → 读屏器拿到的是一整块 div 文本
 *     · 休市状态页面上仍有 23 个无限动画在跑（"看着活，其实什么都没说"）
 *   这些都属于**渲染后才知道**的判据，必须真开一次浏览器量。
 *   项目已有 `probe-screen.mjs` 做「人眼层」（首屏可见 / 遮罩 / 横向溢出），
 *   本文件不重复它，只补**排版质量**这一层。
 *
 * 【判据（每条都能量，不靠感觉）】
 *   F1 无横向溢出      scrollWidth <= clientWidth + 1
 *   F2 无真实越界元素  排除"被祖先裁切"的元素与 SVG（跑马灯内容不算越界）
 *   F3 最小字号        ≥12px；11px 仅允许纯拉丁大写/数字微标签（中文不许 <12）
 *   F4 触控目标        button/a/[role=button] 有效尺寸 ≥40×40
 *   F5 数字列同轴      数值列表头与数据右边缘差 ≤1px（仅对 v2 语义表格生效）
 *   F6 单一 h1         每屏恰好 1 个 <h1>
 *   F7 休市冻结        页面出现"已收盘/休市"时，运行中的动画应为 0
 *
 * 【用法】
 *   node scripts/probe-layout.mjs                 # 四档视口 × 8 路由，报告 + 摘要
 *   node scripts/probe-layout.mjs --enforce       # 有失败则退出码 1（W2 起接进 CI）
 *   node scripts/probe-layout.mjs --views=1440x900,390x844 --routes=行情总览,选股库
 *   node scripts/probe-layout.mjs --json          # 给 audit.mjs 消费
 *   node scripts/probe-layout.mjs --shots         # 每路由 1440 截图存 reports/layout-shots/
 *
 * 【退出码】0 = 全过（或未加 --enforce 的"仅报告"）；1 = 有违规且 --enforce；
 *          2 = 本机没有浏览器 / 缺 puppeteer-core；3 = 产物不存在。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist', '合纵量化终端-单文件版.html');
const REPORTS = path.join(ROOT, 'reports');
const SHOTS = path.join(REPORTS, 'layout-shots');

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];

const argv = process.argv.slice(2);
const ENFORCE = argv.includes('--enforce');
const JSON_OUT = argv.includes('--json');
const SHOT = argv.includes('--shots');
const argOf = (k) => {
  const hit = argv.find((a) => a.startsWith('--' + k + '='));
  return hit ? hit.slice(k.length + 3) : null;
};
/* --url=：直接测一个跑着的实例（线上/本地 dev）。
   为什么要这个：单文件产物在无后端时会停在「加载中…」，此时量到的是骨架屏，
   F3（字号）/F7（休市）这类依赖真实内容的判据会"假过"。线上实例有真实数据，
   用它做基线才有意义；产物仍用默认模式量壳层与溢出。 */
const LIVE = argOf('url');

const DEFAULT_VIEWS = [
  { w: 390, h: 844, tag: 'mobile' },
  { w: 834, h: 1112, tag: 'tablet' },
  { w: 1440, h: 900, tag: 'desk' },
  { w: 1600, h: 1000, tag: 'wide' }
];
const DEFAULT_ROUTES = ['行情总览', '选股库', '行业全景', '自选股', 'AI 荐股', '风控', '持仓', '因子台账'];

const views = argOf('views')
  ? argOf('views').split(',').map((s) => {
      const [w, h] = s.split('x').map(Number);
      return { w, h, tag: w + 'x' + h };
    })
  : DEFAULT_VIEWS;
const routes = argOf('routes') ? argOf('routes').split(',') : DEFAULT_ROUTES;

/* ── 环境 ───────────────────────────────────────────────────────────────── */
let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch {
  console.log('[probe-layout] 缺 puppeteer-core（ui/node_modules 未装）⇒ 布局层未验，不算通过');
  process.exit(2);
}
const exe = EDGES.find((p) => fs.existsSync(p));
if (!exe) {
  console.log('[probe-layout] 本机找不到 Edge/Chrome ⇒ 布局层未验，不算通过');
  process.exit(2);
}
if (!fs.existsSync(DIST)) {
  console.log('[probe-layout] 产物不存在：' + DIST + ' ⇒ 先跑 npm run build');
  process.exit(3);
}

/* ── 静态服务（单文件产物，/ 全返回同一份 html）──────────────────────────── */
const html = fs.readFileSync(DIST);
const makeServer = () =>
  http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  });
/* Chrome 有一张禁用端口表（5060/5061 SIP、6665~6669 IRC…），撞上会报
   net::ERR_UNSAFE_PORT，让人误以为是页面坏了。撞到就换端口重开。 */
const CHROME_BLOCKED = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080
]);
let server = null;
let base = LIVE;
if (!base) {
  server = makeServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  for (let i = 0; i < 8 && CHROME_BLOCKED.has(server.address().port); i++) {
    if (server) await new Promise((r) => server.close(r));
    server = makeServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  }
  base = 'http://127.0.0.1:' + server.address().port + '/';
}

/* ── 页内测量：一次 evaluate 拿全所有指标 ───────────────────────────────── */
/* 注意：本函数会被序列化进浏览器执行，不能引用外部变量。 */
function measure() {
  const running = document.getAnimations().filter((a) => a.playState === 'running').length;
  /* 只数 iterations === Infinity 的：它们才是"与数据无关、永远在转"的那一类。
     有限时长动画（入场 320ms、闪变 800ms）属于 UI 反馈，收盘时照常播完是对的。 */
  const runningLoops = document.getAnimations().filter((a) => {
    if (a.playState !== 'running') return false;
    let t = null;
    try {
      t = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : null;
    } catch {
      t = null;
    }
    return !t || t.iterations === Infinity;
  }).length;
  /* 【2026-11-04 加】报出「是哪个元素在转」——
     只报数量的话，出了违规也不知道去改哪条 CSS（2026-11-04 实查 F7 卡了半天就是这个）。 */
  const loopEls = [];
  try {
    for (const a of document.getAnimations()) {
      if (a.playState !== 'running') continue;
      let t = null;
      try {
        t = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : null;
      } catch {
        t = null;
      }
      if (t && t.iterations !== Infinity) continue;
      const el = a.effect && a.effect.target ? a.effect.target : null;
      if (!el) continue;
      const cls = (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className) || '';
      const tag = el.tagName ? el.tagName.toLowerCase() : '?';
      const name = a.animationName || (t && t.name) || '?';
      loopEls.push(tag + '.' + String(cls).split(/\s+/).filter(Boolean).slice(0, 3).join('.') + ' [' + name + ']');
    }
  } catch {
    /* 取不到就当没有（不编数） */
  }

  /* 越界元素的三种归宿：
       scroll  = 祖先可横滚（overflow auto/scroll）⇒ 用户能拿到，不算缺陷
       mask    = 刻意遮罩（跑马灯 tape 之类，内容本来就要溢出去循环）⇒ 不算缺陷
       clip    = 被 overflow:hidden/clip 裁掉且**不可滚** ⇒ 内容真的丢了，算缺陷
     注意不要把 html/body 的 `overflow-x: clip` 当遮罩：那正是"页面级静默裁切"的来源，
     一旦把它算成遮罩，F2 就永远绿，那条最严重的缺陷（390px 下右侧列消失）就检不出来了。 */
  const clipInfo = (el) => {
    /* 元素自己就是跑马灯容器时也算遮罩（.ov-tape-row 自身 overflow:hidden） */
    if (/tape|marquee/.test(String(el.className || ''))) return 'mask';
    /* 进度条/滑轨里的填充条本来就该被裁（`.track{overflow:hidden}` + 绝对定位的 <i> 扫光）：
       这类"有意裁切"与文字被切不同，按遮罩放行，否则一条 loading 扫光就能把 F2 打红。 */
    if (/(^|\s)(track|lds-bar|progress|bar-fill)(\s|$)/.test(String(el.className || ''))) return 'mask';
    for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
      const cls = String(n.className || '');
      if (/tape|marquee/.test(cls)) return 'mask';
      if (/(^|\s)(track|lds-bar|progress|bar-fill)(\s|$)/.test(cls)) return 'mask';
      const ox = getComputedStyle(n).overflowX;
      if (ox === 'auto' || ox === 'scroll') return 'scroll';
      if (ox !== 'visible') {
        /* 【2026-10-29 判据修正】祖先 overflow:hidden/clip ≠ 内容丢失：
           若该祖先自身装得下全部子树（scrollWidth≤clientWidth+1），它没裁掉任何东西，
           越界只是"它整个盒在视口外"——由更上层的可横滚容器承载（如 ≤1023 横滑导航条
           里的 nav-item 带 overflow:hidden 做金线动效，项与图标随容器横滑可达）。
           此时继续往上找真正的归宿；只有当祖先自己就裁（装不下且不可滚）才是静默裁切。
           反向保护：老 bug「390px 右侧列消失」的祖先 overflow-x:clip 且 scrollWidth>clientWidth，
           仍会命中 clip 分支报警，不会因为这个修正而漏放。 */
        if (n.scrollWidth <= n.clientWidth + 1) continue;
        return 'clip';
      }
    }
    return null;
  };

  /* F2：真实越界 / 静默裁切（排除 SVG 内容、可滚容器与刻意遮罩） */
  const overflowing = [];
  for (const el of document.querySelectorAll('body *')) {
    if (el.namespaceURI && el.namespaceURI.includes('svg')) continue;
    const r = el.getBoundingClientRect();
    if (!r.width) continue;
    const out = r.right > innerWidth + 1 || r.left < -1;
    if (!out) continue;
    const how = clipInfo(el);
    if (how === 'scroll' || how === 'mask') continue;
    overflowing.push(
      el.tagName + '.' + String(el.className).slice(0, 26) +
      ' ' + (how === 'clip' ? '被裁切' : '越界') +
      ' right=' + Math.round(r.right) + (r.left < -1 ? ' left=' + Math.round(r.left) : '')
    );
  }

  /* F3：字号（只看真正渲染、且有直接文本的节点） */
  const smallText = [];
  const seenSize = new Set();
  for (const el of document.querySelectorAll('body *')) {
    const tag = el.tagName;
    if (['HTML', 'HEAD', 'TITLE', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'META', 'LINK'].includes(tag)) continue;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
    if (!own) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    const fs = parseFloat(cs.fontSize);
    seenSize.add(fs);
    if (fs < 12) {
      /* 11px 只放行纯拉丁大写/数字微标签（PE / MA20 / ROI / 09:30） */
      const latinOnly = /^[A-Z0-9%+./:\-\s]+$/.test(own.replace(/[，。、；：！？（）【】「」]/g, ''));
      if (!(fs >= 11 && latinOnly)) smallText.push(fs + 'px ' + tag + '.' + String(el.className).slice(0, 22) + ' :: ' + own.slice(0, 18));
    }
  }

  /* F4：可点目标。**判据分两层**（不是放水，是分清"违规"与"目标"）：
       · 硬判据 24×24 —— WCAG 2.2 SC 2.5.8（AA）的绝对下限，低于它就是点不中；
       · 软指标 40×40 —— 触屏上手指舒适命中区，作为"该改"的提示进报告，不阻断。
     为什么不一刀切 40：116px 宽的行情工具条上排着 8 个筛选 chip，全做成 40px 高
     会把一屏顶掉一半；参照 iOS/安卓实际控件，密集工具条 24~32 是行业常态。
     但"导航项 / 主按钮"这类高频目标，目标仍是 40（W1 已把主导航改到 40）。 */
  const HARD = 24;
  const SOFT = 40;
  const smallTouch = [];
  const softTouch = [];
  for (const el of document.querySelectorAll('button, a[href], [role="button"], [tabindex]:not([tabindex="-1"])')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const label = (el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 14);
    if (r.height < HARD || r.width < HARD) smallTouch.push(Math.round(r.width) + 'x' + Math.round(r.height) + ' ' + label);
    else if (r.height < SOFT || r.width < SOFT) softTouch.push(Math.round(r.width) + 'x' + Math.round(r.height) + ' ' + label);
  }

  /* F5：数值列同轴。
     判定"数值列"不靠类名（旧表根本没加类），而是**看它自己怎么排**：
     表头与数据都是 text-align:right 的列，就该共用同一条右边缘。
     这样既覆盖已迁移的 .v2-tbl，也覆盖历史 div/table 混合写法。 */
  let numericAxis = { applied: 0, worst: 0, detail: [] };
  for (const table of document.querySelectorAll('table')) {
    const head = table.querySelector('thead tr');
    const body = table.querySelector('tbody tr');
    if (!head || !body) continue;
    const ths = [...head.children];
    const tds = [...body.children];
    ths.forEach((th, idx) => {
      const td = tds[idx];
      if (!td) return;
      const thAlign = getComputedStyle(th).textAlign;
      const tdAlign = getComputedStyle(td).textAlign;
      if (thAlign !== 'right' || tdAlign !== 'right') return; // 文本列不参与
      const diff = Math.abs(td.getBoundingClientRect().right - th.getBoundingClientRect().right);
      numericAxis.applied++;
      numericAxis.worst = Math.max(numericAxis.worst, diff);
      if (diff > 1) {
        numericAxis.detail.push((th.textContent.trim().slice(0, 10) || '#' + idx) + ' 差 ' + diff.toFixed(1) + 'px');
      }
    });
  }

  /* F7：休市（页面自己声明已收盘/休市）时不许有动画在跑 */
  const bodyText = document.body.innerText || '';
  /* 收盘判定优先读应用自己的状态类（App 壳按交易时段挂 mkt-closed），
     文本兜底给"还没接这个类"的旧版本用。 */
  const closed =
    document.body.classList.contains('mkt-closed') ||
    /已收盘|休市|非交易时段/.test(bodyText.slice(0, 4000));
  /* 数据就绪：顶栏徽标写着「实时行情」才算拿到了行情。写着「加载中…」或
     「实时行情中断」时，量到的是骨架屏/错误态 —— 此时字号与动画判据不可信。 */
  const badgeEl = document.querySelector('.mode-badge');
  const badge = badgeEl ? badgeEl.textContent.trim() : '';
  const dataReady = /实时行情/.test(badge) && !/中断/.test(badge);

  /* F8：涨跌语义色（红涨绿跌）——读真实计算色，不信 class 名。
     背景：2026-10-29 页面层写过 `td { color: var(--t2) }`，把 td.up/td.down 的语义色
     压成中性灰，界面变成"涨跌同色"。gate 必须能自己抓住这类回归。 */
  const rgb = (str) => {
    const m = String(str).match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
    return m ? { r: +m[1], g: +m[2], b: +m[3] } : null;
  };
  const badPct = [];
  let pctChecked = 0;
  for (const el of document.querySelectorAll('td, .up, .down')) {
    const cls = String(el.className || '');
    const isUp = /(^|\s)(up|pct-up|cell-up)(\s|$)/.test(cls);
    const isDown = /(^|\s)(down|pct-down|cell-down)(\s|$)/.test(cls);
    if (!isUp && !isDown) continue;
    /* 只判"涨跌幅"这一类（文本是 ±x.xx%）。
       `.up/.down` 还被用在净流入、封板数等非涨跌幅元素上，那些不一定该着色；
       宽判会把正确实现判成违规，gate 一响就没人信了。 */
    if (!/^[+-]?\d+(\.\d+)?%$/.test(el.textContent.trim())) continue;
    const c = rgb(getComputedStyle(el).color);
    if (!c) continue;
    pctChecked++;
    if (isUp && !(c.r > c.g + 24)) badPct.push('涨但不变红 ' + cls + ' ' + el.textContent.trim().slice(0, 8) + ' rgb(' + c.r + ',' + c.g + ',' + c.b + ')');
    if (isDown && !(c.g > c.r + 24)) badPct.push('跌但不变绿 ' + cls + ' ' + el.textContent.trim().slice(0, 8) + ' rgb(' + c.r + ',' + c.g + ',' + c.b + ')');
  }

  return {
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
    scrollH: document.documentElement.scrollHeight,
    overflowing: overflowing.slice(0, 8),
    overflowCount: overflowing.length,
    sizeCount: seenSize.size,
    sizes: [...seenSize].sort((a, b) => a - b),
    smallText: smallText.slice(0, 8),
    smallTextCount: smallText.length,
    smallTouch: smallTouch.slice(0, 8),
    smallTouchCount: smallTouch.length,
    softTouch: softTouch.slice(0, 8),
    softTouchCount: softTouch.length,
    numericAxis,
    h1: document.querySelectorAll('h1').length,
    h1Text: (document.querySelector('h1')?.textContent || '').trim(),
    badge,
    dataReady,
    tables: document.querySelectorAll('table').length,
    running,
    runningLoops,
    loopEls,
    closed,
    pctChecked,
    badPct: badPct.slice(0, 6),
    badPctCount: badPct.length
  };
}

/* ── 逐路由 × 逐视口跑 ──────────────────────────────────────────────────── */
const results = [];
const browser = await puppeteer.launch({ executablePath: exe, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });

try {
  for (const v of views) {
    const page = await browser.newPage();
    await page.setViewport({ width: v.w, height: v.h });
    await page.goto(base + '?v=' + Date.now(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    /* 等到应用壳出现（行情慢时最多 45s） */
    try {
      await page.waitForFunction(() => (document.body?.innerText || '').includes('合纵量化'), { timeout: 45000 });
    } catch {
      /* 壳没出来也要测：此时恰恰是"平板空白页"这种问题 */
    }
    /* 等行情落地再量：徽标从「加载中…」变成「实时行情 / 实时行情中断」才算数据到位。
       不等的话，量到的是骨架屏 —— 字号、同轴、休市动画这些判据全部没有意义。
       最多等 25s（首次全市场要 80+ 个请求），超时就按"未就绪"记跳过，绝不假装通过。 */
    try {
      await page.waitForFunction(
        () => {
          const b = document.querySelector('.mode-badge');
          const t = b ? b.textContent : '';
          return /实时行情/.test(t) && !/加载中/.test(t);
        },
        { timeout: 25000 }
      );
    } catch {
      /* 超时：保持"未就绪"，后续按跳过处理 */
    }
    await new Promise((r) => setTimeout(r, 1200));

    for (const route of routes) {
      const clicked = await page.evaluate((label) => {
        const btn = [...document.querySelectorAll('.nav-item')].find((b) => b.textContent.trim() === label);
        if (!btn) return false;
        btn.click();
        return true;
      }, route).catch(() => false);

      if (!clicked) {
        results.push({ view: v.tag, route, error: '导航项未找到（.nav-item）' });
        continue;
      }
      await new Promise((r) => setTimeout(r, 1200));

      const m = await page.evaluate(measure).catch((e) => ({ error: String(e && e.message) }));
      if (SHOT && v.tag === 'desk') {
        fs.mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS, 'layout-' + route + '.png') }).catch(() => {});
      }
      results.push({ view: v.tag, route, ...m });
    }
    await page.close();
  }
} finally {
  await browser.close();
  if (server) await new Promise((r) => server.close(r));
}

/* ── 判据汇总 ───────────────────────────────────────────────────────────── */
const EPS = 1;
const VIOLATION_MAX = 5; /* 报告里每类最多列 5 条，避免报告被同一问题刷屏 */
const checks = [
  { id: 'F1', name: '无横向溢出', test: (r) => !r.error && r.scrollW <= r.clientW + EPS, detail: (r) => r.scrollW + ' > ' + r.clientW },
  { id: 'F2', name: '无越界/静默裁切', test: (r) => !r.error && !r.overflowCount, detail: (r) => (r.overflowing || []).join(' ; ') },
  {
    id: 'F3',
    name: '字号 ≥12（11 仅拉丁）',
    test: (r) => !r.error && !r.smallTextCount,
    detail: (r) => (r.smallText || []).join(' ; '),
    /* 数据没到位时页面上只有骨架屏，字号判据没有意义 —— 记跳过而不是记通过 */
    skip: (r) => !r.dataReady
  },
  { id: 'F4', name: '可点目标 ≥24（目标 40）', test: (r) => !r.error && !r.smallTouchCount, detail: (r) => (r.smallTouch || []).join(' ; ') },
  {
    id: 'F5',
    name: '数字列表头与数据同轴 ≤1px',
    test: (r) => !r.error && (!r.numericAxis || r.numericAxis.worst <= 1),
    detail: (r) => (r.numericAxis && r.numericAxis.worst ? '最大偏差 ' + r.numericAxis.worst.toFixed(1) + 'px · ' + (r.numericAxis.detail || []).slice(0, 3).join(' , ') : ''),
    skip: (r) => !r.numericAxis || r.numericAxis.applied === 0
  },
  {
    id: 'F6',
    name: 'h1 = 当前路由名',
    /* 只有一个 h1 但它是品牌名（<h1>合纵量化</h1>），8 个路由共用 —— 读屏器大纲里
       每页都叫"合纵量化"，等于没有页面标题。所以要求 h1 文本包含路由名。 */
    test: (r) => !r.error && r.h1 === 1 && r.h1Text.replace(/\s+/g, '').includes(String(r.route).replace(/\s+/g, '')),
    detail: (r) => 'h1=' + r.h1 + '「' + (r.h1Text || '') + '」≠「' + r.route + '」'
  },
  {
    id: 'F8',
    name: '涨跌色语义（红涨绿跌）',
    /* 只判"有 .up/.down 且真的算了色"的情形：没行情的骨架屏没有涨跌单元格，
       记跳过；一旦有单元格，颜色必须是红的涨、绿的跌。 */
    test: (r) => !r.error && !r.badPctCount,
    detail: (r) => (r.badPct || []).join(' ; '),
    skip: (r) => !r.dataReady || !r.pctChecked
  },
  {
    id: 'F7',
    name: '休市态无循环动画',
    /* 只判「无限循环」那一类（iterations === Infinity）：它们才是与数据无关、永远空转的。
       有限时长的入场/闪变属于 UI 反馈，收盘时照常播完是对的，不该算违规。 */
    test: (r) => !r.error && !(r.closed && r.runningLoops > 0),
    detail: (r) => '循环动画 ' + r.runningLoops + ' 个（running=' + r.running + '，closed=' + r.closed + '）' + (r.loopEls && r.loopEls.length ? ' → ' + r.loopEls.slice(0, 6).join(' | ') : ''),
    /* 收盘判定来自应用自己的 body.mkt-closed，与有没有行情无关 ⇒ 只看是否处于收盘态。
     * ⚠️【2026-11-04 修】**还要跳过「数据没就绪」**（与 F3/F8 同一口径）：
     *   实查 2026-11-04 收盘后误报 P0 —— 页面还停在**首屏加载中**（0/16 格拿到实时行情），
     *   而加载中的骨架呼吸 + 进度条滑动是**正确的反馈**（用户正需要知道"在加载"），
     *   却因为「closed=true」被判成「休市态还在空转」。
     *   ⇒ 判据必须与矩阵里那行说明一致：**依赖内容的判据，数据未就绪时跳过，不能当通过也不能当违规**。
     *   ⚠️ 注意：休市 + 数据已就绪时**仍会判**（skip 不生效）⇒ 真违规照样抓。 */
    skip: (r) => !r.closed || !r.dataReady
  }
];

const rows = [];
const violations = [];
for (const r of results) {
  if (r.error) {
    rows.push({ ...r, fails: ['ERR'] });
    violations.push({ id: 'X', view: r.view, route: r.route, why: r.error });
    continue;
  }
  const fails = [];
  const skips = [];
  for (const c of checks) {
    if (c.skip && c.skip(r)) {
      skips.push(c.id);
      continue;
    }
    if (!c.test(r)) {
      fails.push(c.id);
      violations.push({ id: c.id, view: r.view, route: r.route, why: c.detail(r) });
    }
  }
  rows.push({ ...r, fails, skips });
}

/* ── 报告 ───────────────────────────────────────────────────────────────── */
const stampStr = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
})();

const viewTags = [...new Set(results.map((r) => r.view))];
const matrix = routes.map((route) => {
  const cells = viewTags.map((vt) => {
    const r = rows.find((x) => x.route === route && x.view === vt);
    if (!r) return '—';
    if (r.error) return '✗';
    if (r.fails.length) return '✗' + r.fails.join('/');
    return r.dataReady ? '✓' : '✓*';
  });
  return '| ' + route + ' | ' + cells.join(' | ') + ' |';
});

const softTotal = rows.reduce((n, r) => n + (r.softTouchCount || 0), 0);
const byCheck = checks.map((c) => {
  const hits = violations.filter((v) => v.id === c.id);
  const sk = rows.filter((r) => (r.skips || []).includes(c.id)).length;
  const state = hits.length ? '**' + hits.length + ' 处违规**' : sk ? '跳过 ' + sk + ' 格（无行情数据）' : '通过';
  return '- `' + c.id + '` ' + c.name + ' — ' + state;
});
const readyCells = rows.filter((r) => r.dataReady).length;
const dataNote = readyCells === rows.length
  ? '- 数据：全部 ' + rows.length + ' 格拿到实时行情'
  : '- 数据：仅 ' + readyCells + '/' + rows.length + ' 格拿到实时行情（`✓*` = 该格未拿到行情，' +
    '依赖内容的 F3/F7 记为跳过，不能当通过）';

const md = [
  '# 终端 — 布局 / 排版门禁（F 组）',
  '',
  '- 时间：' + stampStr.replace('-', ' '),
  LIVE ? '- 目标：`' + LIVE + '`（跑着的实例）' : '- 产物：`dist/合纵量化终端-单文件版.html`',
  '- 视口：' + views.map((v) => v.w + '×' + v.h).join(' / '),
  '- 路由：' + routes.join(' / '),
  '- 结论：' + (violations.length ? '**' + violations.length + ' 处违规**（' + new Set(violations.map((v) => v.id)).size + ' 类）' : '全部通过'),
  softTotal ? '- 提示：另有 ' + softTotal + ' 处可点目标 <40px（未达触屏舒适区，不阻断；W2 逐页处理）' : '',
  dataNote,
  '',
  '## 判据',
  '',
  ...checks.map((c) => '- `' + c.id + '` ' + c.name),
  '',
  '## 矩阵（✓ 通过 / ✗ + 违规编号）',
  '',
  '| 路由 | ' + viewTags.join(' | ') + ' |',
  '| --- | ' + viewTags.map(() => '---').join(' | ') + ' |',
  ...matrix,
  '',
  '## 分类结果',
  '',
  ...byCheck,
  '',
  violations.length
    ? '## 违规明细\n\n' +
      violations.slice(0, 40).map((v) => '- `' + v.id + '` ' + v.view + ' · ' + v.route + ' — ' + v.why).join('\n') +
      (violations.length > 40 ? '\n- …（共 ' + violations.length + ' 条，只列前 40）' : '')
    : '',
  '',
  '## 说明',
  '',
  '- F2 把"被祖先裁切"的元素排除在外：跑马灯内容、SVG 路径本来就会超出视口，不算缺陷；',
  '  真正的缺陷是 `scrollWidth > clientWidth`（F1）以及**没有裁切容器却越界**的盒子（F2）。',
  '- F3 允许 11px 只承载纯拉丁大写/数字微标签（PE / MA20 / 09:30），中文一律 ≥12px。',
  '- F5 只对带 `v2-num` 的语义表格生效；旧 div 表在迁移前记为跳过，不算通过也不算失败。',
  '- F7 只在页面自述"已收盘 / 休市 / 非交易时段"时成立：收盘还让数据包/呼吸动画空转，等于用动效撒谎。',
  ''
].join('\n');

fs.mkdirSync(REPORTS, { recursive: true });
const repFile = path.join(REPORTS, 'layout-' + stampStr + '.md');
fs.writeFileSync(repFile, md, 'utf8');

/* 同日只留最后一份（与 audit.mjs 的留痕策略一致） */
try {
  const today = path.basename(repFile).slice(7, 15);
  for (const f of fs.readdirSync(REPORTS)) {
    if (!/^layout-\d{8}-\d{6}\.md$/.test(f)) continue;
    if (f !== path.basename(repFile) && f.slice(7, 15) === today) fs.unlinkSync(path.join(REPORTS, f));
  }
} catch {
  /* 清理失败不影响结论 */
}

const summary = {
  report: repFile,
  views: viewTags,
  routes: routes.length,
  cells: results.length,
  /* 【2026-11-04 加】覆盖度：拿到实时行情的格数 / 总格数。
     没有这个数就无法回答「F3/F8 到底跑没跑」—— 2026-11-04 实查发现 F3/F8
     长期「跳过 32 格」（默认打无后端的静态产物）⇒ 门禁形同虚设却报「全部通过」。 */
  dataReadyCells: results.filter((r) => r.dataReady).length,
  skippedCells: results.filter((r) => (r.skips || []).length).length,
  violations: violations.length,
  byId: checks.map((c) => c.id + ':' + violations.filter((v) => v.id === c.id).length),
  enforce: ENFORCE
};

if (JSON_OUT) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log('\n=== 布局门禁（' + results.length + ' 格：' + routes.length + ' 路由 × ' + viewTags.length + ' 视口）===');
  for (const c of checks) {
    const n = violations.filter((v) => v.id === c.id).length;
    const sk = rows.filter((r) => (r.skips || []).includes(c.id)).length;
    const tail = [n ? n + ' 处' : '', sk ? '跳过 ' + sk + ' 格' : ''].filter(Boolean).join(' · ');
    console.log('  ' + (n ? '✗' : sk ? '–' : '✓') + ' ' + c.id + ' ' + c.name.padEnd(26) + tail);
  }
  console.log('  报告：' + repFile);
  if (violations.length) {
    console.log('\n  前 12 条违规：');
    for (const v of violations.slice(0, 12)) console.log('    · ' + v.id + ' ' + v.view + ' · ' + v.route + ' — ' + String(v.why).slice(0, 90));
  }
}

process.exit(ENFORCE && violations.length ? 1 : 0);
