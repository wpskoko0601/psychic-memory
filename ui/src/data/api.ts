// 实时行情数据源（2026-09 实测可用，浏览器 CORS 开放）：
// - 全市场列表 / 行业板块：新浪财经行情接口（vip.stock.finance.sina.com.cn）
// - 指数 / 批量报价 / K线 / 分时：腾讯证券公开行情接口（qt.gtimg.cn / ifzq.gtimg.cn，file:// 下可用）
// 说明：数据与券商看盘软件同源的公开行情，可能有延迟，仅供学习研究。
import type { IndexQuote, IndustryStat, KlineBar, KlinePeriod, LhbRow, Market, MinutePoint, StockRow } from '../types';
import { ALL_STOCKS, nameOf } from './stockList';
import { INDUSTRY_OF } from './industryMap';
/* 数据入口的第一道闸（2026-10-10）。用户逐条指定：科创板/北交所/新三板、ST/*ST/退市、
 * 创业板、微盘股、次新股、题材概念、强周期资源类、高杠杆/金融衍生品、行业未覆盖。
 * 「不能出现」⇒ 必须在数据入口挡，否则它们在全市场列表/自选股/涨跌幅榜里仍可见。
 * 其中微盘股（市值）与次新股（K线）要报价/K线才有 ⇒ 在 store.tsx 的第二段挡。 */
import { isRiskWarnName, isResourceIndustry } from '../utils/flags';
import { ymdOfCompact } from '../utils/format';

const TIMEOUT = 12000;

function num(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = v.trim().replace(/,/g, '');
    if (t !== '' && t !== '-' && Number.isFinite(Number(t))) return Number(t);
  }
  return NaN;
}

async function fetchTextDirect(url: string, timeoutMs: number, encoding?: 'gbk'): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    if (encoding === 'gbk') return new TextDecoder('gbk').decode(buf);
    return new TextDecoder('utf-8').decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 【2026-10-08 加】行情后端中转兜底：直连失败自动改走同域 /api/q（server/proxy.mjs）。
 *
 * 【为什么】浏览器直连行情源快，但受访客网络摆布：被运营商/WebView 拦、CORS 不放行、
 * 数据源对某些出口抽风 —— 任何一种都会让整站掉进演示数据（用户 2026-10-08 实测复现）。
 * 发布环境下 /api/q 与站点同域（无跨域），由服务端带 UA 去拉源站，稳定得多。
 *
 * 【策略】直连优先（快、少一层跳转），直连抛错才走中转；本地 file:// 打开时没有
 * 同域后端（location 是 file 协议），保持原直连行为不变。
 */
function proxyOf(url: string): string {
  return '/api/q?u=' + encodeURIComponent(url);
}

function hasSameOriginProxy(): boolean {
  return typeof location !== 'undefined' && (location.protocol === 'https:' || location.protocol === 'http:');
}

/* 【2026-10-08 三次修 — 用户决定：不直连，行情全部走后端中转】
 *
 * 用户原话："不直连，直接走后端中转不行"。
 * 数据依据（scripts/probe-live-timing.mjs 实测，弱网 + 直连被拦）：
 *   · 直连优先那版：到「实时行情」要 33 秒（每个请求先白等直连超时），期间只看到演示数据；
 *   · 中转本身完全正常：174 次请求全部成功。
 * 结论：直连这条路带来的只有"不确定性 + 白等"，没有速度优势可换 —— 索性不要了。
 *   有同域中转时（线上）→ 一律走 /api/q；只有中转失败才回退直连（双保险，不是首选）。
 *   没有中转时（本地 file:// 打开单文件）→ 仍然直连，行为不变。
 */
const RELAY_TIMEOUT = 8000;

/** 线路状态快照：给「演示数据」徽章上的诊断面板用 —— 用户必须能看到到底哪条线挂了。
 *  手机没有 hover，「错误只挂在 title 上」等于用户永远看不到原因。 */
export type LineState = 'ok' | 'bad' | 'unknown';
let directState: LineState = 'unknown';
let relayState: LineState = 'unknown';
let lastLineError = '';

export function quoteDiag(): { direct: LineState; relay: LineState; lastError: string; relayPossible: boolean } {
  return { direct: directState, relay: relayState, lastError: lastLineError, relayPossible: hasSameOriginProxy() };
}

/* 【2026-10-26 巡检 #37】降级陷阱：**线路悄悄换了，界面毫无变化**。
 *
 * 病情：`fetchText` 的策略是「线上走 /api/q，中转失败才回退直连」。回退本身是对的（双保险），
 *   但回退之后 `relayState='bad'` 只写进一个要**点开面板**才看得到的诊断里 ——
 *   顶部徽章照样显示「实时行情」，因为数据确实拿到了（只是换了条腿）。
 *   于是「中转挂了一整天」这件事，在页面上和「一切正常」长得一模一样。
 *
 * 治法：把当前**实际在用哪条腿**显式暴露出来，顶栏常驻一个小标：
 *   relay    = 本站后端中转（正常）
 *   fallback = 中转失败，已回退浏览器直连（**降级**，数据可能是旧的/少字段）
 *   direct   = 本地 file:// 打开，本来就没有中转（不是故障）
 *   unknown  = 还没取过
 * 只报「现在走哪条」，不做判断 —— 判断留给用户，界面只负责不撒谎。
 */
export type QuoteRoute = 'relay' | 'fallback' | 'direct' | 'unknown';
let quoteRoute: QuoteRoute = 'unknown';

export function quoteMode(): { route: QuoteRoute; reason: string } {
  if (!hasSameOriginProxy()) return { route: 'direct', reason: '本地 file:// 打开，没有同源后端' };
  return { route: quoteRoute, reason: lastLineError };
}

function briefErr(e: unknown): string {
  const m = String((e as Error)?.message || e || '');
  if (/abort|timeout/i.test(m)) return '超时（被挂起，迟迟没响应）';
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return '连不上（网络不通或被跨域拦）';
  if (/HTTP 5\d\d/.test(m)) return '源站异常（' + m.slice(0, 40) + '）';
  return m.slice(0, 80) || '未知错误';
}

/** 取行情文本。**线上（有同域中转）一律走中转**，只有中转失败才回退直连。
 *  用户 2026-10-08 决定："不直连，直接走后端中转" —— 直连唯一的贡献是白等超时。
 *  【编码】中转回来的已经是 UTF-8（服务端解好了 GBK），所以中转路径**不能再按 gbk 解**，
 *   否则中文名会烂成乱码；只有直连路径才需要按源站编码解。 */
async function fetchText(url: string, timeoutMs = TIMEOUT, encoding?: 'gbk'): Promise<string> {
  if (hasSameOriginProxy()) {
    try {
      const r = await fetchTextDirect(proxyOf(url), Math.min(timeoutMs, RELAY_TIMEOUT));
      relayState = 'ok';
      quoteRoute = 'relay';
      return r;
    } catch (e) {
      relayState = 'bad';
      lastLineError = '中转失败：' + briefErr(e);
      /* 中转挂了才回退直连（双保险，不是首选） */
    }
    try {
      const r = await fetchTextDirect(url, timeoutMs, encoding);
      directState = 'ok';
      quoteRoute = 'fallback';      /* #37：这条是降级，界面必须说出来 */
      return r;
    } catch (e2) {
      directState = 'bad';
      lastLineError = lastLineError + '；直连也失败：' + briefErr(e2);
      throw e2;
    }
  }
  /* 本地 file:// 打开单文件：没有同域中转，保持直连（行为与以前一致） */
  const r = await fetchTextDirect(url, timeoutMs, encoding);
  directState = 'ok';
  quoteRoute = 'direct';
  return r;
}

