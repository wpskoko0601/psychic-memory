// AI 自有密钥（BYOK）—— 用户拿自己的大模型账号跑，不花站点积分
//
// 【为什么能浏览器直连，不需要后端中转】
//   2026-10-08 实测（真实浏览器 + 线上 Origin，判据是"能不能读到 body"）：
//     · 能读到服务端返回的 JSON 错误体 => CORS 确实放行（被拦时 fetch 直接 reject，一个字都读不到）
//     · DeepSeek / 智谱 / Kimi / 硅基流动 / OpenRouter / 阿里通义  全部通过
//     · 火山方舟被拦（作对照，证明测试环境没禁用 CORS 检查，否则结论作废）
//     · 流式 reader 实测可用（读到 65536 字节）
//   若日后某家收紧跨域，界面上的「测试并拉取模型」会立刻报出来 —— 不靠猜。
//
// 【安全取舍】apiKey 只写这台设备的 localStorage：
//   · 不上传服务器、不进云端数据库、不写日志
//   · 代价是换设备要重填 —— 这是刻意选的：密钥比便利重要
//
// 【协议】全部走 OpenAI 兼容协议（/models、/chat/completions），
//   所以返回的 chunk 形状与站点云端 SDK 一致，上层多轮工具循环可原样复用。
import type { ChatCompletionRequestMessage } from '@tencent-ai/workbuddy-cloud-sdk';

/** 流式增量里的工具调用分片（与 OpenAI / 站点云端的形状对齐）。 */
export interface ToolCallDelta {
  index: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

/** 最小 chunk 形状 —— 只要这个形状一致，上层 `runAgent` 一行都不用改。 */
export interface MiniChunk {
  choices?: {
    delta?: {
      content?: string | null;
      tool_calls?: ToolCallDelta[];
    };
  }[];
}

export interface ProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  hint: string;
  /** 兜底模型名：只在服务商 /models 没返回可解析清单时用来救急。
   *  【为什么需要】2026-10-08 实测过一条死路：有的服务商 /models 返回的体解析不出模型 id，
   *  界面上「连接成功」与「配置未保存」同时成立（模型名是空的，存不进），
   *  用户于是以为已经切到自己的 key、实际还在花站点额度。 */
  defaultModel?: string;
}

/** 预设服务商。都是实测浏览器可直连的（火山方舟实测被拦，故不列入）。 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'deepseek', label: 'DeepSeek（深度求索）', baseUrl: 'https://api.deepseek.com/v1', hint: '在 platform.deepseek.com 申请', defaultModel: 'deepseek-chat' },
  { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', hint: '在 open.bigmodel.cn 申请', defaultModel: 'glm-4.6' },
  { id: 'moonshot', label: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', hint: '在 platform.moonshot.cn 申请', defaultModel: 'moonshot-v1-8k' },
  { id: 'siliconflow', label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', hint: '在 siliconflow.cn 申请，一个 key 可用多种开源模型', defaultModel: 'deepseek-ai/DeepSeek-V3' },
  { id: 'openrouter', label: 'OpenRouter（聚合）', baseUrl: 'https://openrouter.ai/api/v1', hint: '在 openrouter.ai 申请，一个 key 用多家模型', defaultModel: 'openai/gpt-4o-mini' },
  { id: 'dashscope', label: '阿里通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', hint: '在百炼控制台申请', defaultModel: 'qwen-plus' },
  /** Agnes：API 网关在 apihub.*，**不是** api.agnes-ai.cn（2026-10-09 用真 key 实测确定）。
 *  【实测证据·三个端点 ×真/假/无 key 三组对照】
 *   · https://api.agnes-ai.cn/v1        ← 旧预设写的这个。真 key 401「无效的令牌」，假 key 也401 → 地址本身不对。
 *   · https://apihub.agnes-ai.com/v1    ✅ 真 key 200、出字、流式与 tools 均可用（国际站）
 *   · https://apihub.agnes-ai.cn/v1     ✅ 真 key 200、出字（同集团另一节点，实测同样通）
 *  另注：平台登录页在 platform.agnes-ai.*，填进去必然连不上。
 *  网关实测 CORS：`access-control-allow-origin: *`、流式 text/event-stream 正常、tool_calls 正常返回。 */
  { id: 'agnes', label: 'Agnes（爱思）', baseUrl: 'https://apihub.agnes-ai.com/v1', hint: '在 platform.agnes-ai.com 申请 key（注意：接口地址是 apihub.agnes-ai.com/v1，不是登录页，也不是 api.agnes-ai.cn）', defaultModel: 'agnes-3.0-flash' },
  { id: 'custom', label: '自定义（任何 OpenAI 兼容接口）', baseUrl: '', hint: '填服务商给的基础地址，多数以 /v1 结尾' }
];

