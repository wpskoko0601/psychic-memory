// 问财（同花顺 iwencai）官方开放接口 —— AI 助手的外部数据源
//
// 【它是什么】同花顺在 https://www.iwencai.com/skillhub 开放的官方数据技能：
//   行情/财务/指数/基金/宏观/期货查询 + A股自然语言选股 + 新闻/公告/研报搜索。
//   接口网关 https://openapi.iwencai.com，OpenAPI 规范要求一组 X-Claw-* 头。
//
// 【Key 从哪来】用户在 SkillHub 登录后，点开具体技能 →「安装方式 · Agent用户」→
//   复制 IWENCAI_API_KEY。Key 只存本机 localStorage（与 AI 密钥同一口径）。
//
// 【2026-10-08 实测】网关可达（401=缺密钥）、CORS 全放行（Access-Control-Allow-Origin: *）
//   → 浏览器可直连，不需要后端中转。
//
// 【透明传递】问财网关规范要求 API 原始响应不做二次加工 —— 这里只做超时/错误翻译，
//   查询结果原样返回给 AI，由大模型组织成人话回答用户。

const BASE = 'https://openapi.iwencai.com';
const LS_KEY = 'ss_wencai_key_v1';

export function loadWencaiKey(): string {
  try {
    return String(JSON.parse(localStorage.getItem(LS_KEY) || '""')) || '';
  } catch {
    return '';
  }
}

/** 存储结果 —— 与 aiProvider 同口径：浏览器可能不让写（无痕/隐私模式），必须能报出来。 */
export type KeySaveResult = { ok: true } | { ok: false; error: string };

export function saveWencaiKey(k: string): KeySaveResult {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(String(k || '').trim()));
    return loadWencaiKey() ? { ok: true } : { ok: false, error: '写入后读不回来（浏览器存储被限制）' };
  } catch (e) {
    const name = String((e as Error)?.name || '');
    const msg = String((e as Error)?.message || e);
    if (/QuotaExceeded/i.test(name + msg)) return { ok: false, error: '浏览器存储空间已满，清一点空间再试' };
    if (/SecurityError|denied|not allowed|Access is denied/i.test(name + msg)) {
      return { ok: false, error: '浏览器不让本页保存数据（无痕/隐私模式，或被拦截了本地存储）——请换普通窗口重试' };
    }
    return { ok: false, error: '存不进去：' + (msg.slice(0, 60) || name || '未知原因') };
  }
}

export function clearWencaiKey(): KeySaveResult {
  try {
    localStorage.removeItem(LS_KEY);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: '清不掉：' + String((e as Error)?.message || e).slice(0, 60) };
  }
}

/** 是否已配问财 Key（同步判断，渲染用）。 */
export function wencaiActive(): boolean {
  return loadWencaiKey() !== '';
}

/** 问财支持的查询类别 → 网关要求的 X-Claw-Skill-Id（填错直接被拒，见 OpenAPI 规范）。 */
export const WENCAI_KINDS: Record<string, { skillId: string; channels: string[]; path: string; label: string }> = {
  market: { skillId: 'hithink-market-query', channels: ['stock'], path: '/v1/query2data', label: '行情查询' },
  finance: { skillId: 'hithink-finance-query', channels: ['stock'], path: '/v1/query2data', label: '财务查询' },
  index: { skillId: 'hithink-zhishu-query', channels: ['stock'], path: '/v1/query2data', label: '指数查询' },
  fund: { skillId: 'hithink-fund-query', channels: ['fund'], path: '/v1/query2data', label: '基金查询' },
  macro: { skillId: 'hithink-macro-query', channels: ['macro'], path: '/v1/query2data', label: '宏观查询' },
  futures: { skillId: 'hithink-futures-selector', channels: ['futures'], path: '/v1/query2data', label: '期货查询' },
  astock: { skillId: 'hithink-astock-selector', channels: ['stock'], path: '/v1/query2data', label: 'A股选股' },
  news: { skillId: 'news-search', channels: ['news'], path: '/v1/comprehensive/search', label: '新闻搜索' },
  announcement: { skillId: 'announcement-search', channels: ['announcement'], path: '/v1/comprehensive/search', label: '公告搜索' },
  report: { skillId: 'report-search', channels: ['report'], path: '/v1/comprehensive/search', label: '研报搜索' }
};