export const INDEX_LIST: { code: string; name: string; tx: string }[] = [
  { code: '000001', name: '上证指数', tx: 'sh000001' },
  { code: '399001', name: '深证成指', tx: 'sz399001' },
  { code: '399006', name: '创业板指', tx: 'sz399006' }
];

const INDEX_TX: Record<string, string> = {};
for (const i of INDEX_LIST) INDEX_TX[i.code] = i.tx;

export function marketOf(code: string): Market {
  if (/^(60|68|51|58|90|110|113|118)/.test(code)) return 'SH';
  if (/^(00|30|20|15|16|12)/.test(code)) return 'SZ';
  if (/^(8|92|43|4)/.test(code)) return 'BJ';
  return 'SH';
}

export function toTxCode(code: string): string {
  // 注意：不查 INDEX_TX —— 000001 等代码与个股（平安银行 000001）冲突，指数行情由 fetchIndexKline 显式传 tx
  const m = marketOf(code);
  return (m === 'SH' ? 'sh' : m === 'SZ' ? 'sz' : 'bj') + code;
}

/* ---------------- 全市场列表：内置代码表 + 腾讯批量报价（2026-09-11 新浪接口被IP临时封禁后改造） ---------------- */

const SINA_BASE = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/';
// 资金流专用域名：vip 子域 2026-09-21 起被 IP 限流（HTTP 456），money 子域同接口可用（实测 10/10）
const SINA_MONEY_BASE = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/';

function sinaListUrl(page: number, num = 200, sort = 'symbol', asc = 1, node = 'hs_a'): string {
  return (
    SINA_BASE +
    'Market_Center.getHQNodeData?page=' +
    page +
    '&num=' +
    num +
    '&sort=' +
    sort +
    '&asc=' +
    asc +
    '&node=' +
    node +
    '&symbol=&_s_r_a=init'
  );
}

/* 【P2-3】新浪快照行：JSONP 返回的字典，字段名小写 */
type SinaRow = Record<string, unknown>;
function parseSinaRow(d: SinaRow): StockRow {
  const code = String(d.code ?? '');
  const price = num(d.trade);
  const prevClose = num(d.settlement);
  const high = num(d.high);
  const low = num(d.low);
  return {
    code,
    /* 【2026-11-05】名称回退：新浪快照**偶发**不给 name 字段 ⇒ 页面把该票显示成纯代码
     *   （实抓 2026-11-05 荐股名单：300769 / 300919 是纯代码，另一只空名称）。
     *   ⇒ 空名时用展示池名称表（stockList.ts，`display` 池；非全 A、非权威名称表，
     *     引擎认的是 src/quant/data/stock_names.json）回退；表里也没有就保持空
     *     （调用方兜底成代码）—— **不编名字**。
     *   ⚠️ 腾讯那条路径本来就有回退（`q?.name || name`），缺的只有新浪这条。
     *   ⚠️ 纯展示层修复，不改任何研究数据。 */
    name: String(d.name ?? '') || nameOf(code),
    price,
    pct: num(d.changepercent),
    chg: num(d.pricechange),
    volume: num(d.volume) / 100, // 新浪 volume 单位：股 → 手
    amount: num(d.amount),
    amplitude: prevClose > 0 && high > 0 && low > 0 ? ((high - low) / prevClose) * 100 : NaN,
    turnover: num(d.turnoverratio),
    volumeRatio: NaN, // 新浪快照无此字段，详情页由K线计算
    pe: num(d.per),
    pb: num(d.pb),
    high,
    low,
    open: num(d.open),
    prevClose,
    totalMv: num(d.mktcap) * 1e4, // 新浪 mktcap 单位：万元 → 元
    floatMv: num(d.nmc) * 1e4,
    chg60d: NaN, // 由K线计算
    chgYtd: NaN,
    mainInflow: NaN,
    industry: '', // 由内置静态行业映射补充（证监会行业大类）
    market: marketOf(code)
  };
}

/** 科创板(688/689)与北交所/新三板(4/8/92)已整体从产品中移除：自选股里若存有，静默清出、不留任何提示
 *
 * ⚠️ **为什么按 `4/8/92` 三个前缀排，而不是逐个板块列**
 *
 *  A 股非主板的「高波动 + 高门槛 + 流动性弱」票全部落在这三个前缀里：
 *   · `688/689` = **科创板**（涨跌幅 20%，个人投资者门槛 50万）
 *   · `4xx`     = **北交所**（涨跌幅 30%，门槛 100 万；新三板基础层同号段）
 *   · `8xx`     = **北交所**（同上；新三板创新层同号段）
 *   · `92xxxx`  = **北交所新号段**（2023 起启用，920 开头）
 *
 *  ⇒ **用「前缀白名单排除」比「枚举要排除的板块」更稳**：
 *     将来若再出新号段（如 689 已出现过），只要落在 4/8/92 之外就会**自动被纳入**，
 *     而要排除的板块永远在排除名单里。
 *     ⚠️ 前提是**默认纳入**（主板+创业板），所以新号段若落在 4/8/92 之外会被误纳
 *     ⇒ 因此 `stockList.ts` 生成时仍需人工核对板块字段（代码表有「板块」列可查）。
 */
export function isRemovedBoardCode(code: string): boolean {
  const n = String(code).replace(/\D/g, '');
  if (n.length !== 6) return false;
  return /^(688|689)/.test(n) || /^(4|8|92)/.test(n);
}

