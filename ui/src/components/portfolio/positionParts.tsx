/* 持仓页子组件：Field 输入框 + PositionBoundary 边界说明 —— 自 PositionPanel 拆出（P2-4，2026-10-23）。只搬不改。 */
import { useEffect, useState } from 'react';

export function Field({
  label,
  value,
  onChange,
  placeholder,
  width,
  suffix,
  onBlur,
  hint
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  width?: number;
  suffix?: string;
  onBlur?: () => void;
  hint?: string;
}) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>{label}</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
        <input
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          title={hint}
          style={{
            width: width ?? 96,
            background: 'var(--bg-soft)',
            color: 'var(--text)',
            border: '1px solid var(--border-light)',
            borderRadius: 6,
            padding: '5px 8px',
            fontSize: 13,
            fontVariantNumeric: 'tabular-nums',
            fontFamily: 'inherit'
          }}
        />
        {suffix ? <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>{suffix}</span> : null}
      </div>
    </label>
  );
}


export function PositionBoundary() {
  return (
    <details className="panel tj-boundary pos-boundary">
      <summary className="panel-title">
        <span className="bar" />
        这一页能做到和做不到的
      </summary>
      <div style={{ fontSize: 12, lineHeight: 1.85, color: 'var(--text-dim)' }}>
        <div>
          · <b style={{ color: 'var(--text)' }}>能做到：一次判断失误不致命。</b>
          止损位在建仓时就定死，之后<b>只允许往盈利方向移</b>（保本移动），不允许往下放宽 ——
          界面里"把止损改低"会被直接拦住并说明原因。放宽止损是账户最主要的亏损来源。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>做不到：让你不亏。</b>
          这一页不预测涨跌、不提高胜率。本产品的荐股信号经独立复现<b>没有超额收益</b>
          （详见「AI 荐股」页顶部声明），所以这里能保证的只有"亏在可承受范围内"。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>触发止损 ≠ 事后一定更低。</b>
          跌破止损价后立刻反弹是常事，你会因此"卖飞"。
          止损的代价是卖飞，不止损的代价是爆仓 —— 用前者换掉后者，这是刻意的取舍。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>跌停或停牌时卖不出去。</b>
          "已跌破止损"是价格事实；能不能成交是另一件事。极端行情下实际亏损会突破止损线。
        </div>
        <div>
          · <b style={{ color: 'var(--text)' }}>不做加仓/摊平/网格建议。</b>
          在信号没有优势的前提下，亏损加仓只是放大风险。这一页不会提这种建议。
        </div>
      </div>
    </details>
  );
}

