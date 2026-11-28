// 全局 AI 助手面板 —— 能读全站数据，也能替用户动手
//
// 【它和个股解读的区别】个股解读只在个股抽屉里、只懂一只票；这里是全站级的：
//   用户可以问大盘、问板块、问"我自选股里哪只最强"，也可以说"把比亚迪加自选"。
//
// 【为什么要有「动作痕迹」】模型说"已经加好了"不等于真加好了。每条工具调用的结果
//   都会作为一条可见的痕迹贴在回复里（✅ / ⚠️），用户一眼能核对 —— 这是项目一贯的
//   "重跑类动作必须留下可见证据"纪律在这里的落地。
//
// 【为什么历史只留文本】工具往返的中间态对用户不可见，存下来只是烧 token。
//   发给模型的也只有最近 MAX_HISTORY 条，避免聊久了把上下文撑爆。
//
// 【登录门槛】站点内置才需要登录：LLM 走的是站点所有者的额度，而链接是公开的。
//   用户填了自己的密钥则**不卡登录** —— 花的是他自己的钱。见 src/lib/aiProvider.ts。
import { useCallback, useEffect, useRef, useState } from 'react';
import { aiAvailable, aiSignedIn, aiSource, describeAiError, runAgent, sourceLabel, type ToolRun, type AgentHistoryItem } from '../../lib/ai';
import { AccountPanel } from '../portfolio/AccountPanel';
import { AiSettings } from './AiSettings';

type Phase = 'checking' | 'needLogin' | 'ready' | 'off';

interface ActionTrace {
  label: string;
  ok: boolean;
}

interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** 这条回复里执行过的动作（只有 assistant 有） */
  actions?: ActionTrace[];
  ts: number;
}

const KEY = 'ss_ai_chat_v1';
const MAX_STORE = 30; // 本地最多留 30 条（约 15 轮）
const MAX_HISTORY = 12; // 发给模型的最近 12 条

/** 工具名 → 进行中的中文说法（在结果回来之前先亮出来，用户知道它在忙什么） */
const TOOL_LABEL: Record<string, string> = {
  get_stock_quote: '正在查行情',
  search_stock: '正在搜代码',
  get_top_movers: '正在看涨跌榜',
  get_industry_ranking: '正在看板块排行',
  get_kline_summary: '正在看K线',
  wencai_query: '正在问财查询',
  wencai_search: '正在搜新闻研报',
  add_to_watchlist: '正在加入自选股',
  remove_from_watchlist: '正在移出自选股',
  add_to_risk_list: '正在加入风控名单',
  remove_from_risk_list: '正在移出风控名单',
  open_stock: '正在打开个股页',
  switch_tab: '正在切换页面'
};

/** 空状态时的示例问题：一上来就让人看懂"它能管很多方面"，而不是只有个股 */
const SAMPLES = [
  '今天大盘怎么样？',
  '自选股里哪只最强、哪只最弱？',
  '现在哪些板块领涨？',
  '把 比亚迪 加进自选股'
];

function loadChat(): ChatMsg[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter(
      (m): m is ChatMsg =>
        m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string'
    );
  } catch {
    return [];
  }
}

function saveChat(list: ChatMsg[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX_STORE)));
  } catch {
    /* 隐私模式静默 */
  }
}

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/** 把一次工具调用翻译成用户看得懂的一行痕迹 */
function traceOf(r: ToolRun): ActionTrace {
  const res = r.result as { done?: unknown } | null;
  const label =
    res && typeof res.done === 'string' && res.done
      ? res.done
      : (r.ok ? '已完成操作' : '操作没成功');
  return { label, ok: r.ok };
}

