/**
 * 体系总览页（任务卡 089）—— 三条时间线同轴，只叠不加。
 *
 * 三条线（口径各不同，**不合并、不加权、不排名**）：
 *   1. 影子仓（终端 `ss_paper_account`）—— 本机模拟仓，逐日盯市
 *   2. 研究线模拟盘 —— 跨仓只读转述（公示栏 `board.json` 声明的 equity_csv）
 *   3. 回测基准 —— 同一策略的历史回测（收盘撮合，止于 2025-12-31）
 *
 * 红线（audit E15 守着）：
 *   · **只读引入**：本页不写 `ss_paper_account`、不写任何 localStorage（`loadSnapshot` 只是读）；
 *     研究线仓一行未改（源在另一个仓，本页只用生成器冻结出来的静态快照）。
 *   · 本页数据**不进**荐股/因子/排序/结算任何一条管线。
 *   · 页头声明原文固定；禁判决性词汇（E14 同一套规则）。
 *
 * ⚠️ 为什么默认区间是「影子仓上线起」而不是「全历史」：
 *   卡面指定的起点是 2026-10-16。但三条线的真实跨度差得很远（回测止于 2025-12-31、
 *   研究线止于 2026-10-16、影子仓 10-16 才上线），该区间内**回测必然为空**。
 *   本页不拿假点糊弄：区间内没点就写「本区间无数据」，并把「全历史」做成同一个开关，
 *   让三条线在它们真正重叠的 2024-01-02~2025-12-31 上可比。
 *
 * 拆分（P2-4，2026-10-23）：状态 hook 在 useSystemOverview，图表容器在 systemOverviewChart，
 * 三卡片与口径出处两块展示在 systemOverviewParts。只搬不改。
 */
import { SHADOW_START, TRACTOR_TODAY } from '../../data/systemLines';
import { LINE_META } from '../../lib/systemOverview';
import { useSystemOverview, WINDOWS, mdText, type SysLineSummary } from './useSystemOverview';
import { EChart } from './systemOverviewChart';
import { SysCardsNode, SysSrcNode } from './systemOverviewParts';

export type { SysLineSummary } from './useSystemOverview';