/** 从内置代码表 + 腾讯批量报价构建全市场实时列表（不依赖新浪列表接口） */
export async function fetchMarketList(
  onProgress?: (done: number, total: number) => void
): Promise<StockRow[]> {
  /* ═══════════════════════════════════════════════════════════════════════
   * 【数据入口的第一道闸：风险警示股在这里就挡掉】—— 2026-10-10
   *
   * ⚠️ **为什么要提到数据入口，而不是等到荐股那一步再 filter？**
   *
   *   代码表 4936 只里**ST/*ST/退市股有 455 只（9.2%）**
   *   ⇒ 每 11 只里就有 1 只。
   *
   *   旧行为：ST 股**完整出现在 `market.stocks` 里** ——
   *   用户能在「全市场」看到、能加进自选股、能出现在涨跌幅榜，
   *   只是到了荐股那一步才被 `isRiskWarnName` 剔除。
   *
   *   ⇒ **风险警示股在整个界面上是可见的**，只在最后一层被挡。
   *   一旦有哪条路径忘了调 filter（`context.tsx` 的自选股路径就没调），
   *   它就会漏到用户面前。
   *
   * ✅ 正确做法：**在数据入口就剔掉**，让 `market.stocks` 里一只都没有。
   *   ⇒ 自选股、涨跌幅榜、全市场列表、荐股池 —— **全都自动干净**，
   *   因为它们的数据源都经过这一道闸。
   *
   * ⚠️ 板块过滤（688/689 科创板、4/8/92 北交所与新三板）**已经在代码表层做完**
   *   （`stockList.ts` 实测 4936 只里 0 只），这里再兜一层 `isRemovedBoardCode`
   *   是为了「代码表重新生成时不手滑」—— 两道独立机制，别只留一道。
   *
   * ═══════════════════════════════════════════════════════════════════════
   * 【第一道门完整清单】—— 2026-10-10
   *
   *   用户逐条指定：
   *   「科创板/北交所/新三板　高波动+高门槛+流动性弱，根本不能在工具里出现」
   *   「风险警示板块（ST/*ST）」「强周期资源类」「高杠杆/金融衍生品相关」
   *   「创业板……要���也挡掉」⇒ 挡
   *
   * ⚠️⚠️ **2026-10-13 变更：金融/地产已放行**（甲方原话：「把金融地产放进来吧」）
   *   ⇒ 上表「高杠杆/金融衍生品相关」**已从门里撤下**，其余四类不变。
   *   ⇒ 函数据仍在 `flags.isLeverageIndustry`，只是不再接线（同 `isGrowthBoard` 现在的状态）。
   *   ⇒ 撤下的**代价**（盈利是利差/beta、估值口径不同源、池子变大导致基准口径变更）
   *     逐条写在下面 filter 处的注释里，别当它没代价。
   *
   * ⚠️⚠️ **三处「留白」是用户明确决定，不是漏做**（2026-10-10）：
   *
   *   ① **行业查不到的 → 留着**（原话：「行业查不到的就留着」）
   *      ⚠️ 代价：它们**跳过了所有行业类排除**（资源/金融杠杆判据要行业字段）
   *      ⇒ 这是「靠信息缺失而通过」，不是「通过了筛选」。实测约 350 只。
   *   ② **题材概念 → 不挡**（原话：「不知道啥是概念股」）
   *      实测 A 股名称里没有「概念」二字，本就没挡到任何票。
   *   ③ **微盘股 → 先去学了再说**（原话：「微盘股　先去学了再说」）
   *      ⇒ **不挡微盘股**，`store.tsx` 的第二段闸门已撤掉。
   *      ⚠️ 代价：市值 < 50 亿的票会进池。**这批票的实际表现尚未验证**，
   *      不能当成「已经筛过了」。
   *
   * ⚠️⚠️ **为什么必须在数据入口**：放荐股那一步 ⇒ 这些票**在整个界面上可见**
   *   （全市场列表、自选股、涨跌幅榜都能看到、能加自选股），只是最后一层被剔除
   *   ⇒ 「不能出现」就落空了。
   * ═══════════════════════════════════════════════════════════════════════ */
  const tradableCodes = ALL_STOCKS.filter((s) => {
    const ind = INDUSTRY_OF[s[0]] || '';
    return !(
      isRiskWarnName(s[1]) ||      // ST 与 星号ST 与退市股（⚠️ 别写成「S T 斜杠星 S T」那种串：行注释里出现块注释开头符号，会把断言剥注释时后面的代码整段吃掉）
      isRemovedBoardCode(s[0]) ||      // 科创板 / 北交所 / 新三板
      isResourceIndustry(ind)          // 强周期资源类
      /* ⚠️⚠️ **金融/地产已放行** —— 2026-10-13 甲方亲口：「把金融地产放进来吧」
       *
       *   原话背景：他先在自选盘点上看到 601318/600036/000001/600030 四只被挡，
       *   我报告「不是代码匹配问题、是这道门挡的」，他随即决定**放行这一条**。
       *
       *   ⇒ 摘的是**接线**，不是判据：`flags.isLeverageIndustry` 仍在原地保留
       *     （判据库不动，与 `isGrowthBoard` / `isUnknownIndustry` 现在同样的状态：
       *      有函数、没接线）。将来要收回，加回这一行即可。
       *
       *   ⚠️ **必须说清的代价**（不许淡化）：
       *     ① 银行/保险/券商的盈利是**利差与市场 beta**，不是选股筛得出的经营能力
       *     ② 估值口径不同源：银行 PB 天然低（0.5~1）、PE 常低到 <5 或高到失真
       *        ⇒ 本项目的 PE 5~20 / PB<2 门槛对它们**意义不同**（`factorLibrary` 里记着这条）
       *     ③ 池子会变大（本类原挡掉约 250~290 只）⇒ **池子构成变了**，
       *        前向台账/回测的**基准口径自今日起与之前不可直接比**（见 `OPEN-ITEMS.md` 登记）
       *
       *   ⚠️ 刻意不加的其余四条（加之前必须先问用户，不许自己补）：
       *   isGrowthBoard      —— 用户：「创业板股票加上去」（2026-10-10）⇒ 已加回
       *   isUnknownIndustry  —— 用户：「行业查不到的就留着」
       *   isSpeculativeName  —— 用户：「不知道啥是概念股」
       *   isMicroCap         —— 用户：「微盘股 先去学了再说」
       * 次新股 isNewListing —— 判据已备，但要逐只抓 K 线，尚未接入 */
    );
  });
  const rows: StockRow[] = [];
  const usable = tradableCodes;
  const quoteMap = await fetchQuotesParallel(
    usable.map((s) => s[0]),
    /* 并发 6：浏览器对同源的并发上限就是 6。行情现在全走同域中转（见 fetchText 说明），
     * 中转去源站只要一两百毫秒，所以 6 并发既打满又不至于把源站打炸。 */
    6
  );
  for (const [code, name, market] of usable) {
    const q = quoteMap.get(code);
    rows.push({
      code,
      name: q?.name || name,
      market: market as Market,
      // 行业取内置静态映射（证监会行业大类，覆盖 92.8%）；未覆盖的留空 → 上层按「行业未知」处理。
      // 注意：绝不能退回 board —— 板块名(沪主板/深主板/创业板)曾被当行业用，是行业榜只剩 3 行的根因。
      industry: INDUSTRY_OF[code] || '',
      price: q?.price ?? NaN,
      pct: q?.pct ?? NaN,
      chg: q?.chg ?? NaN,
      volume: q?.volume ?? NaN,
      amount: q?.amount ?? NaN,
      amplitude: q?.amplitude ?? NaN,
      turnover: q?.turnover ?? NaN,
      volumeRatio: q?.volumeRatio ?? NaN,
      pe: q?.pe ?? NaN,
      pb: q?.pb ?? NaN,
      high: q?.high ?? NaN,
      low: q?.low ?? NaN,
      open: q?.open ?? NaN,
      prevClose: q?.prevClose ?? NaN,
      totalMv: q?.totalMv ?? NaN,
      floatMv: q?.floatMv ?? NaN,
      bid1Vol: q?.bid1Vol ?? NaN,
      ask1Vol: q?.ask1Vol ?? NaN,
      chg60d: NaN,
      chgYtd: NaN,
      mainInflow: NaN
    });
  }
  onProgress?.(rows.length, -1);
  /* 【2026-10-08 修】"一个报价都没拿到"必须算失败，不许把 4900 行全 NaN 的骨架当成功返回。
   *   旧行为：行情源被拦/不可达时 quoteMap 为空 → 每行字段全是 NaN，但 rows.length 仍是 4900，
   *   所以旧的 `rows.length === 0` 判不出来 → 上层拿到 status='live'（以为行情正常），于是：
   *   ① 荐股页 `hasDeal`（有没有成交额）为 false → 判成"盘前/集合竞价时段"——**开着盘却写盘前，是假话**；
   *   ② 空态永远停在「正在加载全市场行情并自动智能荐股…」——**无限转圈**；
   *   ③ 全市场列表满屏空行。用户看到的就是"啥也不显示"（实测触发：平台预览窗口 CSP 拦掉 qt.gtimg.cn，1458 条违规）。
   *   抛错后由 store 走既有兜底（切演示数据 + `error` 提示），页面不再假装"盘前"。 */
  ensureQuotesUsable(rows);
  return rows;
}