export function AiAssistant({
  onClose,
  buildContext,
  runTool
}: {
  onClose: () => void;
  /** 每次提问时现算的应用状态文本（行情在变，不能缓存） */
  buildContext: () => string;
  /** 工具执行器：由 App 注入（只有它拿得到各页面的状态与操作方法） */
  runTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}) {
  const [phase, setPhase] = useState<Phase>('checking');
  const [msgs, setMsgs] = useState<ChatMsg[]>(() => loadChat());
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState('');
  const [busyTool, setBusyTool] = useState('');
  const [err, setErr] = useState('');
  const [loginOpen, setLoginOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 当前 AI 来源（own = 用户自己的密钥；site = 站点内置）—— 顶栏要如实回显 */
  const [source, setSource] = useState<'own' | 'site'>(() => aiSource());
  /** 顶栏那行字的**人类说法**，直接取自 sourceLabel()：与 describeAiError 的错误提示
   *  共用同一处口径。上一版这里是另写的一份硬编码字符串，注释却宣称"共用 sourceLabel"——
   *  注释与实现不符（巡视员 2026-10-09 察出）。现在真的复用同一个函数，
   *  以后改口径只改 ai.ts 一处，提示与回显不会再打架。 */
  const [lineText, setLineText] = useState<string>(() => sourceLabel());
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const check = useCallback(async () => {
    setSource(aiSource());
    setLineText(sourceLabel());
    if (!aiAvailable()) {
      setPhase('off');
      return;
    }
    /* 加超时兜底：网络异常时 isSignedIn() 可能长时间不 resolve，界面会永远停在
     * 「检查登录状态…」——用户点不动、也不知道为什么。最多等 6 秒就给一个可操作的终态。 */
    let signed = false;
    try {
      signed = await Promise.race([
        aiSignedIn(),
        new Promise<boolean>((r) => window.setTimeout(() => r(false), 6000))
      ]);
    } catch {
      signed = false;
    }
    setPhase(signed ? 'ready' : 'needLogin');
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // 新消息/流式增量都滚到底，别让用户手动往下拖
  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs, streaming, busyTool]);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || runningRef.current || phase !== 'ready') return;

      const userMsg: ChatMsg = { id: newId(), role: 'user', text, ts: Date.now() };
      const base = [...msgs, userMsg];
      setMsgs(base);
      setInput('');
      setErr('');
      setStreaming('');
      setBusyTool('');
      runningRef.current = true;

      const ac = new AbortController();
      abortRef.current = ac;
      const actions: ActionTrace[] = [];

      try {
        const history: AgentHistoryItem[] = base
          .slice(-MAX_HISTORY)
          .map((m) => ({ role: m.role, content: m.text }));

        const out = await runAgent({
          context: buildContext(),
          history,
          runTool,
          signal: ac.signal,
          onDelta: setStreaming,
          onToolStart: (n) => setBusyTool(TOOL_LABEL[n] || '正在处理'),
          onTool: (r) => {
            setBusyTool('');
            actions.push(traceOf(r));
          }
        });
        if (ac.signal.aborted) return;

        const finalText = out.text.trim();
        if (!finalText && actions.length === 0) {
          setErr('AI 没有返回内容，请再说一次');
          return;
        }
        setMsgs((m) => {
          const next: ChatMsg[] = [
            ...m,
            { id: newId(), role: 'assistant', text: finalText, actions: actions.slice(), ts: Date.now() }
          ];
          saveChat(next);
          return next;
        });
      } catch (e) {
        if (ac.signal.aborted) return;
        setErr(describeAiError(e));
      } finally {
        setStreaming('');
        setBusyTool('');
        runningRef.current = false;
        abortRef.current = null;
      }
    },
    [msgs, phase, buildContext, runTool]
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    runningRef.current = false;
    setStreaming('');
    setBusyTool('');
  }, []);

  const clearChat = useCallback(() => {
    abortRef.current?.abort();
    runningRef.current = false;
    setMsgs([]);
    setStreaming('');
    setBusyTool('');
    setErr('');
    saveChat([]);
  }, []);

  const running = streaming !== '' || busyTool !== '';

  return (
    <>
      <div className="ai-mask" onClick={onClose} />
      <aside className="ai-drawer" role="dialog" aria-label="AI 助手">
        <div className="ai-drawer-head">
          <div className="ai-drawer-title">
            <b>AI 助手</b>
            {/* 来源常驻回显：用户必须随时看得见"这一枪打的是哪条线、花谁的钱"。
                原来只在自有密钥时才显示 —— 走站点内置时一个字都没有，
                用户遇到「充额度」提示完全无从判断是谁的额度（2026-10-08 用户报的故障）。
                文案取自 sourceLabel()，与错误提示同源。 */}
            <span className="ai-drawer-sub">{lineText}</span>
          </div>
          <div className="ai-drawer-acts">
            {msgs.length > 0 && (
              <button className="btn btn-sm" onClick={clearChat} type="button">
                新对话
              </button>
            )}
            <button className="btn btn-sm" onClick={() => setSettingsOpen(true)} type="button">
              AI 设置
            </button>
            <button className="ai-x" onClick={onClose} type="button" aria-label="关闭">
              ×
            </button>
          </div>
        </div>

        <div className="ai-thread" ref={threadRef}>
          {/* checking 也必须有个说法：否则抽屉里一片空白、输入框点不动，
              用户不知道是在等还是在坏（巡视员 2026-10-08 指出这个状态没有 UI 分支）。 */}
          {phase === 'checking' && <div className="ai-note">正在准备…</div>}

          {phase === 'off' && (
            <div className="ai-note">
              站点内置的 AI 服务不可用。
              <div style={{ marginTop: 10 }}>
                <button className="btn btn-sm btn-primary" onClick={() => setSettingsOpen(true)} type="button">
                  填我自己的密钥
                </button>
              </div>
            </div>
          )}

          {phase === 'needLogin' && (
            <div className="ai-note">
              站点内置的 AI 需要先登录 —— 它走站点的算力，而链接是公开的，不设门槛等于谁拿到都能刷。
              <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button className="btn btn-sm btn-primary" onClick={() => setLoginOpen(true)} type="button">
                  去登录
                </button>
                <button className="btn btn-sm" onClick={() => setSettingsOpen(true)} type="button">
                  或用自己的密钥
                </button>
              </div>
            </div>
          )}

          {phase === 'ready' && msgs.length === 0 && !running && (
            <div className="ai-empty">
              <div className="ai-empty-hi">想问什么，直接说。</div>
              <div className="ai-empty-sub">
                我看得见此刻的大盘、板块、你的自选股和荐股名单；也能替你加自选、打开某只票、切页面。
              </div>
              <div className="ai-samples">
                {SAMPLES.map((s) => (
                  <button key={s} className="ai-sample" onClick={() => void send(s)} type="button">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          {msgs.map((m) => (
            <div key={m.id} className={'ai-msg ai-msg-' + m.role}>
              {m.role === 'assistant' && m.actions && m.actions.length > 0 && (
                <div className="ai-traces">
                  {m.actions.map((a, i) => (
                    <div key={i} className={'ai-trace ' + (a.ok ? 'ok' : 'bad')}>
                      {a.ok ? '✅ ' : '⚠️ '}
                      {a.label}
                    </div>
                  ))}
                </div>
              )}
              <div className="ai-bubble">{m.text}</div>
            </div>
          ))}

          {running && (
            <div className="ai-msg ai-msg-assistant">
              {busyTool && <div className="ai-trace busy">{busyTool}…</div>}
              {streaming && (
                <div className="ai-bubble">
                  {streaming}
                  <span className="ai-caret" />
                </div>
              )}
              {!streaming && !busyTool && <div className="ai-trace busy">正在思考…</div>}
            </div>
          )}
        </div>

        {/* 【2026-10-08 移出来】错误提示原来渲染在 .ai-thread 这个可滚动容器里面：
            报错一多就被顶上去，用户不往上滚根本看不见 —— 那就是"点了没反应"。
            现在它固定在消息区与输入框之间，永远可见。 */}
        {err && <div className="ai-err">{err}</div>}

        <div className="ai-composer">
          <textarea
            ref={inputRef}
            className="ai-input"
            rows={1}
            placeholder={
              phase === 'ready'
                ? '问点什么，或让我替你操作…'
                : phase === 'checking'
                  ? '正在检查登录状态…'
                  : phase === 'off'
                    ? 'AI 不可用：去「AI 设置」填自己的密钥'
                    : '登录后才能提问；也可在「AI 设置」用自有密钥'
            }
            value={input}
            disabled={phase !== 'ready'}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          {running ? (
            <button className="btn btn-sm" onClick={stop} type="button">
              停止
            </button>
          ) : (
            <button
              className="btn btn-sm btn-primary"
              onClick={() => void send(input)}
              disabled={phase !== 'ready' || !input.trim()}
              type="button"
            >
              发送
            </button>
          )}
        </div>
        <div className="ai-foot-note">
          {source === 'own'
            ? '用你自己的模型密钥 · 数字取自页面，不构成投资建议'
            : 'AI 的回答来自云端模型，数字取自页面，不构成投资建议'}
        </div>
      </aside>

      {loginOpen && (
        <AccountPanel
          onClose={() => {
            setLoginOpen(false);
            void check();
          }}
        />
      )}

      {settingsOpen && (
        <AiSettings
          onClose={() => setSettingsOpen(false)}
          onSaved={() => {
            void check();
          }}
        />
      )}
    </>
  );
}
