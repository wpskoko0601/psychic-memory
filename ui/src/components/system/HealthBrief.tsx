/**
 * 系统健康简报（任务卡 096「接管检测 · 三类探头」）—— 探头结论进看板。
 *
 * 【红线 · 卡面写死】**纯只读零写入**：本面板只读 `ss_recommend_logs` 与影子仓快照、
 *   拉日K复算，**不写任何 localStorage 键、不发任何写请求**。探头结论只展示，不驱动任何行为。
 * 【不做】自动降权 / 自动调参 / 自动切源 / 预测判断 —— 红黄只是"报给人看"，处置永远是人。
 *
 * 【三档】绿=正常 / 黄=注意 / 红=报警。判据全部在 `src/lib/healthProbes.ts`（`PROBE_FROZEN`），
 *   本文件只负责"取数 + 喂给探头 + 显示"，**不许自带第二套判据** —— 两套判据必然分叉。
 *
 * 【为什么要点名信号/数据源】卡面要求「标注哪个信号」「指名哪个源」：
 *   汇总成一个总胜率，会把好信号和坏信号平均掉，等于什么都没说。
 *
 * 【红色提醒的边界】纯前端静态页没有服务端推送通道；"推送"落地为：
 *   红色项在简报顶部**置顶横幅** + `console.warn`（供外部监控抓取）。
 *   真正的站外推送要账号体系/服务端定时任务，超出本卡"纯只读"边界，如实说明。
 *
 * 拆分（P2-4，2026-10-23）：取数/状态在 useHealthBrief，本文件只留展示。只搬不改。
 */
import { HealthCheckChip } from './HealthDailyPanel';
import type { ProbeRow } from '../../lib/healthProbes';
import { HEALTH_LEVEL_TEXT, PROBE_VERSION } from '../../lib/healthProbes';
import { PAPER_DISCLAIMER } from '../../lib/paperAccount';
import { useHealthBrief, type HealthSummary } from './useHealthBrief';
import type { HealthLevel } from '../../lib/healthProbes';

export type { HealthSummary } from './useHealthBrief';

const LEVEL_DOT: Record<HealthLevel, string> = {
  green: 'var(--hb-green)',
  yellow: 'var(--hb-yellow)',
  red: 'var(--hb-red)'
};

