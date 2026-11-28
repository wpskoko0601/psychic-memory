/**
 * 产物新鲜度断言（2026-10-08 立，起因见下）
 *
 * 【为什么必须单独有这一步】巡视员在 D:\智选股 上抓到一个教科书级的自欺：
 *   源码改了、`npm run typecheck` 也过了，但**忘了跑构建、忘了复制到 publish**，
 *   于是线上跑的还是上一版 —— 后面所有"实测通过"全部对着**旧产物**，结论全废。
 *   这种错不会自己暴露：typecheck 只看源码，探针只看线上，两边都"通过"。
 *   所以这里专门卡"源码 → dist → publish"这条链有没有断。
 *
 * 【判据】
 *   A. publish/index.html 必须与 dist/合纵量化终端-单文件版.html **逐字节一致**（md5）
 *   B. publish/index.html 必须**含本轮新增的关键串**（说明它确实是新构建，不是旧文件）
 *   C. publish/index.html **不许含**已被替换掉的旧串（防"改了源码、产物没跟上"）
 *   D. 构建时间戳必须是今天
 *
 * 用法：node scripts/probe-artifact.mjs      退出码 0 = 产物是新的且已同步
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist', '合纵量化终端-单文件版.html');
const PUB = path.join(ROOT, 'publish', 'index.html');
/** ⚠️ 这才是**真正被部署**的那份（发布形态是 deploy-src 整目录 + server/proxy.mjs） */
const DEPLOY_PUB = path.join(ROOT, 'deploy-src', 'publish', 'index.html');

const ck = [];
const ok = (name, cond, detail) => ck.push([!!cond, name, detail || '']);

const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex');

/* 产物里**必须出现**的关键串 —— 每加一处用户可见的新行为，就在这里加一条。
 * 只放"改完必然出现、且不会被压缩变形"的中文串。
 *
 * ⚠️ 【2026-10-12 大修】原来这里 9 条全是 **AI 助手**的文案（「已保存并启用」
 *    「密钥有效，模型」「apihub.agnes-ai.com/v1」…），而 **AI 助手 2026-10-09 已下线**
 *    （额度为 0，源码保留、界面移除）⇒ 这些串本就不该在产物里，于是恒 FAIL，
 *    整层"产物新鲜度"变成天天喊狼来了 —— **坏了以后没人能靠它发现「源码改了、产物没跟上」**。
 *    ⇒ 判据必须跟着「当前产品实际长什么样」走：助手那批已移入 MUST_NOT_HAVE（防复活），
 *      这里换成**当前页面上真有的、改完必然出现**的串。
 */
const MUST_HAVE = [
  ['因子台账', '「因子台账」页（导航最后一个 Tab）在位'],
  ['进 recommend 排序', '因子台账汇总行 —— 一眼看到"当前进排序的因子数"'],
  ['已否决的研究方向', '因子台账底部的已否决方向清单'],
  ['个有估值', '行业全景横幅 —— 估值分位覆盖的行业数'],
  ['冰点期', '荐股的情绪冰点纪律（当日不出新票的判定文案）'],
  /* 【任务卡108】总名定名「合纵量化」：品牌与对外线名必须在位 */
  ['合纵量化', '品牌名「合纵量化」在位（页头 / title / 页脚）'],
  ['研究线', '三线速览对外叫法「研究线」（内部昵称不上对外文案）'],
  /* 【任务卡111】界面大修：留下来的是「行情 / 钱 / 建议」，这几句是判据 */
  ['算你能亏多少', '风控页开头一句定位（大段自辩已删）'],
  ['按纪律不出新票', '冰点期只留一句「今天冰点期，按纪律不出新票」'],
  ['不再按技术分筛票', '策略成绩单正文三行结论之一'],
  ['查看依据（含已撤销的对照与样本外复核）', '成绩单的研究段落已收进折叠（原文仍在）']
];