/** 每次请求新生成的 64 字符追踪 ID（网关规范要求）。 */
function traceId(): string {
  const h = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 64; i++) s += h[Math.floor(Math.random() * 16)];
  return s;
}

/** 调问财网关。query 用自然语言（与问财网页版同一口吻），如「贵州茅台今日行情」。 */
export async function wencaiCall(kind: string, query: string): Promise<unknown> {
  const key = loadWencaiKey();
  if (!key) throw new Error('还没填问财 Key —— 去「AI 设置」的「问财数据」一栏填（在 iwencai.com/skillhub 登录后，点开任意技能，在「安装方式·Agent用户」里复制）');
  const meta = WENCAI_KINDS[kind];
  if (!meta) throw new Error('未知的问财查询类别：' + kind + '（可用：' + Object.keys(WENCAI_KINDS).join('/') + '）');
  const q = String(query || '').trim();
  if (!q) throw new Error('没给查询内容');

  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), 20000);
  /* 【认证头：2026-10-09 实测】网关认的是 `API-Key`（换成该头后错误码从
   *   `invalid_token` 变成 `not_found_apikey` —— 说明它拿这个头去查了 key）。
   *   ⚠️ **两个头不能同时发**：实测同时带时 `Authorization` 会抢占、`API-Key` 被忽略
   *   （错误码又退回 `invalid_token`）。所以先发 API-Key，被拒再换 Authorization 重试一次 ——
   *   每次只发一个头，两种部署都能覆盖。 */
  const claw = {
    'Content-Type': 'application/json',
    'X-Claw-Call-Type': 'normal',
    'X-Claw-Skill-Id': meta.skillId,
    'X-Claw-Skill-Version': '1.0.0',
    'X-Claw-Plugin-Id': 'none',
    'X-Claw-Plugin-Version': 'none',
    'X-Claw-Trace-Id': traceId()
  };
  let res: Response;
  try {
    res = await fetch(BASE + meta.path, {
      method: 'POST',
      headers: { ...claw, 'API-Key': key },
      body: JSON.stringify({ channels: meta.channels, app_id: 'AIME_SKILL', query: q }),
      signal: ctrl.signal
    });
    if (res.status === 401 || res.status === 403) {
      res = await fetch(BASE + meta.path, {
        method: 'POST',
        headers: { ...claw, Authorization: 'Bearer ' + key },
        body: JSON.stringify({ channels: meta.channels, app_id: 'AIME_SKILL', query: q }),
        signal: ctrl.signal
      });
    }
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    if (/abort|timeout/i.test(msg)) throw new Error('问财查询超时（20 秒）—— 问题太复杂就拆小一点再问');
    throw new Error('问财连不上：' + msg.slice(0, 80));
  } finally {
    clearTimeout(tm);
  }

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        '问财 Key 被拒（HTTP ' + res.status + '）—— 已分别用 API-Key 与 Authorization 两种方式各试一次，都被拒；' +
          '确认 Key 复制完整、且已在 SkillHub 里领取过这个技能。服务商原话：' + (text ? text.slice(0, 120) : '（空）')
      );
    }
    if (res.status === 429) throw new Error('问财调用太频繁（HTTP 429）—— 这不是欠费，等一会儿再试');
    throw new Error('问财返回 HTTP ' + res.status + (text ? '：' + text.slice(0, 120) : ''));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('问财返回的不是 JSON —— Key 或请求格式有问题：' + text.slice(0, 80));
  }
}
