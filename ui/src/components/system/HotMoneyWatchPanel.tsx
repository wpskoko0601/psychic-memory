/* 游资围观（任务卡 088 / 101 终版 / 101 闭环版）—— **只看不判**
 *
 * ═══════════════════════════════════════════════════════════════════════
 * 【这一页为什么存在，以及它不是什么】
 *   084 已经把「知名游资上榜 → 后续收益」这件事验完了：DiD +0.057pp，被对照组完全解释，
 *   判 `insufficient·信号价值不足`，第八枪销案（FACTOR-REGISTRY §三十五）。
 *   但龙虎榜本身是**公开事实**，用户想看「今天谁在动」。所以这里只做**转述**：
 *   谁上榜了、哪路游资出现了、买了什么 —— 页面里没有一个字是判断。
 *
 * 【硬边界（写死在代码里，也写死在界面上）】
 *   · 零决策：不排序权重、不评分、不打徽章、不出现"值得关注/注意/异动"这类暗示词；
 *   · 零荐股关联：数据不进 recommend 管线（audit E17 断言守着），本页不读候选名单；
 *   · 零持久化：不写 localStorage、不建快照 —— 开页现取，关页即忘。
 *
 * 【数据时效】龙虎榜 T+1 披露（约 17:00）。数据日不是今天时，要先分清两件事：
 *   · 今天是交易日、但当日榜还没披露（盘中 / 披露前）⇒ 「当日榜单未披露」；
 *   · 今天压根不是交易日（周末 / 假期）⇒ 「休市」。
 *   ⚠️ 这两种情形都不许含糊成一句 —— 交易日写成「休市」是事实错误（任务卡101 第4条③）。
 *
 * 【形态（任务卡101 闭环版）】
 *   · 独立 tab 已撤销（用户定：占一页、宽屏空半块，不配独立页签）。导航「游资围观」
 *     与状态板游资格都落到**行情总览状态板**：摘要卡 + 就地展开的全宽明细。
 *   · `compact`（状态板内）：摘要卡（一行读数 + 明细开关），默认限高 200px、零明细行。
 *     明细块 `.hm-full` 挂在 `.sb-split` 的下一行、`grid-column: 1 / -1` 通栏——
 *     卡100 的教训是把整页塞进**半宽列**，结果左列 90px、右列 2800px，页面歪成一根柱；
 *     通栏就不会重演（内容宽度与原来的独立页一致）。
 *   · 明细内容＝原围观页全量：顶部「当日完整榜单」独立成块（默认 10 只 + 展开），
 *     上榜原因单行截断、悬停看全文，不拆散进各分组。
 *
 * 【移动端】375×812 不破版：列表 grid 两列 auto-fit，窄屏回落单列，
 *   不做横向滚动表格 —— 上榜原因动辄 20 字，横滚表在手机上等于看不了。
 */
import { useCallback, useEffect, useRef, useState, type Ref } from 'react';
import { cnDate, fetchWatchDay, HOT_MONEY_MAP_VERSION, type ActorGroup, type WatchDay } from '../../lib/hotMoneyWatch';
import { isTradingDay } from '../../utils/tradingCalendar';
import { fmtBig } from '../../utils/format';

type Phase =
  | { s: 'idle' }
  | { s: 'loading'; msg: string }
  | { s: 'ok'; day: WatchDay }
  | { s: 'err'; msg: string };

/** 【卡100 修订②】完整榜单默认展示条数上限；其余走「展开」按钮，全量仍可看 */
const HM_LIST_CAP = 10;

function netClass(v: number): string {
  if (v > 0) return 'up';
  if (v < 0) return 'down';
  return 'hm-flat';
}

/** 数据日 vs 今天，三种状态（决定文案，不决定取不取数） */
type DayState = 'live' | 'undisclosed' | 'closed';
function dayStateOf(d: WatchDay): DayState {
  if (!d.stale) return 'live';
  /* 今天是不是交易日：以本地日历为准（交易日但榜没出＝未披露，不是休市） */
  return isTradingDay(new Date()) ? 'undisclosed' : 'closed';
}