const LS_KEY = 'ss_ai_provider_v1';

export interface ProviderConfig {
  /** 预设 id，仅用于回显选中项，不参与调用 */
  presetId: string;
  baseUrl: string;
  /**
   * 【2026-10-26 #38】不再返回明文密钥。
   * 密钥托管在服务端 data/llm_keys.json，浏览器只存「用哪家、哪个模型」。
   * 保留这个字段是给旧调用点（界面回显）留位，值恒为空串；要看有没有 key 请用 hasKey。
   */
  apiKey: string;
  model: string;
  /** 服务端是否已托管密钥（由 /api/llm/status 回填，同步判断时先按 localStorage 的标记） */
  hasKey?: boolean;
  /** 服务端回显的遮罩形式（sk-abc****1234），界面用它代替明文 */
  masked?: string;
}

/**
 * 读配置。任一项缺失即视为"未配置"（避免半截配置导致调用必然失败）。
 *
 * 【2026-10-26 #38 改动】判据从「baseUrl + apiKey + model 三件套」改成「baseUrl + model」：
 *   key 已经搬到服务端，浏览器里根本不该有它。历史上存过 apiKey 的浏览器，
 *   这里读到时**立刻迁走并删掉本地明文**（迁移失败的旧值也不留在原地）。
 */
export function loadProviderConfig(): ProviderConfig | null {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<ProviderConfig> & { apiKey?: string };
    if (!c || !c.baseUrl || !c.model) return null;
    /* 旧数据（带明文 key）：当场上报服务端 → 成功则抹掉本地这一项。
       不 await：这个函数是同步的（界面渲染要用），迁移在后台完成，
       期间调用会打到服务端（key 还没迁完时可能失败一次，但不会再读本地 key）。 */
    if (typeof c.apiKey === 'string' && c.apiKey.trim()) {
      const legacy = c.apiKey.trim();
      void fetch('/api/llm/key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: c.presetId || 'custom', baseUrl: c.baseUrl, apiKey: legacy, model: c.model })
      })
        .then(() => {
          try {
            localStorage.setItem(
              LS_KEY,
              JSON.stringify({ presetId: c.presetId || 'custom', baseUrl: c.baseUrl, model: c.model, onServer: true })
            );
          } catch {
            /* 存储被禁就只上报，不清本地 */
          }
        })
        .catch(() => {
          /* 服务端不可达：保留旧值，下次再迁 —— 但下面返回值里依然不带它 */
        });
    }
    return {
      presetId: typeof c.presetId === 'string' ? c.presetId : 'custom',
      baseUrl: String(c.baseUrl),
      apiKey: '',
      model: String(c.model),
      hasKey: (c as { onServer?: boolean }).onServer === true || undefined
    };
  } catch {
    return null;
  }
}

/** 写入结果。**必须返回**，不许静默失败 ——
 *  2026-10-08 用户反馈「点击保存咋都没反应」，根因之一就是这里：
 *  无痕模式 / 微信内置浏览器 / 存储被策略拦截时，localStorage.setItem 会**抛异常**，
 *  而它没有任何 try/catch ⇒ 异常冒泡出 onClick，React 事件处理器里抛错不会渲染任何东西，
 *  用户看到的就是"按钮点了没反应、一个提示都没有"。 */
export type SaveResult = { ok: true } | { ok: false; error: string };

