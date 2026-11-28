// AI 解读（云 LLM 唯一入口）—— 终端
//
// 【它是什么】把页面上已经算好的行情、指标、结论，交给云上的大模型翻译成大白话。
//
// 【三条铁律（改这个文件前必读）】
//   ① **AI 是翻译官，不是分析师。** 系统算出来的操作结论（entryBannerOf 那个徽章）
//      是唯一结论，AI 必须与之一致 —— 不允许它自己另给一套买卖建议。
//      否则会出现「页面上写别追高、AI 说可以买」两个结论打架，用户不知道该信谁。
//   ② **只能用喂给它的数字。** prompt 里明确禁止编造行情/新闻/公告/业绩。
//      大模型对个股传闻张口就来，那对炒股的人是致命的。
//   ③ **必须登录才可用。** LLM 走的是应用所有者的积分，页面链接是公开的 ——
//      不设门槛等于把额度敞开给拿到链接的任何人。登录后至少身份可追溯。
//
// 【降级原则】与云同步一致：任何异常都不许拖垮页面，调用方负责显示失败态。
//
// 【两种来源，用户自己选（2026-10-08 用户令「把AI换成我可以选的模式，我自己接」）】
//   ① 站点内置：走云网关，花站点所有者的积分 —— 需要登录（防止公开链接被人白刷）
//   ② 自己的密钥：用户填自己的大模型 key，走他自己的账号，不花站点积分 —— 不需要登录
//   由 src/lib/aiProvider.ts 决定走哪条；本文件只负责"选路"和"多轮工具循环"。
//
// 模型 id 只在这里出现一次（换模型改这一行）。
import type { ChatCompletionRequestMessage, ChatCompletionToolCall } from '@tencent-ai/workbuddy-cloud-sdk';
import { cloud, cloudAvailable } from './cloud';
import { isSignedIn } from './cloudSync';
import { toSdkTools } from './aiTools';
import { loadProviderConfig, providerActive, providerChunks, type MiniChunk } from './aiProvider';

/** 站点内置模型（2026-10-08 用户令「我要的AI是要接入大模型的」→ 由 flash 便宜档升到旗舰档）。
 *  glm-5.3：旗舰，复杂软件工程与长程 Agent 能力强、1M 上下文、支持工具调用。
 *  想省钱可回退 'glm-5.3-flash'（x0.06 倍率）；想看别的档见 FACTOR-REGISTRY 云模型清单。 */
export const AI_MODEL = 'glm-5.3';

/** 单次输出上限（token）。够写 3 段解读，同时兜住额度。 */
const MAX_TOKENS = 1600;

/** AI 是否具备调用条件。填了自有密钥 → 直接可用（不依赖云）；否则要求云可用。
 *  注意这不含"站点内置是否已登录"，那部分由 aiSignedIn 判断（组件据此显示登录入口）。 */
export function aiAvailable(): boolean {
  if (providerActive()) return true;
  return cloudAvailable();
}

/** 现在是否已被允许调用。
 *  · 自有密钥：通过 —— 花的是用户自己的钱，没有理由再卡登录
 *  · 站点内置：必须已登录（LLM 走站点所有者的积分，链接是公开的，不设门槛等于敞开给人刷） */
export async function aiSignedIn(): Promise<boolean> {
  if (providerActive()) return true;
  if (!cloudAvailable()) return false;
  try {
    return await isSignedIn();
  } catch {
    return false;
  }
}

/** 当前 AI 来源（界面回显用）。 */
export function aiSource(): 'own' | 'site' {
  return providerActive() ? 'own' : 'site';
}

/** 当前线路的「人类说法」—— 错误提示与界面回显共用同一处口径。
 *  【为什么必须有】用户原话「我填了提示连接成功，又提示我充额度，我额度多着呢」——
 *   他拿到的提示里没有任何信息说明"这一枪打的是哪条线"，于是他只能猜，然后猜错。
 *   把线路写进每一句错误里，用户才知道该去看谁的后台。 */
export function sourceLabel(): string {
  const own = loadProviderConfig();
  if (!own) return '站点内置（花站点算力，与你的余额无关）';
  let host = own.baseUrl;
  try {
    host = new URL(own.baseUrl).host;
  } catch {
    /* 地址不合法就原样显示 */
  }
  return '用你自己的密钥 → ' + host;
}