/* ---------------- 报价可用性判据（唯一真源，2026-10-08 立） ----------------
 * 单独抽成导出函数，是为了让断言能**直接测判据本身**（audit C25 传数组进去看它抛不抛），
 * 而不是去扫源码里有没有那行字 —— 后者是假守卫（改掉判据、留下字面量照样能过）。 */

/** 拿到有效报价（价格有限）的行数 */
export function countQuoted(rows: Pick<StockRow, 'price'>[]): number {
  return rows.reduce((n, r) => n + (Number.isFinite(r.price) ? 1 : 0), 0);
}

/** 一个报价都没拿到（或列表为空）时必须抛错。真实行情必有价；全 NaN = 一个都没取到。 */
export function ensureQuotesUsable(rows: Pick<StockRow, 'price'>[]): void {
  if (rows.length === 0) throw new Error('行情列表为空');
  if (countQuoted(rows) === 0) throw new Error('未取到任何报价（行情源不可达或被网络限制）');
}

/* ---------------- 指数行情（腾讯 qt.gtimg.cn，GBK） ---------------- */

/** 腾讯 qt.gtimg.cn 逐字段解析（~ 分隔）
 *  【卡103 P1】改成 export：引擎侧 node 抓竞价也要用**同一份**解析（I2 判据一份），
 *  否则引擎自带一份字段索引，哪天源站挪一位就一边对一边错。 */
export function parseTencentQuote(line: string): string[] | null {
  const m = /="(.+)"/.exec(line);
  if (!m) return null;
  return m[1].split('~');
}

export async function fetchIndices(): Promise<IndexQuote[]> {
  const q = INDEX_LIST.map((i) => i.tx).join(',');
  const txt = await fetchText('https://qt.gtimg.cn/q=' + q, TIMEOUT, 'gbk');
  const out: IndexQuote[] = [];
  for (const line of txt.split('\n')) {
    const f = parseTencentQuote(line);
    if (!f || f.length < 40) continue;
    // 兼容两种格式：带前缀 "sh000001"（去前缀）与纯代码 "000001"（原样保留）
    const rawCode = String(f[2] ?? '');
    const code = /^[a-zA-Z]{2}/.test(rawCode) ? rawCode.slice(2) : rawCode;
    const name = f[1];
    if (!code || !name) continue;
    const high = num(f[33]);
    const low = num(f[34]);
    const prevClose = num(f[4]);
    // 振幅：接口 f[43] 优先，缺省时按（最高-最低）/昨收 现算
    let amplitude = num(f[43]);
    if (!Number.isFinite(amplitude) && prevClose > 0 && high > 0 && low > 0) {
      amplitude = ((high - low) / prevClose) * 100;
    }
    out.push({
      code,
      name,
      price: num(f[3]),
      prevClose,
      open: num(f[5]),
      high,
      low,
      volume: num(f[6]),
      chg: num(f[31]),
      pct: num(f[32]),
      amount: num(f[37]) * 1e4, // 成交额：万元 → 元
      amplitude,
      // f[30] = 报价时间戳（`20261019161500` 14 位）。盘前/休市它就是上一交易日的收盘时间，
      // 卡片据此标注"这几个数字属于哪一天"，不标就会把昨天的收盘说成今天的行情。
      date: ymdOfCompact(f[30])
    });
  }
  if (out.length === 0) throw new Error('指数接口返回异常');
  return out;
}

/** 解析一段腾讯报价文本，写进 map（唯一解析口径：单批路径与批量中转路径共用它）。
 *  【卡103 P1】export：引擎（Node）抓竞价快照时复用**同一份**字段索引 —— 见 engine-core/index.ts。 */
export function parseQuoteInto(txt: string, map: Map<string, Partial<StockRow>>): void {
  for (const line of txt.split('\n')) {
    const f = parseTencentQuote(line);
    if (!f || f.length < 50) continue;
    const code = String(f[2] ?? '');
    if (!code) continue;
    map.set(code, {
      name: String(f[1] ?? ''),
      price: num(f[3]),
      prevClose: num(f[4]),
      open: num(f[5]),
      volume: num(f[6]),
      chg: num(f[31]),
      pct: num(f[32]),
      high: num(f[33]),
      low: num(f[34]),
      amount: num(f[37]) * 1e4,
      turnover: num(f[38]),
      pe: num(f[39]),
      amplitude: num(f[43]),
      floatMv: num(f[44]) * 1e8, // 亿 → 元
      totalMv: num(f[45]) * 1e8,
      pb: num(f[46]),
      volumeRatio: num(f[49]),
      bid1Vol: num(f[10]),  // 买一量（手）——9:25 竞价时为集合竞价买委托量，盘中为盘口快照
      ask1Vol: num(f[20])   // 卖一量（手）——9:25 竞价时为集合竞价卖委托量
    });
  }
}

/** 单批腾讯报价（60只）→ 按 code 索引的补充行情（失败自动重试一次；浏览器同域并发有限，超时会整批丢数据） */
async function fetchQuoteChunk(codes: string[]): Promise<Map<string, Partial<StockRow>>> {
  const q = codes.map((c) => toTxCode(c)).join(',');
  let txt = await fetchText('https://qt.gtimg.cn/q=' + q, TIMEOUT, 'gbk').catch(() => '');
  if (!txt || !txt.includes('~')) {
    txt = await fetchText('https://qt.gtimg.cn/q=' + q, TIMEOUT, 'gbk').catch(() => '');
  }
  const map = new Map<string, Partial<StockRow>>();
  parseQuoteInto(txt, map);
  return map;
}

/** 腾讯批量实时报价 → 按 code 索引的补充行情（串行分块，供小批量轮询使用） */
export async function fetchQuote(codes: string[]): Promise<Map<string, Partial<StockRow>>> {
  const map = new Map<string, Partial<StockRow>>();
  const chunk = 60;
  for (let i = 0; i < codes.length; i += chunk) {
    const part = await fetchQuoteChunk(codes.slice(i, i + chunk));
    for (const [k, v] of part) map.set(k, v);
  }
  return map;
}

