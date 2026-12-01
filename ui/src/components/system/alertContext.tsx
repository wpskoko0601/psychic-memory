// 条件警报中心（2026-12-01 · 吸收糖葫芦「警报条件」）
//
// 【设计约束】
//  1. Provider 形态：规则与事件全站共享 —— Header 的铃铛读计数、面板读列表、自选页加规则。
//  2. 只在收盘后评估（isAShareTradingNow() === false）：盘中未收盘 K 线会闪现假叉。
//     评估时机绑 store 的 updatedAt（单一节拍），不另起定时器。
//  3. 去重：eventKey(ruleId@barDate) 存 localStorage，同一根 K 线不重复弹。
//     涨跌幅类 barDate 为空 → 用日期字串兜底（同一天只弹一次）。
//  4. 通知：Notification API（需用户首次授权）；休市/未授权 → 只入列表，不弹。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMarket, isAShareTradingNow } from '../../data/store';
import { fetchKline } from '../../data/api';
import { ymdLocal } from '../../utils/tradingCalendar';
import {
  ALERT_KIND_LABEL,
  evaluateAll,
  eventKey,
  type AlertEvent,
  type AlertKind,
  type AlertRule
} from '../../utils/alertEngine';
import type { KlineBar } from '../../types';

const LS_RULES = 'hz.alert.rules.v1';
const LS_FIRED = 'hz.alert.fired.v1';
const LS_LAST_EVAL = 'hz.alert.lastEval.v1';
const MAX_EVENTS = 200;

interface AlertContextValue {
  rules: AlertRule[];
  events: AlertEvent[];
  /** 今天收盘后是否已评估过（避免同一收盘周期反复评估） */
  lastEvalDate: string;
  addRule: (r: Omit<AlertRule, 'id'>) => void;
  removeRule: (id: string) => void;
  clearEvents: () => void;
  /** 手动触发一次评估（测试/用户点「现在评估」用；盘中也允许，但会标注） */
  evaluateNow: () => Promise<void>;
  notificationAllowed: boolean;
  requestNotification: () => Promise<void>;
}

const AlertContext = createContext<AlertContextValue | null>(null);

function readLS<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeLS(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* 配额满 / 隐私模式：静默，内存态照常 */
  }
}

export function AlertProvider({ children }: { children: ReactNode }) {
  const { stocks, updatedAt } = useMarket();
  const [rules, setRules] = useState<AlertRule[]>(() => readLS<AlertRule[]>(LS_RULES, []));
  const [events, setEvents] = useState<AlertEvent[]>([]);
  const [lastEvalDate, setLastEvalDate] = useState<string>(() => readLS<string>(LS_LAST_EVAL, ''));
  const [notificationAllowed, setNotificationAllowed] = useState(false);
  const firedRef = useRef<Set<string>>(new Set(readLS<string[]>(LS_FIRED, [])));
  const evaluating = useRef(false);

  // 规则变化 → 持久化
  useEffect(() => {
    writeLS(LS_RULES, rules);
  }, [rules]);

  // 通知权限：只在浏览器支持且已授权时为 true
  useEffect(() => {
    if (typeof Notification === 'undefined') return;
    setNotificationAllowed(Notification.permission === 'granted');
  }, []);

  const requestNotification = useCallback(async () => {
    if (typeof Notification === 'undefined') return;
    try {
      const p = await Notification.requestPermission();
      setNotificationAllowed(p === 'granted');
    } catch {
      /* 某些浏览器在非 HTTPS/file:// 下会抛，忽略 */
    }
  }, []);

  const addRule = useCallback((r: Omit<AlertRule, 'id'>) => {
    setRules((prev) => [...prev, { ...r, id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` }]);
  }, []);

  const removeRule = useCallback((id: string) => {
    setRules((prev) => prev.filter((r) => r.id !== id));
  }, []);

  const clearEvents = useCallback(() => setEvents([]), []);

  const evaluateNow = useCallback(async () => {
    if (evaluating.current || rules.length === 0) return;
    evaluating.current = true;
    try {
      // 只对规则里出现的 code 取数：K 线走 fetchKline 缓存，涨跌幅直接读 store
      const codes = Array.from(new Set(rules.map((r) => r.code)));
      const stockMap = new Map(stocks.map((s) => [s.code, s]));
      const data = new Map<string, { bars: KlineBar[]; stock: { code: string; name: string; pct: number } | null }>();
      await Promise.all(
        codes.map(async (code) => {
          let bars: KlineBar[] = [];
          try {
            bars = await fetchKline(code, 'day');
          } catch {
            bars = [];
          }
          const s = stockMap.get(code);
          data.set(code, { bars, stock: s ? { code: s.code, name: s.name, pct: s.pct } : null });
        })
      );
      const fired = evaluateAll(rules, data, new Date());
      // 涨跌幅类事件没有 K 线依据（barDate 空）：填成今天，让 eventKey 按「规则@交易日」去重，
      // 同一天多次评估只算一次；K 线类事件 barDate 是真实 K 线日期，不受影响。
      const today = ymdLocal(new Date());
      for (const e of fired) if (!e.barDate) e.barDate = today;
      // 去重 + 入环形缓冲
      const fresh = fired.filter((e) => {
        const k = eventKey(e);
        if (firedRef.current.has(k)) return false;
        firedRef.current.add(k);
        return true;
      });
      if (fresh.length > 0) {
        writeLS(LS_FIRED, Array.from(firedRef.current).slice(-500));
        setEvents((prev) => [...fresh, ...prev].slice(0, MAX_EVENTS));
      }

      // 系统通知：只在授权 + 收盘后
      if (notificationAllowed && !isAShareTradingNow()) {
        for (const e of fresh.slice(0, 3)) {
          try {
            new Notification(`${e.name} · ${ALERT_KIND_LABEL[e.kind]}`, { body: e.detail });
          } catch {
            /* 忽略 */
          }
        }
      }
      setLastEvalDate(today);
      writeLS(LS_LAST_EVAL, today);
    } finally {
      evaluating.current = false;
    }
  }, [rules, stocks, notificationAllowed]);

  // 绑 store 节拍：updatedAt 变化 + 收盘后 + 今天还没评估过 → 评估一次
  useEffect(() => {
    if (!updatedAt) return;
    if (isAShareTradingNow()) return;
    if (rules.length === 0) return;
    const today = ymdLocal(new Date());
    if (lastEvalDate === today) return;
    void evaluateNow();
  }, [updatedAt, rules.length, lastEvalDate, evaluateNow]);

  const value = useMemo<AlertContextValue>(
    () => ({ rules, events, lastEvalDate, addRule, removeRule, clearEvents, evaluateNow, notificationAllowed, requestNotification }),
    [rules, events, lastEvalDate, addRule, removeRule, clearEvents, evaluateNow, notificationAllowed, requestNotification]
  );

  return <AlertContext.Provider value={value}>{children}</AlertContext.Provider>;
}

export function useAlert(): AlertContextValue {
  const ctx = useContext(AlertContext);
  if (!ctx) throw new Error('useAlert must be used within AlertProvider');
  return ctx;
}

export type { AlertEvent, AlertKind, AlertRule };