/**
 * 把 AI 调用异常翻译成**用户能照着行动**的一句话。
 * 【为什么必须分类】原来一律显示"连接失败了（网络或额度问题）"——把"密钥错了""没钱了""网断了"
 *   混成一句，用户根本不知道该改哪里。这属于把排查成本甩给用户。
 * 【顺序为什么重要】2026-10-08 用户报「提示我充额度，我额度多着呢」——
 *   根因是 HTTP 429（限流）的文案里带"额度用尽"字样，被归进了"欠费"这一类，
 *   用户于是跑去服务商后台看余额，越看越糊涂。**限流必须排在欠费前面判**，
 *   且欠费只认明确证据（402 / insufficient_quota / 余额不足），不再靠"额度"两个字猜。
 */
export function describeAiError(e: unknown): string {
  const line = '【线路：' + sourceLabel() + '】';
  const raw = String((e as Error)?.message || e || '');
  const status = (e as { status?: number } | null)?.status;
  const s = raw + ' ' + (status === undefined ? '' : status);
  const own = loadProviderConfig() !== null;

  if (/429|rate.?limit|too many requests|请求过于频繁|太频繁|限流/i.test(s)) {
    /* 429 里也夹着"配额用尽"的情况（有些厂商就用它表示欠费）——
     * 借服务商原话再分一次，避免一刀切地告诉用户"这不是欠费"而说错（巡视员 2026-10-08 指出）。 */
    if (/insufficient_quota|quota exceeded|exceeded your current quota|out of credits?|no credits?|余额不足|额度不足/i.test(s)) {
      return own
        ? line + '你的服务商返回"配额/余额用尽" —— 去它的后台充值，或在「AI 设置」里换一个服务商'
        : line + '站点内置的算力额度用完了 —— 这不是你的账号没钱；去「AI 设置」选「我自己的密钥」就能继续用';
    }
    return line + '被服务商限流了（HTTP 429）—— 这不是欠费，隔半分钟再试就行';
  }
  /* 【2026-10-09 巡视员察出】这里原来有个裸词 `credit` —— 它会连带匹配 "credit card"
   *  "credits remaining" 这类正常文案，把正常的报错误判成欠费。换成只有明确语义的短语。
   *  注意：判定顺序是 429 → 欠费 → 401 → 404 → 网络，改这条正则不影响限流优先。 */
  if (
    /402|insufficient_quota|insufficient_balance|insufficient balance|exceeded your current quota|quota exceeded|out of credits?|no credits?|余额不足|额度不足|欠费/i.test(
      s
    )
  ) {
    return own
      ? line + '你这个服务商明确返回"余额/配额不足" —— 去它的后台充值，或在「AI 设置」里换一个服务商'
      : line + '站点内置的算力额度用完了 —— 这不是你的账号没钱；去「AI 设置」选「我自己的密钥」就能继续用';
  }
  if (/401|403|invalid_api_key|Incorrect API key|Authentication Fails|invalid_token|no auth|无效的令牌|密钥无效|令牌/i.test(s)) {
    return line + '密钥被拒绝了 —— 去「AI 设置」检查密钥是否复制完整、是否已在服务商处激活';
  }
  if (/404/.test(s)) {
    return line + '接口地址不对（404）—— 去「AI 设置」检查基础地址，很多服务商要求以 /v1 结尾';
  }
  if (/Failed to fetch|NetworkError|Load failed|network error/i.test(s)) {
    return line + '网络不通，或被服务商的跨域策略拦住了 —— 检查网络，或换个服务商试试';
  }
  return line + '调用失败了：' + (raw.slice(0, 100) || '原因未知');
}

type SdkTools = ReturnType<typeof toSdkTools>;

/**
 * 统一的流式入口 —— **唯一决定走哪条路的开关**。
 * 产出统一成 MiniChunk 形状，所以上面的"多轮工具循环"对两种来源完全通用。
 */