/* ---------------- 自选池直取报价（2026-10-13） ----------------
 * 【为什么需要它】
 *   全市场池（`market.stocks`）过了「数据入口第一道门」—— ST/板块/资源类/金融/高价全被挡。
 *   但**自选股是用户自己加的票**：他加了银行、加了茅台，自选盘点时就不该说「未匹配到行情」。
 *   ⇒ 自选池单独直取报价：**同一批数据源**（腾讯 qt.gtimg.cn / 既有 `fetchQuote`），
 *     只是**不再过选股池那道门** —— 那道门管的是「能不能被选出来」，不是「能不能被看见」。
 *
 * ⚠️⚠️ 本函数**不许加任何过滤**（不许调 isHighPrice / isLeverageIndustry / isRiskWarnName…）：
 *   一加就等于把第一道门又搬进来，自选股又看不见了（`scripts/probe-watch-pool.mjs` 守这条）。
 * ⚠️ 结果**只喂自选盘点**，绝不写回 `market.stocks`（写回 = 绕开第一道门，
 *   「以后所有的动向只能在这些池子里的股票中选」这条硬约束就破了）。
 */

/** 把一段报价片段拼成完整 `StockRow`（缺的字段一律 NaN / 空串，**不编数据**）。
 *  取不到报价（无价/无名字）返回 null —— 宁可不显示，也不给假行。 */
export function assembleStockRow(code: string, q: Partial<StockRow> | undefined): StockRow | null {
  if (!q) return null;
  const price = num(q.price);
  const name = String(q.name ?? '').trim();
  if (!name || !Number.isFinite(price) || price <= 0) return null;
  return {
    code,
    name,
    market: marketOf(code),
    // 行业取内置静态映射（与 fetchMarketList 同一处），未覆盖留空 → 上层按「行业未知」处理
    industry: INDUSTRY_OF[code] || '',
    price,
    pct: num(q.pct),
    chg: num(q.chg),
    volume: num(q.volume),
    amount: num(q.amount),
    amplitude: num(q.amplitude),
    turnover: num(q.turnover),
    volumeRatio: num(q.volumeRatio),
    pe: num(q.pe),
    pb: num(q.pb),
    high: num(q.high),
    low: num(q.low),
    open: num(q.open),
    prevClose: num(q.prevClose),
    totalMv: num(q.totalMv),
    floatMv: num(q.floatMv),
    // 以下三项本地由 K 线/资金流接口另算，取不到就是 NaN（不给 0 —— 0 会被当成真实值参与打分）
    chg60d: NaN,
    chgYtd: NaN,
    mainInflow: NaN,
    bid1Vol: num(q.bid1Vol),
    ask1Vol: num(q.ask1Vol)
  };
}

/** 按代码直取实时报价 → 完整 `StockRow`（**不过选股池第一道门**）。
 *  取不到报价的代码**不进 map**（调用方据此判定「确实没行情」，而不是"被门挡了"）。 */
export async function fetchDirectQuoteRows(codes: string[]): Promise<Map<string, StockRow>> {
  const out = new Map<string, StockRow>();
  const uniq = [...new Set(codes.filter((c) => /^\d{6}$/.test(c)))];
  if (uniq.length === 0) return out;
  const quotes = await fetchQuote(uniq);
  for (const c of uniq) {
    const row = assembleStockRow(c, quotes.get(c));
    if (row) out.set(c, row);
  }
  return out;
}

/** 腾讯批量实时报价（全市场列表）：**优先交给服务端并发抓**。
 *
 * 【2026-10-08 三次修】以前是浏览器自己敲 83 个 URL（并发 6）——每批一次往返，
 *   实测单批 0.34 秒、跑十几轮，弱网下用户要盯着「加载中/演示数据」几十秒。
 *   现在把 60 个 URL 打包成一次 POST 交给 /api/batch，服务端 16 路并发取回并解好 GBK，
 *   客户端只解析。没有同域中转时（本地 file://）仍走原来的浏览器并发路径。
 */
export async function fetchQuotesParallel(
  codes: string[],
  concurrency = 10
): Promise<Map<string, Partial<StockRow>>> {
  const map = new Map<string, Partial<StockRow>>();
  const chunk = 60;
  const batches: string[][] = [];
  for (let i = 0; i < codes.length; i += chunk) batches.push(codes.slice(i, i + chunk));
  const urls = batches.map((b) => 'https://qt.gtimg.cn/q=' + b.map((c) => toTxCode(c)).join(','));

  if (hasSameOriginProxy()) {
    const texts = await fetchTextBatch(urls);
    for (const u of urls) {
      const t = texts.get(u);
      if (t) parseQuoteInto(t, map);
    }
    // 服务端整批都失败（比如中转本身挂了）→ 落回逐条 fetchText（它内部还有直连兜底）
    if (map.size === 0) {
      for (const u of urls) {
        const t = await fetchText(u, TIMEOUT, 'gbk').catch(() => '');
        if (t) parseQuoteInto(t, map);
      }
      /* 【#37】整批中转失败、靠直连救回来的这一次，就是降级 —— 顶栏要能看出来 */
      if (map.size > 0) quoteRoute = 'fallback';
    } else if (quoteRoute === 'unknown') {
      quoteRoute = 'relay';
    }
    return map;
  }

  let idx = 0;
  const worker = async () => {
    while (idx < batches.length) {
      const b = batches[idx++];
      const part = await fetchQuoteChunk(b);
      for (const [k, v] of part) map.set(k, v);
    }
  };
  /* 【#37】直连档位限并发 6（原先 10）：中转挂了的时候所有批次同时在敲源站，
     浏览器 6 连接/域的上限会让它们互相排队，开再多也只是把"排队"换成"超时"。 */
  await Promise.all(Array.from({ length: Math.min(concurrency, 6, batches.length) }, () => worker()));
  return map;
}

