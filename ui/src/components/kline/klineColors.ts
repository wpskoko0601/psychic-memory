/* K线图配色（暗色底盘统一在此）—— 自 KlineChart 拆出（P2-4，2026-10-23）。只搬不改。 */
export function brandColor(name: string, fallback: string): string {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch {
    return fallback;
  }
}
export const UP = brandColor('--c-up', '#ff6b62');
export const DOWN = brandColor('--c-down', '#2ee08a');
export const TEXT = '#8b94a7';
export const SPLIT = '#1d2536';
export const MA5C = '#E0B64C';
export const MA10C = '#5ea7f2';
export const MA20C = '#b07cf0';
export const MA60C = '#37c29b';
export const KJC = '#E0B64C';
export const KDC = '#5ea7f2';
export const KJC2 = '#d077f2';
export const RSIC = '#E0B64C';
export const RSIC2 = '#5ea7f2';
export const RSIC3 = '#37c29b';

/** 通用 ECharts 容器：初始化、自适应、销毁 */
