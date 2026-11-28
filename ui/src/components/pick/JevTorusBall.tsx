// 自选股主视觉：JevTorus 信息球（托罗斯圆环）
// 组件本体：../../lib/jevTorus.ts（零依赖，源自菜园原始 dashboard_src.html @ commit 6641e29）
// mount 第一个参数必须是 <canvas> 元素本体，传容器 div 会抛 getContext is not a function。
import { useEffect, useRef } from 'react';
import JevTorus from '../../lib/jevTorus';

export interface TorusRow {
  code: string;
  name?: string;
  pct?: number;
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** 真实数据映射：当日涨跌幅 → 球面扇区热度 / 管壁明暗偏心（不编造，全部来自行情行） */
export function torusItems(rows: TorusRow[], max = 12) {
  return rows.slice(0, max).map((r) => {
    const pct = Number.isFinite(r.pct as number) ? (r.pct as number) : 0;
    return {
      name: r.name || r.code,
      heat: clamp(0.5 + pct / 8, 0.06, 0.94),
      z: clamp(pct / 5, -1, 1),
    };
  });
}

export function JevTorusBall({ rows, height = 300 }: { rows?: TorusRow[]; height?: number }) {
  const list = rows || [];
  const ref = useRef<HTMLCanvasElement | null>(null);
  const ball = useRef<any>(null);
  const items = torusItems(list);
  const sub = `${list.length} 只 · 自选`;

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    try {
      ball.current = (JevTorus as any).mount(c, {
        title: 'POOL',
        sub,
        subColor: '34,211,238',
        height,
        running: true,
        conf: 0.6,
        dd: 0.2,
        items: torusItems(list),
      });
    } catch (e) {
      console.warn('[JevTorus] mount 失败:', e);
    }
    return () => {
      try {
        ball.current?.destroy?.();
      } catch {
        /* 组件销毁失败不影响页面 */
      }
      ball.current = null;
    };
    // 只在挂载时建一次画布，后续数据变化走 update 通道
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      ball.current?.update?.({ items, sub });
    } catch {
      /* 热更新失败保持上一帧即可 */
    }
  }, [items, sub]);

  return <canvas ref={ref} style={{ display: 'block', width: '100%', height: `${height}px` }} />;
}