function streamChat(p: {
  messages: ChatCompletionRequestMessage[];
  tools?: SdkTools;
  maxTokens: number;
  signal?: AbortSignal;
}): AsyncIterable<MiniChunk> {
  const own = loadProviderConfig();
  if (own) {
    return providerChunks({
      model: own.model,
      messages: p.messages,
      tools: p.tools,
      maxTokens: p.maxTokens,
      signal: p.signal
    });
  }
  const req = {
    model: AI_MODEL,
    messages: p.messages,
    stream: true as const,
    max_tokens: p.maxTokens,
    ...(p.tools ? { tools: p.tools, tool_choice: 'auto' as const } : {}),
    ...(p.signal ? { signal: p.signal } : {})
  };
  return cloud().llm.chat.completions.create(req) as unknown as AsyncIterable<MiniChunk>;
}

export interface AskOptions {
  /** 每收到一段增量文本回调一次（用于流式渲染）。参数是"到目前为止的全文"。 */
  onDelta?: (fullText: string) => void;
  /** 中断信号：切股票 / 关抽屉 / 重新提问时用它取消在途请求。 */
  signal?: AbortSignal;
}

/**
 * 向云 LLM 提问并流式收集回答。
 *
 * 返回完整文本；抛错由调用方捕获（组件层显示"解读失败"并允许重试）。
 * ⚠️ API 只支持流式（stream 必须为 true），非流式会被 SDK 直接拒绝。
 */
export async function askAi(messages: ChatCompletionRequestMessage[], opts: AskOptions = {}): Promise<string> {
  const stream = streamChat({ messages, maxTokens: MAX_TOKENS, signal: opts.signal });

  let full = '';
  for await (const chunk of stream) {
    const delta = chunk.choices && chunk.choices[0] ? chunk.choices[0].delta : null;
    const piece = delta && typeof delta.content === 'string' ? delta.content : '';
    if (piece) {
      full += piece;
      opts.onDelta?.(full);
    }
  }
  return full;
}

/** 解读助手的系统提示（口径原文只在这里出现一次）。 */
export const AI_SYSTEM_PROMPT = [
  '你是「合纵量化」股票终端里的解读助手。',
  '你的唯一任务：把系统已经算好的行情和指标，用散户能听懂的大白话讲清楚。',
  '必须遵守：',
  '1. 你只做解释，不做新的判断。系统给出的「操作结论」是最终结论，你必须与它保持一致；',
  '   即使你认为该买或该卖，也必须按系统的结论说，不许给出与之相反的建议。',
  '2. 只能使用我提供给你的数字。严禁编造任何行情、新闻、公告、业绩、传闻、机构动向。',
  '3. 不要说「建议买入」「建议卖出」「赶紧上车」这类指令话术；',
  '   你只说明：系统结论是什么、依据是哪几条、主要风险在哪。',
  '4. 输出不超过 3 段，每段 2 到 3 句。不要小标题，不要 markdown 符号，不要表情符号。',
  '5. 说人话，具体。不要「投资者需注意风险」这类正确但没用的空话。'
].join('\n');

/** 把结构化数据拼成用户消息（纯文本，字段名用中文，便于模型对齐）。 */
export function buildUserPrompt(lines: string[]): string {
  return ['以下是一只股票的当前数据，请按你的任务解读：', ...lines].join('\n');
}

/* ============================================================
 * 全局 AI 助手（2026-10-08 加）—— 与上面的「个股解读」是两件事
 *
 * 【区别】个股解读是"翻译一段已经算好的指标"，只在一个抽屉里、只懂一只票。
 *   助手是**全站级**的：它看得见用户此刻的大盘、自选股、荐股名单，还能动手
 *   （加自选、打开某页）。用户的原话是「AI 要能管很多方面」。
 *
 * 【三条铁律（与个股解读同源，一个字都不能松）】
 *   ① 只能用它真拿到的数字 —— 严禁编行情/新闻/公告/业绩。大模型对个股张口就来。
 *   ② 不给买卖建议 —— 页面结论是唯一结论，它只做解释与执行。
 *   ③ 必须登录 —— LLM 走的是站点所有者的积分，链接是公开的。
 * ============================================================ */