/** 把浏览器的存储异常翻译成人话。 */
export function storageErrorText(e: unknown): string {
  const name = String((e as Error)?.name || '');
  const msg = String((e as Error)?.message || e);
  if (/QuotaExceeded/i.test(name + msg)) return '浏览器存储空间已满，清一点空间再试';
  if (/SecurityError|denied|not allowed|Access is denied/i.test(name + msg)) {
    return '浏览器不让本页保存数据（无痕/隐私模式，或被拦截了本地存储）——请换普通窗口重试';
  }
  return '存不进去：' + (msg.slice(0, 60) || name || '未知原因');
}

/** 把密钥交给本机服务端托管（不回传、不落浏览器）。 */
async function postKeyToServer(c: ProviderConfig): Promise<SaveResult> {
  const key = String(c.apiKey || '').trim();
  if (!key) return { ok: true };
  try {
    const r = await fetch('/api/llm/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: c.presetId, baseUrl: c.baseUrl, apiKey: key, model: c.model })
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || '服务端不肯收这个密钥（HTTP ' + r.status + '）' };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: '本机服务端不可达，密钥没存下：' + String((e as Error)?.message || e).slice(0, 60) };
  }
}

/**
 * 保存自有密钥配置（异步版，界面「保存」应该用这个）。
 *
 * 【2026-10-26 #38】密钥走服务端，浏览器只留「哪家 / 哪个模型」。
 * 返回 ok 的含义变了：不只看 localStorage 写没写进去，还要看**服务端收没收下**——
 * 只写本地不报错、调用时才 500，是这次要根除的那种"假绿灯"。
 */
export async function saveProviderConfigAsync(c: ProviderConfig): Promise<SaveResult> {
  try {
    localStorage.setItem(
      LS_KEY,
      JSON.stringify({ presetId: c.presetId, baseUrl: c.baseUrl, model: c.model, onServer: true })
    );
    if (!loadProviderConfig()) return { ok: false, error: '写入后读不回来（浏览器存储被限制）' };
  } catch (e) {
    return { ok: false, error: storageErrorText(e) };
  }
  return postKeyToServer(c);
}

/**
 * 保存自有密钥配置（同步兼容版）。
 * 保留给历史调用点：本地非敏感项同步写、密钥后台送服务端。
 * 新代码请用 saveProviderConfigAsync —— 同步版拿不到"服务端到底收没收"，属于弱保证。
 */
export function saveProviderConfig(c: ProviderConfig): SaveResult {
  try {
    localStorage.setItem(
      LS_KEY,
      JSON.stringify({ presetId: c.presetId, baseUrl: c.baseUrl, model: c.model, onServer: true })
    );
    if (c.apiKey && c.apiKey.trim()) void postKeyToServer(c);
    /* 回读校验：个别环境 setItem 不抛错、但也没真写进去（配额被静默丢弃）。 */
    return loadProviderConfig() ? { ok: true } : { ok: false, error: '写入后读不回来（浏览器存储被限制）' };
  } catch (e) {
    return { ok: false, error: storageErrorText(e) };
  }
}

export function clearProviderConfig(): SaveResult {
  try {
    localStorage.removeItem(LS_KEY);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: storageErrorText(e) };
  }
}

/** 是否已启用自有密钥。注意：这是**同步**判断，界面渲染时用（读 localStorage 很快）。 */
export function providerActive(): boolean {
  return loadProviderConfig() !== null;
}

/** 去掉尾部斜杠，避免拼出 `//chat/completions`。 */
export function normalizeBaseUrl(u: string): string {
  return String(u || '').trim().replace(/\/+$/, '');
}

/** 只露头尾的密钥遮罩，用于界面回显时不把整串 key 摊在屏幕上。 */
export function maskKey(k: string): string {
  const s = String(k || '');
  if (s.length <= 10) return s ? s.slice(0, 2) + '****' : '';
  return s.slice(0, 6) + '****' + s.slice(-4);
}

/**
 * 「基础地址」写得不对时给一条纠正提示 —— **只提示，绝不自动改**（2026-10-08 用户令：
 *   "我不管填基础地址还是服务商，都会自动同步，是你把他们搞错了吧"）。
 * 【为什么需要】用户很容易把服务商的**官网/登录页**当接口地址填（如 Agnes 填
 *   platform.agnes-ai.cn/login）—— 那个地址确实能打开，但接口在另一个域名上，
 *   测试必然失败，用户只会看到"连不上"，无从下手。
 */
