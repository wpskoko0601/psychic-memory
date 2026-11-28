/**
 * 每日体检面板（任务卡 102）—— 状态板健康格上的「今日体检 🟢 15:32」入口 + 当日报告。
 *
 * 【红线 · 卡面写死】
 *   ① **只读展示**：本组件只读 `src/data/healthDaily.ts`（构建期由 scripts/health-daily.mjs 生成），
 *      不写任何 localStorage、不发请求、不参与任何业务计算 —— 体检数据不进管线（E13）。
 *   ② **挂了不许白屏**：数据缺失 / 结构不对 / 渲染抛错，一律退化成「体检缺席」一行字，
 *      并且明确写出原因。假装全绿比不显示更坏。
 *
 * 【为什么报告放弹层而不是新开一页】
 *   导航格已经冻结（卡101 闭环版 10 格），再开一页就是第 11 格；报告是"点开看一眼"的东西，
 *   不是一个业务页签，弹层正合适。
 */
import { useEffect, useState } from 'react';
import { HEALTH_HISTORY, HEALTH_LATEST, type HealthDay } from '../../data/healthDaily';

const ICON: Record<string, string> = { green: '🟢', yellow: '🟡', orange: '🟠', red: '🔴', absent: '⚪' };
const LEVEL_TEXT: Record<string, string> = { green: '全绿', yellow: '小病', orange: '中病', red: '大病', absent: '缺席' };
const LAYER_NAME: Record<number, string> = {
  0: '体检自身',
  1: '一层 · 内部引擎',
  2: '二层 · 中间管线',
  3: '三层面子'
};

function todayStr(): string {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 数据兜底：任何异常都返回 null（调用方显示「体检缺席」） */
function safeLatest(): HealthDay | null {
  try {
    if (!HEALTH_LATEST || typeof HEALTH_LATEST !== 'object') return null;
    if (!HEALTH_LATEST.date || !Array.isArray(HEALTH_LATEST.checks)) return null;
    return HEALTH_LATEST;
  } catch {
    return null;
  }
}

export function HealthCheckChip() {
  const [open, setOpen] = useState(false);
  const d = safeLatest();
  const stale = !d || d.date !== todayStr();
  const lvl = d && !stale ? d.level : 'absent';
  const text = !d ? '体检缺席' : stale ? '今日未跑 · 最近 ' + d.date.slice(5) : d.time;
  return (
    <>
      <button
        className={'hd-chip hd-chip-' + lvl}
        onClick={() => setOpen(true)}
        title={d ? '点开看 ' + d.date + ' 的体检报告（' + d.score + ' 分）' : '今天还没有体检报告'}
      >
        今日体检 {ICON[lvl] || '⚪'} {text}
      </button>
      {open && <HealthDailyModal onClose={() => setOpen(false)} />}
    </>
  );
}

function HealthDailyModal({ onClose }: { onClose: () => void }) {
  const d = safeLatest();
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', h);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', h);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  let body: JSX.Element;
  try {
    body = d ? <ReportBody d={d} /> : <Absent />;
  } catch (e) {
    body = <Absent reason={e instanceof Error ? e.message : String(e)} />;
  }

  return (
    <div className="hd-mask" role="dialog" aria-modal="true" aria-label="每日体检报告" onClick={onClose}>
      <div className="hd-modal" onClick={(e) => e.stopPropagation()}>
        <header className="hd-head">
          <b>每日体检</b>
          {d && (
            <>
              <span className={'hd-badge hd-b-' + d.level}>
                {ICON[d.level]} {LEVEL_TEXT[d.level] || d.level}
              </span>
              <span className="hd-head-meta">
                {d.date} {d.time} · 总分 <b>{d.score}</b>
              </span>
            </>
          )}
          <button className="hd-x" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </header>
        <div className="hd-body">{body}</div>
        <footer className="hd-foot">
          只读展示：体检数据不进任何业务管线；自动修仅限展示层（文案 / 样式 / 折叠态 / 重试），
          数据重算与判据调整一律只报不修，处置永远是人。
        </footer>
      </div>
    </div>
  );
}