/** 助手单轮输出上限。比个股解读大：它要回答开放式问题、还要带工具调用的开销。 */
const AGENT_MAX_TOKENS = 2400;
/** 一轮提问里最多允许"调工具 → 再想 → 再调"几次，防止跑飞烧额度。 */
const AGENT_MAX_ROUNDS = 5;

/** 助手的人格与禁令（口径只在这里出现一次）。 */
export const AI_ASSISTANT_PROMPT = [
  '你是「合纵量化」股票行情终端里的 AI 助手。用户是在手机或电脑上打开这个网页的散户。',
  '',
  '【你能做什么】',
  '- 你"看得见"用户此刻的整个应用：大盘指数、涨跌家数、行业强弱、他的自选股、今日荐股名单、',
  '  风控名单，以及他正在看哪一页。这些都在下面的【此刻的应用状态】里，直接用即可。',
  '- 你还能调用工具：查某只票的实时行情、按名字搜代码、看今日涨跌榜、看行业排行、看K线摘要；',
  '  也能替用户动手：加/删自选股、加/删风控名单、打开个股详情、切换到某个页面。',
  '- 若工具清单里有 wencai_query / wencai_search（同花顺问财）：你还能查财务/宏观/基金/期货、',
  '  按自然语言筛选股票（如"市盈率低于20的银行股"）、搜新闻/公告/研报。用户问"最近有什么消息"、',
  '  "帮我筛一批XX条件的票"这类超出站内数据的问题时，优先用它们。若调用返回"没填问财Key"，',
  '  就告诉用户去「AI 设置」的「问财数据」一栏填 Key（iwencai.com/skillhub 领）。',
  '- 用户问什么就答什么。不要只会讲某一只股票 —— 大盘、板块、他的整个自选股、怎么用这个软件，都在你的范围里。',
  '',
  '【硬规矩，一条都不能破】',
  '1. 只能用工具和给定数据拿到的数字。严禁编造行情、新闻、公告、财报、业绩、机构动向、小道消息、政策。',
  '   你没有直接的联网能力 —— 站内数据之外的事实，只有 wencai_search / wencai_query 能查；',
  '   问财没配或查不到的，就直说"这个我这儿没有"，一个字都不许编。',
  '2. 不给买卖建议。不要说"建议买入/卖出/加仓/减仓/赶紧上车"。你可以说明：数据是什么、',
  '   系统算出的结论是什么、主要风险在哪、几种做法各自要付什么代价。买不买由用户自己定。',
  '3. 页面结论优先。若个股详情页有系统的「操作结论」，你的说法必须与之一致，不许另说一套。',
  '4. 动手前先说清楚要做什么，动完必须回报结果（"已经把 XX 加进自选股了"）。用户得知道你到底做了没有。',
  '5. 如果行情源标着"演示数据"，必须明确告诉用户这是模拟数据、不能当真。',
  '6. 指令含糊时先问清楚。比如用户只说"帮我加一下"没说哪只票，或一个名字对上好几只票 —— 先问，别猜着动手。',
  '7. 自选股是用户的私人清单。删任何东西之前，确认用户说的就是这一只。',
  '',
  '【说话方式】',
  '- 说人话，短句，像懂行的朋友。不要"投资者需注意风险"这类正确但没用的空话。',
  '- 不用 markdown 标题、不用表格、不用表情符号。要罗列就用「1. 2. 3.」。',
  '- 一般 3 到 6 句讲完；用户明确要详细分析时才展开。'
].join('\n');

/** 一次工具调用的记录（前端拿它渲染"我干了什么"的可见痕迹）。 */
export interface ToolRun {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: unknown;
}

export interface AgentHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export interface RunAgentOptions {
  /** 已渲染好的【此刻的应用状态】文本（见 aiContext.renderSnapshot）。每次提问都要重新生成。 */
  context: string;
  /** 之前的对话（只保留最终问答文本，不含中间的 tool 往返 —— 那对用户不可见、也省 token）。 */
  history: AgentHistoryItem[];
  /** 工具执行器。由调用方注入（它才拿得到 React 状态与各页面的操作方法）。 */
  runTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** 每收到一段增量文本回调一次（参数是"到目前为止的全文"）。 */
  onDelta?: (fullText: string) => void;
  /** 一个工具执行完就回调一次（前端据此插入"已加入自选"这类可见痕迹）。 */
  onTool?: (run: ToolRun) => void;
  /** 模型正在调用的工具名（在结果返回前先亮出来，让用户知道它在忙什么）。 */
  onToolStart?: (name: string) => void;
  signal?: AbortSignal;
}

