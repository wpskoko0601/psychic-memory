// 构建产物内联为单文件 HTML：dist/合纵量化终端-单文件版.html
// 双击即可在浏览器打开，无需服务器
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist', import.meta.url));

let html = await readFile(join(dist, 'index.html'), 'utf8');

const assets = await readdir(join(dist, 'assets')).catch(() => []);
// 内联到 <script> 中前必须转义 </script 与 <!--，否则 HTML 解析器会提前截断脚本
const safeForInline = (code) =>
  code.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');

let inlineJs = '';
for (const f of assets) {
  // 注意：必须用「函数式」替换，禁止用字符串替换——JS 产物内含 "$&" 等字符，
  // 字符串替换会把 $& 展开成被匹配的整个 <script> 标签，直接损坏内联脚本
  const content = safeForInline(await readFile(join(dist, 'assets', f), 'utf8'));
  if (f.endsWith('.js')) {
    const re = new RegExp('<script[^>]*src="[^"]*' + f + '"[^>]*></script>');
    if (re.test(html)) {
      html = html.replace(re, '');
      inlineJs = content;
    }
  } else if (f.endsWith('.css')) {
    const re = new RegExp('<link[^>]*href="[^"]*' + f + '"[^>]*>');
    if (re.test(html)) {
      html = html.replace(re, () => '<style>' + content + '</style>');
    }
  }
}

// 内联脚本保持 type="module" 并放在 </body> 前：module 脚本自带 defer（DOM 就绪后执行，
// #root 必然存在），且保留 ESM 语义——若降级成经典脚本，ECharts/zrender 的模块级
// 状态与 esbuild 产物语义不一致，会出现 __ec_inner_* 读取 undefined 的运行错误
// 注意：必须用函数式替换，字符串替换会把 bundle 内的 $$、$& 等按模板展开而损坏代码
if (inlineJs) {
  html = html.replace('</body>', () => '<script type="module">' + inlineJs + '</script>\n  </body>');
}

// 注入构建时间戳（footer 版本标识，便于识别缓存旧版）
// ⚠️ 2026-10-10 用户：「将中间的时间换成年月日」⇒ 改为中文格式。
//   原来：2026-10-10 15:27（ISO 风格，中国用户不习惯）
//   现在：2026年10月10日 15:27（年份用四位，月日不补零，符合中文习惯）
//   ⚠️ 时间部分保留 —— 用户只说了日期，分秒对排查「是不是旧版」有用。
const pad = (n) => String(n).padStart(2, '0');
const d = new Date();
const stamp = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ` +
  `${pad(d.getHours())}:${pad(d.getMinutes())}`;
html = html.split('__BUILD_TS__').join(stamp);

/* 版本号兜底替换 —— 正常情况下 vite.config.ts 的 build-stamp 插件已经换过了，
   这里防的是「拿一份旧 dist 直接 inline」时残留字面量 __APP_VERSION__。
   页脚显示 v0.0.0 会让人误以为版本机制挂了，所以必须补这一道。 */
let APP_VERSION = '0.0.0';
try {
  const v = (await readFile(fileURLToPath(new URL('../VERSION', import.meta.url)), 'utf8')).trim().split(/\s+/)[0];
  if (/^\d+\.\d+\.\d+$/.test(v)) APP_VERSION = v;
} catch { /* 没有 VERSION 文件就保持 0.0.0，不阻断内联 */ }
html = html.split('__APP_VERSION__').join(APP_VERSION);

// __BUILD_AT__ 注入已随 UpdateNotice 一并下线（2026-10-05 用户：「取消最下面页面更新」）。
// 保留这行注释，是为了让以后想恢复「页面自检旧版」的人知道当初注入点在这里、为什么删。

/* 【2026-10-25 用户点名】输出文件名不许再用「红萝卜」这个旧昵称 ——
   单文件对外交付一律叫「合纵量化终端-单文件版.html」。 */
const out = join(dist, '合纵量化终端-单文件版.html');
await writeFile(out, html, 'utf8');
console.log('单文件版已生成:', out);
console.log('体积:', (html.length / 1024).toFixed(0) + ' KB');