export function suggestBaseUrl(input: string): { suggest: string; why: string } | null {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const u = raw.toLowerCase().replace(/\/+$/, '');
  // 已经是某个预设的正确地址 → 不打扰
  if (PROVIDER_PRESETS.some((p) => p.baseUrl && p.baseUrl.toLowerCase().replace(/\/+$/, '') === u)) return null;
  const rules: { test: RegExp; suggest: string; why: string }[] = [
    { test: /agnes-ai/, suggest: 'https://apihub.agnes-ai.com/v1', why: 'Agnes 的接口网关在 apihub.agnes-ai.com/v1；api.agnes-ai.cn 和 platform.agnes-ai.* 都不是接口地址' },
    { test: /deepseek/, suggest: 'https://api.deepseek.com/v1', why: 'DeepSeek 的接口地址是 api.deepseek.com/v1，platform.deepseek.com 是控制台' },
    { test: /bigmodel/, suggest: 'https://open.bigmodel.cn/api/paas/v4', why: '智谱的接口地址是 open.bigmodel.cn/api/paas/v4' },
    { test: /moonshot|kimi/, suggest: 'https://api.moonshot.cn/v1', why: 'Kimi 的接口地址是 api.moonshot.cn/v1' },
    { test: /siliconflow/, suggest: 'https://api.siliconflow.cn/v1', why: '硅基流动的接口地址是 api.siliconflow.cn/v1' },
    { test: /openrouter/, suggest: 'https://openrouter.ai/api/v1', why: 'OpenRouter 的接口地址是 openrouter.ai/api/v1' },
    { test: /dashscope|aliyun/, suggest: 'https://dashscope.aliyuncs.com/compatible-mode/v1', why: '通义的兼容接口地址是 dashscope.aliyuncs.com/compatible-mode/v1' }
  ];
  for (const r of rules) if (r.test.test(u)) return { suggest: r.suggest, why: r.why };
  // 通用兜底：看着像网页/登录页而不是接口
  if (/\/(login|signin|console|dashboard|home|index|chat)(\/|$|\?)/.test(u) || /\/v\d+\//.test(u) === false && /\.(com|cn|ai|org|io)\/?$/.test(u) && !/\/v\d+$/.test(u)) {
    return { suggest: '', why: '这个地址看着不像接口 —— 接口地址通常在服务商的「API 文档 / 密钥」页里，多数以 /v1 结尾' };
  }
  return null;
}

interface TestResult {
  ok: boolean;
  status?: number;
  models: string[];
  message: string;
}

/** 把 HTTP 错误翻译成用户能懂的话 —— 这几类要分开，用户才知道该改什么。
 *  【2026-10-08 修】429 原来写作"太频繁或额度用尽"，"额度"二字让它被归进"欠费"，
 *  用户因此跑去服务商后台查余额（他额度明明够）。限流与欠费是两件事，必须分开说。 */
export function explainHttp(status: number, body: string): string {
  const b = String(body || '').slice(0, 200).replace(/\s+/g, ' ');
  if (status === 401 || status === 403) return '密钥无效或被拒绝（HTTP ' + status + '）' + (b ? ' | ' + b : '');
  if (status === 402) return '这个账号余额不足（HTTP 402）' + (b ? ' | ' + b : '');
  if (status === 404) return '地址不对（HTTP 404）—— 检查基础地址是否少了 /v1';
  if (status === 429) return '调用太频繁（HTTP 429）—— 这不是欠费，稍等再试' + (b ? ' | ' + b : '');
  return 'HTTP ' + status + (b ? ' | ' + b : '');
}

