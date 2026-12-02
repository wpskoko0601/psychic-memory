// 行情状态诊断面板 —— 点顶部徽章弹出来（2026-10-08 加）
//
// 【为什么必须有】用户反复反馈"还是显示演示数据"，而我上一版把失败原因塞在
//   一个 title 提示里 —— **手机上根本没有 hover，等于原因永远看不到**。
//   用户只能看到四个字「演示数据」，既不知道为什么、也不知道会不会自己好、更不能重试。
//   这里把三件事摊开：现在什么状态 / 哪条线挂了 / 我现在能做什么。
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMarket } from '../../data/store';
import { quoteDiag } from '../../data/api';
import { fmtDateTime } from '../../utils/format';
import { LocalBackupBar } from '../common/LocalBackupBar';

const LINE_TEXT: Record<string, string> = {
  ok: '正常',
  bad: '失败',
  unknown: '还没用过（刚打开页面）'
};

export function MarketStatusPanel({ onClose }: { onClose: () => void }) {
  const market = useMarket();
  const [busy, setBusy] = useState(false);
  const [stamp, setStamp] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const retry = useCallback(() => {
    setBusy(true);
    market.refresh(true);
    setStamp(fmtDateTime(new Date()));
    window.setTimeout(() => setBusy(false), 1500);
  }, [market]);

  const d = quoteDiag();
  /*⚠️ 2026-10-10：原先这里有 `isMock` 分支，专门解释「现在看的是模拟值」。
   * 演示数据模式已整体删除 ⇒ 行情失败就是失败，页面不显示任何编造的数据。
   * 失败信息由下方的线路诊断承担。*/
  const isErr = market.status === 'error';

  const panel = (
    <>
      <div className="ms-mask" onClick={onClose} />
      <div className="ms-card" role="dialog" aria-label="行情状态">
        <div className="ms-head">
          <b>{isErr ? '实时行情不可用' : '行情线路状态'}</b>
          <button className="ai-x" type="button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="ms-body">
          {isErr && (
            <p className="ms-lead">
              本页<strong>没有显示任何模拟数据</strong>（演示模式已于 2026-10-10 移除）。
              现在行情取不到就是空的，原因在下面 —— 它会每 5 秒自动重试一次，
              好了会自己翻回「实时行情」，不用一直等在这里。
            </p>
          )}

          <div className="ms-row">
            <span>取行情走的是</span>
            <b>{d.relayPossible ? '本站后端中转（推荐，稳定）' : '浏览器直连（本地打开的单文件）'}</b>
          </div>
          <div className="ms-row">
            <span>中转线路</span>
            <b className={d.relay === 'bad' ? 'bad' : ''}>{LINE_TEXT[d.relay] || d.relay}</b>
          </div>
          <div className="ms-row">
            <span>直连线路</span>
            <b className={d.direct === 'bad' ? 'bad' : ''}>{LINE_TEXT[d.direct] || d.direct}</b>
          </div>
          <div className="ms-row">
            <span>最后刷新</span>
            <b>{fmtDateTime(market.updatedAt)}</b>
          </div>

          {(market.error || d.lastError) && (
            <div className="ms-err">
              <span>具体报错</span>
              <code>{market.error || d.lastError}</code>
            </div>
          )}
          {stamp && <div className="ms-stamp">刚点过一次重试（{stamp}）</div>}

          <div className="ms-actions">
            <button className="btn btn-sm btn-primary" type="button" onClick={retry} disabled={busy}>
              {busy ? '正在重试…' : '立刻重试'}
            </button>
            <button className="btn btn-sm" type="button" onClick={onClose}>
              知道了
            </button>
          </div>
          <LocalBackupBar compact />
        </div>
      </div>
    </>
  );

  return typeof document !== 'undefined' ? createPortal(panel, document.body) : panel;
}