function ReportBody({ d }: { d: HealthDay }) {
  const counts = d.counts || { green: 0, yellow: 0, orange: 0, red: 0 };
  const layers = [1, 2, 3].filter((n) => d.checks.some((c) => c.layer === n));
  return (
    <>
      {/* 同日跑挂过一次时留的痕：读数仍是成功那份，但失败必须被看见（不许用缺席覆盖成功） */}
      {d.absentNote && <div className="hd-absent-note">⚠️ {d.absentNote}</div>}
      <div className="hd-score-row">
        <div className={'hd-score hd-t-' + d.level}>{d.score}</div>
        <div className="hd-counts">
          <span>🟢 {counts.green || 0}</span>
          <span>🟡 {counts.yellow || 0}</span>
          <span>🟠 {counts.orange || 0}</span>
          <span>🔴 {counts.red || 0}</span>
        </div>
      </div>

      {layers.map((n) => {
        const rows = d.checks.filter((c) => c.layer === n);
        return (
          <section className="hd-sec" key={n}>
            <h4>
              {LAYER_NAME[n]} <em>{rows.length} 项</em>
            </h4>
            {rows.map((c) => (
              <div className={'hd-row hd-t-' + c.level} key={c.id}>
                <span className="hd-dot" />
                <span className="hd-id">{c.id}</span>
                <span className="hd-name">{c.name}</span>
                <span className="hd-detail">{c.detail}</span>
              </div>
            ))}
          </section>
        );
      })}

      <section className="hd-sec">
        <h4>
          自动修复记录 <em>{d.fixes.length} 条</em>
        </h4>
        {d.fixes.length ? (
          d.fixes.map((f, i) => (
            <div className="hd-fix" key={i}>
              <span className="hd-fix-at">{f.at}</span>
              <span>{f.what}</span>
              <i>{f.result}</i>
            </div>
          ))
        ) : (
          <div className="hd-empty">今天没有需要自动修的展示层问题。</div>
        )}
      </section>

      {d.shots.length > 0 && (
        <section className="hd-sec">
          <h4>
            截图存档 <em>{d.shots.length} 张</em>
          </h4>
          <div className="hd-shots">
            {d.shots.map((s) => (
              <figure key={s.key}>
                <img src={s.thumb} alt={s.label} loading="lazy" />
                <figcaption>{s.label}</figcaption>
              </figure>
            ))}
          </div>
          <div className="hd-note">此处为缩略图，点开看大图</div>
        </section>
      )}

      <section className="hd-sec">
        <h4>
          近 30 日 <em>{HEALTH_HISTORY.length} 天</em>
        </h4>
        <div className="hd-hist">
          {HEALTH_HISTORY.map((h) => (
            <div className="hd-hist-row" key={h.date}>
              <span className="hd-h-date">{h.date}</span>
              <span className="hd-h-lv">{ICON[h.level] || '⚪'}</span>
              <span className="hd-h-score">{h.score}</span>
              <span className="hd-h-cnt">
                黄{h.counts.yellow || 0} 橙{h.counts.orange || 0} 红{h.counts.red || 0}
                {h.fixes ? ' · 修' + h.fixes : ''}
              </span>
              <span className="hd-h-bad">{h.bad.length ? h.bad.map((b) => b.name).slice(0, 2).join('、') : '无异常'}</span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

function Absent({ reason }: { reason?: string }) {
  return (
    <div className="hd-absent">
      <b>体检缺席</b>
      <p>{reason ? '渲染/数据异常：' + reason : '今天还没有跑体检，或体检产物没进构建。'}</p>
      <p className="hd-note">跑一次：node scripts/health-daily.mjs → node scripts/build-ready.mjs。</p>
    </div>
  );
}