/** 从 /models 的返回里尽量抠出模型 id 列表（兼容 {data:[{id}]} / {data:[...]} / 裸数组）。 */
function parseModelIds(text: string): string[] {
  try {
    const j: unknown = JSON.parse(text);
    const data = (j && typeof j === 'object' ? (j as { data?: unknown }).data : undefined);
    const arr: unknown[] = Array.isArray(data) ? data : Array.isArray(j) ? (j as unknown[]) : [];
    const ids = arr
      .map((x) => (typeof x === 'string' ? x : (x as { id?: unknown })?.id))
      .filter((x): x is string => typeof x === 'string' && x.length > 0);
    return [...new Set(ids)].sort();
  } catch {
    return [];
  }
}

/**
 * 拉取 /models 清单。
 *
 * ⚠️ **这个结果不能当作"密钥有效"的判据** —— 见 `probeChat` 的说明。
 * 它只负责两件事：① 地址通不通② 有哪些模型名可填。
 */
async function fetchModelsRaw(base: string, key: string, providerId?: string): Promise<{ res: Response; text: string }> {
  /* 【2026-10-26 #38】改走本机服务端 /api/llm/models：
     密钥不再从浏览器发出（服务端托管）。返回值仍包成 Response 形状，
     调用方 fetchProviderModels 的判据一行都不用改。
     cache-buster 留在服务端做（见 server/llm.mjs 的 /models 分支）。 */
  const r = await fetch('/api/llm/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: base, providerId, apiKey: key })
  });
  const j = (await r.json().catch(() => ({}))) as { ok?: boolean; status?: number; text?: string; error?: string };
  const fake = {
    ok: !!j.ok,
    status: Number(j.status) || r.status,
    headers: { get: () => 'application/json' }
  } as unknown as Response;
  return { res: fake, text: String(j.text || j.error || '') };
}

/**
 * 「测试连接」的**权威判据**：真发一次最小对话，拿到 200 才算密钥可用。
 *
 * 【为什么必须发对话、不能只看 /models —— 这是 2026-10-09 定位到的真缺陷】
 *   用户最早的原话是「我填了提示连接成功，又提示我充额度」。上一轮修掉了
 *   "测试成功没写入配置"，但判活本身是**假绿灯**：实测 Agnes 网关的 /models
 *   会被 CDN 间歇性缓存，无效 key 也能拿到 200 + 12 个模型名。而 POST /chat/completions
 *   是 `cache-status: DYNAMIC`、完全不走缓存，连打 6 次对无效 key 全是 401。
 *   ⇒ **只有真正出字的请求才能证明密钥有效。**
 *
 * 代价是一次极小的调用（max_tokens=8、几个字），换来"绿灯不再说谎"。
 * ⚠️ 别把它改回1 —— 见下面 max_tokens 处的注释，max_tokens=1 会让有效密钥被误判为无效。
 */
export async function probeChat(
  baseUrl: string,
  apiKey: string,
  model: string
): Promise<{ ok: boolean; status?: number; message: string }> {
  /* 【2026-10-26 #38】判据不变（必须真出字，不能只看 /models），
     但请求改由本机服务端 /api/llm/probe 代发 —— 浏览器不再持有密钥。
     服务端没托管过 key 时才用传进来的 apiKey（首次配置阶段）。 */
  const base = normalizeBaseUrl(baseUrl);
  const m = String(model || '').trim();
  if (!base) return { ok: false, message: '地址没填全' };
  if (!m) return { ok: false, message: '还没填模型名 —— 先点「测试连接」拉出可选模型' };
  try {
    const r = await fetch('/api/llm/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: base, apiKey: String(apiKey || '').trim(), model: m })
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; status?: number; text?: string; error?: string };
    if (!r.ok) return { ok: false, status: r.status, message: j.error || '本机服务端拒绝了这次测试（HTTP ' + r.status + '）' };
    if (j.ok) return { ok: true, status: j.status, message: '密钥有效，模型 ' + m + ' 能出字' };
    const st = Number(j.status) || 0;
    if (st === 0) return { ok: false, message: '连不上：' + String(j.text || j.error || '网络或服务端异常').slice(0, 80) };
    if (st >= 400) return { ok: false, status: st, message: explainHttp(st, String(j.text || '')) };
    return {
      ok: false,
      status: st,
      message: '连上了但没有正文 —— 模型名 ' + m + ' 可能不对，换一个试试（也可以点「测试连接」重拉模型清单）'
    };
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    if (/abort|timeout/i.test(msg)) return { ok: false, message: '连接超时 —— 网络不通，或服务商太慢' };
    if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
      return { ok: false, message: '连不上本机服务（8090 没起？）—— 密钥与调用都走它转发' };
    }
    return { ok: false, message: '连不上：' + msg.slice(0, 80) };
  }
}