/** 把一批行情请求交给服务端并发抓（每组最多 60 个 URL，与 /api/batch 的上限对齐）。 */
async function fetchTextBatch(urls: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const groups: string[][] = [];
  for (let i = 0; i < urls.length; i += 60) groups.push(urls.slice(i, i + 60));
  await Promise.all(
    groups.map(async (g) => {
      try {
        const r = await fetch('/api/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: g })
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = (await r.json()) as { results?: { u: string; ok: boolean; text: string }[] };
        for (const it of j.results || []) {
          if (it && it.ok && it.text) out.set(it.u, it.text);
        }
        relayState = 'ok';
        if (quoteRoute === 'unknown') quoteRoute = 'relay';
      } catch (e) {
        relayState = 'bad';
        lastLineError = '批量中转失败：' + briefErr(e);
      }
    })
  );
  return out;
}

/* ---------------- 行情交叉校验（第二数据源：东方财富 push2） ----------------
 * 【2026-10-01 立】此前行情只有腾讯一个源 —— 单点抽风（字段错位 / 停更 / 返回旧值）时，
 * 没有任何东西能发现；而荐股的买点、止损、涨跌停判定全建立在它上面。
 * 这里接东财做**独立复核**：同一只票两个源价格对不上 → 标记「数据存疑」。
 * 只用于校验，不替换主源（腾讯字段最全：成交额/换手/振幅/市值一次拿齐）。 */

export interface CrossSuspect {
  code: string;
  main: number; // 主源（腾讯）价
  alt: number; // 复核源（东财）价
  diffPct: number;
}
export interface CrossCheck {
  checked: number; // 实际比对的只数
  altFailed: boolean; // 第二源整体不可用（网络/接口异常）—— 不代表主源有问题
  suspect: CrossSuspect[];
}

/**
 * 用**第二线路**的最新价复核主源（腾讯 qt.gtimg.cn）价。
 *
 * 【2026-10-08 换源，原因写清楚】
 * 原实现走东财 push2.eastmoney.com。实测（真实浏览器、线上同源发起）：
 *   · fetch → `TypeError: Failed to fetch`（CORS 不放行）
 *   · <script> 标签 → `ERR_EMPTY_RESPONSE`（服务器对空 UA / 该来源直接空响应）
 *   · 换 82.push2 / push2delay 子域同样不通
 * 也就是说那段时间 `altFailed` 恒为 true、`suspect` 恒为空 —— **复核这一层等于不存在**，
 * 却对外表现为"复核通过"。这类"静默失效"比报错更危险，所以换源。
 * 现用 web.sqt.gtimg.cn（与主源 qt.gtimg.cn **不同域名、不同线路**，同样 GBK、同样 `~` 格式），
 * 实测 200 / 约 180ms。
 *
 * 【这层复核能发现什么、不能发现什么 —— 边界必须说清】
 *   ✅ 能：主源域名/线路单点故障、被限流、返回错行、价格明显跳变
 *   ❌ 不能：两家厂商同时错（现在两条线路同属腾讯，属**同厂商异域名**复核）
 *       —— 要"跨厂商"复核需要另一个浏览器可直连的行情源，当前环境没有。
 * 所以它**不能**作为"价一定对"的依据，只能作为"主源没抽风"的体检。
 *
 * @param mainPrices code → 主源最新价
 * @param tolerancePct 相对偏差阈值（%）；还要求绝对差 > 0.03 元，避免低价股 1 分钱被误判
 */
export async function fetchCrossQuotes(
  codes: string[],
  mainPrices: Map<string, number>,
  tolerancePct = 0.5
): Promise<CrossCheck> {
  const uniq: string[] = [];
  const seen = new Set<string>();
  for (const c of codes) {
    const s = String(c || '').trim();
    if (/^\d{6}$/.test(s) && !seen.has(s)) {
      seen.add(s);
      uniq.push(s);
    }
  }
  if (uniq.length === 0) return { checked: 0, altFailed: false, suspect: [] };

  const alt = new Map<string, number>();
  let failed = false;
  for (let i = 0; i < uniq.length; i += 50) {
    const chunk = uniq.slice(i, i + 50);
    try {
      const u = 'https://web.sqt.gtimg.cn/q=' + chunk.map((c) => toTxCode(c)).join(',');
      const txt = await fetchText(u, TIMEOUT, 'gbk').catch(() => '');
      if (!txt) {
        failed = true;
        continue;
      }
      for (const line of txt.split('\n')) {
        const f = parseTencentQuote(line);
        if (!f || f.length < 10) continue;
        const c = String(f[2] ?? '');
        const p = num(f[3]);
        if (/^\d{6}$/.test(c) && Number.isFinite(p) && p > 0) alt.set(c, p);
      }
    } catch {
      failed = true;
    }
  }

  const suspect: CrossSuspect[] = [];
  let checked = 0;
  for (const [code, main] of mainPrices) {
    const a = alt.get(code);
    if (!Number.isFinite(a) || !Number.isFinite(main) || main <= 0) continue;
    checked++;
    const diffPct = (Math.abs(a! - main) / main) * 100;
    if (diffPct > tolerancePct && Math.abs(a! - main) > 0.03) {
      suspect.push({ code, main, alt: a!, diffPct });
    }
  }
  return { checked, altFailed: failed, suspect };
}

/* ---------------- 个股资金流（新浪按日接口，主力净流入） ---------------- */

export interface MoneyFlowItem {
  date: string;
  close: number;
  pct: number;       // 涨跌幅 %
  turnover: number;  // 换手率 %
  mainNet: number;   // 主力净流入（元）
  mainRatio: number; // 主力净流入 / 成交额 %
  r0Net: number;     // 超大单净流入（元）
  r1Net: number;     // 大单净流入（元）
}

/** 拉取个股按日资金流（新浪 MoneyFlow.ssl_qsfx_zjlrqs，取最近 1 个交易日主力净流入）；
 *  返回 code → MoneyFlowItem；失败/无数据时该 code 缺失。 */
const sleepMs = (n: number) => new Promise<void>((res) => setTimeout(res, n));

/* 资金流走 JSONP（script 标签）加载：file:// 页面 fetch 跨域被 CORS 拦截，
   jsonp_v2.php 返回 "var <cb>=([...]);" 由 script 执行后写入全局变量，无 CORS 限制（2026-09-21 实测可用） */
function fetchMoneyFlowJsonp(tx: string, timeoutMs = 9000): Promise<string> {
  return new Promise((resolve) => {
    const cb = 'cb' + Date.now() + Math.floor(Math.random() * 1e4);
    const url =
      SINA_MONEY_BASE.replace('json_v2.php', 'jsonp_v2.php') +
      'var%20' + cb + '=/MoneyFlow.ssl_qsfx_zjlrqs?page=1&num=1&sort=opendate&asc=0&daima=' + tx;
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { (window as unknown as Record<string, unknown>)[cb] = undefined; } catch { /* noop */ }
      try { sc.remove(); } catch { /* noop */ }
    };
    const timer = setTimeout(() => cleanup(), timeoutMs);
    const sc = document.createElement('script');
    sc.onload = () => {
      const v = (window as unknown as Record<string, unknown>)[cb];
      const txt = v !== undefined ? JSON.stringify(v) : '';
      cleanup();
      resolve(txt);
    };
    sc.onerror = () => {
      cleanup();
      resolve('');
    };
    sc.src = url;
    document.head.appendChild(sc);
  });
}

export async function fetchMoneyFlow(codes: string[]): Promise<Map<string, MoneyFlowItem>> {
  const map = new Map<string, MoneyFlowItem>();
  const uniq = [...new Set(codes)];
  let idx = 0;
  const worker = async () => {
    while (idx < uniq.length) {
      const code = uniq[idx++];
      try {
        const tx = toTxCode(code);
        const txt = await fetchMoneyFlowJsonp(tx);
        const arr = JSON.parse(txt);
        if (Array.isArray(arr) && arr.length > 0) {
          const r = arr[0];
          map.set(code, {
            date: String(r.opendate ?? ''),
            close: num(r.trade),
            pct: num(r.changeratio) * 100,
            turnover: num(r.turnover),
            mainNet: num(r.netamount),
            mainRatio: num(r.ratioamount) * 100,
            r0Net: num(r.r0_net),
            r1Net: num(r.r1_net)
          });
        }
      } catch {
        /* 单只失败跳过 */
      }
      await sleepMs(100); // 请求间隔，降低触发限流概率
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, uniq.length) }, () => worker()));
  return map;
}

/* ---------------- 龙虎榜资金流动（东方财富数据中心，2026-09 实测 file:// 下 CORS 开放） ---------------- */

const EM_DS = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const LHB_REPORT = 'RPT_DAILYBILLBOARD_DETAILSNEW';

function emFilter(f: string): string {
  // URL 安全编码：filter 内的引号与括号转码，避免被浏览器/网关改写
  return f.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/'/g, '%27').replace(/=/g, '%3D');
}

