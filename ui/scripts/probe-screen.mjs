/**
 * probe-screen.mjs —— 「人眼层」判据（2026-10-23 立，起因见下）
 *
 * 【为什么必须单独有这一步】
 *   2026-10-23 甲方连着两次抓到同一类问题：
 *     · 页签横向滚动条压在字上（我截图了，但只看了「排版有没有明显坏」，没看细节）
 *     · 访问密码遮罩（密码是空的，遮罩照样挡着，每次打开都得点一下「进入」）
 *   而当日那场「全局巡检」12 项判据全绿、6 个接口全 200 —— 因为**每一步都是机器对机器**：
 *   curl 打接口、查表、看退出码、比 md5。没有一条在问「一个人打开这个页面，看到的
 *   是什么」。curl 拿到 200 完全不代表页面上没有一块遮罩盖在上面。
 *   静态字符串断言（probe-artifact）也抓不到这类：遮罩就在产物里，字面是正确的。
 *   ⇒ 只有**真渲染一次**才能发现。这一层不能靠「下次注意」。
 *
 * 【判据】
 *   A. 首屏零交互可见：不点任何东西，顶栏「合纵量化」必须在可见文本里
 *   B. 顶栏不被遮挡：elementFromPoint 命中的必须是顶栏自身或其后代（打遮罩类问题）
 *   C. 不准有「可见的」密码门 / 全屏覆盖层（display !== none 且 position:fixed 且铺满）
 *   D. 无横向溢出：1440 与 375 两档 scrollWidth <= clientWidth + 1（打「滚动条压字」类问题）
 *   E. 结论条在位（.tv-card）；如果连的是活板子（--url），还必须挂上观测时刻（.tv-obs）
 *
 * 用法：
 *   node scripts/probe-screen.mjs                     # 自起临时静态服务指向 dist 产物
 *   node scripts/probe-screen.mjs --url=http://127.0.0.1:8090/
 * 退出码 0 = 全过；1 = 有违规（逐条打印原因）；2 = 本机无浏览器（如实说，不算通过）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist', '合纵量化终端-单文件版.html');
const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

const argUrl = process.argv.find((a) => a.startsWith('--url='));
const LIVE = argUrl ? argUrl.slice(6) : null;

const ck = [];
const ok = (name, cond, detail) => ck.push([!!cond, name, detail || '']);

let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch {
  console.log('[probe-screen] 缺 puppeteer-core（ui/node_modules 未装）⇒ 人眼层未验，不算通过');
  process.exit(2);
}
const exe = EDGES.find((p) => fs.existsSync(p));
if (!exe) {
  console.log('[probe-screen] 本机找不到 Edge/Chrome ⇒ 人眼层未验，不算通过');
  process.exit(2);
}

/** 静态服务：默认把 dist 单文件挂在 / 上（页面自带数据，首屏不依赖 8090） */
let server = null;
let base = LIVE;
if (!base) {
  if (!fs.existsSync(DIST)) {
    console.log('[probe-screen] 产物不存在：' + DIST + ' ⇒ 先跑构建');
    process.exit(1);
  }
  const html = fs.readFileSync(DIST);
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  /* ⚠️ 2026-10-26 修：`listen(0)` 让系统随便给端口，而 Chrome 有一张**禁用端口表**
     （5060/5061 = SIP、6665~6669 = IRC …）。撞上就报 `net::ERR_UNSAFE_PORT`，
     整条「真渲染结构」闸门红一次 —— 2026-10-26 07:58 实抓：拿到 5061。
     这不是产品坏了，是探针自己挑了 Chrome 不肯连的端口。⇒ 撞表就换一个重开。 */
  const CHROME_BLOCKED = new Set([
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
    101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
    179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
    587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061,
    6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080
  ]);
  for (let attempt = 0; attempt < 8 && CHROME_BLOCKED.has(server.address().port); attempt++) {
    await new Promise((r) => server.close(r));
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  }
  if (CHROME_BLOCKED.has(server.address().port)) {
    console.log('[probe-screen] 连续 8 次都抽到 Chrome 禁用端口（当前 ' + server.address().port + '）⇒ 请手动指定端口');
    process.exit(2);
  }
  base = 'http://127.0.0.1:' + server.address().port + '/';
}