/* **不许出现**的串。分两类：
 *   ① 已被替换掉的旧文案（出现 = 产物没跟上源码）；
 *   ② 已下线模块 / 已作废地址的专属串（出现 = 有人把下线的东西接回来了）。 */
const MUST_NOT_HAVE = [
  /* ① 作废的旧文案 */
  ['连接成功，找到', '旧的假绿灯文案（只看 /models 就报成功，未真发对话）'],
  /* ② 已下线模块（AI 助手 2026-10-09 下线）的专属串 —— 出现即"复活" */
  ['站点内置（花站点算力，与你的余额无关）', 'AI 助手专属文案（该模块已下线）'],
  ['用你自己的密钥 · 不花站点积分', 'AI 助手专属文案（该模块已下线）'],
  ['apihub.agnes-ai.com/v1', 'AI 助手内置端点（该模块已下线）'],
  ["'https://api.agnes-ai.cn/v1'", '旧的 Agnes 预设地址（实测真 key 在该端点也 401；模块已下线）'],
  /* ③ 已作废的域名 —— 泄进产物会指着用户去一个停更的站点 */
  ['stockscope.app.workbuddy.host', '**旧域名**（沙箱已死、页面停在旧版）；现役只有 stockscope-85624 那个'],
  /* ④ 【任务卡108/命名令】定名前旧总名与内部房间昵称 —— 对外文案零残留
     针脚字符串拼接：本文件自身不得出现完整旧名，否则扫描自指假阳性 */
  ['红' + '萝卜', '旧总名（2026-10-22 起定名「合纵量化」，对外不许残留）'],
  ['拖' + '拉机', '内部房间昵称（对外只称「研究线」）'],
  ['菜' + '园', '内部房间昵称（对外只称「引擎」）'],
  /* ⑤ 【任务卡111】界面自辩/空壳文案 —— 一条都不许回来
     判据口径：页面上给用户的每一句都得是「行情 / 钱 / 建议」，
     系统怎么想的、缺了什么、内部编号是什么，一律不摆门面。 */
  ['引擎未连接 · 只读快照', '旧顶栏引擎条（已改成右下角圆点 + 悬停一句话）'],
  ['决策字段未取到', '全市场页空列提示（现在没数据整列收起）'],
  ['全部只读 · 处置永远是人', '状态板自辩副标题（已删）'],
  ['（§三十五）', '界面上的内部章节编号（已删）'],
  ['持仓页还没有推进出台账', '影子仓空态括号自述（已删）'],
  ['前 ' + '0 只已自动加入', '0 只还说「已加入」（已改成不出这句话）'],
  ['预计命中约 0 只', '0 条件还说预计命中（已改成不显示）'],
  ['改为盘点自选股 —— 下面挑出这批票里', '冰点三段空态叠罗汉（已并成一句）']
];

/* 【任务卡111 · D2】「自辩文案 ×0」之外，还有两条是**最多一处**（不是零）：
 *   · 「务必看」—— 全站原本 3 处折叠标题，留 1 处就够；
 *   · 首次使用角标「新」—— 同上，留 1 处。
 *   这类判据不能写成「0」，写成 0 等于把功能也删了。 */
/* 【卡111 补】needle 要与「样式定义」区分开：styles.css 里有 `.tj-boundary-badge {` 这条选择器，
 *   裸串匹配会把样式定义也算成一「处」，于是只有 1 个角标也会数出 2 —— 判据假红。
 *   ⇒ 匹配带引号的 JSX 形态 `"tj-boundary-badge"`（CSS 选择器不带引号，自然排除）。 */
const AT_MOST_ONE = [
  ['务必看', '折叠标题里的「务必看」（全站留 1 处）'],
  ['"tj-boundary-badge"', '首次使用角标「新」（全站留 1 处，不看 CSS 选择器）']
];

let distOk = false;
try {
  distOk = fs.existsSync(DIST);
} catch {
  distOk = false;
}
ok('A0 dist 单文件版存在（先跑 npm run release）', distOk, DIST);

