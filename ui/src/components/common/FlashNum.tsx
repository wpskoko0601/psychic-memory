import { useEffect, useRef, useState } from 'react';

/**
 * FlashNum —— 数字变化方向闪灯。
 * 值**真的变了**时：涨 = 红底脉冲、跌 = 绿底脉冲，0.7s 淡出；
 * 首帧不闪、相同值不闪 —— 上游没变化时屏上保持安静，不闹。
 * 不做滚动动画（之前加的缓动被甲方判定为"一跳一跳"的抖动，已回退）。
 */
export function FlashNum({ v, fmt, children, className = '' }: {
  v: number;
  fmt?: (n: number) => string;
  children?: React.ReactNode;
  className?: string;
}) {
  const prev = useRef<number>(v);
  const [flash, setFlash] = useState<'' | 'flash-up' | 'flash-down'>('');
  useEffect(() => {
    const p = prev.current;
    prev.current = v;
    if (!Number.isFinite(v) || !Number.isFinite(p) || v === p) return;
    setFlash(v > p ? 'flash-up' : 'flash-down');
    const t = setTimeout(() => setFlash(''), 700);
    return () => clearTimeout(t);
  }, [v]);
  const text = Number.isFinite(v) ? (fmt ? fmt(v) : String(v)) : children ?? '';
  return <span className={'flash-num ' + flash + ' ' + className}>{text}</span>;
}