const browser = await puppeteer.launch({
  executablePath: exe,
  headless: 'new',
  args: ['--no-sandbox', '--disable-gpu'],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(base + (base.includes('?') ? '&' : '?') + 'v=' + Date.now(), {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  /* 等到「有内容」为止：顶栏或结论条任一出现就算首屏渲染完成（最多 45s，行情慢） */
  try {
    await page.waitForFunction(
      () => {
        const t = document.body?.innerText || '';
        return t.includes('合纵量化') || document.querySelector('.tv-card');
      },
      { timeout: 45000 }
    );
  } catch {
    /* 超时也要往下判，让判据 A 去报「首屏空白」 */
  }
  /* 零交互：以下全程不点、不滚、不输入 */

  const text = await page.evaluate(() => document.body?.innerText || '');
  ok('A. 首屏零交互可见（不点任何东西就能看到顶栏）', text.includes('合纵量化'),
    text.includes('合纵量化') ? '命中「合纵量化」' : '首屏文本前 60 字：' + text.trim().slice(0, 60));

  /* B. 顶栏有没有被别的东西盖住 —— 这是「遮罩」类问题的通用探法 */
  const blocked = await page.evaluate(() => {
    const tb = document.querySelector('.app-topbar') || document.querySelector('header');
    if (!tb) return { why: '找不到顶栏元素（.app-topbar / header）' };
    const r = tb.getBoundingClientRect();
    if (!r.width || !r.height) return { why: '顶栏尺寸为 0（可能整块没渲染）' };
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + Math.min(r.height / 2, 20));
    const el = document.elementFromPoint(x, y);
    if (!el) return { why: '该点取不到元素' };
    if (tb.contains(el)) return null;
    const st = getComputedStyle(el);
    return {
      tag: el.tagName,
      id: el.id,
      cls: String(el.className || '').slice(0, 46),
      pos: st.position,
      z: st.zIndex,
      txt: (el.innerText || '').trim().slice(0, 28),
    };
  });
  ok('B. 顶栏没有被遮挡', !blocked,
    !blocked ? '顶栏中心命中自身' :
      `被 <${blocked.tag}${blocked.id ? '#' + blocked.id : ''}> 盖住` +
      (blocked.cls ? ` .${blocked.cls}` : '') +
      ` (position:${blocked.pos} z:${blocked.z}) 文本「${blocked.txt}」` +
      (blocked.why ? ' — ' + blocked.why : ''));

  /* C. 密码门/全屏覆盖层不许「可见」 */
  const gate = await page.evaluate(() => {
    const g = document.getElementById('gate');
    const vis = [];
    if (g) {
      const st = getComputedStyle(g);
      if (st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0.05) {
        vis.push({ id: 'gate', display: st.display, op: st.opacity, txt: (g.innerText || '').trim().slice(0, 20) });
      }
    }
    /* 通用：任何 fixed + 铺满视口 + 可交互的层 */
    const vw = innerWidth, vh = innerHeight;
    for (const el of document.querySelectorAll('body *')) {
      const st = getComputedStyle(el);
      if (st.position !== 'fixed') continue;
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) continue;
      if (st.pointerEvents === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width >= vw * 0.95 && r.height >= vh * 0.95) {
        const sig = el.id || String(el.className || '').slice(0, 30) || el.tagName;
        if (!vis.some((v) => v.id === sig)) vis.push({ id: sig, display: st.display, op: st.opacity, txt: (el.innerText || '').trim().slice(0, 20) });
      }
    }
    return vis;
  });
  ok('C. 首屏无可见遮罩/密码门', gate.length === 0,
    gate.length === 0 ? '没有任何铺满视口且可交互的层'
      : gate.map((g) => `「${g.id}」display:${g.display} opacity:${g.op} 文本「${g.txt}」`).join('；'));

  /* D. 两档宽度不许横向溢出（打「滚动条压字」）
   * 只量 documentElement 是不够的：页面 body 上有 overflow-x:hidden，里层容器溢出
   * 会被裁掉、document 宽度依然"合格"，但**容器自己的滚动条照样压字**。
   * 所以按元素扫：凡是 overflow-x 为 auto/scroll 且 scrollWidth 超 clientWidth 的，
   * 就是一条真实可见的横向滚动条 —— 2026-10-23 页签那条正是这个形态。 */
  for (const w of [1440, 375]) {
    await page.setViewport({ width: w, height: w === 375 ? 812 : 900 });
    await new Promise((r) => setTimeout(r, 700));
    const d = await page.evaluate(() => {
      const de = document.documentElement;
      const spills = [];
      for (const el of document.querySelectorAll('body *')) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        if (!/auto|scroll/.test(st.overflowX)) continue;
        if (el.scrollWidth <= el.clientWidth + 1) continue;
        /* 明确声明藏掉滚动条的（scrollbar-width:none，例如总览那根可横滑的行情带）
         * 不产生可见滚动条，也就不存在「压字」—— 放行。判的是「有没有那根条」，
         * 不是「有没有溢出」：溢出本身在这里是设计（手指横滑看全）。
         * 局限：只认标准属性，纯 ::-webkit-scrollbar 隐藏的容器会误报 —— 宁可误报，
         * 因为漏报的代价就是这轮那根压字的条。 */
        if (st.scrollbarWidth === 'none') continue;
        spills.push(
          (el.id ? '#' + el.id : '') +
            (el.className ? '.' + String(el.className).split(/\s+/)[0] : '') +
            ` (${el.scrollWidth}>${el.clientWidth})`
        );
      }
      return { sw: de.scrollWidth, cw: de.clientWidth, spills: spills.slice(0, 4) };
    });
    const docBad = d.sw > d.cw + 1;
    ok(`D. ${w}px 无横向溢出`, !docBad && d.spills.length === 0,
      !docBad && d.spills.length === 0
        ? `scrollWidth ${d.sw} / clientWidth ${d.cw}，无溢出容器`
        : (docBad ? `文档 ${d.sw}>${d.cw}；` : '') +
          (d.spills.length ? '横向滚动容器：' + d.spills.join('、') : ''));
  }

  /* E. 结论条 + 观测时刻 */
  await page.setViewport({ width: 1440, height: 900 });
  const st = await page.evaluate(() => ({
    card: !!document.querySelector('.tv-card'),
    skel: !!document.querySelector('.ov-skel'),
    txt: (document.body?.innerText || '').trim().slice(0, 80),
  }));
  /* 静态产物没有行情源：总览页会一直停在骨架屏，结论条自然不会挂 —— 这种「没数据」
   * 不能算违规，否则就成了「工具环境受限 = 数据异常」（红线）。连活板子时不许跳。 */
  if (st.card) {
    ok('E1. 结论条在位（.tv-card）', true, 'yes');
  } else if (st.skel || !LIVE) {
    ok('E1. 结论条在位（.tv-card）', !LIVE,
      LIVE ? '总览页仍停在骨架屏（.ov-skel），行情没进来 —— 活板子不该出现这种状态'
           : '跳过（静态产物无行情，总览页停在骨架屏，需 --url 连活板子才判）');
  } else {
    ok('E1. 结论条在位（.tv-card）', false,
      '页面上找不到 .tv-card，首屏文本：' + st.txt.replace(/\n/g, ' / '));
  }

  if (LIVE) {
    /* 活板子才要求观测时刻：它证明「这一屏是哪一刻的」 */
    const obs = await page.evaluate(() => {
      const el = document.querySelector('.tv-obs');
      return el ? (el.innerText || '').trim() : null;
    });
    const pending = /样本不足|加载中/.test(text);
    if (obs && /(今日|今收|\d+\s*月\s*\d+\s*日)/.test(obs)) {
      ok('E2. 结论条带观测时刻', true, '「' + obs + '」');
    } else if (pending && !obs) {
      ok('E2. 结论条带观测时刻', true, '行情未就绪（样本不足）—— 该状态下本就不该有档位，跳过');
    } else {
      ok('E2. 结论条带观测时刻', false, obs ? '文案不合口径：「' + obs + '」' : '缺 .tv-obs —— 看不出这屏是哪一刻的');
    }
  } else {
    ok('E2. 结论条带观测时刻', true, '跳过（静态产物无行情，需 --url 连活板子才判）');
  }
} finally {
  await browser.close();
  if (server) server.close();
}

const bad = ck.filter(([c]) => !c);
console.log('\n[probe-screen] 人眼层判据 ' + (ck.length - bad.length) + '/' + ck.length);
for (const [c, name, detail] of ck) {
  console.log('  ' + (c ? '✓' : '✗') + ' ' + name + (detail ? ' —— ' + detail : ''));
}
console.log(bad.length ? '\n[probe-screen] ✗ 有 ' + bad.length + ' 项违规，这屏不能算「看着没问题」' : '\n[probe-screen] ✓ 人眼层通过');
process.exit(bad.length ? 1 : 0);
