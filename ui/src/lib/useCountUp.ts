/**
 * 数字滚动：值变化时用 rAF 从旧值补间到新值。
 *
 * 只用于展示层（指数价、上涨占比等），不参与任何计算；
 * 系统开启“减少动态效果”时直接落到终值。
 */
import { useEffect, useRef, useState } from 'react';

export function useCountUp(value: number, duration = 520): number {
  const [shown, setShown] = useState(value);
  const shownRef = useRef(value);

  useEffect(() => {
    if (!Number.isFinite(value)) {
      shownRef.current = value;
      setShown(value);
      return;
    }
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      shownRef.current = value;
      setShown(value);
      return;
    }

    const from = shownRef.current;
    if (!Number.isFinite(from) || Math.abs(value - from) < 1e-9) {
      shownRef.current = value;
      setShown(value);
      return;
    }

    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const v = from + (value - from) * eased;
      shownRef.current = v;
      setShown(v);
      if (p < 1) raf = requestAnimationFrame(tick);
      else shownRef.current = value;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);

  return shown;
}
