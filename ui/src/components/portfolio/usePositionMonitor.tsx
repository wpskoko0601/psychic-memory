/* 持仓页运行逻辑 hook —— 自 PositionPanel 拆出（P2-4，2026-10-23）。
 * 只搬代码不改行为：状态/效应/录入校验/止损移动 全部逐字保留。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../context';
import { useMarket } from '../../data/store';
import { fetchQuote } from '../../data/api';
import {
  canMoveStop,
  evaluatePosition,
  newPositionId,
  summarize,
  validatePosition,
  type Position
} from '../../lib/portfolio';
import { DEFAULT_RISK_RULES, type RiskRules } from '../../lib/risk';
import { flatName, matchKeyword } from '../../lib/searchMatch';
import { fmtSmart } from '../../utils/format';
import { cushionText, pnlText } from '../../lib/humanize';
import {
  POS_KEY, loadPositions, savePositions, clearPositions, loadCapital,
  EMPTY_DRAFT, draftFromPick, type Draft
} from './positionStore';

export function usePositionMonitor() {
  const { picks, openStock } = useApp();
  const { stocks, updatedAt } = useMarket();
  const [positions, setPositions] = useState<Position[]>(() => loadPositions());
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [errors, setErrors] = useState<string[]>([]);
  const [flash, setFlash] = useState<string>('');
  const [movingId, setMovingId] = useState<string | null>(null);
  const [moveTo, setMoveTo] = useState<string>('');
  const capital = useMemo(() => loadCapital(), []);

  /* 现价：优先用全市场列表（store 每 10/60 秒轮询，交易时段自动更新）。
   * 【为什么要给自有持仓单独补一次】用户买的票**不一定在自选股里**，
   *   但 store 的 stocks 是**全市场**列表（约 5000 只），所以正常都能命中；
   *   下面这个补拉只处理"全市场列表还没加载完"或"停牌/新股不在列表"的情况。 */
  const [extra, setExtra] = useState<Record<string, number>>({});
  const askedRef = useRef<Set<string>>(new Set());

  const liveMap = useMemo(() => {
    const m: Record<string, number> = {};
    for (const s of stocks) m[s.code] = s.price;
    for (const [k, v] of Object.entries(extra)) if (!Number.isFinite(m[k])) m[k] = v;
    return m;
  }, [stocks, extra]);

  useEffect(() => {
    const missing = positions.map((p) => p.code).filter((c) => !Number.isFinite(liveMap[c]) && !askedRef.current.has(c));
    if (missing.length === 0) return;
    missing.forEach((c) => askedRef.current.add(c));
    let alive = true;
    (async () => {
      try {
        const map = await fetchQuote(missing);
        if (!alive) return;
        const patch: Record<string, number> = {};
        for (const [k, v] of map) if (typeof v.price === 'number' && v.price > 0) patch[k] = v.price;
        if (Object.keys(patch).length > 0) setExtra((prev) => ({ ...prev, ...patch }));
      } catch {
        /* 补拉失败 → 该条显示"行情未取到"，不伪造 0 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [positions, liveMap]);

  useEffect(() => savePositions(positions), [positions]);

  const { summary, states } = useMemo(
    () => summarize(positions, (c) => (Number.isFinite(liveMap[c]) ? liveMap[c] : NaN)),
    [positions, liveMap]
  );

  /* ── 「代码或名称」识别（2026-10-01 用户要求：不记得代码时可以直接打名称）──
   * 数据源用 store 的全市场列表（约 5000 只，带名称），识别顺序：
   *   ① 6 位数字 → 直接当代码；顺带把名称补上（用户没填名称时）
   *   ② 否则按名称匹配：先精确、再包含（去空格；"平安银行"、"平安" 都能找到）
   * 只在失焦（或按回车）时识别一次 —— 边打边跳会让输入框自己改内容，没法打字。
   * 识别不到只提示、不拦提交（代码栏仍可手填）。 */
  const resolveCode = (raw: string): { code: string; name: string } | null => {
    const q = raw.trim().replace(/\s/g, '');
    if (!q) return null;
    if (/^\d{6}$/.test(q)) {
      const hit = stocks.find((s) => s.code === q);
      return { code: q, name: hit?.name ?? '' };
    }
    // 去空格后再比全称：简称带空格的票（000858「五 粮 液」）用裸比较永远匹配不上
    const exact = stocks.find((s) => flatName(s.name) === flatName(q));
    if (exact) return { code: exact.code, name: exact.name };
    const part = stocks.filter((s) => matchKeyword(s, q));
    if (part.length === 1) return { code: part[0].code, name: part[0].name };
    if (part.length > 1) {
      setErrors([`“${q}”匹配到 ${part.length} 只股票：${part.slice(0, 6).map((s) => s.name + '(' + s.code + ')').join('、')}${part.length > 6 ? ' 等' : ''}。请输完整名称或直接填代码。`]);
      return null;
    }
    setErrors([`没找到股票“${q}”。请检查名称是否写全，或直接填 6 位代码。`]);
    return null;
  };

  const applyIdentify = () => {
    const q = (draft.code || draft.name).trim();
    if (!q) return;
    const hit = resolveCode(q);
    if (!hit) return;
    setErrors([]);
    setDraft((d) => ({ ...d, code: hit.code, name: d.name.trim() || hit.name }));
  };

  /* ── 录入 / 编辑 ── */
  const submit = () => {
    const cost = Number(draft.cost);
    const shares = Number(draft.shares);
    const stopLoss = Number(draft.stopLoss);
    // 提交前再识别一次：用户可能打完名称直接点按钮（没触发失焦）。
    // 识别成功即用识别结果，失败则沿用原输入交给校验报错（名称也可填在名称栏）。
    let rawCode = draft.code.trim();
    let autoName = '';
    const q = rawCode || draft.name.trim();
    if (q && !/^\d{6}$/.test(rawCode)) {
      const hit = resolveCode(q);
      if (hit) {
        rawCode = hit.code;
        autoName = hit.name;
      }
    } else if (/^\d{6}$/.test(rawCode)) {
      autoName = stocks.find((s) => s.code === rawCode)?.name ?? '';
    }
    const code = rawCode;
    const errs = validatePosition({ code, cost, shares, stopLoss });
    if (errs.length > 0) {
      setErrors(errs);
      return;
    }
    const finalName = draft.name.trim() || autoName || code;
    setErrors([]);
    if (draft.id) {
      // 编辑既有持仓：止损只允许往盈利方向移（护栏在 lib/portfolio.ts，唯一真源）
      const old = positions.find((p) => p.id === draft.id);
      if (old) {
        const g = canMoveStop(old.stopLoss, stopLoss);
        if (!g.ok) {
          setErrors([String(g.reason)]);
          return;
        }
      }
      setPositions((prev) =>
        prev.map((p) =>
          p.id === draft.id
            ? { ...p, code, name: draft.name.trim() || autoName || p.name, cost, shares, stopLoss, note: draft.note.trim() || undefined }
            : p
        )
      );
      setFlash('已更新');
    } else {
      const p: Position = {
        id: newPositionId(),
        code,
        name: finalName,
        cost,
        shares,
        stopLoss,
        openedAt: Date.now(),
        note: draft.note.trim() || undefined
      };
      setPositions((prev) => [...prev, p]);
      setFlash('已加入持仓');
    }
    setDraft(EMPTY_DRAFT);
    window.setTimeout(() => setFlash(''), 2500);
  };

  const edit = (p: Position) => {
    setDraft({
      id: p.id,
      code: p.code,
      name: p.name,
      cost: String(p.cost),
      shares: String(p.shares),
      stopLoss: String(p.stopLoss),
      note: p.note ?? ''
    });
    setErrors([]);
    setMovingId(null);
  };

  const remove = (p: Position) => {
    setPositions((prev) => prev.filter((x) => x.id !== p.id));
    if (draft.id === p.id) setDraft(EMPTY_DRAFT);
  };

  /** 整批清空（「清空持仓」按钮）：显式删 key + 置空状态。
   *  【为什么不用 savePositions([])】那会踩防腰斩护栏（≥5 只清空被拦）；
   *  用户意图明确，走 clearPositions() 绕过护栏。删完 effect 再 savePositions([]) 时
   *  key 已不在（raw 为 null），护栏不触发，写个空数组无害。 */
  const clearAll = () => {
    clearPositions();
    setPositions([]);
    setFlash('已清空持仓');
    window.setTimeout(() => setFlash(''), 2500);
  };

  /** 一键保本：把止损移到成本价（只在盈利达 8% 时界面才会引导，但按钮一直可用） */
  const moveStopTo = (p: Position, target: number) => {
    const g = canMoveStop(p.stopLoss, target);
    if (!g.ok) {
      setErrors([String(g.reason)]);
      return;
    }
    setPositions((prev) => prev.map((x) => (x.id === p.id ? { ...x, stopLoss: target } : x)));
    setMovingId(null);
    setMoveTo('');
    setFlash('止损已移到 ' + target.toFixed(2));
    window.setTimeout(() => setFlash(''), 2500);
  };

  /** 按风控页同样的默认规则回推一个止损价（只是"填个初始值"，用户可改） */
  const suggestStop = (p: { code: string; name: string; price: number; stopLoss: number }) =>
    p.stopLoss > 0 ? p.stopLoss : Math.round(p.price * (1 - DEFAULT_RISK_RULES.stopLossPct) * 100) / 100;

  const stopped = states.filter((s) => s.s.level === 'stop');
  const near = states.filter((s) => s.s.level === 'near');

  return {
    picks, openStock, stocks, updatedAt, positions, setPositions, draft, setDraft, errors, setErrors, flash, setFlash, movingId, setMovingId, moveTo, setMoveTo, capital, extra, setExtra, askedRef, liveMap, summary, states, resolveCode, applyIdentify, submit, edit, remove, clearAll, moveStopTo, suggestStop, stopped, near,
  };
}
