/**
 * Pure display/CSV helpers for Ensemble / Authority picks and Engine status labels.
 * Decoupled from React components so edge cases can be deterministically unit-tested.
 */

export interface BackendPickRow {
  rank: number;
  code: string;
  name: string;
  close: number;
  predictedReturn?: number;
  reasons?: string[];
  pctChg?: number;
  score?: number;
  signalType?: string;
  tradable?: boolean;
  untradableReason?: string | null;
  reason?: string | null;
}

export type PickSourceMode = 'ensemble' | 'authority';

export function pickMetricBadge(pick: BackendPickRow, mode: PickSourceMode): { text: string; title: string } {
  if (mode === 'ensemble' && typeof pick.predictedReturn === 'number' && Number.isFinite(pick.predictedReturn)) {
    const sign = pick.predictedReturn >= 0 ? '+' : '';
    return {
      text: `预 ${sign}${pick.predictedReturn.toFixed(2)}%`,
      title: '10日超额收益预测'
    };
  }
  if (typeof pick.score === 'number' && Number.isFinite(pick.score)) {
    return {
      text: `评分 ${pick.score.toFixed(1)}`,
      title: '权威引擎综合评分'
    };
  }
  return { text: '—', title: '暂无模型评分' };
}

export function pickReasonsOf(pick: BackendPickRow): string[] {
  if (Array.isArray(pick.reasons) && pick.reasons.length > 0) return pick.reasons;
  const out: string[] = [];
  if (pick.reason) out.push(pick.reason);
  if (pick.tradable === false) {
    out.push(pick.untradableReason ? `暂不可交易：${pick.untradableReason}` : '暂不可交易');
  }
  return out;
}

function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function buildPicksCsv(rows: BackendPickRow[], mode: PickSourceMode): string {
  if (mode === 'authority') {
    const head = '排名,代码,名称,评分,信号类型,收盘价,可交易,说明';
    const lines = rows.map((r) =>
      [
        r.rank,
        r.code,
        csvCell(r.name),
        typeof r.score === 'number' && Number.isFinite(r.score) ? r.score.toFixed(2) : '',
        csvCell(r.signalType || ''),
        Number.isFinite(r.close) ? r.close : '',
        r.tradable === false ? '否' : '是',
        csvCell(pickReasonsOf(r).join('；'))
      ].join(',')
    );
    return '\ufeff' + [head, ...lines].join('\n');
  }

  const head = '排名,代码,名称,预测10日超额%,收盘价,挑选依据';
  const lines = rows.map((r) =>
    [
      r.rank,
      r.code,
      csvCell(r.name),
      typeof r.predictedReturn === 'number' && Number.isFinite(r.predictedReturn) ? r.predictedReturn.toFixed(2) : '',
      Number.isFinite(r.close) ? r.close : '',
      csvCell(pickReasonsOf(r).join('；'))
    ].join(',')
  );
  return '\ufeff' + [head, ...lines].join('\n');
}

export type EngineJobStatusKind = 'ok' | 'due' | 'waiting' | 'absent' | 'error' | 'planned' | 'n/a';

export function engineJobStateMeta(state: EngineJobStatusKind): { label: string; tone: 'ok' | 'warn' | 'bad' | 'mute' } {
  switch (state) {
    case 'ok':
      return { label: '已跑', tone: 'ok' };
    case 'due':
      return { label: '运行中', tone: 'warn' };
    case 'waiting':
      return { label: '待跑', tone: 'mute' };
    case 'absent':
      return { label: '缺席', tone: 'bad' };
    case 'error':
      return { label: '失败', tone: 'bad' };
    case 'planned':
      return { label: '待接入', tone: 'mute' };
    case 'n/a':
      return { label: '未适用', tone: 'mute' };
  }
}

export function enginePhaseLabel(phase?: string | null): string {
  switch (phase) {
    case 'pre':
      return '盘前';
    case 'morning':
      return '早盘';
    case 'noon':
      return '午休';
    case 'afternoon':
      return '尾盘';
    case 'closed':
      return '已收盘';
    default:
      return phase || '—';
  }
}
