// 条件警报面板（2026-12-01）：Header 铃铛 + 下拉面板。
// 规则增删 / 事件流 / 通知授权 / 手动评估。全部读 alertContext，不自持状态。
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useAlert } from './alertContext';
import { ALERT_KIND_LABEL, type AlertKind } from '../../utils/alertEngine';
import { fmtMdHm } from '../../utils/format';

const KINDS: { key: AlertKind; label: string; needsArg: boolean }[] = [
  { key: 'goldCross', label: 'MACD 金叉', needsArg: false },
  { key: 'deathCross', label: 'MACD 死叉', needsArg: false },
  { key: 'breakout20', label: '突破 20 日高', needsArg: false },
  { key: 'pctGt', label: '涨幅 ≥ x%', needsArg: true },
  { key: 'pctLt', label: '跌幅 ≤ x%', needsArg: true }
];

export function AlertBell({
  onOpen,
  bellRef,
  expanded
}: {
  onOpen: () => void;
  bellRef?: RefObject<HTMLButtonElement>;
  expanded?: boolean;
}) {
  const { events } = useAlert();
  const n = events.length;
  return (
    <button
      ref={bellRef}
      className="alert-bell"
      type="button"
      onClick={onOpen}
      aria-expanded={expanded}
      title="条件警报"
      aria-label={`条件警报${n > 0 ? `，${n} 条未读` : ''}`}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M3.5 11.5h9l-1.2-1.8V6.8a3.3 3.3 0 0 0-6.6 0v2.9l-1.2 1.8z" />
        <path d="M6.8 13.5a1.3 1.3 0 0 0 2.4 0" />
      </svg>
      {n > 0 && <span className="alert-bell__n">{n > 99 ? '99+' : n}</span>}
    </button>
  );
}

export function AlertCenter({
  onClose,
  triggerRef
}: {
  onClose: () => void;
  triggerRef?: RefObject<HTMLButtonElement>;
}) {
  const { rules, events, addRule, removeRule, clearEvents, evaluateNow, notificationAllowed, requestNotification, lastEvalDate } = useAlert();
  const [code, setCode] = useState('');
  const [kind, setKind] = useState<AlertKind>('goldCross');
  const [arg, setArg] = useState('5');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef?.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [onClose, triggerRef]);

  const cur = KINDS.find((k) => k.key === kind) ?? KINDS[0];

  const submit = () => {
    const c = code.trim();
    if (!/^\d{6}$/.test(c)) {
      setErr('代码要 6 位数字');
      return;
    }
    if (cur.needsArg) {
      const a = Number(arg);
      if (!Number.isFinite(a)) {
        setErr('阈值要是数字');
        return;
      }
    }
    setErr('');
    addRule({ code: c, kind, arg: cur.needsArg ? Number(arg) : undefined });
    setCode('');
  };

  const runEval = async () => {
    setBusy(true);
    try {
      await evaluateNow();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={panelRef} className="alert-panel" role="dialog" aria-label="条件警报">
      <div className="alert-panel__head">
        <span className="alert-panel__title">条件警报</span>
        <span className="alert-panel__meta">
          {lastEvalDate ? `上次评估 ${lastEvalDate}` : '未评估'} · 收盘后自动跑
        </span>
        <button className="alert-panel__close" type="button" onClick={onClose} aria-label="关闭">
          ×
        </button>
      </div>

      <div className="alert-panel__body">
        <section className="alert-sec">
          <h3 className="alert-sec__h">加规则</h3>
          <div className="alert-form">
            <input
              className="alert-input"
              type="text"
              inputMode="numeric"
              placeholder="代码"
              value={code}
              maxLength={6}
              onChange={(e) => setCode(e.target.value)}
              aria-label="股票代码"
            />
            <select className="alert-select" value={kind} onChange={(e) => setKind(e.target.value as AlertKind)} aria-label="条件类型">
              {KINDS.map((k) => (
                <option key={k.key} value={k.key}>
                  {k.label}
                </option>
              ))}
            </select>
            {cur.needsArg && (
              <input
                className="alert-input alert-input--n"
                type="text"
                inputMode="decimal"
                placeholder="%"
                value={arg}
                onChange={(e) => setArg(e.target.value)}
                aria-label="阈值"
              />
            )}
            <button className="btn btn-sm" type="button" onClick={submit}>
              添加
            </button>
          </div>
          {err && <p className="alert-err">{err}</p>}
        </section>

        <section className="alert-sec">
          <h3 className="alert-sec__h">
            规则 <span className="alert-sec__n">{rules.length}</span>
          </h3>
          {rules.length === 0 ? (
            <p className="alert-empty">还没有规则</p>
          ) : (
            <ul className="alert-rules">
              {rules.map((r) => (
                <li key={r.id} className="alert-rule">
                  <span className="alert-rule__code">{r.code}</span>
                  <span className="alert-rule__kind">
                    {ALERT_KIND_LABEL[r.kind]}
                    {typeof r.arg === 'number' ? ` ${r.arg}%` : ''}
                  </span>
                  <button className="alert-rule__x" type="button" onClick={() => removeRule(r.id)} aria-label={`删除 ${r.code} 规则`}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="alert-sec">
          <h3 className="alert-sec__h">
            事件 <span className="alert-sec__n">{events.length}</span>
            {events.length > 0 && (
              <button className="alert-sec__act" type="button" onClick={clearEvents}>
                清空
              </button>
            )}
          </h3>
          {events.length === 0 ? (
            <p className="alert-empty">暂无触发</p>
          ) : (
            <ul className="alert-events">
              {events.map((e) => (
                <li key={`${e.ruleId}@${e.barDate}`} className="alert-event">
                  <span className="alert-event__name">{e.name}</span>
                  <span className="alert-event__kind">{ALERT_KIND_LABEL[e.kind]}</span>
                  <span className="alert-event__detail">{e.detail}</span>
                  <span className="alert-event__time">{fmtMdHm(e.at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="alert-panel__foot">
        <button className="btn btn-sm" type="button" onClick={runEval} disabled={busy || rules.length === 0}>
          {busy ? '评估中…' : '现在评估'}
        </button>
        {typeof Notification !== 'undefined' && !notificationAllowed && (
          <button className="btn btn-sm" type="button" onClick={requestNotification}>
            开系统通知
          </button>
        )}
      </div>
    </div>
  );
}