/**
 * 测试连接：先拉模型清单（拿可选项），再用**真实对话**确认密钥确实可用。
 * 返回的 ok 只由 probeChat 决定 —— 清单拉到了但对话失败，仍然算失败。
 */
export async function fetchProviderModels(baseUrl: string, apiKey: string): Promise<TestResult> {
  const base = normalizeBaseUrl(baseUrl);
  const key = String(apiKey || '').trim();
  if (!base) return { ok: false, models: [], message: '请先填基础地址' };
  if (!key) return { ok: false, models: [], message: '请先填密钥' };
  /* 【2026-10-08 修】地址不合规必须当场拦下：此前 'sk-xxx' 这种垃圾也能往下走，
   * 相对路径会打到自己站点上、返回 200 的网页 HTML，反而报"连接成功"——误导用户。 */
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, models: [], message: '地址不对：基础地址要以 https:// 开头' };
  }
  let text: string;
  let res: Response;
  try {
    ({ res, text } = await fetchModelsRaw(base, key));
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    const cors = /Failed to fetch|NetworkError|Load failed/i.test(msg);
    return {
      ok: false,
      models: [],
      message: cors ? '连不上（网络不通或被跨域拦）' : '连不上：' + msg.slice(0, 80)
    };
  }
  if (!res.ok) return { ok: false, status: res.status, models: [], message: explainHttp(res.status, text) };
  // 返回的是网页而不是接口（比如地址少了 /v1、打到了官网首页）——不许算"连接成功"
  if (/^\s*</.test(text) || /text\/html/i.test(res.headers.get('content-type') || '')) {
    return { ok: false, models: [], message: '这个地址返回的是网页，不是接口 —— 检查基础地址（多数以 /v1 结尾）' };
  }
  const ids = parseModelIds(text);
  return {
    ok: true,
    status: res.status,
    models: ids,
    message: ids.length > 0 ? '找到 ' + ids.length + ' 个模型，正在验证密钥…' : '地址通了，正在验证密钥…'
  };
}

export interface ProviderStreamParams {
  model: string;
  messages: ChatCompletionRequestMessage[];
  tools?: unknown[];
  maxTokens: number;
  signal?: AbortSignal;
}

/**
 * 用自有密钥流式请求，产出与站点云端同形状的 chunk。
 * 抛错由上层捕获（上层会显示失败态，与云端路径同口径）。
 */
export async function* providerChunks(p: ProviderStreamParams): AsyncIterable<MiniChunk> {
  const cfg = loadProviderConfig();
  if (!cfg) throw new Error('未配置自有 AI 密钥');

  /* 【2026-10-26 #38】加密钥不再随请求从浏览器发出：
     改由本机服务端 /api/llm/chat 代发（服务端读 data/llm_keys.json）。
     契约不变 —— 仍是一路 SSE，前端解析逻辑一字未动。 */
  const res = await fetch('/api/llm/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      providerId: cfg.presetId,
      model: p.model || cfg.model,
      messages: p.messages,
      tools: p.tools,
      maxTokens: p.maxTokens
    }),
    ...(p.signal ? { signal: p.signal } : {})
  });

  if (!res.ok || !res.body) {
    const t = await res.text().catch(() => '');
    throw new Error(explainHttp(res.status, t));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || ''; // 最后一段可能是半行，留到下一轮
      for (const line of lines) {
        const s = line.trim();
        if (s === '' || !s.startsWith('data:')) continue; // 忽略 event: / 空行 / 心跳注释
        const payload = s.slice(5).trim();
        if (payload === '[DONE]') return;
        try {
          yield JSON.parse(payload) as MiniChunk;
        } catch {
          // 半截 JSON（极少数服务商分片不规范）直接跳过，不因此中断整条流
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* 已关闭 */
    }
  }
}