function lhbDateStr(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function mapLhbRow(r: Record<string, unknown>): LhbRow {
  return {
    code: String(r.SECURITY_CODE ?? ''),
    name: String(r.SECURITY_NAME_ABBR ?? ''),
    close: num(r.CLOSE_PRICE),
    pct: num(r.CHANGE_RATE),
    turnover: num(r.TURNOVERRATE),
    reason: String(r.EXPLANATION ?? ''),
    buyAmt: num(r.BILLBOARD_BUY_AMT),
    sellAmt: num(r.BILLBOARD_SELL_AMT),
    netAmt: num(r.BILLBOARD_NET_AMT),
    dealAmt: num(r.BILLBOARD_DEAL_AMT),
    explain: String(r.EXPLAIN ?? ''),
    d1: r.D1_CLOSE_ADJCHRATE == null ? null : num(r.D1_CLOSE_ADJCHRATE),
    d5: r.D5_CLOSE_ADJCHRATE == null ? null : num(r.D5_CLOSE_ADJCHRATE),
    d10: r.D10_CLOSE_ADJCHRATE == null ? null : num(r.D10_CLOSE_ADJCHRATE),
    freeMv: num(r.FREE_MARKET_CAP),
    amtRatio: num(r.DEAL_AMOUNT_RATIO)
  };
}

async function fetchLhbByDate(date: string): Promise<LhbRow[]> {
  const filter = emFilter(`(TRADE_DATE='${date}')`);
  const url =
    `${EM_DS}?reportName=${LHB_REPORT}&columns=ALL&pageNumber=1&pageSize=300` +
    `&filter=${filter}&sortColumns=BILLBOARD_NET_AMT&sortTypes=-1&source=WEB&client=WEB`;
  const txt = await fetchText(url, TIMEOUT).catch(() => '');
  try {
    const j = JSON.parse(txt);
    const data = j?.result?.data;
    if (!Array.isArray(data)) return [];
    return data.map(mapLhbRow).filter((r) => r.code && r.name);
  } catch {
    return [];
  }
}

/**
 * 拉取龙虎榜资金数据：不传 date 时自动回退到最近有数据的交易日（最多回退10天，跳过周末/节假日）；
 * 传 date 则仅查该日。返回 { date, rows }，rows 为空表示该日无上榜记录。
 */
export async function fetchLhb(date?: string): Promise<{ date: string; rows: LhbRow[] }> {
  if (date) {
    return { date, rows: await fetchLhbByDate(date) };
  }
  for (let back = 0; back <= 10; back++) {
    const d = new Date();
    d.setDate(d.getDate() - back);
    const ds = lhbDateStr(d);
    const rows = await fetchLhbByDate(ds);
    if (rows.length > 0) return { date: ds, rows };
  }
  return { date: '', rows: [] };
}

/* ---------------- 行业板块：优先本地板块聚合，新浪证监会行业树兜底 ---------------- */

export interface IndustryResult {
  stats: IndustryStat[];
  codeMap: Record<string, string>; // code -> 父行业名
}

/** 拉取行业板块统计。
 *
 *  主路径：传入全市场行情时按 `s.industry`（= 内置静态映射的证监会行业大类）本地聚合，零网络依赖。
 *  注意历史坑：`s.industry` 曾经被填成板块名(沪主板/深主板/创业板)，于是这里只聚合出 3 条、
 *  `codeMap` 为空并 early return，把下面那段新浪行业树分支彻底挡死 —— 行业榜只剩 3 行、
 *  政策面 23 条规则一条也命中不了。现已由 `industryMap.ts` 保证 `industry` 是真实行业名。
 *
 *  兜底：无参或无可用行业时回退新浪证监会行业树（请求量大，正常路径不应走到）。 */
export async function fetchIndustries(stocks?: StockRow[]): Promise<IndustryResult> {
  if (stocks && stocks.length > 0) {
    const per = new Map<string, { sum: number; up: number; total: number }>();
    for (const s of stocks) {
      if (!s.industry) continue;
      const e = per.get(s.industry) ?? { sum: 0, up: 0, total: 0 };
      e.total++;
      if (Number.isFinite(s.pct)) {
        e.sum += s.pct;
        if (s.pct > 0) e.up++;
      }
      per.set(s.industry, e);
    }
    const stats: IndustryStat[] = [...per.entries()]
      .map(([name, e]) => ({
        name,
        avgPct: e.total > 0 ? e.sum / e.total : 0,
        upCount: e.up,
        totalCount: e.total
      }))
      .sort((a, b) => b.avgPct - a.avgPct);
    if (stats.length > 0) return { stats, codeMap: {} };
  }
  const tree = await fetchText(
    SINA_BASE + 'Market_Center.getHQNodes?node=hangye&num=100&page=1',
    TIMEOUT
  ).then((t) => {
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  });
  if (!Array.isArray(tree) || tree.length < 2) throw new Error('行业分类接口返回异常');

  interface SubNode {
    name: string;
    node: string;
    parent: string;
  }
  const subs: SubNode[] = [];
  for (const parent of tree[1]) {
    if (!Array.isArray(parent)) continue;
    const pName = String(parent[0] ?? '');
    const children: unknown[] = Array.isArray(parent[1]) ? parent[1] : [];
    for (const c of children) {
      if (!Array.isArray(c) || c.length < 3) continue;
      subs.push({ name: String(c[0] ?? ''), node: String(c[2] ?? ''), parent: pName });
    }
  }
  if (subs.length === 0) throw new Error('行业分类为空');

  // 并发翻页拉取各行业全部成分（大行业如制造业超过 200 只，须翻到空页；按代码排序保证无偏）
  const per: Record<string, { parent: string; sum: number; up: number; total: number }> = {};
  const codeMap: Record<string, string> = {};
  let idx = 0;
  const worker = async () => {
    while (idx < subs.length) {
      const sub = subs[idx++];
      try {
        let page = 1;
        let sum = 0;
        let up = 0;
        let total = 0;
        const seen = new Set<string>();
        for (; page <= 10; page++) {
          const txt = await fetchText(
            sinaListUrl(page, 200, 'symbol', 1, sub.node),
            9000
          ).catch(() => '');
          let arr: unknown[] = [];
          try {
            arr = JSON.parse(txt);
          } catch {
            arr = [];
          }
          if (!Array.isArray(arr) || arr.length === 0) break;
          for (const d of arr) {
            if (typeof d !== 'object' || d === null) continue;
            const row = d as Record<string, unknown>;
            const code = String(row.code ?? '');
            if (!code || seen.has(code)) continue;
            seen.add(code);
            const pct = num(row.changepercent);
            if (!Number.isNaN(pct)) {
              sum += pct;
              if (pct > 0) up++;
            }
            if (!codeMap[code]) codeMap[code] = sub.name; // 映射到具体子行业（二级分类），政策面按二级精确匹配
          }
          total = seen.size;
        }
        if (total > 0) {
          const e = per[sub.parent] ?? { parent: sub.parent, sum: 0, up: 0, total: 0 };
          e.sum += sum;
          e.up += up;
          e.total += total;
          per[sub.parent] = e;
        }
      } catch {
        /* 单行业失败跳过 */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, subs.length) }, () => worker()));

  const stats: IndustryStat[] = Object.values(per)
    .map((e) => ({
      name: e.parent,
      avgPct: e.sum / Math.max(1, e.total),
      upCount: e.up,
      totalCount: e.total
    }))
    .sort((a, b) => b.avgPct - a.avgPct);
  if (stats.length === 0) throw new Error('行业数据为空');
  return { stats, codeMap };
}

