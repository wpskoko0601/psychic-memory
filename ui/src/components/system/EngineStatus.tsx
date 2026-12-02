/**
 * src/components/EngineStatus.tsx ——「引擎状态指示器 + 诊断浮层」（卡103 · P0 + 交互升级）
 *
 * 【它只做一件事】把 `engine/state.json` 的读数摊开给人看，**自己不算任何业务数字**。
 *   页面零重算（方案 I1）：这里连“今天该跑没跑”都不自己推 —— 引擎在 state.json 里已经算好
 *   `state: ok|due|absent|error|planned|n/a`，页面只负责把它们翻译成人话和颜色。
 *   默认保留右下角紧凑圆点（.eng-pip）；点击圆点可展开完整作业账单（移动端和键盘也可用）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fmtSmart } from '../../utils/format';
import { beijingParts } from '../../utils/tradingCalendar';
import {
  engineJobStateMeta,
  enginePhaseLabel,
  type EngineJobStatusKind
} from '../../utils/pickDisplay';

type JobState = {
  title: string;
  state: EngineJobStatusKind;
  due: string;
  stage?: string;
  lastOkDate?: string | null;
  digest?: string;
  reason?: string;
};
type EngineState = {
  v: number;
  generatedAt: string;
  engine: {
    alive: boolean;
    pid?: number;
    heartbeatAt?: string | null;
    rssMB?: number | null;
    budgetMB?: number;
    version?: string;
  };
  calendar: { date: string; tradingDay: boolean | null; phase: string };
  jobs: Record<string, JobState>;
  sync?: { ok: boolean; at: string; syncedAt?: string | null; failed?: { target: string; err: string }[] };
};

const STALE_MS = 2 * 60 * 1000;

function hhmm(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const { hour, minute } = beijingParts(d);
  return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
}
function md(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const { month, date } = beijingParts(d);
  return String(month).padStart(2, '0') + '-' + String(date).padStart(2, '0');
}

export function EngineStatus() {
  const [st, setSt] = useState<EngineState | null>(null);
  const [mode, setMode] = useState<'loading' | 'live' | 'offline'>('loading');
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const alive = useRef(true);
  const pipRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      /* 相对路径：本地 8090 / 线上静态站都同源；cache-buster 防代理把旧 state 缓存住 */
      const r = await fetch('engine/state.json?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = (await r.json()) as EngineState;
      if (!j || typeof j.generatedAt !== 'string' || !j.jobs) throw new Error('state.json 结构不全');
      if (!alive.current) return;
      setSt(j);
      setMode('live');
    } catch {
      if (!alive.current) return;
      setMode('offline');
    } finally {
      if (alive.current) setRefreshedAt(Date.now());
      if (manual && alive.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load(false);
    /* 只有页面可见时才轮询：后台标签页每秒算一次心跳没有意义 */
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void load(false);
    }, 60000);
    return () => {
      alive.current = false;
      clearInterval(id);
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target) || pipRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  if (mode === 'loading') return null;

  const offline = mode === 'offline' || !st;
  const beatAge = !offline && st.engine.heartbeatAt ? Date.now() - Date.parse(st.engine.heartbeatAt) : Infinity;
  const dead = !offline && beatAge > STALE_MS;
  const entries = !offline ? Object.entries(st.jobs) : [];
  const bad = entries.filter(([, j]) => j.state === 'absent' || j.state === 'error');
  const planned = entries.filter(([, j]) => j.state === 'planned').length;
  const done = entries.filter(([, j]) => j.state === 'ok').length;

  let pipCls = 'eng-pip eng-pip-ok';
  let ariaLabel = '引擎状态：正常（点击查看作业详情）';
  let titleText = '';

  if (offline) {
    pipCls = 'eng-pip eng-pip-off';
    ariaLabel = '引擎状态：未连接（点击查看说明）';
    titleText =
      '引擎未连接（只读快照）：读不到 engine/state.json —— 可能是服务刚启动、首次部署，或引擎尚未就绪。行情与本地数据照常可用。';
  } else if (dead || bad.length) {
    pipCls = 'eng-pip eng-pip-bad';
    const head = dead ? '引擎已停 · 最后心跳 ' + hhmm(st.engine.heartbeatAt) : '引擎缺席 · ' + bad.length + ' 项没跑';
    const list = bad
      .slice(0, 3)
      .map(([, j]) => j.title + '（应 ' + j.due + ' · 最后成功 ' + (j.lastOkDate ? md(j.lastOkDate) : '从未') + '）')
      .join('；');
    ariaLabel = '引擎状态：' + head + '（点击查看详情）';
    titleText =
      head +
      (list ? '：' + list : '') +
      ' · state.json 生成于 ' +
      st.generatedAt +
      (dead ? '（此后无心跳，读数已停止更新）' : '');
  } else {
    titleText =
      '引擎在跑' +
      (st.engine.pid ? '（pid ' + st.engine.pid + '）' : '') +
      ' · 今日已跑 ' +
      done +
      ' 项' +
      (planned > 0 ? ' · ' + planned + ' 项待接入' : '') +
      ' · 读数生成 ' +
      hhmm(st.generatedAt);
  }

  const popover = open
    ? createPortal(
        <div
          ref={popRef}
          className="eng-pop"
          role="dialog"
          aria-label="引擎自动化调度状态"
        >
          <div className="eng-pop-head">
            <span className="eng-pop-title">
              <span
                className={
                  'eng-pop-led ' + (offline ? 'off' : dead || bad.length ? 'bad' : 'ok')
                }
              />
              {offline ? '引擎未连接' : dead ? '引擎心跳滞后' : bad.length ? '引擎存在异常项' : '自动调度运行中'}
            </span>
            <span className="eng-pop-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={refreshing}
                onClick={() => void load(true)}
              >
                {refreshing ? '刷新中…' : '刷新'}
              </button>
              <button
                type="button"
                className="eng-pop-close"
                aria-label="关闭引擎状态面板"
                onClick={() => setOpen(false)}
              >
                ✕
              </button>
            </span>
          </div>

          {offline ? (
            <div className="eng-pop-empty">
              当前未读取到 <code>engine/state.json</code>（服务刚启动时需约 6~10 秒生成首份状态）。行情看盘、自选与本地数据备份功能照常可用。
            </div>
          ) : (
            <>
              <div className="eng-pop-meta">
                <span>
                  {st.calendar?.date ? `北京日历 ${st.calendar.date} · ` : ''}
                  {st.calendar?.tradingDay === true ? '交易日' : st.calendar?.tradingDay === false ? '非交易日' : '日历未知'} ·{' '}
                  {enginePhaseLabel(st.calendar?.phase)}
                </span>
                <span>
                  {[
                    hhmm(st.engine.heartbeatAt) ? `心跳 ${hhmm(st.engine.heartbeatAt)}` : '',
                    hhmm(st.generatedAt) ? `快照 ${hhmm(st.generatedAt)}` : '',
                    refreshedAt ? `刷新于 ${fmtSmart(new Date(refreshedAt))}` : ''
                  ].filter(Boolean).join(' · ') || '暂无时间戳'}
                </span>
              </div>
              <div className="eng-pop-list">
                {entries.map(([id, job]) => {
                  const meta = engineJobStateMeta(job.state);
                  const note = job.reason || job.digest || (job.lastOkDate ? '上次成功 ' + md(job.lastOkDate) : '');
                  return (
                    <div key={id} className="eng-pop-row">
                      <div className="eng-pop-row-main">
                        <span className="eng-pop-job">{job.title}</span>
                        <span className="eng-pop-due">{job.due}</span>
                        <span className={'eng-pop-badge ' + meta.tone}>{meta.label}</span>
                      </div>
                      {note && <div className="eng-pop-note">{note}</div>}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>,
        document.body
      )
    : null;

  return (
    <>
      <button
        ref={pipRef}
        type="button"
        className={pipCls}
        aria-label={ariaLabel}
        aria-expanded={open}
        title={titleText}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="eng-pip-dot" />
      </button>
      {popover}
    </>
  );
}