export function SystemOverviewPanel({
  active,
  compact = false,
  onSummary
}: {
  active?: boolean;
  /** 状态板嵌入式（任务卡100）：三卡一排 + 曲线「点开看」+ 口径折叠 */
  compact?: boolean;
  onSummary?: (s: SysLineSummary[]) => void;
}) {
  const {
    win, setWin, chartOpen, setChartOpen, hidden, shadow, setShadow, setRetry, ranRef,
    lines, order, usable, datesWithData, option, toggle, solo,
    staleDays, shadowCardEquity, shadowFull, tractorFull, btFull, tractorLast
  } = useSystemOverview({ active, onSummary });

  /* ── 三块 JSX 各给一个名字：完整页与状态板紧凑态共用，**不复制两份** ── */
  const ctrlNode = (
    <div className="sys-ctrl">
      <div className="sys-win">
        {WINDOWS.map((w) => (
          <button
            key={w.key}
            className={'sys-btn' + (win === w.key ? ' on' : '')}
            onClick={() => setWin(w.key)}
            title={w.start ? '卡面指定区间' : '三条线真正重叠的全历史'}
          >
            {w.label}
          </button>
        ))}
      </div>
      <div className="sys-legend">
        {order.map((k) => {
          const off = hidden.has(k);
          const empty = lines[k].empty;
          return (
            <button
              key={k}
              className={'sys-lg' + (off ? ' off' : '') + (empty ? ' empty' : '')}
              onClick={() => toggle(k)}
              onDoubleClick={() => solo(k)}
              title={empty ? '本区间无数据' : off ? '点击显示（双击只看这条）' : '点击隐藏（双击只看这条）'}
            >
              <i style={{ background: off ? 'transparent' : LINE_META[k].color, borderColor: LINE_META[k].color }} />
              {LINE_META[k].label}
              {empty && <span className="sys-lg-tag">无数据</span>}
            </button>
          );
        })}
      </div>
    </div>
  );

  const chartNode = (
    // ── 图 ──
    <div className="panel">
      {shadow.phase === 'loading' && <div className="sys-tip quiet">影子仓取数中 · {shadow.msg}</div>}
      {shadow.phase === 'err' && (
        <div className="sys-tip warn">
          {shadow.msg}（已保留其余两条线，不伪造影子仓数据）
          <button
            className="sys-tip-btn"
            onClick={() => {
              ranRef.current = false;
              setShadow((s) => ({ ...s, phase: 'idle', msg: '' }));
              setRetry((r) => r + 1);
            }}
          >
            重试
          </button>
        </div>
      )}
      {usable <= 1 || datesWithData <= 1 ? (
        /* 只有 0~1 条线有数据时，画出来是"一个 500px 高的空坐标系 + 15 条网格线"，
           看上去像数据坏了。v2：直接说清为什么不画，把按钮留在上面的提示条里。
           【2026-10-29 加判】datesWithData<=1：usable=2 但都挤在同一天（影子仓 10-16
           上线首点归一 + 研究线 10-16 停更）时，时间轴照样满窗宽 ⇒ 右边大片空白，
           同一个"像坏了"的观感。刀口从"几条线"收紧到"几天有数据"。 */
        <div className="sys-chart-empty">
          <span className="sys-chart-empty__t">样本不足，暂不画曲线</span>
          <span className="sys-chart-empty__d">
            {usable <= 1 ? (
              <>
                本区间只有 <b>{usable}</b> 条线有数据（基准止于 <b>2025-12-31</b>、研究线止于{' '}
                <b>{TRACTOR_TODAY.date}</b>、影子仓 <b>{SHADOW_START}</b> 才上线）：三条线都到位才画坐标系，
                免得把“没有数据”画成“走势很平”。
              </>
            ) : (
              <>
                影子仓 <b>{SHADOW_START}</b> 才上线、研究线止于 <b>{TRACTOR_TODAY.date}</b>，
                本区间仅 <b>{datesWithData}</b> 天有数据：一个点画不出走势，硬画只有
                “贴 0% 直线 + 右边大半张空白”。
              </>
            )}
          </span>
          <button className="sys-tip-btn" onClick={() => setWin('all')}>
            看全历史
          </button>
        </div>
      ) : (
        <div className="sys-chart-scroll">
          <div className="sys-chart">
            <EChart option={option} height={300} />
          </div>
        </div>
      )}
      <div className="sys-foot">
        横轴日期 · 纵轴累计收益 %（窗口起点 = 0）。悬停看当日三线值 + 同日差值；
        <b>†</b> 表示该线当日无点、取的是此前最近一点。缺日不连线，断口就是断口。
      </div>
    </div>
  );

  if (compact) {
    return (
      <div className="sys-page sys-cmp">
        <div className="sys-cmp-h">
          <b>体系</b>
          <span className="sys-chip">三条线 · 只叠不加</span>
          {staleDays && <span className="sys-stale">最近一期 {mdText(TRACTOR_TODAY.date)}</span>}
        </div>
        {/* E16 页头声明在完整版里保留；持仓页的 compact 版不再重复
            —— 同一页上「模拟仓，非投资建议」已经由纸上模拟账户的折叠条承担一次。 */}
        <SysCardsNode
          shadow={shadow}
          shadowFull={shadowFull}
          shadowCardEquity={shadowCardEquity}
          tractorLast={tractorLast}
          tractorFull={tractorFull}
          btFull={btFull}
          staleDays={staleDays}
        />
        {/* 受控折叠：点击 summary 自己翻转，避免 open 状态与原生 toggle 打架 */}
        <details className="sum-fold sys-chart-fold" open={chartOpen}>
          <summary
            onClick={(e) => {
              e.preventDefault();
              setChartOpen((v) => !v);
            }}
          >
            曲线（点开看）
          </summary>
          {chartOpen && (
            <>
              {ctrlNode}
              {chartNode}
            </>
          )}
        </details>
        <SysSrcNode />
      </div>
    );
  }

  return (
    <div className="sys-page">
      {/* ── 页头：固定声明（E14 守原文） ── */}
      <div className="panel sys-head">
        <div className="panel-title">
          <span className="bar" />
          体系总览
          <span className="sys-chip">三条线 · 只叠不加</span>
          {staleDays && (
            <span className="sys-stale" title="今天没有新一期数据（周末/假期/尚未生成）">
              最近一期 {mdText(TRACTOR_TODAY.date)}
            </span>
          )}
        </div>
        <div className="sys-declare">
          影子仓与研究线均为模拟盘，非投资建议
        </div>
        <div className="sys-sub">
          三条线口径不同，<b>不加权、不合并、不排名</b>：影子仓取本机模拟台账，研究线取公示栏只读快照，
          回测基准为同一策略的历史回测（收盘撮合、无滑点抖动）。图上的差距是<b>执行差异</b>，不是优劣判决。
        </div>
        {ctrlNode}
      </div>

      {chartNode}
      <SysCardsNode
        shadow={shadow}
        shadowFull={shadowFull}
        shadowCardEquity={shadowCardEquity}
        tractorLast={tractorLast}
        tractorFull={tractorFull}
        btFull={btFull}
        staleDays={staleDays}
      />
      <SysSrcNode />
    </div>
  );
}
