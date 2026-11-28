/**
 * src/components/EngineStatus.tsx ——「引擎状态条」（卡103 · P0）
 *
 * 【它只做一件事】把 `engine/state.json` 的读数摊开给人看，**自己不算任何业务数字**。
 *   页面零重算（方案 I1）：这里连“今天该跑没跑”都不自己推 —— 引擎在 state.json 里已经算好
 *   `state: ok|due|absent|error|planned|n/a`，页面只负责把它们翻译成人话和颜色。
 *
 * 【为什么还要页面侧再判一次「心跳老不老」】
 *   引擎死了就**不会再写 state.json**，文件会永远停在最后一次的“全部 ok”。
 *   所以存活性必须由页面按心跳时间戳判（>2 分钟没心跳 = 引擎已停），否则引擎一崩，
 *   页面反而显示得更健康 —— 那是装没事，正好是这张卡要禁的。
 *
 * 【三档（卡111 P1-7 改形态：条 → 右下角小圆点）】
 *   live    : 读到 state.json → 绿点；悬停一句话「引擎在跑 · 今日已跑 N 项 · 生成 HH:MM」
 *   bad     : 有 absent/error 或心跳过旧 → 红点；悬停列出哪几项没跑
 *   offline : 读不到（file:// 打开 / 服务没起 / 首次部署）→ 灰点；悬停「引擎未连接（只读快照）」
 *   ⚠️ 顶栏那条横贯全宽的读数条已撤 —— 它天天占着一行，说的却是「你不用管」的事；
 *      引擎死活只有出问题时才需要人看，所以只留一个点 + 悬停说明。
 *   不显示 loading 态：首帧空着比闪一下“未连接”诚实（避免每次刷新都吓人一跳）
 */
import { useEffect, useRef, useState } from 'react';

type JobState = {
  title: string;
  state: 'ok' | 'due' | 'waiting' | 'absent' | 'error' | 'planned' | 'n/a';
  due: string;
  stage?: string;
  lastOkDate?: string | null;
  digest?: string;
  reason?: string;
};
type EngineState = {
  v: number;
  generatedAt: string;
  engine: { alive: boolean; pid?: number; heartbeatAt?: string | null; rssMB?: number | null; budgetMB?: number; version?: string };
  calendar: { date: string; tradingDay: boolean | null; phase: string };
  jobs: Record<string, JobState>;
  sync?: { ok: boolean; at: string; failed?: { target: string; err: string }[] };
};

const STALE_MS = 2 * 60 * 1000;

function hhmm(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function md(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

export function EngineStatus() {
  const [st, setSt] = useState<EngineState | null>(null);
  const [mode, setMode] = useState<'loading' | 'live' | 'offline'>('loading');
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const load = async () => {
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
      }
    };
    load();
    /* 只有页面可见时才轮询：后台标签页每秒算一次心跳没有意义 */
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, 60000);
    return () => {
      alive.current = false;
      clearInterval(id);
    };
  }, []);

  if (mode === 'loading') return null;

  /* ── 右下角小灰点（卡111 P1-7）──
   *   三种状态只换颜色与 tooltip 文案；不再占顶栏任何一行。 */
  if (mode === 'offline' || !st) {
    return (
      <div
        className="eng-pip eng-pip-off"
        role="status"
        aria-label="引擎状态：未连接"
        title="引擎未连接（只读快照）：读不到 engine/state.json —— 可能是本地服务没起、首次部署，或引擎还没跑过。行情与名单照常可用。"
      >
        <span className="eng-pip-dot" />
      </div>
    );
  }

  const beatAge = st.engine.heartbeatAt ? Date.now() - Date.parse(st.engine.heartbeatAt) : Infinity;
  const dead = beatAge > STALE_MS;
  const bad = Object.entries(st.jobs).filter(([, j]) => j.state === 'absent' || j.state === 'error');
  const planned = Object.values(st.jobs).filter((j) => j.state === 'planned').length;
  const done = Object.values(st.jobs).filter((j) => j.state === 'ok').length;

  if (dead || bad.length) {
    const head = dead
      ? '引擎已停 · 最后心跳 ' + hhmm(st.engine.heartbeatAt)
      : '引擎缺席 · ' + bad.length + ' 项没跑';
    const list = bad
      .slice(0, 3)
      .map(([, j]) => j.title + '（应 ' + j.due + ' · 最后成功 ' + (j.lastOkDate ? md(j.lastOkDate) : '从未') + '）')
      .join('；');
    return (
      <div
        className="eng-pip eng-pip-bad"
        role="status"
        aria-label={'引擎状态：' + head}
        title={
          head + (list ? '：' + list : '') + ' · state.json 生成于 ' + st.generatedAt +
          (dead ? '（此后无心跳，读数已停止更新）' : '')
        }
      >
        <span className="eng-pip-dot" />
      </div>
    );
  }

  return (
    <div
      className="eng-pip eng-pip-ok"
      role="status"
      aria-label="引擎状态：正常"
      title={
        '引擎在跑' + (st.engine.pid ? '（pid ' + st.engine.pid + '）' : '') + ' · 今日已跑 ' + done + ' 项' +
        (planned > 0 ? ' · ' + planned + ' 项待接入' : '') + ' · 读数生成 ' + hhmm(st.generatedAt)
      }
    >
      <span className="eng-pip-dot" />
    </div>
  );
}
