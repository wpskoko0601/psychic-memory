// 相对轮动页（2026-12-01）：独立页签，完全独立于 SectorPanorama
// 逻辑复用 RotationBoard，去掉 active 依赖，自己管加载
import { RotationBoard } from './RotationBoard';

export function RotationPage() {
  return <RotationBoard />;
}