/** 一行「游资名 / 档位 / 合计净额」+ 该游资今天买的票 */
function ActorCard({ g, kindLabel }: { g: ActorGroup; kindLabel?: string }) {
  const [open, setOpen] = useState(false);
  const shown = open ? g.stocks : g.stocks.slice(0, 4);
  return (
    <div className={'hm-actor' + (g.kind === 'hot' ? '' : ' hm-actor-special')}>
      <div className="hm-actor-head">
        <div className="hm-actor-who">
          <b>{g.name}</b>
          {kindLabel && <span className="hm-chip">{kindLabel}</span>}
          {g.tier && <span className="hm-tier">{g.tier}</span>}
        </div>
        <div className={'hm-actor-net ' + netClass(g.net)}>
          {g.net >= 0 ? '净买 ' : '净卖 '}
          {fmtBig(Math.abs(g.net))}
        </div>
      </div>
      <div className="hm-actor-seat" title={g.seats.join('\n')}>
        席位 {g.seats.length} 个：{g.seats[0]}
        {g.seats.length > 1 ? ' 等' : ''}
      </div>
      <div className="hm-lines">
        {shown.map((s) => (
          <div className="hm-line" key={g.name + s.code}>
            <div className="hm-line-l">
              <b>{s.name}</b>
              <span className="hm-code">{s.code}</span>
            </div>
            <div className={'hm-line-r ' + netClass(s.net)}>
              {fmtBig(s.net)}
              <span className="hm-bs">
                买 {fmtBig(s.buy)} / 卖 {fmtBig(s.sell)}
              </span>
            </div>
          </div>
        ))}
      </div>
      {g.stocks.length > 4 && (
        <button className="hm-more" onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : `展开其余 ${g.stocks.length - 4} 只`}
        </button>
      )}
    </div>
  );
}

/** 上报给状态板「总览行」的摘要（任务卡100）。只给事实读数，不含任何判断。 */
export interface HotMoneySummary {
  date: string;
  /** 数据日不是今天 */
  stale: boolean;
  /** 今天是交易日（stale 时用来区分「当日榜单未披露」与「休市」） */
  tradingDay: boolean;
  stocks: number;
  hot: number;
  /** 上榜票净买合计（元）；无数据时 null */
  netSum: number | null;
}