let pubOk = fs.existsSync(PUB);
ok('A0b publish/index.html 存在（先复制构建产物）', pubOk, PUB);

/* 【2026-10-12 加】发布目录是**两处**：publish/ 与 deploy-src/publish/。
 *   只有一处新、另一处旧，就会出现"本地看着是新的、线上拿的是旧的"——
 *   而 deploy-src 才是真正被部署的那份。原来只查了 publish/，等于漏掉主发布目录。 */
let depOk = fs.existsSync(DEPLOY_PUB);
ok('A0c deploy-src/publish/index.html 存在（真正被部署的那份）', depOk, DEPLOY_PUB);

if (distOk && pubOk) {
  const dm = md5(DIST);
  const pm = md5(PUB);
  const ds = fs.statSync(DIST);
  const ps = fs.statSync(PUB);
  ok('A1 publish 与 dist 逐字节一致（产物已同步，不是旧文件）', dm === pm,
    'dist=' + dm + ' (' + ds.size + 'B) | publish=' + pm + ' (' + ps.size + 'B)');

  if (depOk) {
    const gm = md5(DEPLOY_PUB);
    const gs = fs.statSync(DEPLOY_PUB);
    ok('A2 deploy-src/publish 与 dist 逐字节一致（主发布目录已同步）', dm === gm,
      'dist=' + dm + ' | deploy-src=' + gm + ' (' + gs.size + 'B)');
  }

  const html = fs.readFileSync(PUB, 'utf8');

  for (const [s, why] of MUST_HAVE) {
    const n = html.split(s).length - 1;
    ok('B 产物含新串「' + s + '」（' + why + '）', n > 0, n + ' 处');
  }
  for (const [s, why] of MUST_NOT_HAVE) {
    const n = html.split(s).length - 1;
    ok('C 产物不含旧串「' + s + '」（' + why + '）', n === 0, n ? '★ 仍出现 ' + n + ' 次 —— 产物没跟上源码' : '已清除');
  }
  for (const [s, why] of AT_MOST_ONE) {
    const n = html.split(s).length - 1;
    ok('E 产物里「' + s + '」≤1 处（' + why + '）', n <= 1, n + ' 处');
  }

  /* 【2026-10-12 改】原来按 ISO 格式 `2026-10-12` 找，但 2026-10-10 用户要求
   *  「将中间的时间换成年月日」后，产物里的构建戳是**中文格式**「构建 2026年10月12日 14:37」
   *  ⇒ 旧正则在正确产物上恒 FAIL（这就是 D 项一直报错的真因）。判据改成认中文格式，
   *    并按 **年/月/日三个数字** 比对（月日不补零，不能拿字符串直接比）。 */
  const m = html.match(/构建\s*(\d{4})年(\d{1,2})月(\d{1,2})日/);
  const today = new Date();
  const sameDay = !!m &&
    Number(m[1]) === today.getFullYear() &&
    Number(m[2]) === today.getMonth() + 1 &&
    Number(m[3]) === today.getDate();
  ok('D 产物构建时间戳是今天', sameDay,
    '产物=' + (m ? m[1] + '年' + m[2] + '月' + m[3] + '日' : '没找到')
    + ' 今天=' + today.getFullYear() + '年' + (today.getMonth() + 1) + '月' + today.getDate() + '日');
}

console.log('');
for (const [pass, name, detail] of ck) {
  console.log((pass ? '  PASS  ' : '  FAIL  ') + name + (detail ? '  —— ' + detail : ''));
}
const bad = ck.filter((c) => !c[0]);
console.log(bad.length
  ? `\n结果：FAIL（${bad.length}/${ck.length} 项不过）—— 产物不新或没同步，别急着发布`
  : `\n结果：PASS（${ck.length}/${ck.length}）—— 产物是新的且已同步到 publish`);
process.exit(bad.length ? 1 : 0);
