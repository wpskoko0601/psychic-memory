// 「AI 解读」面板（个股详情抽屉内）—— 把已算好的指标翻译成大白话
//
// 【定位】解释器，不是决策者。页面上的操作结论（买卖时机徽章）永远是唯一结论，
//   这里输出的每句话都必须与之一致。理由与禁令写在 src/lib/ai.ts 的文件头。
//
// 【登录门槛】站点内置才需要登录：LLM 消耗的是站点所有者的积分，而页面链接是公开的。
//   用户填了自己的密钥则**不卡登录**（花的是他自己的钱）。见 src/lib/aiProvider.ts。
//
// 【为什么不缓存结果】行情每秒在变，昨天（甚至一小时前）的解读对应的价格已经不同了。
//   缓存一份过期解读比不给更危险。只做"用户点了才算"的一次性解读。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { StockRow } from '../../types';
import { AI_SYSTEM_PROMPT, aiAvailable, aiSignedIn, askAi, buildUserPrompt, describeAiError } from '../../lib/ai';
import { AccountPanel } from '../portfolio/AccountPanel';
import { fmtDateTime } from '../../utils/format';
import { AiSettings } from './AiSettings';

type Phase = 'checking' | 'needLogin' | 'idle' | 'running' | 'done' | 'off';

export function AiAnalysis({ stock, facts }: { stock: StockRow; facts: string[] }) {
  const [phase, setPhase] = useState<Phase>('checking');
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  // 完成时间戳：B14 要求「重跑类」按钮必须留下会变的落款 ——
  // 用户得能分清"这段解读是刚跑的"还是"一小时前那次的"（行情每秒在变，这个区别很要紧）
  const [stamp, setStamp] = useState('');
  const [loginOpen, setLoginOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // 判断可用性与登录态（云不可用 → 整块不出现，不摆一个用不了的面板）
  const check = useCallback(async () => {
    if (!aiAvailable()) {
      setPhase('off');
      return;
    }
    /* 【2026-10-09 巡视员察出·与 AiAssistant 同一口径】网络异常时 isSignedIn() 可能长时间
     *  不 resolve，按钮会永远停在「检查中…」且不可点 —— 用户不知道是在等还是坏了。
     *  最多等 6 秒就给一个可操作的终态（判定未登录 → 露出"去登录 / 用自己的密钥"两条路）。 */
    let ok = false;
    try {
      ok = await Promise.race([
        aiSignedIn(),
        new Promise<boolean>((r) => window.setTimeout(() => r(false), 6000))
      ]);
    } catch {
      ok = false;
    }
    setPhase(ok ? 'idle' : 'needLogin');
  }, []);

  // 换股票 → 清空旧解读，重新判定身份（登录态可能在别处变化）
  useEffect(() => {
    abortRef.current?.abort();
    setText('');
    setErr('');
    setStamp('');
    setPhase('checking');
    void check();
  }, [stock.code, check]);

  // 卸载（关抽屉）→ 中断在途请求，别让结果写进已卸载的组件
  useEffect(() => () => abortRef.current?.abort(), []);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    setPhase(text ? 'done' : 'idle');
  }, [text]);

  const run = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setPhase('running');
    setText('');
    setErr('');
    try {
      const full = await askAi(
        [
          { role: 'system', content: AI_SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(facts) }
        ],
        { signal: ac.signal, onDelta: setText }
      );
      if (ac.signal.aborted) return;
      if (!full.trim()) {
        setPhase('idle');
        setErr('AI 没有返回内容，请重试');
        return;
      }
      setStamp(fmtDateTime(new Date()));
      setPhase('done');
    } catch (e) {
      if (ac.signal.aborted) return;
      setPhase('idle');
      setErr(describeAiError(e));
    }
  }, [facts]);

  // 云不可用：整块隐藏，不占位（项目口径：用不了的东西不摆出来当噪声）
  if (phase === 'off') return null;

  return (
    <div className="panel ai-panel" style={{ marginTop: 14 }}>
      <div className="ai-head">
        <h4 className="panel-title" style={{ margin: 0 }}>
          <span className="bar" />
          AI 解读
        </h4>
        {phase === 'running' ? (
          <div className="ai-head-right">
            <span className="ai-running">解读中…</span>
            <button className="btn btn-sm" onClick={stop}>
              停止
            </button>
          </div>
        ) : phase === 'done' ? (
          <button className="btn btn-sm" onClick={() => void run()}>
            重新解读
          </button>
        ) : (
          <button
            className="btn btn-sm btn-primary"
            onClick={() => void run()}
            disabled={phase !== 'idle'}
            title="把上面这些指标翻译成大白话"
          >
            {phase === 'checking' ? '检查中…' : '让 AI 看看'}
          </button>
        )}
      </div>

      {phase === 'needLogin' && (
        <div className="ai-hint">
          站点内置的 AI 需要先登录 —— 它走站点的算力，而链接是公开的，不设门槛等于谁拿到都能刷。
          <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-sm" onClick={() => setLoginOpen(true)}>
              去登录
            </button>
            <button className="btn btn-sm" onClick={() => setSettingsOpen(true)}>
              或用自己的密钥
            </button>
          </div>
        </div>
      )}

      {(phase === 'running' || phase === 'done') && (
        <div className="ai-body">
          {text}
          {phase === 'running' && <span className="ai-caret" />}
        </div>
      )}

      {err && <div className="ai-err">{err}</div>}

      {phase === 'idle' && !err && (
        <div className="ai-hint">
          让 AI 把上面的指标和结论串成一段人话。它只做解释，不会给出与页面结论相反的建议。
        </div>
      )}

      {(phase === 'running' || phase === 'done') && (
        <div className="ai-foot">
          {stamp ? '本次解读 ' + stamp + ' · ' : ''}AI 解读仅供参考，不构成投资建议
        </div>
      )}

      {loginOpen && (
        <AccountPanel
          onClose={() => {
            setLoginOpen(false);
            // 登录完成后重新判定，让按钮立刻可用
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
    </div>
  );
}