/** 完整态（原围观页主体）。独立 tab 撤销后，它只作为状态板里的通栏明细出现。 */
function FullView({
  phase,
  onReload,
  bare = false,
  onClose
}: {
  phase: Phase;
  onReload: () => void;
  /** 2026-10-24：明细展开时所在的父组件已经给了「游资围观」标题 —— 这里再写一个就是重复的第二个 */
  bare?: boolean;
  /** bare 态下必须给「收起明细」出口（摘要卡的按钮已被隐藏） */
  onClose?: () => void;
}) {
  /* 【卡100 修订②】上榜票一天几十只，全量单列会拖成一根柱；
     默认只摆前 10 只，其余收进「展开」—— 展开后仍全量给出，一行不少（只看不判，不筛不挑） */
  const [showAll, setShowAll] = useState(false);

  const dayState: DayState = phase.s === 'ok' ? dayStateOf(phase.day) : 'live';

  const head = (
    <div className="panel hm-head">
      <div className="panel-title">
        {!bare && <span className="bar" />}
        {!bare && '游资围观'}
        {!bare && <span className="hm-chip hm-chip-quiet">只看不判</span>}
        <button className="hm-refresh" onClick={onReload} disabled={phase.s === 'loading'}>
          {phase.s === 'loading' ? '刷新中…' : '刷新'}
        </button>
        {bare && onClose && (
          <button className="hm-refresh" onClick={onClose}>
            收起明细 ↑
          </button>
        )}
      </div>
      {/* 页头固定声明 —— 三句话，一个字都不许省 */}
      <div className="hm-declare">
        围观页 · 不构成任何建议 · 游资信号已验证无增量
      </div>
      {phase.s === 'ok' && (
        <div className="hm-stamp">
          数据截至 <b>{cnDate(phase.day.date)}</b>（龙虎榜 T+1 披露，约 17:00 更新）
          {phase.day.stale && (
            <div className="hm-stale">
              {/* 交易日 ≠ 休市：当日榜未披露是「还没出」，不是「不开市」 */}
              {dayState === 'undisclosed' ? '当日榜单未披露' : '休市'} · 最近一期{' '}
              {cnDate(phase.day.date)}
              <span className="hm-stale-sub">
                （今天 {cnDate(phase.day.today)} {dayState === 'undisclosed' ? '榜单约 17:00 披露' : '非交易日'}）
              </span>
              {/* 任务卡100：休市/未披露日不能只报一句「没数据」——把最近一期的事实读数摆出来 */}
              <div className="hm-stale-sum">
                最近一期：上榜 <b>{phase.day.stocks.length}</b> 只 · 游资出现{' '}
                <b>{phase.day.hot.length}</b> / 28 位 · 当日合计净买{' '}
                <b>{fmtBig(phase.day.stocks.reduce((n, x) => n + (Number.isFinite(x.net) ? x.net : 0), 0))}</b>
              </div>
            </div>
          )}
        </div>
      )}
      {phase.s === 'loading' && <div className="hm-stamp">取数中 · {phase.msg}</div>}
    </div>
  );

  if (phase.s === 'idle') return <div className="panel hm-panel" />;

  if (phase.s === 'err') {
    return (
      <div className="hm-panel">
        {head}
        <div className="panel hm-err">
          <b>取不到龙虎榜数据</b>
          <div className="hm-err-msg">{phase.msg}</div>
          <div className="hm-err-tip">
            这一页不缓存、不造数：取不到就如实说取不到。换网络（或关掉拦截插件）后点上面的「刷新」。
          </div>
        </div>
      </div>
    );
  }

  if (phase.s === 'loading') {
    return (
      <div className="hm-panel">
        {head}
        <div className="panel hm-loading">
          <div className="hm-loading-bar" />
          <div>正在拉当日榜单与席位列（东财数据中心，单日 3 张表）…</div>
          <div className="hm-loading-sub">
            抓取层带 K5 断言：行数必须等于服务端 count，对不上会重抓；两次都对不上就拒绝展示半张表。
          </div>
        </div>
      </div>
    );
  }

  const d = phase.day;
  const hotNames = new Set(d.hot.map((g) => g.name));
  const quietCount = 28 - hotNames.size;
  const shownStocks = showAll ? d.stocks : d.stocks.slice(0, HM_LIST_CAP);

  return (
    <div className="hm-panel">
      {head}

      {/* ① 当日完整榜单 —— 主体块**独立、通栏**（卡101 第4条①）：
          完整榜单是这一块的主体，不能拆散塞进「游资动向」等分组的侧栏。
          默认 10 只 + 展开；宽屏两列、窄屏单列，原顺序原样列出，不排序不筛选。 */}
      <div className="panel hm-board">
        <div className="panel-title">
          <span className="bar" />
          当日完整榜单
          <span className="hm-count">{d.stocks.length} 只</span>
        </div>
        <div className="panel-desc">
          全榜按代码去重后的每一只，原样列出——不排序、不筛选，上榜原因是交易所原文。
        </div>
        <div className="hm-list hm-list-grid">
          {shownStocks.map((s) => {
            const reason = s.reasons.join(' · ') || '未标注上榜原因';
            return (
              <div className="hm-row" key={s.code}>
                <div className="hm-row-top">
                  <div className="hm-line-l">
                    <b>{s.name}</b>
                    <span className="hm-code">{s.code}</span>
                  </div>
                  <div className={'hm-net ' + netClass(s.net)}>
                    {s.net >= 0 ? '净买 ' : '净卖 '}
                    {fmtBig(Math.abs(s.net))}
                  </div>
                </div>
                {/* 卡101 第4条②：长句一行截断，悬停看全文（手机两行 clamp） */}
                <div className="hm-reason" title={reason}>
                  {reason}
                </div>
              </div>
            );
          })}
        </div>
        {d.stocks.length > HM_LIST_CAP && (
          <button className="hm-more" onClick={() => setShowAll((v) => !v)}>
            {showAll ? '收起' : `展开其余 ${d.stocks.length - HM_LIST_CAP} 只（共 ${d.stocks.length} 只，一只不少）`}
          </button>
        )}
      </div>

      {/* ② 双栏：知名游资动向 / 特殊席位组 */}
      <div className="hm-cols">
        <div className="panel">
          <div className="panel-title">
            <span className="bar" />
            知名游资动向
            <span className="hm-count">
              今日出现 {d.hot.length} / 28 位
            </span>
          </div>
          <div className="panel-desc">
            按名单里「今日有席位上榜」的游资逐个列：谁出现、动了几只票、净买还是净卖。
            名单是 2026-08-31 冻结版（{HOT_MONEY_MAP_VERSION}），席位归属按三级匹配，冲突席位不按名气裁决。
          </div>
          {d.hot.length === 0 ? (
            <div className="hm-empty">
              {dayState === 'closed' ? '今天不开市。' : '当日名单里 28 位游资一个席位都没上榜。'}
            </div>
          ) : (
            <div className="hm-actors">
              {d.hot.map((g) => (
                <ActorCard g={g} key={g.name} />
              ))}
            </div>
          )}
          {quietCount > 0 && <div className="hm-quiet">其余 {quietCount} 位{dayState === 'live' ? '今日' : '当日'}未上榜。</div>}
        </div>

        <div className="panel">
          <div className="panel-title">
            <span className="bar" />
            特殊席位组
            <span className="hm-count">2 组</span>
          </div>
          <div className="panel-desc">
            这两组不是游资，单列出来只是因为它们天天在榜上：一个散户集中营，一个机构/量化通道。
          </div>
          {d.special.length === 0 ? (
            <div className="hm-empty">当日这两组席位都没有上榜。</div>
          ) : (
            <div className="hm-actors">
              {d.special.map((g) => (
                <ActorCard g={g} kindLabel={g.kind === 'retail' ? '散户集中营' : '机构/量化通道'} key={g.name} />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ③ 归属不明 */}
      <div className="panel">
        <details className="tj-notes hm-amb">
          <summary>
            席位归属不明 {d.ambiguous.length} 个（不按名气裁决，单列）
          </summary>
          <div className="tj-notes-body">
            <div className="panel-desc">
              这些营业部席位在映射表里同时挂在两个及以上归属下（同名席位分属不同游资），
              按 084 条款一律判 `seat_ambiguous`，<b>不猜是哪一路</b>。
            </div>
            {d.ambiguous.length === 0 ? (
              <div className="hm-empty">当日没有冲突席位。</div>
            ) : (
              d.ambiguous.map((a) => (
                <div className="hm-amb-item" key={a.dept}>
                  <div className="hm-amb-dept">{a.dept}</div>
                  <div className="hm-amb-why">{a.reason}</div>
                  {a.stocks.map((s) => (
                    <div className="hm-line" key={a.dept + s.code}>
                      <div className="hm-line-l">
                        <b>{s.name}</b>
                        <span className="hm-code">{s.code}</span>
                      </div>
                      <div className={'hm-line-r ' + netClass(s.net)}>{fmtBig(s.net)}</div>
                    </div>
                  ))}
                </div>
              ))
            )}
          </div>
        </details>
      </div>

      {/* ④ 口径与核对（折叠，默认收起） */}
      <div className="panel">
        <details className="tj-notes hm-stats">
          <summary>本期数据口径与抓取核对（点开看）</summary>
          <div className="tj-notes-body hm-stats-body">
            <div>
              · 全榜 <b>{d.stats.boardRows}</b> 行 ⇒ 去重后 <b>{d.stocks.length}</b> 只
              （按入口口径剔除 {d.stats.excluded.board} 只：科创板/北交所 {d.stats.excluded.star} 只、
              ST/退市 {d.stats.excluded.risk} 只）
            </div>
            <div>
              · 席位列：买入 <b>{d.stats.buyRows}</b>/{d.stats.buyCount} 行、卖出{' '}
              <b>{d.stats.sellRows}</b>/{d.stats.sellCount} 行 —— 两表都过了 K5 断言（行数 = 服务端 count）
            </div>
            <div>
              · 跨表合并（K4 取最大计数）：丢弃重复 <b>{d.stats.crossDropped}</b> 行，保留表内多笔{' '}
              <b>{d.stats.intraKept}</b> 行（表内完全相同的行是两笔真实成交，不去重）
            </div>
            <div>
              · 归属：命中游资 <b>{d.stats.hotRows}</b> 行、归属不明 {d.stats.ambRows} 行、机构/股通{' '}
              {d.stats.instRows} 行、未映射 {d.stats.unmappedRows} 行
            </div>
            <div>
              · 同页重复键 {d.stats.dupSamePage} 个 / 跨页重复键 {d.stats.dupCrossPage} 个（只记录，不判死）
              {d.stats.orphanCodes > 0 ? ` · 席位列里有 ${d.stats.orphanCodes} 只票不在全榜（或被入口闸剔除，不计入展示）` : ''}
            </div>
            <div className="hm-stats-note">
              本页数据<b>不进荐股、不进因子、不进排序、不进结算</b> —— 游资信号已验证无增量，
              这里只转述公开榜单，不做任何预测。
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}

export function HotMoneyWatchPanel({
  active,
  compact = false,
  onSummary,
  detailOpen = false,
  onToggleDetail,
  anchorRef
}: {
  active: boolean;
  /** 状态板内嵌（任务卡101）：摘要卡 + 就地展开的通栏明细，独立 tab 已撤销 */
  compact?: boolean;
  onSummary?: (s: HotMoneySummary) => void;
  /** 明细是否展开（受控：导航跳转时由总览页打开） */
  detailOpen?: boolean;
  onToggleDetail?: () => void;
  /** 摘要卡的 DOM 引用（总览页定位/闪烁用） */
  anchorRef?: Ref<HTMLDivElement>;
}) {
  const [phase, setPhase] = useState<Phase>({ s: 'idle' });
  /* 回调放 ref：父组件每次渲染都会传新函数，直接进依赖会做成无限上报循环 */
  const cbRef = useRef(onSummary);
  cbRef.current = onSummary;

  const load = useCallback(async () => {
    setPhase({ s: 'loading', msg: '探测最近一期榜单…' });
    try {
      const day = await fetchWatchDay((msg) => setPhase({ s: 'loading', msg }));
      setPhase({ s: 'ok', day });
    } catch (e) {
      setPhase({ s: 'err', msg: String((e as Error)?.message || e) });
    }
  }, []);

  /* 常驻挂载：只有切到本页（或状态板在屏）才取数（别的页面不白打接口） */
  useEffect(() => {
    if (active && phase.s === 'idle') void load();
  }, [active, phase.s, load]);

  /* 摘要上报（状态板总览行） */
  useEffect(() => {
    if (phase.s !== 'ok' || !cbRef.current) return;
    const d = phase.day;
    const netSum = d.stocks.length ? d.stocks.reduce((n, x) => n + (Number.isFinite(x.net) ? x.net : 0), 0) : null;
    cbRef.current({
      date: d.date,
      stale: !!d.stale,
      tradingDay: isTradingDay(new Date()),
      stocks: d.stocks.length,
      hot: d.hot.length,
      netSum
    });
  }, [phase]);

  if (!compact) return <FullView phase={phase} onReload={() => void load()} />;

  /* ══════════ 状态板形态：摘要卡（限高 200px、零明细行）+ 通栏明细 ══════════ */
  const sum =
    phase.s === 'ok'
      ? phase.day.stocks.reduce((n, x) => n + (Number.isFinite(x.net) ? x.net : 0), 0)
      : null;
  const st = phase.s === 'ok' ? dayStateOf(phase.day) : null;

  return (
    <>
      <div className="panel hm-panel hm-digest" ref={anchorRef}>
        <div className="hm-dg-top">
          <span className="hm-dg-title">游资围观</span>
          <span className="hm-chip hm-chip-quiet">只看不判</span>
          <button className="hm-dg-go" onClick={onToggleDetail} aria-expanded={detailOpen}>
            {detailOpen ? '收起明细 ↑' : '展开明细 ↓'}
          </button>
        </div>
        {phase.s === 'ok' ? (
          <>
            <div className="hm-dg-line">
              上榜 <b>{phase.day.stocks.length}</b> 只 · 出现 <b>{phase.day.hot.length}</b> / 28 位
              {sum != null && (
                <>
                  {' '}· 合计净买 <b>{fmtBig(sum)}</b>
                </>
              )}
            </div>
            <div className="hm-dg-date">
              {st === 'live' && <>数据截至 {cnDate(phase.day.date)}（龙虎榜 T+1 披露，约 17:00 更新）</>}
              {st === 'undisclosed' && (
                <>
                  当日榜单未披露 · 最近一期 {cnDate(phase.day.date)}（T+1 披露，约 17:00 更新）
                </>
              )}
              {st === 'closed' && <>休市 · 最近一期 {cnDate(phase.day.date)}</>}
            </div>
          </>
        ) : (
          <div className="hm-dg-line">
            {phase.s === 'err' ? '取不到龙虎榜数据（展开明细可重试）' : phase.s === 'loading' ? `取数中 · ${phase.msg}` : '取数中…'}
          </div>
        )}
        <div className="hm-dg-declare">围观页 · 不构成任何建议 · 游资信号已验证无增量</div>
      </div>

      {/* 明细通栏：`.sb-split` 的下一行，`grid-column: 1 / -1`（宽度＝整块状态板，
          不是半宽列）—— 独立 tab 撤销后完整内容落在这里，不丢任何一块。 */}
      {detailOpen && (
        <div className="hm-full" id="hm-full">
          {/* bare：标题/声明/日期戳交给上面的摘要卡，这里不再重复一整套 */}
          <FullView phase={phase} onReload={() => void load()} bare onClose={onToggleDetail} />
        </div>
      )}
    </>
  );
}