/* ---------------- K线（腾讯证券 ifzq，支持 CORS） ---------------- */

const PERIOD_PARAM: Record<KlinePeriod, string> = { day: 'day', week: 'week', month: 'month' };
const PERIOD_COUNT: Record<KlinePeriod, number> = { day: 640, week: 320, month: 200 };

/** K线会话级缓存（5分钟）：详情/选股/荐股共享，避免重复请求触发限流 */
const klineCache = new Map<string, { t: number; bars: KlineBar[] }>();
const KLINE_CACHE_TTL = 5 * 60 * 1000;

function parseKlineArr(arr: unknown[]): KlineBar[] {
  return arr
    .map((r) => {
      if (!Array.isArray(r)) return null;
      const [date, open, close, high, low, volume] = r;
      // 成交额在第 9 位（索引 8），单位为万元；第 7 位（索引 6）是对象 {}，曾误当成交额 → 全为 0。
      const amountWan = Number(r[8]);
      return {
        date: String(date),
        open: Number(open),
        close: Number(close),
        high: Number(high),
        low: Number(low),
        volume: Number(volume),
        amount: Number.isFinite(amountWan) && amountWan > 0 ? amountWan * 1e4 : 0
      };
    })
    .filter((b): b is NonNullable<typeof b> => !!b && b.date !== '' && Number.isFinite(b.open) && Number.isFinite(b.close));
}

/** 拉取K线：腾讯多路径轮换（两条均为前复权 qfq 路径），带缓存；txOverride 供指数等特殊代码使用。
 *  注意：曾有一条不带 qfq 的兜底路径，除权日会返回未复权价 → 算出假跳空/假破位，已删除；
 *  宁可抛错由上层提示，也不静默用未复权数据。 */
export async function fetchKline(
  code: string,
  period: KlinePeriod,
  txOverride?: string,
  opts?: { fresh?: boolean; adjust?: 'qfq' | 'none' }
): Promise<KlineBar[]> {
  const tx = txOverride ?? toTxCode(code);
  // adjust：'qfq' 前复权（界面画图用，默认）；'none' 不复权（**荐股事后对账必须用它**——
  // 前复权会在每次除权时重算历史价，拿它去对"当时真实成交价"会凭空算出涨跌）。
  const adjust = opts?.adjust ?? 'qfq';
  // 缓存键必须用带市场前缀的 tx：指数 000001(上证) 与个股 000001(平安银行) 同码，
  // 早期用裸 code 做键会把两者互相污染（K线张冠李戴，且难复现）。adjust 不同也不能共用。
  const key = tx + ':' + period + ':' + adjust;
  // fresh=true 时跳过缓存读取（仍回写缓存）：给"重新体检/手动刷新"用。
  // 【2026-09-30 用户实抓】自选体检点「重新体检」看不到任何变化 —— 一半原因就是这里
  // 5 分钟缓存命中，重算出的结果与上一次逐字相同，界面自然一动不动。不绕缓存就不叫重新体检。
  if (!opts?.fresh) {
    const hit = klineCache.get(key);
    if (hit && Date.now() - hit.t < KLINE_CACHE_TTL) return hit.bars;
  }

  const p = PERIOD_PARAM[period];
  const n = PERIOD_COUNT[period];
  const tail = adjust === 'qfq' ? ',qfq' : ',';
  const urls = [
    'https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=' + tx + ',' + p + ',,,' + n + tail,
    'https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=' + tx + ',' + p + ',,,' + n + tail
  ];
  for (const url of urls) {
    try {
      const j = await fetchText(url).then((t) => {
        try {
          return JSON.parse(t);
        } catch {
          return null;
        }
      });
      const d = j?.data?.[tx];
      // 不复权请求只认 p（day/week/month）这把键；若误取 qfqday，会把前复权价当成成交价。
      const arr: unknown[] =
        adjust === 'qfq'
          ? d?.['qfq' + p] ?? d?.[p] ?? d?.qfqday ?? d?.day ?? []
          : d?.[p] ?? d?.day ?? [];
      if (Array.isArray(arr) && arr.length > 0) {
        const bars = parseKlineArr(arr);
        if (bars.length > 0) {
          klineCache.set(key, { t: Date.now(), bars });
          return bars;
        }
      }
    } catch {
      /* 尝试下一路径 */
    }
  }
  throw new Error('K线数据为空');
}

/* ---------------- 分时 ---------------- */

export interface MinuteResult {
  points: MinutePoint[];
  preClose: number;
  date: string;
}

export async function fetchMinute(code: string, txOverride?: string): Promise<MinuteResult> {
  const tx = txOverride ?? toTxCode(code);
  const urls = [
    'https://ifzq.gtimg.cn/appstock/app/minute/query?code=' + tx,
    'https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=' + tx
  ];
  /* 【P2-3】腾讯分时响应壳（只声明真正访问的字段） */
  interface TxMinuteResp {
    data?: Record<
      string,
      { data?: { data?: string[]; prec?: unknown; preClose?: unknown; date?: unknown }; qt?: Record<string, unknown[]> }
    >;
  }
  let j: TxMinuteResp | null = null;
  for (const url of urls) {
    try {
      j = await fetchText(url).then((t): TxMinuteResp | null => {
        try {
          return JSON.parse(t) as TxMinuteResp;
        } catch {
          return null;
        }
      });
      const dd = j?.data?.[tx]?.data;
      if (dd && Array.isArray(dd?.data)) break;
    } catch {
      /* 尝试下一路径 */
    }
  }
  const node = j?.data?.[tx];
  const dd = node?.data;
  const raw: string[] = dd?.data ?? [];
  const points: MinutePoint[] = raw
    .map((s) => {
      const p = String(s).split(' ');
      return { time: p[0] ?? '', price: Number(p[1]), volume: Number(p[2]), amount: Number(p[3]) };
    })
    .filter((p) => p.time && Number.isFinite(p.price));
  if (points.length === 0) throw new Error('分时数据为空');
  // 昨收：个股走 dd.prec；指数该字段缺失，改从同一响应里的 qt 快照 f[4] 取（同为昨收）
  const preClose =
    Number(dd?.prec) || Number(dd?.preClose) || num(node?.qt?.[tx]?.[4]) || 0;
  return { points, preClose, date: String(dd?.date ?? '') };
}

/** 指数K线（历史涨跌幅计算用）：显式用指数 tx（000001 与平安银行股票代码冲突） */
export async function fetchIndexKline(code: string, count = 70): Promise<KlineBar[]> {
  const idx = INDEX_LIST.find((i) => i.code === code);
  const bars = await fetchKline(code, 'day', idx ? idx.tx : undefined);
  return bars.slice(-count);
}

/** 指数当日分时（卡片迷你分时图用）：同样必须显式用指数 tx */
export async function fetchIndexMinute(code: string): Promise<MinuteResult> {
  const idx = INDEX_LIST.find((i) => i.code === code);
  return fetchMinute(code, idx ? idx.tx : undefined);
}