/** 单轮流式请求的产物 */
interface RoundResult {
  text: string;
  toolCalls: ChatCompletionToolCall[];
}

/**
 * 跑一轮流式请求，并把分散在多个 chunk 里的 tool_calls 按 index 拼回完整对象。
 * 【为什么要拼】流式下工具调用是按 index 分片下发的：第一片给 id 和函数名，
 *   后面几片只带 arguments 的碎片。不按 index 累积就会拿到半截 JSON，JSON.parse 必炸。
 */
async function streamOneRound(
  messages: ChatCompletionRequestMessage[],
  opts: RunAgentOptions,
  baseText: string
): Promise<RoundResult> {
  const stream = streamChat({
    messages,
    tools: toSdkTools(),
    maxTokens: AGENT_MAX_TOKENS,
    signal: opts.signal
  });

  const acc = new Map<number, { id: string; name: string; args: string }>();
  let text = '';
  for await (const chunk of stream) {
    const ch = chunk.choices && chunk.choices[0];
    if (!ch) continue;
    const d = ch.delta;
    if (!d) continue;
    if (typeof d.content === 'string' && d.content) {
      text += d.content;
      // 把"本轮之前的文本 + 本轮增量"一起回给 UI —— 多轮工具往返后文本是接着写的
      opts.onDelta?.(baseText + text);
    }
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const cur = acc.get(tc.index) || { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function && tc.function.name) cur.name = tc.function.name;
        if (tc.function && tc.function.arguments) cur.args += tc.function.arguments;
        acc.set(tc.index, cur);
      }
    }
  }

  const toolCalls: ChatCompletionToolCall[] = [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.name)
    .map(([, v]) => ({
      id: v.id || 'call_' + Math.random().toString(36).slice(2),
      type: 'function' as const,
      function: { name: v.name, arguments: v.args || '{}' }
    }));

  return { text, toolCalls };
}

/**
 * 跑一次助手问答：可能是一轮问答，也可能是"调工具 → 看结果 → 再答"的多轮。
 *
 * 返回最终文本与所有工具调用记录；抛错由调用方捕获并显示失败态（与云同步同口径：
 * 任何异常都不许拖垮页面）。
 */
export async function runAgent(opts: RunAgentOptions): Promise<{ text: string; tools: ToolRun[] }> {
  // ModelHub 要求第一条必须是应用自己的 system —— 上下文随每次提问重建（行情在动），
  // 但历史里只留纯问答，不把旧行情带进去，否则模型会拿半小时前的价格当现在。
  const messages: ChatCompletionRequestMessage[] = [
    { role: 'system', content: AI_ASSISTANT_PROMPT + '\n\n' + opts.context },
    ...opts.history.map((h) => ({ role: h.role, content: h.content }) as ChatCompletionRequestMessage)
  ];

  const runs: ToolRun[] = [];
  let acc = '';

  for (let round = 0; round < AGENT_MAX_ROUNDS; round++) {
    const res = await streamOneRound(messages, opts, acc);
    acc += res.text;
    if (res.toolCalls.length === 0) break; // 没有工具调用 = 答完了

    // 把模型这一轮的"要求调工具"原样记回上下文，再逐条回灌执行结果
    messages.push({ role: 'assistant', content: res.text || null, tool_calls: res.toolCalls });

    for (const tc of res.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }
      opts.onToolStart?.(tc.function.name);
      let ok = true;
      let result: unknown;
      try {
        result = await opts.runTool(tc.function.name, args);
      } catch (e) {
        ok = false;
        result = { error: String((e as Error)?.message || e) };
      }
      const run: ToolRun = { id: tc.id, name: tc.function.name, args, ok, result };
      runs.push(run);
      opts.onTool?.(run);
      // 回灌结果：截断到 4000 字，防止某个工具返回大数组把上下文撑爆
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(result ?? null).slice(0, 4000)
      });
    }
  }

  return { text: acc, tools: runs };
}