export function HealthBrief({
  active,
  compact = false,
  onSummary
}: {
  active: boolean;
  /** 状态板嵌入式（任务卡100）：全绿收一行、红灯自动展开、开发话术折叠 */
  compact?: boolean;
  onSummary?: (s: HealthSummary) => void;
}) {
  const { busy, err, report, asOf, nLogs, nTrades, level, reds, yellows, nRows } =
    useHealthBrief({ active, onSummary });

  const rowOf = (r: ProbeRow) => (
    <div className="hb-row" key={r.id}>
      <div className="hb-row-h">
        <span className="hb-dot sm" style={{ background: r.blind ? 'var(--text-faint)' : LEVEL_DOT[r.level] }} />
        <b>{r.label}</b>
        {r.blind && <span className="hb-blind">盲区</span>}
      </div>
      <div className={'hb-hl hb-t-' + r.level}>{r.headline}</div>
      {r.stats.length > 0 && (
        <div className="hb-stats">
          {r.stats.map((s) => (
            <span key={s.k}>
              {s.k} <b>{s.v}</b>
            </span>
          ))}
        </div>
      )}
      <div className="hb-detail">{r.detail}</div>
    </div>
  );

  /* ── 全量判据（两处共用：完整面板 / 紧凑态的「开发话术」折叠） ── */
  const grid =
    report === null ? (
      <div className="hb-idle">{busy ? '正在取数复算…' : '切到本页后自动体检。'}</div>
    ) : (
      <div className="hb-grid">
        {report.groups.map((g) => (
          <section className={'hb-card hb-edge-' + g.level} key={g.key}>
            <header className="hb-card-h">
              <span className="hb-dot" style={{ background: LEVEL_DOT[g.level] }} />
              <b>{g.label}</b>
              <em className={'hb-lv hb-t-' + g.level}>{HEALTH_LEVEL_TEXT[g.level]}</em>
            </header>
            <p className="hb-rule">{g.rule}</p>
            {g.rows.length > 0 ? g.rows.map(rowOf) : <div className="hb-idle">本组暂无可判定项。</div>}
            {g.note && <p className="hb-note">{g.note}</p>}
          </section>
        ))}
      </div>
    );

  /* ── 状态板三灯态（甲方 2026-10-24 工单改动 2/3/7）──
     首屏一行三灯（信号 / 数据 / 回测偏离），样本不足亮黄不亮绿（判据仍全在 healthProbes，
     本层只渲染）；长口径（≥50笔/窗口/三源明细/影子仓对账）全部收进「详情」折叠——
     一个字不丢，但首屏只留决策所需。 */
  if (compact) {
    const groups = report?.groups ?? [];
    const foldTitle = '全部判据（' + nRows + ' 项）与口径说明';
    return (
      <div className={'hb-panel hb-cmp hb-cmp-' + level}>
        <div className="hb-lights">
          {groups.map((g) => {
            /* 灯卡主句：第一条 row 的 headline（【2026-10-24 甲方拍板】原「组说明优先」
               会让「样本不足不估数：这是「还在攒」…」这句在灯卡与下方独立行重复两份，整句撤除） */
            const lead = g.rows[0]?.headline ?? g.note ?? '';
            const kv = (g.rows[0]?.stats ?? []).slice(0, 2);
            /* 【甲方红线 2026-10-24】样本不足 ≠ 没问题：组结论是「还在攒」时灯亮黄，
               不许绿（绿=阈值内正常）。这不是第二套判据 —— 库里的阈值/样本量原样，
               只是呈现层把「样本不足态」与「达标态」分开配色。 */
            const undersampled =
              (g.note ?? '').includes('样本不足') ||
              (g.rows.length > 0 && g.rows.every((r) => r.headline.includes('样本不足')));
            const lv = undersampled && g.level === 'green' ? 'yellow' : g.level;
            return (
              <button
                type="button"
                key={g.key}
                className={'hb-light hb-t-' + lv}
                onClick={(e) => {
                  const d = (e.currentTarget.closest('.hb-panel') as HTMLElement)?.querySelector<HTMLDetailsElement>('details.hb-fold');
                  if (d) {
                    d.open = true;
                    d.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                  }
                }}
                title="点开完整判据与口径"
              >
                <span className="hb-dot" style={{ background: LEVEL_DOT[lv] }} />
                <b>{g.label}</b>
                <span className="hb-light-hl">{lead}</span>
                <span className="hb-light-kv">
                  {kv.map((s) => (
                    <em key={s.k}>
                      {s.k} {s.v}
                    </em>
                  ))}
                </span>
                <i className="hb-light-more">详情</i>
              </button>
            );
          })}
          {report === null && (
            <div className="hb-idle">{busy ? '正在取数复算…' : '切到本页后自动体检。'}</div>
          )}
        </div>
        {err && <div className="hb-err">探头取数失败：{err}</div>}
        <details className="hb-fold">
          <summary>{foldTitle}</summary>
          <div className="hb-fold-body">
            {/* 【2026-10-24 甲方拍板】「今日体检」chip 从三灯下面那一行挪到这里：
                按钮与信息都保留，不再单独占屏面一行（点「详情」即可见）。 */}
            <div className="hb-chipline">
              <HealthCheckChip />
            </div>
            <div className="hb-sub">
              三类只读探头（信号衰减 / 数据健康 / 回测偏离），每项各自亮绿黄红。
              <b>只报警不降权、不自动调参、不自动切源</b>；{PAPER_DISCLAIMER}。判据 {PROBE_VERSION}。
            </div>
            {grid}
          </div>
        </details>
      </div>
    );
  }

  return (
    <div className="panel hb-panel">
      <div className="hb-head">
        <span className="verify-title hb-title">系统健康简报</span>
        {report && (
          <span className={'hb-badge hb-b-' + level}>
            <i style={{ background: LEVEL_DOT[level] }} />
            {HEALTH_LEVEL_TEXT[level]}
          </span>
        )}
        <span className="hb-meta">
          {asOf ? '数据截至 ' + asOf + ' · ' : ''}
          近 {nLogs} 批荐股 / {nTrades} 笔已结算 · 判据 {PROBE_VERSION}
        </span>
      </div>
      <div className="hb-sub">
        三类只读探头（信号衰减 / 数据健康 / 回测偏离），每项各自亮绿黄红。
        <b>只报警不降权、不自动调参、不自动切源</b>；{PAPER_DISCLAIMER}。
      </div>

      {reds.length > 0 && (
        <div className="hb-banner hb-banner-red">
          <b>红灯 {reds.length} 条，需要看一眼：</b>
          {reds.map((r) => (
            <span key={r.id}>· {r.label}：{r.headline}</span>
          ))}
        </div>
      )}
      {reds.length === 0 && yellows.length > 0 && (
        <div className="hb-banner hb-banner-yellow">
          <b>黄灯 {yellows.length} 条（不报警，先观察）：</b>
          {yellows.map((r) => (
            <span key={r.id}>· {r.label}：{r.headline}</span>
          ))}
        </div>
      )}
      {report && reds.length === 0 && yellows.length === 0 && (
        <div className="hb-banner hb-banner-green">三组探头全绿：信号、数据、回测偏离都在阈值内。</div>
      )}

      {err && <div className="hb-err">探头取数失败：{err}</div>}

      {grid}
    </div>
  );
}
